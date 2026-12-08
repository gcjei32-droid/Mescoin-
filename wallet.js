// wallet.js - KSh wallet: Deposit (automatic M-Pesa, or paste M-Pesa message) and Withdraw (host approves)
// KSh balance is separate from MES coins. No changes needed in page.js or routes.js.

const crypto = require('crypto');

function init(ctx) {
  const { route, q, tx, lockUsers, sessionUser, pinUser, safe, round, n, isHost, HOST_PHONE } = ctx;
  const DEPOSIT_PHONE = String(process.env.DEPOSIT_PHONE || HOST_PHONE || '').trim();

  const ready = q(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ksh NUMERIC(24,2) NOT NULL DEFAULT 0 CHECK (ksh >= 0);
    CREATE TABLE IF NOT EXISTS deposits (
      id SERIAL PRIMARY KEY, phone TEXT NOT NULL, message TEXT NOT NULL, code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', amount NUMERIC(24,2), created BIGINT NOT NULL, decided BIGINT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_deposit_code ON deposits(code) WHERE status <> 'rejected';
    CREATE TABLE IF NOT EXISTS withdrawals (
      id SERIAL PRIMARY KEY, phone TEXT NOT NULL, ksh NUMERIC(24,2) NOT NULL, payout_phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created BIGINT NOT NULL, decided BIGINT
    );
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='withdrawals' AND column_name='mes') THEN
        ALTER TABLE withdrawals RENAME COLUMN mes TO ksh;
      END IF;
    END $$;
  `);
  ready.catch(e => console.error('wallet tables failed', e.message));

  const w = (p, fn) => route(p, async (req, res) => { await ready; return fn(req, res); });

  async function hostSession(req, res) {
    const u = await sessionUser(req, res);
    if (!u) return null;
    if (!isHost(u)) { res.json({ success: false, msg: 'Host only' }); return null; }
    return u;
  }
  async function hostPin(req, res) {
    const u = await pinUser(req, res);
    if (!u) return null;
    if (!isHost(u)) { res.json({ success: false, msg: 'Host only' }); return null; }
    return u;
  }
  const pendingKshOf = async (c, phone) => {
    const r = await c.query("SELECT COALESCE(SUM(ksh),0) AS s FROM withdrawals WHERE phone=$1 AND status='pending'", [phone]);
    return n(r.rows[0].s);
  };

  // ---------- user: info + history ----------
  w('/api/wallet/info', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    const dep = await q('SELECT id,status,amount FROM deposits WHERE phone=$1 ORDER BY id DESC LIMIT 10', [u.phone]);
    const wd = await q('SELECT id,ksh,status FROM withdrawals WHERE phone=$1 ORDER BY id DESC LIMIT 10', [u.phone]);
    res.json({
      success: true, depositPhone: DEPOSIT_PHONE, phone: u.phone,
      ksh: round(n(u.ksh)),
      pendingKsh: await pendingKshOf({ query: q }, u.phone),
      deposits: dep.rows.map(x => ({ id: x.id, status: x.status, amount: x.amount === null ? null : n(x.amount) })),
      withdrawals: wd.rows.map(x => ({ id: x.id, status: x.status, ksh: n(x.ksh) }))
    });
  });

  // ---------- user: submit pasted M-Pesa message ----------
  w('/api/deposit/submit', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    const msg = String(req.body.message || '').trim();
    if (msg.length < 20 || msg.length > 1000) return res.json({ success: false, msg: 'Paste the full M-Pesa message you received.' });
    const m = msg.match(/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{10}\b/);
    if (!m) return res.json({ success: false, msg: 'This does not look like an M-Pesa message. Paste the whole message.' });
    const cnt = await q("SELECT COUNT(*) AS c FROM deposits WHERE phone=$1 AND status='pending'", [u.phone]);
    if (n(cnt.rows[0].c) >= 5) return res.json({ success: false, msg: 'You already have 5 deposits waiting. Please wait for the host.' });
    try {
      await q('INSERT INTO deposits(phone,message,code,created) VALUES($1,$2,$3,$4)', [u.phone, msg, m[0], Date.now()]);
    } catch (e) {
      if (e.code === '23505') return res.json({ success: false, msg: 'This M-Pesa message was already submitted.' });
      throw e;
    }
    res.json({ success: true, msg: 'Sent to host. Your KSh will be added once the host confirms.' });
  });

  // ---------- user: request withdrawal ----------
  w('/api/withdraw/request', async (req, res) => {
    const u = await pinUser(req, res); if (!u) return;
    const ksh = round(n(req.body.ksh));
    if (!(ksh > 0)) return res.json({ success: false, msg: 'Enter a valid amount' });
    const payout = String(req.body.payoutPhone || u.phone).trim();
    if (!/^[0-9+]{9,13}$/.test(payout)) return res.json({ success: false, msg: 'Enter a valid M-Pesa number' });
    const r = await tx(async c => {
      const L = await lockUsers(c, [u.phone]);
      const me = L[u.phone];
      const free = n(me.ksh) - await pendingKshOf(c, u.phone);
      if (free < ksh) return { ok: false, free };
      await c.query('INSERT INTO withdrawals(phone,ksh,payout_phone,created) VALUES($1,$2,$3,$4)', [u.phone, ksh, payout, Date.now()]);
      return { ok: true, me };
    });
    if (!r.ok) return res.json({ success: false, msg: 'Not enough balance. You can withdraw up to KSh ' + round(Math.max(0, r.free)) + '.' });
    res.json({ success: true, msg: 'Withdrawal requested. Waiting for host approval.', ksh: round(n(r.me.ksh)) });
  });
                               // ---------- instant buy: buyer pays with KSh balance and gets MES at once ----------
  w('/api/market/buynow', async (req, res) => {
    const buyer = await pinUser(req, res); if (!buyer) return;
    const pr = await q('SELECT price FROM price_history ORDER BY id DESC LIMIT 1');
    const price = pr.rows[0] ? n(pr.rows[0].price) : 1;
    const seen = n(req.body.price);
    const out = await tx(async c => {
      const o = (await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [String(req.body.orderId || '')])).rows[0];
      if (!o || o.status !== 'open' || o.type !== 'sell') return { success: false, refresh: true, msg: 'Order no longer available' };
      if (o.owner_phone === buyer.phone) return { success: false, msg: "You can't buy your own order" };
      if (seen > 0 && Math.abs(price - seen) / seen > 0.02) return { success: false, refresh: true, msg: 'Price changed to KSh ' + price + ' per MES. Please check and try again.' };
      const ksh = round(n(o.mes) * price);
      if (!(ksh > 0)) return { success: false, msg: 'Order too small' };
      const L = await lockUsers(c, [o.owner_phone, buyer.phone]);
      const b = L[buyer.phone], s = L[o.owner_phone];
      if (!b || !s) return { success: false, msg: 'User not found' };
      if (n(b.ksh) < ksh) return { success: false, msg: 'Not enough KSh. You need KSh ' + ksh + ' but have KSh ' + round(n(b.ksh)) + '. Deposit KSh first.' };
      await c.query('UPDATE users SET ksh=ksh-$1 WHERE phone=$2', [ksh, buyer.phone]);
      await c.query('UPDATE users SET ksh=ksh+$1 WHERE phone=$2', [ksh, o.owner_phone]);
      const nb = (await c.query('UPDATE users SET coins=coins+$1 WHERE phone=$2 RETURNING *', [o.mes, buyer.phone])).rows[0];
      await c.query("UPDATE orders SET status='done', price=$1, ksh=$2 WHERE id=$3", [price, ksh, o.id]);
      const id = crypto.randomBytes(8).toString('hex');
      await c.query("INSERT INTO trades(id,order_id,seller,buyer,mes,price,ksh,status,created) VALUES($1,$2,$3,$4,$5,$6,$7,'completed',$8)",
        [id, o.id, o.owner_phone, buyer.phone, o.mes, price, ksh, Date.now()]);
      await c.query('INSERT INTO messages(trade_id,sender,name,body,created) VALUES($1,$2,$3,$4,$5)',
        [id, 'system', 'System', '✅ Instant buy: ' + b.name + ' bought ' + n(o.mes) + ' MES from ' + s.name + ' for KSh ' + ksh + ' at KSh ' + price + ' per MES.', Date.now()]);
      return { success: true, msg: 'Bought ' + n(o.mes) + ' MES for KSh ' + ksh, user: safe(nb) };
    });
    res.json(out);
  });

  // ---------- host: list pending ----------
  w('/api/host/wallet', async (req, res) => {
    const h = await hostSession(req, res); if (!h) return;
    const dep = await q(`SELECT d.id,d.phone,d.message,u.name FROM deposits d JOIN users u ON u.phone=d.phone
      WHERE d.status='pending' ORDER BY d.id`);
    const wd = await q(`SELECT x.id,x.phone,x.ksh,x.payout_phone,u.name,u.ksh AS bal FROM withdrawals x JOIN users u ON u.phone=x.phone
      WHERE x.status='pending' ORDER BY x.id`);
    res.json({
      success: true,
      deposits: dep.rows,
      withdrawals: wd.rows.map(x => ({ id: x.id, phone: x.phone, name: x.name, ksh: n(x.ksh), payout: x.payout_phone, bal: round(n(x.bal)) }))
    });
  });

  // ---------- host: confirm / reject deposit ----------
  w('/api/host/deposit/confirm', async (req, res) => {
    const h = await hostPin(req, res); if (!h) return;
    const id = parseInt(req.body.id, 10);
    const amount = round(n(req.body.amount));
    if (!id || !(amount > 0) || amount > 1e9) return res.json({ success: false, msg: 'Enter a valid amount' });
    const r = await tx(async c => {
      const d = (await c.query('SELECT * FROM deposits WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!d || d.status !== 'pending') return { ok: false, msg: 'Already handled' };
      await lockUsers(c, [d.phone]);
      const upd = await c.query('UPDATE users SET ksh=ksh+$1 WHERE phone=$2 RETURNING name', [amount, d.phone]);
      if (!upd.rows[0]) return { ok: false, msg: 'User not found' };
      await c.query("UPDATE deposits SET status='confirmed',amount=$1,decided=$2 WHERE id=$3", [amount, Date.now(), id]);
      return { ok: true, name: upd.rows[0].name };
    });
    res.json(r.ok ? { success: true, msg: 'Added KSh ' + amount + ' to ' + r.name } : { success: false, msg: r.msg });
  });
  w('/api/host/deposit/reject', async (req, res) => {
    const h = await hostPin(req, res); if (!h) return;
    const r = await q("UPDATE deposits SET status='rejected',decided=$1 WHERE id=$2 AND status='pending'", [Date.now(), parseInt(req.body.id, 10) || 0]);
    res.json(r.rowCount ? { success: true, msg: 'Deposit rejected' } : { success: false, msg: 'Already handled' });
  });

  // ---------- host: approve / reject withdrawal ----------
  w('/api/host/withdraw/approve', async (req, res) => {
    const h = await hostPin(req, res); if (!h) return;
    const id = parseInt(req.body.id, 10) || 0;
    const r = await tx(async c => {
      const x = (await c.query('SELECT * FROM withdrawals WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!x || x.status !== 'pending') return { ok: false, msg: 'Already handled' };
      const L = await lockUsers(c, [x.phone]);
      if (!L[x.phone] || n(L[x.phone].ksh) < n(x.ksh)) return { ok: false, msg: 'User no longer has enough balance' };
      await c.query('UPDATE users SET ksh=ksh-$1 WHERE phone=$2', [x.ksh, x.phone]);
      await c.query("UPDATE withdrawals SET status='approved',decided=$1 WHERE id=$2", [Date.now(), id]);
      return { ok: true, ksh: n(x.ksh), name: L[x.phone].name };
    });
    res.json(r.ok ? { success: true, msg: 'Approved. KSh ' + r.ksh + ' deducted from ' + r.name } : { success: false, msg: r.msg });
  });
  w('/api/host/withdraw/reject', async (req, res) => {
    const h = await hostPin(req, res); if (!h) return;
    const r = await q("UPDATE withdrawals SET status='rejected',decided=$1 WHERE id=$2 AND status='pending'", [Date.now(), parseInt(req.body.id, 10) || 0]);
    res.json(r.rowCount ? { success: true, msg: 'Withdrawal rejected. No balance was deducted.' } : { success: false, msg: 'Already handled' });
  });
}

// ---------- front-end (added to the page by server.js) ----------
const ui = `<script>
(function(){
var wv=el('div','');wv.id='walletView';wv.style.display='none';
$('appPage').appendChild(wv);

// separate KSh balance line under the MES coins line
var cp=$('coins').parentNode;
var kp=el('p','KSh balance: ');
var kb=el('b','0');kb.id='kshBal';kb.style.color='#00c853';
kp.appendChild(kb);kp.appendChild(document.createTextNode(' KSh'));
cp.parentNode.insertBefore(kp,cp.nextSibling);
function setKsh(v){kb.innerText=v;}
async function refreshKsh(){try{var d=await post('/api/wallet/info',{});if(d.success)setKsh(d.ksh);}catch(e){}}

var home=$('homeView'),anchor=$('hostBtn');
function addBtn(id,text,cls,fn){var b=btn(text,cls,fn);b.id=id;home.insertBefore(b,anchor);return b;}
addBtn('depBtn','💰 DEPOSIT KSh','green',function(){openWallet('deposit');});
addBtn('wdBtn','🏧 WITHDRAW KSh','yellow',function(){openWallet('withdraw');});
var pb=addBtn('payBtn','💳 HOST: DEPOSITS & WITHDRAWALS','red',function(){openHostPay();});
pb.style.display='none';
var _go=go;go=function(v){_go(v);wv.style.display=(v==='wallet')?'block':'none';};
var _show=show;show=function(u){_show(u);pb.style.display=u.isHost?'block':'none';refreshKsh();};

var LABEL={pending:'⏳ Waiting for host',confirmed:'✅ Added',approved:'✅ Approved',rejected:'❌ Rejected'};
function field(type,ph){var i=document.createElement('input');i.type=type;i.placeholder=ph;return i;}
function pinField(ph){var i=field('password',ph);i.setAttribute('inputmode','numeric');i.maxLength=4;return i;}
function backBtn(){return btn('← Back','grey',function(){go('home');});}
function fallbackCopy(t){var i=document.createElement('input');i.value=t;document.body.appendChild(i);i.select();try{document.execCommand('copy');note('Number copied');}catch(e){note('Could not copy. Press and hold the number.');}i.remove();}
function copyText(t){
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t).then(function(){note('Number copied');},function(){fallbackCopy(t);});}
  else fallbackCopy(t);
}

async function openWallet(kind){
  go('wallet');wv.innerHTML='';
  var d=await post('/api/wallet/info',{});
  if(!d.success){note(d.msg);return;}
  setKsh(d.ksh);
  wv.appendChild(backBtn());
  if(kind==='deposit'){
    wv.appendChild(el('h3','Deposit KSh'));

    // Option 1: automatic M-Pesa (STK push)
    wv.appendChild(el('b','Option 1: Pay with M-Pesa (automatic)'));
    wv.appendChild(el('p','Enter an amount. You get a PIN prompt on your phone and your KSh is added at once.'));
    var am=field('number','Amount of KSh to deposit');
    wv.appendChild(am);
    wv.appendChild(btn('💳 PAY WITH M-PESA','green',function(){
      if(window.depositConfirm)window.depositConfirm(am.value);
      else note('M-Pesa is not ready. Reload the page.');
    }));

    // Option 2: manual (paste the M-Pesa message, host confirms)
    wv.appendChild(el('b','Option 2: Send money manually'));
    wv.appendChild(el('p','1. Send money by M-Pesa to this number:'));
    var num=el('div',d.depositPhone||'(host has not set a number)','box');
    num.style.fontSize='22px';num.style.color='#FFD700';num.style.textAlign='center';
    wv.appendChild(num);
    wv.appendChild(btn('📋 COPY NUMBER','yellow',function(){copyText(d.depositPhone);}));
    wv.appendChild(el('p','2. Paste the full M-Pesa message you received. The host will check it and add the money to your KSh balance.'));
    var ta=document.createElement('textarea');
    ta.placeholder='Paste M-Pesa message here';
    ta.style.cssText='width:100%;height:110px;padding:12px;border-radius:10px;border:none;background:#333;color:white;box-sizing:border-box';
    wv.appendChild(ta);
    wv.appendChild(btn('SUBMIT FOR CONFIRMATION','green',async function(){
      var r=await post('/api/deposit/submit',{message:ta.value});
      if(r.success){await openWallet('deposit');}
      note(r.msg);
    }));
    wv.appendChild(el('h4','My deposits'));
    if(!d.deposits.length)wv.appendChild(el('p','None yet.'));
    d.deposits.forEach(function(x){
      wv.appendChild(el('div',(LABEL[x.status]||x.status)+(x.amount?' - KSh '+x.amount:''),'box'));
    });
  } else {
    wv.appendChild(el('h3','Withdraw KSh'));
    wv.appendChild(el('p','KSh balance: '+d.ksh+(d.pendingKsh>0?' (KSh '+d.pendingKsh+' already requested)':'')));
    var a=field('number','Amount of KSh to withdraw');
    var p=field('text','M-Pesa number to receive money');p.value=d.phone;
    var pn=pinField('Your PIN');
    wv.appendChild(a);wv.appendChild(p);wv.appendChild(pn);
    wv.appendChild(btn('REQUEST WITHDRAWAL','yellow',async function(){
      var r=await post('/api/withdraw/request',{ksh:a.value,payoutPhone:p.value,pin:pn.value});
      if(r.success){await openWallet('withdraw');}
      else pn.value='';
      note(r.msg);
    }));
    wv.appendChild(el('h4','My withdrawals'));
    if(!d.withdrawals.length)wv.appendChild(el('p','None yet.'));
    d.withdrawals.forEach(function(x){
      wv.appendChild(el('div','KSh '+x.ksh+' - '+(LABEL[x.status]||x.status),'box'));
    });
  }
}

async function openHostPay(){
  go('wallet');wv.innerHTML='';
  var d=await post('/api/host/wallet',{});
  if(!d.success){note(d.msg);return;}
  wv.appendChild(backBtn());
  wv.appendChild(btn('🔄 REFRESH','grey',function(){openHostPay();}));
  var pin=pinField('Your host PIN (needed for each action)');
  wv.appendChild(pin);
  async function act(path,body){
    body.pin=pin.value;
    var r=await post(path,body);
    pin.value='';
    if(r.success){await openHostPay();}
    note(r.msg);
  }
  wv.appendChild(el('h3','Deposits to confirm ('+d.deposits.length+')'));
  if(!d.deposits.length)wv.appendChild(el('p','No pending deposits.'));
  d.deposits.forEach(function(x){
    var c=el('div','','box');
    c.appendChild(el('b',x.name+' ('+x.phone+')'));
    var m=el('div',x.message);
    m.style.cssText='white-space:pre-wrap;background:#111;padding:8px;border-radius:8px;margin:6px 0;font-size:13px;word-break:break-word';
    c.appendChild(m);
    var a=field('number','KSh to add to this user');
    c.appendChild(a);
    c.appendChild(btn('✅ CONFIRM & ADD','green',function(){
      var amt=parseFloat(a.value);
      if(!(amt>0)){alert('Type the KSh amount to add');return;}
      if(!confirm('Add KSh '+amt+' to '+x.name+'?'))return;
      act('/api/host/deposit/confirm',{id:x.id,amount:amt});
    }));
    c.appendChild(btn('❌ REJECT','red',function(){
      if(confirm('Reject this deposit?'))act('/api/host/deposit/reject',{id:x.id});
    }));
    wv.appendChild(c);
  });
  wv.appendChild(el('h3','Withdrawals ('+d.withdrawals.length+')'));
  if(!d.withdrawals.length)wv.appendChild(el('p','No pending withdrawals.'));
  d.withdrawals.forEach(function(x){
    var c=el('div','','box');
    c.appendChild(el('b',x.name+' ('+x.phone+')'));
    c.appendChild(el('div','Wants to withdraw: KSh '+x.ksh));
    c.appendChild(el('div','KSh balance now: '+x.bal));
    c.appendChild(el('div','Send M-Pesa to: '+x.payout));
    c.appendChild(btn('✅ APPROVE (deducts KSh '+x.ksh+')','green',function(){
      if(!confirm('Approve? Send KSh '+x.ksh+' by M-Pesa to '+x.payout+' yourself. It will be deducted from '+x.name+'.'))return;
      act('/api/host/withdraw/approve',{id:x.id});
    }));
    c.appendChild(btn('❌ REJECT','red',function(){
      if(confirm('Reject this withdrawal?'))act('/api/host/withdraw/reject',{id:x.id});
    }));
    wv.appendChild(c);
  });
}
// instant buy: when buying from a seller, pay with the KSh balance and get MES at once
var _pick=pick;
pick=function(o){
  _pick(o);
  if(mode==='buy'){
    $('detailText').innerText='Buy '+o.mes+' MES from '+o.ownerName+' for KSh '+o.ksh+' (KSh '+o.price+' per MES). The KSh is taken from your KSh balance ('+kb.innerText+') and the MES is added to your coins right away. Enter your PIN to confirm.';
  }
};
var _accept=acceptOrder;
acceptOrder=async function(){
  if(mode!=='buy')return _accept();
  if(!cur)return;
  var d=await post('/api/market/buynow',{orderId:cur.id,price:cur.price,pin:$('acceptPin').value});
  note(d.msg);$('acceptPin').value='';
  if(d.success){show(d.user);closeDetail();loadMarket();return;}
  if(d.refresh){closeDetail();loadMarket();}
};
window.openWallet=openWallet;window.openHostPay=openHostPay;
})();
</script>`;

module.exports = init;
module.exports.ui = ui;
                                                                                                                           
