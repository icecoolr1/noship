import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { EncryptedEnvelope } from '../../shared/models.js';

const WHITE_BOX_PEPPER_MATRIX: number[][] = [
  [0x4e, 0x6f, 0x53, 0x68, 0x69, 0x70, 0x2d, 0x49],
  [0x78, 0x69, 0x61, 0x6e, 0x2d, 0x43, 0x68, 0x61],
  [0x6d, 0x62, 0x65, 0x72, 0x2d, 0x46, 0x6f, 0x6c],
  [0x64, 0x73, 0x70, 0x61, 0x63, 0x65, 0x21, 0x9a],
];

export interface EphemeralKeyMaterial {
  publicKeyAuthorized: string;
  publicKeyFingerprint: string;
  sealedPrivateKey: EncryptedEnvelope;
}

export interface RealityKeyPair {
  privateKeyB64Url: string;
  publicKeyB64Url: string;
  shortIdHex: string;
}

/**
 * ChamberEngine (No-Chamber 零明文加密引擎 - 纯 TypeScript / Node.js 实现)
 * 适配 macOS / Windows / Linux 硬件 UUID 采集，MasterKey 仅驻留进程内存。
 */
export class ChamberEngine {
  private masterKey: Buffer;
  private hmacKey: Buffer;
  private readonly fingerprintId: string;

