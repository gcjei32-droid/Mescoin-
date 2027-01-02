const express = require('express');
const crypto = require('crypto');
const { Pool } = require('pg');
const { createClient } = require('redis');

const app = express();
app.use(express.json({ limit: '2mb' }));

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
      mes NUMERIC(24,2) NOT NULL, price NUMERIC(24,4) NOT NULL, ksh NUMERIC(24,2) NOT NULL,
      status TEXT NOT NULL, created BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS trades (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL, seller TEXT NOT NULL, buyer TEXT NOT NULL,
      mes NUMERIC(24,2) NOT NULL, price NUMERIC(24,4) NOT NULL, ksh NUMERIC(24,2) NOT NULL,
      status TEXT NOT NULL, report_by TEXT, report_reason TEXT, created BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY, trade_id TEXT NOT NULL, sender TEXT NOT NULL,
      name TEXT NOT NULL, body TEXT NOT NULL, created BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_trade ON messages(trade_id);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, type);
    CREATE TABLE IF NOT EXISTS price_history (id SERIAL PRIMARY KEY, price NUMERIC(24,4) NOT NULL, created BIGINT NOT NULL);
    ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS banned BOOLEAN NOT NULL DEFAULT false;
    CREATE TABLE IF NOT EXISTS host_actions (id SERIAL PRIMARY KEY, host TEXT NOT NULL, target TEXT NOT NULL, trade_id TEXT NOT NULL, action TEXT NOT NULL, amount NUMERIC(24,2), created BIGINT NOT NULL);
    ALTER TABLE orders ALTER COLUMN price TYPE NUMERIC(24,4);
    ALTER TABLE trades ALTER COLUMN price TYPE NUMERIC(24,4);
  `);
  // First ever price (only runs when the history is empty). Change with START_PRICE in Render.
  const startPrice = Math.max(0.01, Number(process.env.START_PRICE) || 1);
  await q('INSERT INTO price_history(price,created) SELECT $1,$2 WHERE NOT EXISTS (SELECT 1 FROM price_history)', [startPrice, Date.now()]);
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
  if (u.banned) { res.json({ success: false, msg: "This account has been blocked by the host." }); return null; }
  return u;
}
async function newSession(phone) {
  const token = crypto.randomBytes(24).toString('hex');
  await q('INSERT INTO sessions(token,phone,exp) VALUES($1,$2,$3)', [token, phone, Date.now() + 12 * 3600 * 1000]);
  q('DELETE FROM sessions WHERE exp < $1', [Date.now()]).catch(() => {});
  return token;
}
async function sessionUser(req, res) {
  const r = await q('SELECT u.* FROM sessions s JOIN users u ON u.phone=s.phone WHERE s.token=$1 AND s.exp>$2 AND u.banned=false',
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

// ---------- PWA (installable app) ----------
app.get('/manifest.json', (req, res) => res.type('application/manifest+json').send(JSON.stringify({
  name: 'Mescoin',
  short_name: 'Mescoin',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#0a0a0a',
  theme_color: '#0a0a0a',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
  ]
})));
// ---------- Push notifications ----------
const webpush = require('web-push');
let vapid = null;

async function initPush() {
  await q('CREATE TABLE IF NOT EXISTS app_keys (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  await q('CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, phone TEXT NOT NULL, sub TEXT NOT NULL)');
  // the keys are made once and saved in your database, so nothing to set in Render
  await q("INSERT INTO app_keys(name,value) VALUES('vapid',$1) ON CONFLICT (name) DO NOTHING", [JSON.stringify(webpush.generateVAPIDKeys())]);
  vapid = JSON.parse((await q("SELECT value FROM app_keys WHERE name='vapid'")).rows[0].value);
  webpush.setVapidDetails('https://mescoin-1.onrender.com', vapid.publicKey, vapid.privateKey);
}
initPush().catch(e => console.error('push setup failed', e.message));

async function notify(phone, title, body) {
  if (!vapid || !phone) return;
  const r = await q('SELECT endpoint, sub FROM push_subs WHERE phone=$1', [phone]);
  for (const x of r.rows) {
    try { await webpush.sendNotification(JSON.parse(x.sub), JSON.stringify({ title, body })); }
    catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await q('DELETE FROM push_subs WHERE endpoint=$1', [x.endpoint]);
      else console.error('push failed', e.message);
    }
  }
}
// what sends a notification
async function afterAction(path, b) {
  if (path === '/api/send') {
    await notify(String(b.toPhone || '').trim(), 'Mescoin received', 'You received ' + round(n(b.coins)) + ' MES');
  } else if (path === '/api/market/accept') {
    const o = (await q('SELECT owner_phone, type, mes FROM orders WHERE id=$1', [String(b.orderId || '')])).rows[0];
    if (o) await notify(o.owner_phone, 'Order completed', 'Your ' + o.type + ' order of ' + n(o.mes) + ' MES is done');
  } else if (path === '/api/trade/report') {
    await notify(HOST_PHONE, 'New dispute', 'A user reported a trade');
  }
}

const PUSH_UI = `<script>
(function(){
  if(!('serviceWorker' in navigator)||!('PushManager' in window))return;
  var saved='';
  async function subscribe(){
    var reg=await navigator.serviceWorker.ready;
    var key=(await (await fetch('/api/push/key')).json()).key;
    var raw=atob((key+'==='.slice((key.length+3)%4)).replace(/-/g,'+').replace(/_/g,'/'));
    var bytes=Uint8Array.from(raw,function(c){return c.charCodeAt(0);});
    var sub=await reg.pushManager.getSubscription()||await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:bytes});
    var d=await post('/api/push/sub',{sub:sub.toJSON()});
    if(!d.success)throw new Error(d.msg);
    b.remove(); // hide the button once notifications are on
  }
  var b=document.createElement('button');
  b.className='green p';
  b.textContent='🔔 Turn on notifications';
  b.onclick=async function(){
    try{
      if(await Notification.requestPermission()!=='granted'){note('Notifications are blocked in your browser settings.');return;}
      await subscribe();saved=token;note('Notifications are on.');
    }catch(e){note('Could not turn on notifications. Try again.');}
  };
  document.getElementById('homeView').appendChild(b);
  setInterval(function(){
    if(token&&token!==saved&&Notification.permission==='granted'){saved=token;subscribe().catch(function(){saved='';});}
  },3000);
})();
</script>`;

app.use((req, res, next) => {
  if (req.method === 'GET' && req.path === '/') {
    const send = res.send.bind(res);
    res.send = html => {
      const s = String(html), i = s.lastIndexOf('</body>');
      return send(i < 0 ? s : s.slice(0, i) + PUSH_UI + s.slice(i));
    };
  } else if (req.method === 'POST') {
    const json = res.json.bind(res);
    res.json = d => {
      if (d && d.success) afterAction(req.path, req.body || {}).catch(e => console.error('notify failed', e.message));
      return json(d);
    };
  }
  next();
});

app.get('/api/push/key', (req, res) => res.json({ key: vapid ? vapid.publicKey : '' }));
app.post('/api/push/sub', async (req, res) => {
  try {
    const u = await sessionUser(req, res);
    if (!u) return;
    const sub = req.body.sub;
    if (!sub || !String(sub.endpoint).startsWith('https://')) return res.json({ success: false, msg: 'Bad subscription' });
    await q('INSERT INTO push_subs(endpoint,phone,sub) VALUES($1,$2,$3) ON CONFLICT (endpoint) DO UPDATE SET phone=$2, sub=$3',
      [sub.endpoint, u.phone, JSON.stringify(sub)]);
    res.json({ success: true });
  } catch (e) { console.error('push sub', e.message); res.json({ success: false, msg: 'Server error' }); }
});

app.get('/sw.js', (req, res) => res.type('application/javascript').send(`
self.addEventListener('fetch',function(){});
self.addEventListener('push',function(e){
  var d=e.data?e.data.json():{};
  e.waitUntil(self.registration.showNotification(d.title||'Mescoin',{body:d.body||'',icon:'/icon-192.png'}));
});
self.addEventListener('notificationclick',function(e){
  e.notification.close();
  e.waitUntil(clients.openWindow('/'));
});
`));
app.get('/icon-192.png', (req, res) => res.sendFile(__dirname + '/icon-192.png'));
app.get('/icon-512.png', (req, res) => res.sendFile(__dirname + '/icon-512.png'));

const PWA = `<link rel="manifest" href="/manifest.json">
<meta name="theme-color" content="#0a0a0a">
<link rel="apple-touch-icon" href="/icon-192.png">
<script>
if('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
var deferredPrompt;
function mkBtn(t, fn) {
  var b = document.createElement('button');
  b.textContent = t;
  b.style.cssText = 'position:fixed;bottom:16px;left:16px;right:16px;z-index:9999;padding:14px;border:none;border-radius:12px;background:#FFD700;color:#000;font-weight:bold;font-size:16px';
  b.onclick = function () { fn(b); };
  if (document.body) document.body.appendChild(b);
  else document.addEventListener('DOMContentLoaded', function () { document.body.appendChild(b); });
}
var isStandalone = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone;
if (!isStandalone) {
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferredPrompt = e;
    mkBtn('Install Mescoin App', function (b) { deferredPrompt.prompt(); b.remove(); });
  });
  if (/iphone|ipad/i.test(navigator.userAgent)) {
    mkBtn('Install: tap Share, then Add to Home Screen', function (b) { b.remove(); });
  }
}
</script>`;

// ---------- About / Privacy / Terms pages ----------
const SITE = 'Mescoin';
const CONTACT = String(process.env.CONTACT_EMAIL || '').trim();
const UPDATED = 'December 2026';
const contactLine = CONTACT
  ? `<p>Questions? Contact us at <a href="mailto:${CONTACT}">${CONTACT}</a>.</p>`
  : `<p>Questions? Message the Host inside the ${SITE} app.</p>`;

function layout(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - ${SITE}</title>
${ADS}
<style>
  body{margin:0;background:#0a0a0a;color:#eee;font-family:Arial,sans-serif;line-height:1.6;}
  .wrap{max-width:720px;margin:0 auto;padding:24px 18px;}
  h1{color:#FFD700;} h2{color:#FFD700;margin-top:28px;font-size:20px;}
  a{color:#FFD700;}
  .card{background:#1b1b1b;border-radius:16px;padding:20px;}
  .nav{text-align:center;padding:18px;font-size:14px;}
  .nav a{margin:0 10px;text-decoration:none;}
</style>
</head>
<body>
<div class="wrap">
  <p><a href="/" style="text-decoration:none;">&larr; Back to ${SITE}</a></p>
  <div class="card">
    <h1>${title}</h1>
    ${body}
  </div>
</div>
<div class="nav"><a href="/about">About</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></div>
</body>
</html>`;
}
const aboutBody = `
<p>${SITE} is a simple peer-to-peer platform where people can buy and sell MES coins with each other, with prices set in Kenyan shillings (KSh).</p>
<h2>How it works</h2>
<p>Create an account with your name, phone number and a 4-digit PIN. You can post an order to buy or sell MES, or accept someone else's order. Each trade has its own chat so the buyer and seller can talk and confirm payment.</p>
<h2>Trade protection</h2>
<p>If something goes wrong, either side can report the trade. The Host can then review the chat and help settle the dispute.</p>
<h2>Our goal</h2>
<p>To give people a simple, fair and transparent place to trade, built to work well on a phone.</p>
${contactLine}`;

