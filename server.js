// DEEPER — backend: accounts (email + password + email verification), stats, leaderboards, live group rooms
const http = require('http');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { WebSocketServer } = require('ws');
const { DatabaseSync } = require('node:sqlite');

// ---- env ----
require('fs').readFileSync('/root/omnicrm/apps/api/.env', 'utf8').split('\n').forEach((line) => {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
});
const RESEND_KEY = process.env.RESEND_API_KEY || '';
const APP_URL = process.env.DEEPER_APP_URL || 'https://admiralgrant.github.io/bible-quest';

// ---- db ----
const db = new DatabaseSync('/root/bible-quest-server/deeper.db');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  verify_token TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  kind TEXT NOT NULL,           -- quiz | scramble | group_played | group_hosted
  mode TEXT,                    -- category key for quiz, null otherwise
  score INTEGER NOT NULL DEFAULT 0,
  correct INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_events_kind ON events(kind);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
CREATE TABLE IF NOT EXISTS sheet_sync_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  event TEXT NOT NULL,          -- signup | verified | sign_in
  status TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  synced INTEGER NOT NULL DEFAULT 0
);
`);

// ---- helpers ----
const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' });
  res.end(JSON.stringify(obj));
};
const readBody = (req, limit = 100000) => new Promise((resolve) => {
  let b = '';
  req.on('data', (d) => { b += d; if (b.length > limit) req.destroy(); });
  req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
});
const tokenFrom = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');
const authedUser = (req) => {
  const t = tokenFrom(req);
  if (!t) return null;
  const s = db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(t);
  if (!s) return null;
  return db.prepare('SELECT id, email, email_verified, created_at FROM users WHERE id = ?').get(s.user_id);
};
const okEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || ''));

async function sendVerifyEmail(email, token) {
  if (!RESEND_KEY) return console.log('[email] no RESEND key, skipping', email);
  try {
    const link = `${APP_URL}/#verify=${token}`;
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_KEY}` },
      body: JSON.stringify({
        from: 'Deeper <onboarding@resend.dev>',
        to: [email],
        subject: 'Verify your email — Deeper',
        html: `<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;padding:24px;color:#1a1333">
          <h2 style="color:#120d24">Welcome to Deeper</h2>
          <p>Dive deeper into the consciousness of God's word as you relax and play.</p>
          <p style="font-size:15px">Confirm your email to start playing:</p>
          <p><a href="${link}" style="display:inline-block;background:#d4af37;color:#231a05;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:bold">Verify my email</a></p>
          <p style="color:#666;font-size:13px">Or paste this link: ${link}</p>
        </div>`,
      }),
    });
    if (!r.ok) console.log('[email] send failed', r.status, await r.text());
  } catch (e) { console.log('[email] error', e.message); }
}

const SYNC_SECRET = 'deeper-sync-local';
const sheetQueue = (email, event, status) => {
  try { db.prepare('INSERT INTO sheet_sync_queue (email, event, status) VALUES (?, ?, ?)').run(email, event, status); } catch (e) { console.log('[sheet]', e.message); }
};

// ---- routes ----
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'OPTIONS') return json(res, 204, {});

  if (req.method === 'GET' && p === '/') return json(res, 200, { ok: true, service: 'deeper' });

  // register
  if (req.method === 'POST' && p === '/auth/register') {
    const { email, password } = await readBody(req);
    if (!okEmail(email)) return json(res, 400, { error: 'Enter a valid email address.' });
    if (String(password || '').length < 6) return json(res, 400, { error: 'Password must be at least 6 characters.' });
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase())) return json(res, 409, { error: 'An account with this email already exists. Sign in instead.' });
    const token = crypto.randomBytes(16).toString('hex');
    db.prepare('INSERT INTO users (email, password_hash, verify_token) VALUES (?, ?, ?)')
      .run(email.toLowerCase(), bcrypt.hashSync(password, 10), token);
    sheetQueue(email.toLowerCase(), 'signup', 'pending verification');
    sendVerifyEmail(email.toLowerCase(), token);
    return json(res, 200, { ok: true, needs_verification: true, note: 'Check your inbox for the verification link.' });
  }

  // login
  if (req.method === 'POST' && p === '/auth/login') {
    const { email, password } = await readBody(req);
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase());
    if (!u || !bcrypt.compareSync(String(password || ''), u.password_hash)) return json(res, 401, { error: 'Wrong email or password.' });
    if (!u.email_verified) return json(res, 403, { error: 'Verify your email first. Check your inbox (and spam).', needs_verification: true, email: u.email });
    const token = crypto.randomBytes(24).toString('hex');
    db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, u.id);
    sheetQueue(u.email, 'sign_in', 'active');
    return json(res, 200, { token, user: { id: u.id, email: u.email } });
  }

  // verify email
  if (req.method === 'GET' && p === '/auth/verify') {
    const token = url.searchParams.get('token');
    const u = db.prepare('SELECT * FROM users WHERE verify_token = ?').get(token);
    if (!u) return json(res, 400, { error: 'Invalid or expired verification link.' });
    db.prepare('UPDATE users SET email_verified = 1, verify_token = NULL WHERE id = ?').run(u.id);
    sheetQueue(u.email, 'verified', 'active');
    return json(res, 200, { ok: true, verified: true, email: u.email });
  }

  // resend verification
  if (req.method === 'POST' && p === '/auth/resend') {
    const { email } = await readBody(req);
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase());
    if (!u) return json(res, 404, { error: 'No account with this email. Register first.' });
    if (u.email_verified) return json(res, 200, { ok: true, note: 'Email already verified. Sign in.' });
    const token = crypto.randomBytes(16).toString('hex');
    db.prepare('UPDATE users SET verify_token = ? WHERE id = ?').run(token, u.id);
    sendVerifyEmail(u.email, token);
    return json(res, 200, { ok: true, note: 'Verification email sent again. Check your inbox.' });
  }

  // me
  if (req.method === 'GET' && p === '/me') {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in first.' });
    const games = db.prepare('SELECT COUNT(*) AS c FROM events WHERE user_id = ?').get(u.id).c;
    const best = {};
    for (const row of db.prepare("SELECT mode, MAX(score) AS b FROM events WHERE user_id = ? AND mode IS NOT NULL GROUP BY mode").all(u.id)) best[row.mode] = row.b;
    return json(res, 200, { user: u, stats: { games, best } });
  }

  // record an event
  if (req.method === 'POST' && p === '/events') {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in first.' });
    const { kind, mode, score, correct, total } = await readBody(req);
    if (!['quiz', 'scramble', 'group_played', 'group_hosted'].includes(kind)) return json(res, 400, { error: 'Bad event kind.' });
    db.prepare('INSERT INTO events (user_id, kind, mode, score, correct, total) VALUES (?, ?, ?, ?, ?, ?)')
      .run(u.id, kind, mode || null, Number(score) || 0, Number(correct) || 0, Number(total) || 0);
    return json(res, 200, { ok: true });
  }

  // public stats
  if (req.method === 'GET' && p === '/stats') {
    const users = db.prepare('SELECT COUNT(*) AS c FROM users WHERE email_verified = 1').get().c;
    const allGames = db.prepare('SELECT COUNT(*) AS c FROM events').get().c;
    const today = db.prepare("SELECT COUNT(*) AS c FROM events WHERE created_at >= date('now')").get().c;
    const byMode = {};
    for (const r of db.prepare('SELECT kind, COUNT(*) AS c FROM events GROUP BY kind').all()) byMode[r.kind] = r.c;
    return json(res, 200, { users, all_games: allGames, today_games: today, by_mode: byMode });
  }

  // leaderboard
  if (req.method === 'GET' && p === '/leaderboard') {
    const rows = db.prepare(`SELECT u.email, COUNT(e.id) AS games, MAX(e.score) AS best
      FROM events e JOIN users u ON u.id = e.user_id GROUP BY e.user_id ORDER BY games DESC LIMIT 10`).all();
    return json(res, 200, { board: rows });
  }

  // internal sheet sync (local sync script only)
  if (req.method === 'GET' && p === '/internal/sync-queue') {
    if (req.headers['x-sync-secret'] !== SYNC_SECRET) return json(res, 403, { error: 'Forbidden' });
    const rows = db.prepare('SELECT * FROM sheet_sync_queue WHERE synced = 0 ORDER BY id LIMIT 50').all();
    return json(res, 200, { rows });
  }
  if (req.method === 'POST' && p === '/internal/sync-queue/ack') {
    if (req.headers['x-sync-secret'] !== SYNC_SECRET) return json(res, 403, { error: 'Forbidden' });
    const { ids } = await readBody(req);
    if (Array.isArray(ids) && ids.length) {
      db.prepare(`UPDATE sheet_sync_queue SET synced = 1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids.map(Number));
    }
    return json(res, 200, { ok: true });
  }

  // create a live group room
  if (req.method === 'POST' && p === '/create') {
    const u = authedUser(req);
    const { hostName, questions } = await readBody(req, 300000);
    if (!Array.isArray(questions) || questions.length === 0) return json(res, 400, { error: 'Add at least one question.' });
    for (const q of questions) {
      if (!q.q || !Array.isArray(q.options) || q.options.length < 2 || !(q.a >= 0 && q.a < q.options.length)) {
        return json(res, 400, { error: 'Every question needs a text, at least 2 options and a marked correct answer.' });
      }
    }
    const code = makeCode();
    rooms.set(code, { host: null, hostName: String(hostName || 'Host').slice(0, 40), players: new Map(), questions, idx: -1, answers: new Map(), started: false, revealed: false, createdAt: Date.now(), hostUserId: u ? u.id : null });
    return json(res, 200, { code });
  }

  return json(res, 404, { error: 'Not found' });
});

