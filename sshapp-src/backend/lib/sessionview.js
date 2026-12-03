// 会话列表的视图模型。
//
// 抽成纯函数的原因：这里算的是「还剩多少秒被回收」这种用户能直接看到、
// 算错了就会被投诉的数字，而它又完全由内存状态推导，没必要连 SSH 才能测。

function iso(t) {
  return t ? new Date(t).toISOString() : null;
}

/**
 * @param {object} s Session 实例
 * @param {object|null} host 对应的主机记录（可能已被删除）
 * @param {{now?: number, ttlMs?: number}} opts
 */
export function describeSession(s, host, { now = Date.now(), ttlMs = 0 } = {}) {
  const attached = !!s.view;
  const since = s.detachedAt || s.lastActive || s.createdAt || now;
  const idleMs = attached ? 0 : Math.max(0, now - since);

  return {
    id: s.id,
    hostId: s.hostId,
    hostName: host ? host.name || `${host.username}@${host.host}` : '（主机已删除）',
    host: host?.host || '',
    port: host?.port || 22,
    username: host?.username || '',
    state: attached ? 'attached' : 'detached',
    attached,
    createdAt: iso(s.createdAt),
    lastActiveAt: iso(s.lastActive),
    detachedAt: iso(s.detachedAt),
    idleSec: Math.floor(idleMs / 1000),
    // 只有 detach 状态才有意义；attached 时为 null
    expiresInSec: attached ? null : Math.max(0, Math.floor((ttlMs - idleMs) / 1000)),
    cols: s.cols || 120,
    rows: s.rows || 32,
    via: s.via || null,
    hostKey: s.hostKey || null,
  };
}

/** @param {Map<string, any>} sessions @param {Array<object>} hosts */
export function describeSessions(sessions, hosts, opts) {
  const byId = new Map((hosts || []).map((h) => [h.id, h]));
  return [...sessions.values()].map((s) => describeSession(s, byId.get(s.hostId) || null, opts));
}
