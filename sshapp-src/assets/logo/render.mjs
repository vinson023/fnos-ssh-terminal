/* 把 assets/logo/*.svg 渲染成多尺寸 PNG（应用中心 / 桌面 / favicon / 关于页）。
 *
 * 为什么要走浏览器：SVG 里的渐变、圆角、描边圆头都由 Chrome 渲染，
 * 和最终在应用里看到的一致；用别的转换器容易在圆头描边上出现半像素缺口。
 *
 * 用法：node assets/logo/render.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CDP, launchChrome } from '../../scripts/cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'png');
const SIZES = [512, 256, 128, 64, 32];
// 横版 lockup 不按正方形导出：它能用的地方是"关于页/文档配图"，只需要原始尺寸
const LOCKUP = [[1120, 300]];

const files = fs.readdirSync(HERE).filter((f) => f.endsWith('.svg')).sort();

const { child, url } = await launchChrome({
  port: 9351,
  profile: path.join(os.tmpdir(), `sshapp-logo-${Date.now()}`),
  width: 512,
  height: 512,
});
const cdp = new CDP(url);
await cdp.open();
await cdp.send('Page.enable');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 512, height: 512, deviceScaleFactor: 1, mobile: false });
// 必须显式把默认背景设为透明：Page.captureScreenshot 不接受 omitBackground
// （那是 Puppeteer 的封装参数，CDP 层会被直接忽略），不设的话圆角外会被填成不透明白色，
// 放到深色桌面上就是一圈白边。
await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });

fs.mkdirSync(OUT, { recursive: true });
for (const f of files) {
  const name = f.replace(/\.svg$/, '');
  const svg = fs.readFileSync(path.join(HERE, f), 'utf8');
  const html = `<html><body style="margin:0;background:transparent">
    <img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}"
         style="display:block;width:100vw;height:100vh" /></body></html>`;
  await cdp.send('Page.navigate', { url: `data:text/html;base64,${Buffer.from(html).toString('base64')}` });
  await new Promise((r) => setTimeout(r, 260));
  const sizes = name.startsWith('lockup') ? LOCKUP : SIZES.map((s) => [s, s]);
  for (const [w, h] of sizes) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await new Promise((r) => setTimeout(r, 120));
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const suffix = w === h ? String(w) : `${w}x${h}`;
    fs.writeFileSync(path.join(OUT, `${name}-${suffix}.png`), Buffer.from(shot.data, 'base64'));
  }
  console.log(`rendered ${name}`);
}
child.kill();
process.exit(0);
