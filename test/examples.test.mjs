// The scripts in examples/ run against a fake Frigate and a fake ntfy here, so they keep working as the
// client changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FrigateClient } from 'frigate-client';
import { notifyNewAlerts } from '../examples/alerts-to-ntfy.mjs';
import { saveAlertClips } from '../examples/save-alert-clips.mjs';

const review = (id, start, extra = {}) => ({
  id,
  camera: 'front_door',
  start_time: start,
  end_time: start + 10,
  severity: 'alert',
  thumb_path: '/media/frigate/clips/review/x.webp',
  data: { detections: [`${id}-ev`], objects: ['person'], sub_labels: [], zones: [], audio: [] },
  ...extra,
});

function frigateFake(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body });
    const h = routes[`${init.method} ${u.pathname}`];
    // A clip path nobody expected is a path or time format bug. Answer 418 so it can't pass for any
    // answer the example knows.
    const miss = /\/start\/.*\/clip\.mp4$/.test(u.pathname)
      ? new Response('unexpected clip path', { status: 418 })
      : new Response('{"detail":"Not Found"}', { status: 404 });
    const r = h ? await h(u) : miss;
    return r instanceof Response ? r : new Response(JSON.stringify(r), { headers: { 'content-type': 'application/json' } });
  };
  return { client: new FrigateClient('http://frigate:5000', { fetch }), calls };
}

function ntfyFake(status = () => 200) {
  const posts = [];
  const fetch = async (url, init) => {
    posts.push({ url, ...init });
    const s = status(init);
    return new Response(s < 300 ? '{}' : '{"error":"no"}', { status: s });
  };
  return { fetch, posts };
}

test('alerts-to-ntfy sends each new alert once, oldest first, with the snapshot', async () => {
  const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
  const { client, calls } = frigateFake({
    'GET /api/review': () => [review('b', 99990, { data: { ...review('b', 0).data, zones: ['porch'] } }), review('a', 99980)],
    'GET /api/events/a-ev/snapshot.jpg': () => new Response(jpg),
    'GET /api/events/b-ev/snapshot.jpg': () => new Response(jpg),
  });
  const ntfy = ntfyFake();
  const seen = new Map();
  const opts = { now: 100000, publicURL: 'https://nvr.example.com/' };
  const n = { url: 'https://ntfy.example.com/cams', token: 'tk', fetch: ntfy.fetch };

  assert.deepEqual(await notifyNewAlerts(client, n, seen, opts), ['a', 'b']);
  const q = calls.find((c) => c.path === '/api/review').query;
  assert.equal(q.severity, 'alert');
  assert.equal(q.after, '96400');

  assert.equal(ntfy.posts.length, 2);
  const [a, b] = ntfy.posts;
  assert.equal(a.method, 'PUT');
  assert.equal(a.headers.Title, 'person on front_door');
  assert.equal(a.headers.Message, 'Detected on front_door');
  assert.equal(a.headers.Filename, 'snapshot.jpg');
  assert.equal(a.headers.Authorization, 'Bearer tk');
  assert.equal(a.headers.Click, 'https://nvr.example.com/review?id=a');
  assert.deepEqual(a.body, jpg);
  assert.equal(b.headers.Message, 'Zones: porch');

  // a second round sends nothing new
  assert.deepEqual(await notifyNewAlerts(client, n, seen, opts), []);
  assert.equal(ntfy.posts.length, 2);
});

test('alerts-to-ntfy falls back to text when there is no snapshot or ntfy refuses it', async () => {
  const { client } = frigateFake({
    'GET /api/review': () => [review('c', 99990, { data: { ...review('c', 0).data, sub_labels: ['陳小明'], objects: [] } }), review('d', 99985)],
    'GET /api/events/d-ev/snapshot.jpg': () => new Response(new Uint8Array([1])),
  });
  const ntfy = ntfyFake((init) => (init.method === 'PUT' ? 413 : 200));
  const seen = new Map();
  await notifyNewAlerts(client, { url: 'https://ntfy.example.com/cams', fetch: ntfy.fetch }, seen, { now: 100000 });

  // d: PUT refused, then text. c: snapshot 404, text only.
  assert.deepEqual(
    ntfy.posts.map((p) => p.method),
    ['PUT', 'POST', 'POST'],
  );
  assert.equal(ntfy.posts[1].body, 'Detected on front_door');
  assert.equal(ntfy.posts[1].headers.Click, undefined);
  const title = ntfy.posts[2].headers.Title;
  assert.match(title, /^=\?UTF-8\?B\?.+\?=$/);
  assert.equal(Buffer.from(title.slice(10, -2), 'base64').toString(), '陳小明 on front_door');
  assert.equal(ntfy.posts[2].body, 'Detected on front_door');
});

