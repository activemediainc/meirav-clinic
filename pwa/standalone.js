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
 *  - user: a single user ("me"). Only Merav uses the app.
 *  - Quick unlock: when the helper worker has it switched on, Merav signs in to Google once and
 *    makes a passkey (Face ID, Touch ID, Windows Hello, fingerprint or a security key). After
 *    that, an expired Google sign-in is renewed with the passkey alone. The Google refresh token
 *    stays sealed inside the worker's "vault"; this device only keeps the sealed copy and the
 *    passkey's public key. Details: integrations/zoom-function/worker.js.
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
  const LS = { book: 'clinic.book.v1', token: 'clinic.token', email: 'clinic.email', fileId: 'clinic.driveFileId', synced: 'clinic.lastSync',
    vault: 'clinic.passkey.vault', pkey: 'clinic.passkey.key', declined: 'clinic.passkey.declined', wantPk: 'clinic.passkey.want', authOn: 'clinic.auth.server' };
  const WORKER = (CFG.authUrl || CFG.zoomFunctionUrl || '').replace(/\/$/, '');
  const DATA_FILE = 'clinic-data.json';
  const he = () => (document.documentElement.lang || 'he') !== 'en' && (localStorage.getItem('lang') || 'he') !== 'en';
  const tr = (h, e) => (he() ? h : e);
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };

  /* ------------------------------------------------------------ Google sign-in */
  let token = (() => { try { const t = JSON.parse(lsGet(LS.token) || 'null'); return t && t.exp > Date.now() + 60000 ? t : null; } catch { return null; } })();
  let gisPromise = null, tokenClient = null;
  const hasToken = () => !!(token && token.exp > Date.now() + 60000);

  function setToken(accessToken, expiresIn) {
    token = { access_token: accessToken, exp: Date.now() + (Number(expiresIn) || 3600) * 1000 };
    lsSet(LS.token, JSON.stringify(token));
  }
  const NEEDED = SCOPES.split(' ').filter((s) => s.startsWith('https'));

  /* ---- server sign-in + passkey unlock (through the helper worker) */
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  let serverAuthP = null;
  /** Is the worker's sign-in switched on? Remembered so the answer is known offline too. */
  function serverAuth() {
    if (!WORKER) return Promise.resolve(false);
    return (serverAuthP ||= fetch(WORKER + '/auth/status', { cache: 'no-store' }).then((r) => r.json())
      .then((j) => { lsSet(LS.authOn, j.enabled ? '1' : null); return !!j.enabled; })
      .catch(() => lsGet(LS.authOn) === '1'));
  }
  const serverAuthKnown = () => lsGet(LS.authOn) === '1';
  async function post(path, body) {
    const r = await fetch(WORKER + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}), cache: 'no-store' });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || 'error ' + r.status); e.status = r.status; e.code = j.error; throw e; }
    return j;
  }
  const passkeyCapable = () => !!(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
  const pkey = () => { try { return JSON.parse(lsGet(LS.pkey) || 'null'); } catch { return null; } };
  const unlockOn = () => !!(lsGet(LS.vault) && pkey() && passkeyCapable());
  let ticket = null; // in memory only: lets a passkey be bound to this sign-in for 15 minutes

  /** Back from Google through the worker: trade the sealed hand-off for a token. */
  async function finishServerSignIn() {
    const m = location.hash.match(/^#(auth|auth_error)=([^&]*)/);
    if (!m) return;
    history.replaceState(null, '', location.pathname + location.search);
    if (m[1] === 'auth_error') {
      const code = decodeURIComponent(m[2]);
      authError = code === 'wrong_account'
        ? tr('החשבון הזה לא מורשה. צריך להתחבר עם החשבון של מירב.', "This account isn't allowed. Sign in with Merav's account.")
        : code === 'access_denied' ? tr('ההתחברות בוטלה.', 'Sign-in was cancelled.') : tr('ההתחברות לגוגל לא הצליחה. כדאי לנסות שוב.', "Google sign-in didn't work. Please try again.");
      return;
    }
    try {
      const r = await post('/auth/redeem', { handoff: m[2] });
      const granted = String(r.scope || '').split(' ');
      if (r.scope && !NEEDED.every((s) => granted.includes(s))) {
        authError = tr('צריך לאשר גישה גם ליומן וגם לדרייב.', 'Please allow both Calendar and Drive access.');
        return;
      }
      setToken(r.access_token, r.expires_in);
      if (r.email) lsSet(LS.email, r.email);
      ticket = r.ticket ? { v: r.ticket, at: Date.now() } : null;
      const key = pkey();
      if (ticket && key) { // already has a passkey (Google had ended the old grant): re-bind quietly
        try { await enroll(key); } catch (e) { console.warn('re-enroll', e); }
      }
    } catch (e) { authError = tr('ההתחברות לגוגל לא הצליחה. כדאי לנסות שוב.', "Google sign-in didn't work. Please try again."); }
  }
  let authError = '';
  const authReady = finishServerSignIn(); // runs at once, so the app never sees the #auth part of the address

  async function enroll(key) {
    if (!ticket || Date.now() - ticket.at > 14 * 60 * 1000) throw Object.assign(new Error('ticket'), { code: 'ticket' });
    const r = await post('/auth/enroll', { ticket: ticket.v, publicKey: key.pk, alg: key.alg, credentialId: key.cid });
    lsSet(LS.pkey, JSON.stringify(key)); lsSet(LS.vault, r.vault); lsSet(LS.declined, null); lsSet(LS.wantPk, null);
    ticket = null;
  }
  /** Must be called from a click: the device asks for face, finger or PIN. */
  async function createPasskey() {
    const email = lsGet(LS.email) || 'merav';
    const cred = await navigator.credentials.create({ publicKey: {
      rp: { name: tr('הקליניקה של מירב', "Merav's clinic"), id: location.hostname },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: email, displayName: email },
      challenge: crypto.getRandomValues(new Uint8Array(32)), // binding is authorised by the Google sign-in ticket
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      attestation: 'none', timeout: 120000,
    } });
    const pk = cred.response.getPublicKey?.(), alg = cred.response.getPublicKeyAlgorithm?.();
    if (!pk || !(alg === -7 || alg === -257)) throw new Error(tr('הדפדפן הזה לא תומך בכניסה עם מפתח גישה.', "This browser can't use a passkey here."));
    await enroll({ cid: b64u(cred.rawId), pk: b64u(pk), alg });
  }

  let chal = null, chalP = null;
  /** Fetched ahead of the tap, because some browsers only show Face ID straight from a tap. */
  function prefetchChallenge() {
    if (!unlockOn() || !navigator.onLine) return Promise.resolve();
    if (chal && Date.now() - chal.at < 2 * 60 * 1000) return Promise.resolve();
    return (chalP ||= post('/auth/challenge').then((r) => { chal = { v: r.challenge, at: Date.now() }; }).catch(() => {}).finally(() => { chalP = null; }));
  }
  /** Must be called from a click. Returns 'ok' (Google renewed) or 'local' (offline: device check only). */
  async function unlock() {
    const key = pkey(), vault = lsGet(LS.vault);
    let c = chal && Date.now() - chal.at < 4 * 60 * 1000 ? chal.v : null;
    chal = null;
    if (!c && navigator.onLine) { await prefetchChallenge(); c = chal?.v || null; chal = null; }
    const a = await navigator.credentials.get({ publicKey: {
      challenge: c ? unb64u(c) : crypto.getRandomValues(new Uint8Array(32)), rpId: location.hostname,
      allowCredentials: [{ type: 'public-key', id: unb64u(key.cid) }], userVerification: 'required', timeout: 60000,
    } });
    if (!c) return 'local';
    try {
      const r = await post('/auth/unlock', { vault, credentialId: b64u(a.rawId), clientDataJSON: b64u(a.response.clientDataJSON), authenticatorData: b64u(a.response.authenticatorData), signature: b64u(a.response.signature) });
      setToken(r.access_token, r.expires_in);
      if (r.vault) lsSet(LS.vault, r.vault);
      refreshSettings();
      return 'ok';
    } catch (e) {
      if (e.code === 'reauth') { lsSet(LS.vault, null); throw Object.assign(new Error(tr('גוגל מבקשת להתחבר שוב פעם אחת. אחרי זה הכניסה המהירה תמשיך לעבוד.', 'Google needs you to sign in once more. Quick unlock keeps working after that.')), { code: 'reauth' }); }
      throw e;
    }
  }
  async function turnOffUnlock() {
    const vault = lsGet(LS.vault), key = pkey();
    lsSet(LS.vault, null); lsSet(LS.pkey, null); lsSet(LS.wantPk, null);
    if (vault) try { await post('/auth/forget', { vault }); } catch {}
    if (key) try { await PublicKeyCredential.signalUnknownCredential?.({ rpId: location.hostname, credentialId: key.cid }); } catch {}
  }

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
    if (await serverAuth()) {
      location.assign(WORKER + '/auth/start?hint=' + encodeURIComponent(lsGet(LS.email) || ''));
      return new Promise(() => {}); // the page is leaving for Google and comes back signed in
    }
    if (!CFG.googleClientId) throw new Error(tr('חסר מזהה התחברות של גוגל (Client ID) בהגדרות האתר.', 'Missing Google Client ID in config.js.'));
    await loadGis();
    return new Promise((resolve, reject) => {
      tokenClient = tokenClient || google.accounts.oauth2.initTokenClient({ client_id: CFG.googleClientId, scope: SCOPES, callback: () => {} });
      tokenClient.callback = async (r) => {
        if (r.error) return reject(new Error(r.error_description || r.error));
        if (!google.accounts.oauth2.hasGrantedAllScopes(r, ...NEEDED)) {
          return reject(new Error(tr('צריך לאשר גישה גם ליומן וגם לדרייב.', 'Please allow both Calendar and Drive access.')));
        }
        setToken(r.access_token, r.expires_in);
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
    if (token) fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'token=' + encodeURIComponent(token.access_token) }).catch(() => {});
    turnOffUnlock();
    token = null; lsSet(LS.token, null); updateBar(); refreshSettings();
  }
  /** Log out: save to Drive first, then sign out of Google, end quick unlock and clear this device. */
  async function logOut() {
    if (!confirm(tr('להתנתק? הנתונים נשמרים בגוגל דרייב ויימחקו מהמכשיר הזה. כדי לחזור, מתחברים שוב לגוגל.', 'Log out? Your data stays in Google Drive and is removed from this device. To come back, sign in to Google again.'))) return;
    if (hasToken() && navigator.onLine) { lastError = ''; await sync(); }
    const unsaved = !hasToken() || !navigator.onLine || !!lastError;
    if (unsaved && Object.keys(book.recs).length && !confirm(tr('לא הצלחתי לשמור עכשיו בדרייב. שינויים שעוד לא נשמרו יימחקו. להתנתק בכל זאת?', "Couldn't save to Drive just now. Changes that aren't saved yet will be lost. Log out anyway?"))) return;
    await push.disable().catch(() => {});
    signOut();
    for (const k of [LS.book, LS.fileId, LS.synced, LS.email, LS.declined]) lsSet(k, null);
    location.reload();
  }

  async function gfetch(url, opts = {}) {
    await authReady;
    if (!hasToken()) { updateBar(); const e = new Error('not signed in'); e.code = 'needs_reauth'; throw e; }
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

  /** Restore from a backup: many records in one save, one redraw and one sync. */
  function bulkWrite(ops) {
    const kinds = new Set();
    for (const o of ops) {
      if (o.kind === 'settings') {
        const cur = book.recs.settings;
        book.recs.settings = { t: stamp(), d: JSON.parse(JSON.stringify({ ...((cur && !cur.del && cur.d) || {}), ...o.d })) };
      } else {
        const { id, ...body } = o.d || {};
        book.recs[`${o.kind}/${o.id}`] = o.del ? { t: stamp(), del: true } : { t: stamp(), d: JSON.parse(JSON.stringify(body)) };
      }
      kinds.add(o.kind);
    }
    save(); emit([...kinds]); scheduleSync(300);
  }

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
    if (a.recurrenceData) b.recurrence = a.recurrenceData; // "every Tuesday" series (connector field name)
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
      await authReady;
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
  /* ------------------------------------------------------------ Notifications (Web Push through the helper worker)
   * The app builds the list of upcoming notifications; this part switches the device on or off and uploads the list.
   * Each device gets its own key from the worker when it is switched on (with Google sign-in), and uses it after that,
   * so the list stays up to date even when the hourly Google token has expired. */
  const PK = { dev: 'clinic.push.device', hash: 'clinic.push.hash', srv: 'clinic.push.server' };
  const pushDev = () => { try { return JSON.parse(lsGet(PK.dev) || 'null'); } catch { return null; } };
  const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  let keyP = null;
  const pushKey = () => (keyP ||= (WORKER ? fetch(WORKER + '/push/key', { cache: 'no-store' }).then((r) => r.json()) : Promise.resolve({ enabled: false }))
    .then((j) => { lsSet(PK.srv, j.enabled ? '1' : '0'); return j; })
    .catch(() => { keyP = null; return { enabled: lsGet(PK.srv) === '1', offline: true }; }));
  async function pushCall(path, body, auth) {
    const r = await fetch(WORKER + path, { method: path === '/push/schedule' ? 'PUT' : 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth }, body: JSON.stringify(body || {}) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && path !== '/push/subscribe') { lsSet(PK.dev, null); lsSet(PK.hash, null); }
    if (!r.ok) { const e = new Error(j.error || 'error ' + r.status); e.status = r.status; throw e; }
    return j;
  }
  const push = {
    /** 'ok' | 'unsupported' | 'ios_install' (iPhone: add to Home Screen first) | 'no_server' | 'denied' */
    async state() {
      if (!WORKER) return 'no_server';
      if (isIOS() && !installed()) return 'ios_install';
      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
      if (!(await pushKey()).enabled) return 'no_server';
      if (Notification.permission === 'denied') return 'denied';
      return 'ok';
    },
    serverKnown: () => lsGet(PK.srv) === '1',
    on: () => !!pushDev() && 'Notification' in window && Notification.permission === 'granted',
    /** Must be called from a click (the browser asks for permission). */
    async enable() {
      if (!hasToken()) { const e = new Error(tr('צריך להיות מחוברת לגוגל כדי להפעיל התראות.', 'Sign in to Google to turn on notifications.')); e.code = 'needs_reauth'; throw e; }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { const e = new Error(tr('ההתראות לא אושרו בדפדפן.', 'Notifications were not allowed.')); e.code = 'denied'; throw e; }
      const k = await pushKey();
      if (!k.enabled || !k.publicKey) { const e = new Error(tr('השרת עוד לא הוגדר להתראות.', 'The server is not set up for notifications yet.')); e.code = 'no_server'; throw e; }
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      const want = b64u(unb64u(k.publicKey));
      if (sub && sub.options?.applicationServerKey && b64u(sub.options.applicationServerKey) !== want) { await sub.unsubscribe(); sub = null; }
      sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64u(k.publicKey) });
      const label = isIOS() ? 'iPhone/iPad' : /Android/.test(navigator.userAgent) ? 'Android' : /Mac/.test(navigator.platform) ? 'Mac' : /Win/.test(navigator.platform) ? 'Windows' : 'device';
      const r = await pushCall('/push/subscribe', { subscription: sub.toJSON(), label }, token.access_token);
      lsSet(PK.dev, JSON.stringify({ id: r.device, key: r.key, endpoint: sub.endpoint }));
      lsSet(PK.hash, null);
    },
    async disable() {
      const d = pushDev();
      lsSet(PK.dev, null); lsSet(PK.hash, null);
      try { const reg = await navigator.serviceWorker?.getRegistration(); const sub = await reg?.pushManager?.getSubscription(); await sub?.unsubscribe(); } catch {}
      if (d) await pushCall('/push/unsubscribe', {}, d.id + '.' + d.key).catch(() => {});
    },
    async test(msg) { const d = pushDev(); if (!d) throw new Error('off'); return pushCall('/push/test', msg, d.id + '.' + d.key); },
    /** Replace the list of upcoming notifications. `hash` lets the app skip an upload that would change nothing. */
    async upload(items, hash) {
      const d = pushDev(); if (!d || !navigator.onLine) return false;
      if (hash && lsGet(PK.hash) === hash) return false;
      await pushCall('/push/schedule', { items }, d.id + '.' + d.key);
      if (hash) lsSet(PK.hash, hash);
      return true;
    },
    /** The browser can drop a subscription (cleared site data, permission taken back). Forget it here too. */
    async check() {
      const d = pushDev(); if (!d) return;
      try {
        const reg = await navigator.serviceWorker?.ready; const sub = await reg?.pushManager?.getSubscription();
        if (!sub || sub.endpoint !== d.endpoint || Notification.permission !== 'granted') await push.disable();
      } catch {}
    },
  };
  if (WORKER) { pushKey(); setTimeout(() => push.check(), 3000); }

  window.clinicStandalone = { signIn, signOut, logOut, sync, hasToken, bulkWrite, zoomReady: () => !!CFG.zoomFunctionUrl, patchTexts, settingsHtml, push };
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
        if (b.dataset.a === 'unlock') {
          try { b.disabled = true; if ((await unlock()) === 'ok') { lastError = ''; await sync(); } }
          catch (err) { if (err.code === 'reauth') { authError = err.message; gate(true); } else if (err.name !== 'NotAllowedError') lastError = err.message; }
          finally { updateBar(); }
        }
        if (b.dataset.a === 'out') logOut();
      });
    }
    const last = lsGet(LS.synced);
    let html;
    if (!hasToken() && unlockOn()) {
      html = `<span>${tr('החיבור לגוגל פג: השינויים נשמרים במכשיר.', 'Google sign-in expired: changes are kept on this device.')}</span><button data-a="unlock">${tr('פתיחה עם זיהוי פנים', 'Unlock with Face ID')}</button>`;
      bar.className = 'warn'; prefetchChallenge();
    } else if (!hasToken()) {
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

  const esc = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const faceIcon = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><path d="M9 9.5v1M15 9.5v1M12 9.5v3.5h-1M9.5 16c1.4 1 3.6 1 5 0"/></svg>';

  /* Lock screen: shown instead of "sign in again" once quick unlock is on. */
  let lockEl = null, lockTimer = null;
  function lock(show) {
    if (!show) { lockEl?.remove(); lockEl = null; clearInterval(lockTimer); return; }
    if (lockEl) return;
    lockEl = document.createElement('div'); lockEl.id = 'clinic-gate'; lockEl.className = 'lock';
    lockEl.innerHTML = `<div class="card"><img src="icons/icon-192.png" alt="" width="72" height="72">
      <h1>${tr('הקליניקה של מירב', "Merav's clinic")}</h1>
      <p>${tr('לפתוח עם זיהוי פנים, טביעת אצבע או מפתח גישה.', 'Unlock with Face ID, fingerprint or your passkey.')}</p>
      <button data-a="unlock" class="with-icon">${faceIcon}<span>${tr('פתיחה', 'Unlock')}</span></button>
      <p class="err" hidden></p>
      <button data-a="google" class="ghost">${tr('התחברות עם גוגל במקום', 'Sign in with Google instead')}</button></div>`;
    document.body.appendChild(lockEl);
    prefetchChallenge();
    lockTimer = setInterval(prefetchChallenge, 60000);
    lockEl.addEventListener('click', async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      const err = lockEl.querySelector('.err');
      err.hidden = true;
      if (b.dataset.a === 'google') { b.disabled = true; try { await signIn(); lock(false); await sync(); } catch (x) { err.hidden = false; err.textContent = x.message; b.disabled = false; } return; }
      try {
        b.disabled = true;
        const how = await unlock();
        lock(false); updateBar();
        if (how === 'ok') sync();
      } catch (x) {
        if (x.name === 'NotAllowedError') return; // cancelled at the face/finger prompt
        err.hidden = false; err.textContent = x.message || String(x);
        if (x.code === 'reauth') lockEl.querySelector('[data-a=unlock]').hidden = true;
      } finally { b.disabled = false; }
    });
    setTimeout(() => lockEl?.querySelector('[data-a=unlock]')?.focus(), 50);
  }

  /* Offer, right after a Google sign-in: "next time, just use your face". */
  function offerPasskey() {
    if (!ticket || !passkeyCapable() || unlockOn() || document.getElementById('clinic-offer')) return;
    if (lsGet(LS.declined) && !lsGet(LS.wantPk)) return;
    const el = document.createElement('div'); el.id = 'clinic-offer';
    el.innerHTML = `<div class="card">${faceIcon.replace('width="22" height="22"', 'width="56" height="56"')}
      <h1>${tr('כניסה מהירה', 'Quick unlock')}</h1>
      <p>${tr('בפעם הבאה שגוגל תבקש להתחבר מחדש, אפשר יהיה לפתוח עם זיהוי פנים, טביעת אצבע או מפתח גישה, בלי להקליד סיסמה.', 'Next time Google asks you to sign in again, you can unlock with Face ID, fingerprint or a passkey instead of your password.')}</p>
      <button data-a="yes">${tr('הפעלה', 'Turn on')}</button>
      <p class="err" hidden></p>
      <button data-a="no" class="ghost">${tr('לא עכשיו', 'Not now')}</button></div>`;
    document.body.appendChild(el);
    el.addEventListener('click', async (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.a === 'no') { lsSet(LS.declined, '1'); lsSet(LS.wantPk, null); el.remove(); return; }
      const err = el.querySelector('.err');
      try { b.disabled = true; await createPasskey(); el.remove(); refreshSettings(); }
      catch (x) {
        if (x.name === 'NotAllowedError') return;
        err.hidden = false;
        err.textContent = x.code === 'ticket' ? tr('עבר יותר מדי זמן. אפשר להפעיל מההגדרות.', 'This took too long. You can turn it on in Settings.') : (x.message || String(x));
      } finally { b.disabled = false; }
    });
  }

  /* Settings panel (the app asks for it when it draws Settings). */
  function settingsHtml() {
    const email = lsGet(LS.email);
    const signedIn = hasToken() || unlockOn();
    const account = `<section class="panel"><div class="panel-head"><h2>${tr('חשבון', 'Account')}</h2></div><div class="settings">
      <p style="margin:0;color:var(--muted)">${signedIn ? tr('מחוברת לגוגל', 'Signed in to Google') + (email ? ` · <span dir="ltr">${esc(email)}</span>` : '') : tr('לא מחוברת לגוגל.', 'Not signed in to Google.')}</p>
      <div class="actions">${signedIn ? `<button class="btn danger" type="button" data-sa="logout">${tr('התנתקות', 'Log out')}</button>` : `<button class="btn primary" type="button" data-sa="login">${tr('התחברות עם גוגל', 'Sign in with Google')}</button>`}</div></div></section>`;
    return `<div id="sa-unlock" style="display:flex;flex-direction:column;gap:22px">${account}${unlockPanel()}</div>`;
  }
  function unlockPanel() {
    if (!serverAuthKnown() || !passkeyCapable()) return '';
    const on = unlockOn();
    const body = on
      ? `<p style="margin:0;color:var(--muted)">${tr('פועלת במכשיר הזה. כשגוגל מבקשת להתחבר מחדש, פותחים עם זיהוי פנים, טביעת אצבע או מפתח גישה.', 'On for this device. When Google asks you to sign in again, unlock with Face ID, fingerprint or a passkey.')}</p>
         <div class="actions"><button class="btn" type="button" data-sa="off">${tr('כיבוי', 'Turn off')}</button></div>`
      : `<p style="margin:0;color:var(--muted)">${tr('במקום להתחבר לגוגל מחדש בכל פעם, פותחים עם זיהוי פנים, טביעת אצבע או מפתח גישה. ההפעלה מבקשת התחברות אחת לגוגל.', 'Instead of signing in to Google again each time, unlock with Face ID, fingerprint or a passkey. Turning it on asks for one Google sign-in.')}</p>
         <div class="actions"><button class="btn primary" type="button" data-sa="on">${tr('הפעלה', 'Turn on')}</button></div>`;
    return `<section class="panel"><div class="panel-head"><h2>${tr('כניסה מהירה', 'Quick unlock')}</h2></div><div class="settings">${body}</div></section>`;
  }
  function refreshSettings() {
    const el = document.getElementById('sa-unlock');
    if (!el) return;
    el.outerHTML = settingsHtml();
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-sa]'); if (!b) return;
    if (b.dataset.sa === 'logout') return logOut();
    if (b.dataset.sa === 'login') { b.disabled = true; try { await signIn(); await sync(); } catch (x) { alert(x.message); } finally { b.disabled = false; refreshSettings(); } return; }
    if (b.dataset.sa === 'off') {
      if (!confirm(tr('לכבות את הכניסה המהירה במכשיר הזה?', 'Turn off quick unlock on this device?'))) return;
      b.disabled = true; await turnOffUnlock(); refreshSettings(); updateBar(); return;
    }
    if (b.dataset.sa === 'on') {
      lsSet(LS.wantPk, '1');
      if (ticket && Date.now() - ticket.at < 14 * 60 * 1000) {
        try { b.disabled = true; await createPasskey(); refreshSettings(); }
        catch (x) { if (x.name !== 'NotAllowedError') alert(x.message || String(x)); }
        finally { b.disabled = false; }
        return;
      }
      b.disabled = true; signIn().catch((x) => { alert(x.message); b.disabled = false; });
    }
  });

  let gateEl = null;
  function gate(show) {
    if (!show) { gateEl?.remove(); gateEl = null; return; }
    gateEl = document.createElement('div'); gateEl.id = 'clinic-gate';
    gateEl.innerHTML = `<div class="card"><img src="icons/icon-192.png" alt="" width="72" height="72">
      <h1>${tr('הקליניקה של מירב', "Merav's clinic")}</h1>
      <p>${tr('הנתונים נשמרים בתיקייה מוסתרת בגוגל דרייב שלך, ומסונכרנים בין הטלפון למחשב. רק את רואה אותם.', 'Your data is kept in a hidden folder in your own Google Drive and synced between phone and computer. Only you can see it.')}</p>
      <button data-a="in">${tr('התחברות עם גוגל', 'Sign in with Google')}</button>
      <p class="err" ${authError ? '' : 'hidden'}>${esc(authError)}</p>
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
  #clinic-gate .err{color:var(--danger,#a32f2f);margin:12px 0 0}
  #clinic-gate button.with-icon{display:flex;gap:10px;align-items:center;justify-content:center}
  #clinic-gate button[hidden]{display:none}
  #clinic-offer{position:fixed;inset:0;z-index:100;display:grid;place-items:center;padding:16px;background:color-mix(in srgb,var(--bg,#f3f6f5) 88%,transparent)}
  #clinic-offer .card{max-width:380px;width:100%;text-align:center;background:var(--surface,#fff);border:1px solid var(--line,#d6dfdc);border-radius:16px;padding:28px 22px;box-shadow:var(--shadow);color:var(--accent,#2c6b5f)}
  #clinic-offer h1{font:700 1.3rem var(--f-display,system-ui);color:var(--ink,#1b2523);margin:10px 0 8px}
  #clinic-offer p{color:var(--muted,#5a6966);line-height:1.5;margin:0 0 18px}
  #clinic-offer button{display:block;width:100%;font:600 1rem var(--f-body,system-ui);border-radius:10px;padding:12px;cursor:pointer;border:0;background:var(--accent,#2c6b5f);color:var(--accent-ink,#fff)}
  #clinic-offer button.ghost{background:transparent;color:var(--muted,#5a6966);margin-top:8px;font-size:.9rem}
  #clinic-offer .err{color:var(--danger,#a32f2f);margin:12px 0 0}`;

  async function start() {
    document.head.appendChild(css);
    await authReady;
    serverAuth().then(() => { refreshSettings(); updateBar(); });
    updateBar();
    if (!hasToken() && unlockOn()) lock(true);
    else if (authError || (!lsGet(LS.synced) && !hasToken() && Object.keys(book.recs).length === 0)) gate(true);
    if (hasToken()) scheduleSync(500);
    if (hasToken() && (ticket || lsGet(LS.wantPk))) offerPasskey();
  }
  // Coming back to the app after a while with an expired Google sign-in: ask for the face/finger.
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 60000 && !hasToken() && unlockOn()) lock(true);
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
