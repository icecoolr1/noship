import type {
  CloudProviderType,
  CloudRegion,
  InstanceTypeList,
  RegionListResult,
  SpotQuote,
} from '../../shared/models.js';
import { aliyunDriver } from './drivers/aliyun.js';
import { tencentDriver } from './drivers/tencent.js';
import type { CloudDriver, ExtendSpec, InstanceMetrics, InstanceState, LaunchedInstance, LaunchSpec, NetworkCache, PortRule, TerminateSpec } from './drivers/types.js';
import { volcengineDriver } from './drivers/volcengine.js';
import { CloudApi, CloudApiError, isAuthError, scrubSecrets, type FetchLike } from './http.js';
import { builtinRegions, fetchLiveRegions } from './regions.js';

export type { ExtendSpec, InstanceMetrics, InstanceState, LaunchedInstance, LaunchSpec, PortRule, TerminateSpec } from './drivers/types.js';

const REGION_CACHE_TTL_MS = 10 * 60 * 1000;
const TYPE_CACHE_TTL_MS = 5 * 60 * 1000;

const DRIVERS: Record<CloudProviderType, CloudDriver> = {
  aliyun: aliyunDriver,
  tencent: tencentDriver,
  volcengine: volcengineDriver,
};

const PROVIDER_LABEL: Record<CloudProviderType, string> = {
  aliyun: '阿里云',
  tencent: '腾讯云',
  volcengine: '火山引擎',
};

const INSTANCE_TYPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/;

export function validateInstanceType(instanceType: string): void {
  if (instanceType && !INSTANCE_TYPE_PATTERN.test(instanceType)) {
    throw new Error(`机型 ID 不合法: ${instanceType.slice(0, 64)} (仅允许字母、数字、点、下划线与中划线)`);
  }
}

/** 已解密的凭证 (仅在 vault.withDecryptedCredential 回调内存在) */
export interface CloudCreds {
  credentialId: string;
  provider: CloudProviderType;
  ak: string;
  sk: string;
}

export interface BalanceResult {
  balance: number | null;
  currency: string;
  /** 余额查询失败原因 (AK/SK 本身有效，例如子账号无账单权限) */
  error?: string;
}

/**
 * CloudOrchestrator：三云统一编排 (纯 HTTP + 自签名 OpenAPI)。
 * 余额、凭证校验、机型、竞价价格、购机、状态、销毁全部调用云厂商真实接口，不做任何估算或伪造。
 */
export class CloudOrchestrator {
  private readonly regionCache = new Map<string, { at: number; regions: CloudRegion[] }>();
  private readonly typeCache = new Map<string, { at: number; types: SpotQuote[] }>();
  private readonly networks = new Map<string, NetworkCache>();
  private readonly fetchImpl?: FetchLike;
  private readonly timeoutMs?: number;

  constructor(opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {}) {
    this.fetchImpl = opts.fetchImpl;
    this.timeoutMs = opts.timeoutMs;
  }

  private api(ak: string, sk: string): CloudApi {
    return new CloudApi(ak.trim(), sk.trim(), { fetchImpl: this.fetchImpl, timeoutMs: this.timeoutMs });
  }

  private driver(provider: CloudProviderType): CloudDriver {
    const d = DRIVERS[provider];
    if (!d) throw new Error(`不支持的云厂商: ${String(provider)}`);
    return d;
  }

  /**
   * 获取云厂商全量地域列表。
   * 提供 AK/SK 时调用 DescribeRegions 实时拉取 (10 分钟缓存)；无凭证或拉取失败时回退到内置地域表。
   */
  async listRegions(
    provider: CloudProviderType,
    creds?: { credentialId: string; ak: string; sk: string },
    opts: { refresh?: boolean } = {}
  ): Promise<RegionListResult> {
    const sorted = (regions: CloudRegion[]): CloudRegion[] =>
      [...regions].sort((a, b) => regionRank(provider, a.region) - regionRank(provider, b.region));

    if (!creds) {
      return { provider, source: 'builtin', fetched_at: new Date().toISOString(), regions: sorted(builtinRegions(provider)) };
    }

    const cacheKey = `${provider}:${creds.credentialId}`;
    const cached = this.regionCache.get(cacheKey);
    if (!opts.refresh && cached && Date.now() - cached.at < REGION_CACHE_TTL_MS) {
      return {
        provider,
        source: 'cache',
        credential_id: creds.credentialId,
        fetched_at: new Date(cached.at).toISOString(),
        regions: sorted(cached.regions),
      };
    }

    try {
      const live = await fetchLiveRegions(provider, creds.ak, creds.sk, { fetchImpl: this.fetchImpl });
      this.regionCache.set(cacheKey, { at: Date.now(), regions: live });
      return { provider, source: 'live', credential_id: creds.credentialId, fetched_at: new Date().toISOString(), regions: sorted(live) };
    } catch (err) {
      const fallback = cached?.regions ?? builtinRegions(provider);
      return {
        provider,
        source: cached ? 'cache' : 'builtin',
        credential_id: creds.credentialId,
        fetched_at: new Date(cached?.at ?? Date.now()).toISOString(),
        error: scrubSecrets((err as Error).message, [creds.ak, creds.sk]),
        regions: sorted(fallback),
      };
    }
  }

