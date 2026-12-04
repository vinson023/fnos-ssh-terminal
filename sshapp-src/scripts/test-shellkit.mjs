// 命令输入框后端内核（lib/shellkit.js）的离线单测。
// 不连 SSH：SftpService 用假的，只验"历史怎么解析、路径怎么拆、候选怎么排"。
import assert from 'node:assert/strict';

import {
  HISTORY_DEFAULT, parseHistory, splitToken, splitTokenAt, isCommandPosition, splitPathToken,
  filterEntries, completePath, completeCommand, readRemoteHistory,
  matchTier, commonPrefix, commandNameOf, historyScores,
  commandOf, mergeShellNames, cachedHome, filterQuickForHost,
  COMPLETE_ITEMS_MAX, CMD_MAX, MIN_SUBSTRING, QUICK_BOOST, ALIAS_BOOST, HOME_CACHE_MS,
  DIR_CACHE_MS, DIR_CACHE_MAX,
} from '../backend/lib/shellkit.js';
import { parseShellRc, mergeShellEnv, readShellEnv, RC_FILES } from '../backend/lib/shellenv.js';
import { completeArg, hasSubcommands } from '../backend/lib/complspec.js';

const results = [];
function check(name, ok, extra = '') {
  results.push(ok);
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

/* ── 历史解析 ─────────────────────────────── */
{
  const text = [
    '#1699999999',
    'ls -la',
    'cd /tmp',
    '',
    'ls -la',
    '#1700000000',
    'systemctl restart nginx',
    '   ',
    'deepseek 中文命令',
  ].join('\n');
  const h = parseHistory(text, 10);
  check('历史是"新→旧"', h[0] === 'deepseek 中文命令' && h[h.length - 1] === 'cd /tmp', JSON.stringify(h));
  check('略过 #时间戳 行', !h.some((x) => x.startsWith('#')));
  check('略过空行与纯空白行', !h.some((x) => !x.trim()));
  check('重复命令只留最近一次', h.filter((x) => x === 'ls -la').length === 1);
  check('limit 生效', parseHistory(text, 2).length === 2, String(parseHistory(text, 2).length));
  const many = Array.from({ length: 2500 }, (_, i) => `cmd-${i}`).join('\n');
  check('limit 夹到 1..2000', parseHistory(text, -3).length === 1 && parseHistory(many, 99999).length === 2000,
    `负值 ${parseHistory(text, -3).length} / 巨值 ${parseHistory(many, 99999).length}`);
  check('空输入返回空数组', parseHistory('', 10).length === 0 && parseHistory(null).length === 0);
  check('默认条数合理', parseHistory('a\nb\nc').length === 3 && HISTORY_DEFAULT >= 100);
}

/* ── 分词 ─────────────────────────────────── */
{
  assert.deepEqual(splitToken('echo a b'), { head: 'echo a ', token: 'b' });
  check('取行尾的词', splitToken('echo abc').token === 'abc');
  check('保留 token 前的空白（含制表符）', splitToken('cd\t/tm').head === 'cd\t' && splitToken('cd\t/tm').token === '/tm');
  check('行尾空格 → 空 token（补全当前目录）', splitToken('ls ').token === '');
  check('引号里的空格不切', splitToken('cat "a b').head === 'cat ' && splitToken('cat "a b').token === '"a b',
    JSON.stringify(splitToken('cat "a b')));
  check('整行没有空白时全是 token', splitToken('/usr/bin/ls').head === '' && splitToken('/usr/bin/ls').token === '/usr/bin/ls');
}

/* ── 按光标位置分词（P0-E） ─────────────────── */
{
  const a = splitTokenAt('cat re');
  check('未传 cursor 时等同行尾切词', a.head === 'cat ' && a.token === 're' && a.start === 4 && a.end === 6, JSON.stringify(a));
  const b = splitTokenAt('cat re -m x', 6);
  check('光标在行中：按光标前的词匹配，tail 原样保留',
    b.head === 'cat ' && b.token === 're' && b.start === 4 && b.end === 6 && b.tail === ' -m x', JSON.stringify(b));
  const c = splitTokenAt('cat readme -m x', 7);
  check('光标在词中间：end 延伸到词尾（不产生 readmedme）',
    c.token === 'rea' && c.start === 4 && c.end === 10 && c.tail === ' -m x', JSON.stringify(c));
  check('cursor 越界夹到行尾', splitTokenAt('cat re', 999).token === 're');
  check('cursor 负值夹到 0', splitTokenAt('cat re', -5).token === '' && splitTokenAt('cat re', -5).tail === ' re');
  check('cursor 非数字退化为行尾', splitTokenAt('cat re', 'abc').token === 're');
  check('空输入也能安全返回区间', splitTokenAt('', 0).start === 0 && splitTokenAt('', 0).end === 0);
}

/* ── 命令位判断 ───────────────────────────── */
{
  check('行首是命令位', isCommandPosition('') === true);
  check('管道后是命令位', isCommandPosition('cat a | ') === true);
  check('分号后是命令位', isCommandPosition('cd /tmp; ') === true);
  check('&& / || 后是命令位', isCommandPosition('make && ') === true && isCommandPosition('a || ') === true);
  check('sudo 后是命令位', isCommandPosition('sudo ') === true && isCommandPosition('sudo -u www ') === true);
  check('普通参数位置不是命令位', isCommandPosition('cat ') === false && isCommandPosition('git commit -m ') === false);
  check('sudo 后面已有命令时不再是命令位（否则子命令补全被挡）',
    isCommandPosition('sudo systemctl ') === false && isCommandPosition('sudo -E git ') === false
      && isCommandPosition('sudo -u www git ') === false);
  check('赋值之后仍是命令位', isCommandPosition('FOO=1 ') === true && isCommandPosition('FOO=1 BAR=2 ') === true);
}

/* ── 路径拆分 ─────────────────────────────── */
{
  const home = '/home/me';
  assert.deepEqual(splitPathToken('~/do', home), { dir: '/home/me', prefix: 'do', shown: '~/', base: '/home/me' });
  check('~/ 展开成家目录，显示保留 ~/', splitPathToken('~/do', home).dir === '/home/me');
  check('绝对路径', splitPathToken('/etc/ss', home).dir === '/etc' && splitPathToken('/etc/ss', home).prefix === 'ss');
  check('相对路径按家目录解析', splitPathToken('src/ma', home).dir === '/home/me/src');
  check('相对路径的显示前缀保留', splitPathToken('src/ma', home).shown === 'src/');
  check('裸 ~ 直接列家目录内容', splitPathToken('~', home).dir === '/home/me'
    && splitPathToken('~', home).prefix === '' && splitPathToken('~', home).shown === '~/');
  check('引号开头的路径也能补，且保留引号', splitPathToken('"a b', home).prefix === 'a b'
    && splitPathToken('"a b', home).shown === '"', JSON.stringify(splitPathToken('"a b', home)));
  check('家目录不存在时退到 /', splitPathToken('a', '').dir === '/');

  /* ── P1-D：相对路径跟随 cwd ── */
  const cwd = '/var/log';
  check('相对路径按 cwd 解析', splitPathToken('mes', home, cwd).dir === '/var/log');
  check('带子目录的相对路径按 cwd 解析', splitPathToken('app/ma', home, cwd).dir === '/var/log/app');
  check('~ 仍展开成 home，不受 cwd 影响',
    splitPathToken('~/do', home, cwd).dir === '/home/me' && splitPathToken('~/do', home, cwd).shown === '~/');
  check('绝对路径不受 cwd 影响', splitPathToken('/etc/ss', home, cwd).dir === '/etc');
  check('cwd 非法（非绝对）时退回 home', splitPathToken('mes', home, 'relative').dir === '/home/me');
  check('base 回传本次实际基准', splitPathToken('mes', home, cwd).base === cwd);
  check('命令表上限已足够容纳全量扫描', CMD_MAX >= 20000, String(CMD_MAX));
}

/* ── 候选排序 ─────────────────────────────── */
{
  const entries = [
    { name: 'b.txt', type: 'file' },
    { name: 'adir', type: 'dir' },
    { name: 'a.txt', type: 'file' },
    { name: 'zzz', type: 'file' },
    { name: '带\n换行', type: 'file' },
  ];
  const f = filterEntries(entries, 'a');
  check('前缀过滤', f.map((e) => e.name).join(',') === 'adir,a.txt', f.map((e) => e.name).join(','));
  check('目录排在文件前', f[0].type === 'dir');
  check('同类型按字典序', f[1].name === 'a.txt');
  check('名字里带换行的条目被丢掉', filterEntries(entries, '').every((e) => !e.name.includes('\n')));
  check('空前缀返回全部（除坏条目）', filterEntries(entries, '').length === 4);
}

/* ── P1-O：匹配分级 / 公共前缀 / 隐藏文件 ──── */
{
  check('大小写敏感前缀是 0 级', matchTier('git', 'gi') === 0 && matchTier('git', 'git') === 0);
  check('大小写不敏感前缀是 1 级', matchTier('Git', 'gi') === 1 && matchTier('git', 'GI') === 1);
  check('子串是 2 级', matchTier('systemctl', 'tem') === 2 && matchTier('catalog', 'log') === 2);
  check('单字符不做子串（不把整张表倒出来）', matchTier('catalog', 'l') === -1 && MIN_SUBSTRING === 2);
  check('不匹配返回 -1', matchTier('git', 'zz') === -1);
  check('空前缀全部算 0 级', matchTier('git', '') === 0);

  check('公共前缀取共有开头', commonPrefix(['systemctl', 'sysctl', 'systemd']) === 'sys');
  check('没有公共前缀时为空串', commonPrefix(['alpha', 'beta']) === '');
  check('单个候选没有公共前缀可言', commonPrefix(['only']) === '');
  check('公共前缀不会越过较短的那个', commonPrefix(['sys', 'systemctl']) === 'sys');

  const hidden = [
    { name: '.bashrc', type: 'file' },
    { name: '.config', type: 'dir' },
    { name: 'readme.md', type: 'file' },
  ];
  check('默认不列隐藏文件', filterEntries(hidden, '').every((e) => !e.name.startsWith('.')),
    JSON.stringify(filterEntries(hidden, '').map((e) => e.name)));
  check('显式输入 . 才列隐藏文件', filterEntries(hidden, '.').length === 2,
    JSON.stringify(filterEntries(hidden, '.').map((e) => e.name)));
  check('隐藏目录同样按目录优先排序', filterEntries(hidden, '.')[0].name === '.config');
  check('. 与 .. 永不作为候选', filterEntries([{ name: '.', type: 'dir' }, { name: '..', type: 'dir' }], '.').length === 0);

  // 路径是区分大小写的：不做大小写/子串兜底，否则单候选会退化成弹框
  check('路径补全保持精确前缀（ke 不会把 broken-link 算进来）',
    filterEntries([{ name: 'keep.txt', type: 'file' }, { name: 'broken-link', type: 'file' }], 'ke')
      .map((e) => e.name).join(',') === 'keep.txt');
}

/* ── 假 SFTP 服务 ─────────────────────────── */
// complete=true 时提供 P1-B 新增的 listForComplete（全量、不分页）。
// 默认只给 list，且刻意模拟 sftp.js 的 clampLimit(MAX_LIMIT=1000)，
// 这样"旧通道被截断 / 新通道拿全量"的对照能在离线单测里真实复现。
function fakeSvc({ tree = {}, history = null, calls = [], complete = false } = {}) {
  const entriesOf = (p) => {
    if (!(p in tree)) {
      const e = new Error(`not found ${p}`);
      e.code = 'SFTP_NOT_FOUND';
      throw e;
    }
    return tree[p];
  };
  const svc = {
    async realpath() { calls.push(['realpath']); return '/home/me'; },
    async list(p, opts) {
      calls.push(['list', p, opts]);
      const n = Math.min(1000, Number(opts?.limit) || 200);
      return { entries: entriesOf(p).slice(0, n) };
    },
    async readBuffer(p, opts) {
      calls.push(['readBuffer', p, opts]);
      if (history === null) {
        const e = new Error('no such file');
        e.code = 'SFTP_NOT_FOUND';
        throw e;
      }
      return Buffer.from(history, 'utf8');
    },
  };
  if (complete) {
    svc.listForComplete = async (p, opts) => {
      calls.push(['listForComplete', p, opts]);
      const all = entriesOf(p);
      const cap = Number(opts?.max) || 20000;
      return {
        entries: all.slice(0, cap),
        total: Math.min(all.length, cap),
        truncated: all.length > cap,
      };
    };
  }
  return svc;
}

/* ── 路径补全 ─────────────────────────────── */
{
  const calls = [];
  const svc = fakeSvc({
    calls,
    tree: {
      '/home/me': [
        { name: 'docs', type: 'dir' },
        { name: 'downloads', type: 'dir' },
        { name: 'notes.md', type: 'file' },
      ],
    },
  });
  const r = await completePath(svc, 'do', '/home/me');
  check('补全列出匹配项，目录带结尾 /', r.items.map((i) => i.text).join(',') === 'docs/,downloads/', r.items.map((i) => i.text).join(','));
  const listCalls = calls.filter((c) => c[0] === 'list' || c[0] === 'listForComplete');
  check('补全只列一次目录', listCalls.length === 1, `${listCalls.length} 次`);
  check('补全不做软链接解析（省 N 次往返）',
    listCalls.some((c) => c[0] === 'listForComplete' || c[2]?.resolveLinks === false));

  const miss = fakeSvc({ tree: {} });
  const r2 = await completePath(miss, 'x', '/home/me');
  check('目录不存在时返回空候选而不是抛错', r2.items.length === 0 && r2.error === 'SFTP_NOT_FOUND');
}

/* ── 命令补全与缓存 ───────────────────────── */
{
  const calls = [];
  const svc = fakeSvc({
    calls,
    tree: {
      '/usr/bin': [{ name: 'git', type: 'file' }, { name: 'grep', type: 'file' }, { name: 'ls', type: 'file' }],
      '/bin': [{ name: 'ls', type: 'file' }, { name: 'cat', type: 'file' }],
    },
  });
  const cache = { at: 0, list: null };
  const r = await completeCommand(svc, 'g', cache);
  check('命令补全按前缀命中', r.items.some((i) => i.text === 'git') && r.items.some((i) => i.text === 'grep')
    && r.items.every((i) => i.text.startsWith('g')), r.items.map((i) => i.text).join(','));
  check('内置命令表也在（cd/echo 等）', (await completeCommand(svc, 'ech', cache)).items.some((i) => i.text === 'echo'));
  const before = calls.filter((c) => c[0] === 'list').length;
  await completeCommand(svc, 'l', cache);
  check('5 分钟缓存命中，不再扫目录', calls.filter((c) => c[0] === 'list').length === before, `${before} 次`);
  check('候选去重（ls 同时出现在 /usr/bin 与 /bin）',
    (await completeCommand(svc, 'l', cache)).items.filter((i) => i.text === 'ls').length === 1);
  check('缓存过期后会重扫', (() => { cache.at = 0; return true; })());
  await completeCommand(svc, 'l', cache);
  check('重扫确实发生了', calls.filter((c) => c[0] === 'list').length > before);
}

/* ── P1-B：大目录不再被 MAX_LIMIT=1000 截断 ───────────── */
{
  const big = Array.from({ length: 1500 }, (_, i) => ({
    name: `zz-${String(i).padStart(4, '0')}`, type: 'file',
  }));
  const tree = { '/usr/bin': big, '/home/me': big };
  const calls = [];
  const legacy = fakeSvc({ calls, tree });                       // 只有分页 list
  const modern = fakeSvc({ calls, tree, complete: true });       // 有补全专用全量通道

  const oldCmd = await completeCommand(legacy, 'zz-14', { at: 0, list: null });
  check('复现 P1-B：旧分页通道只能看到前 1000 条，后半段命令补不出',
    oldCmd.items.length === 0, `${oldCmd.items.length} 项`);
  const newCmd = await completeCommand(modern, 'zz-14', { at: 0, list: null });
  check('P1-B：全量通道能补出第 1400 条之后的命令',
    newCmd.items.length === 100 && newCmd.items.some((i) => i.text === 'zz-1499'),
    `${newCmd.items.length} 项 / 末项 ${newCmd.items.at(-1)?.text}`);
  check('P1-B：未截断时不误报 truncated', newCmd.truncated === false);

  const oldPath = await completePath(legacy, '/home/me/zz-14', '/home/me');
  check('复现 P1-B：路径补全同样丢后半段', oldPath.items.length === 0);
  const newPath = await completePath(modern, '/home/me/zz-14', '/home/me');
  check('P1-B：路径补全能列出后半段文件',
    newPath.items.some((i) => i.text === '/home/me/zz-1499'), `${newPath.items.length} 项`);
  check('P1-B：确实走了 listForComplete 而非分页 list',
    calls.some((c) => c[0] === 'listForComplete'));

  const wide = fakeSvc({
    complete: true,
    tree: { '/home/me': Array.from({ length: 400 }, (_, i) => ({ name: `q-${String(i).padStart(3, '0')}`, type: 'file' })) },
  });
  const many = await completePath(wide, 'q-', '/home/me');
  check('单次候选数封顶', many.items.length === COMPLETE_ITEMS_MAX, `${many.items.length} 项`);
  check('候选被截断时回传 truncated（前端提示"多输入几个字符"）', many.truncated === true);
  const capped = { async listForComplete() { return { entries: [{ name: 'a', type: 'file' }], truncated: true }; } };
  check('目录被服务端硬上限截断时也回传 truncated',
    (await completePath(capped, 'a', '/home/me')).truncated === true);
}

/* ── P1-D：相对路径基准跟随 cwd，~ 与绝对路径不受影响 ── */
{
  const svc = fakeSvc({
    complete: true,
    tree: {
      '/home/me': [{ name: 'readme.md', type: 'file' }],
      '/tmp': [{ name: 'message.txt', type: 'file' }],
    },
  });
  const withCwd = await completePath(svc, 'mes', '/home/me', '/tmp');
  const noCwd = await completePath(svc, 'mes', '/home/me');
  check('带 cwd 时相对路径查 /tmp',
    withCwd.dir === '/tmp' && withCwd.base === '/tmp' && withCwd.items.some((i) => i.text === 'message.txt'),
    JSON.stringify({ dir: withCwd.dir, items: withCwd.items.map((i) => i.text) }));
  check('不带 cwd 时仍按家目录（向后兼容）', noCwd.dir === '/home/me' && noCwd.items.length === 0);
  const tilde = await completePath(svc, '~/re', '/home/me', '/tmp');
  check('~ 仍展开成家目录，不受 cwd 影响',
    tilde.dir === '/home/me' && tilde.items.some((i) => i.text === '~/readme.md'), JSON.stringify(tilde.items));
  const abs = await completePath(svc, '/etc/pa', '/home/me', '/tmp');
  check('绝对路径不受 cwd 影响', abs.dir === '/etc');
}

/* ── 远端历史读取 ─────────────────────────── */
{
  const good = fakeSvc({ history: '#1700000000\ncd /srv\nmake test\n' });
  const r = await readRemoteHistory(good, 10);
  check('读到远端历史，家目录正确', r.home === '/home/me' && r.exists === true && r.history[0] === 'make test', JSON.stringify(r.history));

  const none = fakeSvc({ history: null });
  const r2 = await readRemoteHistory(none, 10);
  check('没有 .bash_history 时返回空且不抛错', r2.exists === false && r2.history.length === 0);

  const big = fakeSvc({ history: 'x'.repeat(600 * 1024) });
  const r3 = await readRemoteHistory(big, 10);
  check('读历史带了字节上限（不把几十兆读进内存）',
    r3.truncated === true, `exists=${r3.exists}`);
}

/* ── P1-F：从历史里取命令名并加权 ───────────── */
{
  check('取第一个命令词', commandNameOf('git status') === 'git');
  check('剥掉 env 赋值', commandNameOf('FOO=1 BAR=2 make test') === 'make');
  check('剥掉 sudo 与它带取值的选项', commandNameOf('sudo -u www git status') === 'git');
  check('剥掉不带取值的短选项', commandNameOf('sudo -E systemctl restart nginx') === 'systemctl');
  check('剥掉 env/nohup/time 包装', commandNameOf('env LANG=C python3 app.py') === 'python3'
    && commandNameOf('nohup ./run.sh &') === null && commandNameOf('time make') === 'make');
  check('只认第一段命令（管道后的不重复计入）', commandNameOf('cat a | grep x') === 'cat');
  check('路径/注释/变量不是命令名',
    commandNameOf('./deploy.sh') === null && commandNameOf('~/bin/x') === null
      && commandNameOf('# 注释') === null && commandNameOf('${CMD} arg') === null);
  check('空行返回 null', commandNameOf('') === null && commandNameOf('   ') === null);

  const map = historyScores(['git status', 'docker ps', 'git log', 'make', 'git status']);
  check('同一命令出现多次会累加权重', map.get('git').count === 3 && map.get('make').count === 1);
  check('越近的历史权重越高', map.get('git').score > map.get('make').score,
    `${map.get('git').score} vs ${map.get('make').score}`);
  check('历史来源标记为 history', map.get('git').source === 'history' && !map.has('status'));
  check('历史条目保留最近一次完整命令（新→旧取第一条）', map.get('git').hint === 'git status',
    map.get('git').hint);

  const q = historyScores(['git status'], [{ label: '重启', command: 'systemctl restart ${服务}' }]);
  check('快捷命令带 quick 来源与名称', q.get('systemctl').source === 'quick' && q.get('systemctl').hint === '重启');
  check('快捷命令权重远高于历史', q.get('systemctl').score >= QUICK_BOOST && q.get('systemctl').score > q.get('git').score);
}

/* ── P1-F：历史/快捷命令并入命令候选 ────────── */
{
  const svc = fakeSvc({
    complete: true,
    tree: {
      '/usr/bin': [{ name: 'git', type: 'file' }, { name: 'gcc', type: 'file' }, { name: 'grep', type: 'file' },
        { name: 'sysctl', type: 'file' }, { name: 'systemctl', type: 'file' }],
    },
  });
  const cache = { at: 0, list: null };
  const r = await completeCommand(svc, 'g', cache, { history: ['git status', 'git log', 'git push', 'make'] });
  check('历史高频命令排到前缀候选最前（git 压过 gcc）',
    r.items[0].text === 'git' && r.items.some((i) => i.text === 'gcc'),
    r.items.map((i) => i.text).join(','));
  check('PATH 里的真命令不挂来源标签', r.items.every((i) => !i.source), JSON.stringify(r.items[0]));

  const only = await completeCommand(svc, 'mydepl', cache, { history: ['mydeploy-web --prod', 'mydeploy-web --staging'] });
  check('只存在于历史的命令名也能补（alias / 自建脚本）',
    only.items.length === 1 && only.items[0].text === 'mydeploy-web'
      && only.items[0].source === 'history' && only.items[0].hint === 'mydeploy-web --prod',
    JSON.stringify(only.items[0]));

  const quick = await completeCommand(svc, 'syst', cache, {
    quick: [{ label: '重启', command: 'systemctl restart ${服务}' }],
  });
  check('快捷命令进候选并置顶', quick.items[0].text === 'systemctl'
    && quick.items[0].source === 'quick' && quick.items[0].hint === '重启', JSON.stringify(quick.items[0]));

  const lcp = await completeCommand(svc, 'sy', cache);
  check('多候选回传公共前缀 sys', lcp.common === 'sys' && lcp.items.length === 2,
    JSON.stringify({ common: lcp.common, items: lcp.items.map((i) => i.text) }));

  const fuzzy = await completeCommand(svc, 'tem', cache);
  check('前缀全不命中时子串兜底', fuzzy.items.some((i) => i.text === 'systemctl'),
    fuzzy.items.map((i) => i.text).join(','));
  const noMix = await completeCommand(svc, 'sy', cache, { history: ['rsync -a'] });
  check('有前缀命中时不再掺子串命中（不塞 rsync）',
    !noMix.items.some((i) => i.text === 'rsync'), noMix.items.map((i) => i.text).join(','));
}

/* ── P2-G：shell 脚本解析（PATH / alias / 函数） ── */
{
  const home = '/home/me';
  const e1 = parseShellRc([
    '# 注释里的 PATH=/nope 不算',
    'export PATH="$HOME/bin:$PATH:/opt/tools"',
    "alias ll='ls -lh'",
    'alias gs="git status --short"',
    'if [ -f ~/.x ]; then alias gco="git checkout"; fi',
    'alias',
    'unalias gs',
    'function mkcd { mkdir -p "$1"; cd "$1"; }',
    'foo() { echo foo; }',
    'export PATH="/opt/my tools:$PATH"',
  ].join('\n'), home);

  check('$HOME 展开、$PATH 自身引用丢弃、字面量保留',
    e1.paths.join(',') === '/home/me/bin,/opt/tools,/opt/my tools', e1.paths.join(','));
  check('注释行整行忽略', !e1.paths.includes('/nope'));
  check('alias 收名字与定义原文', e1.aliases.get('ll') === 'ls -lh' && e1.aliases.get('gs') === 'git status --short',
    JSON.stringify([...e1.aliases]));
  check('then 后面的 alias 也收', e1.aliases.get('gco') === 'git checkout');
  check('裸 alias（打印列表）不产生条目', !e1.aliases.has(''));
  check('两种函数写法都收名字', e1.functions.includes('mkcd') && e1.functions.includes('foo'),
    e1.functions.join(','));

  const e2 = parseShellRc('export PATH=/a:\\\n/b:$PATH\n', home);
  check('续行符会拼成一行', e2.paths.join(',') === '/a,/b', e2.paths.join(','));

  const e3 = parseShellRc('PATH="$(nvm bin):/opt/x:${NOPE}/y:$PATH"', home);
  check('动态片段整段丢弃，只留字面量', e3.paths.join(',') === '/opt/x', e3.paths.join(','));

  const e4 = parseShellRc('export PATH=~/.local/bin:$PATH:/a:/a', home);
  check('~ 展开成家目录', e4.paths[0] === '/home/me/.local/bin', e4.paths.join(','));
  check('重复目录只留一份', e4.paths.filter((p) => p === '/a').length === 1);

  const e5 = parseShellRc('PATH=/x', '');
  check('home 缺失时仍能解析绝对路径', e5.paths.join(',') === '/x');

  const merged = mergeShellEnv([
    { paths: ['/a', '/b'], aliases: new Map([['x', '1'], ['y', '2']]), functions: ['f1'] },
    { paths: ['/b', '/c'], aliases: new Map([['y', '3']]), functions: ['f1', 'f2'] },
  ]);
  check('合并时路径去重保序', merged.paths.join(',') === '/a,/b,/c', merged.paths.join(','));
  check('后读的 alias 覆盖先读的', merged.aliases.get('y') === '3');
  check('函数名去重', merged.functions.join(',') === 'f1,f2');

  check('支持用户自建的补全环境文件', RC_FILES.includes('~/.config/sshapp/shellenv'));

  const readSvc = {
    async readBuffer(p) {
      if (p === `${home}/.bashrc`) {
        return Buffer.from('alias zz="echo hi"\nexport PATH="$PATH:/opt/tools"\n');
      }
      const e = new Error('no such file');
      e.code = 'SFTP_NOT_FOUND';
      throw e;
    },
  };
  const r = await readShellEnv(readSvc, home);
  check('只统计真正读到的脚本，缺文件静默跳过',
    r.files.length === 1 && r.files[0] === '/home/me/.bashrc', JSON.stringify(r.files));
  check('从真实脚本里解析出别名与额外 PATH',
    r.aliases.get('zz') === 'echo hi' && r.paths.includes('/opt/tools'),
    JSON.stringify({ a: [...r.aliases], p: r.paths }));
}

/* ── P2-G：子命令 / 选项表 ─────────────────── */
{
  const sub = completeArg('git', 1, 'com');
  check('git com → commit（子命令）', sub?.kind === 'subcommand' && sub.items.length === 1
    && sub.items[0].text === 'commit', JSON.stringify(sub?.items?.map((i) => i.text)));
  const empty = completeArg('git', 1, '');
  check('git 后面空 token 列出子命令', (empty?.items || []).length > 20);
  check('第二个参数位不再列子命令', completeArg('git', 2, 'comm') === null);
  const opt = completeArg('git', 1, '--ver');
  check('git --ver → --version（选项）', opt?.kind === 'option'
    && opt.items.some((i) => i.text === '--version'), JSON.stringify(opt?.items));
  check('sudo git <Tab> 也算第一个参数（靠 commandOf 的 index）',
    (() => {
      const c = commandOf('sudo git ');
      return c.name === 'git' && c.index === 1;
    })());
  check('表外命令不补子命令（cat ）', completeArg('cat', 1, '') === null);
  check('`--` 是选项终止符，不列选项', completeArg('git', 1, '--') === null);
  const rest = completeArg('systemctl', 1, 're');
  check('多子命令回传公共前缀', rest?.common === 're' && rest.items.length >= 2,
    JSON.stringify({ c: rest?.common, n: rest?.items?.length }));
  check('hasSubcommands 与表一致', hasSubcommands('docker') && !hasSubcommands('ls'));
}

/* ── P2-G：commandOf 复用包装剥离 ───────────── */
{
  check('commandOf 给出命令名与下标', (() => {
    const c = commandOf('FOO=1 sudo -u www git ');
    return c.name === 'git' && c.index === 4;
  })(), JSON.stringify(commandOf('FOO=1 sudo -u www git ')));
  check('commandNameOf 与 commandOf 结果一致', commandNameOf('git status') === commandOf('git status').name);
  check('空 head 返回空命令', commandOf('').name === '' && commandOf('').index === 0);
}

/* ── P2-G：alias / 函数并入命令候选 ─────────── */
{
  const svc = fakeSvc({
    complete: true,
    tree: {
      '/usr/bin': [{ name: 'gst-tool', type: 'file' }, { name: 'ls', type: 'file' }],
      '/opt/tools': [{ name: 'mydeploy', type: 'file' }],
    },
  });
  const env = {
    paths: ['/opt/tools'],
    aliases: new Map([['gst', 'git status --short'], ['ls', 'ls -lh']]),
    functions: ['mkcd'],
    files: ['/home/me/.bashrc'],
  };
  const cache = { at: 0, list: null };
  const r = await completeCommand(svc, 'gst', cache, { env });
  const item = r.items.find((i) => i.text === 'gst');
  check('alias 名进候选并带定义原文',
    item?.source === 'alias' && item.hint === 'alias gst=git status --short', JSON.stringify(item));
  check('env 摘要只回数量，不回内容',
    r.env.paths === 1 && r.env.aliases === 2 && r.env.functions === 1 && r.env.files === 1,
    JSON.stringify(r.env));

  const m = await completeCommand(svc, 'my', cache, { env });
  check('真实 PATH 解析出的目录参与扫描', m.items.some((i) => i.text === 'mydeploy'),
    m.items.map((i) => i.text).join(','));

  const fn = await completeCommand(svc, 'mkc', cache, { env });
  check('函数名进候选并标为函数', fn.items[0]?.source === 'function'
    && fn.items[0]?.hint === 'shell 函数', JSON.stringify(fn.items[0]));

  const ls = await completeCommand(svc, 'ls', cache, { env });
  check('被 alias 覆盖的 PATH 命令也显示展开式',
    ls.items[0]?.text === 'ls' && ls.items[0]?.source === 'alias' && ls.items[0]?.hint === 'alias ls=ls -lh',
    JSON.stringify(ls.items[0]));

  // 权重优先级：快捷命令 > alias > 历史
  const quick = mergeShellNames(historyScores([], [{ label: '状态', command: 'gst --all' }]), env);
  check('快捷命令压过同名 alias', quick.get('gst').source === 'quick' && quick.get('gst').hint === '状态');
  const hist = mergeShellNames(historyScores(['gst --help']), env);
  check('alias 权重高于历史频次', hist.get('gst').score >= ALIAS_BOOST
    && hist.get('gst').source === 'alias');
}

/* ── #8：输入预览只读缓存 ─────────────────── */
{
  const calls = [];
  const svc = fakeSvc({
    calls,
    tree: {
      '/home/me': [
        { name: 'notes.md', type: 'file' },
        { name: 'nohup.out', type: 'file' },
      ],
    },
  });
  const dirCache = new Map();
  const listCount = () => calls.filter((c) => c[0] === 'list' || c[0] === 'listForComplete').length;

  const miss = await completePath(svc, 'no', '/home/me', undefined, { dirCache, auto: true });
  check('预览未命中缓存时直接跳过', miss.skipped === 'no-cache' && miss.items.length === 0);
  check('跳过时不发起任何目录列举', listCount() === 0, `${listCount()} 次`);

  const tab = await completePath(svc, 'no', '/home/me', undefined, { dirCache });
  check('显式 Tab 列目录并写入缓存', tab.items.length === 2 && !tab.fromCache && dirCache.has('/home/me'),
    `${tab.items.length} 项 / 缓存 ${dirCache.size}`);

  const before = listCount();
  const hit = await completePath(svc, 'not', '/home/me', undefined, { dirCache, auto: true });
  check('预览命中缓存不再打 SFTP', hit.fromCache === true && listCount() === before, `${listCount()} 次`);
  check('单候选时 preview 给完整名字（供灰字预演）',
    hit.preview === 'notes.md' && hit.common === '', JSON.stringify({ p: hit.preview, c: hit.common }));

  // 显式 Tab 必须实时：缓存里的目录是"上一次列的样子"，刚新建的文件补不出来
  // 就是一次错误答案（真机上 touch 完立刻 Tab，缓存里还没有它）。
  const listBeforeTab = listCount();
  const fresh = await completePath(svc, 'no', '/home/me', undefined, { dirCache });
  check('显式 Tab 不吃缓存，永远实时列目录',
    fresh.fromCache === false && listCount() === listBeforeTab + 1, `${listCount() - listBeforeTab} 次`);

  dirCache.set('/home/me', { at: Date.now() - DIR_CACHE_MS - 1000, entries: [], truncated: false });
  const stale = await completePath(svc, 'no', '/home/me', undefined, { dirCache, auto: true });
  check('缓存过期后预览不拿旧内容（回到跳过）', stale.skipped === 'no-cache');

  // 容量上限：塞满后继续写仍只留 DIR_CACHE_MAX 条，且不报错
  const small = new Map();
  const s2 = fakeSvc({ tree: { '/d': [], '/': [] } });
  for (let i = 0; i < DIR_CACHE_MAX + 8; i += 1) {
    small.set(`/k${i}`, { at: Date.now(), entries: [], truncated: false });
  }
  await completePath(s2, 'zz', '/', undefined, { dirCache: small });
  check('目录缓存有容量上限', small.size <= DIR_CACHE_MAX, `${small.size} 条`);
}

/* ── #18：快捷命令按主机过滤 ───────────────── */
{
  const qs = [
    { label: '通用', command: 'df -h', hostIds: [] },
    { label: '只给 A', command: 'docker ps', hostIds: ['h_a'] },
    { label: 'A 和 B', command: 'systemctl status nginx', hostIds: ['h_a', 'h_b'] },
  ];
  check('本机的快捷命令全部可用', filterQuickForHost(qs, 'h_a').length === 3);
  check('别的机器的专属命令被过滤',
    filterQuickForHost(qs, 'h_b').map((c) => c.label).join(',') === '通用,A 和 B',
    filterQuickForHost(qs, 'h_b').map((c) => c.label).join(','));
  check('拿不到 hostId 时全部保留（不擅自藏东西）', filterQuickForHost(qs, null).length === 3);
  check('空列表/坏输入不抛错', filterQuickForHost(null, 'h_a').length === 0
    && filterQuickForHost([{ hostIds: 'oops' }], 'h_a').length === 1);
}

/* ── P2-J：home 会话级缓存 ─────────────────── */
{
  const calls = [];
  const svc = { async realpath() { calls.push(1); return '/home/me'; } };
  const holder = {};
  const a = await cachedHome(holder, svc);
  const b = await cachedHome(holder, svc);
  check('同一会话复用 home 缓存', a === '/home/me' && b === '/home/me' && calls.length === 1,
    `${calls.length} 次 realpath`);
  await cachedHome(holder, svc, { ttl: 0 });
  check('ttl 过期后重新 realpath', calls.length === 2, `${calls.length} 次`);

  const h2 = {};
  const [x, y] = await Promise.all([cachedHome(h2, svc), cachedHome(h2, svc)]);
  check('并发请求复用同一个 in-flight promise', x === y && calls.length === 3, `${calls.length} 次`);

  const badHome = await cachedHome({}, { async realpath() { throw new Error('boom'); } });
  check('realpath 失败退回 /', badHome === '/');
  check('缓存时长是 10 分钟', HOME_CACHE_MS === 600000);
}

console.log('');
const failed = results.filter((x) => !x).length;
console.log(`结果：${failed ? `${failed} 项失败` : '全部通过'} / 共 ${results.length} 项`);
process.exitCode = failed ? 1 : 0;
