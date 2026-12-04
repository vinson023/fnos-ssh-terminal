/* M4-06 移动端短边适配。
 *
 * CSS 负责形状，这里负责"能不能用"：短边判定、抽屉/底部面板、虚拟键盘
 * 控制键、软键盘弹出后的可视口高度，以及 xterm 行列数同步。
 *
 * 关键约束：工具条按键必须抢在 pointerdown 处理。等 click 再发，iOS 已经
 * 把焦点从 xterm 的隐藏 textarea 挪到按钮上，软键盘会先收起来再弹一次。
 */
'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const mq = window.matchMedia(
    '(max-width: 767px), (max-width: 1024px) and (max-height: 540px)',
  );

  const bar = $('vk-bar');
  const scrim = $('mobile-scrim');
  const sessions = $('sessions');
  const panel = $('panel');
  const hostsBtn = $('m-hosts');
  const panelBtn = $('m-panel');
  const ctrlBtn = bar?.querySelector('[data-key="ctrl"]');
  const letters = document.createElement('div');
  letters.className = 'vk-letters';
  letters.id = 'vk-letters';
  letters.hidden = true;
  for (let i = 0; i < 26; i += 1) {
    const ch = String.fromCharCode(65 + i);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'vk-letter';
    b.dataset.key = 'letter';
    b.dataset.letter = ch;
    b.textContent = ch;
    letters.appendChild(b);
  }
  ctrlBtn?.after(letters);

  let mobile = false;
  let drawerOpen = false;
  let panelOpen = false;
  let ctrlSticky = false;
  let fitRaf = 0;
  let touchStart = null;

  const isInput = (node) => {
    const tag = node?.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
    return !node.classList?.contains('xterm-helper-textarea');
  };

  function refit() {
    cancelAnimationFrame(fitRaf);
    fitRaf = requestAnimationFrame(() => window.SshBridge?.refit?.());
  }

  /** visualViewport 比 100vh 更可信：软键盘弹出时它会真的变矮。 */
  function syncViewport() {
    if (!mobile) {
      document.documentElement.style.removeProperty('--app-vh');
      return;
    }
    const vv = window.visualViewport;
    const h = vv
      ? Math.max(240, Math.round(vv.height + Math.max(0, vv.offsetTop)))
      : window.innerHeight;
    document.documentElement.style.setProperty('--app-vh', `${h}px`);
    refit();
  }

  function activeView() {
    return document.querySelector('.panel-tabs .tab.is-active')?.dataset.view || 'files';
  }

  /** 抽屉收起时，后台轮询也该停；transfers.js 只看页签，不知道抽屉开没开。
   *  桌面模式下没有抽屉，必须把控制权还给 transfers.js 的页签逻辑，不能一律关掉。 */
  function syncPanelPollers() {
    const v = activeView();
    window.TunnelsPanel?.setVisible?.(mobile ? panelOpen && v === 'tunnels' : v === 'tunnels');
    window.AuditPanel?.setVisible?.(mobile ? panelOpen && v === 'audit' : v === 'audit');
  }

  function syncScrim() {
    if (scrim) scrim.hidden = !(drawerOpen || panelOpen);
  }

  function setDrawer(on) {
    drawerOpen = !!on && mobile;
    sessions?.classList.toggle('is-open', drawerOpen);
    if (hostsBtn) hostsBtn.setAttribute('aria-expanded', String(drawerOpen));
    if (drawerOpen) setPanel(false);
    syncScrim();
    refit();
  }

  function setPanel(on) {
    panelOpen = !!on && mobile;
    panel?.classList.toggle('is-open', panelOpen);
    if (panelBtn) panelBtn.setAttribute('aria-expanded', String(panelOpen));
    if (panelOpen) setDrawer(false);
    syncScrim();
    syncPanelPollers();
    refit();
  }

  function closeAll() {
    setDrawer(false);
    setPanel(false);
  }

  function setMode() {
    mobile = mq.matches;
    document.body.classList.toggle('is-mobile', mobile);
    if (!mobile) {
      closeAll();
      setCtrl(false);
    }
    syncViewport();
    syncPanelPollers();
    refit();
  }

  function setCtrl(on) {
    ctrlSticky = !!on && mobile;
    if (ctrlBtn) {
      ctrlBtn.classList.toggle('is-on', ctrlSticky);
      ctrlBtn.setAttribute('aria-pressed', String(ctrlSticky));
    }
    if (letters) letters.hidden = !ctrlSticky;
  }

  const SEQ = {
    esc: '\x1b',
    'ctrl-c': '\x03',
    'ctrl-d': '\x04',
    tab: '\t',
    up: '\x1b[A',
    down: '\x1b[B',
    left: '\x1b[D',
    right: '\x1b[C',
    pipe: '|',
    slash: '/',
    dash: '-',
    backspace: '\x7f',
    enter: '\r',
  };

  function write(data) {
    if (!window.SshBridge?.current?.()) {
      window.SshBridge?.note?.('[移动端] 先连接一台主机', 33);
      return;
    }
    window.SshBridge.input(data);
  }

  function fire(btn) {
    const key = btn.dataset.key;
    if (key === 'ctrl') return setCtrl(!ctrlSticky);
    if (key === 'cmd') {
      setCtrl(false);
      window.CmdInput?.toggle?.();
      return;
    }
    if (key === 'letter') {
      const ch = String(btn.dataset.letter || 'A').charCodeAt(0);
      // Ctrl+A..Z 就是 ASCII 1..26，不要另造一张表
      write(ctrlSticky ? String.fromCharCode(ch - 64) : String.fromCharCode(ch + 32));
      setCtrl(false);
      return;
    }
    if (key === 'tab') {
      // 命令输入框聚焦时，工具条的 Tab 应该触发补全，而不是往 PTY 写 \t。
      // 软键盘通常没有 Tab 键，这是移动端补全的主要入口。
      const ci = document.getElementById('cmd-input');
      if (window.CmdInput?.isVisible?.() && ci && document.activeElement === ci) {
        setCtrl(false);
        window.CmdInput.tab?.();
        return;
      }
      write('\t');
      if (ctrlSticky) setCtrl(false);
      return;
    }
    const seq = SEQ[key];
    if (seq !== undefined) write(seq);
    if (ctrlSticky) setCtrl(false);
  }

  if (bar) {
    bar.addEventListener('pointerdown', (e) => {
      const btn = e.target.closest('.vk-btn, .vk-letter');
      if (!btn) return;
      e.preventDefault();
      fire(btn);
    });
    // 键盘 Tab/Enter 触发的 click 没有 pointerdown，给无障碍留一条路
    bar.addEventListener('click', (e) => {
      if (e.detail !== 0) return;
      const btn = e.target.closest('.vk-btn, .vk-letter');
      if (btn) fire(btn);
    });
  }

  // Ctrl 粘滞后，外接键盘敲下一个字母也按控制字符发出。
  document.addEventListener('keydown', (e) => {
    if (!ctrlSticky || !/^[a-zA-Z]$/.test(e.key) || isInput(e.target)) return;
    e.preventDefault();
    write(String.fromCharCode(e.key.toUpperCase().charCodeAt(0) - 64));
    setCtrl(false);
  }, true);

  hostsBtn?.addEventListener('click', () => setDrawer(!drawerOpen));
  panelBtn?.addEventListener('click', () => setPanel(!panelOpen));
  scrim?.addEventListener('click', closeAll);

  // 选完主机/会话就把抽屉收回去，否则终端被盖着，用户还得再点一次遮罩。
  for (const id of ['host-list', 'session-list']) {
    $(id)?.addEventListener('click', () => {
      if (drawerOpen) setTimeout(() => setDrawer(false), 120);
    });
  }

  document.querySelector('.panel-tabs')?.addEventListener('click', () => {
    setTimeout(syncPanelPollers, 0);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // 弹窗自己会处理 Esc，别顺手把抽屉也关了
    if ([...document.querySelectorAll('.modal')].some((m) => !m.hidden)) return;
    if (ctrlSticky) return setCtrl(false);
    if (drawerOpen || panelOpen) closeAll();
  });

  // 边缘横滑开抽屉 / 下滑关底部面板。纯增强，不拦截默认滚动。
  document.addEventListener('touchstart', (e) => {
    const t = e.changedTouches?.[0];
    touchStart = t ? { x: t.clientX, y: t.clientY } : null;
  }, { passive: true });

  document.addEventListener('touchend', (e) => {
    if (!mobile || !touchStart) return;
    const t = e.changedTouches?.[0];
    if (!t) return;
    const dx = t.clientX - touchStart.x;
    const dy = t.clientY - touchStart.y;
    const start = touchStart;
    touchStart = null;
    if (Math.abs(dx) > 70 && Math.abs(dy) < 55) {
      if (start.x < 30 && dx > 0) setDrawer(true);
      else if (dx < 0 && drawerOpen) setDrawer(false);
      return;
    }
    if (Math.abs(dy) > 70 && Math.abs(dx) < 55) {
      if (start.y > window.innerHeight - 70 && dy < 0) setPanel(true);
      else if (dy > 0 && panelOpen) setPanel(false);
    }
  }, { passive: true });

  mq.addEventListener?.('change', setMode);
  window.addEventListener('resize', syncViewport);
  window.visualViewport?.addEventListener('resize', syncViewport);
  window.visualViewport?.addEventListener('scroll', syncViewport);

  // 宿主尺寸被抽屉/软键盘改变时，ResizeObserver 比 resize 事件更及时
  const termHost = $('term');
  if (termHost && 'ResizeObserver' in window) {
    new ResizeObserver(() => refit()).observe(termHost);
  }

  window.MobileUI = {
    isMobile: () => mobile,
    state: () => ({ drawerOpen, panelOpen, ctrlSticky, ctrlLetters: !letters.hidden }),
    setDrawer,
    setPanel,
    closeAll,
    syncViewport,
  };

  setMode();
})();
