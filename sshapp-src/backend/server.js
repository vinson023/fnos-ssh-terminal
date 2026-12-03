// fnOS SSH 应用 · 后端入口（P0-4 端到端验证版）
// 契约见 docs/02-接口与数据模型.md：WS 子协议 sshapp.v1
import http from 'node:http';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import express from 'express';
import { WebSocketServer } from 'ws';

import { PORT, HOST, SOCKET_PATH, WEB_ROOT, DATA_ROOT, RUNTIME, PLATFORM, userFiles } from './lib/paths.js';
import { readJson, writeJson, withLock } from './lib/store.js';
import { SecretStore } from './lib/secrets.js';
import { KnownHosts } from './lib/hostkey.js';
import { openShell, connectClient, SshError } from './lib/sshsession.js';
import { normalizeHostInput, publicHost, effectiveTerminal } from './lib/hostmodel.js';
import { openTransport } from './lib/netproxy.js';
import { startTunnels, stopTunnels } from './lib/tunnels.js';
import { collect as collectMonitor } from './lib/monitor.js';

const PROTO = 'sshapp.v1';
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ───────────────────────── 用户上下文 ───────────────────────── */

const ctxCache = new Map();
function ctxFor(uid) {
  const key = String(uid || 'poc');
  if (ctxCache.has(key)) return ctxCache.get(key);
  const files = userFiles(key);
  const ctx = {
    uid: key,
    files,
    secrets: new SecretStore(files.masterKey, files.secrets),
    knownHosts: new KnownHosts(files.knownHosts),
    sessions: new Map(),
    // 「记住密码」关闭时，凭据只留在内存，进程退出即丢
    mem: new Map(),
  };
  ctxCache.set(key, ctx);
  return ctx;
}

/* ─────────────── 凭据读写（落盘 vs 仅内存） ─────────────── */

function memOf(ctx, id) {
  return ctx.mem.get(id) || {};
}

function setMem(ctx, id, field, value) {
  ctx.mem.set(id, { ...memOf(ctx, id), [field]: value });
}

function dropMem(ctx, id, field) {
  const m = ctx.mem.get(id);
  if (!m) return;
  delete m[field];
  if (!Object.keys(m).length) ctx.mem.delete(id);
}

/** 从内存与密钥库同时删除 */
async function evictSecret(ctx, id, field) {
  dropMem(ctx, id, field);
  if (await ctx.secrets.get(id, field)) await ctx.secrets.set(id, field, '');
}

/** 落盘 → 内存：删掉密文，但本进程内仍可继续用 */
async function evictToMemory(ctx, id, field) {
  const v = await ctx.secrets.get(id, field);
  if (!v) return;
  setMem(ctx, id, field, v);
  await ctx.secrets.set(id, field, '');
}

/**
 * 凭据策略的唯一出口（别在别处再写一遍）：
 *   记住    → 进密钥库（加密落盘），清掉内存副本；
 *   不记住  → 只进内存，并删除库里已有的旧密文；
 *   不记住且本次没提交新值 → 把库里那份「搬」到内存再删盘：
 *   既满足「不落盘」，又不会把已保存的连接当场弄坏（进程重启后需重新输入）。
 * 切换认证方式时，另一种方式留下的凭据全部清除，避免幽灵凭据。
 *
 * 历史缺陷：私钥曾无视 remember 直接落盘，与本函数第一行注释的承诺相反。
 */
async function applyCredentials(ctx, id, rec, body) {
  const remember = !rec.noRememberPassword;
  const str = (k) => (typeof body[k] === 'string' ? body[k] : '');

  const keep = async (field, value) => {
    if (value) {
      if (remember) {
        await ctx.secrets.set(id, field, value);
        dropMem(ctx, id, field);
      } else {
        setMem(ctx, id, field, value);
        if (await ctx.secrets.get(id, field)) await ctx.secrets.set(id, field, '');
      }
      return;
    }
    if (!remember) await evictToMemory(ctx, id, field);
  };

  const proxy = body.proxy;
  if (proxy && (proxy.kind === 'socks5' || proxy.kind === 'http')) {
    await keep('proxyPassword', typeof proxy.password === 'string' ? proxy.password : '');
  } else {
    await evictSecret(ctx, id, 'proxyPassword');
  }

  if (rec.auth === 'key') {
    await keep('privateKey', str('privateKey'));
    await keep('passphrase', str('passphrase'));
    await evictSecret(ctx, id, 'password');
  } else {
    await keep('password', str('password'));
    await evictSecret(ctx, id, 'privateKey');
    await evictSecret(ctx, id, 'passphrase');
  }
}

