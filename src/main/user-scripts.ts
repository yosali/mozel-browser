// chrome.userScripts: the scripts that Tampermonkey, Violentmonkey and other extensions run on pages for their user.
// Chromium has the API and Electron is built with it, but leaves out the one check that lets an extension use it
// (electron/electron#55337), so Mozel does it: here is what an extension has registered, kept on this computer as Chrome
// keeps it, and put beside the pages it asks for.
//
// - A page gets something only while an extension that may reach it has scripts; Electron's own filters choose. Every
//   other page, and every page while no extension has any, gets nothing of this.
// - What a page gets are session preloads: Mozel's script (preload/user-script-frame.ts, in the app), a file that says
//   which extension may be there and what its worlds are, and a file for each script. They come with the page, so
//   it waits for nothing.
// - A script runs in a world of its extension's own, with the CSP the extension gave it, or in the page's, only on pages the
//   extension may reach, and never in the Chrome Web Store.
// - Messages between the scripts and the extension: user-script-messages.ts.
//
// As in Chrome, scripts and worlds are kept until the extension changes them, and are gone when it is updated or removed.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Extension, PreloadScriptRegistration, WebContents, WebFrameMain } from 'electron';
import { readPatterns, siteNames, type MatchPattern } from '../shared/match-pattern.ts';
import { plain, type Answer } from '../shared/script-messages.ts';
import {
  changedScripts, configured, everywhereIn, goingIds, idsOf, injectionOf, MAX_WORLDS, newScripts, reaches, scriptFile, siteFile, sourcesIn, wherePages, worldName,
  type RunnableSource, type ScriptSite, type ScriptSource, type UserScript, type Where, type WorldConfig,
} from '../shared/user-scripts.ts';
import { readJsonFile, writeJsonFileAtomic } from './store.ts';
import { addressOf, frameNumber, UserScriptMessages, type Channels, type Speaker, type WhichFrame } from './user-script-messages.ts';

/** A script as it is kept: its code lies in a file of its own (`js` says which sources were files of the extension's). */
interface KeptScript extends UserScript {
  stored: string;
}
/** What an extension has registered: `<dir>/<id>/index.json`. */
interface Kept {
  version: string;
  /** The extension's folder, to know what is left of one that is gone. */
  folder: string;
  scripts: KeptScript[];
  worlds: WorldConfig[];
  /** It has run code on pages by itself (`execute`): Mozel's script is to be there. */
  executes: boolean;
}

/** An extension that asks for user scripts, while it is on. */
interface Site {
  id: string;
  name: string;
  folder: string;
  hosts: string[];
  patterns: MatchPattern[];
  seesTabs: boolean;
  kept: Kept;
  /** The file that says so to Mozel's script. */
  told: string | null;
}

interface Deps extends Channels {
  /** Mozel's folder for what extensions registered. */
  dir: string;
  /** Mozel's script beside a page (dist/main/user-script-frame.js). */
  script: string;
  /** The tab extensions know by this id. */
  tab: (id: number) => WebContents | null;
  /** What an extension is told of a tab. */
  describe: (contents: WebContents) => Record<string, unknown> | undefined;
}

/** The engine's numbers for the worlds, away from Electron's own (999), Mozel's (7168 on) and the engine's (from 1 << 20). */
const FIRST_WORLD = 20_000;
/** More than any script has, less than would hold up a page. */
const LARGEST = 32 * 1024 * 1024;
/** How long a page that was opened just now may take to say that Mozel's script is there. */
const HERE_MS = 100;
const PREFIX = 'mozel-user-scripts';

/** What Chrome says of a file that cannot be read, where a script is registered and where one is run at once. */
const UNREAD = {
  register: { missing: (file: string) => `Could not load javascript '${file}' for script.`, encoding: (file: string) => `Could not load file '${file}' for content script. It isn't UTF-8 encoded.` },
  execute: { missing: (file: string) => `Could not load file: '${file}'.`, encoding: (file: string) => `Could not load file '${file}'. It isn't UTF-8 encoded.` },
};

