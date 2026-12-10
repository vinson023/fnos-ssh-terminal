/* 刷新会话端缓存：给「远端已经变了、补全还是旧的」一个不必重连的出口。
 *
 * 注意别和工具条上的「清屏」混了：清屏只是把屏幕上的输出擦掉（本地渲染层的事），
 * 这里的「刷新缓存」动的是 NAS 端每个会话挂着的几份只读缓存，共同点是「重算一遍就有」：
 *
 *   homeCache     家目录（realpath('.')）      很少变，但换了 shell 会变
 *   completeDirs  Tab 补全列过的目录           rm -rf 之后仍然列旧内容
 *   cmdCache      命令表扫描结果（5 分钟）      装了新命令要等它过期
 *   envCache      PATH / alias / 函数         改了 .bashrc 之后还是旧的
 *
 * 不清的代价：远端删掉一个目录，补全就会一直往一个不存在的地方跳；
 * 而在今天之前，唯一的解法是断开重连——那会把正在跑的命令一起杀掉。
 *
 * 明确**只清这些**：不碰 SSH 连接、不动终端里已经打出来的内容、
 * 不动 localStorage 里的本地设置（分栏、命令历史、下载位置都不受影响）。
 */
'use strict';

window.SessionCache = (() => {
  const el = (id) => document.getElementById(id);

  // 与 app.js 同一条规则：http 直连是 /，走 fnOS 网关是 /app/sshapp/
  const BASE = location.pathname.startsWith('/app/sshapp') ? '/app/sshapp/' : '/';

  const S = { sessionId: null, busy: false };

  /* ── 按钮跟着会话在不在走 ─────────────────── */

  function sync(sessionId) {
    S.sessionId = sessionId || null;
    const btn = el('btn-clear-cache');
    if (btn) btn.hidden = !S.sessionId;
  }

  /* ── 一句轻提示 ───────────────────────────── */

  let toastTimer = null;
  function toast(text) {
    let box = document.querySelector('.cache-toast');
    if (!box) {
      box = document.createElement('div');
      box.className = 'cache-toast';
      document.body.appendChild(box);
    }
    box.textContent = text;
    box.classList.remove('is-out');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      box.classList.add('is-out');
      setTimeout(() => { box.remove(); }, 700);
    }, 2400);
  }

  /* ── 结果怎么说人话 ───────────────────────── */

  function describe(d) {
    // 「家目录」这种基础设施不单独列——它几乎每次都在，列出来只是噪音。
    // 只有真的重扫了目录列表 / 命令表 / 环境变量，才值得告诉用户刷了什么。
    const bits = [];
    if (d.dirs) bits.push(`${d.dirs} 个目录`);
    if (d.cmd) bits.push('命令表');
    if (d.env) bits.push('环境变量');
    if (bits.length) return `已刷新会话缓存：${bits.join(' · ')}`;
    if (d.home) return '已刷新会话缓存';
    return '本来就没缓存，不用刷';
  }

  /* ── 清 ──────────────────────────────────── */

  async function clear() {
    if (S.busy) return null;
    if (!S.sessionId) {
      toast('先连上一个会话');
      return null;
    }
    const btn = el('btn-clear-cache');
    const label = btn ? btn.textContent : '';
    S.busy = true;
    if (btn) { btn.disabled = true; btn.textContent = '刷新中'; }

    try {
      const r = await fetch(`${BASE}api/cache/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: S.sessionId }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      // 会话刚好断开时后端会返回 sessions:0 —— 不是错误，但也要说清楚
      toast(d.sessions ? describe(d) : '会话已经断开，没有可清的东西');
      return d;
    } catch (e) {
      toast(`刷新失败：${e.message}`);
      return null;
    } finally {
      S.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = label; }
    }
  }

  function init() {
    const btn = el('btn-clear-cache');
    if (btn) btn.addEventListener('click', clear);
    sync(null);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // current 只读暴露当前会话 ID：排障脚本和 UI 测试要拿它去造缓存
  return { sync, clear, current: () => S.sessionId };
})();