async function credentialsFor(ctx, rec) {
  const mem = memOf(ctx, rec.id);
  const stored = {
    password: await ctx.secrets.get(rec.id, 'password'),
    passphrase: await ctx.secrets.get(rec.id, 'passphrase'),
    privateKey: await ctx.secrets.get(rec.id, 'privateKey'),
  };
  return {
    password: mem.password || stored.password || '',
    passphrase: mem.passphrase || stored.passphrase || '',
    // 私钥同样支持「仅内存」，与密码策略保持一致
    privateKey: mem.privateKey || stored.privateKey || '',
  };
}

async function listHosts(ctx) {
  const db = await readJson(ctx.files.hosts, { version: 1, hosts: [] });
  const out = [];
  for (const rec of db.hosts) out.push(await publicHostOf(ctx, rec));
  return out;
}

// 凭据是否存在只有密钥库知道，hosts.json 里不存这两个标志位
async function publicHostOf(ctx, rec) {
  const cred = await credentialsFor(ctx, rec).catch(() => ({}));
  return publicHost({
    ...rec,
    hasPassword: !!(cred.password || ctx.mem.get(rec.id)?.password),
    hasKey: !!cred.privateKey,
  });
}

async function getHost(ctx, id) {
  const db = await readJson(ctx.files.hosts, { version: 1, hosts: [] });
  return db.hosts.find((h) => h.id === id) || null;
}

async function audit(ctx, entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), uid: ctx.uid, ...entry }) + '\n';
  await fsp.mkdir(path.dirname(ctx.files.audit), { recursive: true, mode: 0o700 });
  await fsp.appendFile(ctx.files.audit, line, { mode: 0o600 });
}

/* ───────────────────────── 出站管控 ───────────────────────── */

function ipToLong(ip) {
  return ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
}
function inCidr(ip, cidr) {
  const [net, bits] = cidr.split('/');
  const mask = bits === '0' ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (ipToLong(ip) & mask) === (ipToLong(net) & mask);
}
async function assertEgressAllowed(target) {
  if (!RUNTIME.egress.denyPublic) return;
  let ip = target;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    try {
      ip = (await dns.lookup(target)).address;
    } catch {
      return; // 解析失败交给 SSH 层报错
    }
  }
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return; // IPv6 暂不校验
  const ok = RUNTIME.egress.allowCidrs.some((c) => inCidr(ip, c));
  if (!ok) {
    throw new SshError('EGRESS_DENIED', `目标地址 ${ip} 不在允许的出站网段内（默认禁公网）`, { ip });
  }
}

/* ───────────────────────── HTTP ───────────────────────── */

const app = express();
app.use(express.json({ limit: '256kb' }));

function uidOf(req) {
  return req.get('X-Trim-Userid') || req.get('x-trim-userid') || 'poc';
}

app.get(['/api/health', '/app/sshapp/api/health'], (req, res) => {
  res.json({
    ok: true,
    app: 'sshapp',
    version: '0.1.0-poc',
    node: process.version,
    platform: PLATFORM,
    proto: PROTO,
    dataRoot: DATA_ROOT,
  });
});

app.get(['/api/hosts', '/app/sshapp/api/hosts'], async (req, res) => {
  res.json({ hosts: await listHosts(ctxFor(uidOf(req))) });
});

app.post(['/api/hosts', '/app/sshapp/api/hosts'], async (req, res) => {
  const ctx = ctxFor(uidOf(req));
  const body = req.body || {};
  const parsed = normalizeHostInput(body);
  if (!parsed.ok) {
    const first = Object.values(parsed.errors)[0];
    return res.status(400).json({ code: 'BAD_REQUEST', message: first, fields: parsed.errors });
  }

  const id = `h_${randomBytes(4).toString('hex')}`;
  const rec = {
    id,
    ...parsed.host,
    name: parsed.host.name || `${parsed.host.username}@${parsed.host.host}`,
    createdAt: new Date().toISOString(),
  };

  await withLock(ctx.files.hosts, async () => {
    const db = await readJson(ctx.files.hosts, { version: 1, hosts: [] });
    db.hosts.push(rec);
    await writeJson(ctx.files.hosts, db);
  });

  await applyCredentials(ctx, id, rec, body);
  await audit(ctx, { event: 'host_created', hostId: id, host: rec.host, port: rec.port, auth: rec.auth });
  res.json({ host: await publicHostOf(ctx, rec) });
});

