// 原子写：write → fsync(file) → rename → fsync(dir)
// 缺任何一步，断电后都可能得到 0 字节文件（见 docs/04-finallyshell分析.md P1-1）。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export async function writeFileAtomic(file, data) {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });

  const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  const fh = await fsp.open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync(); // ① 数据落盘
  } finally {
    await fh.close();
  }

  await fsp.rename(tmp, file); // ② 原子替换

  // ③ 目录项落盘；Windows 不允许以只读方式打开目录，忽略失败
  try {
    const dh = await fsp.open(dir, 'r');
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } catch {
    /* 非 POSIX 文件系统，跳过 */
  }
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error(`无法解析 ${file}: ${e.message}`);
  }
}

export async function writeJson(file, value) {
  await writeFileAtomic(file, Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8'));
}

/** 串行化同一文件的写入，避免并发 rename 互相覆盖 */
const locks = new Map();
export function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(key, next.catch(() => {}));
  return next;
}
