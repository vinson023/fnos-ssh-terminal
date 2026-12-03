// 端口转发隧道：-L 本地 / -R 远程 / -D 动态（SOCKS5）。
// 已启用的隧道在会话连接时启动，会话断开时停止。
import net from 'node:net';

const LOOPBACK = '127.0.0.1';

function bindHost(t) {
  return t.listenHost || LOOPBACK;
}

/* ── -L：本机监听，由服务器连接目标 ── */
function startLocal(client, t, onError) {
  const srv = net.createServer((sock) => {
    client.forwardOut(sock.remoteAddress || LOOPBACK, sock.remotePort || 0, t.targetHost, t.targetPort, (err, stream) => {
      if (err) {
        onError?.(err);
        sock.destroy();
        return;
      }
      sock.pipe(stream).pipe(sock);
      const bye = () => { sock.destroy(); stream.destroy?.(); };
      stream.on('close', bye);
      sock.on('close', bye);
      sock.on('error', bye);
      stream.on('error', bye);
    });
  });
  srv.on('error', (e) => onError?.(e));
  srv.listen(t.listenPort, bindHost(t));
  return {
    kind: 'local',
    describe: `${bindHost(t)}:${t.listenPort} → ${t.targetHost}:${t.targetPort}`,
    close: () => srv.close(),
  };
}

/* ── -R：服务器监听，由本机连接目标 ── */
function startRemote(client, t, onError) {
  const wantHost = bindHost(t);
  const wantPort = t.listenPort;

  client.forwardIn(wantHost, wantPort, (err) => {
    if (err) onError?.(err);
  });

  const onTcp = (info, accept, reject) => {
    if (Number(info.destPort) !== Number(wantPort)) return reject();
    let stream;
    try {
      stream = accept();
    } catch {
      return;
    }
    const sock = net.connect(t.targetPort, t.targetHost);
    sock.on('connect', () => {
      sock.pipe(stream).pipe(sock);
      const bye = () => { sock.destroy(); stream.destroy?.(); };
      stream.on('close', bye);
      sock.on('close', bye);
      sock.on('error', bye);
      stream.on('error', bye);
    });
    sock.on('error', (e) => { onError?.(e); stream.destroy?.(); });
  };
  client.on('tcp connection', onTcp);

  return {
    kind: 'remote',
    describe: `服务器 ${wantHost}:${wantPort} → ${t.targetHost}:${t.targetPort}`,
    close: () => {
      client.off('tcp connection', onTcp);
      try { client.unforwardIn(wantHost, wantPort, () => {}); } catch { /* ignore */ }
    },
  };
}

/* ── -D：本机 SOCKS5 代理，由服务器连接目标 ── */
function startDynamic(client, t, onError) {
  const srv = net.createServer((sock) => {
    let stage = 'greet';
    let buf = Buffer.alloc(0);

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'greet') {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        sock.write(Buffer.from([0x05, 0x00])); // 不要求认证
        stage = 'request';
      }

      if (stage === 'request') {
        if (buf.length < 4) return;
        if (buf[0] !== 0x05 || buf[1] !== 0x01) {
          sock.write(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          sock.destroy();
          return;
        }
        const atyp = buf[3];
        let need = 4;
        let host;
        if (atyp === 0x01) {
          need += 4 + 2;
          if (buf.length < need) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4];
          need += 1 + len + 2;
          if (buf.length < need) return;
          host = buf.subarray(5, 5 + len).toString('utf8');
        } else if (atyp === 0x04) {
          need += 16 + 2;
          if (buf.length < need) return;
          const b = buf.subarray(4, 20);
          const parts = [];
          for (let i = 0; i < 16; i += 2) parts.push(b.readUInt16BE(i).toString(16));
          host = parts.join(':');
        } else {
          sock.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          sock.destroy();
          return;
        }
        const port = buf.readUInt16BE(need - 2);
        const rest = buf.subarray(need);
        stage = 'piping';
        sock.off('data', onData);

        client.forwardOut(LOOPBACK, 0, host, port, (err, stream) => {
          if (err) {
            sock.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            sock.destroy();
            onError?.(err);
            return;
          }
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          if (rest.length) stream.write(rest);
          sock.pipe(stream).pipe(sock);
          const bye = () => { sock.destroy(); stream.destroy?.(); };
          stream.on('close', bye);
          sock.on('close', bye);
          sock.on('error', bye);
          stream.on('error', bye);
        });
      }
    };

    sock.on('data', onData);
    sock.on('error', () => {});
  });

  srv.on('error', (e) => onError?.(e));
  srv.listen(t.listenPort, bindHost(t));
  return {
    kind: 'dynamic',
    describe: `SOCKS5 ${bindHost(t)}:${t.listenPort}`,
    close: () => srv.close(),
  };
}

/**
 * 按配置启动一组隧道。
 * @returns {Array<{kind:string, describe:string, close:Function}>}
 */
export function startTunnels(client, tunnels, onError) {
  const started = [];
  for (const t of tunnels || []) {
    if (t.disabled) continue;
    try {
      if (t.kind === 'local') started.push(startLocal(client, t, onError));
      else if (t.kind === 'remote') started.push(startRemote(client, t, onError));
      else if (t.kind === 'dynamic') started.push(startDynamic(client, t, onError));
    } catch (e) {
      onError?.(e);
    }
  }
  return started;
}

export function stopTunnels(list) {
  for (const t of list || []) {
    try { t.close(); } catch { /* ignore */ }
  }
}
