// SFTP 文件服务。
//
// 设计前提（与 docs/02 一致）：连接由 NAS 上的进程持有，且**复用该会话已经
// 建立的 SSH 连接**——`client.sftp()` 只是在同一条 TCP 上开一个新的 channel。
// 这样既不用二次认证（用户不需要为文件面板再输一遍密码），也不会因为
// 每个请求都新建连接把目标机的 sshd 撑爆。
//
// 关于路径校验的边界，必须说清楚，否则容易产生虚假的安全感：
//   SFTP 的路径是**远端**路径，用户本来就在那台机器上有一个 shell。
//   所以这里的规范化不是"权限边界"（远端文件权限才是），它的作用是：
//     ① 拒绝 NUL/控制字符——这类输入只可能是注入尝试；
//     ② 拒绝 `..` 越过根目录——`/..` 这种路径各服务器解释不一，直接拒绝；
//     ③ 保证返回给前端的路径是规范化的，避免 UI 里出现 `/a//b/../c` 这种
//        每次点击都变化的路径，导致面包屑和缓存错乱。
import { randomBytes } from 'node:crypto';
import fsLocal from 'node:fs';
import fsp from 'node:fs/promises';
import { basename as pathBase, join as pathJoin, resolve as pathResolve, extname as pathExt } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { SshError } from './sshsession.js';

const MAX_PATH = 4096;
const MAX_DEPTH = 64;
const MAX_REMOVE_NODES = 20000;
// 服务端复制的节点上限。删除是"删坏了也没了"，复制是"丢一份新的"，
// 上限比 remove 更保守：一次点错就复制几十万个文件，用户也等不起。
const MAX_COPY_NODES = 5000;
const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
// 补全专用上限：文件面板必须分页（一次给 1000 条已经不少），但补全要按前缀
// 从**整份**目录里筛，只看第一页会让 /usr/bin 后半段的命令永久补不出来。
// 这里是"服务端内部"的硬上限，不开放给 UI 分页，避免把几万条 readdir 结果
// 塞进一次 HTTP 响应；超了就截断并让前端提示用户多打几个字符。
export const COMPLETE_MAX_ENTRIES = 20000;

const TIMEOUT_MS = Number(process.env.SFTP_TIMEOUT_MS) > 0 ? Number(process.env.SFTP_TIMEOUT_MS) : 15000;

// 下载读块大小。ssh2 的 ReadStream 是**串行**读的：每块都要等一个 SFTP 往返，
// 所以吞吐 ≈ 块大小 / RTT。真机实测（NAS 本机到自身 sshd，4MB 文件）：
//   64KB → 1.37MB/s   256KB → 2.64MB/s   1MB → 4.09MB/s
// 取 512KB 折中：比默认快约 2.6 倍，而每个进行中的下载只多占 512KB 内存。
const READ_CHUNK = (Number(process.env.SFTP_READ_CHUNK_KB) > 0
  ? Number(process.env.SFTP_READ_CHUNK_KB)
  : 512) * 1024;

/* ───────────────────────── 错误 ───────────────────────── */

const STATUS_MAP = {
  2: ['SFTP_NOT_FOUND', '目标不存在'],
  3: ['SFTP_PERMISSION_DENIED', '权限不足'],
  4: ['SFTP_FAILED', '远端拒绝了该操作'],
  8: ['SFTP_UNSUPPORTED', '远端的 SFTP 服务不支持该操作'],
  11: ['SFTP_NO_SPACE', '远端磁盘空间不足'],
};

/** SFTP 协议的 status code → 项目统一错误码。保留远端原始消息便于排障。 */
export function mapSftpError(err, op = '', target = '') {
  if (err instanceof SshError) return err;
  const code = Number(err?.code);
  const [codeName, label] = STATUS_MAP[code] || ['SFTP_FAILED', '远端拒绝了该操作'];
  const detail = String(err?.message || err || '').trim();
  return new SshError(codeName, `${label}${target ? `：${target}` : ''}`, {
    op,
    path: target,
    detail: detail || undefined,
    remoteCode: Number.isFinite(code) ? code : undefined,
  });
}

function invalid(message, extra = {}) {
  return new SshError('SFTP_PATH_INVALID', message, extra);
}

/* ───────────────────────── 路径 ───────────────────────── */

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * 把用户/前端给的路径规范成绝对路径。
 *
 * - 空值 → `.`（SFTP 约定，代表登录用户的 home；由 realpath 解析成绝对路径）
 * - 必须是绝对路径；`~` 一律拒绝（各服务器展开规则不一致）
 * - 词法消解 `.` 与 `..`，`..` 越过根目录直接报错，而不是悄悄夹到 `/`
 */
