#!/usr/bin/env node
// 开发期 UI 截图工具（不进产物、不参与 npm test）。
//
// 为什么需要它：会话列表这类改动，代码读起来没问题，但排版塌了、点了没反应
// 是最常见的问题。这里起一套「假 SSH + 真应用 + 无头 Chrome」，
// 把会话页签真实渲染出来存成截图，并顺手抓控制台报错。
//
// 用法：node tools/shot-sessions.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { WebSocket } from 'ws';

const { Server, utils } = ssh2;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 18116;
const SSH_PORT = 18323;
const CDP_PORT = 9333;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-shot-${Date.now()}`);
const OUT = path.join(ROOT, 'shots', '12-sessions.png');
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-${Date.now()}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── 假 SSH ───────────────────────────────── */
function startFakeSsh() {
  const { private: hostKey } = utils.generateKeyPairSync('ed25519');
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => { /* 客户端被强杀时的 ECONNRESET，测试不关心 */ });
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => {
      client.on('session', (accept) => {
        const sess = accept();
        sess.on('pty', (a) => a && a());
        sess.on('window-change', (a) => a && a());
        sess.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write('\u001b[32mdeploy@web-01\u001b[0m:~$ ');
          stream.on('data', (d) => stream.write(d));
        });
      });
    });
  });
  return new Promise((res) => server.listen(SSH_PORT, '127.0.0.1', () => res(server)));
}

/* ── 应用 ─────────────────────────────────── */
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

async function api(method, url, body) {
  const r = await fetch(`http://127.0.0.1:${APP_PORT}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return r.json();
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

function wsClient() {
  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws`, 'sshapp.v1');
  const frames = [];
  ws.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
  const opened = new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  const send = (t, d = {}) => ws.send(JSON.stringify({ t, d }));
  const waitFor = (pred, ms = 6000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = frames.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > ms) return reject(new Error('等待帧超时'));
      setTimeout(tick, 25);
    };
    tick();
  });
  return { ws, opened, send, waitFor };
}

async function openSession(hostId, cols, rows) {
  const c = wsClient();
  await c.opened;
  c.send('auth', {});
  await c.waitFor((f) => f.t === 'ready');
  c.send('open', { hostId, cols, rows, trust: true });
  const ready = await c.waitFor((f) => f.t === 'ready' && f.d.sessionId);
  return { c, id: ready.d.sessionId };
}

/* ── CDP ──────────────────────────────────── */
class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.logs = [];
  }

  async open() {
    await new Promise((res, rej) => { this.ws.on('open', res); this.ws.on('error', rej); });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.logs.push((msg.params.args || []).map((a) => a.value || a.description).join(' '));
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.logs.push(msg.params.exceptionDetails?.exception?.description || 'exception');
      }
    });
  }

  send(method, params = {}) {
    const id = (this.id += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 20000);
    });
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval 失败');
    return r.result?.value;
  }
}

async function launchChrome() {
  const exe = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const child = spawn(exe, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--window-size=1440,900',
    '--force-device-scale-factor=1',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return { child, url: page.webSocketDebuggerUrl };
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('Chrome 未就绪');
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });

  const ssh = await startFakeSsh();
  const app = startApp();
  await waitHealthy();

  const { host } = await api('POST', '/api/hosts', {
    name: 'web-01', host: '127.0.0.1', port: SSH_PORT, username: 'deploy',
    auth: 'password', password: 'x', noRememberPassword: true,
  });
  const { host: host2 } = await api('POST', '/api/hosts', {
    name: 'db-02', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'x', noRememberPassword: true,
  });

  // 一个保持连接（当前），一个断开（可续接）
  const live = await openSession(host.id, 120, 32);
  live.c.send('input', { sessionId: live.id, data: 'uptime\n' });
  await sleep(300);

  const gone = await openSession(host2.id, 100, 30);
  gone.c.send('input', { sessionId: gone.id, data: 'ls -la\n' });
  await sleep(300);
  gone.c.ws.close();
  await sleep(600);

  const { child: chrome, url } = await launchChrome();
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  });

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await sleep(1800);

  // 切到会话页签并等列表渲染
  await cdp.eval(`document.querySelector('.seg-btn[data-tab="sessions"]').click()`);
  await sleep(1000);

  const info = await cdp.eval(`(() => {
    const items = [...document.querySelectorAll('#session-list .host-item')];
    return {
      count: items.length,
      rows: items.map((el) => ({
        name: el.querySelector('.host-name')?.textContent || '',
        addr: el.querySelector('.host-addr')?.textContent || '',
        status: el.querySelector('.sess-status')?.textContent || '',
        dot: el.querySelector('.dot')?.className || '',
      })),
      active: document.querySelector('.seg-btn.is-active')?.textContent,
      addHidden: document.getElementById('btn-add-host').hidden,
    };
  })()`);

  console.log('会话列表渲染：');
  console.log(`  条数 ${info.count}  当前页签 ${info.active}  「添加主机」隐藏=${info.addHidden}`);
  for (const r of info.rows) console.log(`  · ${r.name} | ${r.addr} | ${r.status} | ${r.dot}`);

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log(`\n截图：${OUT}`);

  // ── 点「可续接」那一条，验证 UI 真的会 attach ──
  const targetId = await cdp.eval(`(() => {
    const el = [...document.querySelectorAll('#session-list .host-item')]
      .find((n) => n.querySelector('.sess-badge')?.textContent === '可续接');
    if (!el) return null;
    el.click();
    return el.dataset.id;
  })()`);
  await sleep(1500);

  const after = await cdp.eval(`(() => {
    const el = document.querySelector('#session-list .host-item[data-id="${targetId}"]');
    return {
      connText: document.getElementById('conn-text').textContent,
      badge: el?.querySelector('.sess-badge')?.textContent || '',
      dot: el?.querySelector('.dot')?.className || '',
      closeVisible: !document.getElementById('btn-close').hidden,
      activeCount: document.querySelectorAll('#session-list .host-item.is-active').length,
    };
  })()`);

  console.log('\n点击「可续接」后：');
  console.log(`  状态栏 ${after.connText}  徽标 ${after.badge}  ${after.dot}`);
  console.log(`  高亮行 ${after.activeCount}  「关闭会话」可见=${after.closeVisible}`);

  const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const OUT2 = path.join(path.dirname(OUT), '13-attach.png');
  fs.writeFileSync(OUT2, Buffer.from(shot2.data, 'base64'));
  console.log(`  截图：${OUT2}`);

  const ok = info.count === 2
    && !!targetId
    && after.connText.includes('续接')
    && after.badge === '当前'
    && after.activeCount === 1
    && cdp.logs.length === 0;

  if (cdp.logs.length) {
    console.log('\n控制台报错：');
    for (const l of cdp.logs) console.log('  ! ' + l);
  } else {
    console.log('\n控制台无报错');
  }

  chrome.kill();
  app.kill();
  ssh.close();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(PROFILE, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e.stack || e.message);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(1);
});
