// 会话回收与回放缓冲的离线单测（不需要真实 SSH 主机）。
//
// 这两块以前完全没有测试，而它们对应两个「会自己变坏」的故障：
//   1. 会话不回收 → 泄漏连接占满 maxSessionsPerUser，用户用一天就再也连不上；
//   2. 回放缓冲每帧全量 concat → `cat` 大文件时 CPU 与内存随输出量平方增长。
//
// 覆盖：
//   - 回收器只回收「无视图且闲置超时」的会话，正在被看的、刚断开的都不动；
//   - 已 closed 但残留在表里的会话会被清掉，且不会重复 close；
//   - 回放缓冲按容量裁剪，保留的是最新一段；
//   - pause/resume 幂等，且真的作用到底层 SSH 通道。
import { EventEmitter } from 'node:events';
import { reapSessions } from '../backend/lib/reaper.js';
import { Session } from '../backend/lib/sshsession.js';
import { describeSession, describeSessions } from '../backend/lib/sessionview.js';

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}

function fakeSession(over = {}) {
  const s = {
    id: over.id || 's_x',
    view: null,
    detachedAt: null,
    lastActive: 0,
    createdAt: 0,
    closed: false,
    closeCalls: 0,
    close() {
      this.closeCalls += 1;
      this.closed = true;
    },
    ...over,
  };
  return s;
}

function pool(...sessions) {
  const m = new Map();
  for (const s of sessions) m.set(s.id, s);
  return { sessions: m };
}

/* ── 1. 回收判定 ───────────────────────────── */

console.log('会话回收');
{
  const now = 1_000_000;
  const ttl = 30_000;

  const attached = fakeSession({ id: 'a', view: { readyState: 1 }, detachedAt: now - 999_999 });
  const fresh = fakeSession({ id: 'f', detachedAt: now - 1_000 });
  const stale = fakeSession({ id: 's', detachedAt: now - 40_000 });
  const legacy = fakeSession({ id: 'l', detachedAt: null, lastActive: now - 50_000 }); // 老代码没有 detachedAt
  const ctx = pool(attached, fresh, stale, legacy);

  const reaped = reapSessions(ctx, { ttlMs: ttl, now });

  check('有视图的会话不回收', attached.closeCalls === 0);
  check('刚断开的会话不回收', fresh.closeCalls === 0);
  check('闲置超时的会话被关闭', stale.closeCalls === 1 && stale.closed === true);
  check('闲置超时的会话移出注册表', !ctx.sessions.has('s'));
  check('无 detachedAt 的老会话按 lastActive 判定', legacy.closeCalls === 1);
  check('返回值列出被回收的 id', reaped.sort().join(',') === 'l,s', `got=${reaped.join(',')}`);
  check('回收后表里只剩 2 个', ctx.sessions.size === 2, `size=${ctx.sessions.size}`);
}

{
  const now = 1_000_000;
  const dead = fakeSession({ id: 'd', closed: true });
  const ctx = pool(dead);
  reapSessions(ctx, { ttlMs: 30_000, now });
  check('残留的已关闭会话被清出表', ctx.sessions.size === 0);
  check('已关闭会话不会被重复 close', dead.closeCalls === 0);
}

{
  const now = 1_000_000;
  const s = fakeSession({ id: 'p', detachedAt: now - 1 });
  const ctx = pool(s);
  check('ttl=0 时任何无视图会话都算过期', reapSessions(ctx, { ttlMs: 0, now }).length === 1);
}

/* ── 2. 回放缓冲 ───────────────────────────── */

console.log('\n回放缓冲');
function makeSession(replayCap = 64) {
  const stream = new EventEmitter();
  stream.pauseCount = 0;
  stream.resumeCount = 0;
  stream.pause = () => { stream.pauseCount += 1; };
  stream.resume = () => { stream.resumeCount += 1; };
  const client = new EventEmitter();
  client.end = () => {};
  const s = new Session({ id: 's_t', client, stream, hostKey: null, replayCap });
  return { s, stream };
}

{
  const { s, stream } = makeSession(64);
  stream.emit('data', Buffer.from('hello'));
  stream.emit('data', Buffer.from(' world'));
  check('回放累积全部输出', s.replayText === 'hello world', JSON.stringify(s.replayText));
  check('字节计数正确', s.replayBytes === 11, `bytes=${s.replayBytes}`);
}

{
  const { s, stream } = makeSession(16);
  for (let i = 0; i < 10; i += 1) stream.emit('data', Buffer.from(`chunk${i}-`)); // 每片 7 字节，共 70
  check('超出容量后只保留尾部', s.replayBytes <= 16, `bytes=${s.replayBytes}`);
  check('保留的是最新输出', s.replayText.endsWith('chunk9-'), JSON.stringify(s.replayText));
}

