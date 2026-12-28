// The ends of a message and of a port between an extension and its user scripts (src/shared/script-messages.ts): who
// answers, and what is said when nobody does, as Chromium's own messaging has it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectArguments, deliver, eventOf, FAULTS, given, messageArguments, offer, plain, portOf, readAnswer, written, type Answer } from '../src/shared/script-messages.ts';

type Fn = (...args: unknown[]) => unknown;
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
/** What becomes of a message with these listeners. Errors that are reported as uncaught are kept apart. */
const answersOf = (...listeners: Fn[]): Promise<{ answers: Answer[]; uncaught: string[] }> => heardBy(deliver, listeners);
async function heardBy(way: typeof deliver, listeners: Fn[]): Promise<{ answers: Answer[]; uncaught: string[] }> {
  const answers: Answer[] = [];
  const uncaught: string[] = [];
  const kept = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException').on('uncaughtException', (error) => uncaught.push(error.message));
  way(new Set(listeners), '{"x":1}', { id: 'me' }, (answer) => answers.push(answer));
  await tick();
  process.removeAllListeners('uncaughtException');
  for (const one of kept) process.on('uncaughtException', one);
  return { answers, uncaught };
}

test('the first listener to answer does; the others are not heard', async () => {
  const seen: unknown[] = [];
  const now: Fn = (message, sender, answer) => (seen.push(message, sender), (answer as Fn)({ y: 2 }));
  assert.deepEqual((await answersOf(now, (...all) => now(...all))).answers, [{ value: '{"y":2}' }]);
  assert.deepEqual(seen, [{ x: 1 }, { id: 'me' }, { x: 1 }, { id: 'me' }]);
  const later: Fn = (_message, _sender, answer) => (setTimeout(() => (answer as Fn)('late')), true);
  assert.deepEqual((await answersOf(later)).answers, [{ later: true }, { value: '"late"' }]);
  assert.deepEqual((await answersOf(later, now)).answers, [{ value: '{"y":2}' }], 'nobody waits for the slower one');
  assert.deepEqual((await answersOf(() => Promise.resolve('promised'))).answers, [{ later: true }, { value: '"promised"' }]);
  assert.deepEqual((await answersOf(() => Promise.resolve())).answers, [{ later: true }, { value: 'null' }]);
  assert.deepEqual((await answersOf(() => undefined, () => 'not an answer')).answers, [{ none: true }]);
  assert.deepEqual((await answersOf()).answers, [{ none: true }]);
});

test('a listener that fails is an answer too, and what cannot be written says so', async () => {
  const broken = await answersOf(() => {
    throw new Error('its fault');
  });
  assert.deepEqual(broken, { answers: [{ error: 'its fault' }], uncaught: ['its fault'] });
  assert.deepEqual((await answersOf(() => Promise.reject(new Error('refused')))).answers, [{ later: true }, { error: 'refused' }]);
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  assert.deepEqual((await answersOf(() => Promise.reject('a text'))).answers, [{ later: true }, { error: "A runtime.onMessage listener's promise rejected without an Error" }]);
  assert.deepEqual((await answersOf((_message, _sender, answer) => (answer as Fn)(() => undefined))).answers, [{ error: FAULTS.unwritable }]);
  assert.equal(written(undefined), 'null');
  assert.throws(() => written(() => undefined), { message: FAULTS.unwritable });
  const circle: Record<string, unknown> = {};
  circle['own'] = circle;
  for (const one of [1n, Symbol('x'), circle, { toJSON: () => assert.fail() }]) assert.throws(() => written(one), { message: FAULTS.unwritable });
  assert.deepEqual([{ value: '1', more: 1 }, { error: 'x' }, { none: true }, { later: true }, { value: 1 }, null, 'x'].map(readAnswer), [{ value: '1' }, { error: 'x' }, { none: true }, { later: true }, null, null, null]);
});

