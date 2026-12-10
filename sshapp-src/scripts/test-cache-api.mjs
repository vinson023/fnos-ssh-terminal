// 「清除缓存」接口的端到端测试。
//
// 浏览器那层（localStorage 逐项清）在 shot-files.mjs 里靠真实 DOM 验；这里只验服务端：
//
//   ① 没有会话时调用也要安全返回 0 —— 用户随时可能点，不该 500
//   ② 真的清掉了补全目录缓存（dirs 计数能证明它有东西可清）
//   ③ **清完补全还能用** —— 这条最重要。completeCommand 直接读 cache.list / cache.at，
//      把 cmdCache 置成 null 会抛 TypeError，结果就是"清完缓存反而更不能用"。
'use strict';

import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { HOME, makeFs, startFakeSsh } from './fake-sftp.mjs';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 18128;
const SSH_PORT = 18343;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-cacheapi-${Date.now()}`);

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const fsdb = makeFs();
fsdb.write(`${HOME}/readme.md`, '# hi\n');
fsdb.mkdir('/srv');
fsdb.write('/srv/index.html', '<html></html>');
const { server: sshServer } = await startFakeSsh(fsdb, { port: SSH_PORT });

const app = spawn(process.execPath, ['backend/server.js'], {
  cwd: SRC,
  env: {
    ...process.env,
    PORT: String(APP_PORT),
    HOST: '127.0.0.1',
    DATA_DIR,
    ALLOW_ANON: '1',
    HEARTBEAT_MS: '5000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
app.log = '';
app.stdout.on('data', (d) => { app.log += d.toString(); });
app.stderr.on('data', (d) => { app.log += d.toString(); });

const BASE = `http://127.0.0.1:${APP_PORT}`;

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

async function api(method, url, { body, uid = 'alice' } = {}) {
  const headers = { 'X-Trim-Userid': uid };
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${BASE}${url}`, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json, text };
}

function wsClient(uid) {
  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws`, 'sshapp.v1', {
    headers: { 'X-Trim-Userid': uid },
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
  const waitFor = (pred, ms = 8000) => new Promise((resolve, reject) => {
    const hit = frames.find(pred);
    if (hit) return resolve(hit);
    const wrapped = (f) => { clearTimeout(t); resolve(f); };
    const t = setTimeout(() => {
      const i = waiters.findIndex((w) => w.resolve === wrapped);
      if (i >= 0) waiters.splice(i, 1);
      reject(new Error('等待帧超时'));
    }, ms);
    waiters.push({ pred, resolve: wrapped });
    return undefined;
  });
  return {
    ws,
    frames,
    waitFor,
    send(t, d) { ws.send(JSON.stringify({ t, d })); },
    open: () => new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    }),
    close: () => ws.close(),
  };
}

async function openSession(uid) {
  const c = wsClient(uid);
  await c.open();
  c.send('auth', {});
  await c.waitFor((f) => f.t === 'ready');
  const host = await api('POST', '/api/hosts', {
    uid,
    body: {
      name: 'cache-test', host: '127.0.0.1', port: SSH_PORT,
      username: 'root', auth: 'password', password: 'x',
    },
  });
  const hostId = host.json?.host?.id;
  c.send('open', { hostId, cols: 100, rows: 30, trust: true });
  const ready = await c.waitFor((f) => f.t === 'ready' && f.d.sessionId, 12000);
  return { c, sessionId: ready.d.sessionId };
}

