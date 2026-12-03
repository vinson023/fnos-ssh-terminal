// 远程文本编辑器（M4-05）的服务端部分。
//
// 职责边界：这里只处理"字节 ↔ 文本"的转换和保存时的并发控制，不碰 HTTP、
// 不碰 UI。真正的读写仍由 SftpService 完成（复用会话上已有的 SFTP 通道）。
//
// 三个容易踩的坑，都在这里集中处理：
//   ① 编码：远端文件不一定是 UTF-8。先看 BOM，再严格解 UTF-8，失败后退到
//      GB18030 / Big5。保存时必须用**同一个**编码写回，否则中文会变问号。
//   ② 换行：Windows 上编辑过的文件是 CRLF。内部统一成 LF（textarea 就是这么
//      算列的），保存时再还原，避免"只改一个字符却整文件 diff"。
//   ③ 并发：编辑器打开后文件可能被别人改过。保存时带 baseHash，服务端重算
//      当前内容的哈希，对不上就报冲突，让用户自己决定覆盖还是重载。
//
// 写入采用"同目录临时文件 + rename"，避免写一半断线把原文件截断成空文件。
import { createHash, randomBytes } from 'node:crypto';
import iconv from 'iconv-lite';

import { SshError } from './sshsession.js';

/** 编辑器能打开的文件上限。2 MiB 足够覆盖配置、脚本、日志片段，又不会把浏览器拖死。 */
export const MAX_EDIT_BYTES = Number(process.env.EDITOR_MAX_BYTES) > 0
  ? Number(process.env.EDITOR_MAX_BYTES)
  : 2 * 1024 * 1024;

/** 判定二进制时只看开头这么多字节——真正的文本文件不会在 8KB 内藏 NUL。 */
const SNIFF_BYTES = 8192;

/** 支持的编码。key 是 API 里用的名字，value 是 iconv-lite 的名字。 */
const ENCODINGS = {
  utf8: { iconv: 'utf8', label: 'UTF-8' },
  gb18030: { iconv: 'gb18030', label: 'GB18030' },
  gbk: { iconv: 'gbk', label: 'GBK' },
  big5: { iconv: 'big5', label: 'Big5' },
  shift_jis: { iconv: 'shift_jis', label: 'Shift_JIS' },
  'euc-kr': { iconv: 'euc-kr', label: 'EUC-KR' },
  utf16le: { iconv: 'utf16-le', label: 'UTF-16LE' },
};

export function isEncoding(name) {
  return Object.hasOwn(ENCODINGS, String(name || '').toLowerCase());
}

export function encodingLabel(name) {
  return ENCODINGS[String(name || '').toLowerCase()]?.label || String(name || '');
}

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

/* ───────────────────────── 二进制判定 ───────────────────────── */

/**
 * 是不是二进制。判据只有两条，故意保守：
 *   · 出现 NUL 字节（C 字符串终止符，文本文件不会有）；
 *   · 控制字符占比超过 10%（排除 \t \n \f \r 与 ESC，日志里的颜色码不算）。
 * UTF-16 文本天然带 NUL，所以要先看 BOM 再判。
 */
export function looksBinary(buf) {
  if (!buf?.length) return false;
  if (buf[0] === 0xff && buf[1] === 0xfe) return false;
  if (buf[0] === 0xfe && buf[1] === 0xff) return false;
  const n = Math.min(buf.length, SNIFF_BYTES);
  let ctrl = 0;
  for (let i = 0; i < n; i += 1) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) ctrl += 1;
  }
  return ctrl / n > 0.1;
}

/* ───────────────────────── 编码 ───────────────────────── */

const BOM_UTF8 = Buffer.from([0xef, 0xbb, 0xbf]);
const BOM_LE = Buffer.from([0xff, 0xfe]);
const BOM_BE = Buffer.from([0xfe, 0xff]);

