/* 审计查询页（M3-05）。
 *
 * 回答的是运维最常被问的那几个问题：谁、什么时候、连了哪台机器、待了多久、
 * 有没有异常退出；以及"我上周是不是在这台机器上删过东西"。
 *
 * 只读。后端按请求身份读 users/<uid>/audit.log，页面拿不到别人的记录——
 * 所以这里没有任何权限开关，也不需要。
 *
 * 分页用反向游标：日志只往尾部追加，用页码会漂，用字节偏移不会。
 * 「加载更早」把游标往回推一页，不重排已经渲染的行（避免正在看的那行跳走）。
 */
'use strict';

window.AuditPanel = (() => {
  const el = (id) => document.getElementById(id);
  const PAGE = 100;

  let visible = false;
  let loaded = false;
  let loading = false;
  let entries = [];
  let next = null;
  let hasMore = false;
  let lastLoadAt = 0;
  let lastDay = '';
  let errorText = '';
  let querySeq = 0;
  let debounceTimer = 0;

  /* ── 事件 → 人能读的字 ─────────────────────
   * 审计里记的是事件码，页面上直接显示 sftp_rename 等于把实现细节甩给用户。
   * 未知事件码原样显示，不做兜底猜测——宁可难看，也不能显示错的解释。
   */
  const EVENTS = {
    session_open: ['打开会话', 'session'],
    session_close: ['结束会话', 'session'],
    host_created: ['新建连接', 'config'],
    host_updated: ['修改连接', 'config'],
    host_deleted: ['删除连接', 'config'],
    sftp_mkdir: ['新建目录', 'file'],
    sftp_rename: ['重命名', 'file'],
    sftp_remove: ['删除', 'file'],
    sftp_chmod: ['修改权限', 'file'],
    sftp_edit_save: ['保存文件', 'file'],
    sftp_edit_create: ['新建文件', 'file'],
    sftp_download: ['下载', 'file'],
    sftp_upload: ['上传', 'file'],
    tunnel_start: ['启动隧道', 'tunnel'],
    tunnel_stop: ['停止隧道', 'tunnel'],
    tunnel_restart: ['重启隧道', 'tunnel'],
    tunnel_remove: ['移除隧道', 'tunnel'],
    hostkey_unknown: ['未知主机密钥', 'sec'],
    hostkey_changed: ['主机密钥变更', 'sec'],
    hostkey_trusted: ['信任主机密钥', 'sec'],
    access_denied: ['越权尝试', 'sec'],
    identity_denied: ['身份被拒', 'sec'],
    session_input: ['向会话发送命令', 'session'],
    shell_complete: ['补全请求', 'session'],
    quickcommands_saved: ['保存快捷命令', 'config'],
    audit_export: ['导出审计', 'other'],
  };

  const FIELD_LABEL = {
    sessionId: '会话', hostId: '主机 ID', host: '主机', port: '端口', ip: '来源 IP',
    from: '来源', to: '目标', auth: '认证方式', via: '接入方式', size: '大小',
    mode: '权限', overwrite: '覆盖', recursive: '递归', removed: '删除数量',
    bytes: '字节数', source: '来源', commands: '命令数', groups: '分组数', where: '入口', owner: '属主',
    created: '新建', term: '终端类型', encoding: '编码', hostKey: '主机指纹',
    fingerprint: '指纹', previous: '原指纹', owner: '属主', where: '入口',
    rows: '导出行数', truncated: '被截断', id: '隧道 ID', origin: '来源',
    signal: '信号', tunnel: '隧道', reason: '原因', raw: '原始标识',
    filter: '筛选条件', event: '事件',
    kind: '补全类型', items: '候选数', dir: '目录', repeat: '合并次数',
    envFiles: '环境配置数', envAliases: '别名数',
  };

  function meta(ev) {
    return EVENTS[ev] || [String(ev || '未知事件'), 'other'];
  }

  /* ── 格式化 ─────────────────────────────── */

  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function d(ts) {
    const t = Date.parse(ts);
    return Number.isFinite(t) ? new Date(t) : null;
  }

  function fmtClock(ts) {
    const x = d(ts);
    return x ? `${pad(x.getHours())}:${pad(x.getMinutes())}:${pad(x.getSeconds())}` : '—';
  }

  function dayKey(ts) {
    const x = d(ts);
    if (!x) return '';
    return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
  }

  function dayText(ts) {
    const x = d(ts);
    if (!x) return '';
    const now = new Date();
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const k = dayKey(ts);
    if (k === today) return '今天';
    const y = new Date(now.getTime() - 86400000);
    if (k === `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`) return '昨天';
    return `${x.getFullYear() === now.getFullYear() ? '' : `${x.getFullYear()} 年 `}${x.getMonth() + 1} 月 ${x.getDate()} 日`;
  }

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return `${v} B`;
    if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
    if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
    return `${(v / 1024 ** 3).toFixed(2)} GB`;
  }

  function fmtDur(ms) {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (s < 60) return `${s} 秒`;
    if (s < 3600) return `${Math.floor(s / 60)} 分${s % 60 ? ` ${s % 60} 秒` : ''}`;
    if (s < 86400) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
    return `${Math.floor(s / 86400)} 天 ${Math.floor((s % 86400) / 3600)} 小时`;
  }

  function target(rec) {
    if (rec.path) return rec.path;
    if (rec.tunnel) return rec.tunnel;
    if (rec.from !== undefined && rec.to !== undefined && !rec.ip) return `${rec.from} → ${rec.to}`;
    if (rec.host) return `${rec.host}${rec.port ? `:${rec.port}` : ''}`;
    if (rec.from) return rec.from;
    return '';
  }

  function result(rec) {
    switch (rec.event) {
      case 'session_open':
        return '已连接';
      case 'session_close':
        return fmtDur(rec.durationMs);
      case 'sftp_upload':
      case 'sftp_download':
        return fmtBytes(rec.size);
      case 'sftp_remove':
        return rec.removed ? `已删 ${rec.removed} 项` : '';
      case 'hostkey_unknown':
      case 'hostkey_changed':
        return '待确认';
      case 'access_denied':
        return '已拒绝';
      case 'audit_export':
        return `${rec.rows ?? 0} 行`;
      default:
        return rec.ok === false ? '失败' : '';
    }
  }

  /** 退出码单独做一个 chip：它是"这次为什么结束"的关键，不该混在时长里 */
  function exitChip(rec) {
    if (rec.event !== 'session_close') return null;
    const code = rec.exitCode;
    if (code === 0 || code === null || code === undefined) return null;
    const s = document.createElement('i');
    s.className = 'au-exit';
    s.textContent = `退出 ${code}`;
    s.title = rec.signal ? `被信号 ${rec.signal} 终止` : `退出码 ${code}`;
    return s;
  }

  function fmtValue(k, v) {
    if (v === true) return '是';
    if (v === false) return '否';
    if (v === null || v === undefined || v === '') return '—';
    if (k === 'durationMs') return fmtDur(v);
    if (k === 'size' || k === 'removed') return k === 'size' ? fmtBytes(v) : String(v);
    if (k === 'mode' && typeof v === 'number') return `0${v.toString(8)}`;
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }

  /* ── 请求 ───────────────────────────────── */

  function apiUrl(path) {
    const base = typeof BASE === 'string' ? BASE : '/';
    return `${base}api/audit${path}`;
  }

  function currentQuery(withCursor) {
    const p = new URLSearchParams();
    const from = rangeFrom();
    if (from) p.set('from', from);
    const type = el('au-type')?.value || '';
    if (type) p.set('type', type);
    const q = (el('au-q')?.value || '').trim();
    if (q) p.set('q', q);
    p.set('limit', String(PAGE));
    if (withCursor && next !== null) p.set('before', String(next));
    return p;
  }

  function rangeFrom() {
    const r = el('au-range')?.value || 'today';
    if (r === 'all') return '';
    const d0 = new Date();
    d0.setHours(0, 0, 0, 0);
    if (r === '7d') d0.setDate(d0.getDate() - 6);
    if (r === '30d') d0.setDate(d0.getDate() - 29);
    return d0.toISOString();
  }

  async function load(reset) {
    // 「加载更早」连点要去重；条件变了（改筛选/搜索）必须放行——否则打字快的
    // 用户会看到前一次条件的结果，还以为筛选没生效
    if (!reset && (loading || !hasMore)) return;
    const seq = ++querySeq;
    loading = true;
    if (reset) {
      entries = [];
      next = null;
      hasMore = false;
      lastDay = '';
      errorText = '';
      const list = el('au-list');
      if (list) list.replaceChildren();
    }
    setStat('查询中…');
    try {
      const r = await fetch(apiUrl(`?${currentQuery(!reset).toString()}`), { headers: { Accept: 'application/json' } });
      const j = await r.json().catch(() => ({}));
      if (seq !== querySeq) return; // 条件又变了，这一拍作废
      if (!r.ok) throw new Error(j.message || `HTTP ${r.status}`);
      append(j.entries || []);
      next = j.next ?? null;
      hasMore = j.hasMore === true;
      loaded = true;
      lastLoadAt = Date.now();
      errorText = j.bad ? `${j.bad} 行记录损坏，已跳过` : '';
    } catch (e) {
      if (seq !== querySeq) return;
      errorText = e.message || '查询失败';
    } finally {
      // 只有最后一次请求能收尾：被条件变更顶掉的那次不能把 loading 清掉，
      // 否则新请求还在飞，按钮就已经可以再点了
      if (seq === querySeq) {
        loading = false;
        paint();
      }
    }
  }

  /* ── 渲染 ───────────────────────────────── */

  function append(list) {
    const host = el('au-list');
    if (!host) return;
    for (const rec of list) {
      const k = dayKey(rec.ts);
      if (k && k !== lastDay) {
        lastDay = k;
        const sep = document.createElement('div');
        sep.className = 'au-day';
        sep.textContent = dayText(rec.ts);
        host.appendChild(sep);
      }
      host.appendChild(makeRow(rec));
      entries.push(rec);
    }
  }

  function makeRow(rec) {
    const [label, cat] = meta(rec.event);
    const root = document.createElement('div');
    root.className = `au-row is-${cat}`;
    root.dataset.ev = rec.event || '';

    const time = document.createElement('span');
    time.className = 'au-time mono';
    time.textContent = fmtClock(rec.ts);
    time.title = String(rec.ts || '');

    const ev = document.createElement('span');
    ev.className = 'au-ev';
    const dot = document.createElement('i');
    dot.className = `au-dot is-${cat}`;
    const evText = document.createElement('span');
    evText.textContent = label;
    ev.append(dot, evText);

    const tgt = document.createElement('span');
    tgt.className = 'au-target mono';
    const t = target(rec);
    tgt.textContent = t || '—';
    tgt.title = t || '';

    const res = document.createElement('span');
    res.className = 'au-res';
    res.textContent = result(rec);
    const chip = exitChip(rec);
    if (chip) res.appendChild(chip);

    const detail = document.createElement('div');
    detail.className = 'au-detail';
    detail.hidden = true;

    root.append(time, ev, tgt, res, detail);
    root.addEventListener('click', () => {
      if (detail.hidden && !detail.childElementCount) fillDetail(detail, rec);
      detail.hidden = !detail.hidden;
      root.classList.toggle('is-open', !detail.hidden);
    });
    return root;
  }

  /** 详情懒填充：一百行全渲染成 key/value 会让首次打开明显卡一下 */
  function fillDetail(host, rec) {
    const skip = new Set(['ts', 'event', 'host', 'port', 'path', 'tunnel', 'ip', 'durationMs', 'exitCode']);
    const rows = [];
    if (rec.uid) rows.push(['用户', rec.uid]);
    if (rec.ip) rows.push(['来源 IP', rec.ip]);
    if (rec.exitCode !== undefined && rec.exitCode !== null) rows.push(['退出码', String(rec.exitCode)]);
    if (rec.durationMs) rows.push(['时长', fmtDur(rec.durationMs)]);
    for (const [k, v] of Object.entries(rec)) {
      if (skip.has(k) || k === 'uid') continue;
      rows.push([FIELD_LABEL[k] || k, fmtValue(k, v)]);
    }
    if (!rows.length) {
      const p = document.createElement('div');
      p.className = 'au-kv';
      p.textContent = '没有更多字段';
      host.appendChild(p);
      return;
    }
    for (const [k, v] of rows) {
      const line = document.createElement('div');
      line.className = 'au-kv';
      const key = document.createElement('b');
      key.textContent = k;
      const val = document.createElement('span');
      val.textContent = v;
      val.title = v;
      line.append(key, val);
      host.appendChild(line);
    }
  }

  function paint() {
    const empty = el('au-empty');
    if (empty) {
      const none = !loading && entries.length === 0;
      empty.hidden = !none;
      if (none) {
        empty.textContent = errorText
          ? `查询失败：${errorText}`
          : '这段时间没有审计记录。打开一个会话、传一个文件、改一次隧道，这里就会记下来。';
      }
    }
    const more = el('au-more');
    if (more) {
      more.hidden = !hasMore || entries.length === 0;
      more.disabled = loading;
      more.textContent = loading ? '加载中…' : '加载更早的记录';
    }
    if (!loading) {
      const parts = [`已加载 ${entries.length} 条`];
      if (hasMore) parts.push('更早的还有');
      else if (entries.length) parts.push('已到最旧');
      if (errorText) parts.push(errorText);
      setStat(parts.join(' · '));
    }
  }

  function setStat(text) {
    const s = el('au-stat');
    if (!s) return;
    s.textContent = text;
    s.classList.toggle('is-err', !!errorText);
  }

  /* ── 导出 ───────────────────────────────── */

  function exportCsv() {
    const q = currentQuery(false);
    const url = apiUrl(`/export?${q.toString()}`);
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setStat('正在导出…');
    window.setTimeout(() => paint(), 1500);
  }

  /* ── 生命周期 ───────────────────────────── */

  function setVisible(on) {
    visible = !!on;
    if (!visible) return;
    // 每次切过来都重查会把用户正在看的位置冲掉；只有没加载过、或数据已经
    // 放了很久（>60s）才自动刷新，其余交给「刷新」按钮
    if (!loaded || Date.now() - lastLoadAt > 60000) load(true);
    else paint();
  }

  function bind() {
    el('au-type').onchange = () => load(true);
    el('au-range').onchange = () => load(true);
    el('au-refresh').onclick = () => load(true);
    el('au-export').onclick = exportCsv;
    el('au-more').onclick = () => load(false);
    // 搜索要防抖：每敲一个字就查一次，打字快的人会打出十几个请求
    el('au-q').addEventListener('input', () => {
      if (debounceTimer) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = 0;
        load(true);
      }, 300);
    });
    // Esc 清空搜索框——日志页里最常见的动作就是「搜一下再清掉」
    el('au-q').addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !el('au-q').value) return;
      e.stopPropagation();
      el('au-q').value = '';
      load(true);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  return { setVisible, refresh: () => load(true), loadMore: () => load(false), get loaded() { return loaded; } };
})();
