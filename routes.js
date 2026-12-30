const crypto = require('crypto');

module.exports = function (ctx) {
  const { route, q, tx, lockUsers, addMsg, hashPin, authUser, newSession, sessionUser, pinUser, safe, round, n, mask, isHost, isParty, canSee, roleOf, loadTrade, tradeSummary, OPEN, HOST_PHONE, BONUS_MES } = ctx;

// ---------- automatic market price ----------
// The price moves with demand: more BUY orders than SELL orders pushes it up, more SELL than BUY pushes it down.
const STEP_MS = 60 * 1000;      // the price can change at most once a minute
const MAX_STEP = 0.02;          // and by at most 2% each time
const MIN_PRICE = 0.01;
const MAX_PRICE = 1000000;
const USER_CAP = 100000;        // one user can only count this many MES per side (stops one person faking demand)
const CHECK_MS = 15 * 1000;     // how often the server looks at the orders
const ACTIVE_MS = 2 * 60 * 1000; // a user counts as "active now" if seen in the last 2 minutes
const r4 = x => Math.round(x * 10000) / 10000;
let lastCheck = 0;

async function updatePrice() {
  await tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(7001)');
    const last = (await c.query('SELECT price, created FROM price_history ORDER BY id DESC LIMIT 1')).rows[0];
    if (!last) return;
    if (Date.now() - n(last.created) < STEP_MS) return;
    const o = await c.query("SELECT type, owner_phone, SUM(mes) AS mes FROM orders WHERE status='open' GROUP BY type, owner_phone");
    let buy = 0, sell = 0;
    o.rows.forEach(x => {
      const v = Math.min(n(x.mes), USER_CAP);
      if (x.type === 'buy') buy += v; else sell += v;
    });
    const total = buy + sell;
    if (!(total > 0)) return;                       // no orders: price stays where it is
    const pressure = (buy - sell) / total;          // -1 (all sellers) ... +1 (all buyers)
    const cur = n(last.price);
    const next = Math.min(MAX_PRICE, Math.max(MIN_PRICE, r4(cur * (1 + pressure * MAX_STEP))));
    if (next === cur) return;
    await c.query('INSERT INTO price_history(price,created) VALUES($1,$2)', [next, Date.now()]);
    await c.query('DELETE FROM price_history WHERE created < $1 AND id < (SELECT MAX(id) FROM price_history)', [Date.now() - 30 * 24 * 3600 * 1000]);
  });
}

async function marketPrice() {
  if (Date.now() - lastCheck > CHECK_MS) {
    lastCheck = Date.now();
    try { await updatePrice(); } catch (e) { console.error('price update failed', e.message); }
  }
  const r = await q('SELECT price FROM price_history ORDER BY id DESC LIMIT 1');
  return r.rows[0] ? n(r.rows[0].price) : 1;
}

route('/api/price', async (req, res) => {
  // the app asks for the price every 15 seconds, so this also tells us who is active
  const tk = String(req.body.token || '');
  if (tk) q('UPDATE users SET last_seen=$1 WHERE phone=(SELECT phone FROM sessions WHERE token=$2 AND exp>$1) AND last_seen<$3', [Date.now(), tk, Date.now() - 10000]).catch(() => {});
  const price = await marketPrice();
  const old = await q('SELECT price FROM price_history WHERE created <= $1 ORDER BY id DESC LIMIT 1', [Date.now() - 24 * 3600 * 1000]);
  let base = old.rows[0] ? n(old.rows[0].price) : null;
  if (base === null) {
    const f = await q('SELECT price FROM price_history ORDER BY id ASC LIMIT 1');
    base = f.rows[0] ? n(f.rows[0].price) : price;
  }
  const change = base > 0 ? Math.round((price - base) / base * 10000) / 100 : 0;
  const h = await q('SELECT price FROM price_history ORDER BY id DESC LIMIT 60');
  const history = h.rows.reverse().map(x => n(x.price));
  res.json({ success: true, price, change, history });
});