app.put(['/api/hosts/:id', '/app/sshapp/api/hosts/:id'], async (req, res) => {
  const ctx = ctxFor(uidOf(req));
  const id = req.params.id;
  const body = req.body || {};

  // 先取旧记录：编辑时允许沿用已保存的私钥，也允许保留原来的 keyPath
  const before = (await readJson(ctx.files.hosts, { version: 1, hosts: [] })).hosts.find((h) => h.id === id);
  if (!before) return res.status(404).json({ code: 'NOT_FOUND', message: '主机不存在' });

  const parsed = normalizeHostInput(body, { hasExistingKey: !!(await credentialsFor(ctx, before).catch(() => ({}))).privateKey });
  if (!parsed.ok) {
    const first = Object.values(parsed.errors)[0];
    return res.status(400).json({ code: 'BAD_REQUEST', message: first, fields: parsed.errors });
  }
  if (!parsed.host.keyPath && before.auth === 'key' && before.keyPath) {
    parsed.host.keyPath = before.keyPath;
  }

  let rec = null;
  await withLock(ctx.files.hosts, async () => {
    const db = await readJson(ctx.files.hosts, { version: 1, hosts: [] });
    const i = db.hosts.findIndex((h) => h.id === id);
    if (i < 0) return;
    rec = {
      ...db.hosts[i],
      ...parsed.host,
      name: parsed.host.name || `${parsed.host.username}@${parsed.host.host}`,
    };
    db.hosts[i] = rec;
    await writeJson(ctx.files.hosts, db);
  });

  if (!rec) return res.status(404).json({ code: 'NOT_FOUND', message: '主机不存在' });

  // 认证方式切换后，另一侧的残留凭据由 applyCredentials 统一清理（含内存）
  await applyCredentials(ctx, id, rec, body);
  await audit(ctx, { event: 'host_updated', hostId: id, host: rec.host, port: rec.port });
  res.json({ host: await publicHostOf(ctx, rec) });
});

app.delete(['/api/hosts/:id', '/app/sshapp/api/hosts/:id'], async (req, res) => {
  const ctx = ctxFor(uidOf(req));
  const id = req.params.id;
  await withLock(ctx.files.hosts, async () => {
    const db = await readJson(ctx.files.hosts, { version: 1, hosts: [] });
    db.hosts = db.hosts.filter((h) => h.id !== id);
    await writeJson(ctx.files.hosts, db);
  });
  await ctx.secrets.removeHost(id);
  ctx.mem.delete(id);
  await audit(ctx, { event: 'host_deleted', hostId: id });
  res.json({ ok: true });
});

app.get(['/api/sessions', '/app/sshapp/api/sessions'], (req, res) => {
  const ctx = ctxFor(uidOf(req));
  res.json({
    sessions: [...ctx.sessions.values()].map((s) => ({
      id: s.id, hostId: s.hostId, createdAt: s.createdAt, attached: !!s.view,
    })),
  });
});

// 静态资源：同时支持根路径与网关前缀
for (const prefix of ['/', '/app/sshapp/']) {
  app.use(prefix, express.static(WEB_ROOT, { index: 'index.html', fallthrough: true }));
}

/* ───────────────────────── WebSocket ───────────────────────── */

const server = http.createServer(app);

const wss = new WebSocketServer({
  noServer: true,
  handleProtocols: (protocols) => (protocols.has(PROTO) ? PROTO : false),
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.endsWith('/ws')) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.uid = req.headers['x-trim-userid'] || 'poc';
    ws.username = req.headers['x-trim-username'] || '';
    wss.emit('connection', ws, req);
  });
});

function send(ws, t, d = {}, id) {
  if (ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify(id ? { t, id, d } : { t, d }));
}