const privacyBody = `
<p><em>Last updated: ${UPDATED}</em></p>
<p>This policy explains what information ${SITE} collects and how it is used.</p>
<h2>Information we collect</h2>
<p>When you create an account we collect your name, phone number and a PIN. Your PIN is stored in a scrambled (hashed) form, not as plain text. We also store your coin balance, your orders and trades, and the chat messages sent inside trades.</p>
<h2>How we use it</h2>
<p>We use this information to run your account, match buyers and sellers, show trade chats to the two people involved, and let the Host review reported trades. We do not sell your personal information.</p>
<h2>Login sessions</h2>
<p>When you log in, a session token is created so you stay signed in for a limited time. It expires automatically.</p>
<h2>Advertising and cookies</h2>
<p>We use Google AdSense to show ads. Google and its partners may use cookies to show ads based on your visits to this and other websites. You can learn how Google uses data and how to manage ad personalization at <a href="https://policies.google.com/technologies/ads" target="_blank" rel="noopener">policies.google.com/technologies/ads</a>.</p>
<h2>Who can see your information</h2>
<p>Your phone number and name may be shown to the other person in a trade. The Host can view a trade chat only when that trade has been reported.</p>
<h2>Shop listings</h2>
<p>Items posted in the Shop show the Host's contact phone number to logged-in users, so buyers can call, message or WhatsApp the Host. Payment for Shop items is agreed with the Host outside the app.</p>
<h2>Your choices</h2>
<p>You can stop using ${SITE} at any time. To ask about your account data, contact us using the details below.</p>
${contactLine}`;

