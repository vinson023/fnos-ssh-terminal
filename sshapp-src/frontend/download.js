/* 下载弹窗：先问"存哪儿"，再决定走哪条路。
 *
 * 之前只有一个按钮，点了就直接 a.download —— 文件进了浏览器的下载目录，
 * 页面既拿不到路径也管不了重名，用户回头只能去文件管理器里翻（"我刚刚
 * 下载的文件呢？"）。这里把落点摆到台面上：
 *
 *   NAS 上   → POST /api/sftp/save-to-nas，服务端读远端流写 NAS 磁盘，
 *              完成后返回**绝对路径**，直接写进传输记录，可点一下复制。
 *  这台电脑 → 还是浏览器下载（受浏览器沙箱限制，页面永远拿不到真实路径），
 *              所以文案只说"系统「下载」文件夹"，不假装知道。
 *
 * 默认记住上次选的落点：连着下几个文件时不该每次都重选。
 */
'use strict';

window.DownloadDialog = (() => {
  const el = (id) => document.getElementById(id);
  const LS_TARGET = 'sshapp.dl.target.v1';
  const LS_DIR = 'sshapp.dl.dir.v1';

  const S = {
    open: false,
    entry: null,
    target: 'nas',
    dir: '',
    defaultDir: '',
    sharedOk: true,     // 默认的 @appshare 目录是否真的可写
    loaded: false,
  };

  function lsGet(k) {
    try { return localStorage.getItem(k); } catch { return null; }
  }

  function lsSet(k, v) {
    try { localStorage.setItem(k, v); } catch { /* 私密模式：记不住也不影响下载 */ }
  }

  function msg(text, kind = '') {
    const box = el('dl-msg');
    box.textContent = text || '';
    box.className = `up-msg${kind ? ` is-${kind}` : ''}`;
  }

  function fmtSize(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
    return `${(v / 1024 ** 3).toFixed(2)} GB`;
  }

  function syncTarget() {
    const nas = S.target === 'nas';
    el('dl-t-nas').checked = nas;
    el('dl-t-local').checked = !nas;
    el('dl-t-nas').closest('.dl-opt').classList.toggle('is-active', nas);
    el('dl-t-local').closest('.dl-opt').classList.toggle('is-active', !nas);
    el('dl-dir-row').hidden = !nas;
    el('dl-start').textContent = nas ? '保存到 NAS' : '下载到电脑';
    // 目录已经在输入框里写着，这里只说结论，不重复一长串路径
    el('dl-sum').textContent = nas ? '不经过这台电脑' : '→ 系统「下载」文件夹';
  }

  /** 目录在 NAS 上不存在时服务端会建；这里只挡明显的空值与相对路径。
   *  Windows 开发机的 `D://dir` 必须原样透传——补一个前导斜杠会变成
   *  `/D://dir`，服务端解析后落在允许根之外，直接 400。 */
  function normalizeDir(v) {
    const s = String(v || '').trim();
    if (!s) return '';
    if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\')) return s.replace(/[\\/]+$/, '') || s;
    const t = s.replace(/\/+$/, '') || '/';
    return t.startsWith('/') ? t : `/${t}`;
  }

  async function loadDefaultDir() {
    if (S.loaded) return S.defaultDir;
    try {
      const r = await fetch(`${BASE}api/sftp/save-dir`);
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.dir) {
        S.defaultDir = j.dir;
        S.sharedOk = j.writable !== false;
      }
    } catch {
      // 拿不到就用空值：输入框仍然是可编辑的，用户可以自己填
    }
    S.loaded = true;
    if (!S.defaultDir) S.defaultDir = '/vol1/@appshare/sshapp/downloads';
    return S.defaultDir;
  }

  async function open(entry) {
    if (!entry || entry.type === 'dir') return false;
    const cur = window.FilesPanel?.current?.();
    if (!cur || !cur.sessionId) {
      window.FilesPanel?.setStatus?.('未连接：先连上一台主机再下载');
      return false;
    }

    S.entry = entry;
    S.open = true;
    el('dl-name').textContent = entry.name;
    el('dl-name').title = entry.name;
    msg('');

    const remembered = lsGet(LS_TARGET);
    S.target = remembered === 'local' ? 'local' : 'nas';
    const def = await loadDefaultDir();
    S.dir = normalizeDir(lsGet(LS_DIR)) || def;
    el('dl-dir').value = S.dir;

    syncTarget();
    // 共享目录不可写时（重装/换机），真实落点已经换成兜底目录，
    // 必须说一句，否则用户会以为文件去了 /vol1/@appshare
    if (!S.sharedOk) msg(`NAS 共享目录不可写，已改用 ${S.dir}`, 'warn');
    el('download-modal').hidden = false;
    setTimeout(() => el('dl-start').focus(), 30);
    return true;
  }

  function close() {
    el('download-modal').hidden = true;
    S.open = false;
    S.entry = null;
    msg('');
  }

  function start() {
    const entry = S.entry;
    if (!entry) return;

    if (S.target === 'local') {
      const ok = window.FilesPanel?.downloadLocal?.(entry);
      if (!ok) {
        msg('没有可用的会话，请重连后再试。', 'err');
        return;
      }
      lsSet(LS_TARGET, 'local');
      close();
      return;
    }

    const dir = normalizeDir(el('dl-dir').value);
    if (!dir) {
      msg('先填一个 NAS 上的保存目录，例如 /vol1/@appshare/sshapp/downloads。', 'err');
      el('dl-dir').focus();
      return;
    }
    S.dir = dir;
    lsSet(LS_TARGET, 'nas');
    lsSet(LS_DIR, dir);

    const ok = window.FilesPanel?.saveToNas?.(entry, dir);
    if (!ok) {
      msg('没有可用的会话，请重连后再试。', 'err');
      return;
    }
    close();
  }

  function bind() {
    el('dl-t-nas').onchange = () => { S.target = 'nas'; syncTarget(); };
    el('dl-t-local').onchange = () => { S.target = 'local'; syncTarget(); };
    el('dl-dir-reset').onclick = () => {
      el('dl-dir').value = S.defaultDir;
      S.dir = S.defaultDir;
      syncTarget();
      msg('');
    };
    el('dl-dir').oninput = () => {
      S.dir = normalizeDir(el('dl-dir').value);
      syncTarget();
    };
    el('dl-cancel').onclick = () => close();
    el('dl-start').onclick = () => start();

    el('download-modal').addEventListener('click', (ev) => {
      if (ev.target === el('download-modal')) close();
    });
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && S.open) {
        ev.stopPropagation();
        close();
      }
    });
  }

  bind();

  return { open, close, state: () => ({ ...S }) };
})();
