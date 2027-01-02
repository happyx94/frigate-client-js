import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrigateClient, FrigateError, ExportFailedError, ExportTimeoutError, isNotFound } from 'frigate-client';

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

// Routes "METHOD /path" to a handler; a handler may be a list, used up one answer at a time.
function fake(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ url, path: u.pathname, init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    let h = routes[`${init.method} ${u.pathname}`];
    if (Array.isArray(h)) h = h.length > 1 ? h.shift() : h[0];
    if (!h) return json({ detail: 'Not Found' }, 404);
    const r = await h(u, init);
    return r instanceof Response ? r : json(r);
  };
  return { fetch, calls };
}

const exp = (id, inProgress = false) => ({
  id,
  camera: 'front door',
  name: 'Porch',
  date: 1700000000,
  video_path: `/media/frigate/exports/${id}.mp4`,
  thumb_path: `/media/frigate/clips/export/${id}.webp`,
  in_progress: inProgress,
  export_case: null,
});
const missing = () => json({ success: false, message: 'Export not found' }, 404);

test('exports and export read fresh JSON', async () => {
  const { fetch, calls } = fake({
    'GET /api/exports': () => [exp('a_1')],
    'GET /api/exports/a_1': () => exp('a_1', true),
    'GET /api/exports/nope': missing,
  });
  const c = new FrigateClient('http://f', { fetch });
  const list = await c.exports();
  assert.equal(list.length, 1);
  assert.equal(list[0].camera, 'front door');
  assert.equal((await c.export('a_1')).in_progress, true);
  await assert.rejects(c.export('nope'), (e) => isNotFound(e));
  // Frigate's nginx caches JSON GETs for 5 s; export reads skip it.
  for (const call of calls) assert.equal(call.init.headers['x-cache-bypass'], '1');
});

test('startExport sends the body and returns the ID', async () => {
  const { fetch, calls } = fake({
    'POST /api/export/front%20door/start/1700000000.0/end/1700000030.5': () =>
      json({ success: true, message: 'Export queued.', export_id: 'front_door_abc123', status: 'queued' }, 202),
  });
  const c = new FrigateClient('http://f', { fetch });
  const id = await c.startExport('front door', new Date(1700000000000), 1700000030.5, { name: 'Porch', preview: true });
  assert.equal(id, 'front_door_abc123');
  assert.deepEqual(calls[0].body, { source: 'preview', name: 'Porch' });
  assert.equal(calls[0].init.headers['x-csrf-token'], '1');
});

test('startExport gives a whole end a decimal point when the start has one', async () => {
  const { fetch, calls } = fake({
    'POST /api/export/cam/start/1700000000.5/end/1700000030.0': () =>
      json({ success: true, message: 'Export queued.', export_id: 'cam_x', status: 'queued' }, 202),
  });
  assert.equal(await new FrigateClient('http://f', { fetch }).startExport('cam', 1700000000.5, 1700000030), 'cam_x');
  assert.equal(calls.length, 1);
});

test('startExport checks the range before sending', async () => {
  const { fetch, calls } = fake({});
  const c = new FrigateClient('http://f', { fetch });
  const s = 1700000000;
  for (const [a, b] of [[s, s], [s + 5, s], [0, s], [-1, s], [s, 253402300800], [Number.NaN, s], [s, Number.POSITIVE_INFINITY], [new Date(0), s]]) {
    await assert.rejects(c.startExport('cam', a, b), TypeError, `${a} ${b}`);
  }
  assert.equal(calls.length, 0);
});

test('startExport errors', async () => {
  const { fetch } = fake({
    'POST /api/export/cam/start/1700000000/end/1700000030': () => json({ success: false, message: 'No recordings found for time range' }, 400),
    'POST /api/export/odd/start/1700000000/end/1700000030': () => ({ success: true }),
  });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.startExport('cam', 1700000000, 1700000030), (e) => e instanceof FrigateError && e.status === 400 && /No recordings/.test(e.message));
  await assert.rejects(c.startExport('odd', 1700000000, 1700000030), /no export_id/);
});

