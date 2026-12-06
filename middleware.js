// POST /api/room?op=...
//
// Room's mailbox: Room is Alex's private messaging app with AI models. It only ever stores and
// hands back bytes that Alex's own devices sealed with AES-256-GCM before sending; the key never
// leaves them, so nothing here (or in Bunny Storage) can read a chat.
//
// It runs as the site's routing middleware, not as a function in api/: Vercel's free plan allows
// 12 functions per site and the admin already uses them. Every other path goes on untouched.
//
// The devices prove themselves with a mailbox token sent as `Authorization: Bearer <token>` over
// HTTPS. Only the token's SHA-256 is below; the token itself is not in this repo. Anything else
// gets a 401 before Bunny is touched.
//
// Two hubs can lead the team: Alex's Mac ("mac") and, while the Mac is away, the office desktop
// ("desk"). Whichever leads writes the board; the head says who wrote it last and when.
//
// Ops
//   get-board  (iPhone, hubs) ?since=<version>[&wake=1]  → 200 sealed board | 204 nothing newer
//              headers x-room-version, x-room-mac-at (ms, when the hub last wrote), x-room-hub
//   send       (iPhone, hubs) body: one sealed request    → 200 {ok}
//   put-board  (hub)    ?version=<n>&hub=<mac|desk>, body: sealed board (empty body = just "I'm here")
//              → 200 {ok, prev: {at, hub}}: who wrote before this one
//   take       (hub)    → 200 {now, active, items: [base64 sealed requests]} (taken items are deleted)
//   put-state  (hub)    body: sealed full history (backup)
//   get-state  (hub)    → 200 sealed history | 404

export const config = { matcher: '/api/room' };

const TOKEN_SHA256 = [
  '3ac47fa04d972f23b2e1a808d76e4fb98375319c21608f818360ed7b4fe09193',
  // More can be added in Vercel as ROOM_TOKEN_SHA256 (comma separated), with no code change.
  ...String(process.env.ROOM_TOKEN_SHA256 || '').split(',').map((s) => s.trim()).filter((s) => /^[0-9a-f]{64}$/.test(s)),
];

const MAX_BODY = 4 * 1024 * 1024;
const MAX_REQUEST = 256 * 1024;
const HUBS = ['mac', 'desk'];

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function fromHex(text) {
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function allowed(token) {
  const hash = await sha256(token);
  return TOKEN_SHA256.some((known) => sameBytes(fromHex(known), hash));
}

function base64(bytes) {
  let binary = '';
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Unguessable folder per token, so even the CDN path can't be found.
async function mailbox(token) {
  return hex(await sha256('room-mailbox:' + token)).slice(0, 40);
}

function storage(path) {
  return `https://storage.bunnycdn.com/${process.env.BUNNY_STORAGE_ZONE}/room/${path}`;
}

async function bunny(method, path, body) {
  const headers = { AccessKey: process.env.BUNNY_STORAGE_PASSWORD };
  if (body) headers['Content-Type'] = 'application/octet-stream';
  const res = await fetch(storage(path), { method, headers, body });
  if (method === 'GET' && res.status === 404) return null;
  if (!res.ok) throw new Error(`storage ${method} ${res.status}`);
  return method === 'GET' ? new Uint8Array(await res.arrayBuffer()) : true;
}

async function list(path) {
  const res = await fetch(storage(path + '/'), { headers: { AccessKey: process.env.BUNNY_STORAGE_PASSWORD, Accept: 'application/json' } });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`storage LIST ${res.status}`);
  const items = await res.json();
  return Array.isArray(items) ? items : [];
}

// "2026-12-05T16:54:03.123" (UTC, no zone) → ms
function bunnyTime(text) {
  if (!text) return null;
  const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : text + 'Z');
  return Number.isFinite(ms) ? ms : null;
}

