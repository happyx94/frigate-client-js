import type {
  Availability,
  Severity,
  EventMessage,
  FrigateMessage,
  ReviewMessage,
  ReviewSegment,
  ScoredName,
  Timestamp,
  TrackedObject,
  TrackedObjectUpdate,
  TriggerMessage,
} from './types.js';

/** Frigate's default `mqtt.topic_prefix`. */
export const DEFAULT_TOPIC_PREFIX = 'frigate';

/** Topics with a decoder, without the prefix. The websocket uses the same names. */
export const TOPICS = Object.freeze(['events', 'reviews', 'tracked_object_update', 'triggers', 'available'] as const);

/** The severities this version knows. Frigate may add more; those still decode, as the raw string. */
export const KNOWN_SEVERITIES = Object.freeze(['alert', 'detection'] as const);

/** Whether s is one of `KNOWN_SEVERITIES`. */
export function isKnownSeverity(s: Severity | null | undefined): s is (typeof KNOWN_SEVERITIES)[number] {
  return (KNOWN_SEVERITIES as readonly unknown[]).includes(s);
}

/** Thrown by the decoders for topics with no type here, such as per-camera counts and ON/OFF states. */
export class UnhandledTopicError extends Error {
  /** The full topic as it came, including the MQTT prefix. */
  readonly topic: string;
  /** The payload as it came, for topics you want to handle yourself. */
  readonly payload: unknown;
  constructor(topic: string, payload: unknown, detail?: string) {
    super(`frigate: no decoder for topic ${JSON.stringify(topic)}${detail ? `: ${detail}` : ''}`);
    this.name = 'UnhandledTopicError';
    this.topic = topic;
    this.payload = payload;
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Turns a Frigate time into a number of Unix seconds. Accepts a number, a numeric string or an
 * ISO 8601 string (read as UTC when it has no offset, which is how Frigate writes them). Returns null for null, undefined, empty strings and anything unparseable.
 */
export function toTimestamp(v: unknown): Timestamp | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof Date) {
    const ms = v.getTime();
    return Number.isNaN(ms) ? null : ms / 1000;
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === '') return null;
    const n = Number(s);
    if (Number.isFinite(n)) return n;
    const iso = /^\d{4}-\d{2}-\d{2}T[^Z+]*$/.test(s) && !/[+-]\d{2}:?\d{2}$/.test(s) ? s + 'Z' : s;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? null : ms / 1000;
  }
  return null;
}

/** Converts a Frigate timestamp (Unix seconds) to a Date. Returns null for null or undefined. */
export function toDate(ts: Timestamp | null | undefined): Date | null {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return null;
  return new Date(Math.round(ts * 1000));
}

/** Accepts null, `"name"` or `["name", score]`. Returns null when no name is set. */
export function toScoredName(v: unknown): ScoredName | null {
  if (typeof v === 'string') return v === '' ? null : { name: v, score: 0 };
  if (Array.isArray(v)) {
    const name = typeof v[0] === 'string' ? v[0] : '';
    const score = typeof v[1] === 'number' && Number.isFinite(v[1]) ? v[1] : 0;
    return name === '' ? null : { name, score };
  }
  if (isObj(v) && typeof v.name === 'string' && v.name !== '') {
    return { name: v.name, score: typeof v.score === 'number' ? v.score : 0 };
  }
  return null;
}

function fixTime(o: Obj, key: string): void {
  if (key in o) o[key] = toTimestamp(o[key]);
}

/** @internal */
export function normalizeTrackedObject(v: unknown): TrackedObject {
  const o: Obj = isObj(v) ? { ...v } : {};
  for (const k of ['frame_time', 'start_time', 'end_time']) fixTime(o, k);
  if ('sub_label' in o) o.sub_label = toScoredName(o.sub_label);
  if ('recognized_license_plate' in o) o.recognized_license_plate = toScoredName(o.recognized_license_plate);
  if (isObj(o.snapshot)) {
    const s = { ...o.snapshot };
    fixTime(s, 'frame_time');
    o.snapshot = s;
  }
  return o as unknown as TrackedObject;
}

/** @internal */
export function normalizeReview(v: unknown): ReviewSegment {
  const o: Obj = isObj(v) ? { ...v } : {};
  fixTime(o, 'start_time');
  fixTime(o, 'end_time');
  if (isObj(o.data)) {
    const d = { ...o.data };
    fixTime(d, 'thumb_time');
    o.data = d;
  }
  return o as unknown as ReviewSegment;
}

/** @internal */
export function normalizeEvent<T>(v: unknown): T {
  const o: Obj = isObj(v) ? { ...v } : {};
  fixTime(o, 'start_time');
  fixTime(o, 'end_time');
  return o as T;
}

function parseJSON(topic: string, payload: unknown): unknown {
  const binary = payload instanceof Uint8Array || payload instanceof ArrayBuffer;
  if (!binary && (isObj(payload) || Array.isArray(payload))) return payload;
  const text = typeof payload === 'string' ? payload : bytesToString(payload);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new SyntaxError(`frigate: decode ${topic}: ${(err as Error).message}`);
  }
}

interface TextDecoderLike {
  decode(input: Uint8Array): string;
}
const TD = (globalThis as unknown as { TextDecoder: new () => TextDecoderLike }).TextDecoder;

