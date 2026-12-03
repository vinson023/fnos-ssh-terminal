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
    el('f-upload-btn').classList.toggle('is-busy', S.busy);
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
      else download(e);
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

  function download(entry) {
    if (!entry || entry.type === 'dir') return;
    if (!S.sessionId) {
      setStatus('未连接');
      return;
    }

    if ((entry.size || 0) > DIRECT_DOWNLOAD_OVER) {
      nativeDownload(entry.path, entry.name);
      setStatus(`已交给浏览器下载（${fmtSize(entry.size)}）`);
      // 也记一条，否则历史里会缺一次"我明明下过"
      TransferQueue.enqueue({
        kind: 'down',
        name: entry.name,
        size: entry.size || 0,
        path: entry.path,
        note: '交给浏览器下载',
        run: () => ({ bytes: entry.size || 0, browser: true }),
      });
      return;
    }

    TransferQueue.enqueue({
      kind: 'down',
      name: entry.name,
      size: entry.size || 0,
      path: entry.path,
      extra: { sessionId: S.sessionId, size: entry.size || 0 },
    });
    setStatus(`已加入下载队列：${entry.name}`);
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
    return { bytes: got };
  }

  function uploadFiles(fileList) {
    if (!S.sessionId) {
      setStatus('未连接');
      return;
    }
    if (!S.path) {
      setStatus('先打开一个目录再上传');
      return;
    }
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const dir = S.path;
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

  TransferQueue.register('down', runDownload);
  TransferQueue.register('up', runUpload);

  /* ── 事件绑定 ───────────────────────────── */

  function bind() {
    el('f-up').onclick = () => S.path && loadDir(parentOf(S.path));
    el('f-refresh').onclick = () => refresh();
    el('f-mkdir').onclick = () => mkdir();
    el('f-newfile').onclick = () => newFile();
    el('f-download').onclick = () => download(S.sel);
    el('f-edit').onclick = () => openEntry(S.sel);
    el('f-rename').onclick = () => rename();
    el('f-chmod').onclick = () => chmod();
    el('f-remove').onclick = () => remove();

    el('f-file').onchange = (ev) => {
      uploadFiles(ev.target.files);
      ev.target.value = ''; // 允许连续选同一个文件
    };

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
    S.expanded = on;
    el('app').classList.toggle('files-open', on);
    el('files-expand').textContent = on ? '⤡' : '⤢';
    el('files-expand').title = on ? '收起文件面板' : '展开文件面板';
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
    download,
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
  };
})();