  invalidateCredentialCache(credentialId: string): void {
    for (const key of this.regionCache.keys()) {
      if (key.endsWith(`:${credentialId}`)) this.regionCache.delete(key);
    }
    for (const key of this.typeCache.keys()) {
      if (key.startsWith(`${credentialId}:`)) this.typeCache.delete(key);
    }
    this.networks.delete(credentialId);
  }

  /**
   * 录入凭证时的真实校验：
   * - 余额接口成功 → AK/SK 有效，返回真实可用余额；
   * - 鉴权失败 (AK 不存在 / 签名不匹配) → 抛错，凭证不入库；
   * - 无账单权限等其它业务错误 → 再调一次只读 DescribeRegions 确认 AK/SK 有效，余额记为 null 并附原因。
   */
  async verifyAndQueryBalance(provider: CloudProviderType, ak: string, sk: string): Promise<BalanceResult> {
    if (ak.trim().length < 6 || sk.trim().length < 8) {
      throw new Error(`${PROVIDER_LABEL[provider] ?? provider} AccessKey / SecretKey 长度不合法`);
    }
    const api = this.api(ak, sk);
    const driver = this.driver(provider);
    try {
      const { balance, currency } = await driver.queryBalance(api);
      return { balance: Math.round(balance * 100) / 100, currency };
    } catch (err) {
      if (isAuthError(err)) throw new Error(`AK/SK 校验失败: ${(err as Error).message}`);
      if (!(err instanceof CloudApiError)) {
        // 网络错误：无法确认凭证有效性，改用 ECS 接口再试一次
        try {
          await driver.verify(api);
        } catch (verifyErr) {
          if (isAuthError(verifyErr)) throw new Error(`AK/SK 校验失败: ${(verifyErr as Error).message}`);
          throw new Error(`无法连接${PROVIDER_LABEL[provider]} API 校验凭证: ${(verifyErr as Error).message}`);
        }
        return { balance: null, currency: 'CNY', error: api.scrub((err as Error).message) };
      }
      try {
        await driver.verify(api);
      } catch (verifyErr) {
        if (isAuthError(verifyErr)) throw new Error(`AK/SK 校验失败: ${(verifyErr as Error).message}`);
        throw new Error(`凭证校验失败: ${(verifyErr as Error).message}`);
      }
      return { balance: null, currency: 'CNY', error: api.scrub((err as Error).message) };
    }
  }

  /** 某地域当前有竞价库存的机型及实时竞价单价 (5 分钟缓存) */
  async listInstanceTypes(creds: CloudCreds, region: string, opts: { refresh?: boolean } = {}): Promise<InstanceTypeList> {
    const key = `${creds.credentialId}:${region}`;
    const cached = this.typeCache.get(key);
    if (!opts.refresh && cached && Date.now() - cached.at < TYPE_CACHE_TTL_MS) {
      return { provider: creds.provider, region, types: cached.types, fetched_at: new Date(cached.at).toISOString() };
    }
    const api = this.api(creds.ak, creds.sk);
    try {
      const types = await this.driver(creds.provider).listSpotTypes(api, region);
      this.typeCache.set(key, { at: Date.now(), types });
      return { provider: creds.provider, region, types, fetched_at: new Date().toISOString() };
    } catch (err) {
      return {
        provider: creds.provider,
        region,
        types: cached?.types ?? [],
        fetched_at: cached ? new Date(cached.at).toISOString() : undefined,
        error: api.scrub((err as Error).message),
      };
    }
  }

  /** 单个机型的实时库存与竞价单价 */
  async quoteType(creds: CloudCreds, region: string, instanceType: string): Promise<SpotQuote> {
    validateInstanceType(instanceType);
    return this.driver(creds.provider).quoteType(this.api(creds.ak, creds.sk), region, instanceType);
  }