wss.on('connection', (ws) => {
  const ctx = ctxFor(ws.uid);
  let authed = false;
  const authTimer = setTimeout(() => {
    if (!authed) ws.close(4401, 'auth timeout');
  }, 5000);

  const heartbeat = setInterval(() => send(ws, 'ping', { ts: Date.now() }), 30000);

  ws.on('message', async (raw) => {
    let frame;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      return send(ws, 'error', { code: 'BAD_FRAME', message: '不是合法 JSON' });
    }
    const { t, d = {} } = frame;
    ws.lastSeen = Date.now();

    try {
      switch (t) {
        case 'auth': {
          authed = true;
          clearTimeout(authTimer);
          if (d.sessionId) await doAttach(ws, ctx, d.sessionId, d);
          else send(ws, 'ready', { sessionId: null });
          break;
        }
        case 'open': {
          if (!authed) return ws.close(4401, 'not authenticated');
          await doOpen(ws, ctx, d);
          break;
        }
        case 'attach': {
          if (!authed) return ws.close(4401, 'not authenticated');
          await doAttach(ws, ctx, d.sessionId, d);
          break;
        }
        case 'detach': {
          const s = ctx.sessions.get(d.sessionId);
          if (s && s.view === ws) {
            s.view = null;
            send(ws, 'detached', { sessionId: s.id, reason: 'client-detach' });
          }
          break;
        }
        case 'input': {
          const s = ctx.sessions.get(d.sessionId);
          if (!s || s.view !== ws) return;
          const buf = d.encoding === 'base64' ? Buffer.from(d.data || '', 'base64') : Buffer.from(d.data || '', 'utf8');
          s.write(buf);
          break;
        }
        case 'resize': {
          const s = ctx.sessions.get(d.sessionId);
          if (!s || s.view !== ws) return;
          s.resize(Number(d.cols) || 120, Number(d.rows) || 32);
          break;
        }
        case 'close': {
          const s = ctx.sessions.get(d.sessionId);
          if (s) s.close();
          break;
        }
        case 'ping':
          send(ws, 'pong', { ts: Date.now() });
          break;
        case 'pong':
          // 客户端对心跳的应答。此前缺失该分支，导致前端回 pong 时被
          // default 判为「未知帧类型」并弹错误，属协议双端不对称。
          ws.lastPong = Date.now();
          break;
        default:
          send(ws, 'error', { code: 'UNKNOWN_FRAME', message: `未知帧类型 ${t}` });
      }
    } catch (e) {
      if (e instanceof SshError) {
        send(ws, 'error', { sessionId: d.sessionId, code: e.code, message: e.message, ...e.extra });
        if (e.code === 'SSH_HOSTKEY_UNKNOWN' || e.code === 'SSH_HOSTKEY_CHANGED') {
          send(ws, 'hostKeyVerify', {
            hostId: d.hostId,
            fingerprint: e.extra.fingerprint,
            previous: e.extra.previous,
            changed: e.code === 'SSH_HOSTKEY_CHANGED',
          });
        }
      } else {
        log('frame error', e);
        send(ws, 'error', { code: 'INTERNAL', message: e.message || String(e) });
      }
    }
  });

  ws.on('close', () => {
    clearInterval(heartbeat);
    clearTimeout(authTimer);
    // 视图断开不销毁会话：persistOnDetach 决定是否回收
    for (const s of ctx.sessions.values()) {
      if (s.view === ws) s.view = null;
    }
  });
});

/* ─────────────────── 传输层：直连 / 代理 / 跳板机 ─────────────────── */

async function proxyPasswordFor(ctx, rec) {
  const mem = ctx.mem.get(rec.id) || {};
  return mem.proxyPassword || (await ctx.secrets.get(rec.id, 'proxyPassword')) || '';
}

/**
 * 建立到目标主机的传输层。返回的 cleanup 必须由调用方在会话结束时调用，
 * 否则跳板机的 SSH 连接会一直挂着。
 */
