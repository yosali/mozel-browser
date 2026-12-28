// The user scripts of extensions in the main process (src/main/user-scripts.ts, user-script-messages.ts), over a stand-in
// for Electron's session, frames and workers: what is kept and put beside the pages, and who hears whom.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Extension, PreloadScriptRegistration, WebContents } from 'electron';
import type { Speaker } from '../src/main/user-script-messages.ts';
import { UserScripts } from '../src/main/user-scripts.ts';
import type { Answer } from '../src/shared/script-messages.ts';
import { FRAME_CHANNEL, sourcesIn } from '../src/shared/user-scripts.ts';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const MESSAGE = 'runtime.onUserScriptMessage';
const CONNECT = 'runtime.onUserScriptConnect';
const PORT = 'mozel.scriptPort';
const WORKER: Speaker = { end: 'worker', url: `chrome-extension://${ID}/worker.js` };
const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits for what comes once files are written. */
const until = async (there: () => boolean): Promise<void> => {
  for (let looks = 0; looks < 400 && !there(); looks += 1) await tick();
};

interface Frame {
  frameToken: string;
  frameTreeNodeId: number;
  parent: Frame | null;
  url: string;
  origin: string;
  gone: boolean;
  detached: boolean;
  heard: unknown[][];
  isDestroyed: () => boolean;
  send: (channel: string, ...said: unknown[]) => void;
  framesInSubtree: Frame[];
  executeJavaScript: (code: string) => Promise<unknown>;
}

/** Electron as far as user scripts go. `starts`: what the extension's worker does as it starts. */
function electron(starts: () => void = () => undefined) {
  const preloads = new Map<string, PreloadScriptRegistration>();
  const told: unknown[][] = [];
  const awake = { running: false, tasks: 0 };
  const listeners = new Map<string, Array<{ extensionId: string; host?: WebContents }>>();
  const worker = { scope: `chrome-extension://${ID}/`, isDestroyed: () => !awake.running, send: (channel: string, ...args: unknown[]) => void told.push([channel.replace('crx-', ''), ...args]), startTask: () => ((awake.tasks += 1), { end: () => (awake.tasks -= 1) }) };
  const serviceWorkers = Object.assign(new EventEmitter(), {
    startWorkerForScope: (scope: string) => {
      if (scope !== worker.scope) return Promise.reject(new Error('No service worker'));
      if (!awake.running) {
        awake.running = true;
        serviceWorkers.emit('running-status-changed', { versionId: 1, runningStatus: 'starting' });
        starts();
      }
      return Promise.resolve(worker);
    },
    getWorkerFromVersionID: () => worker,
  });
  const session = {
    serviceWorkers,
    registerPreloadScript: (script: PreloadScriptRegistration) => {
      if (script.matches?.includes('http://refused/*')) throw new Error("Invalid URL pattern 'http://refused/*'");
      assert.ok(existsSync(script.filePath), script.filePath);
      assert.ok(!preloads.has(script.id!), 'registered twice');
      preloads.set(script.id!, script);
    },
    unregisterPreloadScript: (id: string) => assert.ok(preloads.delete(id), id),
  };
  const ipc = new EventEmitter();
  let count = 0;
  const tabs = new Map<number, WebContents>();
  /** A tab that shows a page, with frames in it. */
  const tab = (url: string, ...inside: string[]): { id: number; contents: WebContents & EventEmitter; frames: Frame[]; say: (frame: Frame, ...said: unknown[]) => void } => {
    const frame = (address: string, parent: Frame | null): Frame => {
      count += 1;
      const one: Frame = { frameToken: `token-${count}`, frameTreeNodeId: 100 + count, parent, url: address, origin: new URL(address).origin, gone: false, detached: false, heard: [], isDestroyed: () => one.gone, send: (channel, ...said) => (assert.equal(channel, FRAME_CHANNEL), void one.heard.push(said)), framesInSubtree: [], executeJavaScript: (code) => Promise.resolve(`run by main: ${code}`) };
      return one;
    };
    const main = frame(url, null);
    const frames = [main, ...inside.map((address) => frame(address, main))];
    main.framesInSubtree = frames;
    const contents = Object.assign(new EventEmitter(), { id: (count += 1), session, isDestroyed: () => false, getURL: () => url, mainFrame: main, send: () => undefined }) as unknown as WebContents & EventEmitter;
    tabs.set(contents.id, contents);
    return { id: contents.id, contents, frames, say: (from, ...said) => void ipc.emit(FRAME_CHANNEL, { sender: contents, senderFrame: from }, ...said) };
  };
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mozel-user-scripts-'));
  const script = path.join(dir, 'frame.js');
  writeFileSync(script, '');
  const extension = (version = '1.0', more: object = {}): Extension => {
    const folder = path.join(dir, 'extension');
    mkdirSync(folder, { recursive: true });
    return { id: ID, name: 'Manager', version, path: folder, url: `chrome-extension://${ID}/`, manifest: { manifest_version: 3, permissions: ['userScripts', 'tabs'], host_permissions: ['*://*.example/'], ...more } } as unknown as Extension;
  };
  const make = (): UserScripts =>
    new UserScripts({ session: session as never, ipc: ipc as never, listeners, contents: (id) => tabs.get(id), dir: path.join(dir, 'kept'), script, tab: (id) => tabs.get(id) ?? null, describe: (contents) => ({ id: contents.id, url: contents.getURL(), title: 'A title' }) });
  const stop = (): void => {
    awake.running = false;
    serviceWorkers.emit('running-status-changed', { versionId: 1, runningStatus: 'stopped' });
  };
  /** The files beside the pages, but Mozel's own script, with where they stand. */
  const beside = (): Array<[string[], string]> => [...preloads.values()].filter((one) => one.filePath !== script).map((one) => [one.matches!, readFileSync(one.filePath, 'utf8')]);
  return { preloads, told, awake, listeners, tab, extension, make, stop, beside, script, dir, kept: path.join(dir, 'kept', ID) };
}
const js = [{ code: 'one' }];
const talks = async (scripts: UserScripts): Promise<void> => {
  await scripts.answer(ID, 'configureWorld', [{ messaging: true }]);
  await scripts.answer(ID, 'register', [[{ id: 'a', matches: ['*://*/*'], js }]]);
};

