# Changelog

## 0.8.0

Added:

- `stream` option on `startExport` and `startExports` (`'auto'`, `'main'` or `'sub'`, type `ExportStream`) to pick the
  recorded stream to export from. Frigate 0.19 can record sub streams, often kept longer than the main one, so a clip
  can still be exported after the main recordings expired. Needs Frigate 0.19; older servers ignore it. It is only
  sent when set, so requests to older servers are unchanged. Timelapse exports don't send it.

Deprecated:

- `retainEvent` and the `favorites` events filter. Frigate 0.19 removed the retain endpoints and the filter. They
  still work on 0.18 and older.

## 0.7.3

Fixed:

- `waitForExport` with `timeoutMs: Infinity`, or any timeout over 2^31-1 ms (about 24.8 days), threw
  `ExportTimeoutError` right away, because setTimeout fires at once past that limit. Infinity now means no limit, and
  a longer one is checked between polls. `intervalMs: Infinity` no longer polls in a tight loop.

Examples:

- `save-alert-clips` counts a 404 as a failure instead of no recording. No Frigate version answers 404 for a
  range with nothing recorded, so a 404 means a wrong URL or a proxy problem.

## 0.7.2

Fixed:

- `recordingClip` and `recordingClipURL` send a whole time as `1766900000.0` when the other one has a fraction.
  Frigate 0.14 only routes two whole times or two with a decimal point, so a mix got a 404 there. `startExport`
  formats its times the same way, though exports still need Frigate 0.15.

Docs:

- `reviewClip` needs Frigate 0.18. The 400 for a clip range with nothing recorded is 0.17 and later; 0.15 and 0.16
  send an empty 200 and 0.14 a 500.

Examples:

- The `save-alert-clips` example widens each alert to whole seconds, so it works on 0.14 whatever the library
  version.

## 0.7.1

Fixed:

- `recognizedLicensePlates` throws an `UnsupportedError` on Frigate before 0.16 instead of a plain 404. That path
  lands on the camera stream route there, which answers "Camera not found". `setRecognizedLicensePlate` does the
  same on a server without the route.
- `setRecognizedLicensePlate` throws a TypeError before sending for a plate over 100 characters or a score below 0,
  above 1, NaN or Infinity, instead of a 422 from Frigate (a negative score used to be dropped quietly). A score of
  0, null or undefined still leaves the score out.
- `deleteReviews` rejects empty IDs and sends repeats once, like `deleteExports`.
- Docs: `deleteReviews` also stops clips of the tracked objects in those items from playing (snapshots stay), and
  an item still in progress is deleted without its recordings and comes back on Frigate's next update.

Added:

- `UnsupportedError.since`, the first Frigate version that has the feature.

## 0.7.0

Added:

- `reviewSummary` returns alert and detection counts, reviewed and total, for the last 24 hours and for each day
  that has review items, newest day first. Takes cameras, labels, zones and a time zone. Frigate applies zones and
  audio labels to the 24 hour counts only.
  Null sums from Frigate come back as 0.
- `timeline` lists what happened to tracked objects and manual events, oldest first, by camera or by object ID.
  Frigate applies `limit` after sorting, so without object IDs it returns the oldest entries.
- `labels`, `subLabels` and `recognizedLicensePlates` list the values in use, for filter menus. `splitJoined`
  splits sub labels and plates that Frigate stores joined, like `"Alice, Bob"`.
- `setRecognizedLicensePlate` sets or clears an object's plate, like `setSubLabel` does for names.
- `deleteReviews` deletes review items and their overlapping recordings. Needs the admin role.

## 0.6.2

Security:

- Redirects to another host no longer carry `headers` or `proxy` values. fetch followed redirects itself and only
  dropped `Authorization` (and `Cookie` in Node) on the way, so a proxy service token or `proxy.secret` went to
  whatever host the server redirected to. On a 307 or 308 the login body with the password went too, and outside
  Node so did the cookie-mode token. Please upgrade if you set `headers`, `proxy` or `user`.

Changed:

- The client follows redirects by hand, only within the same scheme, host and port, like the Go, Rust and Swift
  clients. Anything else fails with a `FrigateError` carrying the 3xx status. That includes a server that redirects
  http to https: use the https URL as the base URL. A refreshed cookie on a same-origin redirect is kept.
