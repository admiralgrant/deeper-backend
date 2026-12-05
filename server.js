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
// Email verification is SUSPENDED until Resend delivery is fixed: new accounts can sign in
// immediately but stay flagged email_verified=0 ("email not verified") in the records.
// Flip to '1' to require verification again (sends the email and blocks login until verified).
const REQUIRE_VERIFY = process.env.EMAIL_VERIFY_REQUIRED === '1';

// ---- db ----
const db = new DatabaseSync('/root/bible-quest-server/deeper.db');
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  email_verified INTEGER NOT NULL DEFAULT 0,
  verify_token TEXT,
  plan TEXT NOT NULL DEFAULT 'free',
  plan_expires_at TEXT,
  church_id INTEGER,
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
  name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  synced INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS churches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  admin_user_id INTEGER NOT NULL UNIQUE,
  code TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS church_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  church_id INTEGER NOT NULL,
  category TEXT NOT NULL DEFAULT 'general',
  question TEXT NOT NULL,
  options TEXT NOT NULL,        -- JSON array of 4
  answer INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_cq_church ON church_questions(church_id);
`);
for (const [col, def] of [['plan', "TEXT NOT NULL DEFAULT 'free'"], ['plan_expires_at', 'TEXT'], ['church_id', 'INTEGER']]) {
  try { db.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`); } catch (e) { /* already exists */ }
}
try { db.exec("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0"); } catch (e) { /* already exists */ }
for (const [col, def] of [
  ['first_name', 'TEXT'], ['middle_name', 'TEXT'], ['last_name', 'TEXT'],
  ['phone', 'TEXT'], ['country', 'TEXT'], ['state', 'TEXT'], ['city', 'TEXT'],
  ['church_name', 'TEXT'], ['birth_date', 'TEXT'], ['referral_source', 'TEXT'],
  ['preferred_language', 'TEXT'], ['pseudonym', 'TEXT'],
]) {
  try { db.exec(`ALTER TABLE users ADD COLUMN ${col} ${def}`); } catch (e) { /* already exists */ }
}
db.prepare("UPDATE users SET is_admin = 1 WHERE email = ?").run('chukwudebelu.ojijieme@gmail.com');

