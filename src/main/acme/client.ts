import crypto from 'node:crypto';
import net from 'node:net';
import { oid, seq, set, tlv, toPem } from '../crypto/certs.js';

/**
 * 零依赖 ACME 客户端 (RFC 8555 + RFC 8738 IP 标识符)，用于给节点公网 IP 签发 Let's Encrypt 证书。
 * - 账户密钥 / 证书密钥均为 ECDSA P-256，JWS 使用 ES256；
 * - 只实现 http-01：由调用方把验证文件放到节点 :80 的 /.well-known/acme-challenge/<token>；
 * - Let's Encrypt 的 IP 证书只能走 shortlived profile (约 160 小时有效)。
 */

export const LETSENCRYPT_DIRECTORY = 'https://acme-v02.api.letsencrypt.org/directory';
export const LETSENCRYPT_STAGING_DIRECTORY = 'https://acme-staging-v02.api.letsencrypt.org/directory';

export type AcmeFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }
) => Promise<Response>;

export interface Http01Responder {
  /** 让 http://<ip>/.well-known/acme-challenge/<token> 返回 keyAuthorization */
  present(token: string, keyAuthorization: string): Promise<void>;
  /** 验证结束 (成功或失败) 后清理 */
  cleanup(token: string): Promise<void>;
}

export interface IssuedCertificate {
  /** 叶子证书 + 中间证书 (PEM) */
  certPem: string;
  /** 证书私钥 (PKCS#8 PEM)。调用方推送到节点后即可丢弃，不需要本地保存 */
  keyPem: string;
  notBefore: string;
  notAfter: string;
}

export class AcmeError extends Error {
  readonly type: string;
  readonly status: number;
  constructor(message: string, type: string, status: number) {
    super(message);
    this.name = 'AcmeError';
    this.type = type;
    this.status = status;
  }
}

interface Directory {
  newNonce: string;
  newAccount: string;
  newOrder: string;
  meta?: { profiles?: Record<string, string>; termsOfService?: string };
}

interface AcmeOrder {
  status: 'pending' | 'ready' | 'processing' | 'valid' | 'invalid';
  authorizations: string[];
  finalize: string;
  certificate?: string;
  error?: { type?: string; detail?: string };
}

interface AcmeChallenge {
  type: string;
  url: string;
  token: string;
  status: string;
  error?: { type?: string; detail?: string };
}

interface AcmeAuthorization {
  status: 'pending' | 'valid' | 'invalid' | 'deactivated' | 'expired' | 'revoked';
  identifier: { type: string; value: string };
  challenges: AcmeChallenge[];
}

export interface AcmeClientOptions {
  directoryUrl?: string;
  /** 账户私钥 (PKCS#8 PEM, P-256) */
  accountKeyPem: string;
  /** 已注册的账户 URL (kid)；为空时 ensureAccount 会注册或找回 */
  accountUrl?: string;
  fetchImpl?: AcmeFetch;
  /** 单次 HTTP 请求超时 */
  requestTimeoutMs?: number;
  /** 轮询 authz / order 的间隔与总时长 */
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
}

export function generateAcmeAccountKey(): string {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
}

const b64u = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

export class AcmeClient {
  private readonly directoryUrl: string;
  private readonly accountKey: crypto.KeyObject;
  private readonly jwk: { crv: string; kty: string; x: string; y: string };
  private readonly fetchImpl: AcmeFetch;
  private readonly requestTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private accountUrl: string;
  private directory: Directory | null = null;
  private nonce = '';

  constructor(opts: AcmeClientOptions) {
    this.directoryUrl = opts.directoryUrl || LETSENCRYPT_DIRECTORY;
    this.accountKey = crypto.createPrivateKey(opts.accountKeyPem);
    if (this.accountKey.asymmetricKeyType !== 'ec') throw new Error('ACME 账户密钥必须为 ECDSA P-256');
    const pub = crypto.createPublicKey(this.accountKey).export({ format: 'jwk' }) as { crv: string; kty: string; x: string; y: string };
    if (pub.crv !== 'P-256') throw new Error('ACME 账户密钥必须为 ECDSA P-256');
    this.jwk = { crv: pub.crv, kty: pub.kty, x: pub.x, y: pub.y };
    this.accountUrl = opts.accountUrl || '';
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2_000;
    this.pollTimeoutMs = opts.pollTimeoutMs ?? 120_000;
  }

