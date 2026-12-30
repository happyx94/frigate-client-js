// Sends a push notification through ntfy (https://ntfy.sh) for each new Frigate alert, with the
// snapshot attached. It polls the REST API, so it needs no MQTT broker.
//
//   FRIGATE_URL=http://frigate.local:5000 NTFY_URL=https://ntfy.sh/my-cameras node alerts-to-ntfy.mjs
//
// Optional:
//   FRIGATE_USER, FRIGATE_PASSWORD  for the authenticated port (8971). Its certificate is self-signed
//                                   unless you replaced it; point NODE_EXTRA_CA_CERTS at it.
//   NTFY_TOKEN                      access token, if the ntfy topic needs one
//   FRIGATE_PUBLIC_URL              where tapping the notification goes, e.g. https://nvr.example.com
//   CAMERAS                         comma separated, default all
//   POLL_SECONDS                    default 15
//
// The ntfy server needs attachments turned on (ntfy.sh has them). If it refuses the upload, the
// notification goes out without the picture. Alerts that were already there at start are skipped.

import { pathToFileURL } from 'node:url';
import { FrigateClient, isNotFound } from 'frigate-client';

/**
 * Sends one notification for each alert not in `seen`, and adds it there. Alerts that started more
 * than `windowSeconds` ago are ignored and dropped from `seen`.
 *
 * @param {FrigateClient} frigate
 * @param {{ url: string, token?: string, fetch?: typeof fetch }} ntfy
 * @param {Map<string, number>} seen review item id -> start time
 * @param {{ cameras?: string[], publicURL?: string, windowSeconds?: number, now?: number }} [opts]
 * @returns {Promise<string[]>} the review item ids notified
 */
export async function notifyNewAlerts(frigate, ntfy, seen, opts = {}) {
  const now = opts.now ?? Date.now() / 1000;
  const after = now - (opts.windowSeconds ?? 3600);
  for (const [id, start] of seen) if (start < after) seen.delete(id);

  const alerts = await frigate.reviews({ severity: 'alert', cameras: opts.cameras, after, limit: 100 });
  const sent = [];
  // oldest first, so notifications arrive in order
  for (const r of alerts.reverse()) {
    if (seen.has(r.id) || r.start_time < after) continue;
    await send(frigate, ntfy, r, opts.publicURL);
    seen.set(r.id, r.start_time);
    sent.push(r.id);
  }
  return sent;
}

/**
 * @param {FrigateClient} frigate
 * @param {{ url: string, token?: string, fetch?: typeof fetch }} ntfy
 * @param {import('frigate-client').ReviewSegment} r
 * @param {string} [publicURL]
 */
async function send(frigate, ntfy, r, publicURL) {
  // sub labels are recognized faces or plates, when Frigate has them
  const what = [...r.data.sub_labels, ...r.data.objects, ...r.data.audio];
  const objects = what.length ? [...new Set(what)].join(', ') : 'Alert';
  const message = r.data.zones.length ? `Zones: ${r.data.zones.join(', ')}` : `Detected on ${r.camera}`;
  /** @type {Record<string, string>} */
  const headers = { Title: header(`${objects} on ${r.camera}`) };
  if (ntfy.token) headers.Authorization = `Bearer ${ntfy.token}`;
  // Frigate's own notifications open this page
  if (publicURL) headers.Click = `${publicURL.replace(/\/+$/, '')}/review?id=${encodeURIComponent(r.id)}`;

  /** @type {Uint8Array | undefined} */
  let jpg;
  const first = r.data.detections[0];
  if (first) {
    try {
      jpg = await frigate.eventSnapshot(first, { height: 480 });
    } catch (err) {
      // 404: this object has no snapshot. Anything else, send the text rather than hold up the alert.
      if (!isNotFound(err)) console.error(`snapshot for ${r.id}: ${err instanceof Error ? err.message : err}`);
    }
  }

  const f = ntfy.fetch ?? fetch;
  if (jpg) {
    const res = await f(ntfy.url, {
      method: 'PUT',
      headers: { ...headers, Filename: 'snapshot.jpg', Message: header(message) },
      body: jpg,
    });
    if (res.ok) return;
    // 4xx: attachments off or too big, send the text alone
    if (res.status < 400 || res.status >= 500) throw new Error(`ntfy: ${res.status} ${await res.text()}`);
  }
  const res = await f(ntfy.url, { method: 'POST', headers, body: message });
  if (!res.ok) throw new Error(`ntfy: ${res.status} ${await res.text()}`);
}

// Header values have to be ASCII. ntfy decodes RFC 2047, so non-ASCII text such as face names works.
/** @param {string} v */
function header(v) {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v).toString('base64')}?=`;
}

async function main() {
  const env = process.env;
  if (!env.FRIGATE_URL || !env.NTFY_URL) {
    console.error('set FRIGATE_URL and NTFY_URL');
    process.exit(2);
  }
  const frigate = new FrigateClient(env.FRIGATE_URL, { user: env.FRIGATE_USER, password: env.FRIGATE_PASSWORD });
  const ntfy = { url: env.NTFY_URL, token: env.NTFY_TOKEN };
  const cameras = env.CAMERAS ? env.CAMERAS.split(',').map((s) => s.trim()) : undefined;
  const seconds = Number(env.POLL_SECONDS || 15);
  if (!(seconds >= 1)) {
    console.error('POLL_SECONDS must be 1 or more');
    process.exit(2);
  }

  /** @type {Map<string, number> | undefined} */
  let seen;
  for (;;) {
    try {
      if (!seen) {
        // first round that reaches Frigate: remember what is there now, send nothing
        const now = new Map();
        for (const r of await frigate.reviews({ severity: 'alert', cameras, after: Date.now() / 1000 - 3600, limit: 100 })) {
          now.set(r.id, r.start_time);
        }
        seen = now;
        console.log(`watching ${cameras?.join(', ') ?? 'all cameras'}, ${seen.size} recent alerts skipped`);
      } else {
        for (const id of await notifyNewAlerts(frigate, ntfy, seen, { cameras, publicURL: env.FRIGATE_PUBLIC_URL })) {
          console.log('sent', id);
        }
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : err); // try again next round
    }
    await new Promise((r) => setTimeout(r, seconds * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
