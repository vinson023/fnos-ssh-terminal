#!/usr/bin/env node
// 命令输入框（M3-02）与快捷命令（M3-03）的 UI 归真验证。
//
// 后端语义在 test-shellkit / test-quickcmd / test-cmd-api 里测过了。这里只回答
// 一个问题：**一个真人点得动吗**——
//   · 输入框回车真的把命令送进了终端（靠 xterm 缓冲区文本断言，不看截图猜）
//   · ↑ 能翻到远端 .bash_history，Tab 能把 `cat re` 补成 `cat readme.md`
//   · 输入框不抢终端键盘：焦点在终端时敲字，进的是终端，不是输入框
//   · 快捷命令：点一下就发、${参数} 会问、新建/编辑/删除/拖拽/按主机过滤都通
//
// 用法：node scripts/shot-cmd.mjs
// 产出：shots/23-cmd.png、shots/24-quickcmd.png
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HOME, makeFs, startFakeSsh } from './fake-sftp.mjs';
import { CDP, launchChrome, sleep } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18119;
const SSH_PORT = 18334;
const CDP_PORT = 9344;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-cmd-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-cmd-${Date.now()}`);

let app = null;
let chrome = null;
let sshd = null;

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

function startApp() {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR, ALLOW_ANON: '1', HEARTBEAT_MS: '5000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d.toString(); });
  child.stderr.on('data', (d) => { child.log += d.toString(); });
  return child;
}

async function waitHealthy() {
  for (let i = 0; i < 40; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${APP_PORT}/api/health`)).ok) return;
    } catch { /* 未就绪 */ }
    await sleep(250);
  }
  throw new Error('应用未就绪');
}

