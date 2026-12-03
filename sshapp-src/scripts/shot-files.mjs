#!/usr/bin/env node
// 文件面板（M2-03）的 UI 归真验证：假 SSH + 真应用 + 无头 Chrome 真点。
//
// 后端有 119 项测试，但"面板接错了线"只有真渲染 + 真点击能暴露：
// 面包屑不更新、双击不进入、上传进度不动、隐藏 input 没绑上——都属这一类。
//
// 用法：node scripts/shot-files.mjs
// 产出：shots/14-files.png、shots/15-upload.png
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { HOME, makeFs, startFakeSsh } from './fake-sftp.mjs';
import { CDP, launchChrome, sleep } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18117;
const SSH_PORT = 18324;
const CDP_PORT = 9334;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-files-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-files-${Date.now()}`);
const UPLOAD_SRC = path.join(os.tmpdir(), `ui-上传-${Date.now()}.txt`);
const DL_DIR = path.join(os.tmpdir(), 'sshapp-dl');
const UPLOAD_BODY = '来自浏览器的一次真实上传\n第二行\n';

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

/** 给假文件系统补一点"像真机"的结构，截图看起来才有信息量 */
function seed(fsdb) {
  const now = Math.floor(Date.now() / 1000);
  const dir = () => ({ type: 'dir', mode: 0o040755, uid: 0, gid: 0, mtime: now, children: new Map() });
  const file = (text, mode = 0o100644) => ({
    type: 'file', mode, uid: 0, gid: 0, mtime: now - 3600, content: Buffer.from(text),
  });

  fsdb.put(`${HOME}/projects`, dir());
  fsdb.put(`${HOME}/projects/app.js`, file("console.log('hi');\n"));
  fsdb.put(`${HOME}/projects/deploy.sh`, file('#!/bin/sh\nset -e\n', 0o100755));
  fsdb.put(`${HOME}/projects/src`, dir());
  fsdb.put(`${HOME}/projects/src/main.c`, file('int main(void) { return 0; }\n'));
  fsdb.put(`${HOME}/logs`, dir());
  fsdb.put(`${HOME}/logs/nginx.log`, file('127.0.0.1 - - "GET / HTTP/1.1" 200\n'.repeat(40)));
  fsdb.put(`${HOME}/logs/app.log`, file('boot ok\n'.repeat(200)));
  fsdb.put(`${HOME}/中文说明.txt`, file('用 UTF-8 存的中文文件名\n'));
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
  fs.writeFileSync(UPLOAD_SRC, UPLOAD_BODY, 'utf8');

  const fsdb = makeFs();
  seed(fsdb);
  const ssh = await startFakeSsh(fsdb, { port: SSH_PORT });
  const app = startApp();
  await waitHealthy();

  const { host } = await api('POST', '/api/hosts', {
    name: 'web-01', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'x', noRememberPassword: true,
  });

  const { child: chrome, url } = await launchChrome({ port: CDP_PORT, profile: PROFILE });
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  // 无头模式下不设这个，点击下载会被静默丢掉
  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR }).catch(() => {});

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await cdp.until(`!!document.querySelector('#host-list .host-item')`, 10000);
  // WS 必须已经 auth 完（状态栏"就绪"）再点，否则 open 帧会被 send() 丢掉
  await cdp.until(`/就绪/.test(document.getElementById('conn-text').textContent)`, 10000);

  // ── 1. 真点一下主机行，走完整的 openHost → ready → 文件面板装载 ──
  await cdp.eval(`document.querySelector('#host-list .host-item').click()`);
  // 首次连接会弹主机密钥确认（TOFU），这一步也是真实用户必经的
  await cdp.until(`!document.getElementById('hostkey-modal').hidden`, 8000);
  await cdp.eval(`document.getElementById('hk-trust').click()`);
  try {
    await cdp.until(`/已连接|已续接/.test(document.getElementById('conn-text').textContent)`, 10000);
  } catch (e) {
    const diag = await cdp.eval(`({
      conn: document.getElementById('conn-text').textContent,
      hosts: document.querySelectorAll('#host-list .host-item').length,
      cls: document.querySelector('#host-list .host-item')?.className,
      dot: document.getElementById('conn-dot').className,
      filesStatus: document.getElementById('f-status').textContent,
    })`);
    console.log('诊断：', JSON.stringify(diag));
    console.log('--- app log ---\n' + app.log.slice(-2000));
    console.log('--- console ---\n' + cdp.logs.join('\n'));
    throw e;
  }
  await cdp.until(`document.querySelectorAll('#f-rows tr').length > 0`, 10000);

  const home = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('#f-rows tr')];
    const panel = document.getElementById('panel').getBoundingClientRect();
    const files = document.getElementById('files').getBoundingClientRect();
    return {
      crumbs: document.getElementById('f-crumbs').textContent,
      status: document.getElementById('f-status').textContent,
      rows: rows.map((r) => r.querySelector('.flabel')?.textContent),
      treeActive: document.querySelector('#f-tree .trow.is-active .tname')?.textContent || '',
      treeNodes: document.querySelectorAll('#f-tree .trow').length,
      expanded: document.getElementById('app').classList.contains('files-open'),
      panelH: Math.round(panel.height),
      filesH: Math.round(files.height),
      treeW: Math.round(document.getElementById('f-tree').getBoundingClientRect().width),
      tableW: Math.round(document.getElementById('f-table').getBoundingClientRect().width),
    };
  })()`);

  console.log('\n文件面板：');
  console.log(`  面包屑 ${home.crumbs}   状态 ${home.status}`);
  console.log(`  目录树 ${home.treeNodes} 个节点，当前 ${home.treeActive}；双栏 ${home.treeW}px + ${home.tableW}px`);
  console.log(`  面板高 ${home.panelH}px（列表区 ${home.filesH}px），展开=${home.expanded}`);
  console.log(`  首屏条目：${home.rows.join('  ')}`);

  check('面板从占位变成双栏（目录树 + 文件表都有宽度）', home.treeW > 120 && home.tableW > 400, `${home.treeW}/${home.tableW}`);
  check('首屏自动展开，列表区不是三行的高度', home.expanded && home.filesH > 200, `filesH=${home.filesH}`);
  check('面包屑落在主目录', home.crumbs === HOME, home.crumbs);
  check('目录优先排序（目录在前，且大小写/中文都不乱）', home.rows[0] === 'logs' || home.rows[0] === 'projects', home.rows.slice(0, 3).join(','));
  check('中文文件名正常显示', home.rows.includes('中文说明.txt'), home.rows.join(','));

  let shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', '14-files.png'), Buffer.from(shot.data, 'base64'));

  // ── 2. 双击进入子目录，再点「上一级」回来 ──
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#f-rows tr')].find((r) => r.querySelector('.flabel')?.textContent === 'projects');
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  })()`);
  await cdp.until(`document.getElementById('f-crumbs').textContent.endsWith('projects')`, 8000);
  const inside = await cdp.eval(`[...document.querySelectorAll('#f-rows tr .flabel')].map((n) => n.textContent)`);
  check('双击目录进入子目录', inside.includes('app.js') && inside.includes('deploy.sh'), inside.join(','));

  // 树是异步渲染的（要拉子目录），等它把 projects 的子节点挂上再断言
  await cdp.until(`document.querySelectorAll('#f-tree .trow').length > ${home.treeNodes}`, 8000);
  const treeNow = await cdp.eval(`({
    active: document.querySelector('#f-tree .trow.is-active .tname')?.textContent || '',
    nodes: document.querySelectorAll('#f-tree .trow').length,
  })`);
  check('目录树跟随当前路径高亮并自动展开', treeNow.active === 'projects' && treeNow.nodes > home.treeNodes, JSON.stringify(treeNow));

  await cdp.eval(`document.getElementById('f-up').click()`);
  await cdp.until(`document.getElementById('f-crumbs').textContent === '${HOME}'`, 8000);
  check('「上一级」回到主目录', true);

  // ── 3. 选中文件 → 下载 → 传输条走完 ──
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#f-rows tr')].find((r) => r.querySelector('.flabel')?.textContent === 'readme.md');
    row.click();
  })()`);
  const sel = await cdp.eval(`({
    dl: document.getElementById('f-download').disabled,
    info: document.getElementById('f-selinfo').textContent,
  })`);
  check('选中文件后操作按钮解禁并显示详情', sel.dl === false && /readme\.md/.test(sel.info), sel.info);

  await cdp.eval(`document.getElementById('f-download').click()`);
  // 传输细节归「传输」页签（M2-04），文件面板这里只确认任务真的完成并落盘
  await cdp.until(`window.TransferQueue.stats.done >= 1`, 10000, 60);
  await sleep(400);
  const dlRec = await cdp.eval(`window.TransferQueue.history.find((h) => h.kind === 'down')`);
  check('下载进入传输队列并完成', dlRec && dlRec.status === 'done', dlRec ? `${dlRec.name}/${dlRec.got}B` : '无记录');
  check('下载的文件真的落到了本地下载目录',
    fs.existsSync(path.join(DL_DIR, 'readme.md')), path.join(DL_DIR, 'readme.md'));

  // ── 4. 真上传：给隐藏 input 塞文件，等列表刷新 ──
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#f-file' });
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [UPLOAD_SRC] });
  await cdp.until(`[...document.querySelectorAll('#f-rows tr .flabel')].some((n) => n.textContent === ${JSON.stringify(path.basename(UPLOAD_SRC))})`, 12000);

  const uploadName = path.basename(UPLOAD_SRC);
  await cdp.until(`window.TransferQueue.history.some((h) => h.kind === 'up' && h.name === ${JSON.stringify(path.basename(UPLOAD_SRC))})`, 15000, 60);
  const upRec = await cdp.eval(`window.TransferQueue.history.find((h) => h.kind === 'up')`);
  const node = fsdb && (function find() {
    const parts = `${HOME}/${uploadName}`.split('/').filter(Boolean);
    let cur = fsdb.root;
    for (const p of parts) {
      if (!cur || cur.type !== 'dir') return null;
      cur = cur.children.get(p);
    }
    return cur;
  })();

  check('上传后列表出现新文件', true, uploadName);
  check('远端内容与本地文件逐字节一致', node && node.content.toString('utf8') === UPLOAD_BODY, node ? `${node.content.length}B` : '未找到');
  check('上传任务在队列里完成', upRec && upRec.status === 'done', upRec ? upRec.status : '无记录');

  shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', '15-upload.png'), Buffer.from(shot.data, 'base64'));

  check('控制台无报错', cdp.logs.length === 0, cdp.logs.join(' | '));
  if (cdp.logs.length) console.log('\n--- 控制台 ---\n' + cdp.logs.join('\n'));

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(failed.length === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed.length} 项失败 / 共 ${results.length} 项`);
  if (failed.length) console.log('\n--- app log ---\n' + app.log.slice(-1500));
  console.log(`截图：shots/14-files.png、shots/15-upload.png`);

  chrome.kill();
  app.kill();
  ssh.server.close();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  fs.rmSync(UPLOAD_SRC, { force: true });
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e.stack || e.message);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  process.exit(1);
});
