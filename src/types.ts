/**
 * A Frigate time: Unix seconds with a fractional part, as Frigate sends it.
 * Use {@link toDate} to get a Date.
 */
export type Timestamp = number;

/**
 * A label with the score it was recognized with, such as a sub label or a license plate.
 * Frigate sends these as `["name", score]` in MQTT and websocket messages.
 */
export interface ScoredName {
  name: string;
  score: number;
}

/** A sub-object Frigate saw on a tracked object, such as a face or a license plate. */
export interface Attribute {
  label: string;
  box: number[];
  score: number;
}

/**
 * How Frigate ranks a review item. A value this version doesn't list, from a newer Frigate, comes
 * through as the string Frigate sent. `isKnownSeverity` tells them apart.
 */
export type Severity = 'alert' | 'detection' | (string & {});

/** A tracked object as stored by Frigate and returned by `/api/events`. Also exported as `FrigateEvent`. */
export interface Event {
  id: string;
  camera: string;
  label: string;
  sub_label: string | null;
  start_time: Timestamp;
  /** null while the object is still tracked */
  end_time: Timestamp | null;
  false_positive: boolean | null;
  zones: string[];
  /** @deprecated Frigate 0.18 no longer fills this in. Use `eventThumbnail`. */
  thumbnail?: string | null;
  has_clip: boolean;
  has_snapshot: boolean;
  retain_indefinitely: boolean;
  plus_id: string | null;
  model_hash?: string | null;
  model_type?: string | null;
  detector_type?: string | null;
  data: EventData;
}

/**
 * The `data` object of an {@link Event}. Boxes and regions are relative to the frame (0 to 1),
 * as `[x, y, width, height]`.
 */
export interface EventData {
  /** "object" for detections, "api" for manual events */
  type?: string;
  box?: number[];
  region?: number[];
  score?: number;
  top_score?: number;
  attributes?: Attribute[];
  sub_label_score?: number;
  recognized_license_plate?: string;
  recognized_license_plate_score?: number;
  /** set by GenAI or `setDescription` */
  description?: string;
  average_estimated_speed?: number;
  velocity_angle?: number;
  max_severity?: Severity;
  path_data?: unknown;
  [key: string]: unknown;
}

/** A review item: a stretch of activity on one camera that Frigate grouped into an alert or a detection. */
export interface ReviewSegment {
  id: string;
  camera: string;
  start_time: Timestamp;
  /** null while the activity is ongoing */
  end_time: Timestamp | null;
  severity: Severity;
  /** path inside the Frigate container */
  thumb_path: string;
  data: ReviewData;
  /** Per user. Only the REST API sets it, MQTT messages do not. */
  has_been_reviewed?: boolean;
}

/** The `data` object of a review item. */
export interface ReviewData {
  /** event IDs */
  detections: string[];
  /** labels */
  objects: string[];
  verified_objects?: string[];
  sub_labels: string[];
  zones: string[];
  audio: string[];
  thumb_time?: Timestamp;
  /** GenAI review summary, when enabled */
  metadata?: unknown;
  [key: string]: unknown;
}

/** One recording segment from `/api/<camera>/recordings`. */
export interface Recording {
  id: string;
  start_time: Timestamp;
  end_time: Timestamp;
  /** seconds */
  duration: number;
  /** MiB */
  segment_size: number;
  motion: number;
  objects: number;
  /** Frigate 0.18 and later. Left out when Frigate sends none or null. */
  motion_heatmap?: unknown;
  [key: string]: unknown;
}

/** One day from `recordingsSummary`. */
export interface RecordingSummaryDay {
  /** YYYY-MM-DD in the requested time zone */
  day: string;
  /** events with a clip in the recorded hours of that day */
  events: number;
  /** hours with recordings, newest first (a DST change can reorder them) */
  hours: RecordingSummaryHour[];
  [key: string]: unknown;
}

/** One hour of a `RecordingSummaryDay`. */
export interface RecordingSummaryHour {
  /** "00" to "23" */
  hour: string;
  events: number;
  /** sum of segment motion */
  motion: number;
  /** sum of segment objects */
  objects: number;
  /** seconds recorded */
  duration: number;
  [key: string]: unknown;
}

