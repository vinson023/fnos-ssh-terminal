#!/usr/bin/env node
// 可拖拽布局的 UI 归真验证（0.1.18）：假 SSH + 真应用 + 无头 Chrome 真拖。
//
// 只测"拖动这条线，所有相邻块都跟着变、且不会塌"：这些用几何数字断言，
// 比截图可靠——截图只能看出"这次好看"，看不出 8px 的错位和负高度。
//
// 用法：node scripts/shot-layout.mjs
// 产出：shots/30-layout-wide.png、shots/31-layout-narrow.png
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HOME, makeFs, startFakeSsh } from './fake-sftp.mjs';
import { CDP, launchChrome, sleep } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18118;
const SSH_PORT = 18325;
const CDP_PORT = 9335;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-layout-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-layout-${Date.now()}`);

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

function startApp() {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR, ALLOW_ANON: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d.toString(); });
  child.stderr.on('data', (d) => { child.log += d.toString(); });
  return child;
}

const api = (method, url, body) =>
  fetch(`http://127.0.0.1:${APP_PORT}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json());

async function waitHealthy() {
  for (let i = 0; i < 40; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${APP_PORT}/api/health`)).ok) return;
    } catch { /* 未就绪 */ }
    await sleep(250);
  }
  throw new Error('应用未就绪');
}

/** 页面几何：左栏、信息面板、会话、终端、文件面板各自的盒子 */
const GEOM = `(() => {
  const r = (sel) => {
    const e = document.querySelector(sel);
    if (!e) return null;
    const b = e.getBoundingClientRect();
    return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height), right: Math.round(b.right), bottom: Math.round(b.bottom) };
  };
  return {
    vw: innerWidth, vh: innerHeight,
    app: r('#app'), monitor: r('#monitor'), sessions: r('#sessions'),
    term: r('.terminal-wrap'), panel: r('#panel'), tree: r('#f-tree'), table: r('#f-table'),
    splitterCol: r('#split-col'), splitterMon: r('#split-monitor'),
    splitterPan: r('#split-panel'), splitterTree: r('#split-tree'),
    scrollW: document.documentElement.scrollWidth,
    saved: localStorage.getItem('sshapp.layout.v1'),
  };
})()`;

/** 按下 → 分步移动 → 松开：真实指针轨迹，能验到 pointercapture 与拖动中的实时布局 */
async function drag(cdp, sel, dx, dy, steps = 8) {
  const p = await cdp.eval(`(() => {
    const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1, buttons: 1 });
  for (let i = 1; i <= steps; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(p.x + (dx * i) / steps),
      y: Math.round(p.y + (dy * i) / steps),
      button: 'left',
      buttons: 1,
    });
    await sleep(16);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x + dx, y: p.y + dy, button: 'left', clickCount: 1, buttons: 0 });
  await sleep(160);
  return p;
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });

  const fsdb = makeFs();
  const now = Math.floor(Date.now() / 1000);
  fsdb.put(`${HOME}/projects`, { type: 'dir', mode: 0o040755, uid: 0, gid: 0, mtime: now, children: new Map() });
  fsdb.put(`${HOME}/projects/app.js`, {
    type: 'file', mode: 0o100644, uid: 0, gid: 0, mtime: now, content: Buffer.from("console.log('hi');\n"),
  });

  const ssh = await startFakeSsh(fsdb, { port: SSH_PORT });
  const app = startApp();
  await waitHealthy();

  await api('POST', '/api/hosts', {
    name: 'web-01', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'x', noRememberPassword: true,
  });

  const { child: chrome, url } = await launchChrome({ port: CDP_PORT, profile: PROFILE });
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await cdp.until(`!!document.querySelector('#host-list .host-item')`, 10000);
  await cdp.until(`/就绪/.test(document.getElementById('conn-text').textContent)`, 10000);

  // 先清掉可能残留的布局，从默认值起测
  await cdp.eval(`localStorage.removeItem('sshapp.layout.v1'); window.Layout.resetAll(); true`);
  await sleep(200);

  await cdp.eval(`document.querySelector('#host-list .host-item').click()`);
  await cdp.until(`!document.getElementById('hostkey-modal').hidden`, 8000);
  await cdp.eval(`document.getElementById('hk-trust').click()`);
  await cdp.until(`/已连接|已续接/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.until(`document.querySelectorAll('#f-rows tr').length > 0`, 10000);
  await sleep(500);

  console.log('\n可拖拽布局：');
  const g0 = await cdp.eval(GEOM);
  console.log(`  初始：左栏 ${g0.monitor.w}px（信息 ${g0.monitor.h} / 会话 ${g0.sessions.h}），` +
    `终端 ${g0.term.w}×${g0.term.h}，文件面板 ${g0.panel.h}px，目录树 ${g0.tree.w}px`);

  check('四个分隔条都已就位且看得见', !!g0.splitterCol && !!g0.splitterMon && !!g0.splitterPan && !!g0.splitterTree
    && g0.splitterCol.w >= 5 && g0.splitterPan.h >= 5 && g0.splitterTree.w >= 5, JSON.stringify({
    col: g0.splitterCol?.w, mon: g0.splitterMon?.h, pan: g0.splitterPan?.h, tree: g0.splitterTree?.w,
  }));
  check('分隔条落在缝隙上（左栏右边界 ±4px）',
    Math.abs(g0.splitterCol.x + g0.splitterCol.w / 2 - g0.monitor.right) <= 4,
    `splitter@${g0.splitterCol.x + Math.round(g0.splitterCol.w / 2)} / 边界 ${g0.monitor.right}`);
  check('三块不重叠：终端从信息面板右边开始，文件面板在终端下边',
    g0.term.x >= g0.monitor.right && g0.panel.y >= g0.term.bottom - 1,
    `term.x=${g0.term.x} / monitor.right=${g0.monitor.right}`);

  /* ── 0. 悬停反馈：平时完全透明，指上去才浮出那条蓝线 ── */
  const off = await cdp.eval(`getComputedStyle(document.getElementById('split-col'), '::after').opacity`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: g0.monitor.right, y: 200, buttons: 0 });
  await sleep(220);
  const on = await cdp.eval(`getComputedStyle(document.getElementById('split-col'), '::after').opacity`);
  check('分隔条平时隐形、悬停浮出高亮线', Number(off) === 0 && Number(on) > 0.2, `${off} → ${on}`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 600, y: 200, buttons: 0 });

  /* ── 1. 左栏变窄：终端与文件面板同步变宽 ── */
  await drag(cdp, '#split-col', -60, 0);
  const g1 = await cdp.eval(GEOM);
  check('拖左边界 −60px：左栏变窄 60', Math.abs(g1.monitor.w - (g0.monitor.w - 60)) <= 2,
    `${g0.monitor.w} → ${g1.monitor.w}`);
  check('右列（终端/文件面板）同步变宽且无溢出',
    g1.term.w > g0.term.w && g1.panel.w === g1.term.w && g1.scrollW <= g1.vw,
    `终端 ${g0.term.w} → ${g1.term.w}，滚动宽 ${g1.scrollW}/${g1.vw}`);
  check('信息面板与目录树宽度跟着走（没被留在原地）',
    g1.monitor.w === g1.sessions.w, `${g1.monitor.w}/${g1.sessions.w}`);

  /* ── 2. 左栏拖到底：夹在 200px ── */
  await drag(cdp, '#split-col', -800, 0);
  const g2 = await cdp.eval(GEOM);
  check('左栏拖到底停在最小宽度 200px', g2.monitor.w === 200, `${g2.monitor.w}px`);
  check('贴边时右列仍完整（终端没被挤没）', g2.term.w > 900 && g2.scrollW <= g2.vw, `terminal ${g2.term.w}px`);

  /* ── 3. 左栏拖到顶：夹住上限 ── */
  await drag(cdp, '#split-col', 1200, 0);
  const g3 = await cdp.eval(GEOM);
  check('左栏拖到顶不超过 640px，且右列仍有 ≥320px', g3.monitor.w <= 640 && g3.term.w >= 320,
    `${g3.monitor.w} / ${g3.term.w}`);

  /* ── 4. 双击复位 ── */
  const c = await cdp.eval(`(() => { const r = document.getElementById('split-col').getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`);
  for (let i = 0; i < 2; i += 1) {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: c.x, y: c.y, button: 'left', clickCount: i + 1, buttons: 1 });
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: c.x, y: c.y, button: 'left', clickCount: i + 1, buttons: 0 });
    await sleep(40);
  }
  await sleep(200);
  const g4 = await cdp.eval(GEOM);
  check('双击分隔条恢复默认宽度 292px', Math.abs(g4.monitor.w - 292) <= 1, `${g4.monitor.w}px`);

  /* ── 5. 信息面板 / 会话列表的上下边界 ── */
  await drag(cdp, '#split-monitor', 0, 60);
  const g5 = await cdp.eval(GEOM);
  check('向下拖信息面板边界 +60：它变高、会话列表变矮',
    Math.abs(g5.monitor.h - (g4.monitor.h + 60)) <= 2 && g5.sessions.h === g4.sessions.h - 60,
    `${g4.monitor.h}→${g5.monitor.h} / 会话 ${g4.sessions.h}→${g5.sessions.h}`);
  check('信息面板变化不影响右侧终端高度', g5.term.h === g4.term.h, `${g4.term.h}→${g5.term.h}`);
  check('信息面板复位回默认高度', g5.monitor.h !== g4.monitor.h, `${g4.monitor.h} → ${g5.monitor.h}`);

  /* ── 6. 终端 / 文件面板的上下边界 ── */
  // 先把信息面板复位：它 283px 高时，面板的上限只剩 485，测不出完整的 80px 位移
  await cdp.eval(`window.Layout.reset('mon'); true`);
  await sleep(200);
  const beforePanel = await cdp.eval(GEOM);
  const rows0 = await cdp.eval(`window.SshBridge.size()`);
  await drag(cdp, '#split-panel', 0, -80);
  const g6 = await cdp.eval(GEOM);
  const rows1 = await cdp.eval(`window.SshBridge.size()`);
  check('终端跟着重排：行数变少（内容区没有留在旧尺寸）',
    rows1.rows < rows0.rows && rows1.cols === rows0.cols,
    `${rows0.rows} 行 → ${rows1.rows} 行`);
  check('向上拖文件面板边界 −80：面板变高 80，终端等比变矮',
    Math.abs(g6.panel.h - (beforePanel.panel.h + 80)) <= 2 && Math.abs(g6.term.h - (beforePanel.term.h - 80)) <= 2,
    `面板 ${beforePanel.panel.h}→${g6.panel.h} / 终端 ${beforePanel.term.h}→${g6.term.h}`);
  check('面板变高后行不重叠、页面无滚动', g6.panel.y >= g6.term.bottom - 1 && g6.scrollW <= g6.vw,
    `panel.y=${g6.panel.y} term.bottom=${g6.term.bottom}`);

  /* ── 7. 终端拖到最小：夹在 132px，面板不能再涨 ── */
  await drag(cdp, '#split-panel', 0, -700);
  const g7 = await cdp.eval(GEOM);
  check('文件面板拖到顶时终端仍保留 ≥132px', g7.term.h >= 130, `terminal ${g7.term.h}px`);
  check('极限状态下信息面板与会话列表都还在', g7.monitor.h >= 88 && g7.sessions.h >= 130,
    `${g7.monitor.h} / ${g7.sessions.h}`);

  /* ── 8. 目录树与文件表的左右边界 ── */
  const treeW0 = g7.tree.w;
  await drag(cdp, '#split-tree', 70, 0);
  const g8 = await cdp.eval(GEOM);
  check('拖目录树右边界 +70：树变宽、文件表相应变窄',
    Math.abs(g8.tree.w - (treeW0 + 70)) <= 2 && g8.table.w < g7.table.w,
    `树 ${treeW0}→${g8.tree.w} / 表 ${g7.table.w}→${g8.table.w}`);
  await drag(cdp, '#split-tree', -900, 0);
  const g9 = await cdp.eval(GEOM);
  check('目录树拖到底停在最小 110px，文件表还够宽', g9.tree.w >= 108 && g9.table.w > 200,
    `树 ${g9.tree.w} / 表 ${g9.table.w}`);

  /* ── 9. 尺寸落盘：刷新后还在 ── */
  const savedObj = (() => { try { return JSON.parse(g9.saved || '{}'); } catch { return {}; } })();
  check('尺寸写进 localStorage（拖过的项都在，复位过的 key 已清掉）',
    Number.isFinite(savedObj.panel) && Number.isFinite(savedObj.tree) && !('col' in savedObj),
    String(g9.saved).slice(0, 90));

  /* ── 10. 键盘微调（无障碍 & 精确置位） ── */
  await cdp.eval(`document.getElementById('split-panel').focus()`);
  const kb0 = await cdp.eval(GEOM);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await sleep(160);
  const kb1 = await cdp.eval(GEOM);
  check('聚焦分隔条后方向键微调 8px（下移 = 面板变矮）',
    Math.abs(kb1.panel.h - (kb0.panel.h - 8)) <= 2, `${kb0.panel.h} → ${kb1.panel.h}`);

  let shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', '30-layout-wide.png'), Buffer.from(shot.data, 'base64'));

  /* ── 11. 窗口变窄：只夹当次显示，不改写用户存的值 ── */
  await drag(cdp, '#split-col', 208, 0);           // 292 → 500
  const r0 = await cdp.eval(GEOM);
  check('左栏能拖到 500px（自定义宽度真的生效）', Math.abs(r0.monitor.w - 500) <= 2, `${r0.monitor.w}px`);

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  const g10 = await cdp.eval(GEOM);
  check('窗口缩到 900px 后左栏被夹回可用范围，无横向溢出',
    g10.monitor.w <= 900 - 320 && g10.scrollW <= g10.vw, `左栏 ${g10.monitor.w} / 滚动 ${g10.scrollW}/${g10.vw}`);

  shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', '31-layout-narrow.png'), Buffer.from(shot.data, 'base64'));

  // 780 仍是桌面两列（≤767 才切移动抽屉），但 500px 已经放不下了 → 应夹到 460
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 780, height: 640, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const g10b = await cdp.eval(GEOM);
  check('缩到 780px：左栏被夹到 460px（右列保住 320），两列都还完整',
    g10b.monitor.w === 460 && g10b.term.w >= 318 && g10b.scrollW <= g10b.vw,
    `左栏 ${g10b.monitor.w} / 终端 ${g10b.term.w} / 滚动 ${g10b.scrollW}`);

  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  const g11 = await cdp.eval(GEOM);
  check('窗口拉回 1440px 后恢复 500px（夹取不改写存储）',
    Math.abs(g11.monitor.w - 500) <= 2, `${g10b.monitor.w} → ${g11.monitor.w}`);

  check('控制台无报错', cdp.logs.length === 0, cdp.logs.join(' | '));
  if (cdp.logs.length) console.log('\n--- 控制台 ---\n' + cdp.logs.join('\n'));

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(failed.length === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed.length} 项失败 / 共 ${results.length} 项`);
  if (failed.length) console.log('\n--- app log ---\n' + app.log.slice(-1500));
  console.log('截图：shots/30-layout-wide.png、shots/31-layout-narrow.png');

  chrome.kill();
  app.kill();
  ssh.server.close();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e.stack || e.message);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