  /** RFC 7638 JWK 指纹 (成员按字典序) */
  thumbprint(): string {
    const canonical = JSON.stringify({ crv: this.jwk.crv, kty: this.jwk.kty, x: this.jwk.x, y: this.jwk.y });
    return b64u(crypto.createHash('sha256').update(canonical).digest());
  }

  keyAuthorization(token: string): string {
    return `${token}.${this.thumbprint()}`;
  }

  getAccountUrl(): string {
    return this.accountUrl;
  }

  /** 注册账户 (不提供邮箱)；已存在时 CA 返回 200 和同一个账户 URL */
  async ensureAccount(): Promise<string> {
    if (this.accountUrl) return this.accountUrl;
    const dir = await this.getDirectory();
    const { res } = await this.post(dir.newAccount, { termsOfServiceAgreed: true }, { useJwk: true });
    const loc = res.headers.get('location');
    if (!loc) throw new Error('ACME newAccount 未返回账户地址 (Location)');
    this.accountUrl = loc;
    return loc;
  }

  /**
   * 为单个公网 IP 签发证书：newOrder → http-01 → finalize → 下载证书链。
   * profile 默认 shortlived (Let's Encrypt IP 证书唯一可用的 profile)；目录未声明 profiles 时不发送该字段。
   */
  async issueIpCertificate(ip: string, responder: Http01Responder, opts: { profile?: string } = {}): Promise<IssuedCertificate> {
    const ipBytes = ipToBytes(ip);
    const dir = await this.getDirectory();
    await this.ensureAccount();

    const profile = opts.profile ?? 'shortlived';
    const profiles = dir.meta?.profiles;
    const orderPayload: Record<string, unknown> = { identifiers: [{ type: 'ip', value: ip }] };
    if (profiles && Object.keys(profiles).length) {
      if (!(profile in profiles)) {
        throw new Error(`ACME 服务端不支持 ${profile} profile (可用: ${Object.keys(profiles).join(', ')})`);
      }
      orderPayload.profile = profile;
    }

    const created = await this.post(dir.newOrder, orderPayload);
    const orderUrl = created.res.headers.get('location');
    if (!orderUrl) throw new Error('ACME newOrder 未返回订单地址 (Location)');
    let order = created.body as AcmeOrder;

    for (const authzUrl of order.authorizations) {
      await this.completeAuthorization(authzUrl, responder);
    }

    order = await this.pollOrder(orderUrl, (o) => o.status !== 'pending');
    if (order.status !== 'ready' && order.status !== 'valid') {
      throw new Error(`ACME 订单状态异常: ${order.status}${problemText(order.error)}`);
    }

    const certKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    if (order.status === 'ready') {
      const csr = buildIpCsr(ipBytes, certKey.privateKey, certKey.publicKey);
      const fin = await this.post(order.finalize, { csr: b64u(csr) });
      order = fin.body as AcmeOrder;
      if (order.status !== 'valid') {
        order = await this.pollOrder(orderUrl, (o) => o.status === 'valid' || o.status === 'invalid');
      }
    }
    if (order.status !== 'valid' || !order.certificate) {
      throw new Error(`ACME 证书签发失败: ${order.status}${problemText(order.error)}`);
    }

    const certRes = await this.post(order.certificate, '', { accept: 'application/pem-certificate-chain' });
    const certPem = certRes.text.trim() + '\n';
    const x509 = new crypto.X509Certificate(certPem);
    if (!x509.publicKey.equals(certKey.publicKey)) throw new Error('ACME 返回的证书公钥与 CSR 不一致');
    if (!x509.checkIP(ip)) throw new Error(`ACME 返回的证书不包含 IP ${ip}`);
    return {
      certPem,
      keyPem: certKey.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      notBefore: new Date(x509.validFrom).toISOString(),
      notAfter: new Date(x509.validTo).toISOString(),
    };
  }

