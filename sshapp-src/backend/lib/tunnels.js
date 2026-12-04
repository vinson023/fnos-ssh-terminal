// 端口转发隧道：-L 本地 / -R 远程 / -D 动态（SOCKS5）。
//
// 隧道是会话的附属品：随会话启动，随会话断开消失。这份文件同时是**运行态**的
// 唯一来源（M3-04）：每条隧道记录状态、连接数、上下行字节与最后一次错误，
// 由页面轮询 + WS 推送展示。
//
// 一条设计上的坚持：错误分两种，不能混。
//   · fatal（status=error）：监听没起来（端口被占用、没有权限、目标地址不合法）。
//     这条隧道根本没在工作，行里必须红着，用户要做的是改配置或换端口。
//   · lastError：隧道在跑，但最近一次连接失败了（目标拒绝连接、超时）。
//     不能把整条隧道标成错误——它还能接下一个连接；但也不能装作没事，
//     否则用户只会看到"运行中"却怎么都连不通。
import net from 'node:net';

const LOOPBACK = '127.0.0.1';

export const KIND_TEXT = { local: '本地转发', remote: '远程转发', dynamic: '动态代理' };

/* ───────────────────────── 错误翻译 ─────────────────────────
 * 把 errno 翻成人话，并且**指明是哪一侧**出的问题：说"端口被占用"而不说
 * 是监听端口还是目标端口，用户第一反应一定是去改错的那一个。
 */
const LISTEN_ERRNO = {
  EADDRINUSE: (h, p) => `监听端口 ${p} 已被占用（${h}），换一个端口，或先停掉占用的进程`,
  EACCES: (h, p) => `没有权限监听 ${h}:${p}，1024 以下的端口需要特权`,
  EADDRNOTAVAIL: (h) => `监听地址 ${h} 在本机不存在`,
  EAFNOSUPPORT: (h) => `监听地址 ${h} 的协议族不被支持`,
  EMFILE: () => '本机打开的文件描述符太多，请稍后再试',
  ENFILE: () => '系统文件描述符耗尽，请稍后再试',
  EINVAL: (h, p) => `监听地址不合法：${h}:${p}`,
};

const TARGET_ERRNO = {
  ECONNREFUSED: (h, p) => `目标 ${h}:${p} 拒绝连接（服务没起来，或端口不对）`,
  EHOSTUNREACH: (h) => `目标主机 ${h} 不可达`,
  ENETUNREACH: () => '目标网络不可达',
  ETIMEDOUT: () => '连接目标超时',
  ENOTFOUND: (h) => `目标域名 ${h} 解析失败`,
  EAI_AGAIN: (h) => `目标域名 ${h} 暂时解析不了`,
  ECONNRESET: () => '连接被目标重置',
  EPIPE: () => '连接已被目标关闭',
  EACCES: () => '目标拒绝了这个连接',
};

/**
 * @param {Error & {code?: string}} err
 * @param {object} spec 隧道配置
 * @param {'listen'|'target'} side 出问题的一侧
 * @returns {{code: string, message: string}}
 */
export function explainTunnelError(err, spec = {}, side = 'listen') {
  const raw = String(err?.code || '');
  const msg = String(err?.message || '');
  const host = side === 'listen' ? (spec.listenHost || LOOPBACK) : (spec.targetHost || '目标');
  const port = side === 'listen' ? spec.listenPort : spec.targetPort;
  const table = side === 'listen' ? LISTEN_ERRNO : TARGET_ERRNO;

  // 远程转发（-R）：sshd 没能替我们监听，只回一句 "Unable to bind to host:port"。
  // 原因可能是端口被占，也可能是 GatewayPorts/AllowTcpForwarding 的限制——两个都写出来。
  if (/unable to bind to/i.test(msg)) {
    return {
      code: 'TUNNEL_BIND_REFUSED',
      message: `远端服务器拒绝监听 ${host}:${port}（端口被占用，或 sshd 禁止远程转发）`,
    };
  }
  // sshd 侧的拒绝不是 errno：sshd_config 里 AllowTcpForwarding no 时，
  // 客户端只会收到一条 "administratively prohibited"，翻不出来用户就永远在猜。
  if (/administratively prohibited|open failed|channel open failure|forwarding.*(denied|disabled)/i.test(msg)) {
    return {
      code: 'TUNNEL_REFUSED',
      message: '服务器拒绝了转发请求（sshd 的 AllowTcpForwarding / GatewayPorts 限制）',
    };
  }
  const fn = table[raw];
  return {
    code: raw || 'TUNNEL_FAILED',
    message: fn ? fn(host, port) : (msg || '隧道启动失败'),
  };
}

