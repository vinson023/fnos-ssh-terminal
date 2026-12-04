/**
 * 命令输入框的后端支撑：远端历史、路径补全、命令名补全。
 *
 * 这里刻意不做「解析 shell 语法」这件事：输入框只服务于"敲一条命令行"，
 * 引号、重定向、管道嵌套的情况交回终端——补全错了比不补更烦人。
 * 所有函数都是纯逻辑 + 一个 SftpService 参数，便于离线单测。
 */
import path from 'node:path';

/** 历史文件最多读这么多：有人把 .bash_history 养成几十兆，读全量会拖垮接口。 */
export const HISTORY_MAX_BYTES = 512 * 1024;
export const HISTORY_DEFAULT = 300;
export const HISTORY_MAX = 2000;

/** 命令名缓存：远端 /usr/bin 有几千个文件，每次补全重扫既慢又费连接。 */
export const CMD_CACHE_MS = 5 * 60 * 1000;
// 与 sftp.js 的 COMPLETE_MAX_ENTRIES 对齐：6 个 PATH 目录全量去重后也不该再被
// 6000 条上限砍一刀（真实机器上 /usr/bin 常在 2000~4000 条）。
export const CMD_MAX = 20000;
/** 补全请求内部列举的硬上限（shellkit 不依赖 sftp.js，这里放一份同样的值）。 */
export const COMPLETE_ENTRIES_MAX = 20000;
/** 单次返回给前端的候选上限：大目录必须按前缀收窄，不能整份塞进 HTTP 响应。 */
export const COMPLETE_ITEMS_MAX = 300;

/** P1-O：子串兜底从 2 个字符起。1 个字符做子串等于把整张表倒出来，只有噪音。 */
export const MIN_SUBSTRING = 2;
/** P1-F：历史/快捷命令的最多条数与单行长度（前端可以整份发上来，但服务端仍要夹住）。 */
export const HISTORY_LINES_MAX = 400;
export const HISTORY_LINE_MAX = 400;
/** P1-F：快捷命令是用户手工置顶的收藏，同匹配等级下排在历史与 PATH 之前。 */
export const QUICK_BOOST = 1e6;
/**
 * P2-G：alias / 函数是"用户自己造的快捷方式"，优先级高于历史频次
 * （历史最多也就几万权重），但低于手工置顶的快捷命令。
 */
export const ALIAS_BOOST = 1e5;
/**
 * P2-J：`realpath('.')` 的结果按会话缓存。家目录在一个会话里几乎不会变，
 * 而每次 Tab 都多打一次 SFTP 往返纯属浪费。10 分钟足够兜住极端情况
 * （容器里改了 HOME 也只有补全的基准目录短暂滞后）。
 */
export const HOME_CACHE_MS = 10 * 60 * 1000;
/**
 * #8（输入即预览）：自动预览只在**已经列过的目录**上生效，绝不为一次按键
 * 去远端扫目录。缓存 60s 足够覆盖"一边看候选一边改参数"的节奏，又不会让
 * 一个目录的陈旧内容长期挂着（远端目录比家目录变得快得多）。
 */
export const DIR_CACHE_MS = 60 * 1000;
export const DIR_CACHE_MAX = 64;

/** 几条几乎所有 Linux 都有的命令：即使 /usr/bin 扫不出来（极简容器）也不至于无从下手。 */
const BUILTIN = [
  'cd', 'ls', 'pwd', 'cat', 'echo', 'grep', 'sed', 'awk', 'find', 'tail', 'head',
  'less', 'more', 'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'chmod', 'chown',
  'ln', 'tar', 'gzip', 'gunzip', 'zip', 'unzip', 'ps', 'top', 'htop', 'kill',
  'killall', 'df', 'du', 'free', 'uptime', 'uname', 'whoami', 'id', 'date',
  'systemctl', 'service', 'journalctl', 'docker', 'podman', 'git', 'curl', 'wget',
  'ping', 'ss', 'netstat', 'ip', 'iptables', 'ssh', 'scp', 'rsync', 'vim', 'vi',
  'nano', 'apt', 'apt-get', 'yum', 'dnf', 'apk', 'npm', 'node', 'python3', 'pip3',
  'make', 'gcc', 'sudo', 'su', 'env', 'export', 'source', 'which', 'whereis',
  'history', 'clear', 'exit', 'reboot', 'shutdown', 'mount', 'umount', 'crontab',
];

