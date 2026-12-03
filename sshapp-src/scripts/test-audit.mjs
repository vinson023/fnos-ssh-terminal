// 审计日志内核测试（离线、零依赖）。
//
// auditlog.js 里唯一容易出错的是「从文件尾部按块往回读」：块边界会切开行，
// 也可能切开多字节字符。测试用「比一个块大得多的文件」把这两种情况都撞一遍，
// 再验游标分页不重不漏、时间/类型/关键字过滤、CSV 注入防护。
//
// 接口层与页面分别由 test-audit-api.mjs / shot-audit.mjs 负责。
'use strict';

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  appendAudit, appendDenied, buildFilter, csvHeader, csvLine, iterateAudit,
  matchRecord, queryAudit,
} from '../backend/lib/auditlog.js';

const DIR = path.join(os.tmpdir(), `sshapp-audit-${Date.now()}`);
const FILE = path.join(DIR, 'audit.log');

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`);
}

async function main() {
  await fs.rm(DIR, { recursive: true, force: true });
  await fs.mkdir(DIR, { recursive: true });

  /* ── 1. 追加 ── */
  {
    const rec = await appendAudit(FILE, 'alice', { event: 'session_open', host: '10.0.0.1', port: 22 });
    check('追加返回带 ts 与 uid 的完整记录', !!rec.ts && rec.uid === 'alice' && rec.event === 'session_open');
    const st = await fs.stat(FILE);
    if (process.platform === 'win32') {
      check('日志文件已创建', st.isFile() && st.size > 0);
    } else {
      check('文件权限 0600（同机其他用户读不到）', (st.mode & 0o777) === 0o600, (st.mode & 0o777).toString(8));
    }
    const dirSt = await fs.stat(DIR);
    void dirSt;
  }
  {
    // 客户端塞进来的 ts/uid 不能覆盖服务端填的
    const rec = await appendAudit(FILE, 'alice', { ts: '1999-01-01T00:00:00.000Z', uid: 'bob', event: 'x' });
    check('服务端字段不被入参覆盖', rec.uid === 'alice' && rec.ts !== '1999-01-01T00:00:00.000Z');
  }

  /* ── 2. 反向分页：跨多个 64KB 块 ── */
  {
    // 每条约 200 字节，2000 条 ≈ 400KB，必跨多个块；路径里带中文，
    // 用来验证"块边界切开多字节字符"时不会出现替换符
    const N = 2000;
    for (let i = 0; i < N; i += 1) {
      await appendAudit(FILE, 'alice', {
        event: i % 5 === 0 ? 'sftp_upload' : 'session_open',
        path: `/home/用户/目录-${i}/文件-${i}.txt`,
        i,
      });
    }
    const got = [];
    let before = null;
    let pages = 0;
    for (;;) {
      const r = await queryAudit(FILE, { limit: 97, before });
      pages += 1;
      got.push(...r.entries.filter((e) => typeof e.i === 'number'));
      if (!r.hasMore || !r.entries.length || pages > 200) break;
      before = r.next;
    }
    const nums = got.map((e) => e.i);
    check('分页把 2000 条全读到了', nums.length === N, `${nums.length}/${N}`);
    check('无重复（游标不重叠）', new Set(nums).size === nums.length);
    const expect = [...nums].sort((a, b) => b - a);
    check('顺序严格新 → 旧', JSON.stringify(nums) === JSON.stringify(expect));
    check('跨块的中文路径没有损坏', got.every((e) => /^\/home\/用户\/目录-\d+\/文件-\d+\.txt$/.test(e.path)));
    check('没有解析失败的坏行', got.every((e) => e.event !== undefined));
  }

  /* ── 3. 游标在追加后仍然有效 ── */
  {
    const first = await queryAudit(FILE, { limit: 3 });
    const oldest = first.entries[first.entries.length - 1].i;
    // 模拟"用户正在翻页，同时有新记录写进来"
    await appendAudit(FILE, 'alice', { event: 'session_open', i: 9999, path: '/新/记录' });
    const second = await queryAudit(FILE, { limit: 3, before: first.next });
    check('新记录写入后，续页仍从上次的位置继续', second.entries[0].i === oldest - 1, `期望 ${oldest - 1}，实际 ${second.entries[0]?.i}`);
    check('新记录出现在第一页的最前面', (await queryAudit(FILE, { limit: 1 })).entries[0].i === 9999);
  }

  /* ── 4. 过滤 ── */
  {
    const typeOnly = await queryAudit(FILE, { type: 'sftp', limit: 500 });
    check('type=sftp 只命中 sftp_*', typeOnly.entries.length > 0 && typeOnly.entries.every((e) => e.event.startsWith('sftp')));
    const multi = await queryAudit(FILE, { type: 'sftp,hostkey', limit: 500 });
    check('type 支持逗号分隔多前缀', multi.entries.every((e) => e.event.startsWith('sftp') || e.event.startsWith('hostkey')));

    const kw = await queryAudit(FILE, { q: '目录-12/', limit: 50 });
    check('关键字命中 JSON 任意字段', kw.entries.length > 0 && kw.entries.every((e) => JSON.stringify(e).includes('目录-12/')));

    const mid = new Date(Date.now() - 60_000).toISOString();
    const recent = await queryAudit(FILE, { from: mid, limit: 500 });
    check('from 过滤掉更早的记录', recent.entries.every((e) => Date.parse(e.ts) >= Date.parse(mid)));

    const future = await queryAudit(FILE, { from: new Date(Date.now() + 86400000).toISOString(), limit: 10 });
    check('未来时间查不到东西', future.entries.length === 0 && future.hasMore === false);

    const f = buildFilter({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' });
    check('buildFilter 解析 ISO 时间', f.from === Date.parse('2026-01-01T00:00:00Z') && f.to === Date.parse('2026-01-02T00:00:00Z'));
    check('matchRecord 对坏 ts 直接不匹配', matchRecord({ ts: '不是时间', event: 'x' }, buildFilter({ from: '2026-01-01' })) === false);
  }

  /* ── 5. 坏行与文件不存在 ── */
  {
    await fs.appendFile(FILE, '这不是 JSON\n');
    await fs.appendFile(FILE, '{"ts":"' + new Date().toISOString() + '","uid":"alice","event":"session_open","i":-1}\n');
    const r = await queryAudit(FILE, { limit: 5 });
    check('坏行被跳过并计数', r.bad === 1, `bad=${r.bad}`);
    check('坏行之后的记录照常返回', r.entries[0].i === -1);
  }
  {
    const r = await queryAudit(path.join(DIR, '不存在.log'), { limit: 5 });
    check('文件不存在时返回空页而不是抛错', r.entries.length === 0 && r.hasMore === false && r.size === 0);
  }

  /* ── 6. 上限与截断 ── */
  {
    const r = await queryAudit(FILE, { limit: 99999 });
    check('limit 被夹到 500 以内', r.entries.length <= 500);
    const tiny = await queryAudit(FILE, { limit: 300, maxScanBytes: 64 * 1024 });
    check('扫描上限生效时标记 hasMore', tiny.scanned <= 64 * 1024 + 64 * 1024 && tiny.hasMore === true, `scanned=${tiny.scanned}`);
  }

  /* ── 7. CSV 导出 ── */
  {
    check('CSV 带 BOM（Excel 打开不乱码）', csvHeader().startsWith('\uFEFF'));
    const line = csvLine({
      ts: '2026-12-03T00:00:00.000Z', uid: 'alice', event: 'sftp_rename',
      from: '/a/带,逗号.txt', to: '/b/带"引号".txt', durationMs: 65000, exitCode: 1,
    });
    check('含逗号的字段被引号包住', line.includes('"/a/带,逗号.txt"'));
    check('引号被转义成两个', line.includes('""引号""'));
    check('列数与表头一致', line.trimEnd().split(',').length >= 10, line.slice(0, 80));
    // 远端文件名往往由别人决定：=cmd 这种必须以文本落地，不能被 Excel 当公式
    const inject = csvLine({ ts: '2026-12-03T00:00:00.000Z', uid: 'u', event: 'sftp_upload', path: '=HYPERLINK("http://x")' });
    check('CSV 注入被前缀单引号挡住', inject.includes("'=HYPERLINK") && !inject.includes(',=HYPERLINK'));
  }
  {
    const out = [];
    for await (const rec of iterateAudit(FILE, { type: 'sftp' })) out.push(rec);
    check('导出遍历按旧 → 新', out.length > 0 && out[0].i < out[out.length - 1].i);
    const all = [];
    for await (const rec of iterateAudit(FILE, {})) all.push(rec);
    check('全量遍历条数与文件行数吻合', all.length === (await fs.readFile(FILE, 'utf8')).trim().split('\n').length - 1);
  }

  /* ── 8. denied.log ── */
  {
    const df = path.join(DIR, 'denied.log');
    const rec = await appendDenied(df, { event: 'identity_denied', reason: 'no_identity', ip: '127.0.0.1' });
    check('拒绝事件可以没有 uid', rec.uid === '' && rec.reason === 'no_identity');
    const r = await queryAudit(df, { limit: 10 });
    check('denied.log 用同一套读取逻辑', r.entries.length === 1 && r.entries[0].event === 'identity_denied');
  }

  await fs.rm(DIR, { recursive: true, force: true });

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
