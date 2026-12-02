import assert from 'node:assert/strict';
import { createScheduler, buildConnectorArgs, localIso, seriesRule, instanceId } from './scheduler.js';

// demo
const d = createScheduler({ mode: 'demo' });
const r = await d.scheduleSession({ client: { name: 'דנה כהן', email: 'd@x.com' }, start: '2026-12-01T08:00:00Z', mode: 'remote' });
assert.ok(r.zoomJoinUrl); assert.equal(r.invitedClient, false);
assert.equal((await d.checkConflicts('2026-12-01T08:30:00Z', 30)).length, 1);
const r2 = await d.updateSession(r, { mode: 'in_person' }); assert.equal(r2.zoomJoinUrl, null);
await d.cancelSession(r2); assert.equal((await d.listUpcoming()).length, 0);

// local time
assert.equal(localIso('2026-12-01T08:00:00Z', 'Asia/Jerusalem'), '2026-12-01T10:00:00');
assert.equal(localIso('2026-07-01T08:00:00Z', 'Asia/Jerusalem'), '2026-07-01T11:00:00');

// connector
const calls = [];
const mcp = { async callTool(server, tool, input) { calls.push({ server, tool, input });
  if (tool === 'create_event') return { payload: { id: 'ev1', htmlLink: 'https://calendar.google.com/x' } };
  if (tool === 'list_events') return { payload: { events: [] } };
  return { payload: {} }; } };
const c = createScheduler({ mode: 'connector', mcp, zoomPersonalLink: 'https://zoom.us/j/123', clinicAddress: 'הרצל 1, תל אביב' });
await assert.rejects(createScheduler({ mode: 'connector', mcp }).scheduleSession({ client: { name: 'a' }, start: '2026-12-01T08:00:00Z', mode: 'remote' }), /Zoom/);
const s = await c.scheduleSession({ client: { name: 'דנה כהן', email: 'd@x.com' }, start: '2026-12-01T08:00:00Z', mode: 'remote' });
const a = calls[0].input;
assert.equal(calls[0].server, 'Google Calendar'); assert.equal(a.startTime, '2026-12-01T10:00:00'); assert.equal(a.endTime, '2026-12-01T10:50:00');
assert.equal(a.summary, 'פגישה טיפולית – דנה'); assert.equal(a.location, 'https://zoom.us/j/123'); assert.equal(a.attendees, undefined); assert.equal(a.notificationLevel, 'NONE');
assert.equal(s.calendarEventId, 'ev1'); assert.equal(s.zoomJoinUrl, 'https://zoom.us/j/123');
const u = await c.updateSession(s, { mode: 'in_person' });
assert.equal(calls[1].tool, 'update_event'); assert.equal(calls[1].input.eventId, 'ev1'); assert.equal(calls[1].input.location, 'הרצל 1, תל אביב'); assert.equal(u.zoomJoinUrl, null);
await c.cancelSession(u); assert.deepEqual(calls[2].input, { eventId: 'ev1', notificationLevel: 'NONE' });
// invite override
const inv = buildConnectorArgs({ ...{ timeZone: 'Asia/Jerusalem', titleTemplate: { he: '{firstName}' }, lang: 'he', reminderMinutes: [60], clinicAddress: '' } }, { client: { name: 'x', email: 'x@y.com' }, start: '2026-12-01T08:00:00Z', durationMin: 50, mode: 'in_person', sendInvite: true }, null);
assert.equal(inv.attendees[0].email, 'x@y.com'); assert.equal(inv.notificationLevel, 'ALL');
// error mapping
const bad = createScheduler({ mode: 'connector', mcp: { callTool: async () => { throw { code: 'server_not_connected', message: 'no' }; } } });
await assert.rejects(bad.scheduleSession({ client: { name: 'a' }, start: '2026-12-01T08:00:00Z', mode: 'in_person' }), (e) => e.uiHint === 'connect_calendar');
// conflicts use the configured calendar and skip the session's own event
const lc=[]; const cc = createScheduler({ mode:'connector', calendarId:'cal@group', zoomPersonalLink:'z', mcp:{ async callTool(sv,tool,input){ lc.push(input); return { payload:{ events:[{id:'own',start:{dateTime:'a'},end:{dateTime:'b'}},{id:'other',start:{dateTime:'a'},end:{dateTime:'b'}}] } }; } } });
const cf = await cc.checkConflicts('2026-12-01T08:00:00Z', 50, 'own');
assert.equal(lc[0].calendarId, 'cal@group'); assert.deepEqual(cf.map(x=>x.id), ['other']);
// recurring series
assert.equal(seriesRule({ count: 12 }), 'RRULE:FREQ=WEEKLY;COUNT=12');
assert.equal(seriesRule({ intervalWeeks: 2, count: 6 }), 'RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=6');
assert.throws(() => seriesRule({ count: 0 }), /count/);
assert.throws(() => seriesRule({ count: 500 }), /count/);
assert.equal(instanceId('abc123', '2026-12-08T08:00:00.000Z'), 'abc123_20261208T080000Z');
const rc = []; const rs = createScheduler({ mode: 'connector', zoomPersonalLink: 'https://zoom.us/j/9', mcp: { async callTool(sv, tool, input) { rc.push({ tool, input }); return { payload: { id: 'm1', htmlLink: 'L' } }; } } });
const m = await rs.scheduleSeries({ client: { name: 'דנה כהן' }, start: '2026-12-08T08:00:00Z', mode: 'remote', durationMin: 50 }, { intervalWeeks: 1, count: 10 });
assert.equal(rc[0].tool, 'create_event'); assert.deepEqual(rc[0].input.recurrenceData, ['RRULE:FREQ=WEEKLY;COUNT=10']);
assert.equal(rc[0].input.startTime, '2026-12-08T10:00:00'); assert.equal(m.calendarEventId, 'm1');
// an occurrence is updated by its instance id, which makes it an exception of that week only
await rs.updateSession({ ...m, calendarEventId: instanceId('m1', '2026-12-15T08:00:00Z') }, { start: '2026-12-15T09:00:00Z' });
assert.equal(rc[1].tool, 'update_event'); assert.equal(rc[1].input.eventId, 'm1_20261215T080000Z'); assert.equal(rc[1].input.startTime, '2026-12-15T11:00:00');
const ds = createScheduler({ mode: 'demo' });
const dm = await ds.scheduleSeries({ client: { name: 'a' }, start: '2026-12-08T08:00:00Z', mode: 'in_person' }, { intervalWeeks: 2, count: 3 });
assert.deepEqual((await ds.listUpcoming(400)).filter((e) => e.recurringEventId === dm.calendarEventId).map((e) => e.start.dateTime), ['2026-12-08T08:00:00.000Z', '2026-12-22T08:00:00.000Z', '2027-01-05T08:00:00.000Z']);
console.log('all tests passed');