{
  // 裁剪点落在多字节字符中间时，不能让终端开头出现 �
  const { s, stream } = makeSession(5);
  stream.emit('data', Buffer.from('中文')); // 6 字节
  check('裁剪后从字符边界开始（无替换符）', !s.replayText.includes('\uFFFD'), JSON.stringify(s.replayText));
  check('裁剪后保留最后一个完整字符', s.replayText === '文', JSON.stringify(s.replayText));
}

{
  const { s, stream } = makeSession(8);
  stream.emit('data', Buffer.from('x'.repeat(100)));
  check('单帧超过容量时只留尾部', s.replayBytes === 8, `bytes=${s.replayBytes}`);
}

{
  const { s, stream } = makeSession(64);
  const got = [];
  s.onData((b) => got.push(b.toString('utf8')));
  stream.emit('data', Buffer.from('abc'));
  check('onData 收到解码后的数据', got.join('') === 'abc');
}

/* ── 3. 流控 ───────────────────────────────── */

console.log('\n流控');
{
  const { s, stream } = makeSession(64);
  check('初始未暂停', s.paused === false);
  s.pause();
  s.pause();
  check('pause 幂等，只作用于通道一次', stream.pauseCount === 1, `pause=${stream.pauseCount}`);
  check('状态下沉为 paused', s.paused === true);
  s.resume();
  s.resume();
  check('resume 幂等', stream.resumeCount === 1, `resume=${stream.resumeCount}`);
  check('状态恢复', s.paused === false);
}

{
  const { s, stream } = makeSession(64);
  s.close();
  s.pause();
  check('已关闭的会话暂停无效', stream.pauseCount === 0);
}

/* ── 4. 会话列表视图模型（M2-05） ───────────── */

console.log('\n会话列表视图');
{
  const now = 10_000_000;
  const ttlMs = 30 * 60_000;
  const host = { id: 'h1', name: '生产机', host: '192.168.1.9', port: 2222, username: 'deploy' };

  const attached = describeSession(
    { id: 's1', hostId: 'h1', view: {}, createdAt: now - 120_000, lastActive: now, detachedAt: now - 60_000, cols: 100, rows: 30 },
    host,
    { now, ttlMs }
  );
  check('attached 状态正确', attached.state === 'attached' && attached.attached === true);
  check('attached 不给回收倒计时', attached.expiresInSec === null);
  check('attached 的 idle 为 0', attached.idleSec === 0);
  check('带上主机展示信息', attached.hostName === '生产机' && attached.port === 2222 && attached.username === 'deploy');
  check('保留终端尺寸', attached.cols === 100 && attached.rows === 30);
  check('createdAt 序列化为 ISO', /^\d{4}-\d{2}-\d{2}T/.test(attached.createdAt), attached.createdAt);

  const detached = describeSession(
    { id: 's2', hostId: 'h1', view: null, createdAt: now - 200_000, lastActive: now - 30_000, detachedAt: now - 60_000 },
    host,
    { now, ttlMs }
  );
  check('detached 状态正确', detached.state === 'detached' && detached.attached === false);
  check('空闲时长按 detachedAt 计算', detached.idleSec === 60, `idle=${detached.idleSec}`);
  check('倒计时=TTL-空闲', detached.expiresInSec === 1740, `left=${detached.expiresInSec}`);

  const expired = describeSession(
    { id: 's3', hostId: 'h1', view: null, createdAt: now - 999_999, detachedAt: now - 1_900_000 },
    host,
    { now, ttlMs }
  );
  check('已超时的会话倒计时不为负', expired.expiresInSec === 0, `left=${expired.expiresInSec}`);

  const orphan = describeSession({ id: 's4', hostId: 'gone', view: null, createdAt: now, lastActive: now }, null, { now, ttlMs });
  check('主机被删除时不崩且给出提示', orphan.hostName === '（主机已删除）' && orphan.host === '');
  check('主机被删除时端口回落 22', orphan.port === 22);

  const unnamed = describeSession(
    { id: 's5', hostId: 'h2', view: null, createdAt: now },
    { id: 'h2', host: '10.0.0.2', port: 22, username: 'root' },
    { now, ttlMs }
  );
  check('无名称时回落到 user@host', unnamed.hostName === 'root@10.0.0.2', unnamed.hostName);

  const list = describeSessions(
    new Map([['s1', { id: 's1', hostId: 'h1', view: {}, createdAt: now }]]),
    [host],
    { now, ttlMs }
  );
  check('describeSessions 按 hostId 关联主机', list.length === 1 && list[0].hostName === '生产机');
  check('describeSessions 容忍空主机表', describeSessions(new Map([['x', { id: 'x', hostId: 'z', view: null, createdAt: now }]]), [], { now, ttlMs })[0].hostName === '（主机已删除）');
}

const failed = results.filter((r) => !r.ok).length;
console.log('');
console.log(failed === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
