// 命令输入框 / 快捷命令的接口端到端测试。
//
// 内核（历史解析、路径拆分、候选排序、脏数据规范化）在 test-shellkit.mjs 与
// test-quickcmd.mjs 里验；这里只验三件"必须连上才有意义"的事：
//   ① 补全与历史确实从远端 SFTP 取到了东西（真 ssh2 + 内存文件系统）
//   ② 向指定会话写输入真的写进了 PTY（fake shell 会回显）
//   ③ 别人的 sessionId 写不进去，且越权会留痕
'use strict';

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

import { HOME, makeFs, startFakeSsh } from './fake-sftp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18118;
const SSH_PORT = 18333;
const SSH_PORT_B = SSH_PORT + 1;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-cmdapi-${Date.now()}`);

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── 假文件系统：预置历史与可执行目录 ── */
const fsdb = makeFs();
fsdb.write(`${HOME}/.bash_history`, '#1700000000\ndf -h\nsystemctl restart nginx\n#1700000100\ncd /srv\n\ndf -h\n', 0o100600);
fsdb.mkdir('/usr');
fsdb.mkdir('/usr/bin');
for (const n of ['ls', 'cat', 'git', 'grep', 'systemctl', 'node']) fsdb.write(`/usr/bin/${n}`, '');
// P1-B：造超过文件面板 MAX_LIMIT=1000 的目录。前半段是 zzcmd-00xx，
// 后半段 zzcmd-11xx 只可能出现在"第二页"——修复前补全永远看不到它们。
for (let i = 0; i < 1200; i += 1) fsdb.write(`/usr/bin/zzcmd-${String(i).padStart(4, '0')}`, '');
// 让单次候选数也超过 COMPLETE_ITEMS_MAX，验证 truncated 透传
for (let i = 0; i < 400; i += 1) fsdb.write(`/usr/bin/q-${String(i).padStart(3, '0')}`, '');
fsdb.mkdir('/big');
for (let i = 0; i < 1200; i += 1) fsdb.write(`/big/zzfile-${String(i).padStart(4, '0')}`, '');
fsdb.write('/tmp/message.txt', 'hello\n');
fsdb.mkdir('/usr/local');
fsdb.mkdir('/usr/local/bin');
// P2-G：远端 shell 脚本里的 PATH / alias / 函数——补全应当读到它们
fsdb.write(`${HOME}/.bashrc`, [
  'export PATH="$PATH:/opt/tools"',
  "alias qqalias='echo hi'",
  'qqfn() { echo qq; }',
  '',
].join('\n'), 0o100644);
fsdb.mkdir('/opt');
fsdb.mkdir('/opt/tools');
fsdb.write('/opt/tools/qqcmd', '');

const { server: sshServer } = await startFakeSsh(fsdb, { port: SSH_PORT });

// P0-A：另一台「主机」有一份独有的命令表，用来验证命令缓存不会跨会话串用
const fsdbB = makeFs();
fsdbB.mkdir('/usr');
fsdbB.mkdir('/usr/bin');
fsdbB.write('/usr/bin/onlyonb', '');
const { server: sshServerB } = await startFakeSsh(fsdbB, { port: SSH_PORT_B });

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
  const waitFor = (pred, ms = 6000) => new Promise((resolve, reject) => {
    const hit = frames.find(pred);
    if (hit) return resolve(hit);
    const t = setTimeout(() => {
      waiters.splice(waiters.findIndex((w) => w.resolve === wrapped), 1);
      reject(new Error('等待帧超时'));
    }, ms);
    const wrapped = (f) => { clearTimeout(t); resolve(f); };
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

async function openSession(uid, { port = SSH_PORT, name = 'cmd-test' } = {}) {
  const c = wsClient(uid);
  await c.open();
  c.send('auth', {});
  await c.waitFor((f) => f.t === 'ready');
  const host = await api('POST', '/api/hosts', {
    uid,
    body: {
      name, host: '127.0.0.1', port,
      username: 'root', auth: 'password', password: 'x',
    },
  });
  const hostId = host.json?.host?.id;
  c.send('open', { hostId, cols: 100, rows: 30, trust: true });
  const ready = await c.waitFor((f) => f.t === 'ready' && f.d.sessionId, 10000);
  return { c, hostId, sessionId: ready.d.sessionId };
}

try {
  await waitHealthy();
  const alice = await openSession('alice');
  const sid = alice.sessionId;
  check('会话已建立（真 ssh2 + 假 sshd）', !!sid, sid);

  /* ── 历史 ── */
  {
    const r = await api('GET', `/api/shell/history?sessionId=${sid}&limit=20`);
    const h = r.json?.history || [];
    check('历史接口 200 且读到远端内容', r.status === 200 && h.length >= 3, JSON.stringify(h));
    check('家目录来自 realpath', r.json?.home === HOME, r.json?.home);
    // 种子最后一行是 df -h（重复的那条），倒序应先碰到它
    check('最新一条在最前（新→旧）', h[0] === 'df -h' && h[1] === 'cd /srv', JSON.stringify(h.slice(0, 2)));
    check('连续重复只留一次', h.filter((x) => x === 'df -h').length === 1, JSON.stringify(h));
    check('#时间戳 行不进历史', !h.some((x) => x.startsWith('#')));

    const miss = await api('GET', `/api/shell/history?sessionId=${sid}&limit=5`);
    check('limit 生效', (miss.json?.history || []).length <= 5);
  }

  /* ── 路径补全 ── */
  {
    const r = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat re')}`);
    const items = r.json?.items || [];
    check('路径补全命中家目录里的文件', items.some((i) => i.text === 'readme.md'), JSON.stringify(items.map((i) => i.text)));
    check('补全结果是路径类型', r.json?.kind === 'path');
    check('返回 token 供前端替换', r.json?.token === 're', r.json?.token);

    const dir = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cd /tm')}`);
    check('绝对路径补全', (dir.json?.items || []).some((i) => i.text === '/tmp/' && i.isDir === true),
      JSON.stringify((dir.json?.items || []).map((i) => i.text)));

    const none = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cd /nope/xx')}`);
    check('目录不存在时 200 + 空候选（不报错）', none.status === 200 && (none.json?.items || []).length === 0);
  }

  /* ── 命令名补全 ── */
  {
    const r = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('system')}`);
    const items = r.json?.items || [];
    check('行首补命令名', r.json?.kind === 'command' && items.some((i) => i.text === 'systemctl'),
      JSON.stringify(items.map((i) => i.text)));
    const after = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('sudo system')}`);
    check('sudo 之后仍补命令名', (after.json?.items || []).some((i) => i.text === 'systemctl'));
    // P2-G 之后这里不再是路径：`git comm` 补的是子命令 commit
    const arg = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('git comm')}`);
    check('参数位补子命令（git comm → commit）',
      arg.json?.kind === 'subcommand' && (arg.json?.items || []).some((i) => i.text === 'commit'),
      JSON.stringify({ kind: arg.json?.kind, items: (arg.json?.items || []).map((i) => i.text) }));
    const argPath = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat ')}`);
    check('参数位对表外命令仍按路径处理（cat ）', argPath.json?.kind === 'path', argPath.json?.kind);
  }

  /* ── P0：空 token 分流 / 光标位置 / 命令表按会话隔离 ── */
  {
    const sudoEmpty = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('sudo ')}`);
    check('sudo 后空 token 补命令而非列目录',
      sudoEmpty.json?.kind === 'command' && (sudoEmpty.json?.items || []).length > 0
        && (sudoEmpty.json?.items || []).every((i) => i.isDir === false),
      `${sudoEmpty.json?.kind} / ${(sudoEmpty.json?.items || []).length} 项`);
    const lineStart = await api('GET', `/api/shell/complete?sessionId=${sid}&line=`);
    check('行首空输入补命令', lineStart.json?.kind === 'command', lineStart.json?.kind);
    const catEmpty = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat ')}`);
    check('参数位空 token 仍按路径补全', catEmpty.json?.kind === 'path', catEmpty.json?.kind);

    const mid = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat re -m x')}&cursor=6`);
    check('光标在行中：返回 start/end 替换区间',
      mid.json?.token === 're' && mid.json?.start === 4 && mid.json?.end === 6,
      JSON.stringify({ t: mid.json?.token, s: mid.json?.start, e: mid.json?.end }));
    const midWord = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat readme -m x')}&cursor=7`);
    check('光标在词中间：end 延伸到词尾',
      midWord.json?.token === 'rea' && midWord.json?.start === 4 && midWord.json?.end === 10,
      JSON.stringify({ t: midWord.json?.token, s: midWord.json?.start, e: midWord.json?.end }));
    const bad = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat re')}&cursor=999`);
    check('cursor 越界退化为行尾', bad.json?.token === 're' && bad.json?.start === 4);

    const b = await openSession('alice', { port: SSH_PORT_B, name: 'cmd-test-b' });
    const aOnly = await api('GET', `/api/shell/complete?sessionId=${sid}&line=onlyon`);
    check('A 主机没有 B 独有的命令', !(aOnly.json?.items || []).some((i) => i.text === 'onlyonb'));
    const bOnly = await api('GET', `/api/shell/complete?sessionId=${b.sessionId}&line=onlyon`);
    check('B 主机能补出自己的命令', (bOnly.json?.items || []).some((i) => i.text === 'onlyonb'),
      JSON.stringify((bOnly.json?.items || []).map((i) => i.text)));
    const aAgain = await api('GET', `/api/shell/complete?sessionId=${sid}&line=onlyon`);
    check('切回 A 不会串用 B 的命令表', !(aAgain.json?.items || []).some((i) => i.text === 'onlyonb'));
    b.c.close();
  }

  /* ── P1：大目录全量补齐 / cwd 跟随 / truncated 透传 ── */
  {
    const bigCmd = await api('GET', `/api/shell/complete?sessionId=${sid}&line=zzcmd-11`);
    check('P1-B：/usr/bin 第二页的命令也能补出来',
      (bigCmd.json?.items || []).some((i) => i.text === 'zzcmd-1199'),
      `${(bigCmd.json?.items || []).length} 项`);
    const bigPath = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat /big/zzfile-11')}`);
    check('P1-B：>1000 条目录的路径补全不丢后半段',
      (bigPath.json?.items || []).some((i) => i.text === '/big/zzfile-1199'),
      `${(bigPath.json?.items || []).length} 项`);
    const tooMany = await api('GET', `/api/shell/complete?sessionId=${sid}&line=q-`);
    check('P1-B：候选超上限时回传 truncated', tooMany.json?.truncated === true,
      `${(tooMany.json?.items || []).length} 项`);
    check('P1-B：单次候选响应封顶 300', (tooMany.json?.items || []).length === 300);

    const plain = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat mes')}`);
    check('P1-D：不带 cwd 时相对路径仍按家目录（家目录无 mes 开头文件）',
      (plain.json?.items || []).length === 0 && plain.json?.dir === HOME, String(plain.json?.dir));
    const withCwd = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat mes')}&cwd=%2Ftmp`);
    check('P1-D：带 cwd=/tmp 时相对路径查 /tmp',
      (withCwd.json?.items || []).some((i) => i.text === 'message.txt')
        && withCwd.json?.cwd === '/tmp' && withCwd.json?.dir === '/tmp',
      JSON.stringify({ dir: withCwd.json?.dir, cwd: withCwd.json?.cwd, n: (withCwd.json?.items || []).length }));
    const norm = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat mes')}&cwd=${encodeURIComponent('/etc/../tmp')}`);
    check('P1-D：cwd 会做词法归一化（/etc/../tmp → /tmp）',
      norm.json?.cwd === '/tmp' && (norm.json?.items || []).some((i) => i.text === 'message.txt'));
    const bad = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat mes')}&cwd=${encodeURIComponent('../etc')}`);
    check('P1-D：非法 cwd 静默退回 home，不 500',
      bad.status === 200 && bad.json?.cwd === HOME && (bad.json?.items || []).length === 0,
      `status=${bad.status} cwd=${bad.json?.cwd}`);
    const tilde = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat ~/re')}&cwd=%2Ftmp`);
    check('P1-D：~ 始终展开成家目录，不受 cwd 影响',
      (tilde.json?.items || []).some((i) => i.text === '~/readme.md') && tilde.json?.dir === HOME);
    const abs = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat /etc/pas')}&cwd=%2Ftmp`);
    check('P1-D：绝对路径不受 cwd 影响',
      (abs.json?.items || []).some((i) => i.text === '/etc/passwd') && abs.json?.dir === '/etc');
    const cmdWithCwd = await api('GET', `/api/shell/complete?sessionId=${sid}&line=system&cwd=%2Ftmp`);
    check('P1-D：cwd 不影响命令位补全', cmdWithCwd.json?.kind === 'command'
      && (cmdWithCwd.json?.items || []).some((i) => i.text === 'systemctl'));
  }

  /* ── 向会话写输入 ── */
  {
    const r = await api('POST', `/api/sessions/${sid}/input`, { body: { data: 'echo hi\r', source: 'test' } });
    check('写输入接口 200', r.status === 200 && r.json?.bytes === 8, JSON.stringify(r.json));
    const out = await alice.c.waitFor((f) => f.t === 'output' && String(f.d.data).includes('echo hi'), 5000)
      .catch(() => null);
    check('字节确实写进了 PTY（fake shell 回显）', !!out, out ? JSON.stringify(out.d.data).slice(0, 40) : '(无回显)');

    const empty = await api('POST', `/api/sessions/${sid}/input`, { body: { data: '' } });
    check('空 data → 400', empty.status === 400 && empty.json?.code === 'BAD_REQUEST');

    const huge = await api('POST', `/api/sessions/${sid}/input`, { body: { data: 'x'.repeat(70 * 1024) } });
    check('超过 64KB → 413', huge.status === 413, String(huge.status));

    const ghost = await api('POST', '/api/sessions/s_nope/input', { body: { data: 'ls\r' } });
    check('会话不存在 → 404', ghost.status === 404 && ghost.json?.code === 'SESSION_NOT_FOUND');
  }

  /* ── 越权 ── */
  {
    const bob = await openSession('bob');
    const r = await api('POST', `/api/sessions/${sid}/input`, { uid: 'bob', body: { data: 'id\r' } });
    check('别人的 sessionId 写不进去（对外 404）', r.status === 404, String(r.status));
    await sleep(300);
    const audit = await api('GET', '/api/audit?type=access&limit=5', { uid: 'bob' });
    const denied = (audit.json?.entries || [])[0];
    check('越权写输入在发起方审计里留痕', denied?.event === 'access_denied' && denied?.where === 'session_input',
      JSON.stringify(denied || {}).slice(0, 90));
    bob.c.close();
  }

  /* ── 审计：写输入有记录 ── */
  {
    const r = await api('GET', '/api/audit?type=session_input&limit=10');
    const e = (r.json?.entries || [])[0];
    check('session_input 被记入审计（带字节数与来源）',
      !!e && e.event === 'session_input' && e.bytes === 8 && e.source === 'test', JSON.stringify(e || {}).slice(0, 100));
  }

  /* ── P1-O：大小写不敏感 / 子串兜底 / 隐藏文件 / 公共前缀 ── */
  {
    const ci = await api('GET', `/api/shell/complete?sessionId=${sid}&line=SYSTEM`);
    check('P1-O：命令匹配大小写不敏感（SYSTEM → systemctl）',
      (ci.json?.items || []).some((i) => i.text === 'systemctl'),
      JSON.stringify((ci.json?.items || []).map((i) => i.text).slice(0, 5)));
    const sub = await api('GET', `/api/shell/complete?sessionId=${sid}&line=tem`);
    check('P1-O：子串兜底能补到中间匹配的命令（tem → systemctl）',
      (sub.json?.items || []).some((i) => i.text === 'systemctl') && sub.json?.items?.[0]?.text === 'systemctl',
      JSON.stringify((sub.json?.items || []).map((i) => i.text).slice(0, 5)));
    const oneChar = await api('GET', `/api/shell/complete?sessionId=${sid}&line=n`);
    check('P1-O：单字符不做子串（只留前缀命中，不把整张表倒出来）',
      (oneChar.json?.items || []).every((i) => i.text.toLowerCase().startsWith('n')),
      `${(oneChar.json?.items || []).length} 项`);

    const hidden = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat ')}&cwd=${encodeURIComponent(HOME)}`);
    check('P1-O：未显式输入 . 时不列隐藏文件',
      (hidden.json?.items || []).length > 0
        && !(hidden.json?.items || []).some((i) => i.name.startsWith('.')),
      JSON.stringify((hidden.json?.items || []).map((i) => i.text).slice(0, 6)));
    const dot = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat .')}&cwd=${encodeURIComponent(HOME)}`);
    check('P1-O：显式输入 . 才列隐藏文件（.bash_history）',
      (dot.json?.items || []).some((i) => i.name === '.bash_history'),
      JSON.stringify((dot.json?.items || []).map((i) => i.text).slice(0, 6)));

    const lcp = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat /big/zzfile-00')}`);
    check('P1-O：多候选回传最长公共前缀', /^\/big\/zzfile-00/.test(lcp.json?.common || ''),
      JSON.stringify({ common: lcp.json?.common, n: (lcp.json?.items || []).length }));
    const single = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cd /tm')}`);
    check('P1-O：单候选不回传公共前缀（交给前端直接落地）', single.json?.common === '' && single.json?.items?.length === 1,
      JSON.stringify({ common: single.json?.common, n: single.json?.items?.length }));
  }

  /* ── 快捷命令：默认示例 + 落盘 + 用户隔离 ── */
  {
    const first = await api('GET', '/api/quickcommands');
    check('首次访问给示例（seeded）', first.status === 200 && first.json?.seeded === true
      && (first.json?.commands || []).length > 0, String((first.json?.commands || []).length));

    const put = await api('PUT', '/api/quickcommands', {
      body: {
        groups: [{ id: 'g1', name: '运维' }],
        commands: [
          { id: 'c1', label: '重启', command: 'systemctl restart ${服务}', groupId: 'g1', hostIds: [] },
          { id: 'c2', label: '超长', command: 'x'.repeat(4100) },
        ],
      },
    });
    check('保存成功', put.status === 200);
    check('命令被规范化（超长截断到 4000）',
      put.json.commands.find((c) => c.id === 'c2')?.command.length === 4000);

    const back = await api('GET', '/api/quickcommands');
    check('再读是保存后的内容，不再带 seeded', back.json?.seeded === false
      && back.json.commands.length === 2 && back.json.commands[0].label === '重启');

    const bobView = await api('GET', '/api/quickcommands', { uid: 'bob' });
    check('bob 看不到 alice 的命令（按 uid 分文件）',
      bobView.json?.seeded === true && bobView.json.commands.every((c) => c.label !== '重启'));

    const st = fs.existsSync(path.join(DATA_DIR, 'users', 'alice', 'quickcommands.json'));
    check('落盘在 users/alice/quickcommands.json', st);
  }

  /* ── P1-F：历史 / 快捷命令进候选并按频次加权 ── */
  {
    const post = (body) => api('POST', '/api/shell/complete', { body: { sessionId: sid, ...body } });

    const weighted = await post({ line: 'g', history: ['git status', 'git log', 'git push', 'make test'] });
    check('P1-F：历史高频命令排到前缀候选最前（git 压过字母序更小的 gcc）',
      weighted.json?.items?.[0]?.text === 'git'
        && (weighted.json?.items || []).some((i) => i.text === 'gcc'),
      JSON.stringify((weighted.json?.items || []).map((i) => i.text).slice(0, 5)));

    const alias = await post({
      line: 'mydepl',
      history: ['mydeploy-web --prod', 'mydeploy-web --staging', 'ls -la'],
    });
    const ai = (alias.json?.items || []).find((i) => i.text === 'mydeploy-web');
    check('P1-F：只存在于历史里的命令名也能补（alias / 自建脚本）',
      !!ai && ai.source === 'history' && ai.hint === 'mydeploy-web --prod', JSON.stringify(ai || {}));

    const quick = await post({ line: 'syst' });
    const qi = (quick.json?.items || []).find((i) => i.text === 'systemctl');
    check('P1-F：快捷命令进候选并带「快捷」来源与名称',
      !!qi && qi.source === 'quick' && qi.hint === '重启', JSON.stringify(qi || {}));

    const plain = await post({ line: 'gcc' });
    check('P1-F：PATH 里的真命令不挂来源标签（只有别名型才挂）',
      (plain.json?.items || []).every((i) => !i.source), JSON.stringify(plain.json?.items || []));

    const viaGet = await api('GET', `/api/shell/complete?sessionId=${sid}&line=g`);
    check('P1-F：不带历史的 GET 仍可用（向后兼容）',
      viaGet.status === 200 && (viaGet.json?.items || []).some((i) => i.text === 'git'));
  }

  /* ── P2-G：真实 shell 环境（PATH / alias / 函数）+ 子命令 / 选项 ── */
  {
    const post = (body) => api('POST', '/api/shell/complete', { body: { sessionId: sid, ...body } });
    const env = await post({ line: 'qq' });
    const by = (t) => (env.json?.items || []).find((i) => i.text === t);
    check('P2-G：rc 里的 alias / 函数名进候选',
      by('qqalias')?.source === 'alias' && by('qqfn')?.source === 'function',
      JSON.stringify((env.json?.items || []).map((i) => i.text)));
    check('P2-G：rc 里的额外 PATH 目录被扫描（/opt/tools/qqcmd）', !!by('qqcmd'),
      JSON.stringify((env.json?.items || []).map((i) => i.text)));
    check('P2-G：alias 候选带定义原文', by('qqalias')?.hint === 'alias qqalias=echo hi',
      String(by('qqalias')?.hint));
    check('P2-G：环境摘要随响应回传（只数量）',
      (env.json?.env?.files || 0) >= 1 && (env.json?.env?.aliases || 0) >= 1
        && (env.json?.env?.paths || 0) >= 1,
      JSON.stringify(env.json?.env));

    const sub = await post({ line: 'systemctl rest' });
    check('P2-G：参数位补子命令（systemctl rest → restart）',
      sub.json?.kind === 'subcommand' && (sub.json?.items || []).some((i) => i.text === 'restart'),
      JSON.stringify({ k: sub.json?.kind, i: (sub.json?.items || []).map((x) => x.text) }));
    const opt = await post({ line: 'git --ver' });
    check('P2-G：选项位补选项（git --ver → --version）',
      opt.json?.kind === 'option' && (opt.json?.items || []).some((i) => i.text === '--version'),
      JSON.stringify((opt.json?.items || []).map((i) => i.text)));
    const sudoSub = await post({ line: 'sudo systemctl rest' });
    check('P2-G：sudo 之后仍按第一个参数位补子命令',
      sudoSub.json?.kind === 'subcommand' && (sudoSub.json?.items || []).some((i) => i.text === 'restart'),
      JSON.stringify({ k: sudoSub.json?.kind, i: (sudoSub.json?.items || []).map((x) => x.text) }));

    /* ── P2-J：补全请求审计 ── */
    const auditRes = await api('GET', '/api/audit?type=shell_complete&limit=50');
    const rec = (auditRes.json?.entries || [])[0];
    check('P2-J：补全请求写入审计（shell_complete）', !!rec && rec.event === 'shell_complete',
      JSON.stringify(rec || {}).slice(0, 140));
    check('P2-J：审计只记目录/候选数，不记敲的内容',
      !!rec && !!rec.kind && !('line' in rec) && !('token' in rec),
      JSON.stringify(rec || {}).slice(0, 140));
  }

  /* ── #8：输入即预览（只读缓存，不为一次按键打 SFTP） ── */
  {
    const post = (body) => api('POST', '/api/shell/complete', { body: { sessionId: sid, ...body } });

    const cold = await post({ line: 'cat /opt/tools/qqc', auto: true });
    check('#8：预览未命中目录缓存时直接跳过',
      cold.json?.auto === true && cold.json?.skipped === 'no-cache' && (cold.json?.items || []).length === 0,
      JSON.stringify({ s: cold.json?.skipped, n: cold.json?.items?.length, a: cold.json?.auto }));

    const tab = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('cat /opt/tools/qqc')}`);
    check('#8：显式 Tab 照常列目录（并建立缓存）',
      (tab.json?.items || []).some((i) => i.text === '/opt/tools/qqcmd'));

    const warm = await post({ line: 'cat /opt/tools/qqc', auto: true });
    check('#8：同目录再预览命中缓存并给出完整预览',
      !warm.json?.skipped && warm.json?.preview === '/opt/tools/qqcmd',
      JSON.stringify({ p: warm.json?.preview, s: warm.json?.skipped }));

    const pre = await post({ line: 'cat /opt/tools/qq', auto: true });
    check('#8：预览目标是"Tab 一次能落到哪儿"（/opt/tools/qq → qqcmd）',
      pre.json?.preview === '/opt/tools/qqcmd', String(pre.json?.preview));

    // 缓存只服务预览：显式 Tab 必须实时，否则"刚建的文件补不出来"
    fsdb.write('/opt/tools/qqfresh', '');
    const freshTab = await api('GET', `/api/shell/complete?sessionId=${sid}&line=${encodeURIComponent('ls /opt/tools/qqf')}`);
    check('#8：显式 Tab 实时反映新建的文件（不吃缓存）',
      (freshTab.json?.items || []).some((i) => i.name === 'qqfresh'),
      JSON.stringify((freshTab.json?.items || []).map((i) => i.name)));

    const cmd = await post({ line: 'syste', auto: true });
    check('#8：命令位预览可用（syste → systemctl）', cmd.json?.preview === 'systemctl', String(cmd.json?.preview));

    // 自动预览是"每敲几个字符一次"的高频动作，写进审计会把真正的 Tab 淹掉
    const count = async () => (await api('GET', '/api/audit?type=shell_complete&limit=200')).json?.entries?.length || 0;
    const before = await count();
    await post({ line: 'cat /opt/tools/qqc', auto: true });
    await post({ line: 'syste', auto: true });
    check('#8：自动预览不写补全审计', (await count()) === before, `${before} 条`);
  }

  /* ── #18：快捷命令按主机进候选 ── */
  {
    const put = await api('PUT', '/api/quickcommands', {
      body: {
        commands: [
          { id: 'c_any', label: '通用', command: 'qqanybin --all' },
          { id: 'c_here', label: '本机', command: 'qqherebin', hostIds: [alice.hostId] },
          { id: 'c_other', label: '别处', command: 'qqotherbin', hostIds: ['h_somewhere_else'] },
        ],
      },
    });
    check('#18：快捷命令保存成功', put.status === 200 && put.json?.commands?.length === 3);

    const r = await api('POST', '/api/shell/complete', { body: { sessionId: sid, line: 'qq' } });
    const texts = (r.json?.items || []).map((i) => i.text);
    check('#18：通用与本机专属的快捷命令进候选',
      texts.includes('qqanybin') && texts.includes('qqherebin'), JSON.stringify(texts));
    check('#18：别的机器专属的快捷命令不进这台机器的候选',
      !texts.includes('qqotherbin'), JSON.stringify(texts));
  }

  alice.c.close();
} catch (e) {
  console.error('测试异常：', e);
  console.log('\n--- app log ---\n' + app.log.slice(-1500));
  process.exitCode = 1;
} finally {
  app.kill();
  sshServer.close();
  sshServerB.close();
  await sleep(200);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* 已删 */ }
}

console.log('');
const failed = results.filter((x) => !x.ok).length;
console.log(`结果：${failed ? `${failed} 项失败` : '全部通过'} / 共 ${results.length} 项`);
if (failed) process.exitCode = 1;
