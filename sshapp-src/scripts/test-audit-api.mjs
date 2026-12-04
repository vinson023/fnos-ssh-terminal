// 审计查询端到端测试（真 ssh2 服务器、真 WS、真 unix HTTP）。
//
// 内核分页已经在 test-audit.mjs 里验过，这里验的是「事件到底有没有被记下来」：
//   · 会话开/关各一条，关的那条要带时长与退出码——这是任务卡里三个字"时长、
//     退出码"的落点，也是最容易漏的一条（只有 open 没有 close，日志等于半个）
//   · 越权尝试：bob 拿着 alice 的 sessionId 去查隧道，对外仍是 404，但 bob 的
//     审计里必须留下 access_denied
//   · 身份非法写共享 denied.log（此时还不知道是谁）
//   · 导出 CSV 与过滤/分页
'use strict';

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
const APP_PORT = 18117;
const SSH_PORT = 18324;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-auditapi-${Date.now()}`);

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── 假 SSH 服务器（接受任意口令） ─────────── */

function startFakeSsh() {
  const { private: hostKey } = utils.generateKeyPairSync('ed25519');
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => {
      client.on('session', (accept) => {
        const sess = accept();
        sess.on('pty', (a) => a && a());
        sess.on('window-change', (a) => a && a());
        sess.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write('READY\r\n');
          stream.on('data', (d) => stream.write(d));
        });
      });
    });
  });
  return new Promise((resolve) => server.listen(SSH_PORT, '127.0.0.1', () => resolve(server)));
}

/* ── 应用 ─────────────────────────────────── */

function startApp() {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      HOST: '127.0.0.1',
      DATA_DIR,
      ALLOW_ANON: '1',
      HEARTBEAT_MS: '5000',
      REAP_INTERVAL_MS: '500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d.toString(); });
  child.stderr.on('data', (d) => { child.log += d.toString(); });
  return child;
}

const BASE = `http://127.0.0.1:${APP_PORT}`;