  // ------------------------------------------------------------------ 内部流程

  private async completeAuthorization(authzUrl: string, responder: Http01Responder): Promise<void> {
    let authz = (await this.post(authzUrl, '')).body as AcmeAuthorization;
    if (authz.status === 'valid') return;
    if (authz.status !== 'pending') throw new Error(`ACME 授权状态异常: ${authz.status}`);
    const ch = authz.challenges.find((c) => c.type === 'http-01');
    if (!ch) throw new Error('ACME 服务端未提供 http-01 验证方式');
    if (!/^[A-Za-z0-9_-]+$/.test(ch.token)) throw new Error('ACME 验证 token 格式非法');

    await responder.present(ch.token, this.keyAuthorization(ch.token));
    try {
      await this.post(ch.url, {});
      const deadline = Date.now() + this.pollTimeoutMs;
      for (;;) {
        const r = await this.post(authzUrl, '');
        authz = r.body as AcmeAuthorization;
        if (authz.status !== 'pending') break;
        if (Date.now() > deadline) throw new Error('ACME http-01 验证超时');
        await sleep(retryAfterMs(r.res, this.pollIntervalMs));
      }
      if (authz.status !== 'valid') {
        const failed = authz.challenges.find((c) => c.type === 'http-01');
        throw new Error(`ACME http-01 验证失败${problemText(failed?.error)} (请确认节点 80/tcp 公网可达)`);
      }
    } finally {
      await responder.cleanup(ch.token).catch(() => undefined);
    }
  }

  private async pollOrder(orderUrl: string, done: (o: AcmeOrder) => boolean): Promise<AcmeOrder> {
    const deadline = Date.now() + this.pollTimeoutMs;
    for (;;) {
      const r = await this.post(orderUrl, '');
      const order = r.body as AcmeOrder;
      if (done(order) || order.status === 'invalid') return order;
      if (Date.now() > deadline) throw new Error(`ACME 订单轮询超时 (状态 ${order.status})`);
      await sleep(retryAfterMs(r.res, this.pollIntervalMs));
    }
  }

  private async getDirectory(): Promise<Directory> {
    if (this.directory) return this.directory;
    const res = await this.request(this.directoryUrl, { method: 'GET', headers: {} });
    if (!res.ok) throw new Error(`ACME 目录请求失败: HTTP ${res.status}`);
    const dir = (await res.json()) as Directory;
    if (!dir.newNonce || !dir.newAccount || !dir.newOrder) throw new Error('ACME 目录缺少 newNonce / newAccount / newOrder');
    this.directory = dir;
    return dir;
  }

  private async freshNonce(): Promise<string> {
    if (this.nonce) {
      const n = this.nonce;
      this.nonce = '';
      return n;
    }
    const dir = await this.getDirectory();
    const res = await this.request(dir.newNonce, { method: 'HEAD', headers: {} });
    const n = res.headers.get('replay-nonce');
    if (!n) throw new Error('ACME newNonce 未返回 Replay-Nonce');
    return n;
  }