/* ───────────────────────── 单条隧道 ───────────────────────── */

let adhocSeq = 0;

/** 计数方向约定：上行 = 请求方向（监听端 → 目标），下行 = 响应方向（目标 → 监听端） */
function bridge(a, b, t) {
  let closed = false;
  const bye = () => {
    if (closed) return;
    closed = true;
    a.destroy();
    b.destroy();
  };
  a.on('data', (c) => { t.up += c.length; });
  b.on('data', (c) => { t.down += c.length; });
  a.pipe(b);
  b.pipe(a);
  a.on('close', bye);
  b.on('close', bye);
  a.on('error', bye);
  b.on('error', bye);
}

/**
 * 建一条隧道（不自动启动）。
 * @param {import('ssh2').Client} client 已登录的 SSH 连接
 * @param {object} spec {kind, listenHost, listenPort, targetHost, targetPort, disabled}
 * @param {{id?:string, origin?:'config'|'adhoc', onEvent?:Function}} opts
 */
export function createTunnel(client, spec, opts = {}) {
  const t = {
    id: opts.id || `a${++adhocSeq}`,
    origin: opts.origin === 'config' ? 'config' : 'adhoc',
    kind: ['local', 'remote', 'dynamic'].includes(spec?.kind) ? spec.kind : 'local',
    spec: {
      kind: spec?.kind,
      listenHost: spec?.listenHost || '',
      listenPort: Number(spec?.listenPort) || 0,
      targetHost: spec?.targetHost || '',
      targetPort: Number(spec?.targetPort) || 0,
      disabled: spec?.disabled === true,
    },
    client,
    status: 'disabled',
    error: null,
    lastError: null,
    conns: 0,
    total: 0,
    up: 0,
    down: 0,
    startedAt: null,
    boundPort: 0,
    server: null,
    socks: new Set(),
    detach: null,
    emit: typeof opts.onEvent === 'function' ? opts.onEvent : () => {},
    generation: 0, // 让「上一轮启动」的迟到回调失效（stop 后 start 的经典竞态）
  };

  t.listenHost = t.spec.listenHost || LOOPBACK;
  t.listen = `${t.listenHost}:${t.spec.listenPort}`;
  t.target = t.kind === 'dynamic' ? 'SOCKS5 动态代理' : `${t.spec.targetHost}:${t.spec.targetPort}`;
  t.where = t.kind === 'remote' ? '服务器' : '本机';
  t.describe = t.kind === 'dynamic'
    ? `SOCKS5 ${t.where} ${t.listen}`
    : `${t.where} ${t.listen} → ${t.target}`;

  /** 致命错误：这条隧道下来了，行要红 */
  t.fail = (err, side = 'listen') => {
    const info = explainTunnelError(err, t.spec, side);
    t.error = info;
    t.status = 'error';
    t.startedAt = null;
    t.closeListener();
    for (const s of t.socks) s.destroy();
    t.socks.clear();
    t.conns = 0;
    t.emit();
  };

  /** 单次连接失败：隧道还活着，只是这一次没成 */
  t.note = (err, side = 'target') => {
    t.lastError = explainTunnelError(err, t.spec, side);
    t.lastErrorAt = Date.now();
    t.emit();
  };

  t.closeListener = () => {
    if (t.detach) {
      try { t.detach(); } catch { /* ignore */ }
      t.detach = null;
    }
    if (t.server) {
      try { t.server.close(); } catch { /* ignore */ }
      t.server = null;
    }
  };

  t.onSock = (sock) => {
    t.conns += 1;
    t.total += 1;
    t.socks.add(sock);
    let counted = false;
    const done = () => {
      if (counted) return;
      counted = true;
      t.socks.delete(sock);
      t.conns = Math.max(0, t.conns - 1);
      t.emit();
    };
    sock.on('close', done);
    sock.on('error', done);
    t.emit();
    return done;
  };

  t.ready = () => {
    t.status = 'running';
    t.error = null;
    t.lastError = null;
    t.startedAt = Date.now();
    t.emit();
  };

  t.startLocal = () => {
    const gen = t.generation;
    const srv = net.createServer((sock) => {
      if (gen !== t.generation) { sock.destroy(); return; }
      t.onSock(sock);
      t.client.forwardOut(
        sock.remoteAddress || LOOPBACK,
        sock.remotePort || 0,
        t.spec.targetHost,
        t.spec.targetPort,
        (err, stream) => {
          if (gen !== t.generation) { sock.destroy(); stream?.destroy?.(); return; }
          if (err) {
            t.note(err, 'target');
            sock.destroy();
            return;
          }
          bridge(sock, stream, t);
          t.emit();
        },
      );
    });
    srv.on('error', (e) => {
      if (gen !== t.generation) return;
      t.fail(e, 'listen');
    });
    srv.on('listening', () => {
      if (gen !== t.generation) return;
      const addr = srv.address();
      t.boundPort = addr && typeof addr === 'object' ? addr.port : t.spec.listenPort;
      t.ready();
    });
    t.server = srv;
    srv.listen(t.spec.listenPort, t.listenHost);
  };

  t.startRemote = () => {
    const gen = t.generation;
    const wantHost = t.listenHost;
    const wantPort = t.spec.listenPort;

    const onTcp = (info, accept, reject) => {
      if (Number(info.destPort) !== Number(wantPort)) return reject();
      let stream;
      try {
        stream = accept();
      } catch {
        return undefined;
      }
      const sock = net.connect(t.spec.targetPort, t.spec.targetHost);
      t.onSock(sock);
      sock.on('connect', () => {
        if (gen !== t.generation) { sock.destroy(); stream.destroy?.(); return; }
        bridge(stream, sock, t);
      });
      sock.on('error', (e) => {
        if (gen !== t.generation) return;
        t.note(e, 'target');
        stream.destroy?.();
      });
      return undefined;
    };

    t.client.on('tcp connection', onTcp);
    t.detach = () => {
      try { t.client.off('tcp connection', onTcp); } catch { /* ignore */ }
      try { t.client.unforwardIn(wantHost, wantPort, () => {}); } catch { /* ignore */ }
    };

    try {
      t.client.forwardIn(wantHost, wantPort, (err, port) => {
        if (gen !== t.generation) return;
        if (err) {
          t.fail(err, 'listen');
          return;
        }
        if (Number.isFinite(port) && port > 0) t.boundPort = port;
        t.ready();
      });
    } catch (e) {
      t.fail(e, 'listen');
    }
  };

  t.startDynamic = () => {
    const gen = t.generation;
    const srv = net.createServer((sock) => {
      if (gen !== t.generation) { sock.destroy(); return; }
      t.onSock(sock);
      let stage = 'greet';
      let buf = Buffer.alloc(0);
      let done = false;

      const abort = (code) => {
        done = true;
        sock.off('data', onData);
        try { sock.write(Buffer.from([0x05, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); } catch { /* ignore */ }
        sock.end();
      };

      const onData = (chunk) => {
        if (done) return;
        buf = Buffer.concat([buf, chunk]);

        if (stage === 'greet') {
          if (buf.length < 2) return;
          const n = buf[1];
          if (buf.length < 2 + n) return;
          buf = buf.subarray(2 + n);
          sock.write(Buffer.from([0x05, 0x00])); // 不要求认证
          stage = 'request';
        }

        if (stage !== 'request') return;
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x01) return abort(0x07); // 只支持 CONNECT

        const atyp = buf[3];
        let need = 4;
        let host;
        if (atyp === 0x01) {
          need += 4 + 2;
          if (buf.length < need) return undefined;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return undefined;
          const len = buf[4];
          need += 1 + len + 2;
          if (buf.length < need) return undefined;
          host = buf.subarray(5, 5 + len).toString('utf8');
        } else if (atyp === 0x04) {
          need += 16 + 2;
          if (buf.length < need) return undefined;
          const b = buf.subarray(4, 20);
          const parts = [];
          for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16));
          host = parts.join(':');
        } else {
          return abort(0x08);
        }

        const port = buf.readUInt16BE(need - 2);
        const rest = buf.subarray(need);
        done = true;
        sock.off('data', onData);

        t.client.forwardOut(LOOPBACK, 0, host, port, (err, stream) => {
          if (gen !== t.generation) { sock.destroy(); stream?.destroy?.(); return; }
          if (err) {
            t.note(err, 'target');
            abort(0x05);
            return;
          }
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          if (rest.length) stream.write(rest);
          bridge(sock, stream, t);
          t.emit();
        });
        return undefined;
      };

      sock.on('data', onData);
    });
    srv.on('error', (e) => {
      if (gen !== t.generation) return;
      t.fail(e, 'listen');
    });
    srv.on('listening', () => {
      if (gen !== t.generation) return;
      const addr = srv.address();
      t.boundPort = addr && typeof addr === 'object' ? addr.port : t.spec.listenPort;
      t.ready();
    });
    t.server = srv;
    srv.listen(t.spec.listenPort, t.listenHost);
  };

  t.start = () => {
    if (t.status === 'running' || t.status === 'starting') return false;
    if (!t.client) {
      t.fail(new Error('SSH 连接已关闭，无法建立隧道'), 'listen');
      return false;
    }
    t.generation += 1;
    t.status = 'starting';
    t.error = null;
    t.lastError = null;
    t.lastErrorAt = null;
    t.up = 0;
    t.down = 0;
    t.conns = 0;
    t.total = 0;
    t.boundPort = t.spec.listenPort;
    t.emit();
    try {
      if (t.kind === 'local') t.startLocal();
      else if (t.kind === 'remote') t.startRemote();
      else t.startDynamic();
    } catch (e) {
      t.fail(e, 'listen');
    }
    return true;
  };

  t.stop = () => {
    if (t.status === 'stopped' || t.status === 'disabled') {
      // 已经停了：仍然清一次资源，避免 start 抛错后留下的半成品
      t.closeListener();
      return;
    }
    t.generation += 1; // 让进行中的 forwardIn / listen 回调作废
    t.status = 'stopped';
    t.startedAt = null;
    t.closeListener();
    for (const s of t.socks) s.destroy();
    t.socks.clear();
    t.conns = 0;
    t.emit();
  };

  t.restart = () => {
    t.stop();
    return t.start();
  };

  t.snapshot = () => ({
    id: t.id,
    kind: t.kind,
    kindText: KIND_TEXT[t.kind],
    origin: t.origin,
    where: t.where,
    listen: `${t.listenHost}:${t.boundPort || t.spec.listenPort}`,
    target: t.target,
    describe: t.describe,
    status: t.status,
    error: t.error,
    lastError: t.lastError,
    lastErrorAt: t.lastErrorAt || null,
    conns: t.conns,
    totalConns: t.total,
    up: t.up,
    down: t.down,
    startedAt: t.startedAt,
    uptimeMs: t.startedAt ? Date.now() - t.startedAt : 0,
    spec: { ...t.spec },
  });

  return t;
}

/**
 * 按主机配置建一组隧道。**包括 disabled 的**：运行态页面要能看到
 * 「这条配了但没开」，才能就地打开，而不是回连接设置里翻。
 * @returns {Array<ReturnType<typeof createTunnel>>}
 */
export function startTunnels(client, specs, onEvent) {
  const list = [];
  for (const [i, spec] of (specs || []).entries()) {
    const t = createTunnel(client, spec, { id: `c${i + 1}`, origin: 'config', onEvent });
    list.push(t);
    if (!spec?.disabled) t.start();
  }
  return list;
}

export function stopTunnels(list) {
  for (const t of list || []) {
    try { t.stop(); } catch { /* ignore */ }
  }
}
