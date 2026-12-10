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

import { HOME, NAS_DIR, makeFs, startFakeSsh } from './fake-sftp.mjs';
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
// 「下载到 NAS」的落点（测试里换成临时目录，避免往真实 /vol1 写东西）
const SAVE_ROOT = path.join(DATA_DIR, 'appshare');
const SAVE_DIR = path.join(SAVE_ROOT, 'sshapp');

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

function startApp() {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: {
      ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR, ALLOW_ANON: '1',
      SSHAPP_SAVE_ROOT: SAVE_ROOT, SSHAPP_SAVE_DIR: SAVE_DIR,
    },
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

  // 下载先弹落点：默认 NAS，目录是服务端的 @appshare 应用目录
  await cdp.eval(`document.getElementById('f-download').click()`);
  await cdp.until(`!document.getElementById('download-modal').hidden`, 4000);
  const dlDlg = await cdp.eval(`({
    name: document.getElementById('dl-name').textContent,
    nas: document.getElementById('dl-t-nas').checked,
    dir: document.getElementById('dl-dir').value,
    start: document.getElementById('dl-start').textContent.trim(),
    dirRow: !document.getElementById('dl-dir-row').hidden,
    sum: document.getElementById('dl-sum').textContent,
  })`);
  check('下载弹窗带上了文件名', dlDlg.name === 'readme.md', dlDlg.name);
  check('默认落点是 NAS，保存目录给出 @appshare/sshapp',
    dlDlg.nas && dlDlg.dir === SAVE_DIR && dlDlg.dirRow, `${dlDlg.dir}`);
  check('按钮文案说清会发生什么（保存到 NAS）', dlDlg.start === '保存到 NAS', dlDlg.start);
  fs.writeFileSync(path.join(ROOT, 'shots', '36-download-modal.png'), Buffer.from(
    (await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  // 切到「这台电脑」：目录行收起，只剩一句"系统下载文件夹"
  await cdp.eval(`document.getElementById('dl-t-local').click()`);
  const dlLocalUi = await cdp.eval(`({
    dirRow: !document.getElementById('dl-dir-row').hidden,
    start: document.getElementById('dl-start').textContent.trim(),
    sum: document.getElementById('dl-sum').textContent.trim(),
    nasActive: document.getElementById('dl-t-nas').closest('.dl-opt').classList.contains('is-active'),
  })`);
  check('选「这台电脑」后不再问目录，并说明去向',
    !dlLocalUi.dirRow && /下载/.test(dlLocalUi.start) && /下载/.test(dlLocalUi.sum) && !dlLocalUi.nasActive,
    `${dlLocalUi.start} / ${dlLocalUi.sum}`);

  await cdp.eval(`document.getElementById('dl-start').click()`);
  await cdp.until(`document.getElementById('download-modal').hidden`, 4000);
  await cdp.until(`window.TransferQueue.stats.done >= 1`, 10000, 60);
  await sleep(400);
  const dlRec = await cdp.eval(`window.TransferQueue.history.find((h) => h.kind === 'down')`);
  check('本机下载进入队列并完成', dlRec && dlRec.status === 'done', dlRec ? `${dlRec.name}/${dlRec.got}B` : '无记录');
  check('本机下载写明去向（浏览器「下载」文件夹，不编路径）',
    /下载/.test(dlRec?.note || ''), dlRec?.note);
  check('下载的文件真的落到了本地下载目录',
    fs.existsSync(path.join(DL_DIR, 'readme.md')), path.join(DL_DIR, 'readme.md'));

  // 再下同一份，这次存到 NAS：落地路径必须能在传输记录里看到
  await cdp.eval(`document.getElementById('f-download').click()`);
  await cdp.until(`!document.getElementById('download-modal').hidden`, 4000);
  await cdp.eval(`document.getElementById('dl-t-nas').click()`);
  await cdp.eval(`document.getElementById('dl-start').click()`);
  await cdp.until(`document.getElementById('download-modal').hidden`, 4000);
  await cdp.until(`window.TransferQueue.history.some((h) => h.kind === 'save' && h.status === 'done')`, 15000, 60);
  const saveRec = await cdp.eval(`window.TransferQueue.history.find((h) => h.kind === 'save')`);
  const savePath = saveRec?.savedPath || '';
  check('存到 NAS：完成并记住绝对落地路径',
    saveRec?.status === 'done' && savePath.startsWith(SAVE_DIR), savePath);
  check('存到 NAS 的文件真的在磁盘上（内容一致）',
    savePath && fs.existsSync(savePath) && fs.readFileSync(savePath, 'utf8') === '# hello\n',
    savePath && `${fs.readFileSync(savePath, 'utf8').length}B`);
  check('传输记录里的路径可点击复制（不是一段死文本）',
    await cdp.eval(`[...document.querySelectorAll('#tx-list .tx-sub')].some((n) => n.dataset.copy && n.classList.contains('is-copy'))`));

  // ── 4. 上传按钮：目标永远是当前文件夹，来源在弹窗里选 ──
  // 先选中一个目录再点上传：这是最容易被"上传到选中项"实现坑到的动作
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#f-rows tr')].find((r) => r.querySelector('.flabel')?.textContent === 'projects');
    row.click();
  })()`);
  await cdp.eval(`document.getElementById('f-upload-btn').click()`);
  await cdp.until(`!document.getElementById('upload-modal').hidden`, 4000);
  const upState = await cdp.eval(`(() => {
    const btn = document.getElementById('f-upload-btn');
    const start = document.getElementById('up-start');
    return {
      dst: document.getElementById('up-dst').textContent,
      bg: getComputedStyle(btn).backgroundColor,
      color: getComputedStyle(btn).color,
      tab: document.querySelector('.up-tab.is-active')?.dataset.src,
      startDisabled: start.disabled,
      startBg: getComputedStyle(start).backgroundColor,
      startImg: getComputedStyle(start).backgroundImage,
      startColor: getComputedStyle(start).color,
    };
  })()`);
  check('上传弹窗的目标是当前文件夹（选中项目录也不改）', upState.dst === HOME, upState.dst);
  check('上传按钮用蓝色图标区分，但常态不挂底色（不显得像一直被选中）',
    upState.bg === 'rgba(0, 0, 0, 0)' && upState.color === 'rgb(22, 119, 255)', `${upState.bg} / ${upState.color}`);
  check('「开始上传」默认就是蓝色主按钮（不是灰色禁用态）',
    upState.startDisabled === false && /gradient|rgb\(/.test(upState.startImg), `${upState.startImg} / ${upState.startColor}`);
  check('默认停在本机文件页签', upState.tab === 'local', upState.tab);

  fs.writeFileSync(path.join(ROOT, 'shots', '15-upload.png'), Buffer.from(
    (await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  await cdp.eval(`document.getElementById('up-start').click()`);
  const emptyHint = await cdp.eval(`({
    msg: document.getElementById('up-msg').textContent,
    open: !document.getElementById('upload-modal').hidden,
  })`);
  check('未选文件时给出可操作的提示，弹窗不关',
    /先选文件/.test(emptyHint.msg) && emptyHint.open, emptyHint.msg);

  // ── 5. 真上传：给隐藏 input 塞文件，列表里列出来，再点开始 ──
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#f-file' });
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [UPLOAD_SRC] });
  await cdp.until(`document.querySelectorAll('#up-local-list .up-item').length === 1`, 5000);
  const picked = await cdp.eval(`({
    name: document.querySelector('#up-local-list .up-name')?.textContent,
    sum: document.getElementById('up-sum').textContent,
  })`);
  check('选中的本机文件先列出来（可以反悔再改）',
    picked.name === path.basename(UPLOAD_SRC) && /1 个文件/.test(picked.sum), `${picked.name} / ${picked.sum}`);

  await cdp.eval(`document.getElementById('up-start').click()`);
  await cdp.until(`document.getElementById('upload-modal').hidden`, 4000);
  const uploadName = path.basename(UPLOAD_SRC);
  await cdp.until(`[...document.querySelectorAll('#f-rows tr .flabel')].some((n) => n.textContent === ${JSON.stringify(path.basename(UPLOAD_SRC))})`, 12000);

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

  // ── 6. 从 NAS 上选一个已有文件复制过来（服务端复制，不经过本机） ──
  await cdp.eval(`document.getElementById('f-upload-btn').click()`);
  await cdp.until(`!document.getElementById('upload-modal').hidden`, 4000);
  await cdp.eval(`document.querySelector('.up-tab[data-src="nas"]').click()`);
  await cdp.until(`document.querySelectorAll('#up-nas-list .up-row').length > 0`, 8000);
  const nasFirst = await cdp.eval(`({
    crumb: document.getElementById('up-nas-crumbs').textContent,
    rows: [...document.querySelectorAll('#up-nas-list .up-row-name')].slice(0, 4).map((n) => n.textContent),
  })`);
  check('NAS 页签默认停在 /vol1/1000（不是家目录）', nasFirst.crumb === '/vol1/1000' && nasFirst.rows.length > 0,
    `${nasFirst.crumb} [${nasFirst.rows.join(',')}]`);
  check('默认目录列的是 NAS 用户目录里的东西（downloads / photo / note.txt）',
    ['downloads', 'photo', 'note.txt'].every((n) => nasFirst.rows.includes(n)), nasFirst.rows.join(','));
  fs.writeFileSync(path.join(ROOT, 'shots', '35-upload-nas-default.png'), Buffer.from(
    (await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  // 关掉重开：默认目录要可预期，不能因为上次浏览过别处就停在那儿
  await cdp.eval(`document.getElementById('up-cancel').click()`);
  await cdp.until(`document.getElementById('upload-modal').hidden`, 4000);
  await cdp.eval(`document.getElementById('f-upload-btn').click()`);
  await cdp.until(`!document.getElementById('upload-modal').hidden`, 4000);
  await cdp.eval(`document.querySelector('.up-tab[data-src="nas"]').click()`);
  await cdp.until(`document.querySelectorAll('#up-nas-list .up-row').length > 0`, 8000);
  const reopened = await cdp.eval(`document.getElementById('up-nas-crumbs').textContent`);
  check('关掉重开 NAS 页签仍从 /vol1/1000 开始（不记上次浏览位置）', reopened === '/vol1/1000', reopened);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#up-nas-list .up-row')].find((r) => r.querySelector('.up-row-name')?.textContent === 'downloads');
    row.click();
  })()`);
  await cdp.until(`document.getElementById('up-nas-crumbs').textContent === '/vol1/1000/downloads'`, 8000);
  check('从默认目录能继续往下走（面包屑到 downloads）', true);

  await cdp.eval(`document.querySelector('#up-nas-crumbs .crumb').click()`);
  await cdp.until(`document.getElementById('up-nas-crumbs').textContent === '/'`, 8000);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#up-nas-list .up-row')].find((r) => r.querySelector('.up-row-name')?.textContent === 'tmp');
    row.click();
  })()`);
  await cdp.until(`document.getElementById('up-nas-crumbs').textContent === '/tmp'`, 8000);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#up-nas-list .up-row')].find((r) => r.querySelector('.up-row-name')?.textContent === 'keep.txt');
    row.querySelector('.up-cb').click();
  })()`);
  const nasSel = await cdp.eval(`({
    sum: document.getElementById('up-sum').textContent,
    sel: document.querySelectorAll('#up-nas-list .up-row.is-sel').length,
    dst: document.getElementById('up-dst').textContent,
  })`);
  check('NAS 侧勾选后显示汇总，并说明不经过本机',
    nasSel.sel === 1 && /1 项/.test(nasSel.sum) && /不经过本机/.test(nasSel.sum), nasSel.sum);
  check('切到 NAS 页签后目标路径不变', nasSel.dst === HOME, nasSel.dst);

  fs.writeFileSync(path.join(ROOT, 'shots', '32-upload-nas.png'), Buffer.from(
    (await cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

  await cdp.eval(`document.getElementById('up-start').click()`);
  await cdp.until(`document.getElementById('upload-modal').hidden`, 4000);
  await cdp.until(`window.TransferQueue.history.some((h) => h.kind === 'copy' && h.status === 'done')`, 15000, 60);
  const copyRec = await cdp.eval(`window.TransferQueue.history.find((h) => h.kind === 'copy')`);
  const copied = (function find() {
    const parts = `${HOME}/keep.txt`.split('/').filter(Boolean);
    let cur = fsdb.root;
    for (const p of parts) {
      if (!cur || cur.type !== 'dir') return null;
      cur = cur.children.get(p);
    }
    return cur;
  })();
  check('NAS 内复制进队列并完成', copyRec && copyRec.status === 'done', copyRec ? `${copyRec.name}/${copyRec.got}B` : '无记录');
  check('复制出来的文件内容一致（不需要经过本机）', copied && copied.content.toString('utf8') === 'keep\n',
    copied ? `${copied.content.length}B` : '未找到');

  shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', '33-upload-done.png'), Buffer.from(shot.data, 'base64'));

  /* ── 清屏：擦掉屏幕上的输出（连滚动区），再把提示符交还给 shell ── */
  {
    const btn = await cdp.eval(`(() => {
      const b = document.getElementById('btn-clear-screen');
      return { hidden: b.hidden, text: b.textContent.trim(), title: b.title };
    })()`);
    check('工具条上有「清屏」', btn.hidden === false && btn.text === '清屏', JSON.stringify(btn));
    check('标题写明连滚动区一起清、且不动命令',
      /滚动区|输出/.test(btn.title) && /命令/.test(btn.title), btn.title);

    // 造一屏真输出：不用等远端命令，直接喂一段和用户截图里一样长的 sudo usage
    await cdp.eval(`window.SshBridge.feed(
      'usage: sudo -h | -K | -k | -V\\r\\n' +
      'usage: sudo -v [-ABknS] [-g group] [-h host] [-p prompt] [-u user]\\r\\n' +
      'usage: sudo -l [-ABknS] [-g group] [-h host] [-p prompt] [-U user] [command]\\r\\n')`);
    await sleep(120);
    const before = await cdp.eval(`window.SshBridge.termText()`);
    check('清屏前屏幕上确实有输出', /usage: sudo/.test(before), `${before.trim().split('\n').length} 行`);

    await cdp.eval(`document.getElementById('btn-clear-screen').click()`);
    // 等 Ctrl+L 走完 WS → 假 shell → 回显这一圈
    await sleep(400);
    const after = await cdp.eval(`window.SshBridge.termText()`);
    check('旧输出没了（可视区）', !/usage: sudo/.test(after), after.trim().slice(0, 60));
    // term.clear() 连滚动区一起清；只清可视区的话这里还能翻出旧行
    const buf = await cdp.eval(`(() => {
      const b = window.SshBridge;
      return { text: b.termText(), size: b.size() };
    })()`);
    const lines = buf.text.split('\n').filter((l) => l.trim());
    check('滚动区也清了（鼠标往上滚翻不出旧输出）', lines.length <= 1, `${lines.length} 行非空`);
    check('提示符被 shell 重画回来（不是一块空白屏）', /root@fake:~#/.test(buf.text), buf.text.trim().slice(0, 40));

    // 再点一次：本来就没内容时也不该报错
    await cdp.eval(`document.getElementById('btn-clear-screen').click()`);
    await sleep(200);
    const again = await cdp.eval(`window.SshBridge.termText()`);
    check('空屏再清一次不炸（幂等）', !/usage: sudo/.test(again), again.trim().slice(0, 40));

    // 清屏不该碰会话：会话还挂着
    const still = await cdp.eval(`window.SshBridge.current()`);
    check('清屏不动会话（没断线、没重连）', typeof still === 'string' && still.length > 0, String(still));

    shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(ROOT, 'shots', '34-clear-screen.png'), Buffer.from(shot.data, 'base64'));
  }

  /* ── 刷新会话缓存：动的是 NAS 上那个会话的目录/环境变量，不是本地设置 ── */
  {
    const btn = await cdp.eval(`(() => {
      const b = document.getElementById('btn-clear-cache');
      return { hidden: b.hidden, text: b.textContent.trim(), title: b.title };
    })()`);
    check('会话连上后工具条出现「刷新缓存」', btn.hidden === false && btn.text === '刷新缓存', JSON.stringify(btn));
    check('按钮标题写明只动会话端、不动本地',
      /会话/.test(btn.title) && /本地/.test(btn.title), btn.title);

    // 先让补全目录缓存真的有东西：刷一个空缓存证明不了任何事
    const sid = await cdp.eval(`SessionCache.current()`);
    check('按钮模块知道当前会话（刷的是这一个，不是全部）', !!sid, sid || '');
    const warmed = await cdp.eval(`fetch('/api/shell/complete?sessionId=' + encodeURIComponent(${JSON.stringify(sid)}) + '&line=' + encodeURIComponent('cat re')).then((r) => r.json())`);
    check('补全先跑一次，把目录缓存焐热',
      Array.isArray(warmed?.items) && warmed.items.some((i) => i.text === 'readme.md'),
      JSON.stringify((warmed?.items || []).map((i) => i.text)));

    // 放一个探针，确认刷新缓存不会顺手把本地设置一起清了
    await cdp.eval(`localStorage.setItem('sshapp.cache.probe', '1')`);

    await cdp.eval(`document.getElementById('btn-clear-cache').click()`);
    await cdp.until(`document.querySelector('.cache-toast')`, 4000);
    const toast = await cdp.eval(`document.querySelector('.cache-toast').textContent`);
    check('刷完给一句结果，不是静默成功',
      /已刷新|本来就没缓存|已经断开/.test(toast), toast);
    // 只清到家目录时不该硬凑明细（「家目录」对用户没意义），所以这里验的是
    // 文案拼接没出错，而不是必须出现某一项
    check('结果里点出真刷掉了什么（不是笼统一句「成功」）',
      /已刷新会话缓存：/.test(toast) && /目录|命令表|环境变量/.test(toast), toast);
    check('文案干净：没有裸露的 undefined / NaN / null',
      !/undefined|NaN|null/.test(toast), toast);

    shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(ROOT, 'shots', '37-refresh-cache.png'), Buffer.from(shot.data, 'base64'));

    const hit = await cdp.eval(`performance.getEntriesByType('resource')
      .some((e) => e.name.indexOf('/api/cache/clear') >= 0)`);
    check('确实调到了缓存刷新接口', hit === true);

    const kept = await cdp.eval(`localStorage.getItem('sshapp.cache.probe')`);
    check('不动本地设置（localStorage 里原有的项一个不少）', kept === '1', String(kept));
    await cdp.eval(`localStorage.removeItem('sshapp.cache.probe')`);
  }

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
