import crypto from 'node:crypto';
import type { SpotQuote } from '../../../shared/models.js';
import { CloudApiError, isNotFoundError, type CloudApi } from '../http.js';
import {
  b64,
  cheapestLatest,
  collectMetrics,
  isDuplicateError,
  isoUtcSeconds,
  mapLimit,
  num,
  pickCandidates,
  round3,
  sleep,
  sortQuotes,
  type CloudDriver,
  type InstanceMetrics,
  type InstanceState,
  type NetworkCache,
  type PortRule,
} from './types.js';

const ECS_V = '2020-04-01';
const VPC_V = '2020-04-01';
const NAME = 'noship';

const PREFER = [/^ecs\.e-c1m[12]\./, /^ecs\.c3il\./, /^ecs\.g3il\./, /^ecs\.c3a\./, /^ecs\.c3i\./, /^ecs\.g3a\./, /^ecs\.g3i\./, /^ecs\.u1-/];
/** GPU / 裸金属 / 本地盘 / 高性能计算等不适合做节点的规格族 */
const EXCLUDE = /^ecs\.(gn|g1v|gni|ini|pni|hpc|ebm|i\d|d\d|r\d|hfr|sc|f\d|vgn|ml)/;

interface AvailMap {
  stock: Map<string, Set<string>>;
  soldOut: Set<string>;
}

async function availableTypes(api: CloudApi, region: string, instanceType?: string): Promise<AvailMap> {
  const data = await api.volc(
    'ecs',
    ECS_V,
    'DescribeAvailableResource',
    {
      DestinationResource: 'InstanceType',
      InstanceChargeType: 'PostPaid',
      SpotStrategy: 'SpotAsPriceGo',
      InstanceTypeId: instanceType,
    },
    region
  );
  const stock = new Map<string, Set<string>>();
  const seen = new Set<string>();
  for (const z of data?.AvailableZones ?? []) {
    for (const r of z?.AvailableResources ?? []) {
      for (const sr of r?.SupportedResources ?? []) {
        const t = String(sr.Value);
        seen.add(t);
        if (sr.Status === 'Available') {
          if (!stock.has(t)) stock.set(t, new Set());
          stock.get(t)!.add(String(z.ZoneId));
        }
      }
    }
  }
  return { stock, soldOut: new Set([...seen].filter((t) => !stock.has(t))) };
}

async function specs(api: CloudApi, region: string, types: string[]): Promise<Map<string, { cpu: number; mem: number }>> {
  const out = new Map<string, { cpu: number; mem: number }>();
  for (let i = 0; i < types.length; i += 20) {
    const data = await api.volc('ecs', ECS_V, 'DescribeInstanceTypes', { InstanceTypeIds: types.slice(i, i + 20), MaxResults: 100 }, region);
    for (const t of data?.InstanceTypes ?? []) {
      const memMiB = num(t?.Memory?.Size) ?? 0;
      out.set(String(t.InstanceTypeId), { cpu: num(t?.Processor?.Cpus) ?? 0, mem: Math.round((memMiB / 1024) * 10) / 10 });
    }
  }
  return out;
}

async function spotPrice(api: CloudApi, region: string, type: string, zones?: Set<string>) {
  const data = await api.volc(
    'ecs',
    ECS_V,
    'DescribeSpotPriceHistory',
    {
      InstanceTypeId: type,
      OsType: 'Linux',
      StartTime: isoUtcSeconds(new Date(Date.now() - 6 * 3600 * 1000)),
      MaxResults: 100,
    },
    region
  );
  const rows = (data?.SpotPrices ?? []).map((p: any) => ({
    zone: String(p.ZoneId),
    price: num(p.SpotPrice),
    ts: String(p.Timestamp ?? ''),
  }));
  return cheapestLatest(rows, zones);
}

function quote(region: string, type: string, zone: string, spec: { cpu: number; mem: number } | undefined, price: number | null, stock: SpotQuote['stock_status'], priceError?: string): SpotQuote {
  return {
    provider: 'volcengine',
    region,
    zone,
    instance_type: type,
    cpu: spec?.cpu ?? 0,
    memory_gb: spec?.mem ?? 0,
    spot_hourly_price_cny: round3(price),
    // 火山引擎竞价价格历史接口不返回按量原价
    on_demand_price_cny: null,
    discount_percent: null,
    traffic_price_per_gb_cny: null,
    stock_status: stock,
    price_error: priceError,
  };
}

