// detach / attach 端到端测试（M2-05 的验收标准）。
//
// 之前所有测试都绕开了「真的开一个 SSH 会话」，所以 M2-05 的核心承诺
// ——关掉页面后会话还在 NAS 上跑、回来能接上——一直没被验证过。
// 这里用 ssh2 自带的 Server 起一个假 SSH 服务器（接受任意口令、回显输入），
// 于是整条链路（WS 协议 → 会话注册表 → 回放缓冲 → 回收）都能离线跑。
//
// 覆盖卡片上的四条验收：
//   ① 关页面后会话仍在（/api/sessions 里变 detached，SSH 连接不断）
//   ② attach 能拿到 replay 恢复上下文
//   ③ 超时回收并释放 SSH 连接（用很短的 TTL 验证）
//   ④ 新视图接管时旧视图收到 detached(superseded)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import { WebSocket } from 'ws';

const { Server, utils } = ssh2;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18115;
const SSH_PORT = 18322;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-attach-${Date.now()}`);
const TTL_MS = 2500;

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── 假 SSH 服务器 ─────────────────────────── */

let sshClients = 0;
let sshClosed = 0;

function startFakeSsh() {
  const { private: hostKey } = utils.generateKeyPairSync('ed25519');
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    sshClients += 1;
    client.on('close', () => { sshClosed += 1; });
    client.on('error', () => { /* 客户端被强杀时的 ECONNRESET，测试不关心 */ });
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => {
      client.on('session', (accept) => {
        const sess = accept();
        sess.on('pty', (a) => a && a());
        sess.on('window-change', (a) => a && a());
        sess.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write('FAKE-SHELL-READY\r\n');
          stream.on('data', (d) => stream.write(d)); // 回显
        });
      });
    });
  });
  return new Promise((resolve) => server.listen(SSH_PORT, '127.0.0.1', () => resolve(server)));
}

/* ── 应用与 WS 客户端 ──────────────────────── */

function startApp() {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      HOST: '127.0.0.1',
      DATA_DIR,
      ALLOW_ANON: '1',
      SESSION_TTL_MS: String(TTL_MS),
      REAP_INTERVAL_MS: '300',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d.toString(); });
  child.stderr.on('data', (d) => { child.log += d.toString(); });
  return child;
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

function client() {
  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws`, 'sshapp.v1');
  const frames = [];
  const waiters = [];
  let out = '';
  let closedCode = null;

  ws.on('message', (raw) => {
    let f;
    try { f = JSON.parse(raw.toString()); } catch { return; }
    frames.push(f);
    if (f.t === 'output') out += f.d.data || '';
    for (const w of [...waiters]) {
      if (w.pred(f)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(f);
      }
    }
  });
  ws.on('close', (code) => { closedCode = code; });

  const opened = new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

  const send = (t, d = {}) => ws.send(JSON.stringify({ t, d }));

  const waitFor = (pred, ms = 6000, label = '') => new Promise((resolve, reject) => {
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

  const waitText = async (sub, ms = 4000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (out.includes(sub)) return true;
      await sleep(25);
    }
    return false;
  };

  return {
    ws,
    opened,
    send,
    waitFor,
    waitText,
    frames,
    output: () => out,
    closedCode: () => closedCode,
  };
}

async function waitHealthy() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error('应用 10s 内未就绪');
}

