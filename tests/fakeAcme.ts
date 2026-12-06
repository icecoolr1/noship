/**
 * 测试用 ACME CA (RFC 8555 子集)：校验 JWS 签名 / nonce / url，按 http-01 回调验证 keyAuthorization，
 * 解析 CSR (校验签名、取 SPKI 与 iPAddress SAN)，用内存 CA 真实签发 X.509 证书。
 */
import crypto from 'node:crypto';
import { derInteger, oid, seq, set, tlv, toPem, utcTime } from '../main/crypto/certs.js';

const BASE = 'https://acme.test';
export const FAKE_ACME_DIRECTORY = `${BASE}/directory`;

interface Order {
  id: number;
  account: string;
  identifiers: Array<{ type: string; value: string }>;
  profile?: string;
  status: 'pending' | 'ready' | 'valid' | 'invalid';
  authz: number;
  cert?: string;
}

interface Authz {
  id: number;
  order: number;
  ip: string;
  token: string;
  status: 'pending' | 'valid' | 'invalid';
  error?: { type: string; detail: string };
}

interface Tlv {
  tag: number;
  start: number;
  end: number;
  full: Buffer;
}

function readTlv(buf: Buffer, off: number): Tlv {
  const tag = buf[off];
  let len = buf[off + 1];
  let hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[off + 2 + i];
    hdr += n;
  }
  return { tag, start: off + hdr, end: off + hdr + len, full: buf.subarray(off, off + hdr + len) };
}

function children(buf: Buffer, t: Tlv): Tlv[] {
  const out: Tlv[] = [];
  for (let off = t.start; off < t.end; ) {
    const c = readTlv(buf, off);
    out.push(c);
    off = c.end;
  }
  return out;
}

function parseCsr(der: Buffer): { spki: Buffer; ips: string[] } {
  const top = readTlv(der, 0);
  const [info, , sigBits] = children(der, top);
  const [, , spki] = children(der, info);
  const pub = crypto.createPublicKey({ key: spki.full, format: 'der', type: 'spki' });
  const sig = der.subarray(sigBits.start + 1, sigBits.end);
  if (!crypto.verify('sha256', info.full, { key: pub, dsaEncoding: 'der' }, sig)) throw new Error('bad CSR signature');
  const sanOid = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]);
  const at = der.indexOf(sanOid, info.start);
  const ips: string[] = [];
  if (at >= 0) {
    const octet = readTlv(der, at + sanOid.length);
    const names = readTlv(der, octet.start);
    for (const n of children(der, names)) {
      if (n.tag === 0x87 && n.end - n.start === 4) ips.push([...der.subarray(n.start, n.end)].join('.'));
    }
  }
  return { spki: spki.full, ips };
}

