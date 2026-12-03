const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');
const { createClient } = require('redis');

const app = express();
app.use(express.json());

const HOST_PHONE = String(process.env.HOST_PHONE || '').trim();
const BONUS_MES = 100000000;
if (!HOST_PHONE) console.warn('HOST_PHONE is not set: there will be no host account');
if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is missing'); process.exit(1); }

const dbUrl = process.env.DATABASE_URL;
let dbHost = '';
try { dbHost = new URL(dbUrl).hostname; } catch (e) { console.error('DATABASE_URL is not a valid URL'); process.exit(1); }
console.log('Connecting to DB host:', dbHost);
const pool = new Pool({
  connectionString: dbUrl,
  connectionTimeoutMillis: 10000,
  // Render's internal host has no dots, so it needs no SSL. Any other host does.
  ssl: dbHost.includes('.') ? { rejectUnauthorized: false } : false
});
pool.on('error', e => console.error('pool error', e.message));

// ---------- Redis (PIN lockout) ----------
const redis = process.env.REDIS_URL ? createClient({ url: process.env.REDIS_URL }) : null;
if (redis) redis.on('error', e => console.error('redis error', e.message));
const useRedis = () => !!redis && redis.isReady;

const n = Number;
const round = x => Math.round(x * 100) / 100;
const q = (sql, p) => pool.query(sql, p);
const isHost = u => !!HOST_PHONE && u.phone === HOST_PHONE;
const safe = u => ({ name: u.name, phone: u.phone, coins: round(n(u.coins)), isHost: isHost(u) });
const mask = p => p.slice(0, 4) + '***' + p.slice(-3);

async function initDb() {
  await q(`
    CREATE TABLE IF NOT EXISTS users (
      phone TEXT PRIMARY KEY, name TEXT NOT NULL, pin TEXT NOT NULL,
      coins NUMERIC(24,2) NOT NULL DEFAULT 0 CHECK (coins >= 0),
      bonus_given BOOLEAN NOT NULL DEFAULT false
    );
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, phone TEXT NOT NULL, exp BIGINT NOT NULL);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, owner_phone TEXT NOT NULL, type TEXT NOT NULL,
      mes NUMERIC(24,2) NOT NULL, price NUMERIC(24,2) NOT NULL, ksh NUMERIC(24,2) NOT NULL,
      status TEXT NOT NULL, created BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS trades (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL, seller TEXT NOT NULL, buyer TEXT NOT NULL,
      mes NUMERIC(24,2) NOT NULL, price NUMERIC(24,2) NOT NULL, ksh NUMERIC(24,2) NOT NULL,
      status TEXT NOT NULL, report_by TEXT, report_reason TEXT, created BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY, trade_id TEXT NOT NULL, sender TEXT NOT NULL,
      name TEXT NOT NULL, body TEXT NOT NULL, created BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_trade ON messages(trade_id);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, type);
  `);
}

async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { c.release(); }
}
async function lockUsers(c, phones) {
  const r = await c.query('SELECT * FROM users WHERE phone = ANY($1) ORDER BY phone FOR UPDATE', [[...new Set(phones)]]);
  const m = {};
  r.rows.forEach(x => { m[x.phone] = x; });
  return m;
}
async function addMsg(c, tid, from, text) {
  let name = 'System';
  if (from !== 'system') {
    if (HOST_PHONE && from === HOST_PHONE) name = 'Host';
    else {
      const r = await c.query('SELECT name FROM users WHERE phone=$1', [from]);
      name = r.rows[0] ? r.rows[0].name : from;
    }
  }
  await c.query('INSERT INTO messages(trade_id,sender,name,body,created) VALUES($1,$2,$3,$4,$5)', [tid, from, name, text, Date.now()]);
}

// ---------- PIN hashing ----------
function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pin, salt, 32).toString('hex');
}
function checkPin(pin, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  return crypto.timingSafeEqual(crypto.scryptSync(String(pin), salt, 32), Buffer.from(hash, 'hex'));
}

// ---------- PIN lockout (Redis) + sessions ----------
const mem = {};
const locked = async p => {
  if (useRedis()) { try { return (await redis.exists('lock:' + p)) === 1; } catch (e) {} }
  return !!(mem[p] && mem[p].until && Date.now() < mem[p].until);
};
async function fail(p) {
  if (useRedis()) {
    try {
      const k = 'fails:' + p;
      const c = await redis.incr(k);
      if (c === 1) await redis.expire(k, 300);
      if (c >= 5) { await redis.set('lock:' + p, '1', { EX: 300 }); await redis.del(k); }
      return;
    } catch (e) {}
  }
  const a = mem[p] || (mem[p] = { n: 0, until: 0 });
  a.n++;
  if (a.n >= 5) { a.until = Date.now() + 300000; a.n = 0; }
}
async function clearFails(p) {
  if (useRedis()) { try { await redis.del('fails:' + p); } catch (e) {} }
  delete mem[p];
}

