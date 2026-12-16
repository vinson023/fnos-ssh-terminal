// fnOS SSH 应用 · 后端入口（P0-4 端到端验证版）
// 契约见 docs/02-接口与数据模型.md：WS 子协议 sshapp.v1
import http from 'node:http';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { readFileSync, constants as fsConstants } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import express from 'express';
import { WebSocketServer } from 'ws';

import {
  PORT, HOST, SOCKET_PATH, WEB_ROOT, DATA_ROOT, RUNTIME, PLATFORM, userFiles, isValidUid,
} from './lib/paths.js';
import { readJson, writeJson, withLock } from './lib/store.js';
import { SecretStore } from './lib/secrets.js';
import { KnownHosts } from './lib/hostkey.js';
import { openShell, connectClient, SshError } from './lib/sshsession.js';
import {
  normalizeHostInput, publicHost, effectiveTerminal, normalizeTunnelSpec, tunnelSpecError, MESSAGES,
} from './lib/hostmodel.js';
import { openTransport } from './lib/netproxy.js';
import { startTunnels, stopTunnels, createTunnel } from './lib/tunnels.js';
import { collect as collectMonitor } from './lib/monitor.js';
import { reapSessions } from './lib/reaper.js';
import { describeSessions } from './lib/sessionview.js';
import { SftpService, normalizeRemotePath } from './lib/sftp.js';
import { MAX_EDIT_BYTES, createTextFile, readTextFile, writeTextFile } from './lib/editor.js';
import {
  appendAudit, appendDenied, csvHeader, csvLine, iterateAudit, queryAudit,
} from './lib/auditlog.js';
import {
  HISTORY_DEFAULT, cachedHome, commandOf, completeCommand, completePath, filterQuickForHost,
  readRemoteHistory, splitTokenAt, isCommandPosition,
} from './lib/shellkit.js';
import { readShellEnv } from './lib/shellenv.js';
import { completeArg } from './lib/complspec.js';
import {
  readQuickCommands, writeQuickCommands, sampleQuickCommands,
} from './lib/quickcmd.js';

const PROTO = 'sshapp.v1';
/** 单次导出行数上限：CSV 是给人看/给 Excel 开的，再多也不是"导出"该干的事 */
const AUDIT_EXPORT_MAX = 200000;
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ───────────────────────── 用户上下文 ───────────────────────── */

const ctxCache = new Map();

/**
 * 会话 ID → 属主 uid。ctx.sessions 是按用户分片的，拿别人的 sessionId
 * 去查只会得到「不存在」，无从区分「真不存在」和「越权试探」。多存这一张
 * 全局表（只存 id → uid，不含任何业务数据）就是为了把后者记下来。
 */
const sessionOwner = new Map();

function ctxFor(uid) {
  const key = String(uid || '');
  if (!isValidUid(key)) throw new SshError('BAD_UID', '用户标识不合法');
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

/**
 * 审计落盘。失败只打日志不抛：写不进审计（磁盘满、权限）不该让用户的
 * 文件传到一半就断，但必须在服务日志里留下痕迹，否则"审计静默失效"
 * 比没有审计更危险。
 */
async function audit(ctx, entry) {
  try {
    await appendAudit(ctx.files.audit, ctx.uid, entry);
  } catch (e) {
    log(`⚠️  审计写入失败：${e.message}`, JSON.stringify(entry).slice(0, 200));
  }
}

/** 无法归属到具体用户的拒绝事件（身份缺失 / 非法 uid）。 */
async function auditDenied(entry) {
  try {
    await appendDenied(path.join(DATA_ROOT, 'denied.log'), entry);
  } catch (e) {
    log(`⚠️  拒绝事件写入失败：${e.message}`);
  }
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
// 编辑器保存走的是 JSON 里的整段文本（上限 2 MiB），比全局 256kb 宽。
// 必须挂在全局 parser 之前：express.json 解析过一次后会打 _body 标记，
// 后面的 parser 直接跳过——挂在路由上等于没生效，用户只会收到 413。
app.use(
  [
    '/api/sftp/write-text',
    '/app/sshapp/api/sftp/write-text',
    '/api/sftp/create-text',
    '/app/sshapp/api/sftp/create-text',
  ],
  express.json({ limit: Math.ceil((MAX_EDIT_BYTES * 2.2) / 1024) + 'kb' })
);
app.use(express.json({ limit: '256kb' }));

/**
 * 身份解析：只信网关注入的 X-Trim-Userid。
 *
 * 旧实现缺失时回落到 'poc'（fail-open）——任何能直连 18080 的人都能拿到
 * poc 账号的全部主机与凭据，属越权。现在分两种监听方式：
 *
 *   unix socket（生产）：对端只能是本机进程，网关万一漏传头也不至于整站不可用，
 *                        退回匿名用户并打一次告警；
 *   TCP（本机调试）    ：默认一律 401，必须显式 ALLOW_ANON=1 才放开，
 *                        因为此时任何 LAN 内的人都能直连。
 *
 * 返回 { uid } 或 { error }；同时做白名单校验，避免 uid 参与路径拼接时穿越。
 */
let warnedMissingUid = false;
function resolveIdentity(headers) {
  const raw = headers['x-trim-userid'];
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const uid = String(raw).trim();
    return isValidUid(uid) ? { uid } : { error: 'BAD_UID' };
  }
  if (RUNTIME.auth.allowAnon) return { uid: RUNTIME.auth.anonUid, anon: true };
  if (SOCKET_PATH) {
    if (!warnedMissingUid) {
      warnedMissingUid = true;
      log(`⚠️  未收到 X-Trim-Userid，按「${RUNTIME.auth.anonUid}」处理（unix socket 模式）；若为多用户环境请检查网关是否转发该头`);
    }
    return { uid: RUNTIME.auth.anonUid, anon: true, degraded: true };
  }
  return { error: 'NO_IDENTITY' };
}

/**
 * 审计里的"来源 IP"。经网关的 unix socket 进来时 remoteAddress 是 undefined，
 * 直接记 null 会让真机审计出现空列——按 网关头 → 对端地址 → 'unix' 依次回退。
 * 注意：只有在对端本身是 unix socket 时才信 X-Forwarded-For，普通 TCP 连接
 * 一律用内核给的对端地址，避免有人伪造头把审计指向别处。
 */
function clientIpOf(req) {
  const addr = req?.socket?.remoteAddress || '';
  if (addr && !addr.startsWith('\\0') && addr !== '::1' && addr !== '127.0.0.1') return addr;
  const h = req?.headers || {};
  const xff = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff) return xff;
  const real = String(h['x-real-ip'] || '').trim();
  if (real) return real;
  if (addr) return addr;
  return 'unix';
}

function requireIdentity(req, res, next) {
  const r = resolveIdentity(req.headers);
  if (r.error === 'BAD_UID') {
    // 记到共享的 denied.log：这时还没有可信 uid，只能记来源与原始头
    void auditDenied({
      event: 'identity_denied',
      reason: 'bad_uid',
      raw: String(req.headers['x-trim-userid'] || '').slice(0, 80),
      ip: clientIpOf(req),
      path: req.originalUrl,
    });
    return res.status(400).json({ code: 'BAD_UID', message: '用户标识不合法（仅允许字母、数字、下划线与短横线）' });
  }
  if (r.error) {
    void auditDenied({
      event: 'identity_denied',
      reason: 'no_identity',
      ip: clientIpOf(req),
      path: req.originalUrl,
    });
    return res.status(401).json({
      code: 'NO_IDENTITY',
      message: '缺少身份信息：请通过飞牛网关访问；本地调试需设置 ALLOW_ANON=1',
    });
  }
  req.uid = r.uid;
  next();
}

const APP_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
})();

// 健康检查不需要身份（也不返回任何用户数据），便于探活与排障
app.get(['/api/health', '/app/sshapp/api/health'], (req, res) => {
  res.json({
    ok: true,
    app: 'sshapp',
    // 版本号只有一处来源：package.json。写死过一次，结果线上跑的是哪个版本
    // 只能靠翻文件 md5 判断，排障时多绕一大圈。
    version: APP_VERSION,
    node: process.version,
    platform: PLATFORM,
    proto: PROTO,
    dataRoot: DATA_ROOT,
    auth: RUNTIME.auth.allowAnon ? 'anon-allowed' : 'gateway-only',
  });
});

