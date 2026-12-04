/**
 * 子命令 / 选项级补全（P2-G）。
 *
 * 这里是一张**人工维护的静态表**，不是 bash-completion：
 *   - bash-completion 是一堆 shell 函数，只有 source 进 shell 才有结果，
 *     服务端要么执行它（违背"只读不执行"），要么重写一个 shell 解释器；
 *   - 常见工具的头几个子命令其实很稳定（`git com<Tab>` 就是 commit），
 *     一张几十行的表能覆盖绝大多数实际输入。
 *
 * 因此边界很清楚：表里有的命令才有子命令/选项补全，其余一律退回路径补全。
 * 表外命令不会"补错"，只是不补——这正是补全应有的失败方式。
 */
import { commonPrefix } from './shellkit.js';

/** 常用命令 → 子命令（顺序即展示顺序，按使用频率大致排列）。 */
export const SUBCOMMANDS = {
  git: [
    'add', 'branch', 'checkout', 'clone', 'commit', 'config', 'diff', 'fetch', 'log', 'merge',
    'pull', 'push', 'rebase', 'remote', 'reset', 'restore', 'revert', 'show', 'stash', 'status',
    'switch', 'tag', 'blame', 'cherry-pick', 'clean', 'grep', 'init', 'mv', 'rm', 'submodule',
    'worktree', 'reflog', 'bisect', 'archive', 'describe', 'shortlog', 'bundle', 'format-patch',
  ],
  systemctl: [
    'status', 'start', 'stop', 'restart', 'reload', 'reload-or-restart', 'enable', 'disable',
    'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files', 'list-timers',
    'daemon-reload', 'daemon-reexec', 'mask', 'unmask', 'cat', 'show', 'edit', 'kill',
    'reset-failed', 'set-property',
  ],
  service: ['status', 'start', 'stop', 'restart', 'reload'],
  docker: [
    'ps', 'run', 'images', 'pull', 'push', 'build', 'exec', 'logs', 'inspect', 'stop', 'start',
    'restart', 'rm', 'rmi', 'network', 'volume', 'compose', 'system', 'tag', 'login', 'logout',
    'cp', 'stats', 'top', 'port', 'create', 'commit', 'save', 'load', 'events', 'rename', 'update',
  ],
  kubectl: [
    'get', 'describe', 'apply', 'delete', 'logs', 'exec', 'port-forward', 'scale', 'rollout',
    'create', 'edit', 'explain', 'expose', 'set', 'config', 'top', 'label', 'annotate', 'cp',
    'cordon', 'drain', 'uncordon', 'taint', 'auth', 'cluster-info', 'version', 'api-resources',
  ],
  npm: [
    'install', 'run', 'start', 'test', 'build', 'uninstall', 'ci', 'publish', 'version', 'init',
    'pack', 'link', 'list', 'outdated', 'update', 'audit', 'config', 'cache', 'doctor', 'exec',
  ],
  journalctl: ['-u', '--since', '--until', '-f', '-n', '-p', '-b', '--no-pager', '-o'],
};

/** 常用命令 → 长/短选项（只收最常用的，避免每次 Tab 倒出一屏）。 */
export const OPTIONS = {
  git: ['--version', '--help', '--no-pager', '--bare', '--git-dir', '--work-tree', '-C', '-c'],
  systemctl: [
    '--now', '--no-pager', '--all', '--failed', '--user', '--system', '--type', '--state', '-H',
  ],
  docker: ['--help', '--version', '--context', '--config', '-H', '-D'],
  kubectl: [
    '--help', '--namespace', '--all-namespaces', '--output', '--filename', '--kubeconfig',
    '--context', '-n', '-A', '-o', '-f', '-k',
  ],
  npm: ['--help', '--version', '--save-dev', '--global', '--production', '--prefix', '-D', '-g'],
  curl: [
    '--help', '--version', '--silent', '--location', '--output', '--header', '--data',
    '--request', '--insecure', '--user', '--fail', '-s', '-L', '-o', '-H', '-d', '-X', '-k', '-u', '-I', '-f',
  ],
  ssh: ['-p', '-i', '-L', '-R', '-D', '-N', '-f', '-v', '-o', '-J'],
  journalctl: ['--no-pager', '--follow', '--lines', '--priority', '--boot', '--output', '--unit'],
};

/** 这些 token 不是选项，别把 `git -- <Tab>` 变成一屏 `--version`。 */
const NOT_OPTION = new Set(['--']);

/**
 * 参数位补全：给命令名与"当前是第几个参数"以及已输入的前缀，返回候选。
 *
 * @param {string} cmd 第一个命令词（已剥掉 sudo/env 等包装）
 * @param {number} argIndex 当前 token 是第几个词：0 = 命令本身，1 = 第一个参数
 * @param {string} token 已输入的前缀
 * @returns {null | {kind:'subcommand'|'option', prefix:string, items:object[], common:string}}
 */
export function completeArg(cmd, argIndex, token) {
  const name = String(cmd || '');
  const tok = String(token || '');
  const idx = Number(argIndex);
  if (!name || !Number.isFinite(idx) || idx < 1) return null;

  let kind;
  let pool;
  if (tok.startsWith('-') && !NOT_OPTION.has(tok)) {
    pool = OPTIONS[name];
    if (!pool) return null;
    kind = 'option';
  } else {
    // 子命令只在第一个参数位有意义：`git log <Tab>` 该补路径/分支，不是再列子命令
    if (idx !== 1) return null;
    pool = SUBCOMMANDS[name];
    if (!pool) return null;
    kind = 'subcommand';
  }

  const items = pool
    .filter((s) => s.startsWith(tok))
    .map((s) => ({ name: s, text: s, isDir: false }));
  if (!items.length) return null;
  return {
    kind,
    prefix: tok,
    items,
    common: items.length > 1 ? commonPrefix(items.map((i) => i.text)) : '',
  };
}

/** 这个命令是否支持子命令补全（给测试与文档用）。 */
export function hasSubcommands(cmd) {
  return Object.prototype.hasOwnProperty.call(SUBCOMMANDS, String(cmd || ''));
}