/** 打开一次会话，返回 { c, sessionId } */
async function openSession(hostId, cols = 100, rows = 30) {
  const c = client();
  await c.opened;
  c.send('auth', {});
  await c.waitFor((f) => f.t === 'ready', 4000, 'auth ready');
  c.send('open', { hostId, cols, rows, trust: true });
  const ready = await c.waitFor((f) => f.t === 'ready' && f.d.sessionId, 6000, 'session ready');
  return { c, sessionId: ready.d.sessionId };
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const ssh = await startFakeSsh();
  const app = startApp();
  await waitHealthy();
  console.log(`detach/attach 端到端  app=${APP_PORT} ssh=${SSH_PORT} ttl=${TTL_MS}ms\n`);

  // 建一台指向假 SSH 的主机
  const created = await api('POST', '/api/hosts', {
    name: 'fake', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'any', noRememberPassword: true,
  });
  const hostId = created.json?.host?.id;
  check('主机创建成功', !!hostId, created.text.slice(0, 80));

  // ── 1. 开会话并验证回显 ──
  const { c: c1, sessionId } = await openSession(hostId);
  check('会话已打开', !!sessionId, sessionId);
  const sawBanner = await c1.waitText('FAKE-SHELL-READY');
  check('收到远端输出', sawBanner);

  c1.send('input', { sessionId, data: 'echo-me' });
  const echoed = await c1.waitText('echo-me');
  check('输入被远端回显', echoed);
  const beforeDetach = c1.output().length;

  // ── 2. 模拟关标签页：连接断掉，会话必须还活着 ──
  c1.ws.close();
  await sleep(600);

  let list = await api('GET', '/api/sessions');
  const s1 = list.json?.sessions?.find((s) => s.id === sessionId);
  check('关页面后会话仍在', !!s1, `count=${list.json?.sessions?.length}`);
  check('状态变为 detached', s1?.state === 'detached', s1?.state);
  check('列表带主机名', s1?.hostName === 'fake', s1?.hostName);
  check('给出回收倒计时', typeof s1?.expiresInSec === 'number' && s1.expiresInSec > 0, `left=${s1?.expiresInSec}`);
  check('SSH 连接没有被关掉', sshClosed === 0, `closed=${sshClosed}`);

  // ── 3. 续接：拿到 replay，并且实时输出继续 ──
  const c2 = client();
  await c2.opened;
  c2.send('auth', {});
  await c2.waitFor((f) => f.t === 'ready', 4000, 'auth ready');
  c2.send('attach', { sessionId, cols: 120, rows: 40 });
  const attached = await c2.waitFor((f) => f.t === 'attached', 4000, 'attached');
  check('attach 返回 attached', !!attached, JSON.stringify(attached?.d)?.slice(0, 60));
  check('replay 带回上下文', String(attached?.d?.replay || '').includes('FAKE-SHELL-READY'));
  check('replay 包含断开前的输出', String(attached?.d?.replay || '').includes('echo-me'));
  check('replay 不为空', String(attached?.d?.replay || '').length > 0, `${String(attached?.d?.replay || '').length} 字节`);
  check('新视图按新尺寸接管', attached?.d?.cols === 120 && attached?.d?.rows === 40);

  const textBefore = c2.output().length;
  c2.send('input', { sessionId, data: 'after-attach' });
  const live = await c2.waitText('after-attach');
  check('续接后实时输出能到达新视图', live, `before=${beforeDetach} now=${textBefore}`);
  c2.send('resize', { sessionId, cols: 132, rows: 43 });
  await sleep(150);
  list = await api('GET', '/api/sessions');
  const s2 = list.json?.sessions?.find((s) => s.id === sessionId);
  check('resize 反映到会话元数据', s2?.cols === 132 && s2?.rows === 43, `${s2?.cols}x${s2?.rows}`);
  check('状态回到 attached', s2?.state === 'attached', s2?.state);
  check('attached 时不给倒计时', s2?.expiresInSec === null);

  // ── 4. 新视图接管：旧视图收到 superseded ──
  const c3 = client();
  await c3.opened;
  c3.send('auth', {});
  await c3.waitFor((f) => f.t === 'ready', 4000, 'auth ready');
  c3.send('attach', { sessionId, cols: 100, rows: 30 });
  await c3.waitFor((f) => f.t === 'attached', 4000, 'attached 第二个');
  const superseded = await c2.waitFor((f) => f.t === 'detached', 3000, '旧视图被顶掉');
  check('旧视图收到 detached', superseded?.d?.reason === 'superseded', superseded?.d?.reason);
  await sleep(200);
  check('旧视图被关闭且码为 4409', c2.closedCode() === 4409, `code=${c2.closedCode()}`);

  c3.send('input', { sessionId, data: 'third-view' });
  check('接管后的视图可用', await c3.waitText('third-view'));

  // ── 5. 手动结束 ──
  const del = await api('DELETE', `/api/sessions/${sessionId}`);
  check('DELETE 返回 ok', del.status === 200 && del.json?.ok === true, `status=${del.status}`);
  await sleep(400);
  list = await api('GET', '/api/sessions');
  check('会话已从列表移除', !list.json?.sessions?.some((s) => s.id === sessionId));
  check('SSH 连接随之关闭', sshClosed >= 1, `closed=${sshClosed}`);
  c3.ws.close();

  // ── 6. 超时回收（③） ──
  const { c: c4, sessionId: sid4 } = await openSession(hostId);
  check('第二个会话已打开', !!sid4, sid4);
  const closedBefore = sshClosed;
  c4.ws.close();
  // TTL 很短，等回收器扫到
  await sleep(TTL_MS + 1200);
  list = await api('GET', '/api/sessions');
  check('超时后会话被回收', !list.json?.sessions?.some((s) => s.id === sid4), `count=${list.json?.sessions?.length}`);
  check('回收时释放了 SSH 连接', sshClosed > closedBefore, `before=${closedBefore} after=${sshClosed}`);

  // ── 7. 视图断开时不留僵尸（boundary） ──
  list = await api('GET', '/api/sessions');
  check('最终列表为空', (list.json?.sessions || []).length === 0, `count=${list.json?.sessions?.length}`);

  app.kill();
  ssh.close();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok).length;
  console.log('');
  console.log(failed === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed} 项失败`);
  if (failed) console.log('\n--- app log ---\n' + app.log.slice(-2000));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\n测试失败：', e.stack || e.message);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(1);
});