// 其余全部 API 一律先过身份闸门
for (const prefix of ['/api', '/app/sshapp/api']) {
  app.use(prefix, requireIdentity);
}

app.get(['/api/hosts', '/app/sshapp/api/hosts'], async (req, res) => {
  res.json({ hosts: await listHosts(ctxFor(req.uid)) });
});

app.post(['/api/hosts', '/app/sshapp/api/hosts'], async (req, res) => {
  const ctx = ctxFor(req.uid);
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
  const ctx = ctxFor(req.uid);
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
  const ctx = ctxFor(req.uid);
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

/**
 * 会话列表。detach/attach 的入口——用户关掉页面后，这里的条目就是他
 * 重新回到现场的唯一线索，所以必须自解释：哪台机器、谁在看、还剩多久回收。
 */
app.get(['/api/sessions', '/app/sshapp/api/sessions'], async (req, res) => {
  const ctx = ctxFor(req.uid);
  const db = await readJson(ctx.files.hosts, { version: 1, hosts: [] }).catch(() => ({ hosts: [] }));
  const ttlMs = detachedTtlMs();
  res.json({
    sessions: describeSessions(ctx.sessions, db.hosts, { ttlMs }),
    ttlMin: Math.round(ttlMs / 60000),
  });
});

// 强制断开并销毁会话（回收器之外的手动出口）
app.delete(['/api/sessions/:id', '/app/sshapp/api/sessions/:id'], (req, res) => {
  const ctx = ctxFor(req.uid);
  const s = ctx.sessions.get(req.params.id);
  if (!s) return res.status(404).json({ code: 'SESSION_NOT_FOUND', message: '会话不存在或已结束' });
  s.close();
  res.json({ ok: true });
});

// 主动解绑视图，会话继续在 NAS 上跑（页面收起、换窗口时用）
app.post(['/api/sessions/:id/detach', '/app/sshapp/api/sessions/:id/detach'], (req, res) => {
  const ctx = ctxFor(req.uid);
  const s = ctx.sessions.get(req.params.id);
  if (!s) return res.status(404).json({ code: 'SESSION_NOT_FOUND', message: '会话不存在或已结束' });
  const view = s.view;
  releaseView(s);
  if (view) send(view, 'detached', { sessionId: s.id, reason: 'api-detach', persisted: !s.closed });
  res.json({ ok: true, persisted: !s.closed });
});

/**
 * 清会话内的只读缓存：家目录、补全目录、环境变量、命令表。
 *
 * 这几个字段的共同点是「重新算一遍就有的」——家目录是 realpath('.')、
 * 补全目录是列一次目录、环境变量是读一次 shell。清了只会让下一次补全慢几十毫秒，
 * 不碰 SSH 连接、不碰已打开的 SFTP 句柄、不动终端里已经打出来的内容。
 *
 * 什么时候会用到它：同一个会话里刚 `apt install` 了新命令、或 `source ~/.bashrc`
 * 加了 alias / PATH，希望补全**立刻**认识——不点的话要等 5～10 分钟自然过期。
 * 改文件不算：显式 Tab 永远实时列目录，只有灰字预览会晚 60 秒。
 *
 * 带 sessionId 只清那一个会话，不带则清当前用户名下全部。
 * 会话可能刚好断开，所以「找不到」不算错，返回 sessions:0。
 *
 * 界面上**没有**对应按钮：这四条缓存都是 60 秒～10 分钟量级的自愈缓存，且
 * 显式 Tab 永远实时列目录（只有灰字预览读 completeDirs），手点一下省不了多少。
 * 留着接口是给排障与 test-cache-api.mjs 用的。
 */
app.post(['/api/cache/clear', '/app/sshapp/api/cache/clear'], (req, res) => {
  const ctx = ctxFor(req.uid);
  const src = req.body && typeof req.body === 'object' ? req.body : req.query || {};
  const only = String(src.sessionId || '').trim();

  const target = only
    ? [ctx.sessions.get(only)].filter(Boolean)
    : [...ctx.sessions.values()];

  const out = { ok: true, sessions: 0, dirs: 0, cmd: 0, env: 0, home: 0 };
  for (const s of target) {
    out.sessions += 1;
    if (s.completeDirs instanceof Map) {
      out.dirs += s.completeDirs.size;
      s.completeDirs.clear();
    }
    // 命令表只要有扫过就算「清掉了」——前端据此决定提示里要不要写「命令表」。
    // 注意置空对象而不是 null：completeCommand 直接读 cache.list / cache.at，
    // 传 null 会在补全路径上抛 TypeError（那边没做空值防护）。
    if (s.cmdCache && s.cmdCache.list) out.cmd += 1;
    s.cmdCache = { at: 0, list: null };
    if (s.envCache && s.envCache.value) out.env += 1;
    s.envCache = null;
    if (s.homeCache && s.homeCache.path) out.home += 1;
    s.homeCache = null;
  }
  res.json(out);
});

/* ───────────────────────── SFTP 文件面板 ─────────────────────────
 *
 * SFTP 依附于一个已打开的 SSH 会话（sessionId），复用它的连接：既不二次
 * 认证，也不会因为翻目录把远端 sshd 的连接数耗尽。会话在 NAS 上存活时，
 * 即使浏览器已经关掉，文件操作仍可用。
 */

const SFTP_HTTP = {
  BAD_REQUEST: 400,
  SFTP_PATH_INVALID: 400,
  SFTP_BAD_CURSOR: 400,
  SFTP_IS_DIR: 400,
  SFTP_NOT_A_DIR: 400,
  SFTP_NOT_FOUND: 404,
  SESSION_NOT_FOUND: 404,
  SFTP_PERMISSION_DENIED: 403,
  SFTP_BINARY: 415,
  SFTP_BAD_ENCODING: 400,
  SFTP_EXISTS: 409,
  SFTP_CONFLICT: 409,
  SFTP_NOT_EMPTY: 409,
  SFTP_TOO_MANY: 413,
  SFTP_TOO_LARGE: 413,
  SFTP_UNSUPPORTED: 501,
  SFTP_UNAVAILABLE: 502,
  SFTP_CHANNEL_CLOSED: 502,
  SFTP_TIMEOUT: 504,
  SFTP_NO_SPACE: 507,
  SFTP_FAILED: 500,
  // 隧道（M3-04）复用同一张映射表
  TUNNEL_NOT_FOUND: 404,
  TUNNEL_CONFIG_READONLY: 400,
  TUNNEL_DUPLICATE: 409,
};

function sendSftpError(res, e) {
  // 已经在流式响应中（导出 CSV）：头都发出去了，改不了状态码，只能断开，
  // 否则浏览器会一直等一个永远不结束的响应
  if (res.headersSent) return res.destroy();
  const code = e?.code || 'SFTP_FAILED';
  const status = SFTP_HTTP[code] || 500;
  if (status >= 500) log(`sftp error ${code}:`, e?.message);
  res.status(status).json({ code, message: e?.message || 'SFTP 操作失败', ...(e?.extra || {}) });
}

// Express 4 不捕获 async handler 的拒绝；不包一层，一次远端报错就是
// unhandledRejection（Node 默认直接退出进程）。
const ah = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => sendSftpError(res, e));

/* ── 传输限额 ─────────────────────────────────────────────
 * 默认 2 GiB。不设限的话，一次误传就能把 NAS 的 SSH 通道和内存占满，
 * 而且用户要等很久才知道失败。超限在**读第一个字节之前**就拒绝。
 */
function envBytes(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}
const MAX_UPLOAD_BYTES = envBytes('SFTP_MAX_UPLOAD_BYTES', 2 * 1024 ** 3);
const MAX_DOWNLOAD_BYTES = envBytes('SFTP_MAX_DOWNLOAD_BYTES', 2 * 1024 ** 3);

/* 「下载到 NAS」的落地位置。
 *
 * 默认取自 config/resource 的 data-share（sshapp/downloads）：fnOS 安装时建好
 * /vol1/@appshare/sshapp/downloads 并授予包用户 ACL，同时把绝对路径放进
 * TRIM_DATA_SHARE_PATHS（冒号分隔）。不能再自己往 @appshare 下 mkdir——它是
 * root:root 000，而安装回调以包用户（uid=949）运行，必然 EACCES。
 * SAVE_ROOT 是允许写的天花板——dir 由前端传，不能让它变成"往 /etc 写文件"的通道。
 * 开发机（Windows/macOS）没有 /vol1，用 SSHAPP_SAVE_DIR 指到临时目录即可。
 */
const SHARE_PATHS = String(process.env.TRIM_DATA_SHARE_PATHS || '')
  .split(':').map((s) => s.trim()).filter(Boolean);
const SAVE_ROOT = path.resolve(process.env.SSHAPP_SAVE_ROOT || '/vol1/@appshare');
const SAVE_DIR = path.resolve(
  process.env.SSHAPP_SAVE_DIR || SHARE_PATHS[0] || path.join(SAVE_ROOT, 'sshapp', 'downloads'),
);
/* 兜底目录：极端情况下共享目录不可写（换机器/权限异常）时，功能不该整个坏掉——
 * 退到应用自己的数据目录，前端会把真实路径显示出来（用户仍然看得到文件在哪）。 */
const SAVE_FALLBACK = path.resolve(process.env.SSHAPP_SAVE_FALLBACK || path.join(DATA_ROOT, 'share'));

function underDir(p, root) {
  return p === root || p.startsWith(`${root}${path.sep}`);
}

function checkSaveDir(dir) {
  const p = path.resolve(String(dir || SAVE_DIR));
  if (!underDir(p, SAVE_ROOT) && !underDir(p, SAVE_FALLBACK)) {
    throw new SshError('BAD_REQUEST', `保存目录必须在 ${SAVE_ROOT} 下`, { dir: p });
  }
  return p;
}

/** 能建目录 + 能写，才算可用；不存在也要试着建（首次下载时自动创建）。 */
async function canWriteDir(dir) {
  try {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.access(dir, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * Content-Disposition：ASCII 兜底 + RFC 5987 的 UTF-8 版本。
 * 只给 filename* 的话，老浏览器会拿整个字符串当文件名；
 * 只给 filename 的话，中文名会变成一串问号。两个都给。
 */
function contentDisposition(name, inline = false) {
  const ascii = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download';
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** 上传文件名只能是一段名字：不带路径分隔符、不是 . / ..、不含控制字符。 */
function safeFileName(raw) {
  const name = String(raw ?? '');
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new SshError('SFTP_PATH_INVALID', '文件名不合法', { name });
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new SshError('SFTP_PATH_INVALID', '文件名包含控制字符');
  if (Buffer.byteLength(name, 'utf8') > 255) throw new SshError('SFTP_PATH_INVALID', '文件名过长（上限 255 字节）');
  return name;
}

/**
 * 请求里出现了别人的会话 ID：正常客户端不会这么干，记一笔越权尝试。
 * 之所以不直接 403，是因为不能向攻击者确认「这个 ID 存在且属于别人」——
 * 对外仍统一回 SESSION_NOT_FOUND，只是自己这边留证据。
 */
function noteForeignSession(ctx, sessionId, where) {
  if (typeof sessionId !== 'string') return;
  const owner = sessionOwner.get(sessionId);
  if (!owner || owner === ctx.uid) return;
  log(`⚠️  uid=${ctx.uid} 访问了 uid=${owner} 的会话 ${sessionId}（${where}）`);
  void audit(ctx, { event: 'access_denied', sessionId, owner, where });
}

// 打开 SFTP 通道是异步的，单独包一层；失败时不要把半成品留在会话上
async function sftpOf(ctx, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') {
    throw new SshError('BAD_REQUEST', '缺少 sessionId：SFTP 依附于一个已打开的 SSH 会话');
  }
  const s = ctx.sessions.get(sessionId);
  if (!s) {
    noteForeignSession(ctx, sessionId, 'sftp');
    throw new SshError('SESSION_NOT_FOUND', '会话不存在或已结束，请重新连接主机');
  }
  if (s.closed) throw new SshError('SESSION_NOT_FOUND', '会话已结束，请重新连接主机');
  if (s.sftp && !s.sftp.closed) return { session: s, svc: s.sftp };
  try {
    const svc = await SftpService.open(s.client);
    s.sftp = svc;
    return { session: s, svc };
  } catch (e) {
    s.sftp = null;
    throw e;
  }
}

// 主目录：前端拿到绝对路径后再开始翻目录，避免各服务器对 `.` / `~` 解释不一
app.get(['/api/sftp/home', '/app/sshapp/api/sftp/home'], ah(async (req, res) => {
  const { session, svc } = await sftpOf(ctxFor(req.uid), req.query.sessionId);
  // P2-J：同一个会话的 home 不变，缓存起来供补全与文件面板共用
  const home = await cachedHome(session, svc);
  res.json({ home });
}));

app.get(['/api/sftp/list', '/app/sshapp/api/sftp/list'], ah(async (req, res) => {
  const { svc } = await sftpOf(ctxFor(req.uid), req.query.sessionId);
  const r = await svc.list(req.query.path, {
    cursor: req.query.cursor,
    limit: req.query.limit,
    resolveLinks: req.query.links !== '0',
  });
  res.json(r);
}));

app.get(['/api/sftp/stat', '/app/sshapp/api/sftp/stat'], ah(async (req, res) => {
  const { svc } = await sftpOf(ctxFor(req.uid), req.query.sessionId);
  res.json({ entry: await svc.stat(req.query.path) });
}));

app.post(['/api/sftp/mkdir', '/app/sshapp/api/sftp/mkdir'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const { svc } = await sftpOf(ctx, b.sessionId);
  const r = await svc.mkdir(b.path, { parents: b.parents === true, mode: b.mode ?? 0o755 });
  await audit(ctx, { event: 'sftp_mkdir', sessionId: b.sessionId, path: r.path, created: r.created });
  res.json(r);
}));

app.post(['/api/sftp/rename', '/app/sshapp/api/sftp/rename'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const { svc } = await sftpOf(ctx, b.sessionId);
  const r = await svc.rename(b.from, b.to, { overwrite: b.overwrite === true });
  await audit(ctx, { event: 'sftp_rename', sessionId: b.sessionId, from: r.from, to: r.to, overwrite: b.overwrite === true });
  res.json(r);
}));

app.post(['/api/sftp/remove', '/app/sshapp/api/sftp/remove'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const { svc } = await sftpOf(ctx, b.sessionId);
  const r = await svc.remove(b.path, { recursive: b.recursive === true });
  await audit(ctx, { event: 'sftp_remove', sessionId: b.sessionId, path: r.path, recursive: b.recursive === true, removed: r.removed });
  res.json(r);
}));

app.post(['/api/sftp/chmod', '/app/sshapp/api/sftp/chmod'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const { svc } = await sftpOf(ctx, b.sessionId);
  const r = await svc.chmod(b.path, b.mode);
  await audit(ctx, { event: 'sftp_chmod', sessionId: b.sessionId, path: r.path, mode: r.mode });
  res.json(r);
}));

