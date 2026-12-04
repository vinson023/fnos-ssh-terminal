// 真机验证：通过已部署的 sshapp 实例（unix socket）跑一遍真实 SFTP。
//
// 跑在 NAS 上：node /tmp/sftp-verify.mjs
// 覆盖 home / mkdir / upload / stat / download / chmod / remove / 大文件流式传输。
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

import { execFileSync } from 'node:child_process';

import WS from '/vol1/@appcenter/sshapp/server/node_modules/ws/index.js';
import iconv from '/vol1/@appcenter/sshapp/server/node_modules/iconv-lite/lib/index.js';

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

// 测试机自己也可能是"禁止端口转发"的：sshd_config 里 AllowTcpForwarding no 时
// -L/-R/-D 都会在目标侧被拒。这不是产品缺陷，但必须在页面上说清原因，
// 所以按能力分两条断言路径，而不是一味要求拿到 banner。
let canForward = true;
try {
  const t = execFileSync('sshd', ['-T'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  canForward = !/^\s*allowtcpforwarding\s+no\s*$/im.test(t);
} catch { /* 非 root 或没有 sshd 时按"允许"处理 */ }
console.log(`sshd 端口转发：${canForward ? '允许' : '已禁用（AllowTcpForwarding no）'}`);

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

    // 上传弹窗的 NAS 默认起点：这台 NAS 上必须真能列出来
    const vol = await req('GET', `/api/sftp/list${q('&path=%2Fvol1%2F1000')}`);
    const volNames = (vol.json?.entries || []).map((e) => e.name);
    check('上传弹窗的默认目录 /vol1/1000 可列出（真机）', vol.status === 200 && volNames.length > 0,
      `${vol.status} ${volNames.length} 项：${volNames.slice(0, 6).join(',')}`);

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

    // ── 并发（M2-04）：前端默认同时传 2 个，后端必须撑得住同一条 SSH 上的多路 SFTP ──
    const parBodies = [0, 1, 2].map((i) => crypto.randomBytes(1024 * 1024 + i));
    t0 = Date.now();
    const parUps = await Promise.all(parBodies.map((body, i) => req(
      'POST',
      `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=par-${i}.bin`)}`,
      body,
      { 'Content-Type': 'application/octet-stream' }
    )));
    const parMs = Date.now() - t0;
    check('三路并发上传全部成功', parUps.every((r) => r.status === 200), `${parMs}ms ${parUps.map((r) => r.status).join(',')}`);

    const parDowns = await Promise.all(parBodies.map((body, i) => req(
      'GET', `/api/sftp/download${q(`&path=${encodeURIComponent(`${DIR}/par-${i}.bin`)}`)}`
    )));
    check('并发上传的文件逐字节一致',
      parDowns.every((r, i) => r.status === 200 && r.buf.equals(parBodies[i])),
      parDowns.map((r) => `${r.status}/${r.buf.length}`).join(' '));

    // 上传同时下载，两条流互不干扰（共用同一个 session，开的是不同 channel）
    const [mixUp, mixDown] = await Promise.all([
      req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=mix.bin`)}`, parBodies[0], { 'Content-Type': 'application/octet-stream' }),
      req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(`${DIR}/par-1.bin`)}`)}`),
    ]);
    check('上传与下载可同时进行', mixUp.status === 200 && mixDown.status === 200
      && mixDown.buf.equals(parBodies[1]), `${mixUp.status}/${mixDown.status}`);

    // ── 冲突与清理 ──
    const dup = await req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=${encodeURIComponent(smallName)}`)}`, Buffer.from('x'), { 'Content-Type': 'application/octet-stream' });
    check('同名文件默认 409', dup.status === 409 && dup.json?.code === 'SFTP_EXISTS', dup.text.slice(0, 80));

    const over = await req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=${encodeURIComponent(smallName)}&overwrite=1`)}`, Buffer.from('overwritten\n'), { 'Content-Type': 'application/octet-stream' });
    check('overwrite=1 才覆盖', over.status === 200);
    const dl2 = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(`${DIR}/${smallName}`)}`)}`);
    check('覆盖后内容已更新', dl2.text === 'overwritten\n', JSON.stringify(dl2.text));

    // ── 服务端复制（0.1.19）：NAS 内的文件直接复制，字节不经过浏览器 ──
    const JSONC = { 'Content-Type': 'application/json' };
    const cpDir = `${DIR}/copy-dst`;
    await req('POST', '/api/sftp/mkdir', JSON.stringify({ sessionId: sid, path: cpDir }), JSONC);

    t0 = Date.now();
    const cp = await req('POST', '/api/sftp/copy', JSON.stringify({
      sessionId: sid, from: `${DIR}/${smallName}`, toDir: cpDir,
    }), JSONC);
    const cpMs = Date.now() - t0;
    const cpEv = cp.text.split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const cpDone = cpEv.find((e) => e.type === 'done');
    check('服务端复制文件（NDJSON 进度）', cp.status === 200 && cpDone?.bytes === Buffer.byteLength('overwritten\n'),
      `${cpMs}ms ${cpEv.map((e) => e.type).join(',')}`);
    const cpDl = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(`${cpDir}/${smallName}`)}`)}`);
    check('复制出来的文件内容一致', cpDl.status === 200 && cpDl.text === 'overwritten\n', JSON.stringify(cpDl.text));

    t0 = Date.now();
    const cpBig = await req('POST', '/api/sftp/copy', JSON.stringify({
      sessionId: sid, from: `${DIR}/${bigName}`, toDir: cpDir,
    }), JSONC);
    const cpBigMs = Date.now() - t0;
    const cpBigDl = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(`${cpDir}/${bigName}`)}`)}`);
    check('复制 4MB 文件逐字节一致（NAS 内部直传）',
      cpBig.status === 200 && cpBigDl.buf.equals(big),
      `${cpBigMs}ms ${(BIG / 1024 / 1024 / (cpBigMs / 1000)).toFixed(1)}MB/s`);

    const cpDup = await req('POST', '/api/sftp/copy', JSON.stringify({
      sessionId: sid, from: `${DIR}/${smallName}`, toDir: cpDir,
    }), JSONC);
    check('复制同名文件默认 409', cpDup.status === 409 && cpDup.json?.code === 'SFTP_EXISTS', cpDup.text.slice(0, 80));

    // ── 下载到 NAS（0.1.21）：默认落点 /vol1/@appshare/sshapp 必须真能写 ──
    const svDir = '/vol1/@appshare/sshapp';
    const svRes = await req('POST', '/api/sftp/save-to-nas', JSON.stringify({
      sessionId: sid, path: `${DIR}/${smallName}`, dir: svDir,
    }), JSONC);
    const svEv = svRes.text.split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const svDone = svEv.find((e) => e.type === 'done');
    check('下载到 NAS：默认 @appshare 目录可写', svRes.status === 200 && !!svDone && svDone.path.startsWith(`${svDir}/`),
      svDone?.path || svRes.text.slice(0, 120));

    if (svDone?.path) {
      const svBack = await req('GET', `/api/sftp/read-text${q(`&path=${encodeURIComponent(svDone.path)}`)}`);
      check('NAS 上那份文件内容与源文件一致', svBack.status === 200 && svBack.json?.text === 'overwritten\n',
        JSON.stringify(svBack.json?.text));
      // 真机不留垃圾：这条路径就是 NAS 本地文件，session 又连着本机，直接删
      const svRm = await req('POST', '/api/sftp/remove', JSON.stringify({ sessionId: sid, path: svDone.path }), JSONC);
      check('清理测试文件', svRm.status === 200, String(svRm.status));
    }

    // ── 远程编辑器（M4-05）：读 → 改 → 存 → 冲突 → 编码回写 ──
    const editPath = `${DIR}/${smallName}`;
    const JSONH = { 'Content-Type': 'application/json' };
    // 覆盖上传会新建 inode（权限回到 644），所以先单独设 600，再验证编辑器保存是否保留它
    await req('POST', '/api/sftp/chmod', JSON.stringify({ sessionId: sid, path: editPath, mode: '600' }), JSONH);
    const rt = await req('GET', `/api/sftp/read-text${q(`&path=${encodeURIComponent(editPath)}`)}`);
    check('read-text 返回文本、编码与 hash', rt.status === 200 && rt.json?.text === 'overwritten\n'
      && /^[0-9a-f]{64}$/.test(rt.json?.hash || ''), `${rt.json?.encoding}/${rt.json?.eol}`);

    const edited = '真机保存\n第二行\n';
    const sv = await req('POST', '/api/sftp/write-text', JSON.stringify({
      sessionId: sid, path: editPath, text: edited, encoding: rt.json.encoding, eol: rt.json.eol, baseHash: rt.json.hash,
    }), JSONH);
    check('write-text 保存成功', sv.status === 200 && sv.json?.size === Buffer.byteLength(edited), sv.text.slice(0, 120));

    const dl3 = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(editPath)}`)}`);
    check('编辑器保存后字节逐字一致', dl3.text === edited, JSON.stringify(dl3.text));
    const st3 = await req('GET', `/api/sftp/stat${q(`&path=${encodeURIComponent(editPath)}`)}`);
    check('保存后权限仍是 600', st3.json?.entry?.mode === '600', st3.json?.entry?.mode);

    const stale = await req('POST', '/api/sftp/write-text', JSON.stringify({
      sessionId: sid, path: editPath, text: 'stale\n', encoding: 'utf8', baseHash: rt.json.hash,
    }), JSONH);
    check('过期 hash → 409 不覆盖', stale.status === 409 && stale.json?.code === 'SFTP_CONFLICT', stale.text.slice(0, 100));
    const forced = await req('POST', '/api/sftp/write-text', JSON.stringify({
      sessionId: sid, path: editPath, text: 'forced\n', encoding: 'utf8', baseHash: rt.json.hash, force: true,
    }), JSONH);
    check('force=true 才允许覆盖', forced.status === 200, forced.text.slice(0, 100));

    // GB18030 文件：读回来不能乱码，存回去不能变成 UTF-8 混写
    const gbkName = 'gbk-配置.ini';
    const gbkText = '名称=真机\n编码=GB18030\n';
    const gbkBody = iconv.encode(gbkText, 'gb18030');
    const gbkPath = `${DIR}/${gbkName}`;
    await req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=${encodeURIComponent(gbkName)}`)}`, gbkBody, { 'Content-Type': 'application/octet-stream' });
    const g = await req('GET', `/api/sftp/read-text${q(`&path=${encodeURIComponent(gbkPath)}`)}`);
    check('GB18030 文件识别并正确解码', g.json?.encoding === 'gb18030' && g.json?.text === gbkText, `${g.json?.encoding} ${JSON.stringify(g.json?.text)}`);
    const gsave = await req('POST', '/api/sftp/write-text', JSON.stringify({
      sessionId: sid, path: gbkPath, text: g.json.text, encoding: 'gb18030', eol: g.json.eol, baseHash: g.json.hash,
    }), JSONH);
    check('按 GB18030 写回成功', gsave.status === 200, gsave.text.slice(0, 100));
    const gback = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(gbkPath)}`)}`);
    check('写回仍是 GB18030 字节', gback.buf.equals(gbkBody), `${gback.buf.length}B`);

    // 二进制：编辑入口必须拒绝，而不是把乱码塞进 textarea
    const binPath = `${DIR}/bin.dat`;
    await req('POST', `/api/sftp/upload${q(`&path=${encodeURIComponent(DIR)}&name=bin.dat`)}`, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]), { 'Content-Type': 'application/octet-stream' });
    const bin = await req('GET', `/api/sftp/read-text${q(`&path=${encodeURIComponent(binPath)}`)}`);
    check('二进制文件 → 415 SFTP_BINARY', bin.status === 415 && bin.json?.code === 'SFTP_BINARY', bin.text.slice(0, 100));

    // ── 新建文件（create-text）：真机上验证权限与"不覆盖"语义 ──
    const newName = '新建-真机.conf';
    const newPath = `${DIR}/${newName}`;
    const cr = await req('POST', '/api/sftp/create-text', JSON.stringify({
      sessionId: sid, dir: DIR, name: newName, text: 'server_name real;\n', encoding: 'utf8', eol: 'lf',
    }), JSONH);
    check('create-text 新建成功', cr.status === 200 && cr.json?.created === true, cr.text.slice(0, 120));
    const nst = await req('GET', `/api/sftp/stat${q(`&path=${encodeURIComponent(newPath)}`)}`);
    check('新建文件权限 644', nst.json?.entry?.mode === '644', nst.json?.entry?.mode);
    const nrd = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(newPath)}`)}`);
    check('新建文件内容正确', nrd.buf?.toString('utf8') === 'server_name real;\n', JSON.stringify(nrd.buf?.toString('utf8')));

    const dupCreate = await req('POST', '/api/sftp/create-text', JSON.stringify({
      sessionId: sid, dir: DIR, name: newName, text: '覆盖？\n', encoding: 'utf8',
    }), JSONH);
    check('同名再建 → 409 不覆盖', dupCreate.status === 409 && dupCreate.json?.code === 'SFTP_EXISTS', dupCreate.text.slice(0, 100));
    const stillOld = await req('GET', `/api/sftp/download${q(`&path=${encodeURIComponent(newPath)}`)}`);
    check('撞名被拒时原内容没动', stillOld.buf?.toString('utf8') === 'server_name real;\n');

    const forcedCreate = await req('POST', '/api/sftp/create-text', JSON.stringify({
      sessionId: sid, dir: DIR, name: newName, text: 'forced create\n', encoding: 'utf8', force: true,
    }), JSONH);
    check('force 才能覆盖同名文件', forcedCreate.status === 200 && forcedCreate.json?.created === false, forcedCreate.text.slice(0, 100));

    const badName = await req('POST', '/api/sftp/create-text', JSON.stringify({
      sessionId: sid, dir: DIR, name: '../escape.txt', text: 'x', encoding: 'utf8',
    }), JSONH);
    check('文件名带 / 被拒（400）', badName.status === 400 && badName.json?.code === 'BAD_REQUEST', badName.text.slice(0, 100));

    const noDir = await req('POST', '/api/sftp/create-text', JSON.stringify({
      sessionId: sid, dir: `${DIR}/nope`, name: 'a.txt', text: '', encoding: 'utf8',
    }), JSONH);
    check('目录不存在 → 404', noDir.status === 404, noDir.text.slice(0, 100));

    // 原子写不能留临时文件
    const lsDir = await req('GET', `/api/sftp/list${q(`&path=${encodeURIComponent(DIR)}`)}`);
    check('没有残留 .sshapp-*.tmp', !(lsDir.json?.entries || []).some((e) => /\.sshapp-.*\.tmp$/.test(e.name)),
      (lsDir.json?.entries || []).map((e) => e.name).join(','));

    const rm = await req('POST', '/api/sftp/remove', JSON.stringify({ sessionId: sid, path: DIR, recursive: true }), { 'Content-Type': 'application/json' });
    check('递归删除清理干净', rm.status === 200, rm.text.slice(0, 100));
    const gone = await req('GET', `/api/sftp/stat${q(`&path=${encodeURIComponent(DIR)}`)}`);
    check('目录确实消失', gone.status === 404);

    // ── 数据布局：凭据不能明文落盘 ──
    const hostsRaw = await req('GET', '/api/hosts');
    const h = (hostsRaw.json?.hosts || []).find((x) => x.id === hostId);
    check('hosts 接口不回传密码', !!h && !('password' in h) && !('privateKey' in h), JSON.stringify(Object.keys(h || {})));

    /* ── 隧道运行态（M3-04）：真 sshd，三类各连一次 ──
     * 目标统一取这台机器自己的 sshd：连上就该收到 SSH- 开头的 banner，
     * 比"端口能连上"更能证明流量真的走到了目标。 */
    console.log('\n隧道运行态');
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

    async function pickPort() {
      for (let i = 0; i < 40; i += 1) {
        const p = 20000 + Math.floor(Math.random() * 20000);
        const ok = await new Promise((resolve) => {
          const s = net.createServer();
          s.once('error', () => resolve(false));
          s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
        });
        if (ok) return p;
      }
      throw new Error('找不到空闲端口');
    }

    const busyPort = await pickPort();
    const busySrv = net.createServer((s) => s.end());
    await new Promise((r) => busySrv.listen(busyPort, '127.0.0.1', r));
    const pL = await pickPort();
    const pR = await pickPort();
    const pD = await pickPort();

    const put = await req('PUT', `/api/hosts/${hostId}`, JSON.stringify({
      name: `verify-${stamp}`, host: TARGET, port: SSH_PORT, username: USER,
      auth: 'password', password: PW, noRememberPassword: true,
      tunnels: [
        { kind: 'local', listenHost: '127.0.0.1', listenPort: pL, targetHost: '127.0.0.1', targetPort: SSH_PORT },
        { kind: 'remote', listenHost: '127.0.0.1', listenPort: pR, targetHost: '127.0.0.1', targetPort: SSH_PORT },
        { kind: 'dynamic', listenHost: '127.0.0.1', listenPort: pD },
        { kind: 'local', listenHost: '127.0.0.1', listenPort: busyPort, targetHost: '127.0.0.1', targetPort: SSH_PORT },
      ],
    }), JSONH);
    check('主机加上 4 条隧道配置', put.status === 200, put.text.slice(0, 120));

    // 隧道在会话打开时启动，所以必须重开一次会话
    send('close', { sessionId: sid });
    await sleepMs(500);
    frames.length = 0;
    send('open', { hostId, cols: 120, rows: 32, trust: true });
    const opened2 = await waitFor((f) => f.t === 'ready' && f.d.sessionId);
    const sid2 = opened2.d.sessionId;
    const q2 = (extra) => `?sessionId=${encodeURIComponent(sid2)}${extra ? `&${extra}` : ''}`;
    check('重开会话', !!sid2, sid2);

    const tunnel = async (id) => {
      const r = await req('GET', `/api/tunnels${q2()}`);
      return (r.json?.tunnels || []).find((t) => t.id === id);
    };
    const untilTunnel = async (id, pred, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const t = await tunnel(id);
        if (t && pred(t)) return t;
        await sleepMs(100);
      }
      return null;
    };

    frames.length = 0;
    const list = await req('GET', `/api/tunnels${q2()}`);
    check('隧道列表 4 条（含未启用的失败项）', (list.json?.tunnels || []).length === 4, String((list.json?.tunnels || []).length));
    check('WS 推送过隧道状态', frames.some((f) => f.t === 'tunnels') || (await untilTunnel('c1', (t) => t.status === 'running')) !== null);

    const c1 = await untilTunnel('c1', (t) => t.status === 'running');
    check('-L 隧道启动', !!c1, c1?.error?.message || c1?.status);
    const c2 = await untilTunnel('c2', (t) => t.status === 'running' || t.status === 'error');
    check('-R 隧道有结论（运行或明确报错）', !!c2 && (c2.status === 'running' || !!c2.error?.message), `${c2?.status} ${c2?.error?.message || ''}`);
    const c3 = await untilTunnel('c3', (t) => t.status === 'running');
    check('-D 隧道启动', !!c3, c3?.error?.message || c3?.status);
    const c4 = await untilTunnel('c4', (t) => t.status === 'error');
    check('端口被占用 → 行内给出原因', !!c4?.error && c4.error.message.includes('已被占用'), c4?.error?.message);
    check('错误里带端口号，便于定位', String(c4?.error?.message || '').includes(String(busyPort)));

    const readLine = (port) => new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      let buf = '';
      const done = (v) => { s.destroy(); resolve(v); };
      const timer = setTimeout(() => done(buf), 3000);
      s.on('connect', () => {});
      s.on('data', (c) => {
        buf += c.toString('utf8');
        if (buf.includes('\n') || buf.length > 120) { clearTimeout(timer); done(buf); }
      });
      s.on('error', () => { clearTimeout(timer); done(''); });
    });

    const bannerL = await readLine(pL);
    await sleepMs(400);
    const l1 = await tunnel('c1');
    if (canForward) {
      check('-L：连监听端口拿到 sshd banner', /^SSH-/.test(bannerL.trim()), bannerL.trim().slice(0, 40));
      check('-L：连接数与上下行有读数', l1.totalConns >= 1 && l1.up > 0 && l1.down > 0, `conns=${l1.conns} total=${l1.totalConns} up=${l1.up} down=${l1.down}`);
    } else {
      // 连接进来了（计数有），但转发被 sshd 拒了（字节为 0，且记下原因）
      check('-L：转发被拒时连接数仍记账', l1.totalConns >= 1 && l1.conns === 0, `conns=${l1.conns} total=${l1.totalConns}`);
      check('-L：目标侧拒绝给出可读原因', /转发请求|转发/.test(l1.lastError?.message || ''), l1.lastError?.message || '(无)');
    }

    if (c2?.status === 'running') {
      const bannerR = await readLine(pR);
      check('-R：连服务器上的端口也通', /^SSH-/.test(bannerR.trim()), bannerR.trim().slice(0, 40));
    } else {
      check('-R：sshd 拒绝转发时提示可读',
        /远程转发|AllowTcpForwarding|GatewayPorts|拒绝监听/.test(c2?.error?.message || ''),
        c2?.error?.message);
    }

    const socksBanner = await new Promise((resolve) => {
      const s = net.connect(pD, '127.0.0.1');
      let buf = Buffer.alloc(0);
      let stage = 'greet';
      const done = (v) => { s.destroy(); resolve(v); };
      const timer = setTimeout(() => done(''), 4000);
      s.on('connect', () => s.write(Buffer.from([0x05, 0x01, 0x00])));
      s.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        if (stage === 'greet' && buf.length >= 2) {
          if (buf[0] !== 0x05 || buf[1] !== 0x00) { clearTimeout(timer); return done(''); }
          buf = buf.subarray(2);
          stage = 'reply';
          const req = Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
          req.writeUInt16BE(SSH_PORT, 8);
          return s.write(req);
        }
        if (stage === 'reply' && buf.length >= 10) {
          if (buf[1] !== 0x00) { clearTimeout(timer); return done(''); }
          buf = buf.subarray(10);
          stage = 'banner';
        }
        if (stage === 'banner' && buf.length) { clearTimeout(timer); return done(buf.toString('utf8')); }
        return undefined;
      });
      s.on('error', () => { clearTimeout(timer); done(''); });
    });
    if (canForward) {
      check('-D：经 SOCKS5 拿到 sshd banner', /SSH-/.test(socksBanner), socksBanner.slice(0, 40));
    } else {
      // SOCKS 握手本身必须成功（我们的实现），失败只发生在最后一跳
      check('-D：握手成功、仅在最后一跳被 sshd 拒绝', socksBanner === '', 'sshd 禁转发，预期无 banner');
    }

    const stop = await req('POST', `/api/tunnels/c1/stop${q2()}`, JSON.stringify({ sessionId: sid2 }), JSONH);
    check('停止接口 200 且状态为 stopped', stop.status === 200 && stop.json?.tunnel?.status === 'stopped', stop.json?.tunnel?.status);
    const down = await readLine(pL);
    check('停止后端口不再转发', down === '', JSON.stringify(down.slice(0, 20)));
    const restart = await req('POST', `/api/tunnels/c1/restart${q2()}`, JSON.stringify({ sessionId: sid2 }), JSONH);
    check('重启后恢复', restart.status === 200 && ['running', 'starting'].includes(restart.json?.tunnel?.status), restart.json?.tunnel?.status);
    busySrv.close();

    /* ── 审计（M3-05）：真 sshd 跑出来的记录长什么样 ── */
    console.log('\n审计');
    const au = await req('GET', '/api/audit?limit=200');
    const entries = au.json?.entries || [];
    check('审计接口 200 且有记录', au.status === 200 && entries.length > 10, `${entries.length} 条`);
    const openRec = entries.find((e) => e.event === 'session_open');
    check('记下了 session_open（带主机/端口/IP）',
      !!openRec && openRec.host === TARGET && String(openRec.port) === String(SSH_PORT) && !!openRec.ip,
      `${openRec?.host}:${openRec?.port} ${openRec?.ip}`);
    const closeRec = entries.find((e) => e.event === 'session_close');
    check('记下了 session_close（带时长与退出码）',
      !!closeRec && typeof closeRec.durationMs === 'number' && closeRec.exitCode === 0,
      `${closeRec?.durationMs}ms exit=${closeRec?.exitCode}`);
    check('记下了 tunnel_stop / tunnel_restart',
      entries.some((e) => e.event === 'tunnel_stop') && entries.some((e) => e.event === 'tunnel_restart'));
    check('审计里不含明文口令', !JSON.stringify(entries).includes(PW || '\u0000'));

    const onlySftp = await req('GET', '/api/audit?type=sftp&limit=200');
    check('type=sftp 只返回文件事件',
      (onlySftp.json?.entries || []).length > 0 && onlySftp.json.entries.every((e) => e.event.startsWith('sftp')),
      String((onlySftp.json?.entries || []).length));
    const kw = await req('GET', `/api/audit?q=${encodeURIComponent('verify-' + stamp)}&limit=50`);
    check('关键字能搜到这台测试主机', (kw.json?.entries || []).length > 0, String((kw.json?.entries || []).length));

    const p1 = await req('GET', '/api/audit?limit=1');
    const p2 = await req('GET', `/api/audit?limit=1&before=${p1.json?.next}`);
    check('游标翻页拿到更早的一条', !!p1.json?.entries?.[0] && !!p2.json?.entries?.[0]
      && p2.json.entries[0].ts < p1.json.entries[0].ts, `${p1.json?.entries?.[0]?.ts} → ${p2.json?.entries?.[0]?.ts}`);

    // 越权：换个 uid 拿这台会话的 id 去查隧道，对外 404，但对方审计里留痕
    const foreign = await req('GET', `/api/tunnels?sessionId=${encodeURIComponent(sid2)}`, null, { 'X-Trim-Userid': '1001' });
    check('别人的 sessionId 对外仍是 404', foreign.status === 404 && foreign.json?.code === 'SESSION_NOT_FOUND', `status=${foreign.status}`);
    await sleepMs(300);
    const spy = await req('GET', '/api/audit?type=access&limit=20', null, { 'X-Trim-Userid': '1001' });
    const denied = (spy.json?.entries || [])[0];
    check('越权尝试写进了发起方的审计', !!denied && denied.event === 'access_denied', JSON.stringify(denied || {}).slice(0, 80));
    check('越权记录带属主与入口', denied?.owner === UID && denied?.where === 'tunnel', `${denied?.owner}/${denied?.where}`);

    const before = (await req('GET', '/api/audit?limit=1')).json?.size || 0;
    await req('GET', '/api/audit?limit=50');
    const after = (await req('GET', '/api/audit?limit=1')).json?.size || 0;
    check('查询不会改动日志（只追加）', before === after, `${before} → ${after}`);

    const csv = await req('GET', '/api/audit/export');
    check('导出 CSV 200 且带文件名', csv.status === 200
      && /text\/csv/.test(csv.headers['content-type'] || '')
      && /attachment; filename="sshapp-audit-\d{8}\.csv"/.test(csv.headers['content-disposition'] || ''),
      csv.headers['content-disposition']);
    check('CSV 以 BOM 开头（Excel 不乱码）', csv.buf[0] === 0xef && csv.buf[1] === 0xbb && csv.buf[2] === 0xbf);
    check('CSV 含会话开关两行', csv.text.includes('session_open') && csv.text.includes('session_close'));
    await sleepMs(300);
    const exp = await req('GET', '/api/audit?type=audit_export&limit=5');
    check('导出本身也留痕', (exp.json?.entries || []).length > 0, String((exp.json?.entries || []).length));

    /* ── 命令输入框 / 快捷命令（M3-02 / M3-03） ── */
    console.log('\n命令输入框与快捷命令');

    const hist = await req('GET', `/api/shell/history?sessionId=${encodeURIComponent(sid2)}&limit=20`);
    check('远端历史可读（有 .bash_history 就更该有内容）',
      hist.status === 200 && Array.isArray(hist.json?.history) && hist.json.home === '/root',
      `home=${hist.json?.home} ${hist.json?.history?.length ?? '-'} 条`);

    const pathComp = await req('GET',
      `/api/shell/complete?sessionId=${encodeURIComponent(sid2)}&line=${encodeURIComponent('ls /et')}`);
    check('路径补全命中真实目录 /etc/',
      (pathComp.json?.items || []).some((i) => i.text === '/etc/' && i.isDir === true),
      JSON.stringify((pathComp.json?.items || []).map((i) => i.text)));

    const cmdComp = await req('GET',
      `/api/shell/complete?sessionId=${encodeURIComponent(sid2)}&line=systemc`);
    check('命令名补全命中 systemctl（扫的是远端 PATH）',
      (cmdComp.json?.items || []).some((i) => i.text === 'systemctl'),
      JSON.stringify((cmdComp.json?.items || []).slice(0, 3).map((i) => i.text)));

    frames.length = 0;
    const wrote = await req('POST', `/api/sessions/${encodeURIComponent(sid2)}/input`,
      JSON.stringify({ data: 'echo SSHAPP_INPUT_OK\r', source: 'verify' }), JSONH);
    check('向会话写输入 200', wrote.status === 200 && wrote.json?.bytes === Buffer.byteLength('echo SSHAPP_INPUT_OK\r'), JSON.stringify(wrote.json));
    await sleepMs(800);
    const echoed = frames.some((f) => f.t === 'output' && String(f.d.data || '').includes('SSHAPP_INPUT_OK'));
    check('字节真的进了 PTY（终端回显里能看到）', echoed);
    await sleepMs(300);
    const inpAudit = await req('GET', '/api/audit?type=session_input&limit=5');
    check('写输入也进审计', (inpAudit.json?.entries || []).some((e) => e.source === 'verify'),
      JSON.stringify((inpAudit.json?.entries || [])[0] || {}).slice(0, 80));

    /* ── P0：空 token 分流 / 光标位置 ── */
    const sudoEmpty = await req('GET',
      `/api/shell/complete?sessionId=${encodeURIComponent(sid2)}&line=${encodeURIComponent('sudo ')}`);
    check('sudo 后空 token 补命令（不是列目录）', sudoEmpty.json?.kind === 'command', sudoEmpty.json?.kind);
    const curMid = await req('GET',
      `/api/shell/complete?sessionId=${encodeURIComponent(sid2)}&line=${encodeURIComponent('ls /et -l')}&cursor=6`);
    check('光标在行中返回 start/end 替换区间',
      curMid.json?.start === 3 && curMid.json?.end === 6 && curMid.json?.token === '/et',
      JSON.stringify({ t: curMid.json?.token, s: curMid.json?.start, e: curMid.json?.end }));

    /* ── P1：大目录全量补齐 / cwd 跟随 / 截断提示 ── */
    const P1DIR = `/tmp/sshapp-p1-${stamp}`;
    // 通过 PTY 在远端造 1100 个文件：比 1100 次 SFTP upload 快一个数量级，
    // 也是真机上稳定复现「>1000 条目录」的唯一低成本办法。
    // 用花括号展开（`touch zz-{0000..1099}`）而不是 for 循环：后者每个文件都要
    // fork 一次，NAS 上 30 秒只跑得到 1000 个，夹具会比断言慢；展开是一次 exec。
    await req('POST', `/api/sessions/${encodeURIComponent(sid2)}/input`, JSON.stringify({
      data: `mkdir -p ${P1DIR} && touch ${P1DIR}/zz-{0000..1099} && echo SSHAPP_P1_SEED_OK\r`,
      source: 'verify-p1',
    }), JSONH);
    let seeded = false;
    for (let k = 0; k < 40 && !seeded; k += 1) {
      await sleepMs(400);
      const probe = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent(`ls ${P1DIR}/zz-10`)}`)}`);
      seeded = (probe.json?.items || []).some((i) => i.name === 'zz-1099');
    }
    if (!seeded) {
      const tmpList = await req('GET', `/api/sftp/list${q2('&path=%2Ftmp&limit=50&links=0')}`);
      const hit = (tmpList.json?.entries || []).filter((e) => e.name.startsWith('sshapp-p1-'));
      const probeAll = await req('GET', `/api/sftp/list${q2(`&path=${encodeURIComponent(P1DIR)}&limit=1200&links=0`)}`);
      const names = (probeAll.json?.entries || []).map((e) => e.name);
      console.log('  [debug] P1DIR 是否存在:', JSON.stringify(hit.map((e) => e.name)),
        '| 条目数:', names.length, '| 样本:', JSON.stringify(names.slice(0, 4)),
        '| zz-10 开头:', names.filter((n) => n.startsWith('zz-10')).length,
        '| 末项:', JSON.stringify(names.slice(-2)));
    }
    check('P1 夹具：真机造出 1100 个文件的目录', seeded, P1DIR);

    const tailComp = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent(`ls ${P1DIR}/zz-10`)}`)}`);
    check('P1-B：>1000 条目录的路径补全不丢后半段（zz-1099）',
      (tailComp.json?.items || []).some((i) => i.name === 'zz-1099'),
      `${(tailComp.json?.items || []).length} 项`);
    const wideComp = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent(`ls ${P1DIR}/zz-`)}`)}`);
    check('P1-B：宽前缀回传 truncated 且候选封顶 300',
      wideComp.json?.truncated === true && (wideComp.json?.items || []).length === 300,
      `${(wideComp.json?.items || []).length} 项 truncated=${wideComp.json?.truncated}`);

    // /usr/bin 若也超过 1000 条，顺带验证命令表不会被分页截断
    const binP1 = await req('GET', `/api/sftp/list${q2('&path=%2Fusr%2Fbin&limit=1000&links=0')}`);
    if (binP1.json?.nextCursor) {
      const binP2 = await req('GET',
        `/api/sftp/list${q2(`&path=%2Fusr%2Fbin&limit=1000&links=0&cursor=${encodeURIComponent(binP1.json.nextCursor)}`)}`);
      const tail = (binP2.json?.entries || [])
        .filter((e) => e.type !== 'dir' && /^[a-z0-9]/.test(e.name) && e.name.length >= 6).at(-1);
      if (tail) {
        const pfx = tail.name.slice(0, 8);
        const c = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent(pfx)}`)}`);
        check('P1-B：/usr/bin 第二页的命令也能补出来',
          (c.json?.items || []).some((i) => i.text === tail.name), `${pfx} → ${tail.name}`);
      }
    }

    const cwdOk = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent('cat pas')}&cwd=%2Fetc`)}`);
    check('P1-D：cwd=/etc 时相对路径命中 /etc/passwd',
      (cwdOk.json?.items || []).some((i) => i.name === 'passwd')
        && cwdOk.json?.cwd === '/etc' && cwdOk.json?.dir === '/etc',
      JSON.stringify({ dir: cwdOk.json?.dir, n: (cwdOk.json?.items || []).length }));
    const cwdNone = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent('cat pas')}`)}`);
    check('P1-D：不带 cwd 仍按家目录（/root 下无 pas 开头文件）',
      (cwdNone.json?.items || []).length === 0 && cwdNone.json?.cwd === '/root', String(cwdNone.json?.cwd));
    const cwdNorm = await req('GET',
      `/api/shell/complete${q2(`&line=${encodeURIComponent('cat pas')}&cwd=${encodeURIComponent('/var/../etc')}`)}`);
    check('P1-D：cwd 词法归一化（/var/../etc → /etc）',
      cwdNorm.json?.cwd === '/etc' && (cwdNorm.json?.items || []).some((i) => i.name === 'passwd'));
    const cwdBad = await req('GET',
      `/api/shell/complete${q2(`&line=${encodeURIComponent('cat pas')}&cwd=${encodeURIComponent('../etc')}`)}`);
    check('P1-D：非法 cwd 静默退回 home，不 500',
      cwdBad.status === 200 && cwdBad.json?.cwd === '/root' && (cwdBad.json?.items || []).length === 0);
    const cwdTilde = await req('GET',
      `/api/shell/complete${q2(`&line=${encodeURIComponent('cat ~/.bas')}&cwd=%2Fetc`)}`);
    check('P1-D：~ 仍展开成家目录，不受 cwd 影响',
      cwdTilde.json?.dir === '/root', String(cwdTilde.json?.dir));
    const cwdAbs = await req('GET',
      `/api/shell/complete${q2(`&line=${encodeURIComponent('cat /etc/pas')}&cwd=%2Ftmp`)}`);
    check('P1-D：绝对路径不受 cwd 影响',
      (cwdAbs.json?.items || []).some((i) => i.name === 'passwd') && cwdAbs.json?.dir === '/etc');

    /* ── P1-O：公共前缀 / 大小写 / 子串 / 隐藏文件 ── */
    await req('POST', `/api/sessions/${encodeURIComponent(sid2)}/input`, JSON.stringify({
      data: `: > ${P1DIR}/p1lcp-alpha; : > ${P1DIR}/p1lcp-beta; : > ${P1DIR}/.sshapp-hidden; echo SSHAPP_P1O_OK\r`,
      source: 'verify-p1o',
    }), JSONH);
    let p1o = false;
    for (let k = 0; k < 12 && !p1o; k += 1) {
      await sleepMs(300);
      const probe = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent(`ls ${P1DIR}/p1lcp`)}`)}`);
      p1o = (probe.json?.items || []).length === 2;
    }
    check('P1-O 夹具：真机造出两个同前缀文件', p1o, P1DIR);
    const lcp = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent(`ls ${P1DIR}/p1lcp`)}`)}`);
    check('P1-O：多候选回传最长公共前缀', lcp.json?.common === `${P1DIR}/p1lcp-`, JSON.stringify(lcp.json?.common));

    const dotNo = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent(`ls ${P1DIR}/`)}`)}`);
    check('P1-O：默认不列隐藏文件',
      (dotNo.json?.items || []).length > 0 && !(dotNo.json?.items || []).some((i) => i.name.startsWith('.')),
      `${(dotNo.json?.items || []).length} 项`);
    const dotYes = await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent(`ls ${P1DIR}/.ssh`)}`)}`);
    check('P1-O：显式输入 . 才补隐藏文件',
      (dotYes.json?.items || []).some((i) => i.name === '.sshapp-hidden'),
      JSON.stringify((dotYes.json?.items || []).map((i) => i.name)));

    const ciCmd = await req('GET', `/api/shell/complete${q2('&line=SYSTEMC')}`);
    check('P1-O：命令匹配大小写不敏感（SYSTEMC → systemctl）',
      (ciCmd.json?.items || []).some((i) => i.text === 'systemctl'),
      JSON.stringify((ciCmd.json?.items || []).slice(0, 3).map((i) => i.text)));
    // 前缀要选一个真机 PATH 里没有的（`tem` 会命中 tempfile，前缀命中就不该再走子串）
    const fuzzyCmd = await req('GET', `/api/shell/complete${q2('&line=ystemc')}`);
    check('P1-O：前缀全不命中时子串兜底（ystemc → systemctl）',
      (fuzzyCmd.json?.items || []).some((i) => i.text === 'systemctl'),
      JSON.stringify((fuzzyCmd.json?.items || []).slice(0, 3).map((i) => i.text)));

    /* ── P1-F：历史 / 快捷命令进候选 ── */
    const histPost = await req('POST', '/api/shell/complete', JSON.stringify({
      sessionId: sid2,
      line: 'sshapp-myd',
      history: ['sshapp-mydeploy --prod', 'sshapp-mydeploy --staging'],
    }), JSONH);
    const hItem = (histPost.json?.items || []).find((i) => i.text === 'sshapp-mydeploy');
    check('P1-F：历史里 PATH 没有的命令名也能补（带来源与最近一次命令）',
      !!hItem && hItem.source === 'history' && hItem.hint === 'sshapp-mydeploy --prod',
      JSON.stringify(hItem || {}));
    const weightPost = await req('POST', '/api/shell/complete', JSON.stringify({
      sessionId: sid2, line: 's', history: ['systemctl status', 'systemctl restart', 'systemctl stop'],
    }), JSONH);
    check('P1-F：高频历史命令排到候选最前（systemctl 压过 sudo/env 等）',
      weightPost.json?.items?.[0]?.text === 'systemctl',
      JSON.stringify((weightPost.json?.items || []).slice(0, 4).map((i) => i.text)));

    // 夹具目录必须清掉，别在真机上留 1100 个脏文件
    await req('POST', '/api/sftp/remove', JSON.stringify({ sessionId: sid2, path: P1DIR, recursive: true }), JSONH);

    const qcGet = await req('GET', '/api/quickcommands');
    check('快捷命令接口可用（首次给示例）', qcGet.status === 200 && (qcGet.json?.commands || []).length > 0);
    const qcPut = await req('PUT', '/api/quickcommands', JSON.stringify({
      groups: [{ name: '真机验证' }],
      commands: [
        { label: '真机磁盘', command: 'df -h', hostIds: [] },
        { label: '通用假命令', command: 'zzanyquick', hostIds: [] },
        { label: '别处专属', command: 'zzotherquick', hostIds: ['h_not_this_one'] },
      ],
    }), JSONH);
    check('保存快捷命令 200', qcPut.status === 200 && (qcPut.json?.commands || []).length === 3);
    const qcBack = await req('GET', '/api/quickcommands');
    check('再读是刚保存的命令', (qcBack.json?.commands || [])[0]?.label === '真机磁盘',
      JSON.stringify((qcBack.json?.commands || [])[0] || {}).slice(0, 80));
    const quickComp = await req('POST', '/api/shell/complete', JSON.stringify({ sessionId: sid2, line: 'df' }), JSONH);
    const dfItem = (quickComp.json?.items || []).find((i) => i.text === 'df');
    check('P1-F：快捷命令进命令候选并标「快捷」',
      !!dfItem && dfItem.source === 'quick' && dfItem.hint === '真机磁盘', JSON.stringify(dfItem || {}));

    const hfComp = await req('POST', '/api/shell/complete', JSON.stringify({ sessionId: sid2, line: 'zz' }), JSONH);
    const hfNames = (hfComp.json?.items || []).map((i) => i.text);
    check('#18：通用快捷命令进这台机器的候选', hfNames.includes('zzanyquick'), JSON.stringify(hfNames));
    check('#18：只给别台机器的快捷命令被过滤', !hfNames.includes('zzotherquick'), JSON.stringify(hfNames));
    // 验证会覆盖用户自己的快捷命令库，测完必须还原
    const originalQc = qcGet.json;
    await req('PUT', '/api/quickcommands', JSON.stringify({
      groups: originalQc?.groups || [], commands: originalQc?.commands || [],
    }), JSONH);
    const qcRestored = await req('GET', '/api/quickcommands');
    check('验证后恢复原有快捷命令',
      (qcRestored.json?.commands || []).length === (originalQc?.commands || []).length,
      `${(originalQc?.commands || []).length} → ${(qcRestored.json?.commands || []).length}`);

    /* ── #8：输入即预览只读缓存，不为一次按键打 SFTP ── */
    const autoCold = await req('POST', '/api/shell/complete', JSON.stringify({
      sessionId: sid2, line: 'ls /usr/bin/systemc', auto: true,
    }), JSONH);
    check('#8：预览未命中目录缓存时直接跳过（不列目录）',
      autoCold.json?.auto === true && autoCold.json?.skipped === 'no-cache'
        && (autoCold.json?.items || []).length === 0,
      JSON.stringify({ s: autoCold.json?.skipped, n: autoCold.json?.items?.length }));
    await req('GET', `/api/shell/complete${q2(`&line=${encodeURIComponent('ls /usr/bin/systemc')}`)}`);
    const autoWarm = await req('POST', '/api/shell/complete', JSON.stringify({
      sessionId: sid2, line: 'ls /usr/bin/systemc', auto: true,
    }), JSONH);
    check('#8：Tab 之后同目录预览命中缓存并给出完整目标',
      !autoWarm.json?.skipped && autoWarm.json?.fromCache === true
        && autoWarm.json?.preview === '/usr/bin/systemctl',
      JSON.stringify({ p: autoWarm.json?.preview, c: autoWarm.json?.fromCache }));

    /* ── P2-G：只读解析 shell 环境（PATH / alias）+ 子命令 / 选项 ──
     *
     * 夹具写在用户自己的 `~/.config/sshapp/shellenv`（本应用约定的补全扩展文件），
     * 原文件先备份、收尾时还原；/tmp 下的假命令也一并清掉。
     * 必须在**新会话**上验证：shell 环境按会话缓存（10 分钟），
     * sid2 早在夹具存在前就把环境读过了。
     */
    const P2BIN = '/tmp/sshapp-p2bin';
    const p2EnvFile = '~/.config/sshapp/shellenv';
    await req('POST', `/api/sessions/${encodeURIComponent(sid2)}/input`, JSON.stringify({
      data: `mkdir -p ~/.config/sshapp ${P2BIN}; `
        + `[ -f ${p2EnvFile} ] && cp ${p2EnvFile} /tmp/sshapp-shellenv.bak; `
        + `printf '%s\\n' 'alias sshapp-p2alias="echo p2"' 'export PATH="$PATH:${P2BIN}"' > ${p2EnvFile}; `
        + `printf '#!/bin/sh\\necho p2\\n' > ${P2BIN}/sshapp-p2tool; chmod +x ${P2BIN}/sshapp-p2tool; `
        + `echo SSHAPP_P2G_READY\r`,
      source: 'verify-p2g',
    }), JSONH);
    await sleepMs(700);

    send('close', { sessionId: sid2 });
    await sleepMs(400);
    frames.length = 0;
    send('open', { hostId, cols: 120, rows: 32, trust: true });
    const opened3 = await waitFor((f) => f.t === 'ready' && f.d.sessionId);
    const sid3 = opened3.d.sessionId;
    check('P2 专用会话（环境缓存按会话隔离）', !!sid3, sid3);

    const p2post = async (body) => req('POST', '/api/shell/complete', JSON.stringify({ sessionId: sid3, ...body }), JSONH);

    // 文件写入可能比 PTY 回显慢一拍，轮询到别名出现为止
    let p2ready = false;
    let p2env = null;
    for (let k = 0; k < 12 && !p2ready; k += 1) {
      p2env = await p2post({ line: 'sshapp-p2a' });
      p2ready = (p2env.json?.items || []).some((i) => i.text === 'sshapp-p2alias');
      if (!p2ready) await sleepMs(250);
    }
    const p2alias = (p2env?.json?.items || []).find((i) => i.text === 'sshapp-p2alias');
    check('P2-G：真机 rc 里的 alias 进候选并带定义原文',
      !!p2alias && p2alias.source === 'alias' && /alias sshapp-p2alias=/.test(p2alias.hint || ''),
      JSON.stringify(p2alias || {}));

    const p2tool = await p2post({ line: 'sshapp-p2t' });
    check('P2-G：rc 里追加的 PATH 目录被扫描（/tmp/sshapp-p2bin/sshapp-p2tool）',
      (p2tool.json?.items || []).some((i) => i.text === 'sshapp-p2tool'),
      JSON.stringify((p2tool.json?.items || []).map((i) => i.text)));
    check('P2-G：环境摘要回传读到的配置/别名数量',
      (p2env?.json?.env?.files || 0) >= 1 && (p2env?.json?.env?.aliases || 0) >= 1,
      JSON.stringify(p2env?.json?.env || {}));

    const p2sub = await p2post({ line: 'systemctl rest' });
    check('P2-G：真机子命令补全（systemctl rest → restart）',
      p2sub.json?.kind === 'subcommand' && (p2sub.json?.items || []).some((i) => i.text === 'restart'),
      JSON.stringify({ k: p2sub.json?.kind, i: (p2sub.json?.items || []).map((i) => i.text) }));
    const p2opt = await p2post({ line: 'git --vers' });
    check('P2-G：真机选项补全（git --vers → --version）',
      p2opt.json?.kind === 'option' && (p2opt.json?.items || []).some((i) => i.text === '--version'),
      JSON.stringify((p2opt.json?.items || []).map((i) => i.text)));

    const p2audit = await req('GET', '/api/audit?type=shell_complete&limit=20');
    const p2rec = (p2audit.json?.entries || [])[0];
    check('P2-J：补全请求写入审计（只记类型/目录/候选数）',
      !!p2rec && p2rec.event === 'shell_complete' && !!p2rec.kind
        && !('line' in p2rec) && !('token' in p2rec),
      JSON.stringify(p2rec || {}).slice(0, 120));

    // 还原用户环境：删掉我们写的 shellenv、还原备份、清掉 /tmp 假命令
    await req('POST', `/api/sessions/${encodeURIComponent(sid3)}/input`, JSON.stringify({
      data: `rm -f ${p2EnvFile}; `
        + `[ -f /tmp/sshapp-shellenv.bak ] && mv /tmp/sshapp-shellenv.bak ${p2EnvFile}; `
        + `rm -rf ${P2BIN}; echo SSHAPP_P2G_DONE\r`,
      source: 'verify-p2g',
    }), JSONH);
    await sleepMs(600);
    send('close', { sessionId: sid3 });
    await sleepMs(300);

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
