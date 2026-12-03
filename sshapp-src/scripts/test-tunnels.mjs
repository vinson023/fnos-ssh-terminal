// 隧道运行态（M3-04）离线测试。
//
// 不连 SSH：用一个假 client 实现 forwardOut / forwardIn / tcp connection，
// 其余全部是真 TCP —— 监听、accept、桥接、字节计数都跑真套接字，
// 这样"上下行算反了""停止后连接还活着"这类问题才测得出来。
//
// 覆盖：-L / -R / -D 三类、连接数与累计、上下行方向、端口占用行内报错、
//      目标拒绝（软错误）、停止/重启/禁用、stop 断开在途连接、错误文案翻译。
'use strict';

import net from 'node:net';
import { PassThrough } from 'node:stream';
import {
  createTunnel, startTunnels, stopTunnels, explainTunnelError,
} from '../backend/lib/tunnels.js';

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(fn, ms = 2000, step = 15) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(step);
  }
  return false;
}

/* ── 测试基础设施 ─────────────────────────── */

function listen(port = 0) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

async function freePort() {
  const srv = await listen(0);
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

/** echo 服务器：原样返回，方便断言 up === down === 字节数 */
async function echoServer() {
  const srv = net.createServer((s) => {
    s.pipe(s);
    s.on('error', () => {});
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, port: srv.address().port };
}

/** 一对互相连通的真实 socket，充当 SSH 通道的两端 */
async function socketPair() {
  const srv = await listen(0);
  const port = srv.address().port;
  const a = net.connect(port, '127.0.0.1');
  const b = await new Promise((resolve) => srv.once('connection', resolve));
  // 不能 await close 回调：连接还在，Server.close 要等所有连接结束才回调
  srv.close();
  return [a, b];
}

function fakeClient({ failOut = null, failIn = null } = {}) {
  const handlers = new Map();
  const client = {
    inbound: [],
    forwardOut(srcIP, srcPort, dstHost, dstPort, cb) {
      if (failOut) {
        setImmediate(() => cb(failOut));
        return;
      }
      const stream = net.connect(dstPort, dstHost);
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        stream.off('error', onErr);
        if (err) cb(err);
        else cb(null, stream);
      };
      const onErr = (e) => done(e);
      stream.once('error', onErr);
      stream.once('connect', () => done(null));
    },
    forwardIn(host, port, cb) {
      client.inbound.push({ host, port });
      setImmediate(() => (failIn ? cb(failIn) : cb(null, port)));
    },
    unforwardIn() {},
    on(ev, fn) {
      if (!handlers.has(ev)) handlers.set(ev, new Set());
      handlers.get(ev).add(fn);
    },
    off(ev, fn) {
      handlers.get(ev)?.delete(fn);
    },
    emit(ev, ...args) {
      for (const fn of handlers.get(ev) || []) fn(...args);
    },
    count(ev) {
      return handlers.get(ev)?.size || 0;
    },
  };
  return client;
}

/** 建一条本地隧道并等它 running */
async function localRunning(spec, opts) {
  const t = createTunnel(fakeClient(), {
    kind: 'local', listenHost: '127.0.0.1', targetHost: '127.0.0.1', ...spec,
  }, opts);
  t.start();
  const ok = await until(() => t.status === 'running');
  return { t, ok };
}

/* ═══════════════ 用例 ═══════════════ */

async function main() {
  console.log('\n错误文案');
  {
    const spec = { listenHost: '127.0.0.1', listenPort: 8080, targetHost: 'db', targetPort: 5432 };
    const e1 = explainTunnelError(Object.assign(new Error('bind'), { code: 'EADDRINUSE' }), spec, 'listen');
    check('EADDRINUSE 指明监听端口', e1.message.includes('8080') && e1.message.includes('已被占用'), e1.message);

    const e2 = explainTunnelError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), spec, 'target');
    check('ECONNREFUSED 指明目标端口', e2.message.includes('5432') && e2.message.includes('拒绝'), e2.message);

    const e3 = explainTunnelError(new Error('(SSH) Channel open failure: administratively prohibited'), spec, 'listen');
    check('sshd 拒绝转发 → 提示 AllowTcpForwarding', e3.message.includes('AllowTcpForwarding'), e3.message);

    const e4 = explainTunnelError(new Error('boom'), spec, 'listen');
    check('未知错误保留原始文案', e4.message === 'boom', e4.message);
  }

  console.log('\n-L 本地转发');
  {
    const echo = await echoServer();
    const port = await freePort();
    const { t, ok } = await localRunning({ listenPort: port, targetPort: echo.port });
    check('启动后 running', ok, t.status);
    check('describe 说明两端', t.describe.includes(`127.0.0.1:${port}`) && t.describe.includes(`127.0.0.1:${echo.port}`), t.describe);

    const sock = net.connect(port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    const got = [];
    sock.on('data', (c) => got.push(c));
    sock.write('hello-tunnel');
    await until(() => got.join('') === 'hello-tunnel');
    check('数据经隧道原样往返', got.join('') === 'hello-tunnel', JSON.stringify(got.join('')));

    await until(() => t.conns === 1);
    const s1 = t.snapshot();
    check('连接数 1，累计 1', s1.conns === 1 && s1.totalConns === 1, `conns=${s1.conns} total=${s1.totalConns}`);
    check('上行字节 = 12', s1.up === 12, `up=${s1.up}`);
    check('下行字节 = 12', s1.down === 12, `down=${s1.down}`);
    check('uptime 有值', s1.uptimeMs >= 0 && !!s1.startedAt);

    // 第二条连接：累计上去，当前连接数也应是 2
    const sock2 = net.connect(port, '127.0.0.1');
    await new Promise((r) => sock2.once('connect', r));
    await until(() => t.conns === 2);
    check('第二条连接 conns=2 total=2', t.conns === 2 && t.total === 2, `conns=${t.conns} total=${t.total}`);

    sock.destroy();
    await until(() => t.conns === 1);
    check('断开一条后 conns 回到 1', t.conns === 1, `conns=${t.conns}`);

    // 停止：监听关闭 + 在途连接被断开
    let closed = false;
    sock2.on('close', () => { closed = true; });
    t.stop();
    await until(() => closed || t.conns === 0);
    check('停止后在途连接被断开', closed || t.conns === 0);
    check('状态变成 stopped', t.status === 'stopped', t.status);
    check('连接数归零', t.conns === 0, `conns=${t.conns}`);

    const again = net.connect(port, '127.0.0.1');
    const refused = await new Promise((r) => {
      again.once('error', () => r(true));
      again.once('connect', () => r(false));
    });
    again.destroy();
    check('停止后端口不再监听', refused);

    // 重启：流量重新计数，端口重新可用
    t.restart();
    const back = await until(() => t.status === 'running');
    check('重启后 running', back, t.status);
    check('重启后流量归零', t.snapshot().up === 0 && t.snapshot().down === 0);
    const sock3 = net.connect(port, '127.0.0.1');
    const up3 = await new Promise((r) => {
      sock3.once('connect', () => r(true));
      sock3.once('error', () => r(false));
    });
    sock3.destroy();
    check('重启后可以重新连上', up3);

    t.stop();
    echo.srv.close();
  }

  console.log('\n端口被占用：写进这一行的错误');
  {
    const busy = await listen(0);
    const port = busy.address().port;
    const t = createTunnel(fakeClient(), {
      kind: 'local', listenHost: '127.0.0.1', listenPort: port, targetHost: '127.0.0.1', targetPort: 22,
    });
    t.start();
    const ok = await until(() => t.status === 'error');
    check('状态 error', ok, t.status);
    check('错误码 EADDRINUSE', t.snapshot().error?.code === 'EADDRINUSE', t.snapshot().error?.code);
    check('错误文案包含端口号', (t.snapshot().error?.message || '').includes(String(port)));
    check('describe 仍可读（便于用户定位是哪条）', t.describe.includes(String(port)));
    t.stop();
    busy.close();
  }

  console.log('\n目标拒绝：软错误，不把隧道标红');
  {
    const port = await freePort();
    const dead = await freePort(); // 没有任何人监听
    const { t } = await localRunning({ listenPort: port, targetPort: dead });
    const sock = net.connect(port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    await until(() => !!t.snapshot().lastError, 3000);
    const s = t.snapshot();
    check('隧道仍是 running', s.status === 'running', s.status);
    check('lastError 记录拒绝原因', (s.lastError?.message || '').includes('拒绝'), s.lastError?.message);
    check('fatal error 为空', !s.error);
    sock.destroy();
    t.stop();
  }

  console.log('\n-D 动态代理（SOCKS5）');
  {
    const echo = await echoServer();
    const port = await freePort();
    const t = createTunnel(fakeClient(), { kind: 'dynamic', listenHost: '127.0.0.1', listenPort: port });
    t.start();
    check('启动后 running', await until(() => t.status === 'running'), t.status);

    const sock = net.connect(port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));

    // 握手：VER=5, NMETHODS=1, NOAUTH
    sock.write(Buffer.from([0x05, 0x01, 0x00]));
    await until(() => chunks.length >= 1);
    check('SOCKS5 握手回 05 00', Buffer.from(chunks[0]).subarray(0, 2).equals(Buffer.from([0x05, 0x00])));

    // CONNECT 127.0.0.1:echoPort
    const req = Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
    req.writeUInt16BE(echo.port, 8);
    chunks.length = 0;
    sock.write(req);
    await until(() => chunks.length >= 1);
    const reply = Buffer.from(chunks[0]);
    check('CONNECT 请求被接受（REP=0）', reply[0] === 0x05 && reply[1] === 0x00, reply.subarray(0, 2).toString('hex'));

    chunks.length = 0;
    sock.write('socks-data');
    await until(() => chunks.join('') === 'socks-data');
    check('经代理往返数据', chunks.join('') === 'socks-data', JSON.stringify(chunks.join('')));
    await until(() => t.up >= 10 && t.down === 10);
    const s = t.snapshot();
    check('代理流量计入上下行', s.up >= 10 && s.down === 10, `up=${s.up} down=${s.down}`);
    check('只算业务数据，不算握手', s.down === 10, `down=${s.down}`);

    sock.destroy();
    t.stop();
    echo.srv.close();
  }

  console.log('\n-R 远程转发');
  {
    const echo = await echoServer();
    const port = await freePort();
    const client = fakeClient();
    const t = createTunnel(client, {
      kind: 'remote', listenHost: '127.0.0.1', listenPort: port, targetHost: '127.0.0.1', targetPort: echo.port,
    });
    t.start();
    check('forwardIn 被调用', await until(() => client.inbound.length === 1), JSON.stringify(client.inbound));
    check('状态 running', await until(() => t.status === 'running'), t.status);

    const [chanA, chanB] = await socketPair();
    const accepted = [];
    const info = { destPort: port, destIP: '127.0.0.1' };
    client.emit('tcp connection', info, () => {
      accepted.push(1);
      return chanA;
    }, () => accepted.push(0));
    await until(() => accepted.length === 1);
    check('同端口的连接被 accept', accepted[0] === 1);

    const reply = [];
    chanB.on('data', (c) => reply.push(c));
    chanB.write('reverse-ok');
    await until(() => reply.join('') === 'reverse-ok');
    check('远端进来的数据被送到目标并原样返回', reply.join('') === 'reverse-ok', JSON.stringify(reply.join('')));

    await until(() => t.conns === 1);
    const s = t.snapshot();
    check('远程隧道计入连接数与上下行', s.conns === 1 && s.up === 10 && s.down === 10, `conns=${s.conns} up=${s.up} down=${s.down}`);
    check('监听位置标为服务器', s.where === '服务器', s.where);

    // 别的端口不该被这条隧道接走
    let other = null;
    client.emit('tcp connection', { destPort: port + 1 }, () => { other = 'accepted'; }, () => { other = 'rejected'; });
    check('其他端口的连接被 reject', other === 'rejected', String(other));

    t.stop();
    check('停止后不再监听 tcp connection', client.count('tcp connection') === 0, String(client.count('tcp connection')));
    chanA.destroy();
    chanB.destroy();
    echo.srv.close();
  }

  console.log('\n-R 建立失败（sshd 拒绝 / 端口冲突）');
  {
    const port = await freePort();
    const client = fakeClient({
      failIn: Object.assign(new Error('(SSH) Channel open failure: administratively prohibited'), { code: 'SSH_OPEN_FAILED' }),
    });
    const t = createTunnel(client, {
      kind: 'remote', listenHost: '127.0.0.1', listenPort: port, targetHost: '127.0.0.1', targetPort: 22,
    });
    t.start();
    await until(() => t.status === 'error');
    check('forwardIn 失败 → error', t.status === 'error', t.status);
    check('文案提示 AllowTcpForwarding', (t.error?.message || '').includes('AllowTcpForwarding'), t.error?.message);
    t.stop();
  }

  console.log('\n未启用 / 启动 / 停止 的状态流转');
  {
    const port = await freePort();
    const list = startTunnels(fakeClient(), [
      { kind: 'local', listenHost: '127.0.0.1', listenPort: port, targetHost: '127.0.0.1', targetPort: 22, disabled: true },
      { kind: 'local', listenHost: '127.0.0.1', listenPort: port + 1, targetHost: '127.0.0.1', targetPort: 22 },
    ]);
    check('配置里的隧道全部建出来（含未启用）', list.length === 2, String(list.length));
    check('id 稳定为 c1/c2', list[0].id === 'c1' && list[1].id === 'c2', `${list[0].id},${list[1].id}`);
    check('禁用的保持 disabled', list[0].status === 'disabled', list[0].status);
    check('启用的在启动中或已运行', ['starting', 'running'].includes(list[1].status), list[1].status);

    list[0].start();
    check('就地把未启用的打开', await until(() => list[0].status === 'running'), list[0].status);

    stopTunnels(list);
    check('全部停止', list.every((t) => t.status === 'stopped'), list.map((t) => t.status).join(','));
    // 幂等：再 stop 一次不该炸
    stopTunnels(list);
    check('重复停止不抛错', true);
  }

  console.log('\n关闭中的竞态');
  {
    const port = await freePort();
    const t = createTunnel(fakeClient(), {
      kind: 'local', listenHost: '127.0.0.1', listenPort: port, targetHost: '127.0.0.1', targetPort: 22,
    });
    t.start();
    t.stop(); // listen 回调还没来就停
    await sleep(120);
    check('stop 后迟到的 listening 不会把状态改回 running', t.status === 'stopped', t.status);
    check('端口确实没有留下监听', await (async () => {
      const s = net.connect(port, '127.0.0.1');
      const bad = await new Promise((r) => {
        s.once('connect', () => r(false));
        s.once('error', () => r(true));
      });
      s.destroy();
      return bad;
    })());

    const t2 = createTunnel(fakeClient(), {
      kind: 'local', listenHost: '127.0.0.1', listenPort: await freePort(), targetHost: '127.0.0.1', targetPort: 22,
    });
    check('新建的 id 不与配置冲突', /^a\d+$/.test(t2.id), t2.id);
  }

  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} 通过`);
  if (bad.length) {
    console.log('失败：');
    for (const r of bad) console.log(' ·', r.name);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
