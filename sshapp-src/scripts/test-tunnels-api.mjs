// 隧道运行态 HTTP / WS 端到端（M3-04）。
//
// 与 test-tunnels.mjs 的分工：那边用假 client 测内核语义，这边是**真的**
// ssh2 客户端连假 sshd，走 forwardOut → direct-tcpip → 目标，验证
//   · 会话打开时按配置启动（含端口被占用 / 未启用）
//   · GET /api/tunnels 的连接数、上下行
//   · 启停 / 重启 / 临时新建 / 删除 / 冲突与只读拒绝
//   · WS 推送与错误行内可见
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { makeFs, startFakeSsh } from './fake-sftp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18127;
const SSH_PORT = 18333;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-tunnel-${Date.now()}`);

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 4000, step = 30) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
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

async function echoServer() {
  const srv = net.createServer((s) => {
    s.pipe(s);
    s.on('error', () => {});
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return srv;
}

const BASE = `http://127.0.0.1:${APP_PORT}`;

async function api(method, url, body) {
  const r = await fetch(`${BASE}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text };
}

async function waitHealthy() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('应用 10s 内未就绪');
}

async function openSession(hostId) {
  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws`, 'sshapp.v1');
  const frames = [];
  const waiters = [];
  ws.on('message', (raw) => {
    let f;
    try { f = JSON.parse(raw.toString()); } catch { return; }
    frames.push(f);
    for (const w of [...waiters]) {
      if (w.pred(f)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(f); }
    }
  });
  const waitFor = (pred, ms, label) => new Promise((resolve, reject) => {
    const hit = frames.find(pred);
    if (hit) return resolve(hit);
    const w = { pred, resolve };
    waiters.push(w);
    setTimeout(() => {
      const i = waiters.indexOf(w);
      if (i >= 0) waiters.splice(i, 1);
      reject(new Error(`等待超时：${label}`));
    }, ms);
  });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ t: 'auth', d: {} }));
  await waitFor((f) => f.t === 'ready', 4000, 'auth');
  ws.send(JSON.stringify({ t: 'open', d: { hostId, cols: 100, rows: 30, trust: true } }));
  const ready = await waitFor((f) => f.t === 'ready' && f.d.sessionId, 8000, 'session');
  return { ws, sessionId: ready.d.sessionId, frames };
}

const listOf = async (sid) => (await api('GET', `/api/tunnels?sessionId=${encodeURIComponent(sid)}`)).json;
const find = (j, pred) => (j?.tunnels || []).find(pred);

function connect(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
}