test('what an extension registers stands beside its pages, is there after a restart, and goes with an update', async () => {
  const e = electron();
  const first = e.make();
  await first.loaded(e.extension());
  await first.answer(ID, 'configureWorld', [{ messaging: true }]);
  assert.equal(e.preloads.size, 0, 'a configuration alone puts nothing beside a page');
  await first.answer(ID, 'register', [[{ id: 'a', matches: ['http://a.example/*'], js, runAt: 'document_start' }, { id: 'b', matches: ['http://b.example/*'], js: [{ code: 'two' }], world: 'MAIN' }]]);
  assert.deepEqual([...e.preloads.values()].filter((one) => one.filePath === e.script).map((one) => one.matches), [['*://*.example/*']], 'Mozel’s script stands where the extension may be');
  assert.deepEqual(e.beside().map(([where]) => where), [['*://*.example/*'], ['http://a.example/*'], ['http://b.example/*']]);
  assert.match(e.beside()[0]![1], /"worlds":\[\{"id":"","messaging":true,"number":20000\}\]/);
  assert.deepEqual(sourcesIn(e.beside()[1]![1]), [{ code: 'one', url: `chrome-extension://${ID}/user-script/a.js` }]);
  await first.answer(ID, 'update', [[{ id: 'a', runAt: 'document_end' }]]);
  await first.answer(ID, 'unregister', [{ ids: ['b'] }]);
  const left = [{ id: 'a', matches: ['http://a.example/*'], allFrames: false, runAt: 'document_end', world: 'USER_SCRIPT', js }];
  assert.deepEqual(await first.answer(ID, 'getScripts', []), left);
  assert.deepEqual(readdirSync(e.kept).length, 3, 'its list, the extension’s file and one script: nothing of what was before');
  first.unloaded(ID);
  assert.equal(e.preloads.size, 0);

  const second = e.make();
  await second.loaded(e.extension());
  assert.deepEqual(await second.answer(ID, 'getScripts', []), left);
  assert.deepEqual(await second.answer(ID, 'getWorldConfigurations', []), [{ messaging: true }]);
  assert.equal(e.beside().length, 2);
  second.unloaded(ID);

  const third = e.make();
  await third.loaded(e.extension('2.0'));
  assert.deepEqual([await third.answer(ID, 'getScripts', []), await third.answer(ID, 'getWorldConfigurations', []), e.preloads.size, readdirSync(e.kept)], [[], [], 0, ['index.json']]);
});

