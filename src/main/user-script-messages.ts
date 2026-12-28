// Messages between an extension and its user scripts (chrome.userScripts). In Chrome the engine carries them; Electron's
// knows no such scripts, so they go through here: from the script beside a page (preload/user-script-frame.ts) to
// whatever of the extension listens (`runtime.onUserScriptMessage`, `onUserScriptConnect`; a sleeping worker is started
// for it) and back, or the other way round (`tabs.sendMessage`, `tabs.connect`).
//
// A page's process is not trusted: which page speaks is read from the frame, never from the message, and it speaks as a
// script of an extension only where that extension has scripts that may speak. The extension's side is held to its id by
// extension-guard.ts before anything comes here.

import { randomUUID } from 'node:crypto';
import type { IpcMain, IpcMainEvent, ServiceWorkerMain, Session, WebContents, WebFrameMain } from 'electron';
import { FAULTS, readAnswer, type Answer } from '../shared/script-messages.ts';
import { FRAME_CHANNEL, type RunnableSource, type ScriptSite } from '../shared/user-scripts.ts';

/** What the extension hears; the last is what happens on an open port. */
const MESSAGE = 'runtime.onUserScriptMessage';
const CONNECT = 'runtime.onUserScriptConnect';
const PORT = 'mozel.scriptPort';

/** A worker stays awake this long after the last word, as in Chrome, and while an answer of it is awaited, up to a limit. */
const AWAKE_MS = 30_000;
const LONGEST_ANSWER_MS = 5 * 60_000;
const LOOK_MS = 5_000;
/** What a page's scripts say as it goes comes after Mozel's own word that it does. */
const LAST_WORDS_MS = 100;
/** The extension's word that it listens comes on another way than the news that its worker has started, and may be late. */
const LISTEN_MS = 500;

/** A context of an extension that speaks: its worker, or a page by the id of its contents. */
export interface Speaker {
  end: 'worker' | number;
  url: string;
}
/** Which of a tab's frames are meant; none named, all of them. */
export interface WhichFrame {
  frameId?: unknown;
  documentId?: unknown;
}

/** A document in which Mozel's script stands beside the page. */
interface Doc {
  id: string;
  /** Its frame's token while it is there. Electron's object for the frame goes on with the document after it. */
  token: string;
  frame: WebFrameMain;
  contents: WebContents;
  /** It goes, or has gone: it is told nothing any more. */
  leaving: boolean;
  /** What listens in it, and its ports, each by its place (`keyOf`). */
  listens: Map<string, Place>;
  ports: Map<string, Port>;
}
/** Something in a world of an extension's scripts: a port by its id there, or what listens (`message`, `connect`). */
type Place = [extension: string, world: string, id: string];
/** A message that waits for an answer, from whoever of `waiting` is the first to give one. */
interface Question {
  extension: string;
  /** The document that asks; null for the extension. */
  asker: Doc | null;
  waiting: Set<string>;
  /** One of them said that its answer takes a while. */
  later: boolean;
  since: number;
  reply: (answer: Answer) => void;
}
interface Port {
  key: string;
  extension: string;
  /** The extension's contexts that have it. */
  ends: Contexts;
  /** The scripts' side: the documents that have it, and what it is called there. */
  scripts: Array<{ doc: Doc; at: Place }>;
  /** Resolves once the extension knows of it. What is said on it before waits for that. */
  known: Promise<void>;
}

/** Contexts of an extension by name; null is its worker. */
type Contexts = Map<string, WebContents | null>;
/** What electron-chrome-extensions keeps of who listens to which event. */
export type Listeners = ReadonlyMap<string, ReadonlyArray<{ extensionId: string; host?: WebContents }>>;
/** What of Electron and of the package this works with. */
export interface Channels {
  session: Session;
  ipc: Pick<IpcMain, 'on'>;
  listeners: Listeners;
  /** Contents by their id. */
  contents: (id: number) => WebContents | undefined;
}
interface Deps extends Channels {
  /** Whether scripts of this extension in this world may speak from the page at this address. */
  speaks: (extension: string, world: string, address: string) => boolean;
  /** The tab as the extension may see it; undefined for contents that are no tab. */
  tab: (extension: string, contents: WebContents) => object | undefined;
}