/** Chrome's order: the scripts of one request run by their ids, after those that were there before. */
const byId = <T extends { id: string }>(scripts: readonly T[]): T[] => [...scripts].sort((a, b) => (a.id < b.id ? -1 : 1));

const digest = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 32);

/** What an extension registered as Mozel wrote it down; null for anything else. */
function readKept(raw: unknown): Kept | null {
  const kept = raw as Partial<Kept> | null;
  return typeof kept?.version === 'string' && typeof kept.folder === 'string' && Array.isArray(kept.scripts) && Array.isArray(kept.worlds) ? { version: kept.version, folder: kept.folder, scripts: kept.scripts, worlds: kept.worlds, executes: kept.executes === true } : null;
}

export class UserScripts {
  private readonly deps: Deps;
  private readonly messages: UserScriptMessages;
  private readonly sites = new Map<string, Site>();
  /** One thing at a time for each extension. */
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly worlds = new Map<string, number>();
  /** What the session has now, by id. */
  private readonly placed = new Set<string>();
  /** The files written since Mozel started: they are named by what is in them. */
  private readonly written = new Set<string>();

  constructor(deps: Deps) {
    this.deps = deps;
    this.messages = new UserScriptMessages({
      ...deps,
      speaks: (extension, world, address) => {
        const site = this.sites.get(extension);
        return site !== undefined && this.inUse(site) && this.worldOf(site, world).messaging && reaches(site.patterns, address);
      },
      tab: (extension, contents) => this.describe(extension, contents),
    });
  }

  /** The tab without its address, title and picture where the extension may not read them, as Chrome gives it. */
  private describe(extension: string, contents: WebContents): object | undefined {
    const tab = this.deps.describe(contents);
    const site = this.sites.get(extension);
    if (!tab || !site || site.seesTabs || reaches(site.patterns, contents.getURL())) return tab;
    return Object.fromEntries(Object.entries(tab).filter(([name]) => !['url', 'title', 'favIconUrl'].includes(name)));
  }

  // ----- extensions come and go ----------------------------------------------------------------------------

  /** An extension is on: what it registered earlier is in place again when this resolves. */
  async loaded(ext: Extension): Promise<void> {
    const manifest = ext.manifest as { manifest_version?: number; permissions?: unknown[]; host_permissions?: unknown[] };
    if ((manifest.manifest_version ?? 0) < 3 || !manifest.permissions?.includes('userScripts')) return;
    const hosts = siteNames(manifest.host_permissions ?? []);
    const before = readKept(await readJsonFile(this.indexOf(ext.id)));
    const fresh: Kept = { version: ext.version, folder: ext.path, scripts: [], worlds: [], executes: false };
    const kept = before?.version === ext.version ? { ...before, folder: ext.path } : fresh;
    const site: Site = { id: ext.id, name: ext.name, folder: ext.path, hosts, patterns: readPatterns(hosts), seesTabs: manifest.permissions.includes('tabs'), kept, told: null };
    this.sites.set(ext.id, site);
    await this.turn(ext.id, async () => {
      // A file of the extension's own may have changed with the folder it was loaded from.
      const again = async (one: KeptScript): Promise<KeptScript | null> => (one.js.some(({ file }) => file !== undefined) ? this.write(site, one).catch(() => null) : one);
      const scripts = await Promise.all(byId(kept.scripts).map(again));
      if (before) await this.keep(site, scripts.filter((one) => one !== null));
    });
  }

  unloaded(id: string): void {
    if (!this.sites.delete(id)) return;
    this.messages.forget(id);
    for (const one of [...this.placed]) if (one.startsWith(`${PREFIX}:${id}:`)) this.take(one);
    this.placeScript();
    // (Its files may go with it, and the same ones be asked for again.)
    for (const file of [...this.written]) if (path.dirname(file) === this.folderOf(id)) this.written.delete(file);
  }

