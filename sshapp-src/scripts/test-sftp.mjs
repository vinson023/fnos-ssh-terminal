// SFTP 后端测试。
//
// 分两层：
//   ① 纯函数：路径规范化、排序、分页、权限解析——错一个用户就会看到乱序或越界；
//   ② 端到端：用 ssh2 的 Server 实现一个内存文件系统，真的跑 SFTP 协议。
//      这一层才有意义——纯函数全绿但线上 `client.sftp()` 打不开的情况太常见了。
//
// 覆盖：home / list（排序、形状、分页）/ stat / mkdir（含 parents）/ rename
//      （含覆盖与自嵌套）/ chmod / remove（递归、非空、符号链接）/ 错误映射。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ssh2 from 'ssh2';
import iconv from 'iconv-lite';
import { WebSocket } from 'ws';

import { HOME, makeFs, startFakeSsh, startFakeSshNoSftp } from './fake-sftp.mjs';

import {
  normalizeRemotePath, parseMode, compareEntries, paginate, describeAttrs, modeText, mapSftpError,
} from '../backend/lib/sftp.js';


const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18126;
const SSH_PORT = 18331;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-sftp-${Date.now()}`);
// 「下载到 NAS」的落点：测试里换成临时目录，顺带把允许根也换掉
const SAVE_ROOT = path.join(DATA_DIR, 'appshare');
const SAVE_DIR = path.join(SAVE_ROOT, 'sshapp');

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ═══════════════ 第一部分：纯函数 ═══════════════ */

console.log('\n路径规范化');
{
  const ok = (input, want) => {
    let got;
    try { got = normalizeRemotePath(input); } catch (e) { got = `ERR:${e.code}`; }
    check(`${JSON.stringify(input)} → ${want}`, got === want, got === want ? '' : `实际 ${got}`);
  };
  const bad = (input, why) => {
    let code = null;
    try { normalizeRemotePath(input); } catch (e) { code = e.code; }
    check(`拒绝 ${JSON.stringify(input)}（${why}）`, code === 'SFTP_PATH_INVALID', code ? '' : '未拒绝');
  };

  ok(undefined, '.');
  ok('', '.');
  ok('/', '/');
  ok('/a/b', '/a/b');
  ok('/a//b/', '/a/b');
  ok('/a/./b', '/a/b');
  ok('/a/../b', '/b');
  ok('/a/b/../../c', '/c');
  ok('/中文 目录/文件.txt', '/中文 目录/文件.txt');

  bad('../../etc/passwd', '相对路径');
  bad('/..', '越过根目录');
  bad('/a/../../b', '越过根目录');
  bad('~/.ssh', '不支持 ~');
  bad('/a\u0000b', 'NUL 字符');
  bad('/a\nb', '换行');
  bad(`/${'x'.repeat(5000)}`, '超长');
  bad(12345, '非字符串');
}
{
  check('modeText(644,file)', modeText(0o100644, 'file') === '-rw-r--r--', modeText(0o100644, 'file'));
  check('modeText(755,dir)', modeText(0o040755, 'dir') === 'drwxr-xr-x', modeText(0o040755, 'dir'));
  const d = describeAttrs({ mode: 0o040750, size: 4096, mtime: 1700000000, uid: 0, gid: 0 });
  check('describeAttrs 识别目录', d.type === 'dir' && d.mode === '750' && d.modeText === 'drwxr-x---', JSON.stringify(d));
  check('describeAttrs mtime 转 ISO', d.mtime === new Date(1700000000 * 1000).toISOString(), d.mtime);
}
{
  const e = (name, type) => ({ name, type });
  const list = [e('file10', 'file'), e('file2', 'file'), e('zdir', 'dir'), e('adir', 'dir')].sort(compareEntries);
  check('目录排在文件前', list[0].type === 'dir' && list[1].type === 'dir', list.map((x) => x.name).join(','));
  check('目录名升序', list[0].name === 'adir' && list[1].name === 'zdir');
  check('文件名按数字大小排序（file2 < file10）', list[2].name === 'file2' && list[3].name === 'file10');
}
{
  const items = Array.from({ length: 5 }, (_, i) => ({ name: `f${i}` }));
  const p1 = paginate(items, { limit: 2 });
  check('第一页 2 条 + 游标', p1.entries.length === 2 && p1.total === 5 && !!p1.nextCursor, JSON.stringify(p1.nextCursor));
  const p2 = paginate(items, { limit: 2, cursor: p1.nextCursor });
  check('第二页接着来', p2.entries[0].name === 'f2', p2.entries.map((x) => x.name).join(','));
  const p3 = paginate(items, { limit: 2, cursor: p2.nextCursor });
  check('最后一页无游标', p3.entries.length === 1 && p3.nextCursor === null);
  let bad = null;
  try { paginate(items, { cursor: 'bogus!!' }); } catch (e) { bad = e.code; }
  check('非法游标报错而不是静默从头开始', bad === 'SFTP_BAD_CURSOR', String(bad));
  check('limit 上限收敛', paginate(items, { limit: 999999 }).entries.length === 5);
}
{
  check("parseMode('644')", parseMode('644') === 0o644);
  check("parseMode('0755')", parseMode('0755') === 0o755);
  check('parseMode(420)', parseMode(420) === 0o644);
  for (const bad of ['abc', '999', '', '12345', -1, 0o10000]) {
    let code = null;
    try { parseMode(bad); } catch (e) { code = e.code; }
    check(`parseMode(${JSON.stringify(bad)}) 拒绝`, code === 'SFTP_PATH_INVALID', String(code));
  }
}
{
  const e = mapSftpError(Object.assign(new Error('No such file'), { code: 2 }), 'stat', '/x');
  check('status 2 → SFTP_NOT_FOUND', e.code === 'SFTP_NOT_FOUND', e.message);
  check('保留远端原始消息', e.extra.detail === 'No such file', JSON.stringify(e.extra));
}

/* ═══════════════ 第二部分：内存 SFTP 服务端（见 fake-sftp.mjs） ═══════════════ */

/* ═══════════════ 应用与 WS ═══════════════ */

function startApp() {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: {
      ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR, ALLOW_ANON: '1',
      // 故意设小，让「超限拒绝」这条分支真的跑到
      SFTP_MAX_UPLOAD_BYTES: '4096',
      SFTP_MAX_DOWNLOAD_BYTES: '4096',
      // 编辑器上限也设小，免得测试为了造 2MB 文件跑一遍大内存拷贝
      EDITOR_MAX_BYTES: '65536',
      SSHAPP_SAVE_ROOT: SAVE_ROOT,
      SSHAPP_SAVE_DIR: SAVE_DIR,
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
    setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); reject(new Error(`等待超时：${label}`)); }, ms);
  });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ t: 'auth', d: {} }));
  await waitFor((f) => f.t === 'ready', 4000, 'auth');
  ws.send(JSON.stringify({ t: 'open', d: { hostId, cols: 100, rows: 30, trust: true } }));
  const ready = await waitFor((f) => f.t === 'ready' && f.d.sessionId, 6000, 'session');
  return { ws, sessionId: ready.d.sessionId };
}

/* ═══════════════ 主流程 ═══════════════ */

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const fsdb = makeFs();
  const { server: ssh, stats } = await startFakeSsh(fsdb, { port: SSH_PORT });
  const sshNoSftp = await startFakeSshNoSftp({ port: SSH_PORT + 1 });
  const app = startApp();
  await waitHealthy();
  console.log(`\nSFTP 端到端  app=${APP_PORT} ssh=${SSH_PORT}\n`);

  const created = await api('POST', '/api/hosts', {
    name: 'fake', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'any', noRememberPassword: true,
  });
  const hostId = created.json?.host?.id;
  check('主机创建成功', !!hostId, created.text.slice(0, 80));

  const { ws: view, sessionId } = await openSession(hostId);
  check('SSH 会话已打开', !!sessionId, sessionId);

  const q = (extra) => `?sessionId=${encodeURIComponent(sessionId)}${extra ? `&${extra}` : ''}`;

  /* ── home ── */
  {
    const r = await api('GET', `/api/sftp/home${q()}`);
    check('home = 登录用户主目录', r.json?.home === HOME, JSON.stringify(r.json));
  }

  /* ── list ── */
  {
    const r = await api('GET', `/api/sftp/list${q('path=%2F')}`);
    const names = (r.json?.entries || []).map((e) => e.name);
    check('根目录可列出', r.status === 200 && names.length >= 4, names.join(','));
    check('过滤 . 与 ..', !names.includes('.') && !names.includes('..'), names.join(','));
    check('目录在前、文件在后', (() => {
      const firstFile = (r.json.entries || []).findIndex((e) => e.type !== 'dir');
      return firstFile < 0 || (r.json.entries || []).slice(0, firstFile).every((e) => e.type === 'dir');
    })());
    const entry = (r.json.entries || []).find((e) => e.name === 'etc');
    check('条目形状完整', entry && entry.type === 'dir' && entry.path === '/etc'
      && typeof entry.mode === 'string' && typeof entry.modeText === 'string' && !!entry.mtime,
      JSON.stringify(entry));
  }
  {
    const r = await api('GET', `/api/sftp/list${q('path=%2Fhome%2Froot')}`);
    const f = (r.json?.entries || []).find((e) => e.name === 'readme.md');
    check('文件条目带大小与权限', f && f.type === 'file' && f.size === 8 && f.mode === '644' && f.modeText === '-rw-r--r--',
      JSON.stringify(f));
  }
  {
    const r = await api('GET', `/api/sftp/list${q()}`); // 不传 path → 主目录
    check('省略 path 落在主目录', r.json?.path === HOME, JSON.stringify(r.json?.path));
  }
  {
    const r = await api('GET', `/api/sftp/list${q('path=%2Fmany&limit=2')}`);
    const ids = (r.json?.entries || []).map((e) => e.name);
    check('分页首页 2 条', ids.length === 2 && r.json.total === 5, `${ids.join(',')} total=${r.json?.total}`);
    const r2 = await api('GET', `/api/sftp/list${q(`path=%2Fmany&limit=2&cursor=${encodeURIComponent(r.json.nextCursor)}`)}`);
    check('分页次页不重复', !(r2.json?.entries || []).some((e) => ids.includes(e.name)),
      (r2.json?.entries || []).map((e) => e.name).join(','));
    const r3 = await api('GET', `/api/sftp/list${q('path=%2Fmany&limit=2&cursor=xxx')}`);
    check('非法游标 400', r3.status === 400 && r3.json?.code === 'SFTP_BAD_CURSOR', r3.text.slice(0, 80));
  }
  {
    const r = await api('GET', `/api/sftp/list${q('path=%2Fnope')}`);
    check('目录不存在 → 404 SFTP_NOT_FOUND', r.status === 404 && r.json?.code === 'SFTP_NOT_FOUND', r.text.slice(0, 80));
  }
  {
    const r = await api('GET', `/api/sftp/list${q('path=..%2F..%2Fetc')}`);
    check('相对穿越 → 400 SFTP_PATH_INVALID', r.status === 400 && r.json?.code === 'SFTP_PATH_INVALID', r.text.slice(0, 80));
    const r2 = await api('GET', `/api/sftp/list${q('path=%2F..%2F..%2Fetc')}`);
    check('绝对越界 → 400', r2.status === 400, r2.text.slice(0, 80));
  }
  {
    const r = await api('GET', `/api/sftp/list${q('path=%2Fsecret')}`);
    check('无权限目录 → 403', r.status === 403 && r.json?.code === 'SFTP_PERMISSION_DENIED', r.text.slice(0, 80));
  }

  /* ── 符号链接：显示要跟随，删除绝不能跟随 ── */
  {
    const r = await api('GET', `/api/sftp/list${q('path=%2Ftmp')}`);
    const link = (r.json?.entries || []).find((e) => e.name === 'link-to-tree');
    check('指向目录的链接按目录显示并可点击', link?.type === 'dir' && link?.linkTarget === '/tmp/tree', JSON.stringify(link));
    const broken = (r.json?.entries || []).find((e) => e.name === 'broken-link');
    check('断链被标出来而不是静默消失', broken?.broken === true, JSON.stringify(broken));
  }
  {
    const b = await api('GET', `/api/sftp/stat${q('path=%2Ftmp%2Fbroken-link')}`);
    check('stat 断链退回 lstat 并标 broken', b.status === 200 && b.json?.entry?.broken === true, b.text.slice(0, 120));
  }
  {
    const r = await api('POST', '/api/sftp/remove', { sessionId, path: '/tmp/link-to-tree' });
    check('删除符号链接本身', r.status === 200, r.text.slice(0, 80));
    const target = await api('GET', `/api/sftp/list${q('path=%2Ftmp%2Ftree')}`);
    check('删链接没有连带删掉目标目录（rm -rf 的经典事故）', target.status === 200, `list=${target.status}`);
    const gone = await api('GET', `/api/sftp/stat${q('path=%2Ftmp%2Flink-to-tree')}`);
    check('链接本身已消失', gone.status === 404);
  }
  /* ── stat ── */
  {
    const r = await api('GET', `/api/sftp/stat${q('path=%2Fetc%2Fpasswd')}`);
    const e = r.json?.entry;
    check('stat 返回文件元数据', e && e.type === 'file' && e.size > 0 && e.name === 'passwd', JSON.stringify(e));
    check('stat 带 ISO 时间', e && /^\d{4}-\d{2}-\d{2}T/.test(e.mtime || ''), e?.mtime);
    const r2 = await api('GET', `/api/sftp/stat${q('path=%2Fnope.txt')}`);
    check('stat 不存在 → 404', r2.status === 404 && r2.json?.code === 'SFTP_NOT_FOUND', r2.text.slice(0, 60));
  }

  /* ── mkdir ── */
  {
    const r = await api('POST', '/api/sftp/mkdir', { sessionId, path: '/tmp/newdir' });
    check('mkdir 成功', r.status === 200 && r.json?.ok === true, r.text.slice(0, 80));
    const l = await api('GET', `/api/sftp/list${q('path=%2Ftmp')}`);
    const e = (l.json?.entries || []).find((x) => x.name === 'newdir');
    check('mkdir 后出现在列表里', e?.type === 'dir', JSON.stringify(e?.name));
    const again = await api('POST', '/api/sftp/mkdir', { sessionId, path: '/tmp/newdir' });
    check('重复 mkdir → 409 SFTP_EXISTS', again.status === 409 && again.json?.code === 'SFTP_EXISTS', again.text.slice(0, 80));
  }
  {
    const r = await api('POST', '/api/sftp/mkdir', { sessionId, path: '/tmp/a/b/c', parents: true });
    check('mkdir -p 逐级创建', r.status === 200 && (r.json?.created || []).length === 3, JSON.stringify(r.json?.created));
    const l = await api('GET', `/api/sftp/list${q('path=%2Ftmp%2Fa%2Fb')}`);
    check('中间层目录真实存在', (l.json?.entries || []).some((e) => e.name === 'c'), l.text.slice(0, 100));
  }
  {
    const r = await api('POST', '/api/sftp/mkdir', { sessionId, path: '/etc/passwd/x', parents: true });
    check('父路径是文件 → 409', r.status === 409 && r.json?.code === 'SFTP_EXISTS', r.text.slice(0, 100));
  }
  {
    const r = await api('POST', '/api/sftp/mkdir', { sessionId, path: '../../evil' });
    check('mkdir 路径穿越 → 400', r.status === 400 && r.json?.code === 'SFTP_PATH_INVALID', r.text.slice(0, 80));
  }

  /* ── rename ── */
  {
    const r = await api('POST', '/api/sftp/rename', { sessionId, from: '/tmp/a.txt', to: '/tmp/b.txt' });
    check('rename 成功', r.status === 200, r.text.slice(0, 80));
    const oldOne = await api('GET', `/api/sftp/stat${q('path=%2Ftmp%2Fa.txt')}`);
    const newOne = await api('GET', `/api/sftp/stat${q('path=%2Ftmp%2Fb.txt')}`);
    check('旧路径消失、新路径存在', oldOne.status === 404 && newOne.status === 200, `${oldOne.status}/${newOne.status}`);

    const clash = await api('POST', '/api/sftp/rename', { sessionId, from: '/tmp/b.txt', to: '/tmp/keep.txt' });
    check('目标已存在 → 409（不静默覆盖）', clash.status === 409 && clash.json?.code === 'SFTP_EXISTS', clash.text.slice(0, 80));
    const still = await api('GET', `/api/sftp/stat${q('path=%2Ftmp%2Fkeep.txt')}`);
    check('拒绝后目标文件未被破坏', still.status === 200);

    const over = await api('POST', '/api/sftp/rename', { sessionId, from: '/tmp/b.txt', to: '/tmp/keep.txt', overwrite: true });
    check('显式 overwrite 才覆盖', over.status === 200, over.text.slice(0, 80));

    const nested = await api('POST', '/api/sftp/rename', { sessionId, from: '/tmp/tree', to: '/tmp/tree/sub/inner' });
    check('目录不能移动到自己的子目录 → 400', nested.status === 400, nested.text.slice(0, 90));

    const ghost = await api('POST', '/api/sftp/rename', { sessionId, from: '/tmp/ghost', to: '/tmp/ghost2' });
    check('源不存在 → 404', ghost.status === 404 && ghost.json?.code === 'SFTP_NOT_FOUND', ghost.text.slice(0, 80));
  }

  /* ── chmod ── */
  {
    const r = await api('POST', '/api/sftp/chmod', { sessionId, path: '/tmp/keep.txt', mode: '640' });
    check('chmod 成功', r.status === 200 && r.json?.mode === '640', r.text.slice(0, 80));
    const s = await api('GET', `/api/sftp/stat${q('path=%2Ftmp%2Fkeep.txt')}`);
    check('权限真的改了', s.json?.entry?.mode === '640' && s.json?.entry?.modeText === '-rw-r-----',
      `${s.json?.entry?.mode} ${s.json?.entry?.modeText}`);
    const bad = await api('POST', '/api/sftp/chmod', { sessionId, path: '/tmp/keep.txt', mode: '999' });
    check('非法权限 → 400', bad.status === 400 && bad.json?.code === 'SFTP_PATH_INVALID', bad.text.slice(0, 80));
  }

  /* ── remove ── */
  {
    const r = await api('POST', '/api/sftp/remove', { sessionId, path: '/tmp/keep.txt' });
    check('删除文件成功', r.status === 200, r.text.slice(0, 80));
    const s = await api('GET', `/api/sftp/stat${q('path=%2Ftmp%2Fkeep.txt')}`);
    check('文件确实没了', s.status === 404);
  }
  {
    const r = await api('POST', '/api/sftp/remove', { sessionId, path: '/tmp/tree' });
    check('非空目录（未递归）→ 409 且说明原因', r.status === 409 && /非空/.test(r.json?.message || ''), r.text.slice(0, 100));
    const still = await api('GET', `/api/sftp/list${q('path=%2Ftmp%2Ftree')}`);
    check('非空目录未被误删', still.status === 200);
  }
  {
    const r = await api('POST', '/api/sftp/remove', { sessionId, path: '/tmp/tree', recursive: true });
    check('递归删除成功', r.status === 200 && r.json?.removed >= 3, JSON.stringify(r.json));
    const s = await api('GET', `/api/sftp/stat${q('path=%2Ftmp%2Ftree')}`);
    check('递归后目录消失', s.status === 404);
  }
  {
    const r = await api('POST', '/api/sftp/remove', { sessionId, path: '/' });
    check('拒绝删除根目录', r.status === 400 && r.json?.code === 'SFTP_PATH_INVALID', r.text.slice(0, 80));
  }

  /* ── 文本编辑（M4-05）：读 / 写 / 冲突 / 编码 / 原子写 ── */
  {
    fsdb.write('/tmp/edit.md', '# 标题\nline2\n', 0o100640);
    const r = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fedit.md')}`);
    check('读取文本：内容、编码、换行、哈希都对', r.status === 200
      && r.json?.text === '# 标题\nline2\n'
      && r.json?.encoding === 'utf8'
      && r.json?.eol === 'lf'
      && /^[0-9a-f]{64}$/.test(r.json?.hash || ''), JSON.stringify(r.json)?.slice(0, 160));
    check('行数统计（末尾换行算一个空行，和编辑器行号一致）', r.json?.lines === 3, String(r.json?.lines));
    check('权限原样带回（保存时要用）', r.json?.mode === '640', r.json?.mode);
    const base = r.json?.hash;

    const w = await api('POST', '/api/sftp/write-text', {
      sessionId, path: '/tmp/edit.md', text: '# 标题\nline2 改\nline3\n', encoding: 'utf8', eol: 'lf', baseHash: base,
    });
    check('保存成功并回报新 hash', w.status === 200 && w.json?.hash && w.json.hash !== base, w.text.slice(0, 120));

    const back = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fedit.md')}`);
    check('保存后读回内容一致', back.json?.text === '# 标题\nline2 改\nline3\n', JSON.stringify(back.json?.text));
    check('保存不改变文件权限（640 还是 640）', back.json?.mode === '640', back.json?.mode);

    const dir = await api('GET', `/api/sftp/list${q('path=%2Ftmp')}`);
    check('原子写不留临时文件', !(dir.json?.entries || []).some((e) => /\.sshapp-.*\.tmp$/.test(e.name)),
      (dir.json?.entries || []).map((e) => e.name).join(','));

    const stale = await api('POST', '/api/sftp/write-text', {
      sessionId, path: '/tmp/edit.md', text: '偷偷覆盖\n', encoding: 'utf8', baseHash: base,
    });
    check('用过期的 hash 保存 → 409 SFTP_CONFLICT', stale.status === 409 && stale.json?.code === 'SFTP_CONFLICT', stale.text.slice(0, 140));
    const untouched = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fedit.md')}`);
    check('冲突时远端一个字节没动', untouched.json?.text === '# 标题\nline2 改\nline3\n');

    const noHash = await api('POST', '/api/sftp/write-text', {
      sessionId, path: '/tmp/edit.md', text: '无版本号\n', encoding: 'utf8',
    });
    check('不带 baseHash 又不 force → 400（不做无条件覆盖）', noHash.status === 400, noHash.text.slice(0, 120));

    const forced = await api('POST', '/api/sftp/write-text', {
      sessionId, path: '/tmp/edit.md', text: '强制覆盖\n', encoding: 'utf8', baseHash: base, force: true,
    });
    check('显式 force 才允许覆盖', forced.status === 200, forced.text.slice(0, 120));
  }

  /* ── 新建文件（M4-05 续）：create-text ── */
  {
    const r = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp', name: 'new.conf', text: 'server_name x;\n', encoding: 'utf8', eol: 'lf',
    });
    check('新建文件成功并回报 created', r.status === 200 && r.json?.created === true && r.json?.path === '/tmp/new.conf',
      r.text.slice(0, 140));
    check('新建文件的 size/hash 与内容一致', r.json?.size === 15 && /^[0-9a-f]{64}$/.test(r.json?.hash || ''),
      `${r.json?.size} ${r.json?.hash?.slice(0, 8)}`);

    const st = await api('GET', `/api/sftp/stat${q('&path=%2Ftmp%2Fnew.conf')}`);
    check('新建文件权限是 644（不被 umask 削掉）', st.json?.entry?.mode === '644', st.json?.entry?.mode);
    const rd = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fnew.conf')}`);
    check('新建后读回内容一致', rd.json?.text === 'server_name x;\n', JSON.stringify(rd.json?.text));

    const dup = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp', name: 'new.conf', text: '覆盖？\n', encoding: 'utf8',
    });
    check('同名文件 → 409 SFTP_EXISTS，不静默覆盖', dup.status === 409 && dup.json?.code === 'SFTP_EXISTS',
      dup.text.slice(0, 140));
    const after = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fnew.conf')}`);
    check('撞名被拒时原文件一个字节没动', after.json?.text === 'server_name x;\n', JSON.stringify(after.json?.text));

    // 覆盖时沿用原权限：先改成 600，再 force 建同名
    await api('POST', '/api/sftp/chmod', { sessionId, path: '/tmp/new.conf', mode: '600' });
    const forced = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp', name: 'new.conf', text: 'forced\n', encoding: 'utf8', force: true,
    });
    check('force=true 才覆盖，且回报 created=false', forced.status === 200 && forced.json?.created === false,
      forced.text.slice(0, 140));
    const st2 = await api('GET', `/api/sftp/stat${q('&path=%2Ftmp%2Fnew.conf')}`);
    check('覆盖时沿用原文件的 600 权限', st2.json?.entry?.mode === '600', st2.json?.entry?.mode);

    const empty = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp', name: 'empty.txt', text: '', encoding: 'utf8',
    });
    check('能建 0 字节的空文件', empty.status === 200 && empty.json?.size === 0, empty.text.slice(0, 120));
  }
  {
    const bad = [
      ['空文件名', ''],
      ['只有空格', '   '],
      ['带斜杠', 'a/b'],
      ['上级目录', '..'],
      ['当前目录', '.'],
      ['控制字符', 'a\u0001b'],
      ['超过 255 字节', 'x'.repeat(300)],
    ];
    for (const [label, name] of bad) {
      const r = await api('POST', '/api/sftp/create-text', { sessionId, dir: '/tmp', name, text: '', encoding: 'utf8' });
      check(`非法文件名被拒（${label}）`, r.status === 400 && r.json?.code === 'BAD_REQUEST',
        `${r.status} ${r.text.slice(0, 80)}`);
    }

    const noDir = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp/nope', name: 'a.txt', text: '', encoding: 'utf8',
    });
    check('目录不存在 → 404（不能假装成功）', noDir.status === 404, noDir.text.slice(0, 120));

    const notDir = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp/new.conf', name: 'a.txt', text: '', encoding: 'utf8',
    });
    check('dir 指向普通文件 → 400 SFTP_NOT_A_DIR', notDir.status === 400 && notDir.json?.code === 'SFTP_NOT_A_DIR',
      notDir.text.slice(0, 120));

    await api('POST', '/api/sftp/mkdir', { sessionId, path: '/tmp/adir' });
    const clashDir = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp', name: 'adir', text: '', encoding: 'utf8',
    });
    check('同名的是目录 → 409（不是 500）', clashDir.status === 409 && clashDir.json?.code === 'SFTP_EXISTS',
      clashDir.text.slice(0, 120));

    const tooBig = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp', name: 'huge.txt', text: 'x'.repeat(70000), encoding: 'utf8',
    });
    check('超过编辑器上限 → 413（测试环境上限 64KB）', tooBig.status === 413 && tooBig.json?.code === 'SFTP_TOO_LARGE',
      tooBig.text.slice(0, 120));
  }
  {
    // GB18030 新建：写进去的必须是 GB18030 字节，不能悄悄转成 UTF-8
    const r = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp', name: 'gbk-new.ini', text: '名称=测试\n', encoding: 'gb18030', eol: 'lf',
    });
    check('可以指定 GB18030 新建', r.status === 200, r.text.slice(0, 120));
    const dl = await fetch(`${BASE}/api/sftp/download${q('&path=%2Ftmp%2Fgbk-new.ini')}`);
    const buf = Buffer.from(await dl.arrayBuffer());
    check('落盘字节确实是 GB18030（不是 UTF-8）', buf.equals(iconv.encode('名称=测试\n', 'gb18030')),
      `${buf.length}B`);

    // 覆盖同名符号链接：写到目标，链接本身不能变成普通文件
    fsdb.write('/tmp/target2.txt', 'old\n');
    fsdb.put('/tmp/link2.txt', {
      type: 'link', mode: 0o120777, uid: 0, gid: 0, mtime: Math.floor(Date.now() / 1000),
      target: '/tmp/target2.txt',
    });
    const lw = await api('POST', '/api/sftp/create-text', {
      sessionId, dir: '/tmp', name: 'link2.txt', text: 'via create\n', encoding: 'utf8', force: true,
    });
    check('覆盖同名链接时写到目标文件', lw.status === 200, lw.text.slice(0, 120));
    const linkNode = fsdb.root.children.get('tmp').children.get('link2.txt');
    check('链接仍然是链接', linkNode?.type === 'link', linkNode?.type);
    check('目标是新内容', fsdb.root.children.get('tmp').children.get('target2.txt').content.toString('utf8') === 'via create\n');

    const ls = await api('GET', `/api/sftp/list${q('&path=%2Ftmp')}`);
    check('新建/覆盖都不留 .sshapp-*.tmp', !(ls.json?.entries || []).some((e) => /\.sshapp-.*\.tmp$/.test(e.name)),
      (ls.json?.entries || []).map((e) => e.name).join(','));
  }
  {
    // 通过符号链接保存：写入的是目标文件，链接本身必须保持是链接，
    // 否则 /etc/nginx/sites-enabled/* 这种"配置即链接"的目录会被一次保存毁掉
    fsdb.write('/tmp/link-target.txt', 'link content\n');
    fsdb.put('/tmp/link-file.txt', {
      type: 'link', mode: 0o120777, uid: 0, gid: 0, mtime: Math.floor(Date.now() / 1000),
      target: '/tmp/link-target.txt',
    });
    const r = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Flink-file.txt')}`);
    check('通过符号链接读到目标内容', r.json?.text === 'link content\n', JSON.stringify(r.json?.text));

    const w = await api('POST', '/api/sftp/write-text', {
      sessionId, path: '/tmp/link-file.txt', text: 'via link\n', encoding: 'utf8', baseHash: r.json.hash,
    });
    check('经链接保存成功', w.status === 200, w.text.slice(0, 100));
    const linkNode = fsdb.root.children.get('tmp').children.get('link-file.txt');
    check('保存后链接仍是链接', linkNode?.type === 'link', linkNode?.type);
    check('目标文件内容已更新', fsdb.root.children.get('tmp').children.get('link-target.txt').content.toString('utf8') === 'via link\n');
  }
  {
    fsdb.write('/tmp/bin.dat', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00, 0x00, 0x41]));
    const r = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fbin.dat')}`);
    check('二进制文件 → 415 SFTP_BINARY（并提示下载）', r.status === 415 && r.json?.code === 'SFTP_BINARY', r.text.slice(0, 140));

    fsdb.write('/tmp/big.txt', 'x'.repeat(70000));
    const big = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fbig.txt')}`);
    check('超过编辑器上限 → 413 且带上大小', big.status === 413 && big.json?.code === 'SFTP_TOO_LARGE' && big.json?.size === 70000,
      big.text.slice(0, 160));

    const ghost = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fnope.txt')}`);
    check('文件不存在 → 404', ghost.status === 404 && ghost.json?.code === 'SFTP_NOT_FOUND', ghost.text.slice(0, 100));

    const asDir = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp')}`);
    check('目录不能当文本打开 → 400 SFTP_IS_DIR', asDir.status === 400 && asDir.json?.code === 'SFTP_IS_DIR', asDir.text.slice(0, 120));

    const evil = await api('GET', `/api/sftp/read-text${q('&path=..%2F..%2Fetc%2Fpasswd')}`);
    check('编辑器也走同一套路径校验', evil.status === 400 && evil.json?.code === 'SFTP_PATH_INVALID', evil.text.slice(0, 100));
  }
  {
    // GB18030：远端文件不是 UTF-8 时，必须按原编码读回、按原编码写回
    const gbk = iconv.encode('中文内容\n第二行\n', 'gb18030');
    fsdb.write('/tmp/gbk.txt', gbk);
    const r = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fgbk.txt')}`);
    check('非 UTF-8 文件识别为 GB18030', r.json?.encoding === 'gb18030' && r.json?.text === '中文内容\n第二行\n', JSON.stringify(r.json)?.slice(0, 120));

    const save = await api('POST', '/api/sftp/write-text', {
      sessionId, path: '/tmp/gbk.txt', text: r.json.text, encoding: 'gb18030', baseHash: r.json.hash,
    });
    check('原样保存成功', save.status === 200, save.text.slice(0, 100));
    const node = fsdb.root.children.get('tmp').children.get('gbk.txt');
    check('写回仍是 GB18030 字节（中文没变问号）', node.content.equals(gbk), `${node.content.length}B`);
  }
  {
    // CRLF：编辑器内部统一 LF，保存时还原，避免整文件 diff
    fsdb.write('/tmp/crlf.txt', Buffer.from('a\r\nb\r\n', 'utf8'));
    const r = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fcrlf.txt')}`);
    check('CRLF 文件被识别并归一化成 LF', r.json?.eol === 'crlf' && r.json?.text === 'a\nb\n', JSON.stringify(r.json?.text));
    await api('POST', '/api/sftp/write-text', {
      sessionId, path: '/tmp/crlf.txt', text: 'a\nb\nc\n', encoding: 'utf8', eol: 'crlf', baseHash: r.json.hash,
    });
    const node = fsdb.root.children.get('tmp').children.get('crlf.txt');
    check('保存后仍用 CRLF', node.content.toString('utf8') === 'a\r\nb\r\nc\r\n', JSON.stringify(node.content.toString('utf8')));
  }
  {
    // UTF-8 BOM：读的时候剥掉（否则第一行会多一个不可见字符），写回补上
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi\n', 'utf8')]);
    fsdb.write('/tmp/bom.txt', withBom);
    const r = await api('GET', `/api/sftp/read-text${q('&path=%2Ftmp%2Fbom.txt')}`);
    check('BOM 被剥掉且标记出来', r.json?.bom === true && r.json?.text === 'hi\n', JSON.stringify(r.json?.text));
    await api('POST', '/api/sftp/write-text', {
      sessionId, path: '/tmp/bom.txt', text: 'hi2\n', encoding: 'utf8', bom: true, eol: 'lf', baseHash: r.json.hash,
    });
    const node = fsdb.root.children.get('tmp').children.get('bom.txt');
    check('保存后 BOM 还在', node.content[0] === 0xef && node.content[1] === 0xbb && node.content[2] === 0xbf,
      node.content.subarray(0, 3).toString('hex'));
  }
  {
    const auditPath = path.join(DATA_DIR, 'users', 'poc', 'audit.log');
    const log = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
    check('保存动作写入审计', /sftp_edit_save/.test(log), `${log.split('\n').filter(Boolean).length} 行`);
  }

  /* ── 会话/错误边界 ── */
  {
    const noSid = await api('GET', '/api/sftp/list?path=%2F');
    check('缺少 sessionId → 400', noSid.status === 400 && noSid.json?.code === 'BAD_REQUEST', noSid.text.slice(0, 80));
    const bogus = await api('GET', '/api/sftp/list?sessionId=s_deadbeef&path=%2F');
    check('会话不存在 → 404 SESSION_NOT_FOUND', bogus.status === 404 && bogus.json?.code === 'SESSION_NOT_FOUND', bogus.text.slice(0, 80));
  }
  {
    check('整个流程只开了一个 SFTP 通道（连接复用）', stats.sftpChannels === 1, `channels=${stats.sftpChannels}`);
  }
  {
    const auditPath = path.join(DATA_DIR, 'users', 'poc', 'audit.log');
    const log = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
    check('变更操作写入审计', /sftp_mkdir/.test(log) && /sftp_remove/.test(log), `${log.split('\n').filter(Boolean).length} 行`);
  }

  /* ── 下载：流式、Content-Disposition、上限 ── */
  {
    const content = 'hello 下载\n'.repeat(3);
    fsdb.write('/tmp/dl.txt', content);
    const r = await fetch(`${BASE}/api/sftp/download${q(`&path=${encodeURIComponent('/tmp/dl.txt')}`)}`);
    const text = await r.text();
    const cd = r.headers.get('content-disposition') || '';
    check('下载 200 且内容逐字节一致', r.status === 200 && text === content, `${r.status} ${Buffer.byteLength(text)}B`);
    check('Content-Length 等于文件大小', Number(r.headers.get('content-length')) === Buffer.byteLength(content), r.headers.get('content-length'));
    check('Content-Disposition 有 ASCII 兜底名', /filename="dl\.txt"/.test(cd), cd);
    check('禁止浏览器嗅探 MIME', r.headers.get('x-content-type-options') === 'nosniff');
    check('不缓存（会话数据不该进中间缓存）', /no-store/.test(r.headers.get('cache-control') || ''));
  }
  {
    fsdb.write('/tmp/中文 名.txt', 'cn\n');
    const r = await fetch(`${BASE}/api/sftp/download${q(`&path=${encodeURIComponent('/tmp/中文 名.txt')}`)}`);
    const cd = r.headers.get('content-disposition') || '';
    check('中文/空格文件名按 RFC 5987 编码', /filename\*=UTF-8''%E4%B8%AD%E6%96%87%20%E5%90%8D\.txt/.test(cd), cd);
  }
  {
    const r = await api('GET', `/api/sftp/download${q('&path=%2Ftmp')}`);
    check('下载目录 → 400 SFTP_IS_DIR', r.status === 400 && r.json?.code === 'SFTP_IS_DIR', r.text.slice(0, 100));
  }
  {
    fsdb.write('/tmp/big.bin', Buffer.alloc(8192, 0x41));
    const r = await api('GET', `/api/sftp/download${q('&path=%2Ftmp%2Fbig.bin')}`);
    check('超过下载上限 → 413（在发字节之前拒绝）', r.status === 413 && r.json?.code === 'SFTP_TOO_LARGE', r.text.slice(0, 140));
  }
  {
    const r = await api('GET', `/api/sftp/download${q('&path=%2Ftmp%2Fghost.bin')}`);
    check('下载不存在的文件 → 404', r.status === 404 && r.json?.code === 'SFTP_NOT_FOUND', r.text.slice(0, 80));
  }
  {
    const r = await api('GET', `/api/sftp/download${q('&path=%2Fsecret%2Fkey.pem')}`);
    check('无权限下载 → 403', r.status === 403 && r.json?.code === 'SFTP_PERMISSION_DENIED', r.text.slice(0, 100));
  }

  /* ── 上传：流式写入、覆盖策略、上限、半截文件清理 ── */
  const uploadUrl = (extra) => `${BASE}/api/sftp/upload${q(extra)}`;
  const put = (fileName, body, extra = '') =>
    fetch(uploadUrl(`&path=${encodeURIComponent('/tmp')}&name=${encodeURIComponent(fileName)}${extra}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
    });

  {
    const body = 'uploaded 上传内容\n';
    const r = await put('up.txt', body);
    const j = await r.json().catch(() => ({}));
    check('上传成功并回报字节数', r.status === 200 && j.size === Buffer.byteLength(body), `${r.status} ${JSON.stringify(j)}`);
    const back = await fetch(`${BASE}/api/sftp/download${q('&path=%2Ftmp%2Fup.txt')}`);
    check('上传后读回内容一致', (await back.text()) === body);
  }
  {
    const r = await put('up.txt', 'SECOND-SHOULD-NOT-WIN\n');
    check('同名文件默认不覆盖 → 409', r.status === 409 && (await r.json()).code === 'SFTP_EXISTS');
    const back = await fetch(`${BASE}/api/sftp/download${q('&path=%2Ftmp%2Fup.txt')}`);
    check('被拒绝后原文件一个字节没动', (await back.text()) === 'uploaded 上传内容\n');
  }
  {
    const r = await put('up.txt', 'replaced\n', '&overwrite=1');
    check('显式 overwrite=1 才覆盖', r.status === 200);
    const back = await fetch(`${BASE}/api/sftp/download${q('&path=%2Ftmp%2Fup.txt')}`);
    check('覆盖后读到的是新内容', (await back.text()) === 'replaced\n');
  }
  {
    const r = await put('../evil.txt', 'x');
    check('文件名里带 ../ → 400（不能借上传写出目标目录）', r.status === 400 && (await r.json()).code === 'SFTP_PATH_INVALID');
    const r2 = await put('x.txt', 'y', `&path=${encodeURIComponent('/tmp/up.txt')}`);
    check('目标不是目录 → 400', r2.status === 400 && (await r2.json()).code === 'SFTP_PATH_INVALID');
  }
  {
    const r = await put('toobig.bin', 'A'.repeat(8192));
    check('超过上传上限 → 413', r.status === 413 && (await r.json()).code === 'SFTP_TOO_LARGE');
    const st = await api('GET', `/api/sftp/stat${q('&path=%2Ftmp%2Ftoobig.bin')}`);
    check('超限时连文件都没创建', st.status === 404);
  }
  {
    // 没有 Content-Length（chunked）：只能边写边数，超了要中止并清掉半截文件
    const chunk = Buffer.alloc(1024, 0x42);
    let sent = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (sent >= 8192) { controller.close(); return; }
        sent += chunk.length;
        controller.enqueue(chunk);
      },
    });
    let status = 0;
    let err = null;
    try {
      const r = await fetch(uploadUrl('&path=%2Ftmp&name=chunked.bin'), {
        method: 'POST', body: stream, duplex: 'half', headers: { 'Content-Type': 'application/octet-stream' },
      });
      status = r.status;
      await r.text();
    } catch (e) {
      err = e;
    }
    check('chunked 上传中途超限被中止', status === 413 || !!err, status ? `status=${status}` : String(err?.message || err));
    const st = await api('GET', `/api/sftp/stat${q('&path=%2Ftmp%2Fchunked.bin')}`);
    check('中止后不留下半截文件', st.status === 404, st.text.slice(0, 100));
  }
  {
    const auditPath = path.join(DATA_DIR, 'users', 'poc', 'audit.log');
    const log = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
    check('上传/下载写入审计', /sftp_upload/.test(log) && /sftp_download/.test(log), `${log.split('\n').filter(Boolean).length} 行`);
  }

  /* ── 服务端复制：NAS 上的文件直接复制到目标目录 ──
   *
   * 这条路径的要点不是"能复制"，而是：
   *   ① 字节不经过浏览器（这里无法直接断言，但响应体只有事件行、没有文件内容）；
   *   ② 进度是真实的（plan 给出总字节数，progress 单调递增，done 收尾）；
   *   ③ 同名不静默覆盖；
   *   ④ 失败不留半成品。
   */
  const copy = (from, toDir, extra = {}) =>
    api('POST', '/api/sftp/copy', { sessionId, from, toDir, ...extra });
  const events = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);

  {
    fsdb.write('/tmp/copy-src.txt', 'copy me 复制\n', 0o100640);
    const r = await copy('/tmp/copy-src.txt', '/home/root');
    const ev = events(r.text);
    const plan = ev.find((e) => e.type === 'plan');
    const done = ev.find((e) => e.type === 'done');
    check('复制文件：200 + NDJSON 事件流（plan/progress/done）',
      r.status === 200 && !!plan && !!done, `${r.status} ${ev.map((e) => e.type).join(',')}`);
    check('响应体只有事件行，没有文件内容（字节不经过浏览器）',
      !r.text.includes('copy me'), r.text.slice(0, 160));
    check('plan 先给总字节数（进度条有真实分母）', plan?.total === Buffer.byteLength('copy me 复制\n'), String(plan?.total));
    check('done 回报落地路径与字节数', done?.path === '/home/root/copy-src.txt' && done?.bytes === plan?.total, JSON.stringify(done));
    const back = await api('GET', `/api/sftp/read-text${q('&path=%2Fhome%2Froot%2Fcopy-src.txt')}`);
    check('复制后内容一致', back.json?.text === 'copy me 复制\n', JSON.stringify(back.json?.text));
  }
  {
    const r = await copy('/tmp/copy-src.txt', '/home/root');
    check('目标同名 → 409 SFTP_EXISTS（不静默覆盖）', r.status === 409 && r.json?.code === 'SFTP_EXISTS', r.text.slice(0, 120));
    const back = await api('GET', `/api/sftp/read-text${q('&path=%2Fhome%2Froot%2Fcopy-src.txt')}`);
    check('撞名被拒时原文件一个字节没动', back.json?.text === 'copy me 复制\n', JSON.stringify(back.json?.text));
  }
  {
    fsdb.write('/tmp/copy-src.txt', '被覆盖\n', 0o100600);
    const r = await copy('/tmp/copy-src.txt', '/home/root', { overwrite: true });
    check('overwrite=true 才覆盖', r.status === 200, r.text.slice(0, 120));
    const back = await api('GET', `/api/sftp/read-text${q('&path=%2Fhome%2Froot%2Fcopy-src.txt')}`);
    check('覆盖后读到的是新内容', back.json?.text === '被覆盖\n', JSON.stringify(back.json?.text));
    check('覆盖时沿用源文件权限 600', back.json?.mode === '600', back.json?.mode);
  }
  {
    // 目录递归：子目录、子文件、总字节数都要对
    fsdb.mkdir('/tmp/copytree');
    fsdb.mkdir('/tmp/copytree/sub');
    fsdb.write('/tmp/copytree/a.txt', 'aaa\n');
    fsdb.write('/tmp/copytree/sub/b.txt', 'bbbb\n');
    fsdb.mkdir('/home/root/dst');
    const r = await copy('/tmp/copytree', '/home/root/dst');
    const done = events(r.text).find((e) => e.type === 'done');
    check('复制目录：文件数与目录数都对', r.status === 200 && done?.files === 2 && done?.dirs === 2, JSON.stringify(done));
    check('目录复制的总字节数正确（4+5 字节）', done?.bytes === 9, String(done?.bytes));
    const a = await api('GET', `/api/sftp/read-text${q('&path=%2Fhome%2Froot%2Fdst%2Fcopytree%2Fa.txt')}`);
    const b = await api('GET', `/api/sftp/read-text${q('&path=%2Fhome%2Froot%2Fdst%2Fcopytree%2Fsub%2Fb.txt')}`);
    check('子目录里的文件也复制到了', a.json?.text === 'aaa\n' && b.json?.text === 'bbbb\n',
      `${JSON.stringify(a.json?.text)}/${JSON.stringify(b.json?.text)}`);
  }
  {
    const self = await copy('/tmp/copytree', '/tmp/copytree');
    check('复制到自己的子目录 → 400', self.status === 400 && self.json?.code === 'SFTP_PATH_INVALID', self.text.slice(0, 120));
    const notDir = await copy('/tmp/copytree', '/tmp/copy-src.txt');
    check('目标不是目录 → 400 SFTP_NOT_A_DIR', notDir.status === 400 && notDir.json?.code === 'SFTP_NOT_A_DIR', notDir.text.slice(0, 120));
    const missing = await copy('/tmp/no-such-file', '/tmp');
    check('源不存在 → 404 SFTP_NOT_FOUND', missing.status === 404 && missing.json?.code === 'SFTP_NOT_FOUND', missing.text.slice(0, 120));
    const noDir = await copy('/tmp/copytree', '/tmp/nope-dir');
    check('目标目录不存在 → 404', noDir.status === 404 && noDir.json?.code === 'SFTP_NOT_FOUND', noDir.text.slice(0, 120));
  }
  {
    const auditPath = path.join(DATA_DIR, 'users', 'poc', 'audit.log');
    const log = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
    check('服务端复制写入审计（from/to/bytes）', /sftp_copy/.test(log), `${log.split('\n').filter(Boolean).length} 行`);
  }

  /* ── 下载到 NAS：远端 → 服务端磁盘，带真实落地路径 ── */
  {
    const sd = await api('GET', '/api/sftp/save-dir');
    check('save-dir 返回默认保存目录', sd.status === 200 && sd.json?.dir === SAVE_DIR, JSON.stringify(sd.json));

    fsdb.write('/tmp/save-me.txt', 'save to nas 内容\n');
    const r = await api('POST', '/api/sftp/save-to-nas', {
      sessionId, path: '/tmp/save-me.txt', dir: SAVE_DIR,
    });
    const ev = events(r.text);
    const plan = ev.find((e) => e.type === 'plan');
    const done = ev.find((e) => e.type === 'done');
    check('保存到 NAS：200 + NDJSON（plan → done）',
      r.status === 200 && !!plan && !!done, `${r.status} ${ev.map((e) => e.type).join(',')}`);
    check('plan 给出总字节数', plan?.total === Buffer.byteLength('save to nas 内容\n'), String(plan?.total));
    check('done 回报绝对落地路径', done?.path === path.join(SAVE_DIR, 'save-me.txt'), done?.path);

    const local = fs.existsSync(done?.path || '') ? fs.readFileSync(done.path, 'utf8') : null;
    check('文件真的写到了 NAS 本地磁盘，内容一致', local === 'save to nas 内容\n', JSON.stringify(local));

    const again = events((await api('POST', '/api/sftp/save-to-nas', {
      sessionId, path: '/tmp/save-me.txt', dir: SAVE_DIR,
    })).text).find((e) => e.type === 'done');
    check('同名不覆盖，自动改名成「save-me (1).txt」',
      again?.name === 'save-me (1).txt' && fs.existsSync(again.path), again?.path);

    const outside = await api('POST', '/api/sftp/save-to-nas', {
      sessionId, path: '/tmp/save-me.txt', dir: '/tmp/evil',
    });
    check('保存目录越出 SSHAPP_SAVE_ROOT → 400', outside.status === 400 && outside.json?.code === 'BAD_REQUEST',
      outside.text.slice(0, 120));

    const dirSrc = await api('POST', '/api/sftp/save-to-nas', {
      sessionId, path: '/tmp/copytree', dir: SAVE_DIR,
    });
    check('目录不能直接保存 → 400 SFTP_IS_DIR', dirSrc.status === 400 && dirSrc.json?.code === 'SFTP_IS_DIR',
      dirSrc.text.slice(0, 120));
  }
  {
    const auditPath = path.join(DATA_DIR, 'users', 'poc', 'audit.log');
    const log = fs.existsSync(auditPath) ? fs.readFileSync(auditPath, 'utf8') : '';
    check('下载到 NAS 写入审计（from/to/bytes）', /sftp_save_nas/.test(log), `${log.split('\n').filter(Boolean).length} 行`);
  }

  /* ── 目标机没开 SFTP 子系统 ── */
  {
    const host2 = await api('POST', '/api/hosts', {
      name: 'no-sftp', host: '127.0.0.1', port: SSH_PORT + 1, username: 'root',
      auth: 'password', password: 'any', noRememberPassword: true,
    });
    const { ws: view2, sessionId: sid2 } = await openSession(host2.json?.host?.id);
    const r = await api('GET', `/api/sftp/home?sessionId=${encodeURIComponent(sid2)}`);
    check('子系统缺失 → 502 SFTP_UNAVAILABLE', r.status === 502 && r.json?.code === 'SFTP_UNAVAILABLE', r.text.slice(0, 120));
    check('提示指向 sshd 配置而不是"操作失败"', /Subsystem sftp|子系统/.test(r.json?.message || ''), r.json?.message);
    const again = await api('GET', `/api/sftp/home?sessionId=${encodeURIComponent(sid2)}`);
    check('失败后可重试（未缓存坏通道）', again.status === 502 && again.json?.code === 'SFTP_UNAVAILABLE', again.text.slice(0, 80));
    view2.close();
  }

  /* ── 清理 ── */
  view.close();
  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(failed.length === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed.length} 项失败 / 共 ${results.length} 项`);
  if (failed.length) {
    console.log('\n--- server log ---\n' + app.log.slice(-2000));
    for (const f of failed) console.log(`  ✗ ${f.name}`);
  }

  app.kill();
  ssh.close();
  sshNoSftp.close();
  await sleep(400);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
