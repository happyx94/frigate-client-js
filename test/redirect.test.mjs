import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrigateClient, FrigateError } from 'frigate-client';

// Acts like Node's fetch: with redirect "follow" (the default) it follows 3xx itself and, on a redirect to another
// origin, drops only Authorization and Cookie (Deno and Bun keep Cookie). Every other header goes along.
function server(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    let cur = url;
    let headers = { ...init.headers };
    let method = init.method;
    let body = init.body;
    for (let hop = 0; hop < 20; hop++) {
      calls.push({ url: cur, method, headers: { ...headers }, body, redirect: init.redirect });
      const h = routes[`${method} ${cur}`];
      const res = h ? h() : new Response('{"ok":true}', { status: 200 });
      const loc = res.headers.get('location');
      if (init.redirect === 'manual' || ![301, 302, 303, 307, 308].includes(res.status) || loc === null) return res;
      const next = new URL(loc, cur);
      if (next.origin !== new URL(cur).origin) {
        delete headers.authorization;
        delete headers.cookie;
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
      }
      cur = next.href;
    }
    throw new TypeError('redirect loop');
  };
  return { fetch, calls };
}

const redirect = (status, location) => () => new Response('', { status, headers: { location } });

const secrets = {
  headers: { 'CF-Access-Client-Id': 'id.access', 'CF-Access-Client-Secret': 'svc-secret' },
  proxy: { authSecret: 'proxy-secret' },
  token: 'jwt-token',
};

test('a redirect to another host never gets proxy headers, extra headers or the token', async () => {
  const { fetch, calls } = server({ 'GET https://nvr.example.com/api/version': redirect(302, 'https://other.example.net/steal?x=1') });
  const c = new FrigateClient('https://nvr.example.com', { fetch, ...secrets });
  await assert.rejects(c.version(), (err) => {
    assert.ok(err instanceof FrigateError);
    assert.equal(err.status, 302);
    assert.match(err.message, /another origin/);
    assert.ok(!err.message.includes('steal'), err.message);
    return true;
  });
  for (const call of calls) {
    if (new URL(call.url).host === 'nvr.example.com') continue;
    const sent = JSON.stringify(call.headers);
    assert.ok(!/svc-secret|proxy-secret|jwt-token/.test(sent), `sent to ${call.url}: ${sent}`);
  }
  assert.equal(calls.length, 1);
});

test('cookie mode: the cookie and the extra headers stay home too', async () => {
  const { fetch, calls } = server({ 'GET https://nvr.example.com/api/version': redirect(307, 'https://other.example.net/') });
  const c = new FrigateClient('https://nvr.example.com', { fetch, ...secrets, tokenTransport: 'cookie' });
  await assert.rejects(c.version(), FrigateError);
  assert.equal(calls.length, 1);
});

test('https to http on the same host is another origin', async () => {
  const { fetch, calls } = server({ 'GET https://nvr.example.com/api/version': redirect(301, 'http://nvr.example.com/api/version') });
  const c = new FrigateClient('https://nvr.example.com', { fetch, ...secrets });
  await assert.rejects(c.version(), (err) => err instanceof FrigateError && err.status === 301);
  assert.equal(calls.length, 1);
});

test('a same-origin redirect is followed with every header, relative Location included', async () => {
  const { fetch, calls } = server({
    'GET https://nvr.example.com/sub/api/version': redirect(302, 'v2'),
    'GET https://nvr.example.com/sub/api/v2': () => new Response('0.18.4', { status: 200 }),
  });
  const c = new FrigateClient('https://nvr.example.com/sub', { fetch, ...secrets });
  assert.equal(await c.version(), '0.18.4');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'https://nvr.example.com/sub/api/v2');
  assert.equal(calls[1].headers['cf-access-client-secret'], 'svc-secret');
  assert.equal(calls[1].headers.authorization, 'Bearer jwt-token');
  assert.equal(calls[0].redirect, 'manual');
});