/** PATH 兜底：远端 PATH 拿不到时，这些目录覆盖了绝大多数发行版。 */
const PATH_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/sbin'];

/**
 * 从 .bash_history 文本里取最近 limit 条。
 * 规则：跳过 HISTTIMEFORMAT 写下的 `#1699999999` 行、跳过空行；
 * 结果 **新→旧**（↑ 第一次按就该是上一条命令）。
 */
export function parseHistory(text, limit = HISTORY_DEFAULT) {
  const n = Math.max(1, Math.min(HISTORY_MAX, Number(limit) || HISTORY_DEFAULT));
  const lines = String(text || '').split('\n');
  const out = [];
  const seen = new Set();
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i].replace(/\r$/, '');
    if (!raw.trim()) continue;
    // bash 在开启时间戳时写成纯数字的 # 行，不是命令
    if (/^#\d{9,}$/.test(raw.trim())) continue;
    // 同一条命令连按几次很常见，历史里连着重复没有意义
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
    if (out.length >= n) break;
  }
  return out;
}

/**
 * 把一行末尾的那个词切出来。返回 token 与它前面的部分。
 * `echo a b` → head='echo a ', token='b'
 * `echo "a b` → head='echo "', token='a b'（引号内的空格不切）
 */
export function splitToken(line) {
  const s = String(line || '');
  // 正向扫，记住"引号外"的最后一个空白。反向扫不行：`cat "a b` 从右往左
  // 第一个空白就是引号里的那个，会把 token 切在引号中间。
  let quote = '';
  let lastWs = -1;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === ' ' || c === '\t') lastWs = i;
  }
  if (lastWs < 0) return { head: '', token: s };
  return { head: s.slice(0, lastWs + 1), token: s.slice(lastWs + 1) };
}

/**
 * 按**光标位置**切词，而不是永远取行尾。
 *
 * 用户敲到一半把光标移回行中按 Tab 是常事（改一个中间的路径参数），
 * 只认行尾会把候选替换到错的地方。这里：
 *   - 匹配前缀取「光标之前的那个词」（和 bash 一样，光标后的残余不参与匹配）；
 *   - 替换区间 [start, end) 延伸到这个词在光标后的剩余部分，补完把残余丢掉；
 *   - tail 是光标所在词之后的原文，前端原样拼回去；
 *   - cursor 缺失 / 非法 / 越界一律退化为行尾，旧调用方行为不变。
 */
export function splitTokenAt(line, cursor) {
  const s = String(line || '');
  const num = Number(cursor);
  const n = cursor !== undefined && cursor !== null && cursor !== '' && Number.isFinite(num)
    ? Math.max(0, Math.min(s.length, Math.trunc(num)))
    : s.length;
  const { head, token } = splitToken(s.slice(0, n));
  const start = n - token.length;
  let end = n;
  // 光标后同属一个词的字符也要被替换掉，否则 `cat rea|dme` 会补成 `cat readmedme`
  while (end < s.length && s[end] !== ' ' && s[end] !== '\t') end += 1;
  return { head, token, start, end, tail: s.slice(end) };
}

/**
 * 该位置是不是"命令名"的位置：行首、分隔符之后，或者还停在 sudo/env 的
 * 选项与赋值上（命令本身还没出现）。
 *
 * 光看"以 sudo 开头"不够：`sudo systemctl <Tab>` 里 sudo 后面已经有命令了，
 * 再补命令名就会把子命令补全挡掉（systemctl + 第一个参数该出 restart）。
 * 所以这里复用 commandOf 的剥离逻辑——它剥完包装与赋值后还剩不剩命令词，
 * 才是"命令是否已经敲过"的准确依据。
 */