/** Those who answer, as names: a context of an extension, a world of its scripts in a document. */
const keyOf = (place: Place): string => JSON.stringify(place);
const contextOf = (extension: string, end: Speaker['end']): string => `${extension} ${end}`;
const worldIn = (doc: Doc, extension: string, world: string): string => `${doc.id} ${extension} ${world}`;
/**
 * The address that says whose a frame is. One without a place of its own (about:blank, srcdoc, data:, blob:) belongs to
 * the page that holds it, as in Chrome.
 */
export const addressOf = (frame: WebFrameMain): string => (frame.parent && /^(about|data|blob):/.test(frame.url) ? addressOf(frame.parent) : frame.url);
/** A frame's number as Chrome gives it: 0 for the page itself. */
export const frameNumber = (frame: WebFrameMain): number => (frame.parent === null ? 0 : frame.frameTreeNodeId);
const readJson = (text: unknown): unknown => {
  try {
    return JSON.parse(text as string);
  } catch {
    return null;
  }
};
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref());

export class UserScriptMessages {
  private readonly deps: Deps;
  /** By the token of the frame. */
  private readonly docs = new Map<string, Doc>();
  private readonly questions = new Map<string, Question>();
  private readonly ports = new Map<string, Port>();
  private readonly runs = new Map<string, { doc: Doc; done: (value: unknown) => void }>();
  /** Contents that show pages, and contents that show an extension's own: each is listened to once for when it goes. */
  private readonly pages = new WeakSet<WebContents>();
  private readonly own = new WeakSet<WebContents>();
  /** The extensions' workers by their version, to know whose has stopped. */
  private readonly workers = new Map<number, string>();
  /** The workers that are kept awake, and when they were last spoken to. */
  private readonly awake = new Map<string, { since: number }>();

  constructor(deps: Deps) {
    this.deps = deps;
    deps.ipc.on(FRAME_CHANNEL, (event, ...said: unknown[]) => this.heard(event, said));
    const { serviceWorkers } = deps.session;
    serviceWorkers.on('running-status-changed', ({ versionId, runningStatus }) => {
      if (runningStatus === 'starting') {
        const scope = serviceWorkers.getWorkerFromVersionID(versionId)?.scope;
        if (scope?.startsWith('chrome-extension://')) this.workers.set(versionId, new URL(scope).host);
      } else if (runningStatus === 'stopped') {
        const extension = this.workers.get(versionId);
        this.workers.delete(versionId);
        if (!extension) return;
        this.awake.delete(extension);
        this.contextGone(extension, 'worker');
      }
    });
  }

  // ----- documents ------------------------------------------------------------------------------------------

  private heard(event: IpcMainEvent, [kind, ...rest]: unknown[]): void {
    const frame = event.senderFrame;
    if (!frame || event.sender.session !== this.deps.session) return;
    if (kind === 'here') return this.arrived(frame, event.sender);
    const doc = this.docs.get(frame.frameToken);
    if (!doc) return;
    if (kind === 'gone') return this.leave(doc);
    if (kind === 'ran') {
      const run = this.runs.get(rest[0] as string);
      if (run?.doc === doc) run.done(rest[1]);
      return;
    }
    if (rest.some((one) => typeof one !== 'string')) return;
    const [extension = '', world = '', id = '', text = ''] = rest as string[];
    const may = this.deps.speaks(extension, world, addressOf(frame));
    const at: Place = [extension, world, id];
    switch (kind) {
      case 'listens':
        if (may && text) doc.listens.set(keyOf(at), at);
        else doc.listens.delete(keyOf(at));
        break;
      case 'send': {
        const reply = (answer: Answer): void => this.say(doc, 'answer', extension, world, id, JSON.stringify(answer));
        if (may) void this.ask(doc, extension, text, this.senderOf(frame, doc, extension), reply);
        else reply({ error: FAULTS.gone });
        break;
      }
      case 'answer':
        this.answered(id, worldIn(doc, extension, world), readAnswer(readJson(text)));
        break;
      case 'open':
        if (may) this.open(doc, extension, at, text, this.senderOf(frame, doc, extension));
        else this.say(doc, 'closed', extension, world, id, FAULTS.gone);
        break;
      case 'post':
      case 'close': {
        const port = doc.ports.get(keyOf(at));
        if (!port) return;
        void port.known.then(() => {
          if (kind === 'close') this.end(port, doc);
          else if (may && this.ports.has(port.key)) this.toExtension(port, 'post', text);
        });
      }
    }
  }

