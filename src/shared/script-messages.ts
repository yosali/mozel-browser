// Messages between an extension and its user scripts as both ends see them: events, ports, and who answers a message.
// Chromium's own do the same for content scripts (extensions/renderer/api/messaging); the ends here are the world of the
// scripts (preload/user-script-world.ts) and the extension's (preload/extension-user-scripts.ts), and what goes between
// them is JSON, carried by main/user-script-messages.ts. Pure.

type Listener = (...args: unknown[]) => unknown;

/** What an extension reads in `lastError` and compares. */
export const FAULTS = {
  nobody: 'Could not establish connection. Receiving end does not exist.',
  silent: 'The message port closed before a response was received.',
  promised: 'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received',
  gone: 'Extension context invalidated.',
  closed: 'Attempting to use a disconnected port object',
  unwritable: 'Could not serialize message.',
  tooLong: 'Message exceeded maximum allowed size of 64MiB.',
} as const;
const LONGEST = 64 * 1024 * 1024;
const SIGNATURES = {
  sendMessage: 'optional string extensionId, any message, optional object options, optional function callback',
  connect: 'optional string extensionId, optional object connectInfo',
} as const;

/** What Chrome throws at a call it cannot take. */
export const miscalled = (name: keyof typeof SIGNATURES, why = 'No matching signature.'): TypeError => new TypeError(`Error in invocation of runtime.${name}(${SIGNATURES[name]}): ${why}`);

/**
 * What became of a message: a listener's answer as JSON, what went wrong, or that nobody answered (`none`) or will
 * later (`later`; another answer follows).
 */
export type Answer = { value: string } | { error: string } | { none: true } | { later: true };

/** An answer as it came from the other side, which is not taken at its word. */
export function readAnswer(raw: unknown): Answer | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { value, error, none, later } = raw as Record<string, unknown>;
  if (typeof value === 'string') return { value };
  if (typeof error === 'string') return { error };
  if (none === true) return { none };
  return later === true ? { later } : null;
}

/** A message as it is sent. What cannot be written throws, as Chrome's own functions do. */
export function written(message: unknown): string {
  let text: string | undefined;
  try {
    text = message === undefined ? 'null' : JSON.stringify(message);
  } catch {
    // A circle, a BigInt, a `toJSON` that throws.
  }
  if (text === undefined) throw new Error(FAULTS.unwritable);
  if (text.length > LONGEST) throw new Error(FAULTS.tooLong);
  return text;
}

const say = (error: unknown): void => {
  // One that throws keeps nothing from the others; the error is reported as an uncaught one.
  setTimeout(() => {
    throw error;
  });
};

/** An event as an extension finds it. `first` is called when something listens for the first time. */
export function eventOf(changed: (heard: boolean) => void = () => undefined): { api: object; listeners: ReadonlySet<Listener> } {
  const listeners = new Set<Listener>();
  return {
    listeners,
    api: {
      addListener: (listener: Listener) => {
        if (typeof listener !== 'function') return;
        const first = listeners.size === 0;
        listeners.add(listener);
        if (first) changed(true);
      },
      removeListener: (listener: Listener) => {
        if (listeners.delete(listener) && listeners.size === 0) changed(false);
      },
      hasListener: (listener: Listener) => listeners.has(listener),
      hasListeners: () => listeners.size > 0,
    },
  };
}

/** Calls every listener of an event. */
export const tell = (listeners: ReadonlySet<Listener>, ...args: unknown[]): void => {
  for (const one of [...listeners]) {
    try {
      one(...args);
    } catch (error) {
      say(error);
    }
  }
};

export interface PortEnd {
  /** The port as an extension or a script holds it. */
  port: object;
  /** A message from the other end. */
  said: (message: string) => void;
  /** The other end closed it, or is gone. `why` is what `lastError` says meanwhile. */
  ended: (why: string | null) => void;
}

/** One end of a connection. `failing` runs a listener while `lastError` says why. */
export function portOf(about: { name: string; sender?: unknown; post: (message: string) => void; close: () => void; failing: (why: string | undefined, run: () => void) => void }): PortEnd {
  let open = true;
  const message = eventOf();
  const disconnect = eventOf();
  const port = {
    name: about.name,
    sender: about.sender,
    onMessage: message.api,
    onDisconnect: disconnect.api,
    postMessage: (...args: unknown[]) => {
      if (!open) throw new Error(FAULTS.closed);
      if (args.length === 0) throw new TypeError('Insufficient number of arguments.');
      about.post(written(args[0]));
    },
    disconnect: () => {
      if (!open) return;
      open = false;
      about.close();
    },
  };
  return {
    port,
    said: (text) => {
      if (open) tell(message.listeners, JSON.parse(text), port);
    },
    ended: (why) => {
      if (!open) return;
      open = false;
      about.failing(why ?? undefined, () => tell(disconnect.listeners, port));
    },
  };
}

const failed = (error: unknown, otherwise: string): Answer => ({ error: error instanceof Error ? error.message : otherwise });

