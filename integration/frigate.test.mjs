// Runs against a real Frigate. CI starts one in Docker with integration/config.yml.
// FRIGATE_URL is the unauthenticated port (5000), FRIGATE_AUTH_URL the authenticated one (8971).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrigateClient, TooLargeError, UnsupportedError, EXPORTS_UNASSIGNED, isNotFound, inProgress } from 'frigate-client';

const url = process.env.FRIGATE_URL;
const authURL = process.env.FRIGATE_AUTH_URL;
const proxySecret = process.env.FRIGATE_PROXY_SECRET;
const skip = url ? false : 'FRIGATE_URL not set';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      if (Date.now() > end) throw e;
    }
    if (Date.now() > end) throw new Error('timed out');
    await sleep(500);
  }
}

test('system endpoints', { skip }, async () => {
  const c = new FrigateClient(url);
  const v = await c.version();
  assert.match(v, /^\d+\.\d+/);
  assert.deepEqual(await c.cameraNames(), ['test_cam']);
  const cfg = await c.config();
  assert.ok(cfg.cameras.test_cam);
  const s = await until(async () => {
    const st = await c.stats();
    return st.cameras?.test_cam ? st : null;
  });
  assert.equal(typeof s.service.uptime, 'number');
  const jpg = await until(() => c.latestFrame('test_cam', { height: 180 }));
  assert.equal(jpg[0], 0xff);
  assert.equal(jpg[1], 0xd8);

  // A 1 KiB cap trips on the same frame and on the config.
  const small = new FrigateClient(url, { maxResponseSize: 1024 });
  await assert.rejects(small.latestFrame('test_cam'), TooLargeError);
  await assert.rejects(small.config(), TooLargeError);
});

test('manual event lifecycle', { skip }, async () => {
  const c = new FrigateClient(url);
  const id = await c.createEvent('test_cam', 'doorbell', { subLabel: 'ring', score: 0.9, open: true });
  assert.ok(id);
  const ev = await until(async () => {
    const e = await c.event(id);
    return e.id === id ? e : null;
  });
  assert.equal(ev.camera, 'test_cam');
  assert.equal(ev.label, 'doorbell');
  assert.equal(typeof ev.start_time, 'number');
  assert.ok(inProgress(ev));

  await c.endEvent(id);
  await until(async () => !inProgress(await c.event(id)));
  await c.setSubLabel(id, 'Alice', 0.8);
  await c.setDescription(id, 'integration test');
  await c.retainEvent(id, true);
  const done = await until(async () => {
    const e = await c.event(id);
    return e.sub_label === 'Alice' && e.retain_indefinitely ? e : null;
  });
  assert.equal(done.data.description, 'integration test');
  assert.equal(done.retain_indefinitely, true);
  assert.ok(done.end_time >= done.start_time);

  const list = await c.events({ cameras: ['test_cam'], labels: ['doorbell'], limit: 10 });
  assert.ok(list.some((e) => e.id === id));

  const reviews = await until(async () => {
    const r = await c.reviews({ cameras: ['test_cam'], after: done.start_time - 60 });
    return r.length ? r : null;
  }, 20000).catch(() => []);
  for (const r of reviews) assert.equal(typeof r.start_time, 'number');

  await c.retainEvent(id, false);
  await c.deleteEvent(id);
  await until(async () => {
    try {
      await c.event(id);
      return false;
    } catch (e) {
      return isNotFound(e);
    }
  });
});

