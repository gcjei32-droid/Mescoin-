// shop.js - Host-only shop with photos, plus SELL & EARN.
// The host posts items with an optional KSh commission. A user gets a personal link and shares it.
// A customer orders through the link. When the host confirms the sale, the commission moves
// from the host's KSh balance to the seller's KSh balance.
// Same pattern as wallet.js. No changes needed in page.js or routes.js.

const crypto = require('crypto');

function init(ctx) {
  const { app, route, q, tx, sessionUser, isHost, round, n, HOST_PHONE } = ctx;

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
    CREATE TABLE IF NOT EXISTS shop_images (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL,
      pos INTEGER NOT NULL DEFAULT 0,
      data BYTEA NOT NULL,
      created BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_shop_images_item ON shop_images(item_id);
    ALTER TABLE shop_items ADD COLUMN IF NOT EXISTS commission NUMERIC(24,2) NOT NULL DEFAULT 0;
    CREATE TABLE IF NOT EXISTS shop_links (
      code TEXT PRIMARY KEY,
      item_id INTEGER NOT NULL,
      seller_phone TEXT NOT NULL,
      created BIGINT NOT NULL,
      UNIQUE (item_id, seller_phone)
    );
    CREATE TABLE IF NOT EXISTS shop_orders (
      id SERIAL PRIMARY KEY,
      item_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      seller_phone TEXT NOT NULL,
      buyer_name TEXT NOT NULL,
      buyer_phone TEXT NOT NULL,
      commission NUMERIC(24,2) NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      created BIGINT NOT NULL
    );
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

  const esc = s => String(s).replace(/[&<>"']/g, ch => '&#' + ch.charCodeAt(0) + ';');

  const DAY = 24 * 60 * 60 * 1000;
  const MAX_IMAGES = 3;
  const MAX_IMAGE_BYTES = 400000;
  const MAX_WAITING = 20; // unconfirmed orders allowed per link (limits spam)

  // ---------- serve a photo (an <img> tag cannot send a token, so this is public) ----------
  app.get('/api/shop/img/:id', async (req, res) => {
    try {
      await ready;
      const r = await q('SELECT data FROM shop_images WHERE id=$1', [parseInt(req.params.id, 10) || 0]);
      if (!r.rows[0]) return res.status(404).end();
      res.set({
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=86400, immutable',
        'X-Content-Type-Options': 'nosniff'
      });
      res.send(r.rows[0].data);
    } catch (e) {
      console.error('shop img', e.message);
      res.status(500).end();
    }
  });

  // finds the item behind a seller link, only if it can still be ordered
  async function linkItem(code) {
    const r = await q(
      `SELECT l.seller_phone, i.id, i.title, i.description, i.price, i.commission
       FROM shop_links l JOIN shop_items i ON i.id=l.item_id JOIN users u ON u.phone=l.seller_phone
       WHERE l.code=$1 AND i.status='available' AND i.expires>$2 AND i.commission>0 AND u.banned IS NOT TRUE`,
      [String(code || ''), Date.now()]
    );
    return r.rows[0];
  }

  // ---------- public order page (customers do not need an account) ----------
  app.get('/s/:code', async (req, res) => {
    try {
      await ready;
      const x = await linkItem(req.params.code);
      const head = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Order</title><style>body{font-family:sans-serif;background:#111;color:#fff;max-width:440px;margin:auto;padding:16px}' +
        'img{width:100%;border-radius:10px}input,button{width:100%;box-sizing:border-box;padding:12px;margin-top:8px;border-radius:8px;border:0;font-size:16px}' +
        'button{background:#2e9b4f;color:#fff;font-weight:bold}</style>';
      if (!x) return res.status(404).send(head + '<p>This item is no longer available.</p>');
      const im = await q('SELECT id FROM shop_images WHERE item_id=$1 ORDER BY pos, id', [x.id]);
      const code = String(req.params.code).replace(/[^a-f0-9]/g, '');
      res.send(head +
        im.rows.map(i => '<img src="/api/shop/img/' + Number(i.id) + '">').join('') +
        '<h2>' + esc(x.title) + '</h2><h3>KSh ' + n(x.price).toLocaleString() + '</h3><p>' + esc(x.description) + '</p>' +
        '<input id="nm" placeholder="Your name"><input id="ph" type="tel" placeholder="Your phone, e.g. 0712345678">' +
        '<button id="go">ORDER</button><p id="out"></p>' +
        '<p><small>The shop will contact you. Do not pay before you see the item.</small></p>' +
        '<script>var g=document.getElementById("go");g.onclick=async function(){g.disabled=true;var o=document.getElementById("out");' +
        'try{var r=await fetch("/api/shop/order",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:"' + code + '",' +
        'name:document.getElementById("nm").value,phone:document.getElementById("ph").value})});var d=await r.json();o.textContent=d.msg;if(!d.success)g.disabled=false;}' +
        'catch(e){o.textContent="Could not send. Try again.";g.disabled=false;}};</script>');
    } catch (e) {
      console.error('shop order page', e.message);
      res.status(500).send('Something went wrong');
    }
  });

  w('/api/shop/order', async (req, res) => {
    const name = String(req.body.name || '').trim().slice(0, 40);
    const phone = normPhone(req.body.phone);
    if (name.length < 2 || !phone) return res.json({ success: false, msg: 'Enter your name and a valid phone number' });
    const x = await linkItem(req.body.code);
    if (!x) return res.json({ success: false, msg: 'This item is no longer available' });
    if (normPhone(x.seller_phone) === phone) return res.json({ success: false, msg: 'You cannot order through your own link' });
    const c = await q(
      "SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE buyer_phone=$3) AS mine FROM shop_orders WHERE item_id=$1 AND status='new' AND (seller_phone=$2 OR buyer_phone=$3)",
      [x.id, x.seller_phone, phone]
    );
    if (n(c.rows[0].mine) > 0) return res.json({ success: false, msg: 'You already ordered this. The shop will contact you.' });
    if (n(c.rows[0].total) >= MAX_WAITING) return res.json({ success: false, msg: 'Too many waiting orders. Try again later.' });
    await q(
      'INSERT INTO shop_orders(item_id,title,seller_phone,buyer_name,buyer_phone,commission,created) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [x.id, x.title, x.seller_phone, name, phone, x.commission, Date.now()]
    );
    res.json({ success: true, msg: 'Order received. The shop will contact you.' });
  });

  // ---------- user: get my selling link ----------
  w('/api/shop/sell', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    if (isHost(u)) return res.json({ success: false, msg: 'The host cannot earn commission' });
    const id = parseInt(req.body.id, 10) || 0;
    const it = await q("SELECT 1 FROM shop_items WHERE id=$1 AND status='available' AND expires>$2 AND commission>0", [id, Date.now()]);
    if (!it.rows[0]) return res.json({ success: false, msg: 'This item has no commission now' });
    await q('INSERT INTO shop_links(code,item_id,seller_phone,created) VALUES($1,$2,$3,$4) ON CONFLICT (item_id,seller_phone) DO NOTHING',
      [crypto.randomBytes(8).toString('hex'), id, u.phone, Date.now()]);
    const r = await q('SELECT code FROM shop_links WHERE item_id=$1 AND seller_phone=$2', [id, u.phone]);
    res.json({ success: true, path: '/s/' + r.rows[0].code });
  });

  // ---------- orders: the host sees all, a seller sees their own ----------
  w('/api/shop/orders', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;
    const host = isHost(u);
    const r = await q(
      `SELECT o.*, s.name AS seller_name FROM shop_orders o LEFT JOIN users s ON s.phone=o.seller_phone
       WHERE ($1::boolean OR o.seller_phone=$2) ORDER BY (o.status='new') DESC, o.id DESC LIMIT 100`,
      [host, u.phone]
    );
    res.json({
      success: true,
      isHost: host,
      orders: r.rows.map(o => ({
        id: o.id, title: o.title, commission: n(o.commission), status: o.status, seller: o.seller_name,
        buyer: o.buyer_name, phone: host ? o.buyer_phone : null
      }))
    });
  });

  // ---------- host only: confirm (pays commission) or cancel ----------
  w('/api/shop/order/close', async (req, res) => {
    const h = await hostSession(req, res); if (!h) return;
    const paid = req.body.paid === true;
    const out = await tx(async c => {
      const r = await c.query('SELECT * FROM shop_orders WHERE id=$1 FOR UPDATE', [parseInt(req.body.id, 10) || 0]);
      const o = r.rows[0];
      if (!o || o.status !== 'new') return { success: false, msg: 'Order already closed' };
      if (paid) {
        const s = await c.query('SELECT 1 FROM users WHERE phone=$1 AND banned IS NOT TRUE', [o.seller_phone]);
        if (!s.rows[0]) return { success: false, msg: 'This seller is blocked. Cancel the order.' };
        const d = await c.query('UPDATE users SET ksh=ksh-$1 WHERE phone=$2 AND ksh>=$1', [o.commission, h.phone]);
        if (!d.rowCount) return { success: false, msg: 'Deposit KSh first to pay the commission' };
        await c.query('UPDATE users SET ksh=ksh+$1 WHERE phone=$2', [o.commission, o.seller_phone]);
      }
      await c.query('UPDATE shop_orders SET status=$1 WHERE id=$2', [paid ? 'paid' : 'cancelled', o.id]);
      return { success: true, msg: paid ? 'Sale confirmed. Commission paid.' : 'Order cancelled' };
    });
    res.json(out);
  });

  // ---------- anyone logged in: list items ----------
  w('/api/shop/list', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;

    // tidy up: remove items expired for over 7 days, and their photos
    (async () => {
      await q('DELETE FROM shop_items WHERE expires < $1', [Date.now() - 7 * DAY]);
      await q('DELETE FROM shop_images WHERE item_id NOT IN (SELECT id FROM shop_items)');
    })().catch(() => {});

    const r = await q(
      'SELECT id,title,description,price,currency,contact,status,commission FROM shop_items WHERE expires > $1 ORDER BY id DESC LIMIT 100',
      [Date.now()]
    );
    const ids = r.rows.map(x => x.id);
    const im = ids.length
      ? await q('SELECT id,item_id FROM shop_images WHERE item_id = ANY($1) ORDER BY pos, id', [ids])
      : { rows: [] };
    const map = {};
    im.rows.forEach(x => { (map[x.item_id] = map[x.item_id] || []).push('/api/shop/img/' + x.id); });

    res.json({
      success: true,
      isHost: isHost(u),
      items: r.rows.map(x => ({
        id: x.id, title: x.title, description: x.description,
        price: x.price === null ? null : n(x.price), currency: x.currency, commission: n(x.commission),
        contact: x.contact, status: x.status, images: map[x.id] || []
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

    const commission = round(n(req.body.commission || 0));
    if (commission !== 0 && !(commission > 0 && currency === 'KSh' && price !== null && commission < price)) {
      return res.json({ success: false, msg: 'Commission needs a KSh price and must be less than the price' });
    }

    const contact = normPhone(req.body.contact || h.phone || HOST_PHONE);
    if (!contact) return res.json({ success: false, msg: 'Enter a valid phone number, e.g. 0712345678' });

    // photos: JPEG data URLs made by the app (it resizes them first)
    const raw = Array.isArray(req.body.images) ? req.body.images.slice(0, MAX_IMAGES) : [];
    const bufs = [];
    for (const s of raw) {
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(String(s || ''));
      if (!m) return res.json({ success: false, msg: 'Photos must be JPEG images' });
      const b = Buffer.from(m[1], 'base64');
      if (b.length < 100 || b.length > MAX_IMAGE_BYTES || b[0] !== 0xFF || b[1] !== 0xD8 || b[2] !== 0xFF) {
        return res.json({ success: false, msg: 'A photo is too large or not valid. Try a different one.' });
      }
      bufs.push(b);
    }

    await tx(async c => {
      const ins = await c.query(
        'INSERT INTO shop_items(host_phone,title,description,price,currency,contact,created,expires,commission) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
        [h.phone, title, description, price, currency, contact, Date.now(), Date.now() + 30 * DAY, commission]
      );
      const id = ins.rows[0].id;
      for (let i = 0; i < bufs.length; i++) {
        await c.query('INSERT INTO shop_images(item_id,pos,data,created) VALUES($1,$2,$3,$4)', [id, i, bufs[i], Date.now()]);
      }
    });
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

  // ---------- host only: delete item and its photos (the app's Delete button calls this) ----------
  w('/api/shop/delete', async (req, res) => {
    const h = await hostSession(req, res); if (!h) return;
    const id = parseInt(req.body.id, 10) || 0;
    let removed = 0;
    await tx(async c => {
      const r = await c.query('DELETE FROM shop_items WHERE id=$1 AND host_phone=$2', [id, h.phone]);
      removed = r.rowCount;
      if (removed) await c.query('DELETE FROM shop_images WHERE item_id=$1', [id]);
    });
    res.json(removed ? { success: true, msg: 'Item deleted' } : { success: false, msg: 'Item not found' });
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

var STATUS={available:'Available',reserved:'Reserved',sold:'Sold'};
var MAXPHOTOS=3;
var BRAND='#e8421f';
// ---------- styles for the marketplace look ----------
var st=document.createElement('style');
st.textContent=[
'#shopView .sh-bar{position:sticky;top:0;z-index:5;background:#111;padding:8px 0 0}',
'#shopView .sh-top{display:flex;gap:8px;align-items:center;margin-bottom:8px}',
'#shopView .sh-top input{flex:1;margin:0}',
'#shopView .sh-top button{width:auto;flex:none;margin:0;padding:12px 18px}',
'#shopView .sh-top input{min-width:0;width:auto}',
'#shopView .sh-tabs{display:flex;overflow-x:auto;border-bottom:1px solid #333}',
'#shopView .sh-tab{flex:none;width:auto;margin:0;background:none;border:0;color:#aaa;font-size:15px;padding:10px 14px;position:relative;cursor:pointer}',
'#shopView .sh-tab.on{color:#fff;font-weight:700}',
'#shopView .sh-tab.on:after{content:"";position:absolute;left:14px;right:14px;bottom:0;height:3px;border-radius:2px;background:' + BRAND + '}',
'#shopView .sh-feed{display:flex;gap:8px;align-items:flex-start;padding:8px 0}',
'#shopView .sh-col{flex:1;min-width:0;display:flex;flex-direction:column;gap:8px}',
'#shopView .sh-card{background:#222;border-radius:8px;overflow:hidden;cursor:pointer;position:relative}',
'#shopView .sh-card.sold{opacity:.6}',
'#shopView .sh-img{display:block;width:100%;max-height:320px;object-fit:cover;background:#333}',
'#shopView .sh-none{height:140px;display:grid;place-items:center;font-size:40px;background:#333}',
'#shopView .sh-more{position:absolute;top:8px;right:8px;background:rgba(0,0,0,.6);color:#fff;font-size:12px;padding:2px 8px;border-radius:10px}',
'#shopView .sh-stamp{position:absolute;top:8px;left:8px;background:#d32f2f;color:#fff;font-size:12px;font-weight:700;padding:2px 8px;border-radius:3px}',
'#shopView .sh-info{padding:9px 9px 11px}',
'#shopView .sh-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:14px;line-height:1.3;word-break:break-word}',
'#shopView .sh-price{font-size:18px;font-weight:800;margin-top:6px}',
'#shopView .sh-tag{display:inline-block;font-size:11px;font-weight:700;padding:1px 6px;border-radius:3px;margin-top:6px;color:#fff}',
'#shopView .sh-tag.available{background:#2e9b4f}',
'#shopView .sh-tag.reserved{background:#d98a00}',
'#shopView .sh-tag.sold{background:#d32f2f}',
'#shopView .sh-detail{background:#222;border-radius:10px;padding:12px;margin-top:8px}',
'#shopView .sh-big{font-size:22px;font-weight:800;margin:6px 0}'
].join('');
document.head.appendChild(st);

function field(type,ph){var i=document.createElement('input');i.type=type;i.placeholder=ph;return i;}
function link(txt,href,bg,newTab){
  var a=document.createElement('a');
  a.textContent=txt;a.href=href;
  if(newTab){a.target='_blank';a.rel='noopener';}
  a.style.cssText='display:inline-block;margin:8px 8px 0 0;padding:10px 14px;border-radius:8px;color:#fff;text-decoration:none;font-weight:bold;background:'+bg;
  return a;
}
function priceText(x){
  if(x.price===null)return 'Negotiable';
  var v=Number(x.price).toLocaleString();
  return x.currency==='MES'?v+' MES':'KSh '+v;
}

// shrink a photo to a small JPEG before sending it
function resizeFile(file){
  return new Promise(function(resolve,reject){
    var url=URL.createObjectURL(file);
    var img=new Image();
    img.onload=function(){
      var tries=[[800,0.7],[640,0.55],[480,0.5]],out='';
      for(var i=0;i<tries.length;i++){
        var sc=Math.min(1,tries[i][0]/Math.max(img.width,img.height));
        var cv=document.createElement('canvas');
        cv.width=Math.max(1,Math.round(img.width*sc));
        cv.height=Math.max(1,Math.round(img.height*sc));
        var cx=cv.getContext('2d');
        cx.fillStyle='#ffffff';cx.fillRect(0,0,cv.width,cv.height);
        cx.drawImage(img,0,0,cv.width,cv.height);
        out=cv.toDataURL('image/jpeg',tries[i][1]);
        if(out.length<400000)break;
      }
      URL.revokeObjectURL(url);
      resolve(out);
    };
    img.onerror=function(){URL.revokeObjectURL(url);reject(new Error('bad image'));};
    img.src=url;
  });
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
  var cm=field('number','Seller commission in KSh (empty = none)');
  var ph=field('tel','Contact phone (empty = your number)');

  // photos
  var picked=[];
  var fi=document.createElement('input');
  fi.type='file';fi.accept='image/*';fi.multiple=true;
  var prev=el('div','');
  prev.style.cssText='display:flex;gap:8px;flex-wrap:wrap;margin:6px 0';
  function drawPrev(){
    prev.innerHTML='';
    picked.forEach(function(p,i){
      var wrap=document.createElement('div');
      wrap.style.position='relative';
      var im=document.createElement('img');
      im.src=p;
      im.style.cssText='width:80px;height:80px;object-fit:cover;border-radius:8px';
      var x=document.createElement('button');
      x.textContent='✕';
      x.style.cssText='position:absolute;top:-6px;right:-6px;width:24px;height:24px;border:none;border-radius:12px;background:#d32f2f;color:#fff;font-weight:bold;padding:0';
      x.onclick=function(){picked.splice(i,1);drawPrev();};
      wrap.appendChild(im);wrap.appendChild(x);prev.appendChild(wrap);
    });
  }
  fi.onchange=async function(){
    var files=Array.prototype.slice.call(fi.files);
    for(var i=0;i<files.length&&picked.length<MAXPHOTOS;i++){
      try{picked.push(await resizeFile(files[i]));}
      catch(e){note('Could not read one of the photos');}
    }
    if(files.length+picked.length>MAXPHOTOS&&picked.length>=MAXPHOTOS)note('Up to '+MAXPHOTOS+' photos');
    fi.value='';
    drawPrev();
  };

  f.appendChild(t);f.appendChild(ds);f.appendChild(pr);f.appendChild(cu);f.appendChild(cm);f.appendChild(ph);
  f.appendChild(el('p','Photos (up to '+MAXPHOTOS+')'));
  f.appendChild(fi);f.appendChild(prev);

  var busy=false;
  f.appendChild(btn('POST ITEM','green',async function(){
    if(busy)return;
    busy=true;
    try{
      var r=await post('/api/shop/post',{title:t.value,description:ds.value,price:pr.value,currency:cu.value,commission:cm.value,contact:ph.value,images:picked});
      note(r.msg);
      if(r.success)openShop();
    }catch(e){note('Could not post. Try again with smaller photos.');}
    busy=false;
  }));
  return f;
}

async function hostAct(path,body){
  var r=await post(path,body);
  note(r.msg);
  if(r.success)openShop();
}

// ---------- sell and earn ----------
async function getLink(x,box){
  var r=await post('/api/shop/sell',{id:x.id});
  if(!r.success){note(r.msg);return;}
  var url=location.origin+r.path;
  box.innerHTML='';
  var a=el('div',url);a.style.cssText='word-break:break-all;margin-top:8px';
  box.appendChild(a);
  box.appendChild(link('Share on WhatsApp','https://wa.me/?text='+encodeURIComponent(x.title+' - '+priceText(x)+' '+url),'#25D366',true));
}

async function openOrders(){
  go('shop');sv.innerHTML='';
  var d=await post('/api/shop/orders',{});
  if(!d.success){note(d.msg);return;}
  sv.appendChild(btn('← Back to shop','grey',function(){openShop();}));
  if(!d.orders.length)sv.appendChild(el('p','No orders yet.'));
  d.orders.forEach(function(o){
    var c=el('div','');c.className='sh-detail';
    c.appendChild(el('b',o.title));
    c.appendChild(el('div','Commission: KSh '+o.commission+' - '+(o.status==='new'?'Waiting':o.status)));
    c.appendChild(el('div','Customer: '+o.buyer));
    if(d.isHost){
      c.appendChild(el('div','Seller: '+o.seller));
      c.appendChild(link('📞 '+o.phone,'tel:+'+o.phone,'#1f6feb'));
      if(o.status==='new'){
        c.appendChild(btn('Confirm sale and pay commission','green',async function(){
          if(!confirm('Did you receive the money and deliver?'))return;
          var r=await post('/api/shop/order/close',{id:o.id,paid:true});
          note(r.msg);openOrders();
        }));
        c.appendChild(btn('Cancel order','red',async function(){
          var r=await post('/api/shop/order/close',{id:o.id,paid:false});
          note(r.msg);openOrders();
        }));
      }
    }
    sv.appendChild(c);
  });
}

// ---------- small product card for the two-column feed ----------
function feedCard(x,onOpen){
  var c=document.createElement('div');
  c.className='sh-card'+(x.status==='sold'?' sold':'');
  if(x.images&&x.images.length){
    var im=document.createElement('img');
    im.className='sh-img';im.src=x.images[0];im.loading='lazy';im.alt=x.title;
    c.appendChild(im);
    if(x.images.length>1){
      var m=el('span','+'+(x.images.length-1));m.className='sh-more';c.appendChild(m);
    }
  }else{
    var nn=el('div','🛍️');nn.className='sh-none';c.appendChild(nn);
  }
  if(x.status==='sold'){var sp=el('span','SOLD');sp.className='sh-stamp';c.appendChild(sp);}
  var info=el('div','');info.className='sh-info';
  var ti=el('div',x.title);ti.className='sh-title';
  var pr=el('div',priceText(x));pr.className='sh-price';
  var tg=el('span',STATUS[x.status]||x.status);tg.className='sh-tag '+x.status;
  info.appendChild(ti);info.appendChild(pr);info.appendChild(tg);
  if(x.commission>0&&x.status==='available')info.appendChild(el('div','Earn KSh '+x.commission));
  c.appendChild(info);
  c.onclick=function(){onOpen(x);};
  return c;
}

// ---------- full item page ----------
function detail(x,host){
  var c=el('div','');c.className='sh-detail';
  if(x.images&&x.images.length){
    var gal=el('div','');
    gal.style.cssText='display:flex;gap:8px;overflow-x:auto;scroll-snap-type:x mandatory;margin-bottom:8px';
    x.images.forEach(function(u){
      var im=document.createElement('img');
      im.src=u;im.loading='lazy';
      im.style.cssText='flex:0 0 auto;width:'+(x.images.length===1?'100%':'85%')+';max-height:380px;object-fit:cover;border-radius:10px;scroll-snap-align:start';
      im.onclick=function(){window.open(u,'_blank');};
      gal.appendChild(im);
    });
    c.appendChild(gal);
  }
  var pr=el('div',priceText(x));pr.className='sh-big';
  c.appendChild(pr);
  c.appendChild(el('b',x.title));
  var tg=el('div','');
  var tgi=el('span',STATUS[x.status]||x.status);tgi.className='sh-tag '+x.status;
  tg.appendChild(tgi);c.appendChild(tg);
  if(x.description){
    var dd=el('div',x.description);
    dd.style.cssText='white-space:pre-wrap;margin:10px 0;word-break:break-word';
    c.appendChild(dd);
  }
  if(!host&&x.commission>0&&x.status==='available'){
    var box=el('div','');
    c.appendChild(btn('SELL THIS and earn KSh '+x.commission,'yellow',function(){getLink(x,box);}));
    c.appendChild(box);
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
  s.style.cssText='font-size:11px;opacity:0.7;margin-top:10px';
  c.appendChild(s);
  return c;
}

async function openShop(){
  go('shop');sv.innerHTML='';
  var d=await post('/api/shop/list',{});
  if(!d.success){note(d.msg);return;}

  var lv=el('div',''),dv=el('div','');
  dv.style.display='none';
  sv.appendChild(lv);sv.appendChild(dv);

  var tab='all',term='';

  // sticky header: back + search + status tabs
  var bar=el('div','');bar.className='sh-bar';
  var top=el('div','');top.className='sh-top';
  top.appendChild(btn('←','grey',function(){go('home');}));
  var s=field('search','Search items');
  top.appendChild(s);
  bar.appendChild(top);
  var tabs=el('div','');tabs.className='sh-tabs';
  var TABS=[['all','All'],['available','Available'],['reserved','Reserved'],['sold','Sold']];
  function drawTabs(){
    tabs.innerHTML='';
    TABS.forEach(function(t){
      var b=document.createElement('button');
      b.className='sh-tab'+(t[0]===tab?' on':'');
      b.textContent=t[1];
      b.onclick=function(){tab=t[0];drawTabs();draw();};
      tabs.appendChild(b);
    });
  }
  bar.appendChild(tabs);
  lv.appendChild(bar);

  lv.appendChild(btn(d.isHost?'Customer orders':'My sales','grey',function(){openOrders();}));

  if(d.isHost){
    var pf=postForm();pf.style.display='none';
    var pt=btn('+ Post item','green',function(){
      pf.style.display=pf.style.display==='none'?'block':'none';
    });
    lv.appendChild(pt);lv.appendChild(pf);
  }

  var feed=el('div','');feed.className='sh-feed';
  var c0=el('div','');c0.className='sh-col';
  var c1=el('div','');c1.className='sh-col';
  feed.appendChild(c0);feed.appendChild(c1);
  lv.appendChild(feed);

  function open(x){
    dv.innerHTML='';
    dv.appendChild(btn('← Back to shop','grey',function(){
      dv.style.display='none';lv.style.display='block';
    }));
    dv.appendChild(detail(x,d.isHost));
    lv.style.display='none';dv.style.display='block';
    window.scrollTo(0,0);
  }

  function draw(){
    c0.innerHTML='';c1.innerHTML='';
    var list=d.items.filter(function(x){
      return (tab==='all'||x.status===tab)&&x.title.toLowerCase().indexOf(term)>=0;
    });
    if(!list.length){
      c0.appendChild(el('p','No items found.'));
      return;
    }
    list.forEach(function(x,i){
      (i%2===0?c0:c1).appendChild(feedCard(x,open));
    });
  }
  s.oninput=function(){term=s.value.trim().toLowerCase();draw();};
  drawTabs();
  draw();
}
window.openShop=openShop;
})();
</script>`;

module.exports = init;
module.exports.ui = ui;
// ---------- shop loads more items on scroll ----------
module.exports.ui = ui + `<script>
(function(){
var sv=document.getElementById('shopView');
if(!sv)return;
var p=document.createElement('p');
p.textContent='⏳ Loading...';
p.style.textAlign='center';
var limit=4,busy=false,head=null;

function apply(){
  var feed=sv.querySelector('.sh-feed');
  if(!feed){
    if(!sv.firstChild)sv.appendChild(p);
    else if(p.parentNode===sv&&sv.children.length>1)sv.removeChild(p);
    return;
  }
  if(feed.nextSibling!==p)feed.parentNode.insertBefore(p,feed.nextSibling);
  var first=feed.querySelector('.sh-card');
  if(first!==head){head=first;limit=4;}
  var hidden=false;
  feed.querySelectorAll('.sh-col').forEach(function(col){
    col.querySelectorAll('.sh-card').forEach(function(c,i){
      c.style.display=i<limit?'':'none';
      if(i>=limit)hidden=true;
    });
  });
  p.style.display=hidden?'block':'none';
  check();
}

function check(){
  if(busy||!sv.querySelector('.sh-feed')||!p.offsetParent)return;
  if(p.getBoundingClientRect().top>window.innerHeight)return;
  busy=true;
  setTimeout(function(){limit+=4;busy=false;apply();},700);
}

new MutationObserver(apply).observe(sv,{childList:true,subtree:true,attributes:true,attributeFilter:['style']});
window.addEventListener('scroll',check,true);
})();
</script>`;
module.exports.ui = module.exports.ui + `<style>
body:has(#shopView[style*="block"]),
body:has(#shopView[style*="block"]) #appPage{background:#f2f2f2!important}
body #shopView{background:#f2f2f2;color:#222}
body #shopView .sh-bar{background:#f2f2f2}
body #shopView .sh-top input{background:#fff;color:#222}
body #shopView .sh-tab{color:#666}
body #shopView .sh-tab.on{color:#222}
body #shopView .sh-card,body #shopView .sh-detail,body #shopView .box{background:#fff;color:#222}
body #shopView .sh-price,body #shopView .sh-big{color:#111}
body #shopView .box input,body #shopView .box select,body #shopView .box textarea{background:#eee!important;color:#222!important}
</style>`;
module.exports.ui = module.exports.ui + `<style>
#appPage:has(> #shopView[style*="block"]) > *:not(#shopView){display:none!important}
</style>`;