/** Takes the first answer to a message. `respond` is what a listener gets to give one with. */
function answering(done: (answer: Answer) => void): { open: () => boolean; answer: (said: Answer) => void; respond: Listener } {
  let open = true;
  const answer = (said: Answer): void => {
    if (!open) return;
    open = false;
    done(said);
  };
  const respond = (value?: unknown): void => {
    if (!open) return;
    try {
      answer({ value: written(value) });
    } catch (error) {
      // What cannot be written is an error at both ends.
      answer(failed(error, FAULTS.unwritable));
      throw error;
    }
  };
  return { open: () => open, answer, respond };
}

/**
 * A message for `runtime.onUserScriptMessage`. Chromium does not ask these listeners whether they will answer, by what
 * they return or otherwise: the script waits until one of them calls the function it was given, or they are gone.
 */
export const offer = (listeners: ReadonlySet<Listener>, message: string, sender: unknown, done: (answer: Answer) => void): void => tell(listeners, JSON.parse(message), sender, answering(done).respond);

/**
 * A message for `runtime.onMessage`. The first to answer does: by calling the function it was given, by the promise it
 * returned, or, having returned `true`, some time later. `done` hears of `later` first where it takes a while.
 */
export function deliver(listeners: ReadonlySet<Listener>, message: string, sender: unknown, done: (answer: Answer) => void): void {
  const { open, answer, respond } = answering(done);
  const value: unknown = JSON.parse(message);
  let later = false;
  for (const one of [...listeners]) {
    try {
      const said = one(value, sender, respond);
      if (said === true) later = true;
      if (!(said instanceof Promise)) continue;
      later = true;
      said.then(respond, (error: unknown) => answer(failed(error, "A runtime.onMessage listener's promise rejected without an Error")));
    } catch (error) {
      answer(failed(error, "Error message from listener couldn't be parsed or was empty."));
      say(error);
    }
  }
  if (!open()) return;
  if (later) done({ later: true });
  else answer({ none: true });
}

type Callback = (value?: unknown) => void;
/** Values inside one another beyond this many are left out. */
const DEEPEST = 100;

/**
 * An answer as Chrome gives it: to a callback, with `lastError` set while it runs, or as a promise. A callback says that an
 * answer was wanted, so none is an error there.
 */
export function given(answer: Promise<Answer>, callback: Callback | undefined, failing: (why: string | undefined, run: () => void) => void): Promise<unknown> | undefined {
  if (!callback) {
    return answer.then((said) => {
      if ('error' in said) throw new Error(said.error);
      return 'value' in said ? (JSON.parse(said.value) as unknown) : undefined;
    });
  }
  void answer.then((said) => {
    const why = 'error' in said ? said.error : 'value' in said ? undefined : FAULTS.silent;
    failing(why, () => ('value' in said ? callback(JSON.parse(said.value)) : callback()));
  });
  return undefined;
}

const receiver = (one: unknown): one is string | null | undefined => typeof one === 'string' || one === undefined || one === null;

/** The arguments of `connect`: a receiver may stand before what is said of the port. */
export function connectArguments(args: readonly unknown[]): { to: string | undefined; name: string } {
  const [to, info] = args.length === 1 && !receiver(args[0]) ? [undefined, args[0]] : args;
  const { name = '' }: { name?: unknown } = typeof (info ?? {}) === 'object' ? (info ?? {}) : { name: null };
  if (args.length > 2 || !receiver(to) || typeof name !== 'string') throw miscalled('connect');
  return { to: to ?? undefined, name };
}

/** The arguments of `sendMessage`: a receiver may stand before the message, options after it, and a callback last. */
export function messageArguments(args: readonly unknown[]): { to: string | undefined; message: unknown; callback: Callback | undefined } {
  const rest = [...args];
  const callback = rest.length > 1 && typeof rest.at(-1) === 'function' ? (rest.pop() as Callback) : undefined;
  const [to, message, options] = rest.length === 3 || (rest.length === 2 && receiver(rest[0])) ? rest : [undefined, ...rest];
  if (rest.length === 0 || rest.length > 3 || !receiver(to) || typeof (options ?? {}) !== 'object') throw miscalled('sendMessage');
  return { to: to ?? undefined, message, callback };
}

/**
 * A value as `execute` gives it to an extension, by Chromium's rules (content/renderer/v8_value_converter_impl.cc): of
 * any object what it owns, a Date's or a Map's too; bytes as they are; null where something holds itself. A function or
 * NaN has none.
 */
export function plain(value: unknown, within: readonly object[] = []): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'object' || within.length > DEEPEST) return undefined;
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
  if (within.includes(value)) return null;
  const inside = [...within, value];
  const at = (key: string | number): unknown => {
    try {
      return plain((value as Record<string | number, unknown>)[key], inside);
    } catch {
      return null;
    }
  };
  if (Array.isArray(value)) return Array.from(value, (_one, index) => at(index) ?? null);
  return Object.fromEntries(Object.keys(value).map((key) => [key, at(key)] as const).filter(([, one]) => one !== undefined));
}