test('lookups, timeline and review summary', { skip }, async () => {
  const c = new FrigateClient(url);
  const id = await c.createEvent('test_cam', 'package', { subLabel: 'Carol, Dave', duration: 5 });
  await until(async () => (await c.labels()).includes('package'));
  assert.ok((await c.labels('test_cam')).includes('package'));
  await until(async () => (await c.subLabels()).includes('Carol, Dave'));
  const split = await c.subLabels(true);
  assert.ok(split.includes('Carol') && split.includes('Dave'));
  assert.ok(Array.isArray(await c.recognizedLicensePlates()));

  const tl = await until(async () => {
    const t = await c.timeline({ sourceIds: [id] });
    return t.length ? t : null;
  });
  assert.equal(tl[0].source_id, id);
  assert.equal(tl[0].class_type, 'external');
  assert.equal(tl[0].source, 'api');
  assert.equal(typeof tl[0].timestamp, 'number');
  assert.equal(tl[0].data.label, 'package');
  assert.ok((await c.timeline({ camera: 'test_cam', limit: 5 })).length <= 5);

  await c.setRecognizedLicensePlate(id, 'ABC123', 0.9);
  await c.setRecognizedLicensePlate(id, '');

  const s = await c.reviewSummary({ cameras: ['test_cam'] });
  assert.equal(typeof s.last24Hours.total_alert, 'number');
  for (const d of s.days) assert.match(d.day, /^\d{4}-\d{2}-\d{2}$/);
  const none = await c.reviewSummary({ cameras: ['no_such_cam'] });
  assert.deepEqual(none.days, []);
  assert.equal(none.last24Hours.total_alert, 0);

  await assert.rejects(c.deleteReviews([]), TypeError);
  await c.endEvent(id).catch(() => {});
  await c.deleteEvent(id);
});

test('recordings', { skip }, async () => {
  const c = new FrigateClient(url);
  // The test camera records 10 second segments; wait for a few to land.
  const recs = await until(async () => {
    const r = await c.recordings('test_cam');
    return r.length >= 2 ? r : null;
  }, 180000);
  for (const [i, r] of recs.entries()) {
    assert.ok(r.id && r.start_time > 0 && r.end_time > r.start_time && r.duration > 0, JSON.stringify(r));
    if (i > 0) assert.ok(r.start_time >= recs[i - 1].start_time, 'oldest first');
  }
  const first = recs[0];
  const last = recs[recs.length - 1];

  // Nothing was recorded in 1970.
  assert.deepEqual(await c.recordings('test_cam', { after: 1000, before: 4600 }), []);

  // A new segment can land just after midnight UTC, so the newest day may be the next one.
  const dayOf = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  const isToday = (d) => d === dayOf(last.start_time) || d === dayOf(last.start_time + 86400);
  const days = await c.recordingsSummary('test_cam');
  assert.ok(days.length && isToday(days[0].day), JSON.stringify(days));
  assert.ok(days[0].hours.length && days[0].hours[0].duration > 0);
  const all = await c.recordingDays();
  assert.ok(all.length && isToday(all[all.length - 1]), JSON.stringify(all));
  const cam = await c.recordingDays(['test_cam'], 'UTC');
  assert.ok(cam.length && isToday(cam[cam.length - 1]), JSON.stringify(cam));
  assert.deepEqual(await c.recordingDays(['no_such_cam']), []);

  // The 1970 hour is one gap. Frigate counts a step as recorded when any segment overlaps it, so
  // the recorded span in one step, and the inside of a segment at 1 s steps, have no gaps.
  assert.deepEqual(await c.recordingGaps({ cameras: ['test_cam'], after: 1000, before: 4600 }), [
    { start_time: 1000, end_time: 4600 },
  ]);
  const span = last.end_time - first.start_time + 2;
  const covered = await c.recordingGaps({ cameras: ['test_cam'], after: first.start_time, before: last.end_time, scale: span });
  assert.deepEqual(covered, []);
  for (const r of [first, last]) {
    if (r.end_time - r.start_time <= 2) continue;
    const inside = await c.recordingGaps({ cameras: ['test_cam'], after: r.start_time + 0.5, before: r.end_time - 0.5, scale: 1 });
    assert.deepEqual(inside, [], JSON.stringify(r));
  }

  // A clip of the last two segments is a fragmented MP4. Read only the start of it.
  const res = await c.recordingClip('test_cam', recs[recs.length - 2].start_time, last.end_time);
  const reader = res.body.getReader();
  let head = new Uint8Array(0);
  while (head.length < 1024) {
    const { done, value } = await reader.read();
    if (done) break;
    const next = new Uint8Array(head.length + value.length);
    next.set(head);
    next.set(value, head.length);
    head = next;
  }
  await reader.cancel();
  assert.ok(head.length >= 1024, `clip ${head.length} bytes`);
  assert.equal(new TextDecoder().decode(head.slice(4, 8)), 'ftyp');

  // Nothing recorded gives a 400.
  await assert.rejects(c.recordingClip('test_cam', 1000, 1010), (e) => e.status === 400);
});

