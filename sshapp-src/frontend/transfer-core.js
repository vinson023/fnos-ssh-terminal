/* 传输队列内核（M2-04）。
 *
 * 这里只有状态机，不碰 DOM、不发请求：
 *   - 谁先开始（按入队顺序 + 并发上限）
 *   - 失败了要不要自动重试（只有"再试一次可能就好了"的错误才重试）
 *   - 取消怎么落到正在跑的任务上（AbortController）
 *   - 速度和剩余时间怎么算
 * 真正的传输实现由调用方按 kind 注册（files.js 里注册 up / down），
 * 这样这一层可以在 Node 里用假 runner 完整测一遍。
 *
 * 一个刻意的边界：`pause()` 只停"还没开始的"，不中断正在传输的。
 * XHR / fetch 都没有"暂停半个请求"的能力，说成暂停但实际还在跑是骗人，
 * 所以按钮文案是「暂停排队」而不是「暂停」。
 */
'use strict';

window.TransferCore = (() => {
  const MAX_KEEP = 50;            // 已结束的任务最多留 50 条，再多就没法看了
  const MAX_AUTO_RETRY = 2;       // 自动重试次数上限（不含第一次）
  const BASE_BACKOFF = 800;       // 第一次重试前等 800ms，之后翻倍
  const SAMPLE_WINDOW = 3000;     // 速度只看最近 3 秒，否则平均速度会越来越"钝"

  /* 这些是"过一会儿再来可能就好了"的错误，值得自动重试一次两次。
   * 409/403/404/400 不在里面：同一个请求再发一次仍然是同样的结果，
   * 自动重试只会让用户把同一个错误弹三遍。 */
  const RETRYABLE = new Set([
    'SFTP_TIMEOUT',
    'SFTP_UNAVAILABLE',
    'SFTP_CHANNEL_CLOSED',
    'SFTP_FAILED',
    'HTTP_ERROR',  // 上传走 XHR，5xx 只能拿到状态码，统一归到这里
    'NETWORK',
    'ECONNRESET',
    'ETIMEDOUT',
  ]);

  function isRetryable(err) {
    if (!err) return false;
    if (err.name === 'AbortError') return false;
    const code = String(err.code || '');
    if (code === 'ABORTED' || code === 'CANCELLED' || code === 'SKIPPED') return false;
    if (RETRYABLE.has(code)) return true;
    // 没有 code 的时候只能看话术：fetch 的断网就是一句 "Failed to fetch"
    return /network|timeout|timed out|ECONN|fetch/i.test(String(err.message || ''));
  }

  function backoffMs(attempt) {
    const n = Math.max(1, Number(attempt) || 1);
    return Math.min(BASE_BACKOFF * 2 ** (n - 1), 8000);
  }

  function isTerminal(job) {
    return job.status === 'done' || job.status === 'fail' || job.status === 'cancelled';
  }

  /** 最近窗口内的瞬时速度（字节/秒）。样本不足就老实返回 0，别猜。 */
  function speedOf(job, now) {
    const s = job && job.samples;
    if (!s || s.length < 2) return 0;
    const first = s[0];
    const last = s[s.length - 1];
    const dt = ((Number(now) || last.t) - first.t) / 1000;
    if (dt <= 0.05) return 0;
    const v = (last.got - first.got) / dt;
    return v > 0 ? v : 0;
  }

  function avgSpeed(job) {
    const ms = job.durMs || (job.endedAt && job.startedAt ? job.endedAt - job.startedAt : 0);
    if (!ms || ms < 1) return 0;
    return (job.got / ms) * 1000;
  }

  function createQueue(options = {}) {
    const clock = options.now || (() => Date.now());
    const timers = options.timers || {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (h) => clearTimeout(h),
    };
    const maxAutoRetry = Number.isFinite(options.maxAutoRetry) ? options.maxAutoRetry : MAX_AUTO_RETRY;

    const jobs = [];
    const runners = new Map(Object.entries(options.runners || {}));
    const listeners = new Set();
    let waiters = [];
    let concurrency = clampConc(options.concurrency);
    let paused = false;
    let seq = 0;
    let pumpTimer = null;

    function clampConc(n) {
      const v = Math.round(Number(n));
      // 0 和 undefined 都得区分开：前者是"用户选了 0"，后者是"没传"
      if (!Number.isFinite(v)) return 2;
      return Math.min(4, Math.max(1, v));
    }

    function emit(type, job) {
      const ev = { type, job: job || null, queue: api };
      for (const fn of listeners) {
        try {
          fn(ev);
        } catch (e) {
          // 渲染层出错不能把队列带崩
          if (typeof console !== 'undefined') console.error('[transfer] 监听器异常', e);
        }
      }
    }

    function byId(id) {
      return jobs.find((j) => String(j.id) === String(id)) || null;
    }

    function runningCount() {
      let n = 0;
      for (const j of jobs) if (j.status === 'running') n += 1;
      return n;
    }

    function trim() {
      const done = jobs.filter(isTerminal);
      while (done.length > MAX_KEEP) {
        const victim = done.shift();
        const i = jobs.indexOf(victim);
        if (i >= 0) jobs.splice(i, 1);
      }
    }

    function drain() {
      if (jobs.some((j) => j.status === 'running' || j.status === 'queued')) return;
      if (!waiters.length) return;
      const ws = waiters;
      waiters = [];
      for (const w of ws) w();
    }

    function pump() {
      if (pumpTimer) {
        timers.clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      if (!paused) {
        let free = concurrency - runningCount();
        const now = clock();
        for (const job of jobs) {
          if (free <= 0) break;
          if (job.status !== 'queued') continue;
          if (job.notBefore && job.notBefore > now) continue;
          // 没实现的类型会立刻失败，不能占掉一个并发位——否则它会挡住后面的任务
          if (start(job)) free -= 1;
        }
        if (free > 0) {
          const next = jobs.find((j) => j.status === 'queued');
          if (next && next.notBefore) {
            const delay = Math.max(0, next.notBefore - clock()) + 5;
            pumpTimer = timers.setTimeout(() => {
              pumpTimer = null;
              pump();
            }, delay);
          }
        }
      }
      drain();
    }

    function progress(job, n) {
      const got = Math.max(0, Number(n) || 0);
      job.got = job.size > 0 ? Math.min(got, job.size) : got;
      const now = clock();
      job.samples.push({ t: now, got: job.got });
      while (job.samples.length > 2 && now - job.samples[0].t > SAMPLE_WINDOW) job.samples.shift();
      emit('tick', job);
    }

    function start(job) {
      const runner = job.run || runners.get(job.kind);
      if (typeof runner !== 'function') {
        finish(job, 'fail', { error: `没有 ${job.kind} 类型的传输实现` });
        return false;
      }

      job.status = 'running';
      job.startedAt = clock();
      job.got = 0;
      job.samples = [];
      job.attempt += 1;
      job.err = '';
      job.note = job.attempt > 1 ? `第 ${job.attempt} 次尝试` : '';
      const ac = new AbortController();
      job._abort = ac;
      emit('change', job);

      const ctx = {
        signal: ac.signal,
        progress(n) {
          progress(job, n);
        },
        setTotal(n) {
          const v = Math.max(0, Number(n) || 0);
          if (v > job.size) job.size = v;
          emit('change', job);
        },
        note(msg) {
          job.note = String(msg || '');
          emit('change', job);
        },
      };

      let p;
      try {
        p = Promise.resolve(runner(job, ctx));
      } catch (e) {
        p = Promise.reject(e);
      }
      p.then(
        (res) => finish(job, 'done', res),
        (err) => handleError(job, err)
      ).finally(() => {
        job._abort = null;
        emit('change', job);
        pump();
      });
      return true;
    }

    function handleError(job, err) {
      const msg = (err && err.message) || String(err || '失败');

      if (job.cancelRequested || (err && err.name === 'AbortError') || (err && err.code === 'ABORTED')) {
        finish(job, 'cancelled', { note: job.cancelReason || msg || '已取消' });
        return;
      }
      if (err && (err.code === 'CANCELLED' || err.code === 'SKIPPED' || err.cancelled)) {
        finish(job, 'cancelled', { note: err.message || '已跳过' });
        return;
      }

      if (isRetryable(err) && job.attempt <= maxAutoRetry) {
        job.status = 'queued';
        job.notBefore = clock() + backoffMs(job.attempt);
        job.err = msg;
        job.note = `自动重试 ${job.attempt}/${maxAutoRetry}（${Math.round(backoffMs(job.attempt) / 100) / 10}s 后）`;
        emit('change', job);
        pump();
        return;
      }

      finish(job, 'fail', { error: msg, code: (err && err.code) || '' });
    }

    function finish(job, status, info = {}) {
      job.status = status;
      job.endedAt = clock();
      job.durMs = job.startedAt ? job.endedAt - job.startedAt : 0;
      job._abort = null;
      if (info.error) job.err = info.error;
      if (info.note) job.note = info.note;
      if (status === 'done') {
        job.got = job.size || job.got;
        job.err = '';
        job.note = info.note || '';
      }
      trim();
      emit('change', job);
      emit('finish', job);
    }

    const api = {
      enqueue(spec = {}) {
        const job = {
          id: ++seq,
          kind: String(spec.kind || 'up'),
          name: String(spec.name == null ? '未命名' : spec.name),
          path: String(spec.path || ''),
          size: Math.max(0, Number(spec.size) || 0),
          status: 'queued',
          got: 0,
          attempt: 0,
          notBefore: 0,
          createdAt: clock(),
          startedAt: 0,
          endedAt: 0,
          durMs: 0,
          err: '',
          note: String(spec.note || ''),
          extra: spec.extra === undefined ? null : spec.extra,
          run: typeof spec.run === 'function' ? spec.run : null,
          samples: [],
          cancelRequested: false,
          cancelReason: '',
          _abort: null,
        };
        jobs.push(job);
        emit('change', job);
        pump();
        return job;
      },

      cancel(id, reason) {
        const job = byId(id);
        if (!job) return false;
        job.cancelReason = String(reason || '');
        if (job.status === 'queued') {
          job.cancelRequested = true;
          finish(job, 'cancelled', { note: job.cancelReason || '已取消' });
          pump();
          return true;
        }
        if (job.status === 'running') {
          job.cancelRequested = true;
          job.note = job.cancelReason ? `${job.cancelReason}…` : '取消中…';
          emit('change', job);
          try {
            job._abort?.abort();
          } catch { /* 已经结束了 */ }
          return true;
        }
        return false;
      },

      retry(id) {
        const job = byId(id);
        if (!job || !isTerminal(job) || job.status === 'done') return false;
        job.status = 'queued';
        job.got = 0;
        job.attempt = 0;
        job.notBefore = 0;
        job.err = '';
        job.note = '';
        job.startedAt = 0;
        job.endedAt = 0;
        job.durMs = 0;
        job.samples = [];
        job.cancelRequested = false;
        job.cancelReason = '';
        emit('change', job);
        pump();
        return true;
      },

      remove(id) {
        const job = byId(id);
        if (!job || !isTerminal(job)) return false;
        const i = jobs.indexOf(job);
        if (i >= 0) jobs.splice(i, 1);
        emit('change', job);
        return true;
      },

      clearFinished() {
        const keep = jobs.filter((j) => !isTerminal(j));
        const removed = jobs.length - keep.length;
        jobs.length = 0;
        jobs.push(...keep);
        if (removed) emit('change', null);
        return removed;
      },

      list() {
        return jobs.slice();
      },

      stats() {
        const s = { queued: 0, running: 0, done: 0, fail: 0, cancelled: 0, active: 0, total: jobs.length };
        for (const j of jobs) s[j.status] = (s[j.status] || 0) + 1;
        s.active = s.queued + s.running;
        return s;
      },

      pause() {
        if (paused) return false;
        paused = true;
        emit('change', null);
        return true;
      },

      resume() {
        if (!paused) return false;
        paused = false;
        emit('change', null);
        pump();
        return true;
      },

      isPaused: () => paused,

      setConcurrency(n) {
        concurrency = clampConc(n);
        emit('change', null);
        pump();
        return concurrency;
      },

      get concurrency() {
        return concurrency;
      },

      registerRunner(kind, fn) {
        if (typeof fn !== 'function') throw new Error('runner 必须是函数');
        runners.set(String(kind), fn);
      },

      /** 队列彻底静下来（含自动重试等待）后 resolve，测试和"关窗提示"都用得上 */
      settled() {
        if (!jobs.some((j) => j.status === 'running' || j.status === 'queued')) return Promise.resolve();
        return new Promise((res) => waiters.push(res));
      },

      on(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },

      byId,
    };

    return api;
  }

  return {
    createQueue,
    isRetryable,
    backoffMs,
    speedOf,
    avgSpeed,
    isTerminal,
    MAX_KEEP,
    MAX_AUTO_RETRY,
    SAMPLE_WINDOW,
  };
})();
