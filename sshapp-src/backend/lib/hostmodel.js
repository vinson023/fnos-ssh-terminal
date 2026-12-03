// 主机记录模型：归一化、校验、脱敏。
// 字段与默认值对齐 Finallyshell 的连接编辑器（见 locales/zh-Hans.json）。

export const DEFAULT_TERM_TYPE = 'xterm-256color';

export const TERM_TYPES = [
  'xterm-256color', 'xterm', 'xterm-color', 'vt100', 'vt220',
  'linux', 'screen-256color', 'tmux-256color', 'ansi',
];

// 编码：'' 表示 UTF-8（跟随默认）
export const ENCODINGS = ['', 'utf-8', 'gbk', 'gb18030', 'big5', 'shift_jis', 'euc-kr'];

export const BACKSPACE_KEYS = ['', 'ctrl-h', 'del'];   // '' = 默认（^?）
export const DELETE_KEYS = ['', 'vt220', 'del', 'ctrl-h']; // '' = 默认（VT220）

export const AUTH_KINDS = ['password', 'key'];
export const PROXY_KINDS = ['', 'socks5', 'http', 'jump'];
export const TUNNEL_KINDS = ['local', 'remote', 'dynamic'];

export const MESSAGES = {
  hostRequired: '请填写主机',
  userRequired: '请填写用户名',
  portInvalid: '端口应为 1 到 65535',
  keyFileRequired: '请选择私钥文件',
  termTypeInvalid: '只能包含字母、数字和 - . + _',
  jumpHostRequired: '请选择跳板机',
  targetHostRequired: '请填写目标主机',
  listenPortInvalid: '端口应为 1 到 65535',
  targetPortInvalid: '目标端口应为 1 到 65535',
  tunnelDuplicate: '已有另一条隧道监听这个端口',
};

const TERM_TYPE_RE = /^[A-Za-z0-9._+-]+$/;

function asInt(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : dflt;
}

function asStr(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function normalizeTunnel(t) {
  const kind = TUNNEL_KINDS.includes(t?.kind) ? t.kind : 'local';
  const out = {
    kind,
    listenHost: asStr(t?.listenHost),
    listenPort: asInt(t?.listenPort, 0),
    disabled: t?.disabled === true,
  };
  if (kind !== 'dynamic') {
    out.targetHost = asStr(t?.targetHost);
    out.targetPort = asInt(t?.targetPort, 0);
  }
  return out;
}

/** 运行态页面「临时开一条隧道」用：与连接设置走同一套归一化，避免两处规则漂移。 */
export function normalizeTunnelSpec(t) {
  return normalizeTunnel(t);
}

/** 单条隧道的校验（连接表单与临时隧道共用）。返回错误文案，空串表示通过。 */
export function tunnelSpecError(t) {
  if (!(t.listenPort >= 1 && t.listenPort <= 65535)) return MESSAGES.listenPortInvalid;
  if (t.kind !== 'dynamic') {
    if (!t.targetHost) return MESSAGES.targetHostRequired;
    if (!(t.targetPort >= 1 && t.targetPort <= 65535)) return MESSAGES.targetPortInvalid;
  }
  return '';
}

function normalizeProxy(p) {
  if (!p || !PROXY_KINDS.includes(p.kind) || p.kind === '') return null;
  const out = { kind: p.kind };
  if (p.kind === 'jump') {
    out.jumpHostId = asStr(p.jumpHostId);
  } else {
    out.addr = asStr(p.addr);
    out.port = asInt(p.port, 0);
    out.user = asStr(p.user);
  }
  return out;
}

/**
 * 校验并归一化前端提交的连接表单。
 * @returns {{ok:boolean, errors:Record<string,string>, host?:object}}
 */
export function normalizeHostInput(body = {}, opts = {}) {
  const errors = {};

  const host = asStr(body.host);
  const username = asStr(body.username);
  const port = asInt(body.port, 22);

  if (!host) errors.host = MESSAGES.hostRequired;
  if (!username) errors.username = MESSAGES.userRequired;
  if (!(port >= 1 && port <= 65535)) errors.port = MESSAGES.portInvalid;

  const auth = AUTH_KINDS.includes(body.auth) ? body.auth : 'password';
  const keyPath = asStr(body.keyPath);
  // 编辑已有连接时，用户可以不重新粘贴私钥，沿用已保存的那份
  if (auth === 'key' && !keyPath && !body.privateKey && !opts.hasExistingKey) {
    errors.keyPath = MESSAGES.keyFileRequired;
  }

  const termType = asStr(body.termType);
  if (termType && !TERM_TYPE_RE.test(termType)) errors.termType = MESSAGES.termTypeInvalid;

  const encoding = ENCODINGS.includes(body.encoding) ? body.encoding : '';
  const backspace = BACKSPACE_KEYS.includes(body.backspace) ? body.backspace : '';
  const del = DELETE_KEYS.includes(body.delete) ? body.delete : '';

  const proxy = normalizeProxy(body.proxy);
  if (proxy?.kind === 'jump' && !proxy.jumpHostId) errors.proxy = MESSAGES.jumpHostRequired;

  const tunnels = Array.isArray(body.tunnels) ? body.tunnels.map(normalizeTunnel) : [];
  const seen = new Set();
  for (const t of tunnels) {
    if (!(t.listenPort >= 1 && t.listenPort <= 65535)) {
      errors.tunnels = MESSAGES.listenPortInvalid;
      break;
    }
    if (t.kind !== 'dynamic' && !t.targetHost) {
      errors.tunnels = MESSAGES.targetHostRequired;
      break;
    }
    const key = `${t.listenHost || '127.0.0.1'}:${t.listenPort}`;
    if (seen.has(key)) {
      errors.tunnels = MESSAGES.tunnelDuplicate;
      break;
    }
    seen.add(key);
  }

  if (Object.keys(errors).length) return { ok: false, errors };

  return {
    ok: true,
    errors: {},
    host: {
      name: asStr(body.name),
      host,
      port,
      username,
      notes: asStr(body.notes),
      auth,
      keyPath,
      noMonitor: body.noMonitor === true,
      noRememberPassword: body.noRememberPassword === true,
      termType,
      backspace,
      delete: del,
      encoding,
      proxy,
      tunnels,
    },
  };
}

/** 对外暴露的主机记录：不含任何凭据或私钥内容。 */
export function publicHost(rec) {
  return {
    id: rec.id,
    name: rec.name,
    host: rec.host,
    port: rec.port,
    username: rec.username,
    notes: rec.notes || '',
    auth: rec.auth || 'password',
    keyPath: rec.keyPath || '',
    hasKey: !!rec.hasKey,
    hasPassword: !!rec.hasPassword,
    noMonitor: !!rec.noMonitor,
    noRememberPassword: !!rec.noRememberPassword,
    termType: rec.termType || '',
    backspace: rec.backspace || '',
    delete: rec.delete || '',
    encoding: rec.encoding || '',
    proxy: rec.proxy || null,
    tunnels: rec.tunnels || [],
    createdAt: rec.createdAt,
    lastConnectedAt: rec.lastConnectedAt || null,
  };
}

/** 终端实际生效的选项（空值回落到默认）。 */
export function effectiveTerminal(rec) {
  return {
    termType: rec.termType || DEFAULT_TERM_TYPE,
    encoding: rec.encoding || '',
    backspace: rec.backspace || '',
    delete: rec.delete || '',
  };
}
