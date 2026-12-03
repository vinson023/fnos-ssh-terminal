/* 隧道运行态页签（M3-04）。
 *
 * 这一页回答三个问题，缺一个用户就得回终端里猜：
 *   ① 这个会话到底开了哪些隧道？（包括配了但没启用的，能就地打开）
 *   ② 现在有没有人用、跑了多少流量？（连接数 + 上下行，每秒同步）
 *   ③ 为什么没起来？（端口被占用这类错误写在这一行里，不是滚过去的黄字）
 *
 * 数据源是后端 /api/tunnels，全部以 sessionId 为入口——隧道是会话的附属品，
 * 会话没了这一页就该空。页面只在**可见时**轮询，切走就停。
 */
'use strict';

window.TunnelsPanel = (() => {
  const el = (id) => document.getElementById(id);
  const POLL_MS = 1000;

  let sessionId = null;
  let visible = false;
  let timer = 0;
  let busy = false;
  let loading = false;
  let syncError = '';
  let refreshQueued = 0;
  let lastList = [];

  const rates = new Map(); // id -> {up, down, at, status, upRate, downRate}
  const rows = new Map();  // id -> {el, refs, status}

  /* ── 格式化 ─────────────────────────────── */

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
    if (v < 1024 ** 4) return `${(v / 1024 ** 3).toFixed(2)} GB`;
    return `${(v / 1024 ** 4).toFixed(2)} TB`;
  }

  function fmtRate(bps) {
    if (!bps || bps < 1) return '';
    return `${fmtBytes(bps)}/s`;
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (sec < 60) return `${sec} 秒`;
    if (sec < 3600) return `${Math.floor(sec / 60)} 分`;
    if (sec < 86400) return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
    return `${Math.floor(sec / 86400)} 天`;
  }

  const STATUS_TEXT = {
    running: '运行中',
    starting: '启动中',
    error: '失败',
    stopped: '已停止',
    disabled: '未启用',
  };

  /* ── 采样与速率 ───────────────────────────
   * 后端给的是累计字节。速率只能靠两次采样的差算，所以必须记住上一拍的
   * 数值与时间；跨状态（比如刚重启）不能拿旧基数去减，否则会算出天文数字。
   */
  function sample(list) {
    const now = Date.now();
    const out = list.map((t) => {
      const prev = rates.get(t.id);
      let upRate = 0;
      let downRate = 0;
      if (prev && prev.status === 'running' && t.status === 'running') {
        const dt = Math.max(0.25, (now - prev.at) / 1000);
        const du = t.up - prev.up;
        const dd = t.down - prev.down;
        if (du >= 0) upRate = du / dt;
        if (dd >= 0) downRate = dd / dt;
      }
      rates.set(t.id, { up: t.up, down: t.down, at: now, status: t.status, upRate, downRate });
      return { ...t, upRate, downRate };
    });
    for (const id of [...rates.keys()]) {
      if (!list.some((t) => t.id === id)) rates.delete(id);
    }
    return out;
  }

  /* ── 行 ─────────────────────────────────── */

  function makeRow(t) {
    const root = document.createElement('div');
    root.className = 'tn-row';
    root.dataset.id = t.id;

    const kind = document.createElement('span');
    kind.className = 'tn-kind';
    kind.textContent = t.kind === 'local' ? 'L' : t.kind === 'remote' ? 'R' : 'D';
    kind.title = t.kindText || '';

    const listen = document.createElement('span');
    listen.className = 'tn-listen mono';
    const target = document.createElement('span');
    target.className = 'tn-target mono';

    const conns = document.createElement('span');
    conns.className = 'tn-num';
    const up = document.createElement('span');
    up.className = 'tn-num';
    const down = document.createElement('span');
    down.className = 'tn-num';

    const state = document.createElement('div');
    state.className = 'tn-state';
    const dot = document.createElement('span');
    dot.className = 'tn-dot';
    const text = document.createElement('span');
    text.className = 'tn-text';
    const act = document.createElement('span');
    act.className = 'tn-act';
    state.append(dot, text, act);

    // 错误行横跨整行：它是"这一条为什么不行"的解释，不该挤在某一格里
    const note = document.createElement('div');
    note.className = 'tn-note';
    note.hidden = true;

    root.append(kind, listen, target, conns, up, down, state, note);

    act.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      ev.stopPropagation();
      runAction(root.dataset.id, btn.dataset.act);
    });

    return {
      el: root,
      status: '',
      refs: { kind, listen, target, conns, up, down, state, dot, text, act, note },
    };
  }

  function actionsFor(t) {
    const out = [];
    if (t.status === 'running' || t.status === 'starting') out.push(['stop', '停止']);
    else out.push(['start', '启动']);
    if (t.status === 'running') out.push(['restart', '重启']);
    // 临时的可以随时移除：后端会先停再删，不必让用户先点一次停止
    if (t.origin === 'adhoc') out.push(['remove', '移除']);
    out.push(['copy', '复制命令']);
    return out;
  }

  /** 生成等价的 ssh 命令行：用户在别的机器上照着敲也能复现 */
  function sshCommand(t) {
    const s = t.spec || {};
    const h = (typeof state !== 'undefined' && state.current) ? state.current : null;
    const where = h ? `${h.username || 'user'}@${h.host || 'server'}` : 'user@server';
    const port = h && h.port && h.port !== 22 ? ` -p ${h.port}` : '';
    if (t.kind === 'dynamic') return `ssh${port} -D ${s.listenPort || ''} ${where}`;
    if (t.kind === 'remote') return `ssh${port} -R ${s.listenPort || ''}:${s.targetHost || ''}:${s.targetPort || ''} ${where}`;
    return `ssh${port} -L ${s.listenPort || ''}:${s.targetHost || ''}:${s.targetPort || ''} ${where}`;
  }

  function updateRow(row, t) {
    const r = row.refs;
    const running = t.status === 'running';
    row.el.className = `tn-row is-${t.status}`;
    row.el.dataset.id = t.id;

    r.kind.textContent = t.kind === 'local' ? 'L' : t.kind === 'remote' ? 'R' : 'D';
    r.kind.className = `tn-kind is-${t.kind}`;
    r.kind.title = `${t.kindText || ''}${t.origin === 'adhoc' ? '（临时）' : ''}`;

    r.listen.textContent = t.listen || '—';
    r.listen.title = `${t.where === '服务器' ? '服务器上的监听地址' : '本机监听地址'}：${t.listen || ''}`;

    r.target.textContent = t.target || '—';
    r.target.title = t.kind === 'dynamic' ? 'SOCKS5 代理，目标由客户端指定' : `转发到 ${t.target || ''}`;

    r.conns.textContent = String(t.conns ?? 0);
    r.conns.title = `当前连接 ${t.conns ?? 0} 个，累计 ${t.totalConns ?? 0} 次`;

    r.up.replaceChildren();
    r.up.title = '';
    r.down.replaceChildren();
    r.down.title = '';

    if (t.status === 'disabled' || t.status === 'stopped') {
      r.up.textContent = '—';
      r.down.textContent = '—';
    } else {
      const b1 = document.createElement('b');
      b1.textContent = fmtBytes(t.up);
      const b2 = document.createElement('b');
      b2.textContent = fmtBytes(t.down);
      r.up.appendChild(b1);
      r.down.appendChild(b2);
      if (t.upRate > 1) {
        const i = document.createElement('i');
        i.textContent = fmtRate(t.upRate);
        r.up.appendChild(i);
      }
      if (t.downRate > 1) {
        const i = document.createElement('i');
        i.textContent = fmtRate(t.downRate);
        r.down.appendChild(i);
      }
      r.up.title = `本次运行上行 ${fmtBytes(t.up)}`;
      r.down.title = `本次运行下行 ${fmtBytes(t.down)}`;
    }

    let text = STATUS_TEXT[t.status] || t.status;
    if (running && t.uptimeMs) text += ` · ${fmtDur(t.uptimeMs)}`;
    r.text.textContent = text;
    r.text.title = running ? `启动于 ${new Date(t.startedAt).toLocaleString()}` : '';

    if (row.status !== t.status) {
      row.status = t.status;
      r.act.replaceChildren(...actionsFor(t).map(([action, label]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tn-btn';
        b.dataset.act = action;
        b.textContent = label;
        return b;
      }));
    }

    const err = t.error;
    const soft = !err && t.lastError && running;
    if (err) {
      r.note.hidden = false;
      r.note.className = 'tn-note is-err';
      r.note.textContent = `无法监听：${err.message}`;
    } else if (soft) {
      r.note.hidden = false;
      r.note.className = 'tn-note is-warn';
      r.note.textContent = `最近一次连接失败：${t.lastError.message}（隧道本身仍在监听）`;
    } else {
      r.note.hidden = true;
    }
  }

  /* ── 列表 / 汇总 ────────────────────────── */

  function render(list) {
    const host = el('tn-list');
    if (!host) return;
    lastList = list;
    const nodes = [];
    const alive = new Set();

    for (const t of list) {
      alive.add(t.id);
      let row = rows.get(t.id);
      if (!row) {
        row = makeRow(t);
        rows.set(t.id, row);
      }
      updateRow(row, t);
      nodes.push(row.el);
    }
    for (const id of [...rows.keys()]) {
      if (!alive.has(id)) {
        rows.get(id).el.remove();
        rows.delete(id);
      }
    }
    host.replaceChildren(...nodes);

    const empty = el('tn-empty');
    if (empty) empty.hidden = nodes.length > 0 && !syncError;

    const running = list.filter((t) => t.status === 'running');
    const failed = list.filter((t) => t.status === 'error');
    const conns = running.reduce((n, t) => n + (t.conns || 0), 0);
    const upTotal = running.reduce((n, t) => n + (t.upRate || 0), 0);
    const downTotal = running.reduce((n, t) => n + (t.downRate || 0), 0);

    const stat = el('tn-stat');
    if (stat) {
      if (syncError) {
        stat.textContent = `同步失败：${syncError}`;
        stat.className = 'tn-stat is-err';
      } else {
        const bits = [`${running.length} 条运行`];
        if (conns) bits.push(`${conns} 个连接`);
        if (upTotal > 1 || downTotal > 1) bits.push(`↑${fmtRate(upTotal) || '0'} ↓${fmtRate(downTotal) || '0'}`);
        if (failed.length) bits.push(`${failed.length} 条失败`);
        const idle = list.filter((t) => t.status === 'disabled' || t.status === 'stopped').length;
        if (idle) bits.push(`${idle} 条未启用`);
        stat.textContent = bits.join(' · ');
        stat.className = 'tn-stat' + (failed.length ? ' is-err' : '');
      }
    }

    const badge = el('tunnel-badge');
    if (badge) {
      const n = failed.length || running.length;
      badge.textContent = String(n);
      badge.hidden = n === 0;
      badge.classList.toggle('is-err', failed.length > 0);
      badge.title = failed.length ? `${failed.length} 条隧道启动失败` : `${running.length} 条隧道运行中`;
    }
  }

  /* ── 请求 ───────────────────────────────── */

  function apiUrl(path) {
    const base = typeof BASE === 'string' ? BASE : '/';
    return `${base}api/tunnels${path}`;
  }

  async function call(method, path, body) {
    const r = await fetch(apiUrl(path), {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(j.message || `HTTP ${r.status}`);
      e.code = j.code || 'HTTP_ERROR';
      throw e;
    }
    return j;
  }

  async function refresh() {
    if (!sessionId || busy) return;
    if (loading) return;
    busy = true;
    loading = true;
    const sid = sessionId;
    try {
      const j = await call('GET', `?sessionId=${encodeURIComponent(sid)}`);
      if (sid !== sessionId) return; // 会话已经切走，这一拍的结果作废
      syncError = '';
      render(sample(j.tunnels || []));
    } catch (e) {
      if (sid !== sessionId) return;
      if (e.code === 'SESSION_NOT_FOUND') {
        onSessionGone();
        return;
      }
      syncError = e.message;
      render(sample([]));
    } finally {
      busy = false;
      loading = false;
    }
  }

  /** WS 推送与按钮操作之后的刷新，合并成一次，避免连开三个连接打三次接口 */
  function queueRefresh() {
    if (refreshQueued) return;
    refreshQueued = window.setTimeout(() => {
      refreshQueued = 0;
      refresh();
    }, 200);
  }

  async function runAction(id, action) {
    if (!sessionId) return;
    if (action === 'copy') {
      copyCommandOf(id);
      return;
    }
    try {
      if (action === 'remove') {
        await call('DELETE', `/${encodeURIComponent(id)}?sessionId=${encodeURIComponent(sessionId)}`);
      } else {
        await call('POST', `/${encodeURIComponent(id)}/${action}`, { sessionId });
      }
      await refresh();
    } catch (e) {
      syncError = e.message;
      render(sample([]));
    }
  }

  /* ── 复制等价命令 ───────────────────────── */

  function copyCommandOf(id) {
    const t = lastList.find((x) => x.id === id);
    if (!t) return;
    const cmd = sshCommand(t);
    const done = () => {
      const row = rows.get(id);
      const btn = row?.refs.act.querySelector('button[data-act="copy"]');
      if (!btn) return;
      const old = btn.textContent;
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = old; }, 1200);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(cmd).then(done, () => fallbackCopy(cmd, done));
    } else {
      fallbackCopy(cmd, done);
    }
  }

  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch { /* 用户自己选中也行 */ }
    ta.remove();
  }

  /* ── 新建临时隧道 ───────────────────────── */

  const Q = (id) => el(id);

  function openNew() {
    if (!sessionId) return;
    Q('tn-kind').value = 'local';
    Q('tn-listen-host').value = '';
    Q('tn-listen-port').value = '';
    Q('tn-target-host').value = '';
    Q('tn-target-port').value = '';
    Q('tn-err').hidden = true;
    Q('tn-err').textContent = '';
    syncKind();
    Q('tunnel-new-modal').hidden = false;
    Q('tn-listen-port').focus();
  }

  function closeNew() {
    Q('tunnel-new-modal').hidden = true;
  }

  function syncKind() {
    const kind = Q('tn-kind').value;
    Q('tn-target-wrap').hidden = kind === 'dynamic';
    Q('tn-hint').textContent = kind === 'remote'
      ? '在服务器上监听端口，连接进来后由本机（这个浏览器所在的 NAS）连目标。sshd 需允许 AllowTcpForwarding。'
      : kind === 'dynamic'
        ? '在本机开一个 SOCKS5 代理，目标由用代理的程序指定，适合给浏览器 / 命令行临时挂代理。'
        : '本机的程序连接监听端口，由服务器去连目标。';
  }

  async function saveNew() {
    const kind = Q('tn-kind').value;
    const port = (v) => Number(String(v || '').trim());
    const lp = port(Q('tn-listen-port').value);
    const err = Q('tn-err');
    const fail = (msg) => { err.textContent = msg; err.hidden = false; };

    if (!(lp >= 1 && lp <= 65535)) return fail('监听端口应为 1 到 65535');
    const tunnel = {
      kind,
      listenHost: Q('tn-listen-host').value.trim(),
      listenPort: lp,
    };
    if (kind !== 'dynamic') {
      const tp = port(Q('tn-target-port').value);
      const th = Q('tn-target-host').value.trim();
      if (!th) return fail('请填写目标主机');
      if (!(tp >= 1 && tp <= 65535)) return fail('目标端口应为 1 到 65535');
      tunnel.targetHost = th;
      tunnel.targetPort = tp;
    }

    Q('tn-save').disabled = true;
    try {
      const j = await call('POST', '', { sessionId, tunnel });
      closeNew();
      render(sample(j.tunnels || []));
      window.setTimeout(refresh, 400); // 等一拍，让"启动中"变成"运行中/失败"
    } catch (e) {
      fail(e.message);
    } finally {
      Q('tn-save').disabled = false;
    }
  }

  /* ── 生命周期 ───────────────────────────── */

  function startTimer() {
    stopTimer();
    timer = window.setInterval(refresh, POLL_MS);
  }

  function stopTimer() {
    if (timer) window.clearInterval(timer);
    timer = 0;
  }

  function setVisible(on) {
    visible = !!on;
    const live = el('tn-live');
    if (live) live.classList.toggle('is-on', visible && !!sessionId);
    if (visible) {
      refresh();
      startTimer();
    } else {
      stopTimer();
    }
  }

  function setSession(id) {
    if (sessionId && id !== sessionId) {
      rows.forEach((r) => r.el.remove());
      rows.clear();
      rates.clear();
      lastList = [];
      closeNew();
    }
    sessionId = id || null;
    syncError = '';
    const live = el('tn-live');
    if (live) live.classList.toggle('is-on', visible && !!sessionId);
    if (sessionId && visible) refresh();
  }

  function onSessionGone() {
    sessionId = null;
    stopTimer();
    rows.forEach((r) => r.el.remove());
    rows.clear();
    rates.clear();
    lastList = [];
    syncError = '';
    closeNew();
    render([]);
    const live = el('tn-live');
    if (live) live.classList.remove('is-on');
  }

  /** WS 推来的整表（启停 / 连接建立都会推）。不直接采样，交给下一拍统一算速率。 */
  function onPush(list) {
    if (!Array.isArray(list)) return;
    if (!visible) return;
    lastList = list;
    render(list.map((t) => ({
      ...t,
      upRate: rates.get(t.id)?.upRate || 0,
      downRate: rates.get(t.id)?.downRate || 0,
    })));
    queueRefresh();
  }

  /* ── 接线 ───────────────────────────────── */

  function bind() {
    el('tn-add').onclick = openNew;
    el('tn-refresh').onclick = () => refresh();
    el('tn-kind').onchange = syncKind;
    el('tn-cancel').onclick = closeNew;
    el('tn-save').onclick = saveNew;
    el('tunnel-new-modal').onclick = (e) => {
      if (e.target === el('tunnel-new-modal')) closeNew();
    };
    // 回车即提交：填完端口顺手回车是所有人的肌肉记忆
    for (const id of ['tn-listen-port', 'tn-target-port']) {
      el(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveNew();
        }
      });
    }
    // 页面切到后台就别轮询了，回来再补一拍
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopTimer();
      else if (visible && sessionId) {
        refresh();
        startTimer();
      }
    });
  }

  bind();
  render([]);

  return {
    setSession,
    setVisible,
    onSessionGone,
    onPush,
    refresh,
    /** 测试用：当前行数与快照 */
    get size() {
      return rows.size;
    },
  };
})();
