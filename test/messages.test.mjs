import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  decodeMQTT,
  decodeWS,
  UnhandledTopicError,
  zonesEntered,
  becameAlert,
  plateScore,
  toDate,
  toTimestamp,
  toScoredName,
  DEFAULT_TOPIC_PREFIX,
  isKnownSeverity,
} from 'frigate-client';

const fixture = (n) => readFileSync(new URL(`./fixtures/${n}`, import.meta.url));

test('decodeMQTT events from a Buffer', () => {
  const { topic, message: ev } = decodeMQTT(DEFAULT_TOPIC_PREFIX, 'frigate/events', fixture('mqtt_events.json'));
  assert.equal(topic, 'events');
  assert.equal(ev.type, 'update');
  assert.equal(ev.after.id, '1607123955.475377-mxklsc');
  assert.equal(ev.after.camera, 'front_door');
  assert.equal(ev.before.sub_label, null);
  assert.deepEqual(ev.after.sub_label, { name: 'John Smith', score: 0.79 });
  assert.equal(ev.after.end_time, null);
  assert.equal(ev.after.snapshot.score, 0.77546);
  assert.equal(ev.after.snapshot.box.length, 4);
  assert.equal(ev.after.attributes.face, 0.86);
  assert.equal(ev.after.current_attributes[0].label, 'face');
  assert.deepEqual(ev.after.recognized_license_plate, { name: 'ABC12345', score: 0 });
  assert.equal(plateScore(ev.after), 0.933451);
  assert.equal(ev.after.active, true);
  assert.equal(ev.after.position_changes, 2);
  assert.equal(ev.after.average_estimated_speed, 14.31);
  assert.equal(toDate(ev.after.start_time).getTime(), 1607123955475);
  assert.deepEqual(zonesEntered(ev), []);
});

test('plate and sub label as pairs', () => {
  const payload = JSON.stringify({
    type: 'new',
    before: {},
    after: { id: 'x', recognized_license_plate: ['7XYZ123', 0.91], sub_label: ['delivery', null], end_time: 1607123999.5 },
  });
  const { message } = decodeMQTT('frigate', 'frigate/events', payload);
  assert.deepEqual(message.after.recognized_license_plate, { name: '7XYZ123', score: 0.91 });
  assert.equal(plateScore(message.after), 0.91);
  assert.deepEqual(message.after.sub_label, { name: 'delivery', score: 0 });
  assert.equal(message.after.end_time, 1607123999.5);
});

test('zonesEntered keeps order and drops repeats', () => {
  const m = { type: 'update', before: { entered_zones: ['yard'] }, after: { entered_zones: ['yard', 'driveway', 'driveway', 'porch'] } };
  assert.deepEqual(zonesEntered(m), ['driveway', 'porch']);
});

test('decodeMQTT reviews with a trailing slash prefix', () => {
  const { message: rv } = decodeMQTT('frigate/', 'frigate/reviews', fixture('mqtt_reviews.json'));
  assert.equal(rv.type, 'update');
  assert.equal(rv.before.severity, 'detection');
  assert.equal(rv.after.severity, 'alert');
  assert.equal(becameAlert(rv), true);
  assert.equal(typeof rv.after.start_time, 'number');
});

test('becameAlert cases', () => {
  const alert = { severity: 'alert' };
  const det = { severity: 'detection' };
  assert.equal(becameAlert({ type: 'new', before: {}, after: alert }), true);
  assert.equal(becameAlert({ type: 'new', before: {}, after: det }), false);
  assert.equal(becameAlert({ type: 'update', before: det, after: alert }), true);
  assert.equal(becameAlert({ type: 'update', before: alert, after: alert }), false);
  assert.equal(becameAlert({ type: 'end', before: alert, after: alert }), false);
});

test('tracked_object_update, triggers and available', () => {
  const list = JSON.parse(fixture('mqtt_tracked_object_update.json'));
  const types = list.map((u) => decodeMQTT('frigate', 'frigate/tracked_object_update', JSON.stringify(u)).message);
  assert.deepEqual(types.map((t) => t.type), ['description', 'face', 'lpr', 'classification', 'classification']);
  assert.equal(types[1].name, 'John');
  assert.equal(types[1].timestamp, 1607123958.748393);
  assert.equal(types[2].plate, '123ABC');
  assert.deepEqual(types[2].plate_box, [917, 487, 1029, 529]);
  assert.equal(types[3].sub_label, 'delivery_person');
  assert.equal(types[4].attribute, 'yes');

  const tr = decodeMQTT('frigate', 'frigate/triggers', fixture('mqtt_triggers.json')).message;
  assert.equal(tr.name, 'car_trigger');
  assert.equal(tr.event_id, '1751565549.853251-b69j73');

  assert.deepEqual(decodeMQTT('frigate', 'frigate/available', new TextEncoder().encode('online\n')), { topic: 'available', message: 'online' });
});