export function isCommandPosition(head) {
  const h = String(head || '').trim();
  if (!h) return true;
  if (/(\|\||&&|\||;|\(|\bthen\b|\bdo\b|\belse\b)$/.test(h)) return true;
  // 剥完包装/赋值仍没有命令词 → 还停在命令位上
  return !commandOf(h).name;
}

/**
 * 把用户输入的路径词拆成「要列哪个目录」和「前缀是什么」。
 * `~/do` → dir=/home/me, prefix=do, display='~/'
 * `src/ma`（cwd=/var/log）→ dir=/var/log/src, prefix=ma
 * `/etc/ss` → dir=/etc, prefix=ss
 *
 * 基准目录的优先级（P1-D）：绝对路径不受影响；`~` 永远展开成 home；
 * 相对路径以 cwd 为准，cwd 缺失/非法时退回 home。cwd 由调用方校验成绝对
 * 规范化路径后传入，这里再做一次兜底，避免脏值拼出奇怪的远端路径。
 * base 回传本次相对路径实际采用的基准，前端用来显示「当前在哪个目录」。
 */
export function splitPathToken(token, home, cwd) {
  const baseHome = home && home.startsWith('/') ? home : '/';
  const baseCwd = cwd && cwd.startsWith('/') ? cwd : baseHome;
  let raw = String(token || '');
  // 引号里的路径也要能补：`cat "a b` 的候选要替换掉整段（含引号）
  let q = '';
  if (raw.startsWith('"') || raw.startsWith("'")) {
    q = raw[0];
    raw = raw.slice(1);
  }
  if (raw === '~') {
    // 裸 ~ 补的是"家目录里的东西"，显示前缀保留 ~/
    return { dir: baseHome, prefix: '', shown: '~/', base: baseCwd };
  }
  let expanded;
  let display;
  if (raw.startsWith('~/')) {
    expanded = baseHome + raw.slice(1);
    display = '~/';
  } else if (raw.startsWith('/')) {
    expanded = raw;
    display = '';
  } else {
    expanded = `${baseCwd}/${raw}`;
    display = '';
  }
  const cut = expanded.lastIndexOf('/');
  const dir = cut <= 0 ? '/' : expanded.slice(0, cut);
  const prefix = expanded.slice(cut + 1);
  const shown = raw.slice(0, raw.length - prefix.length);
  return { dir, prefix, shown: q + (display || shown), base: baseCwd };
}

/**
 * P1-O：匹配等级。返回 0/1/2，不匹配返回 -1。
 *   0 大小写敏感前缀（bash 的老行为，永远排最前）
 *   1 大小写不敏感前缀（`Cat` 也能补出 `cat`）
 *   2 子串兜底（`log` → `journalctl`），从 MIN_SUBSTRING 个字符起
 * 分级而不是"混合排序"：只要存在前缀命中，子串命中就不该插到前面去。
 */
export function matchTier(name, prefix) {
  const n = String(name || '');
  const p = String(prefix || '');
  if (!p) return 0;
  if (n.startsWith(p)) return 0;
  const ln = n.toLowerCase();
  const lp = p.toLowerCase();
  if (ln.startsWith(lp)) return 1;
  if (lp.length >= MIN_SUBSTRING && ln.includes(lp)) return 2;
  return -1;
}

/**
 * 最长公共前缀：多候选时 Tab 一次只延长到大家共有的部分（bash 的直觉），
 * 不直接落成某一个候选——落错了要退格，延长错了只是多打一个字符。
 */
export function commonPrefix(texts) {
  const list = (texts || []).map((s) => String(s || ''));
  if (list.length < 2) return '';
  let s = list[0];
  for (let k = 1; k < list.length; k += 1) {
    const t = list[k];
    let i = 0;
    while (i < s.length && i < t.length && s[i] === t[i]) i += 1;
    s = s.slice(0, i);
    if (!s) break;
  }
  return s;
}

/**
 * 从目录条目里筛出以 prefix 开头的候选，按「目录优先 → 字典序」排。
 * 隐藏文件（`.` 开头）只有在用户显式打出 `.` 时才列——和 bash 的文件名补全一致；
 * 否则 `cat <Tab>` 会被一堆 `.bashrc` / `.cache` 淹掉。
 *
 * 路径补全**只做精确前缀**，不走 matchTier 的大小写/子串兜底：文件名是区分
 * 大小写的，`ke` 一旦把 `broken-link` 也算进来，单候选的"按一下就补完"就
 * 退化成了弹框选人——比补不出来更烦。命令名那侧才需要模糊兜底（见
 * completeCommand），因为那边没有"文件系统语义"要照顾。
 */
export function filterEntries(entries, prefix) {
  const p = String(prefix || '');
  const showHidden = p.startsWith('.');
  const out = [];
  for (const e of entries || []) {
    if (!e || typeof e.name !== 'string') continue;
    if (e.name === '.' || e.name === '..') continue;
    if (!showHidden && e.name.startsWith('.')) continue;
    if (e.name.includes('\n')) continue;
    if (!e.name.startsWith(p)) continue;
    out.push(e);
  }
  out.sort((a, b) => {
    const da = a.type === 'dir' ? 0 : 1;
    const db = b.type === 'dir' ? 0 : 1;
    if (da !== db) return da - db;
    return a.name.localeCompare(b.name);
  });
  return out;
}

/**
 * 从一行历史/快捷命令里取"命令名"。
 *
 * 只取第一个真正的命令词，剥掉 `FOO=bar` 赋值与 `sudo/env/nohup/time/...`
 * 包装（含它们带取值的选项）。放弃识别管道后面的第二段命令：历史里的
 * `cat a | grep x` 只用得上 `cat`，把 `grep` 也算进来只会制造噪音。
 *
 * 返回 null 的情况：空行、注释、路径（`./x`）、变量/通配/引号/重定向。
 * 这些要么该由路径补全负责，要么本来就补不对。
 */
const WRAPPER = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'command', 'exec', 'builtin']);
/** 这些包装命令的选项本身带一个取值（`sudo -u www`），跳过时要连值一起跳。 */
const WRAPPER_VALUE_OPTS = {
  sudo: new Set(['-u', '-g', '-p', '-C', '-h', '-r', '-t', '-U', '-T', '-D', '-R']),
  doas: new Set(['-u', '-C']),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir']),
};