async function quoteOne(api: CloudApi, region: string, type: string, avail: AvailMap, spec?: { cpu: number; mem: number }): Promise<SpotQuote> {
  const zones = avail.stock.get(type);
  if (!zones) return quote(region, type, '', spec, null, avail.soldOut.has(type) ? 'sold_out' : 'unknown');
  try {
    const p = await spotPrice(api, region, type, zones);
    return quote(region, type, p?.zone ?? [...zones][0], spec, p?.price ?? null, 'available', p ? undefined : '近 6 小时无竞价成交价');
  } catch (err) {
    return quote(region, type, [...zones][0], spec, null, 'available', (err as Error).message);
  }
}

async function pickImage(api: CloudApi, region: string, instanceType: string): Promise<string> {
  const data = await api.volc('ecs', ECS_V, 'DescribeImages', { Visibility: 'public', OsType: 'Linux', InstanceTypeId: instanceType, MaxResults: 100 }, region);
  const imgs: any[] = data?.Images ?? [];
  const tests: Array<(i: any) => boolean> = [
    (i) => i.Platform === 'Debian' && String(i.PlatformVersion).startsWith('12'),
    (i) => i.Platform === 'Ubuntu' && String(i.PlatformVersion).startsWith('24.04'),
    (i) => i.Platform === 'Ubuntu' && String(i.PlatformVersion).startsWith('22.04'),
    (i) => /Debian\s*12/i.test(String(i.ImageName)),
    (i) => /Ubuntu.*2[24]\.04/i.test(String(i.ImageName)),
  ];
  for (const t of tests) {
    const hit = imgs.filter(t).sort((a, b) => String(b.CreatedAt).localeCompare(String(a.CreatedAt)))[0];
    if (hit) return String(hit.ImageId);
  }
  throw new Error(`火山引擎 ${region} 未找到适配 ${instanceType} 的 Debian 12 / Ubuntu 公共镜像`);
}

async function waitFor(check: () => Promise<boolean>, label: string, timeoutMs = 60000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await sleep(2000);
  }
  throw new Error(`${label} 超时`);
}

