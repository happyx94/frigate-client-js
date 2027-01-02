import { normalizeEvent, normalizeReview, toTimestamp } from './decode.js';
import type { BatchExportResult, Event, Export, ExportCase, ExportJob, Recording, RecordingGap, RecordingSummaryDay, ReviewCounts, ReviewSegment, ReviewSummary, ReviewSummaryDay, Severity, Stats, TimelineEntry } from './types.js';

/** How much a call reads into memory by default: 64 MiB. See `ClientOptions.maxResponseSize`. */
export const DEFAULT_MAX_RESPONSE_SIZE = 64 * 1024 * 1024;

/** The JWT cookie Frigate sets on login unless `auth.cookie_name` says otherwise. */
export const DEFAULT_COOKIE_NAME = 'frigate_token';

type G = typeof globalThis;
/** AbortSignal from your runtime (DOM or Node types), or `unknown` when neither is loaded. */
export type AbortSignalLike = G extends { AbortSignal: { prototype: infer S } } ? S : unknown;

/** Headers as the client reads them from a response. */
export interface HeadersLike {
  get(name: string): string | null;
  getSetCookie?(): string[];
}

/** The parts of a fetch Response the client uses. A real Response satisfies it. */
export interface ResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: HeadersLike;
  /** a ReadableStream in fetch runtimes */
  readonly body: unknown;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** What the client passes to `fetch`. */
export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignalLike;
  credentials?: 'include' | 'same-origin' | 'omit';
  /**
   * `"manual"` outside browsers: the client follows redirects itself, and only within Frigate's own origin. A
   * custom fetch should hand back the 3xx response as it came.
   */
  redirect?: 'manual' | 'follow';
}

/** Any fetch-compatible function: the global fetch, undici, node-fetch and so on. */
export type FetchLike = (input: string, init: FetchInit) => Promise<ResponseLike>;

export interface ClientOptions {
  /** Defaults to the global fetch. */
  fetch?: FetchLike;
  /**
   * A JWT from an earlier login, or one your proxy hands out. Sent the way `tokenTransport` says,
   * `Authorization: Bearer <token>` by default.
   */
  token?: string;
  /**
   * Logs in with these the first time Frigate answers 401, and again when the token expires. The
   * request is then retried once. Concurrent 401s share one login, since Frigate rate limits `/login`.
   */
  user?: string;
  password?: string;
  /** Set this if `auth.cookie_name` is changed in your Frigate config. */
  cookieName?: string;
  /**
   * How the token goes to Frigate. `"bearer"` (the default) sends `Authorization: Bearer <token>`,
   * which Frigate never refreshes. `"cookie"` sends it as Frigate's session cookie. Frigate then
   * sends back a new token when a call comes within `auth.refresh_time` of expiry, and the client
   * switches to it, so a saved token keeps working while it's used. It also leaves `Authorization`
   * free for a proxy in front of Frigate. Cookie mode needs a fetch that lets scripts set `Cookie`
   * and read `Set-Cookie`, such as Node, Deno or Bun. Browsers allow neither.
   */
  tokenTransport?: TokenTransport;
  /**
   * Frigate's proxy auth headers, sent on every request, the login included. Use it when the Frigate
   * config sets `proxy.auth_secret`, or to send the user and role headers from `proxy.header_map`.
   */
  proxy?: ProxyAuth;
  /**
   * Extra headers on every request, the login included, such as a service token for a proxy in front
   * of Frigate. A Headers object or a list of pairs also works. Names are case-insensitive and can't
   * repeat. They can't replace `Host`, `Content-Type`, `Content-Length`, `X-CSRF-Token` or the
   * connection headers, nor `Authorization` when `token` or `user` is set in bearer mode, since the
   * client sends those itself. In bearer mode an `Authorization` here also means `login()` can't be
   * used; switch `tokenTransport` to `"cookie"` for that. In cookie mode a `Cookie` here, such as a
   * proxy's session cookie, is sent ahead of Frigate's, and can't carry Frigate's cookie itself.
   */
  headers?: Record<string, string>;
  /**
   * Passed to fetch. In a browser on the Frigate origin, use `"include"` or `"same-origin"` so the
   * login cookie is used, since browsers do not let scripts read it.
   */
  credentials?: 'include' | 'same-origin' | 'omit';
  /**
   * The most a call reads into memory, in bytes: JSON answers, snapshots, thumbnails, the latest frame
   * and the version. A bigger body throws a `TooLargeError` instead of filling memory, for example
   * when the base URL points at the wrong server. Checked against `Content-Length` first, then while
   * reading. Defaults to `DEFAULT_MAX_RESPONSE_SIZE` (64 MiB); `null` or `Infinity` turns the cap off.
   * Clips and `request()` hand back the response, so the cap doesn't apply to them.
   */
  maxResponseSize?: number | null;
}

/** How the client sends its token. See `ClientOptions.tokenTransport`. */
export type TokenTransport = 'bearer' | 'cookie';

/** One header, named as in the Frigate config. */
export interface HeaderPair {
  name: string;
  value: string;
}

/**
 * Frigate's proxy auth headers (the `proxy:` section of its config).
 *
 * Frigate trusts the user and role headers as sent, so only send them where nothing else can reach
 * Frigate, and keep the secret set.
 */
export interface ProxyAuth {
  /** Sent as `X-Proxy-Secret`. Has to match `proxy.auth_secret`. */
  secret?: string;
  /** The user header, named as in `proxy.header_map.user`. */
  user?: HeaderPair;
  /** The role header, named as in `proxy.header_map.role`. Several roles go in one value, split by `proxy.separator`. */
  role?: HeaderPair;
}

/** Per call options. */
export interface CallOptions {
  signal?: AbortSignalLike;
}

/** A query string value. Arrays are joined with commas, which is what Frigate expects, so names can't contain commas. */
export type QueryValue = string | number | boolean | Date | readonly string[] | null | undefined;
export type Query = Record<string, QueryValue>;

/** A time filter: a Date, or Unix seconds as Frigate uses them. */
export type TimeInput = Date | number;

/** Thrown for any non-2xx response, and for write calls Frigate answers with `success: false`. */
export class FrigateError extends Error {
  readonly status: number;
  /** First 64 KiB of the response body. */
  readonly body: string;
  constructor(status: number, message: string, body = '') {
    super(message);
    this.name = 'FrigateError';
    this.status = status;
    this.body = body;
  }
}

/** Thrown when a response body is bigger than `ClientOptions.maxResponseSize`. */
export class TooLargeError extends Error {
  /** Method and path of the call, such as `"GET /config"`. */
  readonly context: string;
  /** The cap that was hit, in bytes. */
  readonly limit: number;
  constructor(context: string, limit: number) {
    super(`frigate: ${context}: response is larger than ${limit} bytes`);
    this.name = 'TooLargeError';
    this.context = context;
    this.limit = limit;
  }
}

/** Whether err is a FrigateError with status 404. */
export function isNotFound(err: unknown): boolean {
  return err instanceof FrigateError && err.status === 404;
}

export interface EventsQuery {
  cameras?: readonly string[];
  labels?: readonly string[];
  subLabels?: readonly string[];
  zones?: readonly string[];
  /** started after */
  after?: TimeInput;
  /** started before */
  before?: TimeInput;
  /** Frigate's default is 100 */
  limit?: number;
  offset?: number;
  hasClip?: boolean;
  hasSnapshot?: boolean;
  inProgress?: boolean;
  /**
   * retained events only
   * @deprecated Removed in Frigate 0.19, along with `retainEvent`. Older servers still take it.
   */
  favorites?: boolean;
  minScore?: number;
  maxScore?: number;
  /** For example `"date_desc"`, `"date_asc"`, `"score_desc"`. */
  sort?: string;
}

/** Frigate returns the last 24 hours when after and before are both left out. */
export interface ReviewsQuery {
  cameras?: readonly string[];
  labels?: readonly string[];
  zones?: readonly string[];
  severity?: Severity;
  reviewed?: boolean;
  after?: TimeInput;
  before?: TimeInput;
  limit?: number;
}

/** Filters for `reviewSummary`. */
export interface ReviewSummaryQuery {
  cameras?: readonly string[];
  /** Audio labels count only in `last24Hours`. */
  labels?: readonly string[];
  /** Frigate applies this to `last24Hours` only, not to the per-day counts. */
  zones?: readonly string[];
  /** IANA name such as `Europe/Berlin` for the day boundaries. Left out means UTC. */
  timezone?: string;
}

/** Filters for `timeline`. */
export interface TimelineQuery {
  /** One camera. Left out means all cameras. An unknown camera gives an empty list. */
  camera?: string;
  /** Tracked object or manual event IDs. */
  sourceIds?: readonly string[];
  /** Frigate's default is 100. Frigate sorts oldest first before applying it. */
  limit?: number;
}

/** `before` defaults to now and `after` to one hour before `before`. Both are always sent. */
export interface RecordingsQuery {
  after?: TimeInput;
  before?: TimeInput;
}

/** Bounds default as in `RecordingsQuery`. */
export interface RecordingGapsQuery extends RecordingsQuery {
  /** cameras to check; empty or left out means all of them */
  cameras?: readonly string[];
  /**
   * Step size in seconds that Frigate checks the range in. Rounded down to whole seconds with a
   * minimum of 1. Left out, zero or less uses Frigate's default of 30.
   */
  scale?: number;
}

/** Options for `startExport`. */
export interface ExportOptions {
  /** friendly name shown in Frigate's UI; Frigate picks one when left out */
  name?: string;
  /** export the low resolution preview footage instead of the recordings */
  preview?: boolean;
  /**
   * Speed the export up 25 times. On Frigate 0.18 this uses the custom export endpoint with
   * Frigate's default timelapse settings; older servers get the `timelapse_25x` playback option.
   */
  timelapse?: boolean;
  /**
   * Put the export in an existing export case. Frigate allows this for admins only. Needs Frigate
   * 0.18; older servers would drop it, so `startExport` throws an UnsupportedError there instead.
   */
  caseId?: string;
  /**
   * The recorded stream to export. Left out of the request when not set. Needs Frigate 0.19; older
   * servers ignore it and export the main recordings. Timelapse exports on 0.18 and later go to the
   * custom export endpoint, which has no stream choice, so it is not sent there.
   */
  stream?: ExportStream;
}

