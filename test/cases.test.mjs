import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FrigateClient,
  FrigateError,
  UnsupportedError,
  EXPORTS_UNASSIGNED,
  MAX_BATCH_EXPORTS,
  isNotFound,
} from 'frigate-client';

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

// Routes "METHOD /path" to a handler; anything else is FastAPI's bare 404.
function fake(routes, fallback) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: u.search.slice(1), init, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const h = routes[`${init.method} ${u.pathname}`] ?? fallback;
    if (!h) return json({ detail: 'Not Found' }, 404);
    const r = await h(u, init);
    return r instanceof Response ? r : json(r);
  };
  return { fetch, calls };
}

const exp = (id, extra = {}) => ({
  id,
  camera: 'cam',
  name: 'Gate',
  date: 1700000000,
  video_path: `/media/frigate/exports/${id}.mp4`,
  thumb_path: `/media/frigate/clips/export/${id}.webp`,
  in_progress: false,
  export_case: null,
  ...extra,
});

test('the case field comes from an ID, a case object or export_case_id', async () => {
  const { fetch } = fake({
    'GET /api/exports': () => [
      exp('a', { export_case: 'case1' }),
      exp('b', { export_case: { id: 'case1', name: 'n', created_at: '2026-12-28 10:00:00' } }),
      exp('c', { export_case: undefined, export_case_id: 'case1' }),
      exp('d'),
    ],
  });
  const c = new FrigateClient('http://f', { fetch });
  const list = await c.exports();
  assert.deepEqual(list.map((e) => e.case_id), ['case1', 'case1', 'case1', null]);
  assert.equal(list[3].name, 'Gate');
});

test('export falls back to the list on a 500', async () => {
  const { fetch } = fake({
    'GET /api/exports/in_case': () => new Response('Internal Server Error', { status: 500 }),
    'GET /api/exports/gone': () => new Response('Internal Server Error', { status: 500 }),
    'GET /api/exports': () => [exp('in_case', { export_case: 'c1' })],
  });
  const c = new FrigateClient('http://f', { fetch });
  const e = await c.export('in_case');
  assert.equal(e.case_id, 'c1');
  await assert.rejects(c.export('gone'), (err) => err instanceof FrigateError && err.status === 500);
});

test('findExports filters on the server and again here', async () => {
  const all = [
    exp('a', { camera: 'cam1', date: 100, export_case: 'c1' }),
    exp('b', { camera: 'cam2', date: 200, export_case: null }),
    exp('c', { camera: 'cam1', date: 300, export_case: 'c2' }),
  ];
  // Like a pre 0.18 server, which ignores the filters.
  const { fetch, calls } = fake({ 'GET /api/exports': () => all });
  const c = new FrigateClient('http://f', { fetch });
  const ids = async (q) => (await c.findExports(q)).map((e) => e.id).join(',');
  const last = () => calls[calls.length - 1];
  assert.equal(await ids({}), 'a,b,c');
  assert.equal(last().query, '');
  assert.equal(last().init.headers['x-cache-bypass'], '1');
  assert.equal(await ids({ caseId: 'c1' }), 'a');
  assert.equal(last().query, 'export_case_id=c1');
  assert.equal(await ids({ caseId: EXPORTS_UNASSIGNED }), 'b');
  assert.equal(await ids({ cameras: ['cam1', 'x'] }), 'a,c');
  assert.equal(last().query, 'cameras=cam1%2Cx');
  assert.equal(await ids({ after: new Date(200000), before: 300 }), 'b,c');
  assert.equal(last().query, 'start_date=200&end_date=300');
});

