import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FrigateClient, FrigateError, isNotFound, durationMs, inProgress, isKnownSeverity, KNOWN_SEVERITIES } from 'frigate-client';

const fixture = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8');

// A tiny fake server: routes "METHOD /path" to a handler, records every request.
function fake(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ url, path: u.pathname, query: Object.fromEntries(u.searchParams), init });
    const h = routes[`${init.method} ${u.pathname}`];
    if (!h) return new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 });
    const r = await h(u, init, calls.length);
    if (r instanceof Response) return r;
    return new Response(typeof r === 'string' ? r : JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}

test('base URL gets /api appended once', () => {
  const f = async () => new Response('');
  assert.equal(new FrigateClient('http://frigate:5000', { fetch: f }).baseURL, 'http://frigate:5000/api');
  assert.equal(new FrigateClient('http://frigate:5000/api/', { fetch: f }).baseURL, 'http://frigate:5000/api');
  assert.equal(new FrigateClient(' https://x.example/sub/ ', { fetch: f }).baseURL, 'https://x.example/sub/api');
  assert.throws(() => new FrigateClient('frigate:5000', { fetch: f }), TypeError);
  assert.throws(() => new FrigateClient('ftp://frigate', { fetch: f }), TypeError);
  assert.throws(() => new FrigateClient('http://', { fetch: f }), TypeError);
  assert.throws(() => new FrigateClient('http://u:p@frigate:5000', { fetch: f }), /options.user/);
});

test('base URL errors never repeat the URL', () => {
  const f = async () => new Response('');
  for (const raw of ['nvr:hunter2@frigate:5000', 'ftp://u:hunter2@h', 'http://u:hunter2@', 'http://u:hunter2@:5000', 'hunter2']) {
    assert.throws(() => new FrigateClient(raw, { fetch: f }), (err) => {
      assert.ok(err instanceof TypeError);
      assert.ok(!err.message.includes('hunter2'), `${raw} gave ${err.message}`);
      return true;
    });
  }
});

test('events builds the query and decodes the list', async () => {
  const { fetch, calls } = fake({ 'GET /api/events': () => fixture('events.json') });
  const c = new FrigateClient('http://frigate:5000', { fetch });
  const evs = await c.events({
    cameras: ['front_door', 'back yard'],
    labels: ['person'],
    after: new Date(1734567000500),
    before: 1734568000,
    hasSnapshot: true,
    inProgress: false,
    limit: 5,
    minScore: 0.7,
  });
  assert.deepEqual(calls[0].query, {
    cameras: 'front_door,back yard',
    labels: 'person',
    after: '1734567000.5',
    before: '1734568000',
    has_snapshot: '1',
    in_progress: '0',
    limit: '5',
    min_score: '0.7',
    include_thumbnails: '0',
  });
  assert.ok(evs.length >= 2);
  const e = evs[0];
  assert.equal(typeof e.start_time, 'number');
  assert.equal(typeof e.id, 'string');
  assert.ok(Array.isArray(e.zones));
  const done = evs.find((x) => !inProgress(x));
  assert.ok(done);
  assert.equal(durationMs(done), Math.round((done.end_time - done.start_time) * 1000));
});

test('ids are escaped in paths', async () => {
  const { fetch, calls } = fake({ 'GET /api/events/a%2Fb%20c': () => ({ id: 'a/b c', start_time: '1734567890.5', end_time: null }) });
  const c = new FrigateClient('http://frigate:5000', { fetch });
  const e = await c.event('a/b c');
  assert.equal(calls[0].url, 'http://frigate:5000/api/events/a%2Fb%20c');
  assert.equal(e.start_time, 1734567890.5);
  assert.equal(e.end_time, null);
  assert.ok(inProgress(e));
});

test('reviews normalize times and pass filters', async () => {
  const { fetch, calls } = fake({ 'GET /api/review': () => fixture('review.json') });
  const c = new FrigateClient('http://frigate:5000', { fetch });
  const rs = await c.reviews({ severity: 'alert', reviewed: false, cameras: ['front_door'] });
  assert.deepEqual(calls[0].query, { severity: 'alert', reviewed: '0', cameras: 'front_door' });
  assert.equal(rs[0].start_time, 1734567889.9);
  assert.equal(rs[0].data.thumb_time, 1734567895.2);
  assert.equal(rs[1].end_time, null);
});

test('review start_time as an ISO string still comes back as a number', async () => {
  const { fetch } = fake({
    'GET /api/review/r1': () => ({ id: 'r1', camera: 'c', start_time: '2024-12-19T00:24:49.900Z', end_time: '', severity: 'alert', data: { thumb_time: '1734567895.2' } }),
  });
  const r = await new FrigateClient('http://f', { fetch }).review('r1');
  assert.equal(r.start_time, 1734567889.9);
  assert.equal(r.end_time, null);
  assert.equal(r.data.thumb_time, 1734567895.2);
});

