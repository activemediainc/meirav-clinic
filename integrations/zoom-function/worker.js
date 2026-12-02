/**
 * Helper for the standalone website. Cloudflare Worker (free plan is enough).
 *  1. /meetings  creates/updates/deletes one Zoom meeting per session.
 *  2. /auth/*    Face ID / fingerprint / passkey unlock (see the second half of this file). Optional: it switches
 *                itself on only when GOOGLE_CLIENT_SECRET and VAULT_KEY are set.
 *
 * Secrets (set with `wrangler secret put`, never in code or chat):
 *   ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET   from a Zoom "Server-to-Server OAuth" app
 *   ALLOWED_EMAIL                                         Merav's Google address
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

async function isMerav(req, env) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!t) return false;
  const r = await fetch(`https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(t)}`);
  if (!r.ok) return false;
  const info = await r.json();
  return info.email && info.email_verified !== 'false' && info.email.toLowerCase() === env.ALLOWED_EMAIL.toLowerCase();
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
 *    Only ALLOWED_EMAIL is accepted.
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
      access_type: 'offline', include_granted_scopes: 'true', login_hint: hint || env.ALLOWED_EMAIL,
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
    if (email.toLowerCase() !== env.ALLOWED_EMAIL.toLowerCase()) {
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
