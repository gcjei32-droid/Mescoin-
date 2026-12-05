// shop.js - Host-only shop. The host posts items with a contact number.
// Buyers tap Call / WhatsApp / SMS and agree the deal and payment outside the app.
// Same pattern as wallet.js. No changes needed in page.js or routes.js.

function init(ctx) {
  const { route, q, sessionUser, isHost, round, n, HOST_PHONE } = ctx;

  const ready = q(`
    CREATE TABLE IF NOT EXISTS shop_items (
      id SERIAL PRIMARY KEY,
      host_phone TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      price NUMERIC(24,2),
      currency TEXT NOT NULL DEFAULT 'KSh',
      contact TEXT NOT NULL,
      image_url TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'available',
      created BIGINT NOT NULL,
      expires BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_shop_expires ON shop_items(expires);
  `);
  ready.catch(e => console.error('shop tables failed', e.message));

  const w = (p, fn) => route(p, async (req, res) => { await ready; return fn(req, res); });

  async function hostSession(req, res) {
    const u = await sessionUser(req, res);
    if (!u) return null;
    if (!isHost(u)) { res.json({ success: false, msg: 'Host only' }); return null; }
    return u;
  }

  // 0712345678 / +254712345678 / 712345678  ->  254712345678
  function normPhone(s) {
    let p = String(s || '').replace(/[^0-9]/g, '');
    if (p.startsWith('0')) p = '254' + p.slice(1);
    else if (/^[71][0-9]{8}$/.test(p)) p = '254' + p;
    return /^254[71][0-9]{8}$/.test(p) ? p : null;
  }

  const DAY = 24 * 60 * 60 * 1000;

  // ---------- anyone logged in: list items ----------
  w('/api/shop/list', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    q('DELETE FROM shop_items WHERE expires < $1', [Date.now() - 7 * DAY]).catch(() => {});
    const r = await q('SELECT * FROM shop_items WHERE expires > $1 ORDER BY id DESC LIMIT 100', [Date.now()]);
    res.json({
      success: true,
      isHost: isHost(u),
      items: r.rows.map(x => ({
        id: x.id, title: x.title, description: x.description,
        price: x.price === null ? null : n(x.price), currency: x.currency,
        contact: x.contact, imageUrl: x.image_url, status: x.status
      }))
    });
  });

  // ---------- host only: post item ----------
  w('/api/shop/post', async (req, res) => {
    const h = await hostSession(req, res); if (!h) return;
    const title = String(req.body.title || '').trim().slice(0, 100);
    if (!title) return res.json({ success: false, msg: 'Enter an item title' });
    const description = String(req.body.description || '').trim().slice(0, 1000);

    const rawPrice = String(req.body.price == null ? '' : req.body.price).trim();
    let price = null;
    if (rawPrice !== '') {
      price = round(n(rawPrice));
      if (!(price > 0 && price < 1e12)) return res.json({ success: false, msg: 'Enter a valid price or leave it empty' });
    }
    const currency = req.body.currency === 'MES' ? 'MES' : 'KSh';

    const contact = normPhone(req.body.contact || h.phone || HOST_PHONE);
    if (!contact) return res.json({ success: false, msg: 'Enter a valid phone number, e.g. 0712345678' });

    const image = String(req.body.imageUrl || '').trim();
    if (image && !/^https:\/\/[^\s]{3,480}$/.test(image)) {
      return res.json({ success: false, msg: 'Image link must start with https://' });
    }

    await q(
      'INSERT INTO shop_items(host_phone,title,description,price,currency,contact,image_url,created,expires) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [h.phone, title, description, price, currency, contact, image, Date.now(), Date.now() + 30 * DAY]
    );
    res.json({ success: true, msg: 'Item posted' });
  });

  // ---------- host only: available / reserved / sold ----------
  w('/api/shop/status', async (req, res) => {
    const h = await hostSession(req, res); if (!h) return;
    const status = String(req.body.status || '');
    if (!['available', 'reserved', 'sold'].includes(status)) return res.json({ success: false, msg: 'Bad status' });
    // relisting as available gives it a fresh 30 days
    const r = await q(
      "UPDATE shop_items SET status=$1, expires = CASE WHEN $1='available' THEN $2 ELSE expires END WHERE id=$3 AND host_phone=$4",
      [status, Date.now() + 30 * DAY, parseInt(req.body.id, 10) || 0, h.phone]
    );
    res.json(r.rowCount ? { success: true, msg: 'Updated' } : { success: false, msg: 'Item not found' });
  });

  // ---------- host only: delete ----------
  w('/api/shop/delete', async (req, res) => {
    const h = await hostSession(req, res); if (!h) return;
    const r = await q('DELETE FROM shop_items WHERE id=$1 AND host_phone=$2', [parseInt(req.body.id, 10) || 0, h.phone]);
    res.json(r.rowCount ? { success: true, msg: 'Deleted' } : { success: false, msg: 'Item not found' });
  });
}

