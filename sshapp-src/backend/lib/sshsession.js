// SSH 会话：由 NAS 上的 Node 进程发起并持有。浏览器只通过 WS 收发字节流。
import { Client } from 'ssh2';
import { randomBytes } from 'node:crypto';
import iconv from 'iconv-lite';
import { fingerprint } from './hostkey.js';

export class SshError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

/**
 * 只建立 SSH 连接，不打开 shell。用于跳板机（拿到 Client 后 forwardOut）。
 * @returns {Promise<{client: Client, hostKey: string|null}>}
 */
export async function connectClient(opts) {
  const {
    host, port = 22, username, password, privateKey, passphrase,
    knownHosts, trust = false, sock = null,
  } = opts;

  const client = new Client();
  let captured = null;

  const ready = new Promise((resolve, reject) => {
    client.once('ready', resolve);
    client.once('error', reject);
  });

  const cfg = {
    username,
    password: password || undefined,
    privateKey: privateKey || undefined,
    passphrase: passphrase || undefined,
    readyTimeout: 20000,
    keepaliveInterval: 15000,
    keepaliveCountMax: 3,
    hostVerifier: (keyBlob, cb) => {
      captured = { blob: keyBlob, fp: fingerprint(keyBlob) };
      knownHosts
        .check(host, port, keyBlob)
        .then((r) => {
          if (r.status === 'known') return cb(true);
          if (r.status === 'unknown' && trust) return cb(true);
          cb(false);
        })
        .catch(() => cb(false));
    },
  };
  if (sock) cfg.sock = sock;
  else { cfg.host = host; cfg.port = port; }

  client.connect(cfg);

  try {
    await ready;
  } catch (e) {
    try { client.end(); } catch { /* ignore */ }
    if (captured) {
      const r = await knownHosts.check(host, port, captured.blob);
      if (r.status !== 'known') {
        throw new SshError(
          r.status === 'changed' ? 'SSH_HOSTKEY_CHANGED' : 'SSH_HOSTKEY_UNKNOWN',
          r.status === 'changed' ? '主机密钥已变更，需确认后才能连接' : '首次连接，需要确认主机密钥',
          { fingerprint: r.fingerprint, previous: r.previous, changed: r.status === 'changed' }
        );
      }
    }
    throw translateAuthError(e);
  }

  if (captured) await knownHosts.trust(host, port, captured.blob).catch(() => {});
  return { client, hostKey: captured?.fp || null };
}

/**
 * 打开一个 shell 会话。
 * @param {object} opts
 * @param {import('./hostkey.js').KnownHosts} opts.knownHosts
 * @param {boolean} opts.trust 首次连接时是否已由用户确认指纹
 * @param {string} opts.termType shell 请求的 TERM
 * @param {string} opts.encoding 服务器端编码（'' 表示 UTF-8）
 * @param {import('node:stream').Duplex} [opts.sock] 已经建好的传输（代理/跳板机）
 */
export async function openShell(opts) {
  const {
    host,
    port = 22,
    username,
    password,
    privateKey,
    passphrase,
    knownHosts,
    trust = false,
    cols = 120,
    rows = 32,
    termType = 'xterm-256color',
    encoding = '',
    sock = null,
    replayCap,
  } = opts;

  const client = new Client();
  let captured = null;

  const ready = new Promise((resolve, reject) => {
    client.once('ready', resolve);
    client.once('error', reject);
  });

  const cfg = {
    username,
    password: password || undefined,
    privateKey: privateKey || undefined,
    passphrase: passphrase || undefined,
    readyTimeout: 20000,
    keepaliveInterval: 15000,
    keepaliveCountMax: 3,
    hostVerifier: (keyBlob, cb) => {
      captured = { blob: keyBlob, fp: fingerprint(keyBlob) };
      knownHosts
        .check(host, port, keyBlob)
        .then((r) => {
          if (r.status === 'known') return cb(true);
          if (r.status === 'unknown' && trust) return cb(true);
          cb(false);
        })
        .catch(() => cb(false));
    },
  };

  if (sock) cfg.sock = sock;
  else { cfg.host = host; cfg.port = port; }

  client.connect(cfg);

  try {
    await ready;
  } catch (e) {
    // 若是被 hostVerifier 拒绝，转成可交互的结构化错误
    if (captured) {
      const r = await knownHosts.check(host, port, captured.blob);
      if (r.status !== 'known') {
        throw new SshError(
          r.status === 'changed' ? 'SSH_HOSTKEY_CHANGED' : 'SSH_HOSTKEY_UNKNOWN',
          r.status === 'changed' ? '主机密钥已变更，需确认后才能连接' : '首次连接，需要确认主机密钥',
          { fingerprint: r.fingerprint, previous: r.previous, changed: r.status === 'changed' }
        );
      }
    }
    throw translateAuthError(e);
  }

  if (captured) {
    await knownHosts.trust(host, port, captured.blob).catch(() => {});
  }

  const stream = await new Promise((resolve, reject) => {
    client.shell({ term: termType, cols, rows }, (err, s) => (err ? reject(err) : resolve(s)));
  });

  return new Session({
    id: `s_${randomBytes(6).toString('hex')}`,
    client,
    stream,
    hostKey: captured?.fp || null,
    encoding,
    replayCap: replayCap ?? undefined,
    cols,
    rows,
  });
}