test('they run in Chrome’s order: those of a request by their ids, one that was changed last', async () => {
  const e = electron();
  const scripts = e.make();
  await scripts.loaded(e.extension());
  const one = (id: string): object => ({ id, matches: ['*://*/*'], js: [{ code: id }] });
  const order = async (of = scripts): Promise<string[]> => {
    const ids = ((await of.answer(ID, 'getScripts', [])) as Array<{ id: string }>).map(({ id }) => id);
    assert.deepEqual(e.beside().slice(1).map(([, text]) => sourcesIn(text)[0]!.code), ids);
    return ids;
  };
  await scripts.answer(ID, 'register', [[one('m'), one('z'), one('b')]]);
  await scripts.answer(ID, 'register', [[one('a')]]);
  assert.deepEqual(await order(), ['b', 'm', 'z', 'a']);
  await scripts.answer(ID, 'update', [[{ id: 'm', runAt: 'document_end' }]]);
  assert.deepEqual(await order(), ['b', 'z', 'a', 'm']);
  scripts.unloaded(ID);
  const again = e.make();
  await again.loaded(e.extension());
  assert.deepEqual(await order(again), ['a', 'b', 'm', 'z']);
});

test('an extension that is removed leaves nothing; added again while Mozel runs, its files are written again', async () => {
  const e = electron();
  const scripts = e.make();
  const there = e.extension();
  await scripts.loaded(there);
  await scripts.answer(ID, 'register', [[{ id: 'a', matches: ['*://*/*'], js }]]);
  await scripts.tidy([there.path]);
  scripts.unloaded(ID);
  await scripts.tidy([there.path]);
  assert.ok(existsSync(e.kept), 'one that is only off keeps what it has');
  await scripts.tidy([]);
  assert.ok(!existsSync(e.kept));
  await scripts.loaded(there);
  assert.deepEqual(await scripts.answer(ID, 'getScripts', []), []);
  await scripts.answer(ID, 'register', [[{ id: 'a', matches: ['*://*/*'], js }]]);
  assert.equal(e.beside().length, 2);
});

test('what the engine refuses changes nothing, and no file outside the extension’s folder is read', async () => {
  const e = electron();
  const scripts = e.make();
  await scripts.loaded(e.extension());
  await scripts.answer(ID, 'register', [[{ id: 'a', matches: ['http://a.example/*'], js }]]);
  await assert.rejects(scripts.answer(ID, 'register', [[{ id: 'b', matches: ['http://refused/*'], js }]]), /Invalid URL pattern/);
  writeFileSync(path.join(e.dir, 'secret.js'), 'secret');
  for (const file of ['../secret.js', '../../secret.js', 'nothing.js', '.']) await assert.rejects(scripts.answer(ID, 'register', [[{ id: 'c', matches: ['*://*/*'], js: [{ file }] }]]), { message: `Could not load javascript '${file}' for script.` });
  assert.deepEqual(((await scripts.answer(ID, 'getScripts', [])) as Array<{ id: string }>).map((one) => one.id), ['a']);
  assert.equal(e.beside().length, 2);
  assert.throws(() => scripts.answer('b'.repeat(32), 'getScripts', []), /does not ask/);
  const older = e.make();
  await older.loaded(e.extension('1.0', { manifest_version: 2 }));
  assert.throws(() => older.answer(ID, 'getScripts', []), /does not ask/);
});

