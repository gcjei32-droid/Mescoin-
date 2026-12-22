
// ---------- SHARE & EARN (keep at the very bottom of shop.js) ----------
const shopInit = module.exports;
const shopUi = shopInit.ui;

module.exports = function (ctx) {
  shopInit(ctx);
  const { route, q, tx, lockUsers, sessionUser, pinUser, isHost, round, n } = ctx;
  let ready;
  const setup = () => ready || (ready = q(`
    ALTER TABLE shop_items ADD COLUMN IF NOT EXISTS commission NUMERIC(24,2) NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS shop_sellers (id SERIAL PRIMARY KEY, phone TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS shop_sales (id SERIAL PRIMARY KEY, item_id INTEGER NOT NULL, seller TEXT NOT NULL, commission NUMERIC(24,2) NOT NULL, created BIGINT NOT NULL);
  `).catch(e => { ready = null; throw e; }));

  route('/api/earn/list', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    await setup();
    await q('INSERT INTO shop_sellers(phone) VALUES($1) ON CONFLICT (phone) DO NOTHING', [u.phone]);
    const s = await q('SELECT id FROM shop_sellers WHERE phone=$1', [u.phone]);
    const t = await q('SELECT COALESCE(SUM(commission),0) AS total FROM shop_sales WHERE seller=$1', [u.phone]);
    const r = await q(`SELECT i.id, i.title, i.price, i.currency, i.contact, i.commission,
      (SELECT id FROM shop_images m WHERE m.item_id=i.id ORDER BY pos, id LIMIT 1) AS img
      FROM shop_items i WHERE i.status='available' AND i.expires>$1 ORDER BY i.id DESC LIMIT 100`, [Date.now()]);
    const items = r.rows.filter(x => isHost(u) || n(x.commission) > 0);
    res.json({ success: true, isHost: isHost(u), code: 'S' + s.rows[0].id, total: n(t.rows[0].total), items });
  });

  route('/api/earn/set', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    if (!isHost(u)) return res.json({ success: false, msg: 'Host only' });
    await setup();
    const c = round(n(req.body.commission));
    if (!(c >= 0 && c < 1e6)) return res.json({ success: false, msg: 'Enter a valid commission' });
    await q('UPDATE shop_items SET commission=$1 WHERE id=$2', [c, parseInt(req.body.id, 10) || 0]);
    res.json({ success: true, msg: 'Commission saved' });
  });

  // Host confirms a paid sale. The commission comes out of the host's KSh balance.
  route('/api/earn/sold', async (req, res) => {
    const u = await pinUser(req, res); if (!u) return;
    if (!isHost(u)) return res.json({ success: false, msg: 'Host only' });
    await setup();
    const sid = parseInt(String(req.body.code || '').trim().replace(/^s/i, ''), 10) || 0;
    const out = await tx(async c => {
      const item = (await c.query('SELECT * FROM shop_items WHERE id=$1 FOR UPDATE', [parseInt(req.body.id, 10) || 0])).rows[0];
      if (!item || item.status === 'sold') return { success: false, msg: 'Item not available' };
      const amt = n(item.commission);
      if (!(amt > 0)) return { success: false, msg: 'Set a commission first' };
      const s = (await c.query('SELECT phone FROM shop_sellers WHERE id=$1', [sid])).rows[0];
      if (!s || s.phone === u.phone) return { success: false, msg: 'Seller code not found' };
      const m = await lockUsers(c, [u.phone, s.phone]);
      if (!m[s.phone] || m[s.phone].banned) return { success: false, msg: 'Seller is not available' };
      if (n(m[u.phone].ksh) < amt) return { success: false, msg: 'Not enough KSh in your balance. Deposit first.' };
      await c.query('UPDATE users SET ksh=ksh-$1 WHERE phone=$2', [amt, u.phone]);
      await c.query('UPDATE users SET ksh=ksh+$1 WHERE phone=$2', [amt, s.phone]);
      await c.query("UPDATE shop_items SET status='sold' WHERE id=$1", [item.id]);
      await c.query('INSERT INTO shop_sales(item_id,seller,commission,created) VALUES($1,$2,$3,$4)', [item.id, s.phone, amt, Date.now()]);
      return { success: true, msg: 'Sale recorded. Seller paid KSh ' + amt };
    });
    res.json(out);
  });
};

// Note: no backticks, no dollar-brace and no backslashes inside this string.
module.exports.ui = shopUi + `<script>
(function(){
var view=el('div','');view.style.display='none';
$('appPage').appendChild(view);
var b=btn('💰 SHARE & EARN','green',function(){open();});
$('homeView').insertBefore(b,$('hostBtn'));
var prev=go;go=function(v){prev(v);view.style.display=(v==='earn')?'block':'none';};

async function act(path,body){
  var r=await post(path,body);note(r.msg);
  if(r.success)open();
}

async function open(){
  go('earn');view.innerHTML='';
  var d=await post('/api/earn/list',{});
  if(!d.success){note(d.msg);return;}
  view.appendChild(btn('← Back','grey',function(){go('home');}));
  view.appendChild(el('p','Your seller code: '+d.code+'. Total earned: KSh '+d.total));
  if(!d.items.length)view.appendChild(el('p','No items to sell yet.'));
  d.items.forEach(function(x){
    var box=el('div','','box');
    var price=x.price===null?'Negotiable':x.currency+' '+Number(x.price);
    box.appendChild(el('b',x.title));
    box.appendChild(el('p',price+'. You earn KSh '+Number(x.commission)));
    box.appendChild(btn('Share on WhatsApp','green',function(){
      var nl=String.fromCharCode(10);
      var order='https://wa.me/'+x.contact+'?text='+encodeURIComponent('I want '+x.title+'. Seller code '+d.code);
      var text=x.title+' - '+price+nl+(x.img?location.origin+'/api/shop/img/'+x.img+nl:'')+'Order here: '+order;
      window.open('https://wa.me/?text='+encodeURIComponent(text),'_blank');
    }));
    if(d.isHost){
      box.appendChild(btn('Set commission','grey',function(){
        var c=prompt('Commission in KSh',Number(x.commission));
        if(c!==null)act('/api/earn/set',{id:x.id,commission:c});
      }));
      box.appendChild(btn('Record paid sale','yellow',function(){
        var code=prompt('Seller code, for example S3');if(!code)return;
        var pin=prompt('Your PIN');if(!pin)return;
        act('/api/earn/sold',{id:x.id,code:code,pin:pin});
      }));
    }
    view.appendChild(box);
  });
}
})();
</script>`;