- In browsers the browser still follows redirects, since scripts can't see them, so a cross-origin target that
  answers the CORS preflight can still get your headers there. Keep secrets out of browser code.
- `FetchInit` has an optional `redirect` field, `"manual"` outside browsers. A custom fetch should hand back 3xx
  responses as they came instead of following them; one that follows keeps the old behavior.

## 0.6.1

Fixed:

- Base URL errors no longer repeat the URL. A URL with a password and no host, or no `http://` in front, ended up in
  the error message.

## 0.6.0

Added:

- Export cases (Frigate 0.18): `exportCases`, `exportCase`, `createExportCase`, `updateExportCase` and
  `deleteExportCase` (optionally with its exports), `assignExports` to move exports in or out of a case, and
  `exportCaseArchive` / `exportCaseArchiveURL` for a zip of every finished export in a case. Exports have a
  `case_id`, and `startExport` takes a `caseId` to start an export straight into a case.
- `startExports` queues up to 50 exports in one call, each with its own camera and range, optionally into a new or
  existing case, and returns a result per item. Filing into an existing case needs an admin.
- `findExports` filters by case (or no case), cameras and date. Older servers ignore the filters, so it also
  filters on the client.
- `deleteExports` deletes several exports at once; on 0.18 it is all or nothing. Older servers get one DELETE per
  export. Repeated IDs are sent once, here and in `assignExports`.
- `exportJobs` lists queued and running exports. `ExportJob` gains the case and the requested range.
- `exportThumbnail` and `exportThumbnailURL` for an export's preview image.
- `UnsupportedError`, thrown by the 0.18 only calls on older servers instead of a bare 404 or 405.

Fixed:

- `export` works around a Frigate 0.18.4 bug that answers 500 for an export in a case by finding it in the list.

CI:

- The real-Frigate test makes cases, starts a batch, moves, downloads and bulk deletes exports.

## 0.5.0

Added:

- Exports: `startExport` exports a camera's footage between two times, optionally from the preview footage or as a
  25x timelapse. `waitForExport` polls until the file is ready, with `timeoutMs` (which also cuts off a hung poll)
  and `signal`; on 0.18 an ID with neither an export nor a job throws the 404. `exports` and `export` read them,
  `exportVideo` streams the MP4 (not capped) and `exportVideoURL` links to it. `renameExport` and `deleteExport`
  need an admin. `exportJob` reads a queued export's progress on Frigate 0.18.
- Works with the 0.18 endpoints and the older ones: timelapse falls back to the old playback option, delete to the
  old per-export DELETE, and rename checks the version for 0.15's form.
- Export reads skip the 5 second cache Frigate's nginx keeps for API answers.
- `ExportFailedError`, `ExportTimeoutError`, and the `Export`, `ExportJob`, `ExportOptions` and `WaitOptions` types.

Changed:

- `recordingGaps` needs both bounds after the Unix epoch and before the year 10000, like the Go client, and throws
  a TypeError before sending otherwise. A bound of 0 used to mean not set to Frigate.

CI:

- The real-Frigate test makes an export and a timelapse, downloads one, renames it and deletes both.

## 0.4.1

Fixed:

- `recordingsSummary` sorts days and hours newest first. Frigate builds the summary one UTC offset at a time, so
  across a DST change it sent the older days first and split the day of the change. The
  hour repeated when clocks go back lists the later one first.

CI:

- The real-Frigate test checks gaps exactly instead of allowing up to half the span missing.

## 0.4.0

Added:

- `recordingsSummary(camera, timezone?)`: recorded hours per day for one camera, newest first.
- `recordingDays(cameras?, timezone?)`: the days that have recordings, on some cameras or all of them.
- `recordingGaps({ cameras, after, before, scale })`: time ranges where nothing was recorded. Needs Frigate 0.17
  or newer. `scale` is rounded down to whole seconds with a minimum of 1.
- `recordingClip(camera, start, end)`: an MP4 of any time range as a response you can stream. Not capped by
  `maxResponseSize`. It throws a `TypeError` before sending when `end` isn't after `start`.