test('exports: start, wait, list, download, rename, delete', { skip: url && authURL ? false : 'FRIGATE_URL or FRIGATE_AUTH_URL not set' }, async () => {
  // The internal port acts as admin, which renaming and deleting need.
  const admin = new FrigateClient(url);
  const proxy = proxySecret ? { secret: proxySecret } : undefined;
  const viewer = new FrigateClient(authURL, { user: process.env.FRIGATE_USER, password: process.env.FRIGATE_PASSWORD, proxy });
  const recs = await until(async () => {
    const r = await admin.recordings('test_cam');
    return r.length >= 2 ? r : null;
  }, 180000);
  const start = recs[0].start_time;
  const end = recs[1].end_time;
  const created = [];
  try {
    // A viewer can export a camera it can see.
    const id = await viewer.startExport('test_cam', start, end, { name: 'ci export' });
    created.push(id);
    const e = await viewer.waitForExport(id, { intervalMs: 500, timeoutMs: 120000 });
    assert.equal(e.id, id);
    assert.equal(e.camera, 'test_cam');
    assert.equal(e.name, 'ci export');
    assert.equal(e.in_progress, false);
    assert.ok((await viewer.exports()).some((x) => x.id === id));

    // The file is served next to the API, behind the same auth, and streamed.
    const res = await viewer.exportVideo(e);
    const reader = res.body.getReader();
    let head = new Uint8Array(0);
    while (head.length < 1024) {
      const { done, value } = await reader.read();
      if (done) break;
      head = new Uint8Array([...head, ...value]);
    }
    await reader.cancel();
    assert.ok(head.length >= 1024, `${head.length} bytes`);
    assert.equal(new TextDecoder().decode(head.subarray(4, 8)), 'ftyp');

    // Renaming needs an admin.
    await assert.rejects(viewer.renameExport(id, 'renamed'), (err) => err.status === 403);
    await admin.renameExport(id, 'renamed');
    assert.equal((await viewer.export(id)).name, 'renamed');

    // A timelapse goes through the custom endpoint on 0.18.
    const tl = await admin.startExport('test_cam', start, end, { name: 'ci timelapse', timelapse: true });
    created.push(tl);
    const t = await admin.waitForExport(tl, { intervalMs: 500, timeoutMs: 120000 });
    assert.equal(t.name, 'ci timelapse');
    assert.equal(t.in_progress, false);

    // Nothing recorded in 1970.
    await assert.rejects(viewer.startExport('test_cam', 1000, 1030), (err) => err.status === 400);

    for (const x of [id, tl]) {
      await admin.deleteExport(x);
      await assert.rejects(viewer.export(x), (err) => isNotFound(err));
    }
    created.length = 0;
  } finally {
    for (const x of created) await admin.deleteExport(x).catch(() => {});
  }
});

