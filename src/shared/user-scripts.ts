// chrome.userScripts, what of it is only data: how a request is read (with Chromium's words for what is wrong with it,
// extensions/browser/api/user_scripts), which pages a script asks for, and the files that carry the scripts to a page
// (main/user-scripts.ts writes them, preload/user-script-frame.ts runs them). Pure.

import { ALL_URLS, matchesAny, readPattern, readPatterns, type MatchPattern } from './match-pattern.ts';

type RunAt = 'document_start' | 'document_end' | 'document_idle';
type World = 'MAIN' | 'USER_SCRIPT';
/** Exactly one of the two. */
export interface ScriptSource {
  code?: string;
  file?: string;
}

/** A registered script as `getScripts` gives it back, its defaults written out. */
export interface UserScript {
  id: string;
  matches: string[];
  excludeMatches?: string[];
  includeGlobs?: string[];
  excludeGlobs?: string[];
  allFrames: boolean;
  runAt: RunAt;
  world: World;
  /** The world among the extension's own; without one, its default world. */
  worldId?: string;
  js: ScriptSource[];
}

/** How a world of an extension's scripts is made (`configureWorld`). `id` is '' for the default one. */
export interface WorldConfig {
  id: string;
  csp?: string;
  messaging: boolean;
}

export interface Injection {
  js: ScriptSource[];
  world: World;
  worldId: string;
  soon: boolean;
  tabId: number;
  allFrames: boolean;
  frameIds?: number[];
  documentIds?: string[];
}

const RUN_AT: ReadonlySet<unknown> = new Set<RunAt>(['document_start', 'document_end', 'document_idle']);
const WORLDS: ReadonlySet<unknown> = new Set<World>(['MAIN', 'USER_SCRIPT']);
const MAX_WORLD_ID = 256;
export const MAX_WORLDS = 100;

// ----- requests -------------------------------------------------------------------------------------------

type Record_ = Record<string, unknown>;
const wrong = (what: string): Error => new Error(`Invalid value for ${what}.`);
const absent = (value: unknown): value is null | undefined => value === undefined || value === null;

function record(value: unknown, what: string): Record_ {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw wrong(what);
  return value as Record_;
}
function list<T>(value: unknown, what: string, type: 'string' | 'number'): T[] | undefined {
  if (absent(value)) return undefined;
  if (!Array.isArray(value) || value.some((one) => typeof one !== type)) throw wrong(`'${what}'`);
  return value as T[];
}
function flag(value: unknown, what: string): boolean | undefined {
  if (!absent(value) && typeof value !== 'boolean') throw wrong(`'${what}'`);
  return value ?? undefined;
}
function text(value: unknown, what: string): string | undefined {
  if (!absent(value) && typeof value !== 'string') throw wrong(`'${what}'`);
  return value ?? undefined;
}
function oneOf<T extends string>(value: unknown, what: string, values: ReadonlySet<unknown>): T | undefined {
  if (!absent(value) && !values.has(value)) throw wrong(`'${what}'`);
  return (value as T | null) ?? undefined;
}

/** `where` begins a sentence about the sources: "User script with ID 'x'", or "User script" of one that has none. */
function sources(value: unknown, where: string): ScriptSource[] {
  if (!absent(value) && !Array.isArray(value)) throw wrong(`'js'`);
  if (absent(value) || value.length === 0) throw new Error(`${where} must specify at least one js source.`);
  return value.map((one) => {
    const { code, file } = record(one, `'js'`);
    if (absent(code) === absent(file)) throw new Error(`${where} must specify exactly one of 'code' or 'file' as a js source.`);
    return absent(code) ? { file: text(file, 'file')! } : { code: text(code, 'code')! };
  });
}

/** A world's name as it was asked for, '' for the default one. */
export function worldName(value: unknown, world: World = 'USER_SCRIPT'): string {
  const name = text(value, 'worldId');
  if (name === undefined) return '';
  if (world !== 'USER_SCRIPT') throw new Error('World ID can only be specified for USER_SCRIPT worlds.');
  if (name.startsWith('_')) throw new Error("World IDs beginning with '_' are reserved.");
  if (name.length > MAX_WORLD_ID) throw new Error('World IDs must be at most 256 characters.');
  return name;
}

function idOf(value: unknown): string {
  if (typeof value !== 'string') throw wrong(`'id'`);
  if (value === '') throw new Error("Script's ID must not be empty");
  if (value.startsWith('_')) throw new Error(`Script's ID '${value}' must not start with '_'`);
  return value;
}

/** The scripts of a request, each under an id of its own that is not among `there`. */
function withIds(value: unknown, there: ReadonlySet<string>): Array<[id: string, asked: Record_]> {
  if (!Array.isArray(value)) throw wrong(`'scripts'`);
  const ids = new Set(there);
  return value.map((one) => {
    const asked = record(one, `'scripts'`);
    const id = idOf(asked['id']);
    if (ids.has(id)) throw new Error(`Duplicate script ID '${id}'`);
    ids.add(id);
    return [id, asked];
  });
}

