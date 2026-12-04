/* 上传弹窗：两种来源，一个目标。
 *
 * 「上传」最容易被误解的两件事，这里都写死：
 *   ① 传到哪 —— 永远是**当前打开的文件夹**（标题里写着），和"选中了哪一行"
 *      无关。用户选中一个目录再点上传，期待的是"传到这里"，但按选中项跳转
 *      会让人莫名其妙传错地方，所以不这么做；
 *   ② 传什么 —— 本机上的文件，或者 NAS 上本来就有的文件。后者常见于
 *      "安装包在 /vol1/downloads，我想把它复制到当前目录"，先下载再上传
 *      等于让同一份字节在 NAS 和电脑之间跑两遍。
 *
 * 本机文件走 HTTP raw body（files.js 的 up 队列），NAS 文件走服务端复制
 * （copy 队列）。两条路都进同一个传输队列，用户看到的是同一份进度列表。
 */
'use strict';

window.UploadDialog = (() => {
  const enc = encodeURIComponent;
  const el = (id) => document.getElementById(id);

  const S = {
    open: false,
    src: 'local',
    sessionId: null,
    dir: null,          // 目标目录（打开弹窗那一刻的当前文件夹）
    home: null,
    local: [],          // 待上传的 File
    nas: new Map(),     // path -> entry（已选中的 NAS 条目）
    nasDir: null,
    loading: false,
    seq: 0,             // 列表请求令牌：快速翻目录时丢弃过期的响应
  };

  /* NAS 页签的起点。NAS 上用户数据的实际位置是 /vol1/1000（家目录只是
   * /home/xxx 那种壳子，装东西都在这儿），所以默认从这里开始找。
   *
   * 不记"上次浏览到哪"：默认目录要可预期，每次打开都落在同一个地方；
   * 记上次位置的结果是同一句"默认 /vol1/1000"在某些时候不生效，反而更难解释。
   * 换台机器多半没有这个路径，listDir 里会回落一次 home，不把错误摊给用户。
   */
  const DEFAULT_NAS_DIR = '/vol1/1000';

  function fmtSize(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
    return `${(v / 1024 ** 3).toFixed(2)} GB`;
  }

  function msg(text, kind = '') {
    const box = el('up-msg');
    box.textContent = text || '';
    box.className = `up-msg${kind ? ` is-${kind}` : ''}`;
  }

  /* ── 本机文件 ───────────────────────────── */

  function addLocal(files) {
    const seen = new Set(S.local.map((f) => `${f.name}|${f.size}|${f.lastModified}`));
    for (const f of Array.from(files || [])) {
      const key = `${f.name}|${f.size}|${f.lastModified}`;
      if (seen.has(key)) continue;
      seen.add(key);
      S.local.push(f);
    }
    renderLocal();
  }

  function renderLocal() {
    const box = el('up-local-list');
    if (!S.local.length) {
      const li = document.createElement('li');
      li.className = 'up-empty';
      li.textContent = '还没有选择文件。点上面的「选择文件…」，或者把文件拖到这个框里。';
      box.replaceChildren(li);
      updateSum();
      return;
    }
    box.replaceChildren(...S.local.map((f, i) => {
      const li = document.createElement('li');
      li.className = 'up-item';

      const name = document.createElement('span');
      name.className = 'up-name';
      name.textContent = f.name;
      name.title = f.name;

      const size = document.createElement('span');
      size.className = 'up-size';
      size.textContent = fmtSize(f.size);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'up-del';
      del.title = '移除';
      del.setAttribute('aria-label', `移除 ${f.name}`);
      del.textContent = '×';
      del.onclick = () => {
        S.local.splice(i, 1);
        renderLocal();
      };

      li.append(name, size, del);
      return li;
    }));
    updateSum();
  }

  /* ── NAS 文件 ───────────────────────────── */

  function api(path, extra = '') {
    const u = `${BASE}api/sftp/${path}?sessionId=${enc(S.sessionId)}${extra}`;
    return fetch(u).then(async (r) => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);
      return j;
    });
  }

  async function listDir(dir, isFallback = false) {
    const token = ++S.seq;
    S.loading = true;
    const list = el('up-nas-list');
    list.replaceChildren(placeholder('加载中…'));
    try {
      // 和文件面板共用一份分页逻辑：目录大时后端会分页，这里翻完
      const out = [];
      let cursor = '';
      for (let i = 0; i < 30; i += 1) {
        const j = await api('list', `&path=${enc(dir)}&limit=1000${cursor ? `&cursor=${enc(cursor)}` : ''}`);
        if (token !== S.seq) return;
        out.push(...(j.entries || []));
        if (!j.nextCursor) break;
        cursor = j.nextCursor;
      }
      S.nasDir = dir;
      renderNas(out);
    } catch (e) {
      if (token !== S.seq) return;
      // 默认目录只在这台 NAS 上存在；换成别的 Linux 主机时回落一次 home，
      // 否则一打开页签就是"打不开这个目录：No such file"，看着像功能坏了
      if (!isFallback && dir === DEFAULT_NAS_DIR && S.home && S.home !== dir) {
        listDir(S.home, true);
        return;
      }
      S.nasDir = null;
      el('up-nas-list').replaceChildren(placeholder(`打不开这个目录：${e.message}`));
    } finally {
      if (token === S.seq) S.loading = false;
    }
  }

  function placeholder(text) {
    const p = document.createElement('p');
    p.className = 'placeholder up-empty';
    p.textContent = text;
    return p;
  }

  function renderNas(entries) {
    const list = el('up-nas-list');
    if (!entries.length) {
      list.replaceChildren(placeholder('这个目录是空的。'));
    } else {
      list.replaceChildren(...entries.map(rowOf));
    }
    renderNasCrumbs();
    updateSum();
  }

  function rowOf(e) {
    const row = document.createElement('div');
    const picked = S.nas.has(e.path);
    row.className = 'up-row' + (picked ? ' is-sel' : '');
    row.dataset.path = e.path;

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'up-cb';
    cb.checked = picked;
    cb.title = e.type === 'dir' ? '选中这个目录' : '选中这个文件';
    cb.onclick = (ev) => {
      ev.stopPropagation();
      toggle(e);
    };

    const ico = document.createElement('span');
    ico.className = `fi fi-${e.type}${e.broken ? ' is-broken' : ''}`;

    const name = document.createElement('span');
    name.className = 'up-row-name';
    name.textContent = e.name;
    name.title = e.path;

    const size = document.createElement('span');
    size.className = 'up-row-size';
    size.textContent = e.type === 'dir' ? '目录' : fmtSize(e.size);

    row.append(cb, ico, name, size);
    row.onclick = () => {
      if (e.type === 'dir') listDir(e.path);
      else toggle(e);
    };
    return row;
  }

  function toggle(e) {
    if (S.nas.has(e.path)) S.nas.delete(e.path);
    else S.nas.set(e.path, e);
    const row = document.querySelector(`#up-nas-list .up-row[data-path="${CSS.escape(e.path)}"]`);
    if (row) {
      row.classList.toggle('is-sel', S.nas.has(e.path));
      const cb = row.querySelector('.up-cb');
      if (cb) cb.checked = S.nas.has(e.path);
    }
    updateSum();
  }

  function renderNasCrumbs() {
    const box = el('up-nas-crumbs');
    box.replaceChildren();
    if (!S.nasDir) return;

    const root = document.createElement('button');
    root.type = 'button';
    root.className = 'crumb';
    root.textContent = '/';
    root.title = '根目录';
    root.onclick = () => listDir('/');
    box.appendChild(root);

    let acc = '';
    const parts = S.nasDir.split('/').filter(Boolean);
    parts.forEach((part, i) => {
      acc += `/${part}`;
      const target = acc;
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '/';
        box.appendChild(sep);
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'crumb' + (i === parts.length - 1 ? ' is-current' : '');
      b.textContent = part;
      b.title = target;
      b.onclick = () => listDir(target);
      box.appendChild(b);
    });
    box.scrollLeft = box.scrollWidth;
  }

  /* ── 汇总 / 提交 ────────────────────────── */

  function selectedList() {
    return S.src === 'local' ? S.local : [...S.nas.values()];
  }

  function updateSum() {
    const box = el('up-sum');
    if (S.src === 'local') {
      const size = S.local.reduce((n, f) => n + (f.size || 0), 0);
      box.textContent = S.local.length ? `${S.local.length} 个文件 · ${fmtSize(size)}` : '还没选文件';
      return;
    }
    if (!S.nas.size) {
      box.textContent = '还没选文件';
      return;
    }
    const size = [...S.nas.values()].reduce((n, e) => n + (e.type === 'dir' ? 0 : e.size || 0), 0);
    box.textContent = `${S.nas.size} 项 · ${fmtSize(size)}（NAS 内复制，不经过本机）`;
  }

  function switchSrc(src) {
    S.src = src === 'nas' ? 'nas' : 'local';
    for (const b of document.querySelectorAll('.up-tab')) {
      b.classList.toggle('is-active', b.dataset.src === S.src);
    }
    el('up-local').hidden = S.src !== 'local';
    el('up-nas').hidden = S.src !== 'nas';
    msg('');
    updateSum();
    if (S.src === 'nas' && !S.nasDir) {
      listDir(DEFAULT_NAS_DIR);
    }
  }

  function submit() {
    if (S.src === 'local') {
      if (!S.local.length) {
        msg('先选文件：点「选择文件…」，或者把文件拖进来。', 'err');
        return;
      }
      const n = S.local.length;
      const ok = window.FilesPanel?.uploadFiles?.(S.local, S.dir);
      if (!ok) {
        msg('没有可用的会话，请重连后再试。', 'err');
        return;
      }
      window.FilesPanel?.setStatus?.(n === 1
        ? `已加入上传队列：${S.local[0].name}`
        : `已加入上传队列：${n} 个文件`);
      close();
      return;
    }

    if (!S.nas.size) {
      msg('先在左边勾选要复制的文件或目录。', 'err');
      return;
    }
    const list = [...S.nas.keys()];
    const ok = window.FilesPanel?.copyRemote?.(list, S.dir);
    if (!ok) {
      msg('没有可用的会话，请重连后再试。', 'err');
      return;
    }
    window.FilesPanel?.setStatus?.(list.length === 1
      ? `已加入复制队列：${list[0].split('/').pop()}`
      : `已加入复制队列：${list.length} 项`);
    close();
  }

  /* ── 开 / 关 ────────────────────────────── */

  function open() {
    const cur = window.FilesPanel?.current?.();
    if (!cur || !cur.sessionId) {
      window.FilesPanel?.setStatus?.('未连接：先连上一台主机再上传');
      return;
    }
    if (!cur.path) {
      window.FilesPanel?.setStatus?.('先打开一个目录再上传');
      return;
    }

    S.sessionId = cur.sessionId;
    S.dir = cur.path;          // 目标在此刻锁定：弹窗开着时切换列表也不影响
    S.home = cur.home || null;
    S.local = [];
    S.nas.clear();
    S.nasDir = null;
    S.seq += 1;                // 让上一次打开时的在途请求作废

    el('up-dst').textContent = cur.path;
    el('up-dst').title = cur.path;
    el('f-file').value = '';
    msg('');
    renderLocal();
    el('up-nas-list').replaceChildren();
    renderNasCrumbs();
    el('upload-modal').hidden = false;
    S.open = true;
    switchSrc('local');
    setTimeout(() => el('up-start')?.focus(), 30);
  }

  function close() {
    el('upload-modal').hidden = true;
    S.open = false;
    S.local = [];
    S.nas.clear();
    msg('');
  }

  /* ── 绑定 ───────────────────────────────── */

  function bind() {
    for (const b of document.querySelectorAll('.up-tab')) {
      b.onclick = () => switchSrc(b.dataset.src);
    }

    el('up-choose').onclick = () => el('f-file').click();
    el('f-file').onchange = (ev) => {
      addLocal(ev.target.files);
      ev.target.value = ''; // 允许连续选同一个文件
      if (S.local.length) msg('');
    };

    // 拖到弹窗里也算：从资源管理器拖起来的手不会想再点一次"选择文件"
    const local = el('up-local');
    let depth = 0;
    local.addEventListener('dragenter', (ev) => {
      ev.preventDefault();
      depth += 1;
      local.classList.add('is-drop');
    });
    local.addEventListener('dragover', (ev) => ev.preventDefault());
    local.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) local.classList.remove('is-drop');
    });
    local.addEventListener('drop', (ev) => {
      ev.preventDefault();
      depth = 0;
      local.classList.remove('is-drop');
      const files = ev.dataTransfer?.files;
      if (files?.length) {
        addLocal(files);
        msg('');
      }
    });

    el('up-nas-up').onclick = () => {
      if (!S.nasDir) return;
      const i = S.nasDir.lastIndexOf('/');
      listDir(i <= 0 ? '/' : S.nasDir.slice(0, i));
    };
    el('up-nas-refresh').onclick = () => S.nasDir && listDir(S.nasDir);

    el('up-start').onclick = submit;
    el('up-cancel').onclick = () => close();
    el('upload-modal').onclick = (ev) => {
      if (ev.target === el('upload-modal')) close();
    };

    document.addEventListener('keydown', (ev) => {
      if (!S.open) return;
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        close();
      }
    }, true);
  }

  bind();

  return { open, close, get isOpen() { return S.open; }, get dir() { return S.dir; } };
})();
