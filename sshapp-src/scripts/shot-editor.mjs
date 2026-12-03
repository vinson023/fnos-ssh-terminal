#!/usr/bin/env node
// 远程编辑器（M4-05）的 UI 归真验证：假 SSH + 真应用 + 无头 Chrome 真点。
//
// 后端 143 项测试能证明接口对，但证明不了"双击真的会打开""Ctrl+S 真的保存
// 到了远端""冲突时本地内容还在"——这些只有真渲染 + 真键盘事件能暴露。
//
// 用法：node scripts/shot-editor.mjs
// 产出：shots/16-editor.png
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import iconv from 'iconv-lite';

import { HOME, makeFs, startFakeSsh } from './fake-sftp.mjs';
import { CDP, launchChrome, sleep } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SRC = path.resolve(HERE, '..');
const APP_PORT = 18118;
const SSH_PORT = 18325;
const CDP_PORT = 9335;
const DATA_DIR = path.join(os.tmpdir(), `sshapp-editor-${Date.now()}`);
const PROFILE = path.join(os.tmpdir(), `sshapp-chrome-editor-${Date.now()}`);

const APP_JS = "function hello(name) {\n  const msg = `hi ${name}`;\n  return msg;\n}\n";
const GBK_TEXT = '名称=测试\n编码说明=这是 GB18030 保存的文件\n';
const BIG_SIZE = 2 * 1024 * 1024 + 16;

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`);
}

function startApp() {
  const child = spawn(process.execPath, ['backend/server.js'], {
    cwd: SRC,
    env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR, ALLOW_ANON: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.log = '';
  child.stdout.on('data', (d) => { child.log += d.toString(); });
  child.stderr.on('data', (d) => { child.log += d.toString(); });
  return child;
}

const api = (method, url, body) =>
  fetch(`http://127.0.0.1:${APP_PORT}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).then((r) => r.json());