test('write calls send JSON, the CSRF header and check success', async () => {
  const { fetch, calls } = fake({
    'POST /api/events/e1/sub_label': () => ({ success: true, message: 'ok' }),
    'POST /api/events/e1/retain': () => ({ success: true }),
    'DELETE /api/events/e1/retain': () => ({ success: true }),
    'POST /api/events/e1/description': () => ({ success: false, message: 'Event e1 not found' }),
    'POST /api/reviews/viewed': () => ({ success: true }),
    'DELETE /api/events/e1': () => ({ success: true }),
  });
  const c = new FrigateClient('http://f', { fetch });
  await c.setSubLabel('e1', 'Bob', 0.9);
  assert.deepEqual(JSON.parse(calls[0].init.body), { subLabel: 'Bob', subLabelScore: 0.9 });
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers['x-csrf-token'], '1');
  await c.retainEvent('e1');
  await c.retainEvent('e1', false);
  assert.equal(calls[2].init.method, 'DELETE');
  assert.equal(calls[2].init.headers['x-csrf-token'], '1');
  assert.equal(calls[2].init.body, undefined);
  await assert.rejects(c.setDescription('e1', 'x'), (err) => err instanceof FrigateError && /not found/.test(err.message));
  await c.markReviewed(['r1', 'r2']);
  assert.deepEqual(JSON.parse(calls[4].init.body), { ids: ['r1', 'r2'], reviewed: true });
  await assert.rejects(c.markUnreviewed([]), TypeError);
  await c.deleteEvent('e1');
});

test('GET requests carry no CSRF or content-type header', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': () => fixture('stats.json') });
  const s = await new FrigateClient('http://f', { fetch, headers: { 'x-proxy': 'y' } }).stats();
  assert.equal(calls[0].init.headers['x-csrf-token'], undefined);
  assert.equal(calls[0].init.headers['content-type'], undefined);
  assert.equal(calls[0].init.headers['x-proxy'], 'y');
  assert.equal(typeof s.service.uptime, 'number');
  assert.ok(Object.keys(s.cameras).length > 0);
});

test('createEvent and endEvent bodies', async () => {
  const { fetch, calls } = fake({
    'POST /api/events/front%20door/doorbell/create': () => ({ success: true, message: 'ok', event_id: '1734567890.1-abc' }),
    'PUT /api/events/1734567890.1-abc/end': () => ({ success: true }),
  });
  const c = new FrigateClient('http://f', { fetch });
  const id = await c.createEvent('front door', 'doorbell', { subLabel: 'ring', duration: 4.2, preCapture: 3.9 });
  assert.equal(id, '1734567890.1-abc');
  assert.deepEqual(JSON.parse(calls[0].init.body), { include_recording: true, sub_label: 'ring', duration: 5, pre_capture: 3 });
  await c.createEvent('front door', 'doorbell', { open: true, duration: 10, skipRecording: true });
  assert.deepEqual(JSON.parse(calls[1].init.body), { include_recording: false, duration: null });
  await c.endEvent(id);
  assert.deepEqual(JSON.parse(calls[2].init.body), { end_time: null });
  await c.endEvent(id, new Date(1734567900250));
  assert.deepEqual(JSON.parse(calls[3].init.body), { end_time: 1734567900.25 });
});

test('errors carry status, message and body', async () => {
  const { fetch } = fake({
    'GET /api/events/x': () => new Response(JSON.stringify({ success: false, message: 'Event not found' }), { status: 404 }),
    'GET /api/version': () => new Response('<html>bad gateway</html>', { status: 502 }),
    'GET /api/config': () => new Response(JSON.stringify({ detail: [{ msg: 'field required' }] }), { status: 422 }),
  });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.event('x'), (err) => {
    assert.ok(isNotFound(err));
    assert.equal(err.message, 'frigate: 404: Event not found');
    assert.match(err.body, /Event not found/);
    return true;
  });
  await assert.rejects(c.version(), (err) => err.status === 502 && err.message === 'frigate: 502' && /bad gateway/.test(err.body));
  await assert.rejects(c.config(), (err) => err.status === 422 && /field required/.test(err.message));
  assert.equal(isNotFound(new Error('x')), false);
});

test('version handles plain text and JSON strings', async () => {
  let body = '0.18.4-e078001\n';
  const { fetch } = fake({ 'GET /api/version': () => new Response(body) });
  const c = new FrigateClient('http://f', { fetch });
  assert.equal(await c.version(), '0.18.4-e078001');
  body = '"0.17.0-abc"';
  assert.equal(await c.version(), '0.17.0-abc');
});

test('cameraNames sorts config keys', async () => {
  const { fetch } = fake({ 'GET /api/config': () => ({ cameras: { porch: {}, driveway: {}, back: {} } }) });
  assert.deepEqual(await new FrigateClient('http://f', { fetch }).cameraNames(), ['back', 'driveway', 'porch']);
});

test('media: bytes, options and URLs', async () => {
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const { fetch, calls } = fake({
    'GET /api/events/e1/snapshot.jpg': () => new Response(jpg),
    'GET /api/front_door/latest.jpg': () => new Response(jpg),
    'GET /api/events/e1/thumbnail.webp': () => new Response(jpg),
    'GET /api/events/e1/clip.mp4': () => new Response('mp4data'),
  });
  const c = new FrigateClient('http://f:5000', { fetch });
  const b = await c.eventSnapshot('e1', { boundingBox: true, crop: true, height: 480, quality: 70 });
  assert.deepEqual([...b], [...jpg]);
  assert.deepEqual(calls[0].query, { bbox: '1', crop: '1', height: '480', quality: '70' });
  await c.latestFrame('front_door', { crop: true, timestamp: true });
  assert.deepEqual(calls[1].query, { timestamp: '1' });
  await c.eventThumbnail('e1');
  const clip = await c.eventClip('e1');
  assert.equal(await clip.text(), 'mp4data');
  assert.equal(c.snapshotURL('e 1', { boundingBox: true }), 'http://f:5000/api/events/e%201/snapshot.jpg?bbox=1');
  assert.equal(c.clipURL('e1'), 'http://f:5000/api/events/e1/clip.mp4');
  assert.equal(c.recordingClipURL('front door', 100, new Date(200500)), 'http://f:5000/api/front%20door/start/100.0/end/200.5/clip.mp4');
  assert.equal(c.url('review', { cameras: ['a', 'b'], x: undefined }), 'http://f:5000/api/review?cameras=a%2Cb');
});

