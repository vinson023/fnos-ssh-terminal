/**
 * 远端 shell 环境的**只读**解析（P2-G）。
 *
 * 目标：命令补全别只认识硬编码的那 6 个 PATH 目录，也别看不见用户自己的
 * alias 与函数。做法是把 shell 启动脚本当**文本**读下来做静态解析——
 * 全程只有 `readBuffer`，一次都不执行远端命令：
 *
 *   - 不 `bash -lc 'echo $PATH'`：那等于给了补全一个执行通道，且会把用户
 *     rc 里的副作用（改目录、起服务、拉网络）都跑一遍；
 *   - 也不 source 任何东西：解析不了的就放弃（见下）。
 *
 * 因此这是**尽力而为**的子集：
 *   - `PATH=/opt/bin:$PATH`、`export PATH="$HOME/bin:${PATH}"` 能认；
 *   - `PATH="$(nvm bin):$PATH"` 这类动态片段整段丢弃，其余字面量照收；
 *   - `alias ll='ls -lh'` 收名字与定义原文；`alias` 无 `=`（打印列表）跳过；
 *   - 函数只收名字（`function f {` / `f() {`），函数体不解析。
 *
 * 解析失败/文件不存在都不报错：补全拿不到环境就退回硬编码 PATH，不该因此不可用。
 */

/** 单个脚本最多读这么大：有人把 rc 写成几千行，读全量只是浪费往返。 */
export const RC_MAX_BYTES = 128 * 1024;
/** 别名/函数条数上限：正常用户几十个，超过这个数量多半是生成出来的噪音。 */
export const ENV_NAMES_MAX = 800;
/** 额外 PATH 目录上限：rc 里拼出上百个目录时只取前若干个，避免补全变成目录风暴。 */
export const ENV_PATH_MAX = 32;

/**
 * 依次读取的脚本。顺序即覆盖顺序：后面的 alias 定义覆盖前面的同名项
 * （贴近 shell 的实际行为：后 source 的赢）。
 *
 * 最后那个 `~/.config/sshapp/shellenv` 是本应用自己的扩展文件：
 * PATH 往往是动态拼出来的（nvm/conda/asdf），静态解析拿不到；用户可以在这里
 * 写一份"补全用"的字面量 PATH/alias，不影响 shell 本身。
 */
export const RC_FILES = [
  '/etc/environment',
  '/etc/profile',
  '~/.profile',
  '~/.bash_profile',
  '~/.bash_login',
  '~/.bashrc',
  '~/.bash_aliases',
  '~/.zshrc',
  '~/.zprofile',
  '~/.config/sshapp/shellenv',
];

/** bash 的注释规则：`#` 在行首或空白之后才起注释（`a#b` 是普通字符）。 */
function stripComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i += 1; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

/** 按行尾的续行符拼接：`export PATH=/a:\` + 换行 + `/b`。 */
function joinContinuations(text) {
  const raw = String(text || '').split('\n');
  const out = [];
  let buf = '';
  for (const line of raw) {
    const s = line.replace(/\r$/, '');
    if (buf) buf += s;
    else buf = s;
    // 结尾是奇数个反斜杠才算续行（`\\` 是转义的反斜杠）
    const m = /(\\+)$/.exec(buf);
    if (m && m[1].length % 2 === 1) {
      buf = buf.slice(0, -1);
      continue;
    }
    out.push(buf);
    buf = '';
  }
  if (buf) out.push(buf);
  return out;
}

/** 按语句分隔符切开（引号内的不算）。`;` 是最常见的，`&&` 只切一半也没关系。 */
function splitStatements(line) {
  const out = [];
  let quote = '';
  let from = 0;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') { i += 1; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === ';' || c === '&' || c === '|') {
      out.push(line.slice(from, i));
      from = i + 1;
      continue;
    }
  }
  out.push(line.slice(from));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 去掉最外层成对的引号（不做完整反转义：只影响展示用的 hint）。 */
