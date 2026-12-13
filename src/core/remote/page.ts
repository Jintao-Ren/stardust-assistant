/**
 * 手机遥控页面：一页聊天。口令第一次从链接里的 ?t= 拿到后存进本机（localStorage），然后从地址栏抹掉。
 * 不依赖任何外部资源（局域网里没网也能用）。注意：这段是 TS 模板字符串，里面的脚本不要用反引号和 ${。
 */
export const remotePage = () => `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<meta name="theme-color" content="#070b14">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.json">
<title>手机遥控</title>
<style>
  :root { --bg:#070b14; --panel:#0f1626; --line:#1d2740; --text:#e7ecf5; --dim:#8b97ad; --me:#3b6cf6; --her:#162036; --ok:#2fbf71; --warn:#e2a336; --bad:#e5544b; }
  * { box-sizing:border-box; -webkit-tap-highlight-color:transparent; }
  html,body { margin:0; height:100%; background:var(--bg); color:var(--text); font:16px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif; }
  body { display:flex; flex-direction:column; height:100dvh; }
  header { display:flex; align-items:center; gap:10px; padding:calc(env(safe-area-inset-top) + 10px) 16px 10px; border-bottom:1px solid var(--line); background:rgba(7,11,20,.92); }
  header .name { font-weight:600; font-size:17px; }
  header .state { font-size:13px; color:var(--dim); flex:1; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .dot { width:9px; height:9px; border-radius:50%; background:var(--dim); flex:none; }
  .dot.on { background:var(--ok); } .dot.busy { background:var(--warn); animation:pulse 1s infinite; } .dot.off { background:var(--bad); }
  @keyframes pulse { 50% { opacity:.35; } }
  #list { flex:1; overflow-y:auto; padding:14px 12px 8px; display:flex; flex-direction:column; gap:8px; overscroll-behavior:contain; }
  .msg { max-width:82%; padding:9px 13px; border-radius:18px; white-space:pre-wrap; word-break:break-word; }
  .user { align-self:flex-end; background:var(--me); border-bottom-right-radius:6px; }
  .user.voice { background:#28324a; }
  .user .via { display:block; font-size:11px; color:rgba(255,255,255,.6); margin-bottom:2px; }
  .assistant { align-self:flex-start; background:var(--her); border-bottom-left-radius:6px; }
  .partial { opacity:.75; }
  .error { align-self:center; color:var(--bad); font-size:13px; }
  .tool { align-self:flex-start; max-width:90%; font-size:13px; color:var(--dim); background:transparent; border:1px solid var(--line); border-radius:12px; padding:6px 10px; }
  .tool b { color:var(--text); font-weight:500; }
  .tool.waiting { border-color:var(--warn); color:var(--text); }
  .tool .q { margin:6px 0 2px; }
  .tool .btns { display:flex; gap:8px; margin-top:8px; }
  .tool button { flex:1; border:0; border-radius:10px; padding:9px 0; font-size:15px; color:#fff; background:#2a3550; }
  .tool button.yes { background:var(--ok); }
  .day { align-self:center; font-size:12px; color:var(--dim); margin:6px 0; }
  .empty { margin:auto; color:var(--dim); text-align:center; font-size:14px; padding:0 30px; }
  form { display:flex; gap:8px; align-items:flex-end; padding:8px 10px calc(env(safe-area-inset-bottom) + 8px); border-top:1px solid var(--line); background:var(--panel); }
  textarea { flex:1; resize:none; max-height:120px; min-height:40px; padding:9px 13px; border-radius:20px; border:1px solid var(--line); background:var(--bg); color:var(--text); font:inherit; outline:none; }
  form button { height:40px; min-width:58px; border:0; border-radius:20px; background:var(--me); color:#fff; font-size:15px; font-weight:600; }
  form button:disabled { opacity:.4; }
  .chips { display:flex; gap:6px; overflow-x:auto; padding:6px 10px 0; background:var(--panel); scrollbar-width:none; }
  .chips::-webkit-scrollbar { display:none; }
  .chips button { flex:none; border:1px solid var(--line); background:transparent; color:var(--dim); border-radius:14px; padding:4px 11px; font-size:13px; }
  .gate { margin:auto; padding:24px; text-align:center; color:var(--dim); }
  .gate input { width:100%; margin-top:12px; padding:10px 12px; border-radius:10px; border:1px solid var(--line); background:var(--panel); color:var(--text); font:inherit; }
</style>
</head>
<body>
<header><span class="dot" id="dot"></span><span class="name" id="name">…</span><span class="state" id="state">连接中</span></header>
<div id="list"><div class="empty">连接中…</div></div>
<div class="chips" id="chips"></div>
<form id="form" autocomplete="off">
  <textarea id="input" rows="1" placeholder="发消息，或让她操作电脑" enterkeyhint="send"></textarea>
  <button id="send" type="submit">发送</button>
</form>
<script>
(function () {
  var qs = new URLSearchParams(location.search);
  var token = qs.get('t') || localStorage.getItem('remote-token') || '';
  if (qs.get('t')) { localStorage.setItem('remote-token', token); history.replaceState(null, '', location.pathname); }
  var list = document.getElementById('list'), input = document.getElementById('input'), form = document.getElementById('form');
  var dot = document.getElementById('dot'), stateEl = document.getElementById('state'), nameEl = document.getElementById('name'), sendBtn = document.getElementById('send');
  var entries = new Map(), order = [], ws = null, retry = 0, activity = '', state = 'idle', online = false, authFailed = false;
  var STATES = { idle: '待命', listening: '在听', thinking: '在想…', acting: '在操作电脑…', speaking: '在说话' };
  var QUICK = ['放点音乐', '暂停音乐', '音量调小一点', '电脑现在在干嘛？', '帮我锁屏'];

  var chips = document.getElementById('chips');
  QUICK.forEach(function (q) { var b = document.createElement('button'); b.type = 'button'; b.textContent = q; b.onclick = function () { send(q); }; chips.appendChild(b); });

  if (!token) { gate(); return; }

  function gate(msg) {
    list.innerHTML = '';
    var d = document.createElement('div'); d.className = 'gate';
    d.innerHTML = (msg || '请用电脑上给的完整链接打开（里面带口令），或者把口令粘贴到这里：') + '<input id="tok" placeholder="口令">';
    list.appendChild(d);
    var i = d.querySelector('input');
    i.onchange = function () { token = i.value.trim(); if (token) { localStorage.setItem('remote-token', token); authFailed = false; connect(); } };
    setHeader();
  }

  var timer = 0;
  function connect() {
    clearTimeout(timer);
    if (ws && ws.readyState <= 1) return;
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var sock = ws = new WebSocket(proto + location.host + '/ws?t=' + encodeURIComponent(token));
    var opened = false;
    sock.onopen = function () { opened = true; online = true; retry = 0; setHeader(); };
    sock.onmessage = function (ev) { var m; try { m = JSON.parse(ev.data); } catch (e) { return; } on(m.channel, m.data); };
    sock.onclose = function () {
      if (sock !== ws) return;
      online = false; setHeader();
      if (!opened && retry >= 3) { authFailed = true; gate('连不上：口令不对，或者电脑上的助手没开。可以重新打开电脑上给的链接。'); return; }
      timer = setTimeout(connect, Math.min(8000, 800 * Math.pow(1.6, retry++)));
    };
  }

  function on(ch, d) {
    if (ch === 'hello') {
      entries.clear(); order = [];
      nameEl.textContent = d.character.name; document.title = d.character.name;
      state = d.state; (d.entries || []).forEach(put); render(true); setHeader();
    } else if (ch === 'entry') { put(d); render(); }
    else if (ch === 'entry-remove') { entries.delete(d); order = order.filter(function (x) { return x !== d; }); render(); }
    else if (ch === 'clear') { /* 打断：电脑那边停了声音，时间线不变 */ }
    else if (ch === 'state') { state = d; setHeader(); }
    else if (ch === 'activity') { activity = d || ''; setHeader(); }
    else if (ch === 'character') { nameEl.textContent = d.name; document.title = d.name; }
    else if (ch === 'error') { put({ id: 'err' + Date.now(), kind: 'error', text: String(d), at: Date.now() }); render(); }
  }

  function put(e) { if (!entries.has(e.id)) order.push(e.id); entries.set(e.id, e); }

  function setHeader() {
    dot.className = 'dot ' + (!online ? 'off' : (state === 'thinking' || state === 'acting') ? 'busy' : 'on');
    stateEl.textContent = !online ? (authFailed ? '未连接' : '重新连接中…') : (activity || STATES[state] || state);
    sendBtn.disabled = !online;
  }

  function dayOf(t) { var d = new Date(t); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }
  function hm(t) { var d = new Date(t); return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }

  function render(force) {
    var nearBottom = force || list.scrollHeight - list.scrollTop - list.clientHeight < 120;
    list.innerHTML = '';
    if (!order.length) { var em = document.createElement('div'); em.className = 'empty'; em.textContent = '在这里打字跟她聊。她知道你在用手机，能帮你操作电脑：放音乐、开应用、调音量……'; list.appendChild(em); }
    var lastDay = '', lastAt = 0;
    order.forEach(function (id) {
      var e = entries.get(id); if (!e) return;
      if (e.kind === 'user' && e.partial) return; // 电脑上正在识别的半句，不显示
      if (dayOf(e.at) !== lastDay || e.at - lastAt > 30 * 60000) { var dd = document.createElement('div'); dd.className = 'day'; dd.textContent = hm(e.at); list.appendChild(dd); }
      lastDay = dayOf(e.at); lastAt = e.at;
      list.appendChild(row(e));
    });
    if (nearBottom) list.scrollTop = list.scrollHeight;
  }

  function row(e) {
    var div = document.createElement('div');
    if (e.kind === 'tool' && e.tool) {
      var t = e.tool;
      div.className = 'tool ' + t.status;
      var mark = { waiting: '⏸', running: '⋯', done: '✓', error: '✗', denied: '✗' }[t.status] || '';
      div.innerHTML = '<b></b> <span class="st"></span>';
      div.querySelector('b').textContent = t.title || t.name;
      div.querySelector('.st').textContent = mark + (t.ms ? ' ' + (t.ms / 1000).toFixed(1) + 's' : '');
      if (t.status === 'waiting' && t.confirmId) {
        var q = document.createElement('div'); q.className = 'q'; q.textContent = t.confirmQ || t.confirmText || '要允许这次操作吗？'; div.appendChild(q);
        if (t.confirmText && t.confirmQ) { var dt = document.createElement('div'); dt.textContent = t.confirmText; div.appendChild(dt); }
        var btns = document.createElement('div'); btns.className = 'btns';
        var no = document.createElement('button'); no.textContent = '不要'; no.onclick = function () { confirm(t.confirmId, false); };
        var yes = document.createElement('button'); yes.className = 'yes'; yes.textContent = '允许'; yes.onclick = function () { confirm(t.confirmId, true); };
        btns.appendChild(no); btns.appendChild(yes); div.appendChild(btns);
      } else if (t.status === 'error' && t.result) { var r = document.createElement('div'); r.textContent = t.result.slice(0, 200); div.appendChild(r); }
      return div;
    }
    div.className = 'msg ' + e.kind + (e.partial ? ' partial' : '') + (e.kind === 'user' && e.via !== 'phone' ? ' voice' : '');
    if (e.kind === 'user' && e.via !== 'phone') { var v = document.createElement('span'); v.className = 'via'; v.textContent = e.who ? e.who + '（在电脑旁说的）' : '在电脑旁说的'; div.appendChild(v); }
    div.appendChild(document.createTextNode(e.text || ''));
    return div;
  }

  function confirm(id, ok) { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'confirm', id: id, ok: ok })); }

  function send(text) {
    text = (text || '').trim();
    if (!text || !ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: 'say', text: text }));
  }

  form.onsubmit = function (ev) { ev.preventDefault(); send(input.value); input.value = ''; grow(); };
  input.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); form.onsubmit(ev); } });
  function grow() { input.style.height = 'auto'; input.style.height = Math.min(120, input.scrollHeight) + 'px'; }
  input.addEventListener('input', grow);
  setInterval(function () { if (ws && ws.readyState === 1) ws.send('{"type":"ping"}'); }, 25000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden && !authFailed) { retry = 0; connect(); } });
  connect();
})();
</script>
</body>
</html>`;
