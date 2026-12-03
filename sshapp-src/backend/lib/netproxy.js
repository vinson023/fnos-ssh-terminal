// 出站连接建立：直连 / SOCKS5 / HTTP CONNECT / 跳板机（ssh -J）。
// 目标：产出一个已连通的 Duplex，交给 ssh2 的 connect({ sock }) 使用。
import net from 'node:net';
import tls from 'node:tls';
import { Duplex } from 'node:stream';
import { SshError } from './sshsession.js';

const CONNECT_TIMEOUT = 15000;

function once(emitter, event) {
  return new Promise((resolve, reject) => {
    emitter.once(event, resolve);
    emitter.once('error', reject);
  });
}

function withTimeout(promise, ms, label) {
  let timer;
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new SshError('NET_TIMEOUT', `${label} 超时`)), ms);
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

/** 建立到 host:port 的 TCP 连接。 */
function tcpConnect(host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const onErr = (e) => {
      sock.destroy();
      reject(new SshError('NET_REFUSED', `无法连接到 ${host}:${port}：${e.message}`, { host, port }));
    };
    sock.once('error', onErr);
    sock.once('connect', () => {
      sock.off('error', onErr);
      sock.setNoDelay(true);
      resolve(sock);
    });
  });
}

/**
 * 握手期用的带缓冲读取器。
 *
 * 不能用「每次读都重新挂 data 监听 + unshift 回填余量」的写法：socket 处于
 * flowing 模式时，unshift 会把余量立刻 emit 出去，而此刻新的监听还没挂上，
 * 数据就丢了 —— 代理把「请求应答」和「绑定地址」合并成一个包时必然踩到。
 * 这里改为整个握手期只挂一次监听，余量留在内部缓冲区里。
 */
function makeReader(sock) {
  let buf = Buffer.alloc(0);
  let waiter = null;
  let failure = null;

  function settle() {
    if (!waiter) return;
    if (buf.length >= waiter.n) {
      const w = waiter;
      waiter = null;
      const out = buf.subarray(0, w.n);
      buf = buf.subarray(w.n);
      w.resolve(out);
    } else if (failure) {
      const w = waiter;
      waiter = null;
      w.reject(failure);
    }
  }

  const onData = (chunk) => { buf = Buffer.concat([buf, chunk]); settle(); };
  const onErr = (e) => { failure = failure || e; settle(); };
  const onEnd = () => { failure = failure || new SshError('PROXY_PROTOCOL', '代理提前关闭了连接'); settle(); };

  sock.on('data', onData);
  sock.on('error', onErr);
  sock.on('close', onEnd);

  return {
    read(n) {
      return new Promise((resolve, reject) => {
        waiter = { n, resolve, reject };
        settle();
      });
    },
    // 握手完成：停流、摘监听，把没消费的字节交给调用方（不能 unshift，
    // Node 的 net.Socket 在 pause 之后 unshift 不会补发，数据会静默丢失）
    release() {
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('close', onEnd);
      sock.pause();
      const rest = buf;
      buf = Buffer.alloc(0);
      return rest;
    },
  };
}

/**
 * 握手时可能多读到目标的数据，用一层 Duplex 把它接在真实 socket 前面，
 * 这样 ssh2 拿到的是「完整字节流」而不是被啃掉一段的连接。
 */
function withLeftover(sock, leftover) {
  if (!leftover || leftover.length === 0) return sock;

  const d = new Duplex({
    read() { sock.resume(); },
    write(chunk, enc, cb) { sock.write(chunk, enc, cb); },
    final(cb) { sock.end(); cb(); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });

  sock.on('data', (c) => { if (!d.push(c)) sock.pause(); });
  sock.on('end', () => d.push(null));
  sock.on('error', (e) => d.destroy(e));
  sock.on('close', () => d.destroy());

  d.push(leftover);
  return d;
}

/* ───────────────────────── SOCKS5 ───────────────────────── */

async function socks5Handshake(sock, targetHost, targetPort, user, pass) {
  const rd = makeReader(sock);
  try {
    const methods = [0x00];
    if (user) methods.push(0x02);
    sock.write(Buffer.from([0x05, methods.length, ...methods]));

    const [ver, method] = await rd.read(2);
    if (ver !== 0x05) throw new SshError('PROXY_PROTOCOL', '代理不是 SOCKS5');
    if (method === 0xff) throw new SshError('PROXY_AUTH', '代理拒绝了我们支持的认证方式');

    if (method === 0x02) {
      const u = Buffer.from(user, 'utf8');
      const p = Buffer.from(pass || '', 'utf8');
      sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
      const [, status] = await rd.read(2);
      if (status !== 0x00) throw new SshError('PROXY_AUTH', '认证失败：代理用户名或密码不正确');
    }

    // 目标地址：IPv4 / IPv6 / 域名
    const isV4 = net.isIPv4(targetHost);
    const isV6 = net.isIPv6(targetHost);
    let addrBuf;
    let atyp;
    if (isV4) {
      atyp = 0x01;
      addrBuf = Buffer.from(targetHost.split('.').map(Number));
    } else if (isV6) {
      atyp = 0x04;
      const parts = expandV6(targetHost);
      addrBuf = Buffer.alloc(16);
      parts.forEach((p, i) => addrBuf.writeUInt16BE(p, i * 2));
    } else {
      atyp = 0x03;
      const name = Buffer.from(targetHost, 'utf8');
      addrBuf = Buffer.concat([Buffer.from([name.length]), name]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort);

    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrBuf, portBuf]));

    const head = await rd.read(4);
    if (head[0] !== 0x05) throw new SshError('PROXY_PROTOCOL', 'SOCKS5 应答格式错误');
    const rep = head[1];
    if (rep !== 0x00) {
      const map = {
        1: '代理内部错误',
        2: '代理规则不允许该连接',
        3: '网络不可达',
        4: '主机不可达',
        5: '连接被拒绝',
        6: 'TTL 过期',
        7: '不支持的命令',
        8: '不支持的地址类型',
      };
      throw new SshError('PROXY_REFUSED', `代理无法连接到 ${targetHost}:${targetPort}：${map[rep] || `错误码 ${rep}`}`);
    }
    // 吃掉绑定地址（域名型要先读长度字节，再把域名本身读掉）
    const atypResp = head[3];
    const addrLen = atypResp === 0x01 ? 4 : atypResp === 0x04 ? 16 : (await rd.read(1))[0];
    await rd.read(addrLen);
    await rd.read(2);
  } catch (e) {
    rd.release();
    throw e;
  }
  return rd.release();
}

