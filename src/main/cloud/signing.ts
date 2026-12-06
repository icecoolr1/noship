import crypto from 'node:crypto';

/**
 * 三朵云 OpenAPI 签名与请求构造 (纯 node:crypto 实现，零第三方 SDK)
 * - 阿里云 RPC 风格签名 V1 (HMAC-SHA1)
 * - 腾讯云 TC3-HMAC-SHA256
 * - 火山引擎 HMAC-SHA256 (类 SigV4)
 */

/** RFC 3986 编码：仅保留 A-Z a-z 0-9 - _ . ~，空格编码为 %20 */
export function percentEncode(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function sha256Hex(data: string): string {
  return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

export function hmacSHA256(key: Buffer, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function canonicalQueryString(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
    .join('&');
}

// ---------------------------------------------------------------------------
// 阿里云 RPC 签名 V1
// ---------------------------------------------------------------------------

export interface AliyunRpcOptions {
  method?: 'GET' | 'POST';
  version?: string;
  now?: Date;
  nonce?: string;
}

export function buildAliyunRPCQuery(
  accessKeyId: string,
  accessKeySecret: string,
  params: Record<string, string>,
  opts: AliyunRpcOptions = {}
): { query: string; signature: string } {
  const method = opts.method ?? 'GET';
  const merged: Record<string, string> = {
    Format: 'JSON',
    Version: opts.version ?? '2014-05-26',
    AccessKeyId: accessKeyId,
    SignatureMethod: 'HMAC-SHA1',
    Timestamp: (opts.now ?? new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    SignatureVersion: '1.0',
    SignatureNonce: opts.nonce ?? crypto.randomUUID(),
    ...params,
  };
  const canonical = canonicalQueryString(merged);
  const stringToSign = `${method}&${percentEncode('/')}&${percentEncode(canonical)}`;
  const signature = crypto
    .createHmac('sha1', `${accessKeySecret}&`)
    .update(stringToSign, 'utf8')
    .digest('base64');
  return { query: `${canonical}&Signature=${percentEncode(signature)}`, signature };
}

export function signAliyunRPC(
  accessKeyId: string,
  accessKeySecret: string,
  params: Record<string, string>,
  method: 'GET' | 'POST' = 'POST'
): string {
  return buildAliyunRPCQuery(accessKeyId, accessKeySecret, params, { method }).signature;
}

// ---------------------------------------------------------------------------
// 腾讯云 TC3-HMAC-SHA256
// ---------------------------------------------------------------------------

export function signTencentTC3(
  secretId: string,
  secretKey: string,
  service: string,
  host: string,
  action: string,
  payload: string,
  now: Date
): { authorization: string; timestamp: number } {
  const timestamp = Math.floor(now.getTime() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const hashedPayload = sha256Hex(payload);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`;
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;

  const secretDate = hmacSHA256(Buffer.from(`TC3${secretKey}`, 'utf8'), date);
  const secretService = hmacSHA256(secretDate, service);
  const secretSigning = hmacSHA256(secretService, 'tc3_request');
  const signature = hmacSHA256(secretSigning, stringToSign).toString('hex');

  return {
    authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    timestamp,
  };
}

export interface TencentRequestSpec {
  service: string;
  host: string;
  action: string;
  version: string;
  region?: string;
  payload: string;
  now?: Date;
  language?: string;
}

export function buildTencentTC3Request(
  secretId: string,
  secretKey: string,
  spec: TencentRequestSpec
): { url: string; headers: Record<string, string>; body: string } {
  const { authorization, timestamp } = signTencentTC3(
    secretId,
    secretKey,
    spec.service,
    spec.host,
    spec.action,
    spec.payload,
    spec.now ?? new Date()
  );
  const headers: Record<string, string> = {
    Authorization: authorization,
    'Content-Type': 'application/json; charset=utf-8',
    'X-TC-Action': spec.action,
    'X-TC-Timestamp': String(timestamp),
    'X-TC-Version': spec.version,
    'X-TC-Language': spec.language ?? 'zh-CN',
  };
  if (spec.region) headers['X-TC-Region'] = spec.region;
  return { url: `https://${spec.host}/`, headers, body: spec.payload };
}

// ---------------------------------------------------------------------------
// 火山引擎 HMAC-SHA256
// ---------------------------------------------------------------------------

export interface VolcengineRequestSpec {
  service: string;
  region: string;
  host?: string;
  method?: 'GET' | 'POST';
  query: Record<string, string>;
  body?: string;
  now?: Date;
}

export function buildVolcengineRequest(
  ak: string,
  sk: string,
  spec: VolcengineRequestSpec
): { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; authorization: string } {
  const host = spec.host ?? 'open.volcengineapi.com';
  const method = spec.method ?? 'GET';
  const body = spec.body ?? '';
  const xDate = (spec.now ?? new Date())
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  const shortDate = xDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const query = canonicalQueryString(spec.query);

  const signedHeaders = 'host;x-content-sha256;x-date';
  const canonicalHeaders = `host:${host}\nx-content-sha256:${payloadHash}\nx-date:${xDate}\n`;
  const canonicalRequest = [method, '/', query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${shortDate}/${spec.region}/${spec.service}/request`;
  const stringToSign = `HMAC-SHA256\n${xDate}\n${scope}\n${sha256Hex(canonicalRequest)}`;

  const kDate = hmacSHA256(Buffer.from(sk, 'utf8'), shortDate);
  const kRegion = hmacSHA256(kDate, spec.region);
  const kService = hmacSHA256(kRegion, spec.service);
  const kSigning = hmacSHA256(kService, 'request');
  const signature = hmacSHA256(kSigning, stringToSign).toString('hex');
  const authorization = `HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url: `https://${host}/?${query}`,
    method,
    authorization,
    headers: {
      Authorization: authorization,
      'X-Date': xDate,
      'X-Content-Sha256': payloadHash,
    },
  };
}

export function signVolcengineV4(
  ak: string,
  sk: string,
  region: string,
  service: string,
  action: string,
  now: Date
): string {
  return buildVolcengineRequest(ak, sk, {
    service,
    region,
    query: { Action: action, Version: '2020-04-01' },
    now,
  }).authorization;
}