// "<version> <ms> <hub>"; older heads have no hub, and only the Mac wrote those.
async function head(box) {
  const raw = await bunny('GET', `${box}/head.txt`);
  const [version, at, hub] = (raw ? new TextDecoder().decode(raw) : '').trim().split(' ');
  return {
    version: Number.isFinite(parseInt(version, 10)) ? parseInt(version, 10) : 0,
    at: Number.isFinite(parseInt(at, 10)) ? parseInt(at, 10) : 0,
    hub: HUBS.includes(hub) ? hub : 'mac',
  };
}

async function readBody(request, most) {
  const length = parseInt(request.headers.get('content-length') || '0', 10);
  if (length > most) return null;
  const body = new Uint8Array(await request.arrayBuffer());
  return body.length > most ? null : body;
}

const plain = (status, headers = {}) => new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' } });
const bytes = (data, headers = {}) => new Response(data, { status: 200, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream', ...headers } });

export default async function middleware(request) {
  if (request.method !== 'POST') return plain(405);
  const match = (request.headers.get('authorization') || '').match(/^Bearer\s+([A-Za-z0-9_-]{40,100})$/);
  if (!match || !(await allowed(match[1]))) {
    await new Promise((r) => setTimeout(r, 300));
    return plain(401);
  }
  if (!process.env.BUNNY_STORAGE_ZONE || !process.env.BUNNY_STORAGE_PASSWORD) return plain(500);
  const box = await mailbox(match[1]);
  const query = new URL(request.url).searchParams;
  const op = query.get('op') || '';

  try {
    switch (op) {
      case 'get-board': {
        if (query.get('wake') === '1') await bunny('PUT', `${box}/in/_active`, new TextEncoder().encode(String(Date.now())));
        const since = parseInt(query.get('since'), 10) || 0;
        const { version, at, hub } = await head(box);
        const headers = { 'x-room-version': String(version), 'x-room-mac-at': String(at), 'x-room-hub': hub };
        if (version <= since) return plain(204, headers);
        const board = await bunny('GET', `${box}/board.bin`);
        if (!board) return plain(204, headers);
        return bytes(board, headers);
      }
      case 'send': {
        const body = await readBody(request, MAX_REQUEST);
        if (!body || !body.length) return plain(413);
        const random = hex(crypto.getRandomValues(new Uint8Array(6)));
        await bunny('PUT', `${box}/in/${Date.now()}-${random}.bin`, body);
        return json({ ok: true });
      }
      case 'put-board': {
        const version = parseInt(query.get('version'), 10);
        if (!Number.isFinite(version) || version < 0) return plain(400);
        const hub = HUBS.includes(query.get('hub')) ? query.get('hub') : 'mac';
        const body = await readBody(request, MAX_BODY);
        if (!body) return plain(413);
        const prev = await head(box);
        if (body.length) await bunny('PUT', `${box}/board.bin`, body);
        await bunny('PUT', `${box}/head.txt`, new TextEncoder().encode(`${version} ${Date.now()} ${hub}`));
        return json({ ok: true, prev: { at: prev.at, hub: prev.hub } });
      }
      case 'take': {
        const items = await list(`${box}/in`);
        const active = items.find((item) => item.ObjectName === '_active');
        const waiting = items.filter((item) => !item.IsDirectory && item.ObjectName.endsWith('.bin'))
          .map((item) => item.ObjectName).sort().slice(0, 30);
        const taken = await Promise.all(waiting.map(async (name) => {
          const data = await bunny('GET', `${box}/in/${name}`);
          await bunny('DELETE', `${box}/in/${name}`).catch(() => {});
          return data ? base64(data) : null;
        }));
        return json({ now: Date.now(), active: active ? bunnyTime(active.LastChanged || active.DateCreated) : null, items: taken.filter(Boolean) });
      }
      case 'put-state': {
        const body = await readBody(request, MAX_BODY);
        if (!body || !body.length) return plain(body ? 400 : 413);
        await bunny('PUT', `${box}/state.bin`, body);
        return json({ ok: true });
      }
      case 'get-state': {
        const state = await bunny('GET', `${box}/state.bin`);
        return state ? bytes(state) : plain(404);
      }
      default:
        return plain(400);
    }
  } catch (e) {
    return new Response(JSON.stringify({ error: 'storage' }), { status: 502, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' } });
  }
}
