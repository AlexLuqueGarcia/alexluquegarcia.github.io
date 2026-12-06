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
// Two hubs can lead the team: the office desktop ("desk", the main hub, never asleep) and Alex's Mac
// ("mac", its backup and the builder). Whichever leads writes the board; the head says who wrote it last
// and when, and the other takes the lead only once that head is older than the stale limit.
//
// Ops
//   get-board  (iPhone, hubs) ?since=<version>[&wake=1]  → 200 sealed board | 204 nothing newer
//              headers x-room-version, x-room-mac-at (ms, when the hub last wrote), x-room-hub,
//              x-room-epoch, x-room-holder, x-room-phase
//   send       (iPhone, hubs) body: one sealed request    → 200 {ok}
//   claim      (hub)    ?hub=<mac|desk> → 200 {epoch, holder, phase, granted, checkpoint} | 409 (see below;
//              a hub claims only from one whose head is older than the stale limit: mac-is-writing, desk-is-leading,
//              or from a Mac that yielded. A desk refused while the Mac writes is noted as asking: take tells the Mac)
//   lease      (hub)    → 200 the same, without changing anything
//   put-board  (hub)    ?epoch=<n>&hub=<mac|desk>&version=<n>, body: sealed board (empty body = just "I'm here")
//              → 200 {ok, prev: {at, hub}} | 409 stale-epoch: this hub no longer leads, nothing was written
//   take       (hub)    ?epoch=&hub= → 200 {now, active, desk, items: [base64 sealed requests]} | 409 (taken items are
//              deleted; `desk` is when the desktop last asked for the lead, ms, if it has)
//   yield      (Mac)    ?epoch=&hub=mac → 200 the lease, phase 'yielded': the Mac wrote its last board and history and
//              stops; the desktop's next claim is granted however fresh the Mac's head is | 409
//   put-state  (hub)    ?epoch=&hub=, body: sealed full history (backup) | 409
//   put-checkpoint (fenced desktop) ?epoch=<its epoch>&hub=desk&id=<id>&version=<n>, body: board length + board + history
//   ack-replay (Mac)    ?epoch=<claimed epoch>&id=<checkpoint id> → 200 and the Mac holds the lease
//   get-state  (hub)    → 200 sealed history | 404
//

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

// Who may write is decided here, not by the hubs' clocks. `lease.json` holds the leadership epoch:
//   { epoch, holder: 'mac'|'desk', phase: 'active'|'handback'|'yielded', at, base,
//     // handback only (the Mac asked for the lead back; the desktop is fenced):
//     claimant: 'mac', fenced, fencedAt, touchedAt, checkpoint?: { id, version, by: 'desk'|'mailbox', at } }
// Every write and every take carries `epoch` and `hub`, and is refused with 409 unless they are the
// lease's, in phase 'active'. A claim bumps the epoch, so a hub that was in the middle of a write is
// refused at commit: the lease is read before the write and again after it. Bunny Storage has no
// compare-and-swap, so a write that loses the race can still land in its own epoch's slot (`e<epoch>/`),
// which nobody reads after the flip; it can't reach a slot that the new epoch's holder or the iPhone reads.
//
// Handing the lead back is in three steps, so the Mac never writes before it has what the desktop did:
//   1. claim (Mac): the epoch goes up and the desktop is fenced. Its writes are refused from now on.
//   2. checkpoint (desktop): its last board and history, one request, written before the lease marks
//      it, under an id the desktop keeps so a retry after a lost answer is the same checkpoint. If the
//      desktop is gone (its head is older than the stale limit, or it hasn't answered within the grace
//      period), the mailbox seals what is already stored as the checkpoint.
//   3. ack-replay (Mac): after the Mac has merged and saved everything through that checkpoint. Only
//      then does the Mac hold the lease in phase 'active' and may it write or take.
// Every step can be repeated with the same arguments and gives the same answer.
//
// Giving the lead back to the desktop, the main hub, once it is back (after a restart, say): the desktop's claim is
// refused while the Mac writes, and noted (`in/_desk`), which the Mac sees in its next take. The Mac finishes what
// it is writing, steps down, writes its last board and history, and yields. Nothing is cut off: the Mac yields
// only between its own writes, and a yielded lease refuses any later write or take from it, so what the desktop
// copies into its new epoch is everything the Mac committed. A desktop that never comes for it leaves the lead to
// the Mac's next claim.

const int = (name, fallback) => (Number.isFinite(parseInt(process.env[name], 10)) ? parseInt(process.env[name], 10) : fallback);
const staleMs = () => int('ROOM_STALE_MS', 150_000);
const graceMs = () => int('ROOM_GRACE_MS', 60_000);