function tryConnect(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const app = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR, ALLOW_ANON: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  app.log = '';
  app.stdout.on('data', (d) => { app.log += d.toString(); });
  app.stderr.on('data', (d) => { app.log += d.toString(); });

  let ssh = null;
  let echo = null;
  let ws = null;
  try {
    await waitHealthy();
    const fake = await startFakeSsh(makeFs(), { port: SSH_PORT });
    ssh = fake.server;
    echo = await echoServer();
    const echoPort = echo.address().port;

    // 端口占用：c3 故意撞一个已经在监听的端口
    const busy = await listen(0);
    const busyPort = busy.address().port;

    const portA = await freePort();
    const portB = await freePort();
    const portD = await freePort();
    const portE = await freePort();

    const host = await api('POST', '/api/hosts', {
      name: `tunnel-${Date.now()}`,
      host: '127.0.0.1', port: SSH_PORT, username: 'root', auth: 'password',
      password: 'x', noRememberPassword: true,
      tunnels: [
        { kind: 'local', listenHost: '127.0.0.1', listenPort: portA, targetHost: '127.0.0.1', targetPort: echoPort },
        { kind: 'dynamic', listenHost: '127.0.0.1', listenPort: portB },
        { kind: 'local', listenHost: '127.0.0.1', listenPort: busyPort, targetHost: '127.0.0.1', targetPort: echoPort },
        { kind: 'local', listenHost: '127.0.0.1', listenPort: portD, targetHost: '127.0.0.1', targetPort: echoPort, disabled: true },
      ],
    });
    check('创建带 4 条隧道的主机', host.status === 200, host.text.slice(0, 120));

    console.log('\n会话打开：按配置启动');
    const sess = await openSession(host.json.host.id);
    ws = sess.ws;
    const sid = sess.sessionId;

    const j1 = await listOf(sid);
    check('列表返回 4 条', (j1.tunnels || []).length === 4, String((j1.tunnels || []).length));
    check('id 稳定 c1..c4', ['c1', 'c2', 'c3', 'c4'].every((id) => find(j1, (t) => t.id === id)));
    check('未启用的 c4 是 disabled', find(j1, (t) => t.id === 'c4')?.status === 'disabled', find(j1, (t) => t.id === 'c4')?.status);
    check('L 的 where=本机', find(j1, (t) => t.id === 'c1')?.where === '本机');

    const c1ok = await until(async () => find(await listOf(sid), (t) => t.id === 'c1')?.status === 'running');
    check('c1 变成 running', c1ok);
    const c2ok = await until(async () => find(await listOf(sid), (t) => t.id === 'c2')?.status === 'running');
    check('c2 动态代理 running', c2ok);
    const c3ok = await until(async () => find(await listOf(sid), (t) => t.id === 'c3')?.status === 'error');
    check('c3 端口被占用 → error', c3ok);
    const c3 = find(await listOf(sid), (t) => t.id === 'c3');
    check('c3 错误码 EADDRINUSE', c3?.error?.code === 'EADDRINUSE', c3?.error?.code);
    check('c3 文案带端口号（行内可读）', String(c3?.error?.message || '').includes(String(busyPort)), c3?.error?.message);

    // WS 推送：错误也应该被推到页面，而不是只写进终端
    const pushed = await until(() => sess.frames.some((f) => f.t === 'tunnels' && (f.d.tunnels || []).some((t) => t.id === 'c3' && t.status === 'error')), 3000);
    check('WS 推送里能看到 c3 的错误', pushed);

    console.log('\n真实转发与流量统计');
    {
      const s = await connect(portA);
      const got = [];
      s.on('data', (c) => got.push(c));
      s.write('via-tunnel');
      await until(() => got.join('') === 'via-tunnel');
      check('经 -L 隧道往返成功', got.join('') === 'via-tunnel', JSON.stringify(got.join('')));
      await until(async () => (find(await listOf(sid), (t) => t.id === 'c1')?.conns || 0) === 1);
      const c1 = find(await listOf(sid), (t) => t.id === 'c1');
      check('连接数 1', c1?.conns === 1, String(c1?.conns));
      check('上行 10 字节', c1?.up === 10, String(c1?.up));
      check('下行 10 字节', c1?.down === 10, String(c1?.down));
      s.destroy();
      const back = await until(async () => (find(await listOf(sid), (t) => t.id === 'c1')?.conns || 0) === 0);
      check('断开后连接数归零', back);
    }

    console.log('\n启停 / 重启 / 未启用就地打开');
    {
      const r = await api('POST', '/api/tunnels/c4/start', { sessionId: sid });
      check('启动未启用的 c4', r.status === 200, r.text.slice(0, 100));
      check('c4 进入 running', await until(async () => find(await listOf(sid), (t) => t.id === 'c4')?.status === 'running'));
      check('c4 端口真的在监听', await tryConnect(portD));

      const stop = await api('POST', '/api/tunnels/c4/stop', { sessionId: sid });
      check('停止 c4 返回 200', stop.status === 200);
      check('停止后不再监听', await until(async () => !(await tryConnect(portD))));

      await api('POST', '/api/tunnels/c1/stop', { sessionId: sid });
      check('c1 停止后端口关闭', await until(async () => !(await tryConnect(portA))));
      const res = await api('POST', '/api/tunnels/c1/restart', { sessionId: sid });
      check('重启 c1 返回 running', res.json?.tunnel?.status === 'running' || res.json?.tunnel?.status === 'starting', res.json?.tunnel?.status);
      check('重启后端口恢复监听', await until(async () => tryConnect(portA)));

      console.log('\n临时隧道');
      const mk = await api('POST', '/api/tunnels', {
        sessionId: sid,
        tunnel: { kind: 'local', listenHost: '127.0.0.1', listenPort: portE, targetHost: '127.0.0.1', targetPort: echoPort },
      });
      check('新建临时隧道 200', mk.status === 200, mk.text.slice(0, 120));
      check('id 是 a 前缀（不是配置项）', /^a\d+$/.test(mk.json?.tunnel?.id || ''), mk.json?.tunnel?.id);
      check('列表变 5 条', (await listOf(sid)).tunnels.length === 5);
      check('临时隧道能转发', await until(async () => {
        try {
          const s = await connect(portE);
          s.destroy();
          return true;
        } catch {
          return false;
        }
      }));

      const dup = await api('POST', '/api/tunnels', {
        sessionId: sid,
        tunnel: { kind: 'local', listenHost: '127.0.0.1', listenPort: portE, targetHost: '127.0.0.1', targetPort: echoPort },
      });
      check('同端口再开一条 → 409', dup.status === 409 && dup.json?.code === 'TUNNEL_DUPLICATE', `${dup.status} ${dup.json?.code}`);

      const badPort = await api('POST', '/api/tunnels', {
        sessionId: sid,
        tunnel: { kind: 'local', listenPort: 70000, targetHost: '127.0.0.1', targetPort: 80 },
      });
      check('端口越界 → 400', badPort.status === 400, `${badPort.status} ${badPort.json?.code}`);

      const badTarget = await api('POST', '/api/tunnels', {
        sessionId: sid,
        tunnel: { kind: 'local', listenPort: 12345, targetHost: '', targetPort: 80 },
      });
      check('缺目标主机 → 400', badTarget.status === 400, `${badTarget.status} ${badTarget.json?.code}`);

      const del = await api('DELETE', `/api/tunnels/${mk.json.tunnel.id}?sessionId=${encodeURIComponent(sid)}`);
      check('删除临时隧道 200', del.status === 200, del.text.slice(0, 100));
      check('删除后列表回到 4 条', (await listOf(sid)).tunnels.length === 4);
      check('删除后端口不再监听', await until(async () => !(await tryConnect(portE))));

      const readonly = await api('DELETE', `/api/tunnels/c2?sessionId=${encodeURIComponent(sid)}`);
      check('删配置里的隧道 → 400 只读', readonly.status === 400 && readonly.json?.code === 'TUNNEL_CONFIG_READONLY', `${readonly.status} ${readonly.json?.code}`);
    }

    console.log('\n边界');
    {
      const missing = await api('GET', '/api/tunnels?sessionId=nope');
      check('未知会话 → 404', missing.status === 404 && missing.json?.code === 'SESSION_NOT_FOUND', `${missing.status} ${missing.json?.code}`);
      const noSid = await api('GET', '/api/tunnels');
      check('缺 sessionId → 400', noSid.status === 400, `${noSid.status}`);
      const unknown = await api('POST', '/api/tunnels/zzz/stop', { sessionId: sid });
      check('未知隧道 → 404', unknown.status === 404 && unknown.json?.code === 'TUNNEL_NOT_FOUND', `${unknown.status} ${unknown.json?.code}`);
    }

    console.log('\n会话结束：隧道随会话消失');
    {
      ws.send(JSON.stringify({ t: 'close', d: { sessionId: sid } }));
      ws.close();
      ws = null;
      const gone = await until(async () => {
        const r = await api('GET', `/api/tunnels?sessionId=${encodeURIComponent(sid)}`);
        return r.status === 404;
      }, 5000);
      check('会话结束后接口 404', gone);
      check('会话结束后端口全部关闭', await until(async () => !(await tryConnect(portA))));
    }
  } catch (e) {
    console.error('\n测试异常：', e);
    check('未抛异常', false, e.message);
    if (app.log) console.error(app.log.split('\n').slice(-25).join('\n'));
  } finally {
    try { ws?.close(); } catch { /* ignore */ }
    try { ssh?.close(); } catch { /* ignore */ }
    try { echo?.close(); } catch { /* ignore */ }
    app.kill();
    await sleep(200);
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }

  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} 通过`);
  if (bad.length) {
    console.log('失败：');
    for (const r of bad) console.log(' ·', r.name);
    process.exit(1);
  }
  process.exit(0);
}

main();
