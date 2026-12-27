// Runs against a real Frigate. CI starts one in Docker with integration/config.yml.
// FRIGATE_URL is the unauthenticated port (5000), FRIGATE_AUTH_URL the authenticated one (8971).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrigateClient, TooLargeError, isNotFound, inProgress } from 'frigate-client';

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

test('recordings', { skip }, async () => {
  const c = new FrigateClient(url);
  const recs = await until(async () => {
    const r = await c.recordings('test_cam');
    return r.length ? r : null;
  }, 120000);
  assert.equal(typeof recs[0].start_time, 'number');
  assert.ok(recs[0].end_time > recs[0].start_time);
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
