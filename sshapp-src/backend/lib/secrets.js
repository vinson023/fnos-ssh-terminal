// 凭据加密：master.key(0600) + scrypt 派生 + AES-256-GCM + AAD 绑定格式版本。
// 用 Node 内置 scrypt 而非 Argon2id，是为了不引入原生模块（platform=all 硬约束）。
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  randomBytes,
  scrypt as scryptCb,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import { writeFileAtomic, readJson } from './store.js';

const scrypt = promisify(scryptCb);

const AAD = Buffer.from('sshapp/secrets/1', 'utf8');
const KDF = { alg: 'scrypt', N: 8192, r: 8, p: 1, keylen: 32 };

async function ensureMasterKey(file) {
  try {
    const buf = await fsp.readFile(file);
    if (buf.length !== 32) throw new Error('master.key 长度异常');
    return buf;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    const key = randomBytes(32);
    await writeFileAtomic(file, key); // 0600
    await fsp.chmod(file, 0o600).catch(() => {});
    return key;
  }
}

export class SecretStore {
  constructor(masterKeyFile, secretsFile) {
    this.masterKeyFile = masterKeyFile;
    this.secretsFile = secretsFile;
    this._cache = null;
  }

  async _key(salt) {
    const mk = await ensureMasterKey(this.masterKeyFile);
    return scrypt(mk, salt, KDF.keylen, { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 64 * 1024 * 1024 });
  }

  async _load() {
    if (this._cache) return this._cache;
    const env = await readJson(this.secretsFile, null);
    if (!env) {
      this._cache = {};
      return this._cache;
    }
    const salt = Buffer.from(env.kdf.salt, 'base64');
    const key = await this._key(salt);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.cipher.nonce, 'base64'));
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(env.cipher.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]);
    this._cache = JSON.parse(plain.toString('utf8'));
    return this._cache;
  }

  async _save(map) {
    const salt = randomBytes(16);
    const key = await this._key(salt);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(AAD);
    const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(map), 'utf8')), cipher.final()]);
    const env = {
      v: 1,
      kdf: { ...KDF, salt: salt.toString('base64') },
      cipher: {
        alg: 'aes-256-gcm',
        nonce: nonce.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
      },
      data: data.toString('base64'),
    };
    await writeFileAtomic(this.secretsFile, Buffer.from(JSON.stringify(env, null, 2) + '\n', 'utf8'));
    this._cache = map;
  }

  async get(hostId, field = 'password') {
    const map = await this._load();
    return map?.[hostId]?.[field] ?? '';
  }

  async set(hostId, field, value) {
    const map = await this._load();
    map[hostId] = map[hostId] || {};
    if (value) map[hostId][field] = value;
    else delete map[hostId][field];
    if (Object.keys(map[hostId]).length === 0) delete map[hostId];
    await this._save(map);
  }

  async removeHost(hostId) {
    const map = await this._load();
    if (map[hostId]) {
      delete map[hostId];
      await this._save(map);
    }
  }
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export { path };