test('recordings', async () => {
  const { fetch, calls } = fake({
    'GET /api/porch/recordings': () => [{ id: 'r', start_time: 10.5, end_time: 20.5, duration: 10, segment_size: 1.2, motion: 3, objects: 0 }],
  });
  const r = await new FrigateClient('http://f', { fetch }).recordings('porch', { after: 10, before: 30 });
  assert.deepEqual(calls[0].query, { after: '10', before: '30' });
  assert.equal(r[0].end_time, 20.5);
  // Frigate's server-side defaults are frozen at startup, so the client always sends both bounds.
  await new FrigateClient('http://f', { fetch }).recordings('porch');
  const now = Date.now() / 1000;
  const { after, before } = calls[1].query;
  assert.ok(Math.abs(Number(before) - now) < 5);
  assert.equal(Number(before) - Number(after), 3600);
});

test('recordings drops a null heatmap and keeps a real one', async () => {
  const { fetch } = fake({
    'GET /api/porch/recordings': () => [
      { id: 'a', start_time: 1, end_time: 2, motion_heatmap: null },
      { id: 'b', start_time: 2, end_time: 3, motion_heatmap: { 3: 7 } },
    ],
  });
  const r = await new FrigateClient('http://f', { fetch }).recordings('porch', { after: 0, before: 10 });
  assert.equal('motion_heatmap' in r[0], false);
  assert.deepEqual(r[1].motion_heatmap, { 3: 7 });
});

test('recordingsSummary and recordingDays', async () => {
  const { fetch, calls } = fake({
    'GET /api/porch/recordings/summary': () => [
      { day: '2026-12-02', events: 1, hours: [{ hour: '07', events: 1, motion: 5, objects: 2, duration: 3600 }] },
    ],
    'GET /api/recordings/summary': () => ({ '2026-12-02': true, '2026-11-30': true, '2026-12-01': false }),
  });
  const c = new FrigateClient('http://f', { fetch });
  const days = await c.recordingsSummary('porch', 'Europe/Berlin');
  assert.deepEqual(calls[0].query, { timezone: 'Europe/Berlin' });
  assert.equal(days[0].hours[0].duration, 3600);
  await c.recordingsSummary('porch');
  assert.deepEqual(calls[1].query, { timezone: 'utc' });

  assert.deepEqual(await c.recordingDays(), ['2026-11-30', '2026-12-02']);
  assert.deepEqual(calls[2].query, { cameras: 'all', timezone: 'utc' });
  await c.recordingDays(['porch', 'back yard'], 'UTC');
  assert.deepEqual(calls[3].query, { cameras: 'porch,back yard', timezone: 'UTC' });
});

test('recordingsSummary sorts days and hours across a DST change', async () => {
  const h = (hour) => ({ hour, events: 0, motion: 0, objects: 0, duration: 10 });
  const { fetch } = fake({
    'GET /api/porch/recordings/summary': () => [
      { day: '2026-11-01', events: 0, hours: [h('01'), h('00'), h('03'), h('02'), { ...h('01'), duration: 20 }] },
      { day: '2026-10-31', events: 0, hours: [h('23')] },
      { day: '2026-11-02', events: 0, hours: [h('05')] },
    ],
  });
  const days = await new FrigateClient('http://f', { fetch }).recordingsSummary('porch');
  const got = days.flatMap((d) => [d.day, ...d.hours.map((x) => x.hour)]);
  assert.deepEqual(got, ['2026-11-02', '05', '2026-11-01', '03', '02', '01', '01', '00', '2026-10-31', '23']);
  assert.equal(days[1].hours[2].duration, 20);
});

test('recordingDays and recordingsSummary handle an empty answer', async () => {
  const { fetch } = fake({ 'GET /api/recordings/summary': () => ({}), 'GET /api/porch/recordings/summary': () => [] });
  const c = new FrigateClient('http://f', { fetch });
  assert.deepEqual(await c.recordingDays(['nope']), []);
  assert.deepEqual(await c.recordingsSummary('porch'), []);
});

test('recordingGaps sends both bounds, cameras and a whole-second scale', async () => {
  const { fetch, calls } = fake({ 'GET /api/recordings/unavailable': () => [{ start_time: 1000, end_time: 4600 }] });
  const c = new FrigateClient('http://f', { fetch });
  const gaps = await c.recordingGaps({ cameras: ['porch'], after: 1000, before: new Date(4600000), scale: 5.9 });
  assert.deepEqual(gaps, [{ start_time: 1000, end_time: 4600 }]);
  assert.deepEqual(calls[0].query, { after: '1000', before: '4600', cameras: 'porch', scale: '5' });

  await c.recordingGaps({ after: 1, before: 10, scale: 0.2 });
  assert.equal(calls[1].query.scale, '1');
  assert.equal(calls[1].query.cameras, 'all');
  await c.recordingGaps({ after: 1, before: 10, scale: 1e21 });
  assert.equal(calls[2].query.scale, '2147483647');
  calls.splice(2, 1);
  await c.recordingGaps({ after: 1, before: 10, scale: 0 });
  await c.recordingGaps({ after: 1, before: 10, scale: -3 });
  assert.equal('scale' in calls[2].query, false);
  assert.equal('scale' in calls[3].query, false);

  await c.recordingGaps();
  const { after, before } = calls[4].query;
  assert.ok(Math.abs(Number(before) - Date.now() / 1000) < 5);
  assert.equal(Number(before) - Number(after), 3600);
  await assert.rejects(c.recordingGaps({ before: Number.POSITIVE_INFINITY }), TypeError);
  const n = calls.length;
  for (const q of [{ after: 0, before: 10 }, { after: -5, before: 10 }, { after: 1, before: 253402300800 }, { after: Number.NaN, before: 10 }, { before: -1 }]) {
    await assert.rejects(c.recordingGaps(q), TypeError);
  }
  assert.equal(calls.length, n);
});

