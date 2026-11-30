/**
 * Zoom helper for the 'live' (standalone website) backend. NOT needed for v1.
 * Cloudflare Worker (free plan is enough). Creates/updates/deletes one Zoom meeting per session.
 *
 * Secrets (set with `wrangler secret put`, never in code or chat):
 *   ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET   from a Zoom "Server-to-Server OAuth" app
 *   ALLOWED_EMAIL                                         Meirav's Google address
 *   ALLOWED_ORIGIN                                        the app's web address, e.g. https://meirav-clinic.pages.dev
 *
 * Security: every request must carry Meirav's Google access token (the same one the app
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

async function isMeirav(req, env) {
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
    const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'POST, PATCH, DELETE, OPTIONS', Vary: 'Origin' };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!(await isMeirav(req, env))) return json({ error: 'not allowed' }, 403);

    const url = new URL(req.url);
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
