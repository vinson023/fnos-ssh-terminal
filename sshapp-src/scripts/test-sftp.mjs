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