export function makeFakeAcme(opts: { validate: (ip: string, token: string) => string | undefined }) {
  const ca = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const caName = seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from('NoShip Fake ACME CA')))));
  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));
  const signCert = (tbs: Buffer): Buffer => {
    const sig = crypto.sign('sha256', tbs, { key: ca.privateKey, dsaEncoding: 'der' });
    return seq(tbs, ecdsaSha256, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  };
  const caSpki = ca.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const now = Date.now();
  const caPem = toPem(
    'CERTIFICATE',
    signCert(seq(tlv(0xa0, derInteger(Buffer.from([2]))), derInteger(Buffer.from([1])), ecdsaSha256, caName, seq(utcTime(new Date(now - 86400e3)), utcTime(new Date(now + 3650 * 86400e3))), caName, caSpki))
  );

  const nonces = new Set<string>();
  const accounts = new Map<string, JsonWebKey>();
  const orders = new Map<number, Order>();
  const authzs = new Map<number, Authz>();
  const certs = new Map<string, string>();
  let seqNo = 0;
  const state = { badNonceOnce: false, requests: [] as Array<{ method: string; path: string }> };

  const newNonce = (): string => {
    const n = crypto.randomBytes(12).toString('base64url');
    nonces.add(n);
    return n;
  };
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': typeof body === 'string' ? 'application/pem-certificate-chain' : status >= 400 ? 'application/problem+json' : 'application/json', 'Replay-Nonce': newNonce(), ...headers },
    });
  const problem = (status: number, type: string, detail: string): Response => reply(status, { type: `urn:ietf:params:acme:error:${type}`, detail });
  const thumb = (jwk: JsonWebKey): string =>
    crypto.createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
  const orderView = (o: Order) => ({
    status: o.status,
    identifiers: o.identifiers,
    authorizations: [`${BASE}/authz/${o.authz}`],
    finalize: `${BASE}/order/${o.id}/finalize`,
    ...(o.cert ? { certificate: `${BASE}/cert/${o.cert}` } : {}),
  });
  const authzView = (a: Authz) => ({
    status: a.status,
    identifier: { type: 'ip', value: a.ip },
    challenges: [{ type: 'http-01', url: `${BASE}/chall/${a.id}`, token: a.token, status: a.status, ...(a.error ? { error: a.error } : {}) }],
  });

  function issue(o: Order, csrB64: string): void {
    const { spki, ips } = parseCsr(Buffer.from(csrB64, 'base64url'));
    const want = o.identifiers.map((i) => i.value).sort().join(',');
    if (ips.sort().join(',') !== want) throw new Error(`CSR identifiers ${ips} != order ${want}`);
    const serial = crypto.randomBytes(12);
    serial[0] &= 0x7f;
    const san = seq(oid('2.5.29.17'), tlv(0x04, seq(...ips.map((ip) => tlv(0x87, Buffer.from(ip.split('.').map(Number)))))));
    const t0 = Date.now();
    const tbs = seq(
      tlv(0xa0, derInteger(Buffer.from([2]))),
      derInteger(serial),
      ecdsaSha256,
      caName,
      seq(utcTime(new Date(t0 - 60e3)), utcTime(new Date(t0 + 160 * 3600e3))),
      seq(),
      spki,
      tlv(0xa3, seq(san))
    );
    const id = String(++seqNo);
    certs.set(id, toPem('CERTIFICATE', signCert(tbs)) + caPem);
    o.cert = id;
    o.status = 'valid';
  }

  const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response> => {
    const u = new URL(url);
    state.requests.push({ method: init.method, path: u.pathname });
    if (u.pathname === '/directory') {
      return reply(200, {
        newNonce: `${BASE}/new-nonce`,
        newAccount: `${BASE}/new-account`,
        newOrder: `${BASE}/new-order`,
        meta: { profiles: { classic: 'x', shortlived: 'y' } },
      });
    }
    if (u.pathname === '/new-nonce') return new Response(null, { status: 200, headers: { 'Replay-Nonce': newNonce() } });
    if (init.method !== 'POST') return problem(405, 'malformed', 'POST required');
    if (init.headers['Content-Type'] !== 'application/jose+json') return problem(415, 'malformed', 'bad content type');

    const jws = JSON.parse(init.body || '{}') as { protected: string; payload: string; signature: string };
    const header = JSON.parse(Buffer.from(jws.protected, 'base64url').toString()) as { alg: string; nonce: string; url: string; jwk?: JsonWebKey; kid?: string };
    if (header.alg !== 'ES256') return problem(400, 'badSignatureAlgorithm', header.alg);
    if (header.url !== url) return problem(400, 'unauthorized', 'url mismatch');
    if (!nonces.delete(header.nonce)) return problem(400, 'badNonce', 'unknown nonce');
    if (state.badNonceOnce && u.pathname === '/new-order') {
      state.badNonceOnce = false;
      return problem(400, 'badNonce', 'injected');
    }
    let jwk: JsonWebKey | undefined;
    let account = '';
    if (u.pathname === '/new-account') {
      if (!header.jwk || header.kid) return problem(400, 'malformed', 'newAccount requires jwk');
      jwk = header.jwk;
    } else {
      if (!header.kid || header.jwk) return problem(400, 'malformed', 'kid required');
      jwk = accounts.get(header.kid);
      account = header.kid;
      if (!jwk) return problem(400, 'accountDoesNotExist', header.kid);
    }
    const key = crypto.createPublicKey({ key: jwk as JsonWebKey, format: 'jwk' });
    const ok = crypto.verify('sha256', Buffer.from(`${jws.protected}.${jws.payload}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(jws.signature, 'base64url'));
    if (!ok) return problem(400, 'malformed', 'bad signature');
    const payload = jws.payload ? JSON.parse(Buffer.from(jws.payload, 'base64url').toString()) : null;

    const parts = u.pathname.split('/').filter(Boolean);
    if (parts[0] === 'new-account') {
      const t = thumb(jwk as JsonWebKey);
      const kid = `${BASE}/acct/${t.slice(0, 10)}`;
      const existed = accounts.has(kid);
      if (!payload?.termsOfServiceAgreed) return problem(400, 'userActionRequired', 'tos');
      accounts.set(kid, jwk as JsonWebKey);
      return reply(existed ? 200 : 201, { status: 'valid' }, { Location: kid });
    }
    if (parts[0] === 'new-order') {
      const ids = payload.identifiers as Array<{ type: string; value: string }>;
      if (ids.length !== 1 || ids[0].type !== 'ip') return problem(400, 'rejectedIdentifier', 'ip only');
      const o: Order = { id: ++seqNo, account, identifiers: ids, profile: payload.profile, status: 'pending', authz: ++seqNo };
      authzs.set(o.authz, { id: o.authz, order: o.id, ip: ids[0].value, token: crypto.randomBytes(24).toString('base64url'), status: 'pending' });
      orders.set(o.id, o);
      return reply(201, orderView(o), { Location: `${BASE}/order/${o.id}` });
    }
    if (parts[0] === 'authz') {
      const a = authzs.get(Number(parts[1]));
      return a ? reply(200, authzView(a)) : problem(404, 'malformed', 'no authz');
    }
    if (parts[0] === 'chall') {
      const a = authzs.get(Number(parts[1]));
      if (!a) return problem(404, 'malformed', 'no chall');
      const got = opts.validate(a.ip, a.token);
      const expected = `${a.token}.${thumb(jwk as JsonWebKey)}`;
      if (got === expected) {
        a.status = 'valid';
        const o = orders.get(a.order);
        if (o) o.status = 'ready';
      } else {
        a.status = 'invalid';
        a.error = { type: 'urn:ietf:params:acme:error:connection', detail: `${a.ip}: Fetching http://${a.ip}/.well-known/acme-challenge/${a.token}: Connection refused` };
        const o = orders.get(a.order);
        if (o) o.status = 'invalid';
      }
      return reply(200, { type: 'http-01', url, token: a.token, status: 'processing' }, { 'Retry-After': '0' });
    }
    if (parts[0] === 'order') {
      const o = orders.get(Number(parts[1]));
      if (!o || o.account !== account) return problem(404, 'malformed', 'no order');
      if (parts[2] === 'finalize') {
        if (o.status !== 'ready') return problem(403, 'orderNotReady', o.status);
        try {
          issue(o, payload.csr);
        } catch (err) {
          return problem(400, 'badCSR', (err as Error).message);
        }
      }
      return reply(200, orderView(o));
    }
    if (parts[0] === 'cert') {
      const pem = certs.get(parts[1]);
      return pem ? reply(200, pem) : problem(404, 'malformed', 'no cert');
    }
    return problem(404, 'malformed', 'unknown endpoint');
  };

  return { fetch, orders, state, caPem };
}