/** 剥掉赋值与包装，返回命令词在 words 里的下标。 */
function commandWordIndex(words) {
  let i = 0;
  // guard 防畸形输入（一长串 `-x`）把循环拖住
  for (let guard = 0; guard < 16 && i < words.length; guard += 1) {
    const w = words[i];
    if (WRAPPER.has(w)) {
      const vopts = WRAPPER_VALUE_OPTS[w] || new Set();
      i += 1;
      while (i < words.length && words[i].startsWith('-')) {
        i += vopts.has(words[i]) ? 2 : 1;
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i += 1; continue; }
    break;
  }
  return i;
}

/**
 * 从一段"命令之前的内容"里取出命令名与它的位置。
 *
 * `head` 就是 splitTokenAt 给的 head：`sudo git ` → `{name:'git', index:1}`。
 * 子命令补全要靠 index 判断"当前 token 是不是第一个参数"，所以不能只返回名字。
 */
export function commandOf(head) {
  const s = String(head || '').trim();
  if (!s || s.startsWith('#')) return { name: '', index: 0 };
  const words = s.split(/\s+/);
  const index = commandWordIndex(words);
  const name = words[index] || '';
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/.test(name)) return { name: '', index };
  return { name, index };
}

export function commandNameOf(line) {
  const r = commandOf(line);
  return r.name || null;
}

