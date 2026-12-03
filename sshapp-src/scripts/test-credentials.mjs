// 凭据落盘策略回归测试（离线可跑，不需要真实 SSH 主机）。
//
// 覆盖 4 条规则：
//   1. 「记住」时进密钥库；
//   2. 「不记住」时只进内存，磁盘上不得出现密文；
//   3. 已保存的私钥，在关闭「记住」后必须从磁盘撤离（而不是继续躺着）；
//   4. 切换认证方式后，另一侧的凭据必须清干净（不留幽灵凭据）。
//
// 做法：起一个真实 server 进程（临时数据目录），走 HTTP 建主机，
// 再用 SecretStore 解密 secrets.enc 断言「磁盘上到底有没有」。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SecretStore } from '../backend/lib/secrets.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const PORT = 18107;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-credtest-${Date.now()}`);

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEKEYMATERIAL\n-----END OPENSSH PRIVATE KEY-----';
const PASS = 'PLAINTEXT_PW_SHOULD_NOT_HIT_DISK';

let child = null;
const results = [];

function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  throw new Error('服务 10s 内未就绪');
}

async function api(method, url, body) {
  const r = await fetch(`${BASE}${url}`, {
    method,
    // 身份改为 fail-closed 后，直连调试也必须带用户标识
    headers: {
      'X-Trim-Userid': 'poc',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status} ${text.slice(0, 200)}`);
  return json;
}

/** 解密当前密钥库，返回 { hostId: [字段...] } */
async function vault() {
  const store = new SecretStore(
    path.join(DATA_DIR, 'users', 'poc', 'master.key'),
    path.join(DATA_DIR, 'users', 'poc', 'secrets.enc'),
  );
  const map = await store._load();
  return map || {};
}

const fields = (v, id) => Object.keys(v[id] || {}).sort().join(',') || '(空)';

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d.toString(); });
  child.stderr.on('data', (d) => { log += d.toString(); });

  await waitHealthy();
  console.log(`凭据策略测试  port=${PORT}`);
  console.log(`  数据目录 ${DATA_DIR}\n`);

  // ── 1. 记住 → 私钥应落盘 ──
  const { host: keyHost } = await api('POST', '/api/hosts', {
    name: 'k1', host: '10.0.0.1', username: 'root',
    auth: 'key', privateKey: KEY, noRememberPassword: false,
  });
  let v = await vault();
  check('记住私钥 → 加密落盘', fields(v, keyHost.id) === 'privateKey', `vault=${fields(v, keyHost.id)}`);

  // ── 2. 关闭「记住」，且不重新粘贴私钥 → 磁盘密文必须撤离 ──
  await api('PUT', `/api/hosts/${keyHost.id}`, {
    name: 'k1', host: '10.0.0.1', username: 'root',
    auth: 'key', noRememberPassword: true,
  });
  v = await vault();
  check('关闭记住 → 私钥撤离磁盘', fields(v, keyHost.id) === '(空)', `vault=${fields(v, keyHost.id)}`);

  const afterToggle = (await api('GET', '/api/hosts')).hosts.find((h) => h.id === keyHost.id);
  check('关闭记住后本次进程仍可用（hasKey）', afterToggle.hasKey === true);

  // ── 3. 密码 + 不记住 → 磁盘无密文，但本进程可用 ──
  const { host: pwHost } = await api('POST', '/api/hosts', {
    name: 'p1', host: '10.0.0.2', username: 'root',
    auth: 'password', password: PASS, noRememberPassword: true,
  });
  v = await vault();
  check('不记住密码 → 磁盘无密文', fields(v, pwHost.id) === '(空)', `vault=${fields(v, pwHost.id)}`);
  const pwListed = (await api('GET', '/api/hosts')).hosts.find((h) => h.id === pwHost.id);
  check('不记住密码 → 内存仍可用（hasPassword）', pwListed.hasPassword === true);

  // ── 4. 切到密码认证 → 私钥与口令必须清干净 ──
  await api('PUT', `/api/hosts/${keyHost.id}`, {
    name: 'k1', host: '10.0.0.1', username: 'root',
    auth: 'password', password: PASS, noRememberPassword: true,
  });
  v = await vault();
  check('key→password 后无幽灵私钥', fields(v, keyHost.id) === '(空)', `vault=${fields(v, keyHost.id)}`);
  const switched = (await api('GET', '/api/hosts')).hosts.find((h) => h.id === keyHost.id);
  check('key→password 后 hasKey 归 false', switched.hasKey === false);

  // ── 5. 重新打开「记住」并提交密码 → 应重新落盘 ──
  await api('PUT', `/api/hosts/${pwHost.id}`, {
    name: 'p1', host: '10.0.0.2', username: 'root',
    auth: 'password', password: PASS, noRememberPassword: false,
  });
  v = await vault();
  check('打开记住 → 密码重新落盘', fields(v, pwHost.id) === 'password', `vault=${fields(v, pwHost.id)}`);

  // ── 6. 明文绝不出现在任何落盘文件里 ──
  const hostsRaw = fs.readFileSync(path.join(DATA_DIR, 'users', 'poc', 'hosts.json'), 'utf8');
  const secretsRaw = fs.readFileSync(path.join(DATA_DIR, 'users', 'poc', 'secrets.enc'), 'utf8');
  check(
    '明文密码/私钥不落盘',
    !hostsRaw.includes(PASS) && !hostsRaw.includes('FAKEKEYMATERIAL')
    && !secretsRaw.includes(PASS) && !secretsRaw.includes('FAKEKEYMATERIAL'),
  );

  child.kill();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok).length;
  console.log('');
  console.log(failed === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed} 项失败`);
  if (failed) console.log('\n--- server log ---\n' + log.slice(-1500));
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error('\n测试失败：', e.message);
  if (child) child.kill();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(1);
});
