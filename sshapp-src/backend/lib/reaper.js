// 空闲会话回收。
//
// 为什么必须有：SSH 连接由 NAS 进程持有，浏览器关掉页面并不会让 SSH 断开
// （这是 detach/attach 的设计前提）。若没人回收，每打开一次终端就泄漏一个
// 连接，累计到 maxSessionsPerUser 之后新会话直接被拒——用户看到的现象是
// 「用了一上午，下午再也连不上，只能重启应用」。
//
// 判定规则（按顺序）：
//   1. 已经 closed 的会话（对端已 exit）若还留在表里，直接清掉（防御脏数据）；
//   2. 有视图（正在被某个 WS 看着）的会话不回收——它是否活着由 WS 心跳负责；
//   3. 无视图且 detach 超过 ttlMs 的会话关闭并移出。
//
// 该函数是纯内存操作，不碰磁盘，可离线单测。

/** 取会话的「闲置起点」：优先 detachedAt，退化到最近活跃/创建时间。 */
function idleSince(s) {
  return s.detachedAt || s.lastActive || s.createdAt || 0;
}

/**
 * @param {{sessions: Map<string, any>}} ctx 用户上下文
 * @param {{ttlMs: number, now?: number}} opts
 * @returns {string[]} 被回收的 sessionId
 */
export function reapSessions(ctx, { ttlMs, now = Date.now() } = {}) {
  const reaped = [];
  if (!ctx?.sessions) return reaped;
  const ttl = Number.isFinite(ttlMs) ? ttlMs : 0;

  for (const s of [...ctx.sessions.values()]) {
    if (s.closed) {
      ctx.sessions.delete(s.id);
      reaped.push(s.id);
      continue;
    }
    if (s.view) continue;
    if (now - idleSince(s) < ttl) continue;
    // 先删表再 close：close() 会同步触发 onExit，那里也会 delete，重复删无副作用
    ctx.sessions.delete(s.id);
    try {
      s.close();
    } catch {
      /* 已经断了就算了 */
    }
    reaped.push(s.id);
  }
  return reaped;
}
