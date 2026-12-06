import { buildAliyunRPCQuery, buildTencentTC3Request, buildVolcengineRequest, percentEncode } from './signing.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** 云 API 返回的业务错误 (含厂商错误码，便于区分鉴权失败 / 无权限 / 参数错误) */
export class CloudApiError extends Error {
  readonly code: string;
  readonly action: string;
  constructor(action: string, code: string, message: string) {
    super(`${action} 失败: ${code}${message ? `: ${message}` : ''}`);
    this.name = 'CloudApiError';
    this.code = code;
    this.action = action;
  }
}

const AUTH_ERROR = /InvalidAccessKeyId|SignatureDoesNotMatch|AuthFailure|InvalidAccessKey|SignatureNotMatch|IncompleteSignature|InvalidSecretId|SecretIdNotFound|InvalidCredential|AccessKeyNotFound|InvalidAuthorization|AuthenticationFailed/i;
const PERMISSION_ERROR = /Forbidden|NoPermission|UnauthorizedOperation|AccessDenied|NotAuthorized|OperationDenied\.NoPermission|Unauthorized/i;

export function isAuthError(err: unknown): boolean {
  return err instanceof CloudApiError && AUTH_ERROR.test(err.code);
}

export function isPermissionError(err: unknown): boolean {
  return err instanceof CloudApiError && !AUTH_ERROR.test(err.code) && PERMISSION_ERROR.test(err.code);
}

export function isNotFoundError(err: unknown): boolean {
  return err instanceof CloudApiError && /NotFound|NotExist|InvalidInstanceId|InvalidInstance\.NotFound/i.test(err.code);
}

/** 把错误信息里可能出现的 AK/SK 替换掉，并截断 */
export function scrubSecrets(message: string, secrets: string[]): string {
  let out = message;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('***');
  }
  return out.slice(0, 300);
}

