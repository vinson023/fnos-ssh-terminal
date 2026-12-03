// 语法高亮纯函数测试（离线、零依赖）。
//
// 高亮器是纯函数（文本进、HTML 出），所以不需要起浏览器：读文件、在 vm 里
// 给一个假 window，直接断言输出。真正的"眼睛看到的效果"由 shot-editor.mjs
// 的无头截图负责，这里只保证两件要命的事：
//   ① **内容不能被改变**——去掉标签再反转义必须逐字等于原文；
//   ② **不能注入**——远端文件里写 <img onerror> 必须变成实体，不能成为标签。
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

const sandbox = { window: {} };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(SRC, 'frontend/highlight.js'), 'utf8'), sandbox, {
  filename: 'highlight.js',
});
const H = sandbox.window.Highlight;

/** 去掉我们自己的 span，反转义，得到"用户看到的字符" */
function plain(html) {
  return html
    .replace(/<span class="hl-[a-z]">/g, '')
    .replace(/<\/span>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 某个 class 覆盖到的文本片段 */
function tokens(html, cls) {
  const re = new RegExp(`<span class="hl-${cls}">([\\s\\S]*?)</span>`, 'g');
  const out = [];
  let m = re.exec(html);
  while (m) {
    out.push(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    m = re.exec(html);
  }
  return out;
}

console.log('语言识别：');
{
  const cases = [
    ['/home/u/app.js', 'js'],
    ['/etc/nginx/nginx.conf', 'ini'],
    ['/home/u/.bashrc', 'sh'],
    ['/home/u/README.md', 'md'],
    ['/srv/docker-compose.yml', 'yaml'],
    ['/etc/systemd/system/x.service', 'ini'],
    ['/home/u/.env', 'ini'],
    ['/home/u/script.PY', 'py'],
    ['/var/www/index.html', 'html'],
    ['/home/u/style.scss', 'css'],
    ['/home/u/db.sql', 'sql'],
    ['/home/u/bin.dat', 'plain'],
    ['/home/u/Makefile', 'sh'],
    ['/home/u/Dockerfile', 'sh'],
    ['/home/u/id_rsa', 'plain'],
    ['/home/u/v1.2.3', 'plain'],
  ];
  for (const [p, want] of cases) {
    check(`${p} → ${want}`, H.langFor(p) === want, H.langFor(p));
  }
}

console.log('\n内容不变（最强的性质）：');
{
  const samples = [
    ['js', 'const url = "http://a/b"; // 注释\nfunction f(x) { return x + 1; }\n'],
    ['sh', '#!/bin/bash\nif [ -f "$HOME/.x" ]; then echo "ok"; fi\n'],
    ['yaml', 'server:\n  name: x  # 名字\n  ports:\n    - 80\n'],
    ['ini', '[main]\nkey = value\n; 注释\n'],
    ['py', 'def f(x):\n    """doc"""\n    return x  # 注释\n'],
    ['html', '<div class="a">文字 &amp; 符号</div>\n'],
    ['css', '.a:hover { color: #fff; --x: 1px; }\n'],
    ['md', '# 标题\n\n- 列表\n\n`code` 与 **粗体**\n'],
    ['sql', 'SELECT * FROM t WHERE a = \'x\'; -- 注释\n'],
    ['plain', '任意 <文本> & 符号\n第二行\n'],
  ];
  for (const [lang, text] of samples) {
    const out = H.render(text, lang);
    check(`${lang}：去掉标签后与原文逐字相同`, plain(out) === text,
      JSON.stringify(plain(out).slice(0, 40)));
  }
  // 中文、emoji、组合字符都不能被拆坏
  const uni = '名称=测试🚀\u0301\n第二行\n';
  check('多字节/emoji/组合字符不被破坏', plain(H.render(uni, 'ini')) === uni);
}

console.log('\n注入防护：');
{
  const evil = '<img src=x onerror="alert(1)">';
  const html = H.render(evil, 'html');
  check('不产生真实标签（没有裸 <img）', !html.replace(/<span[^>]*>|<\/span>/g, '').includes('<img'), html.slice(0, 80));
  check('尖括号被转义成实体', html.includes('&lt;img') && !html.includes('<img'), html.slice(0, 60));

  const js = H.render('const s = "</script><script>alert(1)</script>";', 'js');
  check('JS 字符串里的 </script> 也只是文本', !js.includes('</script>'), js.slice(0, 80));

  const amp = H.render('a && b & c', 'js');
  check('& 被转义（不会带出实体歧义）', amp.includes('&amp;&amp;') && plain(amp) === 'a && b & c', amp);
}

console.log('\n分词正确性：');
{
  const js = H.render('const u = "http://x"; // 真注释', 'js');
  check('字符串里的 // 不被当成注释', tokens(js, 'c').length === 1 && tokens(js, 'c')[0] === '// 真注释',
    JSON.stringify(tokens(js, 'c')));
  check('关键字 const 被标记', tokens(js, 'k').includes('const'), JSON.stringify(tokens(js, 'k')));
  check('字符串整体保留（含 URL）', tokens(js, 's')[0] === '"http://x"', JSON.stringify(tokens(js, 's')));

  const tpl = H.render('const t = `a ${b} c`;', 'js');
  check('模板字符串整段算字符串', tokens(tpl, 's')[0] === '`a ${b} c`', JSON.stringify(tokens(tpl, 's')));

  const block = H.render('/* 多行\n注释 */\nconst a = 1;', 'js');
  check('块注释跨行', tokens(block, 'c')[0] === '/* 多行\n注释 */', JSON.stringify(tokens(block, 'c')));
  check('数字被标记', tokens(block, 'n').includes('1'), JSON.stringify(tokens(block, 'n')));

  const sh = H.render('# 注释\necho "$HOME" $USER # 尾注', 'sh');
  // 引号内的 $HOME 整体算字符串（下面的断言），引号外才单独标成变量
  check('Shell 变量被标记', tokens(sh, 'v').includes('$USER'), JSON.stringify(tokens(sh, 'v')));
  check('引号外的 $VAR 也标记', tokens(H.render('cd $HOME/x', 'sh'), 'v').includes('$HOME'),
    JSON.stringify(tokens(H.render('cd $HOME/x', 'sh'), 'v')));
  check('引号里的 $ 仍算变量（不该吞掉字符串）', tokens(sh, 's').includes('"$HOME"'), JSON.stringify(tokens(sh, 's')));
  check('Shell 注释两处都识别', tokens(sh, 'c').length === 2 && tokens(sh, 'c')[0].trim() === '# 注释',
    JSON.stringify(tokens(sh, 'c')));

  const yml = H.render('name: value # 注释\n- item', 'yaml');
  check('YAML 键与注释分开', tokens(yml, 'k')[0] === 'name' && tokens(yml, 'c')[0] === '# 注释',
    `${JSON.stringify(tokens(yml, 'k'))} ${JSON.stringify(tokens(yml, 'c'))}`);

  const ini = H.render('[main]\nkey=1', 'ini');
  check('INI 段名单独着色', tokens(ini, 'm')[0] === '[main]', JSON.stringify(tokens(ini, 'm')));
  check('INI 键名单独着色', tokens(ini, 'k')[0] === 'key', JSON.stringify(tokens(ini, 'k')));

  const py = H.render('@deco\ndef f(x):\n    return None', 'py');
  check('Python 装饰器', tokens(py, 'm')[0] === '@deco', JSON.stringify(tokens(py, 'm')));
  check('Python 关键字 def/return/None', ['def', 'return', 'None'].every((k) => tokens(py, 'k').includes(k)),
    JSON.stringify(tokens(py, 'k')));

  const sql = H.render('select * from t', 'sql');
  check('SQL 关键字不区分大小写', tokens(sql, 'k').includes('select') && tokens(sql, 'k').includes('from'),
    JSON.stringify(tokens(sql, 'k')));

  const md = H.render('# 标题\n`code`', 'md');
  check('Markdown 标题与行内代码', tokens(md, 'h')[0] === '# 标题' && tokens(md, 's')[0] === '`code`',
    `${JSON.stringify(tokens(md, 'h'))} ${JSON.stringify(tokens(md, 's'))}`);
}

console.log('\n边界：');
{
  check('空字符串不炸', H.render('', 'js') === '', JSON.stringify(H.render('', 'js')));
  check('未知语言退化为转义', H.render('<b>x</b>', 'nope') === '&lt;b&gt;x&lt;/b&gt;', H.render('<b>x</b>', 'nope'));
  check('未闭合字符串不吞掉整篇', plain(H.render('const a = "x\ny = 1', 'js')) === 'const a = "x\ny = 1');
  check('单个反斜杠不炸', plain(H.render('a \\ b', 'js')) === 'a \\ b');

  // 200KB 是前端允许着色的上限，超了就自动关。这里确认这个量级不会卡死。
  const big = `${'const x = 1; // c\n'.repeat(10000)}`;
  const t0 = Date.now();
  const out = H.render(big, 'js');
  const ms = Date.now() - t0;
  check(`200KB 渲染在 1.5s 内（实测 ${ms}ms）`, ms < 1500, `${big.length} 字符`);
  check('大文件内容仍然完整', plain(out) === big, `${plain(out).length}/${big.length}`);
}

const failed = results.filter((r) => !r.ok).length;
console.log('');
console.log(failed === 0 ? `结果：全部通过（${results.length} 项）` : `结果：${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