test('export cases: cases, batch, move, archive, bulk delete', { skip: url && authURL ? false : 'FRIGATE_URL or FRIGATE_AUTH_URL not set' }, async () => {
  const admin = new FrigateClient(url);
  const proxy = proxySecret ? { secret: proxySecret } : undefined;
  const viewer = new FrigateClient(authURL, { user: process.env.FRIGATE_USER, password: process.env.FRIGATE_PASSWORD, proxy });
  const recs = await until(async () => {
    const r = await viewer.recordings('test_cam');
    return r.length >= 2 ? r : null;
  }, 180000);
  const start = recs[0].start_time;
  const end = recs[1].end_time;
  const wait = (id) => viewer.waitForExport(id, { intervalMs: 500, timeoutMs: 120000 });
  const forbidden = (err) => err.status === 403;
  const ids = async (q) => new Set((await viewer.findExports(q)).map((x) => x.id));
  const cases = [];
  try {
    // Making a case needs an admin; anyone can read them.
    await assert.rejects(viewer.createExportCase('viewer case'), forbidden);
    const kase = await admin.createExportCase('ci case', 'made by CI');
    cases.push(kase.id);
    assert.ok(kase.id);
    assert.equal(kase.name, 'ci case');
    assert.equal(kase.description, 'made by CI');
    assert.ok(kase.created_at > 0);
    assert.equal((await viewer.exportCase(kase.id)).name, 'ci case');
    await assert.rejects(viewer.exportCase('no_such_case'), (e) => isNotFound(e) && !(e instanceof UnsupportedError));
    await admin.updateExportCase(kase.id, { name: 'ci case renamed' });
    const listed = (await viewer.exportCases()).find((k) => k.id === kase.id);
    assert.equal(listed?.name, 'ci case renamed');
    assert.equal(listed?.description, 'made by CI');

    // An export started straight into the case. Frigate 0.18.4 answers 500 for GET /exports/{id}
    // here, so this also covers the fallback to the list.
    const id = await admin.startExport('test_cam', start, end, { name: 'ci case export', caseId: kase.id });
    const e = await wait(id);
    assert.equal(e.case_id, kase.id);
    try {
      const res = await viewer.request('GET', `/exports/${id}`);
      await res.text();
      console.log(`GET /exports/{id} for an export in a case: ${res.status}`);
    } catch (err) {
      console.log(`GET /exports/{id} for an export in a case: ${err.message}`);
    }
    assert.deepEqual(await ids({ caseId: kase.id }), new Set([id]));
    assert.ok(!(await ids({ caseId: EXPORTS_UNASSIGNED })).has(id));
    assert.equal((await ids({ cameras: ['not_a_cam'] })).size, 0);
    assert.ok((await ids({ cameras: ['test_cam'], after: start - 1, before: end })).has(id));

    // The thumbnail is served next to the API.
    if (e.thumb_path) {
      const img = await viewer.exportThumbnail(e);
      assert.ok(img.length > 0);
    }

    // A viewer can batch exports into a new case, but not into an existing one.
    await assert.rejects(viewer.startExports([{ camera: 'test_cam', start, end }], { caseId: kase.id }), forbidden);
    const res = await viewer.startExports(
      [
        { camera: 'test_cam', start, end, name: 'ci batch 1', clientItemId: 'one' },
        { camera: 'test_cam', start: 1000, end: 1030, clientItemId: 'empty' },
        { camera: 'test_cam', start, end, name: 'ci batch 2', clientItemId: 'two' },
      ],
      { newCaseName: 'ci batch case' },
    );
    if (res.export_case_id) cases.push(res.export_case_id);
    assert.ok(res.export_case_id, JSON.stringify(res));
    assert.equal(res.export_ids.length, 2, JSON.stringify(res));
    assert.equal(res.results.length, 3);
    assert.equal(res.results[0].success, true);
    assert.equal(res.results[0].client_item_id, 'one');
    assert.equal(res.results[1].success, false);
    assert.equal(res.results[1].item_index, 1);
    assert.ok(res.results[1].error);
    assert.equal(res.results[2].success, true);
    assert.equal(res.results[2].client_item_id, 'two');
    assert.ok(Array.isArray(await viewer.exportJobs()));
    for (const x of res.export_ids) assert.equal((await wait(x)).case_id, res.export_case_id);
    assert.equal((await ids({ caseId: res.export_case_id })).size, 2);

    // The case downloads as one zip.
    const zip = await viewer.exportCaseArchive(res.export_case_id);
    const reader = zip.body.getReader();
    let head = new Uint8Array(0);
    while (head.length < 4) {
      const { done, value } = await reader.read();
      if (done) break;
      head = new Uint8Array([...head, ...value]);
    }
    await reader.cancel();
    assert.deepEqual([...head.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);

    // Moving exports between cases needs an admin.
    const [first] = res.export_ids;
    await assert.rejects(viewer.assignExports(kase.id, [first]), forbidden);
    await admin.assignExports(kase.id, [first]);
    const inCase = await ids({ caseId: kase.id });
    assert.ok(inCase.size === 2 && inCase.has(first));
    await admin.assignExports(null, [first]);
    assert.ok((await ids({ caseId: EXPORTS_UNASSIGNED })).has(first));
    await assert.rejects(admin.assignExports('no_such_case', [first]), (e) => isNotFound(e) && !(e instanceof UnsupportedError));

    // Deleting a case keeps its exports unless asked; they belong to no case after.
    const second = res.export_ids[1];
    await admin.deleteExportCase(res.export_case_id);
    await assert.rejects(viewer.exportCase(res.export_case_id), (err) => isNotFound(err));
    assert.equal((await viewer.export(second)).case_id, null);
    assert.ok((await ids({ caseId: EXPORTS_UNASSIGNED })).has(second));

    // Bulk delete is all or nothing.
    await assert.rejects(viewer.deleteExports(res.export_ids), forbidden);
    await assert.rejects(admin.deleteExports([first, 'no_such_export']), (e) => isNotFound(e) && !(e instanceof UnsupportedError));
    await viewer.export(first);
    await admin.deleteExports(res.export_ids);
    for (const x of res.export_ids) await assert.rejects(viewer.export(x), (err) => isNotFound(err));

    await admin.deleteExportCase(kase.id, true);
    await assert.rejects(viewer.export(id), (err) => isNotFound(err));
    cases.length = 0;
  } finally {
    for (const k of cases) await admin.deleteExportCase(k, true).catch(() => {});
  }
});

test('auth port: 401, login on demand, token reuse', { skip: authURL ? false : 'FRIGATE_AUTH_URL not set' }, async () => {
  const user = process.env.FRIGATE_USER;
  const password = process.env.FRIGATE_PASSWORD;
  const proxy = proxySecret ? { secret: proxySecret } : undefined;
  await assert.rejects(new FrigateClient(authURL, { proxy }).stats(), (e) => e.status === 401);
  const c = new FrigateClient(authURL, { user, password, proxy });
  const [a, b] = await Promise.all([c.cameraNames(), c.version()]);
  assert.deepEqual(a, ['test_cam']);
  assert.match(b, /^\d+\.\d+/);
  assert.ok(c.token);
  const again = new FrigateClient(authURL, { token: c.token, proxy });
  assert.deepEqual(await again.cameraNames(), ['test_cam']);
  await assert.rejects(new FrigateClient(authURL).login(user, 'wrong-password-123'), (e) => e.status === 401);
});

test('proxy secret and a cookie session that refreshes', { skip: authURL && proxySecret ? false : 'FRIGATE_AUTH_URL or FRIGATE_PROXY_SECRET not set' }, async () => {
  const user = process.env.FRIGATE_USER;
  const password = process.env.FRIGATE_PASSWORD;
  const proxy = { secret: proxySecret };

  // Login itself doesn't check the proxy secret.
  const token = await new FrigateClient(authURL).login(user, password);
  assert.ok(token);

  // Without the secret, or with a wrong one, a valid token is turned away.
  await assert.rejects(new FrigateClient(authURL, { token }).cameraNames(), (e) => e.status === 401);
  await assert.rejects(new FrigateClient(authURL, { token, proxy: { secret: 'not-the-secret' } }).cameraNames(), (e) => e.status === 401);

  // Same token as a cookie: Frigate refreshes it and the client keeps the new one.
  const c = new FrigateClient(authURL, { token, proxy, tokenTransport: 'cookie' });
  await sleep(1100); // a new token needs a later iat
  assert.deepEqual(await c.cameraNames(), ['test_cam']);
  assert.ok(c.token);
  assert.notEqual(c.token, token);
  assert.deepEqual(await new FrigateClient(authURL, { token: c.token, proxy }).cameraNames(), ['test_cam']);
  assert.equal(c.requestHeaders()['x-proxy-secret'], proxySecret);

  // A cookie client that logs in on demand, with Authorization left to a proxy.
  const d = new FrigateClient(authURL, {
    user,
    password,
    proxy,
    tokenTransport: 'cookie',
    headers: { Authorization: 'Basic ' + btoa('proxy:unused') },
  });
  assert.equal(d.token, undefined);
  assert.deepEqual(await d.cameraNames(), ['test_cam']);
  assert.ok(d.token, 'logged in on the first 401');
});
