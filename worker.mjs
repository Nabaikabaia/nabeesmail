// NabeesMail — tempmail worker: email receiver + API + UI
// D1 binding: DB

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inboxes (addr TEXT PRIMARY KEY, created INTEGER);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, addr TEXT, from_hdr TEXT, subject TEXT, text TEXT, html TEXT, received INTEGER);
CREATE INDEX IF NOT EXISTS idx_msg_addr ON messages(addr, received);
`;

const DOMAINS = ["nabeestech.com", "nabees.online"];
const WORDS = ["wolf","tiger","falcon","otter","panda","lynx","cobra","raven","shark","eagle","koala","horse","gecko","viper","mango","storm","cloud","river","ember","frost"];

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } });
}

function rnd(a) { return a[Math.floor(Math.random() * a.length)]; }
function genLocal() {
  return rnd(WORDS) + "-" + rnd(WORDS) + Math.floor(Math.random() * 900 + 100);
}

// minimal MIME parser: split headers/body, decode qp/base64, pull text/plain + text/html
function parseMime(raw) {
  const norm = raw.replace(/\r\n/g, "\n");
  const split = norm.indexOf("\n\n");
  const hdrs = {}, lines = norm.slice(0, split < 0 ? 0 : split).split("\n");
  let cur = null;
  for (const l of lines) {
    const m = l.match(/^([A-Za-z0-9-]+):\s*(.*)/);
    if (m) { cur = m[1].toLowerCase(); hdrs[cur] = m[2]; }
    else if (cur && (l.startsWith(" ") || l.startsWith("\t"))) hdrs[cur] += " " + l.trim();
  }
  let body = split < 0 ? "" : norm.slice(split + 2);
  const cte = (hdrs["content-transfer-encoding"] || "").toLowerCase();
  if (cte.includes("base64")) body = atob(body.replace(/\s+/g, ""));
  else if (cte.includes("quoted-printable"))
    body = body.replace(/=\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));

  let text = body, html = null;
  const ctype = (hdrs["content-type"] || "text/plain").toLowerCase();
  const b64 = (s) => { try { return decodeURIComponent(escape(atob(s.replace(/\s+/g, "")))); } catch { return s; } };
  if (ctype.includes("multipart/")) {
    const bm = ctype.match(/boundary="?([^";]+)"?/);
    if (bm) {
      for (const part of body.split("--" + bm[1])) {
        const ps = part.indexOf("\n\n");
        if (ps < 0) continue;
        const ph = part.slice(0, ps).toLowerCase(), pb = part.slice(ps + 2).trim();
        if (!pb || pb === "--") continue;
        const pct = (ph.match(/content-type:\s*([^\s;]+)/) || [, ""])[1];
        const pce = (ph.match(/content-transfer-encoding:\s*(\S+)/) || [, ""])[1];
        let v = pb;
        if (pce.includes("base64")) v = b64(pb);
        else if (pce.includes("quoted-printable")) v = pb.replace(/=\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
        if (pct.includes("html") && !html) html = v;
        if (pct.includes("plain") && text === body) text = v;
      }
    }
  } else if (ctype.includes("html")) html = body;
  if (hdrs["subject"] && /=\?/.test(hdrs["subject"])) {
    const m = hdrs["subject"].match(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/);
    if (m) hdrs["subject"] = m[2].toLowerCase() === "b" ? b64(m[3]) : m[3].replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
  return { from: hdrs["from"] || "unknown@unknown", subject: hdrs["subject"] || "(no subject)", text, html };
}

function sanitize(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/on\w+\s*=\s*"[^"]*"/gi, "")
    .replace(/javascript:/gi, "");
}

export default {
  async fetch(req, env, ctx) {
    const db = env.DB;
    const url = new URL(req.url);
    const p = url.pathname;

    await db.exec(SCHEMA, {}); // idempotent

    if (p === "/" || p.startsWith("/inbox")) {
      return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    if (p === "/api/new" && req.method === "POST") {
      let domain = "nabeestech.com", name = null;
      try { const b = await req.json(); if (DOMAINS.includes(b.domain)) domain = b.domain; if (b.name) name = String(b.name); } catch {}
      if (name) {
        name = name.toLowerCase().replace(/[^a-z0-9._-]/g, "");
        if (name.length < 3 || name.length > 30) return json({ ok: false, error: "name must be 3-30 chars (a-z, 0-9, . _ -)" }, 400);
        const ex = await db.prepare("SELECT 1 FROM inboxes WHERE addr=?").bind(name + "@" + domain).first();
        if (ex) return json({ ok: false, error: "that name is taken on " + domain }, 409);
        await db.prepare("INSERT INTO inboxes (addr, created) VALUES (?,?)").bind(name + "@" + domain, Date.now()).run();
        return json({ ok: true, addr: name + "@" + domain });
      }
      let addr = genLocal() + "@" + domain;
      for (let i = 0; i < 5; i++) {
        const ex = await db.prepare("SELECT 1 FROM inboxes WHERE addr=?").bind(addr).first();
        if (!ex) break;
        addr = genLocal() + "@" + domain;
      }
      await db.prepare("INSERT INTO inboxes (addr, created) VALUES (?,?)").bind(addr, Date.now()).run();
      return json({ ok: true, addr });
    }

    const mMsg = p.match(/^\/api\/inbox\/(.+)\/messages$/);
    if (mMsg) {
      const addr = decodeURIComponent(mMsg[1]).toLowerCase();
      const { results } = await db.prepare("SELECT id, from_hdr, subject, received FROM messages WHERE addr=? ORDER BY received DESC LIMIT 50").bind(addr).all();
      return json({ ok: true, addr, messages: results });
    }

    const mOne = p.match(/^\/api\/msg\/(\d+)$/);
    if (mOne) {
      const r = await db.prepare("SELECT * FROM messages WHERE id=?").bind(+mOne[1]).first();
      if (!r) return json({ ok: false, error: "not found" }, 404);
      if (r.html) r.html = sanitize(r.html);
      return json({ ok: true, message: r });
    }

    return json({ ok: false, error: "not found" }, 404);
  },

  async email(message, env, ctx) {
    const db = env.DB;
    const raw = await new Response(message.raw).text();
    const parsed = parseMime(raw);
    const to = (message.to || "").toLowerCase();
    await db.prepare("INSERT INTO messages (addr, from_hdr, subject, text, html, received) VALUES (?,?,?,?,?,?)")
      .bind(to, parsed.from, parsed.subject, parsed.text.slice(0, 50000), parsed.html ? parsed.html.slice(0, 100000) : null, Date.now()).run();
  },

  async scheduled(evt, env, ctx) {
    const day = Date.now() - 24 * 3600 * 1000;
    await env.DB.prepare("DELETE FROM messages WHERE received < ?").bind(day).run();
    await env.DB.prepare("DELETE FROM inboxes WHERE created < ?").bind(day).run();
  },
};

const HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>NabeesMail — instant disposable inboxes</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Instrument+Serif&family=JetBrains+Mono:wght@400;500;700&display=swap" rel="stylesheet">
<style>
:root{--bg:#0a0a0c;--ink:#f2f2ee;--mut:rgba(242,242,238,.55);--dim:rgba(242,242,238,.3);--acc:#30d158;--line:rgba(255,255,255,.08)}
*{margin:0;box-sizing:border-box}
body{background:var(--bg);color:var(--ink);font-family:'JetBrains Mono',monospace;font-size:14px;min-height:100svh;overflow-x:hidden;-webkit-font-smoothing:antialiased}
#edge{position:fixed;inset:0;pointer-events:none;z-index:1}
.grain{position:fixed;inset:0;opacity:.05;pointer-events:none;z-index:1;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.8'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")}
main{position:relative;z-index:2;max-width:820px;margin:0 auto;padding:52px 22px 80px}
.topbar{display:flex;justify-content:space-between;align-items:center;margin-bottom:44px}
.wordmark{font-size:11px;letter-spacing:.3em;text-transform:uppercase;color:var(--mut)}
.topbar .api{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--mut);text-decoration:none;border:1px solid var(--line);border-radius:999px;padding:8px 16px;transition:.25s;background:rgba(255,255,255,.04)}
.topbar .api:hover{color:var(--acc);border-color:rgba(48,209,88,.4)}
.brand{font-family:'Instrument Serif',serif;font-size:clamp(46px,10vw,96px);line-height:.95;letter-spacing:-.02em}
.brand .hl{background:linear-gradient(100deg,#f2f2ee 5%,var(--acc) 55%,#8affab 95%);-webkit-background-clip:text;background-clip:text;color:transparent}
.tag{color:var(--mut);margin:16px 0 36px;font-size:13.5px;max-width:52ch}

/* generator */
.gen{display:flex;gap:10px;flex-wrap:wrap;align-items:stretch}
.nameWrap{flex:1 1 240px;display:flex;align-items:center;background:rgba(255,255,255,.05);border:1px solid var(--line);border-radius:999px;padding:0 8px 0 20px;transition:.3s;position:relative;overflow:hidden}
.nameWrap:focus-within{border-color:rgba(48,209,88,.55);box-shadow:0 0 22px rgba(48,209,88,.18)}
.nameWrap input{flex:1;background:none;border:0;color:var(--ink);font-family:inherit;font-size:14px;outline:none;padding:12px 6px;min-width:0}
.nameWrap input::placeholder{color:var(--dim)}
.sel{background:rgba(255,255,255,.05);border:1px solid var(--line);color:var(--ink);border-radius:999px;padding:12px 18px;font-family:inherit;font-size:13px;-webkit-appearance:none;cursor:pointer;transition:.25s}
.sel:focus{outline:none;border-color:rgba(48,209,88,.55)}
.btn{background:var(--acc);color:#04110a;border:0;border-radius:999px;padding:12px 28px;font-family:inherit;font-weight:700;font-size:13px;cursor:pointer;box-shadow:0 0 26px rgba(48,209,88,.3);transition:.25s;white-space:nowrap}
.btn:hover{transform:translateY(-2px);box-shadow:0 0 34px rgba(48,209,88,.5)}
.btn.ghost{background:rgba(255,255,255,.06);color:var(--ink);border:1px solid var(--line);box-shadow:none;font-weight:400}
.btn.ghost:hover{border-color:rgba(48,209,88,.45);box-shadow:0 0 18px rgba(48,209,88,.15)}
.err{color:#ff6b6b;font-size:12px;margin-top:10px;min-height:1.4em;letter-spacing:.02em}

/* address card */
.addrCard{display:none;margin-top:26px;padding:20px 22px;border:1px solid var(--line);border-radius:20px;background:rgba(255,255,255,.04);backdrop-filter:blur(10px);position:relative;overflow:hidden}
.addrCard::before{content:'';position:absolute;top:0;left:0;right:0;height:1px;background:linear-gradient(90deg,transparent,rgba(48,209,88,.7),transparent)}
.addrRow{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
.addrCard b{font-size:clamp(15px,3.8vw,21px);color:var(--acc);word-break:break-all;font-weight:500;text-shadow:0 0 18px rgba(48,209,88,.35)}
.copy{position:relative;font-size:11px;letter-spacing:.14em;text-transform:uppercase;background:none;border:1px solid var(--line);color:var(--mut);border-radius:999px;padding:8px 18px;cursor:pointer;font-family:inherit;transition:.3s;overflow:hidden}
.copy:hover{color:var(--ink);border-color:rgba(48,209,88,.4)}
.copy.ok{color:#04110a;background:var(--acc);border-color:var(--acc);box-shadow:0 0 22px rgba(48,209,88,.5)}
.liveTag{display:flex;align-items:center;gap:8px;font-size:10px;letter-spacing:.2em;text-transform:uppercase;color:var(--mut);margin-top:14px}
.dot{width:7px;height:7px;border-radius:50%;background:var(--acc);box-shadow:0 0 12px var(--acc);animation:pu 2.2s infinite}
@keyframes pu{50%{opacity:.3}}

/* tabs */
.tabs{display:none;gap:8px;margin-top:30px;overflow-x:auto;padding-bottom:6px;scrollbar-width:none}
.tabs::-webkit-scrollbar{display:none}
.tab{display:flex;align-items:center;gap:8px;background:rgba(255,255,255,.04);border:1px solid var(--line);color:var(--mut);border-radius:999px;padding:8px 16px;font-family:inherit;font-size:12px;cursor:pointer;white-space:nowrap;transition:.25s}
.tab.on{color:var(--acc);border-color:rgba(48,209,88,.5);background:rgba(48,209,88,.08)}
.tab .x2{color:var(--dim);font-size:13px;padding:0 2px;transition:.2s}
.tab .x2:hover{color:#ff6b6b}
.tab .badge{background:var(--acc);color:#04110a;border-radius:999px;font-size:10px;font-weight:700;padding:1px 7px;animation:pu 2s infinite}

/* list */
.listWrap{border-top:1px solid var(--line);margin-top:20px}
.listWrap{border-top:0}
.list{border-top:1px solid var(--line)}
.row{display:grid;grid-template-columns:auto 1fr auto;gap:16px;padding:17px 8px;border-bottom:1px solid var(--line);cursor:pointer;transition:.2s;opacity:0;transform:translateY(14px);animation:in .5s cubic-bezier(.2,.8,.2,1) forwards}
.row:hover{background:rgba(48,209,88,.05)}
@keyframes in{to{opacity:1;transform:none}}
.row .f{color:var(--mut);font-size:12px;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .s{font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .t{color:var(--dim);font-size:11px}
.empty{color:var(--dim);padding:38px 8px;font-size:12.5px;letter-spacing:.04em}

/* modal */
.modal{position:fixed;inset:0;background:rgba(0,0,0,.72);display:none;align-items:center;justify-content:center;padding:18px;z-index:9;backdrop-filter:blur(6px)}
.mbox{background:#141417;border:1px solid var(--line);border-radius:20px;max-width:660px;width:100%;max-height:84svh;overflow:auto;padding:28px;box-shadow:0 30px 80px rgba(0,0,0,.6),0 0 0 1px rgba(48,209,88,.12)}
.mbox h3{font-size:17px;font-weight:500;margin-bottom:6px;letter-spacing:-.01em}
.mbox .mf{color:var(--mut);font-size:12px;margin-bottom:20px;word-break:break-all}
.mbody{font-size:13.5px;line-height:1.65;word-break:break-word}
.mbody pre{white-space:pre-wrap;font-family:inherit}
.x{float:right;background:none;border:0;color:var(--mut);font-size:20px;cursor:pointer;font-family:inherit}
.x:hover{color:var(--ink)}

/* toast */
.toast{position:fixed;bottom:26px;left:50%;transform:translate(-50%,80px);background:rgba(48,209,88,.14);border:1px solid rgba(48,209,88,.5);color:var(--acc);border-radius:999px;padding:11px 22px;font-size:12px;letter-spacing:.06em;z-index:20;transition:.4s cubic-bezier(.2,.8,.2,1);backdrop-filter:blur(10px);box-shadow:0 0 24px rgba(48,209,88,.25)}
.toast.show{transform:translate(-50%,0)}

/* api section */
.apiSec{margin-top:64px;border-top:1px solid var(--line);padding-top:34px}
.apiSec h2{font-family:'Instrument Serif',serif;font-weight:400;font-size:30px;letter-spacing:-.01em;margin-bottom:6px}
.apiSec .sub{color:var(--dim);font-size:11px;letter-spacing:.18em;text-transform:uppercase;margin-bottom:22px}
.ep{display:grid;grid-template-columns:64px 1fr;gap:14px;padding:13px 8px;border-bottom:1px solid var(--line);font-size:12.5px}
.ep b{font-weight:700;font-size:11px;letter-spacing:.08em}
.ep .g{color:var(--acc)}.ep .p{color:#7ab8ff}
.ep code{color:var(--mut);word-break:break-all}
footer{color:var(--dim);font-size:10px;letter-spacing:.18em;text-transform:uppercase;text-align:center;margin-top:60px}
@media(max-width:560px){.row{grid-template-columns:1fr auto}.row .f{grid-column:1/3;max-width:none}.ep{grid-template-columns:1fr}.ep b{margin-bottom:2px}}
</style></head><body>
<canvas id="edge"></canvas><div class="grain"></div>
<main>
<div class="topbar"><span class="wordmark">Nabees<span style="color:var(--acc)">Mail</span></span><a class="api" href="#api">API</a></div>
<div class="brand">Burner inboxes.<br><span class="hl">Zero traces.</span></div>
<div class="tag">Instant disposable email on nabeestech.com and nabees.online. Pick a name or roll the dice. Mail self-destructs in 24 hours.</div>

<div class="gen">
  <div class="nameWrap"><input id="name" placeholder="custom name (or leave empty for random)" maxlength="30" autocomplete="off" spellcheck="false"></div>
  <select class="sel" id="dom"><option>@nabeestech.com</option><option>@nabees.online</option></select>
  <button class="btn" id="genBtn" onclick="gen()">Create</button>
  <button class="btn ghost" onclick="random()">🎲</button>
</div>
<div class="err" id="err"></div>

<div class="addrCard" id="box">
  <div class="addrRow"><b id="addr"></b><button class="copy" id="copyBtn" onclick="copyAddr()">Copy</button></div>
  <div class="liveTag"><span class="dot"></span> live · auto-refresh 5s · deletes in 24h</div>
</div>

<div class="tabs" id="tabs"></div>
<div class="listWrap"><div class="list" id="list"><div class="empty">Create an inbox to start receiving mail.</div></div></div>

<div class="apiSec" id="api">
  <h2>Public API</h2>
  <div class="sub">base: https://mail.nabeestech.com · no keys · cors open</div>
  <div class="ep"><b class="p">POST</b><code>/api/new &nbsp;{"domain":"nabees.online","name":"cool-name"}<br>→ {"ok":true,"addr":"cool-name@nabees.online"} &nbsp;· name optional, 409 if taken</code></div>
  <div class="ep"><b class="g">GET</b><code>/api/inbox/{addr}/messages → {"ok":true,"messages":[{id,from_hdr,subject,received}...]}</code></div>
  <div class="ep"><b class="g">GET</b><code>/api/msg/{id} → full message {from_hdr,subject,text,html,received}</code></div>
  <div class="ep"><b class="g">GET</b><code>inbound: mail to *@nabeestech.com / *@nabees.online lands automatically</code></div>
</div>

<footer>NABEESMAIL · POWERED BY NABEES TECH · MAIL AUTO-DELETES IN 24H</footer>
</main>
<div class="modal" id="modal" onclick="if(event.target===this)this.style.display='none'"><div class="mbox"><button class="x" onclick="document.getElementById('modal').style.display='none'">✕</button><h3 id="msub"></h3><div class="mf" id="mfrom"></div><div class="mbody" id="mbody"></div></div></div>
<div class="toast" id="toast">Copied to clipboard</div>
<script>
let addr=null,timer=null;const boxes=[];let active=null;

/* edge-light: flowing glow curves from the screen edges */
const cv=document.getElementById('edge'),cx=cv.getContext('2d');
let W,H,t=0;
function rs(){W=cv.width=innerWidth*devicePixelRatio;H=cv.height=innerHeight*devicePixelRatio;cv.style.width=innerWidth+'px';cv.style.height=innerHeight+'px'}
rs();addEventListener('resize',rs);
function curve(off,amp,spd,col,w){
  cx.beginPath();
  for(let x=0;x<=W;x+=8){
    const y=off+Math.sin(x*.003/devicePixelRatio+t*spd)*amp+Math.sin(x*.008/devicePixelRatio+t*spd*1.7)*amp*.35;
    x===0?cx.moveTo(x,y):cx.lineTo(x,y);
  }
  cx.strokeStyle=col;cx.lineWidth=w;cx.stroke();
}
function glow(off,amp,spd,w){
  const g=cx.createLinearGradient(0,0,W,0);
  g.addColorStop(0,'rgba(48,209,88,0)');g.addColorStop(.5,'rgba(48,209,88,.85)');g.addColorStop(1,'rgba(138,255,171,0)');
  curve(off,amp,spd,g,w);
  curve(off,amp,spd,'rgba(48,209,88,.14)',w*6);
}
(function loop(){cx.clearRect(0,0,W,H);t+=.012;
  glow(H*.9,H*.035,1.0,1.2);
  glow(H*.93,H*.028,.7,1);
  glow(H*.96,H*.02,1.3,.8);
  glow(H*.1,H*.02,.5,.6);
  requestAnimationFrame(loop)})();

function esc(s){return (s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
function toast(msg){const el=document.getElementById('toast');el.textContent=msg;el.classList.add('show');clearTimeout(el._t);el._t=setTimeout(()=>el.classList.remove('show'),1700)}

async function make(name){
  document.getElementById('err').textContent='';
  const dom=document.getElementById('dom').value.replace('@','');
  const btn=document.getElementById('genBtn');btn.disabled=true;btn.textContent='Creating…';
  try{
    const r=await fetch('/api/new',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({domain:dom,name:name||undefined})});
    const j=await r.json();
    if(!j.ok){document.getElementById('err').textContent=j.error||'error';return null}
    if(!boxes.includes(j.addr))boxes.unshift(j.addr);
    renderTabs();switchBox(j.addr);
    toast('Inbox created — ' + j.addr);
    return j.addr;
  }finally{btn.disabled=false;btn.textContent='Create'}
}
function gen(){const n=document.getElementById('name').value.trim();make(n||undefined)}
function random(){document.getElementById('name').value='';make(undefined)}
document.getElementById('name').addEventListener('keydown',e=>{if(e.key==='Enter')gen()});

function renderTabs(){
  const el=document.getElementById('tabs');el.style.display=boxes.length?'flex':'none';
  el.innerHTML=boxes.map(a=>'<button class="tab'+(a===active?' on':'')+'" onclick="switchBox(\\''+a+'\\')">'+a.split('@')[0]+'<span class="badge" id="bd-'+a.split('@')[0]+'" style="display:none">0</span><span class="x2" onclick="dropBox(event,\\''+a+'\\')">×</span></button>').join('');
}
function switchBox(a){
  addr=a;active=a;
  document.getElementById('addr').textContent=a;
  document.getElementById('box').style.display='block';
  renderTabs();poll();
  clearInterval(timer);timer=setInterval(poll,5000);
}
function dropBox(e,a){
  e.stopPropagation();
  boxes.splice(boxes.indexOf(a),1);
  if(addr===a){addr=boxes[0]||null;active=addr;
    if(addr){document.getElementById('addr').textContent=addr;poll()}else{document.getElementById('box').style.display='none';document.getElementById('list').innerHTML='<div class="empty">Create an inbox to start receiving mail.</div>'}}
  renderTabs();
}
function copyAddr(){
  const b=document.getElementById('copyBtn');
  navigator.clipboard.writeText(addr).then(()=>{
    b.textContent='✓ Copied';b.classList.add('ok');
    setTimeout(()=>{b.textContent='Copy';b.classList.remove('ok')},1500);
    toast('Copied — '+addr);
  });
}
async function poll(){
  if(!addr)return;
  const r=await fetch('/api/inbox/'+encodeURIComponent(addr)+'/messages');
  const j=await r.json();const l=document.getElementById('list');
  const n=(j.messages||[]).length;
  if(active===addr&&n>0){const bd=document.getElementById('bd-'+active.split('@')[0]);if(bd){bd.style.display='inline';bd.textContent=n}}
  if(!j.messages||!j.messages.length){if(active===addr&&!l.querySelector('.empty'))l.innerHTML='<div class="empty">Nothing yet — mail lands here in seconds. Keep this tab open.</div>';return}
  if(active!==addr)return;
  l.innerHTML=j.messages.map(m=>'<div class="row" onclick="openMsg('+m.id+')"><span class="f">'+esc(m.from_hdr)+'</span><span class="s">'+esc(m.subject)+'</span><span class="t">'+new Date(m.received).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})+'</span></div>').join('');
}
async function openMsg(id){
  const r=await fetch('/api/msg/'+id);const j=await r.json();const m=j.message;
  document.getElementById('msub').textContent=m.subject;
  document.getElementById('mfrom').textContent='From: '+m.from_hdr;
  const b=document.getElementById('mbody');
  if(m.html){const i=document.createElement('iframe');i.sandbox='';i.style.cssText='width:100%;border:0;height:340px;background:#fff;border-radius:10px';b.innerHTML='';b.appendChild(i);i.srcdoc=m.html;i.onload=()=>{try{i.style.height=i.contentDocument.body.scrollHeight+'px'}catch{}}}
  else b.innerHTML='<pre>'+esc(m.text||'(empty)')+'</pre>';
  document.getElementById('modal').style.display='flex';
}
</script></body></html>`;
