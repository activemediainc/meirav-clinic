/**
 * Helper for the standalone website. Cloudflare Worker (free plan is enough).
 *  1. /meetings  creates/updates/deletes one Zoom meeting per session.
 *  2. /auth/*    Face ID / fingerprint / passkey unlock (see the second half of this file). Optional: it switches
 *                itself on only when GOOGLE_CLIENT_SECRET and VAULT_KEY are set.
 *  3. /push/*    Phone and computer notifications (Web Push, see the end of this file). Optional: it switches
 *                itself on only when a KV namespace is bound as PUSH, and needs a Cron Trigger "* * * * *".
 *
 * Secrets (set with `wrangler secret put`, never in code or chat):
 *   ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET   from a Zoom "Server-to-Server OAuth" app
 *   ALLOWED_EMAIL                                         Merav's Google address (several allowed, comma-separated;
 *                                                         the first one is the default sign-in hint)
 *   ALLOWED_ORIGIN                                        the app's web address, e.g. https://activemediainc.github.io
 *   For the passkey unlock (optional):
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET                the app's Google "Web application" client
 *   VAULT_KEY                                             any long random string (e.g. `openssl rand -base64 32`)
 *   APP_URL                                               e.g. https://activemediainc.github.io/meirav-clinic/
 *
 * Security: every /meetings request must carry Merav's Google access token (the same one the app
 * already has for Calendar). The worker asks Google whose token it is and refuses anyone else.
 */
let cached = { token: null, exp: 0 };

async function zoomToken(env) {
  if (cached.token && Date.now() < cached.exp) return cached.token;
  const res = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(env.ZOOM_ACCOUNT_ID)}`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + btoa(`${env.ZOOM_CLIENT_ID}:${env.ZOOM_CLIENT_SECRET}`) },
  });
  if (!res.ok) throw new Error(`zoom auth ${res.status}`);
  const j = await res.json();
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in - 120) * 1000 };
  return cached.token;
}

/** The Google addresses allowed in: ALLOWED_EMAIL, comma-separated, lower case. */
const allowedEmails = (env) => String(env.ALLOWED_EMAIL || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
const isAllowed = (env, email) => !!email && allowedEmails(env).includes(String(email).toLowerCase());

async function isMerav(req, env) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!t) return false;
  const r = await fetch(`https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(t)}`);
  if (!r.ok) return false;
  const info = await r.json();
  return isAllowed(env, info.email) && info.email_verified !== 'false';
}

const meetingBody = (b) => ({
  topic: b.topic,
  type: 2,                                  // scheduled meeting
  start_time: new Date(b.start).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  duration: b.durationMin,
  timezone: b.timeZone || 'Asia/Jerusalem',
  settings: { waiting_room: true, join_before_host: false, mute_upon_entry: false, auto_recording: 'none', meeting_authentication: false },
});

export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS', Vary: 'Origin' };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    if (url.pathname.startsWith('/auth/')) return handleAuth(req, env, url, json);
    if (url.pathname.startsWith('/push/')) return handlePush(req, env, url, json);
    if (!(await isMerav(req, env))) return json({ error: 'not allowed' }, 403);

    const m = url.pathname.match(/^\/meetings(?:\/(\d+))?$/);
    if (!m) return json({ error: 'not found' }, 404);
    const id = m[1];
    const auth = { Authorization: `Bearer ${await zoomToken(env)}`, 'Content-Type': 'application/json' };

    if (req.method === 'POST' && !id) {
      const r = await fetch('https://api.zoom.us/v2/users/me/meetings', { method: 'POST', headers: auth, body: JSON.stringify(meetingBody(await req.json())) });
      const z = await r.json();
      if (!r.ok) return json({ error: z.message || 'zoom error', code: z.code }, 502);
      return json({ id: String(z.id), joinUrl: z.join_url, startUrl: z.start_url, password: z.password || '' }, 201);
    }
    if (req.method === 'PATCH' && id) {
      const r = await fetch(`https://api.zoom.us/v2/meetings/${id}`, { method: 'PATCH', headers: auth, body: JSON.stringify(meetingBody(await req.json())) });
      if (!r.ok) { const z = await r.json().catch(() => ({})); return json({ error: z.message || 'zoom error', code: z.code }, 502); }
      return new Response(null, { status: 204, headers: cors });
    }
    if (req.method === 'DELETE' && id) {
      const r = await fetch(`https://api.zoom.us/v2/meetings/${id}`, { method: 'DELETE', headers: auth });
      if (!r.ok && r.status !== 404) { const z = await r.json().catch(() => ({})); return json({ error: z.message || 'zoom error', code: z.code }, 502); }
      return new Response(null, { status: 204, headers: cors });
    }
    return json({ error: 'method not allowed' }, 405);
  },
  // Cron Trigger (every minute): sends the notifications that are due.
  async scheduled(event, env, ctx) {
    if (env.PUSH) ctx.waitUntil(runPush(env));
  },
};

