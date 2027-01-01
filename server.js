// Serves the game page and passes messages between the host's board and the team leaders' phones.
// No dependencies. Games live in memory only: the host's browser holds the real game and
// re-sends it if this server restarts. The secret key never reaches this server.
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const GRACE = 30e3, EXPIRE = 12 * 3600e3, MAX_ROOMS = 500, MAX_BODY = 20e3;
const rooms = new Map(); // join code -> { token, state, host, seats: { R: { pid, res, seen } }, used }

const okRoom = r => typeof r === 'string' && /^[A-Z]{4}$/.test(r);
const okId = p => typeof p === 'string' && /^[a-z0-9]{16,64}$/.test(p);
const okTeam = t => typeof t === 'string' && /^[RBGY]$/.test(t);

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
function send(res, event, data) { if (res) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
function leaders(room, event, data) { for (const s of Object.values(room.seats)) send(s.res, event, data); }
function tellHost(room) {
  const on = {};
  for (const [t, s] of Object.entries(room.seats)) on[t] = !!s.res;
  send(room.host, 'seats', on);
}
function taken(room, team, pid) {
  const s = room.seats[team];
  return !!s && s.pid !== pid && (!!s.res || Date.now() - s.seen < GRACE);
}
function body(req) {
  return new Promise((done, fail) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', d => { s += d; if (s.length > MAX_BODY) { fail(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { const b = JSON.parse(s || '{}'); done(b && typeof b === 'object' ? b : {}); } catch (e) { fail(e); } });
    req.on('error', fail);
  });
}

const post = {
  ping: (b, res) => json(res, 200, { app: 'codenames' }),

  // Host creates or updates its game.
  host(b, res) {
    if (!okRoom(b.room) || !okId(b.token) || !b.state || typeof b.state !== 'object') return json(res, 400, {});
    let room = rooms.get(b.room);
    if (room && room.token !== b.token) return json(res, 409, {});
    if (!room) {
      if (rooms.size >= MAX_ROOMS) return json(res, 503, {});
      rooms.set(b.room, room = { token: b.token, host: null, seats: {} });
    }
    room.state = b.state; room.used = Date.now();
    leaders(room, 'state', room.state);
    json(res, 200, {});
  },
  kick(b, res) {
    const room = okRoom(b.room) && rooms.get(b.room);
    if (!room || room.token !== b.token || !okTeam(b.team)) return json(res, 403, {});
    const s = room.seats[b.team];
    delete room.seats[b.team];
    if (s && s.res) { send(s.res, 'kicked', {}); s.res.end(); }
    tellHost(room); json(res, 200, {});
  },

  // Team leaders.
  room(b, res) {
    const room = okRoom(b.room) && rooms.get(b.room);
    if (!room) return json(res, 404, {});
    const teams = (Array.isArray(room.state.teams) ? room.state.teams : []).filter(okTeam);
    json(res, 200, { teams, taken: teams.filter(t => taken(room, t, b.pid)) });
  },
  join(b, res) {
    const room = okRoom(b.room) && rooms.get(b.room);
    if (!room) return json(res, 404, {});
    if (!okTeam(b.team) || !okId(b.pid)) return json(res, 400, {});
    if (taken(room, b.team, b.pid)) return json(res, 409, {});
    for (const t of Object.keys(room.seats)) if (t !== b.team && room.seats[t].pid === b.pid) {
      const s = room.seats[t]; delete room.seats[t]; if (s.res) s.res.end();
    }
    const old = room.seats[b.team];
    if (!old || old.pid !== b.pid) room.seats[b.team] = { pid: b.pid, res: null, seen: Date.now() };
    tellHost(room); json(res, 200, {});
  },
  leave(b, res) {
    const room = okRoom(b.room) && rooms.get(b.room), s = room && okTeam(b.team) && room.seats[b.team];
    if (s && s.pid === b.pid) { delete room.seats[b.team]; if (s.res) s.res.end(); tellHost(room); }
    json(res, 200, {});
  },
  act(b, res) {
    const room = okRoom(b.room) && rooms.get(b.room), s = room && okTeam(b.team) && room.seats[b.team];
    if (!s || s.pid !== b.pid) return json(res, 403, {});
    if (!room.host) return json(res, 503, {});
    if (b.type !== 'end' && !(b.type === 'reveal' && Number.isInteger(b.i))) return json(res, 400, {});
    room.used = Date.now();
    send(room.host, 'act', { team: b.team, type: b.type, i: b.i, v: String(b.v).slice(0, 40) }); // the host's board makes the final call
    json(res, 200, {});
  }
};

function events(q, req, res) {
  const room = okRoom(q.get('room')) && rooms.get(q.get('room'));
  if (!room) return json(res, 404, {});
  const host = q.get('role') === 'host', team = q.get('team'), seat = !host && okTeam(team) && room.seats[team];
  if (host ? q.get('id') !== room.token : !seat || seat.pid !== q.get('id')) return json(res, 403, {});
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
  const slot = host ? room : seat, name = host ? 'host' : 'res', old = slot[name];
  slot[name] = res;
  if (old) { send(old, 'replaced', {}); old.end(); }
  if (host) leaders(room, 'host', { on: true });
  else { send(res, 'state', room.state); send(res, 'host', { on: !!room.host }); }
  tellHost(room);
  const beat = setInterval(() => send(res, 'beat', {}), 20e3);
  res.on('close', () => {
    clearInterval(beat);
    if (slot[name] !== res) return;
    slot[name] = null;
    if (host) leaders(room, 'host', { on: false }); else { seat.seen = Date.now(); tellHost(room); }
  });
}

setInterval(() => {
  for (const [code, r] of rooms) if (!r.host && Date.now() - r.used > EXPIRE) { leaders(r, 'kicked', {}); rooms.delete(code); }
}, 600e3).unref();

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), m = url.pathname.match(/^\/api\/([a-z]+)$/);
  try {
    if (m && m[1] === 'events' && req.method === 'GET') return events(url.searchParams, req, res);
    if (m) {
      if (req.method !== 'POST' || !Object.hasOwn(post, m[1])) return json(res, 404, {});
      return post[m[1]](await body(req), res);
    }
    if ((url.pathname === '/' || url.pathname === '/index.html') && (req.method === 'GET' || req.method === 'HEAD')) {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : html);
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
  } catch (e) { if (!res.headersSent) json(res, 400, {}); }
}).listen(PORT, '0.0.0.0', () => console.log('Codenames board running on port ' + PORT));