const termsBody = `
<p><em>Last updated: ${UPDATED}</em></p>
<p>By using ${SITE} you agree to these terms.</p>
<h2>Eligibility</h2>
<p>You must be 18 or older, or have permission from a parent or guardian, to use ${SITE}.</p>
<h2>Your account</h2>
<p>Keep your PIN private. You are responsible for activity on your account. Give accurate information when you sign up.</p>
<h2>Trading</h2>
<p>${SITE} connects buyers and sellers. Trades are agreed between the two users. Only send or confirm payment when you are sure of the other person. Report a trade if something is wrong.</p>
<h2>Shop</h2>
<p>The Shop lists items sold by the Host. Deals and payments for Shop items are agreed directly between you and the Host outside the app, and ${SITE} is not responsible for them. Meet in a public place, check the item first, and do not pay before you see it.</p>
<h2>No guarantee of value</h2>
<p>MES coins have no guaranteed value. Prices are set by users. ${SITE} does not promise any profit or return.</p>
<h2>Acceptable use</h2>
<p>Do not use ${SITE} for fraud, harassment, illegal activity or to cheat other users. We may limit or close accounts that break these rules.</p>
<h2>Disputes</h2>
<p>The Host may review reported trades and make a decision to settle the dispute. Decisions are made using the information in the trade and its chat.</p>
<h2>Changes</h2>
<p>We may update these terms from time to time. Continuing to use ${SITE} means you accept the updated terms.</p>
${contactLine}`;