/** A script from what was asked for it; `before` is what an update leaves as it was. */
function scriptOf(id: string, asked: Record_, before?: UserScript): UserScript {
  const matches = list<string>(asked['matches'], 'matches', 'string') ?? before?.matches;
  if (!matches) throw new Error(`User script with ID '${id}' must specify 'matches'.`);
  const js = absent(asked['js']) && before ? before.js : sources(asked['js'], `User script with ID '${id}'`);
  const world = oneOf<World>(asked['world'], 'world', WORLDS) ?? before?.world ?? 'USER_SCRIPT';
  const worldId = worldName(asked['worldId'] ?? before?.worldId, world);
  const patterns = { matches, excludeMatches: list<string>(asked['excludeMatches'], 'excludeMatches', 'string') ?? before?.excludeMatches ?? [] };
  if (matches.length === 0) throw new Error(`Script with ID '${id}' must specify at least one match.`);
  for (const [name, said] of [['matches', patterns.matches], ['exclude_matches', patterns.excludeMatches]] as const) {
    said.forEach((pattern, at) => {
      const fault = readPattern(pattern);
      if (typeof fault === 'string') throw new Error(`Script with ID '${id}' has invalid value for ${name}[${at}]: ${fault}`);
    });
  }
  const globs = (name: 'includeGlobs' | 'excludeGlobs'): object => {
    const said = list<string>(asked[name], name, 'string') ?? before?.[name] ?? [];
    return said.length > 0 ? { [name]: said } : {};
  };
  return {
    id,
    matches,
    ...(patterns.excludeMatches.length > 0 ? { excludeMatches: patterns.excludeMatches } : {}),
    ...globs('includeGlobs'),
    ...globs('excludeGlobs'),
    allFrames: flag(asked['allFrames'], 'allFrames') ?? before?.allFrames ?? false,
    runAt: oneOf<RunAt>(asked['runAt'], 'runAt', RUN_AT) ?? before?.runAt ?? 'document_idle',
    world,
    ...(worldId ? { worldId } : {}),
    js,
  };
}

/** `register`: the scripts asked for, none of them under an id that is taken. */
export const newScripts = (asked: unknown, taken: ReadonlySet<string>): UserScript[] => withIds(asked, taken).map(([id, one]) => scriptOf(id, one));

/** `update`: the scripts as they are from now on. What a request does not name stays. */
export const changedScripts = (asked: unknown, there: ReadonlyMap<string, UserScript>): UserScript[] =>
  withIds(asked, new Set()).map(([id, one]) => {
    const before = there.get(id);
    if (!before) throw new Error(`Script with ID '${id}' does not exist or is not fully registered`);
    return scriptOf(id, one, before);
  });

/** The ids a filter names (`getScripts`, `unregister`); null for every script. */
export const idsOf = (filter: unknown): string[] | null => (absent(filter) ? null : (list<string>(record(filter, `'filter'`)['ids'], 'ids', 'string') ?? null));

/** `unregister`: the ids to go; one that is not there, or cannot be, fails the whole request. */
export function goingIds(filter: unknown, there: Iterable<string>): string[] {
  const all = new Set(there);
  const ids = idsOf(filter)?.map(idOf) ?? [...all];
  for (const id of ids) if (!all.has(id)) throw new Error(`Nonexistent script ID '${id}'`);
  return ids;
}

/** `configureWorld`: the world as it is from now on. What a request does not name stays. */
export function configured(asked: unknown, before: (id: string) => WorldConfig | undefined): WorldConfig {
  const said = record(asked, `'properties'`);
  const id = worldName(said['worldId']);
  const was = before(id);
  const csp = text(said['csp'], 'csp') ?? was?.csp;
  return { id, ...(csp === undefined ? {} : { csp }), messaging: flag(said['messaging'], 'messaging') ?? was?.messaging ?? false };
}

/** `execute`: what is to run, and where. */
export function injectionOf(asked: unknown): Injection {
  const said = record(asked, `'injection'`);
  const js = sources(said['js'], 'User script');
  const world = oneOf<World>(said['world'], 'world', WORLDS) ?? 'USER_SCRIPT';
  const worldId = worldName(said['worldId'], world);
  const target = record(said['target'], `'target'`);
  const { tabId } = target;
  if (typeof tabId !== 'number') throw wrong(`'tabId'`);
  const frameIds = list<number>(target['frameIds'], 'frameIds', 'number');
  const documentIds = list<string>(target['documentIds'], 'documentIds', 'string');
  const allFrames = flag(target['allFrames'], 'allFrames') ?? false;
  if (allFrames && (frameIds ?? documentIds)) throw new Error("Cannot specify 'allFrames' if either 'frameIds' or 'documentIds' is specified.");
  if (frameIds && documentIds) throw new Error("Cannot specify both 'frameIds' and 'documentIds'.");
  for (const id of documentIds ?? []) if (!/^[0-9A-F]{32}$/.test(id)) throw new Error(`Invalid document id ${id}`);
  const once = <T>(ids: T[]): T[] => [...new Set(ids)];
  return { js, world, worldId, soon: flag(said['injectImmediately'], 'injectImmediately') ?? false, tabId, allFrames, ...(frameIds ? { frameIds: once(frameIds) } : {}), ...(documentIds ? { documentIds: once(documentIds) } : {}) };
}

