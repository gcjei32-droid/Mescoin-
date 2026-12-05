// shop.js - Host-only shop with photos. The host posts items (up to 3 photos) with a contact number.
// Buyers tap Call / WhatsApp / SMS and agree the deal and payment outside the app.
// Same pattern as wallet.js. No changes needed in page.js or routes.js.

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
  const MAX_IMAGES = 3;
  const MAX_IMAGE_BYTES = 400000;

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

  // ---------- anyone logged in: list items ----------
  w('/api/shop/list', async (req, res) => {
    const u = await sessionUser(req, res); if (!u) return;

    // tidy up: remove items expired for over 7 days, and their photos
    (async () => {
      await q('DELETE FROM shop_items WHERE expires < $1', [Date.now() - 7 * DAY]);
      await q('DELETE FROM shop_images WHERE item_id NOT IN (SELECT id FROM shop_items)');
    })().catch(() => {});

    const r = await q(
      'SELECT id,title,description,price,currency,contact,status FROM shop_items WHERE expires > $1 ORDER BY id DESC LIMIT 100',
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
        price: x.price === null ? null : n(x.price), currency: x.currency,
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
        'INSERT INTO shop_items(host_phone,title,description,price,currency,contact,created,expires) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [h.phone, title, description, price, currency, contact, Date.now(), Date.now() + 30 * DAY]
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
var MAXPHOTOS=3;

function field(type,ph){var i=document.createElement('input');i.type=type;i.placeholder=ph;return i;}
function link(txt,href,bg,newTab){
  var a=document.createElement('a');
  a.textContent=txt;a.href=href;
  if(newTab){a.target='_blank';a.rel='noopener';}
  a.style.cssText='display:inline-block;margin:8px 8px 0 0;padding:10px 14px;border-radius:8px;color:#fff;text-decoration:none;font-weight:bold;background:'+bg;
  return a;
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

  f.appendChild(t);f.appendChild(ds);f.appendChild(pr);f.appendChild(cu);f.appendChild(ph);
  f.appendChild(el('p','Photos (up to '+MAXPHOTOS+')'));
  f.appendChild(fi);f.appendChild(prev);

  var busy=false;
  f.appendChild(btn('POST ITEM','green',async function(){
    if(busy)return;
    busy=true;
    try{
      var r=await post('/api/shop/post',{title:t.value,description:ds.value,price:pr.value,currency:cu.value,contact:ph.value,images:picked});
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

function card(x,host){
  var c=el('div','','box');
  if(x.images&&x.images.length){
    var gal=el('div','');
    gal.style.cssText='display:flex;gap:8px;overflow-x:auto;scroll-snap-type:x mandatory;margin-bottom:8px';
    x.images.forEach(function(u){
      var im=document.createElement('img');
      im.src=u;im.loading='lazy';
      im.style.cssText='flex:0 0 auto;width:'+(x.images.length===1?'100%':'85%')+';height:220px;object-fit:cover;border-radius:10px;scroll-snap-align:start';
      im.onclick=function(){window.open(u,'_blank');};
      gal.appendChild(im);
    });
    c.appendChild(gal);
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