/* ============================================================== Passkey unlock (/auth/*)
 *
 * Why: a Google access token in a web app lasts one hour, and a plain website cannot renew it
 * without opening Google's sign-in again. With this, Merav signs in to Google once, makes a
 * passkey (Face ID, Touch ID, Windows Hello, Android fingerprint, or a security key), and after
 * that the passkey alone gets her a fresh Google token.
 *
 * How it stays safe without a database:
 *  - Google sign-in uses the normal server-side code flow; the client secret stays here.
 *    Only the ALLOWED_EMAIL addresses are accepted.
 *  - The Google refresh token never reaches the browser in readable form. It is sealed
 *    (AES-GCM, key from VAULT_KEY) together with the passkey's public key into a "vault"
 *    that the app keeps on the device.
 *  - To open the vault the app must send a fresh passkey signature (user verified: face,
 *    finger or PIN) over a challenge this worker issued. The worker checks it against the
 *    public key inside the vault, so a copied vault is useless without Merav's device and face.
 *  - Signing out in the app revokes the refresh token at Google.
 */
const te = new TextEncoder(), td = new TextDecoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4)), (c) => c.charCodeAt(0));
const sha256 = async (data) => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof data === 'string' ? te.encode(data) : data));
const SCOPES = 'openid email https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/calendar.events';
const CHALLENGE_TTL = 5 * 60 * 1000;