/** 把 ssh2 的原始错误翻译成用户能看懂的话。 */
export function translateAuthError(e) {  const msg = String(e?.message || e);
  if (/All configured authentication methods failed/i.test(msg)) {
    return new SshError('SSH_AUTH_FAILED', '认证失败：用户名、密码或私钥不正确');
  }
  if (/Cannot parse privateKey|bad passphrase|no passphrase/i.test(msg)) {
    return new SshError('SSH_KEY_INVALID', '解析私钥失败：私钥格式不对或密码不正确');
  }
  if (/ECONNREFUSED/i.test(msg)) return new SshError('SSH_REFUSED', '连接被拒绝：端口没有开放 SSH 服务');
  if (/ETIMEDOUT|Timed out/i.test(msg)) return new SshError('SSH_TIMEOUT', '连接超时：请检查地址、端口和网络');
  if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) return new SshError('SSH_NXDOMAIN', '找不到主机：域名无法解析');
  return new SshError('SSH_CONNECT_FAILED', msg);
}

export class Session {
  constructor({ id, client, stream, hostKey, encoding = '', replayCap = 64 * 1024, cols = 120, rows = 32 }) {
    this.id = id;
    this.client = client;
    this.stream = stream;
    this.hostKey = hostKey;
    this.encoding = encoding || '';
    this.cols = cols;
    this.rows = rows;
    this.createdAt = Date.now();
    this.lastActive = Date.now();
    this.closed = false;
    this.view = null;
    this.detachedAt = null;
    this.paused = false;
    this._onData = null;
    this._onExit = null;

    // 回放缓冲：按分片保存而不是每次 concat。`cat` 一个大文件会产生上万次
    // 追加，旧实现每次全量复制，CPU 与内存都会随输出量平方增长。
    this.replayCap = Math.max(0, Number(replayCap) || 0);
    this._chunks = [];
    this._head = 0;
    this._replaySize = 0;
    this._replayDirty = false;

    // 服务器编码 → UTF-8（xterm 只认 UTF-8）。有状态解码器，避免多字节字符被 chunk 边界切断。
    this._decoder = this.encoding && this.encoding !== 'utf-8' ? iconv.getDecoder(this.encoding) : null;

    stream.on('data', (chunk) => {
      this.lastActive = Date.now();
      const text = this._decoder ? this._decoder.write(chunk) : chunk.toString('utf8');
      if (!text) return;
      const buf = Buffer.from(text, 'utf8');
      this._pushReplay(buf);
      this._onData?.(buf);
    });
    stream.on('close', () => this._finish(0, null));
    client.on('close', () => this._finish(this.exitCode ?? 0, this.exitSignal ?? null));
    client.on('error', () => this._finish(1, null));
  }

  _pushReplay(chunk) {
    if (!this.replayCap) return;
    this._chunks.push(chunk);
    this._replaySize += chunk.length;
    this._replayDirty = true;

    // 超出容量就从最旧的整片开始丢
    while (this._replaySize > this.replayCap && this._head < this._chunks.length - 1) {
      this._replaySize -= this._chunks[this._head].length;
      this._head += 1;
    }
    // 单帧就超过容量的极端情况：只留这一帧的尾部
    if (this._replaySize > this.replayCap) {
      const last = this._chunks[this._chunks.length - 1];
      this._chunks = [last.subarray(last.length - this.replayCap)];
      this._head = 0;
      this._replaySize = this._chunks[0].length;
    }
    // 回收已丢弃的前缀，避免数组无限增长
    if (this._head > 32 && this._head * 2 >= this._chunks.length) {
      this._chunks = this._chunks.slice(this._head);
      this._head = 0;
    }
  }

  /** 暂停/恢复从 SSH 通道读数——WS 发送缓冲拥堵时由上层调用。 */
  pause() {
    if (this.closed || this.paused) return;
    this.paused = true;
    try {
      this.stream.pause();
    } catch {
      /* 通道已断 */
    }
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    try {
      this.stream.resume();
    } catch {
      /* 通道已断 */
    }
  }

  _finish(code, signal) {
    if (this.closed) return;
    this.closed = true;
    this.exitCode = code;
    this.exitSignal = signal;
    try {
      this.client.end();
    } catch {
      /* already closed */
    }
    this._onExit?.(code, signal);
  }

  onData(fn) {
    this._onData = fn;
  }

  onExit(fn) {
    this._onExit = fn;
  }

  /** data 是 UTF-8 文本（来自 xterm），按服务器编码写回。 */
  write(data) {
    if (this.closed) return false;
    this.lastActive = Date.now();
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    this.stream.write(this.encoding && this.encoding !== 'utf-8' ? iconv.encode(buf.toString('utf8'), this.encoding) : buf);
    return true;
  }

  resize(cols, rows) {
    if (this.closed) return;
    this.cols = cols;
    this.rows = rows;
    try {
      this.stream.setWindow(rows, cols, 0, 0);
    } catch {
      /* ignore */
    }
  }

  close() {
    if (this.closed) return;
    try {
      this.stream.close();
    } catch {
      /* ignore */
    }
    this._finish(0, null);
  }

  get replayText() {
    if (this._replayDirty) {
      let buf = this._head ? Buffer.concat(this._chunks.slice(this._head)) : Buffer.concat(this._chunks);
      // 裁剪点常常落在多字节字符中间，直接解码会在终端开头留下一个 �。
      // 丢掉前导的 UTF-8 续字节（10xxxxxx），保证从字符边界开始。
      let i = 0;
      while (i < buf.length && (buf[i] & 0xc0) === 0x80) i += 1;
      if (i) buf = buf.subarray(i);
      this._replayBuf = buf;
      this._replayDirty = false;
    }
    return (this._replayBuf || Buffer.alloc(0)).toString('utf8');
  }

  /** 回放缓冲的字节数（调试/测试用） */
  get replayBytes() {
    return this._replaySize;
  }
}