async function api(method, url, { body, uid } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (uid !== undefined) headers['X-Trim-Userid'] = uid;
  const r = await fetch(`${BASE}${url}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON（CSV） */ }
  return { status: r.status, json, text, headers: r.headers };
}

function client(uid) {
  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws`, 'sshapp.v1', {
    headers: uid ? { 'X-Trim-Userid': uid } : {},
  });
  const frames = [];
  const waiters = [];
  ws.on('message', (raw) => {
    let f;
    try { f = JSON.parse(raw.toString()); } catch { return; }
    frames.push(f);
    for (const w of [...waiters]) {
      if (w.pred(f)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(f);
      }
    }
  });
  ws.on('error', () => {});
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
  return { ws, opened, send, waitFor, frames };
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

/** 审计是异步落盘的（部分事件是 void audit），等一小会儿再断言 */
async function waitAudit(uid, pred, ms = 4000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < ms) {
    const r = await api('GET', '/api/audit?limit=200', { uid });
    last = r.json?.entries || [];
    const hit = last.find(pred);
    if (hit) return hit;
    await sleep(80);
  }
  return null; // 等不到就返回 null，由调用方断言失败并打印现场
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const ssh = await startFakeSsh();
  const app = startApp();
  await waitHealthy();
  console.log(`审计查询端到端  app=${APP_PORT} ssh=${SSH_PORT}\n`);

  try {
    /* ── 1. 建主机（host_created） ── */
    const created = await api('POST', '/api/hosts', {
      uid: 'alice',
      body: {
        name: '审计测试机', host: '127.0.0.1', port: SSH_PORT, username: 'tester', auth: 'password', password: 'x',
      },
    });
    check('alice 建主机成功', created.status === 200 && !!created.json?.host?.id, `status=${created.status}`);
    const hostId = created.json?.host?.id;

    /* ── 2. 开会话 → session_open ── */
    const c = client('alice');
    await c.opened;
    c.send('auth', {});
    await c.waitFor((f) => f.t === 'ready', 4000, 'auth');
    c.send('open', { hostId, cols: 100, rows: 30, trust: true });
    const ready = await c.waitFor((f) => f.t === 'ready' && f.d.sessionId, 8000, 'session');
    const sid = ready.d.sessionId;
    check('会话已建立', !!sid);

    const openRec = await waitAudit('alice', (e) => e.event === 'session_open');
    check('记下了 session_open', !!openRec);
    check('session_open 带主机与端口', openRec?.host === '127.0.0.1' && openRec?.port === SSH_PORT, `${openRec?.host}:${openRec?.port}`);
    check('session_open 带来源 IP', !!openRec?.ip, String(openRec?.ip));
    check('session_open 带主机密钥指纹', !!openRec?.hostKey);

    /* ── 3. 越权：bob 用 alice 的 sessionId 查隧道 ── */
    const peek = await api('GET', `/api/tunnels?sessionId=${encodeURIComponent(sid)}`, { uid: 'bob' });
    check('越权查询对外仍是 404（不确认会话存在）', peek.status === 404 && peek.json?.code === 'SESSION_NOT_FOUND', `status=${peek.status}`);
    const denied = await waitAudit('bob', (e) => e.event === 'access_denied');
    check('bob 的审计里留下 access_denied', !!denied);
    check('access_denied 记了属主与入口', denied?.owner === 'alice' && denied?.where === 'tunnel', `${denied?.owner}/${denied?.where}`);

    const bobList = await api('GET', '/api/audit', { uid: 'bob' });
    check('bob 看不到 alice 的任何记录', (bobList.json?.entries || []).every((e) => e.uid === 'bob'), `bob=${bobList.json?.entries?.length}`);

    /* ── 4. 关会话 → session_close（时长 + 退出码） ── */
    await sleep(350); // 让时长不为 0，断言才有意义
    c.send('close', { sessionId: sid });
    await c.waitFor((f) => f.t === 'exit', 6000, 'exit').catch(() => null);
    const closeRec = await waitAudit('alice', (e) => e.event === 'session_close');
    check('记下了 session_close', !!closeRec);
    check('session_close 带时长', typeof closeRec?.durationMs === 'number' && closeRec.durationMs >= 300, `${closeRec?.durationMs}ms`);
    check('session_close 带退出码', closeRec?.exitCode === 0, String(closeRec?.exitCode));
    check('session_close 与会话 id 对得上', closeRec?.sessionId === sid);

    /* ── 5. 身份非法 → denied.log ── */
    const bad = await api('GET', '/api/audit', { uid: '../../etc' });
    check('非法 uid 被拒', bad.status === 400 && bad.json?.code === 'BAD_UID', `status=${bad.status}`);
    const deniedFile = path.join(DATA_DIR, 'denied.log');
    let deniedText = '';
    for (let i = 0; i < 20; i += 1) {
      deniedText = fs.existsSync(deniedFile) ? fs.readFileSync(deniedFile, 'utf8') : '';
      if (deniedText.includes('identity_denied')) break;
      await sleep(50);
    }
    check('共享 denied.log 记下 identity_denied', deniedText.includes('identity_denied') && deniedText.includes('bad_uid'));
    check('denied.log 不落在某个用户目录里', !fs.existsSync(path.join(DATA_DIR, 'users', '..', 'etc')));

    /* ── 6. 过滤与分页 ── */
    const sessions = await api('GET', '/api/audit?type=session&limit=50', { uid: 'alice' });
    check('type=session 只要会话事件', (sessions.json?.entries || []).length >= 2
      && sessions.json.entries.every((e) => e.event.startsWith('session')), String(sessions.json?.entries?.length));
    const sftpOnly = await api('GET', '/api/audit?type=sftp&limit=50', { uid: 'alice' });
    check('type=sftp 不会把会话事件混进来', (sftpOnly.json?.entries || []).length === 0);
    const kw = await api('GET', '/api/audit?q=127.0.0.1&limit=50', { uid: 'alice' });
    check('关键字能搜到主机', (kw.json?.entries || []).length >= 2, String(kw.json?.entries?.length));
    const future = await api('GET', '/api/audit?from=2099-01-01T00:00:00Z', { uid: 'alice' });
    check('未来时间查不到东西', (future.json?.entries || []).length === 0);

    const page1 = await api('GET', '/api/audit?limit=1', { uid: 'alice' });
    check('limit=1 时有下一页游标', page1.json?.hasMore === true && typeof page1.json?.next === 'number', `next=${page1.json?.next}`);
    const page2 = await api('GET', `/api/audit?limit=1&before=${page1.json.next}`, { uid: 'alice' });
    check('用游标翻页拿到更早的一条', page2.json?.entries?.[0]?.ts < page1.json?.entries?.[0]?.ts);
    check('两页不是同一条', page2.json?.entries?.[0]?.ts !== page1.json?.entries?.[0]?.ts);

    /* ── 7. 导出 ── */
    // 导出会异步追加一条 audit_export 留痕，所以"记录数"必须在导出**之前**取，
    // 否则基准里会混进导出自己写下的记录，断言变成看时序碰运气。
    const beforeExport = await api('GET', '/api/audit?limit=500', { uid: 'alice' });
    const expectedRows = (beforeExport.json?.entries || []).length;
    const csv = await api('GET', '/api/audit/export', { uid: 'alice' });
    check('导出返回 CSV', csv.status === 200 && /text\/csv/.test(csv.headers.get('content-type') || ''));
    check('导出带下载文件名', /attachment; filename="sshapp-audit-\d{8}\.csv"/.test(csv.headers.get('content-disposition') || ''), csv.headers.get('content-disposition'));
    // BOM 要看字节：Node 的 response.text() 按 UTF-8 解码会自动吃掉 BOM，
    // 用它判断会永远失败（而 Excel 看的是字节）
    const rawCsv = Buffer.from(await (await fetch(`${BASE}/api/audit/export`, {
      headers: { 'X-Trim-Userid': 'alice' },
    })).arrayBuffer());
    check('CSV 以 BOM 开头（Excel 不乱码）',
      rawCsv[0] === 0xef && rawCsv[1] === 0xbb && rawCsv[2] === 0xbf,
      [...rawCsv.subarray(0, 3)].map((b) => b.toString(16)).join(' '));
    check('CSV 含会话开与关两行', csv.text.includes('session_open') && csv.text.includes('session_close'));
    check('CSV 里没有别的用户', !csv.text.includes(',bob,'));
    const rows = csv.text.trim().split('\n').length - 1;
    check('CSV 行数等于导出时刻的可查记录数', rows === expectedRows, `${rows} vs ${expectedRows}`);
    const exported = await waitAudit('alice', (e) => e.event === 'audit_export');
    check('导出本身也留痕', !!exported && exported.rows === rows, `rows=${exported?.rows}`);

    /* ── 8. 只追加：手工改不得 ── */
    const auditFile = path.join(DATA_DIR, 'users', 'alice', 'audit.log');
    const before = fs.statSync(auditFile).size;
    await api('GET', '/api/audit?type=session', { uid: 'alice' });
    check('查询不会改动日志（只读）', fs.statSync(auditFile).size === before);
  } finally {
    app.kill();
    ssh.close();
    await sleep(200);
    if (process.env.KEEP_DATA !== '1') fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }

  const bad2 = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - bad2.length}/${results.length} 通过`);
  if (bad2.length) {
    console.log(bad2.map((r) => `  ✗ ${r.name}`).join('\n'));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('测试异常：', e);
  process.exitCode = 1;
});