try {
  await waitHealthy();

  /* ── ① 冷启动：一个会话都没有 ── */
  {
    const r = await api('POST', '/api/cache/clear');
    check('无会话时也返回 200', r.status === 200, String(r.status));
    check('计数为 0，不是报错', r.json?.sessions === 0 && r.json?.dirs === 0, JSON.stringify(r.json));
  }

  /* ── ② 开会话，先让补全缓存热起来 ── */
  const { c, sessionId } = await openSession('alice');
  check('会话已建立', !!sessionId, sessionId || '');

  const warm = await api('GET', `/api/shell/complete?sessionId=${sessionId}&line=${encodeURIComponent('cat re')}`);
  check('补全先跑通（基线与清缓存后要一致）',
    (warm.json?.items || []).some((i) => i.text === 'readme.md'),
    JSON.stringify((warm.json?.items || []).map((i) => i.text)));

  /* ── ③ 清掉，dirs 计数应证明确实有缓存被清 ── */
  const cleared = await api('POST', '/api/cache/clear');
  check('有会话时返回 200', cleared.status === 200, String(cleared.status));
  check('覆盖到那 1 个会话', cleared.json?.sessions === 1, JSON.stringify(cleared.json));
  check('补全目录缓存非空（有东西可清）', cleared.json?.dirs >= 1, `dirs=${cleared.json?.dirs}`);

  /* ── ④ 关键：清完补全必须还能用（cmdCache 置 null 会抛 TypeError） ── */
  const again = await api('GET', `/api/shell/complete?sessionId=${sessionId}&line=${encodeURIComponent('cat re')}`);
  check('清完路径补全仍正常', again.status === 200
    && (again.json?.items || []).some((i) => i.text === 'readme.md'),
  JSON.stringify(again.json?.items || []));

  const cmds = await api('GET', `/api/shell/complete?sessionId=${sessionId}&line=${encodeURIComponent('cd /sr')}`);
  check('清完仍能列新目录', cmds.status === 200
    && (cmds.json?.items || []).some((i) => i.text === '/srv/'),
  JSON.stringify((cmds.json?.items || []).map((i) => i.text)));

  const hist = await api('GET', `/api/shell/history?sessionId=${sessionId}&limit=5`);
  check('清缓存不动会话本身（历史接口照常）', hist.status === 200 && hist.json?.home === HOME,
    String(hist.json?.home));

  /* ── ⑤ 带 sessionId 时只清那一个：另一个会话的缓存必须原样还在 ── */
  {
    const second = await openSession('alice');
    check('第二台主机的会话也建立起来', !!second.sessionId && second.sessionId !== sessionId,
      second.sessionId || '');

    // 给 A 和 B 都焐一次补全，各自的 completeDirs 才非空
    const warmA = await api('GET', `/api/shell/complete?sessionId=${sessionId}&line=${encodeURIComponent('cat re')}`);
    const warmB = await api('GET', `/api/shell/complete?sessionId=${second.sessionId}&line=${encodeURIComponent('cat re')}`);
    check('两个会话各自都能补全', (warmA.json?.items || []).length > 0 && (warmB.json?.items || []).length > 0,
      `${(warmA.json?.items || []).length}/${(warmB.json?.items || []).length}`);

    const only = await api('POST', '/api/cache/clear', { body: { sessionId } });
    check('带 sessionId 时只动这一个会话', only.json?.sessions === 1, JSON.stringify(only.json));

    const other = await api('POST', '/api/cache/clear', { body: { sessionId: second.sessionId } });
    check('另一个会话的目录缓存没被误清（还能报出条目数）', other.json?.dirs >= 1,
      `dirs=${other.json?.dirs}`);

    const miss = await api('POST', '/api/cache/clear', { body: { sessionId: 's_does_not_exist' } });
    check('会话不存在时返回 0，不报错也不误清别的', miss.status === 200 && miss.json?.sessions === 0,
      JSON.stringify(miss.json));

    second.c.close();
  }

  c.close();
} catch (e) {
  check('测试未抛异常', false, e.message);
} finally {
  app.kill();
  sshServer.close();
}

const bad = results.filter((r) => !r.ok);
console.log(bad.length
  ? `\n结果：${results.length - bad.length}/${results.length} 通过，${bad.length} 失败`
  : `\n结果：全部 ${results.length} 项通过`);
if (bad.length) process.exitCode = 1;