function decodeUtf8Strict(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

/**
 * 字节 → { text, encoding, bom, warn }。
 * 顺序很重要：BOM 优先（UTF-16 的 NUL 会让其他判据失效），然后严格 UTF-8，
 * 再退到中文/日文常见编码，并且用"编回去是否等长"验证猜测，不做无声替换。
 */
export function decodeText(buf) {
  if (buf.length >= 3 && buf.subarray(0, 3).equals(BOM_UTF8)) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf8', bom: true };
  }
  if (buf.length >= 2 && buf.subarray(0, 2).equals(BOM_LE)) {
    return { text: iconv.decode(buf.subarray(2), 'utf16-le'), encoding: 'utf16le', bom: true };
  }
  if (buf.length >= 2 && buf.subarray(0, 2).equals(BOM_BE)) {
    // 只认 LE：BE 极少见，且 iconv 的名字在各平台不一致，宁可标出来让用户自己看
    return {
      text: iconv.decode(buf.subarray(2), 'utf16-be'),
      encoding: 'utf16le',
      bom: true,
      warn: '文件是 UTF-16BE，保存时会转为 UTF-16LE（内容不变，字节序会变）',
    };
  }

  const utf8 = decodeUtf8Strict(buf);
  if (utf8 !== null) return { text: utf8, encoding: 'utf8', bom: false };

  for (const name of ['gb18030', 'big5']) {
    const text = iconv.decode(buf, name);
    if (iconv.encode(text, name).equals(buf)) return { text, encoding: name, bom: false };
  }
  const text = iconv.decode(buf, 'gb18030');
  return {
    text,
    encoding: 'gb18030',
    bom: false,
    warn: '无法确定文件编码，已按 GB18030 打开；保存后字节可能变化',
  };
}

/** 文本 → 字节。bom 只对 UTF-8 / UTF-16LE 有意义。 */
export function encodeText(text, encoding = 'utf8', bom = false) {
  const key = String(encoding || 'utf8').toLowerCase();
  const spec = ENCODINGS[key];
  if (!spec) throw new SshError('SFTP_BAD_ENCODING', `不支持的编码：${encoding}`);
  if (key === 'utf8') {
    const body = Buffer.from(text, 'utf8');
    return bom ? Buffer.concat([BOM_UTF8, body]) : body;
  }
  if (key === 'utf16le') {
    const body = iconv.encode(text, spec.iconv);
    return bom ? Buffer.concat([BOM_LE, body]) : body;
  }
  return iconv.encode(text, spec.iconv);
}

/* ───────────────────────── 换行 ───────────────────────── */

/** 统计主导换行符。只看开头 64KB——足够判断，也不用为 2MB 文件跑两遍正则。 */
export function detectEol(text) {
  const sample = String(text || '').slice(0, 65536);
  const crlf = (sample.match(/\r\n/g) || []).length;
  const cr = (sample.match(/\r(?!\n)/g) || []).length;
  const lf = (sample.match(/(?<!\r)\n/g) || []).length;
  if (crlf && crlf >= lf && crlf >= cr) return 'crlf';
  if (cr && cr > lf) return 'cr';
  return 'lf';
}

/** 统一成 LF（编辑器内部只认 \n，光标行列才算得准）。 */
export function toLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 保存时还原换行风格。 */
export function applyEol(text, eol) {
  const t = String(text ?? '');
  if (eol === 'crlf') return t.replace(/\n/g, '\r\n');
  if (eol === 'cr') return t.replace(/\n/g, '\r');
  return t;
}

/* ───────────────────────── 新建 ───────────────────────── */

/**
 * 校验用户输入的文件名。
 *
 * 只拒绝"肯定会出事"的输入，不做过度的白名单：中文、空格、点开头（.env、
 * .gitignore）都是合法文件名，一封了之只会逼用户去终端里绕。
 *   · 空、`/`（含路径成分就不叫"文件名"了）、NUL
 *   · `.` 与 `..`（前者等于目录本身，后者是穿越）
 *   · 超过 255 字节（ext4/xfs 的单个文件名上限）
 */
export function validateFileName(name) {
  const s = String(name ?? '');
  if (!s.trim()) throw new SshError('BAD_REQUEST', '文件名不能为空');
  if (s.includes('/')) throw new SshError('BAD_REQUEST', '文件名里不能包含 “/”，请在上方选择目录');
  if (s.includes('\0')) throw new SshError('BAD_REQUEST', '文件名里不能包含 NUL 字符');
  if (s === '.' || s === '..') throw new SshError('BAD_REQUEST', `“${s}” 不是合法的文件名`);
  if (/[\x00-\x1f\x7f]/.test(s)) throw new SshError('BAD_REQUEST', '文件名里不能包含控制字符');
  if (Buffer.byteLength(s, 'utf8') > 255) throw new SshError('BAD_REQUEST', '文件名超过 255 字节');
  return s;
}