/* ── 文本编辑（M4-05）：双击文件直接改 ──
 *
 * 读：返回解码后的文本 + 编码/换行/BOM + 内容哈希。前端拿 hash 当"版本号"。
 * 写：必须带 baseHash。服务端重读当前内容比对，不一致回 409 SFTP_CONFLICT，
 *     由用户决定重载还是强制覆盖——绝不做静默覆盖。
 * 两个接口都受 EDITOR_MAX_BYTES（默认 2 MiB）约束：编辑器和下载是两回事，
 * 把 200MB 日志塞进 textarea 只会把标签页卡死。
 */

app.get(['/api/sftp/read-text', '/app/sshapp/api/sftp/read-text'], ah(async (req, res) => {
  const { svc } = await sftpOf(ctxFor(req.uid), req.query.sessionId);
  res.json(await readTextFile(svc, req.query.path, { maxBytes: MAX_EDIT_BYTES }));
}));

app.post(['/api/sftp/write-text', '/app/sshapp/api/sftp/write-text'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const { svc } = await sftpOf(ctx, b.sessionId);
  const r = await writeTextFile(svc, b.path, {
    text: b.text,
    encoding: b.encoding,
    bom: b.bom === true,
    eol: b.eol,
    baseHash: b.baseHash,
    force: b.force === true,
    maxBytes: MAX_EDIT_BYTES,
  });
  await audit(ctx, {
    event: 'sftp_edit_save',
    sessionId: b.sessionId,
    path: r.path,
    size: r.size,
    mode: r.mode,
    encoding: r.encoding,
    forced: b.force === true,
  });
  res.json(r);
}));