// ---------- front-end (added to the page by server.js) ----------
// Note: no backticks, no dollar-brace and no backslashes inside this string.
const ui = `<script>
(function(){
var sv=el('div','');sv.id='shopView';sv.style.display='none';
$('appPage').appendChild(sv);

var home=$('homeView'),anchor=$('hostBtn');
var sb=btn('🛍️ SHOP','yellow',function(){openShop();});
sb.id='shopBtn';
home.insertBefore(sb,anchor);

var _go=go;go=function(v){_go(v);sv.style.display=(v==='shop')?'block':'none';};

var STATUS={available:'🟢 Available',reserved:'🟡 Reserved',sold:'🔴 Sold'};

function field(type,ph){var i=document.createElement('input');i.type=type;i.placeholder=ph;return i;}
function link(txt,href,bg,newTab){
  var a=document.createElement('a');
  a.textContent=txt;a.href=href;
  if(newTab){a.target='_blank';a.rel='noopener';}
  a.style.cssText='display:inline-block;margin:8px 8px 0 0;padding:10px 14px;border-radius:8px;color:#fff;text-decoration:none;font-weight:bold;background:'+bg;
  return a;
}

function postForm(){
  var f=el('div','','box');
  f.appendChild(el('b','Post an item'));
  var t=field('text','Item title');
  var ds=document.createElement('textarea');
  ds.placeholder='Description';
  ds.style.cssText='width:100%;height:80px;padding:12px;border-radius:10px;border:none;background:#333;color:white;box-sizing:border-box';
  var pr=field('number','Price (empty = negotiable)');
  var cu=document.createElement('select');
  [['KSh','Price in KSh'],['MES','Price in MES coins']].forEach(function(c){
    var o=document.createElement('option');o.value=c[0];o.textContent=c[1];cu.appendChild(o);
  });
  var ph=field('tel','Contact phone (empty = your number)');
  var im=field('text','Image link (optional, https://...)');
  f.appendChild(t);f.appendChild(ds);f.appendChild(pr);f.appendChild(cu);f.appendChild(ph);f.appendChild(im);
  f.appendChild(btn('POST ITEM','green',async function(){
    var r=await post('/api/shop/post',{title:t.value,description:ds.value,price:pr.value,currency:cu.value,contact:ph.value,imageUrl:im.value});
    note(r.msg);
    if(r.success)openShop();
  }));
  return f;
}

async function hostAct(path,body){
  var r=await post(path,body);
  note(r.msg);
  if(r.success)openShop();
}

function card(x,host){
  var c=el('div','','box');
  if(x.imageUrl){
    var im=document.createElement('img');
    im.src=x.imageUrl;
    im.style.cssText='width:100%;border-radius:10px;margin-bottom:6px';
    im.onerror=function(){im.remove();};
    c.appendChild(im);
  }
  c.appendChild(el('b',x.title));
  var price=x.price===null?'Negotiable':(x.currency==='MES'?x.price+' MES':'KSh '+x.price);
  c.appendChild(el('div',price+' - '+(STATUS[x.status]||x.status)));
  if(x.description){
    var dd=el('div',x.description);
    dd.style.cssText='white-space:pre-wrap;margin:6px 0;word-break:break-word';
    c.appendChild(dd);
  }
  if(x.status!=='sold'){
    var msg=encodeURIComponent('Hi, I am interested in "'+x.title+'". Is it still available?');
    var row=el('div','');
    row.appendChild(link('📞 Call','tel:+'+x.contact,'#1f6feb'));
    row.appendChild(link('💬 WhatsApp','https://wa.me/'+x.contact+'?text='+msg,'#25D366',true));
    row.appendChild(link('✉️ SMS','sms:+'+x.contact+'?body='+msg,'#555'));
    c.appendChild(row);
  }
  if(host){
    c.appendChild(btn('Mark RESERVED','grey',function(){hostAct('/api/shop/status',{id:x.id,status:'reserved'});}));
    c.appendChild(btn('Mark SOLD','yellow',function(){hostAct('/api/shop/status',{id:x.id,status:'sold'});}));
    c.appendChild(btn('Relist (available)','green',function(){hostAct('/api/shop/status',{id:x.id,status:'available'});}));
    c.appendChild(btn('Delete','red',function(){
      if(confirm('Delete this item?'))hostAct('/api/shop/delete',{id:x.id});
    }));
  }
  var s=el('div','Payment is agreed with the host outside the app. Meet in a public place, check the item first, and do not pay before you see it.');
  s.style.cssText='font-size:11px;opacity:0.7;margin-top:8px';
  c.appendChild(s);
  return c;
}

async function openShop(){
  go('shop');sv.innerHTML='';
  var d=await post('/api/shop/list',{});
  if(!d.success){note(d.msg);return;}
  sv.appendChild(btn('← Back','grey',function(){go('home');}));
  sv.appendChild(el('h3','Shop'));
  if(d.isHost)sv.appendChild(postForm());
  var s=field('text','Search items');
  sv.appendChild(s);
  var box=el('div','');
  sv.appendChild(box);
  function draw(){
    box.innerHTML='';
    var term=s.value.toLowerCase();
    var list=d.items.filter(function(x){return x.title.toLowerCase().indexOf(term)>=0;});
    if(!list.length)box.appendChild(el('p','No items yet.'));
    list.forEach(function(x){box.appendChild(card(x,d.isHost));});
  }
  s.oninput=draw;
  draw();
}
window.openShop=openShop;
})();
</script>`;

module.exports = init;
module.exports.ui = ui;
    