/** Alert and detection counts from `reviewSummary`. Reviewed counts are for the current user. */
export interface ReviewCounts {
  reviewed_alert: number;
  reviewed_detection: number;
  total_alert: number;
  total_detection: number;
  [key: string]: unknown;
}

/** One day from `reviewSummary`. */
export interface ReviewSummaryDay extends ReviewCounts {
  /** YYYY-MM-DD in the requested time zone */
  day: string;
}

/** Result of `reviewSummary`. */
export interface ReviewSummary {
  last24Hours: ReviewCounts;
  /** newest day first */
  days: ReviewSummaryDay[];
}

/** What a timeline entry records. */
export type TimelineClass =
  | 'visible'
  | 'entered_zone'
  | 'active'
  | 'stationary'
  | 'attribute'
  | 'gone'
  | 'heard'
  | 'external'
  | (string & {});

/** One entry from `timeline`. */
export interface TimelineEntry {
  timestamp: Timestamp;
  camera: string;
  /** `tracked_object`, `audio` or `api` (manual events) */
  source: string;
  /** the tracked object or event ID */
  source_id: string;
  class_type: TimelineClass;
  /** label, sub_label, box (relative), region, zones, attribute; depends on `class_type` */
  data: Record<string, unknown>;
  [key: string]: unknown;
}

/** A time range with no recordings, from `recordingGaps`. */
export interface RecordingGap {
  start_time: Timestamp;
  end_time: Timestamp;
  [key: string]: unknown;
}

/** A saved export from `exports` or `export`: an MP4 Frigate cut from a camera's recordings. */
export interface Export {
  /** such as `front_door_a1b2c3` */
  id: string;
  camera: string;
  /** friendly name shown in Frigate's UI */
  name: string;
  /** start of the exported range */
  date: Timestamp;
  /** path of the MP4 on the Frigate host; see `exportVideoURL` */
  video_path: string;
  thumb_path: string;
  /** true while Frigate is still writing the file */
  in_progress: boolean;
  /**
   * The export case the export is in, or null. The client fills this in from `export_case`, which
   * Frigate sends as an ID in lists and as the whole case for a single export. Cases need Frigate 0.18.
   */
  case_id?: string | null;
  /** as Frigate sends it; prefer `case_id` */
  export_case?: string | { id: string; [key: string]: unknown } | null;
  [key: string]: unknown;
}

/** A group of exports, for example all the clips about one incident. Frigate 0.18 and later. */
export interface ExportCase {
  id: string;
  name: string;
  description: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  [key: string]: unknown;
}

/** Frigate's answer to `startExports`. */
export interface BatchExportResult {
  /** the case the exports went into, or null */
  export_case_id: string | null;
  /** the exports that were queued */
  export_ids: string[];
  /** one per item, in request order */
  results: BatchExportItemResult[];
  [key: string]: unknown;
}

/** The result for one item of a `startExports` batch. */
export interface BatchExportItemResult {
  camera: string;
  export_id: string | null;
  success: boolean;
  status: string | null;
  error: string | null;
  item_index: number;
  client_item_id: string | null;
  [key: string]: unknown;
}

/** A queued or recent export job, from `exportJob` or `exportJobs`. Frigate 0.18 and later keep finished ones briefly. */
export interface ExportJob {
  id: string;
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled' | (string & {});
  camera: string;
  name?: string | null;
  start_time?: Timestamp | null;
  end_time?: Timestamp | null;
  error_message?: string | null;
  current_step?: string;
  progress_percent?: number;
  job_type?: string;
  export_case_id?: string | null;
  /** start of the range asked for */
  request_start_time?: Timestamp | null;
  /** end of the range asked for */
  request_end_time?: Timestamp | null;
  [key: string]: unknown;
}

/** The part of `/api/stats` that most tools look at. Other fields are kept as they come. */
export interface Stats {
  service: ServiceStats;
  cameras: Record<string, CameraStats>;
  detectors: Record<string, DetectorStats>;
  camera_fps?: number;
  process_fps?: number;
  skipped_fps?: number;
  detection_fps?: number;
  [key: string]: unknown;
}