/**
 * P1-F：把历史与快捷命令折叠成「命令名 → 权重」。
 *
 * 权重 = Σ(条数 - 位置)：越近的历史权重越高，重复出现自然累加。
 * 快捷命令额外加上 QUICK_BOOST，视为"用户手工置顶"——它不是使用频次，
 * 而是意图，所以永远压过历史与 PATH 的字典序。
 *
 * 不在这里做匹配：调用方拿到 Map 后自行与前缀比对，避免两处各写一套规则。
 */
export function historyScores(lines, quickCommands = []) {
  const map = new Map();
  const bump = (name, score, source, hint) => {
    const cur = map.get(name) || { score: 0, count: 0, source: 'command', hint: '' };
    cur.score += score;
    cur.count += 1;
    // 快捷永远压过历史；历史的 hint 用最近一次（列表是新→旧，先到先得）
    if (source === 'quick') { cur.source = 'quick'; cur.hint = hint || cur.hint; }
    else if (cur.source !== 'quick') { cur.source = 'history'; if (!cur.hint) cur.hint = hint; }
    map.set(name, cur);
  };

  for (const c of Array.isArray(quickCommands) ? quickCommands : []) {
    const name = commandNameOf(c?.command);
    if (!name) continue;
    const label = String(c?.label || '').trim().slice(0, 60);
    bump(name, QUICK_BOOST, 'quick', label || name);
  }

  const list = (Array.isArray(lines) ? lines : [])
    .filter((x) => typeof x === 'string')
    .slice(0, HISTORY_LINES_MAX)
    .map((x) => x.slice(0, HISTORY_LINE_MAX));
  const total = list.length;
  list.forEach((line, i) => {
    const name = commandNameOf(line);
    if (!name) return;
    bump(name, Math.max(1, total - i), 'history', line.trim().slice(0, 80));
  });
  return map;
}

/**
 * P2-G：把 shell 里的 alias / 函数名并进「命令名 → 权重」。
 *
 * 它们和历史的区别：历史是"敲过什么"，alias/函数是"我定义过什么"。
 * 用户给 `gst` 定义了 `git status --short`，`gst<Tab>` 补不出来就是补全的失职。
 *
 * 权重取 ALIAS_BOOST：压过历史频次，低于手工置顶的快捷命令。若同名项已经在
 * PATH 里（`alias ls='ls -lh'`），仍然记下来——候选会带上 alias 的定义原文
 * 作为提示，比"再多一个 ls"有用。
 */
export function mergeShellNames(scores, env) {
  const map = scores instanceof Map ? scores : new Map();
  const put = (name, source, hint) => {
    const cur = map.get(name) || { score: 0, count: 0, source: 'command', hint: '' };
    if (cur.source !== 'quick') {
      cur.source = source;
      cur.hint = hint;
      cur.score = Math.max(cur.score, ALIAS_BOOST);
    }
    map.set(name, cur);
  };
  for (const [name, value] of env?.aliases || []) {
    put(name, 'alias', `alias ${name}=${value}`.slice(0, 140));
  }
  for (const name of env?.functions || []) {
    put(name, 'function', 'shell 函数');
  }
  return map;
}

/**
 * 读远端历史。文件不存在 / 没权限都当"没有历史"，不抛错——补全失败不该打断输入。
 * `opts.home` 传入时不再自己 realpath（调用方刚查过，能省一次往返）。
 */
export async function readRemoteHistory(svc, limit = HISTORY_DEFAULT, opts = {}) {
  let home = opts.home && String(opts.home).startsWith('/') ? String(opts.home) : '';
  if (!home) {
    home = '/';
    try {
      home = await svc.realpath('.');
    } catch { /* 保守用 / */ }
  }
  let text = '';
  let truncated = false;
  try {
    const buf = await svc.readBuffer(`${home}/.bash_history`, { maxBytes: HISTORY_MAX_BYTES });
    truncated = buf.length >= HISTORY_MAX_BYTES;
    text = buf.toString('utf8');
  } catch {
    return { home, history: [], exists: false, truncated: false };
  }
  return { home, history: parseHistory(text, limit), exists: true, truncated };
}

