const crypto = require('crypto');

module.exports = function (ctx) {
  const { route, q, tx, lockUsers, addMsg, hashPin, authUser, newSession, sessionUser, pinUser, safe, round, n, mask, isHost, isParty, canSee, roleOf, loadTrade, tradeSummary, OPEN, HOST_PHONE, BONUS_MES } = ctx;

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
  const mes = round(Number(req.body.mes)), price = round(Number(req.body.price));
  if (!['buy', 'sell'].includes(type)) return res.json({ success: false, msg: "Invalid order type" });
  if (!(mes > 0) || !(price > 0) || mes > 1e9 || price > 1e6) return res.json({ success: false, msg: "Enter a valid amount and price" });
  const ksh = round(mes * price);
  if (!(ksh > 0)) return res.json({ success: false, msg: "Order too small" });
  const u = await pinUser(req, res);
  if (!u) return;
  const out = await tx(async c => {
    const m = await lockUsers(c, [u.phone]);
    let cur = m[u.phone];
    if (type === 'sell') {
      if (n(cur.coins) < mes) return { success: false, msg: "Not enough MES" };
      cur = (await c.query('UPDATE users SET coins=coins-$1 WHERE phone=$2 RETURNING *', [mes, u.phone])).rows[0];
    }
    await c.query('INSERT INTO orders(id,owner_phone,type,mes,price,ksh,status,created) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [crypto.randomBytes(8).toString('hex'), u.phone, type, mes, price, ksh, 'open', Date.now()]);
    return {
      success: true,
      msg: type === 'sell'
        ? "Order posted. Your " + mes + " MES is locked until someone accepts or you cancel."
        : "Buy order posted. When a seller accepts, a chat will open and you pay them by M-Pesa.",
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
  const r = await q(`SELECT o.*, w.name AS owner_name FROM orders o JOIN users w ON w.phone=o.owner_phone
    WHERE o.status='open' AND o.type=$1 AND o.owner_phone<>$2 ORDER BY o.created DESC LIMIT 50`, [type, u.phone]);
  res.json({ orders: r.rows.map(o => ({ id: o.id, ownerName: o.owner_name, ownerPhone: mask(o.owner_phone), type: o.type, mes: n(o.mes), price: n(o.price), ksh: n(o.ksh) })) });
});

route('/api/market/accept', async (req, res) => {
  const taker = await pinUser(req, res);
  if (!taker) return;
  const out = await tx(async c => {
    const orr = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [String(req.body.orderId || '')]);
    const o = orr.rows[0];
    if (!o || o.status !== 'open') return { success: false, refresh: true, msg: "Order no longer available" };
    if (o.owner_phone === taker.phone) return { success: false, msg: "You can't accept your own order" };
    const m = await lockUsers(c, [o.owner_phone, taker.phone]);
    let seller, buyer, takerRow = m[taker.phone];
    if (o.type === 'sell') {
      seller = o.owner_phone; buyer = taker.phone;           // MES already locked in the order
    } else {
      seller = taker.phone; buyer = o.owner_phone;
      if (n(takerRow.coins) < n(o.mes)) return { success: false, msg: "Not enough MES" };
      takerRow = (await c.query('UPDATE users SET coins=coins-$1 WHERE phone=$2 RETURNING *', [o.mes, taker.phone])).rows[0];
    }
    await c.query("UPDATE orders SET status='in_trade' WHERE id=$1", [o.id]);
    const id = crypto.randomBytes(8).toString('hex');
    await c.query(`INSERT INTO trades(id,order_id,seller,buyer,mes,price,ksh,status,created) VALUES($1,$2,$3,$4,$5,$6,$7,'active',$8)`,
      [id, o.id, seller, buyer, o.mes, o.price, o.ksh, Date.now()]);
    await addMsg(c, id, 'system', "Trade started. " + n(o.mes) + " MES is locked in escrow. Buyer: pay KSh " + n(o.ksh) + " to the seller by M-Pesa, then tap I HAVE PAID. Seller: release only after you receive the money.");
    return { success: true, msg: "Trade started", tradeId: id, user: safe(takerRow) };
  });
  res.json(out);
});

route('/api/market/mine', async (req, res) => {
  const u = await sessionUser(req, res);
  if (!u) return;
  const r = await q("SELECT * FROM orders WHERE status='open' AND owner_phone=$1 ORDER BY created DESC", [u.phone]);
  res.json({ orders: r.rows.map(o => ({ id: o.id, type: o.type, mes: n(o.mes), price: n(o.price), ksh: n(o.ksh) })) });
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
  res.json({
    success: true,
    trade: {
      id: t.id, status: t.status, mes: n(t.mes), price: n(t.price), ksh: n(t.ksh),
      open: OPEN.includes(t.status), role: roleOf(t, u),
      seller: { name: t.seller_name, phone: t.seller },
      buyer: { name: t.buyer_name, phone: t.buyer },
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

};
         