function expandV6(addr) {
  const [head, tail] = addr.split('::');
  const h = head ? head.split(':').filter(Boolean) : [];
  const t = tail ? tail.split(':').filter(Boolean) : [];
  const fill = addr.includes('::') ? 8 - h.length - t.length : 0;
  const all = [...h, ...Array(fill).fill('0'), ...t];
  return all.map((x) => parseInt(x, 16));
}

/* ───────────────────────── HTTP CONNECT ───────────────────────── */

async function httpConnectHandshake(sock, targetHost, targetPort, user, pass) {
  const authority = net.isIPv6(targetHost) ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    'Proxy-Connection: keep-alive',
  ];
  if (user) {
    const token = Buffer.from(`${user}:${pass || ''}`, 'utf8').toString('base64');
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  sock.write(lines.join('\r\n') + '\r\n\r\n');

  // 读到头部结束（同样用缓冲读取器，避免 unshift 丢包）
  const rd = makeReader(sock);
  let head = Buffer.alloc(0);
  try {
    for (;;) {
      const chunk = await rd.read(1);
      head = Buffer.concat([head, chunk]);
      const idx = head.indexOf('\r\n\r\n');
      if (idx >= 0) {
        head = head.subarray(0, idx);
        break;
      }
      if (head.length > 32 * 1024) throw new SshError('PROXY_PROTOCOL', '代理响应头过长');
    }
  } catch (e) {
    rd.release();
    throw e;
  }
  const leftover = rd.release();

  const statusLine = head.toString('latin1').split('\r\n')[0];
  const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(statusLine);
  const code = m ? Number(m[1]) : 0;
  if (code === 407) throw new SshError('PROXY_AUTH', '认证失败：代理用户名或密码不正确');
  if (code !== 200) throw new SshError('PROXY_REFUSED', `代理拒绝连接（HTTP ${code}）`);
  return leftover;
}

/* ───────────────────────── 对外入口 ───────────────────────── */

/**
 * 建立到目标的连接，按 proxy 配置选择路径。
 * @param {object} o
 * @param {string} o.host 目标主机
 * @param {number} o.port 目标端口
 * @param {object|null} o.proxy { kind:'socks5'|'http'|'jump', addr, port, user, password, jump }
 * @param {object} o.deps { connectJump: async (jumpProxy) => Duplex }
 * @returns {Promise<import('node:stream').Duplex>}
 */
export async function openTransport({ host, port, proxy, deps = {} }) {
  if (!proxy || !proxy.kind) {
    return withTimeout(tcpConnect(host, port), CONNECT_TIMEOUT, `连接 ${host}:${port}`);
  }

  if (proxy.kind === 'jump') {
    if (!deps.connectJump) throw new SshError('PROXY_CONFIG', '跳板机未配置');
    const stream = await deps.connectJump(proxy);
    return stream;
  }

  const proxyPort = proxy.port || (proxy.kind === 'http' ? 8080 : 1080);
  const raw = await withTimeout(
    tcpConnect(proxy.addr, proxyPort),
    CONNECT_TIMEOUT,
    `连接代理 ${proxy.addr}:${proxyPort}`
  );

  let leftover = Buffer.alloc(0);
  try {
    if (proxy.kind === 'socks5') {
      leftover = await withTimeout(
        socks5Handshake(raw, host, port, proxy.user, proxy.password),
        CONNECT_TIMEOUT,
        'SOCKS5 握手'
      );
    } else if (proxy.kind === 'http') {
      leftover = await withTimeout(
        httpConnectHandshake(raw, host, port, proxy.user, proxy.password),
        CONNECT_TIMEOUT,
        'HTTP CONNECT 握手'
      );
    } else {
      throw new SshError('PROXY_CONFIG', `不支持的代理类型 ${proxy.kind}`);
    }
  } catch (e) {
    raw.destroy();
    if (e instanceof SshError) throw e;
    throw new SshError('PROXY_FAILED', `代理 ${proxy.addr}:${proxyPort}：${e.message}`);
  }

  return withLeftover(raw, leftover);
}

export { tcpConnect, tls };