test('export cases: list, get, create, update, delete, assign', async () => {
  const kase = { id: 'c1', name: 'Porch', description: null, created_at: 1766900000.5, updated_at: 1766900001 };
  const ok = () => ({ success: true, message: 'ok' });
  const { fetch, calls } = fake(
    {
      'GET /api/cases': () => [kase],
      'GET /api/cases/c1': () => kase,
      'POST /api/cases': () => kase,
      'GET /api/cases/nope': () => json({ success: false, message: 'Export case not found' }, 404),
    },
    ok,
  );
  const c = new FrigateClient('http://f', { fetch });
  const list = await c.exportCases();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, 'Porch');
  assert.equal(list[0].created_at, 1766900000.5);
  assert.equal(list[0].description, null);
  assert.equal((await c.exportCase('c1')).id, 'c1');
  await assert.rejects(c.exportCase('nope'), (e) => isNotFound(e) && !(e instanceof UnsupportedError));
  await c.createExportCase('Porch', 'boxes');
  await c.updateExportCase('c1', { name: 'Porch 2', description: '' });
  await c.deleteExportCase('c1');
  await c.deleteExportCase('c1', true);
  await c.assignExports('c1', ['a', 'b']);
  await c.assignExports(null, ['a']);
  assert.deepEqual(
    calls.map((x) => [x.method, x.path, x.query, x.body]),
    [
      ['GET', '/api/cases', '', undefined],
      ['GET', '/api/cases/c1', '', undefined],
      ['GET', '/api/cases/nope', '', undefined],
      ['POST', '/api/cases', '', { name: 'Porch', description: 'boxes' }],
      ['PATCH', '/api/cases/c1', '', { name: 'Porch 2', description: '' }],
      ['DELETE', '/api/cases/c1', '', undefined],
      ['DELETE', '/api/cases/c1', 'delete_exports=true', undefined],
      ['POST', '/api/exports/reassign', '', { ids: ['a', 'b'], export_case_id: 'c1' }],
      ['POST', '/api/exports/reassign', '', { ids: ['a'], export_case_id: null }],
    ],
  );
  for (const x of calls.slice(0, 3)) assert.equal(x.init.headers['x-cache-bypass'], '1');

  // Argument checks happen before anything is sent.
  const n = calls.length;
  for (const p of [
    c.updateExportCase('c1', {}),
    c.updateExportCase('c1', { name: '' }),
    c.assignExports('c1', []),
    c.assignExports('c1', ['']),
    c.deleteExports([]),
    c.deleteExportCase(''),
    c.createExportCase(''),
    c.exportCase(''),
  ]) {
    await assert.rejects(p, TypeError);
  }
  assert.equal(calls.length, n);
});

test('0.18 calls throw UnsupportedError on older servers', async () => {
  // A 0.17 server: no /cases route at all, and the 0.18 POST routes collide with GET /exports/{id}.
  const { fetch } = fake({}, (u, init) => {
    if (init.method === 'POST' && u.pathname.startsWith('/api/exports/')) return json({ detail: 'Method Not Allowed' }, 405);
    if (u.pathname === '/api/version') return new Response('0.17.1-abc');
    return json({ detail: 'Not Found' }, 404);
  });
  const c = new FrigateClient('http://f', { fetch });
  const calls = [
    c.exportCases(),
    c.createExportCase('x'),
    c.exportJobs(),
    c.startExports([{ camera: 'cam', start: 100, end: 200 }]),
    c.startExport('cam', 100, 200, { caseId: 'c1' }),
    c.assignExports('c1', ['a']),
    c.deleteExportCase('c1'),
    c.exportCaseArchive('c1'),
    c.updateExportCase('c1', { name: 'x' }),
  ];
  for (const [i, p] of calls.entries()) {
    await assert.rejects(p, (e) => e instanceof UnsupportedError && /Frigate 0\.18/.test(e.message), `call ${i}`);
  }
  const err = await c.exportCases().catch((e) => e);
  assert.ok(err.cause instanceof FrigateError && err.cause.status === 404);
  // It never reads as a plain not found.
  assert.equal(isNotFound(err), false);
});

test('deleteExports falls back to one DELETE each and stops at the first failure', async () => {
  const { fetch, calls } = fake({}, (u, init) => {
    if (init.method === 'POST') return json({ detail: 'Method Not Allowed' }, 405);
    if (u.pathname === '/api/export/bad') return json({ success: false, message: 'Export not found.' }, 404);
    return { success: true, message: 'ok' };
  });
  const c = new FrigateClient('http://f', { fetch });
  await assert.rejects(c.deleteExports(['a', 'bad', 'c']), (e) => isNotFound(e));
  assert.deepEqual(
    calls.map((x) => `${x.method} ${x.path}`),
    ['POST /api/exports/delete', 'DELETE /api/export/a', 'DELETE /api/export/bad'],
  );
  assert.deepEqual(calls[0].body, { ids: ['a', 'bad', 'c'] });
});