/**
 * P2-J：按会话缓存家目录。
 *
 * 补全、SFTP 主页、历史读取都要 `realpath('.')`，而它在一个会话里几乎不变。
 * holder（一般是 session 对象）上挂 `homeCache = { at, path, pending }`：
 *   - 未过期直接返回；
 *   - 并发请求（连按 Tab）复用同一个 in-flight promise，不会同时打三条 SFTP；
 *   - 失败也缓存 '/' 兜底结果，避免每次 Tab 都重试一次必失败的调用。
 */
export async function cachedHome(holder, svc, { ttl = HOME_CACHE_MS, slot = 'homeCache' } = {}) {
  const now = Date.now();
  const cur = holder ? holder[slot] : null;
  if (cur?.path && now - cur.at < ttl) return cur.path;
  if (cur?.pending) return cur.pending;
  const pending = (async () => {
    let home = '/';
    try {
      const r = await svc.realpath('.');
      if (r && String(r).startsWith('/')) home = String(r);
    } catch { /* 拿不到就用 / 兜底 */ }
    if (holder) holder[slot] = { at: Date.now(), path: home, pending: null };
    return home;
  })();
  if (holder) holder[slot] = { at: cur?.at || 0, path: cur?.path || null, pending };
  return pending;
}

/**
 * 补全专用列举：优先走 SftpService.listForComplete（全量、不分页）。
 * 兼容没有该方法的调用方（离线单测 / 旧版服务实例）退回分页 list，
 * 行为退化为旧版，但不会因为接口缺失而报错。
 */
async function listForComplete(svc, dir) {
  if (typeof svc.listForComplete === 'function') {
    return svc.listForComplete(dir, { max: COMPLETE_ENTRIES_MAX });
  }
  const r = await svc.list(dir, { limit: COMPLETE_ENTRIES_MAX, resolveLinks: false });
  return { entries: r.entries || [], truncated: false };
}

/**
 * #18：把快捷命令按"这台主机能不能用"过滤一遍。`hostIds` 为空 = 通用命令。
 *
 * 之前快捷命令只是被并进补全的候选池，没管 `hostIds`，导致"只给 A 机器准备的
 * 命令"在 B 机器上也会被 Tab 出来——点下去就是一条跑错的命令。这里在补全入口
 * 过滤，列表页仍然显示全部（那里有主机标签，用户看得见）。
 * 拿不到 hostId 时一律保留：判断不了就不该擅自藏东西。
 */
export function filterQuickForHost(commands, hostId) {
  const list = Array.isArray(commands) ? commands : [];
  const id = hostId ? String(hostId) : '';
  if (!id) return list;
  return list.filter((c) => {
    const ids = Array.isArray(c?.hostIds) ? c.hostIds : [];
    return ids.length === 0 || ids.includes(id);
  });
}

/** 目录缓存：只放"列成功"的结果，失败不缓存（否则一次抖动会锁死 60s）。 */
function readDirCache(cache, dir) {
  if (!(cache instanceof Map)) return null;
  const hit = cache.get(dir);
  if (!hit) return null;
  if (Date.now() - hit.at > DIR_CACHE_MS) { cache.delete(dir); return null; }
  return hit;
}

function writeDirCache(cache, dir, entries, truncated) {
  if (!(cache instanceof Map)) return;
  // 简单 FIFO 淘汰：Map 的插入序就是访问前的老顺序，删最早那条即可。
  // while 而不是 if：缓存可能被并发/异常撑到超过上限，一次只删一条压不回去。
  if (!cache.has(dir)) {
    while (cache.size >= DIR_CACHE_MAX) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      cache.delete(first);
    }
  }
  cache.set(dir, { at: Date.now(), entries, truncated });
}

