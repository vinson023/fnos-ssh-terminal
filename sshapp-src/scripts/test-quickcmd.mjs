// 快捷命令的存储与校验（lib/quickcmd.js）。
// 重点全在"脏数据"上：这个文件将来会被手改、被旧版本写、被并发 PUT 覆盖。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_COMMANDS, MAX_GROUPS, MAX_COMMAND, normalizeQuickCommands,
  readQuickCommands, writeQuickCommands, quickCommandsPath, sampleQuickCommands,
} from '../backend/lib/quickcmd.js';

const results = [];
function check(name, ok, extra = '') {
  results.push(ok);
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

const TMP = path.join(os.tmpdir(), `qc-test-${Date.now()}`);
await fs.mkdir(TMP, { recursive: true });

/* ── 规范化 ───────────────────────────────── */
{
  const db = normalizeQuickCommands(null);
  check('null 输入得到空结构，不抛错', db.version === 1 && db.groups.length === 0 && db.commands.length === 0);

  const dirty = normalizeQuickCommands({
    groups: [
      { id: 'g1', name: '运维' },
      { id: 'g1', name: '重复 id' },
      { id: 'bad id!', name: '非法 id' },
      { name: '' },
      'not-an-object',
    ],
    commands: [
      { id: 'c1', label: '磁盘', command: 'df -h', groupId: 'g1' },
      { id: 'c1', label: '重复 id', command: 'uptime', groupId: 'g1' },
      { id: 'c2', command: '   ' },
      { label: '', command: 'echo hi' },
      { id: 'c3', label: '指向不存在的组', command: 'ls', groupId: 'nope' },
      null,
    ],
  });
  check('重复的分组 id 被替换成新 id', dirty.groups[1].id !== 'g1', dirty.groups[1].id);
  check('非法字符的分组 id 被重生成', /^[A-Za-z0-9_-]+$/.test(dirty.groups[2].id), dirty.groups[2].id);
  check('空名字的分组被丢掉', dirty.groups.length === 3, String(dirty.groups.length));
  check('空命令被丢掉', dirty.commands.every((c) => c.command.trim()), JSON.stringify(dirty.commands.map((c) => c.command)));
  check('没有名称时用命令首行当名称', dirty.commands.find((c) => c.command === 'echo hi')?.label === 'echo hi');
  check('指向不存在分组的命令归到未分组，而不是消失',
    dirty.commands.find((c) => c.command === 'ls')?.groupId === null);
  check('重复的命令 id 被替换', dirty.commands[0].id !== dirty.commands[1].id);
}

/* ── 上限与截断 ───────────────────────────── */
{
  const many = normalizeQuickCommands({
    groups: Array.from({ length: MAX_GROUPS + 20 }, (_, i) => ({ name: `g${i}` })),
    commands: Array.from({ length: MAX_COMMANDS + 50 }, (_, i) => ({ command: `echo ${i}` })),
  });
  check(`分组数被夹在 ${MAX_GROUPS}`, many.groups.length === MAX_GROUPS, String(many.groups.length));
  check(`命令数被夹在 ${MAX_COMMANDS}`, many.commands.length === MAX_COMMANDS, String(many.commands.length));

  const long = normalizeQuickCommands({ commands: [{ label: 'x'.repeat(500), command: 'y'.repeat(MAX_COMMAND + 100) }] });
  check('超长命令被截断', long.commands[0].command.length === MAX_COMMAND, String(long.commands[0].command.length));
  check('超长名称被截断', long.commands[0].label.length === 80, String(long.commands[0].label.length));

  const hosts = normalizeQuickCommands({
    commands: [{ command: 'ls', hostIds: ['h1', '', null, 'h2', 'x'.repeat(100)] }],
  });
  check('hostIds 去空、截长、限条数',
    hosts.commands[0].hostIds.length === 3 && hosts.commands[0].hostIds.every((h) => h.length <= 40),
    JSON.stringify(hosts.commands[0].hostIds));

  const zero = normalizeQuickCommands({ commands: [{ command: 'a\u0000b' }] });
  check('命令里的 NUL 被清掉（不能带进 JSON/终端）', zero.commands[0].command === 'ab', JSON.stringify(zero.commands[0].command));
}

/* ── 落盘与读回 ───────────────────────────── */
{
  const file = quickCommandsPath(path.join(TMP, 'u1'));
  check('路径落在用户目录下', file.endsWith(path.join('u1', 'quickcommands.json')), file);

  const empty = await readQuickCommands(file);
  check('文件不存在时返回空结构', empty.commands.length === 0);

  const saved = await writeQuickCommands(file, {
    groups: [{ id: 'g1', name: '运维' }],
    commands: [{ id: 'c1', label: '重启', command: 'systemctl restart ${服务}', groupId: 'g1', hostIds: [] }],
  });
  check('写入返回规范化结果', saved.commands[0].groupId === 'g1');

  const back = await readQuickCommands(file);
  check('读回的字段完整（含 ${param} 原样）',
    back.commands[0].command === 'systemctl restart ${服务}'
    && back.commands[0].label === '重启'
    && back.groups[0].name === '运维', JSON.stringify(back.commands[0]));

  const st = await fs.stat(file);
  if (process.platform === 'win32') {
    // Windows 没有 POSIX 权限位；真机上由 writeFileAtomic 的 0600 保证
    check('文件已创建（Windows 跳过权限位）', st.isFile() && st.size > 0);
  } else {
    check('文件权限 0600（同机其他用户读不到）', (st.mode & 0o777) === 0o600, (st.mode & 0o777).toString(8));
  }

  await fs.writeFile(file, '{ 这不是 JSON', 'utf8');
  const broken = await readQuickCommands(file);
  check('文件被手改坏时回到空结构，不抛错', broken.commands.length === 0);

  await fs.writeFile(file, JSON.stringify({ commands: [{ command: 'ok' }] }), 'utf8');
  const partial = await readQuickCommands(file);
  check('缺字段的旧数据能读', partial.commands.length === 1 && partial.commands[0].command === 'ok');

  // 并发写：withLock 串行化，最后落盘的必须是完整 JSON
  await Promise.all([
    writeQuickCommands(file, { commands: [{ command: 'a' }] }),
    writeQuickCommands(file, { commands: [{ command: 'b' }, { command: 'c' }] }),
    writeQuickCommands(file, { commands: [{ command: 'd' }] }),
  ]);
  const after = await readQuickCommands(file);
  check('并发写不会写坏文件', after.commands.length >= 1 && after.commands.every((c) => c.command));
}

/* ── 示例 ─────────────────────────────────── */
{
  const s = sampleQuickCommands();
  check('示例里有带参数的命令（教用户怎么用 ${param}）',
    s.commands.some((c) => /\$\{[^}]+\}/.test(c.command)), JSON.stringify(s.commands.map((c) => c.command)));
  check('示例自带一个分组', s.groups.length === 1 && s.commands.every((c) => c.groupId === s.groups[0].id));
}

await fs.rm(TMP, { recursive: true, force: true });

console.log('');
const failed = results.filter((x) => !x).length;
console.log(`结果：${failed ? `${failed} 项失败` : '全部通过'} / 共 ${results.length} 项`);
process.exitCode = failed ? 1 : 0;
