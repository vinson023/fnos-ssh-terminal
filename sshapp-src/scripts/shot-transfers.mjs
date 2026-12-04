#!/usr/bin/env node
// 传输队列（M2-04）的 UI 归真验证：假 SSH + 真应用 + 无头 Chrome 真点。
//
// 队列内核的并发/重试/取消逻辑在 test-transfer.mjs 里已经用假 runner 测过了，
// 这里要证明的是"接上了"：
//   · 暂停真的能拦住新任务（而不是按钮亮着、任务照跑）
//   · 三个文件同时进来时，真的只有 2 个在传（页面上看到的峰值，不是内核里的数字）
//   · 点「取消」的那个文件，远端真的没有产生
//   · 偶发 500 会自己重试，耗尽后点「重试」还能救回来
//   · 刷新页面后历史还在（localStorage），下载记录能重新下载
//
// 用法：node scripts/shot-transfers.mjs
// 产出：shots/19-transfers.png、shots/20-transfers-mixed.png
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
const APP_PORT = 18119;
const SSH_PORT = 18326;
const CDP_PORT = 9336;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-xfer-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-xfer-${Date.now()}`);
const TMP = path.join(os.tmpdir(), `sshapp-xfer-files-${Date.now()}`);
const DL_DIR = path.join(TMP, 'dl');

const MB = 1024 * 1024;
const BIG = 5 * MB;
const SMALL = 1 * MB;

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

const filesOf = (names, size, seed = 1) =>
  names.map((name, i) => {
    const p = path.join(TMP, name);
    fs.writeFileSync(p, Buffer.alloc(size, 0x41 + seed + i));
    return p;
  });

function nodeAt(fsdb, abs) {
  const parts = abs.split('/').filter(Boolean);
  let cur = fsdb.root;
  for (const p of parts) {
    if (!cur || cur.type !== 'dir') return null;
    cur = cur.children.get(p);
  }
  return cur || null;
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

/** 页面里的统计（队列自报的家底） */
const stats = (cdp) => cdp.eval('window.TransferQueue.stats');

async function shot(cdp, name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', name), Buffer.from(r.data, 'base64'));
}

/** 上传入口是弹窗：打开 → 塞文件 → 点「开始上传」 */
async function setFiles(cdp, files) {
  await cdp.eval(`document.getElementById('f-upload-btn').click()`);
  await cdp.until(`!document.getElementById('upload-modal').hidden`, 5000);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#f-file' });
  await cdp.send('DOM.setFileInputFiles', { nodeId, files });
  await cdp.until(`document.querySelectorAll('#up-local-list .up-item').length === ${files.length}`, 5000);
  await cdp.eval(`document.getElementById('up-start').click()`);
  await cdp.until(`document.getElementById('upload-modal').hidden`, 5000);
}

async function main() {
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(DL_DIR, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });

  const bigs = filesOf(['q1.bin', 'q2.bin', 'q3.bin'], BIG, 1);
  const smalls = filesOf(['c1.bin', 'c2.bin'], SMALL, 10);
  const flaky = filesOf(['flaky.bin'], 2 * MB, 20);

  const fsdb = makeFs();
  // flaky.bin 前三次打开都失败：正好把两次自动重试耗光，第 4 次（手动重试）才成功
  const ssh = await startFakeSsh(fsdb, {
    port: SSH_PORT,
    failTimes: { [`${HOME}/flaky.bin`]: 3 },
  });
  const app = startApp();
  await waitHealthy();

  await api('POST', '/api/hosts', {
    name: 'xfer-01', host: '127.0.0.1', port: SSH_PORT, username: 'root',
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
  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR }).catch(() => {});

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await cdp.until(`!!document.querySelector('#host-list .host-item')`, 10000);
  await cdp.until(`/就绪/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.eval(`document.querySelector('#host-list .host-item').click()`);
  await cdp.until(`!document.getElementById('hostkey-modal').hidden`, 8000);
  await cdp.eval(`document.getElementById('hk-trust').click()`);
  await cdp.until(`/已连接|已续接/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.until(`document.querySelectorAll('#f-rows tr').length > 0`, 10000);

  /* ── 1. 空态 ── */
  console.log('\n传输队列：');
  await cdp.eval(`document.querySelector('.tab[data-view="transfers"]').click()`);
  await cdp.until(`document.getElementById('transfers-view').hidden === false`, 5000);
  const empty = await cdp.eval(`({
    empty: !document.getElementById('tx-empty').hidden,
    rows: document.querySelectorAll('#tx-list .tx').length,
    filesHidden: document.getElementById('files').hidden,
    stat: document.getElementById('tx-stat').textContent,
  })`);
  check('点「传输」页签能切走，文件视图隐藏', empty.filesHidden === true && empty.rows === 0);
  check('空队列给出说明而不是一片空白', empty.empty === true, empty.stat);

  await cdp.eval(`document.querySelector('.tab[data-view="files"]').click()`);
  await cdp.until(`document.getElementById('files').hidden === false`, 5000);
  check('切回「文件」页签', true);

  /* ── 2. 先暂停，再拖三个文件进来 ── */
  await cdp.eval(`document.getElementById('tx-pause').click()`);
  await sleep(120);
  const paused = await cdp.eval(`({
    text: document.getElementById('tx-pause').textContent,
    on: document.getElementById('tx-pause').classList.contains('is-on'),
    paused: window.TransferQueue.stats && document.getElementById('tx-pause').classList.contains('is-on'),
  })`);
  check('暂停后按钮变成「继续排队」并高亮', paused.text === '继续排队' && paused.on === true, paused.text);

  await setFiles(cdp, bigs);
  await cdp.until(`window.TransferQueue.stats.queued === 3`, 8000);
  // 渲染是 rAF 节流的：stats 变了不等于 DOM 已经重画
  await cdp.until(`document.querySelectorAll('#f-transfers .xfer').length === 3`, 5000);
  const queued = await stats(cdp);
  check('暂停时新任务只排队、不启动', queued.queued === 3 && queued.running === 0,
    `${queued.queued} 排队 / ${queued.running} 运行`);

  const strip = await cdp.eval(`({
    hidden: document.getElementById('f-transfers').hidden,
    rows: document.querySelectorAll('#f-transfers .xfer').length,
    badge: document.getElementById('xfer-badge').hidden ? '' : document.getElementById('xfer-badge').textContent,
    text: document.getElementById('f-transfers').textContent,
  })`);
  check('文件视图底部出现活动条（不用切页签也看得见）', strip.hidden === false && strip.rows === 3, `${strip.rows} 行`);
  check('页签徽标显示待办数量', strip.badge === '3', strip.badge);
  check('活动条写的是"排队"而不是假装在传', /排队/.test(strip.text), strip.text.trim().slice(0, 40));

  await shot(cdp, '19-transfers.png');

  /* ── 3. 点活动条跳转，恢复后并发上限真的生效 ── */
  await cdp.eval(`document.getElementById('f-transfers').click()`);
  await cdp.until(`document.getElementById('transfers-view').hidden === false`, 5000);
  const rowsNow = await cdp.eval(`[...document.querySelectorAll('#tx-list .tx')].map((r) => ({
    name: r.querySelector('.tx-name').textContent,
    sub: r.querySelector('.tx-sub').textContent,
    acts: [...r.querySelectorAll('.tx-btn')].map((b) => b.textContent),
  }))`);
  check('三条任务都在列表里，且状态是排队中', rowsNow.length === 3 && rowsNow.every((r) => /排队中/.test(r.sub)),
    rowsNow.map((r) => r.sub).join(' | ').slice(0, 60));
  check('排队中的任务只能取消，不能重试', rowsNow.every((r) => r.acts.join(',') === '取消'), rowsNow[0].acts.join(','));

  // 采样页面上的"同时传输数"，这才是用户看到的并发
  await cdp.eval(`(() => {
    window.__peak = 0;
    window.__samples = 0;
    window.__t = setInterval(() => {
      const s = window.TransferQueue.stats;
      window.__peak = Math.max(window.__peak, s.running);
      window.__samples += 1;
    }, 5);
  })()`);

  await cdp.eval(`document.getElementById('tx-pause').click()`);
  await cdp.until(`window.TransferQueue.stats.active === 0 && window.TransferQueue.stats.done >= 3`, 40000, 40);
  await cdp.eval(`clearInterval(window.__t)`);
  const peak = await cdp.eval(`({ peak: window.__peak, samples: window.__samples })`);
  check('恢复后三个任务全部完成', (await stats(cdp)).done === 3);
  check('页面上同时传输的峰值等于并发数 2', peak.peak === 2, `峰值 ${peak.peak}（采样 ${peak.samples} 次）`);

  const upOk = bigs.map((p, i) => {
    const n = nodeAt(fsdb, `${HOME}/q${i + 1}.bin`);
    return n && n.content.equals(fs.readFileSync(p));
  });
  check('三个文件远端逐字节一致', upOk.every(Boolean), upOk.join(','));

  const doneRow = await cdp.eval(`document.querySelector('#tx-list .tx .tx-sub').textContent`);
  check('完成后状态显示大小与平均速度', /完成 · 5\.0 MB/.test(doneRow), doneRow);

  /* ── 4. 取消排队中的任务：远端不能留下半个文件 ── */
  await cdp.eval(`document.getElementById('tx-pause').click()`);
  await sleep(100);
  await setFiles(cdp, smalls);
  await cdp.until(`window.TransferQueue.stats.queued === 2`, 8000);

  // 最新入队的排在最上面，所以第一行是 c2.bin
  await cdp.until(`document.querySelector('#tx-list .tx .tx-name')?.textContent === 'c2.bin'`, 5000);
  const first = await cdp.eval(`document.querySelector('#tx-list .tx .tx-name').textContent`);
  check('新任务排在最上面', first === 'c2.bin', first);

  await cdp.eval(`document.querySelector('#tx-list .tx .tx-btn[data-act="cancel"]').click()`);
  await cdp.until(`window.TransferQueue.stats.cancelled === 1`, 5000);
  // 渲染是 rAF 节流的，状态变了不等于 DOM 已经重画
  await cdp.until(`/已取消/.test(document.querySelector('#tx-list .tx .tx-sub').textContent)`, 5000);
  const cancelledRow = await cdp.eval(`(() => {
    const row = document.querySelector('#tx-list .tx');
    return {
      cls: row.className,
      sub: row.querySelector('.tx-sub').textContent,
      acts: [...row.querySelectorAll('.tx-btn')].map((b) => b.textContent),
    };
  })()`);
  check('取消后行状态变「已取消」', /is-cancel/.test(cancelledRow.cls) && /已取消/.test(cancelledRow.sub), cancelledRow.sub);
  check('取消后可以重试或移除', cancelledRow.acts.join(',') === '重试,移除', cancelledRow.acts.join(','));

  await cdp.eval(`document.getElementById('tx-pause').click()`);
  await cdp.until(`window.TransferQueue.stats.active === 0`, 20000, 60);
  check('被取消的文件远端不存在（不会留半个文件）', nodeAt(fsdb, `${HOME}/c2.bin`) === null);
  const c1 = nodeAt(fsdb, `${HOME}/c1.bin`);
  check('同一批里没被取消的正常上传', c1 && c1.content.equals(fs.readFileSync(smalls[0])), c1 ? `${c1.content.length}B` : '缺失');

  /* ── 5. 偶发 500：自动重试两次，耗尽后手动重试救回来 ── */
  await setFiles(cdp, flaky);
  await cdp.until(`window.TransferQueue.stats.fail === 1`, 30000, 80);
  const failed = await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#tx-list .tx')].find((r) => r.querySelector('.tx-name').textContent === 'flaky.bin');
    return {
      cls: row.className,
      sub: row.querySelector('.tx-sub').textContent,
      acts: [...row.querySelectorAll('.tx-btn')].map((b) => b.textContent),
    };
  })()`);
  check('连续失败耗尽自动重试后标记失败', /is-fail/.test(failed.cls) && /失败/.test(failed.sub), failed.sub);
  check('失败原因写清楚（不是"错误"两个字）', /远端拒绝了该操作/.test(failed.sub), failed.sub);
  check('失败的任务可以重试', failed.acts.includes('重试'), failed.acts.join(','));
  // 排版这种事，"看起来还行"不算数：量一遍行高、重叠、横向溢出
  const geom = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('#tx-list .tx')].map((r) => r.getBoundingClientRect());
    let overlap = false;
    for (let i = 1; i < rows.length; i += 1) if (rows[i].top < rows[i - 1].bottom - 1) overlap = true;
    const list = document.getElementById('tx-list');
    const bar = document.querySelector('.tx-bar');
    return {
      h: Math.round(rows[0] ? rows[0].height : 0),
      overlap,
      listOver: list.scrollWidth - list.clientWidth,
      barOver: bar.scrollWidth - bar.clientWidth,
      viewW: Math.round(document.getElementById('transfers-view').getBoundingClientRect().width),
    };
  })()`);
  check('任务行之间不重叠、行高不被挤扁', geom.overlap === false && geom.h >= 40, `行高 ${geom.h}px，面板宽 ${geom.viewW}px`);
  check('列表没有横向溢出', geom.listOver <= 0, `溢出 ${geom.listOver}px`);
  check('工具栏一行放得下（统计与按钮不互相挤）', geom.barOver <= 0, `溢出 ${geom.barOver}px`);

  await shot(cdp, '20-transfers-mixed.png');

  const failBtn = `[...document.querySelectorAll('#tx-list .tx')].find((r) => r.querySelector('.tx-name').textContent === 'flaky.bin').querySelector('.tx-btn[data-act="retry"]')`;
  await cdp.eval(`${failBtn}.click()`);
  await cdp.until(`[...document.querySelectorAll('#tx-list .tx')].find((r) => r.querySelector('.tx-name').textContent === 'flaky.bin').className.includes('is-done')`, 20000, 60);
  const flakyNode = nodeAt(fsdb, `${HOME}/flaky.bin`);
  check('手动重试后成功，远端文件已写入', flakyNode && flakyNode.content.equals(fs.readFileSync(flaky[0])),
    flakyNode ? `${flakyNode.content.length}B` : '缺失');

  /* ── 6. 下载也进队列 ── */
  await cdp.eval(`document.querySelector('.tab[data-view="files"]').click()`);
  await cdp.until(`document.getElementById('files').hidden === false`, 5000);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#f-rows tr')].find((r) => r.querySelector('.flabel')?.textContent === 'readme.md');
    row.click();
  })()`);
  // 下载先弹落点：这里明确选「这台电脑」，避免上次记住的 NAS 落点影响断言
  await cdp.eval(`document.getElementById('f-download').click()`);
  await cdp.until(`!document.getElementById('download-modal').hidden`, 5000);
  await cdp.eval(`document.getElementById('dl-t-local').click()`);
  await cdp.eval(`document.getElementById('dl-start').click()`);
  await cdp.until(`document.getElementById('download-modal').hidden`, 5000);
  // 前面已经有 5 个完成（3 个大文件 + c1 + 重试成功的 flaky），下载完成是第 6 个
  await cdp.until(`window.TransferQueue.stats.done >= 6`, 15000, 60);
  const downRec = await cdp.eval(`window.TransferQueue.history.find((h) => h.kind === 'down')`);
  check('下载任务也进队列并完成', downRec && downRec.status === 'done' && downRec.name === 'readme.md',
    downRec ? `${downRec.name}/${downRec.status}` : '没有下载记录');

  /* ── 7. 刷新页面：历史从 localStorage 恢复 ── */
  await cdp.send('Page.reload');
  await cdp.until(`!!window.TransferQueue`, 10000);
  await cdp.until(`document.querySelectorAll('#tx-list .tx').length >= 5`, 8000);
  await cdp.eval(`document.querySelector('.tab[data-view="transfers"]').click()`);
  await sleep(150);
  const restored = await cdp.eval(`({
    rows: document.querySelectorAll('#tx-list .tx').length,
    sep: document.querySelector('.tx-sep')?.textContent || '',
    again: [...document.querySelectorAll('#tx-list .tx .tx-btn')].some((b) => b.textContent === '重新下载'),
    badgeHidden: document.getElementById('xfer-badge').hidden,
    active: window.TransferQueue.stats.active,
  })`);
  check('刷新后历史还在（不只是当前会话）', restored.rows >= 5, `${restored.rows} 条`);
  check('历史与当前会话之间有分隔说明', /更早的任务/.test(restored.sep), restored.sep);
  check('下载记录可以「重新下载」', restored.again === true);
  check('刷新后没有把历史当成进行中', restored.active === 0 && restored.badgeHidden === true);

  /* ── 8. 清空已结束 ── */
  await cdp.eval(`document.getElementById('tx-clear').click()`);
  await sleep(200);
  const cleared = await cdp.eval(`({
    rows: document.querySelectorAll('#tx-list .tx').length,
    empty: !document.getElementById('tx-empty').hidden,
    store: localStorage.getItem('sshapp.transfers.history.v1'),
    clearDisabled: document.getElementById('tx-clear').disabled,
  })`);
  check('清空已结束后列表为空并回到空态', cleared.rows === 0 && cleared.empty === true);
  check('清空同时清掉 localStorage，刷新不会复活', !cleared.store, String(cleared.store).slice(0, 30));
  check('没有可清的任务时按钮禁用', cleared.clearDisabled === true);

  check('控制台无报错', cdp.logs.length === 0, cdp.logs.join(' | '));
  if (cdp.logs.length) console.log('\n--- 控制台 ---\n' + cdp.logs.join('\n'));

  const wrong = results.filter((r) => !r.ok);
  console.log('');
  console.log(wrong.length === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${wrong.length} 项失败 / 共 ${results.length} 项`);
  if (wrong.length) console.log('\n--- app log ---\n' + app.log.slice(-1500));
  console.log('截图：shots/19-transfers.png、shots/20-transfers-mixed.png');

  chrome.kill();
  app.kill();
  ssh.server.close();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(wrong.length === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e.stack || e.message);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  process.exit(1);
});