export function normalizeRemotePath(input) {
  if (input === undefined || input === null) return '.';
  if (typeof input !== 'string') throw invalid('路径必须是字符串');
  if (input === '') return '.';
  if (input.length > MAX_PATH) throw invalid(`路径过长（上限 ${MAX_PATH} 字符）`);
  if (CONTROL_RE.test(input)) throw invalid('路径包含控制字符');
  if (input === '.' || input === './') return '.';
  if (!input.startsWith('/')) {
    throw invalid('路径必须以 / 开头（主目录请先调用 /sftp/home 获取绝对路径）');
  }

  const stack = [];
  for (const part of input.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!stack.length) throw invalid('路径越界：不能从根目录继续向上一级', { path: input });
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return '/' + stack.join('/');
}

/** 拼接子项路径，避免出现 `//`。 */
export function joinRemote(dir, name) {
  if (!name || name.includes('/')) throw invalid('文件名非法');
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

/* ───────────────────────── 属性格式化 ───────────────────────── */

const FILE_TYPE_BITS = 0o170000;

function typeOf(attrs = {}) {
  if (typeof attrs.isDirectory === 'function') {
    if (attrs.isDirectory()) return 'dir';
    if (typeof attrs.isSymbolicLink === 'function' && attrs.isSymbolicLink()) return 'symlink';
    if (typeof attrs.isFile === 'function' && attrs.isFile()) return 'file';
    return 'other';
  }
  const fmt = (Number(attrs.mode) || 0) & FILE_TYPE_BITS;
  if (fmt === 0o040000) return 'dir';
  if (fmt === 0o120000) return 'symlink';
  if (fmt === 0o100000) return 'file';
  return 'other';
}

/** `-rw-r--r--` 这样的文本，前端列表直接用，省得再算一遍。 */
export function modeText(mode, type = 'file') {
  const m = Number(mode) || 0;
  const head = type === 'dir' ? 'd' : type === 'symlink' ? 'l' : type === 'other' ? '?' : '-';
  const bit = (shift, ch) => (m & (1 << shift) ? ch : '-');
  return (
    head +
    bit(8, 'r') + bit(7, 'w') + bit(6, 'x') +
    bit(5, 'r') + bit(4, 'w') + bit(3, 'x') +
    bit(2, 'r') + bit(1, 'w') + bit(0, 'x')
  );
}

/** 远端 attrs → 前端可序列化的结构（不泄露 Buffer，不依赖 Stats 实例）。 */
export function describeAttrs(attrs = {}) {
  const type = typeOf(attrs);
  const mode = Number(attrs.mode) || 0;
  return {
    type,
    size: Number(attrs.size) || 0,
    mode: (mode & 0o7777).toString(8).padStart(3, '0'),
    modeText: modeText(mode, type),
    mtime: Number.isFinite(attrs.mtime) && attrs.mtime ? new Date(attrs.mtime * 1000).toISOString() : null,
    atime: Number.isFinite(attrs.atime) && attrs.atime ? new Date(attrs.atime * 1000).toISOString() : null,
    uid: Number.isInteger(attrs.uid) ? attrs.uid : null,
    gid: Number.isInteger(attrs.gid) ? attrs.gid : null,
  };
}

/* ───────────────────────── 排序 / 分页 ───────────────────────── */

// 数字感知：file2 排在 file10 前面（纯字符串比较会反过来，用户会觉得乱）
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function compareEntries(a, b) {
  const ad = a.type === 'dir';
  const bd = b.type === 'dir';
  if (ad !== bd) return ad ? -1 : 1;
  const c = collator.compare(a.name, b.name);
  if (c !== 0) return c;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function encodeCursor(offset) {
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

export function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  let n;
  try {
    n = Number(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    n = NaN;
  }
  if (!Number.isInteger(n) || n < 0) {
    throw new SshError('SFTP_BAD_CURSOR', '分页游标无效');
  }
  return n;
}

function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.floor(n));
}

/** 对已排序的数组切片；offset 超出范围返回空页。 */
export function paginate(items, { cursor = 0, limit = DEFAULT_LIMIT } = {}) {
  const start = decodeCursor(cursor);
  const size = clampLimit(limit);
  const total = items.length;
  const slice = items.slice(start, start + size);
  const next = start + slice.length;
  return {
    entries: slice,
    total,
    nextCursor: next < total ? encodeCursor(next) : null,
  };
}

/* ───────────────────────── 权限 ───────────────────────── */

/** 接受 '644' / '0755' / 0o755 / 420，统一成数字位掩码。 */
export function parseMode(input) {
  if (typeof input === 'number') {
    if (!Number.isInteger(input) || input < 0 || input > 0o7777) {
      throw invalid('权限必须是 0-07777 之间的整数');
    }
    return input;
  }
  const s = String(input ?? '').trim();
  if (!/^[0-7]{3,4}$/.test(s)) throw invalid('权限必须是三位或四位八进制数，例如 644 / 0755');
  return parseInt(s, 8);
}

/* ───────────────────────── 服务 ───────────────────────── */

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i;
      i += 1;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

export class SftpService {
  /** 在既有 SSH 连接上开一个 sftp channel。 */
  static async open(client, { timeoutMs = TIMEOUT_MS } = {}) {
    const sftp = await new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new SshError('SFTP_TIMEOUT', '打开 SFTP 通道超时'));
      }, timeoutMs);
      timer.unref?.();
      const finish = (err, s) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(translateOpenError(err));
        else resolve(s);
      };
      try {
        client.sftp(finish);
      } catch (e) {
        finish(e);
      }
    });
    return new SftpService(sftp, { timeoutMs });
  }

  constructor(sftp, { timeoutMs = TIMEOUT_MS } = {}) {
    this.sftp = sftp;
    this.timeoutMs = timeoutMs;
    this.closed = false;
    try {
      sftp.on('close', () => { this.closed = true; });
      sftp.on('error', () => { /* 由具体请求的 callback 报错，这里吞掉避免 unhandled */ });
    } catch {
      /* 测试替身可能不是 EventEmitter */
    }
  }

  /** 统一出口：过滤 undefined 参数、加超时、翻译错误码。 */
  _call(op, ...args) {
    if (this.closed) {
      return Promise.reject(new SshError('SFTP_CHANNEL_CLOSED', 'SFTP 通道已关闭，请重试'));
    }
    // ssh2 的签名是 fn(path, [attrs], cb)：undefined 之类的占位必须剔掉，
    // 否则会被当成 attrs 传给服务器。
    const argv = args.filter((v) => v !== undefined);
    const target = typeof argv[0] === 'string' ? argv[0] : '';

    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        // 回调永远不会来了，通道已经卡死；丢弃它，下次请求重建
        this.close();
        reject(new SshError('SFTP_TIMEOUT', `SFTP 操作超时（${op}）：${target}`, { op, path: target }));
      }, this.timeoutMs);
      timer.unref?.();

      try {
        this.sftp[op](...argv, (err, result) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (err) reject(mapSftpError(err, op, target));
          else resolve(result);
        });
      } catch (e) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(mapSftpError(e, op, target));
      }
    });
  }

  /** realpath('.') = 登录用户的主目录，前端用它作为起点。 */
  async realpath(p = '.') {
    const target = normalizeRemotePath(p);
    const abs = await this._call('realpath', target);
    return typeof abs === 'string' && abs.startsWith('/') ? abs : target;
  }

  /**
   * 把输入解析成绝对路径。`.`（未指定路径时的默认值）必须落成主目录，
   * 否则前端拿到的 path 永远是 "."，面包屑和"上一级"都没法算。
   */
  async _resolvePath(p) {
    const n = normalizeRemotePath(p);
    return n === '.' ? this.realpath('.') : n;
  }

  async _lstatOptional(p) {
    try {
      return describeAttrs(await this._call('lstat', p));
    } catch (e) {
      if (e.code === 'SFTP_NOT_FOUND') return null;
      throw e;
    }
  }

  /** 不跟随符号链接。 */
  async lstat(p) {
    const target = await this._resolvePath(p);
    const st = describeAttrs(await this._call('lstat', target));
    const out = { name: basename(target), path: target, ...st };
    if (st.type === 'symlink') out.linkTarget = await this._readlink(target);
    return out;
  }

  /** 跟随符号链接；链接断了就退回 lstat 并标记 broken。 */
  async stat(p) {
    const target = await this._resolvePath(p);
    try {
      const st = describeAttrs(await this._call('stat', target));
      return { name: basename(target), path: target, ...st };
    } catch (e) {
      if (e.code !== 'SFTP_NOT_FOUND') throw e;
      const st = await this._lstatOptional(target);
      if (!st) throw e;
      return {
        name: basename(target),
        path: target,
        ...st,
        broken: st.type === 'symlink',
        linkTarget: st.type === 'symlink' ? await this._readlink(target) : undefined,
      };
    }
  }

  async _readlink(p) {
    try {
      return await this._call('readlink', p);
    } catch {
      return null;
    }
  }

  /**
   * 目录列表。符号链接要额外解析一次：readdir 给的是链接自身的属性，
   * 用户想知道的却是"点进去是不是目录"。
   */
  async list(p, { cursor = 0, limit = DEFAULT_LIMIT, resolveLinks = true } = {}) {
    const dir = await this._resolvePath(p);
    const raw = await this._call('readdir', dir);
    if (!Array.isArray(raw)) throw new SshError('SFTP_FAILED', '远端返回的目录列表格式异常');

    const entries = [];
    for (const item of raw) {
      const name = item?.filename;
      // 跳过 . / .. 与异常名字（含 / 只可能是远端异常，显示出来会让路径拼接出错）
      if (!name || name === '.' || name === '..' || name.includes('/')) continue;
      entries.push({ name, path: joinRemote(dir, name), ...describeAttrs(item.attrs || item) });
    }

    if (resolveLinks) await this._resolveLinks(entries);

    entries.sort(compareEntries);
    const page = paginate(entries, { cursor, limit });
    return {
      path: dir,
      entries: page.entries,
      total: page.total,
      nextCursor: page.nextCursor,
      limit: clampLimit(limit),
    };
  }

  /**
   * 补全专用的目录列举：一次 readdir 拿全量，不分页、不解析软链接、不排序。
   *
   * 与 list() 的区别是刻意的：
   *   · list() 面向文件面板，要排序 + 分页 + 解析软链接，limit 被 MAX_LIMIT 夹住；
   *   · 补全只关心"有没有以这个前缀开头的名字"，排序交给 shellkit.filterEntries，
   *     软链接解析会多打 N 次 stat，分页则会丢掉后半段条目。
   * 仍保留 COMPLETE_MAX_ENTRIES 硬上限并回传 truncated，供上层降级提示。
   */
  async listForComplete(p, { max = COMPLETE_MAX_ENTRIES } = {}) {
    const dir = await this._resolvePath(p);
    const raw = await this._call('readdir', dir);
    if (!Array.isArray(raw)) throw new SshError('SFTP_FAILED', '远端返回的目录列表格式异常');
    const n = Number(max);
    const cap = Number.isFinite(n) && n > 0
      ? Math.min(COMPLETE_MAX_ENTRIES, Math.floor(n))
      : COMPLETE_MAX_ENTRIES;
    const entries = [];
    let truncated = false;
    for (const item of raw) {
      const name = item?.filename;
      // 与 list() 同样的过滤：名字异常会让后续路径拼接出错
      if (!name || name === '.' || name === '..' || name.includes('/')) continue;
      if (entries.length >= cap) { truncated = true; break; }
      entries.push({ name, type: describeAttrs(item.attrs || item).type });
    }
    return { path: dir, entries, total: entries.length, truncated };
  }

  async _resolveLinks(entries) {
    const links = entries.filter((e) => e.type === 'symlink');
    if (!links.length) return;
    await mapLimit(links, 8, async (entry) => {
      entry.linkTarget = await this._readlink(entry.path);
      try {
        const target = describeAttrs(await this._call('stat', entry.path));
        entry.type = target.type;           // 指向目录的链接按目录排、按目录显示
        entry.targetType = target.type;
      } catch {
        entry.broken = true;                // 断链：留着但标出来
      }
    });
  }

  async mkdir(p, { parents = false, mode = 0o755 } = {}) {
    const target = normalizeRemotePath(p);
    if (target === '/' || target === '.') throw invalid('不能创建根目录');
    const bits = parseMode(mode);
    const depth = target.split('/').filter(Boolean).length;
    if (depth > MAX_DEPTH) throw invalid(`目录层级过深（上限 ${MAX_DEPTH}）`);

    if (!parents) {
      const exists = await this._lstatOptional(target);
      if (exists) throw new SshError('SFTP_EXISTS', '目标已存在', { path: target });
      await this._call('mkdir', target, { mode: bits });
      return { ok: true, path: target, created: [target] };
    }

    const created = [];
    let cur = '';
    for (const part of target.split('/').filter(Boolean)) {
      cur = `${cur}/${part}`;
      const exists = await this._lstatOptional(cur);
      if (exists) {
        if (exists.type !== 'dir') {
          throw new SshError('SFTP_EXISTS', `路径中 ${cur} 已存在且不是目录`, { path: cur });
        }
        continue;
      }
      await this._call('mkdir', cur, { mode: bits });
      created.push(cur);
    }
    return { ok: true, path: target, created };
  }

  async rename(from, to, { overwrite = false } = {}) {
    const src = normalizeRemotePath(from);
    const dst = normalizeRemotePath(to);
    if (src === '.' || dst === '.') throw invalid('重命名需要绝对路径');
    if (src === '/' || dst === '/') throw invalid('不能重命名根目录');
    if (src === dst) return { ok: true, from: src, to: dst };
    // 把目录挪进它自己的子目录会造出不可达的死循环，直接拒绝
    if (dst.startsWith(`${src}/`)) throw invalid('不能把目录移动到自己的子目录下');

    const srcStat = await this._lstatOptional(src);
    if (!srcStat) throw new SshError('SFTP_NOT_FOUND', '源路径不存在', { path: src });

    const dstStat = await this._lstatOptional(dst);
    if (dstStat) {
      if (!overwrite) {
        throw new SshError('SFTP_EXISTS', '目标已存在，如需覆盖请显式确认', { path: dst });
      }
      // SFTP 的 rename 对"目标已存在"各服务器行为不一（有的覆盖有的报错），
      // 先删再改名，代价是失去原子性——所以只在你显式勾选覆盖时才走这条路。
      // 目录不能用 size 判断是否为空（目录 size 普遍是 4096），交给 rmdir 去拒绝。
      if (dstStat.type === 'dir') {
        try {
          await this._call('rmdir', dst);
        } catch (e) {
          if (e.code === 'SFTP_FAILED') {
            throw new SshError('SFTP_EXISTS', '目标是非空目录，不能覆盖', { path: dst });
          }
          throw e;
        }
      } else {
        await this._call('unlink', dst);
      }
    }

    await this._call('rename', src, dst);
    return { ok: true, from: src, to: dst };
  }

  /**
   * 服务端复制：把远端已有的文件/目录复制到另一个目录。
   *
   * 「上传」有两种来源——用户电脑上的文件（HTTP raw body）和 NAS 上本来就有的
   * 文件。后者如果走"先下载再上传"，同一份字节要在 NAS↔浏览器之间过两遍，
   * 几十 GB 的目录等于不可用；所以复制全程在 NAS 内部完成，浏览器只收进度。
   *
   * 四个刻意的选择：
   *   ① 先走一遍源拿到总字节数：进度条要有真实分母，也能在写第一个字节之前
   *      发现节点过多并失败，而不是复制到一半才中断；
   *   ② 目标存在就拒绝，除非调用方显式 overwrite——静默覆盖别人的文件不可接受；
   *   ③ 中途失败/取消时删掉半成品：一个内容不完整、名字却正常的文件，
   *      比一个明确的失败危险得多；
   *   ④ 软链接按目标内容复制（跟随）。SFTP 的 symlink 各服务器支持不一致，
   *      "复制出来打不开的链接"比"复制成普通文件"更糟；断链跳过并计数。
   */
  async copyRemote(from, toDir, { overwrite = false, onPlan, onProgress, signal, maxNodes = MAX_COPY_NODES } = {}) {
    const src = await this._resolvePath(from);
    if (src === '/' || src === '.') throw invalid('不能复制根目录');
    const toIn = normalizeRemotePath(toDir);
    const dstDir = toIn === '.' ? await this.realpath('.') : toIn;

    const srcStat = await this.stat(src);
    const dirStat = await this._lstatOptional(dstDir);
    if (!dirStat) throw new SshError('SFTP_NOT_FOUND', '目标目录不存在', { path: dstDir });
    if (dirStat.type !== 'dir') throw new SshError('SFTP_NOT_A_DIR', '目标不是目录', { path: dstDir });

    const dst = joinRemote(dstDir, basename(src));
    if (dst === src) throw invalid('源和目标是同一个位置');
    if (dst.startsWith(`${src}/`)) throw invalid('不能把目录复制到它自己的子目录下');

    const plan = { files: [], dirs: [], skipped: [], total: 0 };
    if (srcStat.type === 'dir') {
      await this._planCopy(src, dst, plan, maxNodes);
    } else {
      plan.files.push({ src, dst, mode: srcStat.mode, size: srcStat.size });
      plan.total = srcStat.size || 0;
    }

    const existing = await this._lstatOptional(dst);
    if (existing && !overwrite) {
      throw new SshError('SFTP_EXISTS', '目标已存在，如需覆盖请显式确认', { path: dst });
    }
    if (existing) await this.remove(dst, { recursive: true });

    const count = { total: plan.total, files: plan.files.length, dirs: plan.dirs.length, skipped: plan.skipped.length };
    if (typeof onPlan === 'function') await onPlan(count);

    const abortIfAsked = () => {
      if (signal?.aborted) throw new SshError('ABORTED', '已取消', { op: 'copy', path: dst });
    };

    let bytes = 0;
    try {
      for (const d of plan.dirs) {
        abortIfAsked();
        await this.mkdir(d.dst, { mode: d.mode });
      }
      for (const f of plan.files) {
        abortIfAsked();
        let last = -1;
        bytes += await this._copyFile(f.src, f.dst, f.mode, (got) => {
          // 64KB 一次，进度条既不会"一格一格跳"，也不会把事件本身变成瓶颈
          if (got - last < 65536) return;
          last = got;
          if (typeof onProgress === 'function') onProgress(bytes + got, plan.total);
        }, signal);
        if (typeof onProgress === 'function') onProgress(bytes, plan.total);
      }
    } catch (e) {
      // 半成品比失败更危险：清理掉已经写出去的那一份（顶层整棵树）
      try {
        await this.remove(dst, { recursive: true });
      } catch {
        /* 清理失败就留着，日志里能查到 */
      }
      throw e;
    }

    return { ok: true, from: src, path: dst, bytes, ...count };
  }

  /* 远端文件 → NAS 本地磁盘。
   *
   * 和 /api/sftp/download 的区别只有"写哪儿"：这条路不经过浏览器，所以
   *   ① 大文件不受浏览器内存/标签页限制；
   *   ② 落地路径是服务端算出来的，前端能直接写进传输记录——用户不会
   *      再问"刚才那个文件到底存哪了"。
   *
   * 同名默认**不覆盖**，而是找 `名字 (1).ext`：下载是"另存一份"，静默盖掉
   * 已有的文件比多一个序号危险得多。要覆盖必须显式传 overwrite。
   */
  async saveToLocal(localDir, remotePath, { overwrite = false, onPlan, onProgress, signal } = {}) {
    const src = await this._resolvePath(remotePath);
    const st = await this.stat(src);
    if (st.type === 'dir') {
      throw new SshError('SFTP_IS_DIR', '不能直接保存目录：请先打包，或进入目录逐个下载', { path: src });
    }

    const dir = pathResolve(String(localDir || ''));
    await fsp.mkdir(dir, { recursive: true });
    const dst = await this._localTarget(dir, pathBase(src), overwrite);
    const size = st.size || 0;
    if (typeof onPlan === 'function') await onPlan({ total: size, name: pathBase(dst), dir });

    const rs = await this.openRead(src);
    const ws = fsLocal.createWriteStream(dst, { mode: 0o644 });
    const abort = () => {
      try { rs.destroy(); } catch { /* ignore */ }
      try { ws.destroy(); } catch { /* ignore */ }
    };
    signal?.addEventListener('abort', abort, { once: true });

    let got = 0;
    let last = 0;
    rs.on('data', (chunk) => {
      got += chunk.length;
      // 64KB 一个事件：再密就是拿进度事件换吞吐了
      if (got - last >= 65536) {
        last = got;
        onProgress?.(got, size);
      }
    });

    try {
      await pipeline(rs, ws);
      onProgress?.(got, size);
      return { ok: true, from: src, path: dst, name: pathBase(dst), bytes: got, size };
    } catch (e) {
      // 半截文件比明确失败危险：删掉再报错
      await fsp.rm(dst, { force: true }).catch(() => {});
      if (signal?.aborted) throw new SshError('ABORTED', '已取消', { op: 'save', path: src });
      if (e instanceof SshError) throw e;
      throw new SshError('SFTP_SAVE_FAILED', `保存到 NAS 失败：${e?.message || e}`, { path: src, to: dst });
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }

  /** 本地落点：同名时依次试 `x (1).ext`、`x (2).ext`……最多 999 个。 */
  async _localTarget(dir, name, overwrite) {
    const ext = pathExt(name);
    const stem = ext ? name.slice(0, -ext.length) : name;
    const free = async (p) => !(await fsp.access(p).then(() => true, () => false));
    if (overwrite) return pathJoin(dir, name);

    let candidate = pathJoin(dir, name);
    for (let i = 1; i <= 999; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      if (await free(candidate)) return candidate;
      candidate = pathJoin(dir, `${stem} (${i})${ext}`);
    }
    throw new SshError('SFTP_EXISTS', '同名文件太多，换一个保存目录', { path: pathJoin(dir, name) });
  }


  async _planCopy(srcDir, dstDir, plan, maxNodes) {
    const queue = [{ src: srcDir, dst: dstDir }];
    while (queue.length) {
      const { src, dst } = queue.shift();
      const st = await this._statOptional(src);
      if (!st) { plan.skipped.push(src); continue; }
      plan.dirs.push({ dst, mode: st.mode });
      if (plan.files.length + plan.dirs.length > maxNodes) {
        throw new SshError('SFTP_TOO_MANY', `目录内条目超过 ${maxNodes} 个，已中止（请分几次复制）`, { path: srcDir });
      }

      const items = await this._call('readdir', src);
      for (const item of Array.isArray(items) ? items : []) {
        const name = item?.filename;
        if (!name || name === '.' || name === '..' || name.includes('/')) continue;
        const childSrc = joinRemote(src, name);
        const childDst = joinRemote(dst, name);
        let attrs = describeAttrs(item.attrs || item);
        if (attrs.type === 'symlink') {
          const target = await this._statOptional(childSrc);
          if (!target) { plan.skipped.push(childSrc); continue; }
          attrs = target;
        }
        if (attrs.type === 'dir') {
          queue.push({ src: childSrc, dst: childDst });
        } else {
          plan.files.push({ src: childSrc, dst: childDst, mode: attrs.mode, size: attrs.size || 0 });
          plan.total += attrs.size || 0;
        }
      }
    }
  }

  async _statOptional(p) {
    try {
      return describeAttrs(await this._call('stat', p));
    } catch (e) {
      if (e.code === 'SFTP_NOT_FOUND') return null;
      throw e;
    }
  }

  /** 单个文件的流式复制：两端都是同一条 SFTP 通道上的流，字节不落 NAS 磁盘。 */
  async _copyFile(src, dst, mode, onChunk, signal) {
    let bits = 0o644;
    try {
      bits = parseMode(mode ?? '644');
    } catch {
      /* 远端属性异常时用 644，不要把整单复制卡在权限位上 */
    }

    const rs = await this.openRead(src);
    const ws = await this.openWrite(dst, { mode: bits, overwrite: false });
    return new Promise((resolve, reject) => {
      let got = 0;
      let done = false;
      const fail = (e) => {
        if (done) return;
        done = true;
        try { rs.destroy(); } catch { /* ignore */ }
        try { ws.destroy(); } catch { /* ignore */ }
        reject(e);
      };
      rs.on('data', (chunk) => {
        got += chunk.length;
        onChunk?.(got);
        if (signal?.aborted) fail(new SshError('ABORTED', '已取消', { op: 'copy', path: dst }));
      });
      rs.on('error', (e) => fail(mapSftpError(e, 'read', src)));
      ws.on('error', (e) => fail(mapSftpError(e, 'write', dst)));
      const finish = () => {
        if (done) return;
        done = true;
        resolve(got);
      };
      ws.on('finish', finish);
      ws.on('close', finish);
      rs.pipe(ws);
    });
  }

  async remove(p, { recursive = false } = {}) {
    const target = normalizeRemotePath(p);
    if (target === '/' || target === '.') throw invalid('拒绝删除根目录');

    const st = await this._lstatOptional(target);
    if (!st) throw new SshError('SFTP_NOT_FOUND', '目标不存在', { path: target });

    // 符号链接只删链接本身，绝不跟进目标——这是 rm -rf 的经典事故点
    if (st.type !== 'dir') {
      await this._call('unlink', target);
      return { ok: true, path: target, removed: 1 };
    }

    if (!recursive) {
      try {
        await this._call('rmdir', target);
      } catch (e) {
        // 各服务器对"目录非空"都只回一个笼统的 FAILURE，这里翻译成可操作的话，
        // 否则用户看到的只是"远端拒绝了该操作"
        if (e.code === 'SFTP_FAILED') {
          throw new SshError('SFTP_NOT_EMPTY', '目录非空：需要递归删除', { path: target });
        }
        throw e;
      }
      return { ok: true, path: target, removed: 1 };
    }

    let nodes = 0;
    const dirs = [];
    const queue = [target];
    while (queue.length) {
      const dir = queue.pop();
      dirs.push(dir);
      const items = await this._call('readdir', dir);
      for (const item of Array.isArray(items) ? items : []) {
        const name = item?.filename;
        if (!name || name === '.' || name === '..' || name.includes('/')) continue;
        const child = joinRemote(dir, name);
        nodes += 1;
        if (nodes > MAX_REMOVE_NODES) {
          throw new SshError('SFTP_TOO_MANY', `目录内条目超过 ${MAX_REMOVE_NODES} 个，已中止（请分批或在终端中处理）`, {
            path: target,
          });
        }
        if (typeOf(item.attrs || item) === 'dir') queue.push(child);
        else await this._call('unlink', child);
      }
    }
    for (const dir of dirs.reverse()) await this._call('rmdir', dir);
    return { ok: true, path: target, removed: nodes + dirs.length };
  }

  async chmod(p, mode) {
    const target = normalizeRemotePath(p);
    if (target === '.' || target === '/') throw invalid('需要具体路径');
    const bits = parseMode(mode);
    await this._call('setstat', target, { mode: bits });
    return { ok: true, path: target, mode: bits.toString(8).padStart(3, '0') };
  }

  /**
   * 把整个文件读进内存（编辑器、保存前比对哈希用）。
   *
   * 和下载流不同，这里必须先把大小卡死：调用方要的是一份完整文本，
   * 读到一半发现超限再中断，内存已经吃进去了。所以先 stat 再决定。
   */
  async readBuffer(p, { maxBytes = Infinity } = {}) {
    const target = await this._resolvePath(p);
    const st = await this._call('stat', target);
    const size = Number(st?.size) || 0;
    if (size > maxBytes) {
      throw new SshError('SFTP_TOO_LARGE', `文件超过读取上限（${size} > ${maxBytes} 字节）`, {
        path: target,
        size,
        limit: maxBytes,
      });
    }

    const stream = await this._untilReady(
      this.sftp.createReadStream(target, { autoClose: true, highWaterMark: READ_CHUNK }),
      'open',
      target
    );

    return new Promise((resolve, reject) => {
      const chunks = [];
      let got = 0;
      let done = false;
      const fail = (e) => {
        if (done) return;
        done = true;
        try {
          stream.destroy();
        } catch {
          /* ignore */
        }
        reject(e);
      };
      stream.on('data', (chunk) => {
        got += chunk.length;
        // 远端报的大小可能不准（读的过程中被别人追加），兜一层
        if (got > maxBytes) {
          fail(new SshError('SFTP_TOO_LARGE', '文件在读取过程中变大，已中止', { path: target, limit: maxBytes }));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks));
      });
      stream.on('error', (e) => fail(mapSftpError(e, 'read', target)));
    });
  }

  /**
   * 原子写：先写同目录下的临时文件，再 rename 覆盖目标。
   *
   * 直接以 `w` 打开目标会先截断——写到一半断线，原文件就变成 0 字节。
   * rename 在 POSIX 上是原子的，读者要么看到旧内容，要么看到新内容。
   * 少数服务器（非 POSIX 后端）拒绝覆盖，这时退回"先删再改名"，
   * 代价是失去原子性，但至少用户点保存能成功。
   */
  async writeBufferAtomic(p, buf, { mode = 0o644 } = {}) {
    const target = await this._resolvePath(p);
    if (target === '/' || target === '.') throw invalid('需要一个具体文件路径');
    const dir = target.slice(0, target.lastIndexOf('/')) || '/';
    const base = target.slice(target.lastIndexOf('/') + 1);
    // 临时文件藏在同目录（跨目录 rename 可能失败），以点开头，失败时一眼能看出是我们的
    const tmp = joinRemote(dir, `.${base}.sshapp-${randomBytes(4).toString('hex')}.tmp`);

    const sink = await this.openWrite(tmp, { mode, overwrite: false });
    try {
      await new Promise((resolve, reject) => {
        sink.once('error', reject);
        sink.end(buf, resolve);
      });
    } catch (e) {
      try {
        await this._call('unlink', tmp);
      } catch {
        /* 清理失败就留着，日志里能查到 */
      }
      throw mapSftpError(e, 'write', tmp);
    }

    // 新建文件的权限会被 umask 削掉，显式补回来（密钥文件 600 是硬要求）
    try {
      await this._call('setstat', tmp, { mode });
    } catch {
      /* 有些服务器只允许在打开时设权限，失败不致命 */
    }

    try {
      await this._call('rename', tmp, target);
    } catch (e) {
      if (e.code !== 'SFTP_FAILED' && e.code !== 'SFTP_UNSUPPORTED') {
        try {
          await this._call('unlink', tmp);
        } catch {
          /* ignore */
        }
        throw e;
      }
      try {
        await this._call('unlink', target);
        await this._call('rename', tmp, target);
      } catch (e2) {
        try {
          await this._call('unlink', tmp);
        } catch {
          /* ignore */
        }
        throw e2;
      }
    }
    return { path: target, size: buf.length, mode: mode.toString(8).padStart(3, '0') };
  }

  /**
   * 打开远端读流（下载）。走的是同一条 SFTP 通道，不额外建连。
   *
   * 这里必须等 `ready` 才返回：OPEN 的失败（不存在、权限不足）是异步的，
   * 如果直接返回流，HTTP 头已经发出去了，用户只能拿到一个被截断的 200。
   */
  async openRead(p) {
    const target = await this._resolvePath(p);
    const stream = this.sftp.createReadStream(target, { autoClose: true, highWaterMark: READ_CHUNK });
    return this._untilReady(stream, 'open', target);
  }

  /**
   * 打开远端写流（上传）。`overwrite=false` 时由调用方先判存在性——
   * 这里用 `wx`（独占创建）让远端再兜一层，避免"检查完到写入之间"被别人抢先建了同名文件。
   */
  async openWrite(p, { mode = 0o644, overwrite = true } = {}) {
    const target = normalizeRemotePath(p);
    if (target === '.' || target === '/') throw invalid('需要一个具体文件路径');
    const stream = this.sftp.createWriteStream(target, {
      flags: overwrite ? 'w' : 'wx',
      mode,
      autoClose: true,
    });
    return this._untilReady(stream, 'write', target);
  }

  /** 等流真正打开；超时说明通道卡死，销毁流并让调用方拿到明确错误。 */
  _untilReady(stream, op, target) {
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) {
          try {
            stream.destroy();
          } catch {
            /* ignore */
          }
          reject(mapSftpError(err, op, target));
        } else {
          resolve(stream);
        }
      };
      const timer = setTimeout(() => finish(new SshError('SFTP_TIMEOUT', `打开远端文件超时：${target}`, { op, path: target })), this.timeoutMs);
      timer.unref?.();
      stream.once('ready', () => finish(null));
      stream.once('error', finish);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.sftp.end();
    } catch {
      /* ignore */
    }
    try {
      this.sftp.destroy?.();
    } catch {
      /* ignore */
    }
  }
}

function basename(p) {
  if (p === '/' || p === '.') return p;
  const i = p.lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}

/** 子系统被禁用是最常见的一类失败，单独给出可操作的提示。 */
export function translateOpenError(err) {
  if (err instanceof SshError) return err;
  const msg = String(err?.message || err);
  if (/subsystem|Channel open failure|Unable to start|open failed/i.test(msg)) {
    return new SshError(
      'SFTP_UNAVAILABLE',
      '远端没有启用 SFTP 子系统（检查 sshd_config 里的 Subsystem sftp），或当前账号被限制',
      { detail: msg }
    );
  }
  return mapSftpError(err, 'sftp');
}
