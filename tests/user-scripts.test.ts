// chrome.userScripts as data (src/shared/user-scripts.ts): requests as Chromium reads them, the pages a script is put
// beside, and the files that carry it there. That they run is seen in the browser itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readPatterns } from '../src/shared/match-pattern.ts';
import { changedScripts, configured, everywhereIn, goingIds, idsOf, injectionOf, newScripts, QUEUE, reaches, scriptFile, siteFile, sourcesIn, wherePages, type Queued, type UserScript } from '../src/shared/user-scripts.ts';

const js = [{ code: '1' }];
const all = { matches: ['*://*/*'], js };
const STORE = ['https://chromewebstore.google.com/*', 'https://chrome.google.com/webstore*'];

test('a script comes back with its defaults; what an update does not name stays', () => {
  const [plain, full] = newScripts([{ id: 'plain', ...all }, { id: 'full', ...all, excludeMatches: ['*://a.example/*'], includeGlobs: ['*x*'], excludeGlobs: ['*y*'], allFrames: true, runAt: 'document_start', worldId: 'mine', js: [{ code: '1' }, { file: 'a.js' }] }], new Set());
  assert.deepEqual(plain, { id: 'plain', ...all, allFrames: false, runAt: 'document_idle', world: 'USER_SCRIPT' });
  assert.deepEqual(full, { id: 'full', matches: ['*://*/*'], excludeMatches: ['*://a.example/*'], includeGlobs: ['*x*'], excludeGlobs: ['*y*'], allFrames: true, runAt: 'document_start', world: 'USER_SCRIPT', worldId: 'mine', js: [{ code: '1' }, { file: 'a.js' }] });
  const there = new Map<string, UserScript>([['plain', plain], ['full', full]]);
  const [changed] = changedScripts([{ id: 'full', matches: ['http://b.example/*'], excludeMatches: [], worldId: '' }], there);
  assert.deepEqual(changed, { id: 'full', matches: ['http://b.example/*'], includeGlobs: ['*x*'], excludeGlobs: ['*y*'], allFrames: true, runAt: 'document_start', world: 'USER_SCRIPT', js: full.js });
  assert.equal(changed.js, full.js, 'its code need not be written again');
});

test('what is wrong with a request is said in Chromium’s words', () => {
  const register = (...scripts: object[]) => () => newScripts(scripts, new Set(['taken']));
  const cases: Array<[() => unknown, string]> = [
    [register({ id: '', ...all }), "Script's ID must not be empty"],
    [register({ id: '_x', ...all }), "Script's ID '_x' must not start with '_'"],
    [register({ id: 'taken', ...all }), "Duplicate script ID 'taken'"],
    [register({ id: 'x', ...all }, { id: 'x', ...all }), "Duplicate script ID 'x'"],
    [register({ id: 'x', js }), "User script with ID 'x' must specify 'matches'."],
    [register({ id: 'x', matches: ['*://*/*'] }), "User script with ID 'x' must specify at least one js source."],
    [register({ id: 'x', matches: ['*://*/*'], js: [] }), "User script with ID 'x' must specify at least one js source."],
    [register({ id: 'x', matches: ['*://*/*'], js: [{}] }), "User script with ID 'x' must specify exactly one of 'code' or 'file' as a js source."],
    [register({ id: 'x', matches: [], js }), "Script with ID 'x' must specify at least one match."],
    [register({ id: 'x', matches: ['*://*/*', 'x'], js }), "Script with ID 'x' has invalid value for matches[1]: Missing scheme separator."],
    [register({ id: 'x', ...all, excludeMatches: ['http://a'] }), "Script with ID 'x' has invalid value for exclude_matches[0]: Empty path."],
    [register({ id: 'x', ...all, world: 'MAIN', worldId: 'y' }), 'World ID can only be specified for USER_SCRIPT worlds.'],
    [register({ id: 'x', ...all, worldId: '_y' }), "World IDs beginning with '_' are reserved."],
    [register({ id: 'x', ...all, worldId: 'y'.repeat(257) }), 'World IDs must be at most 256 characters.'],
    [register({ id: 'x', ...all, world: 'ISOLATED' }), "Invalid value for 'world'."],
    [register({ id: 'x', ...all, runAt: 'later' }), "Invalid value for 'runAt'."],
    [register({ id: 'x', ...all, matches: 'http://a/*' }), "Invalid value for 'matches'."],
    [() => newScripts({ id: 'x' }, new Set()), "Invalid value for 'scripts'."],
    [() => changedScripts([{ id: 'x', ...all }], new Map()), "Script with ID 'x' does not exist or is not fully registered"],
    [() => goingIds({ ids: ['taken', 'x'] }, ['taken']), "Nonexistent script ID 'x'"],
    [() => injectionOf({ js: [], target: { tabId: 1 } }), 'User script must specify at least one js source.'],
    [() => injectionOf({ js, target: { tabId: 1, allFrames: true, frameIds: [0] } }), "Cannot specify 'allFrames' if either 'frameIds' or 'documentIds' is specified."],
    [() => injectionOf({ js, target: { tabId: 1, frameIds: [0], documentIds: ['A'] } }), "Cannot specify both 'frameIds' and 'documentIds'."],
    [() => injectionOf({ js, target: {} }), "Invalid value for 'tabId'."],
    [() => injectionOf({ js, target: { tabId: 1, documentIds: ['x'] } }), 'Invalid document id x'],
  ];
  for (const [run, words] of cases) assert.throws(run, { message: words }, words);
});

