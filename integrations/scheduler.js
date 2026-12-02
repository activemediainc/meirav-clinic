/**
 * Merav clinic app – Google Calendar + Zoom scheduling module.
 *
 * Dependency-free ES module that runs in the browser (desktop and phone).
 *
 *   import { createScheduler } from './scheduler.js';
 *   const s = createScheduler({ mode: 'demo' });            // no real accounts
 *   const s = createScheduler({ mode: 'connector', zoomPersonalLink });  // inside a claude.ai Artifact (v1)
 *   const s = createScheduler({ mode: 'live', googleClientId, zoomFunctionUrl }); // standalone website (later)
 *   await s.connectGoogle();                                 // live mode only, shows Google sign-in
 *   const r = await s.scheduleSession({ client:{name,email}, start, durationMin, mode:'remote' });
 *   // r = { sessionId, calendarEventId, calendarLink, zoomMeetingId, zoomJoinUrl, invitedClient }
 *   await s.updateSession(r, { start, durationMin, mode });
 *   await s.cancelSession(r);
 *   const m = await s.scheduleSeries(input, { intervalWeeks: 1, count: 12 }); // one recurring event
 *   // m = same shape as r, for the series' master event; occurrences are instanceId(m.calendarEventId, start)
 *   await s.checkConflicts(start, durationMin);             // -> [{start,end}] busy slots
 *
 * Three backends, same interface:
 * - 'demo'      everything in memory, no accounts. For trying the flow.
 * - 'connector' (v1) runs inside a claude.ai Artifact. Artifact pages cannot fetch other
 *               hosts, so Google Calendar is reached through the viewer's claude.ai
 *               "Google Calendar" connector (Artifact `mcp` capability). Zoom: Merav's
 *               fixed personal meeting link (with waiting room) is put into each remote
 *               session. No Google Cloud project, no Zoom app.
 * - 'live'      standalone website. Direct Google OAuth + a per-session Zoom meeting via
 *               a small serverless function. More setup; use if the app leaves claude.ai.
 *
 * Design notes ('live')
 * - Google Calendar is called straight from the browser with a short-lived (1 hour)
 *   access token from Google Identity Services. Nothing is stored on a server.
 * - Zoom's API needs a secret and blocks browser calls, so Zoom goes through a tiny
 *   serverless function (see zoom-function/worker.js). The browser sends its Google
 *   token; the function checks it belongs to Merav before touching Zoom.
 * - Privacy: the calendar event title holds only the client's first name, and
 *   clinical notes never leave the app (they are not written to Google or Zoom).
 *
 * ASSUMPTIONS (marked so they can be changed):
 * - A1: Time zone is Asia/Jerusalem.
 * - A2: Default session length is 50 minutes.
 * - A3: Remote sessions use Zoom; in-person sessions use the clinic address as location.
 * - A4: The client is NOT invited (Roy's decision, 28 Nov 2026). Events go only to Merav's
 *       calendar; she sends the Zoom link herself. sendInvite:true per session overrides it.
 */

const DEFAULTS = {
  timeZone: 'Asia/Jerusalem',          // A1
  durationMin: 50,                      // A2
  clinicAddress: "מלצ'ט 35, תל אביב",   // A3 (Roy, 28 Nov 2026)
  calendarId: 'primary',
  titleTemplate: { he: 'פגישה טיפולית – {firstName}', en: 'Therapy session – {firstName}' },
  lang: 'he',
  reminderMinutes: [60 * 24, 60],       // email a day before, popup an hour before
};

const GOOGLE_SCOPES = 'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy email';
const CAL_API = 'https://www.googleapis.com/calendar/v3';

const TEXT = {
  he: {
    remoteDesc: (url, pwd) => `פגישה בזום\nקישור: ${url}${pwd ? `\nסיסמה: ${pwd}` : ''}`,
    inPersonDesc: (addr) => (addr ? `פגישה בקליניקה\n${addr}` : 'פגישה בקליניקה'),
    footer: 'לביטול או שינוי, נא ליצור קשר עם מירב.',
  },
  en: {
    remoteDesc: (url, pwd) => `Zoom session\nLink: ${url}${pwd ? `\nPasscode: ${pwd}` : ''}`,
    inPersonDesc: (addr) => (addr ? `In-person session\n${addr}` : 'In-person session'),
    footer: 'To cancel or reschedule, please contact Merav.',
  },
};