/**
 * 在指定目录下新建一个文本文件。
 *
 * 之所以不给 `write-text` 加个 `create: true` 开关，而是单独开一个入口：
 * 保存的语义是"覆盖我已经读到的那个版本"（必须带 baseHash），新建的语义是
 * "这个名字还不存在"。混在一起后，`force` 就同时意味着"覆盖别人的修改"和
 * "覆盖别人刚建的文件"，冲突提示没法写清楚。
 *
 * 默认拒绝覆盖已存在的文件（SFTP_EXISTS），只有用户明确点"仍然覆盖"才传 force。
 */
export async function createTextFile(svc, dir, name, opts = {}) {
  const {
    text = '',
    encoding = 'utf8',
    bom = false,
    eol = 'lf',
    mode = 0o644,
    force = false,
    maxBytes = MAX_EDIT_BYTES,
  } = opts;

  const clean = validateFileName(name);
  const enc = String(encoding || 'utf8').toLowerCase();
  if (!isEncoding(enc)) throw new SshError('SFTP_BAD_ENCODING', `不支持的编码：${encoding}`);
  if (typeof text !== 'string') throw new SshError('BAD_REQUEST', 'text 必须是字符串');

  // 目录本身必须存在且真的是目录：把文件写到一个不存在的路径，
  // 用户看到的是"创建成功"但列表里什么都没有（rename 到不存在的目录会失败，
  // 有的服务器却回 OK）。
  const base = await svc.realpath(dir || '.');
  const dirStat = await svc.stat(base);
  if (dirStat.type !== 'dir') {
    throw new SshError('SFTP_NOT_A_DIR', `${base} 不是目录`, { path: base });
  }

  const join = (d, n) => (d === '/' ? `/${n}` : `${d.replace(/\/+$/, '')}/${n}`);
  let target = join(base, clean);

  // lstat 而不是 stat：目标是断链时，stat 会报"不存在"，
  // 那就会在链接旁边真的建出一个同名文件，把链接遮蔽掉
  let existing = null;
  try {
    existing = await svc.lstat(target);
  } catch (e) {
    if (e.code !== 'SFTP_NOT_FOUND') throw e;
  }

  if (existing) {
    if (existing.type === 'dir') {
      throw new SshError('SFTP_EXISTS', `「${clean}」已经是一个目录`, { path: target, exists: true });
    }
    if (!force) {
      throw new SshError('SFTP_EXISTS', `「${clean}」已经存在`, { path: target, exists: true });
    }
    // 覆盖一个符号链接时写到它指向的真实文件，别把链接替换成普通文件
    if (existing.type === 'symlink') target = await svc.realpath(target);
  }

  const out = encodeText(applyEol(toLf(text), eol || 'lf'), enc, bom === true);
  if (out.length > maxBytes) {
    throw new SshError('SFTP_TOO_LARGE', `内容 ${fmtBytes(out.length)} 超过上限 ${fmtBytes(maxBytes)}`, {
      size: out.length,
      limit: maxBytes,
    });
  }

  // 覆盖已有文件时沿用它的权限位；新建才用传入的 mode
  const finalMode = existing ? (parseInt(existing.mode, 8) || mode) : mode;
  await svc.writeBufferAtomic(target, out, { mode: finalMode });

  const after = await svc.stat(target);
  return {
    ok: true,
    created: !existing,
    path: after.path,
    name: clean,
    dir: base,
    size: out.length,
    mtime: after.mtime,
    mode: after.mode,
    hash: sha256(out),
    encoding: enc,
    eol: eol || 'lf',
    bytes: out.length,
  };
}

/* ───────────────────────── 读 ───────────────────────── */

/**
 * 读取一个可编辑的文本文件。
 * 目录、符号链接指向的目录、二进制、超过上限，都在这里给出明确的错误码，
 * 前端据此决定"提示下载"还是"直接打开"。
 */