/**
 * The recorded stream an export is cut from. Frigate 0.19 can record a camera's sub stream too,
 * usually kept longer, so a clip can still be exported after the main recordings expired. `auto`
 * (Frigate's default) uses main where it still exists and sub where it doesn't; `main` and `sub`
 * use that stream only.
 */
export type ExportStream = 'auto' | 'main' | 'sub';

/** The `caseId` for `findExports` that matches exports in no case. */
export const EXPORTS_UNASSIGNED = 'unassigned';

/** Filters for `findExports`. Fields left out match everything. */
export interface ExportsQuery {
  /** exports in this case, or in none with `EXPORTS_UNASSIGNED` */
  caseId?: string;
  cameras?: readonly string[];
  /** exported range starts at or after this */
  after?: TimeInput;
  /** exported range starts at or before this */
  before?: TimeInput;
}

/** What `updateExportCase` changes. Fields left out stay as they are. */
export interface ExportCaseUpdate {
  name?: string;
  description?: string;
}

/** The most items Frigate takes in one `startExports` call. */
export const MAX_BATCH_EXPORTS = 50;

/** One export in a `startExports` call. */
export interface BatchExportItem {
  camera: string;
  start: TimeInput;
  end: TimeInput;
  /** friendly name; Frigate picks one when left out */
  name?: string;
  /** any string of yours, up to 128 characters, sent back in the item's result */
  clientItemId?: string;
}

/** Which case a `startExports` batch goes into. With neither set the exports are in no case. */
export interface BatchExportOptions {
  /** an existing case; Frigate allows this for admins only */
  caseId?: string;
  /**
   * Make a new case for the batch, when `caseId` is not set. Any user who can see the cameras can do
   * this. Frigate drops the new case again if no export could be queued.
   */
  newCaseName?: string;
  newCaseDescription?: string;
  /**
   * The recorded stream for every item in the batch. Left out of the request when not set. Needs
   * Frigate 0.19; 0.18 ignores it and exports the main recordings.
   */
  stream?: ExportStream;
}

/**
 * Thrown by calls that need a newer Frigate than the server has, such as export cases on a server
 * before 0.18. `cause` is the server's answer, when there was one.
 */
export class UnsupportedError extends Error {
  /** what needs the newer server, such as `"export cases"` */
  readonly feature: string;
  /** the first Frigate version that has it, such as `"0.18"` */
  readonly since: string;
  /** `since` defaults to `"0.18"`, the version most of these calls need. */
  constructor(feature: string, cause?: unknown, since = '0.18') {
    super(`frigate: ${feature} need Frigate ${since} or newer`, cause === undefined ? undefined : { cause });
    this.name = 'UnsupportedError';
    this.feature = feature;
    this.since = since;
  }
}

/** Options for `waitForExport`. */
export interface WaitOptions extends CallOptions {
  /** time between polls in milliseconds, 1000 by default */
  intervalMs?: number;
  /** give up after this many milliseconds; no limit by default */
  timeoutMs?: number;
}

/** Thrown by `waitForExport` when Frigate 0.18 reports the export job as failed or cancelled. */
export class ExportFailedError extends Error {
  readonly id: string;
  readonly status: string;
  /** Frigate's error message, when it gave one */
  readonly serverMessage?: string;
  constructor(id: string, status: string, message?: string | null) {
    super(`frigate: export ${id} ${status}${message ? `: ${message}` : ''}`);
    this.name = 'ExportFailedError';
    this.id = id;
    this.status = status;
    if (message) this.serverMessage = message;
  }
}

/** Thrown by `waitForExport` when `timeoutMs` runs out. */
export class ExportTimeoutError extends Error {
  readonly id: string;
  constructor(id: string, timeoutMs: number) {
    super(`frigate: export ${id} was not done after ${timeoutMs} ms`);
    this.name = 'ExportTimeoutError';
    this.id = id;
  }
}

export interface SnapshotOptions {
  /** draw the object box */
  boundingBox?: boolean;
  /** draw the timestamp */
  timestamp?: boolean;
  /** crop to the object (event snapshots only) */
  crop?: boolean;
  /** resize to this height in pixels */
  height?: number;
  /** JPEG quality, 1 to 100 */
  quality?: number;
}

export interface CreateEventOptions {
  subLabel?: string;
  score?: number;
  /** Seconds. Frigate's default is 30. */
  duration?: number;
  /** Keep the event going until `endEvent`. Overrides duration. */
  open?: boolean;
  /** Seconds of video before now to include. Defaults to the camera's setting. */
  preCapture?: number;
  /** Create the event without keeping a recording for it. */
  skipRecording?: boolean;
}

const enc = (s: string): string => encodeURIComponent(s);

function ts(t: TimeInput): string {
  const n = typeof t === 'number' ? t : toTimestamp(t);
  if (n === null || !Number.isFinite(n)) throw new TypeError('frigate: invalid time');
  return String(n);
}

// A start and end for a /start/{start}/end/{end} path. Frigate 0.14 routes those only when both are
// whole or both have a decimal point; a whole start with a fractional end matched neither and got a
// 404. So when they differ, the whole one gets a ".0".
function pathTimes(s: string, e: string): [string, string] {
  const sd = s.includes('.');
  if (sd === e.includes('.')) return [s, e];
  return sd ? [s, `${e}.0`] : [`${s}.0`, e];
}

// Unix seconds of 10000-01-01T00:00:00Z.
const YEAR_10000 = 253402300800;

// A time after the Unix epoch and before the year 10000, as the gap and export calls need.
function inRange(n: number): boolean {
  return Number.isFinite(n) && n > 0 && n < YEAR_10000;
}

// Frigate's own 404 for a route it doesn't have, as opposed to one of its JSON answers.
/** A 404 that Frigate sent with its own message, as opposed to the framework's bare one for a missing route. */
function isFrigateNotFound(err: unknown): boolean {
  if (!(err instanceof FrigateError) || err.status !== 404) return false;
  try {
    const j = JSON.parse(err.body) as { message?: unknown };
    return typeof j.message === 'string' && j.message !== '' && j.message !== 'Not Found';
  } catch {
    return false;
  }
}

type ControllerLike = { readonly signal: SignalLike; abort(reason?: unknown): void };
const Controller = (globalThis as unknown as { AbortController?: new () => ControllerLike }).AbortController;

function isMissingRoute(err: unknown): boolean {
  if (!(err instanceof FrigateError) || err.status !== 404) return false;
  try {
    const j = JSON.parse(err.body) as { detail?: unknown; message?: unknown };
    return j.detail === 'Not Found' && j.message === undefined;
  } catch {
    return false;
  }
}

// An older server's answer for a missing 0.18 route: FastAPI's bare 404, or a 405 where the new path
// collides with GET /exports/{id}.
function orUnsupported(feature: string, err: unknown, since = '0.18'): unknown {
  if (isMissingRoute(err) || (err instanceof FrigateError && err.status === 405)) return new UnsupportedError(feature, err, since);
  return err;
}

// Frigate before 0.16 sends GET /recognized_license_plates to the camera stream route, which answers
// 404 "Camera not found".
function isCameraNotFound(err: unknown): boolean {
  if (!(err instanceof FrigateError) || err.status !== 404) return false;
  try {
    return (JSON.parse(err.body) as { message?: unknown }).message === 'Camera not found';
  } catch {
    return false;
  }
}

// Checks the IDs and drops repeats, keeping the order. Frigate compares how many exports it found
// with how many IDs it got, so a repeated ID would read as a missing one.
function uniqueIDs(fn: string, ids: readonly string[]): string[] {
  if (!Array.isArray(ids) || ids.length === 0) throw new TypeError(`frigate: ${fn} needs at least one ID`);
  if (ids.some((id) => typeof id !== 'string' || !id)) throw new TypeError(`frigate: ${fn} got an empty ID`);
  return [...new Set(ids)];
}

// Like path.Clean for an absolute path: drops empty and "." parts and resolves "..".
function cleanPath(p: string): string {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

const casePath = (id: string): string => `/cases/${enc(id)}`;

// Fills in case_id from export_case_id, or from export_case, which is an ID in lists and the whole
// case object for a single export.
function normalizeExport(raw: unknown): Export {
  const e = (raw && typeof raw === 'object' ? raw : {}) as Export;
  let id: unknown = e.export_case_id;
  if (typeof id !== 'string' || !id) {
    const c: unknown = e.export_case;
    id = typeof c === 'string' ? c : c && typeof c === 'object' ? (c as { id?: unknown }).id : undefined;
  }
  e.case_id = typeof id === 'string' && id ? id : null;
  return e;
}

// The path nginx serves an export's thumbnail under, from its path on the Frigate host.
function exportThumbPath(e: Pick<Export, 'thumb_path'>): string | undefined {
  const raw = typeof e.thumb_path === 'string' ? e.thumb_path : '';
  if (!raw) return undefined;
  const media = '/media/frigate/';
  if (raw.startsWith(media)) {
    const rest = cleanPath(raw.slice(media.length - 1));
    if (rest.startsWith('/clips/')) return rest.split('/').map(enc).join('/');
  }
  const base = raw.replace(/\/+$/, '').split('/').pop() ?? '';
  if (!base || base === '.' || base === '..') return undefined;
  return '/clips/export/' + enc(base);
}

// "0.15.2-abc" older than major.minor? False when it doesn't parse.
function versionBefore(v: string, major: number, minor: number): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec(v.trim());
  if (!m) return false;
  const ma = Number(m[1]);
  const mi = Number(m[2]);
  return ma < major || (ma === major && mi < minor);
}

// Timers without DOM or Node types.
const timers = globalThis as unknown as {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
};

// setTimeout fires at once for anything over 2^31-1 ms (about 24.8 days), Infinity included.
const MAX_TIMER_MS = 2 ** 31 - 1;

function sleep(ms: number, signal: AbortSignalLike | undefined): Promise<void> {
  let timer: unknown;
  const p = new Promise<void>((resolve) => {
    timer = timers.setTimeout(resolve, Math.min(ms, MAX_TIMER_MS));
  });
  return raceSignal(p, signal).finally(() => timers.clearTimeout(timer));
}

// Both bounds are always sent: Frigate's own defaults are fixed when the server starts, so it would
// leave out anything newer.
function recordingWindow(q: RecordingsQuery): Query {
  const before = q.before === undefined ? Date.now() / 1000 : Number(ts(q.before));
  const after = q.after === undefined ? before - 3600 : Number(ts(q.after));
  return { after: String(after), before: String(before) };
}

function recordingCameras(cameras: readonly string[] | undefined): string {
  return cameras && cameras.length ? cameras.join(',') : 'all';
}