  /** Removes what extensions left that are gone. `folders`: where those that are there lie. */
  async tidy(folders: readonly string[]): Promise<void> {
    const real = (folder: string): Promise<string> => realpath(folder).catch(() => folder);
    const there = new Set(await Promise.all(folders.map(real)));
    for (const id of await readdir(this.deps.dir).catch(() => [] as string[])) {
      if (!/^[a-p]{32}$/.test(id) || this.sites.has(id)) continue;
      const kept = readKept(await readJsonFile(this.indexOf(id)));
      if (!kept || !there.has(await real(kept.folder))) await rm(path.join(this.deps.dir, id), { recursive: true, force: true });
    }
  }

  // ----- what an extension asks -------------------------------------------------------------------------------

  /** chrome.userScripts, by the name of the function. Throws what Chrome says is wrong. */
  answer(extension: string, name: string, args: readonly unknown[]): Promise<unknown> {
    const site = this.sites.get(extension);
    if (!site) throw new Error('The extension does not ask for user scripts');
    const [asked] = args;
    switch (name) {
      case 'register':
        return this.turn(extension, () => this.register(site, asked));
      case 'update':
        return this.turn(extension, () => this.update(site, asked));
      case 'unregister':
        return this.turn(extension, () => this.unregister(site, asked));
      case 'getScripts':
        return this.turn(extension, () => this.scriptsOf(site, asked));
      case 'configureWorld':
        return this.turn(extension, () => this.configure(site, asked));
      case 'resetWorldConfiguration': {
        const id = worldName(asked);
        return this.turn(extension, () => this.changeWorlds(site, site.kept.worlds.filter((one) => one.id !== id)));
      }
      case 'getWorldConfigurations':
        return Promise.resolve(site.kept.worlds.map(({ id, ...world }) => ({ ...(id ? { worldId: id } : {}), ...world })));
      case 'execute':
        return this.execute(site, asked);
      default:
        throw new Error('Rejected: unknown');
    }
  }

  /** Messages and ports of the extension's side (preload/extension-user-scripts.ts). */
  talk(extension: string, from: Speaker, what: string, args: readonly unknown[]): Promise<Answer> | boolean | undefined {
    if (!this.sites.has(extension)) return undefined;
    const [first, second, third, fourth] = args;
    const which = (raw: unknown): WhichFrame => (typeof raw === 'object' && raw !== null ? raw : {});
    if (what === 'toTab') return typeof second === 'string' ? this.messages.tellTab(extension, from, first, second, which(third)) : undefined;
    if (what === 'connectTab') return typeof first === 'string' && /^[\w-]{36}$/.test(first) && typeof third === 'string' && this.messages.connectTab(extension, from, first, second, third, which(fourth));
    this.messages.fromExtension(extension, from, what, args);
    return undefined;
  }

  private turn<T>(id: string, run: () => Promise<T>): Promise<T> {
    const mine = (this.turns.get(id) ?? Promise.resolve()).then(run);
    this.turns.set(id, mine.catch(() => undefined));
    return mine;
  }

  private async register(site: Site, asked: unknown): Promise<void> {
    const scripts = newScripts(asked, new Set(site.kept.scripts.map((one) => one.id)));
    await this.keep(site, [...site.kept.scripts, ...(await Promise.all(byId(scripts).map((one) => this.write(site, one))))]);
  }

  private async update(site: Site, asked: unknown): Promise<void> {
    const there = new Map(site.kept.scripts.map((one) => [one.id, one]));
    const changed = await Promise.all(byId(changedScripts(asked, there)).map((script) => this.write(site, script, there.get(script.id))));
    for (const { id } of changed) there.delete(id);
    await this.keep(site, [...there.values(), ...changed]);
  }

  private async unregister(site: Site, filter: unknown): Promise<void> {
    const going = new Set(goingIds(filter, site.kept.scripts.map((one) => one.id)));
    await this.keep(site, site.kept.scripts.filter((one) => !going.has(one.id)));
  }

