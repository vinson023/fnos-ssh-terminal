#!/usr/bin/env node
// 审计查询页（M3-05）的 UI 归真验证：真应用 + 无头 Chrome 真点。
//
// 分页/过滤/CSV 的语义在 test-audit.mjs 与 test-audit-api.mjs 里测过了。
// 这里只证明"用户看得见、点得动"：
//   · 点页签能切过来，文件/传输/隧道三个视图都隐藏
//   · 130 条记录先给 100 条，点「加载更早」补齐，之后按钮自己消失
//   · 日期分组条把跨天的记录分开（否则两个 21:05 挨在一起分不清哪天）
//   · 点一行能展开详情，且详情里没有把 ts/uid 重复列出来
//   · 类型筛选、关键字搜索真的改变结果；搜不到时给的是空态文案不是白屏
//   · 四列栅格对齐、不横向溢出
//
// 用法：node scripts/shot-audit.mjs
// 产出：shots/22-audit.png
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CDP, launchChrome, sleep } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18123;
const CDP_PORT = 9340;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-au-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-au-${Date.now()}`);
const UID = 'poc'; // ALLOW_ANON 的默认用户

// 出异常时也要能把子进程收掉：上一次就是没杀干净，旧实例还占着端口，
// 浏览器连到的是上一轮的数据目录，查出来的条数怎么都对不上
let app = null;
let chrome = null;

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

/* ── 造数据：150 条，跨三天，覆盖全部事件类型 ──
 * 直接写 JSONL 而不是"真的去开会话"：这一页要验的是查询与渲染，
 * 而事件是怎么产生的已经在 test-audit-api.mjs 里验过了。
 *
 * 期望值一律由这份数据现算（今天多少条、sftp 多少条、含 nginx 多少条），
 * 不在断言里写死数字——否则换个时区、恰好跨零点跑，测试就红了。
 */
function seed() {
  const now = Date.now();
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const t0 = startOfToday.getTime();
  // 今天这批从「三小时前」往后排；凌晨跑的时候退到当天 00:01，避免排到昨天
  const base = Math.max(now - 3 * 3600e3, t0 + 60e3);
  const events = [
    'session_open', 'session_close', 'sftp_upload', 'sftp_download', 'sftp_rename',
    'sftp_remove', 'tunnel_start', 'host_created', 'hostkey_changed', 'access_denied',
  ];
  const stamp = (i) => {
    if (i < 120) return base + i * 20000; // 今天，间隔 20s
    if (i < 135) return t0 - 3600e3 - (i - 120) * 60000; // 昨天 23 点档
    return t0 - 5 * 86400e3 + (i - 135) * 60000; // 五天前
  };
  const rows = [];
  for (let i = 0; i < 150; i += 1) {
    // 今天最后写入的那条固定为 session_close：它是整份日志里最新的一条，
    // 也是"退出码 chip"唯一能落在首行的位置
    const ev = i === 119 ? 'session_close' : events[i % events.length];
    const rec = { ts: new Date(stamp(i)).toISOString(), uid: UID, event: ev };
    if (ev.startsWith('session')) {
      Object.assign(rec, { sessionId: `s_${i}`, hostId: 'h_1', host: `10.0.0.${(i % 9) + 1}`, port: 22, ip: '192.168.5.20', hostKey: 'SHA256:abc' });
      // 最新的一条（i=119，今天最后写入）故意给个非零退出码，用来验"退出码 chip"
      if (ev === 'session_close') {
        Object.assign(rec, i === 119
          ? { durationMs: 92000, exitCode: 1 }
          : { durationMs: 65000 + i * 1000, exitCode: 0 });
      }
    } else if (ev.startsWith('sftp') || ev.startsWith('tunnel')) {
      const p = i % 3 === 0 ? `/home/www/站点-${i % 20}/nginx.conf` : `/data/app/log-${i}.txt`;
      Object.assign(rec, { sessionId: `s_${i}`, path: p, size: 1024 * (i + 1) });
      if (ev === 'sftp_rename') Object.assign(rec, { from: p, to: '/data/bak.txt' });
    } else if (ev === 'host_created') {
      Object.assign(rec, { hostId: 'h_1', host: '10.0.0.9', port: 22, auth: 'password' });
    } else if (ev === 'hostkey_changed') {
      Object.assign(rec, { hostId: 'h_1', host: '10.0.0.9', port: 22, fingerprint: 'SHA256:new', previous: 'SHA256:old' });
    } else {
      Object.assign(rec, { sessionId: `s_${i}`, owner: 'bob', where: 'tunnel' });
    }
    rows.push(rec);
  }
  // 日志是追加写的，文件里必须是旧 → 新，读取端才谈得上"反向分页"
  rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  return rows;
}

function startApp() {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR, ALLOW_ANON: '1', HEARTBEAT_MS: '5000' },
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
    } catch { /* 未就绪 */ }
    await sleep(250);
  }
  throw new Error('应用未就绪');
}

async function shot(cdp, name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', name), Buffer.from(r.data, 'base64'));
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });

  const rows = seed();
  const dir = path.join(DATA_DIR, 'users', UID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'audit.log'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));

  const cntSftp = rows.filter((r) => r.event.startsWith('sftp')).length;
  const cntNginx = rows.filter((r) => JSON.stringify(r).includes('nginx')).length;
  const cntSec = rows.filter((r) => /hostkey|access/.test(r.event)).length;
  // 默认筛选是「今天」，所以首屏能看到的只是当天那批
  const localDay = (iso) => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  };
  const today = localDay(new Date().toISOString());
  const cntToday = rows.filter((r) => localDay(r.ts) === today).length;
  const cntTotal = rows.length;
  const dayGroups = new Set(rows.map((r) => localDay(r.ts))).size;
  const firstPage = Math.min(100, cntToday);

  app = startApp();
  await waitHealthy();

  let url;
  ({ child: chrome, url } = await launchChrome({ port: CDP_PORT, profile: PROFILE }));
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  // 等 onclick 挂上，而不是等元素出现：元素一解析完就在，脚本是之后才执行的，
  // 这时候点等于点了个寂寞
  await cdp.until(`typeof document.querySelector('.tab[data-view="audit"]')?.onclick === 'function'`, 10000);

  console.log('\n审计页签：');
  await cdp.eval(`document.querySelector('.tab[data-view="audit"]').click()`);
  await cdp.until(`document.getElementById('audit-view').hidden === false`, 5000);
  await cdp.until(`document.querySelectorAll('#au-list .au-row').length === ${firstPage}`, 8000);

  const basic = await cdp.eval(`({
    rows: document.querySelectorAll('#au-list .au-row').length,
    files: document.getElementById('files').hidden,
    tx: document.getElementById('transfers-view').hidden,
    tn: document.getElementById('tunnels-view').hidden,
    foot: document.querySelector('.files-foot').hidden,
    stat: document.getElementById('au-stat').textContent,
    more: !document.getElementById('au-more').hidden,
    days: [...document.querySelectorAll('#au-list .au-day')].map((d) => d.textContent),
  })`);
  check('点「审计」页签能切走，其余三个视图都隐藏', basic.files && basic.tx && basic.tn && basic.rows === firstPage);
  check('文件面板底部计数也跟着隐藏（不然会显示「2 项」）', basic.foot === true);
  check('默认只看今天，一页 100 条并给出「加载更早」', basic.rows === firstPage && basic.more === true, basic.stat);
  check('今天的记录归在「今天」这一组下', basic.days.length === 1 && basic.days[0] === '今天', basic.days.join(' / '));

  const first = await cdp.eval(`(() => {
    const r = document.querySelector('#au-list .au-row');
    return {
      cls: r.className,
      ev: r.dataset.ev,
      label: r.querySelector('.au-ev span').textContent,
      time: r.querySelector('.au-time').textContent,
      target: r.querySelector('.au-target').textContent,
      res: r.querySelector('.au-res').textContent,
      chip: r.querySelector('.au-exit') ? r.querySelector('.au-exit').textContent : '',
    };
  })()`);
  check('最新一条排在最前', first.ev === 'session_close', first.ev);
  check('事件显示中文而不是事件码', first.label === '结束会话');
  check('结果显示时长', /1 分 \d+ 秒/.test(first.res), first.res);
  check('非零退出码单独标出来', first.chip === '退出 1', first.chip);
  check('时间列只有时分秒（日期在分组条上）', /^\d{2}:\d{2}:\d{2}$/.test(first.time), first.time);

  const labels = await cdp.eval(`[...new Set([...document.querySelectorAll('#au-list .au-ev span')].map((s) => s.textContent))]`);
  check('没有把事件码直接甩给用户', labels.every((s) => !/^[a-z_]+$/.test(s)), labels.join(','));

  /* ── 展开详情 ── */
  await cdp.eval(`document.querySelector('#au-list .au-row').click()`);
  await cdp.until(`!document.querySelector('#au-list .au-row .au-detail').hidden`, 4000);
  const detail = await cdp.eval(`({
    open: document.querySelector('#au-list .au-row').classList.contains('is-open'),
    lines: [...document.querySelectorAll('#au-list .au-row .au-detail .au-kv')].map((n) => n.textContent),
    spans: (() => { const d = document.querySelector('#au-list .au-row .au-detail'); return d.getBoundingClientRect().width; })(),
    rowW: document.querySelector('#au-list .au-row').getBoundingClientRect().width,
  })`);
  check('点一行能展开详情', detail.open && detail.lines.length > 3, `${detail.lines.length} 行`);
  check('详情里带来源 IP', detail.lines.some((l) => l.includes('来源 IP') && l.includes('192.168.5.20')));
  check('详情没有重复列 ts / uid', !detail.lines.some((l) => /^(ts|uid)/.test(l)));
  check('详情铺满整行', Math.abs(detail.spans - (detail.rowW - 24)) < 3, `${Math.round(detail.spans)} / ${Math.round(detail.rowW)}`);
  await cdp.eval(`document.querySelector('#au-list .au-row').click()`);
  await cdp.until(`document.querySelector('#au-list .au-row .au-detail').hidden`, 3000);

  /* ── 加载更早（仍限今天） ── */
  await cdp.eval(`document.getElementById('au-more').click()`);
  await cdp.until(`document.querySelectorAll('#au-list .au-row').length === ${cntToday}`, 8000);
  const more = await cdp.eval(`({
    rows: document.querySelectorAll('#au-list .au-row').length,
    more: !document.getElementById('au-more').hidden,
    stat: document.getElementById('au-stat').textContent,
  })`);
  check('「加载更早」把今天剩下的补齐', more.rows === cntToday, `${more.rows}/${cntToday}`);
  check('到底之后按钮自己消失', more.more === false && /已到最旧/.test(more.stat), more.stat);
  check('翻页后没有重复（按时间+事件+对象去重后条数不变）', await cdp.eval(`(() => {
    const keys = [...document.querySelectorAll('#au-list .au-row')].map((r) => r.querySelector('.au-time').textContent + r.dataset.ev + r.querySelector('.au-target').textContent);
    return new Set(keys).size;
  })()`) === cntToday);

  /* ── 换成「全部」：跨天分组条 ── */
  await cdp.eval(`(() => {
    const s = document.getElementById('au-range');
    s.value = 'all';
    s.dispatchEvent(new Event('change'));
  })()`);
  await cdp.until(`document.querySelectorAll('#au-list .au-row').length === ${Math.min(100, cntTotal)}`, 8000);
  await cdp.eval(`document.getElementById('au-more').click()`);
  await cdp.until(`document.querySelectorAll('#au-list .au-row').length === ${cntTotal}`, 8000);
  const days = await cdp.eval(`[...new Set([...document.querySelectorAll('#au-list .au-day')].map((d) => d.textContent))]`);
  check('「全部」把三天的记录都取回来', await cdp.eval(`document.querySelectorAll('#au-list .au-row').length`) === cntTotal, String(cntTotal));
  check('每天一个分组条，按新 → 旧排', days.length === dayGroups && days[0] === '今天', days.join(' / '));

  /* ── 类型筛选 ── */
  await cdp.eval(`(() => {
    const s = document.getElementById('au-type');
    s.value = 'sftp';
    s.dispatchEvent(new Event('change'));
  })()`);
  await cdp.until(`document.querySelectorAll('#au-list .au-row').length === ${cntSftp}`, 8000);
  const byType = await cdp.eval(`({
    rows: document.querySelectorAll('#au-list .au-row').length,
    evs: [...document.querySelectorAll('#au-list .au-row')].map((r) => r.dataset.ev),
    dots: [...new Set([...document.querySelectorAll('#au-list .au-dot')].map((d) => d.className))],
  })`);
  check('类型筛选只剩文件事件', byType.rows === cntSftp && byType.evs.every((e) => e.startsWith('sftp')), `${byType.rows}/${cntSftp}`);
  check('文件事件用同一个圆点色', byType.dots.length === 1 && /is-file/.test(byType.dots[0]), byType.dots.join(','));

  await cdp.eval(`(() => {
    const s = document.getElementById('au-type');
    s.value = 'hostkey,access,identity';
    s.dispatchEvent(new Event('change'));
  })()`);
  await cdp.until(`document.querySelectorAll('#au-list .au-row').length === ${cntSec}`, 8000);
  const sec = await cdp.eval(`({
    rows: document.querySelectorAll('#au-list .au-row').length,
    secRows: document.querySelectorAll('#au-list .au-row.is-sec').length,
  })`);
  check('安全事件整行有淡红底', sec.rows === cntSec && sec.secRows === cntSec, `${sec.secRows}/${sec.rows}`);

  /* ── 搜索 ── */
  await cdp.eval(`(() => {
    const s = document.getElementById('au-type');
    s.value = '';
    s.dispatchEvent(new Event('change'));
    const q = document.getElementById('au-q');
    q.value = 'nginx';
    q.dispatchEvent(new Event('input'));
  })()`);
  await cdp.until(`document.querySelectorAll('#au-list .au-row').length === ${cntNginx}`, 8000);
  check('关键字搜索只剩含 nginx 的记录', await cdp.eval(`document.querySelectorAll('#au-list .au-row').length`) === cntNginx,
    `${cntNginx} 条`);

  /* ── 空态 ── */
  await cdp.eval(`(() => {
    const q = document.getElementById('au-q');
    q.value = '不可能存在的关键字zzz';
    q.dispatchEvent(new Event('input'));
  })()`);
  await cdp.until(`!document.getElementById('au-empty').hidden`, 8000);
  const empty = await cdp.eval(`({
    text: document.getElementById('au-empty').textContent,
    rows: document.querySelectorAll('#au-list .au-row').length,
    more: !document.getElementById('au-more').hidden,
  })`);
  check('搜不到时给空态文案而不是白屏', /没有审计记录/.test(empty.text) && empty.rows === 0, empty.text.slice(0, 24));
  check('空态下不显示「加载更早」', empty.more === false);

  await cdp.eval(`(() => {
    const q = document.getElementById('au-q');
    q.value = '';
    q.dispatchEvent(new Event('input'));
  })()`);
  await cdp.until(`document.querySelectorAll('#au-list .au-row').length === 100`, 8000);

  /* ── 布局 ── */
  const geom = await cdp.eval(`(() => {
    const head = document.querySelector('.au-head span').getBoundingClientRect();
    const first = document.querySelector('#au-list .au-row .au-time').getBoundingClientRect();
    const rs = [...document.querySelectorAll('#au-list .au-row')].slice(0, 20).map((r) => r.getBoundingClientRect());
    let overlap = false;
    for (let i = 1; i < rs.length; i += 1) if (rs[i].top < rs[i - 1].bottom - 1) overlap = true;
    const view = document.getElementById('audit-view');
    const scroll = document.querySelector('.au-scroll');
    const bar = document.querySelector('.au-bar');
    return {
      headX: Math.round(head.left), rowX: Math.round(first.left),
      h: Math.round(rs[0].height), overlap,
      over: view.scrollWidth - view.clientWidth,
      scrollOver: scroll.scrollWidth - scroll.clientWidth,
      barOver: bar.scrollWidth - bar.clientWidth,
    };
  })()`);
  check('表头与数据列左对齐', geom.headX === geom.rowX, `表头 ${geom.headX} / 行 ${geom.rowX}`);
  check('行之间不重叠、行高不被挤扁', geom.overlap === false && geom.h >= 20 && geom.h <= 40, `行高 ${geom.h}px`);
  check('页面没有横向溢出', geom.over <= 0 && geom.scrollOver <= 0 && geom.barOver <= 0,
    `${geom.over}/${geom.scrollOver}/${geom.barOver}`);

  await shot(cdp, '22-audit.png');

  /* ── 展开面板：翻审计记录时这才是好用的形态 ── */
  await cdp.eval(`document.getElementById('files-expand').click()`);
  await cdp.until(`document.getElementById('app').classList.contains('files-open')`, 4000);
  await sleep(400);
  const wide = await cdp.eval(`(() => {
    const view = document.getElementById('audit-view');
    return {
      rows: document.querySelectorAll('#au-list .au-row').length,
      over: view.scrollWidth - view.clientWidth,
      w: Math.round(document.getElementById('panel').getBoundingClientRect().width),
      headX: Math.round(document.querySelector('.au-head span').getBoundingClientRect().left),
      rowX: Math.round(document.querySelector('#au-list .au-row .au-time').getBoundingClientRect().left),
    };
  })()`);
  check('展开面板后布局不塌（列仍对齐、无横向溢出）',
    wide.over <= 0 && wide.headX === wide.rowX && wide.rows > 0 && wide.w > 900,
    `宽 ${wide.w} / 溢出 ${wide.over}`);
  await shot(cdp, '22-audit-full.png');
  await cdp.eval(`document.getElementById('files-expand').click()`);
  await sleep(250);

  check('控制台没有报错', cdp.logs.length === 0, cdp.logs.slice(0, 2).join(' | '));

  chrome.kill();
  app.kill();
  chrome = null;
  app = null;
  await sleep(200);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(PROFILE, { recursive: true, force: true });

  if (cdp.logs.length) console.log('\n--- 控制台 ---\n' + cdp.logs.join('\n'));
  const wrong = results.filter((r) => !r.ok);
  console.log('');
  console.log(wrong.length === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${wrong.length} 项失败 / 共 ${results.length} 项`);
  if (wrong.length) {
    console.log('\n--- app log ---\n' + (app?.log || '(已退出)').slice(-1500));
    process.exitCode = 1;
  }
  console.log('截图：shots/22-audit.png');
}

main().catch((e) => {
  console.error('测试异常：', e);
  try { chrome?.kill(); } catch { /* 已退出 */ }
  try { app?.kill(); } catch { /* 已退出 */ }
  process.exitCode = 1;
});

// 兜底：无论怎么退出，都不留孤儿进程占着端口
process.on('exit', () => {
  try { chrome?.kill(); } catch { /* 已退出 */ }
  try { app?.kill(); } catch { /* 已退出 */ }
});