export class SchedulerError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.code = code;   // 'not_connected' | 'google_api' | 'zoom' | 'invalid_input' | 'auth'
    this.cause = cause;
  }
}

export function createScheduler(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  if (cfg.mode === 'connector') return createConnectorBackend(cfg);
  if (cfg.mode !== 'live') return createDemoBackend(cfg);
  if (!cfg.googleClientId) throw new SchedulerError('invalid_input', 'googleClientId is required in live mode');
  return createLiveBackend(cfg);
}

/* ------------------------------------------------------------------ helpers */

export function firstName(name = '') {
  return String(name).trim().split(/\s+/)[0] || '';
}

export function buildTitle(cfg, client) {
  const tpl = cfg.titleTemplate[cfg.lang] || cfg.titleTemplate.he;
  return tpl.replace('{firstName}', firstName(client.name)).replace('{name}', client.name || '');
}

function validate(input) {
  if (!input || !input.client || !input.client.name) throw new SchedulerError('invalid_input', 'client.name is required');
  const start = new Date(input.start);
  if (Number.isNaN(start.getTime())) throw new SchedulerError('invalid_input', 'start must be a valid date/time');
  if (!['in_person', 'remote'].includes(input.mode)) throw new SchedulerError('invalid_input', "mode must be 'in_person' or 'remote'");
  if (input.client.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.client.email)) {
    throw new SchedulerError('invalid_input', 'client.email is not a valid address');
  }
}

/** RRULE for a weekly series ("every Tuesday", "every other Tuesday"), ending after `count` sessions. */
export function seriesRule({ intervalWeeks = 1, count } = {}) {
  const n = Math.floor(Number(count));
  const every = Math.floor(Number(intervalWeeks)) || 1;
  if (!(n >= 1 && n <= 104)) throw new SchedulerError('invalid_input', 'count must be between 1 and 104');
  if (every < 1 || every > 8) throw new SchedulerError('invalid_input', 'intervalWeeks must be between 1 and 8');
  return `RRULE:FREQ=WEEKLY${every > 1 ? `;INTERVAL=${every}` : ''};COUNT=${n}`;
}

/** Google's id for one occurrence of a recurring timed event: <masterId>_<original start in UTC, YYYYMMDDTHHMMSSZ>.
 *  Calendar get/update/delete accept it, and changing or deleting it touches that occurrence only. */
export function instanceId(masterId, start) {
  return `${masterId}_${new Date(start).toISOString().replace(/\.\d{3}/, '').replace(/[-:]/g, '')}`;
}

function endOf(start, durationMin) {
  return new Date(new Date(start).getTime() + durationMin * 60000);
}

/** Builds the Google Calendar event resource. Exported for tests. */
export function buildEvent(cfg, s, zoom) {
  const t = TEXT[cfg.lang] || TEXT.he;
  const start = new Date(s.start);
  const end = endOf(start, s.durationMin);
  const desc = [s.mode === 'remote' && zoom ? t.remoteDesc(zoom.joinUrl, zoom.password) : t.inPersonDesc(cfg.clinicAddress), '', t.footer].join('\n');
  const event = {
    summary: buildTitle(cfg, s.client),
    description: desc,
    location: s.mode === 'remote' && zoom ? zoom.joinUrl : cfg.clinicAddress || undefined,
    start: { dateTime: start.toISOString(), timeZone: cfg.timeZone },
    end: { dateTime: end.toISOString(), timeZone: cfg.timeZone },
    visibility: 'private',
    guestsCanSeeOtherGuests: false,
    guestsCanInviteOthers: false,
    reminders: { useDefault: false, overrides: cfg.reminderMinutes.map((m, i) => ({ method: i === 0 ? 'email' : 'popup', minutes: m })) },
    extendedProperties: { private: { meiravApp: '1', sessionMode: s.mode, zoomMeetingId: zoom ? String(zoom.id) : '' } },
  };
  if (s.sendInvite && s.client.email) event.attendees = [{ email: s.client.email, displayName: s.client.name }];
  return event;
}