// ---- live rooms ----
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const makeCode = () => { let c = ''; do { c = Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join(''); } while (rooms.has(c)); return c; };

const send = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const broadcast = (room, obj, except) => {
  [room.host, ...[...room.players.values()].map((p) => p.ws)].filter((w) => w && w !== except).forEach((w) => send(w, obj));
};
const stateMsg = (room) => ({ t: 'state', code: room.code, hostName: room.hostName, players: [...room.players.keys()], started: room.started, question: room.idx >= 0 ? { i: room.idx, total: room.questions.length } : null, revealed: room.revealed });

const wss = new WebSocketServer({ server, path: '/room' });
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const code = (url.searchParams.get('code') || '').toUpperCase().trim();
  const name = (url.searchParams.get('name') || 'Player').slice(0, 24);
  const role = url.searchParams.get('role') === 'host' ? 'host' : 'player';
  const room = rooms.get(code);
  if (!room) return ws.close(4000, 'Room not found');
  ws.roomCode = code; ws.role = role; ws.name = name;

  if (role === 'host') {
    room.host = ws; room.code = code;
    send(ws, { t: 'host-welcome', code, players: [...room.players.keys()], questions: room.questions.length });
    broadcast(room, stateMsg(room));
  } else {
    if (room.started) return ws.close(4001, 'Game already started');
    room.players.set(name, { ws, score: 0, lastA: null });
    send(ws, { t: 'joined', code, name, hostName: room.hostName });
    broadcast(room, stateMsg(room));
  }

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const r = rooms.get(code);
    if (!r) return;
    if (role === 'host') {
      if (m.t === 'start') { if (r.started) return; r.started = true; r.idx = -1; hostNext(r, ws); }
      else if (m.t === 'next') { if (!r.revealed) return; hostNext(r, ws); }
      else if (m.t === 'reveal') {
        if (r.revealed) return;
        r.revealed = true;
        const q = r.questions[r.idx];
        const tally = q.options.map(() => 0);
        r.answers.forEach((choice) => { if (choice != null) tally[choice] = (tally[choice] || 0) + 1; });
        const standings = [...r.players.entries()].map(([nm, p]) => ({ name: nm, score: p.score, choice: r.answers.get(nm) })).sort((a, b) => b.score - a.score);
        broadcast(r, { t: 'results', i: r.idx, correct: q.a, tally, standings, over: r.idx + 1 >= r.questions.length }, ws);
      } else if (m.t === 'end') {
        broadcast(r, { t: 'end', standings: [...r.players.entries()].map(([nm, p]) => ({ name: nm, score: p.score })).sort((a, b) => b.score - a.score) });
        if (r.hostUserId) db.prepare('INSERT INTO events (user_id, kind, mode, score, correct, total) VALUES (?, ?, ?, ?, ?, ?)').run(r.hostUserId, 'group_hosted', 'group', 0, 0, r.questions.length);
      }
    } else {
      if (m.t === 'answer' && r.started && !r.revealed && r.idx >= 0 && r.answers.get(name) == null) {
        const q = r.questions[r.idx];
        const choice = Number(m.choice);
        if (choice >= 0 && choice < q.options.length) {
          r.answers.set(name, choice);
          const p = r.players.get(name);
          if (p && choice === q.a) p.score += 100;
          send(r.host, { t: 'answered', name, total: r.answers.size, players: r.players.size });
        }
      }
    }
  });

  ws.on('close', () => {
    const r = rooms.get(code);
    if (!r) return;
    if (role === 'host') { broadcast(r, { t: 'host-left' }); rooms.delete(code); }
    else {
      if (r.players.get(name)?.ws === ws) r.players.delete(name);
      broadcast(r, stateMsg(r));
    }
  });
  ws.on('pong', () => { ws.isAlive = true; });
});