let keyCache = null;
async function vaultKeys(env) {
  if (keyCache && keyCache.src === env.VAULT_KEY) return keyCache;
  const aes = await crypto.subtle.importKey('raw', await sha256('vault|' + env.VAULT_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const mac = await crypto.subtle.importKey('raw', await sha256('challenge|' + env.VAULT_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return (keyCache = { src: env.VAULT_KEY, aes, mac });
}
async function seal(env, kind, obj) {
  const { aes } = await vaultKeys(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(kind) }, aes, te.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64u(out);
}
async function unseal(env, kind, s) {
  try {
    const { aes } = await vaultKeys(env);
    const raw = unb64u(s);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: te.encode(kind) }, aes, raw.slice(12));
    const obj = JSON.parse(td.decode(pt));
    if (obj.exp && Date.now() > obj.exp) return null;
    return obj;
  } catch { return null; }
}

async function newChallenge(env) {
  const { mac } = await vaultKeys(env);
  const body = new Uint8Array(24);
  new DataView(body.buffer).setFloat64(0, Date.now());
  crypto.getRandomValues(body.subarray(8));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', mac, body));
  const out = new Uint8Array(56); out.set(body); out.set(sig, 24);
  return b64u(out);
}
async function checkChallenge(env, b64) {
  const raw = unb64u(b64);
  if (raw.length !== 56) return false;
  const { mac } = await vaultKeys(env);
  if (!(await crypto.subtle.verify('HMAC', mac, raw.slice(24), raw.slice(0, 24)))) return false;
  const t = new DataView(raw.buffer, raw.byteOffset).getFloat64(0);
  return Date.now() - t < CHALLENGE_TTL && t - Date.now() < 30000;
}

function derToRaw(der) { // ECDSA signature: ASN.1 DER -> r||s (64 bytes) for WebCrypto
  let i = 2; if (der[1] & 0x80) i += der[1] & 0x7f;
  const read = () => { if (der[i++] !== 2) throw new Error('bad sig'); const len = der[i++]; const v = der.slice(i, i + len); i += len; return v; };
  const fix = (v) => { while (v.length > 32 && v[0] === 0) v = v.slice(1); const o = new Uint8Array(32); o.set(v, 32 - v.length); return o; };
  const r = fix(read()), s = fix(read()), out = new Uint8Array(64); out.set(r); out.set(s, 32);
  return out;
}
const ALGS = { '-7': { imp: { name: 'ECDSA', namedCurve: 'P-256' }, ver: { name: 'ECDSA', hash: 'SHA-256' } }, '-257': { imp: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, ver: { name: 'RSASSA-PKCS1-v1_5' } } };

/** Checks a WebAuthn assertion. Returns true only for a fresh, user-verified signature by the vault's key. */
async function verifyAssertion(env, vault, a) {
  const alg = ALGS[String(vault.alg)];
  if (!alg || a.credentialId !== vault.cid) return false;
  const clientDataRaw = unb64u(a.clientDataJSON), authData = unb64u(a.authenticatorData);
  const cd = JSON.parse(td.decode(clientDataRaw));
  if (cd.type !== 'webauthn.get' || cd.origin !== env.ALLOWED_ORIGIN) return false;
  if (!(await checkChallenge(env, cd.challenge))) return false;
  const rpHash = await sha256(new URL(env.ALLOWED_ORIGIN).hostname);
  if (authData.length < 37 || rpHash.some((b, i) => authData[i] !== b)) return false;
  if ((authData[32] & 0x05) !== 0x05) return false; // user present + user verified (face, finger or PIN)
  const key = await crypto.subtle.importKey('spki', unb64u(vault.pk), alg.imp, false, ['verify']);
  const signed = new Uint8Array(authData.length + 32); signed.set(authData); signed.set(await sha256(clientDataRaw), authData.length);
  let sig = unb64u(a.signature);
  if (vault.alg === -7) sig = derToRaw(sig);
  return crypto.subtle.verify(alg.ver, key, sig, signed);
}

async function googleToken(env, params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...params }),
  });
  return { ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) };
}
const revoke = (t) => fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t }) }).catch(() => {});
const idEmail = (idt) => { try { return JSON.parse(td.decode(unb64u(idt.split('.')[1]))).email || ''; } catch { return ''; } };