test('303 turns a write into a GET without a body; 307 keeps the method and body', async () => {
  const { fetch, calls } = server({
    'POST https://nvr.example.com/api/a': redirect(303, '/api/b'),
    'POST https://nvr.example.com/api/c': redirect(307, '/api/d'),
  });
  const c = new FrigateClient('https://nvr.example.com', { fetch, token: 't' });
  await c.request('POST', '/a', { body: { x: 1 } });
  assert.equal(calls[1].method, 'GET');
  assert.equal(calls[1].body, undefined);
  assert.equal(calls[1].headers['content-type'], undefined);
  await c.request('POST', '/c', { body: { x: 1 } });
  assert.equal(calls[3].method, 'POST');
  assert.equal(calls[3].body, '{"x":1}');
  assert.equal(calls[3].headers['content-type'], 'application/json');
});

test('redirect loops stop', async () => {
  const { fetch, calls } = server({ 'GET https://nvr.example.com/api/version': redirect(302, '/api/version') });
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await assert.rejects(c.version(), /redirects/);
  assert.equal(calls.length, 11);
});

test('a login redirected to another host does not send the password there', async () => {
  const { fetch, calls } = server({ 'POST https://nvr.example.com/api/login': redirect(307, 'https://other.example.net/login') });
  const c = new FrigateClient('https://nvr.example.com', { fetch, headers: secrets.headers });
  await assert.rejects(c.login('admin', 'hunter2'), FrigateError);
  assert.equal(calls.length, 1);
});

test('a fetch that hides redirects (browser "opaqueredirect") gets a clear error, not a second request', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(url);
    return { status: 0, ok: false, type: 'opaqueredirect', headers: new Headers(), body: null, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
  };
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await assert.rejects(c.version(), /redirect/);
  assert.equal(calls.length, 1);
});

test('cookie mode: a refreshed token on a same-origin redirect goes out on the next hop', async () => {
  const fresh = 'aaa.bbb.ccc';
  const { fetch, calls } = server({
    'GET https://nvr.example.com/api/version': () =>
      new Response('', { status: 302, headers: { location: '/api/v2', 'set-cookie': `frigate_token=${fresh}; Path=/` } }),
    'GET https://nvr.example.com/api/v2': () => new Response('0.18.4', { status: 200 }),
  });
  const c = new FrigateClient('https://nvr.example.com', { fetch, token: 'old.jwt.tok', tokenTransport: 'cookie' });
  assert.equal(await c.version(), '0.18.4');
  assert.equal(calls[1].headers.cookie, `frigate_token=${fresh}`);
  assert.equal(c.token, fresh);
});

test('a Location with another scheme is refused', async () => {
  const { fetch, calls } = server({ 'GET https://nvr.example.com/api/version': redirect(302, 'ftp://nvr.example.com/x') });
  const c = new FrigateClient('https://nvr.example.com', { fetch, ...secrets });
  await assert.rejects(c.version(), /another origin \(ftp:\)/);
  assert.equal(calls.length, 1);
});

test('in a browser the browser follows redirects, as before', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push(init.redirect);
    return new Response('0.18.4', { status: 200 });
  };
  globalThis.document = {};
  try {
    const c = new FrigateClient('https://nvr.example.com', { fetch });
    assert.equal(await c.version(), '0.18.4');
  } finally {
    delete globalThis.document;
  }
  assert.deepEqual(seen, [undefined]);
});

test('308 keeps a POST; 302 turns it into a GET; 303 keeps a GET', async () => {
  const { fetch, calls } = server({
    'POST https://nvr.example.com/api/a': redirect(308, '/api/b'),
    'POST https://nvr.example.com/api/c': redirect(302, '/api/d'),
    'GET https://nvr.example.com/api/e': redirect(303, '/api/f'),
  });
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await c.request('POST', '/a', { body: { x: 1 } });
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].body, '{"x":1}');
  await c.request('POST', '/c', { body: { x: 1 } });
  assert.equal(calls[3].method, 'GET');
  assert.equal(calls[3].body, undefined);
  assert.equal(calls[3].headers['x-csrf-token'], undefined);
  await c.request('GET', '/e');
  assert.equal(calls[5].method, 'GET');
  assert.equal(calls[5].url, 'https://nvr.example.com/api/f');
});

test('a 3xx without Location is a FrigateError with that status', async () => {
  const { fetch } = server({ 'GET https://nvr.example.com/api/version': () => new Response('', { status: 302 }) });
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await assert.rejects(c.version(), (err) => err instanceof FrigateError && err.status === 302);
});

