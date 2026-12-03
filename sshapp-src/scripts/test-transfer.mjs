// 传输队列内核测试（离线、零依赖）。
//
// transfer-core.js 只有状态机，不碰 DOM、不发请求，所以能在 vm 里用假 runner
// 把"并发上限 / 排队顺序 / 取消 / 自动重试 / 裁剪"这些真正容易出错的地方跑一遍。
// 浏览器里的真实传输与点按由 shot-transfers.mjs 负责。
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..');

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sandbox = {
  window: {},
  AbortController,
  console: { log: () => {}, error: () => {}, warn: () => {} },
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(SRC, 'frontend/transfer-core.js'), 'utf8'), sandbox, {
  filename: 'transfer-core.js',
});
const C = sandbox.window.TransferCore;

/* 退避用假定时器：立刻执行，但把"等多久"记下来，同时把注入的时钟往前拨。
 * 只立刻执行不拨时钟的话，队首任务永远"还没到重试时间"，pump 会反复给自己
 * 定闹钟——测试直接卡成死循环（踩过）。 */
function newQueue(opts = {}) {
  const clock = { t: 1_000_000 };
  const delays = opts.delays || [];
  const timers = {
    setTimeout(fn, ms) {
      delays.push(ms);
      clock.t += ms;
      return setImmediate(fn);
    },
    clearTimeout(h) {
      clearImmediate(h);
    },
  };
  const q = C.createQueue({ ...opts, now: () => clock.t, timers });
  q.clock = clock;
  return q;
}

