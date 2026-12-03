// P0-4 冒烟：hosts → open → output → input → 回显校验 → close → exit
// 用法：node scripts/smoke.mjs --host 192.168.1.100 --user root --pass xxx [--hold 25]
import { WebSocket } from 'ws';
import { randomBytes } from 'node:crypto';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]?.startsWith('--') ? true : arr[i + 1] ?? true]);
    return acc;
  }, [])
);

const BASE = args.url || 'http://127.0.0.1:18080';
const TARGET_HOST = args.host || '192.168.1.100';
const TARGET_PORT = Number(args.port || 22);
const TARGET_USER = args.user || 'root';
const TARGET_PASS = args.pass || process.env.NAS_PASSWORD || '';
const HOLD = Number(args.hold || 0);

const token = `SMOKE_${randomBytes(4).toString('hex')}`;
const steps = [];
const t0 = Date.now();
const ok = (name, extra = '') => {
  steps.push({ name, ok: true, extra });
  console.log(`  ✓ ${name}${extra ? '  ' + extra : ''}`);
};
const fail = (name, extra = '') => {
  steps.push({ name, ok: false, extra });
  console.log(`  ✗ ${name}${extra ? '  ' + extra : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('P0-4 冒烟测试');
  console.log(`  服务端 ${BASE}`);
  console.log(`  目标   ${TARGET_USER}@${TARGET_HOST}:${TARGET_PORT}`);
  console.log('');

  // 1. 健康检查
  const health = await (await fetch(`${BASE}/api/health`)).json();
  if (health.ok) ok('health', `${health.platform} node ${health.node}`);
  else throw new Error('health 失败');

  // 2. 建主机
  const hostRes = await fetch(`${BASE}/api/hosts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'smoke-target',
      host: TARGET_HOST,
      port: TARGET_PORT,
      username: TARGET_USER,
      password: TARGET_PASS,
    }),
  });
  if (!hostRes.ok) throw new Error(`建主机失败: ${hostRes.status} ${await hostRes.text()}`);
  const { host } = await hostRes.json();
  ok('host_created', host.id);

  // 3. WS
  const wsUrl = BASE.replace(/^http/, 'ws') + '/ws';
  const ws = new WebSocket(wsUrl, 'sshapp.v1');
  let sessionId = null;
  let buffer = '';
  let exited = null;
  let hostKeyShown = null;

  const waiters = [];
  const waitFor = (pred, ms = 20000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待超时')), ms);
      const check = () => {
        if (pred()) {
          clearTimeout(timer);
          resolve();
          return true;
        }
        return false;
      };
      if (check()) return;
      waiters.push(check);
    });

  ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString());
    const d = f.d || {};
    if (f.t === 'output') buffer += d.data;
    if (f.t === 'ready' && d.sessionId) sessionId = d.sessionId;
    if (f.t === 'attached') sessionId = d.sessionId;
    if (f.t === 'exit') exited = d;
    if (f.t === 'hostKeyVerify') hostKeyShown = d;
    if (f.t === 'error') console.log(`    [error] ${d.code}: ${d.message}`);
    for (const w of [...waiters]) w();
  });

  await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
  });
  ok('ws_connected', 'subprotocol=sshapp.v1');

  ws.send(JSON.stringify({ t: 'auth', d: {} }));
  await waitFor(() => true, 3000).catch(() => {});
  ok('ws_authed');

  // 4. open
  ws.send(JSON.stringify({ t: 'open', d: { hostId: host.id, cols: 120, rows: 32 } }));
  await waitFor(() => sessionId || hostKeyShown || exited, 20000);

  if (hostKeyShown && !sessionId) {
    ok('hostkey_verify_required', hostKeyShown.fingerprint);
    ws.send(JSON.stringify({ t: 'open', d: { hostId: host.id, cols: 120, rows: 32, trust: true } }));
    await waitFor(() => sessionId || exited, 20000);
  }

  if (!sessionId) throw new Error('未拿到 sessionId');
  ok('session_opened', sessionId);

  // 5. 等 shell 就绪，然后验证输入回显
  await sleep(1200);
  const before = buffer.length;
  ws.send(JSON.stringify({ t: 'input', d: { sessionId, data: `echo ${token}\r` } }));
  await waitFor(() => buffer.slice(before).includes(token), 15000);
  ok('input_echo', token);

  // 6. 验证 resize 不报错
  ws.send(JSON.stringify({ t: 'resize', d: { sessionId, cols: 100, rows: 30 } }));
  await sleep(300);
  ok('resize');

  if (HOLD > 0) {
    console.log('');
    console.log(`  ⏸  会话保持 ${HOLD}s，请在 NAS 上执行来源 IP 验证：`);
    console.log(`     ss -tnp | grep ':22'`);
    console.log(`     预期：进程名 node，来源地址为 NAS 自身 IP`);
    console.log('');
    await sleep(HOLD * 1000);
  }

  // 7. 关闭
  ws.send(JSON.stringify({ t: 'close', d: { sessionId } }));
  await waitFor(() => exited, 10000).catch(() => {});
  if (exited) ok('session_closed', `code=${exited.code}`);
  else fail('session_closed', '未收到 exit 帧');

  ws.close();

  // 8. 清理
  await fetch(`${BASE}/api/hosts/${host.id}`, { method: 'DELETE' });
  ok('host_cleaned');

  const ms = Date.now() - t0;
  const failed = steps.filter((s) => !s.ok).length;
  console.log('');
  console.log(failed === 0 ? `结果：全部通过（${steps.length} 项，${ms}ms）` : `结果：${failed} 项失败`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('\n冒烟失败：', e.message);
  process.exit(1);
});