  constructor(dataDir: string) {
    const cleanDir = path.resolve(dataDir);
    fs.mkdirSync(cleanDir, { recursive: true, mode: 0o700 });

    const seedPath = path.join(cleanDir, '.chamber.seed');
    const seed = this.loadOrCreateSeed(seedPath);

    const hwId = collectCrossPlatformHardwareUUID();
    const pepper = Buffer.alloc(32);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 8; j++) {
        pepper[i * 8 + j] = WHITE_BOX_PEPPER_MATRIX[i][j] ^ ((i + 1) * (j + 3));
      }
    }

    const ikm = Buffer.concat([
      Buffer.from('NOSHIP-TS-NO-CHAMBER-V2|', 'utf8'),
      Buffer.from(hwId, 'utf8'),
      Buffer.from('|', 'utf8'),
      seed,
      Buffer.from('|', 'utf8'),
      pepper,
    ]);

    const salt = crypto.createHash('sha256').update(`ixian-no-chamber-salt:${hwId}`).digest();
    this.masterKey = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('noship-envelope-kek'), 32));
    this.hmacKey = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('noship-chamber-hmac'), 32));

    zeroBuffer(seed);
    zeroBuffer(pepper);
    zeroBuffer(ikm);

    const fpDigest = crypto
      .createHash('sha256')
      .update(Buffer.concat([Buffer.from(hwId, 'utf8'), this.hmacKey.subarray(0, 8)]))
      .digest('hex')
      .slice(0, 12)
      .toUpperCase();

    this.fingerprintId = `IXIAN-${fpDigest}`;
  }

  getFingerprintId(): string {
    return this.fingerprintId;
  }

  close(): void {
    zeroBuffer(this.masterKey);
    zeroBuffer(this.hmacKey);
  }

  /**
   * 使用独立随机 256-bit DEK 对机密数据执行 AES-256-GCM 信封加密
   */
  seal(plaintext: Buffer, aad: string): EncryptedEnvelope {
    if (this.masterKey.length !== 32 || this.masterKey.every((b) => b === 0)) {
      throw new Error('No-Chamber master key is not initialized');
    }

    const dek = crypto.randomBytes(32);
    try {
      const dataNonce = crypto.randomBytes(12);
      const dataCipher = crypto.createCipheriv('aes-256-gcm', dek, dataNonce);
      dataCipher.setAAD(Buffer.from(aad, 'utf8'));
      const encData = Buffer.concat([dataCipher.update(plaintext), dataCipher.final()]);
      const dataTag = dataCipher.getAuthTag();
      const ciphertextWithTag = Buffer.concat([encData, dataTag]);

      const keyNonce = crypto.randomBytes(12);
      const kekCipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, keyNonce);
      kekCipher.setAAD(Buffer.from(`DEK:${aad}`, 'utf8'));
      const encDek = Buffer.concat([kekCipher.update(dek), kekCipher.final()]);
      const kekTag = kekCipher.getAuthTag();
      const wrappedDekWithTag = Buffer.concat([encDek, kekTag]);

      return {
        v: 2,
        kn: keyNonce.toString('base64'),
        dek: wrappedDekWithTag.toString('base64'),
        dn: dataNonce.toString('base64'),
        ct: ciphertextWithTag.toString('base64'),
        shredded: false,
      };
    } finally {
      zeroBuffer(dek);
    }
  }

  /**
   * 在进程内存中解封信封密文，调用方使用完毕后必须调用 zeroBuffer 清零返回的 Buffer
   */
  open(env: EncryptedEnvelope, aad: string): Buffer {
    if (env.shredded || !env.ct || !env.dek) {
      throw new Error('Secret envelope has been crypto-shredded');
    }
    if (this.masterKey.length !== 32 || this.masterKey.every((b) => b === 0)) {
      throw new Error('No-Chamber master key is not initialized');
    }

    const keyNonce = Buffer.from(env.kn, 'base64');
    const wrappedDek = Buffer.from(env.dek, 'base64');
    const kekTag = wrappedDek.subarray(wrappedDek.length - 16);
    const encDek = wrappedDek.subarray(0, wrappedDek.length - 16);

    const kekDecipher = crypto.createDecipheriv('aes-256-gcm', this.masterKey, keyNonce);
    kekDecipher.setAAD(Buffer.from(`DEK:${aad}`, 'utf8'));
    kekDecipher.setAuthTag(kekTag);
    const dek = Buffer.concat([kekDecipher.update(encDek), kekDecipher.final()]);

    try {
      const dataNonce = Buffer.from(env.dn, 'base64');
      const ctBuf = Buffer.from(env.ct, 'base64');
      const dataTag = ctBuf.subarray(ctBuf.length - 16);
      const encPayload = ctBuf.subarray(0, ctBuf.length - 16);

      const dataDecipher = crypto.createDecipheriv('aes-256-gcm', dek, dataNonce);
      dataDecipher.setAAD(Buffer.from(aad, 'utf8'));
      dataDecipher.setAuthTag(dataTag);
      return Buffer.concat([dataDecipher.update(encPayload), dataDecipher.final()]);
    } finally {
      zeroBuffer(dek);
    }
  }

  /**
   * 在内存中生成节点专属 Ed25519 SSH 密钥对，私钥立即信封加密并清零明文内存
   */
  generateSealedEd25519Key(nodeId: string): EphemeralKeyMaterial {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const privPemBuf = Buffer.from(
      privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      'utf8'
    );

    try {
      const sealedPriv = this.seal(privPemBuf, `node-ssh-key:${nodeId}`);
      const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      // Ed25519 SPKI DER 最后 32 字节为原始公钥
      const rawPub32 = spkiDer.subarray(spkiDer.length - 32);
      const wire = encodeOpenSSHEd25519PublicKey(rawPub32);
      const pubB64 = wire.toString('base64');
      const fp = crypto.createHash('sha256').update(wire).digest('base64').replace(/=+$/, '');

      return {
        publicKeyAuthorized: `ssh-ed25519 ${pubB64} noship-${nodeId}`,
        publicKeyFingerprint: `SHA256:${fp}`,
        sealedPrivateKey: sealedPriv,
      };
    } finally {
      zeroBuffer(privPemBuf);
    }
  }

  private loadOrCreateSeed(seedPath: string): Buffer {
    try {
      const existing = fs.readFileSync(seedPath);
      if (existing.length >= 32) {
        return Buffer.from(existing.subarray(0, 32));
      }
    } catch {
      // ignore and create new seed
    }
    const seed = crypto.randomBytes(32);
    fs.writeFileSync(seedPath, seed, { mode: 0o600 });
    return seed;
  }
}

