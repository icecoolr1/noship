import type { SpotQuote } from '../../../shared/models.js';
import type { CloudApi } from '../http.js';

export interface PortRule {
  port: number;
  protocol: 'tcp' | 'udp';
}

export interface LaunchSpec {
  region: string;
  zone: string;
  instanceType: string;
  nodeName: string;
  /** 原始脚本，驱动负责 Base64 */
  userData: string;
  sshPublicKey: string;
  openPorts: PortRule[];
  /** >0 时同时在云端设置定时释放 (阿里云 AutoReleaseTime / 腾讯云 ActionTimer) */
  ttlSeconds: number;
}

export interface LaunchedInstance {
  instanceId: string;
  zone: string;
  vpcId: string;
  securityGroupId: string;
  keyPairName: string;
  extra: Record<string, string>;
}

export interface InstanceState {
  state: 'pending' | 'running' | 'stopped' | 'terminating' | 'failed' | 'missing';
  publicIp: string;
  /** 云厂商提示的竞价回收 (如阿里云 OperationLocks = Recycling) */
  reclaimWarning?: string;
  rawStatus: string;
}

export interface ExtendSpec {
  region: string;
  instanceId: string;
  /** 云端定时释放的新时间 (UTC) */
  releaseAt: Date;
}

export interface TerminateSpec {
  region: string;
  instanceId: string;
  securityGroupId: string;
  openPorts: PortRule[];
  extra: Record<string, string>;
}

/** 网络资源缓存 (VPC / 交换机 / 安全组)，同一凭证 + 地域 + 可用区复用 */
export type NetworkCache = Map<string, { vpcId: string; subnetId: string; securityGroupId: string }>;

/** 实例资源使用率 (百分比 0-100)，云监控没有数据 (例如未安装监控 agent) 时为 null */
export interface InstanceMetrics {
  cpu_pct: number | null;
  mem_pct: number | null;
  disk_pct: number | null;
  /** 部分指标取数失败的原因 (如无监控读权限) */
  note?: string;
}

export interface CloudDriver {
  queryBalance(api: CloudApi): Promise<{ balance: number; currency: string }>;
  /** 轻量只读调用，用于余额无权限时确认 AK/SK 有效 */
  verify(api: CloudApi): Promise<void>;
  listSpotTypes(api: CloudApi, region: string): Promise<SpotQuote[]>;
  quoteType(api: CloudApi, region: string, instanceType: string): Promise<SpotQuote>;
  launch(api: CloudApi, spec: LaunchSpec, net: NetworkCache): Promise<LaunchedInstance>;
  describe(api: CloudApi, region: string, instanceId: string): Promise<InstanceState>;
  terminate(api: CloudApi, spec: TerminateSpec): Promise<void>;
  /** 推迟云端定时释放时间 (续期)；云厂商没有定时释放功能时为空操作 */
  extendLifetime(api: CloudApi, spec: ExtendSpec): Promise<void>;
  /** 可选：为实例安装厂商监控插件 (目前仅阿里云)，尽力而为 */
  installMonitorAgent?(api: CloudApi, region: string, instanceId: string): Promise<void>;
  /** 安全组放行入站端口 (幂等，规则已存在视为成功) */
  openPorts(api: CloudApi, region: string, securityGroupId: string, ports: PortRule[]): Promise<void>;
  /** 云监控读取实例最近的 CPU / 内存 / 磁盘使用率 (只读) */
  metrics(api: CloudApi, region: string, instanceId: string): Promise<InstanceMetrics>;
}

// ---------------------------------------------------------------- helpers

/** 并发取三项指标：全部失败则抛出首个错误；部分失败只记录原因，其余照常返回 */
export async function collectMetrics(fetchers: {
  cpu: () => Promise<number | null>;
  mem: () => Promise<number | null>;
  disk: () => Promise<number | null>;
}): Promise<InstanceMetrics> {
  const [cpu, mem, disk] = await Promise.allSettled([fetchers.cpu(), fetchers.mem(), fetchers.disk()]);
  const failed = [cpu, mem, disk].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed.length === 3) throw failed[0].reason;
  const val = (r: PromiseSettledResult<number | null>): number | null => (r.status === 'fulfilled' ? pct(r.value) : null);
  return {
    cpu_pct: val(cpu),
    mem_pct: val(mem),
    disk_pct: val(disk),
    note: failed.length ? String((failed[0].reason as Error)?.message ?? failed[0].reason).slice(0, 200) : undefined,
  };
}