function unquote(v) {
  const s = String(v || '').trim();
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * 展开单个 PATH 片段。返回目录或 null：
 *   `$HOME/bin` / `~/bin` / `${HOME}/bin` → <home>/bin
 *   `$PATH` / `${PATH}` → null（自身引用，没有增量）
 *   含 `$(` `${VAR}` 反引号 通配 的部分 → null（无法静态求值）
 */
function expandPathSegment(seg, home) {
  let s = String(seg || '').trim();
  if (!s) return null;
  s = unquote(s).replace(/^["']+|["']+$/g, '');
  if (!s) return null;
  // `~` 只在开头有特殊含义
  if (s === '~') s = home;
  else if (s.startsWith('~/')) s = home + s.slice(1);
  s = s.replace(/\$\{HOME\}/g, home).replace(/\$HOME(?![A-Za-z0-9_])/g, home);
  // 剩下的 $ / 反引号 / 通配 / 花括号展开都没法静态算，整段放弃
  if (/[$`*?[\]{}<>]/.test(s)) return null;
  if (!s.startsWith('/')) return null;
  // 归一：折叠重复斜杠与结尾斜杠（不动 `..`：那是远端语义，交给 SFTP 解析）
  s = s.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return s || '/';
}

const PATH_ASSIGN_RE = /^\s*(?:export\s+)?(?:typeset\s+-x\s+|declare\s+-x\s+|local\s+)?PATH\s*=\s*(.*)$/;
const ALIAS_RE = /^\s*(?:(?:then|do|else)\s+)?alias\s+([^\s=]+)\s*=\s*(.*)$/;
const FUNC_RE = /^\s*(?:function\s+([A-Za-z0-9_.:+-]+)\s*(?:\(\s*\))?|([A-Za-z0-9_.:+-]+)\s*\(\s*\))\s*\{/;

/**
 * 解析一段 shell 脚本，取出 PATH 字面量、alias 定义、函数名。
 * 纯函数：不读文件、不执行任何东西，便于单测。
 *
 * @returns {{paths: string[], aliases: Map<string,string>, functions: string[]}}
 */
export function parseShellRc(text, home) {
  const base = home && String(home).startsWith('/') ? String(home) : '/';
  const paths = [];
  const seenPath = new Set();
  const aliases = new Map();
  const functions = new Set();

  for (const raw of joinContinuations(text)) {
    const line = stripComment(raw);
    if (!line.trim()) continue;
    for (const stmt of splitStatements(line)) {
      const pm = PATH_ASSIGN_RE.exec(stmt);
      if (pm) {
        // 先把整段取值脱掉外层引号再按 `:` 切：`PATH="$HOME/bin:$PATH"`
        // 直接在带引号的串上切，会得到 `"$HOME/bin` 这种半截片段。
        for (const seg of unquote(pm[1]).split(':')) {
          const dir = expandPathSegment(seg, base);
          if (!dir || seenPath.has(dir)) continue;
          seenPath.add(dir);
          paths.push(dir);
        }
        continue;
      }
      const am = ALIAS_RE.exec(stmt);
      if (am) {
        const name = am[1].trim();
        const value = unquote(am[2]).trim();
        if (!name || name.length > 64) continue;
        // 只收"名字能被命令行用上"的别名：带冒号/斜杠的多半是排错时临时写的
        if (!/^[A-Za-z0-9_.+-]+$/.test(name)) continue;
        aliases.set(name, value.slice(0, 160));
        continue;
      }
      const fm = FUNC_RE.exec(stmt);
      if (fm) {
        const name = fm[1] || fm[2];
        if (name && name.length <= 64) functions.add(name);
      }
    }
  }
  return { paths, aliases, functions: [...functions] };
}

/**
 * 合并多个脚本的解析结果。路径去重保序，别名后者覆盖前者。
 * paths 截到 ENV_PATH_MAX，别名+函数截到 ENV_NAMES_MAX（正常配置远达不到）。
 */
export function mergeShellEnv(list) {
  const paths = [];
  const seen = new Set();
  const aliases = new Map();
  const functions = new Set();
  for (const env of Array.isArray(list) ? list : []) {
    for (const p of env?.paths || []) {
      if (seen.has(p)) continue;
      seen.add(p);
      if (paths.length < ENV_PATH_MAX) paths.push(p);
    }
    for (const [k, v] of env?.aliases || []) {
      if (aliases.size >= ENV_NAMES_MAX && !aliases.has(k)) continue;
      aliases.set(k, v);
    }
    for (const f of env?.functions || []) {
      if (functions.size < ENV_NAMES_MAX) functions.add(f);
    }
  }
  return { paths, aliases, functions: [...functions] };
}

export const EMPTY_SHELL_ENV = Object.freeze({
  paths: [], aliases: new Map(), functions: [], files: [],
});

/**
 * 读取远端 shell 脚本并解析。任何文件读不到/太大都跳过——
 * 补全不该因为一个坏 rc 而整体失败。
 */
export async function readShellEnv(svc, home, { files = RC_FILES, maxBytes = RC_MAX_BYTES } = {}) {
  const base = home && String(home).startsWith('/') ? String(home) : '/';
  const parts = [];
  const read = [];
  for (const f of files) {
    const target = f.startsWith('~/') ? `${base}${f.slice(1)}` : f;
    try {
      const buf = await svc.readBuffer(target, { maxBytes });
      if (!buf || !buf.length) continue;
      parts.push(parseShellRc(buf.toString('utf8'), base));
      read.push(target);
      // 已经拿到足够多的名字就没必要继续读“更次要”的脚本（zshrc 等）
      if (parts.reduce((n, p) => n + p.aliases.size + p.functions.length, 0) >= ENV_NAMES_MAX) break;
    } catch {
      // 不存在 / 无权限 / 超过上限：都当没有
    }
  }
  const merged = mergeShellEnv(parts);
  return { ...merged, files: read };
}