async function waitHealthy() {
  for (let i = 0; i < 40; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${APP_PORT}/api/health`)).ok) return;
    } catch { /* 未就绪 */ }
    await sleep(250);
  }
  throw new Error('应用未就绪');
}

function seed(fsdb) {
  const now = Math.floor(Date.now() / 1000);
  const file = (text, mode = 0o100644) => ({
    type: 'file', mode, uid: 0, gid: 0, mtime: now - 3600,
    content: Buffer.isBuffer(text) ? text : Buffer.from(text),
  });

  // 所有被测文件都放在主目录一层：双击路径最短，出错时也最容易看出是哪一步
  fsdb.put(`${HOME}/app.js`, file(APP_JS));
  fsdb.put(`${HOME}/配置.ini`, file(iconv.encode(GBK_TEXT, 'gb18030')));
  fsdb.put(`${HOME}/bin.dat`, file(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00, 0x00, 0x41, 0x42])));
  fsdb.put(`${HOME}/big.log`, file(Buffer.alloc(BIG_SIZE, 0x78)));
}

async function main() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });

  const fsdb = makeFs();
  seed(fsdb);
  const ssh = await startFakeSsh(fsdb, { port: SSH_PORT });
  const app = startApp();
  await waitHealthy();

  const { host } = await api('POST', '/api/hosts', {
    name: 'web-01', host: '127.0.0.1', port: SSH_PORT, username: 'root',
    auth: 'password', password: 'x', noRememberPassword: true,
  });

  const { child: chrome, url } = await launchChrome({ port: CDP_PORT, profile: PROFILE });
  const cdp = new CDP(url);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: path.join(os.tmpdir(), 'sshapp-dl') }).catch(() => {});

  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${APP_PORT}/` });
  await cdp.until(`!!document.querySelector('#host-list .host-item')`, 10000);
  await cdp.until(`/就绪/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.eval(`document.querySelector('#host-list .host-item').click()`);
  await cdp.until(`!document.getElementById('hostkey-modal').hidden`, 8000);
  await cdp.eval(`document.getElementById('hk-trust').click()`);
  await cdp.until(`/已连接|已续接/.test(document.getElementById('conn-text').textContent)`, 10000);
  await cdp.until(`document.querySelectorAll('#f-rows tr').length > 0`, 10000);

  /* ── 1. 双击文件 → 编辑器打开 ── */
  const openFile = async (name) => {
    await cdp.eval(`(() => {
      const row = [...document.querySelectorAll('#f-rows tr')].find((r) => r.querySelector('.flabel')?.textContent === ${JSON.stringify(name)});
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    })()`);
  };
  const waitEditor = (open) => cdp.until(
    `document.getElementById('editor-modal').hidden === ${open ? 'false' : 'true'}`, 10000
  );

  await openFile('app.js');
  await waitEditor(true);
  const first = await cdp.eval(`(() => {
    const ta = document.getElementById('ed-text');
    return {
      name: document.getElementById('ed-name').textContent,
      path: document.getElementById('ed-path').textContent,
      value: ta.value,
      gutterLines: document.getElementById('ed-nums').textContent.split('\\n').length,
      meta: document.getElementById('ed-meta').textContent,
      cursor: document.getElementById('ed-cursor').textContent,
      saveDisabled: document.getElementById('ed-save').disabled,
      active: document.activeElement && document.activeElement.id,
      cardW: Math.round(document.querySelector('.ed-card').getBoundingClientRect().width),
      cardH: Math.round(document.querySelector('.ed-card').getBoundingClientRect().height),
    };
  })()`);
  console.log(`\n编辑器：${first.name}  ${first.path}`);
  console.log(`  ${first.meta} · ${first.cursor} · 行号 ${first.gutterLines} 行 · 弹窗 ${first.cardW}×${first.cardH}`);

  check('双击文件打开编辑器（不是下载）', first.name === 'app.js' && first.path === `${HOME}/app.js`, first.path);
  check('内容与远端逐字一致', first.value === APP_JS, JSON.stringify(first.value.slice(0, 30)));
  check('行号槽行数与内容一致（末尾空行也算）', first.gutterLines === 5, String(first.gutterLines));
  check('状态栏显示编码/换行/大小/权限', /UTF-8/.test(first.meta) && /LF/.test(first.meta) && /权限 644/.test(first.meta), first.meta);
  check('打开后焦点在编辑区、光标在首行', first.active === 'ed-text' && /行 1/.test(first.cursor), `${first.active} ${first.cursor}`);
  check('没有修改时保存按钮是禁用的', first.saveDisabled === true);
  check('弹窗够大（编辑区不是一条缝）', first.cardW > 800 && first.cardH > 500, `${first.cardW}×${first.cardH}`);

  /* ── 2. 真打字 → 脏标记 → 保存 ── */
  await cdp.eval(`(() => {
    const ta = document.getElementById('ed-text');
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  })()`);
  await cdp.send('Input.insertText', { text: '// 追加一行\n' });
  await sleep(150); // 光标信息是 60ms 防抖更新的，读太快会拿到旧值
  const typed = await cdp.eval(`({
    dirty: !document.getElementById('ed-save').disabled,
    gutterLines: document.getElementById('ed-nums').textContent.split('\\n').length,
    cursor: document.getElementById('ed-cursor').textContent,
  })`);
  check('输入后保存按钮解禁（脏标记生效）', typed.dirty === true);
  check('行号随输入增长', typed.gutterLines === 6, String(typed.gutterLines));
  check('光标信息跟着走', /行 6/.test(typed.cursor), typed.cursor);

  await cdp.eval(`document.getElementById('ed-save').click()`);
  await cdp.until(`/已保存/.test(document.getElementById('ed-msg').textContent)`, 10000);
  const savedMsg = await cdp.eval(`document.getElementById('ed-msg').textContent`);
  // 保存是"临时文件 + rename"，树里的 node 对象会被换掉，所以每次都要重新查，
  // 抓着旧引用断言会永远看到保存前的内容（这类测试会"假绿"）
  const nodeAt = (p) => p.split('/').filter(Boolean)
    .reduce((cur, k) => (cur && cur.type === 'dir' ? cur.children.get(k) : null), fsdb.root);
  const remoteText = (p) => nodeAt(p)?.content.toString('utf8');
  const APP_PATH = `${HOME}/app.js`;
  check('点保存后远端内容真的改了', remoteText(APP_PATH) === `${APP_JS}// 追加一行\n`,
    JSON.stringify((remoteText(APP_PATH) || '').slice(-20)));
  check('保存后状态栏给出反馈', /已保存/.test(savedMsg), savedMsg);
  check('保存后按钮回到禁用（没有未保存修改）',
    (await cdp.eval(`document.getElementById('ed-save').disabled`)) === true);

  /* ── 3. Ctrl+S 真快捷键 ── */
  await cdp.eval(`document.getElementById('ed-text').focus()`);
  await cdp.send('Input.insertText', { text: '// ctrl-s\n' });
  const before = remoteText(APP_PATH);
  for (const type of ['rawKeyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', {
      type, modifiers: 2, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, nativeVirtualKeyCode: 83,
    });
  }
  await cdp.until(`document.getElementById('ed-text').value.endsWith('// ctrl-s\\n')
    && /已保存/.test(document.getElementById('ed-msg').textContent)`, 10000);
  const afterCtrlS = remoteText(APP_PATH);
  check('Ctrl+S 直接保存到远端', afterCtrlS !== before && afterCtrlS.endsWith('// ctrl-s\n'), JSON.stringify(afterCtrlS.slice(-16)));

  /* ── 4. 冲突：别人在终端里改了同一个文件 ── */
  nodeAt(APP_PATH).content = Buffer.from('# 远端被别人改了\n', 'utf8');
  nodeAt(APP_PATH).mtime = Math.floor(Date.now() / 1000) + 5;
  await cdp.eval(`document.getElementById('ed-text').focus()`);
  await cdp.send('Input.insertText', { text: '// 我这边的修改\n' });
  await cdp.eval(`document.getElementById('ed-save').click()`);
  await cdp.until(`!document.getElementById('ed-conflict').hidden`, 10000);
  const conflict = await cdp.eval(`({
    bar: document.getElementById('ed-conflict').hidden === false,
    text: document.getElementById('ed-conflict-text').textContent,
    local: document.getElementById('ed-text').value,
    msg: document.getElementById('ed-msg').textContent,
  })`);
  check('保存冲突时弹出提示而不是静默覆盖', conflict.bar && /被修改/.test(conflict.text), conflict.text.slice(0, 40));
  check('冲突时本地改动仍在（没被清空）', conflict.local.endsWith('// 我这边的修改\n'));
  check('冲突时远端保持别人的版本', remoteText(APP_PATH) === '# 远端被别人改了\n');

  await cdp.eval(`document.getElementById('ed-force').click()`);
  await cdp.until(`document.getElementById('ed-conflict').hidden === true
    && /已保存/.test(document.getElementById('ed-msg').textContent)`, 10000);
  check('点「仍然覆盖」后强制保存成功', remoteText(APP_PATH).endsWith('// 我这边的修改\n'));

  /* ── 5. 非 UTF-8 文件按原编码读写 ── */
  await cdp.eval(`document.getElementById('ed-close').click()`);
  await waitEditor(false);
  await openFile('配置.ini');
  await waitEditor(true);
  const gbk = await cdp.eval(`({
    value: document.getElementById('ed-text').value,
    meta: document.getElementById('ed-meta').textContent,
    msg: document.getElementById('ed-msg').textContent,
  })`);
  check('GB18030 文件中文不乱码', gbk.value.startsWith('名称=测试'), JSON.stringify(gbk.value.slice(0, 12)));
  check('状态栏标出 GB18030', /GB18030/.test(gbk.meta), gbk.meta);

  await cdp.eval(`(() => {
    const ta = document.getElementById('ed-text');
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  })()`);
  await cdp.send('Input.insertText', { text: '追加=1\n' });
  await cdp.eval(`document.getElementById('ed-save').click()`);
  await cdp.until(`/已保存/.test(document.getElementById('ed-msg').textContent)`, 10000);
  const gbkNode = fsdb.root.children.get('home').children.get('root').children.get('配置.ini');
  check('保存回 GB18030（不是 UTF-8 混写）',
    gbkNode.content.equals(iconv.encode(`${GBK_TEXT}追加=1\n`, 'gb18030')),
    `${gbkNode.content.length}B ${gbkNode.content.subarray(0, 8).toString('hex')}`);

  /* ── 6. 二进制 / 超大文件：给出可操作的提示，而不是白屏 ── */
  await cdp.eval(`document.getElementById('ed-close').click()`);
  await waitEditor(false);
  await openFile('bin.dat');
  await cdp.until(`!document.getElementById('confirm-modal').hidden`, 8000);
  const binPrompt = await cdp.eval(`document.getElementById('confirm-body').textContent`);
  check('二进制文件提示下载而不是报错', /二进制/.test(binPrompt), binPrompt.slice(0, 50));
  await cdp.eval(`document.getElementById('confirm-cancel').click()`);
  await cdp.until(`document.getElementById('confirm-modal').hidden`, 5000);
  check('取消后不会误开编辑器', (await cdp.eval(`document.getElementById('editor-modal').hidden`)) === true);

  await openFile('big.log');
  await cdp.until(`!document.getElementById('confirm-modal').hidden`, 8000);
  const bigPrompt = await cdp.eval(`document.getElementById('confirm-body').textContent`);
  check('超大文件提示上限与下载', /上限/.test(bigPrompt) && /下载/.test(bigPrompt), bigPrompt.slice(0, 60));
  await cdp.eval(`document.getElementById('confirm-cancel').click()`);
  await cdp.until(`document.getElementById('confirm-modal').hidden`, 5000);

  /* ── 7. 有未保存修改时关闭要二次确认 ── */
  await openFile('app.js');
  await waitEditor(true);
  await cdp.eval(`(() => {
    const ta = document.getElementById('ed-text');
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  })()`);
  await cdp.send('Input.insertText', { text: '// 不想保存\n' });
  for (const type of ['rawKeyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', {
      type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
    });
  }
  await cdp.until(`!document.getElementById('confirm-modal').hidden`, 8000);
  const askText = await cdp.eval(`document.getElementById('confirm-title').textContent + ' / ' + document.getElementById('confirm-body').textContent`);
  check('Esc 关闭时对未保存内容二次确认', /放弃/.test(askText), askText.slice(0, 40));
  await cdp.eval(`document.getElementById('confirm-cancel').click()`);
  await cdp.until(`document.getElementById('confirm-modal').hidden`, 5000);
  check('选「取消」后编辑器还在，内容没丢',
    (await cdp.eval(`document.getElementById('editor-modal').hidden === false && document.getElementById('ed-text').value.endsWith('// 不想保存\\n')`)) === true);

  /* ── 8. 语法高亮：有着色、和输入层对齐、可开关 ── */
  await cdp.eval(`document.getElementById('ed-close').click()`);
  await cdp.until(`!document.getElementById('confirm-modal').hidden`, 5000);
  await cdp.eval(`document.getElementById('confirm-ok').click()`); // 放弃修改
  await waitEditor(false);

  await openFile('app.js');
  await waitEditor(true);
  await sleep(150); // 着色是 40ms 防抖，读太快会看到空层

  const hl = await cdp.eval(`(() => {
    const code = document.getElementById('ed-hl-code');
    const ta = document.getElementById('ed-text');
    const k = code.querySelector('.hl-k');
    const s = code.querySelector('.hl-s');
    const t = ta.getBoundingClientRect();
    const cs = getComputedStyle(ta);
    const padTop = parseFloat(cs.paddingTop);
    const padLeft = parseFloat(cs.paddingLeft);
    return {
      keywords: [...code.querySelectorAll('.hl-k')].map((n) => n.textContent),
      strings: [...code.querySelectorAll('.hl-s')].map((n) => n.textContent),
      lineHeight: parseFloat(cs.lineHeight),
      kTop: Math.round(k.getBoundingClientRect().top - t.top - padTop),
      kLeft: Math.round(k.getBoundingClientRect().left - t.left - padLeft),
      sTop: Math.round(s.getBoundingClientRect().top - t.top - padTop),
      kColor: getComputedStyle(k).color,
      baseColor: getComputedStyle(document.body).color,
      pressed: document.getElementById('ed-hl-btn').getAttribute('aria-pressed'),
      meta: document.getElementById('ed-meta').textContent,
      // 两层必须共用同一套字体度量，差一点长文件里就会"越往下越歪"
      sameFont: cs.font === getComputedStyle(document.getElementById('ed-hl')).font,
      samePad: getComputedStyle(document.getElementById('ed-hl')).padding === cs.padding,
    };
  })()`);

  check('关键字被着色', hl.keywords.includes('function') && hl.keywords.includes('const'), JSON.stringify(hl.keywords.slice(0, 4)));
  check('模板字符串整段算字符串', hl.strings.includes('`hi ${name}`'), JSON.stringify(hl.strings));
  check('着色不是默认色（真的上了颜色）', hl.kColor !== hl.baseColor, `${hl.kColor} vs ${hl.baseColor}`);
  check('状态栏标出语言', /JavaScript/.test(hl.meta), hl.meta);
  check('着色层与输入层字体/内边距完全一致', hl.sameFont === true && hl.samePad === true);
  // 垂直方向不能用 span 的 rect 直接和 padding 比：inline 盒子的高度只有字号那么高，
  // 会在 20px 行高里居中，天然差半个行距（实测 3px）。真正要对齐的是行距和横向起点。
  check('首行横向零偏移', hl.kLeft === 0, String(hl.kLeft));
  check('首行垂直只在半个行距内（inline 盒居中）', Math.abs(hl.kTop) <= 4, String(hl.kTop));
  check('两行之间的行距与 textarea 完全一致', hl.sTop - hl.kTop === Math.round(hl.lineHeight),
    `${hl.sTop - hl.kTop} vs ${hl.lineHeight}`);
  check('高亮按钮初始为开启', hl.pressed === 'true');

  await cdp.eval(`document.getElementById('ed-hl-btn').click()`);
  await sleep(60);
  const hlOff = await cdp.eval(`({
    noHl: document.getElementById('ed-code').classList.contains('no-hl'),
    color: getComputedStyle(document.getElementById('ed-text')).color,
    pressed: document.getElementById('ed-hl-btn').getAttribute('aria-pressed'),
    empty: document.getElementById('ed-hl-code').textContent === '',
    stored: localStorage.getItem('sshapp.editor.hl'),
  })`);
  check('点高亮按钮后切到纯文本（文字重新可见）',
    hlOff.noHl === true && hlOff.color !== 'rgba(0, 0, 0, 0)', hlOff.color);
  check('关掉后着色层被清空（不会在滚动时露出来）', hlOff.empty === true);
  check('开关状态写进 localStorage', hlOff.pressed === 'false' && hlOff.stored === '0', hlOff.stored);

  await cdp.eval(`document.getElementById('ed-hl-btn').click()`);
  await sleep(80);
  check('再点一次恢复着色', (await cdp.eval(`document.querySelectorAll('#ed-hl-code .hl-k').length > 0`)) === true);

  /* 长行横向滚动时着色层必须跟着走（只同步纵向会让第一个长行之后全错位） */
  await cdp.eval(`(() => {
    const ta = document.getElementById('ed-text');
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  })()`);
  await cdp.send('Input.insertText', { text: `const long = "${'x'.repeat(240)}";\n` });
  await sleep(120);
  await cdp.eval(`(() => {
    const ta = document.getElementById('ed-text');
    ta.scrollLeft = 100;
    ta.scrollTop = 20;
  })()`);
  await sleep(80);
  const scrolled = await cdp.eval(`({
    left: document.getElementById('ed-text').scrollLeft,
    top: document.getElementById('ed-text').scrollTop,
    hl: document.getElementById('ed-hl-code').style.transform,
    gutter: document.getElementById('ed-nums').style.transform,
  })`);
  check('长行真的产生了横向滚动', scrolled.left > 0, String(scrolled.left));
  check('着色层跟着横向+纵向滚动', scrolled.hl === `translate(${-scrolled.left}px, ${-scrolled.top}px)`,
    `${scrolled.hl} @ ${scrolled.left},${scrolled.top}`);
  check('行号槽仍只跟纵向', scrolled.gutter === `translateY(${-scrolled.top}px)`, scrolled.gutter);

  await cdp.eval(`document.getElementById('ed-close').click()`);
  await cdp.until(`!document.getElementById('confirm-modal').hidden`, 5000);
  await cdp.eval(`document.getElementById('confirm-ok').click()`);
  await waitEditor(false);

  /* ── 9. 新建文件：保存前不落盘，保存后才出现 ── */
  const ctrlS = async () => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await cdp.send('Input.dispatchKeyEvent', {
        type, modifiers: 2, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, nativeVirtualKeyCode: 83,
      });
    }
  };
  const openNew = async (name) => {
    await cdp.eval(`document.getElementById('f-newfile').click()`);
    await cdp.until(`document.getElementById('newfile-modal').hidden === false`, 5000);
    await cdp.eval(`(() => {
      const i = document.getElementById('nf-name');
      i.focus();
      i.value = '';
    })()`);
    await cdp.send('Input.insertText', { text: name });
    await cdp.eval(`document.getElementById('nf-ok').click()`);
  };

  const NEW_PATH = `${HOME}/新建.conf`;
  await openNew('新建.conf');
  await waitEditor(true);
  const fresh = await cdp.eval(`({
    name: document.getElementById('ed-name').textContent,
    path: document.getElementById('ed-path').textContent,
    value: document.getElementById('ed-text').value,
    meta: document.getElementById('ed-meta').textContent,
    msg: document.getElementById('ed-msg').textContent,
    saveDisabled: document.getElementById('ed-save').disabled,
    lang: window.FileEditor.lang,
    isNew: window.FileEditor.isNew,
  })`);
  check('新建后进入编辑器，路径是当前目录 + 文件名', fresh.path === NEW_PATH && fresh.name === '新建.conf', fresh.path);
  check('新文件是空的，还没写进远端', fresh.value === '' && nodeAt(NEW_PATH) === undefined);
  check('空的新文件也允许直接保存', fresh.saveDisabled === false);
  check('按扩展名认出语言', fresh.lang === 'ini', fresh.lang);
  check('状态栏按新文件显示（0 B / 644）', /0 B/.test(fresh.meta) && /644/.test(fresh.meta), fresh.meta);
  check('提示"保存后才写入远端"', /保存后/.test(fresh.msg), fresh.msg);

  await cdp.eval(`(() => {
    const ta = document.getElementById('ed-text');
    ta.focus();
    ta.setSelectionRange(0, 0);
  })()`);
  await cdp.send('Input.insertText', { text: 'server_name 新站;\n' });
  await ctrlS();
  await cdp.until(`/已创建/.test(document.getElementById('ed-msg').textContent)`, 10000);
  check('Ctrl+S 后远端才真的出现这个文件', remoteText(NEW_PATH) === 'server_name 新站;\n',
    JSON.stringify(remoteText(NEW_PATH)));
  check('新文件权限 644（不被 umask 削掉）', ((nodeAt(NEW_PATH).mode & 0o777).toString(8)) === '644',
    (nodeAt(NEW_PATH).mode & 0o777).toString(8));
  check('保存后不再处于"新建"状态', (await cdp.eval(`window.FileEditor.isNew`)) === false);
  await cdp.until(`!!document.querySelector('#f-rows tr.is-sel .flabel')`, 5000);
  check('列表里新文件被自动选中', (await cdp.eval(`document.querySelector('#f-rows tr.is-sel .flabel').textContent`)) === '新建.conf');

  /* ── 10. 新建撞名：默认不覆盖，明确点"仍然覆盖"才动 ── */
  await cdp.eval(`document.getElementById('ed-close').click()`);
  await waitEditor(false);
  await openNew('新建.conf');
  await waitEditor(true);
  await cdp.eval(`(() => {
    const ta = document.getElementById('ed-text');
    ta.focus();
    ta.setSelectionRange(0, 0);
  })()`);
  await cdp.send('Input.insertText', { text: '覆盖后\n' });
  await cdp.eval(`document.getElementById('ed-save').click()`);
  await cdp.until(`document.getElementById('ed-conflict').hidden === false`, 8000);
  const dup = await cdp.eval(`({
    text: document.getElementById('ed-conflict-text').textContent,
    reloadHidden: document.getElementById('ed-reload2').hidden,
    local: document.getElementById('ed-text').value,
  })`);
  check('撞名时提示"已经存在"而不是静默覆盖', /已经存在/.test(dup.text), dup.text.slice(0, 40));
  check('撞名时不给"重新加载"（新文件没有版本可重载）', dup.reloadHidden === true);
  check('撞名被拒时本地内容仍在', dup.local === '覆盖后\n');
  check('撞名被拒时远端原文件没动', remoteText(NEW_PATH) === 'server_name 新站;\n', JSON.stringify(remoteText(NEW_PATH)));

  await cdp.eval(`document.getElementById('ed-force').click()`);
  await cdp.until(`document.getElementById('ed-conflict').hidden === true
    && /已创建|已保存/.test(document.getElementById('ed-msg').textContent)`, 10000);
  check('点「仍然覆盖」后内容被替换', remoteText(NEW_PATH) === '覆盖后\n', JSON.stringify(remoteText(NEW_PATH)));

  /* ── 11. 非法文件名就地报错；取消不留下空文件 ── */
  await cdp.eval(`document.getElementById('ed-close').click()`);
  await waitEditor(false);
  await cdp.eval(`document.getElementById('f-newfile').click()`);
  await cdp.until(`document.getElementById('newfile-modal').hidden === false`, 5000);
  const dirHint = await cdp.eval(`document.getElementById('nf-dir').textContent`);
  check('新建弹窗显示当前目录', dirHint === HOME, dirHint);
  const nfShot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', '18-newfile.png'), Buffer.from(nfShot.data, 'base64'));
  await cdp.eval(`(() => {
    const i = document.getElementById('nf-name');
    i.focus();
    i.value = 'a/b';
  })()`);
  await cdp.eval(`document.getElementById('nf-ok').click()`);
  await sleep(80);
  const bad = await cdp.eval(`({
    modal: document.getElementById('newfile-modal').hidden === false,
    err: document.getElementById('nf-err').textContent,
    editor: document.getElementById('editor-modal').hidden === true,
  })`);
  check('文件名带 / 就地报错，不打开编辑器', bad.modal && bad.editor && /不能包含/.test(bad.err), bad.err);

  for (const type of ['rawKeyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', {
      type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
    });
  }
  await cdp.until(`document.getElementById('newfile-modal').hidden`, 5000);
  check('Esc 关掉新建弹窗，且没有连带关掉别的东西',
    (await cdp.eval(`document.getElementById('editor-modal').hidden`)) === true);

  await openNew('幽灵.txt');
  await waitEditor(true);
  await cdp.eval(`document.getElementById('ed-close').click()`);
  await waitEditor(false);
  check('建了又取消：远端不会留下空文件', nodeAt(`${HOME}/幽灵.txt`) === undefined);

  /* 无扩展名 → 纯文本：高亮按钮该禁用，而不是假装能着色 */
  await openNew('notes');
  await waitEditor(true);
  const plainFile = await cdp.eval(`({
    lang: window.FileEditor.lang,
    disabled: document.getElementById('ed-hl-btn').disabled,
    noHl: document.getElementById('ed-code').classList.contains('no-hl'),
    meta: document.getElementById('ed-meta').textContent,
  })`);
  check('无扩展名文件按纯文本处理', plainFile.lang === 'plain' && plainFile.noHl === true, plainFile.lang);
  check('纯文本时高亮按钮禁用并说明原因', plainFile.disabled === true);
  await cdp.eval(`document.getElementById('ed-close').click()`);
  await waitEditor(false);

  /* 收尾截图：开一个真文件，让着色层出现在画面里 */
  await openFile('app.js');
  await waitEditor(true);
  await sleep(200);

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', '16-editor.png'), Buffer.from(shot.data, 'base64'));
  const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(ROOT, 'shots', '17-highlight.png'), Buffer.from(shot2.data, 'base64'));

  check('控制台无报错', cdp.logs.length === 0, cdp.logs.join(' | '));
  if (cdp.logs.length) console.log('\n--- 控制台 ---\n' + cdp.logs.join('\n'));

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(failed.length === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed.length} 项失败 / 共 ${results.length} 项`);
  if (failed.length) {
    console.log('\n--- app log ---\n' + app.log.slice(-1500));
    for (const f of failed) console.log(`  ✗ ${f.name}`);
  }
  console.log('截图：shots/16-editor.png');

  chrome.kill();
  app.kill();
  ssh.server.close();
  await sleep(300);
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Chrome 还在写 Crashpad */ }
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e.stack || e.message);
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  await sleep(500);
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
