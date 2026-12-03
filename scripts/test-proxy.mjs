// 代理握手单测：模拟「应答与绑定地址粘在一个 TCP 包」的情况。
// 旧实现用 unshift 回填余量，在 flowing 模式下会丢包 → 握手卡死。
import net from 'node:net';
import { openTransport } from '../sshapp-src/backend/lib/netproxy.js';

function listen(handler) {
  return new Promise((resolve) => {
    const srv = net.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

const results = [];

/* ── SOCKS5：问候应答、请求应答都故意拆/粘包 ── */
async function testSocks5() {
  const { srv, port } = await listen((c) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 3) {
        buf = buf.subarray(3);
        // 拆成两个包发，模拟分片
        c.write(Buffer.from([0x05]));
        setTimeout(() => c.write(Buffer.from([0x00])), 20);
        stage = 1;
      }
      if (stage === 1 && buf.length >= 10) {
        // 应答 + 绑定地址(IPv4) + 端口 共 10 字节，一次性发出 → 必须不丢
        c.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x1f, 0x90]));
        stage = 2;
        c.write(Buffer.from('OK-SOCKS5'));
      }
    });
  });

  const sock = await openTransport({
    host: '192.0.2.10', port: 22,
    proxy: { kind: 'socks5', addr: '127.0.0.1', port },
  });
  const got = await new Promise((res) => {
    let s = '';
    sock.on('data', (d) => { s += d.toString(); if (s.includes('OK-SOCKS5')) res(s); });
    setTimeout(() => res(s || '<超时>'), 2000);
  });
  sock.destroy();
  srv.close();
  results.push(['SOCKS5 握手（分片问候 + 粘包应答）', got.includes('OK-SOCKS5'), got.slice(0, 40)]);
}

/* ── HTTP CONNECT：200 响应头与后续数据粘包 ── */
async function testHttp() {
  const { srv, port } = await listen((c) => {
    c.once('data', () => {
      c.write('HTTP/1.1 200 Connection established\r\n\r\nOK-HTTP');
    });
  });

  const sock = await openTransport({
    host: '192.0.2.10', port: 22,
    proxy: { kind: 'http', addr: '127.0.0.1', port },
  });
  const got = await new Promise((res) => {
    let s = '';
    sock.on('data', (d) => { s += d.toString(); if (s.includes('OK-HTTP')) res(s); });
    setTimeout(() => res(s || '<超时>'), 2000);
  });
  sock.destroy();
  srv.close();
  results.push(['HTTP CONNECT 握手（头与数据粘包）', got.includes('OK-HTTP'), got.slice(0, 40)]);
}

/* ── HTTP CONNECT：407 要报认证错误 ── */
async function testHttp407() {
  const { srv, port } = await listen((c) => {
    c.once('data', () => {
      c.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    });
  });
  let msg = '';
  try {
    const s = await openTransport({ host: '192.0.2.10', port: 22, proxy: { kind: 'http', addr: '127.0.0.1', port } });
    s.destroy();
  } catch (e) {
    msg = e.message;
  }
  srv.close();
  results.push(['HTTP 407 识别为认证失败', /认证失败/.test(msg), msg]);
}

/* ── SOCKS5：连接被拒（rep=5）要给出明确文案 ── */
async function testSocks5Refused() {
  const { srv, port } = await listen((c) => {
    let stage = 0;
    c.on('data', () => {
      if (stage === 0) { c.write(Buffer.from([0x05, 0x00])); stage = 1; }
      else { c.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); }
    });
  });
  let msg = '';
  try {
    const s = await openTransport({ host: '192.0.2.10', port: 22, proxy: { kind: 'socks5', addr: '127.0.0.1', port } });
    s.destroy();
  } catch (e) {
    msg = e.message;
  }
  srv.close();
  results.push(['SOCKS5 连接被拒文案', /连接被拒绝/.test(msg), msg]);
}

await testSocks5();
await testHttp();
await testHttp407();
await testSocks5Refused();

let fail = 0;
for (const [name, ok, detail] of results) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${ok ? '' : '→ ' + detail}`);
  if (!ok) fail += 1;
}
console.log(fail ? `\n${fail} 项失败` : '\n全部通过');
process.exit(fail ? 1 : 0);