async function resolveTransport(ctx, rec, { trust = false } = {}) {
  const p = rec.proxy;
  if (!p || !p.kind) return { sock: null, cleanup: () => {}, via: null };

  if (p.kind === 'jump') {
    const jump = await getHost(ctx, p.jumpHostId);
    if (!jump) throw new SshError('PROXY_CONFIG', '跳板机已被删除');

    const jCred = await credentialsFor(ctx, jump);

    // 跳板机自身也可以走 SOCKS5 / HTTP 代理（不支持跳板机套跳板机，避免环）
    let jumpSock = null;
    if (jump.proxy && jump.proxy.kind && jump.proxy.kind !== 'jump') {
      jumpSock = await openTransport({
        host: jump.host,
        port: jump.port,
        proxy: { ...jump.proxy, password: await proxyPasswordFor(ctx, jump) },
      });
    }

    let jClient;
    try {
      ({ client: jClient } = await connectClient({
        host: jump.host,
        port: jump.port,
        username: jump.username,
        password: jCred.password,
        privateKey: jCred.privateKey,
        passphrase: jCred.passphrase,
        knownHosts: ctx.knownHosts,
        trust,
        sock: jumpSock,
      }));
    } catch (e) {
      if (jumpSock) { try { jumpSock.destroy(); } catch { /* ignore */ } }
      if (e instanceof SshError) {
        e.message = `跳板机 ${jump.host}：${e.message}`;
      }
      throw e;
    }

    const sock = await new Promise((resolve, reject) => {
      jClient.forwardOut('127.0.0.1', 0, rec.host, rec.port, (err, stream) => {
        if (err) {
          const m = String(err.message || err);
          // ssh2 对 direct-tcpip 被拒只回 "Channel open failure: open failed"，
          // 不会点明是 AllowTcpForwarding，这里统一给出可操作的提示
          const denied = /forward|prohibit|channel open failure|open failed|administratively/i.test(m);
          reject(new SshError(
            denied ? 'PROXY_FORWARD_DENIED' : 'PROXY_JUMP_FAILED',
            denied
              ? `跳板机 ${jump.host} 拒绝转发到 ${rec.host}:${rec.port}，通常是它的 sshd 设置了 AllowTcpForwarding no`
              : `跳板机 ${jump.host}：${m}`
          ));
        } else resolve(stream);
      });
    });

    return {
      sock,
      via: `jump:${jump.host}`,
      cleanup: () => { try { jClient.end(); } catch { /* ignore */ } },
    };
  }

  const sock = await openTransport({
    host: rec.host,
    port: rec.port,
    proxy: { ...p, password: await proxyPasswordFor(ctx, rec) },
  });
  return {
    sock,
    via: `${p.kind}:${p.addr}:${p.port}`,
    cleanup: () => { try { sock.destroy(); } catch { /* ignore */ } },
  };
}

/* ─────────────────── 监控轮询 ─────────────────── */

function startMonitor(ws, session, rec) {
  const stop = () => {
    if (session.monitorTimer) {
      clearInterval(session.monitorTimer);
      session.monitorTimer = null;
    }
  };
  session.stopMonitor = stop;

  const tick = async () => {
    if (session.closed || ws.readyState !== ws.OPEN) return stop();
    try {
      const data = await collectMonitor(session.client);
      send(ws, 'monitor', { sessionId: session.id, ...data });
    } catch {
      // 采集失败不打断终端；跳板机常禁用额外通道，此时静默
    }
  };

  tick();
  session.monitorTimer = setInterval(tick, 5000);
  if (session.monitorTimer.unref) session.monitorTimer.unref();
}