test('unhandled topics and bad payloads', () => {
  for (const t of ['frigate/front_door/person', 'frigate/front_door/detect/state', 'other/events', 'frigate']) {
    assert.throws(() => decodeMQTT('frigate', t, '1'), (e) => e instanceof UnhandledTopicError && e.payload === '1' && e.topic === t);
  }
  assert.throws(() => decodeMQTT('frigate', 'frigate/events', '{'), (e) => e instanceof SyntaxError);
  assert.throws(() => decodeMQTT('frigate', 'frigate/events', '[]'), SyntaxError);
});

test('decodeWS with string, object and unknown payloads', () => {
  const inner = fixture('mqtt_reviews.json').toString();
  const r = decodeWS(JSON.stringify({ topic: 'reviews', payload: inner }));
  assert.equal(r.topic, 'reviews');
  assert.equal(becameAlert(r.message), true);

  const r2 = decodeWS({ topic: 'events', payload: JSON.parse(fixture('mqtt_events.json')) });
  assert.equal(r2.message.after.sub_label.name, 'John Smith');

  const r3 = decodeWS(new TextEncoder().encode(JSON.stringify({ topic: 'available', payload: 'online' })));
  assert.equal(r3.message, 'online');

  assert.throws(
    () => decodeWS('{"topic":"camera_activity","payload":"{\\"front_door\\":{}}"}'),
    (e) => e instanceof UnhandledTopicError && e.topic === 'camera_activity' && e.payload === '{"front_door":{}}',
  );
  assert.throws(() => decodeWS('nope'), SyntaxError);
  assert.throws(() => decodeWS({ topic: 'available', payload: 5 }), SyntaxError);
  assert.throws(() => decodeWS('{"payload":1}'), SyntaxError);
});

test('time and name helpers', () => {
  assert.equal(toTimestamp(1.5), 1.5);
  assert.equal(toTimestamp('1734567889.9'), 1734567889.9);
  assert.equal(toTimestamp('2024-12-19T00:24:49.900Z'), 1734567889.9);
  assert.equal(toTimestamp('2024-12-19T00:24:49.900'), 1734567889.9);
  assert.equal(toTimestamp('2024-12-18T19:24:49.900-05:00'), 1734567889.9);
  assert.equal(toTimestamp(new Date(1500)), 1.5);
  assert.equal(toTimestamp(''), null);
  assert.equal(toTimestamp(null), null);
  assert.equal(toTimestamp('garbage'), null);
  assert.equal(toTimestamp(Number.NaN), null);
  assert.equal(toDate(null), null);
  assert.equal(toDate(1607123955.475377).getTime(), 1607123955475);
  assert.deepEqual(toScoredName('Bob'), { name: 'Bob', score: 0 });
  assert.deepEqual(toScoredName(['Bob', 0.5]), { name: 'Bob', score: 0.5 });
  assert.equal(toScoredName(''), null);
  assert.equal(toScoredName([null, 0.5]), null);
  assert.equal(toScoredName(null), null);
});

test('decoders never throw anything but Error subclasses on junk', () => {
  const junk = ['', 'null', '1', '"x"', '{}', '{"before":5,"after":"x"}', '[1,2]', '{"after":{"snapshot":7}}'];
  for (const topic of ['events', 'reviews', 'tracked_object_update', 'triggers', 'available', 'x']) {
    for (const j of junk) {
      try {
        decodeMQTT('frigate', `frigate/${topic}`, j);
      } catch (e) {
        assert.ok(e instanceof Error, `${topic} ${j}`);
      }
      try {
        decodeWS(JSON.stringify({ topic, payload: j }));
      } catch (e) {
        assert.ok(e instanceof Error, `ws ${topic} ${j}`);
      }
    }
  }
});

test('a review severity this version does not know decodes as sent', () => {
  const msg = JSON.parse(fixture('mqtt_reviews.json').toString());
  msg.type = 'update';
  msg.after.severity = 'critical';
  const { message: rv } = decodeMQTT('frigate', 'frigate/reviews', JSON.stringify(msg));
  assert.equal(rv.after.severity, 'critical');
  assert.equal(isKnownSeverity(rv.after.severity), false);
  assert.equal(isKnownSeverity(rv.before.severity), true);
});