function hostNext(room, hostWs) {
  room.idx += 1;
  room.revealed = false;
  room.answers = new Map();
  if (room.idx >= room.questions.length) {
    broadcast(room, { t: 'end', standings: [...room.players.entries()].map(([nm, p]) => ({ name: nm, score: p.score })).sort((a, b) => b.score - a.score) });
    room.started = false;
    send(hostWs, { t: 'finished' });
    return;
  }
  const q = room.questions[room.idx];
  broadcast(room, { t: 'q', i: room.idx, total: room.questions.length, q: q.q, options: q.options });
  setTimeout(() => {
    const r = rooms.get(room.code);
    if (r && !r.revealed && r.idx === room.idx) {
      r.revealed = true;
      const qq = r.questions[r.idx];
      const tally = qq.options.map(() => 0);
      r.answers.forEach((choice) => { if (choice != null) tally[choice] = (tally[choice] || 0) + 1; });
      const standings = [...r.players.entries()].map(([nm, p]) => ({ name: nm, score: p.score, choice: r.answers.get(nm) })).sort((a, b) => b.score - a.score);
      broadcast(r, { t: 'results', i: r.idx, correct: qq.a, tally, standings, over: r.idx + 1 >= r.questions.length });
    }
  }, 30000);
}

setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) if (now - r.createdAt > 6 * 3600e3) rooms.delete(code);
}, 10 * 60e3);

const PORT = process.env.PORT || 8844;
server.listen(PORT, () => console.log(`Deeper backend on :${PORT}`));
