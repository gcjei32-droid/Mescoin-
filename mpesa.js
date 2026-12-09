// mpesa.js - Automatic wallet deposits with M-Pesa STK Push (Safaricom Daraja).
// Same pattern as shop.js. Needs these environment variables:
// MPESA_KEY, MPESA_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY, MPESA_CALLBACK_BASE, MPESA_CB_SECRET
// Leave MPESA_ENV unset for sandbox. Set MPESA_ENV=live when you go live.

function init(ctx) {
  const { app, route, q, tx, sessionUser, round, n } = ctx;
  const E = process.env;
  const BASE = E.MPESA_ENV === 'live' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';

  const ready = q(`
    CREATE TABLE IF NOT EXISTS mpesa_deposits (
      id SERIAL PRIMARY KEY,
      phone TEXT NOT NULL,
      amount NUMERIC(24,2) NOT NULL,
      checkout_id TEXT NOT NULL UNIQUE,
      receipt TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created BIGINT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mpesa_receipt ON mpesa_deposits(receipt) WHERE receipt IS NOT NULL;
  `);
  ready.catch(e => console.error('mpesa tables failed', e.message));

  const w = (p, fn) => route(p, async (req, res) => { await ready; return fn(req, res); });

  // Adds the deposit to the user's KSh balance (the users.ksh column made by wallet.js).
  // 1 KSh paid = 1 KSh added. Users then buy MES with this KSh balance.
  async function creditWallet(c, phone, amount) {
    await c.query('UPDATE users SET ksh = ksh + $1 WHERE phone = $2', [round(amount), phone]);
  }

  // 0712345678 / +254712345678 / 712345678  ->  254712345678
  function normPhone(s) {
    let p = String(s || '').replace(/[^0-9]/g, '');
    if (p.startsWith('0')) p = '254' + p.slice(1);
    else if (/^[71][0-9]{8}$/.test(p)) p = '254' + p;
    return /^254[71][0-9]{8}$/.test(p) ? p : null;
  }

  // Reads a Safaricom reply safely: logs it, and never crashes on an empty body.
  async function readReply(r, label) {
    const text = await r.text();
    console.log(label, 'status', r.status, 'body', text.slice(0, 300));
    if (!text) {
      throw new Error(label + ': empty reply from Safaricom (status ' + r.status + ')');
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(label + ': bad reply from Safaricom (status ' + r.status + ')');
    }
  }

  async function token() {
    const auth = Buffer.from(String(E.MPESA_KEY || '').trim() + ':' + String(E.MPESA_SECRET || '').trim()).toString('base64');
    const r = await fetch(BASE + '/oauth/v1/generate?grant_type=client_credentials', {
      headers: { Authorization: 'Basic ' + auth }
    });
    const d = await readReply(r, 'MPESA TOKEN');
    if (!d.access_token) {
      throw new Error('Token failed. Check MPESA_KEY, MPESA_SECRET and MPESA_ENV');
    }
    return d.access_token;
  }

  // ---------- user taps Deposit -> their phone gets the PIN prompt ----------
  w('/api/mpesa/stk', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    const amount = Math.round(n(req.body.amount));
    if (!(amount >= 10 && amount <= 250000)) {
      return res.json({ success: false, msg: 'Amount must be KSh 10 to 250,000' });
    }
    const phone = normPhone(req.body.phone || u.phone);
    if (!phone) return res.json({ success: false, msg: 'Enter a valid M-Pesa number' });

    // Tell us clearly if a setting is missing on Render
    const need = ['MPESA_KEY', 'MPESA_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'MPESA_CALLBACK_BASE', 'MPESA_CB_SECRET'];
    const missing = need.filter(k => !String(E[k] || '').trim());
    if (missing.length) {
      // Shows the real variable NAMES the server can see (never the values),
      // so a typo or extra space in a name on Render becomes visible.
      const seen = Object.keys(E).filter(k => k.toUpperCase().includes('MPESA')).map(k => JSON.stringify(k)).join(', ');
      console.error('MPESA missing env vars:', missing.join(', '), 'Seen:', seen);
      return res.json({ success: false, msg: 'M-Pesa is not set up yet. Missing: ' + missing.join(', ') + '. Names found: ' + seen });
    }

    const shortcode = String(E.MPESA_SHORTCODE).trim();
    const passkey = String(E.MPESA_PASSKEY).trim();
    const callbackBase = String(E.MPESA_CALLBACK_BASE).trim().replace(/\/+$/, '');

    const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
    const password = Buffer.from(shortcode + passkey + ts).toString('base64');
    try {
      const accessToken = await token();
      const r = await fetch(BASE + '/mpesa/stkpush/v1/processrequest', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          BusinessShortCode: shortcode,
          Password: password,
          Timestamp: ts,
          TransactionType: 'CustomerPayBillOnline', // use CustomerBuyGoodsOnline for a Till number
          Amount: amount,
          PartyA: phone,
          PartyB: shortcode,
          PhoneNumber: phone,
          CallBackURL: callbackBase + '/api/mpesa/cb/' + String(E.MPESA_CB_SECRET).trim(),
          AccountReference: 'Deposit',
          TransactionDesc: 'Wallet deposit'
        })
      });
      const d = await readReply(r, 'MPESA STK');
      if (d.ResponseCode !== '0') {
        return res.json({ success: false, msg: d.errorMessage || d.ResponseDescription || 'M-Pesa request failed' });
      }
      // the money is credited to the LOGGED-IN account, never to a phone sent by the client
      await q(
        'INSERT INTO mpesa_deposits(phone,amount,checkout_id,created) VALUES($1,$2,$3,$4)',
        [u.phone, amount, d.CheckoutRequestID, Date.now()]
      );
      res.json({ success: true, id: d.CheckoutRequestID, msg: 'Check your phone and enter your M-Pesa PIN' });
    } catch (e) {
      console.error('stk', e.message);
      res.json({ success: false, msg: 'M-Pesa error: ' + e.message });
    }
  });

  // ---------- Safaricom calls this when the user pays (public, no login) ----------
  app.post('/api/mpesa/cb/:secret', async (req, res) => {
    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
    try {
      if (req.params.secret !== String(E.MPESA_CB_SECRET || '').trim()) return;
      const cb = req.body && req.body.Body && req.body.Body.stkCallback;
      if (!cb) return;
      await ready;

      if (cb.ResultCode !== 0) {
        await q("UPDATE mpesa_deposits SET status='failed' WHERE checkout_id=$1 AND status='pending'", [cb.CheckoutRequestID]);
        return;
      }

      const items = (cb.CallbackMetadata && cb.CallbackMetadata.Item) || [];
      const get = k => { const i = items.find(x => x.Name === k); return i ? i.Value : null; };
      const receipt = String(get('MpesaReceiptNumber') || '');
      const paid = n(get('Amount'));

      await tx(async c => {
        const r = await c.query(
          "UPDATE mpesa_deposits SET status='done', receipt=$2 WHERE checkout_id=$1 AND status='pending' AND amount=$3 RETURNING phone, amount",
          [cb.CheckoutRequestID, receipt, paid]
        );
        if (!r.rows[0]) return; // unknown, already done, or amount mismatch
        await creditWallet(c, r.rows[0].phone, n(r.rows[0].amount));
      });
    } catch (e) {
      console.error('mpesa cb', e.message);
    }
  });

  // ---------- the app polls this to show "Deposit received" ----------
  w('/api/mpesa/status', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    const r = await q(
      'SELECT status FROM mpesa_deposits WHERE checkout_id=$1 AND phone=$2',
      [String(req.body.id || ''), u.phone]
    );
    res.json({ success: true, status: r.rows[0] ? r.rows[0].status : 'unknown' });
  });
}