async function api(method, url, body) {
  const r = await fetch(`http://127.0.0.1:${APP_PORT}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, json };
}

async function shot(cdp, name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', name), Buffer.from(r.data, 'base64'));
}

/** 点页签 → 等视图真的显示出来 */
async function view(cdp, name) {
  await cdp.eval(`document.querySelector('.tab[data-view="${name}"]').click()`);
  await cdp.until(`document.getElementById('${name}-view').hidden === false`, 5000);
}

async function connect(cdp) {
  await cdp.until(`/就绪/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.eval(`document.querySelector('#host-list .host-item').click()`);
  await cdp.until(`!document.getElementById('hostkey-modal').hidden`, 8000);
  await cdp.eval(`document.getElementById('hk-trust').click()`);
  await cdp.until(`/已连接|已续接/.test(document.getElementById('conn-text').textContent)`, 10000);
}

const termText = (cdp) => cdp.eval('window.SshBridge.termText()');

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });

  const fsdb = makeFs();
  fsdb.write(`${HOME}/.bash_history`,
    '#1700000000\ndf -h\nsystemctl restart nginx\ncd /srv\n'
    + 'zzdeploy-web --prod\nzzdeploy-api --dev\n', 0o100600);
  fsdb.write(`${HOME}/readme.md`, '# hello\n');
  fsdb.write(`${HOME}/notes.txt`, 'notes\n');
  fsdb.mkdir('/usr');
  fsdb.mkdir('/usr/bin');
  // sysctl + systemctl 共有前缀 sys：验证"多候选先补到公共前缀"
  for (const n of ['systemctl', 'sysctl', 'git', 'grep', 'node', 'tail']) fsdb.write(`/usr/bin/${n}`, '');
  // P1-B：让单次候选数超过后端 COMPLETE_ITEMS_MAX，验证「候选过多」降级提示
  for (let i = 0; i < 400; i += 1) fsdb.write(`/usr/bin/q-${String(i).padStart(3, '0')}`, '');
  // P2-G：远端 rc 里的 alias / 函数 / 额外 PATH，补全应当读到
  fsdb.write(`${HOME}/.bashrc`, [
    "alias zzalias='echo hi'",
    "alias zzali2='echo bye'",
    'zzfnc() { echo zz; }',
    'zzfn2() { echo zz; }',
    'export PATH="$PATH:/opt/tools"',
    '',
  ].join('\n'), 0o100644);
  fsdb.mkdir('/opt');
  fsdb.mkdir('/opt/tools');
  fsdb.write('/opt/tools/zzlocal', '');
  sshd = (await startFakeSsh(fsdb, { port: SSH_PORT })).server;

  app = startApp();
  await waitHealthy();

  const { json: hostJson } = await api('POST', '/api/hosts', {
    name: 'cmd-01', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'x', noRememberPassword: true,
  });
  await api('POST', '/api/hosts', {
    name: 'other-02', host: '10.0.0.9', port: 22, username: 'deploy',
    auth: 'password', password: 'x', noRememberPassword: true,
  });
  const otherHostId = (await api('GET', '/api/hosts')).json.hosts.find((h) => h.name === 'other-02').id;
  void hostJson;

  let url;
  ({ child: chrome, url } = await launchChrome({ port: CDP_PORT, profile: PROFILE }));
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await cdp.until(`typeof window.CmdInput === 'object' && typeof window.QuickCmd === 'object'`, 10000);
  await connect(cdp);

  /* ══════════ 命令输入框 ══════════ */
  console.log('\n命令输入框：');

  await cdp.until(`document.getElementById('cmd-bar').hidden === false`, 5000);
  const shown = await cdp.eval(`({
    bar: !document.getElementById('cmd-bar').hidden,
    disabled: document.getElementById('cmd-input').disabled,
    placeholder: document.getElementById('cmd-input').placeholder,
    y: Math.round(document.getElementById('cmd-bar').getBoundingClientRect().top),
    termBottom: Math.round(document.querySelector('.term-host').getBoundingClientRect().bottom),
  })`);
  check('连上后输入栏自动出现且可输入', shown.bar && shown.disabled === false, shown.placeholder);
  check('输入栏在终端正下方（不压住输出）', Math.abs(shown.y - shown.termBottom) <= 2, `${shown.y} / ${shown.termBottom}`);

  // 真键盘输入 + 回车
  await cdp.eval(`document.getElementById('cmd-input').focus()`);
  await cdp.send('Input.insertText', { text: 'echo hello-cmd' }).catch(async () => {
    await cdp.eval(`document.getElementById('cmd-input').value = 'echo hello-cmd'`);
  });
  await cdp.eval(`document.getElementById('cmd-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await sleep(600);
  let text = await termText(cdp);
  check('回车把命令送进了终端（能看到回显）', text.includes('echo hello-cmd'), text.split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 80));
  check('发送后输入框清空', (await cdp.eval(`document.getElementById('cmd-input').value`)) === '');

  // 历史：先翻到本地刚发的，再翻到远端 .bash_history
  await cdp.eval(`document.getElementById('cmd-input').focus()`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 });
  await sleep(400);
  const hist = await cdp.eval(`document.getElementById('cmd-input').value`);
  check('↑ 能翻到刚才发过的命令', hist === 'echo hello-cmd', JSON.stringify(hist));

  // 远端历史是懒加载的：第一次 ↑ 时才开始拉，之后合并到本地历史后面
  await sleep(600);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 });
  await sleep(250);
  const hist2 = await cdp.eval(`document.getElementById('cmd-input').value`);
  check('继续 ↑ 能翻到远端 ~/.bash_history',
    ['cd /srv', 'systemctl restart nginx', 'df -h', 'zzdeploy-web --prod', 'zzdeploy-api --dev'].includes(hist2),
    JSON.stringify(hist2));

  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 });
  await sleep(150);
  const back = await cdp.eval(`document.getElementById('cmd-input').value`);
  check('↓ 往回走', back !== hist2, `${hist2} → ${back}`);

  // Tab 补全：单候选直接补
  await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat re'; })()`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
  await sleep(900);
  const comp = await cdp.eval(`document.getElementById('cmd-input').value`);
  check('Tab 把 `cat re` 补成 `cat readme.md`', comp === 'cat readme.md', JSON.stringify(comp));

  // Tab 多候选：弹出候选条
  await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat '; })()`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
  await sleep(900);
  const pop = await cdp.eval(`({
    open: !document.getElementById('cmd-pop').hidden,
    items: document.querySelectorAll('#cmd-pop .cmd-pop-item').length,
    first: document.querySelector('#cmd-pop .cmd-pop-name')?.textContent || '',
  })`);
  check('多候选时弹出候选条', pop.open && pop.items >= 2, `${pop.items} 项，首项 ${pop.first}`);
  check('候选条盖在终端上方（不把终端挤矮）', await cdp.eval(`(() => {
    const r = document.getElementById('cmd-pop').getBoundingClientRect();
    const t = document.querySelector('.term-host').getBoundingClientRect();
    return r.bottom <= t.bottom + 1;
  })()`));

  // Esc 关候选；方向键选第二个再回车应用
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 });
  await sleep(120);
  const selText = await cdp.eval(`document.querySelector('#cmd-pop .is-sel .cmd-pop-name')?.textContent || ''`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await sleep(200);
  const applied = await cdp.eval(`({ v: document.getElementById('cmd-input').value, open: !document.getElementById('cmd-pop').hidden })`);
  check('↓ 能选候选、回填补全', applied.v.startsWith('cat ') && applied.v.includes(selText) && applied.open === false,
    `${selText} → ${applied.v}`);

  /* ── #8：输入即预览（灰字预演，不动 Enter 语义） ── */
  const kTab = { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
  const ghostState = () => cdp.eval(`(() => {
    const g = document.getElementById('cmd-ghost');
    return { hidden: g.hidden, text: g.textContent, left: Math.round(parseFloat(g.style.left || '0')) };
  })()`);
  const retype = async (text) => {
    await cdp.eval(`(() => {
      const i = document.getElementById('cmd-input');
      i.focus(); i.value = ''; i.dispatchEvent(new Event('input'));
    })()`);
    await cdp.send('Input.insertText', { text });
  };

  await retype('cat /opt/tools/zzl');
  await sleep(500);
  const coldGhost = await ghostState();
  check('#8：桌面默认启用灰字预演', await cdp.eval(`window.CmdInput.ghostEnabled() === true`));
  check('#8：没列过的目录不预览（不为预览打 SFTP）', coldGhost.hidden === true, JSON.stringify(coldGhost));

  // 先 Tab 一次：落到唯一候选，并把该目录写进会话缓存
  await cdp.send('Input.dispatchKeyEvent', kTab);
  await sleep(900);
  check('#8：Tab 仍能直接落到唯一候选',
    (await cdp.eval(`document.getElementById('cmd-input').value`)) === 'cat /opt/tools/zzlocal');

  await retype('cat /opt/tools/zz');
  await sleep(800);
  const warm = await ghostState();
  check('#8：同目录再输入时出现灰字预演', !warm.hidden && warm.text === 'local', JSON.stringify(warm));
  check('#8：灰字贴在已输入文本之后（有偏移，不叠字）', warm.left > 0, `${warm.left}px`);

  // 灰字只是"预演"：Enter 必须照发原文
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await sleep(700);
  const tail = (await termText(cdp)).slice(-120);
  check('#8：有灰字时 Enter 仍发原文（不偷偷补成 zzlocal）',
    (await cdp.eval(`document.getElementById('cmd-input').value`)) === ''
      && tail.includes('cat /opt/tools/zz') && !tail.includes('zzlocal'),
    tail.replace(/\n/g, ' | '));

  await retype('cat /opt/tools/zz');
  await sleep(800);
  check('#8：重新输入灰字会回来', (await ghostState()).hidden === false);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 });
  await sleep(150);
  check('#8：光标移进词中就撤掉灰字', (await ghostState()).hidden === true);

  /* ── P0：光标位置 / 补全按钮 / 空 token 命令位 ── */
  const tabKey = { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
  await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat re -m x'; i.setSelectionRange(6, 6); })()`);
  await cdp.send('Input.dispatchKeyEvent', tabKey);
  await sleep(900);
  const mid = await cdp.eval(`({ v: document.getElementById('cmd-input').value, caret: document.getElementById('cmd-input').selectionStart })`);
  check('光标在行中：只替换当前词、保留后面内容', mid.v === 'cat readme.md -m x' && mid.caret === 13,
    JSON.stringify(mid));

  await cdp.eval(`(() => {
    const i = document.getElementById('cmd-input');
    i.focus(); i.value = 'cat re'; i.setSelectionRange(6, 6);
    document.getElementById('cmd-complete').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  })()`);
  await sleep(900);
  check('补全按钮可点击且能补全',
    await cdp.eval(`document.getElementById('cmd-input').value`) === 'cat readme.md');

  await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'sudo '; i.setSelectionRange(5, 5); })()`);
  await cdp.send('Input.dispatchKeyEvent', tabKey);
  await sleep(900);
  const sudoPop = await cdp.eval(`({ open: !document.getElementById('cmd-pop').hidden, n: document.querySelectorAll('#cmd-pop .cmd-pop-item').length })`);
  check('sudo 后空 token 弹命令候选（不是列家目录）', sudoPop.open && sudoPop.n > 1, JSON.stringify(sudoPop));

  /* ── P1：大目录提示 / cwd 跟随 / Enter 语义 ── */
  const esc = () => cdp.eval(`document.getElementById('cmd-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

  {
    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'q-'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const st = await cdp.eval(`({ state: document.getElementById('cmd-state').textContent, n: document.querySelectorAll('#cmd-pop .cmd-pop-item').length })`);
    check('P1-B：候选超上限时提示「多输入几个字符」而不是静默截断',
      st.state.includes('候选过多') && st.n > 0, JSON.stringify(st));
  }

  /* ── P1-O：公共前缀 / 大小写 / 隐藏文件 ── */
  {
    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'sy'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const lcp = await cdp.eval(`({
      v: document.getElementById('cmd-input').value,
      n: document.querySelectorAll('#cmd-pop .cmd-pop-item').length,
      names: [...document.querySelectorAll('#cmd-pop .cmd-pop-name')].map((n) => n.textContent),
    })`);
    check('P1-O：多候选先补到公共前缀（sy → sys），不直接落成某个候选',
      lcp.v === 'sys' && lcp.n === 2 && lcp.names.includes('sysctl') && lcp.names.includes('systemctl'),
      JSON.stringify(lcp));
    await esc();

    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'SYST'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const ci = await cdp.eval(`document.getElementById('cmd-input').value`);
    check('P1-O：命令匹配大小写不敏感（SYST → systemctl）', ci === 'systemctl ', JSON.stringify(ci));

    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat '; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const all = await cdp.eval(`[...document.querySelectorAll('#cmd-pop .cmd-pop-name')].map((n) => n.textContent)`);
    check('P1-O：路径补全默认不列隐藏文件（.bash_history 不出现）',
      all.length >= 2 && !all.includes('.bash_history'), JSON.stringify(all));
    await esc();

    // .ba 现在同时命中 .bash_history 与 .bashrc（P2-G 夹具里的 rc 文件），
    // 用更长的前缀验证"显式打 . 才补"这一条本身
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat .bash_h'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const dot = await cdp.eval(`document.getElementById('cmd-input').value`);
    check('P1-O：显式打出 . 才补隐藏文件', dot === 'cat .bash_history', JSON.stringify(dot));
  }

  /* ── P2-G：alias / 函数 / 额外 PATH / 子命令 ── */
  {
    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'zzal'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const al = await cdp.eval(`({
      v: document.getElementById('cmd-input').value,
      names: [...document.querySelectorAll('#cmd-pop .cmd-pop-name')].map((n) => n.textContent),
      tags: [...document.querySelectorAll('#cmd-pop .cmd-pop-tag')].map((n) => n.textContent),
      notes: [...document.querySelectorAll('#cmd-pop .cmd-pop-note')].map((n) => n.textContent),
    })`);
    check('P2-G：rc 里的别名进候选，标「别名」并显示定义原文',
      al.names.includes('zzalias') && al.names.includes('zzali2')
        && al.tags.filter((t) => t === '别名').length >= 2
        && al.notes.some((x) => x.startsWith('alias zzalias=')),
      JSON.stringify(al));
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await sleep(300);
    const alPicked = await cdp.eval(`document.getElementById('cmd-input').value`);
    check('P2-G：选中别名后回填命令名并补空格',
      /^zzali(2|as) $/.test(alPicked), JSON.stringify(alPicked));

    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'zzfn'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const fn = await cdp.eval(`({
      names: [...document.querySelectorAll('#cmd-pop .cmd-pop-name')].map((n) => n.textContent),
      tags: [...document.querySelectorAll('#cmd-pop .cmd-pop-tag')].map((n) => n.textContent),
    })`);
    check('P2-G：rc 里的函数名进候选并标「函数」',
      fn.names.includes('zzfnc') && fn.tags.filter((t) => t === '函数').length >= 2, JSON.stringify(fn));

    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'zzloc'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const p = await cdp.eval(`document.getElementById('cmd-input').value`);
    check('P2-G：rc 里追加的 PATH 目录参与命令扫描（/opt/tools/zzlocal）',
      p === 'zzlocal ', JSON.stringify(p));

    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'systemctl rest'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const sub = await cdp.eval(`document.getElementById('cmd-input').value`);
    check('P2-G：参数位补子命令（systemctl rest → restart）', sub === 'systemctl restart ', JSON.stringify(sub));

    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'git --vers'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const opt = await cdp.eval(`document.getElementById('cmd-input').value`);
    check('P2-G：选项位补选项（git --vers → --version）', opt === 'git --version ', JSON.stringify(opt));

    // 表外命令的参数位不能被子命令补全"劫持"：仍然列目录
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat '; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const catPop = await cdp.eval(`document.querySelectorAll('#cmd-pop .cmd-pop-item').length`);
    check('P2-G：表外命令的参数位仍是路径补全', catPop >= 2, String(catPop));
    await esc();
    await cdp.eval(`document.getElementById('cmd-input').value = ''`);
  }

  /* ── P1-F：历史里的别名型命令进候选 ── */
  {
    await cdp.until(`window.CmdInput.history().some((h) => h.startsWith('zzdeploy-'))`, 8000);
    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'zzdep'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const hp = await cdp.eval(`({
      v: document.getElementById('cmd-input').value,
      names: [...document.querySelectorAll('#cmd-pop .cmd-pop-name')].map((n) => n.textContent),
      tags: [...document.querySelectorAll('#cmd-pop .cmd-pop-tag')].map((n) => n.textContent),
      notes: [...document.querySelectorAll('#cmd-pop .cmd-pop-note')].map((n) => n.textContent),
    })`);
    check('P1-F：历史里 PATH 没有的命令名也进候选（并补到公共前缀 zzdeploy-）',
      hp.v === 'zzdeploy-' && hp.names.includes('zzdeploy-api') && hp.names.includes('zzdeploy-web'),
      JSON.stringify(hp));
    check('P1-F：别名型候选标「历史」并带最近一次的完整命令',
      hp.tags.filter((t) => t === '历史').length >= 2 && hp.notes.some((x) => x.startsWith('zzdeploy-')),
      JSON.stringify({ tags: hp.tags, notes: hp.notes }));

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await sleep(300);
    const picked = await cdp.eval(`({ v: document.getElementById('cmd-input').value, open: !document.getElementById('cmd-pop').hidden })`);
    check('P1-F：选中历史候选后回填完整命令名', picked.v === 'zzdeploy-api ' && picked.open === false, JSON.stringify(picked));
    await cdp.eval(`document.getElementById('cmd-input').value = ''`);
  }

  {
    await esc();
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat '; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const hint = await cdp.eval(`document.querySelector('#cmd-pop .cmd-pop-hint')?.textContent || ''`);
    check('P1-H：浮层明确写出 Enter 语义与直接发送快捷键',
      hint.includes('Enter 选中') && hint.includes('再按 Enter 发送') && hint.includes('Ctrl+Enter'),
      hint.slice(0, 70));

    // Ctrl+Enter：即使浮层开着，也跳过候选应用，把输入框现有文本直接发出
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.value = 'echo direct-enter'; })()`);
    await cdp.eval(`document.getElementById('cmd-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))`);
    await sleep(600);
    const direct = await cdp.eval(`({ v: document.getElementById('cmd-input').value, open: !document.getElementById('cmd-pop').hidden })`);
    const t2 = await termText(cdp);
    check('P1-H：Ctrl+Enter 跳过候选直接发送（浮层关闭、终端有回显）',
      direct.v === '' && direct.open === false && t2.includes('echo direct-enter'), JSON.stringify(direct));
  }

  {
    await esc();
    const cwd0 = await cdp.eval(`document.getElementById('cmd-cwd').textContent`);
    check('P1-D：初始基准显示 ~/', cwd0 === '~/', cwd0);

    const enterLine = (v) => cdp.eval(`(() => {
      const i = document.getElementById('cmd-input');
      i.focus(); i.value = '${v}';
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await enterLine('cd /tmp');
    await sleep(400);
    const cwd1 = await cdp.eval(`({ label: document.getElementById('cmd-cwd').textContent, cwd: window.CmdInput.cwd(), home: window.CmdInput.home() })`);
    check('P1-D：输入框发出的 cd /tmp 同步为基准目录',
      cwd1.label === '/tmp' && cwd1.cwd === '/tmp' && cwd1.home === HOME, JSON.stringify(cwd1));

    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.focus(); i.value = 'cat ke'; })()`);
    await cdp.send('Input.dispatchKeyEvent', tabKey);
    await sleep(900);
    const after = await cdp.eval(`document.getElementById('cmd-input').value`);
    check('P1-D：cd 之后相对路径按 /tmp 补全（keep.txt 只在 /tmp）',
      after === 'cat keep.txt', JSON.stringify(after));

    await enterLine('cd ~');
    await sleep(200);
    const cwd2 = await cdp.eval(`document.getElementById('cmd-cwd').textContent`);
    check('P1-D：cd ~ 回到家目录基准', cwd2 === '~/', cwd2);

    // OSC 7：远端 shell 上报 cwd 时输入框立刻跟随，序列被消费不会污染显示
    await cdp.eval(`window.SshBridge.feed('\\x1b]7;file://testhost/var/log\\x07')`);
    await sleep(300);
    const osc = await cdp.eval(`({ label: document.getElementById('cmd-cwd').textContent, cwd: window.SshBridge.cwd(), txt: window.SshBridge.termText().slice(-60) })`);
    check('P1-D：OSC 7 上报的 cwd 被消费并同步', osc.label === '/var/log' && osc.cwd === '/var/log',
      JSON.stringify(osc));
    check('P1-D：OSC 7 序列不残留在终端显示里', !osc.txt.includes('file://testhost'));
    // 序列被 WS 帧切成两半也要能拼回来
    await cdp.eval(`window.SshBridge.feed('\\x1b]7;file://testhost/srv')`);
    await cdp.eval(`window.SshBridge.feed('/app\\x07')`);
    await sleep(200);
    check('P1-D：被帧切开的 OSC 7 也能拼回来',
      await cdp.eval(`window.SshBridge.cwd() === '/srv/app'`));
    await cdp.eval(`window.SshBridge.setCwd(null)`);
  }

  // 收尾：清掉浮层与输入，别影响后面的终端焦点测试
  await cdp.eval(`(() => {
    document.getElementById('cmd-pop').hidden = true;
    document.getElementById('cmd-input').value = '';
  })()`);

  // 输入框不抢终端键盘
  await cdp.eval(`document.getElementById('cmd-input').value = ''`);
  await cdp.eval(`document.querySelector('#term .xterm-helper-textarea')?.focus()`);
  await sleep(200);
  const focusIn = await cdp.eval(`document.activeElement?.className || ''`);
  const textBefore = await termText(cdp);
  const before = textBefore.length;
  await cdp.send('Input.insertText', { text: 'zz' });
  await sleep(600);
  const after = await termText(cdp);
  check('焦点在终端时敲字进终端，不进输入框',
    /xterm/.test(focusIn) && after !== textBefore && after.includes('zz')
      && (await cdp.eval(`document.getElementById('cmd-input').value`)) === '',
    `焦点=${focusIn} ${before}→${after.length}`);

  // 收起 / 展开
  await cdp.eval(`document.getElementById('cmd-hide').click()`);
  const hidden = await cdp.eval(`document.getElementById('cmd-bar').hidden`);
  await cdp.eval(`document.getElementById('btn-cmd').click()`);
  const reopened = await cdp.eval(`!document.getElementById('cmd-bar').hidden`);
  check('输入栏可收起、可从工具条重新打开', hidden === true && reopened === true);

  await shot(cdp, '23-cmd.png');

  /* ══════════ 快捷命令 ══════════ */
  console.log('\n快捷命令：');
  await view(cdp, 'quickcmd');
  await cdp.until(`document.querySelectorAll('#qc-list .qc-row').length >= 4`, 8000);

  const base = await cdp.eval(`({
    groups: [...document.querySelectorAll('#qc-list .qc-group-name')].map((n) => n.textContent),
    rows: document.querySelectorAll('#qc-list .qc-row').length,
    stat: document.getElementById('qc-stat').textContent,
    badge: document.getElementById('qc-badge').textContent,
    files: document.getElementById('files').hidden,
    tunnels: document.getElementById('tunnels-view').hidden,
  })`);
  check('「命令」页签能切过来，其余视图隐藏', base.files && base.tunnels);
  check('默认给了示例命令（不是白屏）', base.rows === 4 && base.groups.includes('系统巡检'), `${base.rows} 条 ${base.stat}`);
  check('页签徽标显示可用命令数', base.badge === '4', base.badge);

  // 点一条命令 → 真发出去
  await cdp.eval(`document.querySelector('#qc-list .qc-row').click()`);
  await sleep(700);
  text = await termText(cdp);
  check('点命令直接发送到终端', text.includes('df -h'), text.split('\n').filter(Boolean).slice(-1)[0].slice(0, 60));

  // 带参数的命令
  await cdp.eval(`[...document.querySelectorAll('#qc-list .qc-row')].find((r) => r.querySelector('.qc-label').textContent.includes('跟踪日志')).click()`);
  // 页面上有很多 hidden 的弹窗，必须只找"当前打开的那个"
  await cdp.until(`[...document.querySelectorAll('.modal')].some((m) => !m.hidden && m.querySelector('.row-label'))`, 5000);
  const dlg = await cdp.eval(`(() => {
    const m = [...document.querySelectorAll('.modal')].filter((x) => !x.hidden).pop();
    return {
      title: m.querySelector('h2')?.textContent || '',
      labels: [...m.querySelectorAll('.row-label')].map((n) => n.textContent),
      hint: m.querySelector('.hint')?.textContent || '',
    };
  })()`);
  check('${param} 命令先弹参数框', dlg.labels.includes('文件') && /填参数/.test(dlg.title), `${dlg.title} / ${dlg.labels.join(',')}`);
  await cdp.eval(`(() => {
    const m = [...document.querySelectorAll('.modal')].filter((x) => !x.hidden).pop();
    m.querySelector('.form-row input').value = '/var/log/app.log';
    m.querySelector('.primary').click();
  })()`);
  await sleep(700);
  text = await termText(cdp);
  check('参数替换后发送（${文件} 不再是占位符）',
    text.includes('tail -n 200 -f /var/log/app.log') && !text.includes('${文件}'),
    text.split('\n').filter((l) => l.includes('tail')).slice(-1)[0]?.slice(0, 70));

  // 新建
  await cdp.eval(`document.getElementById('qc-new').click()`);
  await cdp.until(`document.getElementById('qc-modal').hidden === false`, 4000);
  await cdp.eval(`(() => {
    document.getElementById('qc-label').value = '查看端口';
    document.getElementById('qc-command').value = 'ss -lntp';
    document.getElementById('qc-group').value = '网络';
    document.getElementById('qc-note').value = '排查端口占用';
    document.getElementById('qc-save').click();
  })()`);
  await cdp.until(`document.getElementById('qc-modal').hidden === true`, 4000);
  await cdp.until(`[...document.querySelectorAll('#qc-list .qc-row .qc-label')].some((n) => n.textContent === '查看端口')`, 5000);
  const created = await cdp.eval(`({
    groups: [...document.querySelectorAll('#qc-list .qc-group-name')].map((n) => n.textContent),
    note: [...document.querySelectorAll('#qc-list .qc-row')].find((r) => r.querySelector('.qc-label').textContent === '查看端口')?.title || '',
    stat: document.getElementById('qc-stat').textContent,
  })`);
  check('新建命令出现在新分组里', created.groups.includes('网络'), created.groups.join(' / '));
  check('备注进 tooltip，不占行内空间', created.note === '排查端口占用', created.note);

  // 服务端真的存了（保存是防抖后的异步 PUT，要轮询而不是立刻断言）
  let saved = null;
  for (let i = 0; i < 20; i += 1) {
    saved = await api('GET', '/api/quickcommands');
    if ((saved.json?.commands || []).some((c) => c.command === 'ss -lntp')) break;
    await sleep(150);
  }
  check('保存写到了服务端（不是只改内存）',
    (saved?.json?.commands || []).some((c) => c.command === 'ss -lntp' && c.groupId),
    `${(saved?.json?.commands || []).length} 条`);

  // 编辑
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#qc-list .qc-row')].find((r) => r.querySelector('.qc-label').textContent === '查看端口');
    row.querySelector('.qc-edit').click();
  })()`);
  await cdp.until(`document.getElementById('qc-modal').hidden === false`, 4000);
  await cdp.eval(`(() => {
    document.getElementById('qc-label').value = '看监听端口';
    document.getElementById('qc-save').click();
  })()`);
  await cdp.until(`[...document.querySelectorAll('#qc-list .qc-label')].some((n) => n.textContent === '看监听端口')`, 5000);
  check('编辑后名称就地更新', true);

  // 拖拽排序：把最后一行拖到第一行之前
  const orderBefore = await cdp.eval(`[...document.querySelectorAll('#qc-list .qc-row .qc-label')].map((n) => n.textContent)`);
  await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('#qc-list .qc-row')];
    const from = rows[rows.length - 1];
    const to = rows[0];
    const dt = new DataTransfer();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    const y = to.getBoundingClientRect().top + 2;
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: dt, clientY: y }));
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: dt, clientY: y }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
  })()`);
  await sleep(500);
  const orderAfter = await cdp.eval(`[...document.querySelectorAll('#qc-list .qc-row .qc-label')].map((n) => n.textContent)`);
  check('拖拽能改顺序（且第一行变了）',
    orderAfter[0] === orderBefore[orderBefore.length - 1] && orderBefore.join() !== orderAfter.join(),
    `${orderBefore[0]} → ${orderAfter[0]}`);
  // 服务端存的是 order 字段（分组内序号），不是数组下标；按服务端语义还原再看
  const firstInGroup = (j) => {
    const row = j.commands.find((c) => c.label === '看监听端口');
    return j.commands
      .filter((c) => (c.groupId || null) === (row?.groupId || null))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0]?.label;
  };
  let persisted = null;
  for (let i = 0; i < 20; i += 1) {
    persisted = await api('GET', '/api/quickcommands');
    if (firstInGroup(persisted.json) === '看监听端口') break;
    await sleep(150);
  }
  check('排序同步到服务端（按分组内 order）', firstInGroup(persisted.json) === '看监听端口',
    `${firstInGroup(persisted.json)} / 期望 看监听端口`);

  // 按主机归属 + 过滤
  await cdp.until(`[...document.querySelectorAll('#qc-list .qc-label')].some((n) => n.textContent === '看监听端口')`, 5000);
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#qc-list .qc-row')].find((r) => r.querySelector('.qc-label').textContent === '看监听端口');
    row.querySelector('.qc-edit').click();
  })()`);
  await cdp.until(`document.getElementById('qc-modal').hidden === false`, 4000);
  await cdp.eval(`(() => {
    const sel = document.getElementById('qc-hosts');
    for (const o of sel.options) o.selected = (o.value === ${JSON.stringify(otherHostId)});
    document.getElementById('qc-save').click();
  })()`);
  await sleep(600);
  const tagged = await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#qc-list .qc-row')].find((r) => r.querySelector('.qc-label').textContent === '看监听端口');
    return (row?.querySelector('.qc-tag')?.textContent || '') + '|' + (row?.title || '');
  })()`);
  check('限定主机的命令有标记', /台主机/.test(tagged), tagged.slice(0, 40));

  await cdp.eval(`(() => { const s = document.getElementById('qc-host-filter'); s.value = 'host'; s.dispatchEvent(new Event('change')); })()`);
  await sleep(300);
  const filtered = await cdp.eval(`({
    rows: document.querySelectorAll('#qc-list .qc-row').length,
    empty: !document.getElementById('qc-empty').hidden,
  })`);
  check('「仅当前主机」会隐藏不适用于本机的命令',
    filtered.rows < orderAfter.length, `${orderAfter.length} → ${filtered.rows}`);

  await cdp.eval(`(() => { const s = document.getElementById('qc-host-filter'); s.value = 'all'; s.dispatchEvent(new Event('change')); })()`);
  await sleep(250);

  // 删除
  await cdp.eval(`(() => {
    const row = [...document.querySelectorAll('#qc-list .qc-row')].find((r) => r.querySelector('.qc-label').textContent === '看监听端口');
    row.querySelector('.qc-edit').click();
  })()`);
  await cdp.until(`document.getElementById('qc-modal').hidden === false`, 4000);
  await cdp.eval(`document.getElementById('qc-delete').click()`);
  await cdp.until(`!document.getElementById('confirm-modal').hidden`, 4000);
  await cdp.eval(`document.getElementById('confirm-ok').click()`);
  await sleep(500);
  const gone = await cdp.eval(`[...document.querySelectorAll('#qc-list .qc-label')].every((n) => n.textContent !== '看监听端口')`);
  check('删除走确认框，确认后行消失', gone === true);

  // 布局
  const geom = await cdp.eval(`(() => {
    const view = document.getElementById('quickcmd-view');
    const rows = [...document.querySelectorAll('#qc-list .qc-row')].map((r) => r.getBoundingClientRect());
    let overlap = false;
    for (let i = 1; i < rows.length; i += 1) if (rows[i].top < rows[i - 1].bottom - 1) overlap = true;
    return {
      overlap,
      over: view.scrollWidth - view.clientWidth,
      foot: Math.round(document.querySelector('.qc-foot').getBoundingClientRect().bottom),
      panel: Math.round(document.getElementById('panel').getBoundingClientRect().bottom),
      h: rows[0] ? Math.round(rows[0].height) : 0,
    };
  })()`);
  check('行之间不重叠、行高不被挤扁', geom.overlap === false && geom.h >= 28, `行高 ${geom.h}px`);
  check('面板内没有横向溢出', geom.over <= 0, String(geom.over));
  check('底栏在面板内（没被挤出去）', geom.foot <= geom.panel + 1, `${geom.foot} / ${geom.panel}`);

  await shot(cdp, '24-quickcmd.png');

  /* ── P1-F：快捷命令也进命令候选 ── */
  {
    await api('PUT', '/api/quickcommands', {
      groups: [{ id: 'g_dep', name: '部署' }],
      commands: [
        { id: 'c_build', label: '前端构建', command: 'zzquick-build --prod', groupId: 'g_dep' },
        { id: 'c_push', label: '推送镜像', command: 'zzquick-push', groupId: 'g_dep' },
      ],
    });
    await cdp.eval(`document.querySelector('.tab[data-view="files"]').click()`);
    await cdp.until(`document.getElementById('files').hidden === false`, 5000);
    await cdp.eval(`(() => { const i = document.getElementById('cmd-input'); i.value = 'zzquick'; })()`);
    await cdp.eval(`window.CmdInput.complete()`);
    await sleep(400);
    const qc = await cdp.eval(`({
      v: document.getElementById('cmd-input').value,
      tags: [...document.querySelectorAll('#cmd-pop .cmd-pop-tag')].map((n) => n.textContent),
      notes: [...document.querySelectorAll('#cmd-pop .cmd-pop-note')].map((n) => n.textContent),
    })`);
    check('P1-F：快捷命令进命令候选并标「快捷」（服务端读用户目录，不依赖页签）',
      qc.v === 'zzquick-' && qc.tags.filter((t) => t === '快捷').length >= 2
        && qc.notes.some((x) => x.includes('前端构建')),
      JSON.stringify(qc));
    await cdp.eval(`(() => { document.getElementById('cmd-pop').hidden = true; document.getElementById('cmd-input').value = ''; })()`);
  }

  check('控制台没有报错', cdp.logs.length === 0, cdp.logs.slice(0, 2).join(' | '));
}

main().catch((e) => {
  console.error('测试异常：', e);
  try { chrome?.kill(); } catch { /* 已退出 */ }
  try { app?.kill(); } catch { /* 已退出 */ }
  try { sshd?.close(); } catch { /* 已退出 */ }
  if (app?.log) console.log('\n--- app log ---\n' + app.log.slice(-1200));
  process.exitCode = 1;
}).finally(async () => {
  await sleep(300);
  try { chrome?.kill(); } catch { /* 已退出 */ }
  try { app?.kill(); } catch { /* 已退出 */ }
  try { sshd?.close(); } catch { /* 已退出 */ }
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* 已删 */ }
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 已删 */ }
  console.log('');
  const failed = results.filter((x) => !x.ok).length;
  console.log(`结果：${failed ? `${failed} 项失败` : '全部通过'} / 共 ${results.length} 项`);
  if (failed) process.exitCode = 1;
});
