/**
 * M3-02 命令输入框：终端下方的一条独立输入线。
 *
 * 为什么不复用 xterm 自己的输入：xterm 的键盘事件是"逐字节转发"，做不了
 * 历史浏览和补全；而把两者混在一起，最容易出的问题是全屏程序（vim / less）
 * 里按键被输入框吃掉。所以这里的原则是——**监听只挂在 input 上**，
 * document 级只留一个 Ctrl+` 开关，xterm 的键一个都不拦。
 */
(function () {
  const el = (id) => document.getElementById(id);
  const bar = el('cmd-bar');
  const input = el('cmd-input');
  const pop = el('cmd-pop');
  const promptEl = el('cmd-prompt');
  const ghostEl = el('cmd-ghost');
  const mirrorEl = el('cmd-mirror');
  if (!bar || !input || !pop) return;

  // 应用可能挂在网关前缀下（/app/sshapp/），也可能本地直接跑在 /
  const BASE = location.pathname.startsWith('/app/sshapp') ? '/app/sshapp/' : '/';
  const LS_KEY = 'sshapp.cmdhist.v1';
  // #8：输入预览的开关。默认桌面开、移动端关（软键盘上"灰字预演"既占位置
  // 又容易被误认为已输入的内容）。'off' / 'always' 可手工覆盖。
  const LS_GHOST = 'sshapp.cmdghost.v1';
  const GHOST_DELAY_MS = 220;
  const LS_LIMIT = 300;
  const POP_LIMIT = 200;
  // 后端 SFTP 单次调用最长 15s，前端不能让用户干等这么久没有反馈
  const COMPLETE_TIMEOUT_MS = 6000;

  let sessionId = null;
  let history = [];        // 新 → 旧
  let histIndex = -1;      // -1 = 正在编辑新命令
  let draft = '';          // 翻历史前记下的半截命令
  let remoteLoaded = false;
  let home = null;         // 远端家目录（realpath('.')），供 ~ 展开与提示
  let cwd = null;          // P1-D：相对路径基准；null = 用 home
  let completeSeq = 0;
  let items = [];
  let sel = 0;
  let pendingToken = '';
  let pendingKind = '';
  let pendingRange = null;   // 后端给的替换区间 [start, end)
  let controller = null;     // 在途补全请求，可取消
  // #8：输入预览（ghost）。和补全请求分开两个序号/控制器：预览"错一次"只是
  // 灰字闪一下，不该把用户主动按的那次 Tab 结果冲掉，反之亦然。
  let ghostSeq = 0;
  let ghostTimer = null;
  let ghostController = null;
  let ghostText = '';
  let composing = false;
  let ghostPref = 'auto';
  try { ghostPref = localStorage.getItem(LS_GHOST) || 'auto'; } catch { /* 隐私模式 */ }

  /* ── 工作目录（P1-D） ─────────────────────── */

  /** 纯词法归一化：消解 . / ..，越界直接停在根，不依赖远端往返。 */
  function normalizeCwd(p) {
    const out = [];
    for (const part of String(p || '').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') { out.pop(); continue; }
      out.push(part);
    }
    return `/${out.join('/')}`;
  }

  function renderCwd() {
    const n = el('cmd-cwd');
    if (!n) return;
    // cwd 恰好等于家目录时显示 ~/，和"未跟踪到 cwd"用同一个视觉
    const atHome = !cwd || (home && cwd === normalizeCwd(home));
    n.textContent = atHome ? '~/' : cwd;
    n.title = atHome
      ? `相对路径以家目录 ${home || '（待获取）'} 为准；在终端里直接敲 cd 需 shell 开启 OSC 7 才会同步`
      : `相对路径以 ${cwd} 为准（~ 始终展开为家目录 ${home || '未获取'}）`;
  }

  /**
   * 只跟踪「整行就是一条 cd」的输入框命令。管道 / && / ; 里的 cd 不作为依据：
   * 那些行里 shell 的最终目录未必等于这条 cd，猜错比不跟随更烦人。
   * 用户在 xterm 里直接敲的 cd 这里看不到，除非 shell 配了 OSC 7（app.js 消费）。
   */
  function trackCwd(line) {
    const s = String(line || '').trim();
    const m = /^cd(?:[ \t]+(.*))?$/.exec(s);
    if (!m) return;
    const arg = (m[1] || '').trim();
    if (arg === '-') return;              // cd - 依赖 OLDPWD，状态未知
    const base = cwd || home;
    if (!arg || arg === '~' || arg.startsWith('~/')) {
      cwd = home ? normalizeCwd(home + arg.slice(1)) : null;
    } else if (arg.startsWith('/')) {
      cwd = normalizeCwd(arg);
    } else if (base) {
      cwd = normalizeCwd(`${base}/${arg}`);
    } else {
      cwd = null;
    }
    renderCwd();
  }

  /* ── 本地历史 ─────────────────────────────── */

  function loadLocal() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter((s) => typeof s === 'string') : [];
    } catch {
      return [];
    }
  }

  function saveLocal(list) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(list.slice(0, LS_LIMIT)));
    } catch { /* 隐私模式写不了，历史只在本次页面里有效 */ }
  }

  function remember(line) {
    const s = String(line || '').trim();
    if (!s) return;
    history = [s, ...history.filter((x) => x !== s)].slice(0, LS_LIMIT);
    saveLocal(history);
    histIndex = -1;
    draft = '';
  }

  /** 远端历史只拉一次；拉不到（没有 .bash_history）就当本地历史用。 */
  async function pullRemote() {
    if (remoteLoaded || !sessionId) return;
    remoteLoaded = true;
    try {
      const r = await fetch(
        `${BASE}api/shell/history?sessionId=${encodeURIComponent(sessionId)}&limit=200`,
        { headers: { 'X-Requested-With': 'fetch' } },
      );
      if (!r.ok) return;
      const j = await r.json();
      // 历史接口顺带带回 home：cd ~ 与输入栏提示都要用，setSession 时主动拉一次
      if (typeof j.home === 'string' && j.home.startsWith('/')) {
        home = j.home;
        if (!cwd) renderCwd();
      }
      const seen = new Set(history);
      for (const line of j.history || []) {
        if (typeof line === 'string' && line.trim() && !seen.has(line)) {
          seen.add(line);
          history.push(line);
        }
      }
      history = history.slice(0, LS_LIMIT);
    } catch { /* 忽略：历史是增强，不是必需 */ }
  }

  /* ── 发送 ─────────────────────────────────── */

  function sendLine(line) {
    const text = String(line ?? '');
    if (!sessionId || !text.trim()) return false;
    // 多行（粘贴进来的脚本）按行发，每行补一个回车：一次写一大段会让
    // shell 的 readline 把 \n 当成"补全/执行"以外的东西，行为不直观。
    const payload = `${text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').join('\r')}\r`;
    const ok = window.SshBridge?.input(payload, sessionId);
    Promise.resolve(ok).then((done) => {
      if (!done) window.SshBridge?.note('[命令] 会话已断开，命令没有发出', 33);
    });
    remember(text);
    trackCwd(text);
    return true;
  }

  function submit() {
    const line = input.value;
    if (!line.trim()) return;
    if (sendLine(line)) {
      input.value = '';
      closePop();
      clearGhost();
      histIndex = -1;
      draft = '';
    }
  }

  /* ── 历史浏览 ─────────────────────────────── */

  function histPrev() {
    if (!history.length) return;
    void pullRemote();
    if (histIndex === -1) draft = input.value;
    if (histIndex < history.length - 1) histIndex += 1;
    input.value = history[histIndex] || '';
    input.setSelectionRange(input.value.length, input.value.length);
    clearGhost();
    scheduleGhost();
  }

  function histNext() {
    if (histIndex === -1) return;
    histIndex -= 1;
    input.value = histIndex < 0 ? draft : history[histIndex];
    input.setSelectionRange(input.value.length, input.value.length);
    clearGhost();
    scheduleGhost();
  }

  /* ── 补全 ─────────────────────────────────── */

  /* ── 输入预览（#8） ─────────────────────────
   * 只做"灰字预演"，不做自动弹窗：候选浮层一旦自己冒出来，Enter 的语义就从
   * "发送"变成了"选中候选"，敲完命令顺手回车会发出一条半截命令。灰字不参与
   * 输入、不抢焦点，Enter 仍是发送，Tab 才落实——和原有交互完全兼容。
   * 数据侧也克制：路径只读"显式 Tab 列过的目录"缓存，不会为每次按键打 SFTP。
   */

  function ghostEnabled() {
    if (ghostPref === 'off') return false;
    if (ghostPref === 'always') return true;
    return !document.body.classList.contains('is-mobile');
  }

  function clearGhost() {
    ghostText = '';
    if (!ghostEl) return;
    ghostEl.hidden = true;
    ghostEl.textContent = '';
  }

  /** 连环调用（会话切换/收起输入栏）：定时器、在途请求、显示一起清掉。 */
  function resetGhost() {
    clearTimeout(ghostTimer);
    ghostTimer = null;
    ghostSeq += 1;
    ghostController?.abort();
    ghostController = null;
    clearGhost();
  }

  /** 用镜面元素量文本宽度：字体回退/字距由浏览器自己算，比 canvas 靠谱。 */
  function textWidth(s) {
    if (!mirrorEl) return 0;
    mirrorEl.textContent = s;
    return mirrorEl.offsetWidth;
  }

  function showGhost(rest) {
    if (!ghostEl || !rest) { clearGhost(); return; }
    const cs = getComputedStyle(input);
    const left = (parseFloat(cs.borderLeftWidth) || 0)
      + (parseFloat(cs.paddingLeft) || 0)
      + textWidth(input.value)
      - (input.scrollLeft || 0);
    ghostText = rest;
    ghostEl.textContent = rest;
    ghostEl.style.left = `${Math.max(0, left)}px`;
    ghostEl.hidden = false;
  }

  function scheduleGhost() {
    clearTimeout(ghostTimer);
    ghostTimer = null;
    if (!ghostEnabled() || !sessionId) { clearGhost(); return; }
    ghostTimer = setTimeout(() => { ghostTimer = null; void autoPreview(); }, GHOST_DELAY_MS);
  }

  async function autoPreview() {
    if (!ghostEnabled() || !sessionId || composing) { clearGhost(); return; }
    if (!pop.hidden) { clearGhost(); return; }          // 用户正在选候选，别再叠一层
    if (input.selectionStart !== input.selectionEnd) { clearGhost(); return; }
    const line = input.value;
    const cursor = input.selectionStart ?? line.length;
    // 只预览"正在敲的这个词"：行尾是空格说明这个词刚敲完，预览整个目录没有意义
    if (!line.trim() || cursor !== line.length || /\s$/.test(line)) { clearGhost(); return; }

    const seq = ++ghostSeq;
    ghostController?.abort();
    const ac = new AbortController();
    ghostController = ac;
    const timer = setTimeout(() => ac.abort(), COMPLETE_TIMEOUT_MS);
    let j = null;
    try {
      const r = await fetch(`${BASE}api/shell/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
        signal: ac.signal,
        // 预览不带历史：它只影响排序，而预览只关心"公共前缀"，省一次序列化
        body: JSON.stringify({ sessionId, line, cursor, cwd: cwd || '', auto: true }),
      });
      if (!r.ok) return;
      j = await r.json();
    } catch {
      return;
    } finally {
      clearTimeout(timer);
    }
    if (seq !== ghostSeq) return;
    // 请求飞行期间用户又敲了/移了光标：这份结果已经没用了
    if (input.value !== line || (input.selectionStart ?? line.length) !== cursor) return;
    // 目录没被显式 Tab 列过时后端直接跳过——这是"没预览"，不是"没匹配"，不提示
    if (!j || j.skipped) { clearGhost(); return; }

    // preview 是"Tab 一次能落到的位置"：多候选是公共前缀，单候选是它自己
    const preview = typeof j.preview === 'string' ? j.preview : '';
    const start = Number.isFinite(j.start) ? j.start : line.length - String(j.token || '').length;
    const end = Number.isFinite(j.end) ? j.end : line.length;
    if (!preview || start < 0 || end !== line.length) { clearGhost(); return; }
    const typed = line.slice(start, end);
    // 只有"顺着当前输入往后延长"才值得预演；大小写纠正/换成别的词会让人误会
    if (!preview.startsWith(typed) || preview.length <= typed.length) { clearGhost(); return; }
    showGhost(preview.slice(typed.length));
  }

  function closePop() {
    pop.hidden = true;
    pop.innerHTML = '';
    items = [];
    sel = 0;
    pendingRange = null;
    clearGhost();
  }

  function setState(text) {
    const n = el('cmd-state');
    if (n) n.textContent = String(text || '');
  }

  function paintPop() {
    const shown = items.slice(0, POP_LIMIT);
    pop.innerHTML = '';
    // P1-H：浮层打开时 Enter 是"选中候选"，和"Enter 发送"的直觉冲突。
    // 保持这个语义（选完再按一次 Enter 才发），但把键位明说出来，并给
    // "直接发送"一个安全出口（Ctrl/Shift+Enter，见下面的 keydown）。
    const hint = document.createElement('div');
    hint.className = 'cmd-pop-hint';
    hint.textContent = 'Tab/↑↓ 切换 · Enter 选中 · 再按 Enter 发送 · Ctrl+Enter 直接发送 · Esc 取消';
    pop.appendChild(hint);
    shown.forEach((it, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cmd-pop-item' + (i === sel ? ' is-sel' : '') + (it.isDir ? ' is-dir' : '');
      const name = document.createElement('span');
      name.className = 'cmd-pop-name';
      name.textContent = it.name;
      b.appendChild(name);
      // P1-F：历史/快捷命令里的"别名型"命令（PATH 里没有）会带一行来源提示，
      // 让人一眼看出它是从哪来的、最近怎么用的，而不是一个凭空的命令名。
      if (it.hint && it.hint !== it.name) {
        const note = document.createElement('span');
        note.className = 'cmd-pop-note';
        note.textContent = it.hint;
        note.title = it.hint;
        b.appendChild(note);
      }
      // P2-G：alias / 函数是用户自己定义的命令名；子命令与选项不打标签
      // （它们就在提示行里，标一个「子命令」只是噪音）。
      const tagText = it.isDir ? '目录'
        : it.source === 'quick' ? '快捷'
          : it.source === 'history' ? '历史'
            : it.source === 'alias' ? '别名'
              : it.source === 'function' ? '函数' : '';
      if (tagText) {
        const tag = document.createElement('span');
        tag.className = 'cmd-pop-tag';
        tag.textContent = tagText;
        b.appendChild(tag);
      }
      // mousedown 而不是 click：input 先失焦会把 pop 关掉，click 根本到不了
      b.addEventListener('mousedown', (e) => {
        e.preventDefault();
        sel = i;
        apply();
      });
      pop.appendChild(b);
    });
    pop.hidden = shown.length === 0;
    const cur = pop.querySelector('.is-sel');
    cur?.scrollIntoView({ block: 'nearest' });
  }

  function apply() {
    const it = items[sel];
    if (!it) return false;
    const cur = input.value;
    const token = pendingToken || '';
    // 后端给了 [start,end) 就按它替换；没有这两个字段时退回"行尾词"的旧行为
    const start = pendingRange?.start ?? (cur.length - token.length);
    const end = pendingRange?.end ?? cur.length;
    const tail = cur.slice(end);
    // 命令补完习惯性补一个空格；行中后面还有内容时不塞，交给用户自己敲。
    // 子命令（git com → commit）与选项（--ver → --version）同样不带结尾 /，
    // 按"非路径"处理即可。
    const space = !it.isDir && pendingKind !== 'path' && !tail ? ' ' : '';
    const insert = it.text + space;
    input.value = cur.slice(0, start) + insert + tail;
    const caret = start + insert.length;
    closePop();
    input.focus();
    input.setSelectionRange(caret, caret);
    scheduleGhost();
    return true;
  }

  async function complete() {
    if (!sessionId) return;
    const line = input.value;
    const cursor = input.selectionStart ?? line.length;
    const seq = ++completeSeq;
    // 上一次还没回来就又按 Tab：直接取消，别让多个 readdir 挤在同一条 SFTP 通道上
    controller?.abort();
    controller = new AbortController();
    const ac = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, COMPLETE_TIMEOUT_MS);
    setState('补全中…');
    let j = null;
    try {
      const r = await fetch(
        `${BASE}api/shell/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          signal: ac.signal,
          // P1-F：历史由前端带上——刚在 PTY 里发过的命令还没落到远端
          // .bash_history，只有浏览器这份（本地 + 远端合并）是最新的。
          // 服务端会再夹一次条数与单行长度。
          body: JSON.stringify({ sessionId, line, cursor, cwd: cwd || '', history: history.slice(0, 300) }),
        },
      );
      if (!r.ok) {
        if (seq === completeSeq) setState('补全暂不可用');
        return;
      }
      j = await r.json();
    } catch {
      if (seq === completeSeq) setState(timedOut ? '补全超时，可直接输入' : '补全暂不可用');
      return;
    } finally {
      clearTimeout(timer);
    }
    if (seq !== completeSeq) return;              // 用户改了输入 / 又按了一次 Tab
    if (input.value !== line || (input.selectionStart ?? line.length) !== cursor) return;
    // P1-B：目录/命令表被硬上限截断时明确提示，别让用户以为"没有这个命令"
    const tooMany = !!j.truncated;
    setState(tooMany ? '候选过多，请多输入几个字符' : '');

    const list = Array.isArray(j.items) ? j.items : [];
    pendingToken = j.token ?? '';
    pendingKind = j.kind || '';
    pendingRange = Number.isFinite(j.start) && Number.isFinite(j.end)
      ? { start: j.start, end: j.end } : null;
    if (!list.length) {
      setState(tooMany ? '候选过多，请多输入几个字符' : '无匹配');
      closePop();
      return;
    }
    if (list.length === 1) {
      items = list;
      sel = 0;
      apply();
      return;
    }
    // P1-O：多候选时先延长到公共前缀再让人选（bash 的直觉）。只延长共有的
    // 部分，不直接落成某一个候选——延长错了只多按一次删除，落错了要退整段。
    const common = typeof j.common === 'string' ? j.common : '';
    const rStart = pendingRange?.start ?? (line.length - pendingToken.length);
    const rEnd = pendingRange?.end ?? line.length;
    const typed = input.value.slice(rStart, rEnd);
    // 长度变长，或只是大小写被纠正（`SYS` → `sys`），都值得回写
    if (common && (common.length > typed.length || (common.length === typed.length && common !== typed))) {
      const tail = input.value.slice(rEnd);
      input.value = input.value.slice(0, rStart) + common + tail;
      const caret = rStart + common.length;
      input.setSelectionRange(caret, caret);
      pendingRange = { start: rStart, end: caret };
      pendingToken = common;
    }
    items = list;
    sel = 0;
    paintPop();
  }

  /** 一次 Tab 的语义：浮层已开就循环选中，否则请求补全。移动端工具条复用它。 */
  function tab(shift = false) {
    if (!pop.hidden && items.length) {
      sel = shift ? (sel - 1 + items.length) % items.length : (sel + 1) % items.length;
      paintPop();
      return;
    }
    complete();
  }

  /* ── 事件 ─────────────────────────────────── */

  input.addEventListener('keydown', (e) => {
    if (composing) return;                       // 输入法组字中的键交给输入法
    // 光标一动，灰字的位置就不再是"文本末尾"，先撤掉（行尾的情况会重新算）
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
      clearGhost();
    }
    // 全屏程序（vim/less/top）里这条输入线不该被使用，但也不禁止——用户
    // 明确点进来就是要发键，禁掉反而碍事。这里只做键位分流。
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey) {
      e.preventDefault();
      if (!pop.hidden && items.length) { apply(); return; }
      submit();
      return;
    }
    if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey)) {
      // P1-H：浮层开着时想"按 Enter 就发"，用 Ctrl/Shift+Enter 跳过候选应用。
      // 不改普通 Enter 的语义，是为了避免 `cd /et<Tab>` 后一按 Enter 就把
      // 半截命令发出去。
      e.preventDefault();
      closePop();
      submit();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      tab(e.shiftKey);
      return;
    }
    if (e.key === 'ArrowUp') {
      if (!pop.hidden && items.length) {
        e.preventDefault();
        sel = (sel - 1 + items.length) % items.length;
        paintPop();
        return;
      }
      e.preventDefault();
      histPrev();
      return;
    }
    if (e.key === 'ArrowDown') {
      if (!pop.hidden && items.length) {
        e.preventDefault();
        sel = (sel + 1) % items.length;
        paintPop();
        return;
      }
      e.preventDefault();
      histNext();
      return;
    }
    if (e.key === 'Escape') {
      if (!pop.hidden) {
        e.preventDefault();
        e.stopPropagation();   // 别让 ESC 再触发外面的关窗/断连
        closePop();
      }
      return;
    }
    if (e.key === 'c' && e.ctrlKey && !input.value) {
      // 空输入框上 Ctrl+C = 给远端发一个中断，和终端里的直觉一致
      e.preventDefault();
      window.SshBridge?.input('\x03', sessionId);
    }
  });

  input.addEventListener('input', () => {
    if (!pop.hidden) closePop();
    setState('');
    // 输入已经在变：取消在途补全，既释放连接，也不让旧候选回来覆盖新内容
    completeSeq += 1;
    controller?.abort();
    // 旧的灰字此刻已经和输入内容对不上了，先撤掉，等防抖再算新的
    clearGhost();
    scheduleGhost();
  });

  // 中文/日文输入法拼字过程中不要预览：拼音字母不是命令，预览会一路乱跳
  input.addEventListener('compositionstart', () => { composing = true; clearGhost(); });
  input.addEventListener('compositionend', () => { composing = false; scheduleGhost(); });

  input.addEventListener('blur', () => {
    clearGhost();
    // 点候选是 mousedown，不会走到这里；延时关是为了让点击有机会完成
    setTimeout(() => { if (pop.hidden === false && document.activeElement !== input) closePop(); }, 120);
  });

  el('cmd-run')?.addEventListener('click', submit);
  const completeBtn = el('cmd-complete');
  // mousedown + preventDefault：和候选项同理，避免点按钮让输入框失焦、软键盘收起
  completeBtn?.addEventListener('mousedown', (e) => { e.preventDefault(); tab(); });
  completeBtn?.addEventListener('click', (e) => { if (e.detail === 0) tab(); });
  el('cmd-hist')?.addEventListener('click', () => {
    histPrev();
    input.focus();
  });

  /** 显隐：终端区多一行，用户能自己决定要不要 */
  function setVisible(on) {
    bar.hidden = !on;
    el('btn-cmd')?.classList.toggle('is-on', on);
    if (on) input.focus();
    else {
      completeSeq += 1;
      controller?.abort();
      resetGhost();
      setState('');
      closePop();
    }
  }

  el('cmd-hide')?.addEventListener('click', () => setVisible(false));
  el('btn-cmd')?.addEventListener('click', () => {
    if (bar.hidden) {
      if (!sessionId) {
        window.SshBridge?.note('[命令] 先连接一台主机', 33);
        return;
      }
      setVisible(true);
    } else {
      setVisible(false);
    }
  });

  // 唯一的 document 级监听：Ctrl+` 开关。不拦其它任何键。
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && (e.key === '`' || e.code === 'Backquote')) {
      e.preventDefault();
      if (bar.hidden) el('btn-cmd')?.click();
      else setVisible(false);
    }
  });

  /* ── 对外 ─────────────────────────────────── */

  window.CmdInput = {
    setSession(id, host) {
      sessionId = id || null;
      remoteLoaded = false;
      cwd = null;                 // 不继承上一个会话/主机的工作目录
      home = null;
      resetGhost();
      renderCwd();
      input.disabled = !sessionId;
      promptEl.textContent = sessionId ? '>' : '–';
      promptEl.title = host ? `${host.username || ''}@${host.host || ''}` : '';
      input.placeholder = sessionId
        ? '输入命令，Enter 发送 · ↑↓ 历史 · Tab 补全 · 相对路径看左侧目录'
        : '未连接：先在左侧选择一台主机';
      if (sessionId) {
        history = loadLocal();
        histIndex = -1;
        void pullRemote();        // 提前拿 home（cd ~ 与 cwd 标签需要），历史一并就绪
        setVisible(true);
      } else {
        setVisible(false);
        closePop();
      }
    },
    onSessionGone() {
      sessionId = null;
      cwd = null;
      home = null;
      resetGhost();
      renderCwd();
      input.disabled = true;
      promptEl.textContent = '–';
      input.placeholder = '会话已结束，重新连接后可继续使用';
      setVisible(false);
      closePop();
    },
    /** 供快捷命令等内部调用：把一条命令发到当前会话 */
    send: sendLine,
    history: () => history.slice(),
    /** 移动端工具条 / 补全按钮走同一个入口，避免另造一套状态 */
    tab,
    complete,
    /** 移动端工具条复用同一个入口，避免另一套显隐状态 */
    toggle: () => el('btn-cmd')?.click(),
    isVisible: () => !bar.hidden,
    /** #8：输入预览是否启用（桌面默认开、移动端默认关，localStorage 可覆盖） */
    ghostEnabled,
    /** P1-D：OSC 7 / 外部同步过来的工作目录；传 null 回到家目录基准 */
    setCwd(p) {
      cwd = p && String(p).startsWith('/') ? normalizeCwd(String(p)) : null;
      renderCwd();
    },
    cwd: () => cwd,
    home: () => home,
  };
})();