test('of a listener for user scripts only a call of the function counts, whatever it returns or throws', async () => {
  const offered = (...listeners: Fn[]): Promise<{ answers: Answer[]; uncaught: string[] }> => heardBy(offer, listeners);
  assert.deepEqual((await offered((_message, _sender, answer) => void setTimeout(() => ((answer as Fn)('late'), (answer as Fn)('twice'))))).answers, [{ value: '"late"' }], 'nobody had said that an answer would come');
  assert.deepEqual((await offered(() => true, () => Promise.resolve('promised'), () => 'returned')).answers, []);
  assert.deepEqual(await offered(() => {
    throw new Error('its fault');
  }, (_message, _sender, answer) => (answer as Fn)()), { answers: [{ value: 'null' }], uncaught: ['its fault'] });
  assert.deepEqual(await offered((_message, _sender, answer) => (answer as Fn)(1n)), { answers: [{ error: FAULTS.unwritable }], uncaught: [FAULTS.unwritable] });
});

test('an answer is given to a callback with lastError, or as a promise; silence is an error for a callback alone', async () => {
  let lastError: string | undefined;
  const failing = (why: string | undefined, run: () => void): void => {
    lastError = why;
    run();
    lastError = undefined;
  };
  const called = (answer: Answer): Promise<unknown[]> => new Promise((resolve) => void given(Promise.resolve(answer), (...args: unknown[]) => resolve([args, lastError]), failing));
  assert.deepEqual(await called({ value: '{"a":1}' }), [[{ a: 1 }], undefined]);
  assert.deepEqual(await called({ error: 'why' }), [[], 'why']);
  assert.deepEqual(await called({ none: true }), [[], FAULTS.silent]);
  assert.deepEqual(await given(Promise.resolve({ value: '{"a":1}' }), undefined, failing), { a: 1 });
  assert.equal(await given(Promise.resolve({ none: true }), undefined, failing), undefined);
  await assert.rejects(given(Promise.resolve({ error: 'why' }), undefined, failing)!, { message: 'why' });
});

test('sendMessage’s arguments: a receiver may stand first, options after the message, a callback last', () => {
  const back = (): void => undefined;
  const of = (...args: unknown[]): unknown[] => {
    const { to, message, callback } = messageArguments(args);
    return [to, message, callback === back];
  };
  assert.deepEqual(of('hello'), [undefined, 'hello', false]);
  assert.deepEqual(of({ a: 1 }, back), [undefined, { a: 1 }, true]);
  assert.deepEqual(of('id', { a: 1 }), ['id', { a: 1 }, false]);
  assert.deepEqual(of(null, 'hello', back), [undefined, 'hello', true]);
  assert.deepEqual(of({ a: 1 }, { o: 1 }), [undefined, { a: 1 }, false]);
  assert.deepEqual(of('id', 'hello', { o: 1 }, back), ['id', 'hello', true]);
  assert.deepEqual(of(back), [undefined, back, false], 'one alone is the message, and cannot be written');
  const words = 'Error in invocation of runtime.sendMessage(optional string extensionId, any message, optional object options, optional function callback): No matching signature.';
  for (const wrong of [[], [1, 2, 3, 4], ['id', 1, 5], [{}, 5], [5, 1, {}]]) assert.throws(() => messageArguments(wrong), { name: 'TypeError', message: words });
});

test('connect’s arguments: a receiver, a name, both or neither', () => {
  const of = (...args: unknown[]): unknown[] => Object.values(connectArguments(args));
  assert.deepEqual([of(), of('id'), of({ name: 'a' }), of('id', { name: 'a' }), of(null, { name: 'a' }), of('id', null), of({})], [[undefined, ''], ['id', ''], [undefined, 'a'], ['id', 'a'], [undefined, 'a'], ['id', ''], [undefined, '']]);
  for (const wrong of [[5], [{ name: 5 }], ['id', 5], [5, {}], ['id', {}, 1]]) assert.throws(() => connectArguments(wrong), { name: 'TypeError', message: 'Error in invocation of runtime.connect(optional string extensionId, optional object connectInfo): No matching signature.' });
});

