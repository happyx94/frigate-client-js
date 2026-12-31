// Saves the MP4 of every alert from the last day to a folder, one file per alert. Files already
// there are skipped, so it can run from cron to keep a copy of alerts off the Frigate box.
//
//   FRIGATE_URL=http://frigate.local:5000 node save-alert-clips.mjs ./clips
//   FRIGATE_URL=... node save-alert-clips.mjs ./clips --hours 6 --camera front_door --mark-reviewed
//
// --camera can be given more than once. FRIGATE_USER and FRIGATE_PASSWORD log in on the
// authenticated port (8971); its certificate is self-signed unless you replaced it, so point
// NODE_EXTRA_CA_CERTS at it. --mark-reviewed marks each saved alert as reviewed for the user the
// script logs in as. Alerts still going, or over for less than 2 minutes (Frigate may not have
// written the last seconds yet), are left for the next run. Times in file names are UTC.
// Clips are cut from the camera's recordings for the alert's time span, so this works on Frigate
// 0.14 and later (the review clip route only arrived in 0.18). The span is widened to whole seconds,
// which every version accepts, and the clip starts at the keyframe at or before it, so clips can run
// a second or two long. When nothing was recorded, 0.17 and later answer 400, 0.14 answers 500 and 0.15 and
// 0.16 send an empty file; all three count as no recording. Anything else, 404 included, is a failure.
// Don't run two copies on the same folder at once.

import { createWriteStream } from 'node:fs';
import { access, mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { FrigateClient, FrigateError } from 'frigate-client';

const LIMIT = 1000;
const SETTLE_SECONDS = 120;

/**
 * @param {FrigateClient} frigate
 * @param {string} dir
 * @param {{ hours?: number, cameras?: string[], markReviewed?: boolean, now?: number }} [opts]
 */
export async function saveAlertClips(frigate, dir, opts = {}) {
  const now = opts.now ?? Date.now() / 1000;
  await mkdir(dir, { recursive: true });
  const alerts = await frigate.reviews({
    severity: 'alert',
    cameras: opts.cameras,
    after: now - (opts.hours ?? 24) * 3600,
    limit: LIMIT,
  });

  /**
   * @type {{ saved: string[], skipped: string[], noRecording: string[], failed: { id: string, error: string }[],
   *   truncated: boolean, markError?: string }}
   */
  const out = { saved: [], skipped: [], noRecording: [], failed: [], truncated: alerts.length >= LIMIT };
  for (const r of alerts) {
    if (r.end_time === null || r.end_time > now - SETTLE_SECONDS) continue;
    if (!(r.end_time > r.start_time)) {
      out.noRecording.push(r.id); // zero length, nothing to cut
      continue;
    }
    const file = join(dir, fileName(r));
    if (await exists(file)) {
      out.skipped.push(r.id);
      continue;
    }
    const part = `${file}.part`;
    try {
      // Whole seconds, widened outward. Frigate 0.14 only takes two whole times or two with a decimal
      // point, and whole ones work on every version.
      const res = await frigate.recordingClip(r.camera, Math.floor(r.start_time), Math.ceil(r.end_time));
      await pipeline(Readable.fromWeb(/** @type {any} */ (res.body)), createWriteStream(part));
      if ((await stat(part)).size === 0) {
        await rm(part, { force: true });
        out.noRecording.push(r.id); // Frigate 0.15 and 0.16 send an empty file when nothing was recorded
        continue;
      }
      await rename(part, file);
      out.saved.push(r.id);
    } catch (err) {
      await rm(part, { force: true });
      // No recording covers the alert (recording off, or already deleted): 400, or 500 on 0.14. No
      // version answers 404 for an empty range, so a 404 is a wrong URL or proxy and counts as failed.
      if (err instanceof FrigateError && (err.status === 400 || noClip500(err))) {
        out.noRecording.push(r.id);
        continue;
      }
      out.failed.push({ id: r.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (opts.markReviewed && out.saved.length) {
    try {
      await frigate.markReviewed(out.saved);
    } catch (err) {
      out.markError = err instanceof Error ? err.message : String(err);
    }
  }
  return out;
}

/** @param {FrigateError} err */
function noClip500(err) {
  return err.status === 500 && err.body.includes('Could not create clip');
}

// front_door_2026-12-30T08-15-02Z_1798618502.123-abc123.mp4: sorts by camera, then time.
/** @param {import('frigate-client').ReviewSegment} r */
function fileName(r) {
  const when = new Date(r.start_time * 1000).toISOString().replace(/\.\d+Z$/, 'Z').replaceAll(':', '-');
  const safe = (/** @type {string} */ s) => s.replace(/[^\w.-]/g, '_');
  return `${safe(r.camera)}_${when}_${safe(r.id)}.mp4`;
}

/** @param {string} p */
async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      hours: { type: 'string', default: '24' },
      camera: { type: 'string', multiple: true },
      'mark-reviewed': { type: 'boolean', default: false },
    },
  });
  const dir = positionals[0];
  const hours = Number(values.hours);
  if (!process.env.FRIGATE_URL || !dir || !(hours > 0)) {
    console.error('usage: FRIGATE_URL=... node save-alert-clips.mjs DIR [--hours 24] [--camera NAME] [--mark-reviewed]');
    process.exit(2);
  }
  const frigate = new FrigateClient(process.env.FRIGATE_URL, {
    user: process.env.FRIGATE_USER,
    password: process.env.FRIGATE_PASSWORD,
  });
  const res = await saveAlertClips(frigate, dir, {
    hours,
    cameras: values.camera,
    markReviewed: values['mark-reviewed'],
  });
  for (const f of res.failed) console.error(`${f.id}: ${f.error}`);
  if (res.truncated) console.error(`more than ${LIMIT} alerts, the oldest were not looked at; use a smaller --hours`);
  if (res.markError) console.error(`marking reviewed failed: ${res.markError}`);
  console.log(
    `saved ${res.saved.length}, already there ${res.skipped.length}, no recording ${res.noRecording.length}, failed ${res.failed.length}`,
  );
  if (res.failed.length || res.markError) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
