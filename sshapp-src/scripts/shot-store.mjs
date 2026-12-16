#!/usr/bin/env node
// 商店截图（上架用）：真实界面 + 干净演示数据，不是回归断言用的测试快照。
//
// 和 shot-*.mjs 的区别：
//   · shots/ 里的是 UI 回归产物——页面里可能带「测试弹窗」「127.0.0.1:18331」
//     这类测试条目，也有早期版本的占位界面；上架文档明确要求商店截图展示真实
//     界面与核心流程，不能直接用它们。
//   · 这里用一份全新的临时数据目录、三个像样的主机条目、一个会吐真实命令输出
//     的演示 shell（含监控 exec 通道），只截「用户看到的样子」，不做断言。
//
// 用法：node scripts/shot-store.mjs
// 上架平台对截图尺寸有硬性要求，脚本在写盘前按像素校验，不合规直接报错：
//   桌面 1920×1080、平板 1600×1200、手机 750×1624（CSS 375×812 @2x）。
// 产出：docs/store-shots/01-terminal.png … 06-quickcmd.png（桌面）
//       07-tablet-files.png、08-tablet-tunnels.png（平板）
//       09-mobile.png（手机）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HOME, makeFs, startFakeSsh } from './fake-sftp.mjs';
import { CDP, launchChrome, sleep } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'docs', 'store-shots');
const APP_PORT = 18141;
const CDP_PORT = 9355;
const SSH_FALLBACK_PORT = 18361;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-store-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-store-${Date.now()}`);
const TMP = path.join(os.tmpdir(), `sshapp-store-files-${Date.now()}`);
const SAVE_ROOT = path.join(DATA_DIR, 'appshare');
const SAVE_DIR = path.join(SAVE_ROOT, 'sshapp', 'downloads');
const UPLOAD_SRC = path.join(TMP, 'docker-compose.bak.yml');

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const it of list || []) {
      if (it.family === 'IPv4' && !it.internal) return it.address;
    }
  }
  return '';
}

function probeTcp(host, port, timeout = 900) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
    setTimeout(() => done(false), timeout);
  });
}

function listen(port = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, host, () => resolve(srv));
  });
}

async function isFree(port) {
  try {
    const s = await listen(port, '127.0.0.1');
    await new Promise((r) => s.close(r));
    return true;
  } catch {
    return false;
  }
}

/** 尽量用常见端口，实在被占再顺延——截图里是 8096 / 1080 比 53817 自然 */
async function pickPort(start) {
  for (let p = start; p < start + 40; p += 1) {
    if (await isFree(p)) return p;
  }
  const s = await listen(0);
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/* ── 演示 shell：像真机一样回显、换行、输出命令结果 ─────────────── */
function demoShell(stream) {
  const PROMPT = 'root@fnOS-NAS:~# ';
  const REPLY = {
    'uname -a': 'Linux fnOS-NAS 6.6.38-fnOS #1 SMP PREEMPT_DYNAMIC Debian 6.6.38-1 (2026-11-02) x86_64 GNU/Linux\r\n',
    'df -h': [
      'Filesystem               Size  Used Avail Use% Mounted on',
      '/dev/mapper/trim-root    55G   18G   35G  34% /',
      '/dev/mapper/trim-data   1.8T  1.2T  612G  67% /vol1',
      '',
    ].join('\r\n'),
    'docker ps': [
      'CONTAINER ID   IMAGE                 STATUS       PORTS               NAMES',
      'a1c3f9e2b7d4   jellyfin/jellyfin     Up 12 days   8096->8096/tcp      jellyfin',
      '9f2b6d1c4e8a   qbittorrent:latest    Up 12 days   8080->8080/tcp      qbittorrent',
      '7d4e2a9b1c6f   nginx:1.26            Up 12 days   80->80/tcp          nginx',
      '',
    ].join('\r\n'),
  };
  let line = '';
  let last = 0;
  stream.write(PROMPT);
  stream.on('data', (buf) => {
    let out = '';
    for (const b of buf) {
      if (b === 13 || b === 10) {
        if (last === 13 && b === 10) { last = b; continue; } // \r\n 两个字节只算一次回车
        last = b;
        out += '\r\n';
        const cmd = line.trim();
        line = '';
        if (cmd === 'clear') out += '\x1b[H\x1b[2J';
        else if (REPLY[cmd]) out += REPLY[cmd];
        else if (cmd) out += `bash: ${cmd}: command not found\r\n`;
        out += PROMPT;
        continue;
      }
      last = b;
      if (b === 127) { if (line) { line = line.slice(0, -1); out += '\b \b'; } continue; }
      if (b === 3) { line = ''; out += `^C\r\n${PROMPT}`; continue; }
      if (b === 12) { out += `\x1b[H\x1b[2J${PROMPT}`; continue; }
      if (b >= 32 && b < 127) { line += String.fromCharCode(b); out += String.fromCharCode(b); }
    }
    if (out) stream.write(out);
  });
}

/* ── 监控采集（exec 通道）的应答：字段顺序对齐 backend/lib/monitor.js ── */
const MONITOR_OUT = [
  'fnOS-NAS',
  '0.21 0.18 0.09 1/412 28531',
  'cpu  48231 122 18231 812345 921 0 1221 0 0 0\ncpu  48299 122 18264 813041 921 0 1221 0 0 0',
  '               total        used        free      shared  buff/cache   available\nMem:     8376811520  3901234560  1234567890    12345678  3241005070  4078901230',
  '/dev/mapper/trim-root 58972422144 19327352832 38546628608 34% /',
  '139560.42 1234567.89',
  '6.6.38-fnOS\n4',
  'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
].join('\n@@SEP@@\n');

function demoExec(stream, command) {
  if (command.includes('@@SEP@@')) stream.write(MONITOR_OUT);
  stream.exit(0);
  stream.end();
}

/* ── 假文件系统里的「像样」家目录 ────────────────────────────── */
function seed(fsdb) {
  const now = Math.floor(Date.now() / 1000);
  const dir = () => ({ type: 'dir', mode: 0o040755, uid: 0, gid: 0, mtime: now, children: new Map() });
  const file = (text, mode = 0o100644, ago = 3600) => ({
    type: 'file', mode, uid: 0, gid: 0, mtime: now - ago, content: Buffer.from(text),
  });

  const compose = [
    'services:',
    '  jellyfin:',
    '    image: jellyfin/jellyfin:10.9',
    '    restart: unless-stopped',
    '    network_mode: host',
    '    volumes:',
    '      - /vol1/1000/media:/media',
    '      - /vol1/@appdata/jellyfin/config:/config',
    '',
  ].join('\n');
  const deploySh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    'cd "$(dirname "$0")"',
    'docker compose pull',
    'docker compose up -d --remove-orphans',
    '',
  ].join('\n');

  fsdb.put(`${HOME}/projects`, dir());
  fsdb.put(`${HOME}/projects/app.js`, file("import http from 'node:http';\n\nexport const port = 3000;\n"));
  fsdb.put(`${HOME}/projects/package.json`, file('{\n  "name": "home-portal",\n  "private": true,\n  "version": "1.2.0"\n}\n'));
  fsdb.put(`${HOME}/logs`, dir());
  fsdb.put(`${HOME}/logs/nginx.log`, file(
    '192.168.1.20 - - "GET / HTTP/1.1" 200 612 "-" "Mozilla/5.0"\n'.repeat(60), 0o100644, 900));
  fsdb.put(`${HOME}/logs/app.log`, file('2026-12-16 09:00:01 INFO  service started on :3000\n'.repeat(30), 0o100644, 1200));
  fsdb.put(`${HOME}/backup`, dir());
  fsdb.put(`${HOME}/backup/vol1-2026-12-15.tar.gz`, file('fake tarball\n'.repeat(400), 0o100644, 86400));
  fsdb.put(`${HOME}/docker-compose.yml`, file(compose, 0o100644, 7200));
  fsdb.put(`${HOME}/deploy.sh`, file(deploySh, 0o100755, 86400 * 2));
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

const SIZE = {
  desktop: { w: 1920, h: 1080, dsf: 1 },
  tablet: { w: 1600, h: 1200, dsf: 1 },
  mobile: { w: 375, h: 812, dsf: 2 }, // 750×1624 物理像素
};

async function shot(cdp, name, expectW, expectH) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const buf = Buffer.from(r.data, 'base64');
  const gotW = buf.readUInt32BE(16);
  const gotH = buf.readUInt32BE(20);
  if (gotW !== expectW || gotH !== expectH) {
    throw new Error(`${name} 尺寸 ${gotW}×${gotH}，要求 ${expectW}×${expectH}`);
  }
  if (buf.length > 5 * 1024 * 1024) {
    throw new Error(`${name} 超过 5 MB（${(buf.length / 1024 / 1024).toFixed(2)} MB）`);
  }
  const file = path.join(OUT, name);
  fs.writeFileSync(file, buf);
  console.log(`  → ${path.relative(ROOT, file)}（${gotW}×${gotH}，${(buf.length / 1024).toFixed(1)} KB）`);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(TMP, { recursive: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(UPLOAD_SRC, 'services:\n  jellyfin:\n    image: jellyfin/jellyfin:10.9\n', 'utf8');

  const fsdb = makeFs();
  seed(fsdb);

  // 主机的地址要看起来像一台局域网里的机器。端口 22 能绑就绑（本机局域网 IP），
  // 绑不了或连不通就退回 127.0.0.1 + 随机高端口——宁可地址朴素，也不要截不出图。
  let ssh = null;
  let hostAddr = '127.0.0.1';
  let sshPort = SSH_FALLBACK_PORT;
  const lan = lanIp();
  if (lan && (await isFree(22))) {
    try {
      ssh = await startFakeSsh(fsdb, {
        port: 22, bindHost: '0.0.0.0', onShell: demoShell, onExec: demoExec,
      });
      const reachable = await probeTcp(lan, 22);
      if (reachable) {
        hostAddr = lan;
        sshPort = 22;
      } else {
        ssh.server.close();
        ssh = null;
      }
    } catch {
      if (ssh) { try { ssh.server.close(); } catch { /* ignore */ } ssh = null; }
    }
  }
  if (!ssh) {
    ssh = await startFakeSsh(fsdb, { port: sshPort, onShell: demoShell, onExec: demoExec });
  }
  console.log(`演示主机：${hostAddr}:${sshPort}`);

  const app = startApp();
  await waitHealthy();

  const portTunnel = await pickPort(8096);
  const portSocks = await pickPort(1080);

  await api('POST', '/api/hosts', {
    name: '家庭 NAS',
    host: hostAddr,
    port: sshPort,
    username: 'root',
    auth: 'password',
    password: 'x',
    noRememberPassword: true,
    notes: 'fnOS 主力机 · Jellyfin / qBittorrent',
    tunnels: [
      { kind: 'local', listenHost: '127.0.0.1', listenPort: portTunnel, targetHost: '192.168.1.20', targetPort: 8096 },
      { kind: 'dynamic', listenHost: '127.0.0.1', listenPort: portSocks },
    ],
  });
  await api('POST', '/api/hosts', {
    name: '办公服务器',
    host: '192.168.1.21',
    port: 22,
    username: 'deploy',
    auth: 'key',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\ndemo\n-----END OPENSSH PRIVATE KEY-----\n',
    noRememberPassword: true,
    notes: '内网开发机',
  });
  await api('POST', '/api/hosts', {
    name: '备份节点',
    host: '10.0.0.8',
    port: 22,
    username: 'backup',
    auth: 'password',
    password: 'x',
    noRememberPassword: true,
    notes: '异地备份 · 夜间同步',
  });

  const { child: chrome, url } = await launchChrome({ port: CDP_PORT, profile: PROFILE });
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: SIZE.desktop.w, height: SIZE.desktop.h, deviceScaleFactor: SIZE.desktop.dsf, mobile: false,
  });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await cdp.until(`!!document.querySelector('#host-list .host-item')`, 10000);
  await cdp.until(`/就绪/.test(document.getElementById('conn-text').textContent)`, 10000);

  /* ── 连接第一台主机（家庭 NAS），走完整 TOFU 确认 ── */
  await cdp.eval(`(() => {
    const el = [...document.querySelectorAll('#host-list .host-item')]
      .find((n) => /家庭 NAS/.test(n.textContent)) || document.querySelector('#host-list .host-item');
    el.click();
  })()`);
  await cdp.until(`!document.getElementById('hostkey-modal').hidden`, 8000);
  await cdp.eval(`document.getElementById('hk-trust').click()`);
  await cdp.until(`/已连接|已续接/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.until(`document.querySelectorAll('#f-rows tr').length > 0`, 10000);
  await cdp.until(`!document.getElementById('m-metrics').hidden`, 15000);
  await sleep(400);

  /* ── 1. 终端主界面：监控 + 命令输出 + 命令输入栏 ── */
  // 连上后命令输入栏默认就会展开；万一被收起过再点开了，这里只做兜底
  if (await cdp.eval(`document.getElementById('cmd-bar').hidden`)) {
    await cdp.eval(`document.getElementById('btn-cmd').click()`);
  }
  await cdp.until(`!document.getElementById('cmd-bar').hidden`, 4000);

  async function runCmd(cmd, expect) {
    await cdp.eval(`(() => {
      const i = document.getElementById('cmd-input');
      i.value = ${JSON.stringify(cmd)};
      i.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.eval(`document.getElementById('cmd-run').click()`);
    await cdp.until(
      `document.querySelector('.xterm-rows') && document.querySelector('.xterm-rows').innerText.includes(${JSON.stringify(expect)})`,
      8000,
    );
    await sleep(450);
  }

  await runCmd('uname -a', 'fnOS-NAS');
  await runCmd('df -h', '/vol1');
  await runCmd('docker ps', 'jellyfin');
  await sleep(400);
  await shot(cdp, '01-terminal.png', 1920, 1080);

  /* ── 2. 文件面板：目录树 + 文件表 + 选中态 ── */
  await cdp.eval(`document.querySelector('.tab[data-view="files"]').click()`);
  await cdp.until(`document.getElementById('files').hidden === false`, 4000);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#f-rows tr')]
      .find((r) => r.querySelector('.flabel')?.textContent === 'docker-compose.yml');
    if (row) row.click();
  })()`);
  await cdp.until(`!document.getElementById('f-download').disabled`, 4000);
  await sleep(300);
  await shot(cdp, '02-files.png', 1920, 1080);

  /* ── 3. 上传弹窗：选中一个本机文件，等待点「开始上传」 ── */
  await cdp.eval(`document.getElementById('f-upload-btn').click()`);
  await cdp.until(`!document.getElementById('upload-modal').hidden`, 4000);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#f-file' });
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [UPLOAD_SRC] });
  await cdp.until(`document.querySelectorAll('#up-local-list .up-item').length === 1`, 5000);
  await sleep(300);
  await shot(cdp, '03-upload.png', 1920, 1080);

  await cdp.eval(`document.getElementById('up-start').click()`);
  await cdp.until(`document.getElementById('upload-modal').hidden`, 4000);
  const upName = path.basename(UPLOAD_SRC);
  await cdp.until(
    `window.TransferQueue && window.TransferQueue.history.some((h) => h.kind === 'up' && h.name === ${JSON.stringify(upName)})`,
    15000, 100,
  );

  /* ── 4. 传输页签：刚上传完的任务 ── */
  await cdp.eval(`document.querySelector('.tab[data-view="transfers"]').click()`);
  await cdp.until(`document.getElementById('transfers-view').hidden === false`, 4000);
  await cdp.until(`document.querySelectorAll('#tx-list .tx').length > 0`, 5000);
  await sleep(500);
  await shot(cdp, '04-transfers.png', 1920, 1080);

  /* ── 5. 隧道页签：本地转发 + 动态 SOCKS5 各一条，运行中 ── */
  await cdp.eval(`document.querySelector('.tab[data-view="tunnels"]').click()`);
  await cdp.until(`document.getElementById('tunnels-view').hidden === false`, 4000);
  await cdp.until(`document.querySelectorAll('#tn-list .tn-row.is-running').length === 2`, 8000);
  await sleep(1200);
  await shot(cdp, '05-tunnels.png', 1920, 1080);

  /* ── 6. 快捷命令页签 ── */
  await cdp.eval(`document.querySelector('.tab[data-view="quickcmd"]').click()`);
  await cdp.until(`document.getElementById('quickcmd-view').hidden === false`, 4000);
  await cdp.until(`document.querySelectorAll('#qc-list .qc-row').length > 0`, 6000);
  await sleep(400);
  await shot(cdp, '06-quickcmd.png', 1920, 1080);

  /* ── 7. 平板横屏 1600×1200：文件面板与隧道页签 ── */
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: SIZE.tablet.w, height: SIZE.tablet.h, deviceScaleFactor: SIZE.tablet.dsf, mobile: false,
  });
  await cdp.eval(`window.dispatchEvent(new Event('resize'))`);
  await sleep(700);

  await cdp.eval(`document.querySelector('.tab[data-view="files"]').click()`);
  await cdp.until(`document.getElementById('files').hidden === false`, 4000);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#f-rows tr')]
      .find((r) => r.querySelector('.flabel')?.textContent === 'docker-compose.yml');
    if (row) row.click();
  })()`);
  await sleep(400);
  await shot(cdp, '07-tablet-files.png', 1600, 1200);

  await cdp.eval(`document.querySelector('.tab[data-view="tunnels"]').click()`);
  await cdp.until(`document.getElementById('tunnels-view').hidden === false`, 4000);
  await cdp.until(`document.querySelectorAll('#tn-list .tn-row.is-running').length === 2`, 8000);
  await sleep(800);
  await shot(cdp, '08-tablet-tunnels.png', 1600, 1200);

  /* ── 8. 手机端竖屏 375×812 @2x → 750×1624（切换视口后 MobileUI 认出来才截）── */
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: SIZE.mobile.w, height: SIZE.mobile.h, deviceScaleFactor: SIZE.mobile.dsf, mobile: true,
  });
  await cdp.eval(`window.dispatchEvent(new Event('resize'))`);
  await sleep(900);
  const mobileOk = await cdp.eval(`!!(window.MobileUI && window.MobileUI.isMobile && window.MobileUI.isMobile())`);
  if (mobileOk) {
    await cdp.eval(`window.MobileUI.refit && window.MobileUI.refit()`);
    await sleep(600);
    await shot(cdp, '09-mobile.png', 750, 1624);
  } else {
    throw new Error('视口切换后 MobileUI 未进入移动形态，无法产出 750×1624 手机截图');
  }

  if (cdp.logs.length) {
    console.log('控制台报错：\n' + cdp.logs.join('\n'));
  } else {
    console.log('控制台无报错');
  }

  chrome.kill();
  app.kill();
  ssh.server.close();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
}

main().catch(async (e) => {
  console.error(e.stack || e.message);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