async function ensureNetwork(api: CloudApi, region: string, zone: string, cache: NetworkCache) {
  const key = `volcengine:${region}:${zone}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const vpcs = await api.volc('vpc', VPC_V, 'DescribeVpcs', { VpcName: `${NAME}-vpc`, MaxResults: 100 }, region);
  let vpcId = String((vpcs?.Vpcs ?? []).find((v: any) => v.VpcName === `${NAME}-vpc`)?.VpcId ?? '');
  if (!vpcId) {
    const created = await api.volc('vpc', VPC_V, 'CreateVpc', { VpcName: `${NAME}-vpc`, CidrBlock: '172.16.0.0/16', Description: 'Created by No-Ship' }, region);
    vpcId = String(created?.VpcId ?? '');
    if (!vpcId) throw new Error('火山引擎 CreateVpc 未返回 VpcId');
    await waitFor(async () => {
      const d = await api.volc('vpc', VPC_V, 'DescribeVpcs', { VpcIds: [vpcId] }, region);
      return (d?.Vpcs ?? [])[0]?.Status === 'Available';
    }, '火山引擎 VPC 创建');
  }

  const subnets = await api.volc('vpc', VPC_V, 'DescribeSubnets', { VpcId: vpcId, MaxResults: 100 }, region);
  const all: any[] = subnets?.Subnets ?? [];
  let subnetId = String(all.find((s) => s.ZoneId === zone)?.SubnetId ?? '');
  if (!subnetId) {
    const used = new Set(all.map((s) => String(s.CidrBlock)));
    let n = 1;
    while (used.has(`172.16.${n}.0/24`)) n++;
    const created = await api.volc('vpc', VPC_V, 'CreateSubnet', { VpcId: vpcId, ZoneId: zone, CidrBlock: `172.16.${n}.0/24`, SubnetName: `${NAME}-${zone}` }, region);
    subnetId = String(created?.SubnetId ?? '');
    if (!subnetId) throw new Error('火山引擎 CreateSubnet 未返回 SubnetId');
    await waitFor(async () => {
      const d = await api.volc('vpc', VPC_V, 'DescribeSubnets', { SubnetIds: [subnetId] }, region);
      return (d?.Subnets ?? [])[0]?.Status === 'Available';
    }, '火山引擎子网创建');
  }

  const sgs = await api.volc('vpc', VPC_V, 'DescribeSecurityGroups', { VpcId: vpcId, MaxResults: 100 }, region);
  let securityGroupId = String((sgs?.SecurityGroups ?? []).find((g: any) => g.SecurityGroupName === `${NAME}-sg`)?.SecurityGroupId ?? '');
  if (!securityGroupId) {
    const created = await api.volc('vpc', VPC_V, 'CreateSecurityGroup', { VpcId: vpcId, SecurityGroupName: `${NAME}-sg`, Description: 'Created by No-Ship' }, region);
    securityGroupId = String(created?.SecurityGroupId ?? '');
    if (!securityGroupId) throw new Error('火山引擎 CreateSecurityGroup 未返回安全组 ID');
    await waitFor(async () => {
      const d = await api.volc('vpc', VPC_V, 'DescribeSecurityGroups', { SecurityGroupIds: [securityGroupId] }, region);
      return (d?.SecurityGroups ?? [])[0]?.Status === 'Available';
    }, '火山引擎安全组创建');
    try {
      await api.volc('vpc', VPC_V, 'AuthorizeSecurityGroupEgress', { SecurityGroupId: securityGroupId, Protocol: 'all', PortStart: -1, PortEnd: -1, CidrIp: '0.0.0.0/0', Policy: 'accept', Priority: 1 }, region);
    } catch (err) {
      if (!isDuplicateError(err)) throw err;
    }
  }
  await authorize(api, region, securityGroupId, [{ port: 22, protocol: 'tcp' }]);

  const out = { vpcId, subnetId, securityGroupId };
  cache.set(key, out);
  return out;
}

function ruleParams(sg: string, p: PortRule) {
  return { SecurityGroupId: sg, Protocol: p.protocol, PortStart: p.port, PortEnd: p.port, CidrIp: '0.0.0.0/0', Policy: 'accept', Priority: 1, Description: 'No-Ship' };
}

async function authorize(api: CloudApi, region: string, sg: string, ports: PortRule[]): Promise<void> {
  for (const p of ports) {
    try {
      await api.volc('vpc', VPC_V, 'AuthorizeSecurityGroupIngress', ruleParams(sg, p), region);
    } catch (err) {
      if (!isDuplicateError(err)) throw err;
    }
  }
}

/** 一次性随机登录密码 (火山引擎 RunInstances 要求密码或密钥对二选一)，不保存；cloud-init 会禁用密码登录 */
function throwawayPassword(): string {
  return `Ns${crypto.randomBytes(12).toString('base64url').replace(/[-_]/g, 'x')}9!`;
}

export const volcengineDriver: CloudDriver = {
  openPorts(api, region, securityGroupId, ports) {
    return authorize(api, region, securityGroupId, ports);
  },

  async queryBalance(api) {
    const data = await api.volc('billing', '2022-01-01', 'QueryBalanceAcct', {}, 'cn-beijing');
    const balance = num(data?.AvailableBalance);
    if (balance === null) throw new Error('火山引擎 QueryBalanceAcct 未返回可用余额');
    return { balance, currency: 'CNY' };
  },

  async verify(api) {
    await api.volc('ecs', ECS_V, 'DescribeRegions', { MaxResults: 10 }, 'cn-beijing');
  },

  async listSpotTypes(api, region) {
    const avail = await availableTypes(api, region);
    const candidates = pickCandidates([...avail.stock.keys()], PREFER, EXCLUDE, 24);
    const spec = await specs(api, region, candidates);
    const small = candidates
      .filter((t) => {
        const s = spec.get(t);
        return s && s.cpu >= 1 && s.cpu <= 4 && s.mem <= 16;
      })
      .slice(0, 12);
    const quotes = await mapLimit(small, 4, (t) => quoteOne(api, region, t, avail, spec.get(t)));
    return sortQuotes(quotes);
  },

  async quoteType(api, region, type) {
    const [avail, spec] = await Promise.all([availableTypes(api, region, type), specs(api, region, [type])]);
    return quoteOne(api, region, type, avail, spec.get(type));
  },

  async launch(api, spec, cache) {
    const net = await ensureNetwork(api, spec.region, spec.zone, cache);
    await authorize(api, spec.region, net.securityGroupId, spec.openPorts);
    const imageId = await pickImage(api, spec.region, spec.instanceType);
    const base: Record<string, any> = {
      ZoneId: spec.zone,
      InstanceTypeId: spec.instanceType,
      ImageId: imageId,
      InstanceName: spec.nodeName,
      HostName: 'noship',
      Password: throwawayPassword(),
      InstanceChargeType: 'PostPaid',
      SpotStrategy: 'SpotAsPriceGo',
      Count: 1,
      UserData: b64(spec.userData),
      NetworkInterfaces: [{ SubnetId: net.subnetId, SecurityGroupIds: [net.securityGroupId] }],
      EipAddress: { BandwidthMbps: 100, ChargeType: 'PayByTraffic', ReleaseWithInstance: true },
    };
    let lastErr: unknown;
    for (const size of [20, 40]) {
      try {
        const data = await api.volc('ecs', ECS_V, 'RunInstances', { ...base, Volumes: [{ Size: size, VolumeType: 'ESSD_PL0', DeleteWithInstance: true }] }, spec.region);
        const id = String((data?.InstanceIds ?? [])[0] ?? '');
        if (!id) throw new Error('火山引擎 RunInstances 未返回实例 ID');
        return { instanceId: id, zone: spec.zone, vpcId: net.vpcId, securityGroupId: net.securityGroupId, keyPairName: '', extra: { imageId, subnetId: net.subnetId } };
      } catch (err) {
        lastErr = err;
        if (!(err instanceof CloudApiError) || !/Volume|Size|Disk/i.test(err.code + err.message)) throw err;
      }
    }
    throw lastErr;
  },

  async describe(api, region, instanceId): Promise<InstanceState> {
    const data = await api.volc('ecs', ECS_V, 'DescribeInstances', { InstanceIds: [instanceId] }, region);
    const inst = (data?.Instances ?? [])[0];
    if (!inst) return { state: 'missing', publicIp: '', rawStatus: 'NotFound' };
    const status = String(inst.Status ?? '');
    const map: Record<string, InstanceState['state']> = {
      CREATING: 'pending',
      STARTING: 'pending',
      REBOOTING: 'pending',
      RUNNING: 'running',
      STOPPING: 'stopped',
      STOPPED: 'stopped',
      DELETING: 'terminating',
      ERROR: 'failed',
    };
    return {
      state: map[status] ?? 'pending',
      publicIp: String(inst?.EipAddress?.IpAddress ?? ''),
      rawStatus: status,
    };
  },

  async extendLifetime() {
    // 火山引擎启动时没有设置云端定时释放，续期只需推迟本机看门狗与节点内关机兜底
  },

  async terminate(api, spec) {
    try {
      await api.volc('ecs', ECS_V, 'DeleteInstance', { InstanceId: spec.instanceId }, spec.region);
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
    if (spec.securityGroupId) {
      for (const p of spec.openPorts) {
        try {
          await api.volc('vpc', VPC_V, 'RevokeSecurityGroupIngress', ruleParams(spec.securityGroupId, p), spec.region);
        } catch {
          /* 规则清理失败不影响实例释放 */
        }
      }
    }
  },

  async metrics(api, region, instanceId): Promise<InstanceMetrics> {
    const end = Math.floor(Date.now() / 1000);
    const start = end - 10 * 60;
    const query = async (metric: string): Promise<number | null> => {
      const data = await api.volcJson(
        'volc_observe',
        '2018-01-01',
        'GetMetricData',
        {
          Region: region,
          Namespace: 'VCM_ECS',
          MetricName: metric,
          StartTime: start,
          EndTime: end,
          Instances: [{ Dimensions: [{ Name: 'ResourceID', Value: instanceId }] }],
        },
        region
      );
      const points: Array<{ Value?: unknown }> = data?.MetricDataResults?.[0]?.DataPoints ?? [];
      for (let i = points.length - 1; i >= 0; i--) {
        const v = num(points[i]?.Value);
        if (v !== null) return v;
      }
      return null;
    };
    return collectMetrics({
      cpu: () => query('CpuTotal'),
      mem: () => query('MemoryUsedUtilization'),
      disk: () => query('DiskUsageUtilization'),
    });
  },
};