test('recordingClip streams the range and refuses a bad one', async () => {
  const big = 'x'.repeat(5000);
  const { fetch, calls } = fake({ 'GET /api/front%20door/start/100.0/end/200.5/clip.mp4': () => new Response(big) });
  const c = new FrigateClient('http://f', { fetch, maxResponseSize: 100 });
  const res = await c.recordingClip('front door', 100, new Date(200500));
  assert.equal((await res.text()).length, 5000);
  assert.equal(calls.length, 1);
  await assert.rejects(c.recordingClip('front door', 200, 200), TypeError);
  await assert.rejects(c.recordingClip('front door', 300, 200), TypeError);
  await assert.rejects(c.recordingClip('front door', Number.NaN, 200), TypeError);
  assert.equal(calls.length, 1);
});

test('clip paths send both times whole or both with a decimal point, as Frigate 0.14 needs', () => {
  const c = new FrigateClient('http://f');
  const p = (a, b) => c.recordingClipURL('cam', a, b).replace('http://f/api/cam', '');
  assert.equal(p(100, 200), '/start/100/end/200/clip.mp4');
  assert.equal(p(100.5, 200.25), '/start/100.5/end/200.25/clip.mp4');
  assert.equal(p(100, 200.25), '/start/100.0/end/200.25/clip.mp4');
  assert.equal(p(100.5, 200), '/start/100.5/end/200.0/clip.mp4');
});

test('recordingClip gives a whole end a decimal point when the start has one', async () => {
  const { fetch, calls } = fake({ 'GET /api/cam/start/100.5/end/200.0/clip.mp4': () => new Response('mp4') });
  await new FrigateClient('http://f', { fetch }).recordingClip('cam', 100.5, 200);
  assert.equal(calls.length, 1);
});

test('recordingClip passes on the 400 Frigate sends for an empty range', async () => {
  const { fetch } = fake({
    'GET /api/porch/start/1000/end/1010/clip.mp4': () =>
      new Response(JSON.stringify({ success: false, message: 'No recordings found for the specified time range' }), { status: 400 }),
  });
  const err = await new FrigateClient('http://f', { fetch }).recordingClip('porch', 1000, 1010).catch((e) => e);
  assert.ok(err instanceof FrigateError);
  assert.equal(err.status, 400);
});

function loginResponse(token, cookieName = 'frigate_token') {
  return new Response('', {
    status: 200,
    headers: [['set-cookie', `${cookieName}=${token}; HttpOnly; Max-Age=86400; Path=/; SameSite=lax`]],
  });
}

test('login stores the token from the cookie', async () => {
  const { fetch, calls } = fake({
    'POST /api/login': () => loginResponse('aaa.bbb.ccc'),
    'GET /api/stats': () => ({ service: {}, cameras: {}, detectors: {} }),
  });
  const c = new FrigateClient('https://f:8971', { fetch });
  assert.equal(await c.login('viewer', 'pw'), 'aaa.bbb.ccc');
  assert.deepEqual(JSON.parse(calls[0].init.body), { user: 'viewer', password: 'pw' });
  assert.equal(calls[0].init.headers.authorization, undefined);
  await c.stats();
  assert.equal(calls[1].init.headers.authorization, 'Bearer aaa.bbb.ccc');
});

test('login with a custom cookie name, and the JWT fallback', async () => {
  let name = 'my_cookie';
  const { fetch } = fake({ 'POST /api/login': () => loginResponse('x.y.z', name) });
  assert.equal(await new FrigateClient('http://f', { fetch, cookieName: 'my_cookie' }).login('u', 'p'), 'x.y.z');
  name = 'other';
  assert.equal(await new FrigateClient('http://f', { fetch }).login('u', 'p'), 'x.y.z');
});

test('login ignores a lone non-Frigate cookie when several JWTs come back', async () => {
  const fetch = async () =>
    new Response('', { status: 200, headers: [['set-cookie', 'CF_Authorization=a.b.c; Path=/'], ['set-cookie', 'other=d.e.f; Path=/']] });
  await assert.rejects(new FrigateClient('http://f', { fetch }).login('u', 'p'), /no frigate_token cookie/);
});

test('one caller aborting does not fail the shared login for the others', async () => {
  let logins = 0;
  const { fetch } = fake({
    'POST /api/login': async (u, init) => {
      logins++;
      assert.equal(init.signal, undefined);
      await new Promise((r) => setTimeout(r, 30));
      return loginResponse('s.h.d');
    },
    'GET /api/version': (u, init) => (init.headers.authorization ? new Response('0.18.4') : new Response('', { status: 401 })),
  });
  const c = new FrigateClient('http://f', { fetch, user: 'u', password: 'p' });
  const ac = new AbortController();
  const first = c.version({ signal: ac.signal });
  const second = c.version();
  setTimeout(() => ac.abort(), 5);
  await assert.rejects(first, (e) => e.name === 'AbortError');
  assert.equal(await second, '0.18.4');
  assert.equal(logins, 1);
});