export async function readTextFile(svc, p, { maxBytes = MAX_EDIT_BYTES } = {}) {
  const st = await svc.stat(p);
  if (st.type === 'dir') {
    throw new SshError('SFTP_IS_DIR', '这是一个目录，不能当作文本编辑', { path: st.path });
  }
  if (st.type !== 'file') {
    throw new SshError('SFTP_UNSUPPORTED', '只能编辑普通文件（符号链接会先解析到目标）', { path: st.path });
  }
  if (st.size > maxBytes) {
    throw new SshError(
      'SFTP_TOO_LARGE',
      `文件 ${fmtBytes(st.size)} 超过编辑器上限 ${fmtBytes(maxBytes)}，请下载后编辑`,
      { path: st.path, size: st.size, limit: maxBytes }
    );
  }

  // 先解析链接：读和写都落在真实目标上，避免"读的是目标、写的是链接"这种错位
  const target = await svc.realpath(st.path);
  const buf = await svc.readBuffer(target, { maxBytes });
  if (looksBinary(buf)) {
    throw new SshError('SFTP_BINARY', '看起来是二进制文件，不能用文本编辑器打开', { path: st.path, size: buf.length });
  }

  const dec = decodeText(buf);
  const eol = detectEol(dec.text);
  const text = toLf(dec.text);
  return {
    path: st.path,
    name: st.path.slice(st.path.lastIndexOf('/') + 1) || st.path,
    text,
    encoding: dec.encoding,
    encodingLabel: encodingLabel(dec.encoding),
    bom: !!dec.bom,
    eol,
    size: buf.length,
    mtime: st.mtime,
    mode: st.mode,
    hash: sha256(buf),
    lines: text ? text.split('\n').length : 1,
    maxBytes,
    ...(dec.warn ? { warn: dec.warn } : {}),
  };
}

/* ───────────────────────── 写 ───────────────────────── */

function requireHash(baseHash) {
  if (typeof baseHash !== 'string' || !/^[0-9a-f]{64}$/i.test(baseHash)) {
    throw new SshError('BAD_REQUEST', '保存需要带上打开时的 hash（baseHash），或显式 force=true');
  }
  return baseHash.toLowerCase();
}

/**
 * 保存文本。
 *
 * `baseHash` 是打开文件时拿到的 sha256：服务端重新读一遍当前内容比对，
 * 不一致就报 SFTP_CONFLICT，不做静默覆盖。`force=true` 跳过这层保护
 * （用户在冲突提示里点了"仍然覆盖"）。
 *
 * mode 沿用原文件：改内容不该顺带把 600 的密钥文件变成 644。
 */
export async function writeTextFile(svc, p, opts = {}) {
  const {
    text,
    encoding,
    bom,
    eol,
    baseHash,
    force = false,
    maxBytes = MAX_EDIT_BYTES,
  } = opts;

  if (typeof text !== 'string') throw new SshError('BAD_REQUEST', 'text 必须是字符串');
  const enc = String(encoding || 'utf8').toLowerCase();
  if (!isEncoding(enc)) throw new SshError('SFTP_BAD_ENCODING', `不支持的编码：${encoding}`);

  const st = await svc.stat(p);
  if (st.type !== 'file') throw new SshError('SFTP_UNSUPPORTED', '只能保存普通文件', { path: st.path });

  // 符号链接必须先解析再写：直接 rename 到链接路径会把链接替换成普通文件，
  // /etc/nginx/sites-enabled/xxx 这类"链接即配置"的目录立刻就坏了。
  const target = await svc.realpath(st.path);

  const current = await svc.readBuffer(target, { maxBytes });
  const currentHash = sha256(current);

  if (!force) {
    const want = requireHash(baseHash);
    if (want !== currentHash) {
      throw new SshError('SFTP_CONFLICT', '文件在你编辑期间被修改过，请重新加载后再保存', {
        path: st.path,
        currentHash,
        currentMtime: st.mtime,
      });
    }
  }

  const out = encodeText(applyEol(toLf(text), eol || 'lf'), enc, bom === true);
  if (out.length > maxBytes) {
    throw new SshError('SFTP_TOO_LARGE', `保存后 ${fmtBytes(out.length)} 超过上限 ${fmtBytes(maxBytes)}`, {
      size: out.length,
      limit: maxBytes,
    });
  }

  const mode = parseInt(st.mode, 8) || 0o644;
  await svc.writeBufferAtomic(target, out, { mode });

  const after = await svc.stat(target);
  return {
    ok: true,
    path: after.path,
    size: out.length,
    mtime: after.mtime,
    mode: after.mode,
    hash: sha256(out),
    encoding: enc,
    eol: eol || 'lf',
    bytes: out.length,
  };
}