test('a page’s script is heard by whoever of the extension listens; its worker is started for it', async () => {
  const e = electron(() => void setTimeout(() => e.listeners.set(MESSAGE, [{ extensionId: ID }]), 20));
  const scripts = e.make();
  await scripts.loaded(e.extension());
  await talks(scripts);
  const { frames, say, id, contents } = e.tab('http://a.example/page', 'http://b.example/framed');
  const [page, framed] = frames as [Frame, Frame];
  say(page, 'send', ID, '', 'm1', '"too early"');
  say(page, 'here');
  say(framed, 'here');
  say(page, 'send', ID, '', 'm1', '{"x":1}');
  await tick(60);
  assert.equal(e.told.length, 1);
  const [[event, question, text, sender]] = e.told as [[string, string, string, Record<string, unknown>]];
  assert.deepEqual([event, text], [MESSAGE, '{"x":1}']);
  assert.deepEqual({ ...sender, documentId: '' }, { id: ID, url: 'http://a.example/page', origin: 'http://a.example', frameId: 0, documentId: '', documentLifecycle: 'active', tab: { id, url: 'http://a.example/page', title: 'A title' } });
  assert.equal(e.awake.tasks, 1, 'it stays awake while it is asked');
  scripts.talk(ID, { end: 5, url: '' }, 'answer', [question, { value: '"from one who was not asked"' }]);
  scripts.talk(ID, WORKER, 'answer', [question, { value: '"yes"' }]);
  scripts.talk(ID, WORKER, 'answer', [question, { value: '"twice"' }]);
  assert.deepEqual(page.heard, [['answer', ID, '', 'm1', '{"value":"\\"yes\\""}']]);
  // Two are asked, a page of the extension's and the worker: silence is said when both are silent.
  const own = Object.assign(new EventEmitter(), { id: 900, isDestroyed: () => false, getURL: () => `chrome-extension://${ID}/popup.html`, send: () => undefined }) as unknown as WebContents & EventEmitter;
  const elsewhere = { id: 901, isDestroyed: () => false, getURL: () => 'https://example.com/' } as unknown as WebContents;
  e.listeners.set(MESSAGE, [{ extensionId: ID }, { extensionId: ID, host: own }, { extensionId: ID, host: elsewhere }, { extensionId: 'p'.repeat(32) }]);
  say(framed, 'send', ID, '', 'm2', '1');
  await tick();
  const second = (e.told.at(-1) as string[])[1];
  assert.equal((e.told.at(-1) as Array<{ frameId: number }>)[3]!.frameId, framed.frameTreeNodeId);
  scripts.talk(ID, WORKER, 'answer', [second, { none: true }]);
  assert.deepEqual(framed.heard, []);
  own.emit('destroyed');
  assert.deepEqual(framed.heard, [['answer', ID, '', 'm2', '{"none":true}']]);
  // The worker says nothing, and stops.
  say(page, 'send', ID, '', 'm3', '1');
  await tick();
  own.emit('destroyed');
  assert.equal(page.heard.length, 1);
  e.stop();
  assert.deepEqual(page.heard.at(-1), ['answer', ID, '', 'm3', '{"none":true}']);
  contents.emit('destroyed');
});