test('login failures', async () => {
  const { fetch } = fake({
    'POST /api/login': (u, init) =>
      JSON.parse(init.body).user === 'bad'
        ? new Response(JSON.stringify({ message: 'Login failed' }), { status: 401 })
        : new Response('', { status: 200 }),
  });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.login('bad', 'p'), (e) => e.status === 401 && e.message === 'frigate: 401: Login failed');
  await assert.rejects(c.login('ok', 'p'), /no frigate_token cookie/);
  const b = new FrigateClient('http://f', { fetch, credentials: 'include' });
  assert.equal(await b.login('ok', 'p'), undefined);
});

test('401 triggers one shared login, then a retry', async () => {
  let logins = 0;
  const { fetch, calls } = fake({
    'POST /api/login': async () => {
      logins++;
      await new Promise((r) => setTimeout(r, 20));
      return loginResponse(`t.${logins}.x`);
    },
    'GET /api/version': (u, init) =>
      init.headers.authorization === 'Bearer t.1.x' ? new Response('0.18.0') : new Response('', { status: 401 }),
  });
  const c = new FrigateClient('http://f', { fetch, user: 'u', password: 'p' });
  const out = await Promise.all([c.version(), c.version(), c.version()]);
  assert.deepEqual(out, ['0.18.0', '0.18.0', '0.18.0']);
  assert.equal(logins, 1);
  assert.equal(c.token, 't.1.x');
  assert.equal(calls.filter((x) => x.path === '/api/version').length, 6);
});

test('a second 401 after login is thrown, not looped', async () => {
  let n = 0;
  const { fetch } = fake({
    'POST /api/login': () => loginResponse('a.b.c'),
    'GET /api/stats': () => {
      n++;
      return new Response('', { status: 401 });
    },
  });
  const c = new FrigateClient('http://f', { fetch, user: 'u', password: 'p' });
  await assert.rejects(c.stats(), (e) => e.status === 401);
  assert.equal(n, 2);
});

test('no login attempt without credentials; token option is sent', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': () => new Response('', { status: 401 }) });
  await assert.rejects(new FrigateClient('http://f', { fetch, token: 'k.k.k' }).stats(), (e) => e.status === 401);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers.authorization, 'Bearer k.k.k');
});

test('login error clears so a later call can log in again', async () => {
  let fail = true;
  const { fetch } = fake({
    'POST /api/login': () => (fail ? new Response('{"message":"Login failed"}', { status: 429 }) : loginResponse('a.b.c')),
    'GET /api/stats': (u, init) => (init.headers.authorization ? { ok: 1 } : new Response('', { status: 401 })),
  });
  const c = new FrigateClient('http://f', { fetch, user: 'u', password: 'p' });
  await assert.rejects(c.stats(), (e) => e.status === 429);
  fail = false;
  assert.deepEqual(await c.stats(), { ok: 1 });
});

test('set-cookie parsing without getSetCookie', async () => {
  const fetch = async () => ({
    ok: true,
    status: 200,
    body: null,
    headers: { get: (n) => (n === 'set-cookie' ? 'a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT, frigate_token=j.w.t; HttpOnly' : null) },
    text: async () => '',
    arrayBuffer: async () => new ArrayBuffer(0),
  });
  assert.equal(await new FrigateClient('http://f', { fetch }).login('u', 'p'), 'j.w.t');
});

test('abort signal is passed through', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': () => ({}) });
  const ac = new AbortController();
  await new FrigateClient('http://f', { fetch }).stats({ signal: ac.signal });
  assert.equal(calls[0].init.signal, ac.signal);
});

test('uses the global fetch by default', async () => {
  const orig = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => new Response(JSON.stringify(url));
    assert.equal(await new FrigateClient('http://g').getJSON('/x'), 'http://g/api/x');
  } finally {
    globalThis.fetch = orig;
  }
});

test('bad JSON from the server is a FrigateError', async () => {
  const { fetch } = fake({ 'GET /api/stats': () => new Response('not json') });
  await assert.rejects(new FrigateClient('http://f', { fetch }).stats(), (e) => e instanceof FrigateError && /decode GET \/stats/.test(e.message));
});

const hdr = (call, name) => new Headers(call.init.headers).get(name);

test('proxy and extra headers go on every request, the login included', async () => {
  const { fetch, calls } = fake({
    'POST /api/login': () => new Response('', { status: 200, headers: { 'set-cookie': 'frigate_token=a.b.c; Path=/' } }),
    'GET /api/stats': (u, init, n) => (n === 1 ? new Response('', { status: 401 }) : {}),
  });
  const c = new FrigateClient('https://nvr.example:8971', {
    fetch,
    user: 'viewer',
    password: 'pw',
    proxy: { secret: 'sec', user: { name: 'Remote-User', value: 'bot' }, role: { name: 'Remote-Groups', value: 'viewer' } },
    headers: { 'CF-Access-Client-Id': 'id', 'CF-Access-Client-Secret': 'cs' },
  });
  await c.stats();
  assert.deepEqual(calls.map((x) => `${x.init.method} ${x.path}`), ['GET /api/stats', 'POST /api/login', 'GET /api/stats']);
  for (const call of calls) {
    assert.equal(hdr(call, 'x-proxy-secret'), 'sec');
    assert.equal(hdr(call, 'remote-user'), 'bot');
    assert.equal(hdr(call, 'remote-groups'), 'viewer');
    assert.equal(hdr(call, 'cf-access-client-id'), 'id');
    assert.equal(hdr(call, 'cf-access-client-secret'), 'cs');
  }
  assert.equal(hdr(calls[2], 'authorization'), 'Bearer a.b.c');
  assert.deepEqual(c.requestHeaders(), {
    'x-proxy-secret': 'sec',
    'remote-user': 'bot',
    'remote-groups': 'viewer',
    'cf-access-client-id': 'id',
    'cf-access-client-secret': 'cs',
    authorization: 'Bearer a.b.c',
  });
  // a copy, not the client's own object
  c.requestHeaders()['x-proxy-secret'] = 'changed';
  assert.equal(c.requestHeaders()['x-proxy-secret'], 'sec');
});

