// 主机密钥 TOFU + 变更硬拒绝。
// 与 finallyshell 的差异：指纹变更时提供显式"确认更换"通道，而不是让用户手改文件。
import { createHash } from 'node:crypto';
import { readJson, writeJson, withLock } from './store.js';

export function fingerprint(keyBlob) {
  const b64 = createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '');
  return `SHA256:${b64}`;
}

function keyOf(host, port) {
  return `${host}:${port || 22}`;
}

export class KnownHosts {
  constructor(file) {
    this.file = file;
  }

  async _all() {
    return readJson(this.file, {});
  }

  /** 返回 { status: 'known'|'unknown'|'changed', fingerprint, previous } */
  async check(host, port, keyBlob) {
    const all = await this._all();
    const rec = all[keyOf(host, port)];
    const fp = fingerprint(keyBlob);
    if (!rec) return { status: 'unknown', fingerprint: fp, previous: null };
    if (rec.fingerprint !== fp) return { status: 'changed', fingerprint: fp, previous: rec.fingerprint };
    return { status: 'known', fingerprint: fp, previous: null };
  }

  async trust(host, port, keyBlob) {
    const fp = fingerprint(keyBlob);
    await withLock(this.file, async () => {
      const all = await this._all();
      const k = keyOf(host, port);
      const prev = all[k];
      all[k] = {
        fingerprint: fp,
        addedAt: prev?.addedAt || new Date().toISOString(),
        changedAt: prev && prev.fingerprint !== fp ? new Date().toISOString() : prev?.changedAt || null,
      };
      await writeJson(this.file, all);
    });
    return fp;
  }

  /** 供 ssh2 的 hostVerifier 使用：只做"是否与已记录一致"的判定，不做交互 */
  verifierFor(host, port, expected) {
    return (keyBlob, cb) => {
      const fp = fingerprint(keyBlob);
      cb(fp === expected);
    };
  }
}