test('the last words of a page are heard, after it has said that it goes; nothing waits for an answer to them', async () => {
  const e = electron(() => void setTimeout(() => e.listeners.set(MESSAGE, [{ extensionId: ID }]), 20));
  e.listeners.set(CONNECT, [{ extensionId: ID }]);
  const scripts = e.make();
  await scripts.loaded(e.extension());
  await talks(scripts);
  const { frames, say, id } = e.tab('http://a.example/');
  const page = frames[0]!;
  say(page, 'here');
  say(page, 'listens', ID, '', 'message', 'yes');
  say(page, 'open', ID, '', 'p1', 'line');
  await tick();
  say(page, 'gone');
  assert.match(((await (scripts.talk(ID, WORKER, 'toTab', [id, '1', {}]) as Promise<Answer>)) as { error: string }).error, /Receiving end/, 'it is told nothing any more');
  page.detached = true;
  say(page, 'send', ID, '', 'm1', '"bye"');
  say(page, 'post', ID, '', 'p1', '"bye"');
  page.gone = true;
  await tick(150);
  const [message] = e.told.filter(([event]) => event === MESSAGE);
  assert.deepEqual([message![2], (message![3] as { documentLifecycle: string }).documentLifecycle], ['"bye"', 'pending_deletion']);
  assert.deepEqual(e.told.filter(([event]) => event === PORT).map(([, , ...rest]) => rest), [['post', '"bye"'], ['closed', null]]);
  scripts.talk(ID, WORKER, 'answer', [message![1], { value: '1' }]);
  assert.deepEqual(page.heard, []);
});

test('what was meant for a page is not said to the one that follows it in its frame', async () => {
  const e = electron();
  for (const event of [MESSAGE, CONNECT]) e.listeners.set(event, [{ extensionId: ID }]);
  const scripts = e.make();
  await scripts.loaded(e.extension());
  await talks(scripts);
  const { frames, say } = e.tab('http://a.example/');
  const frame = frames[0]!;
  /** A question and a port of the page that is there now, and what the extension says to both. */
  const speak = async (): Promise<() => void> => {
    say(frame, 'here');
    say(frame, 'open', ID, '', 'p1', 'line');
    say(frame, 'send', ID, '', 'm1', '1');
    await tick();
    const [port, question] = [CONNECT, MESSAGE].map((event) => (e.told.findLast(([one]) => one === event) as string[])[1]);
    return () => {
      scripts.talk(ID, WORKER, 'answer', [question, { value: '"for the first"' }]);
      scripts.talk(ID, WORKER, 'post', [port, '"for the first"']);
    };
  };
  // In the same process the frame stays the engine's; its new page says that it is here.
  const first = await speak();
  say(frame, 'gone');
  const second = await speak();
  first();
  assert.deepEqual(frame.heard, []);
  // For a page of another process Electron's object for the frame goes on with the new one.
  const { frameToken } = frame;
  frame.frameToken += ' of another process';
  second();
  assert.deepEqual(frame.heard, []);
  frame.frameToken = frameToken;
});

test('a page speaks only where the extension has scripts that may; nobody else’s word is taken', async () => {
  const e = electron();
  const scripts = e.make();
  await scripts.loaded(e.extension());
  const { frames, say, contents } = e.tab('http://a.example/');
  const page = frames[0]!;
  say(page, 'here');
  const refused = async (): Promise<unknown> => {
    page.heard.length = 0;
    say(page, 'send', ID, '', 'm', '1');
    await until(() => page.heard.length > 0);
    return (page.heard.at(-1))?.[4];
  };
  const gone = '{"error":"Extension context invalidated."}';
  assert.equal(await refused(), gone, 'it has registered nothing');
  await scripts.answer(ID, 'register', [[{ id: 'a', matches: ['*://*/*'], js }]]);
  assert.equal(await refused(), gone, 'its world has no messages');
  await scripts.answer(ID, 'configureWorld', [{ messaging: true }]);
  assert.match(String(await refused()), /Receiving end does not exist/);
  page.url = 'http://elsewhere.test/';
  assert.equal(await refused(), gone, 'the extension may not reach that site');
  page.url = 'http://a.example/';
  page.heard.length = 0;
  say(page, 'send', ID, '', 'm', { not: 'a text' });
  say(page, 'answer', ID, '', 'x', 'no json');
  say(page, 'post', ID, '', 'no port', '1');
  (contents as unknown as { session: object }).session = {};
  say(page, 'send', ID, '', 'm', '1');
  await tick(20);
  assert.deepEqual([page.heard, e.told], [[], []]);
});

