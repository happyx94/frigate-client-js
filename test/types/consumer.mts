import {
  FrigateClient,
  decodeMQTT,
  decodeWS,
  becameAlert,
  zonesEntered,
  isNotFound,
  type Event,
  type ReviewSegment,
  type FrigateMessage,
  type TrackedObject,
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
// @ts-expect-error severity is a union
await c.reviews({ severity: 'high' });
try {
  await c.event('x');
} catch (e) {
  if (isNotFound(e)) console.log('gone');
}
void [end, rs, jpg, ab, ws];
