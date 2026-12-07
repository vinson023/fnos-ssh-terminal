// 打包前的架构守卫：package 里不允许出现任何与 CPU 架构绑定的文件。
//
// 为什么需要：manifest 是 platform=all，同一个 .fpk 要能在 x86_64 与 arm64 的 fnOS 上装。
// 只要混进一个 .node / ELF / PE / Mach-O，包在另一种架构上就是"能装、不能跑"，
// 而且这种错误只在用户机器上暴露。所以宁可构建时失败。
//
// 用法：node scripts/check-arch.mjs <待检查目录>
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
if (!root || !fs.existsSync(root)) {
  console.error('用法：node scripts/check-arch.mjs <目录>');
  process.exit(2);
}

// 后缀本身就能判定的
const BAD_EXT = new Set(['.node', '.so', '.dylib', '.dll', '.exe', '.a', '.o']);

// magic → 名称。ELF 覆盖 x86/ARM 等所有 Unix 可执行文件；
// PE 是 Windows 的；Mach-O 是 macOS 的（大小端各两种）。
const MAGICS = [
  ['7f454c46', 'ELF'],
  ['4d5a', 'PE'],
  ['feedface', 'Mach-O'],
  ['feedfacf', 'Mach-O'],
  ['cafebabe', 'Mach-O'],
  ['cefaedfe', 'Mach-O'],
  ['cffaedfe', 'Mach-O'],
];

function kindOf(file) {
  const ext = path.extname(file).toLowerCase();
  if (BAD_EXT.has(ext)) return `后缀 ${ext}`;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(4);
    const n = fs.readSync(fd, buf, 0, 4, 0);
    if (n < 4) return null;
    const hex = buf.toString('hex');
    const hit = MAGICS.find(([m]) => hex.startsWith(m));
    return hit ? hit[1] : null;
  } catch {
    return null; // 读不了（权限/软链）就不判，交给后面的测试
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const bad = [];
let total = 0;

(function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue; // .bin 里全是软链，跳过
    if (ent.isDirectory()) {
      walk(p);
      continue;
    }
    if (!ent.isFile()) continue;
    total++;
    const kind = kindOf(p);
    if (kind) bad.push(`${p}（${kind}）`);
  }
})(root);

if (bad.length) {
  console.error('ERROR: 发现架构相关文件，违反 platform=all：');
  for (const b of bad) console.error(`  ${b}`);
  process.exit(1);
}
console.log(`    OK：扫描 ${total} 个文件，0 个架构相关二进制`);