  /**
   * 为申请挑选机型：指定机型时实时询价并确认有库存；未指定时取该地域实时最便宜的有库存机型。
   */
  async resolveLaunchQuote(creds: CloudCreds, region: string, instanceType: string): Promise<SpotQuote> {
    const label = PROVIDER_LABEL[creds.provider];
    if (instanceType) {
      const q = await this.quoteType(creds, region, instanceType);
      if (q.stock_status === 'sold_out') throw new Error(`${label} ${region} 的 ${instanceType} 竞价实例已售罄，请换机型或地域`);
      if (q.stock_status !== 'available' || !q.zone) throw new Error(`${label} ${region} 不提供 ${instanceType} 的竞价实例`);
      return q;
    }
    const list = await this.listInstanceTypes(creds, region);
    if (list.error && !list.types.length) throw new Error(`查询 ${label} ${region} 竞价机型失败: ${list.error}`);
    const q = list.types.find((t) => t.stock_status === 'available' && t.zone);
    if (!q) throw new Error(`${label} ${region} 当前没有可用的竞价机型库存`);
    return q;
  }

  async launch(creds: CloudCreds, spec: LaunchSpec): Promise<LaunchedInstance> {
    validateInstanceType(spec.instanceType);
    let net = this.networks.get(creds.credentialId);
    if (!net) {
      net = new Map();
      this.networks.set(creds.credentialId, net);
    }
    const api = this.api(creds.ak, creds.sk);
    try {
      return await this.driver(creds.provider).launch(api, spec, net);
    } catch (err) {
      throw new Error(api.scrub((err as Error).message));
    }
  }

  async describe(creds: CloudCreds, region: string, instanceId: string): Promise<InstanceState> {
    return this.driver(creds.provider).describe(this.api(creds.ak, creds.sk), region, instanceId);
  }

  async terminate(creds: CloudCreds, spec: TerminateSpec): Promise<void> {
    const api = this.api(creds.ak, creds.sk);
    try {
      await this.driver(creds.provider).terminate(api, spec);
    } catch (err) {
      throw new Error(api.scrub((err as Error).message));
    }
  }

  async extendLifetime(creds: CloudCreds, spec: ExtendSpec): Promise<void> {
    const api = this.api(creds.ak, creds.sk);
    try {
      await this.driver(creds.provider).extendLifetime(api, spec);
    } catch (err) {
      throw new Error(api.scrub((err as Error).message));
    }
  }

  supportsMonitorAgent(provider: CloudCreds['provider']): boolean {
    return typeof this.driver(provider).installMonitorAgent === 'function';
  }

  async installMonitorAgent(creds: CloudCreds, region: string, instanceId: string): Promise<void> {
    const driver = this.driver(creds.provider);
    if (!driver.installMonitorAgent) throw new Error('该云厂商暂不支持自动安装监控插件');
    const api = this.api(creds.ak, creds.sk);
    try {
      await driver.installMonitorAgent(api, region, instanceId);
    } catch (err) {
      throw new Error(api.scrub((err as Error).message));
    }
  }

  async openPorts(creds: CloudCreds, region: string, securityGroupId: string, ports: PortRule[]): Promise<void> {
    if (!securityGroupId) throw new Error('节点缺少安全组 ID，无法放行端口');
    const api = this.api(creds.ak, creds.sk);
    try {
      await this.driver(creds.provider).openPorts(api, region, securityGroupId, ports);
    } catch (err) {
      throw new Error(api.scrub((err as Error).message));
    }
  }

  /** 云监控读取实例最近的 CPU / 内存 / 磁盘使用率 */
  async metrics(creds: CloudCreds, region: string, instanceId: string): Promise<InstanceMetrics> {
    const api = this.api(creds.ak, creds.sk);
    try {
      return await this.driver(creds.provider).metrics(api, region, instanceId);
    } catch (err) {
      throw new Error(api.scrub((err as Error).message));
    }
  }

  async queryBalance(creds: CloudCreds): Promise<BalanceResult> {
    const api = this.api(creds.ak, creds.sk);
    try {
      const { balance, currency } = await this.driver(creds.provider).queryBalance(api);
      return { balance: Math.round(balance * 100) / 100, currency };
    } catch (err) {
      return { balance: null, currency: 'CNY', error: api.scrub((err as Error).message) };
    }
  }
}

const HOT_REGIONS: Record<CloudProviderType, string[]> = {
  aliyun: ['cn-hongkong', 'ap-southeast-1', 'ap-northeast-1', 'us-west-1'],
  tencent: ['ap-hongkong', 'ap-singapore', 'ap-tokyo', 'na-siliconvalley'],
  volcengine: ['cn-hongkong', 'ap-southeast-1', 'cn-guangzhou'],
};

/** 排序：常用海外热门地域 → 其它海外地域 → 中国内地地域 */
function regionRank(provider: CloudProviderType, region: string): number {
  const hot = HOT_REGIONS[provider].indexOf(region);
  if (hot >= 0) return hot;
  const mainland =
    (region.startsWith('cn-') && region !== 'cn-hongkong') ||
    /^ap-(guangzhou|shanghai|nanjing|beijing|chengdu|chongqing|shenzhen|tianjin)/.test(region);
  return mainland ? 200 : 100;
}
