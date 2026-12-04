#!/usr/bin/env node
// M4-06 移动端短边适配的无头 Chrome 验证。
//
// 不是只看一张截图：用 CDP 真改视口（390×844 竖屏 / 844×390 横屏），
// 点开抽屉和底部面板，按虚拟键盘工具条，并断言发出的字节序列与布局边界。
//
// 用法：node scripts/shot-mobile.mjs
// 产出：shots/25-mobile-portrait.png、shots/26-mobile-sheet.png、shots/27-mobile-landscape.png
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
const APP_PORT = 18131;
const SSH_PORT = 18346;
const CDP_PORT = 9350;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-mobile-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-mobile-${Date.now()}`);

let app = null;
let chrome = null;
let sshd = null;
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

async function waitHealthy() {
  for (let i = 0; i < 40; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${APP_PORT}/api/health`)).ok) return;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('应用未就绪');
}

async function api(method, url, body) {
  const r = await fetch(`http://127.0.0.1:${APP_PORT}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json };
}

async function shot(cdp, name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', name), Buffer.from(r.data, 'base64'));
}

async function setViewport(cdp, width, height, mobile = true) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile,
  });
  // 首次调用发生在 Page.navigate 之前，页面里还没有 MobileUI；
  // 这里只设置尺寸，等导航完成后再由调用方等待对象就绪。
  if (await cdp.eval(`typeof window.MobileUI === 'object'`)) {
    await cdp.until(`window.MobileUI.isMobile() === ${mobile}`, 5000);
  }
  await sleep(250);
}

const geom = (cdp) => cdp.eval(`(() => {
  const app = document.getElementById('app').getBoundingClientRect();
  const term = document.querySelector('.term-host').getBoundingClientRect();
  const vk = document.getElementById('vk-bar').getBoundingClientRect();
  const panel = document.getElementById('panel').getBoundingClientRect();
  const sessions = document.getElementById('sessions').getBoundingClientRect();
  const mon = document.getElementById('monitor').getBoundingClientRect();
  return {
    w: window.innerWidth, h: window.innerHeight,
    docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    monH: Math.round(mon.height), monTop: Math.round(mon.top - app.top),
    appH: Math.round(app.height), appBottom: Math.round(app.bottom),
    termH: Math.round(term.height),
    vkTop: Math.round(vk.top), vkBottom: Math.round(vk.bottom), vkVisible: getComputedStyle(document.getElementById('vk-bar')).display !== 'none',
    panelBottom: Math.round(panel.bottom), panelTop: Math.round(panel.top),
    sessionsLeft: Math.round(sessions.left), sessionsRight: Math.round(sessions.right),
  };
})()`);

async function key(cdp, k) {
  await cdp.eval(`(() => {
    const b = document.querySelector('#vk-bar [data-key="${k}"]');
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  })()`);
  await sleep(60);
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });

  const fsdb = makeFs();
  fsdb.write(`${HOME}/mobile.txt`, 'x');
  // P1-F：历史里 PATH 没有的命令名，用来验证移动端浮层的来源标签/提示行收窄
  fsdb.write(`${HOME}/.bash_history`, 'zzmobile-deploy --prod\nzzmobile-api --dev\n', 0o100600);
  sshd = (await startFakeSsh(fsdb, { port: SSH_PORT })).server;

  app = startApp();
  await waitHealthy();

  await api('POST', '/api/hosts', {
    name: 'mobile-01', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'x', noRememberPassword: true,
  });

  let url;
  ({ child: chrome, url } = await launchChrome({ port: CDP_PORT, profile: PROFILE, width: 390, height: 844 }));
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await setViewport(cdp, 390, 844);
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await cdp.until(`typeof window.MobileUI === 'object' && typeof window.SshBridge === 'object'`, 10000);

  console.log('\n竖屏短边（390×844）：');
  const p0 = await geom(cdp);
  check('进入移动端模式', await cdp.eval(`document.body.classList.contains('is-mobile')`));
  check('主机入口与虚拟键盘工具条可见',
    await cdp.eval(`getComputedStyle(document.getElementById('m-hosts')).display !== 'none' && getComputedStyle(document.getElementById('vk-bar')).display !== 'none'`));
  check('终端有可用高度', p0.termH >= 300, `${p0.termH}px`);
  check('页面没有横向溢出', p0.docOver <= 0, String(p0.docOver));
  check('工具条留在可视区内且没盖住终端', p0.vkVisible && p0.vkTop >= p0.appBottom - 80 && p0.vkBottom <= p0.appBottom + 1,
    `vk ${p0.vkTop}–${p0.vkBottom} / app ${p0.appBottom}`);

  // 抽屉：打开 → 选主机 → 自动收起
  await cdp.eval(`document.getElementById('m-hosts').click()`);
  await sleep(260);
  const drawer = await geom(cdp);
  check('☰ 能打开主机抽屉', await cdp.eval(`document.getElementById('sessions').classList.contains('is-open')`));
  check('抽屉完整落在屏幕内', drawer.sessionsLeft >= -1 && drawer.sessionsRight <= drawer.w + 1,
    `${drawer.sessionsLeft}–${drawer.sessionsRight} / ${drawer.w}`);
  check('遮罩跟着出现', await cdp.eval(`!document.getElementById('mobile-scrim').hidden`));
  await shot(cdp, '24-mobile-drawer.png');

  await cdp.eval(`document.querySelector('#host-list .host-item').click()`);
  await cdp.until(`!document.getElementById('hostkey-modal').hidden`, 8000);
  await cdp.eval(`document.getElementById('hk-trust').click()`);
  await cdp.until(`/已连接|已续接/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.until(`window.MobileUI.state().drawerOpen === false`, 3000);
  check('选完主机会自动收起抽屉', true);

  // 虚拟键盘：不等 click，pointerdown 就应把控制字节写进会话。
  // 先把焦点交给终端——输入框聚焦时工具条 Tab 现在走补全（P0-K），不该混进这组字节断言。
  await cdp.eval(`document.querySelector('#term .xterm-helper-textarea')?.focus()`);
  await cdp.eval(`(() => {
    window.__keys = [];
    const orig = window.SshBridge.input;
    window.SshBridge.input = (data) => { window.__keys.push(data); return orig(data); };
  })()`);
  for (const k of ['esc', 'ctrl-c', 'tab', 'up', 'down', 'left', 'right', 'pipe', 'slash', 'dash', 'backspace', 'enter']) await key(cdp, k);
  const seqs = JSON.parse(await cdp.eval(`JSON.stringify(window.__keys)`));
  const expected = ['\x1b', '\x03', '\t', '\x1b[A', '\x1b[B', '\x1b[D', '\x1b[C', '|', '/', '-', '\x7f', '\r'];
  check('Esc / ^C / Tab / 方向键 / 常用符号都发出正确字节',
    seqs.length === expected.length && seqs.every((s, i) => s === expected[i]),
    JSON.stringify(seqs).slice(0, 90));

  // P0-K：输入框聚焦时，工具条 Tab 触发补全而不是往 PTY 写一个 \t
  await cdp.eval(`(() => {
    const i = document.getElementById('cmd-input');
    document.getElementById('cmd-pop').hidden = true;
    i.focus(); i.value = 'cat mobile'; i.setSelectionRange(i.value.length, i.value.length);
    window.__keys.length = 0;
  })()`);
  await key(cdp, 'tab');
  await sleep(900);
  const kTab = await cdp.eval(`({
    keys: window.__keys.length,
    v: document.getElementById('cmd-input').value,
    state: document.getElementById('cmd-state').textContent,
  })`);
  check('输入框聚焦时工具条 Tab 触发补全（不发 PTY 字节）',
    kTab.keys === 0 && kTab.v === 'cat mobile.txt', JSON.stringify(kTab));
  check('补全按钮在移动端可见', await cdp.eval(`!!document.getElementById('cmd-complete')`));

  /* ── P1：cwd 标签与浮层键位提示在窄屏也可用 ── */
  {
    const cwdBox = await cdp.eval(`(() => {
      const n = document.getElementById('cmd-cwd');
      const b = document.getElementById('cmd-bar').getBoundingClientRect();
      const r = n.getBoundingClientRect();
      return { text: n.textContent, w: Math.round(r.width), left: Math.round(r.left),
               barLeft: Math.round(b.left), barRight: Math.round(b.right),
               docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    })()`);
    check('P1-D：移动端有 cwd 标签且不撑出命令栏',
      cwdBox.text === '~/' && cwdBox.w <= 60 && cwdBox.left >= cwdBox.barLeft - 1
        && cwdBox.left + cwdBox.w <= cwdBox.barRight + 1 && cwdBox.docOver <= 0,
      JSON.stringify(cwdBox));

    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat '; })()`);
    await key(cdp, 'tab');
    await sleep(900);
    const hint = await cdp.eval(`(() => {
      const h = document.querySelector('#cmd-pop .cmd-pop-hint');
      const p = document.getElementById('cmd-pop').getBoundingClientRect();
      return { text: h?.textContent || '', left: Math.round(p.left), right: Math.round(p.right), vw: window.innerWidth };
    })()`);
    check('P1-H：移动端浮层也显示 Enter 键位提示且没溢出屏幕',
      hint.text.includes('Enter 选中') && hint.text.includes('Ctrl+Enter')
        && hint.left >= -1 && hint.right <= hint.vw + 1, JSON.stringify(hint));
    await cdp.eval(`document.getElementById('cmd-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

    // P1-F：历史里的别名型命令在移动端也能补，来源标签保留、提示行收起
    await cdp.until(`window.CmdInput.history().some((h) => h.startsWith('zzmobile-'))`, 8000);
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'zzmobile'; })()`);
    await key(cdp, 'tab');
    await sleep(900);
    const hp = await cdp.eval(`(() => {
      const p = document.getElementById('cmd-pop').getBoundingClientRect();
      const note = document.querySelector('#cmd-pop .cmd-pop-note');
      return {
        v: document.getElementById('cmd-input').value,
        tags: [...document.querySelectorAll('#cmd-pop .cmd-pop-tag')].map((n) => n.textContent),
        noteDisplay: note ? getComputedStyle(note).display : 'none',
        right: Math.round(p.right), vw: window.innerWidth,
      };
    })()`);
    check('P1-F：移动端也补历史别名型命令，标「历史」且提示行收起不挤掉命令名',
      hp.v === 'zzmobile-' && hp.tags.filter((t) => t === '历史').length >= 2 && hp.noteDisplay === 'none'
        && hp.right <= hp.vw + 1, JSON.stringify(hp));
    await cdp.eval(`document.getElementById('cmd-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

    // #8：输入即预览在移动端默认关闭——软键盘上灰字既占位置，又容易被当成
    // 已经输入的内容。开关本身要能查，避免"没数据所以没显示"的假阳性。
    const ghost = await cdp.eval(`({ mobile: document.body.classList.contains('is-mobile'),
      enabled: window.CmdInput.ghostEnabled(), hidden: document.getElementById('cmd-ghost').hidden })`);
    check('#8：移动端默认不启用灰字预演', ghost.mobile === true && ghost.enabled === false && ghost.hidden === true,
      JSON.stringify(ghost));
  }

  await key(cdp, 'ctrl');
  const sticky = await cdp.eval(`({
    on: window.MobileUI.state().ctrlSticky,
    letters: !document.getElementById('vk-letters').hidden,
    count: document.querySelectorAll('#vk-letters .vk-letter').length,
  })`);
  check('Ctrl 是粘滞键，点开后出现 A–Z', sticky.on && sticky.letters && sticky.count === 26, JSON.stringify(sticky));
  await cdp.eval(`(() => {
    const b = document.querySelector('#vk-letters .vk-letter[data-letter="C"]');
    b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  })()`);
  await sleep(80);
  const ctrlSeq = JSON.parse(await cdp.eval(`JSON.stringify(window.__keys.slice(-1))`));
  check('Ctrl + C 发出 0x03 并自动解除粘滞', ctrlSeq[0] === '\x03' && !(await cdp.eval(`window.MobileUI.state().ctrlSticky`)));

  const beforeCmd = await cdp.eval(`!document.getElementById('cmd-bar').hidden`);
  await key(cdp, 'cmd');
  const afterCmd = await cdp.eval(`!document.getElementById('cmd-bar').hidden`);
  check('工具条能开关命令输入栏', beforeCmd !== afterCmd, `${beforeCmd} → ${afterCmd}`);
  await key(cdp, 'cmd');

  // 底部面板：文件/传输/隧道/审计/命令都还能到得了
  await cdp.eval(`document.getElementById('m-panel').click()`);
  await sleep(280);
  await cdp.eval(`document.querySelector('.tab[data-view="quickcmd"]').click()`);
  await cdp.until(`document.getElementById('quickcmd-view').hidden === false`, 5000);
  const sheet = await geom(cdp);
  check('「面板」能打开底部抽屉', await cdp.eval(`document.getElementById('panel').classList.contains('is-open')`));
  check('底部抽屉没有把页面撑出横向滚动', sheet.docOver <= 0 && sheet.panelBottom <= sheet.h + 1,
    `over=${sheet.docOver} bottom=${sheet.panelBottom}/${sheet.h}`);
  check('快捷命令页签在移动端仍可切换', true);
  await shot(cdp, '26-mobile-sheet.png');
  await cdp.eval(`document.getElementById('mobile-scrim').click()`);
  await sleep(250);
  check('点遮罩能收起面板', await cdp.eval(`!window.MobileUI.state().panelOpen`));
  {
    const top = await geom(cdp);
    check('移动端顶部没有空白带（顶栏贴住应用顶端）', top.monTop === 0, `top=${top.monTop}`);
    check('顶栏压到一行（≤32px，原先 40px 那条空架子）', top.monH <= 32, `${top.monH}px`);
  }
  await shot(cdp, '25-mobile-portrait.png');

  // 模拟软键盘把可视口压矮：--app-vh 必须真的约束 app 高度
  await cdp.eval(`(() => {
    document.documentElement.style.setProperty('--app-vh', '520px');
    window.SshBridge.refit();
  })()`);
  await sleep(180);
  const kb = await geom(cdp);
  check('软键盘压缩可视口后工具条仍在应用底边内',
    kb.appH === 520 && kb.vkBottom <= kb.appBottom + 1 && kb.termH > 200,
    `appH=${kb.appH} vk=${kb.vkBottom}/${kb.appBottom} term=${kb.termH}`);
  await cdp.eval(`window.MobileUI.syncViewport()`);

  console.log('\n上传弹窗（竖屏）：');
  await cdp.eval(`document.getElementById('f-upload-btn').click()`);
  await cdp.until(`!document.getElementById('upload-modal').hidden`, 4000);
  const upBox = await cdp.eval(`(() => {
    const card = document.querySelector('#upload-modal .up-card').getBoundingClientRect();
    return {
      w: Math.round(card.width),
      over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      tabH: Math.round(document.querySelector('.up-tab').getBoundingClientRect().height),
      startBottom: Math.round(document.getElementById('up-start').getBoundingClientRect().bottom),
      vh: innerHeight,
    };
  })()`);
  check('上传弹窗不超出竖屏宽度，也没有横向溢出',
    upBox.w <= 400 && upBox.over <= 0, `${upBox.w}px over=${upBox.over}`);
  check('「开始上传」在可视口内（不用滚到看不见的地方点）',
    upBox.startBottom <= upBox.vh, `${upBox.startBottom}/${upBox.vh}`);
  check('上传来源页签的点击面积够（≥34px）', upBox.tabH >= 34, String(upBox.tabH));
  await cdp.eval(`document.querySelector('.up-tab[data-src="nas"]').click()`);
  await cdp.until(`document.querySelectorAll('#up-nas-list .up-row').length > 0`, 8000);
  const upRowH = await cdp.eval(`Math.round(document.querySelector('#up-nas-list .up-row').getBoundingClientRect().height)`);
  check('NAS 列表行高适合手指点击（≥30px）', upRowH >= 30, `${upRowH}px`);
  await shot(cdp, '34-mobile-upload.png');
  await cdp.eval(`document.getElementById('up-cancel').click()`);
  check('取消后弹窗关闭', await cdp.eval(`document.getElementById('upload-modal').hidden`));

  console.log('\n横屏短边（844×390）：');
  await setViewport(cdp, 844, 390);
  const land = await geom(cdp);
  check('横屏短高度也进入移动端模式', await cdp.eval(`window.MobileUI.isMobile()`));
  check('横屏没有横向溢出，终端仍有高度', land.docOver <= 0 && land.termH >= 120,
    `over=${land.docOver} term=${land.termH}`);
  check('横屏工具条仍在屏幕内', land.vkBottom <= land.h + 1, `${land.vkBottom}/${land.h}`);
  check('移动端不显示拖拽分隔条（抽屉布局没有可拖的边界）',
    await cdp.eval(`getComputedStyle(document.getElementById('splitters')).display === 'none'`));
  await shot(cdp, '27-mobile-landscape.png');

  console.log('\n回到桌面：');
  await setViewport(cdp, 1440, 900, false);
  check('桌面模式关闭虚拟键盘工具条',
    await cdp.eval(`getComputedStyle(document.getElementById('vk-bar')).display === 'none'`));
  check('桌面模式收起抽屉与底部面板',
    await cdp.eval(`!window.MobileUI.state().drawerOpen && !window.MobileUI.state().panelOpen`));
  check('控制台没有报错', cdp.logs.length === 0, cdp.logs.slice(0, 2).join(' | '));
}

main().catch((e) => {
  console.error('测试异常：', e);
  try { chrome?.kill(); } catch { /* 已退出 */ }
  try { app?.kill(); } catch { /* 已退出 */ }
  try { sshd?.close(); } catch { /* 已退出 */ }
  if (app?.log) console.log('\n--- app log ---\n' + app.log.slice(-1200));
  process.exitCode = 1;
}).finally(async () => {
  await sleep(300);
  try { chrome?.kill(); } catch { /* 已退出 */ }
  try { app?.kill(); } catch { /* 已退出 */ }
  try { sshd?.close(); } catch { /* 已退出 */ }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* 已删 */ }
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 已删 */ }
  console.log('');
  const failed = results.filter((x) => !x.ok).length;
  console.log(`结果：${failed ? `${failed} 项失败` : '全部通过'} / 共 ${results.length} 项`);
  if (failed) process.exitCode = 1;
});
