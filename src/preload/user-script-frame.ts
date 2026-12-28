// The script that stands beside a page while an extension with user scripts may reach it (chrome.userScripts), and runs
// them there. Main puts it beside pages together with the files of the extensions and scripts meant for each
// (main/user-scripts.ts): Electron's filters choose them, and they come with the page itself, so nothing is asked and
// nothing waited for.
//
// It runs in Electron's isolated world, which the page cannot reach, and the page's own names and prototypes do not reach
// it. A script runs in the page's world or in one of its extension's own (webFrame.executeJavaScriptInIsolatedWorld),
// when the engine runs content scripts: as the document begins, when it has been read, or once it is at rest. Main
// checks every message that comes from here (main/user-script-messages.ts).

import { ipcRenderer, webFrame } from 'electron';
import { readPatterns } from '../shared/match-pattern.ts';
import { DEFAULT_CSP, FRAME_CHANNEL, QUEUE, reaches, sourcesIn, type Queued, type RunnableSource, type ScriptSite } from '../shared/user-scripts.ts';
import { plain } from '../shared/script-messages.ts';
import type { begin, Hear } from './user-script-world.ts';

/** The text of user-script-world.ts, an expression whose value holds its `begin` (scripts/build.mjs). */
declare const USER_SCRIPT_WORLD: string;

const MAIN_WORLD = 0;
const PHASES = ['document_start', 'document_end', 'document_idle'] as const;
/** The engine takes a page for at rest when it has loaded, or this long after it was read. */
const REST_MS = 200;

const sites = new Map<string, ScriptSite & { here: boolean }>();
const scripts: Array<Extract<Queued, { script: unknown }>> = [];
/** The worlds made in this document, by extension and name: the engine's number, and what listens there. */
const worlds = new Map<string, { number: number; hear: Hear | null }>();
const at = (extension: string, world: string): string => `${extension}\n${world}`;

const run = (number: number, source: RunnableSource): Promise<unknown> => webFrame.executeJavaScriptInIsolatedWorld(number, [source]) as Promise<unknown>;

/** The number of a world, made ready the first time; null where the extension may not be, or has no such world. */
function enter(extension: string, world: string | null): number | null {
  const site = sites.get(extension);
  if (!site?.here) return null;
  if (world === null) return MAIN_WORLD;
  const made = worlds.get(at(extension, world));
  if (made) return made.number;
  const config = site.worlds.find((one) => one.id === world);
  if (!config) return null;
  const { number } = config;
  webFrame.setIsolatedWorldInfo(number, { name: site.name, securityOrigin: `chrome-extension://${extension}`, csp: config.csp ?? DEFAULT_CSP });
  const ready: { number: number; hear: Hear | null } = { number, hear: null };
  worlds.set(at(extension, world), ready);
  const post = config.messaging ? (kind: string, ...rest: string[]): void => ipcRenderer.send(FRAME_CHANNEL, kind, extension, world, ...rest) : null;
  // (Its callback is called before this returns.)
  const heard = (value: { begin: typeof begin } | undefined): void => {
    ready.hear = value?.begin(extension, post) ?? null;
  };
  void webFrame.executeJavaScriptInIsolatedWorld(number, [{ code: USER_SCRIPT_WORLD }], false, heard).catch(() => undefined);
  return number;
}

// ----- the files ------------------------------------------------------------------------------------------

const add = (one: Queued): void => {
  if ('site' in one) sites.set(one.site.extension, { ...one.site, here: reaches(readPatterns(one.site.hosts), location.href) });
  else scripts.push(one);
};
const key = Symbol.for(QUEUE);
const shelf = globalThis as unknown as Record<symbol, { push: (one: Queued) => void } | Queued[] | undefined>;
const before = shelf[key];
shelf[key] = { push: add };
if (Array.isArray(before)) before.forEach(add);

// ----- when they run ----------------------------------------------------------------------------------------

let reached = -1;
let rested = (): void => undefined;
const atRest = new Promise<void>((resolve) => {
  rested = resolve;
});
/** The document has come to a phase: what waits for it, and for any before it, runs in the order it was registered. */
function reach(phase: number): void {
  while (reached < phase) {
    reached += 1;
    for (const { script, source } of scripts) {
      if (script.runAt !== PHASES[reached] || !(script.allFrames || process.isMainFrame)) continue;
      const number = enter(script.extension, script.world);
      if (number === null) continue;
      // An error of the script's own is in the page's console.
      for (const one of sourcesIn(String(source))) run(number, one).catch(() => undefined);
    }
  }
  if (reached === PHASES.length - 1) rested();
}
const complete = (): void => {
  if (document.readyState === 'complete') reach(2);
};
// (Electron says these beside the engine's own content scripts; its types do not name them.)
const moments = process as unknown as { once: (moment: string, then: () => void) => void };
moments.once('document-start', () => reach(0));
moments.once('document-end', () => {
  reach(1);
  setTimeout(() => reach(2), REST_MS);
});
// Before the page's `load`, as in Chrome: a script that waits for it is called.
document.addEventListener('readystatechange', complete);
// Every file has run. A frame that may run no scripts (`sandbox`) can get to this only when it has long been read.
moments.once('loaded', complete);

// ----- main ----------------------------------------------------------------------------------------------------

/** chrome.userScripts.execute: the value of the last source is the answer, null where there is none. */
async function execute(id: string, what: { site: ScriptSite; world: string | null; js: RunnableSource[]; soon: boolean }): Promise<void> {
  // The page may be older than what the extension has now. Main has looked whether it may be here.
  sites.set(what.site.extension, { ...what.site, here: true });
  if (!what.soon) await atRest;
  const number = enter(what.site.extension, what.world);
  const values = number === null ? [] : what.js.map((one) => run(number, one).catch(() => null));
  ipcRenderer.send(FRAME_CHANNEL, 'ran', id, plain(await values.at(-1)) ?? null);
}

ipcRenderer.on(FRAME_CHANNEL, (_event, kind: string, ...rest: unknown[]) => {
  if (kind === 'run') return void execute(...(rest as Parameters<typeof execute>));
  const [extension, world, ...said] = rest as [string, string, string, ...Array<string | null>];
  worlds.get(at(extension, world))?.hear?.(kind, ...said);
});
ipcRenderer.send(FRAME_CHANNEL, 'here');
addEventListener('pagehide', () => ipcRenderer.send(FRAME_CHANNEL, 'gone'));
