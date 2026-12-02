const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// Set ADMIN_CODE on Render. For several codes, separate them with commas: 482913,771204
// Never put codes in the game file.
const CODES = (process.env.ADMIN_CODE || 'change-me').split(',').map(c => c.trim()).filter(Boolean);
const KICKS = (process.env.KICK_CODE || '').split(',').map(c => c.trim()).filter(Boolean);
const SIGNUP_ADMIN_CODE = '101713'; // code players enter at signup to become an admin account

const GAME = fs.readFileSync(path.join(__dirname, 'index.html'));
const bans = new Map(); // ip -> ban expiry
let nextId = 1;
const players = new Map(); // ws -> { id, ip, name, since, seen, admin, user }

// ---- persisted data: world block edits + accounts ----
const WORLD_FILE = path.join(__dirname, 'world.json');
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
const world = loadJSON(WORLD_FILE, {});       // { "x,y,z": blockId }
const accounts = loadJSON(ACCOUNTS_FILE, {}); // { username: { pass, admin, data } }
let worldDirty = false, accountsDirty = false;
setInterval(() => {
  if (worldDirty) { worldDirty = false; fs.writeFile(WORLD_FILE, JSON.stringify(world), () => {}); }
  if (accountsDirty) { accountsDirty = false; fs.writeFile(ACCOUNTS_FILE, JSON.stringify(accounts), () => {}); }
}, 3000);