function bytesToString(payload: unknown): string {
  if (payload instanceof Uint8Array) return new TD().decode(payload);
  if (payload instanceof ArrayBuffer) return new TD().decode(new Uint8Array(payload));
  throw new TypeError('frigate: payload must be a string, Uint8Array, ArrayBuffer or parsed object');
}

function decodeTopic(name: string, payload: unknown, raw: unknown): FrigateMessage {
  switch (name) {
    case 'events': {
      const m = parseJSON(name, payload);
      if (!isObj(m)) throw new SyntaxError('frigate: decode events: not an object');
      const message: EventMessage = {
        type: m.type as EventMessage['type'],
        before: normalizeTrackedObject(m.before),
        after: normalizeTrackedObject(m.after),
      };
      return { topic: name, message };
    }
    case 'reviews': {
      const m = parseJSON(name, payload);
      if (!isObj(m)) throw new SyntaxError('frigate: decode reviews: not an object');
      const message: ReviewMessage = {
        type: m.type as ReviewMessage['type'],
        before: normalizeReview(m.before),
        after: normalizeReview(m.after),
      };
      return { topic: name, message };
    }
    case 'tracked_object_update': {
      const m = parseJSON(name, payload);
      if (!isObj(m)) throw new SyntaxError('frigate: decode tracked_object_update: not an object');
      const o = { ...m };
      fixTime(o, 'timestamp');
      return { topic: name, message: o as unknown as TrackedObjectUpdate };
    }
    case 'triggers': {
      const m = parseJSON(name, payload);
      if (!isObj(m)) throw new SyntaxError('frigate: decode triggers: not an object');
      return { topic: name, message: m as unknown as TriggerMessage };
    }
    case 'available': {
      if (typeof payload !== 'string' && !(payload instanceof Uint8Array) && !(payload instanceof ArrayBuffer)) {
        throw new SyntaxError('frigate: decode available: payload is not a string');
      }
      const s = typeof payload === 'string' ? payload : bytesToString(payload);
      return { topic: name, message: s.trim() as Availability };
    }
    default:
      throw new UnhandledTopicError(name, raw);
  }
}

/**
 * Decodes a message from Frigate's MQTT broker. Works with any MQTT client: pass the topic and the
 * payload (a Buffer, Uint8Array or string). `prefix` is the configured `mqtt.topic_prefix`, usually
 * `"frigate"`. Throws {@link UnhandledTopicError} for topics with no decoder here.
 */
export function decodeMQTT(prefix: string, topic: string, payload: string | Uint8Array | ArrayBuffer): FrigateMessage {
  const p = prefix.replace(/\/+$/, '') + '/';
  if (!topic.startsWith(p)) {
    throw new UnhandledTopicError(topic, payload, `outside prefix ${JSON.stringify(prefix)}`);
  }
  const name = topic.slice(p.length);
  if (!(TOPICS as readonly string[]).includes(name)) throw new UnhandledTopicError(topic, payload);
  return decodeTopic(name, payload, payload);
}

/**
 * Decodes one frame from Frigate's websocket at `/ws`. Frames look like
 * `{"topic": "...", "payload": ...}`, and the payload is often JSON inside a string. Throws
 * {@link UnhandledTopicError} for topics with no decoder here; its `topic` and `payload` hold the
 * frame's values.
 */
export function decodeWS(frame: string | Uint8Array | ArrayBuffer | object): FrigateMessage {
  const env = parseJSON('websocket frame', frame);
  if (!isObj(env) || typeof env.topic !== 'string') {
    throw new SyntaxError('frigate: bad websocket frame');
  }
  const known = (TOPICS as readonly string[]).includes(env.topic);
  if (!known || env.payload === undefined || env.payload === null) {
    throw new UnhandledTopicError(env.topic, env.payload);
  }
  const payload = env.payload;
  return decodeTopic(env.topic, payload, env.payload);
}

/** Zones in `after` that the object was not in `before`, which is what most "person entered the driveway" rules want. */
export function zonesEntered(m: EventMessage): string[] {
  const seen = new Set(m.before?.entered_zones ?? []);
  const out: string[] = [];
  for (const z of m.after?.entered_zones ?? []) {
    if (!seen.has(z)) {
      out.push(z);
      seen.add(z);
    }
  }
  return out;
}

/** Whether this update raised the item to an alert (a new alert, or a detection that became one). */
export function becameAlert(m: ReviewMessage): boolean {
  return m.after?.severity === 'alert' && (m.type === 'new' || m.before?.severity !== 'alert');
}

/** The license plate score from whichever field Frigate filled in. */
export function plateScore(o: TrackedObject): number {
  const s = o.recognized_license_plate?.score ?? 0;
  return s > 0 ? s : (o.recognized_license_plate_score ?? 0);
}

/** Whether Frigate is still tracking the object or the activity is still going on. */
export function inProgress(x: { end_time: Timestamp | null | undefined }): boolean {
  return x.end_time === null || x.end_time === undefined || x.end_time === 0;
}

/** How long an event or review item lasted in milliseconds, or 0 while it is in progress. */
export function durationMs(x: { start_time: Timestamp; end_time: Timestamp | null | undefined }): number {
  if (inProgress(x)) return 0;
  return Math.round(((x.end_time as number) - x.start_time) * 1000);
}