export async function requestJson(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string
): Promise<any> {
  let resp: Response;
  try {
    resp = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const e = err as Error;
    const reason = e.name === 'TimeoutError' ? `超时 (${timeoutMs}ms)` : e.message || String(err);
    throw new Error(`${label} 网络请求失败: ${reason}`);
  }
  const text = await resp.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${label} 返回非 JSON 响应 (HTTP ${resp.status})`);
  }
  (data as { __httpStatus?: number }).__httpStatus = resp.status;
  return data;
}

/** 阿里云 RPC 参数：数组按 Key.1 / Key.2 展开，对象按 Key.Sub 展开 */
export type RpcValue = string | number | boolean | undefined | null | RpcValue[] | { [k: string]: RpcValue };

export function flattenRpcParams(params: Record<string, RpcValue>): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (prefix: string, v: RpcValue): void => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) {
      v.forEach((item, i) => walk(`${prefix}.${i + 1}`, item));
    } else if (typeof v === 'object') {
      for (const [k, sub] of Object.entries(v)) walk(`${prefix}.${k}`, sub);
    } else {
      out[prefix] = String(v);
    }
  };
  for (const [k, v] of Object.entries(params)) walk(k, v);
  return out;
}

/**
 * 统一的三云 OpenAPI 调用器 (纯 HTTP + 自签名，零 SDK)。
 * 只在内存中持有已解密的 AK/SK，调用方负责在用完后丢弃实例。
 */
export class CloudApi {
  readonly ak: string;
  readonly sk: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(ak: string, sk: string, opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {}) {
    this.ak = ak;
    this.sk = sk;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 15000;
  }

  scrub(message: string): string {
    return scrubSecrets(message, [this.ak, this.sk]);
  }

  /** 阿里云 RPC 风格 (ECS / VPC / BSS)，host 如 ecs.cn-hongkong.aliyuncs.com */
  async aliyun(host: string, version: string, action: string, params: Record<string, RpcValue> = {}): Promise<any> {
    const flat = flattenRpcParams({ Action: action, ...params });
    // 参数较多 (UserData 等) 时用 POST 表单，避免 URL 超长
    const usePost = Object.values(flat).reduce((n, v) => n + v.length, 0) > 1500;
    const method = usePost ? 'POST' : 'GET';
    const { query } = buildAliyunRPCQuery(this.ak, this.sk, flat, { method, version });
    const label = `阿里云 ${action}`;
    const data = usePost
      ? await requestJson(
          this.fetchImpl,
          `https://${host}/`,
          { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: query },
          this.timeoutMs,
          label
        )
      : await requestJson(this.fetchImpl, `https://${host}/?${query}`, { method: 'GET' }, this.timeoutMs, label);
    if (data.Code && !/^(200|Success|OK)$/i.test(String(data.Code))) {
      throw new CloudApiError(label, String(data.Code), this.scrub(String(data.Message ?? '')));
    }
    if (data.__httpStatus >= 400) throw new CloudApiError(label, `HTTP${data.__httpStatus}`, '');
    return data;
  }

  /** 腾讯云 TC3 (CVM / VPC / Billing)，service 如 cvm，host 默认 {service}.tencentcloudapi.com */
  async tencent(service: string, version: string, action: string, payload: unknown, region?: string): Promise<any> {
    const req = buildTencentTC3Request(this.ak, this.sk, {
      service,
      host: `${service}.tencentcloudapi.com`,
      action,
      version,
      region,
      payload: JSON.stringify(payload ?? {}),
    });
    const label = `腾讯云 ${action}`;
    const data = await requestJson(
      this.fetchImpl,
      req.url,
      { method: 'POST', headers: req.headers, body: req.body },
      this.timeoutMs,
      label
    );
    const err = data?.Response?.Error;
    if (err) throw new CloudApiError(label, String(err.Code), this.scrub(String(err.Message ?? '')));
    if (data.__httpStatus >= 400) throw new CloudApiError(label, `HTTP${data.__httpStatus}`, '');
    return data.Response ?? {};
  }

  /** 火山引擎 JSON 请求体风格 (如 VolcObserve 监控)：Action / Version 在 query，参数放 POST JSON */
  async volcJson(service: string, version: string, action: string, body: unknown, region: string): Promise<any> {
    const payload = JSON.stringify(body ?? {});
    const label = `火山引擎 ${action}`;
    const req = buildVolcengineRequest(this.ak, this.sk, {
      service,
      region,
      method: 'POST',
      query: { Action: action, Version: version },
      body: payload,
    });
    const data = await requestJson(
      this.fetchImpl,
      req.url,
      { method: 'POST', headers: { ...req.headers, 'Content-Type': 'application/json' }, body: payload },
      this.timeoutMs,
      label
    );
    const err = data?.ResponseMetadata?.Error;
    if (err) throw new CloudApiError(label, String(err.Code), this.scrub(String(err.Message ?? '')));
    if (data.__httpStatus >= 400) throw new CloudApiError(label, `HTTP${data.__httpStatus}`, '');
    return data.Result ?? {};
  }

  /** 火山引擎 (ECS / VPC / Billing)，参数按 RPC 规则展开到 query */
  async volc(
    service: string,
    version: string,
    action: string,
    params: Record<string, RpcValue>,
    region: string
  ): Promise<any> {
    const flat = flattenRpcParams(params);
    const label = `火山引擎 ${action}`;
    // 参数较多 (UserData 等) 时 Action/Version 留在 query，其余放 POST 表单
    const usePost = Object.values(flat).reduce((n, v) => n + v.length, 0) > 1500;
    let data: any;
    if (usePost) {
      const body = Object.keys(flat)
        .sort()
        .map((k) => `${percentEncode(k)}=${percentEncode(flat[k])}`)
        .join('&');
      const req = buildVolcengineRequest(this.ak, this.sk, {
        service,
        region,
        method: 'POST',
        query: { Action: action, Version: version },
        body,
      });
      data = await requestJson(
        this.fetchImpl,
        req.url,
        { method: 'POST', headers: { ...req.headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body },
        this.timeoutMs,
        label
      );
    } else {
      const req = buildVolcengineRequest(this.ak, this.sk, { service, region, query: { Action: action, Version: version, ...flat } });
      data = await requestJson(this.fetchImpl, req.url, { method: req.method, headers: req.headers }, this.timeoutMs, label);
    }
    const err = data?.ResponseMetadata?.Error;
    if (err) throw new CloudApiError(label, String(err.Code), this.scrub(String(err.Message ?? '')));
    if (data.__httpStatus >= 400) throw new CloudApiError(label, `HTTP${data.__httpStatus}`, '');
    return data.Result ?? {};
  }
}
