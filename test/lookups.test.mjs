import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrigateClient, FrigateError, UnsupportedError } from 'frigate-client';

function fake(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ url, path: u.pathname, query: Object.fromEntries(u.searchParams), init });
    const h = routes[`${init.method} ${u.pathname}`];
    if (!h) return new Response(JSON.stringify({ detail: 'Not Found' }), { status: 404 });
    const r = await h(u, init);
    if (r instanceof Response) return r;
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}

test('labels, subLabels and recognizedLicensePlates', async () => {
  const { fetch, calls } = fake({
    'GET /api/labels': () => ['car', 'person'],
    'GET /api/sub_labels': (u) => (u.searchParams.get('split_joined') ? ['Alice', 'Bob'] : ['Alice, Bob', null, 3]),
    'GET /api/recognized_license_plates': () => ['ABC123'],
  });
  const c = new FrigateClient('http://f', { fetch });
  assert.deepEqual(await c.labels(), ['car', 'person']);
  assert.deepEqual(calls[0].query, {});
  await c.labels('front door');
  assert.deepEqual(calls[1].query, { camera: 'front door' });
  assert.deepEqual(await c.subLabels(), ['Alice, Bob']);
  assert.deepEqual(calls[2].query, {});
  assert.deepEqual(await c.subLabels(true), ['Alice', 'Bob']);
  assert.deepEqual(calls[3].query, { split_joined: '1' });
  assert.deepEqual(await c.recognizedLicensePlates(true), ['ABC123']);
  assert.deepEqual(calls[4].query, { split_joined: '1' });
});

test('lookups give an empty list for an odd answer', async () => {
  const { fetch } = fake({ 'GET /api/labels': () => ({ success: false }), 'GET /api/timeline': () => ({}) });
  const c = new FrigateClient('http://f', { fetch });
  assert.deepEqual(await c.labels(), []);
  assert.deepEqual(await c.timeline(), []);
});

test('labels passes a 403 on as FrigateError', async () => {
  const { fetch } = fake({
    'GET /api/labels': () => new Response(JSON.stringify({ success: false, message: "Access denied to camera 'x'" }), { status: 403 }),
  });
  await assert.rejects(new FrigateClient('http://f', { fetch }).labels('x'), (e) => e instanceof FrigateError && e.status === 403);
});

test('timeline builds the query and turns timestamps into numbers', async () => {
  const { fetch, calls } = fake({
    'GET /api/timeline': () => [
      { timestamp: '1734567889.5', camera: 'porch', source: 'api', source_id: 'e1', class_type: 'external', data: { label: 'doorbell', sub_label: null } },
      { timestamp: 1734567890, camera: 'porch', source: 'tracked_object', source_id: 'e2', class_type: 'entered_zone', data: { zones: ['yard'] } },
      null,
    ],
  });
  const c = new FrigateClient('http://f', { fetch });
  const list = await c.timeline({ camera: 'porch', sourceIds: ['e1', 'e2'], limit: 50.7 });
  assert.deepEqual(calls[0].query, { camera: 'porch', source_id: 'e1,e2', limit: '50' });
  assert.equal(list.length, 2);
  assert.equal(list[0].timestamp, 1734567889.5);
  assert.equal(list[0].class_type, 'external');
  assert.deepEqual(list[1].data.zones, ['yard']);
  await c.timeline({ sourceIds: [], limit: 0 });
  assert.deepEqual(calls[1].query, {});
});

test('reviewSummary splits last24Hours from the days and sorts them', async () => {
  const { fetch, calls } = fake({
    'GET /api/review/summary': () => ({
      last24Hours: { reviewed_alert: 1, reviewed_detection: null, total_alert: 2, total_detection: 5 },
      '2026-12-27': { day: '2026-12-27', reviewed_alert: 0, reviewed_detection: 0, total_alert: 1, total_detection: 0 },
      '2026-12-29': { day: '2026-12-29', reviewed_alert: 1, reviewed_detection: 2, total_alert: 3, total_detection: 4 },
      '2026-12-28': { day: '2026-12-28', reviewed_alert: '2', reviewed_detection: 0, total_alert: 2, total_detection: 1 },
    }),
  });
  const c = new FrigateClient('http://f', { fetch });
  const s = await c.reviewSummary({ cameras: ['porch', 'yard'], labels: ['person'], zones: ['drive'], timezone: 'Europe/Berlin' });
  assert.deepEqual(calls[0].query, { cameras: 'porch,yard', labels: 'person', zones: 'drive', timezone: 'Europe/Berlin' });
  assert.deepEqual(s.last24Hours, { reviewed_alert: 1, reviewed_detection: 0, total_alert: 2, total_detection: 5 });
  assert.deepEqual(s.days.map((d) => d.day), ['2026-12-29', '2026-12-28', '2026-12-27']);
  assert.equal(s.days[1].reviewed_alert, 2);
  assert.equal(s.days[0].total_detection, 4);
  await c.reviewSummary();
  assert.deepEqual(calls[1].query, { timezone: 'utc' });
});

