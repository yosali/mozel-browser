// chrome.userScripts as an extension finds it, and its end of what its scripts say to it: `runtime.onUserScriptMessage`
// and `onUserScriptConnect`, and `tabs.sendMessage` and `tabs.connect`, which reach the scripts of a tab as well as its
// content scripts. Main does the work (main/user-scripts.ts, main/user-script-messages.ts); extension-world.ts puts
// this into the extension's world, for one whose manifest asks for `userScripts`.

import { eventOf, FAULTS, given, offer, portOf, readAnswer, tell, written, type Answer, type PortEnd } from '../shared/script-messages.ts';

type Fn = (...args: unknown[]) => unknown;
type Api = Record<string, unknown>;
type Callback = (value?: unknown) => void;

interface Kit {
  /** Asks main. */
  main: (name: string, ...args: unknown[]) => Promise<unknown>;
  /** Listens to an event main tells the extension of. */
  on: (name: string, listener: (...args: unknown[]) => void) => void;
  /** What went wrong with the engine's own last call. */
  failed: () => string | undefined;
  failing: (why: string | undefined, run: () => void) => void;
  /** An answer of main's, as Chrome gives one. */
  answer: (asked: Promise<{ value?: unknown; error?: string }>, callback: Callback | undefined) => unknown;
  callbackOf: (args: unknown[]) => Callback | undefined;
}
/** A port of the engine's. */
interface EnginePort {
  postMessage: Fn;
  disconnect: Fn;
  onMessage: { addListener: Fn };
  onDisconnect: { addListener: Fn };
}

const FUNCTIONS = ['register', 'update', 'unregister', 'getScripts', 'configureWorld', 'resetWorldConfiguration', 'getWorldConfigurations', 'execute'];

export function userScripts({ main, on, failed, failing, answer, callbackOf }: Kit): { api: Api; runtime: Api; tabs: (made: Api, engine: Api) => Api } {
  const api = Object.fromEntries(
    FUNCTIONS.map((name) => [
      name,
      (...args: unknown[]) => {
        const callback = callbackOf(args);
        return answer(main(`userScripts.${name}`, ...args).then((said) => (said as object | undefined) ?? { error: `chrome.userScripts.${name} was not answered` }), callback);
      },
    ]),
  );

  // ----- ports -------------------------------------------------------------------------------------------

  const ports = new Map<string, Pick<PortEnd, 'said' | 'ended'>>();
  let hears = false;
  const hearPorts = (): void => {
    if (hears) return;
    hears = true;
    on('mozel.scriptPort', (key, kind, text) => {
      const end = ports.get(key as string);
      if (kind === 'post') return end?.said(text as string);
      ports.delete(key as string);
      end?.ended(null);
    });
  };
  const post = (key: string, text: string): void => void main('mozel.scripts.post', key, text);
  const close = (key: string): void => {
    ports.delete(key);
    void main('mozel.scripts.close', key);
  };

  // ----- what the scripts say ------------------------------------------------------------------------------

  const once = (run: () => void): ((heard: boolean) => void) => {
    let done = false;
    return () => {
      if (!done) run();
      done = true;
    };
  };
  const message = eventOf(
    once(() => on('runtime.onUserScriptMessage', (id, text, sender) => offer(message.listeners, text as string, sender, (said) => void main('mozel.scripts.answer', id, said)))),
  );
  const connect = eventOf(
    once(() => {
      hearPorts();
      on('runtime.onUserScriptConnect', (id, name, sender) => {
        const key = id as string;
        const end = portOf({ name: name as string, sender, post: (text) => post(key, text), close: () => close(key), failing });
        ports.set(key, end);
        tell(connect.listeners, end.port);
      });
    }),
  );

  // ----- what the extension says to a tab ---------------------------------------------------------------------

  /** The first answer there is, of the content scripts or of the user scripts; without one, whoever heard of it says so. */
  const first = async (content: Promise<Answer>, user: Promise<Answer>): Promise<Answer> => {
    const valued = async (one: Promise<Answer>): Promise<Answer> => {
      const said = await one;
      if ('value' in said) return said;
      throw new Error(FAULTS.silent);
    };
    const value = await Promise.any([valued(content), valued(user)]).catch(() => null);
    if (value) return value;
    const said = await user;
    return 'error' in said && said.error === FAULTS.nobody ? content : said;
  };

  const tabs = (made: Api, engine: Api): Api => ({
    ...made,
    sendMessage: (...args: unknown[]) => {
      const callback = callbackOf(args);
      const [tabId, value, which] = args;
      const user = main('mozel.scripts.toTab', tabId, written(value), which ?? {}).then((said) => readAnswer(said) ?? { error: FAULTS.nobody });
      const content = new Promise<Answer>((resolve) => {
        const heard = (said: unknown): void => {
          const why = failed();
          resolve(why === undefined ? { value: written(said) } : why === FAULTS.silent ? { none: true } : { error: why });
        };
        try {
          (engine['sendMessage'] as Fn).call(engine, tabId, value, which ?? {}, heard);
        } catch (error) {
          resolve({ error: (error as Error).message });
        }
      });
      return given(first(content, user), callback, failing);
    },
    connect: (...args: unknown[]) => {
      const [tabId, info] = args as [unknown, { name?: string } | undefined];
      const name = info?.name ?? '';
      const key = crypto.randomUUID();
      const content = (engine['connect'] as Fn).call(engine, ...args) as EnginePort;
      // One port for both; it is closed when neither side of it is left.
      const open = { content: true, user: true };
      const end = portOf({
        name,
        post: (text) => {
          if (open.content) content.postMessage(JSON.parse(text));
          if (open.user) post(key, text);
        },
        close: () => {
          if (open.content) content.disconnect();
          if (open.user) close(key);
        },
        failing,
      });
      let why: string | null = null;
      const gone = (side: 'content' | 'user'): void => {
        open[side] = false;
        if (!open.content && !open.user) end.ended(why);
      };
      content.onMessage.addListener((said: unknown) => end.said(written(said)));
      content.onDisconnect.addListener(() => {
        why = failed() ?? null;
        gone('content');
      });
      hearPorts();
      ports.set(key, {
        said: end.said,
        ended: () => {
          // (Scripts had it: that no content script was there is no reason.)
          why = null;
          gone('user');
        },
      });
      void main('mozel.scripts.connectTab', key, tabId, name, info ?? {}).then((there) => {
        if (there === true) return;
        ports.delete(key);
        gone('user');
      });
      return end.port;
    },
  });

  return { api, runtime: { onUserScriptMessage: message.api, onUserScriptConnect: connect.api }, tabs };
}
