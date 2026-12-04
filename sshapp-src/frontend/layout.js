/* 可拖拽布局（0.1.18）
 *
 * 三条边界：
 *   split-col     左栏（信息面板 + 会话）与右侧（终端 + 文件面板）的宽度
 *   split-monitor 左栏内「信息面板 / 会话列表」的高度
 *   split-panel   右侧内「终端 / 文件面板」的高度
 *   split-tree    文件面板内「目录树 / 文件表」的宽度
 *
 * 只改四个尺寸（三个 CSS 变量 + 目录树 width），不碰任何业务状态：
 * 元素 id、接口、快捷键、状态机全部保持原样，所以 UI 测试不需要为新布局改断言。
 *
 * 两个刻意的取舍：
 * 1. 拖动时实时改布局而不是画一条预览线——终端/文件表本来就要跟着变宽变窄，
 *    预览线只能看个位置，反而不知道内容会不会挤爆。
 * 2. 拖动中限制的是「本次拖动能到哪儿」，不是「以后不能再大」：窗口变窄时
 *    存的值保留，窗口拉回来会自动恢复，不会因为一次缩窗把用户的选择丢掉。
 */
(function () {
  const app = document.getElementById('app');
  const layer = document.getElementById('splitters');
  const monitor = document.getElementById('monitor');
  const termWrap = document.querySelector('.terminal-wrap');
  const panel = document.getElementById('panel');
  const tree = document.getElementById('f-tree');
  const tableWrap = document.getElementById('f-drop');
  if (!app || !layer || !monitor || !panel) return;

  const LS_KEY = 'sshapp.layout.v1';

  // 下限：每一块至少还能认出是什么、点得到东西
  const MIN = {
    col: 200,        // 左栏
    mon: 88,         // 信息面板（标题 + 页签）
    panel: 108,      // 文件面板（页签 + 一行工具条）
    tree: 110,       // 目录树
    right: 320,      // 右列整体（终端 + 文件表）不能窄于这个
    session: 132,    // 会话列表
    terminal: 132,   // 终端（含顶栏）
    table: 240,      // 文件表
  };
  // 上限：再大就只是浪费屏幕
  const MAX = { col: 640, mon: 520, panel: 700, tree: 420 };

  /** null = 跟随 CSS（断点/内容决定的默认值） */
  let state = { col: null, mon: null, panel: null, tree: null };
  let panelBeforeExpand = null;

  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(LS_KEY) || '{}');
      for (const k of Object.keys(state)) {
        const v = raw[k];
        if (Number.isFinite(v) && v > 0) state[k] = Math.round(v);
      }
    } catch { /* 坏 JSON 当没存过 */ }
  }
  function save() {
    try {
      const out = {};
      for (const [k, v] of Object.entries(state)) if (v != null) out[k] = v;
      localStorage.setItem(LS_KEY, JSON.stringify(out));
    } catch { /* 隐私模式写不进去，忽略 */ }
  }

  const size = () => ({ w: app.clientWidth, h: app.clientHeight });
  const h = (el) => (el ? Math.round(el.getBoundingClientRect().height) : 0);
  const w = (el) => (el ? Math.round(el.getBoundingClientRect().width) : 0);

  /* ── 夹取：范围随当前窗口大小实时算，不缓存 ── */
  function clampCol(v) {
    const { w: W } = size();
    // 右列要先保住 320px，否则终端只剩几列字符
    const max = Math.max(MIN.col, Math.min(MAX.col, W - MIN.right));
    return Math.round(Math.min(Math.max(v, MIN.col), max));
  }
  function clampMon(v) {
    const { h: H } = size();
    const panelH = h(panel);
    // 会话列表与终端都得留够：两者里更紧的那个决定上限
    const max = Math.max(MIN.mon, Math.min(MAX.mon, H - MIN.session, H - panelH - MIN.terminal));
    return Math.round(Math.min(Math.max(v, MIN.mon), max));
  }
  function clampPanel(v) {
    const { h: H } = size();
    const monH = h(monitor);
    const max = Math.max(MIN.panel, Math.min(MAX.panel, H - monH - MIN.terminal));
    return Math.round(Math.min(Math.max(v, MIN.panel), max));
  }
  function clampTree(v) {
    const avail = w(tableWrap) + w(tree);
    const max = Math.max(MIN.tree, Math.min(MAX.tree, avail - MIN.table));
    return Math.round(Math.min(Math.max(v, MIN.tree), max));
  }

  const CLAMP = { col: clampCol, mon: clampMon, panel: clampPanel, tree: clampTree };
  const VAR = { col: '--col-left', mon: '--row-monitor', panel: '--row-panel' };

  /** 生效值 = 存储值夹到当前窗口允许的范围（窗口变窄不丢用户选择） */
  function eff(kind) {
    if (state[kind] == null) return null;
    return CLAMP[kind](state[kind]);
  }

  function apply() {
    for (const [k, varName] of Object.entries(VAR)) {
      const v = eff(k);
      if (v == null) app.style.removeProperty(varName);
      else app.style.setProperty(varName, `${v}px`);
    }
    if (tree) {
      const t = eff('tree');
      if (t == null) tree.style.removeProperty('width');
      else tree.style.width = `${t}px`;
    }
    place();
  }

  /* ── 分隔条定位：跟着实际渲染结果走，不自己算 grid ── */
  function place() {
    if (layer.hidden) return;
    const ar = app.getBoundingClientRect();
    if (!ar.width || !ar.height) return;

    const leftW = Math.round(monitor.getBoundingClientRect().right - ar.left);
    const monBottom = Math.round(monitor.getBoundingClientRect().bottom - ar.top);
    const panelTop = Math.round(panel.getBoundingClientRect().top - ar.top);

    // 7px 命中区居中压在那 1px 缝隙上
    setRect(hCol, leftW - 3, 0, 7, ar.height);
    setRect(hMon, 0, monBottom - 3, leftW, 7);
    setRect(hPan, leftW, panelTop - 3, Math.max(0, ar.width - leftW), 7);

    const treeVisible = tree && tree.offsetParent !== null && tableWrap && w(tree) > 0;
    if (hTree) {
      hTree.hidden = !treeVisible;
      if (treeVisible) {
        const tr = tree.getBoundingClientRect();
        setRect(hTree, Math.round(tr.right - ar.left) - 3, Math.round(tr.top - ar.top), 7, tr.height);
      }
    }
  }
  function setRect(el, left, top, width, height) {
    if (!el) return;
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.width = `${Math.max(0, Math.round(width))}px`;
    el.style.height = `${Math.max(0, Math.round(height))}px`;
  }

  /* ── 终端重排：拖动时按帧节流，松手再补一次 ── */
  let refitTimer = null;
  let refitAt = 0;
  function refitSoon() {
    if (refitTimer) return;
    const wait = Math.max(0, 70 - (performance.now() - refitAt));
    refitTimer = setTimeout(() => {
      refitTimer = null;
      refitAt = performance.now();
      try { window.SshBridge?.refit?.(); } catch { /* 未连接时忽略 */ }
    }, wait);
  }

  /* ── 拖动 ─────────────────────────────────── */
  let drag = null;

  function startDrag(kind, handle, ev) {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    drag = {
      kind,
      handle,
      x: ev.clientX,
      y: ev.clientY,
      // 起点取实际渲染值：state 为 null 时也要能从当前宽度继续拖
      base: {
        col: w(monitor),
        mon: h(monitor),
        panel: h(panel),
        tree: w(tree),
      }[kind] || 0,
    };
    handle.classList.add('is-active');
    try { handle.setPointerCapture(ev.pointerId); } catch { /* 部分浏览器不支持 */ }
    document.body.classList.add('is-resizing', kind === 'col' || kind === 'tree' ? 'is-resizing-x' : 'is-resizing-y');
  }

  function onMove(ev) {
    if (!drag) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    const horizontal = drag.kind === 'col' || drag.kind === 'tree';
    // 拖的是"那条线"，不是"那个面板"：文件面板的上边界往上走 → 面板变高，
    // 所以它的增量取反；信息面板、左栏、目录树的边界都在自己的右侧/下侧。
    const delta = horizontal ? dx : drag.kind === 'panel' ? -dy : dy;
    const next = CLAMP[drag.kind](drag.base + delta);
    if (state[drag.kind] === next) return;
    state[drag.kind] = next;
    apply();
    refitSoon();
  }

  function endDrag(ev) {
    if (!drag) return;
    drag.handle.classList.remove('is-active');
    try { drag.handle.releasePointerCapture?.(ev.pointerId); } catch { /* ignore */ }
    document.body.classList.remove('is-resizing', 'is-resizing-x', 'is-resizing-y');
    drag = null;
    save();
    refitSoon();
    place();
  }

  /* ── 手柄：拖动 / 键盘 / 双击复位 ─────────── */
  const hCol = document.getElementById('split-col');
  const hMon = document.getElementById('split-monitor');
  const hPan = document.getElementById('split-panel');
  const hTree = document.getElementById('split-tree');
  const HANDLES = [['col', hCol], ['mon', hMon], ['panel', hPan], ['tree', hTree]];

  const STEP = { arrow: 8, shift: 32 };
  for (const [kind, handle] of HANDLES) {
    if (!handle) continue;
    handle.addEventListener('pointerdown', (ev) => startDrag(kind, handle, ev));
    handle.addEventListener('dblclick', (ev) => { ev.preventDefault(); reset(kind); });
    handle.addEventListener('keydown', (ev) => {
      const horizontal = kind === 'col' || kind === 'tree';
      const back = horizontal ? 'ArrowLeft' : 'ArrowUp';
      const fwd = horizontal ? 'ArrowRight' : 'ArrowDown';
      if (ev.key === 'Home') {
        ev.preventDefault();
        reset(kind);
        return;
      }
      if (ev.key !== back && ev.key !== fwd) return;
      ev.preventDefault();
      const step = ev.shiftKey ? STEP.shift : STEP.arrow;
      // 键盘也是"移动那条线"：文件面板的上边界向上 = 面板变高
      const sign = kind === 'panel' ? -1 : 1;
      const cur = eff(kind) ?? (horizontal ? w(kind === 'tree' ? tree : monitor) : h(kind === 'panel' ? panel : monitor));
      state[kind] = CLAMP[kind](cur + sign * (ev.key === fwd ? step : -step));
      apply();
      save();
      refitSoon();
      handle.setAttribute('aria-valuenow', String(state[kind]));
    });
  }

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  /* ── 复位 ─────────────────────────────────── */
  function reset(kind) {
    state[kind] = null;
    panelBeforeExpand = null;
    apply();
    save();
    refitSoon();
  }

  /* ── 展开 / 收起文件面板：高度也走 --row-panel ── */
  function expandPanel(on) {
    if (!on) {
      if (panelBeforeExpand == null) return;
      state.panel = panelBeforeExpand;
      panelBeforeExpand = null;
      apply(); save(); refitSoon();
      return;
    }
    if (panelBeforeExpand != null) return;      // 已经展开过，别把手动调过的高度再顶掉
    const { h: H } = size();
    panelBeforeExpand = eff('panel') ?? h(panel);
    state.panel = clampPanel(Math.min(Math.max(H * 0.48, 260), 460));
    apply(); save(); refitSoon();
  }

  /* ── 尺寸变化：重新定位 + 重新夹取 ─────────── */
  let placeQueued = false;
  function queuePlace() {
    if (placeQueued) return;
    placeQueued = true;
    requestAnimationFrame(() => { placeQueued = false; place(); });
  }

  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => { apply(); refitSoon(); });
    for (const el of [app, monitor, termWrap, panel]) if (el) ro.observe(el);
    // 目录树宽度会被文件面板的显隐/断点改，单独看
    if (tree) ro.observe(tree);
  }
  window.addEventListener('resize', () => { apply(); queuePlace(); refitSoon(); });
  window.addEventListener('orientationchange', () => setTimeout(() => { apply(); place(); }, 120));

  /* 视图/抽屉切换后边界会挪位，脏检查一次就够 */
  document.addEventListener('click', () => queuePlace(), true);

  /* ── 启动 ─────────────────────────────────── */
  load();
  apply();
  // 首帧字体/表格宽度未稳定，再来两拍
  requestAnimationFrame(() => { place(); setTimeout(place, 120); setTimeout(place, 600); });

  window.Layout = {
    expandPanel,
    reset,
    resetAll: () => { for (const k of Object.keys(state)) state[k] = null; panelBeforeExpand = null; apply(); save(); refitSoon(); },
    /** 当前生效尺寸（测试与外部逻辑读取用） */
    sizes: () => ({
      col: w(monitor), mon: h(monitor), panel: h(panel), tree: w(tree),
      saved: { ...state },
    }),
    place,
  };
})();
