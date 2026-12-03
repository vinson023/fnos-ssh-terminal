// 身份闸门回归测试（离线可跑）。
//
// 背景：旧实现里 `uidOf()` 缺头就回落 'poc'（fail-open）。任何能直连端口的人
// 都自动获得 poc 的全部主机与加密凭据；而 uid 又直接拼进数据目录路径，
// 一个 `X-Trim-Userid: ../../..` 就能把 master.key 写到数据根之外。
//
// 覆盖：
//   - TCP 直连模式（生产不这么跑）缺身份必须 401，不再默默变成 poc；
//   - 非法 uid（穿越/空白/超长）必须 400，且不会创建任何越界目录；
//   - 不同 uid 的数据互相看不见；
//   - WS 握手同样受管，缺身份在 upgrade 阶段就被拒；
//   - ALLOW_ANON=1 是显式的本机调试开关，开了才放行。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const DATA_DIR = path.join(os.tmpdir(), `sshapp-idtest-${Date.now()}`);

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer(port, extraEnv = {}) {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR,
      ALLOW_ANON: '', // 别被外部环境污染
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d.toString(); });
  child.stderr.on('data', (d) => { child.log += d.toString(); });
  return child;
}

async function waitHealthy(port) {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error(`服务 ${port} 10s 内未就绪`);
}

async function req(port, method, url, { uid, body } = {}) {
  const headers = {};
  if (uid !== undefined) headers['X-Trim-Userid'] = uid;
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text };
}

/** 不带身份的 WS：期望握手被拒 */
function wsExpectRejected(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, 'sshapp.v1');
    const done = (v) => { try { ws.terminate(); } catch { /* ignore */ } resolve(v); };
    ws.on('open', () => done({ opened: true }));
    ws.on('error', (e) => done({ opened: false, message: String(e.message || e) }));
    setTimeout(() => done({ opened: false, message: 'timeout' }), 4000);
  });
}

/** 带身份的 WS：期望握手成功并收到 ready */
function wsReady(url, uid) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, 'sshapp.v1', { headers: { 'X-Trim-Userid': uid } });
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } reject(new Error('ws 超时')); }, 5000);
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
    ws.on('open', () => ws.send(JSON.stringify({ t: 'auth', d: {} })));
    ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString());
      if (f.t === 'ready') {
        clearTimeout(timer);
        ws.close();
        resolve(f.d);
      }
    });
  });
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const PORT = 18111;
  const child = startServer(PORT);
  const BASE = `http://127.0.0.1:${PORT}`;
  await waitHealthy(PORT);

  console.log(`身份闸门测试  port=${PORT}  数据目录 ${DATA_DIR}\n`);

  // ── 1. 健康检查不受身份限制 ──
  const health = await req(PORT, 'GET', '/api/health');
  check('健康检查无需身份', health.status === 200 && health.json.ok === true, `status=${health.status}`);

  // ── 2. 缺身份 → 401（不再回落 poc） ──
  const anon = await req(PORT, 'GET', '/api/hosts');
  check('缺身份返回 401', anon.status === 401, `status=${anon.status}`);
  check('错误码为 NO_IDENTITY', anon.json?.code === 'NO_IDENTITY', anon.json?.code || anon.text.slice(0, 80));

  const anonPost = await req(PORT, 'POST', '/api/hosts', { body: { name: 'x', host: '10.1.1.1', username: 'root', password: 'p' } });
  check('缺身份的写操作也拒绝', anonPost.status === 401, `status=${anonPost.status}`);

  // ── 3. 合法身份 → 正常 ──
  const ok = await req(PORT, 'GET', '/api/hosts', { uid: 'alice' });
  check('携带合法身份返回 200', ok.status === 200 && Array.isArray(ok.json?.hosts), `status=${ok.status}`);

  // ── 4. 非法 uid → 400，且不能穿越目录 ──
  // 用写操作打：读接口本来就不建目录，只有 POST 才会触发 userDir() 建目录/写 master.key
  const badUids = ['../../etc', 'a/b', 'a b', 'x'.repeat(65), '..'];
  let allRejected = true;
  const detail = [];
  for (const uid of badUids) {
    const r = await req(PORT, 'POST', '/api/hosts', {
      uid,
      body: { name: 'evil', host: '10.9.9.9', username: 'root', password: 'p' },
    });
    detail.push(`${uid}→${r.status}`);
    if (r.status !== 400) allRejected = false;
  }
  check('非法 uid 全部 400', allRejected, detail.join(' '));

  // 穿越成功的话，数据根外面会多出目录；合法路径下 users/ 只可能为空（还没建主机）
  const usersDir = path.join(DATA_DIR, 'users');
  const created = fs.existsSync(usersDir) ? fs.readdirSync(usersDir).sort() : [];
  check(
    '未创建越界/非法目录',
    created.every((n) => /^[A-Za-z0-9_-]{1,64}$/.test(n)),
    `users=[${created.join(',')}]`
  );

  // ── 5. 用户之间互相隔离 ──
  const created1 = await req(PORT, 'POST', '/api/hosts', {
    uid: 'alice',
    body: { name: 'box-a', host: '10.1.1.1', username: 'root', password: 'pw-a' },
  });
  check('alice 建主机成功', created1.status === 200 && !!created1.json?.host?.id, `status=${created1.status}`);

  const aliceList = await req(PORT, 'GET', '/api/hosts', { uid: 'alice' });
  const bobList = await req(PORT, 'GET', '/api/hosts', { uid: 'bob' });
  check('alice 能看到自己的主机', aliceList.json?.hosts?.length === 1);
  check('bob 看不到 alice 的主机', bobList.json?.hosts?.length === 0);

  // ── 6. WS 握手同样受管 ──
  const wsUrl = `ws://127.0.0.1:${PORT}/ws`;
  const noId = await wsExpectRejected(wsUrl);
  check('WS 缺身份握手被拒', noId.opened === false, noId.message || '');
  check('拒绝原因是 401', /401/.test(noId.message || ''), noId.message || '');

  const withId = await wsReady(wsUrl, 'alice');
  check('WS 携带身份可正常 auth', withId && withId.sessionId === null, JSON.stringify(withId));

  // ── 7. ALLOW_ANON=1 显式放开 ──
  const PORT2 = 18112;
  const child2 = startServer(PORT2, { ALLOW_ANON: '1' });
  await waitHealthy(PORT2);
  const anon2 = await req(PORT2, 'GET', '/api/hosts');
  check('ALLOW_ANON=1 时无头放行', anon2.status === 200, `status=${anon2.status}`);

  const h2 = await req(PORT2, 'GET', '/api/health');
  check('健康检查在响应里标明身份模式', h2.json?.auth === 'anon-allowed', h2.json?.auth);

  child.kill();
  child2.kill();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  await sleep(200);

  const failed = results.filter((r) => !r.ok).length;
  console.log('');
  console.log(failed === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed} 项失败`);
  if (failed) console.log('\n--- server log ---\n' + (child.log || '').slice(-1500));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\n测试失败：', e.message);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(1);
});