async function doOpen(ws, ctx, d) {
  const host = await getHost(ctx, d.hostId);
  if (!host) throw new SshError('HOST_NOT_FOUND', `主机 ${d.hostId} 不存在`);
  if (ctx.sessions.size >= RUNTIME.maxSessionsPerUser) {
    ws.close(4429, 'too many sessions');
    return;
  }

  await assertEgressAllowed(host.host);

  const cred = await credentialsFor(ctx, host);
  if (host.auth === 'key') {
    if (!cred.privateKey) throw new SshError('SSH_NO_CREDENTIAL', '该主机还没有私钥，请先在连接设置里选择');
  } else if (!cred.password) {
    throw new SshError('SSH_NO_CREDENTIAL', '该主机还没有密码，请先在连接设置里填写');
  }

  const term = effectiveTerminal(host);
  const cols = Number(d.cols) || 120;
  const rows = Number(d.rows) || 32;

  const tr = await resolveTransport(ctx, host, { trust: d.trust === true });

  let session;
  try {
    session = await openShell({
      host: host.host,
      port: host.port,
      username: host.username,
      password: host.auth === 'key' ? undefined : cred.password,
      privateKey: host.auth === 'key' ? cred.privateKey : undefined,
      passphrase: host.auth === 'key' ? cred.passphrase : undefined,
      knownHosts: ctx.knownHosts,
      trust: d.trust === true,
      cols,
      rows,
      termType: term.termType,
      encoding: term.encoding,
      sock: tr.sock,
    });
  } catch (e) {
    tr.cleanup();
    throw e;
  }

  session.hostId = host.id;
  session.via = tr.via;
  session.cleanupTransport = tr.cleanup;
  session.tunnels = [];
  ctx.sessions.set(session.id, session);
  session.view = ws;

  session.onData((chunk) => send(ws, 'output', { sessionId: session.id, data: chunk.toString('utf8') }));
  session.onExit((code, signal) => {
    stopTunnels(session.tunnels);
    session.stopMonitor?.();
    tr.cleanup();
    send(ws, 'exit', { sessionId: session.id, code, signal });
    ctx.sessions.delete(session.id);
  });

  // 隧道：已启用的随会话启动（通知放在 ready 之后，前端此时才知道 sessionId）
  let startedTunnels = [];
  if (Array.isArray(host.tunnels) && host.tunnels.length) {
    session.tunnels = startTunnels(session.client, host.tunnels, (e) => {
      send(ws, 'tunnelError', { sessionId: session.id, message: e.message || String(e) });
    });
    startedTunnels = session.tunnels.map((t) => ({ kind: t.kind, describe: t.describe }));
  }

  // 服务器监控：noMonitor 为 true 时跳过（部分跳板机不允许额外通道）
  if (!host.noMonitor) startMonitor(ws, session, host);

  // 记录最近连接时间
  await withLock(ctx.files.hosts, async () => {
    const db = await readJson(ctx.files.hosts, { version: 1, hosts: [] });
    const i = db.hosts.findIndex((h) => h.id === host.id);
    if (i >= 0) {
      db.hosts[i].lastConnectedAt = new Date().toISOString();
      await writeJson(ctx.files.hosts, db);
    }
  }).catch(() => {});

  await audit(ctx, {
    event: 'session_open', sessionId: session.id, hostId: host.id,
    host: host.host, port: host.port, from: ws._socket?.remoteAddress || null,
    hostKey: session.hostKey, auth: host.auth, via: tr.via,
    term: term.termType, encoding: term.encoding || 'utf-8',
  });

  send(ws, 'ready', {
    sessionId: session.id,
    hostKey: { algo: 'ssh-hostkey', fingerprint: session.hostKey },
    cols,
    rows,
    term: term.termType,
    encoding: term.encoding || 'utf-8',
    via: tr.via,
  });

  if (startedTunnels.length) {
    send(ws, 'tunnels', { sessionId: session.id, tunnels: startedTunnels });
  }
}

async function doAttach(ws, ctx, sessionId, d) {
  const s = ctx.sessions.get(sessionId);
  if (!s) return ws.close(4404, 'session not found');
  if (RUNTIME.session.singleAttach && s.view && s.view !== ws) {
    send(s.view, 'detached', { sessionId, reason: 'superseded' });
    try {
      s.view.close(4409, 'superseded');
    } catch {
      /* ignore */
    }
  }
  s.view = ws;
  send(ws, 'attached', {
    sessionId,
    replay: RUNTIME.session.replayBufferKB ? s.replayText : '',
    cols: d.cols || 120,
    rows: d.rows || 32,
  });
}

/* ───────────────────────── 启动 ───────────────────────── */

function start() {
  if (SOCKET_PATH) {
    server.listen(SOCKET_PATH, () => {
      log(`listening on unix socket ${SOCKET_PATH}`);
      log(`data root: ${DATA_ROOT}`);
    });
  } else {
    server.listen(PORT, HOST, () => {
      log(`listening on http://${HOST}:${PORT}`);
      log(`data root: ${DATA_ROOT}`);
      log(`platform: ${PLATFORM} node ${process.version}`);
    });
  }
}

const shutdown = (sig) => {
  log(`received ${sig}, shutting down`);
  for (const ctx of ctxCache.values()) for (const s of ctx.sessions.values()) s.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start();
