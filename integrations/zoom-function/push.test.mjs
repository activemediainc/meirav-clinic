// Tests for the notification part of worker.js. Run: node integrations/zoom-function/push.test.mjs
// Decrypts what the worker sends with an independent RFC 8291 implementation (node:crypto),
// checks the VAPID signature, and runs subscribe -> schedule -> cron against a fake KV and push service.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'worker.js'), 'utf8')
  .replace('export default {', 'const worker = {') + '\nexport { worker, encryptPush, runPush };\n';
const file = join(mkdtempSync(join(tmpdir(), 'push-')), 'w.mjs');
writeFileSync(file, src);
const { worker, encryptPush, runPush } = await import(pathToFileURL(file));

const b64u = (b) => Buffer.from(b).toString('base64url');
function device() { // what a browser holds for one push subscription
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return { ecdh, auth, keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } };
}
function decrypt(dev, body) { // RFC 8291 receiver side
  body = Buffer.from(body);
  const salt = body.subarray(0, 16), rs = body.readUInt32BE(16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  assert.equal(rs, 4096);
  const shared = dev.ecdh.computeSecret(asPub);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), dev.ecdh.getPublicKey(), asPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, dev.auth, info, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(pt[pt.length - 1], 2, 'last-record delimiter');
  return pt.subarray(0, pt.length - 1).toString('utf8');
}

// 1. Encryption round trip, Hebrew text included.
{
  const dev = device();
  const text = JSON.stringify({ title: 'בעוד 15 דק׳: דנה כ.', body: '10:00 · זום' });
  assert.equal(decrypt(dev, await encryptPush({ keys: dev.keys }, text)), text);
}

// 2. Full flow against a fake KV and a fake push service.
const kv = new Map();
const env = { PUSH: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => { kv.set(k, v); } },
  ALLOWED_EMAIL: 'Merav@example.com, roy@example.com', ALLOWED_ORIGIN: 'https://app.example', APP_URL: 'https://app.example/clinic/' };
const pushed = []; let pushStatus = 201;
globalThis.fetch = async (u, o = {}) => {
  u = String(u);
  if (u.startsWith('https://www.googleapis.com/oauth2/v3/tokeninfo')) {
    const who = { good: 'merav@example.com', roy: 'ROY@example.com', other: 'someone@example.com' }[new URL(u).searchParams.get('access_token')];
    return new Response(JSON.stringify(who ? { email: who, email_verified: 'true' } : {}), { status: who ? 200 : 400 });
  }
  if (u.startsWith('https://push.example/')) { pushed.push({ url: u, headers: o.headers, body: o.body }); return new Response('', { status: pushStatus }); }
  throw new Error('unexpected fetch ' + u);
};
const call = async (method, path, body, auth) => {
  const r = await worker.fetch(new Request('https://w.example' + path, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + auth } : {}) }, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
};

const k = await call('GET', '/push/key');
assert.equal(k.body.enabled, true); assert.equal(Buffer.from(k.body.publicKey, 'base64url').length, 65);
assert.equal((await call('GET', '/push/key')).body.publicKey, k.body.publicKey, 'VAPID key is kept');

const dev = device();
const subscription = { endpoint: 'https://push.example/abc', keys: dev.keys };
assert.equal((await call('POST', '/push/subscribe', { subscription }, 'bad')).status, 403, 'needs Merav');
assert.equal((await call('POST', '/push/subscribe', { subscription }, 'other')).status, 403, 'an address not on the list is refused');
{
  const r = await call('POST', '/push/subscribe', { subscription: { endpoint: 'https://push.example/roy', keys: device().keys } }, 'roy');
  assert.equal(r.status, 200, 'second address on the list is accepted');
  assert.equal((await call('POST', '/push/unsubscribe', {}, r.body.device + '.' + r.body.key)).status, 200);
}
const s = await call('POST', '/push/subscribe', { subscription, label: 'iPhone' }, 'good');
assert.equal(s.status, 200); const devAuth = s.body.device + '.' + s.body.key;
assert.equal((await call('PUT', '/push/schedule', { items: [] }, s.body.device + '.wrong')).status, 401, 'device key checked');

const now = Date.now();
const items = [
  { id: 'before:a:1', at: now - 1000, title: 'בעוד 15 דק׳: דנה כ.', body: '10:00 · זום', tag: 'before:a' },
  { id: 'old', at: now - 3600 * 1000, title: 'too old', body: '' },
  { id: 'later', at: now + 3600 * 1000, title: 'later', body: '' },
];
const sc = await call('PUT', '/push/schedule', { items }, devAuth);
assert.equal(sc.body.count, 2, 'items more than 20 minutes old are dropped');

assert.equal(await runPush(env, now), 1);
assert.equal(pushed.length, 1);
const msg = JSON.parse(decrypt(dev, pushed[0].body));
assert.equal(msg.title, 'בעוד 15 דק׳: דנה כ.'); assert.equal(msg.tag, 'before:a'); assert.equal(msg.dir, 'rtl');
assert.equal(pushed[0].headers['Content-Encoding'], 'aes128gcm');

// VAPID: JWT for the push service's origin, signed with the published key.
const m = /^vapid t=([^,]+), k=(.+)$/.exec(pushed[0].headers.Authorization);
assert.ok(m); assert.equal(m[2], k.body.publicKey);
const [h, p, sig] = m[1].split('.');
const claims = JSON.parse(Buffer.from(p, 'base64url'));
assert.equal(claims.aud, 'https://push.example'); assert.equal(claims.sub, env.APP_URL); assert.ok(claims.exp > now / 1000);
const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(Buffer.from(k.body.publicKey, 'base64url').subarray(1, 33)), y: b64u(Buffer.from(k.body.publicKey, 'base64url').subarray(33)) }, format: 'jwk' });
assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + p), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), 'VAPID signature');

// Sent once only, also after the app uploads the same list again.
assert.equal(await runPush(env, now + 30000), 0);
await call('PUT', '/push/schedule', { items }, devAuth);
assert.equal(await runPush(env, now + 60000), 0);
assert.equal(pushed.length, 1);
// The next one goes out when its time comes.
assert.equal(await runPush(env, now + 3600 * 1000), 1);

// Test button, and a device the push service says is gone is forgotten.
assert.equal((await call('POST', '/push/test', { title: 'בדיקה', body: 'זה עובד' }, devAuth)).status, 200);
pushStatus = 410;
assert.equal((await call('POST', '/push/test', { title: 'בדיקה' }, devAuth)).status, 401);
assert.deepEqual(JSON.parse(kv.get('subs')), {});

// Without KV the feature reports itself off.
const off = await worker.fetch(new Request('https://w.example/push/key'), { ...env, PUSH: undefined });
assert.equal((await off.json()).enabled, false);
console.log('push tests passed');