// ----- pages ------------------------------------------------------------------------------------------------

/** The filters Electron takes for a script that stands beside pages. */
export interface Where {
  matches: string[];
  excludeMatches: string[];
  includeGlobs?: string[];
  excludeGlobs?: string[];
}

const WEB = ['http://*/*', 'https://*/*'];
/** No script of an extension's runs where extensions come from, as in Chrome. */
const STORE = ['https://chromewebstore.google.com/*', 'https://chrome.google.com/webstore*'];
const STORE_PATTERNS = readPatterns(STORE);
/** Whether scripts of an extension that may reach `patterns` may run on the page at `address`. */
export const reaches = (patterns: readonly MatchPattern[], address: string): boolean => matchesAny(patterns, address) && !matchesAny(STORE_PATTERNS, address);

/** The patterns of a list that name pages of the web. (Electron takes "all" for every address, an extension's own too.) */
export const webPatterns = (patterns: readonly string[]): string[] => [...new Set(patterns.flatMap((one) => (one === ALL_URLS ? WEB : /^(https?|\*):\/\//.test(one) ? [one] : [])))];

/** Every page of the web these patterns name but the store's. */
export const everywhereIn = (patterns: readonly string[]): Where | null => {
  const matches = webPatterns(patterns);
  return matches.length > 0 ? { matches, excludeMatches: STORE } : null;
};

/**
 * The pages a script asks for: those `matches` names and, in addition, those `includeGlobs` names, without the excluded.
 * (Electron's filters want both of a page, as a content script does, so the globs get a filter of their own.)
 */
export function wherePages(script: UserScript): Where[] {
  const matches = webPatterns(script.matches);
  const excludeMatches = [...webPatterns(script.excludeMatches ?? []), ...STORE];
  const excludeGlobs = script.excludeGlobs ? { excludeGlobs: script.excludeGlobs } : {};
  const all = WEB.every((one) => matches.includes(one));
  return [
    ...(matches.length > 0 ? [{ matches, excludeMatches, ...excludeGlobs }] : []),
    ...(script.includeGlobs && !all ? [{ matches: WEB, excludeMatches: [...excludeMatches, ...matches], includeGlobs: script.includeGlobs, ...excludeGlobs }] : []),
  ];
}

// ----- the files -----------------------------------------------------------------------------------------------

/** One of an extension's worlds, as the engine knows it. */
export interface SiteWorld extends WorldConfig {
  number: number;
}
/** An extension, for the script beside a page: where it may be, and its worlds. */
export interface ScriptSite {
  extension: string;
  name: string;
  hosts: string[];
  worlds: SiteWorld[];
}
export interface ScriptHead {
  extension: string;
  runAt: RunAt;
  allFrames: boolean;
  /** Its world's name; null for the page's own world. */
  world: string | null;
}
/** Code as it runs, under the address its errors name. */
export interface RunnableSource {
  code: string;
  url: string;
}
/** What the files leave in the world of the script beside the page. The sources lie in a comment of the function. */
export type Queued = { site: ScriptSite } | { script: ScriptHead; source: () => unknown };

/** The files run one after another, in no order of theirs: each puts what it has into one list. */
export const QUEUE = 'mozel.user-scripts';
const PUSH = `(globalThis[Symbol.for(${JSON.stringify(QUEUE)})] ??= []).push`;

export const siteFile = (site: ScriptSite): string => `${PUSH}({ site: ${JSON.stringify(site)} });\n`;

/**
 * A script's file. Electron keeps the compiled code of each such file for each site it was sent to, texts in it
 * included; what only a comment holds is not kept, so the script's own code stands in one.
 */
export const scriptFile = (head: ScriptHead, js: readonly RunnableSource[]): string => `${PUSH}({ script: ${JSON.stringify(head)}, source: function () {/*\n${JSON.stringify(js).replaceAll('*/', '*\\/')}\n*/} });\n`;

/** The code in such a function's text, or in such a file. */
export const sourcesIn = (written: string): RunnableSource[] => JSON.parse(written.slice(written.indexOf('/*\n') + 3, written.lastIndexOf('\n*/'))) as RunnableSource[];

// ----- between the page and main ----------------------------------------------------------------------------------

/** The channel between the script beside a page and main. */
export const FRAME_CHANNEL = 'mozel-user-scripts';
/** The CSP of a world nobody configured: that of an extension's own content scripts. */
export const DEFAULT_CSP = "script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules'; object-src 'self';";