- Types `RecordingSummaryDay`, `RecordingSummaryHour`, `RecordingGap` and `RecordingGapsQuery`.

Changed:

- `recordings` leaves out `motion_heatmap` when Frigate sends it as null.

CI:

- The real-Frigate run covers segments, the summary, days, gaps and a clip, using a fixed 1970 window for the
  empty cases.

## 0.3.1

Added:

- `maxResponseSize` caps how much a call reads into memory: JSON answers, snapshots, thumbnails, the latest frame
  and the version. The default is 64 MiB (`DEFAULT_MAX_RESPONSE_SIZE`), checked against `Content-Length` first and
  then while reading the stream. Going over throws the new `TooLargeError` and cancels the body. `null` or
  `Infinity` turns the cap off, and 0, negative or non-integer values throw. Clips and `request()` hand back the response and are not capped.

Changed:

- Bodies used to be read with no limit. If you read something bigger than 64 MiB through `getJSON`, raise
  `maxResponseSize`.
- With a custom fetch whose responses have no stream `body`, the body is read whole and checked after.
- Docs: review marks are per user, and can take a few seconds to show up in `reviews()` since Frigate queues its
  database writes.

CI:

- The real-Frigate run also checks the cap against the latest frame and the config.

## 0.3.0

Added:

- `tokenTransport: 'cookie'` sends the token as Frigate's session cookie instead of `Authorization: Bearer`. Frigate
  refreshes only cookie tokens. A call near expiry gets a new token back and the client switches to it, so `token`
  always has the latest one. It needs a fetch that can set `Cookie`, such as Node, Deno or Bun.
- In cookie mode `Authorization` in `headers` is allowed together with `user`, `token` and `login()`, for a proxy
  that wants basic auth. A `Cookie` in `headers` is sent ahead of Frigate's, and `requestHeaders()` carries the
  token as `Cookie`.
- `TokenTransport` type.

Changed:

- In bearer mode, the `login()` error for an `Authorization` in `headers` now points to cookie mode.

## 0.2.0

Breaking:

- Node 18 is end of life and no longer tested. `engines` now says Node 20 or newer.
- `headers` is checked in the constructor, which throws a TypeError for a name that repeats (names are now
  case-insensitive), a value with a line break or a character outside Latin-1, a non-string value, or a name the
  client or fetch sets itself (`Host`, `Content-Type`, `Content-Length`, `X-CSRF-Token`, `Connection`,
  `Keep-Alive`, `Transfer-Encoding`, `Upgrade`, and `Authorization` when `token` or `user` is set). Before, some of
  these went out as two values joined together or failed later inside fetch.
- With `Authorization` in `headers` and no `user` or `token`, `login()` now throws instead of replacing the proxy's
  header with the Frigate token.
- `Severity` is now `'alert' | 'detection'` or any other string, so a severity from a newer Frigate fits the type.
  Values were always passed through as sent. An exhaustive `switch` needs a `default`, and a typo like
  `'alrt'` in `reviews({ severity })` no longer fails to compile. `max_severity` uses the same type.

Added:

- `proxy` option for Frigate's proxy auth headers: `secret` (sent as `X-Proxy-Secret`, for `proxy.auth_secret`) and
  optional user and role headers from `proxy.header_map`.
- `headers` also takes a Headers object or a list of `[name, value]` pairs. Values are trimmed, as fetch does.
- `requestHeaders()` returns the headers an authenticated request carries, for players and image loaders that fetch
  the URLs from `url`, `clipURL` and friends themselves.
- `isKnownSeverity` and `KNOWN_SEVERITIES`.

There is no `v0.1.0` tag in this repo. 0.1.0 was published to npm by hand before the tag based release workflow
was in use, and 0.1.1 was the first tagged release.

## 0.1.1

- `recordings` now always sends `after` and `before` (last hour by default). Frigate fixes its own defaults when the
  server starts, so without them newer segments were missing.
- Integration test against a real Frigate 0.18.4 container in CI.

## 0.1.0

First release. TypeScript port of frigate-client-go.

- Client for events, review items, recordings, media, stats, config and version.
- Login with user and password (on demand, shared across concurrent requests), or a JWT.
- Typed decoders for MQTT and websocket messages: events, reviews, tracked_object_update, triggers, available.
