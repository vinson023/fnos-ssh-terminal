/**
 * 快捷命令的存储与校验。
 *
 * 数据是"用户自己的配置"，但它是从 HTTP 请求体进来的，必须当不可信输入：
 * 长度、条数、id 字符集都要夹住，否则一条 10MB 的命令会让页签每次渲染都卡死。
 * 这里只做规范化，不做排序策略——顺序由前端拖拽产生，存下来是什么就是什么。
 */
import path from 'node:path';

import { readJson, writeJson, withLock } from './store.js';

export const MAX_COMMANDS = 500;
export const MAX_GROUPS = 50;
export const MAX_LABEL = 80;
export const MAX_COMMAND = 4000;
export const MAX_NOTE = 200;
export const MAX_NAME = 40;
export const MAX_HOSTS = 100;

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

let seq = 0;
function newId(prefix) {
  seq = (seq + 1) % 1e6;
  return `${prefix}_${Date.now().toString(36)}${seq.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

function str(v, max) {
  return String(v ?? '').replace(/[\u0000]/g, '').slice(0, max);
}

function orderOf(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 把任意输入整理成可用的结构。坏数据不抛错，能救的救、救不了丢掉：
 * 一个手改坏的 quickcommands.json 不该让整个页签打不开。
 */
export function normalizeQuickCommands(input) {
  const src = input && typeof input === 'object' ? input : {};
  const groups = [];
  const seenGroup = new Set();
  for (const g of Array.isArray(src.groups) ? src.groups : []) {
    if (groups.length >= MAX_GROUPS) break;
    if (!g || typeof g !== 'object') continue;
    let id = ID_RE.test(String(g.id || '')) ? String(g.id) : newId('g');
    if (seenGroup.has(id)) id = newId('g');
    seenGroup.add(id);
    const name = str(g.name, MAX_NAME).trim();
    if (!name) continue;
    groups.push({ id, name, order: orderOf(g.order, groups.length) });
  }

  const commands = [];
  const seenCmd = new Set();
  for (const c of Array.isArray(src.commands) ? src.commands : []) {
    if (commands.length >= MAX_COMMANDS) break;
    if (!c || typeof c !== 'object') continue;
    const command = str(c.command, MAX_COMMAND);
    if (!command.trim()) continue;
    let id = ID_RE.test(String(c.id || '')) ? String(c.id) : newId('c');
    if (seenCmd.has(id)) id = newId('c');
    seenCmd.add(id);
    const label = str(c.label, MAX_LABEL).trim() || command.split('\n')[0].slice(0, MAX_LABEL);
    // 指向不存在分组的命令归到"未分组"，而不是让它消失
    const gid = seenGroup.has(String(c.groupId || '')) ? String(c.groupId) : null;
    const hostIds = (Array.isArray(c.hostIds) ? c.hostIds : [])
      .map((h) => str(h, 40).trim())
      .filter(Boolean)
      .slice(0, MAX_HOSTS);
    commands.push({
      id,
      label,
      command,
      groupId: gid,
      hostIds,
      note: str(c.note, MAX_NOTE),
      order: orderOf(c.order, commands.length),
    });
  }
  return { version: 1, groups, commands };
}

export function quickCommandsPath(userDir) {
  return path.join(userDir, 'quickcommands.json');
}

export async function readQuickCommands(file) {
  const raw = await readJson(file, null).catch(() => null);
  return normalizeQuickCommands(raw);
}

export async function writeQuickCommands(file, db) {
  const norm = normalizeQuickCommands(db);
  await withLock(file, () => writeJson(file, norm));
  return norm;
}

/** 首次使用时给一组能直接用的示例——空白页面比五条示例更难上手。 */
export function sampleQuickCommands() {
  return normalizeQuickCommands({
    groups: [{ id: 'g_sys', name: '系统巡检' }],
    commands: [
      { id: 'c_disk', groupId: 'g_sys', label: '磁盘占用', command: 'df -h', order: 0 },
      { id: 'c_mem', groupId: 'g_sys', label: '内存与负载', command: 'free -h; uptime', order: 1 },
      { id: 'c_top', groupId: 'g_sys', label: '最吃 CPU 的十个进程', command: 'ps aux --sort=-%cpu | head -n 11', order: 2 },
      {
        id: 'c_tail',
        groupId: 'g_sys',
        label: '跟踪日志（${文件}）',
        command: 'tail -n 200 -f ${文件}',
        note: '例：/var/log/nginx/error.log',
        order: 3,
      },
    ],
  });
}