// ---------- accounts ----------
route('/api/signup', async (req, res) => {
  let { name, phone, pin } = req.body;
  name = String(name || '').trim(); phone = String(phone || '').trim(); pin = String(pin || '');
  if (name.length < 2 || name.length > 40) return res.json({ success: false, msg: "Enter a valid name" });
  if (!/^\d{9,13}$/.test(phone)) return res.json({ success: false, msg: "Enter a valid phone number" });
  if (!/^\d{4}$/.test(pin)) return res.json({ success: false, msg: "PIN must be 4 digits" });
  const host = !!HOST_PHONE && phone === HOST_PHONE;
  const r = await q(`INSERT INTO users(phone,name,pin,coins,bonus_given) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT (phone) DO NOTHING RETURNING *`, [phone, name, hashPin(pin), host ? BONUS_MES : 0, host]);
  if (!r.rows[0]) return res.json({ success: false, msg: "Account already exists. Please LOGIN" });
  res.json({ success: true, msg: host ? "Account Created! Bonus added" : "Account Created!", user: safe(r.rows[0]), token: await newSession(phone) });
});

route('/api/login', async (req, res) => {
  const phone = String(req.body.phone || '').trim();
  const ex = await q('SELECT 1 FROM users WHERE phone=$1', [phone]);
  if (!ex.rows[0]) return res.json({ success: false, msg: "No account. Please CREATE ACCOUNT first" });
  let u = await authUser(res, phone, req.body.pin);
  if (!u) return;
  if (HOST_PHONE && phone === HOST_PHONE) {
    const b = await q('UPDATE users SET coins=coins+$1, bonus_given=true WHERE phone=$2 AND bonus_given=false RETURNING *', [BONUS_MES, phone]);
    if (b.rows[0]) u = b.rows[0];
  }
  res.json({ success: true, msg: "Welcome " + u.name, user: safe(u), token: await newSession(phone) });
});

route('/api/send', async (req, res) => {
  const toPhone = String(req.body.toPhone || '').trim();
  const coins = round(Number(req.body.coins));
  if (!(coins > 0) || !isFinite(coins) || coins > 1e12) return res.json({ success: false, msg: "Invalid amount" });
  const from = await pinUser(req, res);
  if (!from) return;
  if (from.phone === toPhone) return res.json({ success: false, msg: "You can't send to yourself" });
  const out = await tx(async c => {
    const m = await lockUsers(c, [from.phone, toPhone]);
    const to = m[toPhone], f = m[from.phone];
    if (!to) return { success: false, msg: "❌ " + toPhone + " has NO account. Tell them to create account." };
    if (to.banned) return { success: false, msg: "This account is blocked. You can't send to it." };
    if (n(f.coins) < coins) return { success: false, msg: "Not enough MES" };
    const r = await c.query('UPDATE users SET coins=coins-$1 WHERE phone=$2 RETURNING *', [coins, from.phone]);
    await c.query('UPDATE users SET coins=coins+$1 WHERE phone=$2', [coins, toPhone]);
    return { success: true, msg: "Sent " + coins + " MES to " + to.name, user: safe(r.rows[0]) };
  });
  res.json(out);
});

