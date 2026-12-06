import crypto from 'node:crypto';

/**
 * 纯 node:crypto 实现的两个小工具：
 * 1. 自签 X.509 证书 (ECDSA P-256)，供 Hysteria2 / TUIC 服务端使用，客户端按证书 SHA-256 指纹固定校验；
 * 2. 把 PKCS#8 Ed25519 私钥转成 OpenSSH 原生格式 (openssh-key-v1)，交给系统 ssh 客户端使用。
 */

// ---------------------------------------------------------------- DER

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function tlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(value.length), value]);
}

export const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));
export const set = (...items: Buffer[]): Buffer => tlv(0x31, Buffer.concat(items));

export function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const bytes: number[] = [parts[0] * 40 + parts[1]];
  for (const p of parts.slice(2)) {
    const stack: number[] = [p & 0x7f];
    let n = p >> 7;
    while (n > 0) {
      stack.unshift((n & 0x7f) | 0x80);
      n >>= 7;
    }
    bytes.push(...stack);
  }
  return tlv(0x06, Buffer.from(bytes));
}

export function derInteger(buf: Buffer): Buffer {
  let b = buf;
  while (b.length > 1 && b[0] === 0 && (b[1] & 0x80) === 0) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

export function utcTime(d: Date): Buffer {
  const p = (n: number): string => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, 'ascii'));
}

function name(cn: string): Buffer {
  return seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(cn, 'utf8')))));
}

export function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

export interface SelfSignedCert {
  certPem: string;
  keyPem: string;
  /** 证书 DER 的 SHA-256，小写 hex 无分隔符 (Mihomo fingerprint) */
  sha256Hex: string;
}

/** 生成 10 年有效的 ECDSA P-256 自签证书，SAN 为给定域名 */
export function generateSelfSignedCert(dnsName: string): SelfSignedCert {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const ecdsaWithSha256 = seq(oid('1.2.840.10045.4.3.2'));
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const notBefore = new Date(Date.now() - 24 * 3600 * 1000);
  const notAfter = new Date(Date.now() + 3650 * 24 * 3600 * 1000);
  const san = seq(oid('2.5.29.17'), tlv(0x04, seq(tlv(0x82, Buffer.from(dnsName, 'ascii')))));

  const tbs = seq(
    tlv(0xa0, derInteger(Buffer.from([2]))),
    derInteger(serial),
    ecdsaWithSha256,
    name(dnsName),
    seq(utcTime(notBefore), utcTime(notAfter)),
    name(dnsName),
    spki,
    tlv(0xa3, seq(san))
  );
  const signature = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const cert = seq(tbs, ecdsaWithSha256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));

  return {
    certPem: toPem('CERTIFICATE', cert),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    sha256Hex: crypto.createHash('sha256').update(cert).digest('hex'),
  };
}

/** 指纹格式化为 AB:CD:... (Hysteria2 分享链接 pinSHA256) */
export function colonFingerprint(hex: string): string {
  return (hex.toUpperCase().match(/.{2}/g) ?? []).join(':');
}

// ---------------------------------------------------------------- OpenSSH

function sshString(buf: Buffer | string): Buffer {
  const b = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(b.length, 0);
  return Buffer.concat([len, b]);
}

/** PKCS#8 PEM (Ed25519) -> "-----BEGIN OPENSSH PRIVATE KEY-----" 文本 (未加密)。调用方负责清零返回值 */
export function ed25519Pkcs8ToOpenSSH(pkcs8Pem: Buffer, comment = 'noship'): Buffer {
  const key = crypto.createPrivateKey({ key: pkcs8Pem, format: 'pem' });
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('仅支持 Ed25519 私钥转换为 OpenSSH 格式');
  }
  const der = key.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  const seed = Buffer.from(der.subarray(der.length - 32));
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }) as Buffer;
  const pub = spki.subarray(spki.length - 32);
  const pubBlob = Buffer.concat([sshString('ssh-ed25519'), sshString(pub)]);
  const check = crypto.randomBytes(4);
  const priv64 = Buffer.concat([seed, pub]);
  let privBlock = Buffer.concat([check, check, sshString('ssh-ed25519'), sshString(pub), sshString(priv64), sshString(comment)]);
  const pad: number[] = [];
  for (let i = 1; (privBlock.length + pad.length) % 8 !== 0; i++) pad.push(i);
  privBlock = Buffer.concat([privBlock, Buffer.from(pad)]);
  const nkeys = Buffer.alloc(4);
  nkeys.writeUInt32BE(1, 0);
  const body = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'binary'),
    sshString('none'),
    sshString('none'),
    sshString(''),
    nkeys,
    sshString(pubBlob),
    sshString(privBlock),
  ]);
  const b64 = body.toString('base64').replace(/(.{70})/g, '$1\n').replace(/\n$/, '');
  const out = Buffer.from(`-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}\n-----END OPENSSH PRIVATE KEY-----\n`, 'utf8');
  seed.fill(0);
  priv64.fill(0);
  privBlock.fill(0);
  body.fill(0);
  der.fill(0);
  return out;
}
