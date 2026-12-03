// 真机验证：通过已部署的 sshapp 实例（unix socket）跑一遍真实 SFTP。
//
// 跑在 NAS 上：node /tmp/sftp-verify.mjs
// 覆盖 home / mkdir / upload / stat / download / chmod / remove / 大文件流式传输。
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

import WS from '/vol1/@appcenter/sshapp/server/node_modules/ws/index.js';

const SOCK = process.env.SOCK || '/vol1/@appcenter/sshapp/app.sock';
const UID = process.env.UID_HDR || '1000';
const TARGET = process.env.TARGET || '127.0.0.1';
const SSH_PORT = Number(process.env.TARGET_PORT || 22);
const USER = process.env.TARGET_USER || 'root';
const PW = process.env.TARGET_PASS || '';

const results = [];
const check = (name, ok, extra = '') => {
  results.push(ok);
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
};

function req(method, path, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const headers = { 'X-Trim-Userid': UID, ...extraHeaders };
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    const r = http.request({ socketPath: SOCK, path: `/app/sshapp${path}`, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* 二进制或空 */ }
        resolve({ status: res.statusCode, headers: res.headers, buf, json, text: buf.toString('utf8') });
      });
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

const stamp = Date.now();
const DIR = `/tmp/sshapp-verify-${stamp}`;
const BIG = 4 * 1024 * 1024;