// ---------- market ----------
route('/api/market/post', async (req, res) => {
  const { type } = req.body;
  const mes = round(Number(req.body.mes));
  if (!['buy', 'sell'].includes(type)) return res.json({ success: false, msg: "Invalid order type" });
  if (!(mes > 0) || mes > 1e9) return res.json({ success: false, msg: "Enter a valid amount of MES" });
  const u = await pinUser(req, res);
  if (!u) return;
  const price = await marketPrice();
  const ksh = round(mes * price);
  if (!(ksh > 0)) return res.json({ success: false, msg: "Order too small" });
  const out = await tx(async c => {
    const m = await lockUsers(c, [u.phone]);
    let cur = m[u.phone];
    if (type === 'sell') {
      if (n(cur.coins) < mes) return { success: false, msg: "Not enough MES" };
      cur = (await c.query('UPDATE users SET coins=coins-$1 WHERE phone=$2 RETURNING *', [mes, u.phone])).rows[0];
    } else {
      if (n(cur.ksh) < ksh) return { success: false, msg: "Not enough KSh. You need KSh " + ksh + " but have KSh " + round(n(cur.ksh)) + ". Deposit first." };
    }
    await c.query('INSERT INTO orders(id,owner_phone,type,mes,price,ksh,status,created) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [crypto.randomBytes(8).toString('hex'), u.phone, type, mes, price, ksh, 'open', Date.now()]);
    return {
      success: true,
      msg: type === 'sell'
        ? "Order posted. Your " + mes + " MES is locked until someone buys it or you cancel."
        : "Buy order posted. When a seller accepts, the trade completes instantly and the KSh is taken from your KSh balance. Keep enough KSh.",
      user: safe(cur)
    };
  });
  res.json(out);
});

route('/api/market/list', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const type = req.body.type;
  if (!['buy', 'sell'].includes(type)) return res.json({ orders: [] });
  const price = await marketPrice();
  const now = Date.now();
  q('UPDATE users SET last_seen=$1 WHERE phone=$2 AND last_seen<$3', [now, u.phone, now - 10000]).catch(() => {});
  const r = await q(`SELECT o.*, w.name AS owner_name, w.last_seen AS owner_seen FROM orders o JOIN users w ON w.phone=o.owner_phone
    WHERE o.status='open' AND o.type=$1 AND o.owner_phone<>$2
    AND (o.type<>'buy' OR w.ksh >= o.mes * $4::numeric)
    ORDER BY (w.last_seen > $3) DESC, o.created DESC LIMIT 100`, [type, u.phone, now - ACTIVE_MS, price]);
  res.json({ price, orders: r.rows.map(o => {
    const seen = n(o.owner_seen);
    return { id: o.id, ownerName: o.owner_name, ownerPhone: mask(o.owner_phone), type: o.type, mes: n(o.mes), price, ksh: round(n(o.mes) * price),
      active: seen > now - ACTIVE_MS, ago: seen > 0 ? Math.floor((now - seen) / 60000) : null };
  }) });
});

route('/api/market/accept', async (req, res) => {
  const taker = await pinUser(req, res);
  if (!taker) return;
  const price = await marketPrice();
  const seen = Number(req.body.price);
  const out = await tx(async c => {
    const orr = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [String(req.body.orderId || '')]);
    const o = orr.rows[0];
    if (!o || o.status !== 'open') return { success: false, refresh: true, msg: "Order no longer available" };
    if (o.owner_phone === taker.phone) return { success: false, msg: "You can't accept your own order" };
    if (seen > 0 && Math.abs(price - seen) / seen > 0.02) return { success: false, refresh: true, msg: "Price changed to KSh " + price + " per MES. Please check and try again." };
    const mes = n(o.mes);
    const ksh = round(mes * price);
    if (!(ksh > 0)) return { success: false, msg: "Order too small" };
    const m = await lockUsers(c, [o.owner_phone, taker.phone]);
    const seller = o.type === 'sell' ? o.owner_phone : taker.phone;
    const buyer = o.type === 'sell' ? taker.phone : o.owner_phone;
    const B = m[buyer], S = m[seller];
    if (!B || !S) return { success: false, msg: "User not found" };
    if (n(B.ksh) < ksh) {
      if (o.type === 'buy') {
        await c.query("UPDATE orders SET status='cancelled' WHERE id=$1", [o.id]);
        return { success: false, refresh: true, msg: "The buyer doesn't have enough KSh. This order was removed." };
      }
      return { success: false, msg: "Not enough KSh. You need KSh " + ksh + ". Deposit first." };
    }
    if (o.type === 'buy') {
      if (n(S.coins) < mes) return { success: false, msg: "Not enough MES" };
      await c.query('UPDATE users SET coins=coins-$1 WHERE phone=$2', [mes, seller]);
    }
    await c.query('UPDATE users SET ksh=ksh-$1, coins=coins+$2 WHERE phone=$3', [ksh, mes, buyer]);
    await c.query('UPDATE users SET ksh=ksh+$1 WHERE phone=$2', [ksh, seller]);
    await c.query("UPDATE orders SET status='done', price=$1, ksh=$2 WHERE id=$3", [price, ksh, o.id]);
    const id = crypto.randomBytes(8).toString('hex');
    await c.query("INSERT INTO trades(id,order_id,seller,buyer,mes,price,ksh,status,created) VALUES($1,$2,$3,$4,$5,$6,$7,'completed',$8)",
      [id, o.id, seller, buyer, mes, price, ksh, Date.now()]);
    await addMsg(c, id, 'system', "✅ Instant trade: " + mes + " MES for KSh " + ksh + " at KSh " + price + " per MES.");
    const me = (await c.query('SELECT * FROM users WHERE phone=$1', [taker.phone])).rows[0];
    return { success: true, msg: "Trade complete", user: safe(me) };
  });
  res.json(out);
});
  route('/api/market/mine', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const price = await marketPrice();
  const r = await q("SELECT * FROM orders WHERE status='open' AND owner_phone=$1 ORDER BY created DESC", [u.phone]);
  res.json({ price, orders: r.rows.map(o => ({ id: o.id, type: o.type, mes: n(o.mes), price, ksh: round(n(o.mes) * price) })) });
});