test('timelapse uses the custom endpoint, or the old playback option', async () => {
  const { fetch, calls } = fake({
    'POST /api/export/custom/new/start/1700000000/end/1700000030': () => json({ success: true, export_id: 'new_x' }, 202),
    'POST /api/export/old/start/1700000000/end/1700000030': () => ({ success: true, export_id: 'old_y' }),
    'POST /api/export/custom/nocam/start/1700000000/end/1700000030': () => json({ success: false, message: 'nocam is not a valid camera.' }, 404),
  });
  const c = new FrigateClient('http://f', { fetch });
  assert.equal(await c.startExport('new', 1700000000, 1700000030, { timelapse: true }), 'new_x');
  assert.deepEqual(calls[0].body, { source: 'recordings' });

  assert.equal(await c.startExport('old', 1700000000, 1700000030, { timelapse: true }), 'old_y');
  assert.equal(calls[1].path, '/api/export/custom/old/start/1700000000/end/1700000030');
  assert.deepEqual(calls[2].body, { source: 'recordings', playback: 'timelapse_25x' });

  // Frigate's own 404 is an answer, not a missing route.
  await assert.rejects(c.startExport('nocam', 1700000000, 1700000030, { timelapse: true }), (e) => isNotFound(e));
  assert.equal(calls.length, 4);
});

test('waitForExport waits through queued and in progress', async () => {
  const { fetch } = fake({
    'GET /api/exports/cam_q': [missing, () => exp('cam_q', true), () => exp('cam_q', false)],
    'GET /api/jobs/export/cam_q': () => ({ id: 'cam_q', status: 'queued', camera: 'cam' }),
  });
  const c = new FrigateClient('http://f', { fetch });
  const e = await c.waitForExport('cam_q', { intervalMs: 5, timeoutMs: 5000 });
  assert.equal(e.in_progress, false);
});

test('waitForExport reports a failed job', async () => {
  const { fetch } = fake({
    'GET /api/exports/cam_f': missing,
    'GET /api/jobs/export/cam_f': () => ({ id: 'cam_f', status: 'failed', camera: 'cam', error_message: 'ffmpeg exited' }),
  });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.waitForExport('cam_f', { intervalMs: 5 }), (e) => e instanceof ExportFailedError && e.status === 'failed' && /ffmpeg exited/.test(e.message));
});

test('waitForExport times out and stops on abort', async () => {
  const { fetch, calls } = fake({
    'GET /api/exports/cam_s': () => exp('cam_s', true),
    // Older servers have no jobs API: a missing export keeps the wait going.
    'GET /api/exports/cam_old': missing,
  });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.waitForExport('cam_s', { intervalMs: 5, timeoutMs: 100 }), ExportTimeoutError);
  await assert.rejects(c.waitForExport('cam_old', { intervalMs: 5, timeoutMs: 100 }), ExportTimeoutError);

  const ac = new AbortController();
  const p = c.waitForExport('cam_s', { intervalMs: 60000, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('stop')), 20);
  const t0 = Date.now();
  await assert.rejects(p, /stop/);
  assert.ok(Date.now() - t0 < 5000);
  assert.ok(calls.length > 2);
});

test('waitForExport ends when 0.18 knows neither the export nor a job', async () => {
  const { fetch } = fake({
    'GET /api/exports/cam_gone': missing,
    'GET /api/jobs/export/cam_gone': () => json({ success: false, message: 'Job not found' }, 404),
  });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.waitForExport('cam_gone', { intervalMs: 5 }), (e) => isNotFound(e) && /Export not found/.test(e.message));
});