/** 限制到 0-100 并保留一位小数 */
export function pct(v: number | null): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  return Math.round(Math.min(100, Math.max(0, v)) * 10) / 10;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const SIZE_ORDER = ['nano', 'micro', 'small', 'medium', 'large', 'xlarge', '2xlarge', '3xlarge', '4xlarge'];

/** 规格后缀排序：small < medium < large < xlarge < 2xlarge … */
export function sizeRank(type: string): number {
  const suffix = type.toLowerCase().split('.').pop() ?? '';
  const i = SIZE_ORDER.indexOf(suffix);
  if (i >= 0) return i;
  const m = /^(\d+)xlarge$/.exec(suffix);
  return m ? 4 + Number(m[1]) : 50;
}

/**
 * 从「有库存的全部机型」中挑出少量候选再去查实时价格 (每个机型一次询价调用，不能全量)。
 * 只做挑选顺序，价格、规格、库存都以云厂商返回为准。
 */
export function pickCandidates(types: string[], prefer: RegExp[], exclude: RegExp, limit: number): string[] {
  const score = (t: string): number => {
    const i = prefer.findIndex((re) => re.test(t));
    return (i < 0 ? prefer.length : i) * 100 + sizeRank(t);
  };
  return [...new Set(types)]
    .filter((t) => !exclude.test(t) && sizeRank(t) <= SIZE_ORDER.indexOf('xlarge'))
    .sort((a, b) => score(a) - score(b) || a.localeCompare(b))
    .slice(0, limit);
}

export function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

export function round3(v: number | null): number | null {
  return v === null ? null : Math.round(v * 1000) / 1000;
}

export function discount(spot: number | null, onDemand: number | null): number | null {
  if (spot === null || onDemand === null || onDemand <= 0 || spot > onDemand) return null;
  return Math.round((1 - spot / onDemand) * 100);
}

export function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

export function isoUtcSeconds(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** 资源已存在 / 规则重复类错误：幂等操作时忽略 */
export function isDuplicateError(err: unknown): boolean {
  return err instanceof Error && /Duplicate|AlreadyExist|Exist|Conflict|RuleExist/i.test((err as { code?: string }).code ?? err.message);
}

/** 按最新时间戳取每个可用区的价格，返回最便宜的可用区 */
export function cheapestLatest(
  rows: Array<{ zone: string; price: number | null; origin?: number | null; ts: string }>,
  allowedZones?: Set<string>
): { zone: string; price: number; origin: number | null } | null {
  const latest = new Map<string, { price: number; origin: number | null; ts: string }>();
  for (const r of rows) {
    if (r.price === null) continue;
    if (allowedZones && allowedZones.size && !allowedZones.has(r.zone)) continue;
    const cur = latest.get(r.zone);
    if (!cur || r.ts > cur.ts) latest.set(r.zone, { price: r.price, origin: r.origin ?? null, ts: r.ts });
  }
  let best: { zone: string; price: number; origin: number | null } | null = null;
  for (const [zone, v] of latest) {
    if (!best || v.price < best.price) best = { zone, price: v.price, origin: v.origin };
  }
  return best;
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}

export function sortQuotes(quotes: SpotQuote[]): SpotQuote[] {
  const stockRank = (q: SpotQuote): number => (q.stock_status === 'sold_out' ? 2 : q.spot_hourly_price_cny === null ? 1 : 0);
  return quotes.sort(
    (a, b) =>
      stockRank(a) - stockRank(b) ||
      (a.spot_hourly_price_cny ?? Infinity) - (b.spot_hourly_price_cny ?? Infinity) ||
      a.cpu - b.cpu ||
      a.memory_gb - b.memory_gb
  );
}