const slotOf = (epoch) => (epoch > 0
  ? { board: `e${epoch}/board.bin`, state: `e${epoch}/state.bin`, head: `e${epoch}/head.txt` }
  : { board: 'board.bin', state: 'state.bin', head: 'head.txt' });

// "<version> <ms> <hub>"; older heads have no hub, and only the Mac wrote those.
function parseHead(raw) {
  const [version, at, hub] = (raw ? new TextDecoder().decode(raw) : '').trim().split(' ');
  return {
    version: Number.isFinite(parseInt(version, 10)) ? parseInt(version, 10) : 0,
    at: Number.isFinite(parseInt(at, 10)) ? parseInt(at, 10) : 0,
    hub: HUBS.includes(hub) ? hub : 'mac',
  };
}

async function readLease(box) {
  const raw = await bunny('GET', `${box}/lease.json`);
  if (raw) return JSON.parse(new TextDecoder().decode(raw));
  // No lease yet: the mailbox as it was before epochs, led by whoever wrote the head last.
  const { hub } = parseHead(await bunny('GET', `${box}/head.txt`));
  return { epoch: 0, holder: hub, phase: 'active', at: 0 };
}

// Writes the lease and reads it back: false when another claim got there first.
async function writeLease(box, lease) {
  const text = JSON.stringify(lease);
  await bunny('PUT', `${box}/lease.json`, new TextEncoder().encode(text));
  const back = await bunny('GET', `${box}/lease.json`);
  return !!back && new TextDecoder().decode(back) === text;
}

const sameLease = (a, b) => a.epoch === b.epoch && a.holder === b.holder && a.phase === b.phase && a.fenced === b.fenced
  && (a.checkpoint?.id ?? null) === (b.checkpoint?.id ?? null);

// Where the board, history and head are read from for this lease.
function source(lease) {
  if (lease.phase === 'handback') {
    const cp = lease.checkpoint;
    if (cp?.by === 'desk') return { board: `e${lease.fenced}/cp-${cp.id}/board.bin`, state: `e${lease.fenced}/cp-${cp.id}/state.bin`, head: null, cp };
    return slotOf(lease.fenced);
  }
  return slotOf(lease.epoch);
}

async function readHead(box, lease) {
  const from = source(lease);
  if (from.cp) return { version: from.cp.version, at: from.cp.at, hub: 'desk' };
  let raw = await bunny('GET', `${box}/${from.head}`);
  // A claim that stopped before it copied: the epoch before has it.
  if (!raw && lease.base?.cp) return { version: lease.base.cp.version, at: lease.base.cp.at, hub: 'desk' };
  if (!raw && lease.base) raw = await bunny('GET', `${box}/${lease.base.head}`);
  return parseHead(raw);
}

async function readObject(box, lease, name) {
  const from = source(lease);
  return (await bunny('GET', `${box}/${from[name]}`)) ?? (lease.base ? bunny('GET', `${box}/${lease.base[name]}`) : null);
}

// Copies board, history and head from one source into a new epoch's slot.
async function copyInto(box, from, to, head) {
  for (const name of ['board', 'state']) {
    const data = await bunny('GET', `${box}/${from[name]}`);
    if (data) await bunny('PUT', `${box}/${to[name]}`, data);
  }
  await bunny('PUT', `${box}/${to.head}`, new TextEncoder().encode(`${head.version} ${head.at} ${head.hub}`));
}