  /** 签名 POST；payload 为 '' 时是 POST-as-GET。badNonce 自动重试 */
  private async post(
    url: string,
    payload: Record<string, unknown> | '',
    opts: { useJwk?: boolean; accept?: string } = {}
  ): Promise<{ res: Response; body: unknown; text: string }> {
    for (let attempt = 0; ; attempt++) {
      const nonce = await this.freshNonce();
      const header: Record<string, unknown> = { alg: 'ES256', nonce, url };
      if (opts.useJwk || !this.accountUrl) header.jwk = this.jwk;
      else header.kid = this.accountUrl;
      const protectedB64 = b64u(JSON.stringify(header));
      const payloadB64 = payload === '' ? '' : b64u(JSON.stringify(payload));
      const signature = crypto.sign('sha256', Buffer.from(`${protectedB64}.${payloadB64}`), {
        key: this.accountKey,
        dsaEncoding: 'ieee-p1363',
      });
      const res = await this.request(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/jose+json', Accept: opts.accept ?? 'application/json' },
        body: JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: b64u(signature) }),
      });
      const replay = res.headers.get('replay-nonce');
      if (replay) this.nonce = replay;
      const text = await res.text();
      if (res.ok) {
        let body: unknown = null;
        if ((res.headers.get('content-type') || '').includes('json') && text) body = JSON.parse(text);
        return { res, body, text };
      }
      let problem: { type?: string; detail?: string } = {};
      try {
        problem = JSON.parse(text);
      } catch {
        /* 非 JSON 错误体 */
      }
      const type = problem.type || '';
      if (type.endsWith(':badNonce') && attempt < 3) continue;
      throw new AcmeError(`ACME 请求失败 (HTTP ${res.status})${problemText(problem)}`, type, res.status);
    }
  }

  private async request(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response> {
    if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
      throw new Error(`ACME 地址必须为 https: ${url.slice(0, 80)}`);
    }
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.requestTimeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: ac.signal });
    } catch (err) {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const why = cause ? ` (${[cause.code, cause.message].filter(Boolean).join(': ')})` : '';
      throw new Error(`ACME 网络请求失败 (${new URL(url).host}): ${(err as Error).message}${why}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

function problemText(p?: { type?: string; detail?: string }): string {
  if (!p || (!p.type && !p.detail)) return '';
  const t = p.type ? p.type.replace('urn:ietf:params:acme:error:', '') : '';
  return `: ${[t, p.detail].filter(Boolean).join(' - ')}`;
}

function retryAfterMs(res: Response, fallback: number): number {
  const v = res.headers.get('retry-after');
  if (!v) return fallback;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.min(Math.max(secs * 1000, 200), 30_000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.min(Math.max(at - Date.now(), 200), 30_000) : fallback;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- CSR

/** IPv4 / IPv6 文本 → 网络字节序 (4 / 16 字节) */
export function ipToBytes(ip: string): Buffer {
  if (net.isIPv4(ip)) return Buffer.from(ip.split('.').map(Number));
  if (!net.isIPv6(ip)) throw new Error(`不是合法的 IP 地址: ${ip}`);
  let text = ip.replace(/%.*$/, '');
  const embedded = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (embedded) text = `${embedded[1]}0:0`;
  const halves = text.split('::');
  const parse = (s: string): number[] => (s ? s.split(':').map((h) => parseInt(h, 16)) : []);
  const head = parse(halves[0]);
  const tail = halves.length > 1 ? parse(halves[1]) : [];
  const groups = halves.length > 1 ? [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail] : head;
  if (embedded) {
    const b = embedded[2].split('.').map(Number);
    groups[6] = (b[0] << 8) | b[1];
    groups[7] = (b[2] << 8) | b[3];
  }
  if (groups.length !== 8) throw new Error(`不是合法的 IPv6 地址: ${ip}`);
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(g, i * 2));
  return out;
}

/**
 * PKCS#10 CSR：主题为空，仅含 subjectAltName = iPAddress (Let's Encrypt IP 证书不使用 CN)。
 */
export function buildIpCsr(ipBytes: Buffer, privateKey: crypto.KeyObject, publicKey: crypto.KeyObject): Buffer {
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const san = seq(oid('2.5.29.17'), tlv(0x04, seq(tlv(0x87, ipBytes))));
  const extensionRequest = seq(oid('1.2.840.113549.1.9.14'), set(seq(san)));
  const info = seq(tlv(0x02, Buffer.from([0])), seq(), spki, tlv(0xa0, extensionRequest));
  const signature = crypto.sign('sha256', info, { key: privateKey, dsaEncoding: 'der' });
  return seq(info, seq(oid('1.2.840.10045.4.3.2')), tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
}

export function csrToPem(der: Buffer): string {
  return toPem('CERTIFICATE REQUEST', der);
}