test('deleteExports on 0.18 is one call', async () => {
  const { fetch, calls } = fake({ 'POST /api/exports/delete': () => ({ success: true }) });
  const c = new FrigateClient('http://f', { fetch });
  await c.deleteExports(['a', 'b']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { ids: ['a', 'b'] });
});

test('repeated IDs are sent once, in order', async () => {
  const { fetch, calls } = fake({}, () => ({ success: true }));
  const c = new FrigateClient('http://f', { fetch });
  await c.deleteExports(['b', 'a', 'b', 'a']);
  await c.assignExports('c1', ['x', 'x', 'y']);
  assert.deepEqual(calls[0].body, { ids: ['b', 'a'] });
  assert.deepEqual(calls[1].body, { ids: ['x', 'y'], export_case_id: 'c1' });
});

test('exportJobs lists active jobs', async () => {
  const { fetch, calls } = fake({
    'GET /api/jobs/export': () => [
      {
        id: 'cam_x', job_type: 'export', status: 'running', camera: 'cam', name: null, export_case_id: 'c1',
        request_start_time: 100, request_end_time: 200, start_time: 150.5, end_time: null, error_message: null,
        results: null, current_step: 'encoding', progress_percent: 42.5,
      },
    ],
  });
  const c = new FrigateClient('http://f', { fetch });
  const jobs = await c.exportJobs();
  assert.equal(calls[0].init.headers['x-cache-bypass'], '1');
  assert.equal(jobs.length, 1);
  const j = jobs[0];
  assert.equal(j.status, 'running');
  assert.equal(j.export_case_id, 'c1');
  assert.equal(j.request_start_time, 100);
  assert.equal(j.request_end_time, 200);
  assert.equal(j.progress_percent, 42.5);
  assert.equal(j.job_type, 'export');
  assert.equal(j.end_time, null);
});

test('startExports sends the batch and returns the results', async () => {
  const { fetch, calls } = fake({
    'POST /api/exports/batch': () =>
      json(
        {
          export_case_id: 'newcase',
          export_ids: ['cam_a'],
          results: [
            { camera: 'cam', export_id: 'cam_a', success: true, status: 'queued', error: null, item_index: 0, client_item_id: 'one' },
            { camera: 'cam', export_id: null, success: false, status: null, error: 'No recordings found for time range', item_index: 1, client_item_id: null },
          ],
        },
        202,
      ),
  });
  const c = new FrigateClient('http://f', { fetch });
  const items = [
    { camera: 'cam', start: 100, end: new Date(160500), name: 'first', clientItemId: 'one' },
    { camera: 'cam', start: 1000, end: 1060 },
  ];
  const res = await c.startExports(items, { newCaseName: 'Porch', newCaseDescription: 'boxes' });
  assert.equal(res.export_case_id, 'newcase');
  assert.deepEqual(res.export_ids, ['cam_a']);
  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].success, true);
  assert.equal(res.results[0].client_item_id, 'one');
  assert.equal(res.results[1].success, false);
  assert.equal(res.results[1].item_index, 1);
  assert.ok(res.results[1].error);
  assert.deepEqual(calls[0].body, {
    items: [
      { camera: 'cam', start_time: 100, end_time: 160.5, friendly_name: 'first', client_item_id: 'one' },
      { camera: 'cam', start_time: 1000, end_time: 1060 },
    ],
    new_case_name: 'Porch',
    new_case_description: 'boxes',
  });
  assert.equal(calls[0].init.headers['x-csrf-token'], '1');

  // An existing case wins over a new one.
  await c.startExports(items.slice(0, 1), { caseId: 'c1', newCaseName: 'ignored' });
  assert.equal(calls[1].body.export_case_id, 'c1');
  assert.equal(calls[1].body.new_case_name, undefined);

  // Exactly the limit goes through.
  await c.startExports(Array.from({ length: MAX_BATCH_EXPORTS }, () => ({ camera: 'cam', start: 100, end: 200 })));
  assert.equal(calls[2].body.items.length, MAX_BATCH_EXPORTS);

  const n = calls.length;
  for (const bad of [
    [],
    Array.from({ length: MAX_BATCH_EXPORTS + 1 }, () => ({ camera: 'cam', start: 100, end: 200 })),
    [{ start: 100, end: 200 }],
    [{ camera: 'cam', start: 200, end: 100 }],
    [{ camera: 'cam', end: 100 }],
    [{ camera: 'cam', start: 0, end: 100 }],
  ]) {
    await assert.rejects(c.startExports(bad), TypeError);
  }
  await assert.rejects(c.startExports([{ camera: 'cam', start: 0, end: 100 }]), /startExports item 0/);
  assert.equal(calls.length, n);
});