function normalize(input, cfg) {
  return {
    client: { name: input.client.name, email: input.client.email || '' },
    start: new Date(input.start).toISOString(),
    durationMin: Number(input.durationMin) || cfg.durationMin,
    mode: input.mode,
    sendInvite: input.sendInvite === true, // A4: off unless asked for
  };
}

/* ------------------------------------------------------------------ live backend */

function createLiveBackend(cfg) {
  let token = null; // { access_token, expiresAt } kept in memory only
  let tokenClient = null;
  const fetchFn = cfg.fetch || globalThis.fetch.bind(globalThis);

  async function loadGis() {
    if (globalThis.google?.accounts?.oauth2) return;
    await new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = 'https://accounts.google.com/gsi/client';
      el.async = true;
      el.onload = resolve;
      el.onerror = () => reject(new SchedulerError('auth', 'Could not load Google sign-in'));
      document.head.appendChild(el);
    });
  }

  function requestToken(prompt) {
    return new Promise((resolve, reject) => {
      tokenClient.callback = (resp) => {
        if (resp.error) return reject(new SchedulerError('auth', resp.error_description || resp.error));
        token = { access_token: resp.access_token, expiresAt: Date.now() + (resp.expires_in - 60) * 1000 };
        resolve();
      };
      tokenClient.error_callback = (e) => reject(new SchedulerError('auth', e?.message || 'Google sign-in was closed'));
      tokenClient.requestAccessToken({ prompt });
    });
  }

  async function connectGoogle({ hint } = {}) {
    await loadGis();
    tokenClient = google.accounts.oauth2.initTokenClient({ client_id: cfg.googleClientId, scope: GOOGLE_SCOPES, hint, callback: () => {} });
    await requestToken('consent');
    return true;
  }

  async function accessToken() {
    if (!tokenClient) throw new SchedulerError('not_connected', 'Connect Google first');
    if (!token || Date.now() > token.expiresAt) await requestToken(''); // silent refresh while signed in
    return token.access_token;
  }

  async function gcal(method, path, body, query = {}) {
    const qs = new URLSearchParams(query).toString();
    const res = await fetchFn(`${CAL_API}${path}${qs ? `?${qs}` : ''}`, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204 || res.status === 410) return null; // 410 = already deleted
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new SchedulerError('google_api', data.error?.message || `Google Calendar error ${res.status}`, data);
    return data;
  }

  async function zoom(method, path, body) {
    if (!cfg.zoomFunctionUrl) throw new SchedulerError('zoom', 'zoomFunctionUrl is not configured');
    const res = await fetchFn(`${cfg.zoomFunctionUrl.replace(/\/$/, '')}${path}`, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new SchedulerError('zoom', data.error || `Zoom error ${res.status}`, data);
    return data;
  }

  const createZoom = (s) => zoom('POST', '/meetings', { topic: buildTitle(cfg, s.client), start: s.start, durationMin: s.durationMin, timeZone: cfg.timeZone });
  const sendUpdates = (s) => (s.sendInvite && s.client.email ? 'all' : 'none');
  const calPath = (id = '') => `/calendars/${encodeURIComponent(cfg.calendarId)}/events${id ? `/${encodeURIComponent(id)}` : ''}`;

  async function scheduleSession(input) {
    validate(input);
    const s = normalize(input, cfg);
    const z = s.mode === 'remote' ? await createZoom(s) : null;
    let ev;
    try {
      ev = await gcal('POST', calPath(), buildEvent(cfg, s, z), { sendUpdates: sendUpdates(s) });
    } catch (e) {
      if (z) await zoom('DELETE', `/meetings/${z.id}`).catch(() => {}); // don't leave an orphan Zoom meeting
      throw e;
    }
    return result(s, ev, z);
  }

  async function scheduleSeries(input, rule) {
    validate(input);
    const s = normalize(input, cfg);
    const ev = await gcal('POST', calPath(), { ...buildEvent(cfg, s, null), recurrence: [seriesRule(rule)] }, { sendUpdates: sendUpdates(s) });
    return result(s, ev, null);
  }

  async function updateSession(prev, changes) {
    const s = normalize({ ...prev.session, ...changes, client: { ...prev.session.client, ...(changes.client || {}) } }, cfg);
    validate(s);
    let z = prev.zoomMeetingId ? { id: prev.zoomMeetingId, joinUrl: prev.zoomJoinUrl, password: prev.zoomPassword } : null;
    if (s.mode === 'remote' && !z) z = await createZoom(s);
    else if (s.mode === 'remote' && z) await zoom('PATCH', `/meetings/${z.id}`, { topic: buildTitle(cfg, s.client), start: s.start, durationMin: s.durationMin, timeZone: cfg.timeZone });
    else if (s.mode === 'in_person' && z) { await zoom('DELETE', `/meetings/${z.id}`); z = null; }
    const ev = await gcal('PUT', calPath(prev.calendarEventId), buildEvent(cfg, s, z), { sendUpdates: sendUpdates(s) });
    return result(s, ev, z);
  }

  async function cancelSession(prev) {
    if (prev.zoomMeetingId) await zoom('DELETE', `/meetings/${prev.zoomMeetingId}`).catch((e) => { if (e.cause?.code !== 3001) throw e; });
    await gcal('DELETE', calPath(prev.calendarEventId), null, { sendUpdates: sendUpdates(prev.session) });
    return true;
  }

  async function checkConflicts(start, durationMin = cfg.durationMin) {
    const data = await gcal('POST', '/freeBusy', {
      timeMin: new Date(start).toISOString(),
      timeMax: endOf(start, durationMin).toISOString(),
      timeZone: cfg.timeZone,
      items: [{ id: cfg.calendarId }],
    });
    return data.calendars?.[cfg.calendarId]?.busy || [];
  }

  async function listUpcoming(days = 14) {
    const now = new Date();
    const data = await gcal('GET', calPath(), null, {
      timeMin: now.toISOString(), timeMax: new Date(now.getTime() + days * 864e5).toISOString(),
      singleEvents: 'true', orderBy: 'startTime', privateExtendedProperty: 'meiravApp=1',
    });
    return data.items || [];
  }

  function disconnect() {
    if (token && globalThis.google?.accounts?.oauth2) google.accounts.oauth2.revoke(token.access_token, () => {});
    token = null;
  }

  return { mode: 'live', connectGoogle, disconnect, isConnected: () => !!token, scheduleSession, scheduleSeries, updateSession, cancelSession, checkConflicts, listUpcoming };
}

