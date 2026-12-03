// WS 存活检测回归测试（离线可跑，不需要 SSH 主机）。
//
// 修的故障：心跳只发 ping 不检查应答。浏览器崩溃、笔记本合盖、Wi-Fi 断掉时
// TCP 会长时间处于半开状态，服务端以为人还在，于是 SSH 会话一直挂着并占用
// maxSessionsPerUser 配额——用户侧的体感是「连了几次之后再也开不了终端」。
//
// 现在：超过 pongTimeoutMs 没有任何客户端消息就 terminate；握手后迟迟不发
// auth 的也直接断开（否则空连接同样占资源）。
//
// 用缩短的时间参数起真实服务，避免测试等待 30 秒。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const PORT = 18113;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-livetest-${Date.now()}`);

const HEARTBEAT_MS = 200;
const PONG_TIMEOUT_MS = 700;
const AUTH_TIMEOUT_MS = 300;

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect() {
  return new WebSocket(`ws://127.0.0.1:${PORT}/ws`, 'sshapp.v1');
}

/** 记录连接的生命周期 */
function track(ws) {
  const st = { closed: false, code: null, reason: '', pings: 0, ready: false };
  ws.on('close', (code, reason) => {
    st.closed = true;
    st.code = code;
    st.reason = String(reason || '');
  });
  ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.t === 'ping') st.pings += 1;
    if (f.t === 'ready') st.ready = true;
  });
  return st;
}

async function waitHealthy() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (r.ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error('服务 10s 内未就绪');
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      DATA_DIR,
      ALLOW_ANON: '1',
      HEARTBEAT_MS: String(HEARTBEAT_MS),
      PONG_TIMEOUT_MS: String(PONG_TIMEOUT_MS),
      AUTH_TIMEOUT_MS: String(AUTH_TIMEOUT_MS),
      REAP_INTERVAL_MS: '200',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });

  await waitHealthy();
  console.log(`WS 存活检测  port=${PORT} heartbeat=${HEARTBEAT_MS}ms pongTimeout=${PONG_TIMEOUT_MS}ms\n`);

  // ── 1. 不发 auth 的空连接：按时被踢 ──
  {
    const ws = connect();
    const st = track(ws);
    await new Promise((r) => ws.on('open', r));
    const t0 = Date.now();
    await sleep(AUTH_TIMEOUT_MS + 600);
    check('未认证连接被断开', st.closed === true, `closed=${st.closed}`);
    check('断开码为 4401', st.code === 4401, `code=${st.code}`);
    const waited = Date.now() - t0;
    check('断开时机接近 authTimeout', waited < AUTH_TIMEOUT_MS + 900, `${waited}ms`);
    try { ws.terminate(); } catch { /* ignore */ }
  }

  // ── 2. 客户端「装死」（不回 pong）：应被 terminate ──
  {
    const ws = connect();
    const st = track(ws);
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ t: 'auth', d: {} }));
    // 收到 ping 也不回，模拟浏览器崩溃/休眠
    await sleep(PONG_TIMEOUT_MS + HEARTBEAT_MS * 2 + 500);
    check('不回 pong 的连接被服务端断开', st.closed === true, `closed=${st.closed}`);
    check('服务端确认是心跳超时', /heartbeat timeout/.test(log), '');
    try { ws.terminate(); } catch { /* ignore */ }
  }

  // ── 3. 正常客户端（回 pong）：必须活着 ──
  {
    const ws = connect();
    const st = track(ws);
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString());
      if (f.t === 'ping') ws.send(JSON.stringify({ t: 'pong', d: { ts: Date.now() } }));
    });
    await new Promise((r) => ws.on('open', r));
    ws.send(JSON.stringify({ t: 'auth', d: {} }));
    await sleep(PONG_TIMEOUT_MS + HEARTBEAT_MS * 3);
    check('正常回 pong 的连接保持存活', st.closed === false, `closed=${st.closed}`);
    check('确实收到过心跳 ping', st.pings >= 2, `pings=${st.pings}`);
    check('auth 得到 ready', st.ready === true);
    ws.close();
  }

  child.kill();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok).length;
  console.log('');
  console.log(failed === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed} 项失败`);
  if (failed) console.log('\n--- server log ---\n' + log.slice(-1500));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\n测试失败：', e.message);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(1);
});