route('/api/market/cancel', async (req, res) => {
  const u = await pinUser(req, res);
  if (!u) return;
  const out = await tx(async c => {
    const orr = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [String(req.body.orderId || '')]);
    const o = orr.rows[0];
    if (!o || o.status !== 'open' || o.owner_phone !== u.phone) return { success: false, refresh: true, msg: "Order not found" };
    await lockUsers(c, [u.phone]);
    let cur = (await c.query('SELECT * FROM users WHERE phone=$1', [u.phone])).rows[0];
    if (o.type === 'sell') cur = (await c.query('UPDATE users SET coins=coins+$1 WHERE phone=$2 RETURNING *', [o.mes, u.phone])).rows[0];
    await c.query("UPDATE orders SET status='cancelled' WHERE id=$1", [o.id]);
    return { success: true, msg: "Order cancelled." + (o.type === 'sell' ? " MES returned." : ""), user: safe(cur) };
  });
  res.json(out);
});

// ---------- trades ----------
route('/api/trade/mine', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const base = `SELECT t.*, s.name AS seller_name, b.name AS buyer_name FROM trades t
    JOIN users s ON s.phone=t.seller JOIN users b ON b.phone=t.buyer`;
  const mine = await q(base + ' WHERE t.seller=$1 OR t.buyer=$1 ORDER BY t.created DESC LIMIT 30', [u.phone]);
  let disputes = [];
  if (isHost(u)) {
    const d = await q(base + " WHERE t.status='disputed' ORDER BY t.created DESC");
    disputes = d.rows.map(t => tradeSummary(t, u));
  }
  res.json({ trades: mine.rows.map(t => tradeSummary(t, u)), disputes });
});

route('/api/trade/get', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const t = await loadTrade(req.body.tradeId);
  if (!t || !canSee(t, u)) return res.json({ success: false, msg: "Trade not found" });
  const ms = await q('SELECT * FROM messages WHERE trade_id=$1 ORDER BY id DESC LIMIT 300', [t.id]);
  const msgs = ms.rows.reverse();
  let hostInfo = null;
  if (isHost(u) && t.report_reason) {
    const pr = await q('SELECT phone, coins, banned FROM users WHERE phone = ANY($1)', [[t.seller, t.buyer]]);
    const g = p => { const x = pr.rows.find(y => y.phone === p); return x ? { coins: n(x.coins), banned: !!x.banned } : { coins: 0, banned: false }; };
    hostInfo = { seller: g(t.seller), buyer: g(t.buyer) };
  }
  res.json({
    success: true,
    trade: {
      id: t.id, status: t.status, mes: n(t.mes), price: n(t.price), ksh: n(t.ksh),
      open: OPEN.includes(t.status), role: roleOf(t, u),
      seller: { name: t.seller_name, phone: t.seller },
      buyer: { name: t.buyer_name, phone: t.buyer },
      hostInfo,
      report: t.report_reason ? { by: t.report_by === t.seller ? t.seller_name : t.buyer_name, reason: t.report_reason } : null,
      messages: msgs.map(m => ({ mine: m.sender === u.phone, system: m.sender === 'system', name: m.name, text: m.body }))
    }
  });
});