test('waitForExport timeout cuts off a poll that hangs', async () => {
  // Answers only when the request is aborted, like a server that never replies.
  const hang = (_u, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  const { fetch } = fake({ 'GET /api/exports/cam_h': hang });
  const c = new FrigateClient('http://f', { fetch });
  const t0 = Date.now();
  await assert.rejects(c.waitForExport('cam_h', { timeoutMs: 50 }), (e) => e instanceof ExportTimeoutError && e.id === 'cam_h');
  assert.ok(Date.now() - t0 < 5000);

  // The caller's signal still works alongside a timeout.
  const ac = new AbortController();
  const p = c.waitForExport('cam_h', { timeoutMs: 60000, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('stop')), 20);
  await assert.rejects(p, /stop/);
});

test('ExportFailedError keeps the server message', () => {
  const e = new ExportFailedError('x', 'failed', 'ffmpeg exited');
  assert.equal(e.serverMessage, 'ffmpeg exited');
  assert.equal(new ExportFailedError('x', 'cancelled').serverMessage, undefined);
});

test('renameExport picks the form by version', async () => {
  let version = '0.18.4-1a2b3c';
  const { fetch, calls } = fake({
    'GET /api/version': () => new Response(version),
    'PATCH /api/export/cam_1/rename': () => ({ success: true }),
    'PATCH /api/export/cam_1/New%20name': () => ({ success: true }),
  });
  const c = new FrigateClient('http://f', { fetch });
  await c.renameExport('cam_1', 'New name');
  assert.deepEqual(calls[1].body, { name: 'New name' });
  version = '0.15.2-abc';
  await c.renameExport('cam_1', 'New name');
  assert.equal(calls[3].path, '/api/export/cam_1/New%20name');
  await assert.rejects(c.renameExport('cam_1', 'a/b'), TypeError);
  await assert.rejects(c.renameExport('cam_1', ''), TypeError);
});

test('deleteExport falls back to the old route on 405', async () => {
  const { fetch, calls } = fake({
    'POST /api/exports/delete': (u, init) => {
      const id = JSON.parse(init.body).ids[0];
      if (id === 'old_1') return json({ detail: 'Method Not Allowed' }, 405);
      if (id === 'busy') return json({ success: false, message: 'Export busy is still in progress' }, 400);
      return { success: true };
    },
    'DELETE /api/export/old_1': () => ({ success: true }),
  });
  const c = new FrigateClient('http://f', { fetch });
  await c.deleteExport('new_1');
  assert.deepEqual(calls[0].body, { ids: ['new_1'] });
  await c.deleteExport('old_1');
  assert.equal(calls[2].init.method, 'DELETE');
  await assert.rejects(c.deleteExport('busy'), (e) => e instanceof FrigateError && e.status === 400);
});

test('exportVideo streams past the cap from outside /api', async () => {
  const big = 'x'.repeat(5000);
  const { fetch, calls } = fake({ 'GET /sub/exports/cam_v.mp4': () => new Response(big) });
  const c = new FrigateClient('http://f/sub', { fetch, maxResponseSize: 100 });
  const e = { id: 'cam_v', video_path: '/media/frigate/exports/cam_v.mp4' };
  assert.equal(c.exportVideoURL(e), 'http://f/sub/exports/cam_v.mp4');
  const res = await c.exportVideo(e);
  assert.equal((await res.text()).length, 5000);
  assert.equal(calls[0].init.headers['x-cache-bypass'], undefined);
  assert.throws(() => c.exportVideoURL({ id: 'n', video_path: '' }), TypeError);
});

test('waitForExport: a timeout or interval past the timer limit does not fire at once', async () => {
  // setTimeout fires at once for Infinity or anything over 2^31-1 ms.
  for (const timeoutMs of [Infinity, 2 ** 31, 30 * 24 * 3600 * 1000]) {
    const { fetch } = fake({ 'GET /api/exports/cam_l': [() => exp('cam_l', true), () => exp('cam_l', true), () => exp('cam_l', false)] });
    const c = new FrigateClient('http://f', { fetch });
    const e = await c.waitForExport('cam_l', { intervalMs: 5, timeoutMs });
    assert.equal(e.in_progress, false, `timeoutMs ${timeoutMs}`);
  }
  const { fetch, calls } = fake({ 'GET /api/exports/cam_i': () => exp('cam_i', true) });
  const c = new FrigateClient('http://f', { fetch });
  const ac = new AbortController();
  const p = c.waitForExport('cam_i', { intervalMs: Infinity, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('stop')), 50);
  await assert.rejects(p, /stop/);
  assert.ok(calls.length <= 2, `polled ${calls.length} times in 50 ms`);
});

test('startExport sends stream only when set', async () => {
  const ok = () => json({ success: true, message: 'Export queued.', export_id: 'cam_s', status: 'queued' }, 202);
  const { fetch, calls } = fake({
    'POST /api/export/cam/start/100/end/200': ok,
    'POST /api/export/custom/cam/start/100/end/200': ok,
  });
  const c = new FrigateClient('http://f', { fetch });
  await c.startExport('cam', 100, 200, { stream: 'sub' });
  assert.deepEqual(calls[0].body, { source: 'recordings', stream: 'sub' });
  // Left out when not set, so older servers get the same body as before.
  await c.startExport('cam', 100, 200, { name: 'x' });
  assert.deepEqual(calls[1].body, { source: 'recordings', name: 'x' });
  // The custom endpoint used for timelapses takes no stream.
  await c.startExport('cam', 100, 200, { timelapse: true, stream: 'main' });
  assert.equal(calls[2].path, '/api/export/custom/cam/start/100/end/200');
  assert.equal('stream' in calls[2].body, false);
});
