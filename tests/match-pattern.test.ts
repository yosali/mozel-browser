// Chrome's match patterns as Mozel reads them (src/shared/match-pattern.ts): the cases are those of Chromium's own tests
// (extensions/common/url_pattern_unittest.cc) that a page of the web can meet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesAny, readPattern, readPatterns, siteNames } from '../src/shared/match-pattern.ts';

const fits = (pattern: string, address: string): boolean => matchesAny(readPatterns([pattern]), address);

test('what is no pattern is said in Chromium’s words', () => {
  const faults: Array<[string, string]> = [
    ['http', 'Missing scheme separator.'],
    ['google.com/*', 'Missing scheme separator.'],
    ['wss://example.com/*', 'Invalid scheme.'],
    ['chrome-extension://*/*', 'Invalid scheme.'],
    ['http:example.com/*', 'Wrong scheme type.'],
    ['http://', 'Host can not be empty.'],
    ['http:///', 'Host can not be empty.'],
    ['http://*./foo', 'Host can not be empty.'],
    ['http://bar', 'Empty path.'],
    ['http://*foo/bar', 'Invalid host wildcard.'],
    ['http://foo.*.bar/baz', 'Invalid host wildcard.'],
    ['http://example.com:eighty/*', 'Invalid port.'],
    ['http://example.com:99999/*', 'Invalid port.'],
    ['*://example.com:80/*', 'Invalid port.'],
    ['http://[::1/*', 'Invalid host.'],
  ];
  for (const [pattern, fault] of faults) assert.equal(readPattern(pattern), fault, pattern);
  for (const pattern of ['<all_urls>', '*://*/*', 'http://[::1]:8080/*', 'file:///foo*', 'file://localhost/x', 'ftp://example.com/*']) assert.equal(typeof readPattern(pattern), 'object', pattern);
});

test('the scheme, the host with those under it, the port and the path', () => {
  const cases: Array<[string, string, boolean]> = [
    ['http://*/*', 'http://google.com/', true],
    ['http://*/*', 'https://google.com/', false],
    ['*://*/*', 'https://google.com/a?b', true],
    ['<all_urls>', 'http://127.0.0.1/', true],
    ['<all_urls>', 'chrome-extension://abc/x.html', false],
    ['<all_urls>', 'file:///etc/passwd', false],
    ['file:///*', 'file:///etc/passwd', false],
    ['http://*/foo*', 'http://google.com/foobar', true],
    ['http://*/foo*', 'http://google.com/?http://google.com/foobar', false],
    ['https://*.google.com/foo*bar', 'https://www.google.com/foo?bar', true],
    ['https://*.google.com/foo*bar', 'https://monkey.images.google.com/foooobar', true],
    ['https://*.google.com/foo*bar', 'https://google.com/foobar', true],
    ['https://*.google.com/foo*bar', 'https://notgoogle.com/foobar', false],
    ['http://google.com/*', 'http://www.google.com/', false],
    ['http://GOOGLE.com/*', 'http://google.com./', true],
    ['http://*.0.0.1/*', 'http://127.0.0.1/', false],
    ['http://ünï.example/*', new URL('http://ünï.example/').href, true],
    ['http://foo.com:8080/*', 'http://foo.com:8080/a', true],
    ['http://foo.com:8080/*', 'http://foo.com/a', false],
    ['http://foo.com:80/*', 'http://foo.com/a', true],
    ['http://foo.com/*', 'http://foo.com:4321/a', true],
    ['http://foo.com/bar/*', 'http://foo.com/bar', true],
    ['http://foo.com/caf%c3%a9*', 'http://foo.com/caf%C3%A9', true],
    ['http://foo.com/a.c?d*', 'http://foo.com/a.c?d=1', true],
    ['http://foo.com/a.c?d*', 'http://foo.com/abc?d=1', false],
    ['http://foo.com/', 'http://foo.com/page', false],
  ];
  for (const [pattern, address, expected] of cases) assert.equal(fits(pattern, address), expected, `${pattern} on ${address}`);
  assert.equal(fits('http://foo.com/*', 'no address'), false);
});

test('the sites of a manifest are whole ones, whatever path stands there', () => {
  // (A published extension asks for "http://*/", which Chrome takes for every page of every site.)
  assert.deepEqual(siteNames(['http://*/', 'https://*/', '<all_urls>', 'https://example.com/only/this', 'storage', 7]), ['http://*/*', 'https://*/*', '<all_urls>', 'https://example.com/*']);
  assert.equal(matchesAny(readPatterns(siteNames(['http://*/'])), 'http://example.com/a/page?x'), true);
});