route('/api/trade/chat', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const t = await loadTrade(req.body.tradeId);
  if (!t || !canSee(t, u)) return res.json({ success: false, msg: "Trade not found" });
  if (!OPEN.includes(t.status)) return res.json({ success: false, msg: "Trade is closed" });
  const text = String(req.body.text || '').trim().slice(0, 300);
  if (!text) return res.json({ success: false, msg: "Empty message" });
  const cnt = await q('SELECT COUNT(*) FROM messages WHERE trade_id=$1', [t.id]);
  if (n(cnt.rows[0].count) > 500) return res.json({ success: false, msg: "Chat limit reached" });
  await tx(c => addMsg(c, t.id, u.phone, text));
  res.json({ success: true });
});

// Old escrow routes: kept only so trades started before the update can still be finished.
route('/api/trade/paid', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const out = await tx(async c => {
    const tr = await c.query('SELECT * FROM trades WHERE id=$1 FOR UPDATE', [String(req.body.tradeId || '')]);
    const t = tr.rows[0];
    if (!t || u.phone !== t.buyer) return { success: false, msg: "Only the buyer can do this" };
    if (t.status !== 'active') return { success: false, msg: "Not available now" };
    await c.query("UPDATE trades SET status='paid' WHERE id=$1", [t.id]);
    await addMsg(c, t.id, 'system', u.name + " says they paid KSh " + n(t.ksh) + ". Seller: check your M-Pesa, then release the MES with your PIN.");
    return { success: true, msg: "Marked as paid. Wait for the seller to release." };
  });
  res.json(out);
});

route('/api/trade/release', async (req, res) => {
  const u = await pinUser(req, res);
  if (!u) return;
  const out = await tx(async c => {
    const tr = await c.query('SELECT * FROM trades WHERE id=$1 FOR UPDATE', [String(req.body.tradeId || '')]);
    const t = tr.rows[0];
    if (!t) return { success: false, msg: "Trade not found" };
    if (u.phone !== t.seller) return { success: false, msg: "Only the seller can release MES" };
    if (!['active', 'paid'].includes(t.status)) return { success: false, msg: "Trade is not open" };
    const b = await c.query('UPDATE users SET coins=coins+$1 WHERE phone=$2 RETURNING name', [t.mes, t.buyer]);
    await c.query("UPDATE trades SET status='completed' WHERE id=$1", [t.id]);
    await c.query("UPDATE orders SET status='done' WHERE id=$1", [t.order_id]);
    await addMsg(c, t.id, 'system', "✅ Seller released " + n(t.mes) + " MES to the buyer. Trade complete.");
    const me = (await c.query('SELECT * FROM users WHERE phone=$1', [u.phone])).rows[0];
    return { success: true, msg: "Released " + n(t.mes) + " MES to " + b.rows[0].name, user: safe(me) };
  });
  res.json(out);
});

route('/api/trade/cancel', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const out = await tx(async c => {
    const tr = await c.query('SELECT * FROM trades WHERE id=$1 FOR UPDATE', [String(req.body.tradeId || '')]);
    const t = tr.rows[0];
    if (!t || u.phone !== t.buyer) return { success: false, msg: "Only the buyer can cancel" };
    if (t.status !== 'active') return { success: false, msg: "Can't cancel now. Use REPORT if there is a problem." };
    await c.query('UPDATE users SET coins=coins+$1 WHERE phone=$2', [t.mes, t.seller]);
    await c.query("UPDATE trades SET status='cancelled' WHERE id=$1", [t.id]);
    await c.query("UPDATE orders SET status='cancelled' WHERE id=$1", [t.order_id]);
    await addMsg(c, t.id, 'system', "Buyer cancelled the trade. MES returned to the seller.");
    return { success: true, msg: "Trade cancelled" };
  });
  res.json(out);
});