function snapshotQuery(o: SnapshotOptions | undefined, crop: boolean): Query {
  if (!o) return {};
  return {
    bbox: o.boundingBox ? 1 : undefined,
    timestamp: o.timestamp ? 1 : undefined,
    crop: crop && o.crop ? 1 : undefined,
    height: o.height && o.height > 0 ? Math.round(o.height) : undefined,
    quality: o.quality && o.quality > 0 ? Math.round(o.quality) : undefined,
  };
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function count(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

// Frigate sends null sums when nothing matched.
function reviewCounts(v: unknown): ReviewCounts {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return {
    ...o,
    reviewed_alert: count(o.reviewed_alert),
    reviewed_detection: count(o.reviewed_detection),
    total_alert: count(o.total_alert),
    total_detection: count(o.total_detection),
  };
}

function encodeQuery(q: Query | undefined): string {
  if (!q) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null) continue;
    let s: string;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      s = v.join(',');
    } else if (v instanceof Date) s = ts(v);
    else if (typeof v === 'boolean') s = v ? '1' : '0';
    else s = String(v);
    parts.push(`${enc(k)}=${enc(s)}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
// Headers the client or fetch itself controls.
const ALWAYS_RESERVED = new Set([
  'host',
  'content-type',
  'content-length',
  'x-csrf-token',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);

function headerPairs(extra: unknown): [string, unknown][] {
  if (extra === undefined || extra === null) return [];
  if (typeof extra !== 'object') throw new TypeError('frigate: headers must be an object of name: value pairs');
  const it = (extra as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  if (typeof it === 'function') {
    // A Headers object or an array of [name, value] pairs.
    const out: [string, unknown][] = [];
    for (const pair of extra as Iterable<unknown>) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
        throw new TypeError('frigate: headers given as a list need [name, value] pairs');
      }
      out.push([pair[0], pair[1]]);
    }
    return out;
  }
  return Object.entries(extra as Record<string, unknown>);
}

// Proxy headers first, then the extra ones, all lowercase and trimmed the way fetch trims them.
// Errors name the header but never repeat its value, which may be a secret.
function buildHeaders(
  proxy: ProxyAuth | undefined,
  extra: unknown,
  ownAuth: boolean,
  cookieMode: boolean,
  cookieName: string,
): Record<string, string> {
  const pairs: [string, unknown, boolean][] = [];
  if (proxy) {
    if (proxy.secret !== undefined) pairs.push(['X-Proxy-Secret', proxy.secret, true]);
    for (const [what, h] of [['user', proxy.user], ['role', proxy.role]] as const) {
      if (h === undefined) continue;
      if (!h || typeof h.name !== 'string' || typeof h.value !== 'string') {
        throw new TypeError(`frigate: proxy ${what} header needs a name and a value`);
      }
      pairs.push([h.name, h.value, true]);
    }
  }
  for (const [k, v] of headerPairs(extra)) pairs.push([k, v, false]);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, raw, fromProxy] of pairs) {
    if (!HEADER_NAME.test(name)) throw new TypeError(`frigate: ${JSON.stringify(name)} is not a valid header name`);
    const key = name.toLowerCase();
    if (typeof raw !== 'string') throw new TypeError(`frigate: header ${name} needs a string value`);
    const value = raw.trim();
    // fetch only takes Latin-1 header values without line breaks or NUL.
    if (/[\r\n\0]|[^\x00-\xff]/.test(value)) {
      throw new TypeError(`frigate: header ${name} has a line break or a character outside Latin-1`);
    }
    if (fromProxy && value === '') throw new TypeError(`frigate: proxy header ${name} is empty`);
    if (ALWAYS_RESERVED.has(key) || (ownAuth && !cookieMode && key === 'authorization')) {
      throw new TypeError(`frigate: header ${name} is set by the client and can't be replaced`);
    }
    if (cookieMode && key === 'authorization' && /^bearer\s/i.test(value)) {
      // Frigate reads a Bearer header before the cookie, so the cookie would never be used.
      throw new TypeError(`frigate: header ${name} carries a Bearer token, which Frigate would use instead of the cookie`);
    }
    if (cookieMode && key === 'cookie' && cookieNames(value).includes(cookieName)) {
      throw new TypeError(`frigate: header ${name} already has ${cookieName}, which the client sends itself`);
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) throw new TypeError(`frigate: header ${name} is given twice`);
    out[key] = value;
  }
  return out;
}

function cookieNames(header: string): string[] {
  return header
    .split(';')
    .map((p) => (p.split('=', 1)[0] ?? '').trim())
    .filter(Boolean);
}

// RFC 6265 token (cookie name) and cookie-octet (value) rules.
const COOKIE_NAME = HEADER_NAME;
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;
// A JWT is three base64url parts.
const looksLikeJWT = (v: string): boolean => /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(v);

// The parts of a ReadableStream the cap needs, so the package builds without DOM or Node types.
interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<void>;
}
interface ByteStream {
  getReader(): ByteReader;
  cancel?(reason?: unknown): Promise<void>;
}
const isByteStream = (b: unknown): b is ByteStream =>
  typeof b === 'object' && b !== null && typeof (b as { getReader?: unknown }).getReader === 'function';

type Decoder = new () => { decode(b: Uint8Array): string };
const utf8 = (b: Uint8Array): string =>
  new (globalThis as unknown as { TextDecoder: Decoder }).TextDecoder().decode(b);

/** The UTF-8 size of a string, in bytes. */
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * Reads a 2xx body into memory, stopping once it passes limit. A response without a stream body
 * (some custom fetch functions) is read whole with `arrayBuffer()` or `text()` and checked after.
 */
async function readCapped(res: ResponseLike, limit: number, context: string, as: 'bytes'): Promise<Uint8Array>;
async function readCapped(res: ResponseLike, limit: number, context: string, as: 'text'): Promise<string>;
async function readCapped(res: ResponseLike, limit: number, context: string, as: 'bytes' | 'text'): Promise<Uint8Array | string> {
  const body = res.body;
  if (limit !== Infinity) {
    const cl = res.headers.get('content-length')?.trim();
    if (cl && /^\d+$/.test(cl) && Number(cl) > limit) {
      if (isByteStream(body)) await body.cancel?.().catch(() => {});
      else (body as { destroy?: () => void } | null | undefined)?.destroy?.();
      throw new TooLargeError(context, limit);
    }
  }
  if (limit === Infinity) return as === 'text' ? res.text() : new Uint8Array(await res.arrayBuffer());
  if (!isByteStream(body)) {
    const v = as === 'text' ? await res.text() : new Uint8Array(await res.arrayBuffer());
    if ((typeof v === 'string' ? utf8Length(v) : v.byteLength) > limit) throw new TooLargeError(context, limit);
    return v;
  }
  const bytes = await readStream(body, limit, context);
  return as === 'text' ? utf8(bytes) : bytes;
}

async function readStream(body: ByteStream, limit: number, context: string): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    n += value.byteLength;
    if (n > limit) {
      await reader.cancel().catch(() => {});
      throw new TooLargeError(context, limit);
    }
    chunks.push(value);
  }
  const only = chunks.length === 1 ? chunks[0] : undefined;
  if (only && only.byteOffset === 0 && only.byteLength === only.buffer.byteLength) return only;
  const out = new Uint8Array(n);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

// The package builds without DOM or Node types; every runtime it supports has URL.
interface ParsedURL {
  readonly origin: string;
  readonly protocol: string;
  readonly host: string;
  readonly hostname: string;
  readonly username: string;
  readonly password: string;
  hash: string;
  readonly href: string;
}
const URLCtor = (globalThis as unknown as { URL: new (url: string, base?: string) => ParsedURL }).URL;

// In a browser the script can't see a redirect response (redirect: "manual" gives an opaque one), so there the
// browser follows redirects itself, as before.
function inBrowser(): boolean {
  const g = globalThis as unknown as { document?: unknown; importScripts?: unknown; navigator?: { userAgent?: unknown } };
  // jsdom and happy-dom put a document on Node's global while Node's fetch still does the work.
  const ua = typeof g.navigator?.userAgent === 'string' ? g.navigator.userAgent : '';
  if (/jsdom|happydom|happy-dom/i.test(ua)) return false;
  return typeof g.document === 'object' || typeof g.importScripts === 'function';
}

async function discard(res: ResponseLike): Promise<void> {
  const b = res.body as { cancel?: () => Promise<void>; destroy?: () => void } | null | undefined;
  try {
    if (typeof b?.cancel === 'function') await b.cancel();
    else b?.destroy?.();
  } catch {
    // nothing to do
  }
}

async function readLimited(res: ResponseLike): Promise<string> {
  try {
    const t = await res.text();
    return t.length > 65536 ? t.slice(0, 65536) : t;
  } catch {
    return '';
  }
}

function errorMessage(status: number, body: string): string {
  let msg = '';
  try {
    const j: unknown = JSON.parse(body);
    if (typeof j === 'string') msg = j;
    else if (j && typeof j === 'object') {
      const o = j as Record<string, unknown>;
      if (typeof o.message === 'string' && o.message) msg = o.message;
      else if (typeof o.detail === 'string') msg = o.detail;
      else if (o.detail !== undefined) msg = JSON.stringify(o.detail);
    }
  } catch {
    // HTML error pages from proxies say nothing useful; keep plain text.
    msg = /^\s*</.test(body) ? '' : body.trim();
  }
  if (msg.length > 200) msg = msg.slice(0, 200) + '...';
  return msg ? `frigate: ${status}: ${msg}` : `frigate: ${status}`;
}

function splitSetCookie(h: HeadersLike): string[] {
  if (typeof h.getSetCookie === 'function') {
    const list = h.getSetCookie();
    if (list.length) return list;
  }
  const joined = h.get('set-cookie');
  if (!joined) return [];
  // Combined header: split on commas that start a new name=value pair, not the ones in Expires.
  return joined.split(/,(?=\s*[^;,=\s]+=)/);
}

function cookieValue(cookies: string[], name: string): string | undefined {
  for (const c of cookies) {
    const first = c.split(';', 1)[0] ?? '';
    const i = first.indexOf('=');
    if (i < 0) continue;
    if (first.slice(0, i).trim() === name) {
      const v = first.slice(i + 1).trim();
      if (v) return v;
    }
  }
  return undefined;
}