/* ── 新建文件（M4-05 续）：编辑器里「新建」走这个入口 ──
 *
 * 和 write-text 分开是因为语义不同：保存是"覆盖我读到的那个版本"（必须带
 * baseHash），新建是"这个名字还不存在"。混在一起之后 force 会同时表示
 * "覆盖别人的修改"和"覆盖别人刚建的文件"，冲突提示就没法写清楚了。
 */
app.post(['/api/sftp/create-text', '/app/sshapp/api/sftp/create-text'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const { svc } = await sftpOf(ctx, b.sessionId);
  const r = await createTextFile(svc, b.dir, b.name, {
    text: b.text,
    encoding: b.encoding,
    bom: b.bom === true,
    eol: b.eol,
    mode: b.mode,
    force: b.force === true,
    maxBytes: MAX_EDIT_BYTES,
  });
  await audit(ctx, {
    event: 'sftp_edit_create',
    sessionId: b.sessionId,
    path: r.path,
    size: r.size,
    mode: r.mode,
    encoding: r.encoding,
    overwritten: b.force === true && !r.created,
  });
  res.json(r);
}));

/* ── 下载：远端 → NAS → 浏览器，全程流式，不在 NAS 落盘 ── */

app.get(['/api/sftp/download', '/app/sshapp/api/sftp/download'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const { svc } = await sftpOf(ctx, req.query.sessionId);

  // 先 stat：目录要提前拒绝（否则 createReadStream 会给出一个莫名其妙的失败），
  // 大小也要提前判，别让用户等半小时才收到 413。
  const st = await svc.stat(req.query.path);
  if (st.type === 'dir') {
    throw new SshError('SFTP_IS_DIR', '不能直接下载目录：请先打包，或进入目录逐个下载', { path: st.path });
  }
  if (st.size > MAX_DOWNLOAD_BYTES) {
    throw new SshError('SFTP_TOO_LARGE', `文件 ${fmtBytes(st.size)} 超过下载上限 ${fmtBytes(MAX_DOWNLOAD_BYTES)}`, {
      path: st.path,
      size: st.size,
      limit: MAX_DOWNLOAD_BYTES,
    });
  }

  const stream = await svc.openRead(st.path);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(st.size));
  res.setHeader('Content-Disposition', contentDisposition(path.basename(st.path), req.query.inline === '1'));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');

  // 浏览器取消下载（关页面、点取消）时必须把远端流也销毁，
  // 否则 SFTP 通道会一直挂着读空气，占着这条 SSH 连接。
  let aborted = false;
  res.on('close', () => {
    if (!res.writableFinished) {
      aborted = true;
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
    }
  });

  try {
    await pipeline(stream, res);
  } catch (e) {
    // 头已经发出去了，这里没法再返回 JSON；用户会在浏览器里看到"下载失败"
    if (!aborted) log(`sftp download failed ${st.path}:`, e?.message);
    return;
  }
  await audit(ctx, { event: 'sftp_download', sessionId: req.query.sessionId, path: st.path, size: st.size });
}));

/* ── 上传：浏览器 → NAS → 远端，raw body 流式写入，不在 NAS 落盘 ── */

app.post(['/api/sftp/upload', '/app/sshapp/api/sftp/upload'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const { sessionId } = req.query;
  const { svc } = await sftpOf(ctx, sessionId);

  const dir = await svc.realpath(req.query.path ?? '.');
  const name = safeFileName(req.query.name);
  const overwrite = req.query.overwrite === '1' || req.query.overwrite === 'true';

  const declared = Number(req.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
    throw new SshError('SFTP_TOO_LARGE', `文件 ${fmtBytes(declared)} 超过上传上限 ${fmtBytes(MAX_UPLOAD_BYTES)}`, {
      limit: MAX_UPLOAD_BYTES,
    });
  }

  const dirStat = await svc.stat(dir);
  if (dirStat.type !== 'dir') throw new SshError('SFTP_PATH_INVALID', '目标不是目录', { path: dir });

  const remote = dir === '/' ? `/${name}` : `${dir}/${name}`;
  let existing = null;
  try {
    existing = await svc.lstat(remote);
  } catch (e) {
    if (e.code !== 'SFTP_NOT_FOUND') throw e;
  }
  if (existing) {
    if (existing.type === 'dir') throw new SshError('SFTP_EXISTS', '同名目录已存在，不能用文件覆盖', { path: remote });
    if (!overwrite) throw new SshError('SFTP_EXISTS', '同名文件已存在，如需覆盖请显式确认', { path: remote });
  }

  const sink = await svc.openWrite(remote, { overwrite });

  // 兜底计数：Content-Length 可以撒谎或不给（chunked），所以边写边数
  let written = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      written += chunk.length;
      if (written > MAX_UPLOAD_BYTES) {
        cb(new SshError('SFTP_TOO_LARGE', `上传超过上限 ${fmtBytes(MAX_UPLOAD_BYTES)}，已中止`, { limit: MAX_UPLOAD_BYTES }));
        return;
      }
      cb(null, chunk);
    },
  });

  try {
    await pipeline(req, counter, sink);
  } catch (e) {
    // 半截文件留在远端比没有更糟：下次 ls 看到它，用户会以为传成功了。
    // 覆盖上传时原文件其实已被截断，删掉不会更糟，所以一并清掉。
    try {
      await svc.remove(remote);
    } catch {
      /* 清理失败就留着，日志里能查到 */
    }
    log(`sftp upload failed ${remote}:`, e?.message);
    throw e;
  }

  await audit(ctx, { event: 'sftp_upload', sessionId, path: remote, size: written, overwrite: !!existing });
  res.json({ ok: true, path: remote, size: written });
}));

/* ── 服务端复制：把 NAS 上已有的文件/目录复制到目标目录 ──
 *
 * 「上传」的第二种来源。和 upload 的区别只有一个：字节不经过浏览器。
 * NAS 上一份 20GB 的目录，走"下载再上传"要在 NAS↔电脑之间跑 40GB，
 * 而这里只是一次本地读写。
 *
 * 响应是 NDJSON（一行一个事件）而不是一次性 JSON：复制可能要跑几分钟，
 * 中间必须有进度。校验失败发生在写第一行之前，所以那些错误仍然是正常的
 * JSON + 状态码，前端按老办法处理。
 */
app.post(['/api/sftp/copy', '/app/sshapp/api/sftp/copy'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const { svc } = await sftpOf(ctx, b.sessionId);

  const ac = new AbortController();
  res.on('close', () => {
    // 浏览器取消/关页面：把远端的两条流也停掉，别让它在后台把盘写满
    if (!res.writableEnded) ac.abort();
  });

  let streamed = false;
  const emit = (obj) => {
    if (res.writableEnded || res.destroyed) return;
    if (!streamed) {
      streamed = true;
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
    }
    res.write(`${JSON.stringify(obj)}\n`);
  };

  let lastTick = 0;
  try {
    const r = await svc.copyRemote(b.from, b.toDir, {
      overwrite: b.overwrite === true,
      signal: ac.signal,
      onPlan: (plan) => emit({ type: 'plan', ...plan }),
      onProgress: (got, total) => {
        const now = Date.now();
        if (now - lastTick < 120) return;
        lastTick = now;
        emit({ type: 'progress', got, total });
      },
    });
    emit({ type: 'done', ...r });
    res.end();
    await audit(ctx, { event: 'sftp_copy', sessionId: b.sessionId, from: r.from, to: r.path, bytes: r.bytes });
  } catch (e) {
    // 还没写头 → 交给统一错误处理（正常 JSON）；已经流式输出了 → 用一行事件收尾
    if (!streamed) throw e;
    emit({ type: 'error', code: e?.code || 'SFTP_FAILED', message: e?.message || '复制失败' });
    res.end();
  }
}));

