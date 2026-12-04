/**
 * M3-03 快捷命令面板。
 *
 * 数据在服务端（users/<uid>/quickcommands.json），不是 localStorage：
 * 一个人可能在办公室和家里各开一个浏览器，"我存的命令"应该是同一份。
 *
 * 排序靠拖拽，落地时把 order 重排成 0..n-1 再整体 PUT——局部 patch 看着省事，
 * 但两次并发拖动很容易把顺序搅乱，整体覆盖反而没有歧义。
 */
(function () {
  const el = (id) => document.getElementById(id);
  const list = el('qc-list');
  const empty = el('qc-empty');
  if (!list) return;

  const BASE = location.pathname.startsWith('/app/sshapp') ? '/app/sshapp/' : '/';

  let db = { version: 1, groups: [], commands: [] };
  let sessionId = null;
  let host = null;
  let editingId = null;
  let dirty = false;
  let saving = null;
  let dragId = null;
  let dragged = false;

  /* ── 数据 ─────────────────────────────────── */

  async function api(method, path, body) {
    const r = await fetch(BASE + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) {
      let msg = `请求失败（${r.status}）`;
      try { msg = (await r.json()).message || msg; } catch { /* 非 JSON */ }
      throw new Error(msg);
    }
    return r.status === 204 ? null : r.json();
  }

  async function load() {
    try {
      const j = await api('GET', 'api/quickcommands');
      db = { version: 1, groups: j.groups || [], commands: j.commands || [] };
      dirty = false;
      render();
      updateBadge();
    } catch (e) {
      list.innerHTML = '';
      empty.hidden = false;
      empty.textContent = `加载快捷命令失败：${e.message}`;
    }
  }

  function scheduleSave() {
    // 拖完 / 改完立刻存：没有"保存"按钮，用户不会记得点
    dirty = true;
    if (saving) return saving;
    saving = (async () => {
      try {
        await new Promise((r) => setTimeout(r, 120));
        const payload = {
          version: 1,
          // 组的顺序就是数组顺序；但**命令的 order 必须原样保留**——
          // 拖拽只改同组内的 order，用数组下标重排会把它覆盖掉，
          // 结果就是「界面上换了位置，一刷新又回去了」。
          groups: db.groups.map((g, i) => ({ ...g, order: i })),
          commands: db.commands.map((c) => ({ ...c })),
        };
        const saved = await api('PUT', 'api/quickcommands', payload);
        db = { version: 1, groups: saved.groups || [], commands: saved.commands || [] };
        dirty = false;
      } catch (e) {
        window.SshBridge?.note(`[命令] 保存失败：${e.message}`, 33);
      } finally {
        saving = null;
      }
      return !dirty;
    })();
    return saving;
  }

  /* ── 排序与分组 ───────────────────────────── */

  function groupsInOrder() {
    const gs = [...db.groups].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    return gs;
  }

  function commandsOf(groupId) {
    return db.commands
      .filter((c) => (c.groupId || null) === (groupId || null))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  function hostMatched(c) {
    if (!c.hostIds || c.hostIds.length === 0) return true;   // 不限定 = 所有主机
    return !!(host?.id && c.hostIds.includes(host.id));
  }

  function visible(c) {
    if (el('qc-host-filter')?.value !== 'host') return true;
    return hostMatched(c);
  }

  /* ── 渲染 ─────────────────────────────────── */

  function render() {
    const scroll = list.parentElement;
    const keep = scroll ? scroll.scrollTop : 0;
    list.innerHTML = '';

    const gs = groupsInOrder();
    // 没有分组的命令也要有归属感：显式给一个"未分组"标题
    const buckets = gs.map((g) => ({ id: g.id, name: g.name, group: g }));
    if (db.commands.some((c) => !c.groupId || !db.groups.some((g) => g.id === c.groupId))) {
      buckets.push({ id: '', name: '未分组', group: null });
    }

    let shown = 0;
    for (const b of buckets) {
      const cmds = commandsOf(b.id).filter(visible);
      if (!cmds.length) continue;
      shown += cmds.length;

      const head = document.createElement('div');
      head.className = 'qc-group' + (b.group ? '' : ' is-plain');
      head.dataset.group = b.id;
      if (b.group) {
        head.draggable = true;
        head.innerHTML = '<span class="qc-grip" title="拖动可调整分组顺序">⋮⋮</span><span class="qc-group-name"></span><span class="qc-group-count"></span>';
        head.querySelector('.qc-group-name').textContent = b.name;
        head.querySelector('.qc-group-count').textContent = String(cmds.length);
      } else {
        head.innerHTML = '<span class="qc-group-name"></span>';
        head.querySelector('.qc-group-name').textContent = b.name;
      }
      list.appendChild(head);

      for (const c of cmds) {
        const row = document.createElement('div');
        row.className = 'qc-row';
        row.dataset.id = c.id;
        row.draggable = true;
        row.innerHTML = `
          <span class="qc-grip" title="拖动排序；拖到别的分组会移动过去">⋮⋮</span>
          <span class="qc-main">
            <span class="qc-label"></span>
            <code class="qc-cmd"></code>
          </span>
          <span class="qc-tags"></span>
          <button type="button" class="icon-btn qc-edit" title="编辑">✎</button>`;
        row.querySelector('.qc-label').textContent = c.label;
        row.querySelector('.qc-cmd').textContent = c.command.replace(/\n/g, ' ⏎ ');
        if (c.note) row.title = c.note;

        const tags = row.querySelector('.qc-tags');
        if (c.hostIds?.length) {
          const t = document.createElement('span');
          t.className = 'qc-tag';
          t.textContent = hostMatched(c) ? '本机' : `${c.hostIds.length} 台主机`;
          tags.appendChild(t);
        }
        if (/\$\{[^}]+\}/.test(c.command)) {
          const t = document.createElement('span');
          t.className = 'qc-tag is-param';
          t.textContent = '带参数';
          tags.appendChild(t);
        }
        if (c.note) {
          const t = document.createElement('span');
          t.className = 'qc-tag is-note';
          t.textContent = c.note;
          tags.appendChild(t);
        }

        row.addEventListener('click', (e) => {
          if (dragged) { dragged = false; return; }
          if (e.target.closest('.qc-edit')) return;
          void run(c);
        });
        row.querySelector('.qc-edit').addEventListener('click', (e) => {
          e.stopPropagation();
          openEditor(c);
        });
        list.appendChild(row);
      }
    }

    if (!shown) {
      empty.hidden = false;
      empty.textContent = db.commands.length === 0
        ? '还没有快捷命令。点右上「＋ 新建」把常敲的命令存下来，以后一次点击就能发。'
        : '当前过滤条件下没有命令。把上方筛选切回「全部命令」看看。';
    } else {
      empty.hidden = true;
    }
    if (scroll) scroll.scrollTop = keep;
    el('qc-stat').textContent = `${db.commands.length} 条命令 · ${db.groups.length} 个分组`
      + (host ? ` · 当前主机 ${host.name || host.host}` : '');
    updateBadge();
  }

  function updateBadge() {
    const badge = el('qc-badge');
    if (!badge) return;
    const n = db.commands.filter((c) => hostMatched(c)).length;
    badge.hidden = n === 0;
    badge.textContent = String(n);
  }

  /* ── 发送 ─────────────────────────────────── */

  function askParams(names, cmdLabel) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'modal';
      const card = document.createElement('div');
      card.className = 'modal-card small';
      const h = document.createElement('h2');
      h.textContent = `${cmdLabel || '命令'} · 填参数`;
      card.appendChild(h);

      const inputs = new Map();
      for (const name of names) {
        const row = document.createElement('div');
        row.className = 'form-row';
        const lb = document.createElement('label');
        lb.className = 'row-label';
        lb.textContent = name;
        const inp = document.createElement('input');
        inp.placeholder = `\${${name}}`;
        inp.autocomplete = 'off';
        row.append(lb, inp);
        card.appendChild(row);
        inputs.set(name, inp);
      }

      const hint = document.createElement('p');
      hint.className = 'hint';
      hint.textContent = '空值会原样保留占位符，方便先看一眼再改。';
      card.appendChild(hint);

      const btns = document.createElement('div');
      btns.className = 'editor-buttons';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'ghost';
      cancel.textContent = '取消';
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'primary';
      ok.textContent = '发送';
      btns.append(cancel, ok);
      card.appendChild(btns);
      wrap.appendChild(card);
      document.body.appendChild(wrap);

      const done = (v) => {
        wrap.remove();
        document.removeEventListener('keydown', onKey, true);
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.stopPropagation(); done(null); }
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ok.click(); }
      };
      document.addEventListener('keydown', onKey, true);
      cancel.onclick = () => done(null);
      ok.onclick = () => {
        const out = {};
        for (const [k, inp] of inputs) out[k] = inp.value;
        done(out);
      };
      wrap.onclick = (e) => { if (e.target === wrap) done(null); };
      inputs.values().next().value?.focus();
    });
  }

  async function run(c) {
    const names = [...new Set([...c.command.matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1]))];
    let text = c.command;
    if (names.length) {
      const vals = await askParams(names, c.label);
      if (!vals) return;
      for (const n of names) {
        const v = vals[n];
        if (v !== '' && v !== undefined) text = text.split(`\${${n}}`).join(v);
      }
    }
    const target = el('qc-target')?.value || sessionId;
    if (!target) {
      window.SshBridge?.note('[命令] 没有可发送的会话，先连接一台主机', 33);
      return;
    }
    const ok = await window.SshBridge?.input(`${text}\r`, target);
    if (!ok) {
      window.SshBridge?.note('[命令] 发送失败：会话可能已断开', 33);
      return;
    }
    if (target !== sessionId) {
      window.SshBridge?.note(`[命令] 已发送到另一个会话：${text.slice(0, 60)}`);
    }
  }

  /* ── 目标会话下拉 ─────────────────────────── */

  function refreshTargets() {
    const sel = el('qc-target');
    if (!sel) return;
    const sessions = (window.SshBridge?.sessions?.() || []).filter((s) => s.state !== 'closed');
    const keep = sel.value;
    sel.innerHTML = '';
    if (!sessions.length) {
      const o = document.createElement('option');
      o.value = sessionId || '';
      o.textContent = sessionId ? '当前会话' : '（无会话）';
      sel.appendChild(o);
    } else {
      for (const s of sessions) {
        const o = document.createElement('option');
        o.value = s.id;
        o.textContent = `${s.hostName || s.host || s.id}${s.id === sessionId ? '（当前）' : ''}`
          + (s.state === 'detached' ? ' · 已断开视图' : '');
        sel.appendChild(o);
      }
    }
    if ([...sel.options].some((o) => o.value === keep)) sel.value = keep;
    else if (sessionId) sel.value = sessionId;
  }

  /* ── 编辑弹窗 ─────────────────────────────── */

  function fillHostOptions(selected) {
    const sel = el('qc-hosts');
    sel.innerHTML = '';
    const hosts = window.SshBridge?.hosts?.() || [];
    for (const h of hosts) {
      const o = document.createElement('option');
      o.value = h.id;
      o.textContent = `${h.name || h.host} · ${h.username}@${h.host}`;
      if (selected.includes(h.id)) o.selected = true;
      sel.appendChild(o);
    }
    if (!hosts.length) {
      const o = document.createElement('option');
      o.disabled = true;
      o.textContent = '（没有已保存的主机）';
      sel.appendChild(o);
    }
  }

  function openEditor(cmd) {
    editingId = cmd?.id || null;
    el('qc-modal-title').textContent = cmd ? '编辑快捷命令' : '新建快捷命令';
    el('qc-label').value = cmd?.label || '';
    el('qc-command').value = cmd?.command || '';
    const g = db.groups.find((x) => x.id === cmd?.groupId);
    el('qc-group').value = g?.name || '';
    el('qc-note').value = cmd?.note || '';
    el('qc-delete').hidden = !cmd;
    el('qc-err').hidden = true;

    const dl = el('qc-groups');
    dl.innerHTML = '';
    for (const x of groupsInOrder()) {
      const o = document.createElement('option');
      o.value = x.name;
      dl.appendChild(o);
    }
    fillHostOptions(cmd?.hostIds || []);
    el('qc-modal').hidden = false;
    el('qc-label').focus();
  }

  function closeEditor() {
    el('qc-modal').hidden = true;
    editingId = null;
  }

  async function saveEditor() {
    const label = el('qc-label').value.trim();
    const command = el('qc-command').value;
    const groupName = el('qc-group').value.trim();
    const note = el('qc-note').value.trim();
    const hostIds = [...el('qc-hosts').selectedOptions].map((o) => o.value).filter(Boolean);
    const fail = (m) => { el('qc-err').textContent = m; el('qc-err').hidden = false; };

    if (!command.trim()) return fail('命令不能为空');
    if (command.length > 4000) return fail('命令太长（上限 4000 字）');

    let groupId = null;
    if (groupName) {
      let g = db.groups.find((x) => x.name === groupName);
      if (!g) {
        g = { id: `g_${Date.now().toString(36)}`, name: groupName.slice(0, 40), order: db.groups.length };
        db.groups.push(g);
      }
      groupId = g.id;
    }

    if (editingId) {
      const c = db.commands.find((x) => x.id === editingId);
      if (c) Object.assign(c, { label: label || command.split('\n')[0].slice(0, 80), command, groupId, note, hostIds });
    } else {
      db.commands.push({
        id: `c_${Date.now().toString(36)}`,
        label: label || command.split('\n')[0].slice(0, 80),
        command,
        groupId,
        note,
        hostIds,
        order: db.commands.length,
      });
    }
    closeEditor();
    render();
    await scheduleSave();
    return undefined;
  }

  async function removeEditing() {
    if (!editingId) return;
    const c = db.commands.find((x) => x.id === editingId);
    const ok = await (window.askConfirm
      ? window.askConfirm('删除快捷命令', `确定删除「${c?.label || ''}」？`)
      : Promise.resolve(true));
    if (!ok) return;
    db.commands = db.commands.filter((x) => x.id !== editingId);
    closeEditor();
    render();
    await scheduleSave();
  }

  /* ── 拖拽 ─────────────────────────────────── */

  function onDragStart(e) {
    const row = e.target.closest('.qc-row');
    const group = e.target.closest('.qc-group[draggable="true"]');
    dragged = false;
    if (row) {
      dragId = row.dataset.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragId);
      row.classList.add('is-dragging');
      dragged = true;
    } else if (group) {
      dragId = `g:${group.dataset.group}`;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragId);
      group.classList.add('is-dragging');
      dragged = true;
    }
  }

  function clearDragMarks() {
    list.querySelectorAll('.is-dragging, .is-over').forEach((n) => n.classList.remove('is-dragging', 'is-over'));
  }

  function onDragOver(e) {
    if (!dragId) return;
    const row = e.target.closest('.qc-row');
    const group = e.target.closest('.qc-group');
    if (!row && !group) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    list.querySelectorAll('.is-over').forEach((n) => n.classList.remove('is-over'));
    (row || group).classList.add('is-over');
  }

  function onDrop(e) {
    if (!dragId) return;
    e.preventDefault();
    const rowEl = e.target.closest('.qc-row');
    const groupEl = e.target.closest('.qc-group');
    const movingGroup = dragId.startsWith('g:');
    const id = dragId.replace(/^g:/, '');

    if (movingGroup) {
      if (!groupEl || !groupEl.dataset.group) { clearDragMarks(); dragId = null; return; }
      const from = db.groups.findIndex((g) => g.id === id);
      const to = db.groups.findIndex((g) => g.id === groupEl.dataset.group);
      if (from >= 0 && to >= 0 && from !== to) {
        const [g] = db.groups.splice(from, 1);
        db.groups.splice(to, 0, g);
        db.groups.forEach((x, i) => { x.order = i; });
      }
    } else {
      const cmd = db.commands.find((c) => c.id === id);
      if (!cmd) { clearDragMarks(); dragId = null; return; }
      // 落到某一行上：插到那一行之前/之后（按指针在行的上/下半区）
      if (rowEl) {
        const target = db.commands.find((c) => c.id === rowEl.dataset.id);
        const before = e.clientY < rowEl.getBoundingClientRect().top + rowEl.offsetHeight / 2;
        const groupId = target ? target.groupId || null : null;
        cmd.groupId = groupId;
        const siblings = db.commands
          .filter((c) => (c.groupId || null) === groupId && c.id !== cmd.id)
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        let at = siblings.findIndex((c) => c.id === target?.id);
        if (at < 0) at = siblings.length;
        if (!before) at += 1;
        siblings.splice(at, 0, cmd);
        siblings.forEach((c, i) => { c.order = i; });
      } else if (groupEl) {
        // 落到分组标题上：放到该组末尾
        const gid = groupEl.dataset.group || null;
        cmd.groupId = gid;
        const siblings = db.commands
          .filter((c) => (c.groupId || null) === gid && c.id !== cmd.id)
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        siblings.push(cmd);
        siblings.forEach((c, i) => { c.order = i; });
      }
    }
    clearDragMarks();
    dragId = null;
    render();
    void scheduleSave();
  }

  list.addEventListener('dragstart', onDragStart);
  list.addEventListener('dragover', onDragOver);
  list.addEventListener('drop', onDrop);
  list.addEventListener('dragend', () => {
    clearDragMarks();
    dragId = null;
    // 拖完紧接着的 click 不该当成"执行"
    setTimeout(() => { dragged = false; }, 0);
  });

  /* ── 事件绑定 ─────────────────────────────── */

  el('qc-new')?.addEventListener('click', () => openEditor(null));
  el('qc-cancel')?.addEventListener('click', closeEditor);
  el('qc-save')?.addEventListener('click', () => { void saveEditor(); });
  el('qc-delete')?.addEventListener('click', () => { void removeEditing(); });
  el('qc-modal')?.addEventListener('click', (e) => {
    if (e.target === el('qc-modal')) closeEditor();
  });
  el('qc-host-filter')?.addEventListener('change', render);
  el('qc-target')?.addEventListener('focus', refreshTargets);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!el('qc-modal').hidden) {
      e.stopPropagation();
      closeEditor();
    }
  });

  /* ── 对外 ─────────────────────────────────── */

  window.QuickCmd = {
    setSession(id, h) {
      sessionId = id || null;
      host = h || null;
      refreshTargets();
      render();
    },
    onSessionGone() {
      sessionId = null;
      refreshTargets();
      render();
    },
    /** 页面切到"命令"页签时调用：重新拉一下会话列表 */
    onShow() {
      refreshTargets();
      render();
    },
    reload: load,
    get data() { return db; },
  };

  void load();
})();