async function authUser(res, phone, pin) {
  const r = await q('SELECT * FROM users WHERE phone=$1', [phone]);
  const u = r.rows[0];
  if (!u) { res.json({ success: false, msg: "No account" }); return null; }
  if (await locked(phone)) { res.json({ success: false, msg: "Too many wrong PINs. Try again in 5 minutes" }); return null; }
  if (!checkPin(String(pin || ''), u.pin)) { await fail(phone); res.json({ success: false, msg: "Wrong PIN" }); return null; }
  await clearFails(phone);
  return u;
}
async function newSession(phone) {
  const token = crypto.randomBytes(24).toString('hex');
  await q('INSERT INTO sessions(token,phone,exp) VALUES($1,$2,$3)', [token, phone, Date.now() + 12 * 3600 * 1000]);
  q('DELETE FROM sessions WHERE exp < $1', [Date.now()]).catch(() => {});
  return token;
}
async function sessionUser(req, res) {
  const r = await q('SELECT u.* FROM sessions s JOIN users u ON u.phone=s.phone WHERE s.token=$1 AND s.exp>$2',
    [String(req.body.token || ''), Date.now()]);
  if (!r.rows[0]) { res.json({ success: false, auth: true, msg: "Session expired. Please login again." }); return null; }
  return r.rows[0];
}
async function pinUser(req, res) {
  const u = await sessionUser(req, res);
  if (!u) return null;
  if (await locked(u.phone)) { res.json({ success: false, msg: "Too many wrong PINs. Try again in 5 minutes" }); return null; }
  if (!checkPin(String(req.body.pin || ''), u.pin)) { await fail(u.phone); res.json({ success: false, msg: "Wrong PIN" }); return null; }
  await clearFails(u.phone);
  return u;
}

const route = (p, fn) => app.post(p, (req, res) => {
  fn(req, res).catch(e => {
    console.error(p, e);
    if (!res.headersSent) res.json({ success: false, msg: "Server error. Try again." });
  });
});

// ---------- trade helpers ----------
const OPEN = ['active', 'paid', 'disputed'];
const isParty = (t, u) => u.phone === t.seller || u.phone === t.buyer;
const canSee = (t, u) => isParty(t, u) || (isHost(u) && !!t.report_reason);
const roleOf = (t, u) => u.phone === t.seller ? 'seller' : u.phone === t.buyer ? 'buyer' : 'host';
async function loadTrade(id) {
  const r = await q(`SELECT t.*, s.name AS seller_name, b.name AS buyer_name FROM trades t
    JOIN users s ON s.phone=t.seller JOIN users b ON b.phone=t.buyer WHERE t.id=$1`, [String(id || '')]);
  return r.rows[0];
}
function tradeSummary(t, me) {
  return {
    id: t.id, status: t.status, mes: n(t.mes), ksh: n(t.ksh), role: roleOf(t, me),
    seller: t.seller_name, buyer: t.buyer_name, reason: t.report_reason || ''
  };
}

// ---------- Google AdSense ----------
app.get('/ads.txt', (req, res) => res.type('text/plain').send('google.com, pub-8670023382303401, DIRECT, f08c47fec0942fa0'));

const ADS = `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-8670023382303401"
     crossorigin="anonymous"></script>`;

app.get('/', (req, res) => res.send(require('./page').replace('</head>', ADS + '</head>')));
require('./routes')({ route, q, tx, lockUsers, addMsg, hashPin, authUser, newSession, sessionUser, pinUser, safe, round, n, mask, isHost, isParty, canSee, roleOf, loadTrade, tradeSummary, OPEN, HOST_PHONE, BONUS_MES });

const PORT = process.env.PORT || 10000;
(async () => {
  try {
    await initDb();
    if (redis) {
      await Promise.race([redis.connect(), new Promise(r => setTimeout(r, 5000))])
        .catch(e => console.error('Redis unavailable, using memory lockout:', e.message));
    }
    app.listen(PORT, () => console.log('Running on ' + PORT + (useRedis() ? ' (Redis on)' : ' (Redis off)')));
  } catch (e) { console.error('Startup failed', e); process.exit(1); }
})();
  