/* ── 下载到 NAS：远端 → 服务端本地磁盘，字节不经过浏览器 ──
 *
 * 和上面的「下载」是同一个读流，只是落点不同：这条路给用户一个**确定的
 * 绝对路径**（前端会把它写进传输记录），也不会被浏览器标签页的内存上限卡住。
 */

app.get(['/api/sftp/save-dir', '/app/sshapp/api/sftp/save-dir'], ah(async (req, res) => {
  // 不知道能不能写就去试一次：前端拿到的一定是"现在真的能落盘"的目录
  const writable = await canWriteDir(SAVE_DIR);
  const dir = writable ? SAVE_DIR : SAVE_FALLBACK;
  if (!writable) await canWriteDir(SAVE_FALLBACK);
  res.json({ dir, preferred: SAVE_DIR, root: SAVE_ROOT, writable, exists: writable });
}));

app.post(['/api/sftp/save-to-nas', '/app/sshapp/api/sftp/save-to-nas'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const { svc } = await sftpOf(ctx, b.sessionId);
  const dir = checkSaveDir(b.dir);

  const ac = new AbortController();
  res.on('close', () => {
    // 关页面/取消：远端读流与本地写流都要停，别留一个半截文件
    if (!res.writableEnded) ac.abort();
  });

  let streamed = false;
  const emit = (obj) => {
    if (res.writableEnded || res.destroyed) return;
    if (!streamed) {
      streamed = true;
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
    }
    res.write(`${JSON.stringify(obj)}\n`);
  };

  let lastTick = 0;
  try {
    const r = await svc.saveToLocal(dir, b.path, {
      overwrite: b.overwrite === true,
      signal: ac.signal,
      onPlan: (plan) => emit({ type: 'plan', ...plan }),
      onProgress: (got, total) => {
        const now = Date.now();
        if (now - lastTick < 120) return;
        lastTick = now;
        emit({ type: 'progress', got, total });
      },
    });
    emit({ type: 'done', ...r });
    res.end();
    await audit(ctx, { event: 'sftp_save_nas', sessionId: b.sessionId, from: r.from, to: r.path, bytes: r.bytes });
  } catch (e) {
    if (!streamed) throw e;
    emit({ type: 'error', code: e?.code || 'SFTP_SAVE_FAILED', message: e?.message || '保存失败' });
    res.end();
  }
}));

/* ───────────────────────── 隧道运行态（M3-04） ─────────────────────────
 *
 * 隧道跟着会话活：会话没了，隧道就没了。所以接口都以 sessionId 为入口，
 * 和 SFTP 一致（复用同一条 SSH 连接，不二次认证）。
 *
 * 页面每秒钟拉一次列表拿实时流量，启停时服务端再推一帧 WS，点击后立刻有反应。
 * 端口被占用这类致命错误留在各自的行里（status=error），单次连接失败只记
 * lastError——隧道还在工作，不能标成红了。
 */

function snapshotTunnels(session) {
  return (session.tunnels || []).map((t) => t.snapshot());
}

function pushTunnels(session) {
  session.pushTunnels?.();
}

function tunnelsOf(ctx, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') {
    throw new SshError('BAD_REQUEST', '缺少 sessionId：隧道依附于一个已打开的 SSH 会话');
  }
  const s = ctx.sessions.get(sessionId);
  if (!s) {
    noteForeignSession(ctx, sessionId, 'tunnel');
    throw new SshError('SESSION_NOT_FOUND', '会话不存在或已结束，请重新连接主机');
  }
  if (s.closed) throw new SshError('SESSION_NOT_FOUND', '会话已结束，请重新连接主机');
  return s;
}

function findTunnel(session, id) {
  const t = (session.tunnels || []).find((x) => x.id === id);
  if (!t) throw new SshError('TUNNEL_NOT_FOUND', '隧道不存在或已随会话关闭');
  return t;
}

app.get(['/api/tunnels', '/app/sshapp/api/tunnels'], ah(async (req, res) => {
  const s = tunnelsOf(ctxFor(req.uid), req.query.sessionId);
  res.json({ sessionId: s.id, tunnels: snapshotTunnels(s) });
}));

// 临时开一条：不写回连接设置，会话结束就没了。用于"我只是想现在转发一下"。
app.post(['/api/tunnels', '/app/sshapp/api/tunnels'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const b = req.body || {};
  const s = tunnelsOf(ctx, b.sessionId);
  const spec = normalizeTunnelSpec(b.tunnel || {});

  const bad = tunnelSpecError(spec);
  if (bad) throw new SshError('BAD_REQUEST', bad);

  const host = spec.listenHost || '127.0.0.1';
  const dup = (s.tunnels || []).find((t) => (
    (t.status === 'running' || t.status === 'starting')
    && (t.spec.listenHost || '127.0.0.1') === host
    && Number(t.spec.listenPort) === Number(spec.listenPort)
  ));
  if (dup) {
    throw new SshError('TUNNEL_DUPLICATE', `${host}:${spec.listenPort} 已经被这个会话里的另一条隧道占用`);
  }

  const t = createTunnel(s.client, spec, { origin: 'adhoc', onEvent: () => pushTunnels(s) });
  s.tunnels.push(t);
  t.start();
  pushTunnels(s);
  await audit(ctx, {
    event: 'tunnel_start', sessionId: s.id, tunnel: t.describe, id: t.id, origin: 'adhoc',
  });
  res.json({ tunnel: t.snapshot(), tunnels: snapshotTunnels(s) });
}));

function tunnelAction(action) {
  return ah(async (req, res) => {
    const ctx = ctxFor(req.uid);
    const s = tunnelsOf(ctx, req.query.sessionId || req.body?.sessionId);
    const t = findTunnel(s, req.params.id);
    if (action === 'start') t.start();
    else if (action === 'stop') t.stop();
    else t.restart();
    pushTunnels(s);
    await audit(ctx, {
      event: `tunnel_${action}`, sessionId: s.id, tunnel: t.describe, id: t.id, origin: t.origin,
    });
    res.json({ tunnel: t.snapshot(), tunnels: snapshotTunnels(s) });
  });
}

for (const action of ['start', 'stop', 'restart']) {
  app.post([`/api/tunnels/:id/${action}`, `/app/sshapp/api/tunnels/:id/${action}`], tunnelAction(action));
}

// 只能删临时的：配置里的隧道归连接设置管，页面上一删就没法恢复了
app.delete(['/api/tunnels/:id', '/app/sshapp/api/tunnels/:id'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const s = tunnelsOf(ctx, req.query.sessionId || req.body?.sessionId);
  const t = findTunnel(s, req.params.id);
  if (t.origin !== 'adhoc') {
    throw new SshError('TUNNEL_CONFIG_READONLY', '这条隧道来自连接设置，请到「连接设置 → 隧道」里删除');
  }
  t.stop();
  s.tunnels = (s.tunnels || []).filter((x) => x !== t);
  pushTunnels(s);
  await audit(ctx, { event: 'tunnel_remove', sessionId: s.id, tunnel: t.describe, id: t.id });
  res.json({ ok: true, tunnels: snapshotTunnels(s) });
}));


/* ───────────────────────── 审计查询（M3-05） ─────────────────────────
 *
 * 日志按用户分文件（users/<uid>/audit.log），"能查什么"天然被身份限死：
 * 没有跨用户查询的入口，也就没有额外授权判断——这一点比加一个 admin 角色更可靠。
 *
 * 分页用反向游标（before = 上一页最旧一行的字节偏移），不是页码：日志在
 * 尾部持续追加，页码会漂，偏移不会。
 */