test('extra header names are case-insensitive and never merge with the client\'s own', async () => {
  const { fetch, calls } = fake({ 'POST /api/events/e1/retain': () => ({ success: true }) });
  // No token or user, so a proxy in front of Frigate may use Authorization for itself.
  const c = new FrigateClient('http://f', { fetch, headers: { Authorization: 'Basic eDp5' } });
  await c.retainEvent('e1');
  const sent = calls[0].init.headers;
  assert.equal(Object.keys(sent).filter((k) => k.toLowerCase() === 'authorization').length, 1);
  assert.equal(hdr(calls[0], 'authorization'), 'Basic eDp5');
  assert.equal(hdr(calls[0], 'x-csrf-token'), '1');
});

test('bad proxy or extra headers are refused without echoing values', () => {
  const f = async () => new Response('');
  const bad = [
    [{ headers: { 'Content-Type': 'text/plain' } }, /Content-Type is set by the client/],
    [{ headers: { host: 'x' } }, /host is set by the client/],
    [{ headers: { 'X-CSRF-Token': '0' } }, /set by the client/],
    [{ token: 't', headers: { Authorization: 'Basic topsecret' } }, /Authorization is set by the client/],
    [{ user: 'u', password: 'p', headers: { authorization: 'Basic topsecret' } }, /set by the client/],
    [{ headers: { 'X-A': 'topsecret', 'x-a': 'topsecret' } }, /given twice/],
    [{ proxy: { secret: 'topsecret' }, headers: { 'X-Proxy-Secret': 'topsecret' } }, /given twice/],
    [{ headers: { 'X-A': 'top\r\nsecret' } }, /line break/],
    [{ headers: { 'X-A': 'top\rsecret' } }, /line break/],
    [{ headers: { 'X-A': 'top\0secret' } }, /line break/],
    [{ headers: { 'X-A': 'topsecret\u20ac' } }, /outside Latin-1/],
    [{ headers: { 'X-A': 42 } }, /needs a string value/],
    [{ headers: { Connection: 'close' } }, /set by the client/],
    [{ headers: { 'Transfer-Encoding': 'chunked' } }, /set by the client/],
    [{ headers: 'topsecret' }, /must be an object/],
    [{ headers: [['X-A']] }, /\[name, value\] pairs/],
    [{ headers: { 'bad name': 'v' } }, /not a valid header name/],
    [{ proxy: { secret: '' } }, /X-Proxy-Secret is empty/],
    [{ proxy: { secret: '  ' } }, /X-Proxy-Secret is empty/],
    [{ proxy: { user: { name: 'Remote-User' } } }, /proxy user header needs a name and a value/],
    [{ proxy: { user: { name: 'Remote-User', value: '' } } }, /Remote-User is empty/],
    [{ proxy: { role: null } }, /proxy role header needs a name and a value/],
  ];
  for (const [opts, re] of bad) {
    assert.throws(() => new FrigateClient('http://f', { fetch: f, ...opts }), (e) => {
      assert.ok(e instanceof TypeError);
      assert.match(e.message, re);
      assert.doesNotMatch(e.message, /topsecret/);
      return true;
    });
  }
});

test('requestHeaders without auth or extras is empty', () => {
  const c = new FrigateClient('http://f', { fetch: async () => new Response('') });
  assert.deepEqual(c.requestHeaders(), {});
});

test('unknown severity values come through as sent', async () => {
  const { fetch, calls } = fake({
    'GET /api/review': () => [
      { id: 'r1', camera: 'c', start_time: 1, end_time: 2, severity: 'critical', data: { max_severity: 'critical' } },
      { id: 'r2', camera: 'c', start_time: 1, end_time: 2, severity: 'alert', data: {} },
    ],
  });
  const c = new FrigateClient('http://f', { fetch });
  const rs = await c.reviews({ severity: 'critical' });
  assert.equal(calls[0].query.severity, 'critical');
  assert.equal(rs[0].severity, 'critical');
  assert.equal(rs[0].data.max_severity, 'critical');
  assert.equal(isKnownSeverity(rs[0].severity), false);
  assert.equal(isKnownSeverity(rs[1].severity), true);
  assert.equal(isKnownSeverity(undefined), false);
  assert.deepEqual([...KNOWN_SEVERITIES], ['alert', 'detection']);
  assert.ok(Object.isFrozen(KNOWN_SEVERITIES));
});

test('headers named like Object.prototype members are plain headers', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': () => ({}) });
  const c = new FrigateClient('http://f', { fetch, headers: { constructor: 'a', toString: 'b', ['__proto__']: 'c' } });
  await c.stats();
  assert.equal(hdr(calls[0], 'constructor'), 'a');
  assert.equal(hdr(calls[0], 'tostring'), 'b');
  const rh = c.requestHeaders();
  assert.equal(Object.getPrototypeOf(rh), Object.prototype);
  assert.deepEqual(Object.keys(rh).sort(), ['__proto__', 'constructor', 'tostring']);
});