  private arrived(frame: WebFrameMain, contents: WebContents): void {
    const before = this.docs.get(frame.frameToken);
    if (before) this.left(before);
    // (Its id is of Mozel's making: the engine tells its own to nobody outside.)
    const token = frame.frameToken;
    this.docs.set(token, { id: randomUUID().replaceAll('-', '').toUpperCase(), token, frame, contents, leaving: false, listens: new Map(), ports: new Map() });
    if (this.pages.has(contents)) return;
    this.pages.add(contents);
    // A document says when it goes. One whose process ended, or whose frame went on in another process, cannot.
    const look = (): void => {
      for (const doc of [...this.docs.values()]) if (doc.contents === contents) this.there(doc);
    };
    contents.on('did-frame-navigate', look);
    contents.on('render-process-gone', look);
    contents.on('destroyed', look);
  }

  /** Whether a document is still in its frame, and can be told something. */
  private there(doc: Doc): boolean {
    if (doc.contents.isDestroyed() || doc.frame.isDestroyed() || doc.frame.frameToken !== doc.token) this.leave(doc);
    return !doc.leaving;
  }

  /** A document goes. Its scripts' last words may still be on their way. */
  private leave(doc: Doc): void {
    if (doc.leaving) return;
    doc.leaving = true;
    setTimeout(() => this.left(doc), LAST_WORDS_MS);
  }

  private left(doc: Doc): void {
    doc.leaving = true;
    if (this.docs.get(doc.token) === doc) this.docs.delete(doc.token);
    for (const [id, one] of [...this.questions]) if (one.asker === doc) this.questions.delete(id);
    for (const port of new Set(doc.ports.values())) {
      port.scripts = port.scripts.filter((one) => one.doc !== doc);
      if (port.scripts.length === 0) void port.known.then(() => this.end(port, doc));
    }
    for (const run of [...this.runs.values()]) if (run.doc === doc) run.done(null);
    this.silent((who) => who.startsWith(`${doc.id} `));
  }

  private say(doc: Doc, ...said: unknown[]): void {
    if (this.there(doc)) doc.frame.send(FRAME_CHANNEL, ...said);
  }

  /** The document in this frame, if Mozel's script stands beside it. */
  private in(frame: WebFrameMain): Doc | undefined {
    const doc = this.docs.get(frame.frameToken);
    return doc?.leaving ? undefined : doc;
  }
  has(frame: WebFrameMain): boolean {
    return this.in(frame) !== undefined;
  }

  /** What an extension is told of the document in a frame. */
  documentId(frame: WebFrameMain): string {
    return this.docs.get(frame.frameToken)?.id ?? frame.frameToken.replaceAll('-', '').toUpperCase();
  }

  /** Runs code in a frame that has Mozel's script beside it, and gives the last source's value (chrome.userScripts.execute). */
  run(frame: WebFrameMain, what: { site: ScriptSite; world: string | null; js: RunnableSource[]; soon: boolean }): Promise<unknown> {
    const doc = this.in(frame);
    if (!doc) return Promise.resolve(null);
    const id = randomUUID();
    return new Promise((resolve) => {
      const done = (value: unknown): void => {
        this.runs.delete(id);
        resolve(value);
      };
      this.runs.set(id, { doc, done });
      this.say(doc, 'run', id, what);
    });
  }

  // ----- answers ----------------------------------------------------------------------------------------------

  /** Someone who was asked has answered, or has nothing to say. Whoever was not asked is not heard. */
  private answered(id: string, who: string, answer: Answer | null): void {
    const one = this.questions.get(id);
    if (!answer || !one?.waiting.has(who)) return;
    if ('later' in answer) {
      one.later = true;
      return;
    }
    if ('none' in answer) one.waiting.delete(who);
    if ('none' in answer && one.waiting.size > 0) return;
    this.questions.delete(id);
    one.reply('none' in answer && one.later ? { error: FAULTS.promised } : answer);
  }

  /** Those who are gone answer nothing any more. */
  private silent(gone: (who: string) => boolean): void {
    for (const [id, one] of [...this.questions]) for (const who of [...one.waiting]) if (gone(who)) this.answered(id, who, { none: true });
  }

  /** A context of an extension is gone. */
  private contextGone(extension: string, end: Speaker['end']): void {
    const who = contextOf(extension, end);
    this.silent((one) => one === who);
    for (const port of [...this.ports.values()]) if (port.ends.delete(who) && port.ends.size === 0) this.end(port, 'extension');
  }