app.get('/about', (req, res) => res.send(layout('About', aboutBody)));
app.get('/privacy', (req, res) => res.send(layout('Privacy Policy', privacyBody)));
app.get('/terms', (req, res) => res.send(layout('Terms of Use', termsBody)));

// Main page: adds ads, PWA install, the wallet (deposit/withdraw) screens, the Shop and M-Pesa
// (shop UI must come after wallet UI)
app.get('/', (req, res) => res.send(
  require('./page')
    .replace('</head>', ADS + PWA + '</head>')
    .replace('</body>', () => require('./wallet').ui + require('./shop').ui + require('./mpesa').ui + '</body>')
));

require('./routes')({ route, q, tx, lockUsers, addMsg, hashPin, authUser, newSession, sessionUser, pinUser, safe, round, n, mask, isHost, isParty, canSee, roleOf, loadTrade, tradeSummary, OPEN, HOST_PHONE, BONUS_MES });

// Wallet: KSh deposits and withdrawals
require('./wallet')({ route, q, tx, lockUsers, sessionUser, pinUser, safe, round, n, isHost, HOST_PHONE });

// Shop: host-only listings with call / WhatsApp / SMS contact
require('./shop')({ app, route, q, tx, lockUsers, sessionUser, pinUser, safe, round, n, isHost, HOST_PHONE });

// M-Pesa: automatic deposits
require('./mpesa')({ app, route, q, tx, sessionUser, round, n });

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