test('a Headers object or a list of pairs works as headers, values trimmed', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': () => ({}) });
  const fromHeaders = new FrigateClient('http://f', { fetch, headers: new Headers({ 'X-A': 'one', 'X-B': 'two' }) });
  const fromList = new FrigateClient('http://f', { fetch, headers: [['X-A', ' one '], ['X-B', 'two']] });
  assert.deepEqual(fromHeaders.requestHeaders(), { 'x-a': 'one', 'x-b': 'two' });
  assert.deepEqual(fromList.requestHeaders(), { 'x-a': 'one', 'x-b': 'two' });
  await fromList.stats();
  assert.equal(hdr(calls[0], 'x-a'), 'one');
});

test('a token-only client sends the proxy secret without logging in', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': () => ({}) });
  const c = new FrigateClient('https://nvr:8971', { fetch, token: 't.o.k', proxy: { secret: 'sec' } });
  await c.stats();
  assert.equal(calls.length, 1);
  assert.equal(hdr(calls[0], 'x-proxy-secret'), 'sec');
  assert.equal(hdr(calls[0], 'authorization'), 'Bearer t.o.k');
});

test('login() refuses when headers carry the proxy\'s own Authorization', async () => {
  const { fetch, calls } = fake({ 'POST /api/login': () => new Response('', { status: 200, headers: { 'set-cookie': 'frigate_token=a.b.c' } }) });
  const c = new FrigateClient('http://f', { fetch, headers: { Authorization: 'Basic topsecret' } });
  await assert.rejects(c.login('u', 'p'), (e) => e instanceof TypeError && /Authorization/.test(e.message) && !/topsecret/.test(e.message));
  assert.equal(calls.length, 0);
  assert.equal(c.requestHeaders().authorization, 'Basic topsecret');
});

// Cookie mode

const refreshed = (token, name = 'frigate_token') =>
  new Response('{}', {
    status: 200,
    headers: [
      ['content-type', 'application/json'],
      ['set-cookie', `${name}=${token}; HttpOnly; Max-Age=86400; Path=/; SameSite=lax`],
    ],
  });

test('cookie mode sends the token as Frigate\'s cookie, not Authorization', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': () => ({}) });
  const c = new FrigateClient('https://f:8971', { fetch, token: 'a.b.c', tokenTransport: 'cookie' });
  await c.stats();
  assert.equal(hdr(calls[0], 'cookie'), 'frigate_token=a.b.c');
  assert.equal(hdr(calls[0], 'authorization'), null);
  assert.deepEqual(c.requestHeaders(), { cookie: 'frigate_token=a.b.c' });
  const named = new FrigateClient('https://f:8971', { fetch, token: 'a.b.c', tokenTransport: 'cookie', cookieName: 'nvr_jwt' });
  assert.deepEqual(named.requestHeaders(), { cookie: 'nvr_jwt=a.b.c' });
});

test('cookie mode keeps the refreshed token Frigate sends back', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': (u, init, n) => (n === 1 ? refreshed('new.tok.en') : ({})) });
  const c = new FrigateClient('https://f:8971', { fetch, token: 'old.tok.en', tokenTransport: 'cookie' });
  await c.stats();
  assert.equal(c.token, 'new.tok.en');
  await c.stats();
  assert.equal(hdr(calls[1], 'cookie'), 'frigate_token=new.tok.en');
});

test('refresh only counts the named cookie, a JWT value, and the current token', async () => {
  const { fetch } = fake({
    'GET /api/a': () => refreshed('proxy.cookie.value', 'other'),
    'GET /api/b': () => refreshed('not-a-jwt'),
    'GET /api/c': () => refreshed(''),
  });
  const c = new FrigateClient('https://f:8971', { fetch, token: 'a.b.c', tokenTransport: 'cookie' });
  await c.getJSON('/a');
  await c.getJSON('/b');
  await c.getJSON('/c');
  assert.equal(c.token, 'a.b.c');

  // A slow call that sent an older token must not replace a newer one.
  let release;
  const gate = new Promise((r) => (release = r));
  const slow = fake({
    'GET /api/slow': async () => {
      await gate;
      return refreshed('stale.re.fresh');
    },
    'GET /api/fast': () => refreshed('newer.to.ken'),
  });
  const d = new FrigateClient('https://f:8971', { fetch: slow.fetch, token: 'a.b.c', tokenTransport: 'cookie' });
  const p = d.getJSON('/slow');
  await d.getJSON('/fast');
  release();
  await p;
  assert.equal(d.token, 'newer.to.ken');
});

test('bearer mode ignores Set-Cookie on API calls', async () => {
  const { fetch } = fake({ 'GET /api/stats': () => refreshed('new.tok.en') });
  const c = new FrigateClient('https://f:8971', { fetch, token: 'old.tok.en' });
  await c.stats();
  assert.equal(c.token, 'old.tok.en');
});

test('cookie mode logs in and uses the cookie; a refresh on a 401 retry still counts', async () => {
  let n = 0;
  const { fetch, calls } = fake({
    'POST /api/login': () => loginResponse('log.ged.in'),
    'GET /api/stats': (u, init) => {
      n++;
      if (!new Headers(init.headers).get('cookie')) return new Response('', { status: 401 });
      return n === 2 ? refreshed('re.fresh.ed') : {};
    },
  });
  const c = new FrigateClient('https://f:8971', { fetch, user: 'u', password: 'p', tokenTransport: 'cookie' });
  await c.stats();
  assert.equal(calls[1].path, '/api/login');
  assert.equal(hdr(calls[2], 'cookie'), 'frigate_token=log.ged.in');
  assert.equal(c.token, 're.fresh.ed');
});