test('a port: the extension hears of it first, and it ends with either side', async () => {
  const e = electron();
  e.listeners.set(CONNECT, [{ extensionId: ID }]);
  const scripts = e.make();
  await scripts.loaded(e.extension());
  await talks(scripts);
  const { frames, say, contents } = e.tab('http://a.example/');
  const page = frames[0]!;
  say(page, 'here');
  say(page, 'open', ID, '', 'p1', 'line');
  say(page, 'post', ID, '', 'p1', '1');
  say(page, 'post', ID, '', 'p1', '2');
  await tick();
  const key = (e.told[0] as string[])[1]!;
  assert.deepEqual(e.told.map(([event, , ...rest]) => [event, ...rest].slice(0, 3)), [[CONNECT, 'line', (e.told[0] as unknown[])[3]], [PORT, 'post', '1'], [PORT, 'post', '2']]);
  scripts.talk(ID, { end: 7, url: '' }, 'post', [key, '"not from one who has it"']);
  scripts.talk('p'.repeat(32), WORKER, 'post', [key, '"nor from another"']);
  scripts.talk(ID, WORKER, 'post', [key, '"back"']);
  assert.deepEqual(page.heard, [['post', ID, '', 'p1', '"back"']]);
  say(page, 'close', ID, '', 'p1');
  await tick();
  assert.deepEqual(e.told.at(-1), [PORT, key, 'closed', null]);
  // The document goes; its process goes.
  for (const go of [() => say(page, 'gone'), () => ((page.gone = true), void contents.emit('render-process-gone'))]) {
    say(page, 'here');
    say(page, 'open', ID, '', 'p1', 'line');
    await tick();
    const open = (e.told.at(-1) as string[])[1];
    go();
    await tick(120);
    assert.deepEqual(e.told.at(-1), [PORT, open, 'closed', null]);
    page.gone = false;
  }
  // The worker goes, and the extension.
  say(page, 'here');
  page.heard.length = 0;
  say(page, 'open', ID, '', 'p1', 'line');
  await tick();
  e.stop();
  assert.deepEqual(page.heard, [['closed', ID, '', 'p1', null]]);
  say(page, 'open', ID, '', 'p2', 'line');
  await tick();
  scripts.unloaded(ID);
  assert.deepEqual(page.heard.at(-1), ['closed', ID, '', 'p2', null]);
});

test('the extension speaks to the scripts of a tab: in the frames it names, in worlds that listen', async () => {
  const e = electron();
  const scripts = e.make();
  await scripts.loaded(e.extension());
  await talks(scripts);
  await scripts.answer(ID, 'configureWorld', [{ worldId: 'two\nlines', messaging: true }]);
  const { frames, say, id } = e.tab('http://a.example/', 'http://b.example/');
  const [page, framed] = frames as [Frame, Frame];
  const tell = (which: object = {}): Promise<Answer> => scripts.talk(ID, WORKER, 'toTab', [id, '"hello"', which]) as Promise<Answer>;
  for (const frame of frames) say(frame, 'here');
  assert.match(((await tell()) as { error: string }).error, /Receiving end/);
  say(page, 'listens', ID, '', 'message', 'yes');
  say(framed, 'listens', ID, 'two\nlines', 'message', 'yes');
  const answer = tell({ frameId: framed.frameTreeNodeId });
  assert.deepEqual([page.heard.length, framed.heard.length], [0, 1]);
  const [kind, , world, question, text, sender] = framed.heard[0] as string[];
  assert.deepEqual([kind, world, text, JSON.parse(sender!)], ['message', 'two\nlines', '"hello"', { id: ID, url: WORKER.url, origin: `chrome-extension://${ID}` }]);
  say(page, 'answer', ID, '', question, '{"value":"\\"not asked\\""}');
  say(framed, 'answer', ID, 'two\nlines', question, '{"value":"1"}');
  assert.deepEqual(await answer, { value: '1' });
  const both = tell();
  say(page, 'gone');
  const last = (framed.heard.at(-1) as string[])[3];
  say(framed, 'answer', ID, 'two\nlines', last, '{"none":true}');
  assert.deepEqual(await both, { none: true });
  say(framed, 'listens', ID, 'two\nlines', 'message', '');
  assert.match(((await tell()) as { error: string }).error, /Receiving end/);
  const key = '01234567-89ab-cdef-0123-456789abcdef';
  const connect = (): unknown => scripts.talk(ID, WORKER, 'connectTab', [key, id, 'down', {}]);
  assert.equal(connect(), false);
  say(framed, 'listens', ID, '', 'connect', 'yes');
  assert.deepEqual([connect(), connect()], [true, false], 'a name is taken once');
  assert.deepEqual((framed.heard.at(-1) as unknown[]).slice(0, 5), ['connect', ID, '', key, 'down']);
  say(framed, 'post', ID, '', key, '"up"');
  await tick();
  assert.deepEqual(e.told.at(-1), [PORT, key, 'post', '"up"']);
});

