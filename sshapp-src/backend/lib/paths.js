// 路径解析：运行时由 TRIM_* / 环境变量决定，禁止硬编码。
import path from 'node:path';
import os from 'node:os';

// 应用根目录 = 进程工作目录（cmd/main 会 cd 到 ${TRIM_APPDEST}/server 再启动）
const APP_ROOT = path.resolve(process.cwd());

/** 数据根目录：优先 TRIM_PKGVAR，其次 DATA_DIR，最后 ./data */
export const DATA_ROOT =
  process.env.DATA_DIR ||
  (process.env.TRIM_PKGVAR ? path.join(process.env.TRIM_PKGVAR, 'data') : path.join(APP_ROOT, 'data'));

/** 统一网关用的 Unix Socket 路径；未设置则监听 TCP */
export const SOCKET_PATH = process.env.SOCKET_PATH || '';

/** TCP 端口（仅 POC / 直连模式使用） */
export const PORT = Number(process.env.PORT || 18080);

export const HOST = process.env.HOST || '0.0.0.0';

/** 前端静态目录 */
export const WEB_ROOT = path.join(APP_ROOT, 'frontend');

/**
 * 用户标识白名单。uid 直接参与路径拼接（DATA_ROOT/users/<uid>），
 * 不过滤就等于把整个数据目录之外的文件系统暴露给 `X-Trim-Userid: ../..`。
 */
const UID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidUid(uid) {
  return typeof uid === 'string' && UID_RE.test(uid);
}

/** 单用户数据目录（POC 用固定 uid，正式版取 X-Trim-Userid） */
export function userDir(uid) {
  const s = String(uid || '');
  if (!isValidUid(s)) throw new Error(`非法用户标识：${JSON.stringify(uid)}`);
  return path.join(DATA_ROOT, 'users', s);
}

export function userFiles(uid) {
  const d = userDir(uid);
  return {
    dir: d,
    hosts: path.join(d, 'hosts.json'),
    secrets: path.join(d, 'secrets.enc'),
    knownHosts: path.join(d, 'known_hosts.json'),
    audit: path.join(d, 'audit.log'),
    quickcmd: path.join(d, 'quickcommands.json'),
    masterKey: path.join(d, 'master.key'),
  };
}

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

export const RUNTIME = {
  session: {
    persistOnDetach: true,
    /** detach 后保留多久（分钟）；超时由回收器关掉，否则泄漏会话会顶满配额 */
    detachedTtlMin: num(process.env.SESSION_TTL_MIN, 30),
    singleAttach: true,
    replayBufferKB: num(process.env.REPLAY_KB, 64),
    /** WS 心跳与存活判定：发出 ping 后多久没有任何 pong 就认为客户端已死 */
    heartbeatMs: num(process.env.HEARTBEAT_MS, 30000),
    pongTimeoutMs: num(process.env.PONG_TIMEOUT_MS, 75000),
    reapIntervalMs: num(process.env.REAP_INTERVAL_MS, 60000),
    /** 握手后必须在这个时间内发 auth 帧，否则断开 */
    authTimeoutMs: num(process.env.AUTH_TIMEOUT_MS, 5000),
    /** 终端输出流控水位：WS 发送缓冲超过 high 就暂停 SSH 通道，低于 low 恢复 */
    outputHighWater: num(process.env.WS_HIGH_WATER, 1 << 20),
    outputLowWater: num(process.env.WS_LOW_WATER, 256 << 10),
  },
  auth: {
    /**
     * 身份只认网关注入的 X-Trim-Userid。生产环境监听 unix socket，只有网关能连；
     * 本地直连调试必须显式开 ALLOW_ANON=1，不再默认回落到 poc（fail-open）。
     */
    allowAnon: process.env.ALLOW_ANON === '1',
    anonUid: process.env.ALLOW_ANON_UID || 'poc',
  },
  egress: {
    allowCidrs: ['192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '127.0.0.0/8'],
    denyPublic: true,
  },
  maxSessionsPerUser: num(process.env.MAX_SESSIONS, 20),
};

export const PLATFORM = `${os.platform()}/${os.arch()}`;