/**
 * 列目录做路径补全。目录不存在时返回空候选而不是 404——输入中途的路径本来就可能不存在。
 *
 * opts.dirCache：会话级 Map，**只给自动预览用**（见下）；
 * opts.auto：自动预览请求。未命中缓存就直接返回 skip，一个 SFTP 往返都不打——
 * 自动预览要是会触发目录扫描，在大目录/慢链路上就是给每次按键加一次停顿。
 *
 * 反过来的规矩同样重要：**显式 Tab 永远实时列目录**。缓存对预览只是"晚 60 秒"，
 * 对用户按下的 Tab 却是"我刚 touch 的文件补不出来"——那是一次实打实的错误答案。
 */
export async function completePath(svc, token, home, cwd, opts = {}) {
  const info = splitPathToken(token, home, cwd);
  const base = {
    kind: 'path', dir: info.dir, prefix: info.prefix, shown: info.shown,
    base: info.base,
  };
  const cached = opts.auto ? readDirCache(opts.dirCache, info.dir) : null;
  if (!cached && opts.auto) {
    return { ...base, items: [], common: '', preview: '', skipped: 'no-cache', auto: true };
  }
  let entries = [];
  let error = null;
  let truncated = false;
  let fromCache = false;
  if (cached) {
    entries = cached.entries;
    truncated = cached.truncated;
    fromCache = true;
  } else {
    try {
      const r = await listForComplete(svc, info.dir);
      entries = r.entries || [];
      truncated = !!r.truncated;
      writeDirCache(opts.dirCache, info.dir, entries, truncated);
    } catch (e) {
      error = e?.code || 'SFTP_FAILED';
    }
  }
  const matched = filterEntries(entries, info.prefix);
  const items = matched.slice(0, COMPLETE_ITEMS_MAX).map((e) => ({
    name: e.name,
    text: info.shown + e.name + (e.type === 'dir' ? '/' : ''),
    isDir: e.type === 'dir',
  }));
  // P1-O：多候选时的最长公共前缀，前端只延长到这儿，不直接落成某一个。
  const common = items.length > 1 ? commonPrefix(items.map((i) => i.text)) : '';
  return {
    ...base, items, error,
    fromCache,
    common,
    // #8：把"Tab 一次能落到哪儿"单独给出来——单候选就是它自己。前端拿它画
    // 灰字预演，不去猜 common 的语义（common 为空的单候选正是最常见的预览场景）。
    preview: common || (items.length === 1 ? items[0].text : ''),
    truncated: truncated || matched.length > COMPLETE_ITEMS_MAX,
  };
}

/**
 * 命令名补全：内置表 + 远端 PATH 目录全量扫描（按会话缓存），再并入历史与
 * 快捷命令里的命令名（P1-F）。
 *
 * opts.history / opts.quick 由调用方给：历史是"用户实际敲过什么"，只在浏览器里
 * 是最新的（PTY 里刚发的命令还没落到远端 .bash_history），所以由前端随请求带上；
 * 快捷命令是用户级配置，调用方从 quickcmd 读。
 */
