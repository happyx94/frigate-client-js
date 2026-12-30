import {
  FrigateClient,
  decodeMQTT,
  decodeWS,
  becameAlert,
  zonesEntered,
  isNotFound,
  TooLargeError,
  DEFAULT_MAX_RESPONSE_SIZE,
  isKnownSeverity,
  type TokenTransport,
  type ReviewSummary,
  type ReviewSummaryDay,
  type ReviewSummaryQuery,
  type TimelineEntry,
  type TimelineClass,
  type TimelineQuery,
  type Event,
  type ReviewSegment,
  type FrigateMessage,
  type TrackedObject,
  type ExportCase,
  type BatchExportResult,
  UnsupportedError,
  EXPORTS_UNASSIGNED,
} from 'frigate-client';

const c = new FrigateClient('http://frigate:5000', { fetch, user: 'viewer', password: 'x' });
const events: Event[] = await c.events({ cameras: ['front_door'], after: new Date(), hasSnapshot: true });
const end: number | null = events[0]!.end_time;
const rs: ReviewSegment[] = await c.reviews({ severity: 'alert' });
const jpg: Uint8Array = await c.eventSnapshot('id', { boundingBox: true }, { signal: AbortSignal.timeout(5000) });
const res = await c.eventClip('id');
const ab: ArrayBuffer = await res.arrayBuffer();
const msg: FrigateMessage = decodeMQTT('frigate', 'frigate/reviews', new Uint8Array());
if (msg.topic === 'reviews') {
  const b: boolean = becameAlert(msg.message);
  void b;
} else if (msg.topic === 'events') {
  const o: TrackedObject = msg.message.after;
  const z: string[] = zonesEntered(msg.message);
  const name: string | undefined = o.sub_label?.name;
  void [z, name];
}
const ws = decodeWS('{}');
// A newer Frigate's severity still type checks, and isKnownSeverity narrows it.
await c.reviews({ severity: 'critical' });
const sev = rs[0]?.severity;
if (isKnownSeverity(sev)) {
  const known: 'alert' | 'detection' = sev;
  void known;
}
const proxied = new FrigateClient('https://nvr.example.com:8971', {
  proxy: { secret: 's', user: { name: 'Remote-User', value: 'bot' } },
  headers: { 'CF-Access-Client-Id': 'id' },
});
const hdrs: Record<string, string> = proxied.requestHeaders();
// @ts-expect-error proxy user needs a name and a value
void new FrigateClient('http://f', { proxy: { user: { name: 'Remote-User' } } });
void hdrs;
try {
  await c.event('x');
} catch (e) {
  if (isNotFound(e)) console.log('gone');
  if (e instanceof TooLargeError) console.log(e.context, e.limit);
}
const capped = new FrigateClient('http://f', { maxResponseSize: DEFAULT_MAX_RESPONSE_SIZE * 2 });
const uncapped = new FrigateClient('http://f', { maxResponseSize: null });
void [capped, uncapped];
void [end, rs, jpg, ab, ws];

// Cookie mode is typed; anything else isn't.
const mode: TokenTransport = 'cookie';
const cookieClient = new FrigateClient('https://nvr.example.com:8971', { fetch, token: 'a.b.c', tokenTransport: mode });
const cookieHeaders: Record<string, string> = cookieClient.requestHeaders();
void cookieHeaders;
// @ts-expect-error not a token transport
new FrigateClient('https://nvr.example.com:8971', { fetch, tokenTransport: 'jwt' });

// Exports.
import { ExportFailedError, ExportTimeoutError, type Export, type ExportJob, type ExportOptions, type ResponseLike, type WaitOptions } from 'frigate-client';
const exportOpts: ExportOptions = { name: 'Porch', timelapse: true };
const waitOpts: WaitOptions = { intervalMs: 500, timeoutMs: 60_000, signal: AbortSignal.timeout(90_000) };
const exportId: string = await cookieClient.startExport('front_door', new Date(Date.now() - 60_000), new Date(), exportOpts);
const done: Export = await cookieClient.waitForExport(exportId, waitOpts);
const job: ExportJob = await cookieClient.exportJob(exportId);
const video: ResponseLike = await cookieClient.exportVideo(done);
const videoURL: string = cookieClient.exportVideoURL(done);
try {
  await cookieClient.deleteExport(done.id);
} catch (e) {
  if (e instanceof ExportFailedError) console.log(e.id, e.status, e.serverMessage);
  if (e instanceof ExportTimeoutError) console.log(e.id, e.message);
}
void [job.status, video, videoURL];
const kases: ExportCase[] = await c.exportCases();
const batch: BatchExportResult = await c.startExports([{ camera: 'cam', start: new Date(), end: 1700000060 }], { newCaseName: 'Porch' });
const inCase = await c.findExports({ caseId: batch.export_case_id ?? EXPORTS_UNASSIGNED, cameras: ['cam'] });
const caseId: string | null | undefined = inCase[0]?.case_id;
const thumb: string | undefined = c.exportThumbnailURL(inCase[0]!);
await c.assignExports(null, batch.export_ids);
await c.deleteExports(batch.export_ids);
try {
  await c.exportCase('x');
} catch (e) {
  if (e instanceof UnsupportedError) console.log(e.feature, e.cause);
}
void [kases, caseId, thumb];
const summary: ReviewSummary = await c.reviewSummary({ cameras: ['cam'], timezone: 'Europe/Berlin' });
const firstDay: ReviewSummaryDay | undefined = summary.days[0];
const alerts: number = summary.last24Hours.total_alert;
const tl: TimelineEntry[] = await c.timeline({ sourceIds: ['e1'], limit: 10 });
const cls: TimelineClass | undefined = tl[0]?.class_type;
const tq: TimelineQuery = { camera: 'cam' };
const sq: ReviewSummaryQuery = { zones: ['yard'] };
const names: string[] = [...(await c.labels('cam')), ...(await c.subLabels(true)), ...(await c.recognizedLicensePlates())];
await c.setRecognizedLicensePlate('e1', 'ABC123', 0.9);
await c.deleteReviews(['r1']);
void [firstDay, alerts, cls, tq, sq, names];