test('alerts-to-ntfy stops on a server error and does not mark the alert seen', async () => {
  const { client } = frigateFake({ 'GET /api/review': () => [review('e', 99990, { data: { ...review('e', 0).data, detections: [] } })] });
  const ntfy = ntfyFake(() => 500);
  const seen = new Map([['old', 100]]);
  await assert.rejects(notifyNewAlerts(client, { url: 'https://n/x', fetch: ntfy.fetch }, seen, { now: 100000 }), /ntfy: 500/);
  assert.equal(seen.has('e'), false);
  assert.equal(seen.has('old'), false); // outside the window, dropped
});

test('save-alert-clips saves finished alerts, skips existing files and marks saved ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fc-clips-'));
  try {
    const t = Date.UTC(2026, 11, 30, 8, 15, 2) / 1000;
    const now = t + 400;
    const { client, calls } = frigateFake({
      'GET /api/review': () => [
        review('live', now - 30, { end_time: null }),
        review('fresh', now - 40, { end_time: now - 10 }),
        review('gone', t + 40),
        review('1798618502.123-abc', t),
        review('old', t - 100),
      ],
      [`GET /api/front_door/start/${t}/end/${t + 10}/clip.mp4`]: () => new Response('mp4 data'),
      [`GET /api/front_door/start/${t + 40}/end/${t + 50}/clip.mp4`]: () =>
        new Response('{"message":"No recordings found."}', { status: 400 }),
      'POST /api/reviews/viewed': () => ({ success: true }),
    });
    const existing = 'front_door_2026-12-30T08-13-22Z_old.mp4';
    await writeFile(join(dir, existing), 'already');

    const res = await saveAlertClips(client, dir, { hours: 6, markReviewed: true, now });
    assert.deepEqual(res.saved, ['1798618502.123-abc']);
    assert.deepEqual(res.skipped, ['old']);
    assert.deepEqual(res.noRecording, ['gone']);
    assert.deepEqual(res.failed, []);
    assert.equal(res.truncated, false);
    assert.equal(res.markError, undefined);

    const files = (await readdir(dir)).sort();
    const savedName = 'front_door_2026-12-30T08-15-02Z_1798618502.123-abc.mp4';
    assert.deepEqual(files, [existing, savedName]); // no .part left behind
    assert.equal(await readFile(join(dir, savedName), 'utf8'), 'mp4 data');
    assert.equal(await readFile(join(dir, existing), 'utf8'), 'already');

    assert.equal(calls.find((c) => c.path === '/api/review').query.after, String(now - 6 * 3600));
    // One clip request per finished alert, cut from recordings (works before Frigate 0.18). Alerts still
    // going or ended less than 2 minutes ago are left for the next run.
    const clips = calls.filter((c) => c.path.endsWith('/clip.mp4')).map((c) => c.path);
    assert.deepEqual(
      clips.sort(),
      [`/api/front_door/start/${t + 40}/end/${t + 50}/clip.mp4`, `/api/front_door/start/${t}/end/${t + 10}/clip.mp4`].sort(),
    );
    assert.equal(calls.some((c) => c.path.startsWith('/api/review/') && c.path.endsWith('/clip.mp4')), false);
    const mark = calls.find((c) => c.method === 'POST');
    assert.ok(mark, 'marked reviewed');
    assert.deepEqual(JSON.parse(mark.body).ids, ['1798618502.123-abc']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('save-alert-clips removes the partial file when a download breaks, and keeps a failed mark', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fc-clips-'));
  try {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('half'));
            c.error(new Error('connection reset'));
          },
        }),
      );
    const { client, calls } = frigateFake({
      'GET /api/review': () => [review('x', 1000), review('y', 900)],
      'GET /api/front_door/start/1000/end/1010/clip.mp4': broken,
      'GET /api/front_door/start/900/end/910/clip.mp4': () => new Response('ok'),
      'POST /api/reviews/viewed': () => new Response('{"message":"forbidden"}', { status: 403 }),
    });
    const res = await saveAlertClips(client, dir, { markReviewed: true, now: 5000 });
    assert.deepEqual(res.saved, ['y']);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].id, 'x');
    assert.match(res.failed[0].error, /connection reset/);
    assert.match(res.markError ?? '', /403|forbidden/);
    assert.deepEqual(await readdir(dir), ['front_door_1970-01-01T00-15-00Z_y.mp4']);

    // nothing saved: no mark request at all
    calls.length = 0;
    const again = await saveAlertClips(client, dir, { markReviewed: true, now: 5000 });
    assert.deepEqual(again.saved, []);
    assert.equal(calls.some((c) => c.method === 'POST'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('save-alert-clips uses each alert\'s own camera and counts a zero-length alert as no recording', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fc-clips-'));
  try {
    const { client, calls } = frigateFake({
      'GET /api/review': () => [
        review('side', 2000.5, { camera: 'side yard', end_time: 2012.25 }),
        review('zero', 1900, { end_time: 1900 }),
      ],
      // widened to whole seconds, which Frigate 0.14 takes
      'GET /api/side%20yard/start/2000/end/2013/clip.mp4': () => new Response('mp4'),
    });
    const res = await saveAlertClips(client, dir, { now: 5000 });
    assert.deepEqual(res.saved, ['side']);
    assert.deepEqual(res.noRecording, ['zero']);
    assert.deepEqual(res.failed, []);
    assert.equal(calls.filter((c) => c.path.endsWith('/clip.mp4')).length, 1);
    assert.deepEqual(await readdir(dir), ['side_yard_1970-01-01T00-33-20Z_side.mp4']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('save-alert-clips counts what older Frigate sends for an empty range as no recording', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fc-clips-'));
  try {
    const { client } = frigateFake({
      'GET /api/review': () => [review('v15', 1000), review('v14', 900), review('broke', 800), review('lost', 700)],
      // 0.15 and 0.16 stream an empty body, 0.14 answers 500 with this message
      'GET /api/front_door/start/1000/end/1010/clip.mp4': () => new Response(''),
      'GET /api/front_door/start/900/end/910/clip.mp4': () =>
        new Response('{"success":false,"message":"Could not create clip from recordings"}', { status: 500 }),
      'GET /api/front_door/start/800/end/810/clip.mp4': () => new Response('{"message":"disk full"}', { status: 500 }),
      // no Frigate version answers 404 for an empty range: a wrong URL or proxy, so a failure
      'GET /api/front_door/start/700/end/710/clip.mp4': () => new Response('{"detail":"Not Found"}', { status: 404 }),
    });
    const res = await saveAlertClips(client, dir, { now: 5000 });
    assert.deepEqual(res.saved, []);
    assert.deepEqual(res.noRecording, ['v15', 'v14']);
    assert.deepEqual(res.failed.map((f) => f.id), ['broke', 'lost']);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('alerts-to-ntfy keeps the link and token on the text fallback, and sends text when the snapshot errors', async () => {
  const { client } = frigateFake({
    'GET /api/review': () => [
      review('f', 99990, { data: { ...review('f', 0).data, sub_labels: ['Alice'], objects: ['person'], audio: ['speech'] } }),
      review('g', 99980),
    ],
    'GET /api/events/f-ev/snapshot.jpg': () => new Response('{"message":"boom"}', { status: 500 }),
    'GET /api/events/g-ev/snapshot.jpg': () => new Response(new Uint8Array([1])),
  });
  const ntfy = ntfyFake((init) => (init.method === 'PUT' ? 429 : 200));
  const errors = [];
  const orig = console.error;
  console.error = (m) => errors.push(String(m));
  try {
    await notifyNewAlerts(client, { url: 'https://n/x', token: 'tk', fetch: ntfy.fetch }, new Map(), {
      now: 100000,
      publicURL: 'https://nvr.example.com',
    });
  } finally {
    console.error = orig;
  }
  assert.deepEqual(
    ntfy.posts.map((p) => p.method),
    ['PUT', 'POST', 'POST'],
  );
  for (const p of ntfy.posts.slice(1)) assert.equal(p.headers.Authorization, 'Bearer tk');
  assert.equal(ntfy.posts[1].headers.Click, 'https://nvr.example.com/review?id=g');
  assert.equal(ntfy.posts[2].headers.Title, 'Alice, person, speech on front_door');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /snapshot for f/);
});

test('alerts-to-ntfy does not fall back to text on a 5xx from ntfy', async () => {
  const { client } = frigateFake({
    'GET /api/review': () => [review('h', 99990)],
    'GET /api/events/h-ev/snapshot.jpg': () => new Response(new Uint8Array([1])),
  });
  const ntfy = ntfyFake(() => 502);
  const seen = new Map();
  await assert.rejects(notifyNewAlerts(client, { url: 'https://n/x', fetch: ntfy.fetch }, seen, { now: 100000 }), /ntfy: 502/);
  assert.deepEqual(
    ntfy.posts.map((p) => p.method),
    ['PUT'],
  );
  assert.equal(seen.size, 0);
});

test('alerts-to-ntfy ignores a long alert that started before the window', async () => {
  // Frigate still returns it because it has no end time yet
  const { client } = frigateFake({ 'GET /api/review': () => [review('long', 90000, { end_time: null })] });
  const ntfy = ntfyFake();
  const seen = new Map();
  assert.deepEqual(await notifyNewAlerts(client, { url: 'https://n/x', fetch: ntfy.fetch }, seen, { now: 100000 }), []);
  assert.equal(ntfy.posts.length, 0);
});
