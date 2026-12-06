// POST /api/room?op=...
//
// Room's mailbox: Room is Alex's private messaging app with AI models. This endpoint only ever
// stores and hands back bytes that Alex's Mac and iPhone sealed with AES-256-GCM before sending;
// the key never leaves those two devices, so nothing here (or in Bunny Storage) can read a chat.
//
// The devices prove themselves with a mailbox token sent as `Authorization: Bearer <token>` over
// HTTPS. Only the token's SHA-256 is below; the token itself is not in this repo. Anything else
// gets a 401 before Bunny is touched.
//
// Ops
//   get-board  (iPhone) ?since=<version>[&wake=1]  → 200 sealed board | 204 nothing newer
//              headers x-room-version, x-room-mac-at (ms, when the Mac last checked in)
//   send       (iPhone) body: one sealed request    → 200 {ok}
//   put-board  (Mac)    ?version=<n>, body: sealed board (empty body = just "I'm here")
//   take       (Mac)    → 200 {now, active, items: [base64 sealed requests]} (taken items are deleted)
//   put-state  (Mac)    body: sealed full history (backup)
//   get-state  (Mac)    → 200 sealed history | 404

const crypto = require('crypto');

const TOKEN_SHA256 = [
  '3ac47fa04d972f23b2e1a808d76e4fb98375319c21608f818360ed7b4fe09193',
  // More can be added in Vercel as ROOM_TOKEN_SHA256 (comma separated), with no code change.
  ...String(process.env.ROOM_TOKEN_SHA256 || '').split(',').map((s) => s.trim()).filter((s) => /^[0-9a-f]{64}$/.test(s)),
];

const MAX_BODY = 4 * 1024 * 1024;
const MAX_REQUEST = 256 * 1024;

function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function tokenOf(req) {
  const match = (req.headers.authorization || '').match(/^Bearer\s+([A-Za-z0-9_-]{40,100})$/);
  return match ? match[1] : null;
}

function allowed(token) {
  const hash = crypto.createHash('sha256').update(token).digest();
  return TOKEN_SHA256.some((hex) => {
    const known = Buffer.from(hex, 'hex');
    return known.length === hash.length && crypto.timingSafeEqual(known, hash);
  });
}

// Unguessable folder per token, so even the CDN path can't be found.
function mailbox(token) {
  return crypto.createHash('sha256').update('room-mailbox:' + token).digest('hex').slice(0, 40);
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
  return method === 'GET' ? Buffer.from(await res.arrayBuffer()) : true;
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

async function head(box) {
  const text = (await bunny('GET', `${box}/head.txt`))?.toString('utf8') || '';
  const [version, macAt] = text.split(' ').map((n) => parseInt(n, 10));
  return { version: Number.isFinite(version) ? version : 0, macAt: Number.isFinite(macAt) ? macAt : 0 };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).end();
  const token = tokenOf(req);
  if (!token || !allowed(token)) {
    await new Promise((r) => setTimeout(r, 300));
    return res.status(401).end();
  }
  if (!process.env.BUNNY_STORAGE_ZONE || !process.env.BUNNY_STORAGE_PASSWORD) return res.status(500).end();

  const box = mailbox(token);
  const op = String(req.query.op || '');
  try {
    switch (op) {
      case 'get-board': {
        if (req.query.wake === '1') await bunny('PUT', `${box}/in/_active`, Buffer.from(String(Date.now())));
        const since = parseInt(req.query.since, 10) || 0;
        const { version, macAt } = await head(box);
        res.setHeader('x-room-version', String(version));
        res.setHeader('x-room-mac-at', String(macAt));
        if (version <= since) return res.status(204).end();
        const board = await bunny('GET', `${box}/board.bin`);
        if (!board) return res.status(204).end();
        res.setHeader('Content-Type', 'application/octet-stream');
        return res.status(200).end(board);
      }
      case 'send': {
        const body = await readRawBody(req);
        if (!body.length || body.length > MAX_REQUEST) return res.status(413).end();
        const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.bin`;
        await bunny('PUT', `${box}/in/${name}`, body);
        return res.status(200).json({ ok: true });
      }
      case 'put-board': {
        const version = parseInt(req.query.version, 10);
        if (!Number.isFinite(version) || version < 0) return res.status(400).end();
        const body = await readRawBody(req);
        if (body.length) await bunny('PUT', `${box}/board.bin`, body);
        await bunny('PUT', `${box}/head.txt`, Buffer.from(`${version} ${Date.now()}`));
        return res.status(200).json({ ok: true });
      }
      case 'take': {
        const items = await list(`${box}/in`);
        const active = items.find((item) => item.ObjectName === '_active');
        const waiting = items.filter((item) => !item.IsDirectory && item.ObjectName.endsWith('.bin'))
          .map((item) => item.ObjectName).sort().slice(0, 30);
        const taken = [];
        for (const name of waiting) {
          const data = await bunny('GET', `${box}/in/${name}`);
          if (data) taken.push(data.toString('base64'));
          await bunny('DELETE', `${box}/in/${name}`).catch(() => {});
        }
        return res.status(200).json({ now: Date.now(), active: active ? bunnyTime(active.LastChanged || active.DateCreated) : null, items: taken });
      }
      case 'put-state': {
        const body = await readRawBody(req);
        if (!body.length) return res.status(400).end();
        await bunny('PUT', `${box}/state.bin`, body);
        return res.status(200).json({ ok: true });
      }
      case 'get-state': {
        const state = await bunny('GET', `${box}/state.bin`);
        if (!state) return res.status(404).end();
        res.setHeader('Content-Type', 'application/octet-stream');
        return res.status(200).end(state);
      }
      default:
        return res.status(400).end();
    }
  } catch (e) {
    return res.status(502).json({ error: 'storage' });
  }
};