app.get(['/api/audit', '/app/sshapp/api/audit'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const before = req.query.before === undefined || req.query.before === '' ? null : Number(req.query.before);
  const page = await queryAudit(ctx.files.audit, {
    from: req.query.from,
    to: req.query.to,
    type: req.query.type,
    q: req.query.q,
    limit: req.query.limit,
    before: Number.isFinite(before) ? before : null,
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...page, serverTime: new Date().toISOString() });
}));

// 导出：流式写，不把整份日志读进内存；上限 20 万行，防止一次点出几百兆。
app.get(['/api/audit/export', '/app/sshapp/api/audit/export'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const filter = {
    from: req.query.from, to: req.query.to, type: req.query.type, q: req.query.q,
  };
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="sshapp-audit-${stamp}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.write(csvHeader());
  let rows = 0;
  for await (const rec of iterateAudit(ctx.files.audit, filter)) {
    if (rows >= AUDIT_EXPORT_MAX) break;
    rows += 1;
    if (!res.write(csvLine(rec))) await once(res, 'drain');
  }
  res.end();
  void audit(ctx, { event: 'audit_export', rows, filter, truncated: rows >= AUDIT_EXPORT_MAX });
}));


/* ───────────────────────── 命令输入框 / 快捷命令 ─────────────────────────
 *
 * 命令是往 PTY 里写字节，不是"执行 API"：这里没有 shell 解析，也不该有。
 * 补全只回答"有哪些候选"，拼接由前端做——后端拼错一个引号，用户就得重敲。
 */

// 向指定会话写输入。WS 的 input 帧只能写"自己当前那条通道"，多会话/快捷命令
// 需要一个服务端入口，否则只能把页面切过去再发。
app.post(['/api/sessions/:id/input', '/app/sshapp/api/sessions/:id/input'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const s = ctx.sessions.get(req.params.id);
  if (!s || s.closed) {
    noteForeignSession(ctx, req.params.id, 'session_input');
    return res.status(404).json({ code: 'SESSION_NOT_FOUND', message: '会话不存在或已结束，请重新连接主机' });
  }
  const data = String(req.body?.data ?? '');
  const bytes = Buffer.byteLength(data, 'utf8');
  if (!bytes) return res.status(400).json({ code: 'BAD_REQUEST', message: 'data 不能为空' });
  if (bytes > 64 * 1024) {
    return res.status(413).json({ code: 'TOO_LARGE', message: '单次写入不能超过 64KB' });
  }
  s.write(Buffer.from(data, 'utf8'));
  await audit(ctx, {
    event: 'session_input', sessionId: s.id, bytes, source: String(req.body?.source || 'api').slice(0, 20),
  });
  res.json({ ok: true, bytes });
}));

// 远端历史：~/.bash_history 最近 N 条（新→旧）。读不到就当没有，不报错。
app.get(['/api/shell/history', '/app/sshapp/api/shell/history'], ah(async (req, res) => {
  const { session, svc } = await sftpOf(ctxFor(req.uid), req.query.sessionId);
  const limit = Number(req.query.limit) || HISTORY_DEFAULT;
  const home = await cachedHome(session, svc);
  const r = await readRemoteHistory(svc, limit, { home });
  res.json(r);
}));

/* ── 补全（M3-02 / P1 / P2）────────────────────────────────────── */

/**
 * P2-G：远端 shell 环境（PATH 字面量 / alias / 函数名）按会话缓存。
 * rc 文件不会每分钟变一次，10 分钟足够；并发请求复用同一个 in-flight promise，
 * 避免连按 Tab 时同时读十份 rc。
 */
const SHELL_ENV_MS = 10 * 60 * 1000;
async function sessionShellEnv(session, svc, home) {
  const now = Date.now();
  const cur = session.envCache;
  if (cur?.value && now - cur.at < SHELL_ENV_MS) return cur.value;
  if (cur?.pending) return cur.pending;
  const pending = readShellEnv(svc, home)
    .catch(() => ({ paths: [], aliases: new Map(), functions: [], files: [] }))
    .then((v) => {
      session.envCache = { at: Date.now(), value: v, pending: null };
      return v;
    });
  session.envCache = { at: cur?.at || 0, value: cur?.value || null, pending };
  return pending;
}

/**
 * P2-J：补全审计节流。一次 Tab 一条会把审计日志淹掉（连按十次就是十条），
 * 所以同一会话 30 秒内只落一条，期间的次数累加到下一条的 `repeat` 上。
 *
 * 记录里**只写目录与候选数，不写 line / token**：补全内容里可能有密码、
 * 私钥路径、内部主机名，审计要的是"谁在什么时候补了哪个目录"。
 */
const COMPLETE_AUDIT_MS = 30 * 1000;
function completeAuditGate(session) {
  const now = Date.now();
  const g = session.auditGate || (session.auditGate = { at: 0, repeat: 0 });
  if (now - g.at < COMPLETE_AUDIT_MS) {
    g.repeat += 1;
    return null;
  }
  const repeat = g.repeat;
  g.at = now;
  g.repeat = 0;
  return { repeat };
}

// 补全：命令位补命令名，参数位补子命令/选项/路径。返回候选与替换区间，不返回"拼好的整行"。
//
// GET 保持向后兼容（不带历史/快捷命令）；前端用 POST 把本地历史一并带上：
// 历史的最新一条往往是刚在 PTY 里发出去的，远端 .bash_history 还没落盘，
// 只有浏览器知道。快捷命令与 shell 环境都由服务端读，避免和页签状态耦合。
async function completeHandler(req, res) {
  const ctx = ctxFor(req.uid);
  const isPost = req.method === 'POST';
  const src = isPost && req.body && typeof req.body === 'object' ? req.body : req.query;
  const { session, svc } = await sftpOf(ctx, src.sessionId);
  const line = String(src.line || '').slice(0, 4096);
  // cursor 由前端给（输入框的 selectionStart）。缺失/非法时 splitTokenAt 退化为行尾，
  // 所以不带 cursor 的旧调用方行为完全不变。
  const cursor = src.cursor === undefined || src.cursor === '' ? undefined : Number(src.cursor);
  const { head, token, start, end } = splitTokenAt(line, cursor);
  // P2-J：realpath 按会话缓存，连按 Tab 不再每次都多打一次 SFTP 往返
  const home = await cachedHome(session, svc);
  // P1-D：相对路径的基准目录。前端通过 OSC 7 / 输入框发出的 cd 跟踪，
  // 这里是**不可信输入**：必须是规范化绝对路径，否则一律退回 home。
  // 远端路径本身不是权限边界（用户在该机器上就有 shell），但词法校验能挡住
  // 越界 `..`、控制字符与畸形路径，避免补全请求被当成任意路径探测器。
  const cwdRaw = String(src.cwd || '').slice(0, 4096);
  let cwd = null;
  if (cwdRaw) {
    try {
      const n = normalizeRemotePath(cwdRaw);
      if (n.startsWith('/')) cwd = n;
    } catch { /* 非法 cwd 静默退回 home */ }
  }
  const commandPos = isCommandPosition(head);
  const { name: cmdName, index: cmdIndex } = commandOf(head);
  // 当前 token 是命令之后的第几个参数（`git ` → 1，`git log ` → 2）；
  // cmdIndex 让 `sudo git ` 也算成第一个参数。
  const headWords = head.trim() ? head.trim().split(/\s+/).length : 0;
  const argIndex = headWords - cmdIndex;
  // #8：输入即预览。auto 请求绝不为它自己发起目录扫描——路径只读会话里
  // 显式 Tab 列过的目录缓存，未命中就静默返回 skip；命令表允许加载一次
  // （有 in-flight 复用 + 5 分钟缓存），否则预览永远没有内容。
  const auto = src.auto === true || src.auto === '1' || src.auto === 'true';
  if (!session.completeDirs) session.completeDirs = new Map();

  let out;
  if (token.includes('/') || token.startsWith('~')) {
    // 带 / 或 ~ 的一律按路径，避免 ./configure 去查命令表
    out = await completePath(svc, token, home, cwd, { dirCache: session.completeDirs, auto });
  } else if (commandPos) {
    // 命令表必须按会话隔离：同一用户同时连 A、B 两台主机时，
    // 挂在 ctx（per-uid）上会让 B 在缓存期内一直用 A 的 PATH 扫描结果。
    if (!session.cmdCache) session.cmdCache = { at: 0, list: null };
    // 历史由前端带上来（最多 400 行，内核自己再夹一次）；快捷命令用户级，
    // 读失败就当没有——补全不能因为一个坏 JSON 整个不可用。
    let quick = [];
    try { quick = (await readQuickCommands(ctx.files.quickcmd)).commands; } catch { /* 忽略 */ }
    // #18：只给这台机器准备的快捷命令不进它的候选池（列表页仍然全显示）
    quick = filterQuickForHost(quick, session.hostId);
    const env = await sessionShellEnv(session, svc, home);
    out = await completeCommand(svc, token, session.cmdCache, {
      history: isPost && Array.isArray(req.body?.history) ? req.body.history : [],
      quick,
      env,
    });
  } else {
    // P2-G：参数位先试子命令 / 选项（`git com` → commit、`git --ver` → --version），
    // 表里没有这个命令或没命中，再按路径补—— `cat <Tab>` 仍然列目录。
    out = completeArg(cmdName, argIndex, token)
      || await completePath(svc, token, home, cwd, { dirCache: session.completeDirs, auto });
  }

  // 自动预览是"每敲几个字符一次"的高频动作，记进去只会把真正想看的 Tab 淹掉
  const gate = auto ? null : completeAuditGate(session);
  if (gate) {
    await audit(ctx, {
      event: 'shell_complete',
      sessionId: session.id,
      kind: out.kind,
      dir: out.dir || null,
      items: (out.items || []).length,
      truncated: !!out.truncated,
      ...(gate.repeat ? { repeat: gate.repeat } : {}),
      ...(out.env ? { envFiles: out.env.files, envAliases: out.env.aliases } : {}),
    });
  }
  res.json({ token, head, start, end, cwd: cwd || home, auto, ...out });
}

