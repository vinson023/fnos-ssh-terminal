// 审计日志（M3-05）：只追加的 JSONL + 反向分页读取。
//
// 为什么不用「读整份文件再 slice」：审计是只增不减的，一台 NAS 跑上一年
// 几十万行很正常，每次打开页面都全量解析会把进程内存打满、把 IO 打满。
// 这里从文件尾部按 64KB 块往回读，够 limit 条就停，单次最多扫 8MB——
// 前端「加载更多」靠 before 游标继续往回走，老记录一样翻得到。
//
// 游标用「行的起始字节偏移」而不是行号：日志只追加在尾部，偏移不会漂，
// 边看边有新记录写入也不会串页。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 500;
const CHUNK = 64 * 1024;
const MAX_SCAN = 8 * 1024 * 1024;

/** 组装一条记录：ts 与 uid 由服务端填，放在最后，客户端改不了。 */
export function makeRecord(uid, entry) {
  return { ...entry, ts: new Date().toISOString(), uid: String(uid || '') };
}

/**
 * 追加一条。用 'a'（O_APPEND）打开——并发写不会互相覆盖，也不存在
 * 「先读后写」把别人刚写的记录抹掉的可能。目录 0700、文件 0600。
 */
export async function appendAudit(file, uid, entry) {
  const rec = makeRecord(uid, entry);
  const line = JSON.stringify(rec) + '\n';
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fsp.appendFile(file, line, { mode: 0o600 });
  return rec;
}

/** 无法归属到某个用户的拒绝事件（身份不合法 / 缺身份）写到共享的 denied.log。 */
export async function appendDenied(file, entry) {
  const rec = makeRecord('', entry);
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fsp.appendFile(file, JSON.stringify(rec) + '\n', { mode: 0o600 });
  return rec;
}

/* ───────────────────────── 过滤 ───────────────────────── */

function toMs(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/**
 * @param {{from?: string|number, to?: string|number, type?: string, q?: string}} o
 * type 支持逗号分隔的前缀：`session` 命中 session_open/session_close，
 * `sftp_rename` 只命中它自己。
 */
export function buildFilter(o = {}) {
  const from = toMs(o.from);
  const to = toMs(o.to);
  const types = String(o.type || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const q = String(o.q || '').trim().toLowerCase();
  return { from, to, types, q };
}

export function matchRecord(rec, f) {
  if (!rec || typeof rec !== 'object') return false;
  if (f.from !== null || f.to !== null) {
    const t = Date.parse(rec.ts);
    if (!Number.isFinite(t)) return false;
    if (f.from !== null && t < f.from) return false;
    // to 按「含当天」处理：前端传的是日期，用户理解的是到这天结束
    if (f.to !== null && t > f.to) return false;
  }
  if (f.types.length) {
    const ev = String(rec.event || '');
    if (!f.types.some((t) => ev === t || ev.startsWith(`${t}_`))) return false;
  }
  if (f.q) {
    let hay = '';
    try {
      hay = JSON.stringify(rec).toLowerCase();
    } catch {
      hay = '';
    }
    if (!hay.includes(f.q)) return false;
  }
  return true;
}

function parseLine(buf) {
  const text = buf.toString('utf8');
  if (!text.trim()) return null;
  try {
    const rec = JSON.parse(text);
    return rec && typeof rec === 'object' ? rec : null;
  } catch {
    return null;
  }
}

/* ───────────────────── 反向分页读取 ───────────────────── */

/**
 * 从文件尾部往回读一页。返回的 entries 是「新 → 旧」。
 *
 * @param {string} file
 * @param {{from?:any,to?:any,type?:string,q?:string,limit?:number,before?:number,maxScanBytes?:number}} o
 * @returns {Promise<{entries:object[], next:number|null, hasMore:boolean, size:number, scanned:number, bad:number}>}
 */
export async function queryAudit(file, o = {}) {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(o.limit) || DEFAULT_LIMIT));
  const maxScan = Math.min(64 * 1024 * 1024, Math.max(CHUNK, Number(o.maxScanBytes) || MAX_SCAN));
  const filter = buildFilter(o);

  let size = 0;
  try {
    size = (await fsp.stat(file)).size;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { entries: [], next: null, hasMore: false, size: 0, scanned: 0, bad: 0 };
  }

  // before 缺省 = 文件尾；文件被别人截短过就退回到当前长度，不至于读出空洞
  let pos = Number.isFinite(Number(o.before)) && o.before !== null ? Math.min(Number(o.before), size) : size;
  if (pos <= 0) return { entries: [], next: null, hasMore: false, size, scanned: 0, bad: 0 };

  const entries = [];
  let next = null;
  let hasMore = false;
  let scanned = 0;
  let bad = 0;
  // carry：上一块开头那段「本行还没读到开头」的字节，拼到更早一块的尾部。
  // 用 Buffer 拼而不是字符串拼——块边界可能正好切开一个多字节字符，
  // 先 toString 会变成替换符，中文路径就毁了。
  let carry = null;

  const fh = await fsp.open(file, 'r');
  try {
    outer: while (pos > 0) {
      if (scanned >= maxScan) {
        hasMore = true;
        break;
      }
      const start = Math.max(0, pos - CHUNK);
      const len = pos - start;
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, start);
      if (bytesRead <= 0) break;
      scanned += bytesRead;
      const block = buf.subarray(0, bytesRead);
      const chunk = carry && carry.length ? Buffer.concat([block, carry]) : block;

      const parts = [];
      let from = 0;
      let firstBreak = -1;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk[i] !== 10) continue;
        if (firstBreak < 0) firstBreak = i;
        parts.push({ off: start + from, buf: chunk.subarray(from, i) });
        from = i + 1;
      }
      // 块首那段没有换行收尾，说明它的前半截在更早的块里：留到下一轮拼
      if (firstBreak >= 0) carry = chunk.subarray(0, firstBreak);
      else carry = chunk; // 整块都没换行：超长行，继续往前找它的开头
      const skipFirst = firstBreak >= 0 && start > 0;

      for (let i = parts.length - 1; i >= 0; i -= 1) {
        if (skipFirst && i === 0) break;
        const p = parts[i];
        if (!p.buf.length) continue;
        const rec = parseLine(p.buf);
        if (!rec) {
          bad += 1;
          continue;
        }
        if (!matchRecord(rec, filter)) continue;
        entries.push(rec);
        if (entries.length >= limit) {
          next = p.off;
          hasMore = true;
          break outer;
        }
      }
      pos = start;
    }
  } finally {
    await fh.close();
  }

  // 走到文件头了：没有更老的了
  if (pos <= 0 && !hasMore) next = null;
  return { entries, next, hasMore, size, scanned, bad };
}

