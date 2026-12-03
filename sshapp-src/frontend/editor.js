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

  /* 超过这个长度就不着色了。正则是线性的，2 MiB 也能跑，但每敲一个字都重刷
     一遍整篇会让输入明显发涩；而这么大的文件基本是日志，也没什么好着色的。 */
  const HL_MAX = 200 * 1024;

  const HL_KEY = 'sshapp.editor.hl';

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
    // 新建：还没写到远端，首次保存走 create-text 而不是 write-text
    isNew: false,
    dir: null,
    lang: 'plain',
    hlOn: localStorage.getItem(HL_KEY) !== '0',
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
    // 着色层要跟着横向一起滚：长行不折行，只同步纵坐标会从第一个长行开始错位
    el('ed-hl-code').style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
  }

  /* ── 语法高亮 ───────────────────────────── */

  function hlActive() {
    return S.hlOn && S.lang !== 'plain' && el('ed-text').value.length <= HL_MAX;
  }

  function renderHighlight() {
    const ta = el('ed-text');
    const box = el('ed-code');
    const code = el('ed-hl-code');
    const on = hlActive();
    box.classList.toggle('no-hl', !on);
    if (!on) {
      // 清空而不是留着上一次的内容：否则关掉高亮后滚动，底下的彩色文字会露出来
      if (code.textContent) code.textContent = '';
      return;
    }
    let html = window.Highlight.render(ta.value, S.lang);
    // pre 的末尾换行不一定撑出一行，而 textarea 里光标能停在那一行上，
    // 补一个换行让两层的行数严格对齐
    if (ta.value.endsWith('\n')) html += '\n';
    code.innerHTML = html;
    syncScroll();
  }

  // 每次输入都重排整篇会掉帧；40ms 足够吞掉连续键入，又不至于让人看出延迟
  let hlTimer = null;
  function scheduleHighlight() {
    clearTimeout(hlTimer);
    hlTimer = setTimeout(renderHighlight, 40);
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
    // 新文件即使还是空的也能保存——否则用户建完一个空配置就得先乱敲一个字符
    btn.disabled = (!S.dirty && !S.isNew) || S.saving;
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
    const langName = window.Highlight?.label?.(S.lang) || '';
    if (langName) bits.push(S.lang === 'plain' ? '纯文本' : (hlActive() ? langName : `${langName}·未着色`));
    bits.push(`${fmtSize(m.size)}${S.dirty ? ' · 未保存' : ''}`, `${S.lines} 行`, m.mode ? `权限 ${m.mode}` : '');
    el('ed-meta').textContent = bits.filter(Boolean).join(' · ');
    el('ed-meta').title = `修改时间 ${fmtTime(m.mtime)}${m.warn ? `\n${m.warn}` : ''}`;
  }

  function syncHlBtn() {
    const btn = el('ed-hl-btn');
    if (!btn) return;
    const usable = S.lang !== 'plain';
    btn.disabled = !usable;
    btn.setAttribute('aria-pressed', hlActive() ? 'true' : 'false');
    btn.title = !usable
      ? '这个文件没有可用的高亮规则'
      : el('ed-text').value.length > HL_MAX
        ? `文件超过 ${fmtSize(HL_MAX)}，已自动关闭高亮`
        : (S.hlOn ? '关闭语法高亮' : '开启语法高亮');
  }

  function renderAll({ forceGutter = true } = {}) {
    renderHead();
    renderGutter(forceGutter);
    renderHighlight();
    renderMeta();
    renderCursor();
    syncSaveBtn();
    syncHlBtn();
  }

  function showConflict(e) {
    const text = el('ed-conflict-text');
    if (e.code === 'SFTP_EXISTS' || S.isNew) {
      // 新建撞名：没有"重新加载"可言，只有覆盖或改名
      text.textContent = `「${S.name}」已经存在（可能刚被别人创建）。覆盖会清空它的内容。`;
      el('ed-reload2').hidden = true;
    } else {
      text.textContent = `远端文件在 ${fmtTime(e.extra?.currentMtime)} 被修改过（可能是在终端里改的）。直接用当前内容保存会覆盖那次修改。`;
      el('ed-reload2').hidden = false;
    }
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
    S.isNew = false;
    S.dir = null;
    S.lang = window.Highlight?.langFor?.(j.path) || 'plain';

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

  /* ── 新建文件 ─────────────────────────────
   * 先打开一个空编辑器，Ctrl+S 才真正落盘。这样用户建完又反悔时，远端不会
   * 留下一个 0 字节的垃圾文件——"点了取消却多了个空文件"是最招人烦的交互。
   */

  function askNewFile(dir) {
    if (!sessionId()) {
      toast('未连接会话，无法新建文件');
      return;
    }
    S.dir = dir || '/';
    el('nf-dir').textContent = S.dir;
    el('nf-name').value = '';
    el('nf-err').textContent = '';
    el('newfile-modal').hidden = false;
    setTimeout(() => el('nf-name').focus(), 20);
  }

  function closeNewFileModal() {
    el('newfile-modal').hidden = true;
    el('nf-err').textContent = '';
  }

  function submitNewFile() {
    const err = el('nf-err');
    const name = el('nf-name').value.trim();
    if (!name) {
      err.textContent = '请输入文件名';
      return;
    }
    if (name.includes('/')) {
      err.textContent = '文件名里不能包含 “/”，目录请用上方面包屑切换';
      return;
    }
    if (name === '.' || name === '..') {
      err.textContent = `“${name}” 不是合法的文件名`;
      return;
    }
    const dir = S.dir || '/';
    closeNewFileModal();
    openBlank(dir, name);
  }

  function openBlank(dir, name) {
    const d = dir === '/' ? '' : dir.replace(/\/+$/, '');
    S.open = true;
    S.isNew = true;
    S.dir = dir;
    S.path = `${d}/${name}`;
    S.name = name;
    S.text = '';
    S.base = null;
    S.meta = {
      encoding: 'utf8', encodingLabel: 'UTF-8', eol: 'lf', bom: false,
      size: 0, mtime: null, mode: '644',
    };
    S.dirty = false;
    S.lines = 0;
    S.lang = window.Highlight?.langFor?.(name) || 'plain';

    const ta = el('ed-text');
    ta.value = '';
    ta.scrollTop = 0;
    ta.scrollLeft = 0;
    el('editor-modal').hidden = false;
    hideConflict();
    renderAll();
    setMsg('新文件：按 Ctrl+S 保存后才会写进远端', 'warn');
    ta.focus();
    ta.setSelectionRange(0, 0);
    renderCursor();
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
    // 新文件即使一个字符都没改也算"有内容要写"——否则建不出空文件
    if (!force && !S.isNew && value === S.text) {
      setMsg('没有需要保存的修改');
      return;
    }
    const wasNew = S.isNew;
    S.saving = true;
    syncSaveBtn();
    setMsg(wasNew ? (force ? '正在覆盖同名文件…' : '正在创建…') : (force ? '正在覆盖远端文件…' : '正在保存…'));
    try {
      const r = wasNew
        ? await postJson('create-text', {
          sessionId: sessionId(),
          dir: S.dir,
          name: S.name,
          text: value,
          encoding: S.meta?.encoding,
          bom: false,
          eol: S.meta?.eol,
          force,
        })
        : await postJson('write-text', {
          sessionId: sessionId(),
          path: S.path,
          text: value,
          encoding: S.meta?.encoding,
          bom: S.meta?.bom === true,
          eol: S.meta?.eol,
          baseHash: S.base,
          force,
        });

      S.isNew = false;
      S.dir = null;
      S.path = r.path;
      S.name = r.name || baseName(r.path);
      S.lang = window.Highlight?.langFor?.(r.path) || S.lang;
      S.text = value;
      S.base = r.hash;
      S.meta = {
        ...S.meta,
        size: r.size,
        mtime: r.mtime,
        mode: r.mode,
        hash: r.hash,
        encoding: r.encoding || S.meta?.encoding,
        eol: r.eol || S.meta?.eol,
      };
      S.dirty = false;
      hideConflict();
      renderAll();
      setMsg(`${wasNew ? '已创建' : '已保存'} · ${fmtSize(r.size)} · ${fmtTime(r.mtime)}`, 'ok');
      window.FilesPanel?.refresh?.();
      // 新建成功后把光标定位到新文件上，否则用户还得自己在列表里找
      if (wasNew) setTimeout(() => window.FilesPanel?.reveal?.(r.path), 120);
    } catch (e) {
      if (e.code === 'SFTP_CONFLICT' || e.code === 'SFTP_EXISTS') {
        showConflict(e);
        setMsg(e.code === 'SFTP_EXISTS' ? '创建被拒绝：同名文件已存在' : '保存被拒绝：远端文件已被修改', 'warn');
      } else {
        setMsg(`${wasNew ? '创建' : '保存'}失败：${e.message}`, 'err');
      }
    } finally {
      S.saving = false;
      syncSaveBtn();
    }
  }

  async function reload() {
    if (!S.open) return;
    if (S.isNew) {
      setMsg('新文件还没保存，远端没有可重新加载的内容', 'warn');
      return;
    }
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
    S.isNew = false;
    S.dir = null;
    S.lang = 'plain';
    hideConflict();
    closeNewFileModal();
    el('editor-modal').hidden = true;
    el('ed-text').value = '';
    el('ed-nums').textContent = '';
    el('ed-hl-code').textContent = '';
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
    syncHlBtn();
    scheduleHighlight();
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

    el('ed-hl-btn').onclick = () => {
      S.hlOn = !S.hlOn;
      try { localStorage.setItem(HL_KEY, S.hlOn ? '1' : '0'); } catch { /* 隐私模式下写不了，忽略 */ }
      renderHighlight();
      renderMeta();
      syncHlBtn();
    };

    el('nf-cancel').onclick = () => closeNewFileModal();
    el('nf-ok').onclick = () => submitNewFile();
    el('nf-name').addEventListener('input', () => { el('nf-err').textContent = ''; });
    el('nf-name').addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        submitNewFile();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        // 同编辑器：app.js 在 document 上也监听 Esc，不拦会连带关掉别的弹窗
        ev.stopPropagation();
        closeNewFileModal();
      }
    });
    el('newfile-modal').addEventListener('mousedown', (ev) => {
      if (ev.target === el('newfile-modal')) closeNewFileModal();
    });

    const ta = el('ed-text');
    ta.addEventListener('input', onInput);
    ta.addEventListener('scroll', syncScroll, { passive: true });
    // 输入法组合期间把文字还给 textarea：着色层里字是透明的，
    // 不切回来的话中文候选窗对应的那串下划线文字会看不见
    ta.addEventListener('compositionstart', () => el('ed-code').classList.add('is-composing'));
    ta.addEventListener('compositionend', () => {
      el('ed-code').classList.remove('is-composing');
      renderHighlight();
    });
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
    /** 文件面板「新建文件」调用：dir 是当前目录 */
    newFile: askNewFile,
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
    get lang() {
      return S.lang;
    },
    get isNew() {
      return S.isNew;
    },
  };
})();