async function handleAuth(req, env, url, json) {
  const enabled = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.VAULT_KEY && env.ALLOWED_EMAIL && env.ALLOWED_ORIGIN && env.APP_URL);
  const path = url.pathname;
  if (path === '/auth/status') return json({ enabled });
  if (!enabled) return json({ error: 'passkey unlock is not set up' }, 404);
  const appUrl = env.APP_URL;
  const back = (frag) => Response.redirect(appUrl + '#' + frag, 302);
  const redirectUri = url.origin + '/auth/callback';
  const toGoogle = async (consent, hint) => {
    const q = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES,
      access_type: 'offline', include_granted_scopes: 'true', login_hint: hint || allowedEmails(env)[0] || '',
      state: await seal(env, 'state', { exp: Date.now() + 10 * 60 * 1000, consent }),
    });
    if (consent) q.set('prompt', 'consent'); // Google only hands out a refresh token with consent
    return Response.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + q, 302);
  };

  // 1. Full Google sign-in (first time, or when Google ended the grant). Browser navigates here.
  if (req.method === 'GET' && path === '/auth/start') return toGoogle(false, url.searchParams.get('hint'));
  if (req.method === 'GET' && path === '/auth/callback') {
    const st = await unseal(env, 'state', url.searchParams.get('state') || '');
    if (!st) return back('auth_error=expired');
    if (url.searchParams.get('error')) return back('auth_error=' + encodeURIComponent(url.searchParams.get('error')));
    const t = await googleToken(env, { grant_type: 'authorization_code', code: url.searchParams.get('code') || '', redirect_uri: redirectUri });
    if (!t.ok) return back('auth_error=google');
    const email = idEmail(t.body.id_token || '');
    if (!isAllowed(env, email)) {
      revoke(t.body.refresh_token || t.body.access_token);
      return back('auth_error=wrong_account');
    }
    if (!t.body.refresh_token) {
      if (!st.consent) return toGoogle(true, email); // ask once more, with the consent screen
    }
    // A short-lived, sealed hand-off: the URL never carries a readable Google token.
    const handoff = await seal(env, 'handoff', { exp: Date.now() + 2 * 60 * 1000, at: t.body.access_token, ein: t.body.expires_in, scope: t.body.scope || '', rt: t.body.refresh_token || '', email });
    return back('auth=' + handoff);
  }

  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  let b = {};
  try { b = await req.json(); } catch {}

  // 2. The app trades the hand-off for the access token, plus a ticket to make a passkey with.
  if (path === '/auth/redeem') {
    const h = await unseal(env, 'handoff', b.handoff || '');
    if (!h) return json({ error: 'expired' }, 400);
    const ticket = h.rt ? await seal(env, 'ticket', { exp: Date.now() + 15 * 60 * 1000, rt: h.rt, email: h.email }) : '';
    return json({ access_token: h.at, expires_in: h.ein, scope: h.scope, email: h.email, ticket });
  }
  // 3. Bind the refresh token to the passkey's public key.
  if (path === '/auth/enroll') {
    const tk = await unseal(env, 'ticket', b.ticket || '');
    if (!tk) return json({ error: 'expired' }, 400);
    const alg = Number(b.alg);
    if (!ALGS[String(alg)] || !b.publicKey || !b.credentialId) return json({ error: 'unsupported passkey' }, 400);
    try { await crypto.subtle.importKey('spki', unb64u(b.publicKey), ALGS[String(alg)].imp, false, ['verify']); } catch { return json({ error: 'unsupported passkey' }, 400); }
    const vault = await seal(env, 'vault', { rt: tk.rt, email: tk.email, pk: b.publicKey, alg, cid: b.credentialId });
    return json({ vault });
  }
  if (path === '/auth/challenge') return json({ challenge: await newChallenge(env), ttl: CHALLENGE_TTL });
  // 4. Passkey signature in, fresh Google access token out.
  if (path === '/auth/unlock') {
    const v = await unseal(env, 'vault', b.vault || '');
    if (!v) return json({ error: 'reauth' }, 401);
    let ok = false;
    try { ok = await verifyAssertion(env, v, b); } catch { ok = false; }
    if (!ok) return json({ error: 'passkey not accepted' }, 403);
    const t = await googleToken(env, { grant_type: 'refresh_token', refresh_token: v.rt });
    if (!t.ok) return json({ error: t.body.error === 'invalid_grant' ? 'reauth' : 'google' }, t.body.error === 'invalid_grant' ? 401 : 502);
    const out = { access_token: t.body.access_token, expires_in: t.body.expires_in, email: v.email };
    if (t.body.refresh_token && t.body.refresh_token !== v.rt) out.vault = await seal(env, 'vault', { ...v, rt: t.body.refresh_token });
    return json(out);
  }
  // 5. Sign out: end the Google grant behind this vault.
  if (path === '/auth/forget') {
    const v = await unseal(env, 'vault', b.vault || '');
    if (v) await revoke(v.rt);
    return json({ ok: true });
  }
  return json({ error: 'not found' }, 404);
}