test('startExport with a case sends export_case_id on 0.18', async () => {
  const { fetch, calls } = fake({
    'GET /api/version': () => new Response('0.18.4-abc'),
    'POST /api/export/cam/start/100/end/200': () => ({ success: true, message: 'Export queued.', export_id: 'cam_q', status: 'queued' }),
  });
  const c = new FrigateClient('http://f', { fetch });
  assert.equal(await c.startExport('cam', 100, 200, { caseId: 'c1' }), 'cam_q');
  assert.equal(calls[1].body.export_case_id, 'c1');
});

test('export thumbnail and case archive', async () => {
  const { fetch, calls } = fake({
    'GET /clips/export/cam_ab12cd.webp': () => new Response('RIFF0000WEBP'),
    'GET /api/cases/c1/download': () => new Response('PK\x03\x04zip'),
    'GET /api/cases/empty/download': () => json({ success: false, message: 'No exports available' }, 404),
  });
  const c = new FrigateClient('http://f', { fetch });
  const e = exp('cam_ab12cd');
  assert.equal(c.exportThumbnailURL(e), 'http://f/clips/export/cam_ab12cd.webp');
  const img = await c.exportThumbnail(e);
  assert.equal(new TextDecoder().decode(img), 'RIFF0000WEBP');
  assert.equal(calls[0].init.headers['x-cache-bypass'], undefined);
  // A path outside the media root still maps to the export thumbnail folder.
  assert.equal(c.exportThumbnailURL({ thumb_path: '/elsewhere/x.webp' }), 'http://f/clips/export/x.webp');
  assert.equal(c.exportThumbnailURL({ thumb_path: '/media/frigate/clips/../../etc/x.webp' }), 'http://f/clips/export/x.webp');
  assert.equal(c.exportThumbnailURL({ thumb_path: '/media/frigate/clips/./export//y.jpg' }), 'http://f/clips/export/y.jpg');
  // Whatever the path, the URL stays in the export thumbnail folder.
  assert.equal(c.exportThumbnailURL({ thumb_path: '/media/frigate/clips/..' }), undefined);
  for (const p of ['/media/frigate/clips/', '/media/frigate/clips']) {
    const u = c.exportThumbnailURL({ thumb_path: p });
    assert.ok(u === undefined || /^http:\/\/f\/clips\/export\/[^/]+$/.test(u), `${p} -> ${u}`);
  }
  assert.equal(c.exportThumbnailURL({ thumb_path: '' }), undefined);
  assert.equal(c.exportThumbnailURL({}), undefined);
  await assert.rejects(c.exportThumbnail({ id: 'n', thumb_path: '' }), TypeError);

  // The thumbnail is capped like other reads.
  const small = new FrigateClient('http://f', { fetch, maxResponseSize: 4 });
  await assert.rejects(small.exportThumbnail(e), (err) => err.name === 'TooLargeError');

  assert.equal(c.exportCaseArchiveURL('c1'), 'http://f/api/cases/c1/download');
  const res = await c.exportCaseArchive('c1');
  assert.ok((await res.text()).startsWith('PK\x03\x04'));
  // A case with nothing finished is Frigate's own 404, not an old server.
  await assert.rejects(c.exportCaseArchive('empty'), (err) => isNotFound(err) && !(err instanceof UnsupportedError));
});

test('startExports sends stream only when set', async () => {
  const { fetch, calls } = fake({
    'POST /api/exports/batch': () =>
      json({ export_case_id: null, export_ids: ['cam_a'], results: [{ camera: 'cam', export_id: 'cam_a', success: true, status: 'queued', error: null, item_index: 0, client_item_id: null }] }, 202),
  });
  const c = new FrigateClient('http://f', { fetch });
  const items = [{ camera: 'cam', start: 100, end: 200 }];
  await c.startExports(items, { stream: 'auto' });
  assert.equal(calls[0].body.stream, 'auto');
  await c.startExports(items);
  assert.equal('stream' in calls[1].body, false);
});