route('/api/trade/report', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  const out = await tx(async c => {
    const tr = await c.query('SELECT * FROM trades WHERE id=$1 FOR UPDATE', [String(req.body.tradeId || '')]);
    const t = tr.rows[0];
    if (!t || !isParty(t, u)) return { success: false, msg: "Trade not found" };
    if (!['active', 'paid'].includes(t.status)) return { success: false, msg: "Can't report this trade now" };
    if (reason.length < 3) return { success: false, msg: "Please explain what happened" };
    await c.query("UPDATE trades SET status='disputed', report_by=$1, report_reason=$2 WHERE id=$3", [u.phone, reason, t.id]);
    await addMsg(c, t.id, 'system', "🚨 " + u.name + " reported a problem: \"" + reason + "\". The host will review this chat and decide. MES stays locked until then.");
    return { success: true, msg: "Reported to the host. They will review and help." };
  });
  res.json(out);
});

route('/api/trade/resolve', async (req, res) => {
  const u = await pinUser(req, res);
  if (!u) return;
  if (!isHost(u)) return res.json({ success: false, msg: "Only the host can resolve disputes" });
  const action = req.body.action;
  if (!['release', 'refund'].includes(action)) return res.json({ success: false, msg: "Invalid action" });
  const out = await tx(async c => {
    const tr = await c.query('SELECT * FROM trades WHERE id=$1 FOR UPDATE', [String(req.body.tradeId || '')]);
    const t = tr.rows[0];
    if (!t) return { success: false, msg: "Trade not found" };
    if (isParty(t, u)) return { success: false, msg: "You are part of this trade, so you can't resolve it" };
    if (t.status !== 'disputed') return { success: false, msg: "Not a reported trade" };
    if (action === 'release') {
      await c.query('UPDATE users SET coins=coins+$1 WHERE phone=$2', [t.mes, t.buyer]);
      await c.query("UPDATE trades SET status='resolved_release' WHERE id=$1", [t.id]);
      await addMsg(c, t.id, 'system', "✅ Host released " + n(t.mes) + " MES to the buyer.");
    } else {
      await c.query('UPDATE users SET coins=coins+$1 WHERE phone=$2', [t.mes, t.seller]);
      await c.query("UPDATE trades SET status='resolved_refund' WHERE id=$1", [t.id]);
      await addMsg(c, t.id, 'system', "↩️ Host refunded " + n(t.mes) + " MES to the seller.");
    }
    await c.query("UPDATE orders SET status='done' WHERE id=$1", [t.order_id]);
    return { success: true, msg: "Dispute resolved", user: safe(u) };
  });
  res.json(out);
});


// ---------- host powers: ban a user / remove coins (only on reported trades) ----------
async function hostTarget(req, res) {
  const u = await pinUser(req, res);
  if (!u) return null;
  if (!isHost(u)) { res.json({ success: false, msg: "Only the host can do this" }); return null; }
  const role = req.body.target;
  if (!['seller', 'buyer'].includes(role)) { res.json({ success: false, msg: "Invalid user" }); return null; }
  return { u, role };
}

route('/api/host/ban', async (req, res) => {
  const h = await hostTarget(req, res);
  if (!h) return;
  const ban = req.body.ban === true;
  const out = await tx(async c => {
    const tr = await c.query('SELECT * FROM trades WHERE id=$1 FOR UPDATE', [String(req.body.tradeId || '')]);
    const t = tr.rows[0];
    if (!t || !t.report_reason) return { success: false, msg: "This only works on reported trades" };
    const phone = h.role === 'seller' ? t.seller : t.buyer;
    if (isHost({ phone })) return { success: false, msg: "You can't do this to the host account" };
    const nm = (await c.query('SELECT name FROM users WHERE phone=$1', [phone])).rows[0];
    const name = nm ? nm.name : phone;
    if (ban) {
      // cancel their open orders and give back any MES locked in their sell orders
      const oo = await c.query("UPDATE orders SET status='cancelled' WHERE owner_phone=$1 AND status='open' RETURNING type, mes", [phone]);
      let back = 0;
      oo.rows.forEach(x => { if (x.type === 'sell') back += n(x.mes); });
      await lockUsers(c, [phone]);
      await c.query('UPDATE users SET banned=true, coins=coins+$2 WHERE phone=$1', [phone, back]);
      await c.query('DELETE FROM sessions WHERE phone=$1', [phone]);
      await addMsg(c, t.id, 'system', "🚫 Host blocked " + name + "'s account.");
    } else {
      await c.query('UPDATE users SET banned=false WHERE phone=$1', [phone]);
      await addMsg(c, t.id, 'system', "✅ Host unblocked " + name + "'s account.");
    }
    await c.query('INSERT INTO host_actions(host,target,trade_id,action,amount,created) VALUES($1,$2,$3,$4,$5,$6)',
      [h.u.phone, phone, t.id, ban ? 'ban' : 'unban', null, Date.now()]);
    return { success: true, msg: ban ? name + " is blocked" : name + " is unblocked" };
  });
  res.json(out);
});