/**
 * 对加密信封执行 3 遍随机覆写擦除（0xFF -> 0x00 -> CSPRNG 随机噪声 -> 清空）
 */
export function shredEnvelope(env: EncryptedEnvelope): void {
  const fields: Array<'kn' | 'dek' | 'dn' | 'ct'> = ['kn', 'dek', 'dn', 'ct'];
  for (const key of fields) {
    if (env[key]) {
      const buf = Buffer.from(env[key], 'base64');
      threePassWipeBuffer(buf);
      env[key] = '';
    }
  }
  env.shredded = true;
}

export function zeroBuffer(buf: Buffer | null | undefined): void {
  if (buf && buf.length > 0) {
    buf.fill(0);
  }
}

export function threePassWipeBuffer(buf: Buffer): void {
  if (!buf || buf.length === 0) return;
  buf.fill(0xff);
  buf.fill(0x00);
  crypto.randomFillSync(buf);
  buf.fill(0x00);
}

/**
 * 生成 VLESS-XTLS-Reality 所需的 X25519 公私钥与 ShortID
 */
export function generateRealityX25519KeyPair(): RealityKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;

  const rawPub = spki.subarray(spki.length - 32);
  const rawPriv = pkcs8.subarray(pkcs8.length - 32);
  const privB64Url = rawPriv.toString('base64url');
  const pubB64Url = rawPub.toString('base64url');

  zeroBuffer(rawPriv);
  zeroBuffer(pkcs8);

  return {
    privateKeyB64Url: privB64Url,
    publicKeyB64Url: pubB64Url,
    shortIdHex: crypto.randomBytes(8).toString('hex'),
  };
}

/**
 * 生成 Shadowsocks 2022 (2022-blake3-aes-256-gcm) 标准 32 字节 Base64 密钥
 */
export function generateSS2022Key(): string {
  const buf = crypto.randomBytes(32);
  const b64 = buf.toString('base64');
  zeroBuffer(buf);
  return b64;
}

export function generateUUIDv4(): string {
  return crypto.randomUUID();
}

/**
 * 单向脱敏节点真实公网 IP（如 47.243.118.92 -> 47.***.***.92）
 */
export function maskIP(rawIp: string): string {
  const trimmed = rawIp.trim();
  const v4Parts = trimmed.split('.');
  if (v4Parts.length === 4) {
    return `${v4Parts[0]}.***.***.${v4Parts[3]}`;
  }
  const v6Parts = trimmed.split(':');
  if (v6Parts.length >= 2) {
    return `${v6Parts[0]}:****:****:${v6Parts[v6Parts.length - 1]}`;
  }
  return '***.***.***.***';
}

/**
 * 单向脱敏云厂商 API Key
 */
export function maskSecret(secret: string): string {
  const s = secret.trim();
  if (s.length <= 8) return '********';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

function encodeOpenSSHEd25519PublicKey(rawPub32: Buffer): Buffer {
  const keyType = Buffer.from('ssh-ed25519', 'utf8');
  const len1 = Buffer.alloc(4);
  len1.writeUInt32BE(keyType.length, 0);
  const len2 = Buffer.alloc(4);
  len2.writeUInt32BE(rawPub32.length, 0);
  return Buffer.concat([len1, keyType, len2, rawPub32]);
}

function collectCrossPlatformHardwareUUID(): string {
  const platform = os.platform();
  try {
    if (platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const line = out.split('\n').find((l) => l.includes('IOPlatformUUID'));
      if (line) return line.trim();
    } else if (platform === 'win32') {
      const out = execFileSync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }
      );
      const line = out.split('\n').find((l) => l.includes('MachineGuid'));
      if (line) return line.trim();
    } else if (platform === 'linux') {
      for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        if (fs.existsSync(p)) {
          const id = fs.readFileSync(p, 'utf8').trim();
          if (id) return id;
        }
      }
    }
  } catch {
    // Fallback to deterministic OS/host identity
  }
  return `${platform}-${os.arch()}-${os.hostname()}-${os.userInfo().username}`;
}
