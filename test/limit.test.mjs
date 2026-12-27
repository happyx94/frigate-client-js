import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrigateClient, TooLargeError, FrigateError, DEFAULT_MAX_RESPONSE_SIZE } from 'frigate-client';

const enc = new TextEncoder();

// A body sent in chunks, recording how many were pulled and whether it was cancelled.
function chunked(parts, headers = {}) {
  const state = { pulled: 0, cancelled: false };
  let i = 0;
  const stream = new ReadableStream({
    pull(ctrl) {
      if (i >= parts.length) return ctrl.close();
      state.pulled++;
      ctrl.enqueue(enc.encode(parts[i++]));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { res: new Response(stream, { status: 200, headers }), state };
}

const client = (res, maxResponseSize) =>
  new FrigateClient('http://frigate:5000', { fetch: async () => res, maxResponseSize });

test('a Content-Length over the cap fails before the body is read', { timeout: 5000 }, async () => {
  const state = { pulled: 0, cancelled: false };
  // pull never enqueues: reading the body would hang
  const stream = new ReadableStream({ pull: () => new Promise(() => { state.pulled++; }), cancel() { state.cancelled = true; } }, { highWaterMark: 0 });
  const res = new Response(stream, { status: 200, headers: { 'content-length': '200' } });
  const err = await client(res, 100).latestFrame('cam').catch((e) => e);
  assert.ok(err instanceof TooLargeError, String(err));
  assert.equal(err.limit, 100);
  assert.equal(err.context, 'GET /cam/latest.jpg');
  assert.equal(err.name, 'TooLargeError');
  assert.match(err.message, /larger than 100 bytes/);
  assert.equal(state.pulled, 0);
  assert.equal(state.cancelled, true);
});

test('a streamed body over the cap stops reading and cancels', async () => {
  const { res, state } = chunked(['a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60), 'd'.repeat(60)]);
  await assert.rejects(client(res, 100).eventSnapshot('1.0-x'), TooLargeError);
  assert.equal(state.cancelled, true);
  assert.ok(state.pulled < 4, `pulled ${state.pulled}`);
});

test('JSON calls are capped too', async () => {
  const body = JSON.stringify({ pad: 'x'.repeat(200) });
  await assert.rejects(client(chunked([body.slice(0, 50), body.slice(50)]).res, 100).getJSON('/whatever'), TooLargeError);
  await assert.rejects(client(chunked([body]).res, 100).config(), TooLargeError);
  await assert.rejects(client(chunked(['"0.18.4-' + 'x'.repeat(200) + '"']).res, 100).version(), TooLargeError);
});

test('a body right at the cap comes through whole, across chunks', async () => {
  const parts = ['{"a":"', 'x'.repeat(80), '","b":', '12345}'];
  const total = parts.join('');
  assert.ok(total.length <= 100);
  const v = await client(chunked(parts).res, total.length).getJSON('/whatever');
  assert.deepEqual(v, { a: 'x'.repeat(80), b: 12345 });
  const bytes = await client(chunked(['ab', 'cd', 'ef']).res, 6).eventThumbnail('1.0-x', 'jpg');
  assert.deepEqual([...bytes], [...enc.encode('abcdef')]);
  // UTF-8 split across chunks decodes cleanly
  const s = enc.encode('"caf\u00e9"');
  const res = new Response(new ReadableStream({ start(c) { c.enqueue(s.slice(0, 5)); c.enqueue(s.slice(5)); c.close(); } }));
  assert.equal(await client(res, 100).getJSON('/x'), 'caf\u00e9');
});

test('null or Infinity turns the cap off; bad values are refused', async () => {
  const big = 'z'.repeat(300);
  for (const max of [null, Infinity]) {
    const res = new Response(big, { headers: { 'content-length': '300' } });
    assert.equal((await client(res, max).latestFrame('cam')).byteLength, 300);
  }
  for (const max of [0, -1, 1.5, NaN, '10']) {
    assert.throws(() => client(new Response(''), max), TypeError, String(max));
  }
  assert.equal(DEFAULT_MAX_RESPONSE_SIZE, 64 * 1024 * 1024);
  // the default lets a normal body through
  const ok = new FrigateClient('http://frigate:5000', { fetch: async () => new Response('{"cameras":{}}') });
  assert.deepEqual(await ok.getJSON('/stats'), { cameras: {} });
});

test('clips and request() are not capped', async () => {
  const big = 'm'.repeat(500);
  const res = await client(chunked([big]).res, 10).eventClip('1.0-x');
  assert.equal((await res.arrayBuffer()).byteLength, 500);
  const raw = await client(chunked([big]).res, 10).request('GET', '/anything');
  assert.equal((await raw.text()).length, 500);
});

test('a custom fetch without a stream body is checked after reading', async () => {
  const fake = (text) => async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: null,
    text: async () => text,
    arrayBuffer: async () => enc.encode(text).buffer,
  });
  const small = new FrigateClient('http://f', { fetch: fake('{"ok":true}'), maxResponseSize: 100 });
  assert.deepEqual(await small.getJSON('/x'), { ok: true });
  const big = new FrigateClient('http://f', { fetch: fake(JSON.stringify('y'.repeat(200))), maxResponseSize: 100 });
  await assert.rejects(big.getJSON('/x'), TooLargeError);
  await assert.rejects(big.latestFrame('cam'), TooLargeError);
  // 40 characters but 120 bytes of UTF-8: the cap counts bytes
  const wide = new FrigateClient('http://f', { fetch: fake(JSON.stringify('\u4e2d'.repeat(40))), maxResponseSize: 100 });
  await assert.rejects(wide.getJSON('/x'), TooLargeError);
});

test('TooLargeError is not a FrigateError', () => {
  const e = new TooLargeError('GET /x', 5);
  assert.ok(e instanceof Error);
  assert.ok(!(e instanceof FrigateError));
});