  /** The extension was turned off or removed: whoever still speaks to it hears that. */
  forget(extension: string): void {
    for (const [id, one] of [...this.questions]) {
      if (one.extension !== extension) continue;
      this.questions.delete(id);
      one.reply({ error: FAULTS.gone });
    }
    for (const port of [...this.ports.values()]) if (port.extension === extension) this.end(port, 'extension');
    for (const doc of this.docs.values()) for (const [key, [of]] of [...doc.listens]) if (of === extension) doc.listens.delete(key);
  }

  // ----- from a script to its extension -------------------------------------------------------------------------

  /** Whoever of the extension listens to an event. When nothing does, its worker is started: it says so as it starts. */
  private async listening(extension: string, event: string): Promise<Contexts> {
    const now = (): Contexts => {
      const contexts: Contexts = new Map();
      for (const { extensionId, host } of this.deps.listeners.get(event) ?? []) {
        // (Contents that showed a page of the extension are listed as long as they live, whatever they show now.)
        if (extensionId !== extension || (host && (host.isDestroyed() || !host.getURL().startsWith(`chrome-extension://${extension}/`)))) continue;
        if (host) this.watch(extension, host);
        contexts.set(contextOf(extension, host ? host.id : 'worker'), host ?? null);
      }
      return contexts;
    };
    if (now().size === 0 && (await this.worker(extension))) for (const until = Date.now() + LISTEN_MS; now().size === 0 && Date.now() < until; ) await wait(10);
    return now();
  }

  /** A page of the extension that listens is a context that can go. */
  private watch(extension: string, contents: WebContents): void {
    if (this.own.has(contents)) return;
    this.own.add(contents);
    const { id } = contents;
    contents.on('did-navigate', () => this.contextGone(extension, id));
    contents.on('destroyed', () => this.contextGone(extension, id));
  }

  /** The extension's worker, running; null when it has none. */
  private worker(extension: string): Promise<ServiceWorkerMain | null> {
    return this.deps.session.serviceWorkers.startWorkerForScope(`chrome-extension://${extension}/`).catch(() => null);
  }

  /** Tells contexts of the extension of an event, on the channel its script listens at (electron-chrome-extensions names it). */
  private tell(extension: string, contexts: Contexts, event: string, ...args: unknown[]): void {
    for (const contents of contexts.values()) {
      if (contents === null) void this.worker(extension).then((worker) => (worker ? worker.send(`crx-${event}`, ...args) : this.contextGone(extension, 'worker')));
      else if (!contents.isDestroyed()) contents.send(`crx-${event}`, ...args);
    }
    if (contexts.has(contextOf(extension, 'worker'))) void this.stayAwake(extension);
  }

  /** The worker does not fall asleep for a while (Chrome counts what is said on a port as work, too). */
  private async stayAwake(extension: string): Promise<void> {
    const held = this.awake.get(extension);
    if (held) {
      held.since = Date.now();
      return;
    }
    const mine = { since: Date.now() };
    this.awake.set(extension, mine);
    const worker = await this.worker(extension);
    if (worker && !worker.isDestroyed()) {
      const task = worker.startTask();
      const who = contextOf(extension, 'worker');
      const awaited = (): boolean => [...this.questions.values()].some((one) => one.waiting.has(who) && Date.now() - one.since < LONGEST_ANSWER_MS);
      while (!worker.isDestroyed() && (Date.now() - mine.since < AWAKE_MS || awaited())) await wait(LOOK_MS);
      if (!worker.isDestroyed()) task.end();
    }
    if (this.awake.get(extension) === mine) this.awake.delete(extension);
  }

  private senderOf(frame: WebFrameMain, doc: Doc, extension: string): object {
    const tab = this.deps.tab(extension, doc.contents);
    return { id: extension, url: frame.url, origin: frame.origin, documentId: doc.id, documentLifecycle: frame.detached ? 'pending_deletion' : 'active', ...(tab ? { tab, frameId: frameNumber(frame) } : {}) };
  }

  /** chrome.runtime.sendMessage of a script. */
  private async ask(doc: Doc, extension: string, text: string, sender: object, reply: (answer: Answer) => void): Promise<void> {
    const contexts = await this.listening(extension, MESSAGE);
    if (contexts.size === 0) return reply({ error: FAULTS.nobody });
    const id = randomUUID();
    if (this.there(doc)) this.questions.set(id, { extension, asker: doc, waiting: new Set(contexts.keys()), later: false, since: Date.now(), reply });
    this.tell(extension, contexts, MESSAGE, id, text, sender);
  }