const refuse = (lease, error = 'stale-epoch') => new Response(JSON.stringify({ error, epoch: lease.epoch, holder: lease.holder, phase: lease.phase, fenced: lease.fenced ?? null }),
  { status: 409, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' } });

// Null when this hub may write now; otherwise the 409 to send.
function gate(lease, query) {
  const epoch = parseInt(query.get('epoch'), 10) || 0;
  const hub = HUBS.includes(query.get('hub')) ? query.get('hub') : 'mac';
  return lease.phase === 'active' && lease.epoch === epoch && lease.holder === hub ? null : refuse(lease);
}

const view = (lease, head) => ({
  ok: true, epoch: lease.epoch, holder: lease.holder, phase: lease.phase, granted: lease.phase === 'active',
  fenced: lease.fenced ?? null, checkpoint: lease.checkpoint ?? null, prev: head ? { at: head.at, hub: head.hub } : undefined,
});

async function readBody(request, most) {
  const length = parseInt(request.headers.get('content-length') || '0', 10);
  if (length > most) return null;
  const body = new Uint8Array(await request.arrayBuffer());
  return body.length > most ? null : body;
}

const plain = (status, headers = {}) => new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' } });
const bytes = (data, headers = {}) => new Response(data, { status: 200, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream', ...headers } });

// The Mac or the desktop takes a new epoch. Safe to repeat: a Mac that already asked gets the same epoch.
async function claim(box, hub) {
  const lease = await readLease(box);
  const now = Date.now();
  const head = await readHead(box, lease);
  const quiet = now - head.at > staleMs();
  const make = (next, from, copy) => ({ next, from, copy });
  let plan;
  if (hub === 'desk') {
    if (lease.phase === 'handback' && now - (lease.touchedAt || 0) <= staleMs()) return refuse(lease, 'mac-is-taking-back');
    if (lease.phase === 'active' && lease.holder === 'mac' && !quiet) {
      // The desktop is back and wants the lead: the Mac hears of it in its next take, and yields.
      await bunny('PUT', `${box}/in/_desk`, new TextEncoder().encode(String(now)));
      return refuse(lease, 'mac-is-writing');
    }
    plan = make({ epoch: lease.epoch + 1, holder: 'desk', phase: 'active', at: now }, source(lease), true);
  } else if (lease.phase === 'handback') {
    // The Mac asking again (a lost answer, or waiting for the desktop): the same epoch.
    let next = { ...lease, touchedAt: now };
    if (!lease.checkpoint && (now - lease.fencedAt > graceMs() || quiet)) {
      next.checkpoint = { id: 'mailbox', version: head.version, by: 'mailbox', at: head.at };
    }
    if (!(await writeLease(box, next))) return refuse(await readLease(box), 'lost-race');
    return json(view(next, head));
  } else if (lease.holder === 'desk') {
    // The desktop is the main hub and the Mac its backup: the Mac takes over only once the desktop has gone
    // quiet, as the desktop does from the Mac. While the desktop writes, the Mac follows its board.
    if (!quiet) return refuse(lease, 'desk-is-leading');
    // Fence the desktop. It is gone, so what the mailbox holds is the checkpoint.
    const next = { epoch: lease.epoch + 1, holder: 'desk', phase: 'handback', at: now, claimant: 'mac', fenced: lease.epoch, fencedAt: now, touchedAt: now, base: source(lease) };
    if (quiet) next.checkpoint = { id: 'mailbox', version: head.version, by: 'mailbox', at: head.at };
    if (!(await writeLease(box, next))) return refuse(await readLease(box), 'lost-race');
    return json(view(next, head));
  } else {
    plan = make({ epoch: lease.epoch + 1, holder: 'mac', phase: 'active', at: now }, source(lease), true);
  }
  plan.next.base = plan.from;
  if (!(await writeLease(box, plan.next))) return refuse(await readLease(box), 'lost-race');
  await copyInto(box, plan.from, slotOf(plan.next.epoch), { ...head, at: head.at });
  return json(view(plan.next, head));
}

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
        const lease = await readLease(box);
        const { version, at, hub } = await readHead(box, lease);
        const headers = {
          'x-room-version': String(version), 'x-room-mac-at': String(at), 'x-room-hub': hub,
          'x-room-epoch': String(lease.epoch), 'x-room-holder': lease.holder, 'x-room-phase': lease.phase,
        };
        if (version <= since) return plain(204, headers);
        const board = await readObject(box, lease, 'board');
        if (!board) return plain(204, headers);
        return bytes(board, headers);
      }
      case 'lease': {
        const lease = await readLease(box);
        return json(view(lease, await readHead(box, lease)));
      }
      case 'claim': {
        const hub = query.get('hub');
        if (!HUBS.includes(hub)) return plain(400);
        return await claim(box, hub);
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
        const lease = await readLease(box);
        const refused = gate(lease, query);
        if (refused) return refused;
        const slot = slotOf(lease.epoch);
        const prev = await readHead(box, lease);
        if (body.length) await bunny('PUT', `${box}/${slot.board}`, body);
        await bunny('PUT', `${box}/${slot.head}`, new TextEncoder().encode(`${version} ${Date.now()} ${hub}`));
        // Commit: still the same lease after the write, or this write didn't happen.
        const after = await readLease(box);
        if (!sameLease(after, lease)) return refuse(after);
        return json({ ok: true, prev: { at: prev.at, hub: prev.hub }, epoch: lease.epoch });
      }
      case 'take': {
        const lease = await readLease(box);
        const refused = gate(lease, query);
        if (refused) return refused;
        const items = await list(`${box}/in`);
        const active = items.find((item) => item.ObjectName === '_active');
        const desk = items.find((item) => item.ObjectName === '_desk');
        const waiting = items.filter((item) => !item.IsDirectory && item.ObjectName.endsWith('.bin'))
          .map((item) => item.ObjectName).sort().slice(0, 30);
        const taken = await Promise.all(waiting.map(async (name) => {
          const data = await bunny('GET', `${box}/in/${name}`);
          await bunny('DELETE', `${box}/in/${name}`).catch(() => {});
          return data ? base64(data) : null;
        }));
        // What was taken is handed over even if a claim came in meanwhile: it is already deleted, and the
        // hub puts it in its checkpoint.
        return json({ now: Date.now(), active: active ? bunnyTime(active.LastChanged || active.DateCreated) : null,
          desk: desk ? bunnyTime(desk.LastChanged || desk.DateCreated) : null, items: taken.filter(Boolean) });
      }
      case 'put-state': {
        const body = await readBody(request, MAX_BODY);
        if (!body || !body.length) return plain(body ? 400 : 413);
        const lease = await readLease(box);
        const refused = gate(lease, query);
        if (refused) return refused;
        await bunny('PUT', `${box}/${slotOf(lease.epoch).state}`, body);
        const after = await readLease(box);
        if (!sameLease(after, lease)) return refuse(after);
        return json({ ok: true });
      }
      case 'put-checkpoint': {
        // body: 4 bytes (big endian) board length, the sealed board, the sealed history
        const id = query.get('id') || '';
        const version = parseInt(query.get('version'), 10);
        const epoch = parseInt(query.get('epoch'), 10) || 0;
        if (!/^[A-Za-z0-9-]{8,64}$/.test(id) || !Number.isFinite(version) || version < 0) return plain(400);
        const body = await readBody(request, 2 * MAX_BODY);
        if (!body || body.length < 4) return plain(body ? 400 : 413);
        const lease = await readLease(box);
        if (lease.phase !== 'handback' || lease.fenced !== epoch || query.get('hub') !== 'desk') return refuse(lease);
        if (lease.checkpoint) return lease.checkpoint.id === id ? json({ ...view(lease), duplicate: true }) : refuse(lease, 'checkpoint-sealed');
        const split = 4 + new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0);
        if (split > body.length) return plain(400);
        const dir = `${box}/e${lease.fenced}/cp-${id}`;
        await bunny('PUT', `${dir}/state.bin`, body.subarray(split));
        await bunny('PUT', `${dir}/board.bin`, body.subarray(4, split));
        // The lease is what makes it a checkpoint: it names it only after both are stored.
        const current = await readLease(box);
        if (current.phase !== 'handback' || current.fenced !== epoch) return refuse(current);
        if (current.checkpoint) return current.checkpoint.id === id ? json({ ...view(current), duplicate: true }) : refuse(current, 'checkpoint-sealed');
        const next = { ...current, checkpoint: { id, version, by: 'desk', at: Date.now() } };
        if (!(await writeLease(box, next))) return refuse(await readLease(box), 'lost-race');
        return json(view(next));
      }
      case 'ack-replay': {
        const id = query.get('id') || '';
        const epoch = parseInt(query.get('epoch'), 10) || 0;
        const lease = await readLease(box);
        if (lease.epoch !== epoch) return refuse(lease);
        // Repeated after a lost answer: the Mac already holds the lease for this checkpoint.
        if (lease.phase === 'active' && lease.holder === 'mac' && lease.replayed === id) return json({ ...view(lease), duplicate: true });
        if (lease.phase !== 'handback' || !lease.checkpoint || lease.checkpoint.id !== id) return refuse(lease, 'no-such-checkpoint');
        const head = await readHead(box, lease);
        const next = { epoch: lease.epoch, holder: 'mac', phase: 'active', at: Date.now(), replayed: id, base: source(lease) };
        if (!(await writeLease(box, next))) return refuse(await readLease(box), 'lost-race');
        // Written after the lease: a copy that stops halfway is read from `base` until it is redone.
        await copyInto(box, source(lease), slotOf(epoch), { version: head.version, at: Date.now(), hub: 'mac' });
        return json(view(next, head));
      }
      case 'yield': {
        const lease = await readLease(box);
        const epoch = parseInt(query.get('epoch'), 10) || 0;
        // Repeated after a lost answer: already yielded.
        if (lease.phase === 'yielded' && lease.holder === 'mac' && lease.epoch === epoch) return json({ ...view(lease), duplicate: true });
        if (query.get('hub') !== 'mac') return refuse(lease);
        const refused = gate(lease, query);
        if (refused) return refused;
        const next = { ...lease, phase: 'yielded', yieldedAt: Date.now() };
        if (!(await writeLease(box, next))) return refuse(await readLease(box), 'lost-race');
        return json(view(next, await readHead(box, next)));
      }
      case 'get-state': {
        const state = await readObject(box, await readLease(box), 'state');
        return state ? bytes(state) : plain(404);
      }
      default:
        return plain(400);
    }
  } catch (e) {
    return new Response(JSON.stringify({ error: 'storage' }), { status: 502, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' } });
  }
}