export interface ServiceStats {
  /** seconds */
  uptime: number;
  version: string;
  latest_version?: string;
  last_updated?: Timestamp;
  /** keyed by mount path, sizes in MiB */
  storage: Record<string, { total: number; used: number; free: number; mount_type: string }>;
  [key: string]: unknown;
}

export interface CameraStats {
  camera_fps: number;
  process_fps: number;
  skipped_fps: number;
  detection_fps: number;
  detection_enabled?: boolean;
  pid?: number;
  capture_pid?: number;
  ffmpeg_pid?: number;
  audio_rms?: number;
  audio_dBFS?: number;
  [key: string]: unknown;
}

export interface DetectorStats {
  /** milliseconds */
  inference_speed: number;
  detection_start?: Timestamp;
  pid?: number;
  [key: string]: unknown;
}

/**
 * Live state of a tracked object in an {@link EventMessage}. Boxes and regions are pixels as
 * `[x1, y1, x2, y2]`, unlike the relative boxes in {@link EventData}.
 */
export interface TrackedObject {
  id: string;
  camera: string;
  frame_time: Timestamp;
  snapshot: Snapshot | null;
  label: string;
  /** normalized from a string, `[name, score]` or null */
  sub_label: ScoredName | null;
  top_score: number;
  false_positive: boolean;
  start_time: Timestamp;
  end_time: Timestamp | null;
  score: number;
  box: number[];
  area: number;
  ratio: number;
  region: number[];
  active: boolean;
  stationary: boolean;
  motionless_count: number;
  position_changes: number;
  pending_loitering?: boolean;
  current_zones: string[];
  entered_zones: string[];
  has_clip: boolean;
  has_snapshot: boolean;
  /** top score per attribute label seen so far, like `face` */
  attributes: Record<string, number>;
  current_attributes: Attribute[];
  max_severity?: Severity | null;
  current_estimated_speed?: number;
  average_estimated_speed?: number;
  velocity_angle?: number;
  /** normalized from a string, `[plate, score]` or null */
  recognized_license_plate?: ScoredName | null;
  recognized_license_plate_score?: number;
  [key: string]: unknown;
}

/** The best frame Frigate has kept for a tracked object so far. */
export interface Snapshot {
  frame_time: Timestamp;
  box: number[];
  area: number;
  region: number[];
  score: number;
  attributes: Attribute[];
}

/** A `frigate/events` message: one tracked object changed. */
export interface EventMessage {
  type: 'new' | 'update' | 'end';
  before: TrackedObject;
  after: TrackedObject;
}

/** A `frigate/reviews` message: a review item started, changed or ended. */
export interface ReviewMessage {
  type: 'new' | 'update' | 'end';
  before: ReviewSegment;
  after: ReviewSegment;
}

/** A `frigate/tracked_object_update` message. Which fields are set depends on `type`. */
export interface TrackedObjectUpdate {
  type: 'description' | 'face' | 'lpr' | 'classification' | (string & {});
  /** event ID of the tracked object */
  id: string;
  camera?: string;
  timestamp?: Timestamp;
  /** description */
  description?: string;
  /** face, lpr: known person or plate name */
  name?: string | null;
  /** face, lpr, classification */
  score?: number;
  /** lpr */
  plate?: string;
  /** lpr */
  plate_box?: number[];
  /** classification */
  model?: string;
  /** classification, sub label type */
  sub_label?: string;
  /** classification, attribute type */
  attribute?: string;
  [key: string]: unknown;
}

/** A `frigate/triggers` message from a semantic search trigger. */
export interface TriggerMessage {
  name: string;
  camera: string;
  event_id: string;
  type: string;
  score: number;
}

/** The `frigate/available` payload. */
export type Availability = 'online' | 'stopped' | 'offline' | (string & {});

/** What {@link decodeMQTT} and {@link decodeWS} return for a topic they know. */
export type FrigateMessage =
  | { topic: 'events'; message: EventMessage }
  | { topic: 'reviews'; message: ReviewMessage }
  | { topic: 'tracked_object_update'; message: TrackedObjectUpdate }
  | { topic: 'triggers'; message: TriggerMessage }
  | { topic: 'available'; message: Availability };

/** Alias of {@link Event} that doesn't clash with the DOM Event type. */
export type FrigateEvent = Event;