test('cookie mode frees Authorization for a proxy, login() included', async () => {
  const { fetch, calls } = fake({
    'POST /api/login': () => loginResponse('log.ged.in'),
    'GET /api/stats': () => ({}),
  });
  const c = new FrigateClient('https://nvr.example.com', {
    fetch,
    user: 'u',
    password: 'p',
    tokenTransport: 'cookie',
    headers: { Authorization: 'Basic cHJveHk6cHc=' },
  });
  assert.equal(await c.login('u', 'p'), 'log.ged.in');
  await c.stats();
  for (const call of calls) assert.equal(hdr(call, 'authorization'), 'Basic cHJveHk6cHc=');
  assert.equal(hdr(calls[0], 'cookie'), null);
  assert.equal(hdr(calls[1], 'cookie'), 'frigate_token=log.ged.in');
});

test('a proxy cookie in headers goes ahead of Frigate\'s, but can\'t carry Frigate\'s', async () => {
  const { fetch, calls } = fake({ 'GET /api/stats': () => ({}) });
  const c = new FrigateClient('https://f', { fetch, token: 'a.b.c', tokenTransport: 'cookie', headers: { Cookie: 'proxy_session=xyz' } });
  await c.stats();
  assert.equal(hdr(calls[0], 'cookie'), 'proxy_session=xyz; frigate_token=a.b.c');
  assert.throws(
    () => new FrigateClient('https://f', { fetch, tokenTransport: 'cookie', headers: { cookie: 'a=1; frigate_token=<redacted>' } }),
    (e) => e instanceof TypeError && /frigate_token/.test(e.message) && !/zzz/.test(e.message),
  );
  // Without a token yet, only the proxy cookie goes out.
  const noTok = new FrigateClient('https://f', { fetch, tokenTransport: 'cookie', headers: { Cookie: 'proxy_session=xyz' } });
  assert.deepEqual(noTok.requestHeaders(), { cookie: 'proxy_session=xyz' });
});

test('cookie mode refuses bad options without echoing secrets', () => {
  const f = async () => new Response('');
  assert.throws(() => new FrigateClient('http://f', { fetch: f, tokenTransport: 'jwt' }), /tokenTransport/);
  assert.throws(() => new FrigateClient('http://f', { fetch: f, tokenTransport: 'cookie', cookieName: 'bad name' }), /cookieName/);
  assert.throws(
    () => new FrigateClient('http://f', { fetch: f, tokenTransport: 'cookie', token: 'a.b;c' }),
    (e) => /token has characters/.test(e.message) && !/a\.b;c/.test(e.message),
  );
  assert.throws(
    () => new FrigateClient('http://f', { fetch: f, tokenTransport: 'cookie', user: 'u', headers: { Authorization: 'Bearer sneaky' } }),
    (e) => /Bearer/.test(e.message) && !/sneaky/.test(e.message),
  );
  // Bearer mode still owns Authorization when it has its own auth.
  assert.throws(() => new FrigateClient('http://f', { fetch: f, token: 'a.b.c', headers: { Authorization: 'Basic x' } }), /Authorization/);
});

test('cookie mode login skips the any-name JWT fallback', async () => {
  const { fetch } = fake({ 'POST /api/login': () => loginResponse('a.b.c', 'nvr_jwt') });
  const c = new FrigateClient('http://f', { fetch, tokenTransport: 'cookie' });
  await assert.rejects(c.login('u', 'p'), /set cookieName/);
  assert.equal(c.token, undefined);
});

test('cookie mode refresh through a combined Set-Cookie header', async () => {
  const headers = {
    get: (n) =>
      n.toLowerCase() === 'set-cookie'
        ? 'proxy=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/, frigate_token=new.tok.en; HttpOnly; Path=/'
        : n.toLowerCase() === 'content-type' ? 'application/json' : null,
  };
  const fetch = async () => ({ status: 200, ok: true, headers, body: null, text: async () => '{}', arrayBuffer: async () => new ArrayBuffer(0) });
  const c = new FrigateClient('https://f', { fetch, token: 'old.tok.en', tokenTransport: 'cookie' });
  await c.stats();
  assert.equal(c.token, 'new.tok.en');
});

test('cookie mode: refresh on an error response still counts; a logout cookie is ignored', async () => {
  const { fetch } = fake({
    'GET /api/gone': () =>
      new Response('{"detail":"Not Found"}', { status: 404, headers: { 'set-cookie': 'frigate_token=new.tok.en; Path=/' } }),
    'GET /api/logout-ish': () =>
      new Response('{}', { status: 200, headers: { 'set-cookie': 'frigate_token=""; Max-Age=0; Path=/' } }),
  });
  const c = new FrigateClient('https://f', { fetch, token: 'old.tok.en', tokenTransport: 'cookie' });
  await assert.rejects(c.getJSON('/gone'), (e) => e.status === 404);
  assert.equal(c.token, 'new.tok.en');
  await c.getJSON('/logout-ish');
  assert.equal(c.token, 'new.tok.en');
});

test('cookie mode login sends a proxy cookie but no Frigate token', async () => {
  const { fetch, calls } = fake({ 'POST /api/login': () => loginResponse('log.ged.in') });
  const c = new FrigateClient('https://f', { fetch, token: 'old.tok.en', tokenTransport: 'cookie', headers: { Cookie: 'proxy_session=xyz' } });
  await c.login('u', 'p');
  assert.equal(hdr(calls[0], 'cookie'), 'proxy_session=xyz');
  assert.equal(c.token, 'log.ged.in');
});

test('cookie mode is refused with browser credentials', () => {
  const f = async () => new Response('');
  assert.throws(() => new FrigateClient('http://f', { fetch: f, tokenTransport: 'cookie', credentials: 'include' }), /browser/);
  assert.doesNotThrow(() => new FrigateClient('http://f', { fetch: f, tokenTransport: 'cookie', credentials: 'omit' }));
});