interface SignalLike {
  readonly aborted: boolean;
  readonly reason?: unknown;
  addEventListener(type: 'abort', fn: () => void, opts?: { once?: boolean }): void;
  removeEventListener(type: 'abort', fn: () => void): void;
}

function raceSignal<T>(p: Promise<T>, signal: AbortSignalLike | undefined): Promise<T> {
  const s = signal as SignalLike | undefined;
  if (!s || typeof s.addEventListener !== 'function') return p;
  const abortError = (): unknown => s.reason ?? new Error('This operation was aborted');
  if (s.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());
    s.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        s.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        s.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Client for one Frigate instance. */
export class FrigateClient {
  /** The API root, ending in `/api`. */
  readonly baseURL: string;
  readonly #fetch: FetchLike;
  readonly #user: string | undefined;
  readonly #password: string | undefined;
  readonly #cookieName: string;
  readonly #cookieMode: boolean;
  readonly #headers: Record<string, string>;
  readonly #credentials: FetchInit['credentials'];
  readonly #maxBody: number;
  readonly #browser = inBrowser();
  #token: string | undefined;
  #login: Promise<void> | undefined;

  /**
   * @param baseURL Frigate's address, such as `http://frigate:5000` or `https://frigate.example.com:8971`.
   *   A trailing `/api` is optional.
   */
  constructor(baseURL: string, options: ClientOptions = {}) {
    // Errors here never repeat the URL, since it may hold a password or token.
    const m = /^(https?:\/\/[^/?#]+)([^?#]*)/i.exec(baseURL.trim());
    if (!m || !m[1]) throw new TypeError('frigate: base URL needs http:// or https:// and a host');
    if (/^https?:\/\/(?:[^@/]*@)?(?::\d*)?$/i.test(m[1])) throw new TypeError('frigate: base URL has no host');
    if (m[1].includes('@')) throw new TypeError('frigate: put credentials in options.user and options.password, not in the URL');
    let path = (m[2] ?? '').replace(/\/+$/, '');
    if (!path.endsWith('/api')) path += '/api';
    this.baseURL = m[1] + path;
    const f = options.fetch ?? (globalThis as unknown as { fetch?: FetchLike }).fetch;
    if (typeof f !== 'function') throw new TypeError('frigate: no fetch available, pass options.fetch');
    this.#fetch = options.fetch ?? ((input, init) => f(input, init));
    this.#token = options.token || undefined;
    this.#user = options.user || undefined;
    this.#password = options.password;
    this.#cookieName = options.cookieName || DEFAULT_COOKIE_NAME;
    const transport = options.tokenTransport ?? 'bearer';
    if (transport !== 'bearer' && transport !== 'cookie') {
      throw new TypeError('frigate: tokenTransport must be "bearer" or "cookie"');
    }
    this.#cookieMode = transport === 'cookie';
    if (this.#cookieMode && (options.credentials === 'include' || options.credentials === 'same-origin')) {
      // That's the browser setup, where a script's Cookie header is dropped without a word.
      throw new TypeError('frigate: tokenTransport "cookie" is for runtimes that can set Cookie; in a browser leave it at "bearer" and let credentials carry the session');
    }
    if (this.#cookieMode) {
      if (!COOKIE_NAME.test(this.#cookieName)) throw new TypeError('frigate: cookieName has characters a Cookie header can\'t carry');
      if (this.#token !== undefined && !COOKIE_VALUE.test(this.#token)) {
        throw new TypeError('frigate: token has characters a Cookie header can\'t carry');
      }
    }
    this.#headers = buildHeaders(
      options.proxy,
      options.headers,
      Boolean(this.#token || this.#user),
      this.#cookieMode,
      this.#cookieName,
    );
    this.#credentials = options.credentials;
    const max = options.maxResponseSize === undefined ? DEFAULT_MAX_RESPONSE_SIZE : options.maxResponseSize;
    if (max !== null && max !== Infinity && !(Number.isSafeInteger(max) && max > 0)) {
      throw new TypeError('frigate: maxResponseSize must be a positive whole number of bytes, Infinity or null');
    }
    this.#maxBody = max ?? Infinity;
  }

  /** The current JWT, if any. */
  get token(): string | undefined {
    return this.#token;
  }

  /**
   * The headers an authenticated GET would carry right now: proxy and extra headers plus the token,
   * as `Authorization` or, in cookie mode, `Cookie`. For players and image loaders that fetch the
   * URLs from `url`, `clipURL` and friends themselves. The token in them is a copy, and a refresh the
   * player gets back doesn't reach the client, so take fresh headers after `token` changes.
   */
  requestHeaders(): Record<string, string> {
    return this.#baseHeaders(false, true, false);
  }

  /**
   * The absolute URL for an API path such as `/events/<id>/snapshot.jpg`, for links in
   * notifications. The path is used as given, so escape IDs yourself (the helper methods do).
   */
  url(path: string, query?: Query): string {
    return this.baseURL + (path.startsWith('/') ? path : '/' + path) + encodeQuery(query);
  }

  /**
   * Logs in and keeps the JWT for later requests. Returns the token so you can store it and pass it
   * as `token` next time. In a browser the cookie is not readable, so this returns undefined and
   * the browser keeps the session (set `credentials`).
   */
  async login(user: string, password: string, opts: CallOptions = {}): Promise<string | undefined> {
    if (!this.#cookieMode && !this.#user && !this.#token && 'authorization' in this.#headers) {
      // The token would replace the proxy's own Authorization on every later request.
      throw new TypeError('frigate: headers set Authorization, so a bearer token has nowhere to go; use tokenTransport: "cookie"');
    }
    const res = await this.#fetchFollow(this.url('/login'), {
      method: 'POST',
      headers: this.#baseHeaders(true, false),
      body: JSON.stringify({ user, password }),
      signal: opts.signal,
      credentials: this.#credentials,
    });
    if (!res.ok) {
      const body = await readLimited(res);
      throw new FrigateError(res.status, errorMessage(res.status, body), body);
    }
    await readLimited(res);
    const cookies = splitSetCookie(res.headers);
    let token = cookieValue(cookies, this.#cookieName);
    if (!token && !this.#cookieMode) {
      // Named cookie missing (auth.cookie_name changed?). Accept a JWT only if it is the only one,
      // so a proxy's cookie is never sent to Frigate by mistake.
      const jwts = cookies
        .map((c) => (c.split(';', 1)[0] ?? '').split('=').slice(1).join('=').trim())
        .filter((v) => v.split('.').length === 3);
      if (jwts.length === 1) token = jwts[0];
    }
    if (!token) {
      if (this.#credentials === 'include' || this.#credentials === 'same-origin') return undefined;
      throw new FrigateError(res.status, `frigate: login succeeded but no ${this.#cookieName} cookie came back; set cookieName if auth.cookie_name is changed`);
    }
    if (this.#cookieMode && !COOKIE_VALUE.test(token)) {
      throw new FrigateError(res.status, 'frigate: login returned a token a Cookie header can\'t carry');
    }
    this.#token = token;
    return token;
  }

  #baseHeaders(json: boolean, auth: boolean, write = json): Record<string, string> {
    const h: Record<string, string> = { ...this.#headers };
    if (json) h['content-type'] = 'application/json';
    // Frigate refuses writes that carry an Origin header (any browser) without this one.
    if (write) h['x-csrf-token'] = '1';
    if (auth && this.#token) {
      if (this.#cookieMode) {
        const own = `${this.#cookieName}=${this.#token}`;
        h['cookie'] = h['cookie'] ? `${h['cookie']}; ${own}` : own;
      } else {
        h['authorization'] = `Bearer ${this.#token}`;
      }
    }
    return h;
  }

  // In cookie mode Frigate answers a call near the token's expiry with a new one. Take it only from
  // the named cookie, and only while the token sent is still the current one, so an older refresh
  // never replaces a newer login.
  #adoptRefreshed(res: ResponseLike, sent: string | undefined): void {
    if (!this.#cookieMode || !sent || this.#token !== sent) return;
    const fresh = cookieValue(splitSetCookie(res.headers), this.#cookieName);
    if (fresh && fresh !== sent && COOKIE_VALUE.test(fresh) && looksLikeJWT(fresh)) this.#token = fresh;
  }

  // Follows redirects here instead of in fetch. On a redirect to another host fetch drops only Authorization (and
  // in Node, Cookie), so `headers` and `proxy` values, such as a proxy service token, would go along. Like the Go,
  // Rust and Swift clients, only redirects within the same scheme, host and port are followed; anything else
  // fails with the 3xx status. Errors name the origin only, since a Location can carry a token.
  async #fetchFollow(url: string, init: FetchInit, sent?: string): Promise<ResponseLike> {
    if (this.#browser) return this.#fetch(url, init);
    let cur = url;
    let req: FetchInit = { ...init, redirect: 'manual' };
    for (let hops = 0; ; hops++) {
      const res = await this.#fetch(cur, req);
      if ((res as { type?: string }).type === 'opaqueredirect') {
        throw new FrigateError(res.status, 'frigate: the server redirected, but this fetch hides redirect responses; pass a fetch that returns them as they are');
      }
      if (res.status === 0) throw new FrigateError(0, 'frigate: fetch returned an opaque response (status 0)');
      if (!REDIRECT_CODES.has(res.status)) return res;
      const loc = res.headers.get('location');
      if (loc === null) return res;
      await discard(res);
      if (hops >= MAX_REDIRECTS) throw new FrigateError(res.status, `frigate: stopped after ${MAX_REDIRECTS} redirects`);
      let next: ParsedURL;
      try {
        next = new URLCtor(loc, cur);
      } catch {
        throw new FrigateError(res.status, 'frigate: redirect has an invalid Location');
      }
      const from = new URLCtor(cur);
      const web = next.protocol === 'http:' || next.protocol === 'https:';
      if (!web || next.protocol !== from.protocol || next.origin !== from.origin) {
        const where = web ? `${next.protocol}//${next.host}` : next.protocol;
        if (from.protocol === 'http:' && next.protocol === 'https:' && next.hostname === from.hostname) {
          throw new FrigateError(res.status, `frigate: the server redirects to https (${where}); use that as the base URL`);
        }
        throw new FrigateError(res.status, `frigate: refusing redirect to another origin (${where})`);
      }
      if (next.username !== '' || next.password !== '') {
        throw new FrigateError(res.status, 'frigate: redirect Location carries a user name or password');
      }
      // A refreshed cookie on the redirect counts, and goes out on the next hop.
      this.#adoptRefreshed(res, sent);
      const headers = { ...req.headers };
      // The token changed under us (a refresh on this redirect, or another call's relogin): send the current one.
      if (sent !== undefined && this.#token !== sent && this.#token) {
        const fresh = this.#baseHeaders(false, true, false);
        if (fresh['cookie'] !== undefined) headers['cookie'] = fresh['cookie'];
        if (fresh['authorization'] !== undefined && headers['authorization'] !== undefined) headers['authorization'] = fresh['authorization'];
        sent = this.#token;
      }
      const method = req.method.toUpperCase();
      const toGet = (res.status === 303 && method !== 'GET' && method !== 'HEAD') || ((res.status === 301 || res.status === 302) && method === 'POST');
      if (toGet) {
        delete headers['content-type'];
        delete headers['x-csrf-token'];
        const { body: _drop, ...rest } = req;
        req = { ...rest, method: 'GET', headers };
      } else {
        req = { ...req, headers };
      }
      next.hash = '';
      cur = next.href;
    }
  }

  async #relogin(rejected: string | undefined, signal: AbortSignalLike | undefined): Promise<void> {
    if (this.#token && this.#token !== rejected) return;
    if (!this.#login) {
      // No signal here: one caller giving up must not fail the login the others are waiting on.
      const p = this.login(this.#user as string, this.#password ?? '').then(() => undefined);
      this.#login = p;
      p.then(
        () => (this.#login = undefined),
        () => (this.#login = undefined),
      );
    }
    return raceSignal(this.#login, signal);
  }

  /**
   * Sends a request to any API path and returns the response when the status is 2xx. `body`, when
   * set, is sent as JSON. Non-2xx responses throw a FrigateError. The body is left for you to read,
   * so `maxResponseSize` doesn't apply.
   */
  async request(
    method: string,
    path: string,
    init: { query?: Query; body?: unknown; signal?: AbortSignalLike } = {},
  ): Promise<ResponseLike> {
    return this.#send(method, this.url(path, init.query), init.body, init.signal, false);
  }

  // `fresh` skips the 5 second cache Frigate's nginx keeps for JSON GETs, so a change made a moment
  // ago shows up.
  async #send(
    method: string,
    url: string,
    reqBody: unknown,
    signal: AbortSignalLike | undefined,
    fresh: boolean,
  ): Promise<ResponseLike> {
    const hasBody = reqBody !== undefined;
    const bodyText = hasBody ? JSON.stringify(reqBody) : undefined;
    const write = !['GET', 'HEAD'].includes(method.toUpperCase());
    for (let attempt = 0; ; attempt++) {
      const sent = this.#token;
      const headers = this.#baseHeaders(hasBody, true, write);
      if (fresh) headers['x-cache-bypass'] = '1';
      const res = await this.#fetchFollow(
        url,
        {
          method,
          headers,
          ...(bodyText !== undefined ? { body: bodyText } : {}),
          signal,
          credentials: this.#credentials,
        },
        sent,
      );
      this.#adoptRefreshed(res, sent);
      if (res.ok) return res;
      const body = await readLimited(res);
      if (res.status === 401 && attempt === 0 && this.#user) {
        await this.#relogin(sent, signal);
        continue;
      }
      throw new FrigateError(res.status, errorMessage(res.status, body), body);
    }
  }

  /**
   * Fetches an API path and parses the JSON body. Use it for endpoints this package does not wrap.
   * Reads at most `maxResponseSize` bytes; a bigger body throws a `TooLargeError`.
   */
  async getJSON<T = unknown>(path: string, query?: Query, opts: CallOptions = {}): Promise<T> {
    return this.#json<T>('GET', path, query, undefined, opts);
  }

  async #json<T>(method: string, path: string, query: Query | undefined, body: unknown, opts: CallOptions): Promise<T> {
    const res = await this.request(method, path, { query, body, signal: opts.signal });
    const text = await readCapped(res, this.#maxBody, `${method} ${path}`, 'text');
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new FrigateError(res.status, `frigate: decode ${method} ${path}: ${(err as Error).message}`, text.slice(0, 65536));
    }
  }

  async #freshJSON<T>(path: string, opts: CallOptions, query?: Query): Promise<T> {
    const res = await this.#send('GET', this.url(path, query), undefined, opts.signal, true);
    const text = await readCapped(res, this.#maxBody, `GET ${path}`, 'text');
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      throw new FrigateError(res.status, `frigate: decode GET ${path}: ${(err as Error).message}`, text.slice(0, 65536));
    }
  }

  async #action<T extends object = object>(method: string, path: string, body: unknown, opts: CallOptions, query?: Query): Promise<T> {
    const r = await this.#json<{ success?: boolean; message?: string } & T>(method, path, query, body, opts);
    if (!r || r.success !== true) {
      throw new FrigateError(200, `frigate: ${method} ${path}: ${r?.message ?? 'request failed'}`, JSON.stringify(r));
    }
    return r;
  }

  async #bytes(path: string, query: Query | undefined, opts: CallOptions): Promise<Uint8Array> {
    const res = await this.request('GET', path, { query, signal: opts.signal });
    return readCapped(res, this.#maxBody, `GET ${path}`, 'bytes');
  }

  // System

  /** The Frigate version string, such as `"0.18.4-e078001"`. */
  async version(opts: CallOptions = {}): Promise<string> {
    const res = await this.request('GET', '/version', { signal: opts.signal });
    let s = (await readCapped(res, this.#maxBody, 'GET /version', 'text')).trim();
    if (s.startsWith('"')) {
      try {
        const j: unknown = JSON.parse(s);
        if (typeof j === 'string') s = j;
      } catch {
        /* keep as is */
      }
    }
    return s;
  }

  /** `/api/stats`. */
  stats(opts: CallOptions = {}): Promise<Stats> {
    return this.getJSON<Stats>('/stats', undefined, opts);
  }

  /**
   * The running config. Pick the parts you need; the full config has hundreds of fields and changes
   * between releases.
   */
  config<T = Record<string, unknown>>(opts: CallOptions = {}): Promise<T> {
    return this.getJSON<T>('/config', undefined, opts);
  }

  /** The configured camera names, sorted. */
  async cameraNames(opts: CallOptions = {}): Promise<string[]> {
    const cfg = await this.getJSON<{ cameras?: Record<string, unknown> }>('/config', undefined, opts);
    return Object.keys(cfg.cameras ?? {}).sort();
  }

  // Events

  /** Tracked objects, newest first unless `sort` says otherwise. */
  async events(q: EventsQuery = {}, opts: CallOptions = {}): Promise<Event[]> {
    const query: Query = {
      cameras: q.cameras,
      labels: q.labels,
      sub_labels: q.subLabels,
      zones: q.zones,
      after: q.after === undefined ? undefined : ts(q.after),
      before: q.before === undefined ? undefined : ts(q.before),
      limit: q.limit && q.limit > 0 ? q.limit : undefined,
      offset: q.offset && q.offset > 0 ? q.offset : undefined,
      has_clip: q.hasClip,
      has_snapshot: q.hasSnapshot,
      in_progress: q.inProgress,
      favorites: q.favorites,
      min_score: q.minScore && q.minScore > 0 ? q.minScore : undefined,
      max_score: q.maxScore && q.maxScore > 0 ? q.maxScore : undefined,
      include_thumbnails: 0,
      sort: q.sort || undefined,
    };
    const list = await this.getJSON<unknown[]>('/events', query, opts);
    return (Array.isArray(list) ? list : []).map((e) => normalizeEvent<Event>(e));
  }

  /** One tracked object. */
  async event(id: string, opts: CallOptions = {}): Promise<Event> {
    return normalizeEvent<Event>(await this.getJSON(`/events/${enc(id)}`, undefined, opts));
  }

  /** Deletes a tracked object and its media. */
  async deleteEvent(id: string, opts: CallOptions = {}): Promise<void> {
    await this.#action('DELETE', `/events/${enc(id)}`, undefined, opts);
  }

  /**
   * Sets the sub label of a tracked object, for example a name from your own face or plate
   * recognizer. An empty string clears it.
   */
  async setSubLabel(id: string, subLabel: string, score?: number, opts: CallOptions = {}): Promise<void> {
    const body: Record<string, unknown> = { subLabel };
    if (score !== undefined && score > 0) body.subLabelScore = score;
    await this.#action('POST', `/events/${enc(id)}/sub_label`, body, opts);
  }

  /** Replaces the description of a tracked object. */
  async setDescription(id: string, description: string, opts: CallOptions = {}): Promise<void> {
    await this.#action('POST', `/events/${enc(id)}/description`, { description }, opts);
  }

  /**
   * Keeps a tracked object forever, or clears that mark.
   * @deprecated Removed in Frigate 0.19. Frigate 0.18 and older still have it. To keep a clip past
   * retention, export it with `startExport`.
   */
  async retainEvent(id: string, retain = true, opts: CallOptions = {}): Promise<void> {
    await this.#action(retain ? 'POST' : 'DELETE', `/events/${enc(id)}/retain`, undefined, opts);
  }

  /** Starts a manual event on a camera, for example from a doorbell button. Returns its ID. */
  async createEvent(camera: string, label: string, o: CreateEventOptions = {}, opts: CallOptions = {}): Promise<string> {
    const body: Record<string, unknown> = { include_recording: !o.skipRecording };
    if (o.subLabel) body.sub_label = o.subLabel;
    if (o.score !== undefined && o.score > 0) body.score = o.score;
    if (o.open) body.duration = null;
    else if (o.duration !== undefined && o.duration > 0) body.duration = Math.ceil(o.duration);
    if (o.preCapture !== undefined && o.preCapture > 0) body.pre_capture = Math.floor(o.preCapture);
    const r = await this.#action<{ event_id?: string }>('POST', `/events/${enc(camera)}/${enc(label)}/create`, body, opts);
    return r.event_id ?? '';
  }

  /** Ends a manual event, now unless `end` is given. */
  async endEvent(id: string, end?: TimeInput, opts: CallOptions = {}): Promise<void> {
    const body = { end_time: end === undefined ? null : Number(ts(end)) };
    await this.#action('PUT', `/events/${enc(id)}/end`, body, opts);
  }

  /**
   * Sets the recognized license plate of a tracked object, with an optional score above 0 and up to 1.
   * An empty string clears both. A plate is at most 100 characters; a longer one or a score out of range
   * throws a TypeError before sending. Needs the admin role. Frigate applies it in the background, so
   * `event()` can show the old plate for a moment. Throws an `UnsupportedError` before Frigate 0.16.
   */
  async setRecognizedLicensePlate(id: string, plate: string, score?: number | null, opts: CallOptions = {}): Promise<void> {
    // Frigate counts characters as Python does, one per code point.
    if ([...plate].length > 100) throw new TypeError('frigate: license plate is longer than 100 characters');
    const body: Record<string, unknown> = { recognizedLicensePlate: plate };
    if (plate !== '' && score != null && score !== 0) {
      if (!Number.isFinite(score) || score < 0 || score > 1) {
        throw new TypeError('frigate: license plate score must be above 0 and at most 1');
      }
      body.recognizedLicensePlateScore = score;
    }
    try {
      await this.#action('POST', `/events/${enc(id)}/recognized_license_plate`, body, opts);
    } catch (err) {
      throw orUnsupported('recognized license plates', err, '0.16');
    }
  }

  /**
   * Labels that have tracked objects, on one camera or on all of them, sorted. A camera that isn't
   * configured or allowed gives a 403 `FrigateError`.
   */
  async labels(camera?: string, opts: CallOptions = {}): Promise<string[]> {
    return stringList(await this.getJSON<unknown>('/labels', { camera: camera || undefined }, opts));
  }

  /**
   * Sub labels in use, sorted. Frigate stores several names on one object as `"Alice, Bob"`;
   * `splitJoined` lists each name on its own instead.
   */
  async subLabels(splitJoined = false, opts: CallOptions = {}): Promise<string[]> {
    return stringList(await this.getJSON<unknown>('/sub_labels', { split_joined: splitJoined ? 1 : undefined }, opts));
  }

  /**
   * Recognized license plates in use, sorted. `splitJoined` works as in `subLabels`. Throws an
   * `UnsupportedError` before Frigate 0.16.
   */
  async recognizedLicensePlates(splitJoined = false, opts: CallOptions = {}): Promise<string[]> {
    const q = { split_joined: splitJoined ? 1 : undefined };
    try {
      return stringList(await this.getJSON<unknown>('/recognized_license_plates', q, opts));
    } catch (err) {
      if (isMissingRoute(err) || isCameraNotFound(err)) throw new UnsupportedError('recognized license plates', err, '0.16');
      throw err;
    }
  }

  /**
   * What happened to tracked objects and manual events, oldest first: seen, entered a zone, stopped,
   * moved again, got an attribute, gone. Pass `sourceIds` for the story of specific objects. Frigate
   * applies `limit` after sorting, so without `sourceIds` you get the oldest entries.
   */
  async timeline(q: TimelineQuery = {}, opts: CallOptions = {}): Promise<TimelineEntry[]> {
    const query: Query = {
      camera: q.camera || undefined,
      source_id: q.sourceIds,
      limit: q.limit && q.limit > 0 ? Math.floor(q.limit) : undefined,
    };
    const list = await this.getJSON<unknown>('/timeline', query, opts);
    if (!Array.isArray(list)) return [];
    return list
      .filter((e): e is Record<string, unknown> => e !== null && typeof e === 'object')
      .map((e) => ({ ...e, timestamp: toTimestamp(e.timestamp) ?? 0 }) as TimelineEntry);
  }

  // Review

  /** Review items, newest first. */
  async reviews(q: ReviewsQuery = {}, opts: CallOptions = {}): Promise<ReviewSegment[]> {
    const query: Query = {
      cameras: q.cameras,
      labels: q.labels,
      zones: q.zones,
      severity: q.severity,
      reviewed: q.reviewed,
      after: q.after === undefined ? undefined : ts(q.after),
      before: q.before === undefined ? undefined : ts(q.before),
      limit: q.limit && q.limit > 0 ? q.limit : undefined,
    };
    const list = await this.getJSON<unknown[]>('/review', query, opts);
    return (Array.isArray(list) ? list : []).map(normalizeReview);
  }

  /** One review item. */
  async review(id: string, opts: CallOptions = {}): Promise<ReviewSegment> {
    return normalizeReview(await this.getJSON(`/review/${enc(id)}`, undefined, opts));
  }

  /** The review item that contains a tracked object. */
  async reviewForEvent(eventId: string, opts: CallOptions = {}): Promise<ReviewSegment> {
    return normalizeReview(await this.getJSON(`/review/event/${enc(eventId)}`, undefined, opts));
  }

  /**
   * Marks review items as reviewed for the current user. Marks are per user. Frigate queues its
   * database writes, so a mark can take a few seconds to show up in `reviews()`.
   */
  async markReviewed(ids: readonly string[], opts: CallOptions = {}): Promise<void> {
    await this.#markReviewed(ids, true, opts);
  }

  /** Clears the reviewed mark for the current user. */
  async markUnreviewed(ids: readonly string[], opts: CallOptions = {}): Promise<void> {
    await this.#markReviewed(ids, false, opts);
  }

  /**
   * Counts of alerts and detections for the last 24 hours and for each day that has review items,
   * newest day first. The reviewed counts are for the current user. `timezone` sets where days begin.
   */
  async reviewSummary(q: ReviewSummaryQuery = {}, opts: CallOptions = {}): Promise<ReviewSummary> {
    const query: Query = { cameras: q.cameras, labels: q.labels, zones: q.zones, timezone: q.timezone || 'utc' };
    const m = await this.getJSON<unknown>('/review/summary', query, opts);
    const out: ReviewSummary = { last24Hours: reviewCounts(undefined), days: [] };
    if (!m || typeof m !== 'object' || Array.isArray(m)) return out;
    for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
      if (k === 'last24Hours') out.last24Hours = reviewCounts(v);
      else if (/^\d{4}-\d{2}-\d{2}$/.test(k)) out.days.push({ ...reviewCounts(v), day: k } as ReviewSummaryDay);
    }
    out.days.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
    return out;
  }

  /**
   * Deletes review items for every user, along with every recording segment of that camera that
   * overlaps them. The recordings are gone for good. The tracked objects inside stay, but their clips
   * stop playing, since clips come from those recordings; snapshots stay. A review item still in
   * progress (no end time yet) is deleted without its recordings, and Frigate writes it back on its
   * next update. Needs the admin role. Unknown IDs are ignored and repeats are sent once.
   */
  async deleteReviews(ids: readonly string[], opts: CallOptions = {}): Promise<void> {
    await this.#action('POST', '/reviews/delete', { ids: uniqueIDs('deleteReviews', ids) }, opts);
  }

  async #markReviewed(ids: readonly string[], reviewed: boolean, opts: CallOptions): Promise<void> {
    if (!ids.length) throw new TypeError('frigate: no review IDs given');
    await this.#action('POST', '/reviews/viewed', { ids, reviewed }, opts);
  }

  // Recordings

  /**
   * Recording segments of one camera that overlap the range, oldest first. Defaults to the last hour.
   * A very long range can go over `maxResponseSize`; ask for it in pieces.
   */
  async recordings(camera: string, q: RecordingsQuery = {}, opts: CallOptions = {}): Promise<Recording[]> {
    const list = await this.getJSON<unknown[]>(`/${enc(camera)}/recordings`, recordingWindow(q), opts);
    return (Array.isArray(list) ? list : []).map((r) => {
      const rec = normalizeEvent<Recording>(r);
      if (rec.motion_heatmap === null) delete rec.motion_heatmap;
      return rec;
    });
  }

  /**
   * Hours with recordings for one camera, grouped by day, days and hours newest first. `timezone` is
   * an IANA name such as `Europe/Berlin`; left out means UTC. Frigate builds the list one UTC offset
   * at a time, so across a DST change it sends the older days first and splits the day of the change;
   * this sorts them. The hour repeated when clocks go back shows up twice, the later one first.
   */
  async recordingsSummary(camera: string, timezone?: string, opts: CallOptions = {}): Promise<RecordingSummaryDay[]> {
    const list = await this.getJSON<unknown>(`/${enc(camera)}/recordings/summary`, { timezone: timezone || 'utc' }, opts);
    if (!Array.isArray(list)) return [];
    const days = (list as (RecordingSummaryDay | null)[]).filter((d): d is RecordingSummaryDay => d !== null && typeof d === 'object');
    const desc = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
    days.sort((a, b) => desc(a.day, b.day));
    // Hours are reversed first so the repeated hour lists the later one first.
    for (const d of days) if (Array.isArray(d.hours)) d.hours.reverse().sort((a, b) => desc(a.hour, b.hour));
    return days;
  }

  /**
   * Days (YYYY-MM-DD, oldest first) that have recordings on any of `cameras`, or on any camera when
   * it is empty or left out. `timezone` is an IANA name; left out means UTC.
   */
  async recordingDays(cameras?: readonly string[], timezone?: string, opts: CallOptions = {}): Promise<string[]> {
    const query: Query = { cameras: recordingCameras(cameras), timezone: timezone || 'utc' };
    const m = await this.getJSON<unknown>('/recordings/summary', query, opts);
    if (!m || typeof m !== 'object' || Array.isArray(m)) return [];
    return Object.entries(m as Record<string, unknown>)
      .filter(([, has]) => has === true)
      .map(([d]) => d)
      .sort();
  }

  /**
   * Time ranges where none of the cameras recorded. Frigate walks the range in steps of `scale`
   * seconds, so gap edges fall on those steps and are cut to whole seconds; the first gap can start
   * just before `after` and the last can end just before `before`. A long range at a small scale is
   * slow on the server, so both bounds must be after the Unix epoch and before the year 10000, or this
   * throws a TypeError before sending. Needs Frigate 0.17 or newer.
   */
  async recordingGaps(q: RecordingGapsQuery = {}, opts: CallOptions = {}): Promise<RecordingGap[]> {
    const w = recordingWindow(q);
    // Frigate walks the range step by step, so a far-off bound would take forever.
    if (!inRange(Number(w.after)) || !inRange(Number(w.before))) {
      throw new TypeError('frigate: recordingGaps needs times after the Unix epoch and before the year 10000');
    }
    const query: Query = { ...w, cameras: recordingCameras(q.cameras) };
    if (q.scale !== undefined && Number.isFinite(q.scale) && q.scale > 0) {
      query.scale = Math.max(1, Math.floor(Math.min(q.scale, 2147483647)));
    }
    const list = await this.getJSON<unknown>('/recordings/unavailable', query, opts);
    return Array.isArray(list) ? (list as RecordingGap[]) : [];
  }

  /**
   * URL of an MP4 of a camera's recordings between two times. `end` should be after `start`;
   * `recordingClip` checks that, this does not.
   */
  recordingClipURL(camera: string, start: TimeInput, end: TimeInput): string {
    const [s, e] = pathTimes(ts(start), ts(end));
    return this.url(`/${enc(camera)}/start/${s}/end/${e}/clip.mp4`);
  }

  /**
   * An MP4 of a camera's recordings between two times, as a response; read `body` as a stream or call
   * `arrayBuffer()`. Not capped by `maxResponseSize`. When nothing was recorded in the range, Frigate
   * 0.17 and later answer 400, 0.15 and 0.16 send an empty 200, and 0.14 answers 500. The stream is
   * copied without re-encoding, so the clip starts at the keyframe at or before `start` and can run a
   * little long. From 0.15 Frigate starts sending before the clip is done, so a failure part way
   * through shows up as a short file rather than an error.
   */
  async recordingClip(camera: string, start: TimeInput, end: TimeInput, opts: CallOptions = {}): Promise<ResponseLike> {
    const s = ts(start);
    const e = ts(end);
    if (!(Number(e) > Number(s))) throw new TypeError('frigate: recordingClip needs an end after the start');
    const [ps, pe] = pathTimes(s, e);
    return this.request('GET', `/${enc(camera)}/start/${ps}/end/${pe}/clip.mp4`, { signal: opts.signal });
  }

  // Exports

  /** All exports on cameras the user can see, newest first. Export reads skip Frigate's short API cache. */
  async exports(opts: CallOptions = {}): Promise<Export[]> {
    const list = await this.#freshJSON<unknown>('/exports', opts);
    return Array.isArray(list) ? list.map(normalizeExport) : [];
  }

  /**
   * The exports that match q, newest first. Frigate 0.18 filters on the server; older servers send
   * every export and the filter runs here, so the answer is the same either way.
   */
  async findExports(q: ExportsQuery = {}, opts: CallOptions = {}): Promise<Export[]> {
    const after = q.after === undefined ? undefined : Number(ts(q.after));
    const before = q.before === undefined ? undefined : Number(ts(q.before));
    const query: Query = {
      export_case_id: q.caseId || undefined,
      cameras: q.cameras,
      start_date: after,
      end_date: before,
    };
    const list = await this.#freshJSON<unknown>('/exports', opts, query);
    const cams = q.cameras && q.cameras.length ? new Set(q.cameras) : undefined;
    return (Array.isArray(list) ? list.map(normalizeExport) : []).filter((e) => {
      if (q.caseId === EXPORTS_UNASSIGNED && e.case_id) return false;
      if (q.caseId && q.caseId !== EXPORTS_UNASSIGNED && e.case_id !== q.caseId) return false;
      if (after !== undefined && !(e.date >= after)) return false;
      if (before !== undefined && !(e.date <= before)) return false;
      return !cams || cams.has(e.camera);
    });
  }

  /** One export. A missing one throws a FrigateError for which `isNotFound` is true. */
  async export(id: string, opts: CallOptions = {}): Promise<Export> {
    try {
      return normalizeExport(await this.#freshJSON<unknown>(`/exports/${enc(id)}`, opts));
    } catch (err) {
      // Frigate 0.18.4 answers 500 for an export that is in a case, because it can't encode the
      // case's dates. The list has the same fields, so look there before giving up.
      if (!(err instanceof FrigateError) || err.status !== 500) throw err;
      let found: Export | undefined;
      try {
        found = (await this.exports(opts)).find((e) => e.id === id);
      } catch {
        /* report the first error */
      }
      if (found) return found;
      throw err;
    }
  }

  /** The job behind an export started recently. Needs Frigate 0.18 or newer; older servers answer 404. */
  exportJob(id: string, opts: CallOptions = {}): Promise<ExportJob> {
    return this.#freshJSON<ExportJob>(`/jobs/export/${enc(id)}`, opts);
  }

  /** The exports that are queued or running on cameras the user can see. Needs Frigate 0.18. */
  async exportJobs(opts: CallOptions = {}): Promise<ExportJob[]> {
    try {
      const list = await this.#freshJSON<unknown>('/jobs/export', opts);
      return Array.isArray(list) ? (list as ExportJob[]) : [];
    } catch (err) {
      throw orUnsupported('export jobs', err);
    }
  }

  /**
   * Asks Frigate to export a camera's footage between two times and returns the new export's ID.
   * Frigate works in whole seconds and writes the file in the background; use `waitForExport`.
   * It answers 400 when nothing was recorded in the range. Both bounds must be after the Unix epoch
   * and before the year 10000, with `end` after `start`, or this throws a TypeError before sending.
   */
  async startExport(camera: string, start: TimeInput, end: TimeInput, o: ExportOptions = {}, opts: CallOptions = {}): Promise<string> {
    const s = Number(ts(start));
    const e = Number(ts(end));
    if (!inRange(s) || !inRange(e)) {
      throw new TypeError('frigate: startExport needs times after the Unix epoch and before the year 10000');
    }
    if (!(e > s)) throw new TypeError('frigate: startExport needs an end after the start');
    const body: Record<string, string> = { source: o.preview ? 'preview' : 'recordings' };
    if (o.name) body.name = o.name;
    if (o.caseId) {
      // Older servers ignore the field and would file the export under no case.
      let v: string | undefined;
      try {
        v = await this.version(opts);
      } catch {
        /* assume a current server */
      }
      if (v !== undefined && versionBefore(v, 0, 18)) throw new UnsupportedError('export cases');
      body.export_case_id = o.caseId;
    }
    const [ps, pe] = pathTimes(String(s), String(e));
    const tail = `/${enc(camera)}/start/${ps}/end/${pe}`;
    if (o.timelapse) {
      try {
        return await this.#startExport(`/export/custom${tail}`, body, opts);
      } catch (err) {
        // Before 0.18 there is no custom endpoint and the route itself is missing.
        if (!isMissingRoute(err)) throw err;
      }
      body.playback = 'timelapse_25x';
    }
    if (o.stream) body.stream = o.stream;
    return this.#startExport(`/export${tail}`, body, opts);
  }

  async #startExport(path: string, body: Record<string, string>, opts: CallOptions): Promise<string> {
    const r = await this.#action<{ export_id?: unknown }>('POST', path, body, opts);
    if (typeof r.export_id !== 'string' || !r.export_id) {
      throw new FrigateError(200, `frigate: POST ${path}: no export_id in the response`, JSON.stringify(r));
    }
    return r.export_id;
  }

  /**
   * Queues up to `MAX_BATCH_EXPORTS` exports in one call, each with its own camera and range, and can
   * file them all in one case (an existing case needs an admin, a new one doesn't). Items Frigate can't export, such as a range with nothing recorded, fail
   * on their own and the rest go ahead; see each item's result. Frigate answers 400 when no item could
   * be queued and 503 when its export queue has no room for the whole batch. Items are checked like
   * `startExport` before sending. Use `waitForExport` on each ID. Needs Frigate 0.18.
   */
  async startExports(items: readonly BatchExportItem[], o: BatchExportOptions = {}, opts: CallOptions = {}): Promise<BatchExportResult> {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH_EXPORTS) {
      throw new TypeError(`frigate: startExports takes 1 to ${MAX_BATCH_EXPORTS} items, got ${Array.isArray(items) ? items.length : 0}`);
    }
    const wire = items.map((it, i) => {
      if (!it || !it.camera) throw new TypeError(`frigate: startExports item ${i} has no camera`);
      const s = it.start === undefined ? NaN : Number(ts(it.start));
      const e = it.end === undefined ? NaN : Number(ts(it.end));
      if (!inRange(s) || !inRange(e)) {
        throw new TypeError(`frigate: startExports item ${i} needs times after the Unix epoch and before the year 10000`);
      }
      if (!(e > s)) throw new TypeError(`frigate: startExports item ${i} needs an end after the start`);
      const w: Record<string, string | number> = { camera: it.camera, start_time: s, end_time: e };
      if (it.name) w.friendly_name = it.name;
      if (it.clientItemId) w.client_item_id = it.clientItemId;
      return w;
    });
    const body: Record<string, unknown> = { items: wire };
    if (o.caseId) body.export_case_id = o.caseId;
    else if (o.newCaseName) {
      body.new_case_name = o.newCaseName;
      if (o.newCaseDescription) body.new_case_description = o.newCaseDescription;
    }
    if (o.stream) body.stream = o.stream;
    try {
      return await this.#json<BatchExportResult>('POST', '/exports/batch', undefined, body, opts);
    } catch (err) {
      throw orUnsupported('batch exports', err);
    }
  }

  /**
   * Polls until the export is done and returns it. Stop it with `signal`, or set `timeoutMs` to get an
   * ExportTimeoutError; the timeout also cuts off a poll that hangs. On Frigate 0.18 a failed or
   * cancelled job throws an ExportFailedError, and an ID with neither an export nor a job throws the
   * 404. Older servers drop a failed export, so the wait runs until the timeout or the signal.
   */
  async waitForExport(id: string, o: WaitOptions = {}): Promise<Export> {
    const interval = o.intervalMs !== undefined && o.intervalMs > 0 ? o.intervalMs : 1000;
    const limit = o.timeoutMs !== undefined && o.timeoutMs >= 0 && o.timeoutMs !== Infinity ? o.timeoutMs : undefined;
    // A limit too long for one timer is still checked between polls.
    if (limit === undefined || limit > MAX_TIMER_MS || !Controller) return this.#pollExport(id, interval, limit, o.signal);
    const timeout = new ExportTimeoutError(id, limit);
    const ctl = new Controller();
    const outer = o.signal as SignalLike | undefined;
    const forward = (): void => ctl.abort(outer?.reason);
    if (outer?.aborted) forward();
    else if (typeof outer?.addEventListener === 'function') outer.addEventListener('abort', forward, { once: true });
    const timer = timers.setTimeout(() => ctl.abort(timeout), limit);
    try {
      return await this.#pollExport(id, interval, limit, ctl.signal as AbortSignalLike);
    } catch (err) {
      if (ctl.signal.aborted && ctl.signal.reason === timeout) throw timeout;
      throw err;
    } finally {
      timers.clearTimeout(timer);
      if (typeof outer?.removeEventListener === 'function') outer.removeEventListener('abort', forward);
    }
  }

  async #pollExport(id: string, interval: number, limit: number | undefined, signal: AbortSignalLike | undefined): Promise<Export> {
    const deadline = limit === undefined ? Infinity : Date.now() + limit;
    const opts = { signal };
    for (;;) {
      try {
        const e = await this.export(id, opts);
        if (!e.in_progress) return e;
      } catch (err) {
        if (!isNotFound(err)) throw err;
        // A queued export has no row yet. Frigate 0.18 can say whether the job is still coming.
        let job: ExportJob | undefined;
        try {
          job = await this.exportJob(id, opts);
        } catch (jerr) {
          if (!isNotFound(jerr)) throw jerr;
          // 0.18 knows neither the export nor a job: a wrong ID, or a job that ended a while ago.
          if (isFrigateNotFound(jerr)) throw err;
        }
        if (job?.status === 'failed' || job?.status === 'cancelled') throw new ExportFailedError(id, job.status, job.error_message);
        if (job?.status === 'success') throw err; // finished, then deleted
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new ExportTimeoutError(id, limit ?? 0);
      await sleep(Math.min(interval, left), signal);
    }
  }

  /**
   * Changes an export's friendly name. Needs an admin. Frigate 0.15 and older take the name in the
   * path, which this handles by checking the server version first.
   */
  async renameExport(id: string, name: string, opts: CallOptions = {}): Promise<void> {
    if (!name) throw new TypeError('frigate: renameExport needs a name');
    let old = false;
    try {
      old = versionBefore(await this.version(opts), 0, 16);
    } catch {
      /* assume a current server */
    }
    if (old && name.includes('/')) throw new TypeError("frigate: this Frigate version can't take a / in an export name");
    if (old) await this.#action('PATCH', `/export/${enc(id)}/${enc(name)}`, undefined, opts);
    else await this.#action('PATCH', `/export/${enc(id)}/rename`, { name }, opts);
  }

  /** Deletes an export and its file. Needs an admin; Frigate refuses while the file is being written. */
  deleteExport(id: string, opts: CallOptions = {}): Promise<void> {
    return this.deleteExports([id], opts);
  }

  /**
   * Deletes several exports and their files in one call. Needs an admin. On Frigate 0.18 it is all or
   * nothing: if one ID is unknown (404) or one export is still being written (400), none are deleted.
   * Older servers have no bulk delete, so each export is deleted in turn and the first failure stops
   * the rest.
   */
  async deleteExports(ids: readonly string[], opts: CallOptions = {}): Promise<void> {
    const unique = uniqueIDs('deleteExports', ids);
    try {
      await this.#action('POST', '/exports/delete', { ids: unique }, opts);
      return;
    } catch (err) {
      // Before 0.18 each export had its own DELETE.
      if (!(err instanceof FrigateError) || err.status !== 405) throw err;
    }
    for (const id of unique) await this.#action('DELETE', `/export/${enc(id)}`, undefined, opts);
  }

  /**
   * URL of an export's thumbnail, a WebP or JPEG image served next to the API behind the same auth.
   * Undefined when the export has no thumbnail.
   */
  exportThumbnailURL(e: Pick<Export, 'thumb_path'>): string | undefined {
    const p = exportThumbPath(e);
    return p === undefined ? undefined : this.baseURL.replace(/\/api$/, '') + p;
  }

  /** An export's thumbnail. Capped by `maxResponseSize`. Throws a TypeError when it has none. */
  async exportThumbnail(e: Pick<Export, 'id' | 'thumb_path'>, opts: CallOptions = {}): Promise<Uint8Array> {
    const p = exportThumbPath(e);
    if (p === undefined) throw new TypeError(`frigate: export ${e.id} has no thumbnail`);
    const res = await this.#send('GET', this.baseURL.replace(/\/api$/, '') + p, undefined, opts.signal, false);
    return readCapped(res, this.#maxBody, `GET ${p}`, 'bytes');
  }

  // Export cases (Frigate 0.18; older servers throw an UnsupportedError)

  /** All export cases, newest first. */
  async exportCases(opts: CallOptions = {}): Promise<ExportCase[]> {
    try {
      const list = await this.#freshJSON<unknown>('/cases', opts);
      return Array.isArray(list) ? (list as ExportCase[]) : [];
    } catch (err) {
      throw orUnsupported('export cases', err);
    }
  }

  /** One export case. A missing one throws a FrigateError for which `isNotFound` is true. */
  async exportCase(id: string, opts: CallOptions = {}): Promise<ExportCase> {
    if (!id) throw new TypeError('frigate: exportCase needs an ID');
    try {
      return await this.#freshJSON<ExportCase>(casePath(id), opts);
    } catch (err) {
      throw orUnsupported('export cases', err);
    }
  }

  /** Makes a new export case and returns it. Needs an admin. Frigate caps the name at 100 characters. */
  async createExportCase(name: string, description?: string, opts: CallOptions = {}): Promise<ExportCase> {
    if (!name) throw new TypeError('frigate: createExportCase needs a name');
    const body: Record<string, string> = { name };
    if (description) body.description = description;
    try {
      return await this.#json<ExportCase>('POST', '/cases', undefined, body, opts);
    } catch (err) {
      throw orUnsupported('export cases', err);
    }
  }

  /** Changes a case's name, description or both. Needs an admin. */
  async updateExportCase(id: string, u: ExportCaseUpdate, opts: CallOptions = {}): Promise<void> {
    if (!id) throw new TypeError('frigate: updateExportCase needs an ID');
    if (u.name === undefined && u.description === undefined) throw new TypeError('frigate: updateExportCase has nothing to change');
    if (u.name === '') throw new TypeError("frigate: updateExportCase can't set an empty name");
    const body: Record<string, string> = {};
    if (u.name !== undefined) body.name = u.name;
    if (u.description !== undefined) body.description = u.description;
    try {
      await this.#action('PATCH', casePath(id), body, opts);
    } catch (err) {
      throw orUnsupported('export cases', err);
    }
  }

  /**
   * Deletes a case. Needs an admin. Its exports stay and belong to no case, unless `deleteExports` is
   * true; then they are deleted too, along with any of its exports still queued.
   */
  async deleteExportCase(id: string, deleteExports = false, opts: CallOptions = {}): Promise<void> {
    if (!id) throw new TypeError('frigate: deleteExportCase needs an ID');
    try {
      await this.#action('DELETE', casePath(id), undefined, opts, deleteExports ? { delete_exports: 'true' } : undefined);
    } catch (err) {
      throw orUnsupported('export cases', err);
    }
  }

  /**
   * Moves exports into a case, or out of any case when `caseId` is null or empty. Needs an admin. All
   * or nothing: an unknown export or case is a 404 and nothing changes.
   */
  async assignExports(caseId: string | null, ids: readonly string[], opts: CallOptions = {}): Promise<void> {
    const unique = uniqueIDs('assignExports', ids);
    try {
      await this.#action('POST', '/exports/reassign', { ids: unique, export_case_id: caseId || null }, opts);
    } catch (err) {
      throw orUnsupported('export cases', err);
    }
  }

  /** URL of a zip holding every finished export in a case. */
  exportCaseArchiveURL(id: string): string {
    return this.url(`${casePath(id)}/download`);
  }

  /**
   * A zip of every finished export in a case that the user can see, as a response; read `body` as a
   * stream. Not capped by `maxResponseSize`. A case with no finished exports is a 404.
   */
  async exportCaseArchive(id: string, opts: CallOptions = {}): Promise<ResponseLike> {
    if (!id) throw new TypeError('frigate: exportCaseArchive needs an ID');
    try {
      return await this.request('GET', `${casePath(id)}/download`, { signal: opts.signal });
    } catch (err) {
      throw orUnsupported('export cases', err);
    }
  }

  /** URL of an export's MP4. Frigate serves exports next to the API, behind the same auth. */
  exportVideoURL(e: Pick<Export, 'id' | 'video_path'>): string {
    const base = String(e.video_path ?? '').split('/').pop() ?? '';
    if (!base || base === '.' || base === '..') throw new TypeError(`frigate: export ${e.id} has no video path`);
    return this.baseURL.replace(/\/api$/, '') + '/exports/' + enc(base);
  }

  /**
   * An export's MP4 as a response; read `body` as a stream or call `arrayBuffer()`. Not capped by
   * `maxResponseSize`. Wait until the export is done first, or the file may be cut short.
   */
  exportVideo(e: Pick<Export, 'id' | 'video_path'>, opts: CallOptions = {}): Promise<ResponseLike> {
    return this.#send('GET', this.exportVideoURL(e), undefined, opts.signal, false);
  }

  // Media

  /** The best JPEG snapshot of a tracked object. 404 when the event has none. */
  eventSnapshot(id: string, o?: SnapshotOptions, opts: CallOptions = {}): Promise<Uint8Array> {
    return this.#bytes(`/events/${enc(id)}/snapshot.jpg`, snapshotQuery(o, true), opts);
  }

  /** URL of an event snapshot. Viewing it needs the same auth as the API. */
  snapshotURL(id: string, o?: SnapshotOptions): string {
    return this.url(`/events/${enc(id)}/snapshot.jpg`, snapshotQuery(o, true));
  }

  /** The small thumbnail of a tracked object. */
  eventThumbnail(id: string, ext: 'webp' | 'jpg' = 'webp', opts: CallOptions = {}): Promise<Uint8Array> {
    return this.#bytes(`/events/${enc(id)}/thumbnail.${enc(ext)}`, undefined, opts);
  }

  /** The MP4 clip of a tracked object as a response; read `body` as a stream or call `arrayBuffer()`. */
  eventClip(id: string, opts: CallOptions = {}): Promise<ResponseLike> {
    return this.request('GET', `/events/${enc(id)}/clip.mp4`, { signal: opts.signal });
  }

  /** URL of an event clip. */
  clipURL(id: string): string {
    return this.url(`/events/${enc(id)}/clip.mp4`);
  }

  /**
   * The MP4 clip of a review item as a response. Needs Frigate 0.18; older servers answer 404. For
   * those, cut the item's time span with `recordingClip`.
   */
  reviewClip(id: string, opts: CallOptions = {}): Promise<ResponseLike> {
    return this.request('GET', `/review/${enc(id)}/clip.mp4`, { signal: opts.signal });
  }

  /** The most recent JPEG frame from a camera. `crop` is ignored here. */
  latestFrame(camera: string, o?: SnapshotOptions, opts: CallOptions = {}): Promise<Uint8Array> {
    return this.#bytes(`/${enc(camera)}/latest.jpg`, snapshotQuery(o, false), opts);
  }
}
