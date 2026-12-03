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

/** 单用户数据目录（POC 用固定 uid，正式版取 X-Trim-Userid） */
export function userDir(uid) {
  return path.join(DATA_ROOT, 'users', String(uid || 'poc'));
}

export function userFiles(uid) {
  const d = userDir(uid);
  return {
    dir: d,
    hosts: path.join(d, 'hosts.json'),
    secrets: path.join(d, 'secrets.enc'),
    knownHosts: path.join(d, 'known_hosts.json'),
    audit: path.join(d, 'audit.log'),
    masterKey: path.join(d, 'master.key'),
  };
}

export const RUNTIME = {
  session: {
    persistOnDetach: true,
    detachedTtlMin: 30,
    singleAttach: true,
    replayBufferKB: 64,
  },
  egress: {
    allowCidrs: ['192.168.0.0/16', '10.0.0.0/8', '172.16.0.0/12', '127.0.0.0/8'],
    denyPublic: true,
  },
  maxSessionsPerUser: 20,
};

export const PLATFORM = `${os.platform()}/${os.arch()}`;