// ---- helpers ----
const json = (res, code, obj) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' });
  res.end(JSON.stringify(obj));
};
const readBody = (req, limit = 100000) => new Promise((resolve) => {
  let b = '';
  req.on('data', (d) => { b += d; if (b.length > limit) req.destroy(); });
  req.on('end', () => { req.rawBody = b; try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
});
const tokenFrom = (req) => (req.headers.authorization || '').replace(/^Bearer /, '');
const authedUser = (req) => {
  const t = tokenFrom(req);
  if (!t) return null;
  const s = db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(t);
  if (!s) return null;
  return db.prepare('SELECT * FROM users WHERE id = ?').get(s.user_id);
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
const sheetQueue = (email, event, status, name) => {
  try { db.prepare('INSERT INTO sheet_sync_queue (email, event, status, name) VALUES (?, ?, ?, ?)').run(email, event, status, name || null); } catch (e) { console.log('[sheet]', e.message); }
};

// ---- plans & payments ----
const PACKS = require('./premium_packs.js');
const PLANS = {
  premium_monthly: { label: 'Premium monthly', amount: 500, days: 30 },
  premium_yearly: { label: 'Premium yearly', amount: 4000, days: 365 },
  church_monthly: { label: 'Church monthly', amount: 10000, days: 30 },
};
const PAYSTACK_KEY = process.env.PAYSTACK_SECRET_KEY || '';
const paystackEnabled = () => !!PAYSTACK_KEY;
const FRONT_URL = process.env.DEEPER_APP_URL || 'https://admiralgrant.github.io/bible-quest';

const planStatus = (u) => {
  const expired = u.plan_expires_at && new Date(u.plan_expires_at).getTime() < Date.now();
  return expired ? { plan: 'free', plan_expires_at: null } : { plan: u.plan, plan_expires_at: u.plan_expires_at };
};

const activatePlan = (userId, planKey, churchName) => {
  const plan = PLANS[planKey];
  if (!plan) throw new Error('Unknown plan');
  const expires = new Date(Date.now() + plan.days * 86400000).toISOString();
  db.prepare('UPDATE users SET plan = ?, plan_expires_at = ? WHERE id = ?').run(planKey, expires, userId);
  if (planKey === 'church_monthly') {
    let church = db.prepare('SELECT * FROM churches WHERE admin_user_id = ?').get(userId);
    if (!church) {
      const code = crypto.randomBytes(3).toString('hex').toUpperCase();
      const name = churchName || 'My Church';
      db.prepare('INSERT INTO churches (name, admin_user_id, code) VALUES (?, ?, ?)').run(name, userId, code);
      church = db.prepare('SELECT * FROM churches WHERE admin_user_id = ?').get(userId);
    }
    db.prepare('UPDATE users SET church_id = ? WHERE id = ?').run(church.id, userId);
  }
};

const churchInfo = (u) => {
  if (!u.church_id) return null;
  const church = db.prepare('SELECT * FROM churches WHERE id = ?').get(u.church_id);
  if (!church) return null;
  const members = db.prepare('SELECT COUNT(*) c FROM users WHERE church_id = ?').get(church.id).c;
  const games = db.prepare(`SELECT COUNT(*) c FROM events e JOIN users m ON m.id = e.user_id WHERE m.church_id = ?`).get(church.id).c;
  const qCount = db.prepare('SELECT COUNT(*) c FROM church_questions WHERE church_id = ?').get(church.id).c;
  return { id: church.id, name: church.name, code: church.code, members, games, questions: qCount, is_admin: church.admin_user_id === u.id };
};

// ---- routes ----
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'OPTIONS') return json(res, 204, {});

  if (req.method === 'GET' && p === '/') return json(res, 200, { ok: true, service: 'deeper' });

  // register
  if (req.method === 'POST' && p === '/auth/register') {
    const b = await readBody(req);
    const email = String(b.email || '').trim();
    const password = String(b.password || '');
    const firstName = String(b.first_name || '').trim();
    const lastName = String(b.last_name || '').trim();
    const middleName = String(b.middle_name || '').trim();
    if (!okEmail(email)) return json(res, 400, { error: 'Enter a valid email address.' });
    if (String(password || '').length < 6) return json(res, 400, { error: 'Password must be at least 6 characters.' });
    if (!firstName || !lastName) return json(res, 400, { error: 'First name and last name are required.' });
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase())) return json(res, 409, { error: 'An account with this email already exists. Sign in instead.' });
    const token = crypto.randomBytes(16).toString('hex');
    // while verification is suspended, accounts are created UNVERIFIED but can sign in;
    // they stay flagged "email not verified" until verified via the link flow when re-enabled
    db.prepare('INSERT INTO users (email, password_hash, verify_token, email_verified, first_name, middle_name, last_name) VALUES (?, ?, ?, 0, ?, ?, ?)')
      .run(email.toLowerCase(), bcrypt.hashSync(password, 10), REQUIRE_VERIFY ? token : null, firstName, middleName, lastName);
    if (REQUIRE_VERIFY) {
      sheetQueue(email.toLowerCase(), 'signup', 'pending verification', `${firstName} ${lastName}`.trim());
      sendVerifyEmail(email.toLowerCase(), token);
      return json(res, 200, { ok: true, needs_verification: true, note: 'Check your inbox for the verification link.' });
    }
    sheetQueue(email.toLowerCase(), 'signup', 'email not verified', `${firstName} ${lastName}`.trim());
    return json(res, 200, { ok: true, needs_verification: false });
  }

  // login
  if (req.method === 'POST' && p === '/auth/login') {
    const { email, password } = await readBody(req);
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').toLowerCase());
    if (!u || !bcrypt.compareSync(String(password || ''), u.password_hash)) return json(res, 401, { error: 'Wrong email or password.' });
    if (!u.email_verified && REQUIRE_VERIFY) return json(res, 403, { error: 'Verify your email first. Check your inbox (and spam).', needs_verification: true, email: u.email });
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
    if (!REQUIRE_VERIFY) return json(res, 400, { error: 'Email verification is currently suspended.' });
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
    if (!u) return json(res, 401, { error: 'Sign in required' });
    const st = db.prepare('SELECT COUNT(*) c FROM events WHERE user_id = ?').get(u.id).c;
    const best = {};
    for (const r of db.prepare('SELECT kind, MAX(score) s FROM events WHERE user_id = ? GROUP BY kind').all(u.id)) best[r.kind] = r.s;
    const ps = planStatus(u);
    return json(res, 200, { user: { id: u.id, email: u.email, plan: ps.plan, plan_expires_at: ps.plan_expires_at, is_admin: !!u.is_admin, email_verified: !!u.email_verified, first_name: u.first_name, middle_name: u.middle_name, last_name: u.last_name, phone: u.phone, country: u.country, state: u.state, city: u.city, church_name: u.church_name, birth_date: u.birth_date, referral_source: u.referral_source, preferred_language: u.preferred_language, pseudonym: u.pseudonym }, stats: { games: st, best }, church: churchInfo({ ...u, ...ps }) });
  }

  // update profile (completion popup + edits)
  if (req.method === 'POST' && p === '/profile') {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    const b = await readBody(req);
    const fields = ['first_name', 'middle_name', 'last_name', 'phone', 'country', 'state', 'city', 'church_name', 'birth_date', 'referral_source', 'preferred_language', 'pseudonym'];
    const sets = [];
    const vals = [];
    for (const f of fields) {
      if (b[f] !== undefined) {
        sets.push(`${f} = ?`);
        vals.push(String(b[f] || '').trim().slice(0, 120));
      }
    }
    if (sets.length) {
      db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, u.id);
      const nu = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id);
      const name = `${nu.first_name || ''} ${nu.last_name || ''}`.trim();
      if (name) sheetQueue(nu.email, 'profile_updated', 'active', name);
    }
    const nu = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id);
    return json(res, 200, { ok: true, user: { first_name: nu.first_name, middle_name: nu.middle_name, last_name: nu.last_name, phone: nu.phone, country: nu.country, state: nu.state, city: nu.city, church_name: nu.church_name, birth_date: nu.birth_date, referral_source: nu.referral_source, preferred_language: nu.preferred_language, pseudonym: nu.pseudonym } });
  }

  // ---- owner dashboard (admin only) ----
  if (req.method === 'GET' && p.startsWith('/admin/')) {
    const u = authedUser(req);
    if (!u || !u.is_admin) return json(res, 403, { error: 'Owner access only' });
    if (p === '/admin/summary') {
      const users = db.prepare('SELECT COUNT(*) c FROM users').get().c;
      const verified = db.prepare('SELECT COUNT(*) c FROM users WHERE email_verified = 1').get().c;
      const allGames = db.prepare('SELECT COUNT(*) c FROM events').get().c;
      const today = db.prepare("SELECT COUNT(*) c FROM events WHERE created_at >= datetime('now','start of day')").get().c;
      const byMode = {};
      for (const r of db.prepare('SELECT kind, COUNT(*) c FROM events GROUP BY kind').all()) byMode[r.kind] = r.c;
      const planCounts = { free: 0, premium: 0, church: 0 };
      for (const r of db.prepare('SELECT plan, COUNT(*) c FROM users GROUP BY plan').all()) planCounts[r.plan] = r.c;
      const activeSubs = db.prepare("SELECT COUNT(*) c FROM users WHERE plan != 'free' AND (plan_expires_at IS NULL OR plan_expires_at > datetime('now'))").get().c;
      const revenue = { premium: 0, church: 0, demo: true };
      const premiumCount = db.prepare("SELECT COUNT(*) c FROM users WHERE plan IN ('premium_monthly','premium_yearly') AND (plan_expires_at IS NULL OR plan_expires_at > datetime('now'))").get().c;
      const churchCount = db.prepare("SELECT COUNT(*) c FROM users WHERE plan = 'church_monthly' AND (plan_expires_at IS NULL OR plan_expires_at > datetime('now'))").get().c;
      revenue.premium = premiumCount * 500;
      revenue.church = churchCount * 10000;
      const gamesByDay = db.prepare("SELECT date(created_at) d, COUNT(*) c FROM events WHERE created_at >= date('now','-14 days') GROUP BY d ORDER BY d").all();
      const signupsByDay = db.prepare("SELECT date(created_at) d, COUNT(*) c FROM users WHERE created_at >= date('now','-14 days') GROUP BY d ORDER BY d").all();
      const churches = db.prepare('SELECT COUNT(*) c FROM churches').get().c;
      return json(res, 200, { users, verified, allGames, today, byMode, planCounts, activeSubs, revenue, gamesByDay, signupsByDay, churches });
    }
    if (p === '/admin/recent') {
      const users = db.prepare('SELECT id, email, first_name, last_name, phone, country, city, church_name, referral_source, pseudonym, plan, email_verified, church_id, created_at FROM users ORDER BY id DESC LIMIT 20').all();
      const games = db.prepare('SELECT e.kind, e.mode, e.score, e.correct, e.total, e.created_at, u.email FROM events e JOIN users u ON u.id = e.user_id ORDER BY e.id DESC LIMIT 20').all();
      return json(res, 200, { users, games });
    }
    if (p === '/admin/churches') {
      const rows = db.prepare('SELECT * FROM churches ORDER BY id DESC').all().map((c) => {
        const members = db.prepare('SELECT COUNT(*) c FROM users WHERE church_id = ?').get(c.id).c;
        const games = db.prepare(`SELECT COUNT(*) c FROM events e JOIN users m ON m.id = e.user_id WHERE m.church_id = ?`).get(c.id).c;
        const admin = db.prepare('SELECT email FROM users WHERE id = ?').get(c.admin_user_id);
        return { id: c.id, name: c.name, code: c.code, created_at: c.created_at, members, games, admin_email: admin?.email };
      });
      return json(res, 200, { churches: rows });
    }
    return json(res, 404, { error: 'Not found' });
  }

  // premium packs + church question pack
  if (req.method === 'GET' && p === '/packs') {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    const ps = planStatus(u);
    const packs = Object.entries(PACKS).map(([key, pack]) => ({
      key, title: pack.title, blurb: pack.blurb, count: pack.questions.length,
      locked: ps.plan === 'free',
    }));
    let churchPack = null;
    if (u.church_id) {
      const cq = db.prepare('SELECT * FROM church_questions WHERE church_id = ?').all(u.church_id);
      churchPack = { key: 'church', title: 'My Church', blurb: 'Questions your church added', count: cq.length, locked: false };
    }
    return json(res, 200, { packs, churchPack, plan: ps.plan });
  }
  if (req.method === 'GET' && p.startsWith('/packs/') && p.endsWith('/questions')) {
    const key = p.split('/')[2];
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    if (key === 'church') {
      if (!u.church_id) return json(res, 403, { error: 'Join a church to see this pack' });
      const rows = db.prepare('SELECT * FROM church_questions WHERE church_id = ?').all(u.church_id);
      return json(res, 200, { questions: rows.map((r) => [r.question, JSON.parse(r.options), r.answer]) });
    }
    const pack = PACKS[key];
    if (!pack) return json(res, 404, { error: 'Pack not found' });
    const ps = planStatus(u);
    if (ps.plan === 'free') return json(res, 403, { error: 'Premium pack. Upgrade to Deeper Premium to unlock.', locked: true });
    return json(res, 200, { questions: pack.questions });
  }

  // ---- payments ----
  if (req.method === 'GET' && p === '/payconfig') {
    return json(res, 200, { enabled: paystackEnabled(), public_key: process.env.PAYSTACK_PUBLIC_KEY || '' });
  }
  if (req.method === 'POST' && p === '/checkout') {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    const { plan, church_name } = await readBody(req);
    const cfg = PLANS[plan];
    if (!cfg) return json(res, 400, { error: 'Unknown plan' });
    if (!paystackEnabled()) return json(res, 503, { error: 'Payments are not configured yet. Check back soon.', demo: true });
    const body = JSON.stringify({
      email: u.email,
      amount: cfg.amount * 100,
      currency: 'NGN',
      metadata: { user_id: u.id, plan, church_name: church_name || null },
      callback_url: `${FRONT_URL}/#paid=REF`,
    });
    const pr = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: { Authorization: `Bearer ${PAYSTACK_KEY}`, 'Content-Type': 'application/json' },
      body,
    });
    const data = await pr.json();
    if (!data.status) return json(res, 502, { error: data.message || 'Paystack error' });
    return json(res, 200, { authorization_url: data.data.authorization_url, reference: data.data.reference });
  }
  if (req.method === 'GET' && p === '/paystack/verify') {
    const ref = url.searchParams.get('reference');
    if (!ref) return json(res, 400, { error: 'Missing reference' });
    if (!paystackEnabled()) return json(res, 503, { error: 'Payments are not configured yet.', demo: true });
    const pr = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(ref)}`, {
      headers: { Authorization: `Bearer ${PAYSTACK_KEY}` },
    });
    const data = await pr.json();
    if (!data.status || data.data?.status !== 'success') return json(res, 402, { error: data.message || 'Payment not confirmed' });
    const meta = data.data.metadata || {};
    try { activatePlan(meta.user_id, meta.plan, meta.church_name); } catch (e) { console.log('[pay]', e.message); }
    return json(res, 200, { ok: true, plan: meta.plan });
  }
  if (req.method === 'POST' && p === '/webhook/paystack') {
    if (!paystackEnabled()) return json(res, 503, { error: 'Paystack not configured' });
    const sig = req.headers['x-paystack-signature'];
    const expected = createHmac('sha512', PAYSTACK_KEY).update(req.rawBody || '').digest('hex');
    if (!sig || sig !== expected) return json(res, 401, { error: 'Invalid signature' });
    const evt = await readBody(req);
    if (evt.event === 'charge.success') {
      const meta = evt.data?.metadata || {};
      if (meta.user_id && meta.plan) {
        try { activatePlan(meta.user_id, meta.plan, meta.church_name); } catch (e) { console.log('[pay]', e.message); }
      }
    }
    return json(res, 200, { ok: true });
  }
  // DEMO ONLY: activates a plan without payment. Refuses to run once Paystack keys exist.
  if (req.method === 'POST' && p === '/demo-activate') {
    if (paystackEnabled()) return json(res, 403, { error: 'Demo disabled, Paystack is live.' });
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    const { plan, church_name } = await readBody(req);
    if (!PLANS[plan]) return json(res, 400, { error: 'Unknown plan' });
    activatePlan(u.id, plan, church_name);
    return json(res, 200, { ok: true, demo: true });
  }

  // ---- church ----
  if (req.method === 'POST' && p === '/church/join') {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    const { code } = await readBody(req);
    const church = db.prepare('SELECT * FROM churches WHERE code = ?').get(String(code || '').trim().toUpperCase());
    if (!church) return json(res, 404, { error: 'Church code not found. Ask your church admin for the code.' });
    db.prepare('UPDATE users SET church_id = ? WHERE id = ?').run(church.id, u.id);
    return json(res, 200, { ok: true, church: { name: church.name, code: church.code } });
  }
  if (req.method === 'POST' && p === '/church/questions') {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    const ps = planStatus(u);
    if (ps.plan !== 'church_monthly' || !u.church_id) return json(res, 403, { error: 'Church plan required' });
    const church = db.prepare('SELECT * FROM churches WHERE id = ? AND admin_user_id = ?').get(u.church_id, u.id);
    if (!church) return json(res, 403, { error: 'Only the church admin can add questions' });
    const b = await readBody(req);
    const q = b.question, options = b.options, answer = Number(b.answer);
    if (!q || !Array.isArray(options) || options.length !== 4 || ![0, 1, 2, 3].includes(answer)) {
      return json(res, 400, { error: 'Question, 4 options and the correct answer (0-3) are required' });
    }
    db.prepare('INSERT INTO church_questions (church_id, category, question, options, answer) VALUES (?, ?, ?, ?, ?)')
      .run(church.id, b.category || 'general', q, JSON.stringify(options), answer);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && p === '/packs/church/ids') {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    if (!u.church_id) return json(res, 403, { error: 'Join a church first' });
    const rows = db.prepare('SELECT id FROM church_questions WHERE church_id = ? ORDER BY id').all(u.church_id);
    return json(res, 200, { ids: rows.map((r) => r.id) });
  }
  if (req.method === 'DELETE' && p.startsWith('/church/questions/')) {
    const u = authedUser(req);
    if (!u) return json(res, 401, { error: 'Sign in required' });
    const id = Number(p.split('/')[3]);
    const ps = planStatus(u);
    if (ps.plan !== 'church_monthly' || !u.church_id) return json(res, 403, { error: 'Church plan required' });
    const church = db.prepare('SELECT * FROM churches WHERE id = ? AND admin_user_id = ?').get(u.church_id, u.id);
    if (!church) return json(res, 403, { error: 'Only the church admin can remove questions' });
    db.prepare('DELETE FROM church_questions WHERE id = ? AND church_id = ?').run(id, church.id);
    return json(res, 200, { ok: true });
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
    const rows = db.prepare(`SELECT u.email, u.pseudonym, u.first_name, u.last_name, COUNT(e.id) AS games, MAX(e.score) AS best
      FROM events e JOIN users u ON u.id = e.user_id GROUP BY e.user_id ORDER BY games DESC LIMIT 10`).all();
    const mask = (em) => em ? em.split('@')[0].slice(0, 2) + '***' : 'player';
    return json(res, 200, { board: rows.map((r) => ({ name: r.pseudonym || r.first_name || mask(r.email), games: r.games, best: r.best })) });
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