app.get(['/api/shell/complete', '/app/sshapp/api/shell/complete'], ah(completeHandler));
app.post(['/api/shell/complete', '/app/sshapp/api/shell/complete'], ah(completeHandler));

app.get(['/api/quickcommands', '/app/sshapp/api/quickcommands'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const db = await readQuickCommands(ctx.files.quickcmd);
  const empty = db.commands.length === 0;
  // 空列表给一份示例：空白页签不如五条能直接点的东西
  res.json({ ...(empty ? sampleQuickCommands() : db), seeded: empty });
}));

app.put(['/api/quickcommands', '/app/sshapp/api/quickcommands'], ah(async (req, res) => {
  const ctx = ctxFor(req.uid);
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const db = await writeQuickCommands(ctx.files.quickcmd, body);
  await audit(ctx, { event: 'quickcommands_saved', commands: db.commands.length, groups: db.groups.length });
  res.json(db);
}));

// 静态资源：同时支持根路径与网关前缀
for (const prefix of ['/', '/app/sshapp/']) {
  app.use(prefix, express.static(WEB_ROOT, { index: 'index.html', fallthrough: true }));
}

// body 解析失败（典型：保存的文本超过上限）也要回 JSON——浏览器拿到的是
// 一坨 HTML 时，前端只能显示 "HTTP 413"，用户不知道该怎么办。
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err?.type === 'entity.too.large') {
    res.status(413).json({
      code: 'SFTP_TOO_LARGE',
      message: `提交的文本超过编辑器上限（${fmtBytes(MAX_EDIT_BYTES)}）`,
      limit: MAX_EDIT_BYTES,
    });
    return;
  }
  if (err instanceof SyntaxError) {
    res.status(400).json({ code: 'BAD_REQUEST', message: '请求体不是合法 JSON' });
    return;
  }
  log('unhandled http error:', err?.message);
  res.status(500).json({ code: 'INTERNAL', message: '服务内部错误' });
});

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
  // WS 与 HTTP 走同一套身份规则：没有身份就在握手阶段拒绝，不留「先连上再说」的口子
  const ident = resolveIdentity(req.headers);
  if (ident.error) {
    const status = ident.error === 'BAD_UID' ? '400 Bad Request' : '401 Unauthorized';
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.uid = ident.uid;
    ws.anon = !!ident.anon;
    ws.username = req.headers['x-trim-username'] || '';
    ws.clientIp = clientIpOf(req);
    wss.emit('connection', ws, req);
  });
});

function send(ws, t, d = {}, id) {
  if (ws.readyState !== ws.OPEN) return false;
  ws.send(JSON.stringify(id ? { t, id, d } : { t, d }));
  return true;
}

/**
 * WS 级流控：发送缓冲堆积说明浏览器读不动了（比如 `cat` 一个大文件），
 * 此时必须把压力传回 SSH 通道，而不是继续往内存里塞。
 * 恢复后调用 session.resume()。
 */
function watchDrain(ws, session) {
  if (session._drainTimer || session.closed) return;
  session._drainTimer = setInterval(() => {
    const done = () => {
      clearInterval(session._drainTimer);
      session._drainTimer = null;
    };
    if (session.closed || session.view !== ws || ws.readyState !== ws.OPEN) {
      done();
      session.resume();
      return;
    }
    if (ws.bufferedAmount <= RUNTIME.session.outputLowWater) {
      done();
      session.resume();
    }
  }, 50);
  session._drainTimer.unref?.();
}

/**
 * 解除视图绑定。三件事缺一不可：
 *   1. 记 detachedAt —— 回收器据此判断闲置时长；
 *   2. resume() —— 被 WS 流控暂停的通道要恢复，否则回放缓冲从此不再增长，
 *      用户重新 attach 后看到的是「时间静止」的终端；
 *   3. persistOnDetach 关闭时直接销毁会话。
 */
function releaseView(s) {
  if (!s) return;
  s.view = null;
  s.detachedAt = Date.now();
  s.resume();
  if (!RUNTIME.session.persistOnDetach) s.close();
}

/** detach 保留时长；SESSION_TTL_MS 供测试覆盖（分钟粒度不够用） */
function detachedTtlMs() {
  const ms = Number(process.env.SESSION_TTL_MS);
  if (Number.isFinite(ms) && ms > 0) return ms;
  return RUNTIME.session.detachedTtlMin * 60000;
}

/**
 * 周期回收：进程级唯一。放 start() 里启动而不是模块顶层，
 * 避免被测试 import 时留下一个永不停歇的定时器。
 */
function startReaper() {
  const timer = setInterval(() => {
    for (const ctx of ctxCache.values()) {
      const reaped = reapSessions(ctx, { ttlMs: detachedTtlMs() });
      if (reaped.length) log('reaped idle sessions', ctx.uid, reaped.join(','));
    }
  }, RUNTIME.session.reapIntervalMs);
  timer.unref?.();
  return timer;
}