test('a value of a page comes to an extension as Chromium converts it', () => {
  const circle: Record<string, unknown> = { n: 1 };
  circle['own'] = circle;
  const twice = { x: 1 };
  const got = plain({ circle, two: [twice, twice], re: /x/g, date: new Date(0), map: new Map([[1, 2]]), numbers: [NaN, Infinity, 1.5], u: undefined, f: () => 1, big: 1n, sparse: Object.assign(Array(3), { 0: 1, 2: 3 }), get broken() { return assert.fail(); }, w: null, json: { toJSON: () => 'x' } });
  assert.deepEqual(got, { circle: { n: 1, own: null }, two: [{ x: 1 }, { x: 1 }], re: {}, date: {}, map: {}, numbers: [null, null, 1.5], sparse: [1, null, 3], broken: null, w: null, json: {} });
  assert.deepEqual([undefined, NaN, () => 1, Symbol('x'), 'text', 0, false].map((one) => plain(one)), [undefined, undefined, undefined, undefined, 'text', 0, false]);
  const bytes = new Uint8Array([1, 2, 3, 4]);
  assert.deepEqual(plain({ a: bytes.subarray(1, 3), b: bytes.buffer }), { a: new Uint8Array([2, 3]).buffer, b: bytes.buffer });
  let deep: unknown = 1;
  for (let at = 0; at < 5000; at += 1) deep = [deep];
  assert.doesNotThrow(() => plain(deep));
});

test('an event says when it is first listened to and when it is not any more', () => {
  const changes: boolean[] = [];
  const { api, listeners } = eventOf((heard) => changes.push(heard));
  const event = api as Record<'addListener' | 'removeListener' | 'hasListener' | 'hasListeners', Fn>;
  const one: Fn = () => undefined;
  const two: Fn = () => undefined;
  event.addListener('nothing that can be called');
  event.addListener(one);
  event.addListener(one);
  event.addListener(two);
  assert.deepEqual([event.hasListener(one), listeners.size], [true, 2]);
  event.removeListener(one);
  event.removeListener(one);
  event.removeListener(two);
  assert.deepEqual([changes, event.hasListeners()], [[true, false], false]);
});

test('a port: messages in order, closed once, by either side', () => {
  type Port = { name: string; sender?: unknown; postMessage: Fn; disconnect: Fn; onMessage: { addListener: Fn }; onDisconnect: { addListener: Fn } };
  const out: string[] = [];
  let failure: string | undefined;
  const make = (sender?: unknown): { port: Port; said: (text: string) => void; ended: (why: string | null) => void; seen: unknown[] } => {
    const seen: unknown[] = [];
    const end = portOf({
      name: 'line',
      sender,
      post: (text) => out.push(text),
      close: () => out.push('closed'),
      failing: (why, run) => {
        failure = why;
        run();
        failure = undefined;
      },
    });
    const port = end.port as Port;
    port.onMessage.addListener((message: unknown, from: unknown) => seen.push([message, from === port]));
    port.onDisconnect.addListener((from: unknown) => seen.push(['gone', from === port, failure]));
    return { ...end, port, seen };
  };
  const mine = make({ id: 'x' });
  assert.deepEqual([mine.port.name, mine.port.sender], ['line', { id: 'x' }]);
  mine.port.postMessage({ a: 1 });
  mine.said('2');
  mine.port.disconnect();
  mine.port.disconnect();
  mine.said('3');
  mine.ended('late');
  assert.deepEqual([out, mine.seen], [['{"a":1}', 'closed'], [[2, true]]], 'who closes it hears nothing of it any more');
  assert.throws(() => mine.port.postMessage(1), { message: FAULTS.closed });
  const theirs = make();
  assert.deepEqual(['sender' in theirs.port, theirs.port.sender], [true, undefined]);
  assert.throws(() => theirs.port.postMessage(), { message: 'Insufficient number of arguments.' });
  theirs.ended('why');
  theirs.ended('again');
  assert.deepEqual(theirs.seen, [['gone', true, 'why']]);
  assert.throws(() => theirs.port.postMessage(1), { message: FAULTS.closed });
});
