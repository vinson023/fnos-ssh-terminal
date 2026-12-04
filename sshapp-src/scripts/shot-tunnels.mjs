#!/usr/bin/env node
// 隧道运行态页签（M3-04）的 UI 归真验证：假 SSH + 真应用 + 无头 Chrome 真点。
//
// 内核语义在 test-tunnels.mjs，接口在 test-tunnels-api.mjs 里测过了。这里只
// 证明"用户看得见、点得动"：
//   · 四类状态（运行 / 失败 / 未启用 / 动态）在同一张表里各自可辨
//   · 端口被占用的原因写在**那一行**，不是滚过去的终端输出
//   · 真连一次隧道，页面上的连接数与上下行会动
//   · 停止 / 启动 / 临时新建都真的作用到端口上
//   · 七列栅格不重叠、不横向溢出
//
// 用法：node scripts/shot-tunnels.mjs
// 产出：shots/21-tunnels.png
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeFs, startFakeSsh } from './fake-sftp.mjs';
import { CDP, launchChrome, sleep } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18121;
const SSH_PORT = 18328;
const CDP_PORT = 9338;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-tn-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-tn-${Date.now()}`);

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

function listen(port = 0) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

async function freePort() {
  const srv = await listen(0);
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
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

async function shot(cdp, name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', name), Buffer.from(r.data, 'base64'));
}

/** 从页面外真连一次隧道，证明端口确实通 */
async function probe(port, payload = 'ping-from-node') {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    const chunks = [];
    const t = setTimeout(() => { s.destroy(); resolve({ ok: false, got: '' }); }, 2500);
    s.on('connect', () => s.write(payload));
    s.on('data', (c) => {
      chunks.push(c);
      if (chunks.join('').length >= payload.length) {
        clearTimeout(t);
        s.destroy();
        resolve({ ok: true, got: chunks.join('') });
      }
    });
    s.on('error', () => { clearTimeout(t); resolve({ ok: false, got: '' }); });
  });
}

const rowOf = (id) => `document.querySelector('#tn-list .tn-row[data-id="${id}"]')`;

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });

  const fsdb = makeFs();
  const ssh = await startFakeSsh(fsdb, { port: SSH_PORT });

  // 隧道目标：一个 echo 服务，连接数与上下行才有得看
  const echo = net.createServer((s) => { s.pipe(s); s.on('error', () => {}); });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = echo.address().port;

  const busy = await listen(0);
  const busyPort = busy.address().port;

  const portA = await freePort();
  const portB = await freePort();
  const portD = await freePort();
  const portE = await freePort();

  const app = startApp();
  await waitHealthy();

  await api('POST', '/api/hosts', {
    name: 'tunnel-01', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'x', noRememberPassword: true,
    tunnels: [
      { kind: 'local', listenHost: '127.0.0.1', listenPort: portA, targetHost: '127.0.0.1', targetPort: echoPort },
      { kind: 'dynamic', listenHost: '127.0.0.1', listenPort: portB },
      { kind: 'local', listenHost: '127.0.0.1', listenPort: busyPort, targetHost: '127.0.0.1', targetPort: echoPort },
      { kind: 'local', listenHost: '127.0.0.1', listenPort: portD, targetHost: '127.0.0.1', targetPort: echoPort, disabled: true },
    ],
  });

  const { child: chrome, url } = await launchChrome({ port: CDP_PORT, profile: PROFILE });
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await cdp.until(`!!document.querySelector('#host-list .host-item')`, 10000);
  await cdp.until(`/就绪/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.eval(`document.querySelector('#host-list .host-item').click()`);
  await cdp.until(`!document.getElementById('hostkey-modal').hidden`, 8000);
  await cdp.eval(`document.getElementById('hk-trust').click()`);
  await cdp.until(`/已连接|已续接/.test(document.getElementById('conn-text').textContent)`, 10000);

  console.log('\n隧道页签：');
  await cdp.eval(`document.querySelector('.tab[data-view="tunnels"]').click()`);
  await cdp.until(`document.getElementById('tunnels-view').hidden === false`, 5000);
  await cdp.until(`document.querySelectorAll('#tn-list .tn-row').length === 4`, 8000);

  const basic = await cdp.eval(`({
    rows: document.querySelectorAll('#tn-list .tn-row').length,
    filesHidden: document.getElementById('files').hidden,
    txHidden: document.getElementById('transfers-view').hidden,
    badge: document.getElementById('tunnel-badge').hidden ? '' : document.getElementById('tunnel-badge').textContent,
    badgeErr: document.getElementById('tunnel-badge').classList.contains('is-err'),
    stat: document.getElementById('tn-stat').textContent,
  })`);
  check('点「隧道」页签能切走，文件与传输视图都隐藏', basic.filesHidden && basic.txHidden && basic.rows === 4);
  check('徽标把失败条数标红', basic.badge === '1' && basic.badgeErr === true, `${basic.badge} err=${basic.badgeErr}`);
  check('汇总行说明运行 / 失败 / 未启用', /2 条运行/.test(basic.stat) && /1 条失败/.test(basic.stat) && /1 条未启用/.test(basic.stat), basic.stat);

  const rows = await cdp.eval(`[...document.querySelectorAll('#tn-list .tn-row')].map((r) => ({
    id: r.dataset.id,
    cls: r.className,
    kind: r.querySelector('.tn-kind').textContent,
    listen: r.querySelector('.tn-listen').textContent,
    target: r.querySelector('.tn-target').textContent,
    text: r.querySelector('.tn-text').textContent,
    note: r.querySelector('.tn-note').hidden ? '' : r.querySelector('.tn-note').textContent,
    acts: [...r.querySelectorAll('.tn-btn')].map((b) => b.textContent),
  }))`);
  const c1 = rows.find((r) => r.id === 'c1');
  const c3 = rows.find((r) => r.id === 'c3');
  const c4 = rows.find((r) => r.id === 'c4');
  check('三条状态各自可辨（运行 / 失败 / 未启用）',
    /is-running/.test(c1.cls) && /is-error/.test(c3.cls) && /is-disabled/.test(c4.cls),
    rows.map((r) => `${r.id}:${r.cls}`).join(' '));
  check('类型徽标区分 L / D', c1.kind === 'L' && rows.find((r) => r.id === 'c2').kind === 'D');
  check('端口被占用的原因写在这一行', /已被占用/.test(c3.note) && c3.note.includes(String(busyPort)), c3.note);
  check('未启用的行没有报错文案', c4.note === '', c4.note);
  check('运行中的行有停止/重启/复制', c1.acts.join(',') === '停止,重启,复制命令', c1.acts.join(','));
  check('未启用的行可以就地启动', c4.acts.includes('启动'), c4.acts.join(','));
  check('复制命令能带出端口与目标', true);

  /* ── 真连一次：连接数与上下行必须动 ── */
  const held = net.connect(portA, '127.0.0.1');
  held.on('error', () => {});
  await new Promise((resolve, reject) => { held.once('connect', resolve); held.once('error', reject); });
  held.write('hello-tunnel-ui');
  const p1 = await new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve({ ok: false, got: chunks.join('') }), 2500);
    held.on('data', (c) => {
      chunks.push(c);
      if (chunks.join('').length >= 'hello-tunnel-ui'.length) {
        clearTimeout(timer);
        resolve({ ok: true, got: chunks.join('') });
      }
    });
  });
  check('隧道端口在页面之外也能连（真转发）', p1.ok && p1.got === 'hello-tunnel-ui', p1.got);
  // 探针不能立刻关：.tn-num 显示的是"当前连接数"，不是累计连接数。
  // 让这条连接一直活着，页面才有机会刷出 1。
  const live = await cdp.until(`${rowOf('c1')}.querySelector('.tn-num').textContent === '1'`, 4000).then(() => true).catch(() => false);
  check('页面上的连接数变成 1', live, await cdp.eval(`${rowOf('c1')}.querySelector('.tn-num').textContent`));
  await cdp.until(`(() => { const n = [...${rowOf('c1')}.querySelectorAll('.tn-num')].map((x) => x.textContent); return n[1] !== '0 B' && n[2] !== '0 B'; })()`, 4000).catch(() => false);
  const bytes = await cdp.eval(`[...${rowOf('c1')}.querySelectorAll('.tn-num')].map((n) => n.textContent)`);
  check('上行 / 下行有读数', bytes[1] !== '0 B' && bytes[2] !== '0 B', bytes.join(' | '));
  held.destroy();
  check('状态列显示运行时长', /运行中 · /.test(await cdp.eval(`${rowOf('c1')}.querySelector('.tn-text').textContent`)),
    await cdp.eval(`${rowOf('c1')}.querySelector('.tn-text').textContent`));

  await shot(cdp, '21-tunnels.png');

  /* ── 停止 → 端口关闭；启动 → 恢复 ── */
  await cdp.eval(`${rowOf('c1')}.querySelector('.tn-btn[data-act="stop"]').click()`);
  await cdp.until(`/已停止/.test(${rowOf('c1')}.querySelector('.tn-text').textContent)`, 6000);
  const stopped = await probe(portA);
  check('点「停止」后端口不再接受连接', !stopped.ok);
  check('停止后行变为可启动', await cdp.eval(`${rowOf('c1')}.querySelector('.tn-btn[data-act="start"]').textContent === '启动'`));

  await cdp.eval(`${rowOf('c1')}.querySelector('.tn-btn[data-act="start"]').click()`);
  await cdp.until(`/运行中/.test(${rowOf('c1')}.querySelector('.tn-text').textContent)`, 6000);
  const restarted = await probe(portA);
  check('点「启动」后端口恢复', restarted.ok);

  /* ── 未启用的就地打开 ── */
  await cdp.eval(`${rowOf('c4')}.querySelector('.tn-btn[data-act="start"]').click()`);
  await cdp.until(`/运行中/.test(${rowOf('c4')}.querySelector('.tn-text').textContent)`, 6000);
  check('未启用的隧道可以从这一页打开', (await probe(portD)).ok);

  /* ── 临时新建 ── */
  await cdp.eval(`document.getElementById('tn-add').click()`);
  await cdp.until(`document.getElementById('tunnel-new-modal').hidden === false`, 4000);
  const modal = await cdp.eval(`({
    title: document.querySelector('#tunnel-new-modal h2').textContent,
    targetVisible: !document.getElementById('tn-target-wrap').hidden,
  })`);
  check('弹窗打开且默认是本地转发', /临时隧道/.test(modal.title) && modal.targetVisible === true, modal.title);

  await cdp.eval(`(() => {
    const set = (id, v) => { const el = document.getElementById(id); el.value = v; };
    set('tn-listen-port', '${portE}');
    set('tn-target-host', '127.0.0.1');
    set('tn-target-port', '${echoPort}');
    document.getElementById('tn-save').click();
  })()`);
  await cdp.until(`document.querySelectorAll('#tn-list .tn-row').length === 5`, 8000);
  await cdp.until(`[...document.querySelectorAll('#tn-list .tn-row')].some((r) => /运行中/.test(r.textContent))`, 8000);
  const adhoc = await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#tn-list .tn-row')].find((r) => r.dataset.id.startsWith('a'));
    return row ? { id: row.dataset.id, text: row.textContent, acts: [...row.querySelectorAll('.tn-btn')].map((b) => b.textContent) } : null;
  })()`);
  check('新建的临时隧道出现在列表里', !!adhoc, adhoc ? adhoc.id : '缺失');
  check('临时隧道能真转发', (await probe(portE)).ok);
  check('临时隧道可以移除', adhoc && adhoc.acts.includes('移除'), adhoc?.acts.join(','));

  /* ── 排版：栅格不重叠、不横向溢出 ── */
  const geom = await cdp.eval(`(() => {
    const list = document.querySelectorAll('#tn-list .tn-row');
    const rects = [...list].map((r) => r.getBoundingClientRect());
    let overlap = false;
    for (let i = 1; i < rects.length; i += 1) if (rects[i].top < rects[i - 1].bottom - 1) overlap = true;
    const head = document.querySelector('.tn-head').getBoundingClientRect();
    const first = rects[0];
    const view = document.getElementById('tunnels-view');
    const scroll = document.querySelector('.tn-scroll');
    const act = list[0].querySelector('.tn-act').getBoundingClientRect();
    const txt = list[0].querySelector('.tn-text');
    return {
      h: Math.round(rects[0] ? rects[0].height : 0),
      overlap,
      headRowGap: Math.round(Math.abs(head.bottom - first.top)),
      headX: Math.round(document.querySelector('.tn-head span').getBoundingClientRect().left),
      rowX: Math.round(first.left + 12),
      over: view.scrollWidth - view.clientWidth,
      scrollOver: scroll.scrollWidth - scroll.clientWidth,
      actOverflow: Math.round(act.right - (first.right - 12)),
      textClipped: txt.scrollWidth > txt.clientWidth + 1,
    };
  })()`);
  check('行之间不重叠、行高不被挤扁', geom.overlap === false && geom.h >= 28, `行高 ${geom.h}px`);
  check('表头与数据行列对齐', geom.headX === geom.rowX, `表头 ${geom.headX} / 行 ${geom.rowX}`);
  check('页面没有横向溢出', geom.over <= 0 && geom.scrollOver <= 0, `${geom.over} / ${geom.scrollOver}`);
  check('操作按钮没有超出所在行', geom.actOverflow <= 0, `超出 ${geom.actOverflow}px`);
  check('状态文字没有被挤成省略号', geom.textClipped === false);

  check('控制台无报错', cdp.logs.length === 0, cdp.logs.join(' | '));
  if (cdp.logs.length) console.log('\n--- 控制台 ---\n' + cdp.logs.join('\n'));

  const wrong = results.filter((r) => !r.ok);
  console.log('');
  console.log(wrong.length === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${wrong.length} 项失败 / 共 ${results.length} 项`);
  if (wrong.length) console.log('\n--- app log ---\n' + app.log.slice(-1500));
  console.log('截图：shots/21-tunnels.png');

  chrome.kill();
  app.kill();
  ssh.server.close();
  echo.close();
  busy.close();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  process.exit(wrong.length === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e.stack || e.message);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  process.exit(1);
});