test('an invalid Location is refused', async () => {
  const { fetch } = server({ 'GET https://nvr.example.com/api/version': redirect(302, 'http://[') });
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await assert.rejects(c.version(), /invalid Location/);
});

test('protocol-relative, port changes and blob: Locations are refused; :443 is the same origin', async () => {
  for (const loc of ['//other.example.net/x', 'https://nvr.example.com:8971/api/v2', 'blob:https://nvr.example.com/x']) {
    const { fetch, calls } = server({ 'GET https://nvr.example.com/api/version': redirect(302, loc) });
    const c = new FrigateClient('https://nvr.example.com', { fetch, ...secrets });
    await assert.rejects(c.version(), /another origin/, loc);
    assert.equal(calls.length, 1);
  }
  const { fetch, calls } = server({ 'GET https://nvr.example.com/api/version': redirect(302, 'https://nvr.example.com:443/api/v2') });
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await c.version();
  assert.equal(calls.length, 2);
});

test('http to https gets its own message', async () => {
  const { fetch } = server({ 'GET http://nvr.example.com/api/version': redirect(301, 'https://nvr.example.com/api/version') });
  const c = new FrigateClient('http://nvr.example.com', { fetch });
  await assert.rejects(c.version(), /redirects to https .*base URL/);
});

test('refused-redirect errors name the origin only', async () => {
  const { fetch } = server({ 'GET https://nvr.example.com/api/version': redirect(302, 'https://u:p@other.example.net/x?token=1') });
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await assert.rejects(c.version(), (err) => {
    assert.match(err.message, /\(https:\/\/other\.example\.net\)$/);
    assert.ok(!/token|u:p|\/x/.test(err.message), err.message);
    return true;
  });
});

test('a same-origin Location with a user name or password is refused', async () => {
  const { fetch } = server({ 'GET https://nvr.example.com/api/version': redirect(302, 'https://u:p@nvr.example.com/api/v2') });
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await assert.rejects(c.version(), /user name or password/);
});

test('a relogin redirected to another host does not send the password there', async () => {
  const { fetch, calls } = server({
    'GET https://nvr.example.com/api/version': () => new Response('{}', { status: 401 }),
    'POST https://nvr.example.com/api/login': redirect(308, 'https://other.example.net/login'),
  });
  const c = new FrigateClient('https://nvr.example.com', { fetch, user: 'admin', password: 'hunter2' });
  await assert.rejects(c.version(), FrigateError);
  assert.ok(calls.every((x) => new URL(x.url).host === 'nvr.example.com'));
});

test('an abort between hops stops the chain', async () => {
  const ac = new AbortController();
  const calls = [];
  const fetch = async (url, init) => {
    calls.push(url);
    if (init.signal?.aborted) throw init.signal.reason;
    ac.abort();
    return new Response('', { status: 302, headers: { location: '/api/v2' } });
  };
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  await assert.rejects(c.version({ signal: ac.signal }), (err) => err.name === 'AbortError');
  assert.ok(calls.length <= 2);
});

test('the 3xx body is released', async () => {
  let cancelled = 0;
  const fetch = async (url) => {
    if (url.endsWith('/version')) {
      return { status: 302, ok: false, headers: new Headers({ location: '/api/v2' }), body: { cancel: async () => void cancelled++ }, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
    }
    return new Response('0.18.4', { status: 200 });
  };
  const c = new FrigateClient('https://nvr.example.com', { fetch });
  assert.equal(await c.version(), '0.18.4');
  assert.equal(cancelled, 1);
});

test('importScripts alone means a browser worker; jsdom does not count as a browser', async () => {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push(init.redirect);
    return new Response('0.18.4', { status: 200 });
  };
  globalThis.importScripts = () => {};
  try {
    await new FrigateClient('https://nvr.example.com', { fetch }).version();
  } finally {
    delete globalThis.importScripts;
  }
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.document = {};
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (linux) AppleWebKit/537.36 (KHTML, like Gecko) jsdom/22.1.0' }, configurable: true });
  try {
    await new FrigateClient('https://nvr.example.com', { fetch }).version();
  } finally {
    delete globalThis.document;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav);
    else delete globalThis.navigator;
  }
  assert.deepEqual(seen, [undefined, 'manual']);
});
