# frigate-client

[![npm](https://img.shields.io/npm/v/frigate-client)](https://www.npmjs.com/package/frigate-client)
[![CI](https://github.com/happyx94/frigate-client-js/actions/workflows/ci.yml/badge.svg)](https://github.com/happyx94/frigate-client-js/actions/workflows/ci.yml)

Unofficial TypeScript client for the [Frigate NVR](https://frigate.video) HTTP API, plus typed decoders for the
JSON it publishes over MQTT and its websocket.

Maintained by [@happyx94](https://github.com/happyx94). Not affiliated with or endorsed by Frigate, Inc. or the
Frigate project. Also in Go, Rust and Swift, see [Other languages](#other-languages).

- No dependencies. Uses `fetch`, so it runs on Node 20+, Deno, Bun and in browsers.
- ESM and CommonJS builds with type definitions.
- Types are written against what Frigate actually sends, not its OpenAPI spec, which leaves out many endpoints and
  says `date-time` where the server sends float Unix seconds.
- Tested in CI against a real Frigate container.

## Install

```sh
npm install frigate-client
```

Written against Frigate 0.18. Older servers work for the parts of the API they have.

## Usage

```ts
import { FrigateClient, toDate } from 'frigate-client';

const frigate = new FrigateClient('http://frigate.local:5000');

const events = await frigate.events({
  cameras: ['front_door'],
  labels: ['person'],
  after: new Date(Date.now() - 3600_000),
  hasSnapshot: true,
});

for (const e of events) {
  console.log(e.label, toDate(e.start_time), e.sub_label);
  const jpg = await frigate.eventSnapshot(e.id, { boundingBox: true, height: 480 });
  // jpg is a Uint8Array
}
```

Also covered:

- review items: `reviews`, `review`, `reviewForEvent`, `markReviewed`, `markUnreviewed`, `reviewSummary` (alert and
  detection counts for the last 24 hours and per day), `deleteReviews` (admin; also deletes the recordings in them)
- events: `event`, `setSubLabel`, `setRecognizedLicensePlate` (Frigate 0.16+), `setDescription`, `retainEvent` (removed in Frigate 0.19), `deleteEvent`, manual
  `createEvent` and `endEvent`, `timeline` (what happened to an object: seen, entered a zone, stopped, gone)
- filter values: `labels`, `subLabels`, `recognizedLicensePlates` (plates need Frigate 0.16; older servers throw
  an `UnsupportedError`)
- media: `eventSnapshot`, `eventThumbnail`, `eventClip`, `reviewClip` (Frigate 0.18+), `latestFrame`, and URL
  helpers for links in notifications (`snapshotURL`, `clipURL`, `recordingClipURL`)
- recordings: `recordings` (last hour by default; the client always sends both bounds because Frigate's own
  defaults are fixed at server start), `recordingsSummary` (recorded hours per day), `recordingDays`,
  `recordingGaps` (time ranges with nothing recorded, Frigate 0.17+) and `recordingClip` (an MP4 of any range)
- exports: `startExport` (a camera's footage between two times, optionally preview footage or a 25x timelapse),
  `waitForExport`, `exports`, `export`, `exportVideo` (the MP4, streamed and not capped), `exportVideoURL`,
  `renameExport`, `deleteExport`, and `exportJob` on Frigate 0.18
- export cases (Frigate 0.18): `exportCases`, `startExports`, `findExports`, `assignExports`, `deleteExports`,
  `exportCaseArchive`, see [Export cases](#export-cases)
- `stats`, `config`, `cameraNames`, `version`

Unreviewed alerts in the last 24 hours, and the story of one object:

```ts
const { last24Hours: c } = await frigate.reviewSummary({ cameras: ['front_door'] });
console.log(c.total_alert - c.reviewed_alert);

if (events[0]) {
  for (const t of await frigate.timeline({ sourceIds: [events[0].id] })) {
    console.log(toDate(t.timestamp), t.class_type, t.data.zones ?? '');
  }
}
```

For anything else, `getJSON(path, query)` and `request(method, path, { query, body })` send an authenticated
request to any API path. Every network method takes an optional `{ signal }` last (`request` takes it in its
second argument), for timeouts:

```ts
await frigate.stats({ signal: AbortSignal.timeout(5000) });
```

### Exports

Frigate keeps exports as saved MP4s. Starting one returns at once and the file is written in the background:

```ts
const end = Date.now() / 1000;
const id = await frigate.startExport('front_door', end - 60, end, { name: 'Porch' });
const exp = await frigate.waitForExport(id, { timeoutMs: 300_000, signal });
const res = await frigate.exportVideo(exp); // read res.body as a stream
await frigate.deleteExport(id);
```

`waitForExport` throws an `ExportTimeoutError` when `timeoutMs` runs out, an `ExportFailedError` when Frigate 0.18
reports the job failed, and stops when `signal` aborts. Renaming and deleting need an admin. Frigate 0.18 moved
timelapse, delete and the export jobs to new endpoints; the client falls back to the older ones by itself.
On Frigate 0.19, `stream: 'sub'` (or `'main'`, `'auto'`) picks the recorded stream for `startExport` and
`startExports`. Older servers ignore it.

### Export cases

Frigate 0.18 can group exports into cases, start many exports in one call and move or delete them in bulk.

```ts
const res = await frigate.startExports(
  [
    { camera: 'front_door', start: t1, end: t2, name: 'Arrives' },
    { camera: 'driveway', start: t3, end: t4, name: 'Leaves' },
  ],
  { newCaseName: 'Package drop' },
);
// wait on each of res.export_ids, then:
const zip = await frigate.exportCaseArchive(res.export_case_id!); // every finished export in the case
const mine = await frigate.findExports({ caseId: res.export_case_id! });
```

`exportCases`, `exportCase`, `createExportCase`, `updateExportCase` and `deleteExportCase` manage cases,
`assignExports` moves exports in or out of one, `deleteExports` deletes several at once and `exportJobs` lists
queued and running exports. Each export has a `case_id`. Changing cases, filing exports into an existing case and
deleting need an admin; any user can start a batch into a new case. On older servers these calls throw an
`UnsupportedError`, except `deleteExports`, which deletes one export at a time there, and `findExports`, which
filters on the client. `exportThumbnail` fetches an export's preview image on any version.

`deleteReviews` needs an admin and is permanent: it also deletes every recording segment that overlaps the review
items, for all users. The tracked objects inside stay, but their clips stop playing since they come from those
recordings. Snapshots stay. A review item that is still in progress (no end time yet) is deleted without its
recordings, and Frigate writes it back on its next update.

## Auth

Port 5000 has no auth and acts as admin, so keep it off the network. On the authenticated port (8971 by default) pass a user and password. The client logs in on
the first 401, keeps the token, and logs in again when it expires. Concurrent requests share one login, since
Frigate rate limits `/login`.

```ts
const frigate = new FrigateClient('https://frigate.example.com:8971', {
  user: 'viewer',
  password: process.env.FRIGATE_PASSWORD,
});
```

Or pass a JWT you already have as `token`. `frigate.token` holds the current one so you can store it. A token on
its own expires after Frigate's `auth.session_length` (24 hours by default); pass the user and password too if the
client should keep working after that.

If you changed `auth.cookie_name` in your Frigate config, set `cookieName` to match.

### Sessions that refresh themselves

Frigate only refreshes a token that comes in its session cookie. With `tokenTransport: 'cookie'` the client sends
the token that way, and a call made within `auth.refresh_time` (30 minutes by default) of expiry gets a new token
back. The client switches to it, and `frigate.token` always has the latest one to save:

```ts
const frigate = new FrigateClient('https://frigate.example.com:8971', { token: saved, tokenTransport: 'cookie' });
await frigate.stats();
saved = frigate.token ?? saved;
```

A token sent as `Authorization: Bearer` (the default) works until it expires, and then the client logs in again if
it has a user and password. After a password change, Frigate refuses to refresh a cookie token issued before it,
so that token gets a 401 once it's inside the refresh window. A bearer token keeps working until it expires.

Refreshes happen on the authenticated port (8971, or a proxy in front of it), never on 5000. Cookie mode needs a
fetch that lets scripts set `Cookie` and read `Set-Cookie`. Node, Deno and Bun do; browsers don't (see below), and
React Native's own cookie store may get in the way, so it's untested there.

### Proxies

If the Frigate config sets `proxy.auth_secret`, pass it as `proxy.secret`. Every authenticated request on 8971
needs it, even one with a valid token. A service that reaches Frigate directly with Frigate's own auth turned off can
send the user and role headers from `proxy.header_map` too. Frigate trusts those as sent, so keep the secret set.

```ts
const frigate = new FrigateClient('https://nvr.internal:8971', {
  proxy: {
    secret: process.env.FRIGATE_PROXY_SECRET,
    user: { name: 'Remote-User', value: 'nvr-bot' },
    role: { name: 'Remote-Groups', value: 'viewer' },
  },
});
```

Anything else a proxy in front of Frigate wants, like an access service token, goes in `headers`. Both go on every
request, the login included. A Headers object or a list of pairs works too. The client refuses names it or fetch
sets itself (`Host`, `Content-Type`, `Content-Length`, `X-CSRF-Token`, the connection headers, and `Authorization`
when `token` or `user` is set) instead of sending two values.

A proxy that wants basic auth needs `Authorization` for itself. Send the Frigate token as a cookie instead:

```ts
const frigate = new FrigateClient('https://nvr.example.com', {
  user: 'viewer',
  password,
  tokenTransport: 'cookie',
  headers: { Authorization: 'Basic ' + btoa(`proxyuser:${proxyPassword}`) },
});
```

In cookie mode a `Cookie` in `headers`, such as a proxy's session cookie, goes ahead of Frigate's. It can't carry
Frigate's cookie itself, and an `Authorization: Bearer` there is refused, since Frigate would read it before the
cookie.

Redirects are followed by the client, not by fetch, and only within Frigate's own scheme, host and port. A redirect
anywhere else, http to https included, fails with a `FrigateError` carrying the 3xx status. fetch on its own drops
only `Authorization` (and in Node `Cookie`) on a redirect to another host, so `headers` and `proxy` values would go
along. This covers the client's own requests. Browsers, players given `requestHeaders()`, and a custom fetch that
ignores `redirect` still follow redirects with your headers.

Players and image loaders fetch URLs from `clipURL`, `snapshotURL` and friends themselves. `requestHeaders()` gives
them the same headers, token included. It's a copy, and a refresh the player gets back doesn't reach the client,
so take fresh headers after `frigate.token` changes.

### Browsers

In a browser page served from Frigate's own origin, set `credentials: 'include'`. Browsers don't let scripts read
the login cookie, so the browser keeps the session instead of the client. The browser sends Frigate's cookie and
takes refreshed ones by itself, so leave `tokenTransport` at its default there.

`proxy.secret` and anything in `headers` are readable by every script on the page, so keep them out of browser
code. Browsers also drop headers they forbid, like `Cookie`, and custom headers on a cross-origin request need a
CORS preflight that Frigate doesn't answer.

## MQTT and websocket

`decodeMQTT` turns a Frigate MQTT message into a typed value. It works with any MQTT client, for example
[mqtt](https://www.npmjs.com/package/mqtt):

```ts
import mqtt from 'mqtt';
import { decodeMQTT, becameAlert, zonesEntered, UnhandledTopicError } from 'frigate-client';

const client = mqtt.connect('mqtt://broker.local');
client.subscribe('frigate/#');
client.on('message', (topic, payload) => {
  let msg;
  try {
    msg = decodeMQTT('frigate', topic, payload);
  } catch (err) {
    if (err instanceof UnhandledTopicError) return; // counts, ON/OFF states and so on
    throw err;
  }
  switch (msg.topic) {
    case 'reviews':
      if (becameAlert(msg.message)) notify(msg.message.after.camera, msg.message.after.data.objects);
      break;
    case 'events':
      for (const zone of zonesEntered(msg.message)) console.log(`${msg.message.after.label} entered ${zone}`);
      break;
    case 'tracked_object_update':
      // face, lpr, classification and GenAI description results
      break;
  }
});
```

Handled topics: `events`, `reviews`, `tracked_object_update`, `triggers` and `available`. For Frigate's websocket
at `/ws`, pass each frame to `decodeWS`.

## Examples

Two scripts in [examples/](https://github.com/happyx94/frigate-client-js/tree/main/examples) you can copy and run with Node 20+ after `npm install frigate-client`:

- [alerts-to-ntfy.mjs](https://github.com/happyx94/frigate-client-js/blob/main/examples/alerts-to-ntfy.mjs) sends a push notification through [ntfy](https://ntfy.sh)
  for each new alert, with the snapshot attached and, if you set `FRIGATE_PUBLIC_URL`, a link to the alert in
  Frigate. It polls the REST API, so it needs no MQTT broker.
- [save-alert-clips.mjs](https://github.com/happyx94/frigate-client-js/blob/main/examples/save-alert-clips.mjs) saves the MP4 of each alert from the last day to a
  folder and skips the ones already there. Run it from cron to keep a copy of alerts off the Frigate box.

Both are run against a fake Frigate in the test suite, so they stay in step with the client.

## Notes

- Frigate sends times as float Unix seconds and so does this library (`start_time: 1734567889.9`). Use `toDate`
  to get a Date. Times that arrive as strings are turned into numbers.
- In MQTT and websocket messages, `sub_label` and `recognized_license_plate` can be a string, a `[name, score]`
  pair or null. They are normalized to `{ name, score } | null`. REST events send plain strings, with the scores
  in `data.sub_label_score` and `data.recognized_license_plate_score`.
- Event boxes from the REST API are relative (0 to 1) `[x, y, w, h]`. Boxes in MQTT messages are pixels
  `[x1, y1, x2, y2]`. That is how Frigate sends them.
- `severity` is typed as `'alert' | 'detection'` plus any other string, so a value a newer Frigate adds comes
  through as sent. `isKnownSeverity` checks for the two this version knows.
- Calls that read a whole body (JSON, snapshots, thumbnails, the latest frame, the version) stop at 64 MiB by
  default and throw a `TooLargeError`. Change it with `maxResponseSize`; clips, export videos and `request()` are not capped.
- `recordingClip` copies the stream without re-encoding, so it starts at the keyframe at or before `start`. When
  nothing was recorded in the range, Frigate 0.17 and later answer 400, 0.15 and 0.16 send an empty 200 and 0.14 a
  500. `reviewClip` needs Frigate 0.18; on older servers use `recordingClip` with the item's start and end.
- Frigate 0.18.4 answers 500 to `GET /exports/{id}` for an export that is in a case, because it can't encode the
  case's dates. `export` and `waitForExport` then find the export in the list instead.
- Review marks are per user. Frigate queues its database writes, so a mark can take a few seconds to show up in
  `reviews()`.
- Field names stay snake_case as on the wire, so the types also fit responses you fetch with `getJSON`.
- `Event` is also exported as `FrigateEvent`, for code that also uses the DOM `Event` type.
- Array filters are sent comma separated, as Frigate expects, so camera and label names can't contain commas.
- The type definitions need TypeScript 5.0 or newer.

## Other languages

The same client exists in four languages. All four cover the same REST calls: events, review items, recordings,
exports, media, system info and login or proxy auth. They differ in what else they ship.

| Language | Repo | Package | MQTT and websocket decoders | Runtime |
| --- | --- | --- | --- | --- |
| Go | [frigate-client-go](https://github.com/happyx94/frigate-client-go) | [pkg.go.dev](https://pkg.go.dev/github.com/happyx94/frigate-client-go) | Yes | Standard library only, Go 1.22+ |
| Rust | [frigate-client-rs](https://github.com/happyx94/frigate-client-rs) | [crates.io: `frigate-client`](https://crates.io/crates/frigate-client) | Yes | tokio and reqwest, MSRV 1.85 |
| Swift | [frigate-client-swift](https://github.com/happyx94/frigate-client-swift) | [Swift Package Index: `FrigateKit`](https://swiftpackageindex.com/happyx94/frigate-client-swift) | Yes | No dependencies, Apple platforms, Linux, Android |

## License

Apache-2.0. See [LICENSE](LICENSE).

Frigate is a trademark of Frigate, Inc. The name is used here only to say what this library works with.