/* ───────────────────────── 导出 ───────────────────────── */

const CSV_COLUMNS = ['时间', '用户', '事件', '主机', '目标', '来源 IP', '时长(秒)', '退出码', '结果', '详情'];

function csvCell(v) {
  if (v === undefined || v === null) return '';
  const s = String(v);
  // Excel 会把 =/+/-/@ 开头的单元格当公式执行，审计内容来自远端文件名，
  // 必须挡住这一手（CSV 注入）
  const guarded = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

export function targetOf(rec) {
  if (!rec) return '';
  if (rec.path) return rec.path;
  if (rec.tunnel) return rec.tunnel;
  if (rec.from !== undefined && rec.to !== undefined && !rec.ip) return `${rec.from} → ${rec.to}`;
  if (rec.from) return rec.from;
  return '';
}

export function resultOf(rec) {
  if (!rec) return '';
  if (rec.event === 'session_close') {
    if (rec.exitCode === 0 || rec.exitCode === null) return '正常结束';
    return `退出码 ${rec.exitCode}${rec.signal ? ` (${rec.signal})` : ''}`;
  }
  if (rec.event === 'access_denied') return '拒绝';
  if (rec.event === 'hostkey_changed') return '密钥变更';
  if (rec.event === 'hostkey_unknown') return '未知密钥';
  if (rec.ok === false) return '失败';
  return '';
}

/** 按文件顺序（旧 → 新）遍历，供导出使用；流式，不会把整份日志读进内存。 */
export async function* iterateAudit(file, o = {}) {
  const filter = buildFilter(o);
  let stream;
  try {
    stream = createReadStream(file, { encoding: 'utf8' });
  } catch {
    return;
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (matchRecord(rec, filter)) yield rec;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

/** CSV 表头带 BOM——不带的话 Excel 打开是乱码，用户会以为导出坏了。 */
export function csvHeader() {
  return `\uFEFF${CSV_COLUMNS.join(',')}\n`;
}

export function csvLine(rec) {
  const dur = Number(rec.durationMs);
  return `${[
    rec.ts,
    rec.uid,
    rec.event,
    rec.host ? `${rec.host}:${rec.port ?? ''}` : '',
    targetOf(rec),
    rec.ip || '',
    Number.isFinite(dur) ? Math.round(dur / 1000) : '',
    rec.exitCode ?? '',
    resultOf(rec),
    // 详情只留业务字段，ts/uid/event 已经在前面几列了
    JSON.stringify(detailOf(rec)),
  ].map(csvCell).join(',')}\n`;
}

/** 详情里去掉已经单列的字段，避免同一份数据出现两遍。 */
export function detailOf(rec) {
  const skip = new Set(['ts', 'uid', 'event', 'host', 'port', 'path', 'tunnel', 'ip', 'durationMs', 'exitCode']);
  const out = {};
  for (const [k, v] of Object.entries(rec)) {
    if (skip.has(k)) continue;
    out[k] = v;
  }
  return out;
}