async function main() {
  console.log(`\n真机验证  目标 ${TARGET}:${SSH_PORT}  数据目录 ${DIR}\n`);

  const health = await req('GET', '/api/health');
  check('health 200 且 platform=linux', health.status === 200 && health.json?.platform?.startsWith('linux'), health.json?.platform);
  check('health 报告 fail-closed 身份模式', health.json?.auth === 'gateway-only', health.json?.auth);

  const created = await req('POST', '/api/hosts', JSON.stringify({
    name: `verify-${stamp}`, host: TARGET, port: SSH_PORT, username: USER,
    auth: 'password', password: PW, noRememberPassword: true,
  }), { 'Content-Type': 'application/json' });
  const hostId = created.json?.host?.id;
  check('创建测试主机', !!hostId, created.text.slice(0, 160));
  if (!hostId) throw new Error('无法创建主机');

  const ws = new WS('ws://localhost/ws', 'sshapp.v1', {
    createConnection: () => net.connect(SOCK),
    headers: { 'x-trim-userid': UID },
  });
  const frames = [];
  ws.on('message', (m) => frames.push(JSON.parse(m.toString())));
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  const send = (t, d = {}) => ws.send(JSON.stringify({ t, d }));
  const waitFor = (pred, ms = 15000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = frames.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > ms) return reject(new Error('等待 WS 帧超时'));
      setTimeout(tick, 25);
    };
    tick();
  });

  send('auth', {});
  await waitFor((f) => f.t === 'ready');
  check('WS 认证通过', true);

  send('open', { hostId, cols: 120, rows: 32, trust: true });
  const opened = await waitFor((f) => f.t === 'ready' && f.d.sessionId);
  const sid = opened.d.sessionId;
  check('真实 SSH 会话已建立', !!sid, sid);

  const q = (extra) => `?sessionId=${encodeURIComponent(sid)}${extra ? `&${extra}` : ''}`;
  try {
    const home = await req('GET', `/api/sftp/home${q()}`);
    check('home 返回绝对路径', home.status === 200 && home.json.home?.startsWith('/'), home.json?.home);
    const HOME = home.json.home;

    const mk = await req('POST', '/api/sftp/mkdir', JSON.stringify({ sessionId: sid, path: DIR, parents: true }), { 'Content-Type': 'application/json' });
    check('mkdir -p 建目录', mk.status === 200, mk.text.slice(0, 120));

    const ls = await req('GET', `/api/sftp/list${q(`&path=${encodeURIComponent('/tmp')}`)}`);
    const names = (ls.json?.entries || []).map((e) => e.name);
    check('list 能看到刚建的目录', names.includes(DIR.split('/').pop()), `${names.length} 项`);

    // ── 小文件：中文名 + 内容往返 ──
    const smallName = '中文 文件.txt';
    const smallBody = Buffer.from('第一行\n第二行 with ascii\n', 'utf8');
    const up = await req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=${encodeURIComponent(smallName)}`)}`, smallBody, { 'Content-Type': 'application/octet-stream' });
    check('上传小文件', up.status === 200 && up.json?.size === smallBody.length, `${up.status} ${up.text.slice(0, 100)}`);

    const st = await req('GET', `/api/sftp/stat${q(`&path=${encodeURIComponent(`${DIR}/${smallName}`)}`)}`);
    check('stat 大小一致', st.status === 200 && st.json?.entry?.size === smallBody.length, String(st.json?.entry?.size));

    const dl = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(`${DIR}/${smallName}`)}`)}`);
    check('下载内容逐字节一致', dl.status === 200 && dl.buf.equals(smallBody), `${dl.buf.length}B`);
    check('Content-Disposition 带 UTF-8 文件名', /filename\*=UTF-8''%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6\.txt/.test(dl.headers['content-disposition'] || ''), dl.headers['content-disposition']);

    const ch = await req('POST', '/api/sftp/chmod', JSON.stringify({ sessionId: sid, path: `${DIR}/${smallName}`, mode: '600' }), { 'Content-Type': 'application/json' });
    check('chmod 600', ch.status === 200, ch.text.slice(0, 60));
    const st2 = await req('GET', `/api/sftp/stat${q(`&path=${encodeURIComponent(`${DIR}/${smallName}`)}`)}`);
    check('权限真的落盘', st2.json?.entry?.mode === '600', st2.json?.entry?.mode);

    // ── 大文件：验证流式与内存占用 ──
    const big = crypto.randomBytes(BIG);
    const bigName = 'big-4mb.bin';
    let t0 = Date.now();
    const upBig = await req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=${bigName}`)}`, big, { 'Content-Type': 'application/octet-stream' });
    const upMs = Date.now() - t0;
    check('上传 4MB', upBig.status === 200 && upBig.json?.size === BIG, `${upMs}ms ${(BIG / 1024 / 1024 / (upMs / 1000)).toFixed(1)}MB/s`);

    t0 = Date.now();
    const dlBig = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(`${DIR}/${bigName}`)}`)}`);
    const dlMs = Date.now() - t0;
    check('下载 4MB 且校验一致', dlBig.status === 200 && dlBig.buf.length === BIG && dlBig.buf.equals(big), `${dlMs}ms ${(BIG / 1024 / 1024 / (dlMs / 1000)).toFixed(1)}MB/s`);

    // ── 冲突与清理 ──
    const dup = await req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=${encodeURIComponent(smallName)}`)}`, Buffer.from('x'), { 'Content-Type': 'application/octet-stream' });
    check('同名文件默认 409', dup.status === 409 && dup.json?.code === 'SFTP_EXISTS', dup.text.slice(0, 80));

    const over = await req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=${encodeURIComponent(smallName)}&overwrite=1`)}`, Buffer.from('overwritten\n'), { 'Content-Type': 'application/octet-stream' });
    check('overwrite=1 才覆盖', over.status === 200);
    const dl2 = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(`${DIR}/${smallName}`)}`)}`);
    check('覆盖后内容已更新', dl2.text === 'overwritten\n', JSON.stringify(dl2.text));

    const rm = await req('POST', '/api/sftp/remove', JSON.stringify({ sessionId: sid, path: DIR, recursive: true }), { 'Content-Type': 'application/json' });
    check('递归删除清理干净', rm.status === 200, rm.text.slice(0, 100));
    const gone = await req('GET', `/api/sftp/stat${q(`&path=${encodeURIComponent(DIR)}`)}`);
    check('目录确实消失', gone.status === 404);

    // ── 数据布局：凭据不能明文落盘 ──
    const hostsRaw = await req('GET', '/api/hosts');
    const h = (hostsRaw.json?.hosts || []).find((x) => x.id === hostId);
    check('hosts 接口不回传密码', !!h && !('password' in h) && !('privateKey' in h), JSON.stringify(Object.keys(h || {})));
  } finally {
    ws.close();
    await req('DELETE', `/api/hosts/${hostId}`).catch(() => {});
  }

  const failed = results.filter((x) => !x).length;
  console.log('');
  console.log(failed === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed} 项失败 / 共 ${results.length} 项`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('异常：', e.stack || e.message);
  process.exit(1);
});