  private async scriptsOf(site: Site, filter: unknown): Promise<UserScript[]> {
    const ids = idsOf(filter);
    return Promise.all(
      site.kept.scripts
        .filter((one) => ids === null || ids.includes(one.id))
        .map(async ({ stored, ...script }) => {
          const js = await this.read(site, stored);
          return { ...script, js: script.js.map((one, at) => (one.file === undefined ? { code: js[at]?.code ?? '' } : one)) };
        }),
    );
  }

  private async configure(site: Site, asked: unknown): Promise<void> {
    const { worlds } = site.kept;
    const world = configured(asked, (id) => worlds.find((one) => one.id === id));
    const others = worlds.filter((one) => one.id !== world.id);
    if (others.length >= MAX_WORLDS) throw new Error(`You may only configure up to ${MAX_WORLDS} individual user script worlds.`);
    await this.changeWorlds(site, [...others, world]);
  }

  private async changeWorlds(site: Site, worlds: WorldConfig[]): Promise<void> {
    if (JSON.stringify(worlds) === JSON.stringify(site.kept.worlds)) return;
    site.kept.worlds = worlds;
    await this.keep(site);
  }

  // ----- files ---------------------------------------------------------------------------------------------------

  private folderOf(id: string): string {
    return path.join(this.deps.dir, id);
  }
  private indexOf(id: string): string {
    return path.join(this.folderOf(id), 'index.json');
  }
  private async read(site: Site, stored: string): Promise<RunnableSource[]> {
    return sourcesIn(await readFile(path.join(this.folderOf(site.id), stored), 'utf8'));
  }

