// What an extension's user scripts find as `chrome.runtime` in their own world, as in Chrome: the extension's id and, once
// it has turned messaging on (chrome.userScripts.configureWorld), sendMessage, connect, onMessage, onConnect, lastError.
// scripts/build.mjs makes this a text; the script beside the page (user-script-frame.ts) runs it in that world before
// the first script of it. Only texts go in and out: ids, and messages as JSON.

import { connectArguments, deliver, eventOf, given, messageArguments, miscalled, portOf, tell, written, type Answer, type PortEnd } from '../shared/script-messages.ts';

/** What goes out: to main, and through it to the extension (main/user-script-messages.ts). */
type Post = (kind: string, ...rest: string[]) => void;
/** What comes in. */
export type Hear = (kind: string, id: string, ...rest: Array<string | null>) => void;

/** `post` is null for a world without messages. */
export function begin(extension: string, post: Post | null): Hear | null {
  const place = (runtime: object): void => {
    // (Chrome lets nothing else be written there, and does not say so.)
    Object.defineProperty(runtime, 'id', { get: () => extension, set: () => undefined, enumerable: true, configurable: true });
    const world = globalThis as unknown as Record<string, unknown>;
    for (const name of ['chrome', 'browser']) {
      if (typeof world[name] !== 'object' || world[name] === null) world[name] = {};
      Object.defineProperty(world[name], 'runtime', { value: runtime, enumerable: true, configurable: true, writable: true });
    }
  };
  if (!post) {
    place({});
    return null;
  }

  let failure: { message: string } | undefined;
  const failing = (why: string | undefined, run: () => void): void => {
    failure = why === undefined ? undefined : { message: why };
    try {
      run();
    } finally {
      failure = undefined;
    }
  };
  let count = 0;
  const asked = new Map<string, (answer: Answer) => void>();
  const ports = new Map<string, PortEnd>();
  const listening = (what: string) => (heard: boolean) => post('listens', what, heard ? 'yes' : '');
  const message = eventOf(listening('message'));
  const connect = eventOf(listening('connect'));
  const open = (id: string, name: string, sender?: unknown): PortEnd => {
    const close = (): void => {
      ports.delete(id);
      post('close', id);
    };
    const end = portOf({ name, sender, post: (text) => post('post', id, text), close, failing });
    ports.set(id, end);
    return end;
  };
  const toOwn = (name: 'sendMessage' | 'connect', to: string | undefined): void => {
    if (to !== undefined && to !== extension) throw miscalled(name, 'User scripts may not message external extensions.');
  };
  const textOf = (value: unknown): string => {
    try {
      return written(value);
    } catch (error) {
      throw miscalled('sendMessage', (error as Error).message);
    }
  };

  place({
    sendMessage: (...args: unknown[]) => {
      const { to, message: value, callback } = messageArguments(args);
      toOwn('sendMessage', to);
      const text = textOf(value);
      const id = `m${(count += 1)}`;
      const answer = new Promise<Answer>((resolve) => {
        asked.set(id, resolve);
      });
      post('send', id, text);
      return given(answer, callback, failing);
    },
    connect: (...args: unknown[]) => {
      const { to, name } = connectArguments(args);
      toOwn('connect', to);
      const id = `p${(count += 1)}`;
      const { port } = open(id, name);
      post('open', id, name);
      return port;
    },
    onMessage: message.api,
    onConnect: connect.api,
    get lastError() {
      return failure;
    },
  });

  return (kind, id, first = null, second = null) => {
    if (kind === 'answer') {
      asked.get(id)?.(JSON.parse(first!) as Answer);
      asked.delete(id);
    } else if (kind === 'message') {
      deliver(message.listeners, first!, JSON.parse(second!), (answer) => post('answer', id, JSON.stringify(answer)));
    } else if (kind === 'connect') {
      tell(connect.listeners, open(id, first!, JSON.parse(second!)).port);
    } else if (kind === 'post') {
      ports.get(id)?.said(first!);
    } else if (kind === 'closed') {
      const end = ports.get(id);
      ports.delete(id);
      end?.ended(first);
    }
  };
}
