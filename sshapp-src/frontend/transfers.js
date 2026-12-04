/* 传输面板（M2-04）：队列的渲染层。
 *
 * 内核在 transfer-core.js（纯状态机），这里只负责：
 *   ① 「传输」页签：任务列表、进度、速度、取消/重试/移除、暂停排队、并发数
 *   ② 文件视图底部那条活动条：不切页签也能看见正在传什么
 *   ③ 已结束记录的持久化（localStorage）：刷新页面后历史还在
 *
 * 列表是**增量更新**的：每次进度都重建 DOM 的话，正好落在一次
 * mousedown / mouseup 之间的按钮会被换掉，点击直接丢失。所以行只建一次，
 * 之后只改文字和宽度。
 */
'use strict';

window.TransferQueue = (() => {
  const el = (id) => document.getElementById(id);
  const LS_HISTORY = 'sshapp.transfers.history.v1';
  const LS_CONC = 'sshapp.transfers.concurrency';
  const MAX_HISTORY = 50;

  function readConcurrency() {
    try {
      const v = Number(localStorage.getItem(LS_CONC));
      return v >= 1 && v <= 4 ? v : 2;
    } catch {
      return 2;
    }
  }

  function readHistory() {
    try {
      const raw = localStorage.getItem(LS_HISTORY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.slice(0, MAX_HISTORY) : [];
    } catch {
      return [];
    }
  }

  function writeHistory(list) {
    try {
      if (!list.length) localStorage.removeItem(LS_HISTORY);
      else localStorage.setItem(LS_HISTORY, JSON.stringify(list.slice(0, MAX_HISTORY)));
    } catch {
      // 私密模式 / 配额满：历史记不住不影响传输本身
    }
  }

  const queue = window.TransferCore.createQueue({ concurrency: readConcurrency() });
  let history = readHistory();      // 上次会话留下的记录（只读展示）
  let sessionId = null;
  let raf = 0;
  let view = 'files';

  /* ── 格式化 ─────────────────────────────── */

  function fmtSize(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
    return `${(v / 1024 ** 3).toFixed(2)} GB`;
  }

  function fmtSpeed(bps) {
    if (!bps || bps < 1) return '';
    return `${fmtSize(bps)}/s`;
  }

  function fmtLeft(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '';
    if (sec < 60) return `剩 ${Math.ceil(sec)} 秒`;
    if (sec < 3600) return `剩 ${Math.ceil(sec / 60)} 分`;
    return `剩 ${(sec / 3600).toFixed(1)} 小时`;
  }

  function fmtDur(ms) {
    const sec = Math.max(0, (Number(ms) || 0) / 1000);
    if (sec < 1) return '<1 秒';
    if (sec < 60) return `${sec.toFixed(1)} 秒`;
    return `${Math.floor(sec / 60)} 分 ${Math.round(sec % 60)} 秒`;
  }

  function fmtWhen(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  const STATUS_TEXT = {
    queued: '排队中',
    running: '传输中',
    done: '完成',
    fail: '失败',
    cancelled: '已取消',
  };

  /* 三种任务：上传（本机→NAS）、复制（NAS 内→NAS）、下载（NAS→本机）。
   * 复制不是"上传"，但方向同类（都是把东西放进某个远端目录），
   * 用 ⇄ 区分开，免得和真上传混在一条时间线里分不清。 */
  function kindMeta(kind) {
    if (kind === 'down') return { ico: '↓', label: '下载到这台电脑' };
    if (kind === 'save') return { ico: '⇩', label: '下载到 NAS' };
    if (kind === 'copy') return { ico: '⇄', label: '服务端复制' };
    return { ico: '↑', label: '上传' };
  }

  function percentOf(job) {
    if (job.status === 'done') return 100;
    if (!job.size) return 0;
    return Math.min(100, Math.max(0, (job.got / job.size) * 100));
  }

  /* ── 行渲染 ─────────────────────────────── */

  const rows = new Map(); // String(id) -> { el, refs }
  let sepEl = null;       // 「更早的任务」分隔条，只建一次

  function makeRow(job) {
    const root = document.createElement('div');
    root.className = 'tx';
    root.dataset.id = String(job.id);

    const ico = document.createElement('span');
    ico.className = 'tx-ico';

    const main = document.createElement('div');
    main.className = 'tx-main';

    const line = document.createElement('div');
    line.className = 'tx-line';
    const name = document.createElement('span');
    name.className = 'tx-name';
    const pct = document.createElement('span');
    pct.className = 'tx-pct';
    line.append(name, pct);

    const bar = document.createElement('div');
    bar.className = 'tx-meter';
    const fill = document.createElement('i');
    bar.appendChild(fill);

    const sub = document.createElement('div');
    sub.className = 'tx-sub';

    main.append(line, bar, sub);

    const act = document.createElement('div');
    act.className = 'tx-act';

    root.append(ico, main, act);

    const row = {
      el: root,
      status: '',
      refs: { ico, name, pct, fill, sub, act },
    };

    // 点副标题上的路径即复制：少一次"手动选中一长串路径"
    sub.addEventListener('click', (ev) => {
      const p = sub.dataset.copy;
      if (!p) return;
      ev.stopPropagation();
      window.copyPlainText?.(p).then(() => {
        sub.classList.add('is-copied');
        setTimeout(() => sub.classList.remove('is-copied'), 900);
      }).catch?.(() => {});
    });

    // 按钮用事件委托，行内不逐个绑（重试/移除/取消会随状态重建）
    act.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      ev.stopPropagation();
      const id = root.dataset.id;
      if (btn.dataset.act === 'cancel') queue.cancel(id);
      else if (btn.dataset.act === 'retry') queue.retry(id);
      else if (btn.dataset.act === 'remove') {
        if (queue.byId(id)) queue.remove(id);
        else {
          history = history.filter((h) => String(h.id) !== String(id));
          writeHistory(history);
          rows.get(String(id))?.el.remove();
          rows.delete(String(id));
          schedule();
        }
      } else if (btn.dataset.act === 'again') {
        // 历史记录里的下载：照着路径再下一次（上传没法重来，File 已经不在了）
        const rec = history.find((h) => String(h.id) === String(id));
        if (rec && window.FilesPanel) {
          window.FilesPanel.download({ path: rec.path, name: rec.name, size: rec.size, type: 'file' });
        }
      }
    });

    return row;
  }

  function actionsFor(job) {
    const out = [];
    if (job.status === 'queued' || job.status === 'running') out.push(['cancel', '取消']);
    if (!job.restored && (job.status === 'fail' || job.status === 'cancelled')) out.push(['retry', '重试']);
    if (job.status === 'done' || job.status === 'fail' || job.status === 'cancelled') out.push(['remove', '移除']);
    if (job.restored && job.kind === 'down' && job.path) out.push(['again', '重新下载']);
    return out;
  }

  function subTextOf(job, now) {
    const bits = [];
    if (job.status === 'running') {
      const speed = window.TransferCore.speedOf(job, now);
      bits.push(`${fmtSize(job.got)}${job.size ? ` / ${fmtSize(job.size)}` : ''}`);
      if (speed > 0) bits.push(fmtSpeed(speed));
      if (speed > 0 && job.size > job.got) bits.push(fmtLeft((job.size - job.got) / speed));
      if (job.note) bits.push(job.note);
    } else if (job.status === 'queued') {
      bits.push(job.size ? `排队中 · ${fmtSize(job.size)}` : '排队中');
      if (job.note) bits.push(job.note);
    } else if (job.status === 'done') {
      bits.push(`完成 · ${fmtSize(job.size || job.got)}`);
      if (job.durMs) bits.push(`用时 ${fmtDur(job.durMs)}`);
      if (job.durMs && job.got) bits.push(`平均 ${fmtSpeed((job.got / job.durMs) * 1000)}`);
      // 落在 NAS 上的任务，把真实路径直接写出来——这就是"文件去哪了"的答案
      if (job.savedPath) bits.push(`已保存到 ${job.savedPath}`);
      if (job.note) bits.push(job.note);
    } else if (job.status === 'fail') {
      bits.push(`失败：${job.err || '未知错误'}`);
    } else {
      bits.push(job.note || '已取消');
    }
    if (job.restored && job.endedAt) bits.push(fmtWhen(job.endedAt));
    return bits.filter(Boolean).join(' · ');
  }

  function updateRow(row, job, now) {
    const { ico, name, pct, fill, sub, act } = row.refs;
    const key = `${job.status}|${job.restored ? 'h' : 'l'}`;
    row.el.classList.toggle('is-fail', job.status === 'fail');
    row.el.classList.toggle('is-done', job.status === 'done');
    row.el.classList.toggle('is-cancel', job.status === 'cancelled');
    row.el.classList.toggle('is-queued', job.status === 'queued');
    row.el.classList.toggle('is-restored', !!job.restored);

    const km = kindMeta(job.kind);
    ico.textContent = km.ico;
    ico.title = km.label;
    ico.classList.toggle('is-up', job.kind === 'up' || job.kind === 'save');

    name.textContent = job.name;
    name.title = job.path ? `${job.path}${job.path.endsWith(job.name) ? '' : '/' + job.name}` : job.name;

    const p = percentOf(job);
    pct.textContent = job.status === 'running' || job.status === 'done' ? `${Math.round(p)}%` : '';
    fill.style.width = `${p.toFixed(1)}%`;

    sub.textContent = subTextOf(job, now);
    if (job.savedPath && job.status === 'done') {
      sub.dataset.copy = job.savedPath;
      sub.classList.add('is-copy');
      sub.title = `${job.savedPath}\n点击复制路径`;
    } else {
      delete sub.dataset.copy;
      sub.classList.remove('is-copy');
      sub.removeAttribute('title');
    }

    if (row.status !== key) {
      row.status = key;
      act.replaceChildren(...actionsFor(job).map(([act2, label]) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'tx-btn';
        b.dataset.act = act2;
        b.textContent = label;
        return b;
      }));
    }
  }

  function renderList() {
    const host = el('tx-list');
    if (!host) return;
    const now = Date.now();
    const list = queue.list().slice().reverse(); // 最新的在上面
    const nodes = [];
    const alive = new Set();

    for (const job of list) {
      const key = String(job.id);
      alive.add(key);
      let row = rows.get(key);
      if (!row) {
        row = makeRow(job);
        rows.set(key, row);
      }
      updateRow(row, job, now);
      nodes.push(row.el);
    }

    // 上次会话留下的记录排在当前会话的任务下面，中间加一条分隔
    if (history.length) {
      if (!sepEl) {
        sepEl = document.createElement('p');
        sepEl.className = 'tx-sep';
      }
      sepEl.textContent = '更早的任务（刷新页面后仍在）';
      nodes.push(sepEl);
    }
    for (const rec of history) {
      const key = String(rec.id);
      alive.add(key);
      let row = rows.get(key);
      if (!row) {
        row = makeRow(rec);
        rows.set(key, row);
      }
      updateRow(row, { ...rec, restored: true }, now);
      nodes.push(row.el);
    }

    for (const key of [...rows.keys()]) {
      if (!alive.has(key)) {
        rows.get(key).el.remove();
        rows.delete(key);
      }
    }

    host.replaceChildren(...nodes);
    const st = queue.stats();
    const empty = el('tx-empty');
    if (empty) empty.hidden = nodes.length > 0;
    const stat = el('tx-stat');
    if (stat) {
      const bits = [];
      if (st.running) bits.push(`${st.running} 个传输中`);
      if (st.queued) bits.push(`${st.queued} 个排队`);
      if (st.fail) bits.push(`${st.fail} 个失败`);
      if (st.cancelled) bits.push(`${st.cancelled} 个已取消`);
      if (st.done) bits.push(`${st.done} 个完成`);
      stat.textContent = bits.join(' · ') || '空闲';
    }
    const clearBtn = el('tx-clear');
    if (clearBtn) clearBtn.disabled = !(st.done + st.fail + st.cancelled + history.length);
  }

  function renderBadge() {
    const st = queue.stats();
    const badge = el('xfer-badge');
    if (badge) {
      const n = st.active || st.fail || 0;
      badge.textContent = String(n);
      badge.hidden = n === 0;
      badge.classList.toggle('is-err', st.active === 0 && st.fail > 0);
    }
    const pauseBtn = el('tx-pause');
    if (pauseBtn) {
      const paused = queue.isPaused();
      pauseBtn.textContent = paused ? '继续排队' : '暂停排队';
      pauseBtn.classList.toggle('is-on', paused);
      // 空队列时也允许先"关上闸"再拖文件，所以不禁用
      pauseBtn.title = paused
        ? '恢复后排队中的任务会依次开始'
        : '只停还没开始的；正在传输的会继续（HTTP 传一半没法真暂停）';
    }
    const empty = el('tx-empty');
    if (empty) empty.hidden = rows.size > 0;
  }

  /** 文件视图底部那条：只看进行中的，点一下切到传输页签 */
  function renderStrip() {
    const host = el('f-transfers');
    if (!host) return;
    const st = queue.stats();
    if (!st.active || view === 'transfers') {
      host.hidden = true;
      return;
    }
    const live = queue.list().filter((j) => j.status === 'running' || j.status === 'queued').slice(-3);
    const nodes = live.map((job) => {
      const row = document.createElement('div');
      row.className = 'xfer' + (job.status === 'running' ? '' : ' is-queued');

      const name = document.createElement('span');
      name.className = 'xfer-name';
      name.textContent = `${kindMeta(job.kind).ico} ${job.name}`;
      name.title = job.name;

      const bar = document.createElement('span');
      bar.className = 'xfer-bar';
      const fill = document.createElement('i');
      fill.style.width = `${percentOf(job).toFixed(1)}%`;
      bar.appendChild(fill);

      const meta = document.createElement('span');
      meta.className = 'xfer-meta';
      const speed = window.TransferCore.speedOf(job, Date.now());
      meta.textContent = job.status === 'queued'
        ? `排队 · ${fmtSize(job.size)}`
        : `${Math.round(percentOf(job))}%${speed > 0 ? ` · ${fmtSpeed(speed)}` : ''}`;

      row.append(name, bar, meta);
      return row;
    });

    if (st.active > nodes.length) {
      const more = document.createElement('div');
      more.className = 'xfer-more';
      more.textContent = `另有 ${st.active - nodes.length} 个在排队 · 点开「传输」查看全部`;
      nodes.push(more);
    }
    host.replaceChildren(...nodes);
    host.hidden = false;
  }

  function render() {
    renderList();
    renderStrip();
    renderBadge();
  }

  /** 进度事件一秒几十次，全部同步重绘会把主线程占满 */
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      render();
    });
  }

  const VIEWS = ['files', 'transfers', 'tunnels', 'audit', 'quickcmd'];

  function setView(name) {
    view = VIEWS.includes(name) ? name : 'files';
    for (const b of document.querySelectorAll('.panel-tabs .tab[data-view]')) {
      b.classList.toggle('is-active', b.dataset.view === view);
    }
    const files = el('files');
    const tx = el('transfers-view');
    const tn = el('tunnels-view');
    const au = el('audit-view');
    const qc = el('quickcmd-view');
    const foot = document.querySelector('.files-foot');
    if (files) files.hidden = view !== 'files';
    if (tx) tx.hidden = view !== 'transfers';
    if (tn) tn.hidden = view !== 'tunnels';
    if (au) au.hidden = view !== 'audit';
    if (qc) qc.hidden = view !== 'quickcmd';
    // 底部那行是文件面板的计数，切到别的页签还挂着会让人以为隧道只有 2 条
    if (foot) foot.hidden = view !== 'files';
    // 隧道页的轮询只在看得见时跑：切走就该停，否则后台每秒钟白打一次接口
    window.TunnelsPanel?.setVisible(view === 'tunnels');
    window.AuditPanel?.setVisible(view === 'audit');
    if (view === 'quickcmd') window.QuickCmd?.onShow();
    schedule();
  }

  /* ── 历史记录 ───────────────────────────── */

  function remember(job) {
    const rec = {
      id: `h${job.id}-${job.endedAt}`,
      kind: job.kind,
      name: job.name,
      size: job.size,
      got: job.got,
      path: job.path,
      savedPath: job.savedPath,
      status: job.status,
      note: job.note,
      err: job.err,
      endedAt: job.endedAt,
      durMs: job.durMs,
    };
    history = [rec, ...history.filter((h) => !(h.name === rec.name && h.kind === rec.kind && h.endedAt === rec.endedAt))]
      .slice(0, MAX_HISTORY);
    writeHistory(history);
  }

  /* ── 事件接线 ───────────────────────────── */

  queue.on((ev) => {
    if (ev.type === 'finish' && ev.job) {
      remember(ev.job);
      // 上传/复制成功后列表里的大小/时间变了，顺手刷一下当前目录
      if (ev.job.status === 'done' && (ev.job.kind === 'up' || ev.job.kind === 'copy')) {
        window.FilesPanel?.refresh?.().catch?.(() => {});
      }
    }
    schedule();
  });

  function bindView() {
    for (const b of document.querySelectorAll('.panel-tabs .tab[data-view]')) {
      b.onclick = () => setView(b.dataset.view);
    }

    el('tx-pause').onclick = () => {
      if (queue.isPaused()) queue.resume();
      else queue.pause();
      schedule();
    };

    el('tx-clear').onclick = () => {
      queue.clearFinished();
      history = [];
      writeHistory(history);
      schedule();
    };

    const conc = el('tx-conc');
    conc.value = String(queue.concurrency);
    conc.onchange = () => {
      const n = queue.setConcurrency(conc.value);
      conc.value = String(n);
      try {
        localStorage.setItem(LS_CONC, String(n));
      } catch { /* 记不住就算了 */ }
      schedule();
    };

    el('f-transfers')?.addEventListener('click', () => setView('transfers'));

    // 页签上的徽标不该拦截点击
    document.querySelectorAll('.tab-badge').forEach((n) => {
      n.style.pointerEvents = 'none';
    });
  }

  bindView();
  schedule();

  return {
    register(kind, fn) {
      queue.registerRunner(kind, fn);
    },
    enqueue(spec) {
      const job = queue.enqueue(spec);
      // 新任务进来到传输页签以外的地方，也给个提示
      schedule();
      return job;
    },
    cancel: (id) => queue.cancel(id),
    retry: (id) => queue.retry(id),
    on: (fn) => queue.on(fn),
    setView,
    get view() {
      return view;
    },
    get stats() {
      return queue.stats();
    },
    get history() {
      return history.slice();
    },
    setSession(id) {
      if (sessionId && id !== sessionId) {
        // 旧会话的通道已经没了，在途任务不可能再成功，直接标取消而不是等超时
        for (const job of queue.list()) {
          if (job.status === 'running' || job.status === 'queued') queue.cancel(job.id, '会话已切换');
        }
      }
      sessionId = id;
    },
    onSessionGone() {
      for (const job of queue.list()) {
        if (job.status === 'running' || job.status === 'queued') queue.cancel(job.id, '会话已断开');
      }
      sessionId = null;
    },
    /** 测试与"离开页面前提示"用 */
    settled: () => queue.settled(),
  };
})();
