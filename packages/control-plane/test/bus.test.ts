import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentState } from '@dulystaff/contract';
import { createBus, type BusEvent } from '../src/bus.ts';
import { EVENT_BUFFER } from '../src/constants.ts';

const s: AgentState = {
  agentName: 'Otto', paused: false, lockedDown: false, pauseReason: null, ledgerBroken: null, sessionsRunning: 0, sessionCap: 5,
  claudeSignedIn: true, tunnelConnected: true, heartbeatAt: null, planWeek: null, notices: [],
};
const ids = (r: ReturnType<ReturnType<typeof createBus>['since']>) => (r as { events: BusEvent[] }).events.map((e) => e.id);

test('IDs rise and since() returns what came after', () => {
  const bus = createBus(3); bus.publish('state', s); bus.publish('state', s);
  assert.deepEqual(ids(bus.since(`${bus.bootId}.1`)), [`${bus.bootId}.2`]);
});

test('an event has its ID, its name and its data', () => {
  const bus = createBus(); bus.publish('state', s);
  const [e] = (bus.since(`${bus.bootId}.0`) as { events: BusEvent[] }).events;
  assert.deepEqual(e, { id: `${bus.bootId}.1`, name: 'state', data: s });
});

test('an ID older than the buffer asks for a reload', () => {
  const bus = createBus(3);
  for (let i = 0; i < 5; i++) bus.publish('state', s);
  assert.deepEqual(bus.since(`${bus.bootId}.1`), { reload: 'too_old' });
});

test('the oldest ID the buffer can still continue from is the one just before its first event', () => {
  const bus = createBus(3);
  for (let i = 0; i < 5; i++) bus.publish('state', s); // keeps .3 .4 .5
  assert.deepEqual(ids(bus.since(`${bus.bootId}.2`)), [3, 4, 5].map((n) => `${bus.bootId}.${n}`));
  assert.deepEqual(bus.since(`${bus.bootId}.1`), { reload: 'too_old' });
});

test('an ID from another boot asks for a reload', () => {
  const bus = createBus();
  assert.deepEqual(bus.since('other.4'), { reload: 'restarted' });
});

test('an ID that is not one of ours, or that is ahead of us, asks for a reload', () => {
  const bus = createBus(); bus.publish('state', s);
  for (const bad of ['', 'garbage', `${bus.bootId}.`, `${bus.bootId}.x`, `${bus.bootId}.-1`, `${bus.bootId}.9`])
    assert.deepEqual(bus.since(bad), { reload: 'restarted' }, bad);
});

test('no ID has nothing to replay, and the newest ID has nothing after it', () => {
  const bus = createBus(); bus.publish('state', s);
  assert.deepEqual(bus.since(null), { events: [] });
  assert.deepEqual(bus.since(`${bus.bootId}.1`), { events: [] });
});

test('every boot has its own ID', () => {
  assert.notEqual(createBus().bootId, createBus().bootId);
  assert.doesNotMatch(createBus().bootId, /\./);
});

test('the default buffer keeps the last EVENT_BUFFER events', () => {
  const bus = createBus();
  for (let i = 0; i < EVENT_BUFFER + 5; i++) bus.publish('state', s);
  assert.deepEqual(bus.since(`${bus.bootId}.1`), { reload: 'too_old' });
  assert.equal(ids(bus.since(`${bus.bootId}.5`)).length, EVENT_BUFFER);
});

test('a subscriber hears each event until it unsubscribes', () => {
  const bus = createBus(); const heard: string[] = [];
  const off = bus.subscribe((e) => heard.push(e.id));
  bus.publish('state', s); off(); bus.publish('state', s);
  assert.deepEqual(heard, [`${bus.bootId}.1`]);
});

test('a subscriber that throws does not stop the publisher or the other subscribers', () => {
  const bus = createBus(); const heard: string[] = [];
  bus.subscribe(() => { throw new Error('closed socket'); });
  bus.subscribe((e) => heard.push(e.id));
  bus.publish('state', s);
  assert.deepEqual(heard, [`${bus.bootId}.1`]);
  assert.equal(ids(bus.since(`${bus.bootId}.0`)).length, 1);
});

test('lastId() is the ID of the newest event, and one the bus can continue from', () => {
  const bus = createBus();
  assert.equal(bus.lastId(), `${bus.bootId}.0`);
  assert.deepEqual(bus.since(bus.lastId()), { events: [] });
  bus.publish('state', s); bus.publish('state', s);
  assert.equal(bus.lastId(), `${bus.bootId}.2`);
  assert.deepEqual(bus.since(bus.lastId()), { events: [] });
});

test('lastId() still counts events the buffer has dropped', () => {
  const bus = createBus(3);
  for (let i = 0; i < 5; i++) bus.publish('state', s);
  assert.equal(bus.lastId(), `${bus.bootId}.5`);
  assert.deepEqual(bus.since(bus.lastId()), { events: [] });
});

test('the event name types the data', () => {
  const bus = createBus();
  // @ts-expect-error a state event carries an AgentState, not a reload reason
  bus.publish('state', { reason: 'too_old' });
  bus.publish('reload', { reason: 'too_old' });
  assert.deepEqual((bus.since(`${bus.bootId}.0`) as { events: BusEvent[] }).events.map((e) => e.name), ['state', 'reload']);
});
