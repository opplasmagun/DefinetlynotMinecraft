const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// Set ADMIN_CODE on Render. For several codes, separate them with commas: 482913,771204
// Never put codes in the game file.
const CODES = (process.env.ADMIN_CODE || 'change-me').split(',').map(c => c.trim()).filter(Boolean);
const GAME = fs.readFileSync(path.join(__dirname, 'index.html'));
const KICKS = (process.env.KICK_CODE || '').split(',').map(c => c.trim()).filter(Boolean);
const bans = new Map(); // ip -> ban expiry
let nextId = 1;
const players = new Map(); // socket -> { name, since, seen }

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
        try { ws.send('{"t":"kick"}'); } catch (_) {}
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
      const name = String(d.name || 'Player').replace(/[<>&"']/g, '').slice(0, 24) || 'Player';
      if ((bans.get(ip) || 0) > Date.now()) { try { ws.send('{"t":"kick"}'); } catch (_) {} return ws.close(); }
      players.set(ws, { id: nextId++, ip, name, since: Date.now(), seen: Date.now() });
    } else { const p = players.get(ws); if (p) p.seen = Date.now(); }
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