/* ============================================================== Notifications (/push/*)
 *
 * The app decides what to say and when: it uploads a list of upcoming notifications (the next 14 days)
 * whenever its data changes. This worker keeps that list in KV and, once a minute (Cron Trigger), sends
 * the ones that are due to every device where Merav switched notifications on.
 *
 *  - Web Push (RFC 8030/8291/8292). The text is encrypted for each device, so Apple's and Google's push
 *    servers only carry ciphertext. The signing key (VAPID) is made here on first use and kept in KV.
 *  - Switching a device on needs Merav's Google sign-in. The device then gets its own random key, so it can
 *    keep the list up to date even after the hourly Google token expires. That key can only replace the
 *    list, send a test to that device, or switch that device off. Nothing can be read back.
 *  - KV keys: "vapid" (signing key), "subs" (devices), "queue" ({items, sent}). Free plan limits are plenty.
 */
const MAX_ITEMS = 400, LATE_OK = 20 * 60 * 1000, SENT_KEEP = 3 * 24 * 3600 * 1000;
const randKey = (n = 24) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const kvGet = async (env, k, d) => (await env.PUSH.get(k, 'json')) ?? d;
const kvPut = (env, k, v) => env.PUSH.put(k, JSON.stringify(v));
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };

let vapidCache = null;
async function vapid(env) {
  if (vapidCache) return vapidCache;
  let v = await kvGet(env, 'vapid', null);
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { publicKey: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
    await kvPut(env, 'vapid', v);
  }
  const key = await crypto.subtle.importKey('jwk', v.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return (vapidCache = { publicKey: v.publicKey, key });
}
/** VAPID header (RFC 8292): a short JWT signed with the worker's key, for the push service's origin. */
async function vapidAuth(env, endpoint) {
  const v = await vapid(env);
  const enc = (o) => b64u(te.encode(JSON.stringify(o)));
  const unsigned = enc({ typ: 'JWT', alg: 'ES256' }) + '.' + enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.APP_URL || env.ALLOWED_ORIGIN || 'mailto:' + allowedEmails(env)[0] });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, te.encode(unsigned));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${v.publicKey}`;
}
const hkdf = async (salt, ikm, info, bytes) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info },
  await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), bytes * 8));
/** Encrypts one message for one device (RFC 8291, "aes128gcm"). `salt` and `local` are only passed in by tests. */
async function encryptPush(sub, text, salt, local) {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  local ||= await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, cat(te.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  salt ||= crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(te.encode(text), new Uint8Array([2]))));
  const head = new Uint8Array(21); head.set(salt); new DataView(head.buffer).setUint32(16, 4096); head[20] = asPublic.length;
  return cat(head, asPublic, ct);
}
/** Sends one notification to one device. Returns the push service's HTTP status. */
async function sendPush(env, sub, msg) {
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidAuth(env, sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Urgency: 'high' },
    body: await encryptPush(sub, JSON.stringify(msg)),
  });
  return r.status;
}
/** Sends `msg` to the given devices; forgets devices the push service says are gone. */
async function sendAll(env, subs, ids, msg) {
  let gone = false, ok = 0;
  for (const id of ids) {
    const s = subs[id]; if (!s) continue;
    let st = 0;
    try { st = await sendPush(env, s, msg); } catch { st = 0; }
    if (st === 404 || st === 410) { delete subs[id]; gone = true; } else if (st >= 200 && st < 300) ok++;
  }
  return { ok, gone };
}
const clip = (x, n) => String(x ?? '').slice(0, n);
const message = (it) => ({ title: clip(it.title, 120), body: clip(it.body, 600), tag: clip(it.tag || it.id, 80), url: clip(it.url || '', 300), dir: it.dir === 'ltr' ? 'ltr' : 'rtl', lang: it.lang === 'en' ? 'en' : 'he' });

/** Cron: send what is due. Reads one KV key a minute; writes only when something was sent. */
async function runPush(env, now = Date.now()) {
  const q = await kvGet(env, 'queue', null);
  if (!q || !Array.isArray(q.items)) return 0;
  const sent = q.sent || {};
  const due = q.items.filter((it) => it.at <= now + 30000 && it.at > now - LATE_OK && !sent[it.id]);
  if (!due.length) return 0;
  const subs = await kvGet(env, 'subs', {});
  let anyGone = false;
  for (const it of due) {
    const r = await sendAll(env, subs, Object.keys(subs), message(it));
    anyGone ||= r.gone;
    sent[it.id] = it.at;
  }
  for (const [id, at] of Object.entries(sent)) if (at < now - SENT_KEEP) delete sent[id];
  q.sent = sent; q.items = q.items.filter((it) => it.at > now - LATE_OK);
  await kvPut(env, 'queue', q);
  if (anyGone) await kvPut(env, 'subs', subs);
  return due.length;
}

async function handlePush(req, env, url, json) {
  const path = url.pathname;
  if (!env.PUSH) return json(path === '/push/key' ? { enabled: false } : { error: 'notifications are not set up' }, path === '/push/key' ? 200 : 404);
  if (path === '/push/key') return json({ enabled: true, publicKey: (await vapid(env)).publicKey });
  if (req.method !== 'POST' && req.method !== 'PUT') return json({ error: 'method not allowed' }, 405);
  let b = {};
  try { b = await req.json(); } catch {}
  const subs = await kvGet(env, 'subs', {});

  // Switch a device on: needs Merav's Google token. Returns the device's own key.
  if (path === '/push/subscribe') {
    if (!(await isMerav(req, env))) return json({ error: 'not allowed' }, 403);
    const s = b.subscription || {};
    if (!/^https:\/\//.test(s.endpoint || '') || !s.keys?.p256dh || !s.keys?.auth) return json({ error: 'bad subscription' }, 400);
    for (const [id, x] of Object.entries(subs)) if (x.endpoint === s.endpoint) delete subs[id];
    if (Object.keys(subs).length >= 10) return json({ error: 'too many devices' }, 400);
    const id = randKey(9), key = randKey();
    subs[id] = { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, kh: b64u(await sha256(key)), label: clip(b.label, 60), at: Date.now() };
    await kvPut(env, 'subs', subs);
    return json({ device: id, key });
  }
  // Everything else: the device's key ("Bearer <device>.<key>").
  const [dev, key] = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').split('.');
  const me = dev && subs[dev];
  if (!me || !key || b64u(await sha256(key)) !== me.kh) return json({ error: 'unknown device' }, 401);

  if (path === '/push/unsubscribe') { delete subs[dev]; await kvPut(env, 'subs', subs); return json({ ok: true }); }
  if (path === '/push/test') {
    const r = await sendAll(env, subs, [dev], message(b));
    if (r.gone) { await kvPut(env, 'subs', subs); return json({ error: 'unknown device' }, 401); }
    return r.ok ? json({ ok: true }) : json({ error: 'push failed' }, 502);
  }
  if (path === '/push/schedule') {
    if (!Array.isArray(b.items)) return json({ error: 'bad list' }, 400);
    const now = Date.now();
    const items = b.items.slice(0, MAX_ITEMS).filter((it) => it && typeof it.id === 'string' && Number.isFinite(it.at) && it.at > now - LATE_OK)
      .map((it) => ({ id: clip(it.id, 120), at: Math.round(it.at), ...message(it) }));
    const old = await kvGet(env, 'queue', {});
    await kvPut(env, 'queue', { items, sent: old.sent || {}, updated: now });
    return json({ ok: true, count: items.length, devices: Object.keys(subs).length });
  }
  return json({ error: 'not found' }, 404);
}
