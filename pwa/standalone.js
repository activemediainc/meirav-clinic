/* Standalone runtime for the clinic app (outside claude.ai).
 *
 * The app was written for a claude.ai Artifact and talks to `window.claude.use("db" | "user" | "mcp")`.
 * This file provides the same small interface on a normal website:
 *  - db:   records are kept on the device (localStorage) so the app opens instantly and offline,
 *          and synced to one file in the hidden "app data" folder of the signed-in Google Drive.
 *          Only this app can see that folder. Each record carries a timestamp; on sync the newer
 *          copy of each record wins, and deletions are kept as markers so they sync too.
 *  - mcp:  "Google Calendar" tools are answered with direct Google Calendar API calls.
 *          "Zoom for Claude" tools go to the Zoom function (integrations/zoom-function) if configured.
 *  - user: a single user ("me"). Only Meirav uses the app.
 * Nothing here sends client data anywhere except the signed-in user's own Google account.
 */
(function () {
  if (window.claude) return; // running inside claude.ai: use the real thing

  const CFG = window.CLINIC_CONFIG || {};
  const TZ = 'Asia/Jerusalem';
  const SCOPES = [
    'openid', 'email',
    'https://www.googleapis.com/auth/drive.appdata',
    'https://www.googleapis.com/auth/calendar.events',
  ].join(' ');
  const LS = { book: 'clinic.book.v1', token: 'clinic.token', email: 'clinic.email', fileId: 'clinic.driveFileId', synced: 'clinic.lastSync' };
  const DATA_FILE = 'clinic-data.json';
  const he = () => (document.documentElement.lang || 'he') !== 'en' && (localStorage.getItem('lang') || 'he') !== 'en';
  const tr = (h, e) => (he() ? h : e);
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };

  /* ------------------------------------------------------------ Google sign-in */
  let token = (() => { try { const t = JSON.parse(lsGet(LS.token) || 'null'); return t && t.exp > Date.now() + 60000 ? t : null; } catch { return null; } })();
  let gisPromise = null, tokenClient = null;
  const hasToken = () => !!(token && token.exp > Date.now() + 60000);

  function loadGis() {
    return (gisPromise ||= new Promise((res, rej) => {
      if (window.google?.accounts?.oauth2) return res();
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
      s.onload = () => res(); s.onerror = () => { gisPromise = null; rej(new Error('Google sign-in could not load')); };
      document.head.appendChild(s);
    }));
  }

  /** Must be called from a click: Google opens a sign-in window. */
  async function signIn() {
    if (!CFG.googleClientId) throw new Error(tr('חסר מזהה התחברות של גוגל (Client ID) בהגדרות האתר.', 'Missing Google Client ID in config.js.'));
    await loadGis();
    return new Promise((resolve, reject) => {
      tokenClient = tokenClient || google.accounts.oauth2.initTokenClient({ client_id: CFG.googleClientId, scope: SCOPES, callback: () => {} });
      tokenClient.callback = async (r) => {
        if (r.error) return reject(new Error(r.error_description || r.error));
        if (!google.accounts.oauth2.hasGrantedAllScopes(r, ...SCOPES.split(' ').filter((s) => s.startsWith('https')))) {
          return reject(new Error(tr('צריך לאשר גישה גם ליומן וגם לדרייב.', 'Please allow both Calendar and Drive access.')));
        }
        token = { access_token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 };
        lsSet(LS.token, JSON.stringify(token));
        try {
          const u = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + token.access_token } }).then((x) => x.json());
          if (u.email) lsSet(LS.email, u.email);
        } catch {}
        resolve(token);
      };
      tokenClient.error_callback = (e) => reject(new Error(e?.message || tr('חלון ההתחברות נסגר.', 'The sign-in window was closed.')));
      const hint = lsGet(LS.email);
      tokenClient.requestAccessToken({ prompt: hint ? '' : 'consent', ...(hint ? { login_hint: hint } : {}) });
    });
  }
  function signOut() {
    if (token && window.google?.accounts?.oauth2) try { google.accounts.oauth2.revoke(token.access_token, () => {}); } catch {}
    token = null; lsSet(LS.token, null); updateBar();
  }

  async function gfetch(url, opts = {}) {
    if (!hasToken()) { const e = new Error('not signed in'); e.code = 'needs_reauth'; throw e; }
    const r = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + token.access_token, ...(opts.headers || {}) } });
    if (r.status === 401) { token = null; lsSet(LS.token, null); updateBar(); const e = new Error('Google sign-in expired'); e.code = 'needs_reauth'; throw e; }
    if (!r.ok) {
      let msg = r.status + '';
      try { const j = await r.json(); msg = j.error?.message || msg; } catch {}
      const e = new Error(msg); e.code = 'tool_error'; e.status = r.status; throw e;
    }
    return r.status === 204 ? null : r.json();
  }

  /* ------------------------------------------------------------ local store + Drive sync */
  // book.recs: { "clients/<id>": {t, d} | {t, del:true}, "settings": {t, d} }
  let book = (() => { try { return JSON.parse(lsGet(LS.book) || 'null') || { recs: {} }; } catch { return { recs: {} }; } })();
  const save = () => lsSet(LS.book, JSON.stringify(book));
  const listeners = { clients: new Set(), sessions: new Set(), payments: new Set(), settings: new Set() };
  const kindOf = (key) => key.split('/')[0];
  let clock = 0;
  const stamp = () => (clock = Math.max(Date.now(), clock + 1));

  function snapFor(kind) {
    if (kind === 'settings') {
      const r = book.recs.settings;
      return { exists: !!(r && !r.del), data: () => (r && r.d) || {}, metadata: { fromCache: false } };
    }
    const docs = [];
    for (const [k, r] of Object.entries(book.recs)) {
      if (r.del || kindOf(k) !== kind) continue;
      const id = k.slice(kind.length + 1);
      docs.push({ id, data: () => r.d });
    }
    return { docs, metadata: { fromCache: false } };
  }
  function emit(kinds) { for (const k of kinds) for (const cb of listeners[k]) try { cb(snapFor(k)); } catch (e) { console.warn(e); } }
  function write(key, rec) { book.recs[key] = rec; save(); emit([kindOf(key)]); scheduleSync(); }

  function merge(a, b) { // newest wins per record
    const out = { ...a };
    for (const [k, r] of Object.entries(b || {})) if (!out[k] || (r.t || 0) > (out[k].t || 0)) out[k] = r;
    return out;
  }
  const same = (x, y) => JSON.stringify(Object.entries(x).sort()) === JSON.stringify(Object.entries(y).sort());

  async function findFile() {
    let id = lsGet(LS.fileId);
    if (id) return id;
    const q = encodeURIComponent(`name='${DATA_FILE}' and trashed=false`);
    const j = await gfetch(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)&orderBy=modifiedTime desc`);
    id = j.files?.[0]?.id || null;
    if (id) lsSet(LS.fileId, id);
    return id;
  }
  async function upload(id, recs) {
    const body = JSON.stringify({ app: 'meirav-clinic', version: 1, savedAt: new Date().toISOString(), recs });
    if (id) {
      try {
        await gfetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
        return id;
      } catch (e) { if (e.status !== 404) throw e; lsSet(LS.fileId, null); }
    }
    const boundary = 'b' + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name: DATA_FILE, parents: ['appDataFolder'], mimeType: 'application/json' });
    const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
    const j = await gfetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart });
    lsSet(LS.fileId, j.id);
    return j.id;
  }

  let syncing = null, again = false, syncTimer = null, lastError = '';
  function scheduleSync(ms = 1500) { clearTimeout(syncTimer); syncTimer = setTimeout(() => sync(), ms); }
  async function sync() {
    if (!hasToken() || !navigator.onLine) { updateBar(); return; }
    if (syncing) { again = true; return syncing; }
    syncing = (async () => {
      setBar('sync');
      try {
        let id = await findFile();
        let remote = {};
        if (id) {
          try {
            const j = await gfetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
            remote = (j && j.recs) || {};
          } catch (e) { if (e.status === 404) { lsSet(LS.fileId, null); id = null; } else throw e; }
        }
        const merged = merge(book.recs, remote);
        if (!same(merged, book.recs)) {
          const kinds = new Set(Object.keys(merged).filter((k) => merged[k] !== book.recs[k]).map(kindOf));
          book.recs = merged; save(); emit([...kinds]);
        }
        if (!id || !same(merged, remote)) await upload(id, merged);
        lsSet(LS.synced, new Date().toISOString()); lastError = '';
      } catch (e) { console.warn('sync', e); lastError = e.message || String(e); }
      finally { syncing = null; updateBar(); if (again) { again = false; scheduleSync(200); } }
    })();
    return syncing;
  }
  addEventListener('online', () => scheduleSync(300));
  addEventListener('offline', () => updateBar());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleSync(300); });
  setInterval(() => { if (document.visibilityState === 'visible') sync(); }, 60000);
  addEventListener('storage', (e) => { // another tab of the app on this device
    if (e.key !== LS.book) return;
    try { book = JSON.parse(e.newValue || 'null') || { recs: {} }; emit(Object.keys(listeners)); } catch {}
  });

  function colRef(kind) {
    return {
      doc: (id) => ({
        set: async (d) => write(`${kind}/${id}`, { t: stamp(), d: JSON.parse(JSON.stringify(d)) }),
        delete: async () => write(`${kind}/${id}`, { t: stamp(), del: true }),
      }),
      onSnapshot(cb) { listeners[kind].add(cb); setTimeout(() => cb(snapFor(kind)), 0); return () => listeners[kind].delete(cb); },
    };
  }
  const db = {
    doc(path) {
      const last = path.split('/').pop();
      if (last === 'settings') return {
        set: async (d) => write('settings', { t: stamp(), d: JSON.parse(JSON.stringify(d)) }),
        onSnapshot(cb) { listeners.settings.add(cb); setTimeout(() => cb(snapFor('settings')), 0); return () => listeners.settings.delete(cb); },
      };
      return { collection: (name) => colRef(name) };
    },
  };

  /* ------------------------------------------------------------ Google Calendar (same tool names as the claude.ai connector) */
  function tzOffset(local, tz = TZ) { // "+02:00" for a wall-clock time in tz
    const guess = new Date(local + 'Z');
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(guess).map((x) => [x.type, x.value]));
    const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    const mins = Math.round((asUtc - guess.getTime()) / 60000);
    const sign = mins >= 0 ? '+' : '-', a = Math.abs(mins);
    return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
  }
  const rfc = (v, tz) => (!v ? v : /([zZ]|[+-]\d\d:?\d\d)$/.test(v) ? v : (v.length === 16 ? v + ':00' : v) + tzOffset(v.length === 16 ? v + ':00' : v, tz));
  const calUrl = (a, rest = '') => `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(a.calendarId || 'primary')}/events${rest}`;
  const sendUpdates = (a) => (a.notificationLevel === 'ALL' ? 'all' : 'none');
  function eventBody(a) {
    const b = {};
    for (const k of ['summary', 'description', 'location', 'visibility']) if (a[k] !== undefined) b[k] = a[k];
    if (a.startTime) b.start = { dateTime: a.startTime, timeZone: a.timeZone || TZ };
    if (a.endTime) b.end = { dateTime: a.endTime, timeZone: a.timeZone || TZ };
    if (a.overrideReminders) b.reminders = { useDefault: false, overrides: a.overrideReminders };
    if (a.attendees) b.attendees = a.attendees.map((x) => (typeof x === 'string' ? { email: x } : x));
    if (a.guestPermissions) Object.assign(b, a.guestPermissions);
    return b;
  }
  const calendarTools = {
    async list_events(a) {
      const q = new URLSearchParams({ singleEvents: 'true', maxResults: String(Math.min(a.pageSize || 250, 2500)), timeZone: a.timeZone || TZ });
      if (a.startTime) q.set('timeMin', rfc(a.startTime, a.timeZone || TZ));
      if (a.endTime) q.set('timeMax', rfc(a.endTime, a.timeZone || TZ));
      if (a.startTime) q.set('orderBy', 'startTime');
      if (a.pageToken) q.set('pageToken', a.pageToken);
      return gfetch(calUrl(a, '?' + q));
    },
    create_event: (a) => gfetch(calUrl(a, '?sendUpdates=' + sendUpdates(a)), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(eventBody(a)) }),
    update_event: (a) => gfetch(calUrl(a, `/${encodeURIComponent(a.eventId)}?sendUpdates=${sendUpdates(a)}`), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(eventBody(a)) }),
    delete_event: (a) => gfetch(calUrl(a, `/${encodeURIComponent(a.eventId)}?sendUpdates=${sendUpdates(a)}`), { method: 'DELETE' }),
  };

  /* ------------------------------------------------------------ Zoom (through integrations/zoom-function, optional) */
  async function zoomFetch(path, method, body) {
    if (!CFG.zoomFunctionUrl) { const e = new Error('not_connected'); e.code = 'not_connected'; throw e; }
    if (!hasToken()) { const e = new Error('Google sign-in expired'); e.code = 'needs_reauth'; throw e; }
    const r = await fetch(CFG.zoomFunctionUrl.replace(/\/$/, '') + path, { method, headers: { Authorization: 'Bearer ' + token.access_token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) { let m = 'Zoom ' + r.status; try { m = (await r.json()).error || m; } catch {} const e = new Error(m); e.code = 'tool_error'; throw e; }
    return r.status === 204 ? {} : r.json();
  }
  const zoomBody = (a) => ({ topic: a.topic, start: rfc(a.start_time, a.timezone || TZ), durationMin: a.duration, timeZone: a.timezone || TZ });
  const zoomTools = {
    meeting_create: (a) => zoomFetch('/meetings', 'POST', zoomBody(a)),
    meeting_update: (a) => zoomFetch('/meetings/' + a.meetingId, 'PATCH', zoomBody(a)),
    meeting_delete: (a) => zoomFetch('/meetings/' + a.meetingId, 'DELETE'),
  };

  const mcp = {
    async callTool(server, tool, args = {}) {
      const set = server === 'Google Calendar' ? calendarTools : server === 'Zoom for Claude' ? zoomTools : null;
      const fn = set && set[tool];
      if (!fn) { const e = new Error(`${server}/${tool} is not available here`); e.code = 'server_not_connected'; throw e; }
      if (!hasToken() && server === 'Google Calendar') { const e = new Error('not signed in'); e.code = 'needs_reauth'; throw e; }
      return { payload: await fn(args) };
    },
  };

  window.claude = {
    standalone: true,
    async use(name) {
      if (name === 'db') return db;
      if (name === 'user') return { id: async () => 'me' };
      if (name === 'mcp') return mcp;
      return null;
    },
  };
  window.clinicStandalone = { signIn, signOut, sync, hasToken, zoomReady: () => !!CFG.zoomFunctionUrl, patchTexts };
  function patchTexts(T) {
    Object.assign(T.he, {
      h_connect_calendar: 'צריך להתחבר לגוגל (הכפתור בראש המסך) כדי לסנכרן עם היומן.',
      h_reconnect_calendar: 'החיבור לגוגל פג. צריך להתחבר מחדש (הכפתור בראש המסך).',
      h_not_connected: 'צריך להתחבר לגוגל כדי לעבוד עם היומן.',
      h_calendar_not_allowed: 'אין הרשאה ליומן הזה. כדאי לבדוק את מזהה היומן בהגדרות.',
    });
    Object.assign(T.en, {
      h_connect_calendar: 'Sign in to Google (button at the top) to sync with the calendar.',
      h_reconnect_calendar: 'Your Google sign-in expired. Sign in again (button at the top).',
      h_not_connected: 'Sign in to Google to use the calendar.',
      h_calendar_not_allowed: "You don't have access to this calendar. Check the calendar ID in Settings.",
    });
  }

  /* ------------------------------------------------------------ sign-in bar and first-run screen */
  let bar, barState = '';
  function setBar(s) { barState = s; updateBar(); }
  function updateBar() {
    if (!document.body) return;
    if (!bar) {
      bar = document.createElement('div'); bar.id = 'clinic-sync-bar'; bar.setAttribute('role', 'status');
      document.body.appendChild(bar);
      bar.addEventListener('click', async (e) => {
        const b = e.target.closest('button'); if (!b) return;
        if (b.dataset.a === 'in') { try { await signIn(); gate(false); await sync(); } catch (err) { lastError = err.message; updateBar(); } }
        if (b.dataset.a === 'out') { if (confirm(tr('להתנתק מגוגל במכשיר הזה? הנתונים נשארים בדרייב.', 'Sign out of Google on this device? Your data stays in Drive.'))) signOut(); }
      });
    }
    const last = lsGet(LS.synced);
    let html;
    if (!hasToken()) {
      html = `<span>${tr('לא מחובר לגוגל: השינויים נשמרים במכשיר ויסונכרנו אחרי התחברות.', 'Not signed in to Google: changes stay on this device until you sign in.')}</span><button data-a="in">${tr('התחברות', 'Sign in')}</button>`;
      bar.className = 'warn';
    } else if (!navigator.onLine) {
      html = `<span>${tr('אין אינטרנט: השינויים נשמרים במכשיר ויסונכרנו כשהחיבור יחזור.', 'Offline: changes are kept on this device and will sync later.')}</span>`;
      bar.className = 'warn';
    } else if (lastError) {
      html = `<span>${tr('הסנכרון עם הדרייב נכשל', 'Drive sync failed')}: ${String(lastError).replace(/[<>&]/g, '')}</span><button data-a="in">${tr('התחברות מחדש', 'Sign in again')}</button>`;
      bar.className = 'warn';
    } else {
      html = `<span>${barState === 'sync' ? tr('מסנכרן…', 'Syncing…') : tr('מסונכרן עם הדרייב', 'Synced with Drive') + (last ? ' · ' + new Date(last).toLocaleTimeString(he() ? 'he-IL' : 'en-GB', { hour: '2-digit', minute: '2-digit' }) : '')}</span><button data-a="out" class="ghost">${tr('התנתקות', 'Sign out')}</button>`;
      bar.className = 'ok';
    }
    bar.innerHTML = html;
  }

  let gateEl = null;
  function gate(show) {
    if (!show) { gateEl?.remove(); gateEl = null; return; }
    gateEl = document.createElement('div'); gateEl.id = 'clinic-gate';
    gateEl.innerHTML = `<div class="card"><img src="icons/icon-192.png" alt="" width="72" height="72">
      <h1>${tr('הקליניקה של מירב', "Meirav's clinic")}</h1>
      <p>${tr('הנתונים נשמרים בתיקייה מוסתרת בגוגל דרייב שלך, ומסונכרנים בין הטלפון למחשב. רק את רואה אותם.', 'Your data is kept in a hidden folder in your own Google Drive and synced between phone and computer. Only you can see it.')}</p>
      <button data-a="in">${tr('התחברות עם גוגל', 'Sign in with Google')}</button>
      <p class="err" hidden></p>
      <button data-a="skip" class="ghost">${tr('המשך בלי להתחבר', 'Continue without signing in')}</button></div>`;
    document.body.appendChild(gateEl);
    gateEl.addEventListener('click', async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.a === 'skip') return gate(false);
      const err = gateEl.querySelector('.err');
      try { b.disabled = true; await signIn(); gate(false); await sync(); }
      catch (x) { err.hidden = false; err.textContent = x.message; }
      finally { b.disabled = false; }
    });
  }

  const css = document.createElement('style');
  css.textContent = `
  #clinic-sync-bar{position:fixed;inset-inline:0;top:0;z-index:50;display:flex;gap:10px;align-items:center;justify-content:center;
    padding:calc(env(safe-area-inset-top) + 4px) 12px 4px;font:500 .8rem var(--f-body,system-ui);color:var(--muted,#5a6966);background:var(--surface-2,#e8efec);border-bottom:1px solid var(--line,#d6dfdc)}
  #clinic-sync-bar.ok{display:none}
  #clinic-sync-bar.warn{color:var(--warn,#9a4f17);background:var(--warn-soft,#f7e5d6)}
  #clinic-sync-bar span{min-width:0}
  #clinic-sync-bar button{font:inherit;font-weight:600;border:1px solid currentColor;background:transparent;color:inherit;border-radius:999px;padding:3px 12px;cursor:pointer;white-space:nowrap}
  #clinic-sync-bar button.ghost{border-color:transparent;text-decoration:underline}
  body:has(#clinic-sync-bar.warn){padding-top:calc(env(safe-area-inset-top) + 34px)}
  #clinic-gate{position:fixed;inset:0;z-index:100;display:grid;place-items:center;padding:16px;background:var(--bg,#f3f6f5)}
  #clinic-gate .card{max-width:380px;width:100%;text-align:center;background:var(--surface,#fff);border:1px solid var(--line,#d6dfdc);border-radius:16px;padding:28px 22px;box-shadow:var(--shadow)}
  #clinic-gate img{border-radius:18px}
  #clinic-gate h1{font:700 1.4rem var(--f-display,system-ui);color:var(--ink,#1b2523);margin:14px 0 8px}
  #clinic-gate p{color:var(--muted,#5a6966);line-height:1.5;margin:0 0 18px}
  #clinic-gate button{display:block;width:100%;font:600 1rem var(--f-body,system-ui);border-radius:10px;padding:12px;cursor:pointer;border:0;background:var(--accent,#2c6b5f);color:var(--accent-ink,#fff)}
  #clinic-gate button.ghost{background:transparent;color:var(--muted,#5a6966);margin-top:8px;font-size:.9rem}
  #clinic-gate .err{color:var(--danger,#a32f2f);margin:12px 0 0}`;

  function start() {
    document.head.appendChild(css);
    updateBar();
    if (!lsGet(LS.synced) && !hasToken() && Object.keys(book.recs).length === 0) gate(true);
    if (hasToken()) scheduleSync(500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