function result(s, ev, z) {
  return {
    sessionId: ev.id,
    calendarEventId: ev.id,
    calendarLink: ev.htmlLink,
    zoomMeetingId: z ? String(z.id) : null,
    zoomJoinUrl: z ? z.joinUrl : null,
    zoomPassword: z ? z.password || null : null,
    zoomStartUrl: z ? z.startUrl || null : null,
    invitedClient: !!(s.sendInvite && s.client.email),
    session: s,
  };
}

/* ------------------------------------------------------------------ connector backend (v1) */

/** Local wall-clock "YYYY-MM-DDTHH:MM:SS" in cfg.timeZone (the connector wants no offset). */
export function localIso(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(date)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Arguments for the Google Calendar connector's create_event / update_event. Exported for tests. */
export function buildConnectorArgs(cfg, s, zoom) {
  const ev = buildEvent(cfg, s, zoom);
  const args = {
    summary: ev.summary,
    description: ev.description,
    startTime: localIso(s.start, cfg.timeZone),
    endTime: localIso(endOf(s.start, s.durationMin), cfg.timeZone),
    timeZone: cfg.timeZone,
    visibility: 'private',
    overrideReminders: ev.reminders.overrides,
    notificationLevel: s.sendInvite && s.client.email ? 'ALL' : 'NONE',
  };
  if (ev.location) args.location = ev.location;
  if (cfg.calendarId && cfg.calendarId !== 'primary') args.calendarId = cfg.calendarId;
  if (ev.attendees) {
    args.attendees = ev.attendees;
    args.guestPermissions = { guestsCanInviteOthers: false, guestsCanSeeGuests: false, guestsCanModify: false };
  }
  return args;
}

/** Reads id/link from the connector's reply. Verified 28 Nov 2026 with one test event (created
 *  and deleted in "Merav Work"): create_event returns the event at top level with `id`, `htmlLink`,
 *  and start/end as {dateTime (UTC), timeZone}. Other spellings are still accepted defensively. */
export function readEventReply(payload) {
  const p = (payload && (payload.event || payload.data || payload)) || {};
  const id = p.id || p.eventId || p.event_id;
  if (!id) throw new SchedulerError('google_api', 'Google Calendar did not return an event id');
  return { id, htmlLink: p.htmlLink || p.html_link || p.link || p.url || null };
}

const CONNECTOR = 'Google Calendar';
const CONNECTOR_ERRORS = {
  server_not_connected: 'connect_calendar',  // add Google Calendar in claude.ai Settings > Connectors
  needs_reauth: 'reconnect_calendar',
  not_in_manifest: 'calendar_not_allowed',
  approval_required: 'calendar_needs_approval',
  selection_required: 'choose_calendar_account',
};

function createConnectorBackend(cfg) {
  let mcpPromise = null;
  const getMcp = () => (mcpPromise ||= (cfg.mcp ? Promise.resolve(cfg.mcp) : globalThis.claude?.use?.('mcp') ?? Promise.resolve(null)));
  const personalZoom = () => (cfg.zoomPersonalLink ? { id: null, joinUrl: cfg.zoomPersonalLink, password: cfg.zoomPersonalPasscode || '' } : null);

  async function call(tool, input) {
    const mcp = await getMcp();
    if (!mcp) throw new SchedulerError('not_connected', 'This page cannot reach claude.ai connectors here');
    try {
      const r = await mcp.callTool(CONNECTOR, tool, input);
      return r.payload;
    } catch (e) {
      const err = new SchedulerError(e.code === 'tool_error' ? 'google_api' : 'not_connected', e.message || String(e), e);
      err.uiHint = CONNECTOR_ERRORS[e.code] || 'calendar_error';
      throw err;
    }
  }

  function check(s) {
    if (s.mode === 'remote' && !cfg.zoomPersonalLink) {
      throw new SchedulerError('zoom', 'Add your personal Zoom link in Settings before booking a remote session');
    }
  }

  async function scheduleSession(input) {
    validate(input);
    const s = normalize(input, cfg); check(s);
    const z = s.mode === 'remote' ? personalZoom() : null;
    const ev = readEventReply(await call('create_event', buildConnectorArgs(cfg, s, z)));
    return result(s, ev, z);
  }

  /** One recurring event for the whole series. A remote series starts with the personal link (if any);
   *  the app then gives each occurrence its own Zoom meeting with updateSession on its instanceId. */
  async function scheduleSeries(input, rule) {
    validate(input);
    const s = normalize(input, cfg);
    const z = s.mode === 'remote' ? personalZoom() : null;
    const args = { ...buildConnectorArgs(cfg, s, z), recurrenceData: [seriesRule(rule)] };
    const ev = readEventReply(await call('create_event', args));
    return result(s, ev, z);
  }

  async function updateSession(prev, changes) {
    const s = normalize({ ...prev.session, ...changes, client: { ...prev.session.client, ...(changes.client || {}) } }, cfg);
    validate(s); check(s);
    const z = s.mode === 'remote' ? personalZoom() : null;
    const args = buildConnectorArgs(cfg, s, z);
    delete args.attendees; delete args.guestPermissions;          // attendees are not re-sent on update
    if (!args.location) args.location = '';                        // clear old Zoom link when switching to in-person
    const payload = await call('update_event', { eventId: prev.calendarEventId, ...args });
    let ev;
    try { ev = readEventReply(payload); } catch { ev = { id: prev.calendarEventId, htmlLink: prev.calendarLink }; }
    return result(s, ev, z);
  }

  async function cancelSession(prev) {
    const level = prev.session?.sendInvite && prev.session?.client?.email ? 'ALL' : 'NONE';
    const args = { eventId: prev.calendarEventId, notificationLevel: level };
    if (cfg.calendarId && cfg.calendarId !== 'primary') args.calendarId = cfg.calendarId;
    await call('delete_event', args);
    return true;
  }

  /** Overlapping events in Merav's calendar (any event, not only the app's). */
  async function checkConflicts(start, durationMin = cfg.durationMin, excludeEventId = null) {
    const payload = await call('list_events', {
      startTime: localIso(start, cfg.timeZone), endTime: localIso(endOf(start, durationMin), cfg.timeZone), timeZone: cfg.timeZone, pageSize: 10,
      ...(cfg.calendarId && cfg.calendarId !== 'primary' ? { calendarId: cfg.calendarId } : {}),
    });
    const items = payload?.events || payload?.items || (Array.isArray(payload) ? payload : []);
    return items
      .filter((e) => e.status !== 'cancelled' && (!excludeEventId || e.id !== excludeEventId))
      .map((e) => ({ id: e.id, start: e.start?.dateTime || e.startTime || e.start, end: e.end?.dateTime || e.endTime || e.end, title: e.summary || '' }));
  }

  return {
    mode: 'connector',
    async connectGoogle() { await call('list_events', { pageSize: 1 }); return true; }, // first call asks the viewer to allow the connector
    disconnect: () => {},
    isConnected: () => true,
    scheduleSession, scheduleSeries, updateSession, cancelSession, checkConflicts,
    async listUpcoming() { return []; }, // the app's own db is the source of truth in v1
  };
}

/* ------------------------------------------------------------------ demo backend */

/** Behaves like the live backend but keeps everything in memory. No accounts needed. */
function createDemoBackend(cfg) {
  const events = new Map();
  let n = 0;
  const fakeZoom = () => {
    const id = String(80000000000 + Math.floor(Math.random() * 9999999999));
    return { id, joinUrl: `https://zoom.us/j/${id}?pwd=demo`, password: String(100000 + Math.floor(Math.random() * 899999)) };
  };
  const wait = () => new Promise((r) => setTimeout(r, 250));

  async function save(s, id, z) {
    const ev = { id, htmlLink: `#demo-event-${id}`, ...buildEvent(cfg, s, z) };
    events.set(id, ev);
    return result(s, ev, z);
  }

  return {
    mode: 'demo',
    connectGoogle: async () => true,
    disconnect: () => {},
    isConnected: () => true,
    async scheduleSession(input) {
      validate(input); await wait();
      const s = normalize(input, cfg);
      return save(s, `demo${++n}`, s.mode === 'remote' ? fakeZoom() : null);
    },
    async scheduleSeries(input, rule) {
      validate(input); seriesRule(rule); await wait();
      const s = normalize(input, cfg); const id = `demo${++n}`; const every = (Number(rule?.intervalWeeks) || 1) * 7 * 864e5;
      for (let i = 0; i < Number(rule?.count); i++) {
        const si = { ...s, start: new Date(new Date(s.start).getTime() + i * every).toISOString() };
        events.set(instanceId(id, si.start), { id: instanceId(id, si.start), recurringEventId: id, htmlLink: `#demo-event-${id}`, ...buildEvent(cfg, si, null) });
      }
      return result(s, { id, htmlLink: `#demo-event-${id}` }, null);
    },
    async updateSession(prev, changes) {
      const s = normalize({ ...prev.session, ...changes, client: { ...prev.session.client, ...(changes.client || {}) } }, cfg);
      validate(s); await wait();
      let z = prev.zoomMeetingId ? { id: prev.zoomMeetingId, joinUrl: prev.zoomJoinUrl, password: prev.zoomPassword } : null;
      if (s.mode === 'remote' && !z) z = fakeZoom();
      if (s.mode === 'in_person') z = null;
      return save(s, prev.calendarEventId, z);
    },
    async cancelSession(prev) { await wait(); events.delete(prev.calendarEventId); return true; },
    async checkConflicts(start, durationMin = cfg.durationMin) {
      const a = new Date(start).getTime(); const b = endOf(start, durationMin).getTime();
      return [...events.values()]
        .filter((e) => new Date(e.start.dateTime).getTime() < b && new Date(e.end.dateTime).getTime() > a)
        .map((e) => ({ start: e.start.dateTime, end: e.end.dateTime }));
    },
    async listUpcoming() { return [...events.values()].sort((x, y) => x.start.dateTime.localeCompare(y.start.dateTime)); },
  };
}