test('reviewSummary handles empty answers', async () => {
  const zero = { reviewed_alert: 0, reviewed_detection: 0, total_alert: 0, total_detection: 0 };
  for (const body of [{}, { last24Hours: { reviewed_alert: null, reviewed_detection: null, total_alert: null, total_detection: null } }, []]) {
    const { fetch } = fake({ 'GET /api/review/summary': () => body });
    const s = await new FrigateClient('http://f', { fetch }).reviewSummary({ cameras: ['nope'] });
    assert.deepEqual(s, { last24Hours: zero, days: [] });
  }
});

test('setRecognizedLicensePlate and deleteReviews send the right bodies', async () => {
  const { fetch, calls } = fake({
    'POST /api/events/e1/recognized_license_plate': () => ({ success: true, message: 'ok' }),
    'POST /api/reviews/delete': () => ({ success: true, message: 'Deleted review items.' }),
    'POST /api/events/gone/recognized_license_plate': () =>
      new Response(JSON.stringify({ success: false, message: 'Event gone not found.' }), { status: 404 }),
  });
  const c = new FrigateClient('http://f', { fetch });
  await c.setRecognizedLicensePlate('e1', 'ABC123', 0.92);
  assert.deepEqual(JSON.parse(calls[0].init.body), { recognizedLicensePlate: 'ABC123', recognizedLicensePlateScore: 0.92 });
  assert.equal(calls[0].init.headers['x-csrf-token'], '1');
  await c.setRecognizedLicensePlate('e1', '', 0.5);
  assert.deepEqual(JSON.parse(calls[1].init.body), { recognizedLicensePlate: '' });
  await c.setRecognizedLicensePlate('e1', 'XYZ', 0);
  assert.deepEqual(JSON.parse(calls[2].init.body), { recognizedLicensePlate: 'XYZ' });
  await assert.rejects(c.setRecognizedLicensePlate('gone', 'A'), (e) => e instanceof FrigateError && e.status === 404);
  await c.deleteReviews(['r1', 'r2']);
  assert.deepEqual(JSON.parse(calls[4].init.body), { ids: ['r1', 'r2'] });
  await assert.rejects(c.deleteReviews([]), TypeError);
  assert.equal(calls.length, 5);
});

test('plates throw UnsupportedError on Frigate before 0.16', async () => {
  const cameraNotFound = () =>
    new Response(JSON.stringify({ success: false, message: 'Camera not found' }), { status: 404 });
  // 0.15 sends the plate list to the camera stream route; the plate edit has no route at all.
  const { fetch } = fake({ 'GET /api/recognized_license_plates': cameraNotFound, 'GET /api/sub_labels': cameraNotFound });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.recognizedLicensePlates(), (e) => e instanceof UnsupportedError && e.since === '0.16' && /0\.16/.test(e.message));
  await assert.rejects(c.setRecognizedLicensePlate('e1', 'ABC'), (e) => e instanceof UnsupportedError && e.since === '0.16');
  // Only the plate list reads "Camera not found" as a missing route.
  await assert.rejects(c.subLabels(), (e) => e instanceof FrigateError && !(e instanceof UnsupportedError));
  const bare = new FrigateClient('http://f', { fetch: fake({}).fetch });
  await assert.rejects(bare.recognizedLicensePlates(true), UnsupportedError);
});

test('setRecognizedLicensePlate checks the plate and score before sending', async () => {
  const { fetch, calls } = fake({ 'POST /api/events/e1/recognized_license_plate': () => ({ success: true }) });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.setRecognizedLicensePlate('e1', 'A'.repeat(101)), TypeError);
  // 100 code points is fine even when it is more UTF-16 units.
  await c.setRecognizedLicensePlate('e1', '\u{1F697}'.repeat(100));
  for (const s of [-0.1, 1.5, NaN, Infinity]) await assert.rejects(c.setRecognizedLicensePlate('e1', 'ABC', s), TypeError);
  await c.setRecognizedLicensePlate('e1', '', 7);
  await c.setRecognizedLicensePlate('e1', 'A'.repeat(100), 1);
  assert.deepEqual(JSON.parse(calls[2].init.body), { recognizedLicensePlate: 'A'.repeat(100), recognizedLicensePlateScore: 1 });
  for (const s of [null, -0]) {
    await c.setRecognizedLicensePlate('e1', 'ABC', s);
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), { recognizedLicensePlate: 'ABC' });
  }
  assert.equal(calls.length, 5);
});

test('deleteReviews sends repeats once and rejects empty IDs', async () => {
  const { fetch, calls } = fake({ 'POST /api/reviews/delete': () => ({ success: true }) });
  const c = new FrigateClient('http://f', { fetch });
  await c.deleteReviews(['r1', 'r2', 'r1']);
  assert.deepEqual(JSON.parse(calls[0].init.body), { ids: ['r1', 'r2'] });
  await assert.rejects(c.deleteReviews(['r1', '']), TypeError);
  assert.equal(calls.length, 1);
});

test('UnsupportedError defaults to 0.18', () => {
  const e = new UnsupportedError('export cases');
  assert.equal(e.since, '0.18');
  assert.match(e.message, /0\.18 or newer/);
});