async function main() {
  /* ── 1. 并发上限与入队顺序 ── */
  {
    let live = 0;
    let peak = 0;
    const order = [];
    const q = newQueue({ concurrency: 2 });
    q.registerRunner('up', async (job) => {
      live += 1;
      peak = Math.max(peak, live);
      order.push(job.name);
      await sleep(15);
      live -= 1;
    });

    for (let i = 1; i <= 5; i += 1) q.enqueue({ kind: 'up', name: `f${i}`, size: 100 });
    const st = q.stats();
    check('入队后立即按并发数启动，其余排队', st.running === 2 && st.queued === 3, `${st.running} 运行 / ${st.queued} 排队`);

    await q.settled();
    check('同时运行数不超过上限', peak === 2, String(peak));
    check('按入队顺序开始（不是随机也不是后进先出）', order.join(',') === 'f1,f2,f3,f4,f5', order.join(','));
    check('全部完成', q.stats().done === 5, JSON.stringify(q.stats()));
  }

  /* ── 2. 暂停只停排队，不中断在途 ── */
  {
    let started = 0;
    let finished = 0;
    const q = newQueue({ concurrency: 3 });
    q.registerRunner('up', async () => {
      started += 1;
      await sleep(10);
      finished += 1;
    });

    q.pause();
    q.enqueue({ kind: 'up', name: 'a' });
    q.enqueue({ kind: 'up', name: 'b' });
    await sleep(6);
    check('暂停时一个新任务都不启动', started === 0 && q.stats().queued === 2, `${started}/${q.stats().queued}`);

    q.resume();
    await q.settled();
    check('恢复后排队任务全部跑完', started === 2 && finished === 2 && q.stats().done === 2);
  }

  /* ── 3. 取消排队中的任务 ── */
  {
    const ran = [];
    const q = newQueue({ concurrency: 1 });
    q.registerRunner('up', async (job) => {
      ran.push(job.name);
      await sleep(20);
    });

    q.enqueue({ kind: 'up', name: 'a' });
    const b = q.enqueue({ kind: 'up', name: 'b' });
    const ok = q.cancel(b.id);
    check('取消排队任务立即进入终态', ok === true && q.byId(b.id).status === 'cancelled', q.byId(b.id).status);
    await q.settled();
    check('被取消的任务从未启动', ran.join(',') === 'a', ran.join(','));
    check('取消原因写在 note 上', q.byId(b.id).note === '已取消', q.byId(b.id).note);
    check('取消不计入失败', q.stats().fail === 0);
  }

  /* ── 4. 取消在途任务：AbortSignal 真的传下去了 ── */
  {
    let aborted = false;
    const q = newQueue({ concurrency: 1 });
    q.registerRunner('down', (job, ctx) => new Promise((resolve, reject) => {
      ctx.progress(10);
      ctx.signal.addEventListener('abort', () => {
        aborted = true;
        const e = new Error('已取消');
        e.name = 'AbortError';
        e.code = 'ABORTED';
        reject(e);
      });
    }));

    const a = q.enqueue({ kind: 'down', name: 'big.iso', size: 1000 });
    await sleep(5);
    check('取消在途任务返回 true', q.cancel(a.id) === true);
    check('在途取消先显示"取消中"，不假装已经停了', q.byId(a.id).note === '取消中…', q.byId(a.id).note);
    await q.settled();
    check('AbortSignal 传到了传输实现', aborted === true);
    check('状态是 cancelled 而不是 fail', q.byId(a.id).status === 'cancelled');
  }

  /* ── 5. 自动重试：次数、退避、最终成功 ── */
  {
    let calls = 0;
    const delays = [];
    const q = newQueue({ concurrency: 1, delays });
    q.registerRunner('up', async () => {
      calls += 1;
      if (calls < 3) {
        const e = new Error('连接超时');
        e.code = 'SFTP_TIMEOUT';
        throw e;
      }
    });

    const j = q.enqueue({ kind: 'up', name: 'flaky', size: 10 });
    await q.settled();
    check('可重试错误自动重试到成功', calls === 3 && j.status === 'done', `${calls} ${j.status}`);
    check('尝试次数如实记录', j.attempt === 3, String(j.attempt));
    check('退避按 800ms 翻倍（含 5ms 调度余量）', delays.length >= 2 && delays[0] >= 800 && delays[0] <= 810
      && delays[1] >= 1600 && delays[1] <= 1610, delays.join(','));
    check('成功后清掉上一次的错误信息', j.err === '', j.err);
  }

  /* ── 6. 不可重试的错误一次就停 ── */
  {
    let calls = 0;
    const q = newQueue();
    q.registerRunner('up', async () => {
      calls += 1;
      const e = new Error('文件已存在');
      e.code = 'SFTP_EXISTS';
      throw e;
    });
    const j = q.enqueue({ kind: 'up', name: 'dup' });
    await q.settled();
    check('409 不自动重试（再发一次也还是 409）', calls === 1 && j.status === 'fail', `${calls} ${j.status}`);
    check('失败原因保留给用户看', j.err === '文件已存在', j.err);
  }

  /* ── 7. 手动重试 ── */
  {
    let calls = 0;
    const q = newQueue();
    q.registerRunner('up', async () => {
      calls += 1;
      if (calls === 1) {
        const e = new Error('没有权限');
        e.code = 'SFTP_PERMISSION_DENIED';
        throw e;
      }
    });
    const j = q.enqueue({ kind: 'up', name: 'retry-me' });
    await q.settled();
    check('第一次失败', j.status === 'fail' && calls === 1);
    const ok = q.retry(j.id);
    await q.settled();
    check('手动重试把失败任务放回队列并跑完', ok === true && j.status === 'done' && calls === 2, `${j.status}/${calls}`);
    check('成功后重试计数归零', j.attempt === 1, String(j.attempt));
    check('已完成的任务不能再次重试', q.retry(j.id) === false);
  }

  /* ── 8. runner 主动放弃（覆盖确认被拒）算取消，不算失败 ── */
  {
    const q = newQueue();
    q.registerRunner('up', async () => {
      const e = new Error('已跳过（同名）');
      e.code = 'CANCELLED';
      throw e;
    });
    const j = q.enqueue({ kind: 'up', name: 'skip' });
    await q.settled();
    check('runner 放弃 → cancelled', j.status === 'cancelled', j.status);
    check('放弃原因写清楚', /已跳过/.test(j.note), j.note);
    check('放弃不计入失败数', q.stats().fail === 0);
  }

  /* ── 9. 速度 / 退避 / 判定：纯函数 ── */
  {
    const job = {
      samples: [{ t: 0, got: 0 }, { t: 1000, got: 1000 }, { t: 2000, got: 3000 }],
      got: 3000, startedAt: 0, endedAt: 3000, durMs: 3000,
    };
    check('瞬时速度按采样窗口首尾计算', Math.round(C.speedOf(job, 2000)) === 1500, String(C.speedOf(job, 2000)));
    check('样本不足时速度为 0（不猜）', C.speedOf({ samples: [{ t: 0, got: 5 }] }, 10) === 0);
    check('平均速度用总时长', Math.round(C.avgSpeed(job)) === 1000, String(C.avgSpeed(job)));
    check('退避 800 → 1600 → 3200，封顶 8s',
      [1, 2, 3, 9].map((n) => C.backoffMs(n)).join(',') === '800,1600,3200,8000',
      [1, 2, 3, 9].map((n) => C.backoffMs(n)).join(','));
    check('超时/断连可重试', C.isRetryable({ code: 'SFTP_TIMEOUT' }) && C.isRetryable({ message: 'Failed to fetch' }));
    check('权限/不存在/冲突不可重试',
      !C.isRetryable({ code: 'SFTP_PERMISSION_DENIED' }) && !C.isRetryable({ code: 'SFTP_EXISTS' })
      && !C.isRetryable({ code: 'SFTP_NOT_FOUND' }));
    check('取消不是"可重试的错误"', !C.isRetryable({ name: 'AbortError', code: 'ABORTED' }));
  }

  /* ── 10. 进度不越界 ── */
  {
    let release;
    const q = newQueue();
    q.registerRunner('down', (job, ctx) => new Promise((res) => {
      release = res;
      ctx.setTotal(100);
      ctx.progress(50);
      ctx.progress(999);
    }));
    const j = q.enqueue({ kind: 'down', name: 'a', size: 100 });
    check('进度被夹到总量以内', j.got === 100, String(j.got));
    release();
    await q.settled();
    check('完成时进度等于总量', j.got === 100 && j.status === 'done');
  }

  /* ── 11. 完成记录裁剪 ── */
  {
    const q = newQueue({ concurrency: 4 });
    q.registerRunner('up', async () => {});
    for (let i = 0; i < 60; i += 1) q.enqueue({ kind: 'up', name: `h${i}` });
    await q.settled();
    check('已结束记录最多保留 50 条', q.list().length === 50, String(q.list().length));
    check('留的是最近的（最早的被丢掉）', q.list()[q.list().length - 1].name === 'h59'
      && !q.list().some((x) => x.name === 'h0'));
  }

  /* ── 12. 移除与清空 ── */
  {
    const q = newQueue({ concurrency: 2 });
    q.registerRunner('up', async (job) => {
      if (job.name === 'bad') {
        const e = new Error('没有权限');
        e.code = 'SFTP_PERMISSION_DENIED';
        throw e;
      }
    });
    q.enqueue({ kind: 'up', name: 'ok' });
    const bad = q.enqueue({ kind: 'up', name: 'bad' });
    await q.settled();
    check('清理前有 1 成功 1 失败', q.stats().done === 1 && q.stats().fail === 1);
    check('移除单条终态任务', q.remove(bad.id) === true && q.list().length === 1);
    check('清空已结束返回清除条数', q.clearFinished() === 1 && q.list().length === 0);

    // 未结束的任务不许移除：否则队列会留下一个"跑了但没记录"的幽灵
    let release;
    q.registerRunner('slow', () => new Promise((res) => { release = res; }));
    const live = q.enqueue({ kind: 'slow', name: 'live' });
    check('未结束的任务不能直接移除', q.remove(live.id) === false && q.list().length === 1);
    release();
    await q.settled();
  }

  /* ── 13. 并发数调整 ── */
  {
    let live = 0;
    let peak = 0;
    const q = newQueue({ concurrency: 3 });
    q.registerRunner('up', async () => {
      live += 1;
      peak = Math.max(peak, live);
      await sleep(10);
      live -= 1;
    });
    check('并发数夹在 1..4', q.setConcurrency(9) === 4 && q.setConcurrency(0) === 1);
    q.setConcurrency(1);
    for (let i = 0; i < 3; i += 1) q.enqueue({ kind: 'up', name: `c${i}` });
    await q.settled();
    check('并发数降到 1 后串行执行', peak === 1, String(peak));
  }

  /* ── 14. 事件 ── */
  {
    const q = newQueue();
    const seen = [];
    const ticks = [];
    q.on((ev) => {
      if (ev.type === 'finish') seen.push(`${ev.job.name}:${ev.job.status}`);
      if (ev.type === 'tick') ticks.push(ev.job.got);
    });
    q.registerRunner('up', async (job, ctx) => {
      ctx.progress(job.size / 2);
      if (job.name === 'bad') {
        const e = new Error('没有权限');
        e.code = 'SFTP_PERMISSION_DENIED';
        throw e;
      }
      ctx.progress(job.size);
    });
    q.enqueue({ kind: 'up', name: 'ok', size: 10 });
    q.enqueue({ kind: 'up', name: 'bad', size: 10 });
    await q.settled();
    check('每个任务只发一次 finish', seen.length === 2 && seen.includes('ok:done') && seen.includes('bad:fail'), seen.join('|'));
    check('进度事件按次上报', ticks.join(',') === '5,10,5', ticks.join(','));
  }

  /* ── 15. 监听器抛异常不能把队列带崩 ── */
  {
    const q = newQueue();
    q.on(() => {
      throw new Error('渲染层炸了');
    });
    q.registerRunner('up', async () => {});
    const j = q.enqueue({ kind: 'up', name: 'x' });
    await q.settled();
    check('监听器异常不影响任务状态', j.status === 'done');
  }

  /* ── 16. 未知类型 ── */
  {
    const q = newQueue();
    const j = q.enqueue({ kind: 'fax', name: 'x' });
    await q.settled();
    check('没有实现的类型直接失败并说明原因', j.status === 'fail' && /没有 fax/.test(j.err), j.err);
  }

  const bad = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - bad.length}/${results.length} 通过`);
  if (bad.length) {
    console.log(bad.map((r) => `  ✗ ${r.name}`).join('\n'));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('测试异常：', e);
  process.exitCode = 1;
});
