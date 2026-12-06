import type { SpotQuote } from '../../../shared/models.js';
import { CloudApiError, isAuthError, isNotFoundError, isPermissionError, type CloudApi } from '../http.js';
import {
  b64,
  cheapestLatest,
  collectMetrics,
  discount,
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

const ECS = 'ecs.aliyuncs.com';
const VPC = 'vpc.aliyuncs.com';
const ECS_V = '2014-05-26';
const VPC_V = '2016-04-28';
const CMS = 'metrics.cn-hangzhou.aliyuncs.com';
const CMS_V = '2019-01-01';
const NAME = 'noship';

const PREFER = [
  /^ecs\.e-c1m[12]\./,
  /^ecs\.u1-c1m[12]\./,
  /^ecs\.t6-c1m[12]\./,
  /^ecs\.c[789]a?\./,
  /^ecs\.g[789]a?\./,
  /^ecs\.c[789]i\./,
  /^ecs\.u1-/,
  /^ecs\.e-/,
];
/** GPU / FPGA / 裸金属 / 本地盘 / 超算等不适合做节点的规格族 */
const EXCLUDE = /^ecs\.(v?gn|ga|f\d|ebm|scc|sccg|d\d|i\d|re\d|hfr|r\d|se1|t5-lc|xn|n1|n2|e3|s6|ic5|vgn)/;

interface AvailMap {
  /** 机型 -> 有库存的可用区 */
  stock: Map<string, Set<string>>;
  soldOut: Set<string>;
}

async function availableTypes(api: CloudApi, region: string, instanceType?: string): Promise<AvailMap> {
  const data = await api.aliyun(ECS, ECS_V, 'DescribeAvailableResource', {
    RegionId: region,
    DestinationResource: 'InstanceType',
    InstanceChargeType: 'PostPaid',
    SpotStrategy: 'SpotAsPriceGo',
    InstanceType: instanceType,
  });
  const stock = new Map<string, Set<string>>();
  const seen = new Set<string>();
  for (const z of data?.AvailableZones?.AvailableZone ?? []) {
    for (const r of z?.AvailableResources?.AvailableResource ?? []) {
      for (const sr of r?.SupportedResources?.SupportedResource ?? []) {
        const t = String(sr.Value);
        seen.add(t);
        if (sr.Status === 'Available' && sr.StatusCategory !== 'WithoutStock' && sr.StatusCategory !== 'ClosedWithoutStock') {
          if (!stock.has(t)) stock.set(t, new Set());
          stock.get(t)!.add(String(z.ZoneId));
        }
      }
    }
  }
  return { stock, soldOut: new Set([...seen].filter((t) => !stock.has(t))) };
}

async function specs(api: CloudApi, types: string[]): Promise<Map<string, { cpu: number; mem: number }>> {
  const out = new Map<string, { cpu: number; mem: number }>();
  for (let i = 0; i < types.length; i += 10) {
    const data = await api.aliyun(ECS, ECS_V, 'DescribeInstanceTypes', { InstanceTypes: types.slice(i, i + 10) });
    for (const t of data?.InstanceTypes?.InstanceType ?? []) {
      out.set(String(t.InstanceTypeId), { cpu: num(t.CpuCoreCount) ?? 0, mem: num(t.MemorySize) ?? 0 });
    }
  }
  return out;
}

async function spotPrice(api: CloudApi, region: string, type: string, zones?: Set<string>) {
  const data = await api.aliyun(ECS, ECS_V, 'DescribeSpotPriceHistory', {
    RegionId: region,
    NetworkType: 'vpc',
    InstanceType: type,
    OSType: 'linux',
    StartTime: isoUtcSeconds(new Date(Date.now() - 6 * 3600 * 1000)),
  });
  const rows = (data?.SpotPrices?.SpotPriceType ?? []).map((p: any) => ({
    zone: String(p.ZoneId),
    price: num(p.SpotPrice),
    origin: num(p.OriginPrice),
    ts: String(p.Timestamp ?? ''),
  }));
  return cheapestLatest(rows, zones);
}

function quote(region: string, type: string, zone: string, spec: { cpu: number; mem: number } | undefined, price: { price: number; origin: number | null } | null, stock: SpotQuote['stock_status'], priceError?: string): SpotQuote {
  const spot = round3(price?.price ?? null);
  const onDemand = round3(price?.origin ?? null);
  return {
    provider: 'aliyun',
    region,
    zone,
    instance_type: type,
    cpu: spec?.cpu ?? 0,
    memory_gb: spec?.mem ?? 0,
    spot_hourly_price_cny: spot,
    on_demand_price_cny: onDemand,
    discount_percent: discount(spot, onDemand),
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
    return quote(region, type, p?.zone ?? [...zones][0], spec, p, 'available', p ? undefined : '近 6 小时无竞价成交价');
  } catch (err) {
    return quote(region, type, [...zones][0], spec, null, 'available', (err as Error).message);
  }
}

async function pickImage(api: CloudApi, region: string, instanceType: string): Promise<string> {
  for (const name of ['debian_12', 'ubuntu_24', 'ubuntu_22']) {
    const data = await api.aliyun(ECS, ECS_V, 'DescribeImages', {
      RegionId: region,
      ImageOwnerAlias: 'system',
      OSType: 'linux',
      ImageName: `${name}*`,
      InstanceType: instanceType,
      Status: 'Available',
      PageSize: 50,
    });
    const imgs: any[] = data?.Images?.Image ?? [];
    const hit = imgs.filter((i) => String(i.ImageName).startsWith(name)).sort((a, b) => String(b.CreationTime).localeCompare(String(a.CreationTime)))[0];
    if (hit) return String(hit.ImageId);
  }
  throw new Error(`阿里云 ${region} 未找到适配 ${instanceType} 的 Debian 12 / Ubuntu 公共镜像`);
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
  const key = `aliyun:${region}:${zone}`;
  const hit = cache.get(key);
  if (hit) return hit;

  let vpcId = '';
  const vpcs = await api.aliyun(VPC, VPC_V, 'DescribeVpcs', { RegionId: region, VpcName: `${NAME}-vpc`, PageSize: 50 });
  const existing = (vpcs?.Vpcs?.Vpc ?? []).find((v: any) => v.VpcName === `${NAME}-vpc`);
  if (existing) {
    vpcId = String(existing.VpcId);
  } else {
    const created = await api.aliyun(VPC, VPC_V, 'CreateVpc', { RegionId: region, CidrBlock: '172.16.0.0/16', VpcName: `${NAME}-vpc`, Description: 'Created by No-Ship' });
    vpcId = String(created.VpcId);
    await waitFor(async () => {
      const d = await api.aliyun(VPC, VPC_V, 'DescribeVpcs', { RegionId: region, VpcId: vpcId });
      return (d?.Vpcs?.Vpc ?? [])[0]?.Status === 'Available';
    }, '阿里云 VPC 创建');
  }

  const vsw = await api.aliyun(VPC, VPC_V, 'DescribeVSwitches', { RegionId: region, VpcId: vpcId, PageSize: 50 });
  const all: any[] = vsw?.VSwitches?.VSwitch ?? [];
  let subnetId = String(all.find((v) => v.ZoneId === zone)?.VSwitchId ?? '');
  if (!subnetId) {
    const used = new Set(all.map((v) => String(v.CidrBlock)));
    let n = 1;
    while (used.has(`172.16.${n}.0/24`)) n++;
    const created = await api.aliyun(VPC, VPC_V, 'CreateVSwitch', { RegionId: region, ZoneId: zone, VpcId: vpcId, CidrBlock: `172.16.${n}.0/24`, VSwitchName: `${NAME}-${zone}` });
    subnetId = String(created.VSwitchId);
    await waitFor(async () => {
      const d = await api.aliyun(VPC, VPC_V, 'DescribeVSwitches', { RegionId: region, VSwitchId: subnetId });
      return (d?.VSwitches?.VSwitch ?? [])[0]?.Status === 'Available';
    }, '阿里云交换机创建');
  }

  const sgs = await api.aliyun(ECS, ECS_V, 'DescribeSecurityGroups', { RegionId: region, VpcId: vpcId, SecurityGroupName: `${NAME}-sg` });
  let securityGroupId = String((sgs?.SecurityGroups?.SecurityGroup ?? [])[0]?.SecurityGroupId ?? '');
  if (!securityGroupId) {
    const created = await api.aliyun(ECS, ECS_V, 'CreateSecurityGroup', { RegionId: region, VpcId: vpcId, SecurityGroupName: `${NAME}-sg`, Description: 'Created by No-Ship' });
    securityGroupId = String(created.SecurityGroupId);
  }
  await authorize(api, region, securityGroupId, [{ port: 22, protocol: 'tcp' }]);

  const out = { vpcId, subnetId, securityGroupId };
  cache.set(key, out);
  return out;
}

function permissions(ports: PortRule[]) {
  return ports.map((p) => ({
    IpProtocol: p.protocol.toUpperCase(),
    PortRange: `${p.port}/${p.port}`,
    SourceCidrIp: '0.0.0.0/0',
    Policy: 'accept',
    Priority: 1,
    Description: 'No-Ship',
  }));
}

async function authorize(api: CloudApi, region: string, sg: string, ports: PortRule[]): Promise<void> {
  try {
    await api.aliyun(ECS, ECS_V, 'AuthorizeSecurityGroup', { RegionId: region, SecurityGroupId: sg, Permissions: permissions(ports) });
  } catch (err) {
    if (!isDuplicateError(err)) throw err;
  }
}

const DISK_CATEGORIES = [undefined, 'cloud_essd_entry', 'cloud_auto', 'cloud_essd', 'cloud_efficiency'];

export const aliyunDriver: CloudDriver = {
  openPorts(api, region, securityGroupId, ports) {
    return authorize(api, region, securityGroupId, ports);
  },

  async queryBalance(api) {
    let data: any;
    try {
      data = await api.aliyun('business.aliyuncs.com', '2017-12-14', 'QueryAccountBalance', {});
    } catch (err) {
      if (isAuthError(err) || isPermissionError(err) || !(err instanceof CloudApiError)) throw err;
      // 国际站账号使用新加坡账单接入点
      data = await api.aliyun('business.ap-southeast-1.aliyuncs.com', '2017-12-14', 'QueryAccountBalance', {});
    }
    const balance = num(data?.Data?.AvailableAmount);
    if (balance === null) throw new Error('阿里云 QueryAccountBalance 未返回可用余额');
    return { balance, currency: String(data?.Data?.Currency || 'CNY') };
  },

  async verify(api) {
    await api.aliyun(ECS, ECS_V, 'DescribeRegions', {});
  },

  async listSpotTypes(api, region) {
    const avail = await availableTypes(api, region);
    const candidates = pickCandidates([...avail.stock.keys()], PREFER, EXCLUDE, 24);
    const spec = await specs(api, candidates);
    const small = candidates.filter((t) => {
      const s = spec.get(t);
      return s && s.cpu >= 1 && s.cpu <= 4 && s.mem <= 16;
    }).slice(0, 12);
    const quotes = await mapLimit(small, 4, (t) => quoteOne(api, region, t, avail, spec.get(t)));
    return sortQuotes(quotes);
  },

  async quoteType(api, region, type) {
    const [avail, spec] = await Promise.all([availableTypes(api, region, type), specs(api, [type])]);
    return quoteOne(api, region, type, avail, spec.get(type));
  },

  async launch(api, spec, cache) {
    const net = await ensureNetwork(api, spec.region, spec.zone, cache);
    await authorize(api, spec.region, net.securityGroupId, spec.openPorts);
    const imageId = await pickImage(api, spec.region, spec.instanceType);
    const base: Record<string, any> = {
      RegionId: spec.region,
      ZoneId: spec.zone,
      InstanceType: spec.instanceType,
      ImageId: imageId,
      SecurityGroupId: net.securityGroupId,
      VSwitchId: net.subnetId,
      InstanceName: spec.nodeName,
      HostName: 'noship',
      InstanceChargeType: 'PostPaid',
      SpotStrategy: 'SpotAsPriceGo',
      SpotInterruptionBehavior: 'Terminate',
      InternetChargeType: 'PayByTraffic',
      InternetMaxBandwidthOut: 100,
      UserData: b64(spec.userData),
      Amount: 1,
      'SystemDisk.Size': 20,
    };
    if (spec.ttlSeconds > 0) {
      // 云端定时释放兜底 (最短 30 分钟后)：本机关机或断网时实例仍会按时释放
      const at = new Date(Date.now() + Math.max(spec.ttlSeconds + 600, 1860) * 1000);
      base.AutoReleaseTime = isoUtcSeconds(at);
    }
    let lastErr: unknown;
    for (const cat of DISK_CATEGORIES) {
      try {
        const data = await api.aliyun(ECS, ECS_V, 'RunInstances', cat ? { ...base, 'SystemDisk.Category': cat } : base);
        const id = String((data?.InstanceIdSets?.InstanceIdSet ?? [])[0] ?? '');
        if (!id) throw new Error('阿里云 RunInstances 未返回实例 ID');
        return { instanceId: id, zone: spec.zone, vpcId: net.vpcId, securityGroupId: net.securityGroupId, keyPairName: '', extra: { imageId } };
      } catch (err) {
        lastErr = err;
        if (!(err instanceof CloudApiError) || !/SystemDisk|DiskCategory|Disk\.Category/i.test(err.code + err.message)) throw err;
      }
    }
    throw lastErr;
  },

  async describe(api, region, instanceId): Promise<InstanceState> {
    const data = await api.aliyun(ECS, ECS_V, 'DescribeInstances', { RegionId: region, InstanceIds: JSON.stringify([instanceId]) });
    const inst = (data?.Instances?.Instance ?? [])[0];
    if (!inst) return { state: 'missing', publicIp: '', rawStatus: 'NotFound' };
    const status = String(inst.Status);
    // JSON 结构: OperationLocks: { LockReason: [ { LockReason: 'Recycling' } ] }
    const rawLocks = inst?.OperationLocks?.LockReason;
    const locks: any[] = Array.isArray(rawLocks) ? rawLocks : rawLocks ? [{ LockReason: rawLocks }] : [];
    const recycling = locks.some((l) => l.LockReason === 'Recycling');
    const ip = String((inst?.PublicIpAddress?.IpAddress ?? [])[0] ?? inst?.EipAddress?.IpAddress ?? '');
    const map: Record<string, InstanceState['state']> = { Pending: 'pending', Starting: 'pending', Running: 'running', Stopping: 'stopped', Stopped: 'stopped' };
    return {
      state: map[status] ?? 'pending',
      publicIp: ip,
      rawStatus: status,
      reclaimWarning: recycling ? '阿里云已锁定该竞价实例待释放 (OperationLocks: Recycling)，约 5 分钟内回收' : undefined,
    };
  },

  async extendLifetime(api, spec) {
    await api.aliyun(ECS, ECS_V, 'ModifyInstanceAutoReleaseTime', {
      RegionId: spec.region,
      InstanceId: spec.instanceId,
      AutoReleaseTime: isoUtcSeconds(spec.releaseAt),
    });
  },

  async installMonitorAgent(api, _region, instanceId) {
    // CloudMonitor 数据集中，任一地域入口均可调用；要求实例已装云助手，官方成功率约 95%
    await api.aliyun(CMS, CMS_V, 'InstallMonitoringAgent', { InstanceIds: [instanceId], Force: false });
  },

  async terminate(api, spec) {
    try {
      await api.aliyun(ECS, ECS_V, 'DeleteInstances', { RegionId: spec.region, InstanceId: [spec.instanceId], Force: true });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
    if (spec.securityGroupId && spec.openPorts.length) {
      try {
        await api.aliyun(ECS, ECS_V, 'RevokeSecurityGroup', { RegionId: spec.region, SecurityGroupId: spec.securityGroupId, Permissions: permissions(spec.openPorts) });
      } catch {
        /* 规则清理失败不影响实例释放 */
      }
    }
  },

  async metrics(api, _region, instanceId): Promise<InstanceMetrics> {
    // CloudMonitor 数据集中存放，任一地域入口均可查询
    const query = async (metric: string, mode: 'last' | 'max'): Promise<number | null> => {
      const data = await api.aliyun(CMS, CMS_V, 'DescribeMetricLast', {
        Namespace: 'acs_ecs_dashboard',
        MetricName: metric,
        Dimensions: JSON.stringify([{ instanceId }]),
        Period: '60',
      });
      let points: Array<Record<string, unknown>> = [];
      try {
        const raw = typeof data?.Datapoints === 'string' ? JSON.parse(data.Datapoints) : data?.Datapoints;
        points = Array.isArray(raw) ? raw : [];
      } catch {
        points = [];
      }
      const values = points.map((p) => num(p.Average ?? p.Value)).filter((v): v is number => v !== null);
      if (!values.length) return null;
      // 磁盘按挂载点各一个数据点，取使用率最高的
      return mode === 'max' ? Math.max(...values) : values[values.length - 1];
    };
    return collectMetrics({
      cpu: () => query('CPUUtilization', 'last'),
      mem: () => query('memory_usedutilization', 'last'),
      disk: () => query('diskusage_utilization', 'max'),
    });
  },
};