route('/api/host/removecoins', async (req, res) => {
  const h = await hostTarget(req, res);
  if (!h) return;
  const amount = round(Number(req.body.amount));
  if (!(amount > 0) || !isFinite(amount) || amount > 1e12) return res.json({ success: false, msg: "Enter a valid amount" });
  const out = await tx(async c => {
    const tr = await c.query('SELECT * FROM trades WHERE id=$1 FOR UPDATE', [String(req.body.tradeId || '')]);
    const t = tr.rows[0];
    if (!t || !t.report_reason) return { success: false, msg: "This only works on reported trades" };
    const phone = h.role === 'seller' ? t.seller : t.buyer;
    if (isHost({ phone })) return { success: false, msg: "You can't do this to the host account" };
    const m = await lockUsers(c, [phone]);
    const target = m[phone];
    if (!target) return { success: false, msg: "User not found" };
    if (n(target.coins) < amount) return { success: false, msg: target.name + " only has " + n(target.coins) + " MES" };
    await c.query('UPDATE users SET coins=coins-$1 WHERE phone=$2', [amount, phone]);
    await addMsg(c, t.id, 'system', "🔥 Host removed " + amount + " MES from " + target.name + "'s account.");
    await c.query('INSERT INTO host_actions(host,target,trade_id,action,amount,created) VALUES($1,$2,$3,$4,$5,$6)',
      [h.u.phone, phone, t.id, 'remove_coins', amount, Date.now()]);
    return { success: true, msg: "Removed " + amount + " MES from " + target.name };
  });
  res.json(out);
});

};
// ---------- NEW slow price (this replaces the old one above) ----------
async function updatePrice() {
  await tx(async c => {
    await c.query('SELECT pg_advisory_xact_lock(7001)');
    const last = (await c.query('SELECT price, created FROM price_history ORDER BY id DESC LIMIT 1')).rows[0];
    if (!last || Date.now() - n(last.created) < 60 * 60 * 1000) return; // once an hour
    const o = await c.query("SELECT o.owner_phone, o.type, SUM(o.mes) AS mes, MAX(u.ksh) AS ksh FROM orders o JOIN users u ON u.phone=o.owner_phone WHERE o.status='open' GROUP BY o.type, o.owner_phone");
    const cur = n(last.price);
    let buy = 0, sell = 0;
    const people = new Set();
    o.rows.forEach(x => {
      let v = Math.min(n(x.mes), 1000); // one person counts for 1000 MES at most
      if (x.type === 'buy') { v = Math.min(v, n(x.ksh) / cur); buy += v; }
      else sell += v;
      if (v >= 1) people.add(x.owner_phone);
    });
    if (people.size < 5 || !(buy + sell > 0)) return; // needs 5 people

    let b = (await c.query('SELECT price FROM price_history WHERE created <= $1 ORDER BY id DESC LIMIT 1', [Date.now() - 24 * 3600 * 1000])).rows[0];
    if (!b) b = (await c.query('SELECT price FROM price_history ORDER BY id ASC LIMIT 1')).rows[0];
    const base = n(b.price);

    const pressure = (buy - sell) / (buy + sell);
    let next = cur * (1 + pressure * 0.005); // 0.5% at most
    if (pressure > 0) next = Math.max(cur, Math.min(next, base * 1.05)); // about 5% a day
    else next = Math.min(cur, Math.max(next, base * 0.95));
    next = Math.min(1000000, Math.max(0.01, Math.round(next * 10000) / 10000));
    if (next === cur) return;
    await c.query('INSERT INTO price_history(price,created) VALUES($1,$2)', [next, Date.now()]);
  });
}                                  
