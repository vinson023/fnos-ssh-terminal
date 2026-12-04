/* SFTP 文件面板（M2-03）。
 *
 * 双栏：左侧目录树（懒加载），右侧文件表。
 * 传输全程流式——上传走 XHR 的 raw body，下载走 fetch 的 ReadableStream，
 * 在 NAS 上都不落盘（docs/01 §3.3「传输全程经 NAS 中转，不在 NAS 落盘缓存」）。
 *
 * 这里所有渲染都用 textContent / createElement，不用 innerHTML 拼远端文件名：
 * 对手可以在目标机上建一个叫 `<img src=x onerror=...>` 的文件。
 */
'use strict';

window.FilesPanel = (() => {
  const enc = encodeURIComponent;
  const el = (id) => document.getElementById(id);

  const S = {
    sessionId: null,
    path: null,
    home: null,
    entries: [],
    sel: null,
    sortKey: 'name',
    sortDir: 1,
    treeChildren: new Map(), // path -> [{name,path}]
    treeOpen: new Set(),
    busy: false,
    expanded: false,
    knownHost: '',
  };

  /* ── 请求 ───────────────────────────────── */

  function api(path, extra = '') {
    const u = `${BASE}api/sftp/${path}?sessionId=${enc(S.sessionId || '')}${extra}`;
    return fetch(u).then(async (r) => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw fail(j, r.status);
      return j;
    });
  }

  function post(path, body) {
    return fetch(`${BASE}api/sftp/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (r) => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw fail(j, r.status);
      return j;
    });
  }

  function fail(j, status) {
    const e = new Error(j.message || `HTTP ${status}`);
    e.code = j.code || 'HTTP_ERROR';
    return e;
  }

  async function listAll(dir) {
    // 后端分页只是为了压响应体；用户点进目录就该看到全部，所以在这里翻完
    let cursor = '';
    const out = [];
    for (let i = 0; i < 30; i += 1) {
      const j = await api('list', `&path=${enc(dir)}&limit=1000${cursor ? `&cursor=${enc(cursor)}` : ''}`);
      out.push(...(j.entries || []));
      if (!j.nextCursor) break;
      cursor = j.nextCursor;
    }
    return out;
  }

  /* ── 格式化 ─────────────────────────────── */

  function fmtSize(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
    return `${(v / 1024 ** 3).toFixed(2)} GB`;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function parentOf(p) {
    if (!p || p === '/') return '/';
    const i = p.lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  }

  function baseName(p) {
    if (!p || p === '/') return '/';
    const i = p.lastIndexOf('/');
    return p.slice(i + 1);
  }

  /* ── 会话 ───────────────────────────────── */

  async function setSession(sessionId) {
    if (!sessionId || sessionId === S.sessionId) return;
    TransferQueue.setSession(sessionId);
    S.sessionId = sessionId;
    S.path = null;
    S.home = null;
    S.entries = [];
    S.sel = null;
    S.treeChildren.clear();
    S.treeOpen.clear();
    setStatus('正在读取主目录…');
    try {
      const j = await api('home');
      S.home = j.home;
      S.treeOpen.add(j.home);
      await loadDir(j.home);
    } catch (e) {
      setStatus(`无法读取主目录：${e.message}`);
      render();
    }
  }

  function clear() {
    TransferQueue.onSessionGone();
    S.sessionId = null;
    S.path = null;
    S.home = null;
    S.entries = [];
    S.sel = null;
    S.treeChildren.clear();
    S.treeOpen.clear();
    setStatus('未连接：先在左侧选择一台主机');
    render();
  }

  async function loadDir(p, { keepSelection = false } = {}) {
    if (!S.sessionId) return;
    S.busy = true;
    setStatus('加载中…');
    try {
      const entries = await listAll(p);
      S.path = p;
      S.entries = entries;
      if (!keepSelection) S.sel = null;
      // 自动展开树上的祖先，否则用面包屑跳转后左边还停在原地
      expandAncestors(p);
      setStatus(`${entries.length} 项`);
      render();
    } catch (e) {
      setStatus(`打开失败：${e.message}`);
      render();
    } finally {
      S.busy = false;
    }
  }

  function expandAncestors(p) {
    const chain = [];
    let cur = p;
    while (cur && cur !== '/') {
      chain.unshift(cur);
      cur = parentOf(cur);
    }
    for (const dir of chain) S.treeOpen.add(dir);
  }

  async function refresh() {
    if (!S.path) return;
    await loadDir(S.path, { keepSelection: true });
    S.treeChildren.delete(S.path);
    renderTree();
  }

  /* ── 排序 ───────────────────────────────── */

  const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

  function sortedEntries() {
    const rows = S.entries.slice();
    const key = S.sortKey;
    const dir = S.sortDir;
    rows.sort((a, b) => {
      // 文件夹恒在前，不受排序方向影响（用户找目录不该被"倒序"打乱）
      const ad = a.type === 'dir';
      const bd = b.type === 'dir';
      if (ad !== bd) return ad ? -1 : 1;
      let c;
      if (key === 'size') c = (a.size || 0) - (b.size || 0);
      else if (key === 'mtime') c = String(a.mtime || '').localeCompare(String(b.mtime || ''));
      else if (key === 'mode') c = String(a.mode || '').localeCompare(String(b.mode || ''));
      else if (key === 'type') c = String(a.type).localeCompare(String(b.type));
      else c = collator.compare(a.name, b.name);
      if (c === 0) c = collator.compare(a.name, b.name);
      return c * dir;
    });
    return rows;
  }

  /* ── 渲染 ───────────────────────────────── */

  function render() {
    renderCrumbs();
    renderRows();
    renderTree();
    renderActions();
  }

  function renderCrumbs() {
    const box = el('f-crumbs');
    box.textContent = '';
    if (!S.path) {
      const s = document.createElement('span');
      s.className = 'crumb is-current';
      s.textContent = '—';
      box.appendChild(s);
      return;
    }
    const parts = S.path.split('/').filter(Boolean);
    const rootBtn = document.createElement('button');
    rootBtn.className = 'crumb';
    rootBtn.textContent = '/';
    rootBtn.title = '根目录';
    rootBtn.onclick = () => loadDir('/');
    box.appendChild(rootBtn);

    let acc = '';
    parts.forEach((part, i) => {
      acc += `/${part}`;
      const target = acc;
      // 分隔符单独成节点：不加的话面包屑会连成 "/homeroot"，既看不清也不能点空档
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '/';
        box.appendChild(sep);
      }
      const b = document.createElement('button');
      b.className = 'crumb' + (i === parts.length - 1 ? ' is-current' : '');
      b.textContent = part;
      b.title = target;
      b.onclick = () => loadDir(target);
      box.appendChild(b);
    });
    box.scrollLeft = box.scrollWidth;
  }

  function renderRows() {
    const body = el('f-rows');
    body.textContent = '';
    const rows = sortedEntries();
    const empty = el('f-empty');

    if (!S.sessionId) {
      empty.hidden = false;
      empty.textContent = '先连接一台主机，或者从「会话」页签续接一个已有会话。';
      el('f-table').hidden = true;
      return;
    }
    empty.hidden = rows.length > 0;
    empty.textContent = S.busy ? '加载中…' : '这个目录是空的。可以拖文件进来上传。';
    el('f-table').hidden = rows.length === 0;

    const frag = document.createDocumentFragment();
    for (const e of rows) {
      const tr = document.createElement('tr');
      tr.className = 'frow' + (S.sel && S.sel.path === e.path ? ' is-sel' : '');
      tr.dataset.path = e.path;

      const name = document.createElement('td');
      name.className = 'fname';
      const icon = document.createElement('span');
      icon.className = `fi fi-${e.type}${e.broken ? ' is-broken' : ''}`;
      // 按扩展名换图标底色（纯视觉）：配置文件/脚本/压缩包在长列表里一眼能分开
      const dot = e.type === 'file' ? e.name.lastIndexOf('.') : -1;
      if (dot > 0) icon.dataset.ext = e.name.slice(dot + 1).toLowerCase().slice(0, 8);
      name.appendChild(icon);
      const label = document.createElement('span');
      label.className = 'flabel';
      label.textContent = e.name;
      name.appendChild(label);
      if (e.linkTarget) {
        const hint = document.createElement('span');
        hint.className = 'flink';
        hint.textContent = `→ ${e.linkTarget}`;
        hint.title = e.broken ? '断链：目标不存在' : e.linkTarget;
        name.appendChild(hint);
      }

      const size = document.createElement('td');
      size.className = 'num';
      size.textContent = e.type === 'dir' ? '—' : fmtSize(e.size);

      const mtime = document.createElement('td');
      mtime.className = 'mono dim';
      mtime.textContent = fmtTime(e.mtime);

      const mode = document.createElement('td');
      mode.className = 'mono dim';
      mode.textContent = e.modeText || e.mode || '—';

      const type = document.createElement('td');
      type.className = 'dim';
      type.textContent = e.type === 'dir' ? '目录' : e.type === 'symlink' ? '链接' : e.type === 'file' ? '文件' : '其它';

      tr.append(name, size, mtime, mode, type);
      tr.onclick = () => {
        S.sel = e;
        renderRows();
        renderActions();
      };
      tr.ondblclick = () => openEntry(e);
      frag.appendChild(tr);
    }
    body.appendChild(frag);
  }

  // renderTree 是异步的（要拉子目录），而 render() 可能被连续调用多次。
  // 没有这个令牌，两次渲染会各自 append，树就重复出现了两遍。
  let treeToken = 0;

  async function renderTree() {
    const token = ++treeToken;
    const box = el('f-tree');
    box.textContent = '';
    if (!S.sessionId || !S.home) {
      box.appendChild(hintNode('—'));
      return;
    }

    // 根目录在前，主目录在后：/ 是找 /etc、/var/log 的入口，
    // 而日常操作都在 home 下，所以 home 放下面、默认展开
    const roots = [...new Set(['/', S.home])];
    for (const root of roots) {
      const node = await treeNode(root, 0);
      if (token !== treeToken) return; // 已经有更新的一次渲染接管了
      if (node) box.appendChild(node);
    }
  }

  async function treeNode(dir, depth) {
    const wrap = document.createElement('div');
    wrap.className = 'tnode';

    const row = document.createElement('div');
    row.className = 'trow' + (S.path === dir ? ' is-active' : '');
    row.style.paddingLeft = `${6 + depth * 14}px`;
    row.title = dir;

    const caret = document.createElement('span');
    caret.className = 'tcaret';
    caret.textContent = S.treeOpen.has(dir) ? '▾' : '▸';
    const name = document.createElement('span');
    name.className = 'tname';
    name.textContent = dir === '/' ? '/' : baseName(dir) || dir;
    row.append(caret, name);
    row.onclick = async (ev) => {
      ev.stopPropagation();
      if (ev.target === caret) {
        toggle(dir);
        return;
      }
      await loadDir(dir);
      // 点开的同时把这条路径展开，符合"点哪看哪"的直觉
      if (!S.treeOpen.has(dir)) toggle(dir);
    };
    wrap.appendChild(row);

    if (S.treeOpen.has(dir)) {
      let kids = S.treeChildren.get(dir);
      if (!kids) {
        try {
          const j = await api('list', `&path=${enc(dir)}&limit=1000&links=0`);
          kids = (j.entries || []).filter((e) => e.type === 'dir').map((e) => ({ name: e.name, path: e.path }));
          S.treeChildren.set(dir, kids);
        } catch {
          kids = [];
        }
      }
      for (const kid of kids) {
        const child = await treeNode(kid.path, depth + 1);
        if (child) wrap.appendChild(child);
      }
    }
    return wrap;
  }

  function toggle(dir) {
    if (S.treeOpen.has(dir)) S.treeOpen.delete(dir);
    else S.treeOpen.add(dir);
    renderTree();
  }

  function hintNode(text) {
    const p = document.createElement('p');
    p.className = 'placeholder small';
    p.textContent = text;
    return p;
  }

  function renderActions() {
    const hasSel = !!S.sel;
    el('f-download').disabled = !hasSel || S.sel.type === 'dir';
    el('f-rename').disabled = !hasSel;
    el('f-chmod').disabled = !hasSel;
    el('f-remove').disabled = !hasSel;
    el('f-edit').disabled = !hasSel || S.sel.type === 'dir';
    // 没有会话/目录时上传真的不可用；有目录时它是蓝色主按钮，不是灰色禁用态
    el('f-upload-btn').disabled = !S.sessionId || !S.path;
    el('f-newfile').disabled = !S.sessionId || !S.path;

    const s = el('f-selinfo');
    if (!hasSel) {
      s.textContent = '';
    } else {
      const e = S.sel;
      s.textContent = `${e.name} · ${e.modeText || ''} · ${e.type === 'dir' ? '目录' : fmtSize(e.size)}`;
      s.title = e.path;
    }
  }

  function setStatus(text) {
    const node = el('f-status');
    if (node) node.textContent = text;
  }

  /* ── 操作 ───────────────────────────────── */

  /**
   * 双击的语义：目录进入，文件用编辑器打开（M4-05）。
   * 二进制 / 超限的文件由编辑器自己去提示并提供下载，这里不做二次判断——
   * 判断依据（编码、2MB 上限）只有服务端知道，前端猜一遍必然和服务端不一致。
   */
  async function openEntry(e) {
    if (e.type === 'dir') {
      await loadDir(e.path);
      return;
    }
    if (e.broken) return;
    if (e.type === 'file' || (e.type === 'symlink' && e.linkTarget)) {
      if (window.FileEditor) await window.FileEditor.open(e);
      else openDownload(e);
    }
  }

  /** 新建文件：打开编辑器里的"新建"弹窗，保存时才真正落盘 */
  function newFile() {
    if (!S.path) {
      setStatus('先打开一个目录');
      return;
    }
    if (!window.FileEditor?.newFile) {
      setStatus('编辑器未加载');
      return;
    }
    window.FileEditor.newFile(S.path);
  }

  async function mkdir() {
    if (!S.path) return;
    const name = window.prompt('新建文件夹名称：', '新建文件夹');
    if (!name) return;
    try {
      await post('mkdir', { sessionId: S.sessionId, path: `${S.path === '/' ? '' : S.path}/${name}` });
      await refresh();
      setStatus(`已创建 ${name}`);
    } catch (e) {
      setStatus(`新建失败：${e.message}`);
    }
  }

  async function rename() {
    const e = S.sel;
    if (!e) return;
    const next = window.prompt('重命名为：', e.name);
    if (!next || next === e.name) return;
    try {
      await post('rename', { sessionId: S.sessionId, from: e.path, to: `${parentOf(e.path)}/${next}`.replace('//', '/') });
      await refresh();
      setStatus(`已重命名为 ${next}`);
    } catch (err) {
      setStatus(`重命名失败：${err.message}`);
    }
  }

  async function chmod() {
    const e = S.sel;
    if (!e) return;
    const next = window.prompt(`修改权限（当前 ${e.mode}）：`, e.mode);
    if (!next || next === e.mode) return;
    try {
      await post('chmod', { sessionId: S.sessionId, path: e.path, mode: next });
      await refresh();
      setStatus(`权限已改为 ${next}`);
    } catch (err) {
      setStatus(`修改权限失败：${err.message}`);
    }
  }

  async function remove() {
    const e = S.sel;
    if (!e) return;
    const recursive = e.type === 'dir';
    const ok = await confirmDialog(
      '删除确认',
      recursive
        ? `删除目录「${e.name}」及其内部全部内容？此操作不可撤销。`
        : `删除文件「${e.name}」？此操作不可撤销。`,
      '删除'
    );
    if (!ok) return;
    try {
      await post('remove', { sessionId: S.sessionId, path: e.path, recursive });
      await refresh();
      setStatus(`已删除 ${e.name}`);
    } catch (err) {
      setStatus(`删除失败：${err.message}`);
    }
  }

  /* ── 下载 / 上传：都排进传输队列（M2-04） ─────
   *
   * 队列负责"什么时候开始、同时几个、失败了要不要重试"，这里只提供
   * "怎么传"：下载用 fetch 的 ReadableStream，上传用 XHR 的 raw body。
   * 两条路径都是流式的，NAS 上不落盘。
   */

  const DIRECT_DOWNLOAD_OVER = 64 * 1024 * 1024;

  function saveBlob(blob, name) {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60000);
  }

  /** 交给浏览器原生下载：几百 MB 读进 Blob 会把标签页撑爆 */
  function nativeDownload(path, name) {
    const a = document.createElement('a');
    a.href = `${BASE}api/sftp/download?sessionId=${enc(S.sessionId)}&path=${enc(path)}`;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  /** 走弹窗：先问落点（NAS / 本机），默认记住上次的选择。 */
  function openDownload(entry) {
    if (!entry || entry.type === 'dir') return false;
    if (window.DownloadDialog?.open) return window.DownloadDialog.open(entry);
    return downloadLocal(entry);
  }

  /** 真正的下载动作（本机）。脚本与「无弹窗」的降级路径仍直接调它。 */
  function downloadLocal(entry) {
    if (!entry || entry.type === 'dir') return false;
    if (!S.sessionId) {
      setStatus('未连接');
      return false;
    }

    if ((entry.size || 0) > DIRECT_DOWNLOAD_OVER) {
      nativeDownload(entry.path, entry.name);
      // 浏览器的保存路径页面拿不到，所以只说"下载目录 + 文件名"，不编路径
      setStatus(`已交给浏览器下载：${entry.name}（系统「下载」文件夹）`);
      // 也记一条，否则历史里会缺一次"我明明下过"
      TransferQueue.enqueue({
        kind: 'down',
        name: entry.name,
        size: entry.size || 0,
        path: entry.path,
        note: '浏览器「下载」文件夹',
        run: () => ({ bytes: entry.size || 0, browser: true }),
      });
      return true;
    }

    TransferQueue.enqueue({
      kind: 'down',
      name: entry.name,
      size: entry.size || 0,
      path: entry.path,
      extra: { sessionId: S.sessionId, size: entry.size || 0 },
    });
    setStatus(`已加入下载队列：${entry.name} → 系统「下载」文件夹`);
    return true;
  }

  /** 远端 → NAS 本地目录（服务端读流写盘，字节不经过浏览器）。 */
  function saveToNas(entry, dir) {
    if (!entry || entry.type === 'dir') return false;
    if (!S.sessionId) {
      setStatus('未连接');
      return false;
    }
    const target = String(dir || '').trim();
    if (!target) {
      setStatus('先填一个 NAS 上的保存目录');
      return false;
    }
    TransferQueue.enqueue({
      kind: 'save',
      name: entry.name,
      size: entry.size || 0,
      path: entry.path,
      extra: { sessionId: S.sessionId, dir: target },
    });
    setStatus(`已加入下载队列：${entry.name} → ${target}`);
    return true;
  }

  async function runDownload(job, ctx) {
    const extra = job.extra || {};
    if (!extra.sessionId) {
      throw Object.assign(new Error('会话已断开，请重新连接后再下载'), { code: 'SESSION_NOT_FOUND' });
    }
    const url = `${BASE}api/sftp/download?sessionId=${enc(extra.sessionId)}&path=${enc(job.path)}`;
    const r = await fetch(url, { signal: ctx.signal });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw fail(j, r.status);
    }

    const total = Number(r.headers.get('content-length')) || extra.size || 0;
    if (total) ctx.setTotal(total);

    const reader = r.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      ctx.progress(got);
    }
    // 中途被取消时不要落一个半截文件：abort 会让上面的 read() 抛 AbortError
    saveBlob(new Blob(chunks, { type: 'application/octet-stream' }), job.name);
    // 浏览器不会把真实保存路径告诉页面：只写"下载文件夹"，不编路径。
    // 注意 finish() 会用**返回值**里的 note 覆盖 job.note，所以从返回值带出去。
    return { bytes: got, note: '系统「下载」文件夹' };
  }

  /** 下载到 NAS：服务端写盘，响应是 NDJSON（plan / progress / done / error）。
   *
   * done 里带**实际落地路径**（同名会被改成 `名字 (1).ext`），存到 job.savedPath
   * 上，传输列表和刷新后的历史都能直接显示——这就是"文件到底去哪了"的答案。
   */
  async function runSave(job, ctx) {
    const extra = job.extra || {};
    if (!extra.sessionId) {
      throw Object.assign(new Error('会话已断开，请重新连接后再下载'), { code: 'SESSION_NOT_FOUND' });
    }
    const r = await fetch(`${BASE}api/sftp/save-to-nas`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: extra.sessionId, path: job.path, dir: extra.dir }),
      signal: ctx.signal,
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw fail(j, r.status);
    }

    let done = null;
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let i = buf.indexOf('\n');
      while (i >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        i = buf.indexOf('\n');
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type === 'plan') {
          if (ev.name) job.name = ev.name;     // 同名自动改名时，列表里显示真实名字
          if (ev.total) ctx.setTotal(ev.total);
        } else if (ev.type === 'progress') {
          ctx.progress(ev.got);
        } else if (ev.type === 'done') {
          done = ev;
          job.savedPath = ev.path;
        } else if (ev.type === 'error') {
          throw fail(ev, 500);
        }
      }
    }
    if (!done) {
      throw Object.assign(new Error('保存中断（连接已断开）'), { code: 'NETWORK' });
    }
    return { bytes: done.bytes, savedPath: done.path };
  }

  function uploadFiles(fileList, targetDir) {
    if (!S.sessionId) {
      setStatus('未连接');
      return false;
    }
    const dir = targetDir || S.path;
    if (!dir) {
      setStatus('先打开一个目录再上传');
      return false;
    }
    const files = Array.from(fileList || []);
    if (!files.length) return false;
    const sessionId = S.sessionId;

    for (const file of files) {
      TransferQueue.enqueue({
        kind: 'up',
        name: file.name,
        size: file.size,
        path: dir,
        extra: { file, dir, sessionId },
      });
    }
    setStatus(files.length === 1
      ? `已加入上传队列：${files[0].name}`
      : `已加入上传队列：${files.length} 个文件`);
    return true;
  }

  function sendUpload(job, ctx, overwrite) {
    const { file, dir, sessionId } = job.extra || {};
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const onAbort = () => xhr.abort();
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      const qs = `?sessionId=${enc(sessionId)}&path=${enc(dir)}&name=${enc(file.name)}${overwrite ? '&overwrite=1' : ''}`;
      xhr.open('POST', `${BASE}api/sftp/upload${qs}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) ctx.progress(ev.loaded);
      };
      xhr.onload = () => {
        ctx.signal.removeEventListener('abort', onAbort);
        if (xhr.status === 200) {
          resolve({ bytes: file.size });
          return;
        }
        let j = {};
        try {
          j = JSON.parse(xhr.responseText);
        } catch { /* 非 JSON */ }
        reject(fail(j, xhr.status));
      };
      xhr.onerror = () => {
        ctx.signal.removeEventListener('abort', onAbort);
        reject(Object.assign(new Error('网络中断'), { code: 'NETWORK' }));
      };
      xhr.onabort = () => reject(Object.assign(new Error('已取消'), { code: 'ABORTED', name: 'AbortError' }));
      xhr.send(file);
    });
  }

  async function runUpload(job, ctx) {
    const extra = job.extra || {};
    if (!extra.file || !extra.dir) {
      throw Object.assign(new Error('任务信息不完整，请重新上传'), { code: 'CANCELLED' });
    }
    let overwrite = extra.overwrite === true;
    for (;;) {
      if (ctx.signal.aborted) {
        throw Object.assign(new Error('已取消'), { code: 'ABORTED', name: 'AbortError' });
      }
      try {
        return await sendUpload(job, ctx, overwrite);
      } catch (e) {
        if (e.code !== 'SFTP_EXISTS') throw e;
        // 同名不预检：多一次 stat 只为了提前 200ms 报错，反而可能和真正写入时
        // 的状态不一致。让服务端回 409，再问用户要不要覆盖。
        const ok = await confirmDialog('文件已存在', `远端已有「${job.name}」，要覆盖它吗？`, '覆盖');
        if (!ok) throw Object.assign(new Error('已跳过（同名）'), { code: 'CANCELLED' });
        overwrite = true;
      }
    }
  }

  /* ── 服务端复制：NAS 上已有的文件直接复制进目标目录 ──
   *
   * 和 upload 的区别只有一个：字节不经过浏览器。所以后端回的是 NDJSON
   * （一行一个事件）——复制可能要跑几分钟，中间必须有真实进度。
   */
  function copyRemote(paths, targetDir) {
    if (!S.sessionId) {
      setStatus('未连接');
      return false;
    }
    const dir = targetDir || S.path;
    if (!dir) {
      setStatus('先打开一个目录再上传');
      return false;
    }
    const list = Array.from(paths || []).filter(Boolean);
    if (!list.length) return false;
    const sessionId = S.sessionId;

    for (const from of list) {
      TransferQueue.enqueue({
        kind: 'copy',
        name: baseName(from),
        size: 0,
        path: dir,
        extra: { from, dir, sessionId },
      });
    }
    setStatus(list.length === 1
      ? `已加入复制队列：${baseName(list[0])}`
      : `已加入复制队列：${list.length} 项`);
    return true;
  }

  async function runCopy(job, ctx) {
    const extra = job.extra || {};
    if (!extra.from || !extra.dir) {
      throw Object.assign(new Error('任务信息不完整，请重新选择'), { code: 'CANCELLED' });
    }
    let overwrite = extra.overwrite === true;
    for (;;) {
      if (ctx.signal.aborted) {
        throw Object.assign(new Error('已取消'), { code: 'ABORTED', name: 'AbortError' });
      }
      try {
        return await sendCopy(job, ctx, overwrite);
      } catch (e) {
        if (e.code !== 'SFTP_EXISTS') throw e;
        const ok = await confirmDialog('目标已存在', `目标目录里已有「${job.name}」，要覆盖它吗？`, '覆盖');
        if (!ok) throw Object.assign(new Error('已跳过（同名）'), { code: 'CANCELLED' });
        overwrite = true;
      }
    }
  }

  async function sendCopy(job, ctx, overwrite) {
    const { from, dir, sessionId } = job.extra || {};
    const r = await fetch(`${BASE}api/sftp/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, from, toDir: dir, overwrite }),
      signal: ctx.signal,
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw fail(j, r.status);
    }

    let done = null;
    const handle = (line) => {
      if (!line) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return; // 半行/坏行：丢掉等下一条，不要因为一行脏数据把整单复制判死
      }
      if (ev.type === 'plan') {
        if (ev.total) ctx.setTotal(ev.total);
        if (ev.skipped) ctx.note(`跳过 ${ev.skipped} 个断开的符号链接`);
      } else if (ev.type === 'progress') {
        if (ev.total) ctx.setTotal(ev.total);
        ctx.progress(ev.got);
      } else if (ev.type === 'done') {
        done = ev;
      } else if (ev.type === 'error') {
        throw fail(ev, 500);
      }
    };

    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        handle(line);
      }
    }
    if (buf.trim()) handle(buf.trim());
    if (!done) throw Object.assign(new Error('复制中断（连接已断开）'), { code: 'NETWORK' });
    return { bytes: done.bytes || 0 };
  }

  TransferQueue.register('down', runDownload);
  TransferQueue.register('save', runSave);
  TransferQueue.register('up', runUpload);
  TransferQueue.register('copy', runCopy);

  /* ── 事件绑定 ───────────────────────────── */

  function bind() {
    el('f-up').onclick = () => S.path && loadDir(parentOf(S.path));
    el('f-refresh').onclick = () => refresh();
    el('f-mkdir').onclick = () => mkdir();
    el('f-newfile').onclick = () => newFile();
    el('f-download').onclick = () => openDownload(S.sel);
    el('f-edit').onclick = () => openEntry(S.sel);
    el('f-rename').onclick = () => rename();
    el('f-chmod').onclick = () => chmod();
    el('f-remove').onclick = () => remove();

    // 上传不会"传到选中的那一行"：目标固定是当前文件夹，来源在弹窗里选
    el('f-upload-btn').onclick = () => window.UploadDialog?.open?.();

    document.querySelectorAll('#f-table thead th').forEach((th) => {
      th.onclick = () => {
        const key = th.dataset.sort;
        if (!key) return;
        if (S.sortKey === key) S.sortDir = -S.sortDir;
        else {
          S.sortKey = key;
          S.sortDir = 1;
        }
        renderRows();
        document.querySelectorAll('#f-table thead th').forEach((n) => n.classList.remove('is-sort'));
        th.classList.add('is-sort');
        th.dataset.dir = S.sortDir > 0 ? 'asc' : 'desc';
      };
    });

    // 拖拽上传：只认文件，目录需要后端支持递归建目录，暂不接
    const drop = el('f-drop');
    let depth = 0;
    drop.addEventListener('dragenter', (ev) => {
      ev.preventDefault();
      depth += 1;
      drop.classList.add('is-drop');
    });
    drop.addEventListener('dragover', (ev) => ev.preventDefault());
    drop.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) drop.classList.remove('is-drop');
    });
    drop.addEventListener('drop', (ev) => {
      ev.preventDefault();
      depth = 0;
      drop.classList.remove('is-drop');
      const files = ev.dataTransfer?.files;
      if (files?.length) uploadFiles(files);
    });

    el('files-expand').onclick = () => setExpanded(!S.expanded);

    // 键盘：Delete 删除、F5 刷新、退格上一级（只在文件面板聚焦时）
    el('files').addEventListener('keydown', (ev) => {
      if (ev.key === 'Delete' && S.sel) {
        ev.preventDefault();
        remove();
      } else if (ev.key === 'F5') {
        ev.preventDefault();
        refresh();
      } else if (ev.key === 'Backspace' && S.path) {
        ev.preventDefault();
        loadDir(parentOf(S.path));
      } else if (ev.key === 'Enter' && S.sel) {
        ev.preventDefault();
        openEntry(S.sel);
      }
    });
    el('files').tabIndex = 0;
  }

  function setExpanded(on) {
    const changed = S.expanded !== on;
    S.expanded = on;
    el('app').classList.toggle('files-open', on);
    el('files-expand').textContent = on ? '⤡' : '⤢';
    el('files-expand').title = on ? '收起文件面板' : '展开文件面板';
    // 高度统一由 layout.js 的 --row-panel 管：不然「展开」会把手动拖出来的
    // 高度冲掉，而手动拖动又会让「收起」回收不了。
    if (changed) window.Layout?.expandPanel?.(on);
    // 终端尺寸变了，xterm 必须重新 fit，否则显示区与 pty 的行列对不上
    setTimeout(() => {
      try {
        doFit();
      } catch { /* ignore */ }
    }, 60);
  }

  bind();
  clear();
  el('files-expand').textContent = '⤢';

  return {
    setSession,
    clear,
    refresh,
    setExpanded,
    /** 编辑器保存后要刷新列表里的大小/时间，也要读当前会话的 sessionId */
    get sessionId() {
      return S.sessionId;
    },
    setStatus,
    download: downloadLocal,
    downloadLocal,
    openDownload,
    saveToNas,
    /** 编辑器新建/保存后，把那一行选中，省得用户再找一遍 */
    reveal(path) {
      const e = S.entries.find((x) => x.path === path);
      if (!e) return false;
      S.sel = e;
      renderRows();
      renderActions();
      const row = document.querySelector(`#f-rows tr[data-path="${CSS.escape(path)}"]`);
      if (row) row.scrollIntoView({ block: 'nearest' });
      return true;
    },
    /** 会话结束后清空面板，避免对着一个死 sessionId 一直报 404 */
    onSessionGone() {
      if (!S.sessionId) return;
      window.FileEditor?.onSessionGone?.();
      clear();
    },
    get path() {
      return S.path;
    },
    /** 上传弹窗要的上下文：往哪传、传到哪、从哪开始浏览 NAS */
    current() {
      return { sessionId: S.sessionId, path: S.path, home: S.home };
    },
    uploadFiles,
    copyRemote,
    /** NAS 文件选择器要列目录；和文件面板用同一套分页拉全量逻辑 */
    listRemote(dir) {
      return listAll(dir);
    },
  };
})();
