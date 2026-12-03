/* 远程文本编辑器（M4-05）。
 *
 * 双击文件面板里的文件直接打开，Ctrl+S 保存，Esc 关闭。
 *
 * 刻意不用 CodeMirror/ACE：本项目没有构建步骤，也不该为一个弹窗引入几百 KB
 * 的 vendor。textarea + 行号槽已经够用，而且原生撤销栈（Ctrl+Z）是免费的——
 * 自己实现编辑区最容易丢的就是这个。
 *
 * 保存走"带版本号的覆盖"：打开时拿到的 hash 一起提交，服务端比对不上就回
 * 409，由用户选择重载还是强制覆盖。这样既不会静默覆盖同事的修改，也不至于
 * 一冲突就丢掉自己敲的十分钟。
 */
'use strict';

window.FileEditor = (() => {
  const enc = encodeURIComponent;
  const el = (id) => document.getElementById(id);

  const EOL_TEXT = { lf: 'LF', crlf: 'CRLF', cr: 'CR' };
  const EOL_HINT = { lf: 'Unix 换行', crlf: 'Windows 换行', cr: '旧 Mac 换行' };

  const S = {
    open: false,
    path: null,
    name: '',
    text: '',
    base: null,      // 打开时远端内容的 sha256，保存时作为版本号
    meta: null,
    dirty: false,
    saving: false,
    lines: 0,
  };

  /* ── 小工具 ─────────────────────────────── */

  function fmtSize(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
    return `${(v / 1024 ** 2).toFixed(2)} MB`;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function baseName(p) {
    if (!p || p === '/') return '/';
    const i = p.lastIndexOf('/');
    return p.slice(i + 1);
  }

  function sessionId() {
    return window.FilesPanel?.sessionId || '';
  }

  async function getJson(route, extra = '') {
    const r = await fetch(`${BASE}api/sftp/${route}?sessionId=${enc(sessionId())}${extra}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw fail(j, r.status);
    return j;
  }

  async function postJson(route, body) {
    const r = await fetch(`${BASE}api/sftp/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw fail(j, r.status);
    return j;
  }

  function fail(j, status) {
    const e = new Error(j.message || `HTTP ${status}`);
    e.code = j.code || 'HTTP_ERROR';
    e.extra = j;
    return e;
  }

  function toast(text) {
    if (window.FilesPanel?.setStatus) window.FilesPanel.setStatus(text);
  }

  /* ── 渲染 ───────────────────────────────── */

  function setMsg(text, tone = '') {
    const node = el('ed-msg');
    node.textContent = text || '';
    node.className = `ed-msg${tone ? ` is-${tone}` : ''}`;
  }

  function renderHead() {
    el('ed-name').textContent = S.name;
    el('ed-path').textContent = S.path || '';
    el('ed-path').title = S.path || '';
  }

  function renderGutter(force = false) {
    const value = el('ed-text').value;
    let lines = 0;
    for (let i = 0; i < value.length; i += 1) if (value.charCodeAt(i) === 10) lines += 1;
    lines += 1;
    if (!force && lines === S.lines) return;
    S.lines = lines;
    const nums = new Array(lines);
    for (let i = 0; i < lines; i += 1) nums[i] = i + 1;
    el('ed-nums').textContent = nums.join('\n');
    el('ed-gutter').style.setProperty('--digits', String(String(lines).length));
    syncScroll();
  }

  function syncScroll() {
    const ta = el('ed-text');
    el('ed-nums').style.transform = `translateY(${-ta.scrollTop}px)`;
  }

  function renderCursor() {
    if (!S.open) return;
    const ta = el('ed-text');
    // 焦点不在编辑区时（例如点了确认框），selectionStart 可能被浏览器归零，
    // 拿它算行列会突然跳成"行 1"。保留最后一次真实位置更符合直觉。
    if (document.activeElement !== ta) return;
    const pos = ta.selectionStart ?? 0;
    const value = ta.value;
    let line = 1;
    let last = -1;
    for (;;) {
      const i = value.indexOf('\n', last + 1);
      if (i === -1 || i >= pos) break;
      line += 1;
      last = i;
    }
    const lineStart = value.lastIndexOf('\n', pos - 1) + 1;
    const col = pos - lineStart + 1;
    el('ed-cursor').textContent = `行 ${line}，列 ${col}`;
  }

  function syncSaveBtn() {
    const btn = el('ed-save');
    btn.disabled = !S.dirty || S.saving;
    btn.textContent = S.saving ? '保存中…' : '保存';
  }

  function renderMeta() {
    if (!S.meta) {
      el('ed-meta').textContent = '';
      return;
    }
    const m = S.meta;
    const bits = [
      m.encodingLabel || String(m.encoding || '').toUpperCase(),
      EOL_TEXT[m.eol] || 'LF',
    ];
    if (m.bom) bits.push('BOM');
    bits.push(`${fmtSize(m.size)}${S.dirty ? ' · 未保存' : ''}`, `${S.lines} 行`, m.mode ? `权限 ${m.mode}` : '');
    el('ed-meta').textContent = bits.filter(Boolean).join(' · ');
    el('ed-meta').title = `修改时间 ${fmtTime(m.mtime)}${m.warn ? `\n${m.warn}` : ''}`;
  }

  function renderAll({ forceGutter = true } = {}) {
    renderHead();
    renderGutter(forceGutter);
    renderMeta();
    renderCursor();
    syncSaveBtn();
  }

  function showConflict(e) {
    const when = fmtTime(e.extra?.currentMtime);
    el('ed-conflict-text').textContent = `远端文件在 ${when} 被修改过（可能是在终端里改的）。直接用当前内容保存会覆盖那次修改。`;
    el('ed-conflict').hidden = false;
  }

  function hideConflict() {
    el('ed-conflict').hidden = true;
  }

  /* ── 打开 / 读取 ────────────────────────── */

  async function load(path, { quiet = false } = {}) {
    if (!sessionId()) {
      toast('未连接会话，无法读取文件');
      return;
    }
    if (!quiet) setMsg('正在读取…');
    const j = await getJson('read-text', `&path=${enc(path)}`);
    S.path = j.path;
    S.name = j.name || baseName(j.path);
    S.text = j.text;
    S.base = j.hash;
    S.meta = j;
    S.dirty = false;
    S.lines = 0;

    el('ed-text').value = j.text;
    el('ed-text').scrollTop = 0;
    el('ed-text').scrollLeft = 0;
    el('editor-modal').hidden = false;
    S.open = true;
    hideConflict();
    renderAll({ forceGutter: true });
    setMsg(j.warn ? `已打开（${j.warn}）` : '', j.warn ? 'warn' : '');

    const ta = el('ed-text');
    ta.focus();
    ta.setSelectionRange(0, 0);
    renderCursor();
    setTimeout(() => { ta.focus(); renderCursor(); }, 30);
  }

  async function open(entry) {
    if (!entry || !entry.path) return;
    if (entry.type === 'dir') return;
    try {
      await load(entry.path);
    } catch (e) {
      if (e.code === 'SFTP_BINARY') {
        const ok = await confirmDialog('这是二进制文件', `${e.message}。要下载到本地打开吗？`, '下载');
        if (ok) downloadNative(entry);
        return;
      }
      if (e.code === 'SFTP_TOO_LARGE') {
        const ok = await confirmDialog('文件太大', `${e.message}。要下载到本地打开吗？`, '下载');
        if (ok) downloadNative(entry);
        return;
      }
      if (e.code === 'SFTP_UNSUPPORTED' || e.code === 'SFTP_IS_DIR') {
        toast(`无法编辑：${e.message}`);
        return;
      }
      toast(`打开失败：${e.message}`);
    }
  }

  function downloadNative(entry) {
    const url = `${BASE}api/sftp/download?sessionId=${enc(sessionId())}&path=${enc(entry.path)}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = entry.name || baseName(entry.path);
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(`已交给浏览器下载：${a.download}`);
  }

  /* ── 保存 ───────────────────────────────── */

  async function save({ force = false } = {}) {
    if (!S.open || S.saving) return;
    const ta = el('ed-text');
    const value = ta.value;
    if (!force && value === S.text) {
      setMsg('没有需要保存的修改');
      return;
    }
    S.saving = true;
    syncSaveBtn();
    setMsg(force ? '正在覆盖远端文件…' : '正在保存…');
    try {
      const r = await postJson('write-text', {
        sessionId: sessionId(),
        path: S.path,
        text: value,
        encoding: S.meta?.encoding,
        bom: S.meta?.bom === true,
        eol: S.meta?.eol,
        baseHash: S.base,
        force,
      });
      S.text = value;
      S.base = r.hash;
      S.meta = { ...S.meta, size: r.size, mtime: r.mtime, mode: r.mode, hash: r.hash };
      S.dirty = false;
      hideConflict();
      renderGutter();
      renderMeta();
      syncSaveBtn();
      setMsg(`已保存 · ${fmtSize(r.size)} · ${fmtTime(r.mtime)}`, 'ok');
      window.FilesPanel?.refresh?.();
    } catch (e) {
      if (e.code === 'SFTP_CONFLICT') {
        showConflict(e);
        setMsg('保存被拒绝：远端文件已被修改', 'warn');
      } else {
        setMsg(`保存失败：${e.message}`, 'err');
      }
    } finally {
      S.saving = false;
      syncSaveBtn();
    }
  }

  async function reload() {
    if (!S.open) return;
    if (S.dirty) {
      const ok = await confirmDialog('重新加载', '将从远端重新读取，未保存的修改会丢失。继续？', '丢弃并重载');
      if (!ok) return;
    }
    try {
      await load(S.path, { quiet: true });
      setMsg('已从远端重新加载', 'ok');
    } catch (e) {
      setMsg(`重新加载失败：${e.message}`, 'err');
    }
  }

  /* ── 关闭 ───────────────────────────────── */

  async function close({ force = false } = {}) {
    if (!S.open) return;
    if (!force && S.dirty) {
      const ok = await confirmDialog('放弃修改？', `「${S.name}」有未保存的修改，关闭后会丢失。`, '放弃修改');
      if (!ok) return;
    }
    S.open = false;
    S.path = null;
    S.text = '';
    S.base = null;
    S.meta = null;
    S.dirty = false;
    S.saving = false;
    hideConflict();
    el('editor-modal').hidden = true;
    el('ed-text').value = '';
    el('ed-nums').textContent = '';
    setMsg('');
    try {
      document.getElementById('files')?.focus();
    } catch { /* ignore */ }
  }

  /* ── 事件 ───────────────────────────────── */

  function onInput() {
    S.dirty = el('ed-text').value !== S.text;
    renderGutter();
    renderMeta();
    syncSaveBtn();
    renderCursor();
  }

  // Tab 插入两个空格。直接改 value 会清空原生撤销栈，所以优先用 insertText。
  function insertText(text) {
    const ta = el('ed-text');
    if (document.activeElement !== ta) return false;
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, text);
    } catch {
      ok = false;
    }
    if (!ok) {
      const start = ta.selectionStart;
      ta.setRangeText(text, start, ta.selectionEnd, 'end');
      onInput();
    }
    return true;
  }

  function bind() {
    el('ed-save').onclick = () => save();
    el('ed-reload').onclick = () => reload();
    el('ed-reload2').onclick = () => reload();
    el('ed-force').onclick = () => save({ force: true });
    el('ed-close').onclick = () => close();
    el('ed-download').onclick = () => {
      if (S.path) downloadNative({ path: S.path, name: S.name });
    };

    const ta = el('ed-text');
    ta.addEventListener('input', onInput);
    ta.addEventListener('scroll', syncScroll, { passive: true });
    ta.addEventListener('keyup', renderCursor);
    ta.addEventListener('focus', renderCursor);
    ta.addEventListener('click', renderCursor);
    ta.addEventListener('select', renderCursor);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Tab') {
        ev.preventDefault();
        insertText('  ');
        return;
      }
      if (ev.key === 'Enter') {
        // 自动保持缩进：写 YAML / Shell 时非常省事，也不会帮倒忙
        const value = ta.value;
        const start = ta.selectionStart;
        const lineStart = value.lastIndexOf('\n', start - 1) + 1;
        const indent = (value.slice(lineStart, start).match(/^[ \t]*/) || [''])[0];
        if (indent) {
          ev.preventDefault();
          insertText(`\n${indent}`);
        }
      }
    });

    // Ctrl/Cmd+S 与 Esc：绑在弹窗上，避免和终端的快捷键打架
    el('editor-modal').addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') {
        ev.preventDefault();
        ev.stopPropagation();
        save();
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        // 必须阻止冒泡：app.js 在 document 上也监听 Esc 用于关确认框。
        // 不拦的话，"有改动时按 Esc"会先弹出确认框，紧接着被同一个
        // 按键事件当成"关闭确认框"，用户看到的是弹窗一闪而过、什么都没问。
        ev.stopPropagation();
        close();
      }
    });

    // 点遮罩关闭（有脏数据会先问）
    el('editor-modal').addEventListener('mousedown', (ev) => {
      if (ev.target === el('editor-modal')) close();
    });
  }

  bind();

  return {
    open,
    close,
    save,
    reload,
    isOpen: () => S.open,
    /** 会话结束时强制关掉，否则保存会对着一个死 sessionId 报 404 */
    onSessionGone() {
      if (S.open) close({ force: true });
    },
    get path() {
      return S.path;
    },
    get dirty() {
      return S.dirty;
    },
  };
})();
