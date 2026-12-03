// 无头 Chrome + CDP 的小工具（开发期 UI 验证用，不进产物）。
//
// 为什么值得单独抽出来：UI 里"点了没反应""排版塌了"只有真渲染才看得见，
// 而这些代码跟被测功能无关，散在每个脚本里只会互相抄坏。
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.logs = [];
  }

  async open() {
    await new Promise((res, rej) => { this.ws.on('open', res); this.ws.on('error', rej); });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      // 只收"页面自己报出来的错"，网络 404 之类不算（文件面板本来就会探测）
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.logs.push((msg.params.args || []).map((a) => a.value || a.description).join(' '));
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.logs.push(msg.params.exceptionDetails?.exception?.description || 'exception');
      }
    });
  }

  send(method, params = {}) {
    const id = (this.id += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 20000);
    });
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval 失败');
    return r.result?.value;
  }

  /** 等某个 JS 表达式返回真值；比 sleep 稳，也不会白等 */
  async until(expr, ms = 8000, step = 100) {
    const t0 = Date.now();
    for (;;) {
      if (await this.eval(expr).catch(() => false)) return true;
      if (Date.now() - t0 > ms) throw new Error(`等待超时：${expr}`);
      await sleep(step);
    }
  }
}

export async function launchChrome({ port = 9333, profile, width = 1440, height = 900 } = {}) {
  const exe = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const child = spawn(exe, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  for (let i = 0; i < 60; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) return { child, url: page.webSocketDebuggerUrl };
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('Chrome 未就绪（可用 CHROME_PATH 指定路径）');
}