  /** A file of the extension's folder, as text. */
  private async fileOf(site: Site, file: string, unread: (typeof UNREAD)['register']): Promise<string> {
    const missing = new Error(unread.missing(file));
    const full = await realpath(path.join(site.folder, file)).catch(() => null);
    if (!full?.startsWith((await realpath(site.folder)) + path.sep)) throw missing;
    const bytes = await readFile(full).catch(() => {
      throw missing;
    });
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new Error(unread.encoding(file));
    }
  }

  /** `id`: the script they are of; null for code that is run at once. */
  private async sourcesOf(site: Site, js: readonly ScriptSource[], id: string | null): Promise<RunnableSource[]> {
    const name = id ?? 'execute';
    const unread = UNREAD[id === null ? 'execute' : 'register'];
    const sources = await Promise.all(
      js.map(async ({ code, file }) => (file === undefined ? { code: code ?? '', url: `chrome-extension://${site.id}/user-script/${encodeURIComponent(name)}.js` } : { code: await this.fileOf(site, file, unread), url: new URL(file, `chrome-extension://${site.id}/`).href })),
    );
    if (sources.reduce((size, one) => size + one.code.length, 0) > LARGEST) throw new Error(`Scripts could not be loaded because '${name}' exceeds the maximum script size or the extension's maximum total script size.`);
    return sources;
  }

  /** Writes a script's file, named by what is in it. `before`: the script as it was, for an update that leaves the code. */
  private async write(site: Site, script: UserScript, before?: KeptScript): Promise<KeptScript> {
    const js = before && script.js === before.js ? await this.read(site, before.stored) : await this.sourcesOf(site, script.js, script.id);
    const { runAt, allFrames, world, worldId = '' } = script;
    const text = scriptFile({ extension: site.id, runAt, allFrames, world: world === 'MAIN' ? null : worldId }, js);
    return { ...script, js: script.js.map(({ file }) => (file === undefined ? {} : { file })), stored: await this.store(site, script.id, text) };
  }

  private async store(site: Site, name: string, text: string): Promise<string> {
    const stored = `${digest(`${name}\n${text}`)}.js`;
    const file = path.join(this.folderOf(site.id), stored);
    if (this.written.has(file)) return stored;
    await mkdir(path.dirname(file), { recursive: true });
    // (A page that opens meanwhile reads it whole or not at all.)
    await writeFile(`${file}.tmp`, text, { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    this.written.add(file);
    return stored;
  }

  /** These are the extension's scripts from now on: beside the pages, and written down. */
  private async keep(site: Site, scripts = site.kept.scripts): Promise<void> {
    const before = site.kept.scripts;
    site.kept.scripts = scripts;
    try {
      await this.place(site);
    } catch (error) {
      // A pattern the engine does not take: everything is as it was.
      site.kept.scripts = before;
      await this.place(site);
      throw error;
    }
    await writeJsonFileAtomic(this.indexOf(site.id), site.kept);
    const used = new Set(['index.json', site.told, ...scripts.map((one) => one.stored)]);
    const folder = this.folderOf(site.id);
    for (const name of await readdir(folder)) {
      if (used.has(name) || !/^[0-9a-f]{32}\.js$/.test(name)) continue;
      this.written.delete(path.join(folder, name));
      await rm(path.join(folder, name), { force: true });
    }
  }

  // ----- beside the pages -------------------------------------------------------------------------------------------

  private inUse(site: Site): boolean {
    return site.kept.scripts.length > 0 || site.kept.executes;
  }
  private worldOf(site: Site, id: string): WorldConfig {
    return site.kept.worlds.find((one) => one.id === id) ?? { id, messaging: false };
  }

  /** The extension for Mozel's script, with every world it has named, and one more. */
  private siteOf(site: Site, more = ''): ScriptSite {
    const ids = new Set([more, ...site.kept.worlds.map((one) => one.id), ...site.kept.scripts.map((one) => one.worldId ?? '')]);
    const number = (id: string): number => {
      const key = `${site.id}\n${id}`;
      if (!this.worlds.has(key)) this.worlds.set(key, FIRST_WORLD + this.worlds.size);
      return this.worlds.get(key)!;
    };
    return { extension: site.id, name: site.name, hosts: site.hosts, worlds: [...ids].map((id) => ({ ...this.worldOf(site, id), number: number(id) })) };
  }

  /** Puts beside the pages what the extension has registered by now, and takes away what it has not any more. */
  private async place(site: Site): Promise<void> {
    if (this.sites.get(site.id) !== site) return;
    const wanted: Array<{ stored: string; where: Where }> = [];
    site.told = null;
    const hosts = everywhereIn(site.hosts);
    if (hosts && this.inUse(site)) {
      site.told = await this.store(site, 'site', siteFile(this.siteOf(site)));
      wanted.push({ stored: site.told, where: hosts });
      for (const script of site.kept.scripts) for (const where of wherePages(script)) wanted.push({ stored: script.stored, where });
      // (Turned off while its file was written.)
      if (this.sites.get(site.id) !== site) return;
    }
    const files = new Map(wanted.map(({ stored, where }) => [`${PREFIX}:${site.id}:${digest(`${stored} ${JSON.stringify(where)}`)}`, { stored, where }]));
    for (const id of [...this.placed]) if (id.startsWith(`${PREFIX}:${site.id}:`) && !files.has(id)) this.take(id);
    for (const [id, { stored, where }] of files) this.put({ id, type: 'frame', filePath: path.join(this.folderOf(site.id), stored), ...where });
    this.placeScript();
  }

  /**
   * Mozel's own script stands beside every page that an extension with user scripts may reach; for one that runs code by
   * itself, in the frames without an address in such pages too (a registered script never runs there).
   */
  private placeScript(): void {
    const sites = [...this.sites.values()].filter((one) => this.inUse(one));
    const hosts = everywhereIn(sites.flatMap((one) => one.hosts));
    const where = hosts && { ...hosts, matchOriginAsFallback: sites.some((one) => one.kept.executes) };
    const id = where ? `${PREFIX}::${digest(JSON.stringify(where))}` : null;
    for (const one of [...this.placed]) if (one.startsWith(`${PREFIX}::`) && one !== id) this.take(one);
    if (where && id) this.put({ id, type: 'frame', filePath: this.deps.script, ...where });
  }

  private put(script: PreloadScriptRegistration & { id: string }): void {
    if (this.placed.has(script.id)) return;
    this.deps.session.registerPreloadScript(script);
    this.placed.add(script.id);
  }
  private take(id: string): void {
    this.placed.delete(id);
    this.deps.session.unregisterPreloadScript(id);
  }

  // ----- execute ---------------------------------------------------------------------------------------------------------

  private async execute(site: Site, asked: unknown): Promise<unknown> {
    const { js, world, worldId, soon, tabId, allFrames, frameIds, documentIds } = injectionOf(asked);
    const contents = this.deps.tab(tabId);
    if (!contents) throw new Error(`No tab with id: ${tabId}`);
    const all = contents.mainFrame.framesInSubtree.filter((frame) => !frame.isDestroyed());
    const named = <T>(ids: readonly T[], of: (frame: WebFrameMain) => T, what: string): WebFrameMain[] =>
      ids.map((id) => {
        const frame = all.find((one) => of(one) === id);
        if (!frame) throw new Error(`No ${what} with id ${String(id)} in tab with id ${tabId}`);
        return frame;
      });
    const chosen = frameIds ? named(frameIds, frameNumber, 'frame') : documentIds ? named(documentIds, (frame) => this.messages.documentId(frame), 'document') : allFrames ? all : [contents.mainFrame];
    const reachable = (frame: WebFrameMain): boolean => reaches(site.patterns, addressOf(frame));
    const refused = chosen.find((frame) => !reachable(frame) && !(allFrames && frame.parent !== null));
    if (refused) {
      throw new Error(site.seesTabs ? `Cannot access contents of url "${refused.url}". Extension manifest must request permission to access this host.` : 'Cannot access contents of the page. Extension manifest must request permission to access the respective host.');
    }
    const sources = await this.sourcesOf(site, js, null);
    if (world === 'USER_SCRIPT' && !site.kept.executes) {
      site.kept.executes = true;
      await this.turn(site.id, () => this.keep(site));
    }
    const what = { site: this.siteOf(site, worldId), world: world === 'MAIN' ? null : worldId, js: sources, soon };
    const frames = chosen.filter((frame) => !frame.isDestroyed() && reachable(frame));
    // (Never in an empty frame: Electron puts nothing beside one.)
    const late = ({ url }: WebFrameMain): number => ((/^http/.test(url) ? this.inUse(site) : site.kept.executes && url !== 'about:blank') ? HERE_MS : 0);
    return Promise.all(frames.map(async (frame) => ({ frameId: frameNumber(frame), documentId: this.messages.documentId(frame), result: await this.runIn(contents, frame, what, late(frame)) })));
  }

  /** Runs code in a frame. Mozel's script does that, unless the page is older than the extension's first user script. */
  private async runIn(contents: WebContents, frame: WebFrameMain, what: Parameters<UserScriptMessages['run']>[1], late: number): Promise<unknown> {
    for (const until = Date.now() + late; !this.messages.has(frame) && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.messages.has(frame)) return this.messages.run(frame, what);
    const run = async (code: string): Promise<unknown> => {
      if (what.world === null) return frame.executeJavaScript(code);
      return frame.parent === null ? contents.executeJavaScriptInIsolatedWorld(what.site.worlds.find((one) => one.id === what.world)!.number, [{ code }]) : null;
    };
    if (!what.soon) await run(`document.readyState === 'loading' ? new Promise((read) => addEventListener('DOMContentLoaded', () => read(), { once: true })) : undefined`).catch(() => undefined);
    let value: unknown = null;
    for (const { code } of what.js) value = await run(code).catch(() => null);
    return plain(value) ?? null;
  }
}
