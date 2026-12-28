// Chrome's match patterns ("https://*.example.com/path/*"), read as Chromium reads them
// (extensions/common/url_pattern.cc): the sites an extension may reach and the pages a user script asks for. Only pages
// of the web ever match, since Mozel loads extensions without access to files. Pure.

export interface MatchPattern {
  /** 'http' or 'https'; '*' for both; any other names no page of the web. */
  scheme: string;
  /** '' for every host. */
  host: string;
  subdomains: boolean;
  /** '*' for every port. */
  port: string;
  path: string;
}

export const ALL_URLS = '<all_urls>';
/** The schemes Chromium lets an extension's script name. */
const SCHEMES: ReadonlySet<string> = new Set(['*', 'http', 'https', 'file', 'ftp']);
const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

/** A pattern, or what is wrong with it in Chromium's words. */
export function readPattern(text: string): MatchPattern | string {
  if (text === ALL_URLS) return { scheme: '*', host: '', subdomains: true, port: '*', path: '/*' };
  const separator = text.indexOf('://');
  const colon = separator === -1 ? text.indexOf(':') : separator;
  if (colon === -1) return 'Missing scheme separator.';
  const scheme = text.slice(0, colon);
  if (!SCHEMES.has(scheme)) return 'Invalid scheme.';
  if (separator === -1) return 'Wrong scheme type.';
  const rest = text.slice(separator + 3);
  const slash = rest.indexOf('/');
  if (scheme === 'file' && rest !== '') return { scheme, host: '', subdomains: false, port: '*', path: slash === -1 ? `/${rest}` : rest.slice(slash) };
  if (rest === '' || slash === 0) return 'Host can not be empty.';
  if (slash === -1) return 'Empty path.';
  const place = /^(\[[^\]]*\]|[^[:][^:]*|)(?::(.*))?$/s.exec(rest.slice(0, slash));
  if (!place) return 'Invalid host.';
  const [, named = '', port = '*'] = place;
  // (A scheme that stands for two has no port of its own.)
  if (port !== '*' && (scheme === '*' || !/^\d{1,5}$/.test(port) || Number(port) > 65535)) return 'Invalid port.';
  if (named === '' || named === '*.') return 'Host can not be empty.';
  const subdomains = named === '*' || named.startsWith('*.');
  const bare = named === '*' ? '' : subdomains ? named.slice(2) : named;
  if (bare.includes('*')) return 'Invalid host wildcard.';
  const host = bare === '' ? '' : (URL.parse(`http://${bare}/`)?.hostname ?? '');
  if (bare !== '' && host === '') return 'Invalid host.';
  return { scheme, host, subdomains, port, path: rest.slice(slash) };
}

/** The sites a manifest names (`host_permissions`): a permission is for whole sites, whatever path stands in it. */
export const siteNames = (list: readonly unknown[]): string[] =>
  list.filter((one): one is string => typeof one === 'string' && typeof readPattern(one) !== 'string').map((one) => (one === ALL_URLS ? one : one.replace(/^([^:]*:\/\/[^/]*)\/.*$/s, '$1/*')));

/** The patterns of a list that can be read. */
export const readPatterns = (list: readonly unknown[]): MatchPattern[] =>
  list.filter((one): one is string => typeof one === 'string').map(readPattern).filter((one): one is MatchPattern => typeof one !== 'string');

const withoutDot = (host: string): string => host.replace(/\.$/, '');
const decoded = (path: string): string => {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

/** Whether `text` is what a pattern with `*` in it describes; every other character stands for itself. */
const fits = (text: string, pattern: string): boolean => new RegExp(`^${pattern.split('*').map((part) => part.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('[^]*')}$`).test(text);

/** Whether the page at `address` is one of `patterns`. */
export function matchesAny(patterns: readonly MatchPattern[], address: string): boolean {
  const url = URL.parse(address);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  const host = withoutDot(url.hostname);
  const numbers = /^[\d.]+$|^\[/.test(host);
  const path = url.pathname + url.search;
  return patterns.some((pattern) => {
    if (pattern.scheme !== '*' && `${pattern.scheme}:` !== url.protocol) return false;
    if (pattern.port !== '*' && pattern.port !== (url.port || DEFAULT_PORTS[url.protocol])) return false;
    const named = withoutDot(pattern.host);
    if (host !== named && !(pattern.subdomains && (named === '' || (!numbers && host.endsWith(`.${named}`))))) return false;
    return pattern.path === `${path}/*` || fits(path, pattern.path) || fits(decoded(path), decoded(pattern.path));
  });
}
