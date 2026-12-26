# Changelog

## 0.1.1

- `recordings` now always sends `after` and `before` (last hour by default). Frigate fixes its own defaults when the
  server starts, so without them newer segments were missing.
- Integration test against a real Frigate 0.18.4 container in CI.

## 0.1.0

First release. TypeScript port of frigate-client-go.

- Client for events, review items, recordings, media, stats, config and version.
- Login with user and password (on demand, shared across concurrent requests), or a JWT.
- Typed decoders for MQTT and websocket messages: events, reviews, tracked_object_update, triggers, available.
