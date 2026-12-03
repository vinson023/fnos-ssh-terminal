/* P0-4 前端：xterm.js + sshapp.v1 协议。浏览器不建立任何到目标机的连接。 */
'use strict';

const BASE = location.pathname.startsWith('/app/sshapp') ? '/app/sshapp/' : '/';
const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${BASE}ws`;

const $ = (id) => document.getElementById(id);

const state = {
  ws: null,
  authed: false,
  sessionId: null,
  hosts: [],
  current: null,
  pendingHostId: null,
  retry: 0,
  termOpts: { backspace: '', del: '' },
  monitor: null,
  // 会话列表（detach/attach 的入口）
  sessions: [],
  pendingAttach: null,
  sessTimer: null,
  tab: 'hosts',
};

// 文件面板只在本次页面加载后自动展开一次，之后尊重用户自己的选择
let filesAutoOpened = false;

/* ── 终端 ─────────────────────────────────── */const term = new Terminal({
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  fontSize: 13,
  cursorBlink: true,
  theme: { background: '#1e1e1e', foreground: '#d4d4d4' },
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open($('term'));

function doFit() {
  try {
    fit.fit();
  } catch { /* 容器未布局 */ }
}
window.addEventListener('resize', () => {
  doFit();
  if (state.sessionId && state.ws?.readyState === WebSocket.OPEN) {
    send('resize', { sessionId: state.sessionId, cols: term.cols, rows: term.rows });
  }
});

term.onData((data) => {
  if (!state.sessionId) return;
  send('input', { sessionId: state.sessionId, data: mapKeys(data) });
});

// 按主机设置改写退格 / 删除键序列（服务端只做编码转换，不做按键语义）
function mapKeys(s) {
  const { backspace, del } = state.termOpts || {};
  let out = s;
  if (backspace === 'ctrl-h') out = out.replace(/\x7f/g, '\x08');
  else if (backspace === 'del') out = out.replace(/\x08/g, '\x7f');
  if (del === 'ctrl-h') out = out.replace(/\x1b\[3~/g, '\x08');
  else if (del === 'del') out = out.replace(/\x1b\[3~/g, '\x7f');
  return out;
}

/* ── 连接状态 ─────────────────────────────── */
function setStatus(kind, text) {
  const dot = $('conn-dot');
  dot.className = 'dot' + (kind ? ' ' + kind : '');
  $('conn-text').textContent = text;
}

/* ── WS ───────────────────────────────────── */
function send(t, d = {}) {
  if (state.ws?.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ t, d }));
  }
}

function connect() {
  setStatus('pending', '连接服务端…');
  const ws = new WebSocket(WS_URL, 'sshapp.v1');
  state.ws = ws;

  ws.onopen = () => {
    state.retry = 0;
    send('auth', {});
  };

  ws.onmessage = (ev) => {
    let f;
    try {
      f = JSON.parse(ev.data);
    } catch {
      return;
    }
    handle(f.t, f.d || {});
  };

  ws.onclose = (ev) => {
    state.authed = false;
    if (ev.code === 4401) {
      setStatus('fail', '认证失败');
      return;
    }
    setStatus('fail', `已断开（${ev.code}）`);
    if (state.retry < 5) {
      state.retry += 1;
      setTimeout(connect, 800 * state.retry);
    }
  };

  ws.onerror = () => setStatus('fail', '连接错误');
}

function handle(t, d) {
  switch (t) {
    case 'ready':
      if (d.sessionId === null) {
        state.authed = true;
        setStatus('', '就绪');
        // 页面加载时若已点了续接，等连接就绪后再发 attach
        if (state.pendingAttach) {
          const id = state.pendingAttach;
          state.pendingAttach = null;
          send('attach', { sessionId: id, cols: term.cols, rows: term.rows });
        }
      } else {
        onSessionReady(d);
      }
      break;
    case 'attached':
      onSessionReady(d, d.replay);
      loadSessions().catch(() => {});
      break;
    case 'output':
      if (d.sessionId === state.sessionId) term.write(d.data);
      break;
    case 'exit':
      if (d.sessionId === state.sessionId) {
        state.sessionId = null;
        resetMonitor();
        setStatus('fail', `会话已结束（code ${d.code ?? 0}）`);
        $('btn-reconnect').hidden = false;
        $('btn-close').hidden = true;
        window.FilesPanel?.onSessionGone();
        window.TunnelsPanel?.onSessionGone();
        state.tunnelSeen = new Set();
      }
      loadSessions().catch(() => {});
      break;
    case 'detached':
      if (d.reason === 'superseded') setStatus('fail', '已被另一处接管');
      else if (d.persisted) setStatus('pending', '已断开（会话保留，可续接）');
      else setStatus('fail', '会话已关闭');
      loadSessions().catch(() => {});
      break;
    case 'hostKeyVerify':
      showHostKey(d);
      break;
    case 'error':
      onError(d);
      break;
    case 'ping':
      send('pong', { ts: Date.now() });
      break;
    case 'pong':
      break;
    case 'monitor':
      if (d.sessionId === state.sessionId) renderMonitor(d);
      break;
    case 'tunnels':
      if (d.sessionId === state.sessionId) {
        window.TunnelsPanel?.onPush?.(d.tunnels || []);
        onTunnelsStarted(d.tunnels || []);
      }
      break;
    case 'tunnelError':
      if (d.sessionId === state.sessionId) {
        term.writeln(`\r\n\x1b[33m[隧道] ${d.message}\x1b[0m`);
      }
      break;
  }
}

/* ── 监控条 ───────────────────────────────── */
function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '—';
  const u = ['B', 'K', 'M', 'G', 'T'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)}${u[i]}`;
}

function fmtUptime(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}天${h}小时`;
  if (h > 0) return `${h}小时${m}分`;
  return `${m}分`;
}

function setBar(id, valId, ratio, text) {
  const bar = $(id);
  const pct = Math.max(0, Math.min(100, ratio * 100));
  bar.style.width = `${pct}%`;
  bar.className = pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : '';
  $(valId).textContent = text;
}

function renderMonitor(d) {
  state.monitor = d;
  $('m-metrics').hidden = false;
  if (d.hostname) $('m-host').textContent = d.hostname;
  if (d.os) $('m-os').textContent = d.os;
  if (d.kernel) $('m-os').title = `${d.os || ''} 内核 ${d.kernel}`;
  $('m-uptime').textContent = fmtUptime(d.uptimeSec);

  if (Number.isFinite(d.cpu)) {
    setBar('bar-cpu', 'val-cpu', d.cpu / 100, `${d.cpu.toFixed(0)}%`);
  } else {
    setBar('bar-cpu', 'val-cpu', 0, '—');
  }

  if (d.mem?.total) {
    const used = d.mem.total - d.mem.available;
    setBar('bar-mem', 'val-mem', used / d.mem.total, `${fmtBytes(used)}/${fmtBytes(d.mem.total)}`);
  } else {
    setBar('bar-mem', 'val-mem', 0, '—');
  }

  if (d.disk?.total) {
    setBar('bar-disk', 'val-disk', d.disk.used / d.disk.total, `${fmtBytes(d.disk.used)}/${fmtBytes(d.disk.total)}`);
  } else {
    setBar('bar-disk', 'val-disk', 0, '—');
  }

  $('val-load').textContent = Array.isArray(d.load) && d.load.length
    ? d.load.map((n) => n.toFixed(2)).join(' ')
    : '—';
}

function resetMonitor() {
  state.monitor = null;
  $('m-metrics').hidden = true;
  $('m-os').textContent = '—';
  $('m-uptime').textContent = '—';
  $('val-load').textContent = '—';
  for (const [b, v] of [['bar-cpu', 'val-cpu'], ['bar-mem', 'val-mem'], ['bar-disk', 'val-disk']]) {
    $(b).style.width = '0%';
    $(b).className = '';
    $(v).textContent = '—';
  }
}

/* 隧道帧在会话生命周期里会推很多次（连接建立/关闭都推），终端里只该播报一次，
 * 否则用户每转一个连接就被刷一屏。后续变化看「隧道」页签。 */
function onTunnelsStarted(list) {
  if (!list.length) return;
  const seen = state.tunnelSeen || (state.tunnelSeen = new Set());
  // 只播报有结论的：刚刚建出来还是 starting，等它 running / error 再说话
  const fresh = list.filter((t) => !seen.has(t.id) && (t.status === 'running' || t.status === 'error'));
  if (!fresh.length) return;
  for (const t of fresh) seen.add(t.id);

  const running = fresh.filter((t) => t.status === 'running');
  const failed = fresh.filter((t) => t.status === 'error');
  const desc = running.map((t) => t.describe).filter(Boolean).join('，');
  if (running.length) {
    const total = list.filter((t) => t.status === 'running' || t.status === 'starting').length;
    $('m-arch').textContent = `隧道 ${total}`;
    $('m-arch').title = desc;
    term.writeln(`\r\n\x1b[36m[隧道] 已启动 ${running.length} 条：${desc}\x1b[0m`);
  }
  // 失败的那几条写在行里，但用户多半正盯着终端，这里也得提一句去哪看
  for (const t of failed) {
    term.writeln(`\r\n\x1b[33m[隧道] ${t.listen} 未启动：${t.error?.message || '启动失败'}\x1b[0m`);
  }
  if (failed.length) {
    term.writeln('\x1b[33m[隧道] 详情在右下「隧道」页签\x1b[0m');
  }
}

function onSessionReady(d, replay) {
  state.sessionId = d.sessionId;
  state.pendingAttach = null;
  state.tunnelSeen = new Set();
  if (replay) {
    // 回放缓冲有上限，超了就只留最近一段；不提示的话用户会以为中间输出丢了
    if (d.truncated) term.writeln('\x1b[33m[续接] 历史输出超过缓冲上限，仅显示最近一段\x1b[0m');
    term.write(replay);
  }
  setStatus('ok', replay ? '已续接' : '已连接');
  $('btn-reconnect').hidden = true;
  $('btn-close').hidden = false;
  loadSessions().catch(() => {});
  if (state.current) {
    $('m-ip').textContent = state.current.host;
    $('m-host').textContent = state.current.name || state.current.host;
    $('m-port').textContent = String(state.current.port);
    $('m-user').textContent = state.current.username;
  }
  if (d.hostKey?.fingerprint) $('m-fp').textContent = d.hostKey.fingerprint;
  // 隧道标签优先保留（tunnels 帧先于 ready 到达）
  if (!/^隧道 /.test($('m-arch').textContent)) $('m-arch').textContent = '已连接';
  doFit();
  send('resize', { sessionId: state.sessionId, cols: term.cols, rows: term.rows });
  // 文件面板依附于会话（复用同一条 SSH 连接）。首次连上自动展开一次，
  // 否则 220px 的面板只有三行，用户根本注意不到这个功能存在。
  window.FilesPanel?.setSession(d.sessionId);
  window.TunnelsPanel?.setSession(d.sessionId);
  if (!filesAutoOpened) {
    filesAutoOpened = true;
    window.FilesPanel?.setExpanded(true);
  }
  term.focus();
}

function onError(d) {
  if (d.code === 'SSH_HOSTKEY_UNKNOWN' || d.code === 'SSH_HOSTKEY_CHANGED') return; // 由 hostKeyVerify 处理
  const map = {
    SSH_AUTH_FAILED: '认证失败，请检查用户名或密码',
    SSH_NO_CREDENTIAL: '该主机没有可用凭据',
    SSH_CONNECT_FAILED: '无法连接到目标主机',
    EGRESS_DENIED: '目标地址不在允许的出站网段内',
    HOST_NOT_FOUND: '主机不存在',
    TOO_MANY_SESSIONS: '会话数已达上限，请先结束不用的会话',
    SESSION_NOT_FOUND: '会话已结束或已被回收',
  };
  const msg = map[d.code] || d.message || d.code;
  setStatus('fail', msg);
  term.writeln(`\r\n\x1b[31m[错误] ${msg}\x1b[0m`);
  if (d.code === 'SESSION_NOT_FOUND' || d.code === 'TOO_MANY_SESSIONS') loadSessions().catch(() => {});
}

/* ── 主机密钥确认 ─────────────────────────── */
function showHostKey(d) {
  state.pendingHostId = d.hostId;
  $('hk-title').textContent = d.changed ? '主机密钥已变更' : '首次连接，请确认主机密钥';
  $('hk-sub').textContent = d.changed
    ? '这台服务器出示的密钥与上次记录的不同。'
    : '这是第一次连接该服务器，请核对指纹后再继续。';
  $('hk-fp').textContent = d.fingerprint || '—';
  $('hk-prev-wrap').hidden = !d.changed;
  $('hk-prev').textContent = d.previous || '—';
  $('hk-warn').hidden = !d.changed;
  $('hostkey-modal').hidden = false;
  setStatus('pending', '等待确认主机密钥');
}

$('hk-cancel').onclick = () => {
  $('hostkey-modal').hidden = true;
  state.pendingHostId = null;
  setStatus('fail', '已取消：主机密钥未确认');
};

$('hk-trust').onclick = () => {
  $('hostkey-modal').hidden = true;
  const hostId = state.pendingHostId;
  state.pendingHostId = null;
  if (hostId) openHost(hostId, true);
};

/* ── 主机列表 ─────────────────────────────── */
async function loadHosts() {
  const r = await fetch(`${BASE}api/hosts`);
  const { hosts } = await r.json();
  state.hosts = hosts;
  renderHosts();
}

function renderHosts() {
  const box = $('host-list');
  box.innerHTML = '';
  if (state.hosts.length === 0) {
    box.innerHTML = '<p class="placeholder">还没有主机，点下方「＋ 添加主机」新建一台。</p>';
    return;
  }
  for (const h of state.hosts) {
    const el = document.createElement('div');
    el.className = 'host-item' + (state.current?.id === h.id ? ' is-active' : '');
    el.dataset.id = h.id;
    el.innerHTML = `
      <span class="dot"></span>
      <span class="host-main">
        <span class="host-name"></span>
        <span class="host-addr"></span>
      </span>
      <button class="host-edit" type="button" title="编辑连接">✎</button>`;
    el.querySelector('.host-name').textContent = h.name || `${h.username}@${h.host}`;
    // IPv6 字面量含冒号，必须加方括号，否则和 :port 糊在一起无法区分
    const addr = h.host.includes(':') ? `[${h.host}]` : h.host;
    el.querySelector('.host-addr').textContent = `${h.username}@${addr}:${h.port}`;
    if (h.auth === 'key') el.querySelector('.host-addr').textContent += '  · 私钥';
    el.onclick = () => openHost(h.id, false);
    el.querySelector('.host-edit').onclick = (e) => {
      e.stopPropagation();
      openEditor(h.id);
    };
    box.appendChild(el);
  }
}

function markHost(id, kind) {
  // 限定在主机列表内：会话列表也用 .host-item 复用样式，不能互相清高亮
  const el = document.querySelector(`#host-list .host-item[data-id="${id}"]`);
  if (!el) return;
  document.querySelectorAll('#host-list .host-item').forEach((n) => n.classList.remove('is-active'));
  el.classList.add('is-active');
  const dot = el.querySelector('.dot');
  dot.className = 'dot' + (kind ? ' ' + kind : '');
}

/* ── 会话列表 + 续接（M2-05） ──────────────── */
// 会话跑在 NAS 上，浏览器只是个视图。关掉页面不用断开，
// 只要还在这里列着，点一下就能回到原来的终端现场。

function fmtDur(sec) {
  const s = Math.max(0, Math.floor(sec));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.round(s / 60)} 分钟`;
  return `${(s / 3600).toFixed(1)} 小时`;
}

function sessionStatus(s) {
  if (s.attached) {
    const age = (Date.now() - Date.parse(s.createdAt)) / 1000;
    return `已连接 · 运行 ${fmtDur(Number.isFinite(age) ? age : 0)}`;
  }
  const left = s.expiresInSec ?? 0;
  return left > 0
    ? `已断开 ${fmtDur(s.idleSec)} · 还可续接 ${fmtDur(left)}`
    : '已断开 · 即将回收';
}

async function loadSessions() {
  const r = await fetch(`${BASE}api/sessions`);
  if (!r.ok) throw new Error(`会话列表 ${r.status}`);
  const { sessions } = await r.json();
  state.sessions = sessions || [];
  renderSessions();
}

function renderSessions() {
  const box = $('session-list');
  box.innerHTML = '';
  if (state.sessions.length === 0) {
    const p = document.createElement('p');
    p.className = 'placeholder';
    p.textContent = '没有运行中的会话。连接一台主机会话会出现在这里，关掉页面后仍可从这里续接。';
    box.appendChild(p);
    return;
  }
  for (const s of state.sessions) {
    const el = document.createElement('div');
    el.className = 'host-item' + (state.sessionId === s.id ? ' is-active' : '');
    el.dataset.id = s.id;
    el.title = `${s.id}\n${s.via ? '经由 ' + s.via : '直连'}`;
    el.innerHTML = `
      <span class="dot ${s.attached ? 'ok' : 'pending'}"></span>
      <span class="host-main">
        <span class="host-name"></span>
        <span class="host-addr"></span>
        <span class="sess-status"></span>
      </span>
      <button class="host-edit sess-kill" type="button" title="结束这个会话">✕</button>`;

    const name = el.querySelector('.host-name');
    name.textContent = s.hostName;
    const badge = document.createElement('span');
    const mine = state.sessionId === s.id;
    badge.className = 'sess-badge' + (s.attached ? ' live' : '');
    badge.textContent = mine ? '当前' : s.attached ? '在线' : '可续接';
    name.appendChild(badge);

    // IPv6 字面量含冒号，必须加方括号
    const addr = s.host && s.host.includes(':') ? `[${s.host}]` : s.host || '';
    el.querySelector('.host-addr').textContent = `${s.username || ''}@${addr}:${s.port || 22}`;
    // 状态单独一行：并进地址行的话，窄侧栏下「还可续接 xx 分钟」会被省略号吃掉
    el.querySelector('.sess-status').textContent = sessionStatus(s);

    el.onclick = () => attachSession(s.id);
    el.querySelector('.sess-kill').onclick = async (e) => {
      e.stopPropagation();
      await endSession(s.id);
    };
    box.appendChild(el);
  }
}

/** 把主机信息铺到监控条与按键配置上（新建连接与续接共用） */
function useHost(h) {
  state.current = h || null;
  state.termOpts = { backspace: h?.backspace || '', del: h?.delete || '' };
  $('m-ip').textContent = h?.host || '—';
  $('m-host').textContent = h ? h.name || h.host : '—';
  $('m-port').textContent = h ? String(h.port || 22) : '—';
  $('m-user').textContent = h?.username || '—';
}

function attachSession(id) {
  const meta = state.sessions.find((s) => s.id === id);
  if (!meta) return;
  const host = state.hosts.find((h) => h.id === meta.hostId) || {
    id: meta.hostId,
    name: meta.hostName,
    host: meta.host,
    port: meta.port,
    username: meta.username,
  };
  useHost(host);
  if (state.hosts.some((h) => h.id === meta.hostId)) markHost(meta.hostId, 'pending');
  setStatus('pending', '正在续接会话…');
  resetMonitor();
  $('m-arch').textContent = '—';
  term.reset();
  doFit();

  if (state.authed && state.ws?.readyState === WebSocket.OPEN) {
    send('attach', { sessionId: id, cols: term.cols, rows: term.rows });
    return;
  }
  // 还没连上：先记下目标，等 ready 之后再发 attach
  state.pendingAttach = id;
  if (state.ws?.readyState === WebSocket.OPEN) send('auth', {});
  else if (!state.ws || state.ws.readyState === WebSocket.CLOSED || state.ws.readyState === WebSocket.CLOSING) connect();
  // CONNECTING：onopen 会发 auth，ready 时消费 pendingAttach
}

async function endSession(id) {
  try {
    await fetch(`${BASE}api/sessions/${id}`, { method: 'DELETE' });
  } catch { /* 网络问题就等下次刷新 */ }
  if (state.sessionId === id) {
    state.sessionId = null;
    $('btn-close').hidden = true;
    $('btn-reconnect').hidden = false;
    setStatus('', '会话已结束');
    resetMonitor();
  }
  await loadSessions().catch(() => {});
}

function startSessTimer() {
  stopSessTimer();
  // 只用来更新「还可续接 xx 分钟」，不需要很实时
  state.sessTimer = setInterval(() => loadSessions().catch(() => {}), 15000);
}

function stopSessTimer() {
  if (state.sessTimer) clearInterval(state.sessTimer);
  state.sessTimer = null;
}

/* ── 页签切换 ─────────────────────────────── */
function setTab(name) {
  state.tab = name;
  document.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.tab === name);
  });
  const isHosts = name === 'hosts';
  $('host-list').classList.toggle('hidden', !isHosts);
  $('session-list').classList.toggle('hidden', isHosts);
  // 会话页签下「添加主机」没有意义，收起避免误点
  $('btn-add-host').hidden = !isHosts;
  if (isHosts) stopSessTimer();
  else {
    loadSessions().catch(() => {});
    startSessTimer();
  }
}

function openHost(hostId, trust) {
  const host = state.hosts.find((h) => h.id === hostId) || null;
  useHost(host);
  markHost(hostId, 'pending');
  setStatus('pending', '正在连接…');
  resetMonitor();
  $('m-arch').textContent = '—';
  $('m-arch').title = '';
  term.reset();
  doFit();
  send('open', { hostId, cols: term.cols, rows: term.rows, trust: trust === true });
}

/* ── 连接编辑器（多 Tab，对齐 Finallyshell） ───────────── */
const hostModal = $('host-modal');
const hostErr = $('host-err');
const tunnelModal = $('tunnel-modal');
const tunnelErr = $('tunnel-err');

const F = (n) => hostModal.querySelector(`[name="${n}"]`);
const T = (n) => tunnelModal.querySelector(`[name="${n}"]`);

let editingId = null;
let draftTunnels = [];
let selectedTunnel = -1;
let tunnelEditIndex = -1;

const PROXY_HINTS = {
  '': '直接连接主机。',
  socks5: '由代理解析主机名，所以可以填只有代理所在网络才认识的名字。',
  http: '使用 HTTP CONNECT，代理需要允许连接主机的 SSH 端口。',
  jump: '先登录另一个已保存的连接，再从那里连接这台主机，相当于 ssh -J。',
};

function setPage(name) {
  hostModal.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.page === name);
  });
  hostModal.querySelectorAll('.page').forEach((p) => {
    p.classList.toggle('is-active', p.dataset.page === name);
  });
}

hostModal.querySelectorAll('.nav-item').forEach((btn) => {
  btn.onclick = () => setPage(btn.dataset.page);
});

function syncAuth() {
  const kind = F('auth').value;
  hostModal.querySelectorAll('[data-auth]').forEach((el) => {
    el.hidden = el.dataset.auth !== kind;
  });
}

function syncProxy() {
  const kind = F('proxyKind').value;
  $('proxy-hint').textContent = PROXY_HINTS[kind] || PROXY_HINTS[''];
  hostModal.querySelectorAll('[data-proxy]').forEach((el) => {
    el.hidden = !el.dataset.proxy.split(' ').includes(kind);
  });
  if (kind === 'socks5' && !F('proxyPort').value) F('proxyPort').value = '1080';
  if (kind === 'http' && !F('proxyPort').value) F('proxyPort').value = '8080';
}

F('auth').onchange = syncAuth;
F('proxyKind').onchange = syncProxy;

/* ── 隧道列表 ── */
const TUNNEL_KIND_LABEL = { local: '本地 (-L)', remote: '远程 (-R)', dynamic: '动态 (-D)' };

function tunnelListenText(t) {
  return `${t.listenHost || '127.0.0.1'}:${t.listenPort}`;
}

function tunnelTargetText(t) {
  return t.kind === 'dynamic' ? 'SOCKS5' : `${t.targetHost}:${t.targetPort}`;
}

function renderTunnels() {
  const box = $('tunnel-rows');
  box.innerHTML = '';
  $('tunnel-empty').hidden = draftTunnels.length > 0;
  draftTunnels.forEach((t, i) => {
    const row = document.createElement('div');
    row.className = 'tunnel-row' + (i === selectedTunnel ? ' is-active' : '');
    row.innerHTML = `
      <span>${TUNNEL_KIND_LABEL[t.kind] || t.kind}</span>
      <span class="mono small"></span>
      <span class="mono small"></span>
      <span class="t-on">${t.disabled ? '—' : '✓'}</span>`;
    row.children[1].textContent = tunnelListenText(t);
    row.children[2].textContent = tunnelTargetText(t);
    row.onclick = () => {
      selectedTunnel = i;
      renderTunnels();
      $('tunnel-edit').disabled = false;
      $('tunnel-remove').disabled = false;
    };
    box.appendChild(row);
  });
  if (selectedTunnel < 0) {
    $('tunnel-edit').disabled = true;
    $('tunnel-remove').disabled = true;
  }
}

function openTunnelEditor(index) {
  tunnelEditIndex = index;
  tunnelErr.hidden = true;
  const t = index >= 0 ? draftTunnels[index] : {
    kind: 'local', listenHost: '', listenPort: '', targetHost: '', targetPort: '', disabled: false,
  };
  $('tunnel-title').textContent = index >= 0 ? '编辑隧道' : '新建隧道';
  T('tunnelKind').value = t.kind || 'local';
  T('listenHost').value = t.listenHost || '';
  T('listenPort').value = t.listenPort || '';
  T('targetHost').value = t.targetHost || '';
  T('targetPort').value = t.targetPort || '';
  T('tunnelEnabled').checked = !t.disabled;
  syncTunnelKind();
  tunnelModal.hidden = false;
  setTimeout(() => T('listenPort').focus(), 30);
}

function syncTunnelKind() {
  const kind = T('tunnelKind').value;
  tunnelModal.querySelector('[data-tunnel-target]').hidden = kind === 'dynamic';
  $('tunnel-hint').textContent = kind === 'remote'
    ? '服务器上的程序连接服务器上的监听端口，由本机连接目标。'
    : kind === 'dynamic'
      ? '本机的程序把这个端口当作 SOCKS5 代理，由服务器连接它们要访问的地址。'
      : '本机的程序连接监听端口，由服务器连接目标。';
}

T('tunnelKind').onchange = syncTunnelKind;

function closeTunnelEditor() {
  tunnelModal.hidden = true;
}

$('tunnel-add').onclick = () => openTunnelEditor(-1);
$('tunnel-edit').onclick = () => { if (selectedTunnel >= 0) openTunnelEditor(selectedTunnel); };
$('tunnel-remove').onclick = () => {
  if (selectedTunnel < 0) return;
  draftTunnels.splice(selectedTunnel, 1);
  selectedTunnel = -1;
  renderTunnels();
};
$('tunnel-cancel').onclick = closeTunnelEditor;

$('tunnel-save').onclick = () => {
  const kind = T('tunnelKind').value;
  const listenPort = Number(T('listenPort').value);
  const t = {
    kind,
    listenHost: T('listenHost').value.trim(),
    listenPort,
    disabled: !T('tunnelEnabled').checked,
  };
  if (!(listenPort >= 1 && listenPort <= 65535)) {
    tunnelErr.textContent = '端口应为 1 到 65535';
    tunnelErr.hidden = false;
    return;
  }
  if (kind !== 'dynamic') {
    t.targetHost = T('targetHost').value.trim();
    t.targetPort = Number(T('targetPort').value);
    if (!t.targetHost) {
      tunnelErr.textContent = '请填写目标主机';
      tunnelErr.hidden = false;
      return;
    }
    if (!(t.targetPort >= 1 && t.targetPort <= 65535)) {
      tunnelErr.textContent = '端口应为 1 到 65535';
      tunnelErr.hidden = false;
      return;
    }
  }
  // 同一监听地址+端口不允许重复
  const key = `${t.listenHost || '127.0.0.1'}:${t.listenPort}`;
  const dup = draftTunnels.some((x, i) => i !== tunnelEditIndex && `${x.listenHost || '127.0.0.1'}:${x.listenPort}` === key);
  if (dup) {
    tunnelErr.textContent = '已有另一条隧道监听这个端口';
    tunnelErr.hidden = false;
    return;
  }

  if (tunnelEditIndex >= 0) draftTunnels[tunnelEditIndex] = t;
  else draftTunnels.push(t);
  closeTunnelEditor();
  renderTunnels();
};

/* ── 打开 / 关闭编辑器 ── */
function fillForm(h) {
  F('name').value = h?.name || '';
  F('host').value = h?.host || '';
  F('port').value = h?.port ?? 22;
  F('notes').value = h?.notes || '';
  F('auth').value = h?.auth || 'password';
  F('username').value = h?.username || '';
  F('password').value = '';
  F('privateKey').value = '';
  F('passphrase').value = '';
  F('rememberPassword').checked = !(h?.noRememberPassword);
  F('monitor').checked = !(h?.noMonitor);

  F('termType').value = h?.termType || '';
  F('encoding').value = h?.encoding || '';
  F('backspace').value = h?.backspace || '';
  F('delete').value = h?.delete || '';

  const p = h?.proxy || null;
  F('proxyKind').value = p?.kind || '';
  F('proxyAddr').value = p?.addr || '';
  F('proxyPort').value = p?.port || '';
  F('proxyUser').value = p?.user || '';
  F('proxyPassword').value = '';
  F('jumpHostId').value = p?.jumpHostId || '';

  draftTunnels = JSON.parse(JSON.stringify(h?.tunnels || []));
  selectedTunnel = -1;

  syncAuth();
  syncProxy();
  renderTunnels();
  setPage('ssh');
}

function fillJumpHosts() {
  const sel = F('jumpHostId');
  const keep = sel.value;
  sel.innerHTML = '<option value="">（请选择）</option>';
  for (const h of state.hosts) {
    if (h.id === editingId) continue;
    const o = document.createElement('option');
    o.value = h.id;
    o.textContent = h.name || `${h.username}@${h.host}`;
    sel.appendChild(o);
  }
  if (keep) sel.value = keep;
}

function openEditor(hostId = null) {
  editingId = hostId;
  const h = hostId ? state.hosts.find((x) => x.id === hostId) : null;
  $('host-modal-title').textContent = hostId ? '编辑连接' : '新建连接';
  $('host-save').textContent = '确定';
  $('host-delete').hidden = !hostId;
  hostErr.hidden = true;
  hostErr.textContent = '';
  fillForm(h);
  fillJumpHosts();
  hostModal.hidden = false;
  setTimeout(() => F('host').focus(), 40);
}

function closeEditor() {
  hostModal.hidden = true;
  closeTunnelEditor();
}

/* ── 通用确认框 ───────────────────────────── */
let confirmResolve = null;

function confirmDialog(title, body, okText = '确定') {
  $('confirm-title').textContent = title;
  $('confirm-body').textContent = body;
  $('confirm-ok').textContent = okText;
  $('confirm-modal').hidden = false;
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}

function settleConfirm(ok) {
  $('confirm-modal').hidden = true;
  const r = confirmResolve;
  confirmResolve = null;
  if (r) r(ok);
}

$('confirm-ok').onclick = () => settleConfirm(true);
$('confirm-cancel').onclick = () => settleConfirm(false);
$('confirm-modal').onclick = (e) => {
  if (e.target === $('confirm-modal')) settleConfirm(false);
};

$('host-delete').onclick = async () => {
  const h = state.hosts.find((x) => x.id === editingId);
  if (!h) return;
  const name = h.name || `${h.username}@${h.host}`;
  const ok = await confirmDialog(
    `删除“${name}”？`,
    '这台主机的连接设置和保存的密码或私钥会一并删除，无法恢复。已记录的主机密钥按地址保留，重新添加同一台主机时不会再次询问。',
    '删除',
  );
  if (!ok) return;

  const btn = $('host-delete');
  btn.disabled = true;
  try {
    const r = await fetch(`${BASE}api/hosts/${editingId}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(`删除失败（HTTP ${r.status}）`);
    closeEditor();
    await loadHosts();
    setStatus('', '已删除连接');
  } catch (err) {
    hostErr.textContent = err.message || String(err);
    hostErr.hidden = false;
  } finally {
    btn.disabled = false;
  }
};

$('btn-add-host').onclick = () => openEditor(null);
$('host-cancel').onclick = closeEditor;
$('host-close').onclick = closeEditor;

hostModal.onclick = (e) => {
  if (e.target === hostModal) closeEditor();
};
tunnelModal.onclick = (e) => {
  if (e.target === tunnelModal) closeTunnelEditor();
};

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('confirm-modal').hidden) return settleConfirm(false);
  if (!tunnelModal.hidden) return closeTunnelEditor();
  if (!hostModal.hidden) closeEditor();
});

/* ── 收集并提交 ── */
function collectForm() {
  const kind = F('proxyKind').value;
  const proxy = kind
    ? kind === 'jump'
      ? { kind, jumpHostId: F('jumpHostId').value }
      : {
        kind,
        addr: F('proxyAddr').value.trim(),
        port: Number(F('proxyPort').value) || (kind === 'http' ? 8080 : 1080),
        user: F('proxyUser').value.trim(),
        password: F('proxyPassword').value,
      }
    : null;

  return {
    name: F('name').value.trim(),
    host: F('host').value.trim(),
    port: Number(F('port').value) || 22,
    username: F('username').value.trim(),
    notes: F('notes').value.trim(),
    auth: F('auth').value,
    password: F('password').value,
    privateKey: F('privateKey').value,
    passphrase: F('passphrase').value,
    noRememberPassword: !F('rememberPassword').checked,
    noMonitor: !F('monitor').checked,
    termType: F('termType').value.trim(),
    encoding: F('encoding').value,
    backspace: F('backspace').value,
    delete: F('delete').value,
    proxy,
    tunnels: draftTunnels,
  };
}

$('host-save').onclick = async () => {
  const body = collectForm();
  const btn = $('host-save');

  // 前端先做一遍校验，给出与 Finallyshell 一致的文案
  const fail = (msg) => {
    hostErr.textContent = msg;
    hostErr.hidden = false;
  };
  if (!body.host) return fail('请填写主机');
  if (!body.username) return fail('请填写用户名');
  if (!(body.port >= 1 && body.port <= 65535)) return fail('端口应为 1 到 65535');
  if (body.auth === 'key' && !body.privateKey && !(editingId && state.hosts.find((h) => h.id === editingId)?.hasKey)) {
    return fail('请选择私钥文件');
  }
  if (body.termType && !/^[A-Za-z0-9._+-]+$/.test(body.termType)) return fail('只能包含字母、数字和 - . + _');
  if (body.proxy?.kind === 'jump' && !body.proxy.jumpHostId) return fail('请选择跳板机');

  btn.disabled = true;
  btn.textContent = '保存中…';
  hostErr.hidden = true;

  try {
    const url = editingId ? `${BASE}api/hosts/${editingId}` : `${BASE}api/hosts`;
    const r = await fetch(url, {
      method: editingId ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(err.message || `保存失败（HTTP ${r.status}）`);
    }
    const saved = await r.json().catch(() => null);
    const id = saved?.host?.id || editingId;
    closeEditor();
    await loadHosts();
    // 新建后直接连接；编辑后不打断现有会话
    if (!editingId && id) openHost(id, false);
  } catch (err) {
    hostErr.textContent = err.message || String(err);
    hostErr.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = '确定';
  }
};

$('btn-refresh').onclick = () => {
  if (state.tab === 'sessions') loadSessions().catch(() => {});
  else loadHosts().catch(() => {});
};

$('btn-close').onclick = () => {
  if (state.sessionId) send('close', { sessionId: state.sessionId });
};

$('btn-reconnect').onclick = () => {
  if (state.current) openHost(state.current.id, true);
};

/* ── 页签（会话 / 主机） ──────────────────── */
document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.onclick = () => setTab(btn.dataset.tab);
});

/* ── 启动 ─────────────────────────────────── */
setStatus('', '未连接');
doFit();
connect();
loadHosts().catch((e) => {
  setStatus('fail', '无法加载主机列表');
  console.error(e);
});
// 预热会话列表：刷新页面后如果 NAS 上还有会话，切页签就能立刻看到可续接
loadSessions().catch(() => {});
