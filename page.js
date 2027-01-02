module.exports = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mescoin</title><style>
body{background:#0a0a0a;color:white;font-family:Arial;padding:20px}
h1{text-align:center;color:#FFD700}
.card{background:#1a1a1a;padding:18px;border-radius:15px}
input{width:100%;padding:13px;margin:7px 0;border-radius:10px;border:none;background:#333;color:white;box-sizing:border-box}
button{width:100%;padding:14px;border:none;border-radius:10px;font-weight:bold;margin:6px 0}
.yellow{background:#FFD700}.green{background:#00c853;color:white}.red{background:#d32f2f;color:white}.grey{background:#444;color:white}
.row{display:flex;gap:8px}
.ord{background:#262626;padding:12px;border-radius:12px;margin:8px 0;cursor:pointer;border:1px solid #333}
.ord:hover{border-color:#FFD700}
.ord small{color:#aaa}
.box{background:#262626;padding:12px;border-radius:12px;margin:8px 0;border:1px solid #333}
#detail{background:#262626;padding:14px;border-radius:12px;margin-top:10px;border:1px solid #FFD700}
#note{color:#FFD700;min-height:20px}
#chat{background:#111;height:240px;overflow-y:auto;padding:8px;border-radius:10px;margin:8px 0}
.msg{margin:6px 0;padding:8px 10px;border-radius:10px;max-width:80%;background:#333;word-wrap:break-word}
.msg small{display:block;color:#aaa;font-size:11px}
.msg.mine{background:#FFD700;color:#000;margin-left:auto}
.msg.mine small{color:#555}
.msg.sys{background:none;color:#aaa;text-align:center;max-width:100%;font-size:13px}
.foot{text-align:center;padding:18px 0;font-size:14px}
.foot a{color:#FFD700;margin:0 10px;text-decoration:none}
body{padding:14px 12px;font-family:system-ui,Arial}
h1{font-size:24px;margin:6px 0 14px}
.card{border:1px solid #2a2a2a;border-radius:20px}
#appPage h3{margin:10px 0}
#appPage p{margin:8px 0}
#note:empty{display:none}
button{border-radius:14px}
body{background:#081226}
.card,#dock{background:#101e3d!important;border-color:#22376b!important}
.box,input,.ord,#detail,#chat,.msg{background:#182a52}
.msg.mine{background:#4da3ff}
.msg.sys{background:none}
.box,.ord,#detail{border-color:#2b447f}
h1,.foot a,#note,#tStatus,#mp{color:#6ec6ff!important}
.yellow{background:#4da3ff;color:#fff}
#dock i{background:#182a52;border-color:#4da3ff}
#top{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
#top h1{margin:0}
#topDep{width:auto;padding:10px 18px;margin:0}
.hid{display:none!important}
#appPage{margin-bottom:70px}
#nav{position:fixed;left:0;right:0;bottom:0;display:flex;align-items:flex-end;padding:8px 4px calc(8px + env(safe-area-inset-bottom));background:#101e3d;border-top:1px solid #22376b;z-index:999}
#nav button{flex:1;width:auto;margin:0;padding:0;background:none;color:#8fa3c8;font-size:12px}
#nav i{display:block;font-style:normal;font-size:22px;margin-bottom:3px}
#nav button.on{color:#6ec6ff}
#nav .mid i{width:58px;height:58px;line-height:58px;margin:-30px auto 3px;border-radius:50%;background:#4da3ff;color:#fff;font-size:28px;border:4px solid #101e3d}
#homeView:not(.prof)>.p{display:none!important}
#homeView.prof>:not(.p){display:none!important}
</style></head><body><div id="top"><h1>🪙 MESCOIN</h1><button id="topDep" class="yellow" data-p="1" style="display:none" onclick="use('deposit ksh')">Deposit</button></div>
<div id="loginPage" class="card"><h2>Welcome</h2>
<input id="name" placeholder="Your Name"><input id="phone" placeholder="Phone e.g 0722000000"><input id="pin" type="password" inputmode="numeric" maxlength="4" placeholder="4-digit PIN e.g 1234">
<button class="yellow" onclick="signup()">CREATE ACCOUNT</button><button class="green" onclick="login()">LOGIN</button><p id="msg"></p></div>
<div id="appPage" class="card" style="display:none">
<h3>Hello <span id="uName"></span></h3>
<p>Coins: <b id="coins">0</b> MES</p>
<div class="box"><div>📈 1 MES = KSh <b id="mp" style="color:#FFD700">...</b> <small id="mch"></small></div><svg id="spark" viewBox="0 0 200 50" preserveAspectRatio="none" style="width:100%;height:70px;margin-top:6px"></svg><small style="color:#aaa">Price moves automatically with buy and sell demand</small></div>
<p id="note"></p>
<div id="homeView">
<div class="row"><button class="yellow" onclick="openMarket('buy')">BUY</button><button class="green" onclick="openMarket('sell')">SELL</button></div>
<button class="grey" onclick="openMine()">MY ORDERS &amp; TRADES</button>
<button class="grey p" id="wdBtn" data-p="1" onclick="use('withdraw ksh')">🏧 Withdraw KSh</button>
<button class="red p" id="hwBtn" data-p="1" style="display:none" onclick="use('host: withdrawals')">💳 Host: withdrawals</button>
<button id="hostBtn" class="red p" style="display:none" onclick="openHost()">🛡️ HOST: DISPUTES</button>
<hr class="hid">
<h3 class="p">Send Mescoin</h3>
<input class="p" id="toPhone" placeholder="To Phone - must have account"><input class="p" id="sendMes" type="number" placeholder="MES to send"><input class="p" id="sendPin" type="password" inputmode="numeric" maxlength="4" placeholder="Your PIN">
<button class="yellow p" onclick="sendCoin()">SEND</button>
<button class="grey p" onclick="location.reload()">Logout</button>
</div>
<div id="marketView" style="display:none">
<button class="grey" onclick="go('home')">← Back</button>
<div class="row"><button class="yellow" onclick="openMarket('buy')">BUY</button><button class="green" onclick="openMarket('sell')">SELL</button></div>
<h3 id="mTitle"></h3>
<div id="list"></div>
<div id="detail" style="display:none">
<p id="detailText"></p>
<input id="acceptPin" type="password" inputmode="numeric" maxlength="4" placeholder="Enter PIN">
<div class="row"><button class="yellow" onclick="acceptOrder()">START TRADE</button><button class="grey" onclick="closeDetail()">CANCEL</button></div>
</div>
<hr><h3 id="postTitle"></h3>
<p><small style="color:#aaa">You choose the amount. The price is set by the market when the trade starts.</small></p>
<input id="pMes" type="number" placeholder="Amount of MES">
<input id="pPin" type="password" inputmode="numeric" maxlength="4" placeholder="Your PIN">
<button class="yellow" onclick="postOrder()">POST ORDER</button>
</div>
<div id="mineView" style="display:none">
<button class="grey" onclick="go('home')">← Back</button>
<h3>My trades</h3>
<div id="tradeList"></div>
<h3>My open orders</h3>
<input id="cPin" type="password" inputmode="numeric" maxlength="4" placeholder="Your PIN (to cancel an order)">
<div id="mineList"></div>
</div>
<div id="tradeView" style="display:none">
<button class="grey" onclick="tradeBack()">← Back</button>
<h3 id="tTitle"></h3>
<div id="tInfo" class="box"></div>
<p id="tStatus" style="color:#FFD700"></p>
<p id="tHelp"></p>
<div id="chat"></div>
<div id="chatRow" class="row"><input id="chatInput" maxlength="300" placeholder="Type a message..."><button class="yellow" style="width:90px" onclick="sendChat()">SEND</button></div>
<input id="tPin" type="password" inputmode="numeric" maxlength="4" placeholder="Your PIN" style="display:none">
<div id="tActions"></div>
</div>
<div id="hostView" style="display:none">
<button class="grey" onclick="go('home')">← Back</button>
<h3>Reported trades</h3>
<div id="hostList"></div>
</div>
</div>
<div id="nav" style="display:none">
<button data-v="home" onclick="tab('home')"><i>🏠</i>Home</button>
<button data-v="mine" onclick="tab('mine')"><i>📋</i>Orders</button>
<button data-v="market" class="mid" onclick="tab('market')"><i>⇄</i>Buy/Sell</button>
<button data-p="1" onclick="use('shop')"><i>🛍️</i>Shop</button>
<button data-v="profile" onclick="tab('profile')"><i>👤</i>Profile</button>
</div>
<div class="foot"><a href="/about">About</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></div>
<script>
let token="",me=null,mode="",cur=null,curTrade=null,timer=null,lastCount=-1,lastKey="",lastRole="",priceTimer=null;
const STATUS={active:'⏳ Waiting for buyer to pay',paid:'💬 Buyer says PAID - seller must check M-Pesa and release',disputed:'⚠️ Reported - host is reviewing',completed:'✅ Completed',cancelled:'Cancelled',resolved_release:'✅ Host released MES to buyer',resolved_refund:'↩️ Host refunded MES to seller'};
function $(i){return document.getElementById(i)}
function el(tag,text,cls){let e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;}
function btn(text,cls,fn){let b=el('button',text,cls);b.onclick=fn;return b;}
function note(t){$('note').innerText=t||'';}
async function post(url,body){body.token=token;let r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});let d=await r.json();if(d.auth){alert(d.msg);location.reload();}return d;}
function stopPoll(){if(timer){clearInterval(timer);timer=null;}}
function go(v){stopPoll();if(v!=='trade')curTrade=null;['home','market','mine','trade','host'].forEach(x=>{$(x+'View').style.display=(x===v||(x==='home'&&v==='profile'))?'block':'none';});$('homeView').classList.toggle('prof',v==='profile');note('');document.querySelectorAll('#nav button').forEach(b=>b.classList.toggle('on',b.dataset.v===v));}
function show(u){me=u;$('uName').innerText=u.name;$('coins').innerText=u.coins;$('hostBtn').style.display=u.isHost?'block':'none';}
function enter(d){token=d.token;$('loginPage').style.display='none';$('appPage').style.display='block';$('nav').style.display='flex';$('topDep').style.display='block';show(d.user);go('home');loadPrice();if(!priceTimer)priceTimer=setInterval(loadPrice,15000);}
async function signup(){let d=await post('/api/signup',{name:$('name').value,phone:$('phone').value,pin:$('pin').value});$('msg').innerText=d.msg;if(d.success)enter(d);}
async function login(){let d=await post('/api/login',{phone:$('phone').value,pin:$('pin').value});$('msg').innerText=d.msg;if(d.success)enter(d);}
async function sendCoin(){let d=await post('/api/send',{toPhone:$('toPhone').value,coins:parseFloat($('sendMes').value),pin:$('sendPin').value});note(d.msg);$('sendPin').value='';if(d.success)show(d.user);}

function drawSpark(h){
  let s=$('spark');while(s.firstChild)s.removeChild(s.firstChild);
  if(!h||h.length<2)return;
  let d=h.slice(-24),mn=Math.min(...d),mx=Math.max(...d),r=(mx-mn)||1,w=200/d.length;
  d.forEach((v,i)=>{
    let bar=document.createElementNS('http://www.w3.org/2000/svg','rect'),bh=8+((v-mn)/r)*40;
    bar.setAttribute('x',(i*w+w*0.15).toFixed(1));bar.setAttribute('y',(50-bh).toFixed(1));
    bar.setAttribute('width',(w*0.7).toFixed(1));bar.setAttribute('height',bh.toFixed(1));
    bar.setAttribute('fill',(i&&v<d[i-1])?'#d32f2f':'#00c853');
    s.appendChild(bar);
  });
  }
async function loadPrice(){
  try{
    let d=await post('/api/price',{});
    if(!d.success)return;
    $('mp').innerText=d.price;
    let c=d.change;
    $('mch').innerText=(c>0?'▲ +'+c:(c<0?'▼ '+c:'0'))+'% (24h)';
    $('mch').style.color=c>0?'#00c853':(c<0?'#d32f2f':'#aaa');
    drawSpark(d.history);
  }catch(e){}
}
async function openMarket(m){
  mode=m;
  $('mTitle').innerText=(m==='buy')?'Buy MES - pick a seller':'Sell MES - pick a buyer';
  $('postTitle').innerText=(m==='buy')?'Or post your own BUY order':'Or post your own SELL order';
  closeDetail();go('market');await loadMarket();
}
function seenText(o){
  if(o.active)return '🟢 Active now';
  if(o.ago===null)return '⚪ Offline';
  let m=o.ago;
  if(m<1)return '⚪ Seen just now';
  if(m<60)return '⚪ Seen '+m+' min ago';
  if(m<1440)return '⚪ Seen '+Math.floor(m/60)+' h ago';
  return '⚪ Seen '+Math.floor(m/1440)+' days ago';
}
async function loadMarket(){
  let d=await post('/api/market/list',{type:(mode==='buy')?'sell':'buy'});
  let box=$('list');box.innerHTML='';
  if(!d.orders||!d.orders.length){box.appendChild(el('p','No orders yet. Post one below.'));return;}
  d.orders.forEach(o=>{
    let c=el('div','','ord');
    c.appendChild(el('b',o.ownerName));
    c.appendChild(el('small',' ('+o.ownerPhone+')'));
    let st=el('div',seenText(o));st.style.fontSize='12px';st.style.color=o.active?'#00c853':'#aaa';c.appendChild(st);
    c.appendChild(el('div',o.mes+' MES @ KSh '+o.price+' each = KSh '+o.ksh));
    c.onclick=()=>pick(o);
    box.appendChild(c);
  });
}
function pick(o){
  cur=o;
  $('detailText').innerText=(mode==='buy')
    ?'Buy '+o.mes+' MES from '+o.ownerName+' for KSh '+o.ksh+'. A chat will open. You pay the seller by M-Pesa, then tap I HAVE PAID. Price: KSh '+o.price+' per MES, locked when the trade starts. Enter your PIN to start.'
    :'Sell '+o.mes+' MES to '+o.ownerName+' for KSh '+o.ksh+'. Your '+o.mes+' MES will be locked until the buyer pays and you release it. Price: KSh '+o.price+' per MES, locked when the trade starts. Enter your PIN to start.';
  $('acceptPin').value='';$('detail').style.display='block';
}
function closeDetail(){cur=null;$('acceptPin').value='';$('detail').style.display='none';}
async function acceptOrder(){
  if(!cur)return;
  let d=await post('/api/market/accept',{orderId:cur.id,price:cur.price,pin:$('acceptPin').value});
  note(d.msg);$('acceptPin').value='';
  if(d.success){show(d.user);closeDetail();openTrade(d.tradeId);return;}
  if(d.refresh){closeDetail();loadMarket();}
}
async function postOrder(){
  let d=await post('/api/market/post',{type:mode,mes:$('pMes').value,pin:$('pPin').value});
  note(d.msg);$('pPin').value='';
  if(d.success){show(d.user);$('pMes').value='';}
}

async function openMine(){go('mine');$('cPin').value='';await loadMine();}
async function loadMine(){
  let t=await post('/api/trade/mine',{});
  let tb=$('tradeList');tb.innerHTML='';
  if(!t.trades||!t.trades.length){tb.appendChild(el('p','No trades yet.'));}
  else t.trades.forEach(x=>{
    let c=el('div','','ord');
    c.appendChild(el('b',(x.role==='seller'?'Selling ':'Buying ')+x.mes+' MES'));
    c.appendChild(el('div','KSh '+x.ksh+' - '+(x.role==='seller'?'buyer: '+x.buyer:'seller: '+x.seller)));
    c.appendChild(el('small',STATUS[x.status]||x.status));
    c.onclick=()=>openTrade(x.id);
    tb.appendChild(c);
  });
  let d=await post('/api/market/mine',{});
  let box=$('mineList');box.innerHTML='';
  if(!d.orders||!d.orders.length){box.appendChild(el('p','You have no open orders.'));return;}
  d.orders.forEach(o=>{
    let c=el('div','','box');
    c.appendChild(el('b',(o.type==='sell'?'SELL ':'BUY ')+o.mes+' MES'));
    c.appendChild(el('div','Market price now: KSh '+o.price+' each = KSh '+o.ksh));
    c.appendChild(btn('CANCEL ORDER','red',()=>cancelOrder(o.id)));
    box.appendChild(c);
  });
}
async function cancelOrder(id){
  let d=await post('/api/market/cancel',{orderId:id,pin:$('cPin').value});
  note(d.msg);$('cPin').value='';
  if(d.success){show(d.user);}
  if(d.success||d.refresh)loadMine();
}

async function openHost(){
  go('host');
  let d=await post('/api/trade/mine',{});
  let box=$('hostList');box.innerHTML='';
  if(!d.disputes||!d.disputes.length){box.appendChild(el('p','No reported trades.'));return;}
  d.disputes.forEach(x=>{
    let c=el('div','','ord');
    c.appendChild(el('b',x.mes+' MES / KSh '+x.ksh));
    c.appendChild(el('div','Seller: '+x.seller+' | Buyer: '+x.buyer));
    c.appendChild(el('small','Report: '+x.reason));
    c.onclick=()=>openTrade(x.id);
    box.appendChild(c);
  });
}
async function openTrade(id){
  curTrade=id;lastCount=-1;lastKey="";
  go('trade');
  $('chat').innerHTML='';$('tPin').value='';
  await refreshTrade();
  timer=setInterval(refreshTrade,3000);}
function tradeBack(){if(me&&me.isHost&&lastRole==='host')openHost();else openMine();}
async function refreshTrade(){
  if(!curTrade)return;
  let d=await post('/api/trade/get',{tradeId:curTrade});
  if(!d.success){note(d.msg);stopPoll();return;}
  renderTrade(d.trade);}
function renderTrade(t){
  lastRole=t.role;
  $('tTitle').innerText=t.mes+' MES for KSh '+t.ksh;
  let info=$('tInfo');info.innerHTML='';
  info.appendChild(el('div','Seller: '+t.seller.name+' ('+t.seller.phone+')'));
  info.appendChild(el('div','Buyer: '+t.buyer.name+' ('+t.buyer.phone+')'));
  info.appendChild(el('div','Price: KSh '+t.price+' per MES'));
  info.appendChild(el('div','You are: '+t.role.toUpperCase()));
  if(t.report)info.appendChild(el('div','🚨 Report by '+t.report.by+': '+t.report.reason));
  $('tStatus').innerText=STATUS[t.status]||t.status;
  let help='';
  if(t.open&&t.role==='buyer')help='Pay KSh '+t.ksh+' to the seller by M-Pesa ('+t.seller.phone+' or the number they give you in chat), then tap I HAVE PAID.';
  if(t.open&&t.role==='seller')help='Your MES is locked. Release it ONLY after you see the M-Pesa payment of KSh '+t.ksh+'.';
  if(t.open&&t.role==='host')help='Read the chat, then release the MES to the buyer or refund it to the seller.';
  $('tHelp').innerText=help;
  if(t.messages.length!==lastCount){
    lastCount=t.messages.length;
    let ch=$('chat');ch.innerHTML='';
    t.messages.forEach(m=>{
      let b=el('div','','msg'+(m.system?' sys':(m.mine?' mine':'')));
      if(!m.system)b.appendChild(el('small',m.mine?'You':m.name));
      b.appendChild(el('span',m.text));
      ch.appendChild(b);
    });
    ch.scrollTop=ch.scrollHeight;
  }
  $('chatRow').style.display=t.open?'flex':'none';
  let hi=t.hostInfo?(t.hostInfo.seller.banned+'|'+t.hostInfo.seller.coins+'|'+t.hostInfo.buyer.banned+'|'+t.hostInfo.buyer.coins):'';
  let key=t.status+t.role+hi;
  if(key!==lastKey){lastKey=key;buildActions(t);}
}
function buildActions(t){
  let box=$('tActions');box.innerHTML='';let needPin=false;
  if(t.role==='buyer'&&t.status==='active'){
    box.appendChild(btn('✅ I HAVE PAID','green',()=>tradeDo('/api/trade/paid',{})));
    box.appendChild(btn('CANCEL TRADE','grey',()=>{if(confirm('Cancel this trade?'))tradeDo('/api/trade/cancel',{});}));
  }
  if(t.role==='seller'&&(t.status==='active'||t.status==='paid')){
    needPin=true;
    box.appendChild(btn('🔓 RELEASE '+t.mes+' MES TO BUYER','yellow',()=>{if(confirm('Release '+t.mes+' MES? Only do this after you received KSh '+t.ksh+'.'))tradeDo('/api/trade/release',{pin:$('tPin').value});}));
  }
  if((t.role==='buyer'||t.role==='seller')&&(t.status==='active'||t.status==='paid')){
    box.appendChild(btn('🚨 REPORT PROBLEM / CHEATING','red',reportTrade));
  }
  if(t.role==='host'&&t.status==='disputed'){
    needPin=true;
    box.appendChild(btn('RELEASE MES TO BUYER','green',()=>{if(confirm('Release MES to the buyer?'))tradeDo('/api/trade/resolve',{action:'release',pin:$('tPin').value});}));
    box.appendChild(btn('REFUND MES TO SELLER','yellow',()=>{if(confirm('Refund MES to the seller?'))tradeDo('/api/trade/resolve',{action:'refund',pin:$('tPin').value});}));
  }
  if(t.role==='host'&&t.hostInfo){
    needPin=true;
    box.appendChild(el('h4','Punish users (needs your PIN)'));
    ['seller','buyer'].forEach(r=>{
      let p=t[r],h=t.hostInfo[r];
      let c=el('div','','box');
      c.appendChild(el('b',p.name+' ('+r+')'));
      c.appendChild(el('div',h.coins+' MES in account'+(h.banned?' - 🚫 BLOCKED':'')));
      c.appendChild(btn(h.banned?'✅ UNBAN USER':'🚫 BAN USER',h.banned?'green':'red',()=>hostBan(r,!h.banned)));
      c.appendChild(btn('🔥 REMOVE COINS','yellow',()=>hostRemove(r,h.coins)));
      box.appendChild(c);
    });
  }
  $('tPin').style.display=needPin?'block':'none';
}
function hostBan(role,ban){
  if(!confirm((ban?'Ban this user? They will not be able to log in or trade.':'Unban this user?')))return;
  tradeDo('/api/host/ban',{target:role,ban:ban,pin:$('tPin').value});
}
function hostRemove(role,max){
  let a=prompt('How many MES to remove? (user has '+max+' MES)');
  if(a===null)return;
  a=parseFloat(a);
  if(!(a>0)){alert('Enter a valid amount');return;}
  if(!confirm('Remove '+a+' MES from this user? This cannot be undone.'))return;
  tradeDo('/api/host/removecoins',{target:role,amount:a,pin:$('tPin').value});
}
async function tradeDo(path,extra){
  extra.tradeId=curTrade;
  let d=await post(path,extra);
  note(d.msg);$('tPin').value='';
  if(d.user)show(d.user);
  lastKey="";await refreshTrade();
}
function reportTrade(){
  let r=prompt('What happened? (e.g. I paid but seller did not release / buyer says paid but I got nothing)');
  if(!r||r.trim().length<3)return;
  tradeDo('/api/trade/report',{reason:r.trim()});
}
async function sendChat(){
  let t=$('chatInput').value.trim();if(!t)return;
  $('chatInput').value='';
  let d=await post('/api/trade/chat',{tradeId:curTrade,text:t});
  if(!d.success)note(d.msg);
  refreshTrade();
}
function orig(t){return Array.from(document.querySelectorAll('#appPage button, #appPage a')).find(x=>!x.dataset.p&&x.textContent.trim().toLowerCase().endsWith(t));}
function closeExtra(){document.querySelectorAll('#appPage button').forEach(b=>{if(b.offsetParent&&b.textContent.trim().startsWith('←')&&!b.closest('#marketView,#mineView,#tradeView,#hostView'))b.click();});}
function tab(v){closeExtra();if(v==='mine')openMine();else if(v==='market')openMarket('buy');else go(v);window.scrollTo(0,0);}
function use(t){closeExtra();go('home');let b=orig(t);if(b){b.click();window.scrollTo(0,0);}else note('Still loading, tap again.');}
setInterval(function(){
  ['deposit ksh','withdraw ksh','shop','host: withdrawals'].forEach(t=>{let b=orig(t);if(!b)return;b.classList.add('hid');if(t==='host: withdrawals')$('hwBtn').style.display=b.style.display==='none'?'none':'block';});
},500);
</script></body></html>
`;
