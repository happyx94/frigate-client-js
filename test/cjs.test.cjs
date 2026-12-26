const { test } = require('node:test');
const assert = require('node:assert/strict');
const frigate = require('frigate-client');
const esm = import('frigate-client');

test('require and import resolve to working builds', async () => {
  const c = new frigate.FrigateClient('http://f', { fetch: async () => new Response('"0.18.0"') });
  assert.equal(await c.version(), '0.18.0');
  assert.equal(frigate.decodeMQTT('frigate', 'frigate/available', 'online').message, 'online');
  const m = await esm;
  assert.equal(typeof m.FrigateClient, 'function');
  assert.deepEqual(Object.keys(m).sort(), Object.keys(frigate).filter((k) => k !== 'default').sort());
});
