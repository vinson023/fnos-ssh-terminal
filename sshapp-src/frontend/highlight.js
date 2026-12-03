/* 语法高亮（M4-05 续）。
 *
 * 为什么自己写：项目没有构建步骤，也不该为一个弹窗拉进几百 KB 的 Prism/Shiki。
 * 需求只有"配置文件、脚本、日志片段看着不那么糊"，用一组正则足够，出错的代价
 * 也只是某个词没上色，不会像编辑器内核那样把内容改坏。
 *
 * 输出是 HTML 字符串，**每一个 token 都经过转义**——远端文件里写
 * `<img src=x onerror=...>` 是家常便饭，着色层绝不能把它当标签插进 DOM。
 * 测试里专门有一条喂这种内容。
 *
 * 匹配策略：每种语言把规则拼成一个带命名分组的大正则，一次线性扫描。
 * 顺序即优先级（注释 > 字符串 > 关键字 > 数字 > 函数名），因为正则在当前位置
 * 只会选中第一个能匹配的分支，所以 `"// 不是注释"` 不会被当成注释切开。
 */
'use strict';

window.Highlight = (() => {
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ESC[c]);

  /* ── 语言定义 ─────────────────────────────
   * 每条规则是 [class, 正则片段]，片段里只能用非捕获组 (?:...)。
   */
  const RULES = {
    js: [
      ['c', String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/`],
      ['s', String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\`(?:[^\`\\]|\\.)*\``],
      ['k', String.raw`\b(?:const|let|var|function|return|if|else|for|while|do|switch|case|default|break|continue|new|class|extends|super|this|typeof|instanceof|in|of|try|catch|finally|throw|async|await|yield|import|export|from|delete|void|static|get|set|true|false|null|undefined|NaN|Infinity)\b`],
      ['n', String.raw`\b(?:0[xXbBoO][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b`],
      ['f', String.raw`\b[A-Za-z_$][\w$]*(?=\s*\()`],
      ['p', String.raw`\b[A-Za-z_$][\w$]*(?=\s*:)`],
    ],
    sh: [
      ['m', String.raw`^#![^\n]*`],
      ['c', String.raw`(?:^|\s)#[^\n]*`],
      ['s', String.raw`"(?:[^"\\]|\\.)*"|'[^']*'`],
      ['v', String.raw`\$\{[^}\n]*\}|\$[A-Za-z_][\w]*|\$[0-9@*#?$!-]`],
      ['k', String.raw`\b(?:if|then|else|elif|fi|for|while|until|do|done|case|esac|function|in|return|local|export|readonly|source|alias|unset|shift|trap|exit|break|continue|select|time)\b`],
      ['b', String.raw`\b(?:echo|printf|read|cd|pwd|ls|cp|mv|rm|mkdir|rmdir|chmod|chown|cat|grep|sed|awk|curl|wget|tar|gzip|gunzip|ssh|scp|rsync|systemctl|journalctl|service|docker|kubectl|git|npm|npx|node|python3?|pip3?|apt|apt-get|yum|dnf|sudo|su|test|set|find|xargs|sort|uniq|head|tail|wc|tee|kill|ps|df|du|ln|touch|which|hostname|date|sleep|wait|exec|eval)\b`],
      ['n', String.raw`\b\d+\b`],
    ],
    yaml: [
      ['c', String.raw`#[^\n]*`],
      ['m', String.raw`^[ \t]*-{3,}[ \t]*$`],
      ['k', String.raw`^[ \t-]*[\w.$/-]+(?=[ \t]*:(?:\s|$))`],
      ['s', String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*'`],
      ['b', String.raw`\b(?:true|false|null|yes|no|on|off)\b|~`],
      ['v', String.raw`[*&][\w-]+`],
      ['n', String.raw`\b-?\d+(?:\.\d+)?\b`],
    ],
    ini: [
      ['c', String.raw`^[ \t]*[#;][^\n]*`],
      ['m', String.raw`^[ \t]*\[[^\]\n]*\]`],
      ['k', String.raw`^[ \t]*[\w.$-]+(?=[ \t]*[=:])`],
      ['s', String.raw`"(?:[^"\\\n]|\\.)*"|'[^'\n]*'`],
      ['b', String.raw`\b(?:true|false|yes|no|on|off)\b`],
      ['n', String.raw`\b\d+(?:\.\d+)?\b`],
    ],
    py: [
      ['c', String.raw`#[^\n]*`],
      ['s', String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`],
      ['m', String.raw`@[\w.]+`],
      ['k', String.raw`\b(?:def|class|return|if|elif|else|for|while|in|not|and|or|is|None|True|False|import|from|as|with|try|except|finally|raise|pass|break|continue|lambda|global|nonlocal|yield|assert|del|async|await|self|cls)\b`],
      ['b', String.raw`\b(?:print|len|range|str|int|float|list|dict|set|tuple|open|enumerate|zip|map|filter|sum|min|max|sorted|isinstance|super|type|repr|format|input|getattr|setattr|hasattr)\b`],
      ['n', String.raw`\b(?:0[xXbBoO][0-9a-fA-F]+|\d+(?:\.\d+)?)\b`],
      ['f', String.raw`\b[A-Za-z_]\w*(?=\s*\()`],
    ],
    html: [
      ['c', String.raw`<!--[\s\S]*?-->`],
      ['m', String.raw`<!DOCTYPE[^>\n]*>`],
      ['t', String.raw`<\/?[A-Za-z][\w:.-]*`],
      ['a', String.raw`\b[A-Za-z_:][\w:.-]*(?=[ \t]*=)`],
      ['s', String.raw`"[^"\n]*"|'[^'\n]*'`],
      ['e', String.raw`&[#\w]+;`],
    ],
    css: [
      ['c', String.raw`\/\*[\s\S]*?\*\/`],
      ['s', String.raw`"[^"\n]*"|'[^'\n]*'`],
      ['m', String.raw`@[\w-]+`],
      ['k', String.raw`--[\w-]+|-?[A-Za-z][\w-]*(?=[ \t]*:(?!:))`],
      ['n', String.raw`#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|vmin|vmax|s|ms|deg|fr|ch|pt|ex)?\b`],
      ['f', String.raw`\b[\w-]+(?=\()`],
    ],
    md: [
      ['m', String.raw`^[ \t]*\`\`\`[^\n]*`],
      ['h', String.raw`^#{1,6}[^\n]*`],
      ['c', String.raw`^[ \t]*>[^\n]*`],
      ['s', String.raw`\`[^\`\n]+\``],
      ['k', String.raw`\*\*[^*\n]+\*\*|__[^_\n]+__`],
      ['e', String.raw`\[[^\]\n]*\]\([^)\n]*\)`],
      ['v', String.raw`^[ \t]*(?:[-*+]|\d+\.)(?=\s)`],
    ],
    sql: [
      ['c', String.raw`--[^\n]*|\/\*[\s\S]*?\*\/`],
      ['s', String.raw`'(?:[^']|'')*'|"(?:[^"]|"")*"`],
      ['k', String.raw`\b(?:select|from|where|insert|into|values|update|set|delete|create|table|alter|drop|index|view|join|left|right|inner|outer|full|on|group|by|order|having|limit|offset|as|and|or|not|null|is|in|like|ilike|between|distinct|union|all|case|when|then|else|end|primary|key|foreign|references|default|unique|begin|commit|rollback|transaction|if|exists|asc|desc)\b`],
      ['b', String.raw`\b(?:count|sum|avg|min|max|coalesce|nullif|now|date|lower|upper|length|substring|cast|jsonb?_\w+)\b`],
      ['n', String.raw`\b\d+(?:\.\d+)?\b`],
    ],
  };

  // SQL 关键字不区分大小写。单独一项配置，避免给所有语言都加 i（那会让 JS 的 k
  // 规则把 IF/ELSE 也点亮，虽然无害但没必要）。
  const FLAGS = { sql: 'gmi' };

  const LABELS = {
    js: 'JavaScript', sh: 'Shell', yaml: 'YAML', ini: 'INI', py: 'Python',
    html: 'HTML/XML', css: 'CSS', md: 'Markdown', sql: 'SQL', plain: '纯文本',
  };

  /* ── 扩展名 → 语言 ──────────────────────── */

  const BY_EXT = {
    js: ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'json', 'jsonc', 'json5', 'vue'],
    sh: ['sh', 'bash', 'zsh', 'fish', 'ksh', 'profile', 'bashrc', 'zshrc', 'mk'],
    yaml: ['yml', 'yaml'],
    ini: ['ini', 'conf', 'cfg', 'cnf', 'toml', 'env', 'properties', 'service', 'desktop', 'repo', 'list'],
    py: ['py', 'pyi', 'pyw'],
    html: ['html', 'htm', 'xml', 'svg', 'xhtml', 'plist'],
    css: ['css', 'scss', 'sass', 'less'],
    md: ['md', 'markdown', 'mdx'],
    sql: ['sql'],
  };

  const EXT_TO_LANG = (() => {
    const m = new Map();
    for (const [lang, exts] of Object.entries(BY_EXT)) for (const e of exts) m.set(e, lang);
    return m;
  })();

  /**
   * 按文件名猜语言。猜错的代价只是配色不理想，所以这里宁可用文件名特征，
   * 也不去读内容做统计——那会把打开文件变成两次 IO。
   */
  function langFor(path) {
    const name = String(path || '').split('/').pop().toLowerCase();
    if (!name) return 'plain';
    if (name === 'dockerfile' || name.startsWith('dockerfile.')) return 'sh';
    if (name === 'makefile' || name === 'gnumakefile') return 'sh';
    if (name === 'nginx.conf' || name === 'redis.conf' || name === 'my.cnf') return 'ini';
    if (name === 'ssh_config' || name === 'config' || name === 'hosts') return 'ini';
    if (name === '.env' || name.startsWith('.env.')) return 'ini';
    if (name.startsWith('.bash') || name.startsWith('.profile') || name.startsWith('.zsh')) return 'sh';
    const dot = name.lastIndexOf('.');
    if (dot <= 0) return 'plain';
    return EXT_TO_LANG.get(name.slice(dot + 1)) || 'plain';
  }

  /* ── 渲染 ───────────────────────────────── */

  const compiled = new Map();

  function compile(lang) {
    if (compiled.has(lang)) return compiled.get(lang);
    const rules = RULES[lang];
    if (!rules) {
      compiled.set(lang, null);
      return null;
    }
    const src = rules.map(([, re], i) => `(?<g${i}>${re})`).join('|');
    const spec = { regex: new RegExp(src, FLAGS[lang] || 'gm'), classes: rules.map(([c]) => c) };
    compiled.set(lang, spec);
    return spec;
  }

  function render(text, lang = 'plain') {
    const src = String(text ?? '');
    const spec = compile(lang);
    if (!spec) return esc(src);

    const re = spec.regex;
    re.lastIndex = 0;
    let out = '';
    let last = 0;
    let m = re.exec(src);
    while (m) {
      // 零宽匹配会让 lastIndex 原地踏步，直接跳过，别把页面锁死
      if (m[0] === '') {
        re.lastIndex += 1;
        m = re.exec(src);
        continue;
      }
      if (m.index > last) out += esc(src.slice(last, m.index));
      let cls = null;
      if (m.groups) {
        for (const key of Object.keys(m.groups)) {
          if (m.groups[key] !== undefined) {
            cls = spec.classes[Number(key.slice(1))];
            break;
          }
        }
      }
      out += `<span class="hl-${cls || 'p'}">${esc(m[0])}</span>`;
      last = m.index + m[0].length;
      m = re.exec(src);
    }
    out += esc(src.slice(last));
    return out;
  }

  return { render, langFor, label: (l) => LABELS[l] || LABELS.plain, languages: () => Object.keys(RULES) };
})();