wss.on('connection', (ws) => {
  const ctx = ctxFor(ws.uid);
  let authed = false;
  const authTimer = setTimeout(() => {
    if (!authed) ws.close(4401, 'auth timeout');
  }, RUNTIME.session.authTimeoutMs);

  // 心跳：只在发 ping 是不够的——浏览器/网络半开时 TCP 不会立刻断，
  // 于是会话一直挂着并计入配额。这里检查客户端是否真的回了 pong。
  ws.lastPong = Date.now();
  const heartbeat = setInterval(() => {
    const now = Date.now();
    if (now - ws.lastPong > RUNTIME.session.pongTimeoutMs) {
      log('ws heartbeat timeout', ws.uid, ws.clientIp || '');
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      return;
    }
    send(ws, 'ping', { ts: now });
  }, RUNTIME.session.heartbeatMs);
  heartbeat.unref?.();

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
          if (d.sessionId) {
            const ok = await doAttach(ws, ctx, d.sessionId, d);
            if (!ok) send(ws, 'ready', { sessionId: null });
          } else send(ws, 'ready', { sessionId: null });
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
            releaseView(s);
            send(ws, 'detached', { sessionId: s.id, reason: 'client-detach', persisted: !s.closed });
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
          // 主机密钥变化是审计必须留痕的事件之一：真出事时这是唯一的线索
          const changed = e.code === 'SSH_HOSTKEY_CHANGED';
          const rec = d.hostId ? await getHost(ctx, d.hostId).catch(() => null) : null;
          void audit(ctx, {
            event: changed ? 'hostkey_changed' : 'hostkey_unknown',
            hostId: d.hostId || null,
            host: rec?.host || d.host || null,
            port: rec?.port || null,
            ip: ws.clientIp || clientIpOf(ws._socket) || null,
            fingerprint: e.extra?.fingerprint || null,
            previous: e.extra?.previous || null,
          });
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
    // 视图断开不等于会话结束：仍可由另一窗口 attach 续接（persistOnDetach 控制）。
    // 但必须记下 detachedAt，否则回收器无法判断它已经闲置多久。
    for (const s of ctx.sessions.values()) {
      if (s.view === ws) releaseView(s);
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

function startMonitor(session) {
  const stop = () => {
    if (session.monitorTimer) {
      clearInterval(session.monitorTimer);
      session.monitorTimer = null;
    }
  };
  session.stopMonitor = stop;

  const tick = async () => {
    if (session.closed) return stop();
    // 跟随当前视图：用户 detach 期间不必采集，attach 回来后自动恢复
    const view = session.view;
    if (!view || view.readyState !== view.OPEN) return;
    try {
      const data = await collectMonitor(session.client);
      send(view, 'monitor', { sessionId: session.id, ...data });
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

  // 先回收再判配额：否则「关掉页面」留下的僵尸会话会把额度占死，
  // 用户表现就是连了几次之后再也开不了新终端（只能重启应用）。
  const reaped = reapSessions(ctx, { ttlMs: detachedTtlMs() });
  if (reaped.length) log('reaped idle sessions before open', ctx.uid, reaped.length);

  if (ctx.sessions.size >= RUNTIME.maxSessionsPerUser) {
    // 不再 ws.close(4429)：断掉整条 WS 会连正在看的终端一起弄丢，
    // 用错误帧让前端原地提示即可
    throw new SshError(
      'TOO_MANY_SESSIONS',
      `会话数已达上限（${RUNTIME.maxSessionsPerUser}），请先关闭不用的终端`
    );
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
      replayCap: RUNTIME.session.replayBufferKB * 1024,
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
  sessionOwner.set(session.id, ctx.uid);
  session.view = ws;
  session.detachedAt = null;
  session.remoteIp = ws.clientIp || null;
  if (d.trust === true) {
    void audit(ctx, {
      event: 'hostkey_trusted',
      hostId: host.id,
      host: host.host,
      port: host.port,
      ip: session.remoteIp,
      fingerprint: session.hostKey,
    });
  }
  session.pushTunnels = () => send(session.view || ws, 'tunnels', {
    sessionId: session.id,
    tunnels: snapshotTunnels(session),
  });

  session.onData((chunk) => {
    // 输出必须跟着「当前视图」走，而不是开会话时那个 ws：
    // 否则用户关掉页面再从会话列表 attach 回来时，只能看到回放，实时输出永远收不到。
    const view = session.view;
    if (!view || view.readyState !== view.OPEN) return; // 已 detach：只进回放缓冲
    send(view, 'output', { sessionId: session.id, data: chunk.toString('utf8') });
    if (view.bufferedAmount > RUNTIME.session.outputHighWater) {
      // 浏览器读不动了：暂停 SSH 通道，让 TCP 窗口把压力顶回远端
      session.pause();
      watchDrain(view, session);
    }
  });
  session.onExit((code, signal) => {
    stopTunnels(session.tunnels);
    session.stopMonitor?.();
    tr.cleanup();
    // 会话可能已经换了视图，退给最后一个还活着的视图
    send(session.view || ws, 'exit', { sessionId: session.id, code, signal });
    ctx.sessions.delete(session.id);
    sessionOwner.delete(session.id);
    // 会话结束必须留一条：只有 session_open 的日志答不了「这次连了多久、
    // 是正常退出还是被信号杀掉」。时长算到关闭这一刻，非用户退出也算。
    void audit(ctx, {
      event: 'session_close',
      sessionId: session.id,
      hostId: session.hostId,
      host: host.host,
      port: host.port,
      ip: session.remoteIp || null,
      durationMs: Math.max(0, Date.now() - (session.createdAt || Date.now())),
      exitCode: Number.isFinite(code) ? code : null,
      signal: signal || null,
    });
  });

  // 隧道：全部按配置建出来（含 disabled 的，运行态页面要能就地打开），
  // 已启用的立即启动。错误除了推 WS，也留在各自的行里——终端里那行黄字
  // 滚两屏就找不到了。
  if (Array.isArray(host.tunnels) && host.tunnels.length) {
    session.tunnels = startTunnels(session.client, host.tunnels, () => pushTunnels(session));
  }
  const tunnelList = snapshotTunnels(session);

  // 服务器监控：noMonitor 为 true 时跳过（部分跳板机不允许额外通道）
  if (!host.noMonitor) startMonitor(session);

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
    host: host.host, port: host.port, ip: session.remoteIp,
    from: session.remoteIp,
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

  if (tunnelList.length) {
    send(ws, 'tunnels', { sessionId: session.id, tunnels: tunnelList });
  }
}

/**
 * 绑定视图到已有会话。
 * @returns {boolean} 会话是否还存在——列表可能已经过期，此时用错误帧告知，
 * 不要把整条 WS 关掉（否则用户只是点了一个过期的条目，正在看的终端也跟着没了）。
 */
async function doAttach(ws, ctx, sessionId, d) {
  const s = ctx.sessions.get(sessionId);
  if (!s) {
    send(ws, 'error', {
      sessionId,
      code: 'SESSION_NOT_FOUND',
      message: '会话已结束或已被回收，请重新连接主机',
    });
    return false;
  }
  if (RUNTIME.session.singleAttach && s.view && s.view !== ws) {
    send(s.view, 'detached', { sessionId, reason: 'superseded', persisted: true });
    try {
      s.view.close(4409, 'superseded');
    } catch {
      /* ignore */
    }
  }
  s.view = ws;
  s.detachedAt = null;
  s.resume();
  // 重新接管的窗口可能更窄/更宽，按新视图的尺寸立即对齐一次
  const cols = Number(d.cols) || s.cols || 120;
  const rows = Number(d.rows) || s.rows || 32;
  s.resize(cols, rows);
  send(ws, 'attached', {
    sessionId,
    replay: RUNTIME.session.replayBufferKB ? s.replayText : '',
    truncated: s.replayBytes >= RUNTIME.session.replayBufferKB * 1024,
    cols,
    rows,
  });
  return true;
}

/* ───────────────────────── 启动 ───────────────────────── */

function start() {
  startReaper();

  if (SOCKET_PATH) {
    server.listen(SOCKET_PATH, () => {
      log(`listening on unix socket ${SOCKET_PATH}`);
      log(`data root: ${DATA_ROOT}`);
      log('identity: 由飞牛网关注入 X-Trim-Userid（fail-closed）');
    });
    return;
  }

  server.listen(PORT, HOST, () => {
    log(`listening on http://${HOST}:${PORT}`);
    log(`data root: ${DATA_ROOT}`);
    log(`platform: ${PLATFORM} node ${process.version}`);
    if (RUNTIME.auth.allowAnon) {
      log(`⚠️  ALLOW_ANON=1：所有请求按用户「${RUNTIME.auth.anonUid}」处理，仅限本机调试，切勿在网关暴露的端口上开启`);
    } else {
      log('identity: 仅接受 X-Trim-Userid（缺失即 401）。本机调试请设 ALLOW_ANON=1');
    }
  });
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