  /** chrome.runtime.connect of a script. */
  private open(doc: Doc, extension: string, at: Place, name: string, sender: object): void {
    const port: Port = { key: randomUUID(), extension, ends: new Map(), scripts: [{ doc, at }], known: Promise.resolve() };
    this.ports.set(port.key, port);
    doc.ports.set(keyOf(at), port);
    port.known = this.listening(extension, CONNECT).then((ends) => {
      port.ends = ends;
      if (ends.size === 0 || !this.there(doc)) return this.end(port, 'extension', FAULTS.nobody);
      this.tell(extension, ends, CONNECT, port.key, name, sender);
    });
  }

  private toExtension(port: Port, kind: 'post' | 'closed', text: string | null): void {
    this.tell(port.extension, port.ends, PORT, port.key, kind, text);
  }

  /** A port closes: everyone but who closed it hears so. */
  private end(port: Port, by: Doc | 'extension', why: string | null = null): void {
    if (!this.ports.delete(port.key)) return;
    for (const { doc, at } of port.scripts) {
      doc.ports.delete(keyOf(at));
      if (doc !== by) this.say(doc, 'closed', ...at, why);
    }
    if (by !== 'extension') this.toExtension(port, 'closed', null);
  }

  // ----- from an extension --------------------------------------------------------------------------------------------

  /** What a context of the extension says of a message or a port it was told of, or opened. */
  fromExtension(extension: string, from: Speaker, what: string, [key, said]: readonly unknown[]): void {
    if (typeof key !== 'string') return;
    if (what === 'answer') return this.answered(key, contextOf(extension, from.end), readAnswer(said));
    const port = this.ports.get(key);
    if (!port?.ends.has(contextOf(extension, from.end))) return;
    if (what === 'close') return this.end(port, 'extension');
    if (typeof said !== 'string') return;
    for (const { doc, at } of port.scripts) this.say(doc, 'post', ...at, said);
    if (from.end === 'worker') void this.stayAwake(extension);
  }

  /** The worlds of the extension's scripts in a tab that listen. */
  private inTab(extension: string, tabId: unknown, { frameId, documentId }: WhichFrame, what: 'message' | 'connect'): Array<{ doc: Doc; world: string }> {
    return [...this.docs.values()]
      .filter((doc) => this.there(doc) && doc.contents.id === tabId)
      .filter((doc) => (documentId === undefined || doc.id === documentId) && (frameId === undefined || frameNumber(doc.frame) === frameId))
      .flatMap((doc) => [...doc.listens.values()].filter(([of, , event]) => of === extension && event === what).map(([, world]) => ({ doc, world })));
  }

  private extensionAsSender(extension: string, from: Speaker): string {
    return JSON.stringify({ id: extension, url: from.url, origin: `chrome-extension://${extension}` });
  }

  /** chrome.tabs.sendMessage, for the scripts of the extension in that tab. */
  tellTab(extension: string, from: Speaker, tabId: unknown, text: string, which: WhichFrame): Promise<Answer> {
    const there = this.inTab(extension, tabId, which, 'message');
    if (there.length === 0) return Promise.resolve({ error: FAULTS.nobody });
    return new Promise((reply) => {
      const id = randomUUID();
      this.questions.set(id, { extension, asker: null, waiting: new Set(there.map(({ doc, world }) => worldIn(doc, extension, world))), later: false, since: Date.now(), reply });
      for (const { doc, world } of there) this.say(doc, 'message', extension, world, id, text, this.extensionAsSender(extension, from));
    });
  }

  /** chrome.tabs.connect, for the scripts of the extension in that tab. The extension has named the port. */
  connectTab(extension: string, from: Speaker, key: string, tabId: unknown, name: string, which: WhichFrame): boolean {
    const there = this.inTab(extension, tabId, which, 'connect');
    if (there.length === 0 || this.ports.has(key)) return false;
    const scripts = there.map(({ doc, world }): Port['scripts'][number] => ({ doc, at: [extension, world, key] }));
    const opener = from.end === 'worker' ? null : (this.deps.contents(from.end) ?? null);
    if (opener) this.watch(extension, opener);
    const port: Port = { key, extension, ends: new Map([[contextOf(extension, from.end), opener]]), scripts, known: Promise.resolve() };
    this.ports.set(key, port);
    for (const { doc, at } of scripts) {
      doc.ports.set(keyOf(at), port);
      this.say(doc, 'connect', ...at, name, this.extensionAsSender(extension, from));
    }
    if (from.end === 'worker') void this.stayAwake(extension);
    return true;
  }
}