test('execute runs in the frames it names, by Mozel’s script where it stands and by main in the page’s world elsewhere', async () => {
  const e = electron();
  const scripts = e.make();
  await scripts.loaded(e.extension());
  const { frames, say, id } = e.tab('http://a.example/', 'http://b.example/', 'http://elsewhere.test/');
  const [page, framed] = frames as [Frame, Frame];
  const execute = (more: object, target: object = {}): Promise<Array<Record<string, unknown>>> => scripts.answer(ID, 'execute', [{ js, target: { tabId: id, ...target }, ...more }]) as Promise<Array<Record<string, unknown>>>;
  assert.deepEqual((await execute({ world: 'MAIN', injectImmediately: true })).map((one) => one['result']), ['run by main: one']);
  assert.equal(e.preloads.size, 0, 'the page’s own world needs nothing beside it');
  say(framed, 'here');
  const asked = execute({ worldId: 'new' }, { frameIds: [framed.frameTreeNodeId] });
  await until(() => framed.heard.length > 0);
  const [kind, run, what] = framed.heard[0] as [string, string, { site: { worlds: Array<{ id: string; number: number }> }; world: string; js: unknown; soon: boolean }];
  assert.deepEqual([kind, what.world, what.js, what.soon, what.site.worlds.find((one) => one.id === 'new')?.number], ['run', 'new', [{ code: 'one', url: `chrome-extension://${ID}/user-script/execute.js` }], false, 20_001]);
  assert.ok(e.preloads.size > 0, 'from now on Mozel’s script is there');
  say(page, 'ran', run, 'from another frame');
  say(framed, 'ran', run, { a: 1 });
  const [result] = await asked;
  assert.deepEqual([result!['frameId'], result!['result']], [framed.frameTreeNodeId, { a: 1 }]);
  assert.match(String(result!['documentId']), /^[0-9A-F]{32}$/);
  framed.send = (_channel, ...said) => void setTimeout(() => say(framed, 'ran', said[1], 'by Mozel’s script'));
  assert.deepEqual((await execute({ world: 'MAIN' }, { allFrames: true })).map((one) => one['result']), ['run by main: one', 'by Mozel’s script'], 'the frame it may not reach is left out');
  await assert.rejects(execute({}, { frameIds: [frames[2]!.frameTreeNodeId] }), { message: 'Cannot access contents of url "http://elsewhere.test/". Extension manifest must request permission to access this host.' });
  const blank = e.tab('http://a.example/', 'about:blank', 'chrome-extension://p/ui.html');
  assert.deepEqual((await execute({ world: 'MAIN' }, { tabId: blank.id, allFrames: true })).map((one) => one['frameId']), [0, blank.frames[1]!.frameTreeNodeId], 'a frame without an address is its page’s, one of an extension’s is not');
  await assert.rejects(execute({}, { frameIds: [1] }), { message: `No frame with id 1 in tab with id ${id}` });
  await assert.rejects(execute({}, { tabId: 12_345 }), { message: 'No tab with id: 12345' });
});