// ---------- front-end (added to the page by server.js) ----------
// Note: no backticks, no dollar-brace and no backslashes inside this string.
const ui = `<script>
(function(){
function depositConfirm(amount){
  amount=Number(amount);
  if(!(amount>=10)){note('Enter an amount of at least 10');return;}
  var ov=el('div','');
  ov.style.cssText='position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.75);z-index:99;display:flex;align-items:center;justify-content:center;padding:16px';
  var b=el('div','');
  b.style.cssText='background:#222;color:#fff;border-radius:12px;padding:16px;max-width:360px;width:100%';
  b.appendChild(el('h3','Confirm deposit'));
  b.appendChild(el('p','Do you want to pay KSh '+amount.toLocaleString()+' with M-Pesa?'));
  var ph=document.createElement('input');
  ph.type='tel';ph.placeholder='M-Pesa number (empty = your number)';
  b.appendChild(ph);
  var msg=el('p','');
  var yes=btn('YES, PAY NOW','green',async function(){
    yes.disabled=true;
    var r=await post('/api/mpesa/stk',{amount:amount,phone:ph.value});
    msg.textContent=r.msg;
    if(!r.success){yes.disabled=false;return;}
    var tries=0;
    var t=setInterval(async function(){
      tries++;
      var s=await post('/api/mpesa/status',{id:r.id});
      if(s.status==='done'){
        clearInterval(t);
        msg.textContent='Deposit received!';
        note('Deposit received');
        if(window.openWallet)window.openWallet('deposit');
        setTimeout(function(){if(ov.parentNode)document.body.removeChild(ov);},1500);
      }else if(s.status==='failed'){
        clearInterval(t);
        msg.textContent='Payment cancelled or failed.';
        yes.disabled=false;
      }else if(tries>40){
        clearInterval(t);
        msg.textContent='Still waiting. If you paid, it will be added shortly.';
      }
    },3000);
  });
  b.appendChild(yes);b.appendChild(msg);
  b.appendChild(btn('Cancel','red',function(){document.body.removeChild(ov);}));
  ov.appendChild(b);document.body.appendChild(ov);
}
window.depositConfirm=depositConfirm;
})();
</script>`;

module.exports = init;
module.exports.ui = ui;
    