test('filters, worlds and injections', () => {
  assert.equal(idsOf(undefined), null);
  assert.equal(idsOf({}), null);
  assert.deepEqual(idsOf({ ids: [] }), []);
  assert.deepEqual(goingIds(undefined, ['a', 'b']), ['a', 'b']);
  assert.deepEqual(goingIds({ ids: [] }, ['a', 'b']), []);
  assert.deepEqual(configured({ messaging: true }, () => undefined), { id: '', messaging: true });
  assert.deepEqual(configured({ worldId: 'w', csp: 'x' }, () => ({ id: 'w', messaging: true })), { id: 'w', csp: 'x', messaging: true });
  assert.deepEqual(injectionOf({ js, target: { tabId: 7 } }), { js, world: 'USER_SCRIPT', worldId: '', soon: false, tabId: 7, allFrames: false });
  assert.deepEqual(injectionOf({ js, world: 'MAIN', injectImmediately: true, target: { tabId: 7, frameIds: [0, 9, 0] } }), { js, world: 'MAIN', worldId: '', soon: true, tabId: 7, allFrames: false, frameIds: [0, 9] });
});

test('the pages a script is put beside: the web’s alone, never the store’s, and those its globs add', () => {
  const script = (more: object): UserScript => newScripts([{ id: 'x', js, ...more }], new Set())[0]!;
  assert.deepEqual(wherePages(script({ matches: ['<all_urls>'] })), [{ matches: ['http://*/*', 'https://*/*'], excludeMatches: STORE }]);
  assert.deepEqual(wherePages(script({ matches: ['file:///*'] })), [], 'Mozel gives no extension a file');
  assert.deepEqual(wherePages(script({ matches: ['http://a.example/*'], excludeMatches: ['*://*/not'], includeGlobs: ['*b?example*'], excludeGlobs: ['*z*'] })), [
    { matches: ['http://a.example/*'], excludeMatches: ['*://*/not', ...STORE], excludeGlobs: ['*z*'] },
    { matches: ['http://*/*', 'https://*/*'], excludeMatches: ['*://*/not', ...STORE, 'http://a.example/*'], includeGlobs: ['*b?example*'], excludeGlobs: ['*z*'] },
  ]);
  assert.equal(wherePages(script({ matches: ['<all_urls>'], includeGlobs: ['*x*'] })).length, 1, 'globs add nothing to every page');
  assert.equal(everywhereIn(['file:///*']), null);
  const everywhere = readPatterns(['<all_urls>']);
  assert.deepEqual(['https://example.com/', 'https://chromewebstore.google.com/detail/x', 'https://chrome.google.com/webstore/detail/x', 'https://chrome.google.com/'].map((one) => reaches(everywhere, one)), [true, false, false, true]);
});

test('the files say what they carry, in any order, and a script’s code lies in a comment whatever is in it', () => {
  const code = '/* a comment */ "\\u2028", `${1}`, "*/", "ü", "\u2028" // ends */';
  const head = { extension: 'x', runAt: 'document_start', allFrames: true, world: null } as const;
  const file = scriptFile(head, [{ code, url: 'chrome-extension://x/user-script/a.js' }, { code: '', url: 'b' }]);
  const site = { extension: 'x', name: 'A “name” */', hosts: ['<all_urls>'], worlds: [{ id: '__proto__', messaging: true, number: 20_000 }] };
  assert.deepEqual(sourcesIn(file), [{ code, url: 'chrome-extension://x/user-script/a.js' }, { code: '', url: 'b' }]);
  const run = (files: string[], shelf?: object): Queued[] => {
    const heard: Queued[] = [];
    const context = vm.createContext({});
    if (shelf) vm.runInContext(`globalThis[Symbol.for(${JSON.stringify(QUEUE)})] = { push: (one) => heard(one) }`, Object.assign(context, { heard: (one: Queued) => void heard.push(one) }));
    for (const one of files) vm.runInContext(one, context);
    return shelf ? heard : (vm.runInContext(`globalThis[Symbol.for(${JSON.stringify(QUEUE)})]`, context) as Queued[]);
  };
  for (const [first, second] of [run([file, siteFile(site)]), run([file, siteFile(site)], {})]) {
    assert.ok(first && 'script' in first && second && 'site' in second);
    assert.deepEqual({ ...first.script }, head);
    assert.equal(first.source(), undefined, 'the code does not run with the file');
    assert.equal(sourcesIn(String(first.source))[0]!.code, code);
    assert.deepEqual(JSON.parse(JSON.stringify(second.site)), site);
  }
});