const page = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Who is online</title>
<style>body{font:16px system-ui;margin:20px;max-width:520px}input,button{font:inherit;padding:8px;margin:4px 0}
table{border-collapse:collapse;width:100%;margin-top:10px}td,th{border-bottom:1px solid #8884;padding:8px;text-align:left}</style></head>
<body><h2>Who is online</h2>
<div id="login"><input id="code" type="password" placeholder="Admin code"> <button id="go">Open</button></div>
<div id="out" style="display:none"><div id="count" style="font-weight:700"></div>
<table><thead><tr><th>Name</th><th>Online for</th><th></th></tr></thead><tbody id="rows"></tbody></table></div>
<div id="err" style="color:#c00"></div>
<script>
let code='',timer=null;
const fmt=s=>s<60?s+'s':Math.floor(s/60)+'m '+(s%60)+'s';
async function load(){
  try{
    const r=await fetch('/api/online',{headers:{'x-admin-code':code}});
    if(r.status===401){document.getElementById('err').textContent='Wrong code';clearInterval(timer);
      document.getElementById('login').style.display='block';document.getElementById('out').style.display='none';return}
    const list=await r.json();
    document.getElementById('err').textContent='';
    document.getElementById('login').style.display='none';document.getElementById('out').style.display='block';
    document.getElementById('count').textContent=list.length+' online';
    const body=document.getElementById('rows');body.innerHTML='';
    for(const p of list){const tr=document.createElement('tr'),a=document.createElement('td'),b=document.createElement('td');
      const k=document.createElement('td'),bt=document.createElement('button');bt.textContent='Kick';bt.onclick=()=>kick(p.id,p.name);k.appendChild(bt);
      a.textContent=p.name;b.textContent=fmt(p.secs);tr.append(a,b,k);body.appendChild(tr)}
  }catch(e){document.getElementById('err').textContent='Could not reach the server'}
}
async function kick(id,name){const kc=prompt('Kick code to remove '+name+':');if(!kc)return;
  try{const r=await fetch('/api/kick',{method:'POST',headers:{'x-admin-code':code,'content-type':'application/json'},body:JSON.stringify({id:id,kickCode:kc})});
    document.getElementById('err').textContent=r.ok?'':(r.status===403?'Wrong kick code (or KICK_CODE is not set on the server)':'Kick failed');load()}
  catch(e){document.getElementById('err').textContent='Could not reach the server'}}
document.getElementById('go').onclick=()=>{code=document.getElementById('code').value;load();clearInterval(timer);timer=setInterval(load,3000)};
document.getElementById('code').onkeydown=e=>{if(e.key==='Enter')document.getElementById('go').onclick()};
</script></body></html>`;

function send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch (_) {} }
function broadcast(obj, except) {
  const s = JSON.stringify(obj);
  for (const ws of players.keys()) if (ws !== except && ws.readyState === 1) { try { ws.send(s); } catch (_) {} }
}
function findByName(name) {
  const low = String(name || '').toLowerCase();
  for (const [ws, p] of players) if (p.name.toLowerCase() === low) return ws;
  return null;
}

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/online') {
    if (!CODES.includes(String(req.headers['x-admin-code'] || '').trim())) { res.writeHead(401); return res.end('no'); }
    const now = Date.now();
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify([...players.values()].map(p => ({ id: p.id, name: p.name, secs: Math.floor((now - p.since) / 1000) }))));
  }
  if (u.pathname === '/api/kick' && req.method === 'POST') {
    if (!CODES.includes(String(req.headers['x-admin-code'] || '').trim())) { res.writeHead(401); return res.end('no'); }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1000) req.destroy(); });
    req.on('end', () => {
      let d = {}; try { d = JSON.parse(body); } catch (_) {}
      if (!KICKS.length || !KICKS.includes(String(d.kickCode || '').trim())) { res.writeHead(403); return res.end('no'); }
      for (const [ws, p] of players) if (p.id === d.id) {
        bans.set(p.ip, Date.now() + 10 * 60 * 1000); // 10 minute ban
        send(ws, { t: 'kick' });
        setTimeout(() => { try { ws.close(); } catch (_) {} }, 300);
        players.delete(ws);
      }
      res.writeHead(200); res.end('ok');
    });
    return;
  }
  if (u.pathname === '/admin') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(page); }
  if (u.pathname === '/' || u.pathname === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(GAME); }
  res.writeHead(404); res.end('not found');
});

const wss = new WebSocketServer({ server: srv });
wss.on('connection', (ws, req) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  ws.on('message', m => {
    let d; try { d = JSON.parse(m); } catch (_) { return; }

    if (d.t === 'join') {
      if ((bans.get(ip) || 0) > Date.now()) { send(ws, { t: 'kick' }); return ws.close(); }
      const name = String(d.name || 'Player').replace(/[<>&"']/g, '').slice(0, 24) || 'Player';
      players.set(ws, { id: nextId++, ip, name, since: Date.now(), seen: Date.now(), admin: false, user: null });
      // send the player the full set of block edits made so far
      const blocks = Object.keys(world).map(k => { const [x, y, z] = k.split(',').map(Number); return [x, y, z, world[k]]; });
      send(ws, { t: 'world', blocks });
      return;
    }

    const p = players.get(ws);
    if (!p) return;
    p.seen = Date.now();
    if (d.t === 'ping') return;

    if (d.t === 'signup') {
      const user = String(d.user || '').trim().toLowerCase().slice(0, 24);
      const pass = String(d.pass || '').trim();
      if (!/^[a-z0-9_ ]{2,24}$/.test(user)) return send(ws, { t: 'signupResult', ok: false, error: 'Bad username' });
      if (!/^\d{4}$/.test(pass)) return send(ws, { t: 'signupResult', ok: false, error: 'Passcode must be 4 digits' });
      if (accounts[user]) return send(ws, { t: 'signupResult', ok: false, error: 'That username is taken' });
      let admin = false;
      if (d.admin) {
        if (String(d.code || '').trim() !== SIGNUP_ADMIN_CODE) return send(ws, { t: 'signupResult', ok: false, error: 'Wrong admin code' });
        admin = true;
      }
      accounts[user] = { pass, admin, data: null };
      accountsDirty = true;
      p.admin = admin; p.user = user;
      send(ws, { t: 'signupResult', ok: true, admin, data: null });
      return;
    }

    if (d.t === 'login') {
      const user = String(d.user || '').trim().toLowerCase().slice(0, 24);
      const pass = String(d.pass || '').trim();
      const acc = accounts[user];
      if (!acc || acc.pass !== pass) return send(ws, { t: 'loginResult', ok: false, error: 'Wrong username or passcode' });
      p.admin = acc.admin; p.user = user;
      send(ws, { t: 'loginResult', ok: true, admin: acc.admin, data: acc.data });
      return;
    }

    if (d.t === 'save') {
      if (!p.user || !accounts[p.user]) return;
      accounts[p.user].data = d.data || null;
      accountsDirty = true;
      return;
    }

    if (d.t === 'chat') {
      const text = String(d.text || '').slice(0, 300);
      if (!text.trim()) return;
      broadcast({ t: 'chat', name: p.name, text });
      return;
    }

    if (d.t === 'announcement') {
      if (!p.admin) return;
      const text = String(d.text || '').slice(0, 300);
      if (!text.trim()) return;
      broadcast({ t: 'announcement', text, from: p.name });
      return;
    }

    if (d.t === 'give') {
      if (!p.admin) return;
      const target = findByName(d.to);
      if (!target) { send(ws, { t: 'chat', name: 'System', text: 'Player "' + d.to + '" not found' }); return; }
      send(target, { t: 'gift', item: d.item, from: p.name });
      send(ws, { t: 'chat', name: 'System', text: 'Gave ' + d.item + ' to ' + players.get(target).name });
      return;
    }

    if (d.t === 'block') {
      const x = d.x | 0, y = d.y | 0, z = d.z | 0, v = d.v | 0;
      world[x + ',' + y + ',' + z] = v;
      worldDirty = true;
      broadcast({ t: 'block', x, y, z, v }, ws);
      return;
    }
  });
  ws.on('close', () => players.delete(ws));
  ws.on('error', () => players.delete(ws));
});

// Drop anyone who stopped sending a heartbeat for 45 seconds
setInterval(() => {
  const now = Date.now();
  for (const [ws, p] of players) if (now - p.seen > 45000) { players.delete(ws); try { ws.terminate(); } catch (_) {} }
}, 10000);

srv.listen(process.env.PORT || 3000);