export async function completeCommand(svc, prefix, cache, opts = {}) {
  const p = String(prefix || '');
  const envDirs = Array.isArray(opts.env?.paths) ? opts.env.paths.filter((d) => typeof d === 'string' && d.startsWith('/')) : [];
  const fresh = cache.list && Date.now() - cache.at <= CMD_CACHE_MS;
  // #8：自动预览会随着每次输入触发。连打几个字符不该并发扫六遍 /usr/bin，
  // 所以共享同一个 in-flight promise，后到的请求等前一个扫完直接用结果。
  if (!fresh && cache.pending) {
    try { await cache.pending; } catch { /* 扫描失败由下面按空表处理 */ }
  }
  if (!cache.list || Date.now() - cache.at > CMD_CACHE_MS) {
    const scan = (async () => {
      const names = new Set(BUILTIN);
      let truncated = false;
      // P2-G：真实 $PATH 里解析出来的目录排在兜底目录前面——它们更可能是
      // 用户实际用的（nvm/conda/~/.local/bin），先扫完再扫 /usr/bin。
      const dirs = [...new Set([...envDirs, ...PATH_DIRS])].slice(0, 40);
      for (const dir of dirs) {
        try {
          const r = await listForComplete(svc, dir);
          if (r.truncated) truncated = true;
          for (const e of r.entries || []) {
            if (e.type === 'dir') continue;
            if (e.name.startsWith('.')) continue;
            if (names.size >= CMD_MAX) break;
            names.add(e.name);
          }
        } catch { /* 目录不存在是常态 */ }
      }
      cache.list = [...names].sort();
      cache.set = names;
      cache.truncated = truncated;
      cache.at = Date.now();
    })();
    cache.pending = scan;
    try { await scan; } finally { if (cache.pending === scan) cache.pending = null; }
  }
  if (!cache.set) cache.set = new Set(cache.list);

  const extras = mergeShellNames(historyScores(opts.history, opts.quick), opts.env);
  const all = new Set(cache.list);
  for (const name of extras.keys()) all.add(name);

  const candidates = [];
  for (const name of all) {
    const tier = matchTier(name, p);
    if (tier < 0) continue;
    const x = extras.get(name);
    const item = { name, text: name, isDir: false, tier, score: x ? x.score : 0 };
    // 只有"PATH 里找不到、或来自用户自定义（alias/函数/快捷）"的名字才打来源
    // 标签——那才是用户真正学不到的信息。PATH 里的真命令用权重影响排序就够了，
    // 但被 alias 覆盖的命令例外：`ls` 的展开式比"再多一个 ls"有用。
    const custom = x && (x.source === 'quick' || x.source === 'alias' || x.source === 'function');
    if (x && (!cache.set.has(name) || custom)) {
      item.source = x.source;
      if (x.hint) item.hint = x.hint;
    }
    candidates.push(item);
  }

  // 子串兜底只在"前缀一个都没命中"时出场：有 `sy` 的前缀命中时再塞一个
  // `rsync`（含 sy），既打乱公共前缀的延长，也纯属噪音。
  const prefixHits = candidates.filter((c) => c.tier < 2);
  const pool = prefixHits.length ? prefixHits : candidates;
  pool.sort((a, b) => a.tier - b.tier || b.score - a.score || a.name.localeCompare(b.name));

  const items = pool.slice(0, COMPLETE_ITEMS_MAX).map(({ tier, score, ...rest }) => rest);
  const common = prefixHits.length > 1 ? commonPrefix(pool.map((i) => i.text)) : '';
  return {
    kind: 'command', prefix: p, items,
    // 公共前缀只在前缀命中之间算：模糊兜底的结果本来就没有"共同开头"可言
    common,
    // #8：单候选时"Tab 能落到哪儿"就是它自己，预览用
    preview: common || (pool.length === 1 ? pool[0].text : ''),
    truncated: !!cache.truncated || pool.length > COMPLETE_ITEMS_MAX,
    // 环境摘要（只回数量，不回内容）：真机验证与排障用，前端不渲染
    env: {
      paths: envDirs.length,
      aliases: opts.env?.aliases?.size || 0,
      functions: opts.env?.functions?.length || 0,
      files: opts.env?.files?.length || 0,
    },
  };
}

/** 给前端算"补完之后整行长什么样"用：只回替换区间，不让后端拼命令。 */
export function tokenRange(line, token) {
  const s = String(line || '');
  return { start: s.length - String(token || '').length, end: s.length };
}

/** path 只是为了将来可能的绝对路径归一，导出成常量避免 lint 报未使用。 */
export const POSIX_SEP = path.posix.sep;
