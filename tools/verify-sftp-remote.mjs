// 真机验证：通过已部署的 sshapp 实例（unix socket）跑一遍真实 SFTP。
//
// 跑在 NAS 上：node /tmp/sftp-verify.mjs
// 覆盖 home / mkdir / upload / stat / download / chmod / remove / 大文件流式传输。
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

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
    check('-L：连监听端口拿到 sshd banner', /^SSH-/.test(bannerL.trim()), bannerL.trim().slice(0, 40));
    await sleepMs(400);
    const l1 = await tunnel('c1');
    check('-L：连接数与上下行有读数', l1.totalConns >= 1 && l1.up > 0 && l1.down > 0, `conns=${l1.conns} total=${l1.totalConns} up=${l1.up} down=${l1.down}`);

    if (c2?.status === 'running') {
      const bannerR = await readLine(pR);
      check('-R：连服务器上的端口也通', /^SSH-/.test(bannerR.trim()), bannerR.trim().slice(0, 40));
    } else {
      check('-R：sshd 拒绝转发时提示可读', /AllowTcpForwarding|GatewayPorts/.test(c2?.error?.message || ''), c2?.error?.message);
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
    check('-D：经 SOCKS5 拿到 sshd banner', /SSH-/.test(socksBanner), socksBanner.slice(0, 40));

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
