import type { SpotQuote } from '../../../shared/models.js';
import { CloudApiError, isNotFoundError, type CloudApi } from '../http.js';
import {
  b64,
  collectMetrics,
  discount,
  isDuplicateError,
  isoUtcSeconds,
  num,
  round3,
  sortQuotes,
  type CloudDriver,
  type InstanceMetrics,
  type InstanceState,
  type NetworkCache,
  type PortRule,
} from './types.js';

const CVM_V = '2017-03-12';
const VPC_V = '2017-03-12';
const NAME = 'noship';

/** GPU / FPGA / 裸金属 / 大数据 / 高 IO / 内存型等不适合做节点的规格族 */
const EXCLUDE = /^(GN|GI|GT|GC|PNV|FX|M\d|MA|IT|D\d|DA|BMS|BM|HCC|HPC|HS|SN|HM|TS|IA|CH)/i;

interface ZoneTypeRow {
  zone: string;
  type: string;
  cpu: number;
  mem: number;
  status: string;
  spot: number | null;
  origin: number | null;
}

async function zoneConfigs(api: CloudApi, region: string, instanceType?: string): Promise<ZoneTypeRow[]> {
  const filters: Array<{ Name: string; Values: string[] }> = [{ Name: 'instance-charge-type', Values: ['SPOTPAID'] }];
  if (instanceType) filters.push({ Name: 'instance-type', Values: [instanceType] });
  const data = await api.tencent('cvm', CVM_V, 'DescribeZoneInstanceConfigInfos', { Filters: filters }, region);
  return (data?.InstanceTypeQuotaSet ?? []).map((q: any) => {
    // 竞价：UnitPriceDiscount 为实际竞价单价，UnitPrice 为原价 (元/小时)
    const p = q?.Price ?? {};
    const spot = num(p.UnitPriceDiscount) ?? num(p.UnitPrice);
    const origin = num(p.UnitPrice);
    return {
      zone: String(q.Zone),
      type: String(q.InstanceType),
      cpu: num(q.Cpu) ?? 0,
      mem: num(q.Memory) ?? 0,
      status: String(q.Status ?? ''),
      spot,
      origin: origin !== null && spot !== null && origin > spot ? origin : null,
    };
  });
}

function toQuote(region: string, type: string, rows: ZoneTypeRow[]): SpotQuote {
  const selling = rows.filter((r) => r.status === 'SELL');
  const pool = selling.length ? selling : rows;
  const best = [...pool].sort((a, b) => (a.spot ?? Infinity) - (b.spot ?? Infinity))[0];
  const spot = round3(best?.spot ?? null);
  const origin = round3(best?.origin ?? null);
  return {
    provider: 'tencent',
    region,
    zone: best?.zone ?? '',
    instance_type: type,
    cpu: best?.cpu ?? 0,
    memory_gb: best?.mem ?? 0,
    spot_hourly_price_cny: spot,
    on_demand_price_cny: origin,
    discount_percent: discount(spot, origin),
    traffic_price_per_gb_cny: null,
    stock_status: !best ? 'unknown' : selling.length ? 'available' : 'sold_out',
    price_error: best && spot === null ? '腾讯云未返回该机型竞价单价' : undefined,
  };
}

function groupByType(rows: ZoneTypeRow[]): Map<string, ZoneTypeRow[]> {
  const m = new Map<string, ZoneTypeRow[]>();
  for (const r of rows) {
    if (!m.has(r.type)) m.set(r.type, []);
    m.get(r.type)!.push(r);
  }
  return m;
}

async function pickImage(api: CloudApi, region: string, instanceType: string): Promise<string> {
  const data = await api.tencent(
    'cvm',
    CVM_V,
    'DescribeImages',
    {
      Filters: [
        { Name: 'image-type', Values: ['PUBLIC_IMAGE'] },
        { Name: 'platform', Values: ['Debian', 'Ubuntu'] },
      ],
      InstanceType: instanceType,
      Limit: 100,
    },
    region
  );
  const imgs: any[] = data?.ImageSet ?? [];
  for (const re of [/Debian\s*12/i, /Ubuntu.*24\.04/i, /Ubuntu.*22\.04/i]) {
    const hit = imgs
      .filter((i) => re.test(String(i.OsName ?? '')) || re.test(String(i.ImageName ?? '')))
      .sort((a, b) => String(b.CreatedTime).localeCompare(String(a.CreatedTime)))[0];
    if (hit) return String(hit.ImageId);
  }
  throw new Error(`腾讯云 ${region} 未找到适配 ${instanceType} 的 Debian 12 / Ubuntu 公共镜像`);
}

async function ensureNetwork(api: CloudApi, region: string, zone: string, cache: NetworkCache) {
  const key = `tencent:${region}:${zone}`;
  const hit = cache.get(key);
  if (hit) return hit;

  // 优先使用账号默认 VPC，没有则创建 noship-vpc
  let vpcId = '';
  const defaults = await api.tencent('vpc', VPC_V, 'DescribeVpcs', { Filters: [{ Name: 'is-default', Values: ['true'] }] }, region);
  vpcId = String((defaults?.VpcSet ?? [])[0]?.VpcId ?? '');
  if (!vpcId) {
    const named = await api.tencent('vpc', VPC_V, 'DescribeVpcs', { Filters: [{ Name: 'vpc-name', Values: [`${NAME}-vpc`] }] }, region);
    vpcId = String((named?.VpcSet ?? [])[0]?.VpcId ?? '');
  }
  if (!vpcId) {
    const created = await api.tencent('vpc', VPC_V, 'CreateVpc', { VpcName: `${NAME}-vpc`, CidrBlock: '172.16.0.0/16' }, region);
    vpcId = String(created?.Vpc?.VpcId ?? '');
    if (!vpcId) throw new Error('腾讯云 CreateVpc 未返回 VpcId');
  }

  const subnets = await api.tencent(
    'vpc',
    VPC_V,
    'DescribeSubnets',
    { Filters: [{ Name: 'vpc-id', Values: [vpcId] }], Limit: '100' },
    region
  );
  const all: any[] = subnets?.SubnetSet ?? [];
  let subnetId = String(all.find((s) => s.Zone === zone)?.SubnetId ?? '');
  if (!subnetId) {
    const vpcInfo = await api.tencent('vpc', VPC_V, 'DescribeVpcs', { VpcIds: [vpcId] }, region);
    const cidr = String((vpcInfo?.VpcSet ?? [])[0]?.CidrBlock ?? '172.16.0.0/16');
    const used = new Set(all.map((s) => String(s.CidrBlock)));
    const [a, b] = cidr.split('.');
    let n = 200;
    while (used.has(`${a}.${b}.${n}.0/24`) && n < 254) n++;
    const created = await api.tencent(
      'vpc',
      VPC_V,
      'CreateSubnet',
      { VpcId: vpcId, SubnetName: `${NAME}-${zone}`, CidrBlock: `${a}.${b}.${n}.0/24`, Zone: zone },
      region
    );
    subnetId = String(created?.Subnet?.SubnetId ?? '');
    if (!subnetId) throw new Error('腾讯云 CreateSubnet 未返回 SubnetId');
  }

  const sgs = await api.tencent(
    'vpc',
    VPC_V,
    'DescribeSecurityGroups',
    { Filters: [{ Name: 'security-group-name', Values: [`${NAME}-sg`] }] },
    region
  );
  let securityGroupId = String((sgs?.SecurityGroupSet ?? [])[0]?.SecurityGroupId ?? '');
  if (!securityGroupId) {
    const created = await api.tencent('vpc', VPC_V, 'CreateSecurityGroup', { GroupName: `${NAME}-sg`, GroupDescription: 'Created by No-Ship' }, region);
    securityGroupId = String(created?.SecurityGroup?.SecurityGroupId ?? '');
    if (!securityGroupId) throw new Error('腾讯云 CreateSecurityGroup 未返回安全组 ID');
    // 空安全组默认拒绝所有出站，放行出站以便节点下载 sing-box 与转发流量
    await policies(api, region, securityGroupId, 'Egress', [{ Protocol: 'ALL', Port: 'ALL', CidrBlock: '0.0.0.0/0', Action: 'ACCEPT', PolicyDescription: 'No-Ship' }]);
  }
  await authorize(api, region, securityGroupId, [{ port: 22, protocol: 'tcp' }]);

  const out = { vpcId, subnetId, securityGroupId };
  cache.set(key, out);
  return out;
}

function ingressRules(ports: PortRule[]) {
  return ports.map((p) => ({
    Protocol: p.protocol.toUpperCase(),
    Port: String(p.port),
    CidrBlock: '0.0.0.0/0',
    Action: 'ACCEPT',
    PolicyDescription: 'No-Ship',
  }));
}

async function policies(api: CloudApi, region: string, sg: string, dir: 'Ingress' | 'Egress', rules: Array<Record<string, string>>): Promise<void> {
  for (const rule of rules) {
    try {
      await api.tencent('vpc', VPC_V, 'CreateSecurityGroupPolicies', { SecurityGroupId: sg, SecurityGroupPolicySet: { [dir]: [rule] } }, region);
    } catch (err) {
      if (!isDuplicateError(err)) throw err;
    }
  }
}

async function authorize(api: CloudApi, region: string, sg: string, ports: PortRule[]): Promise<void> {
  await policies(api, region, sg, 'Ingress', ingressRules(ports));
}

const DISK_TYPES = [undefined, 'CLOUD_BSSD', 'CLOUD_PREMIUM', 'CLOUD_SSD'];

export const tencentDriver: CloudDriver = {
  openPorts(api, region, securityGroupId, ports) {
    return authorize(api, region, securityGroupId, ports);
  },

  async queryBalance(api) {
    const data = await api.tencent('billing', '2018-07-09', 'DescribeAccountBalance', {});
    // Balance 为可用余额，单位：分
    const cents = num(data?.Balance) ?? num(data?.RealBalance);
    if (cents === null) throw new Error('腾讯云 DescribeAccountBalance 未返回可用余额');
    return { balance: Math.round(cents) / 100, currency: 'CNY' };
  },

  async verify(api) {
    await api.tencent('cvm', CVM_V, 'DescribeRegions', {}, 'ap-guangzhou');
  },

  async listSpotTypes(api, region) {
    const rows = await zoneConfigs(api, region);
    const grouped = groupByType(rows);
    const quotes: SpotQuote[] = [];
    for (const [type, list] of grouped) {
      const family = type.split('.')[0];
      if (EXCLUDE.test(family)) continue;
      const q = toQuote(region, type, list);
      if (q.stock_status !== 'available' || q.cpu < 1 || q.cpu > 4 || q.memory_gb > 16) continue;
      quotes.push(q);
    }
    return sortQuotes(quotes).slice(0, 30);
  },

  async quoteType(api, region, type) {
    const rows = await zoneConfigs(api, region, type);
    return toQuote(region, type, rows);
  },

  async launch(api, spec, cache) {
    const net = await ensureNetwork(api, spec.region, spec.zone, cache);
    await authorize(api, spec.region, net.securityGroupId, spec.openPorts);
    const imageId = await pickImage(api, spec.region, spec.instanceType);
    const base: Record<string, any> = {
      InstanceChargeType: 'SPOTPAID',
      InstanceMarketOptions: { MarketType: 'spot' },
      Placement: { Zone: spec.zone },
      InstanceType: spec.instanceType,
      ImageId: imageId,
      VirtualPrivateCloud: { VpcId: net.vpcId, SubnetId: net.subnetId },
      InternetAccessible: { InternetChargeType: 'TRAFFIC_POSTPAID_BY_HOUR', InternetMaxBandwidthOut: 100, PublicIpAssigned: true },
      InstanceCount: 1,
      InstanceName: spec.nodeName,
      HostName: 'noship',
      SecurityGroupIds: [net.securityGroupId],
      UserData: b64(spec.userData),
    };
    if (spec.ttlSeconds > 0) {
      // 云端定时销毁兜底 (至少 5 分钟后)：本机关机或断网时实例仍会按时销毁
      const at = new Date(Date.now() + Math.max(spec.ttlSeconds + 600, 360) * 1000);
      base.ActionTimer = { TimerAction: 'TerminateInstances', ActionTime: isoUtcSeconds(at) };
    }
    let lastErr: unknown;
    for (const diskType of DISK_TYPES) {
      try {
        const payload = { ...base, SystemDisk: diskType ? { DiskType: diskType, DiskSize: 20 } : { DiskSize: 20 } };
        const data = await api.tencent('cvm', CVM_V, 'RunInstances', payload, spec.region);
        const id = String((data?.InstanceIdSet ?? [])[0] ?? '');
        if (!id) throw new Error('腾讯云 RunInstances 未返回实例 ID');
        return { instanceId: id, zone: spec.zone, vpcId: net.vpcId, securityGroupId: net.securityGroupId, keyPairName: '', extra: { imageId, subnetId: net.subnetId } };
      } catch (err) {
        lastErr = err;
        if (!(err instanceof CloudApiError) || !/Disk|SystemDisk/i.test(err.code + err.message)) throw err;
      }
    }
    throw lastErr;
  },

  async describe(api, region, instanceId): Promise<InstanceState> {
    const data = await api.tencent('cvm', CVM_V, 'DescribeInstances', { InstanceIds: [instanceId] }, region);
    const inst = (data?.InstanceSet ?? [])[0];
    // 腾讯云竞价实例被回收后直接从列表消失
    if (!inst) return { state: 'missing', publicIp: '', rawStatus: 'NotFound' };
    const status = String(inst.InstanceState ?? '');
    const map: Record<string, InstanceState['state']> = {
      PENDING: 'pending',
      STARTING: 'pending',
      REBOOTING: 'pending',
      RUNNING: 'running',
      STOPPING: 'stopped',
      STOPPED: 'stopped',
      SHUTDOWN: 'stopped',
      TERMINATING: 'terminating',
      LAUNCH_FAILED: 'failed',
    };
    return {
      state: map[status] ?? 'pending',
      publicIp: String((inst.PublicIpAddresses ?? [])[0] ?? ''),
      rawStatus: status,
    };
  },

  async extendLifetime(api, spec) {
    // 同一实例只能有一个定时销毁任务：先查出并删除旧任务，再导入新时间；导入失败时尽量恢复旧任务
    const found = await api.tencent('cvm', CVM_V, 'DescribeInstancesActionTimer', { InstanceIds: [spec.instanceId], StatusList: ['UNDO'] }, spec.region);
    const timers: Array<{ ActionTimerId?: string; ActionTime?: string }> = (found?.ActionTimers ?? []).filter((t: { ActionTimerId?: string }) => t?.ActionTimerId);
    if (timers.length) {
      await api.tencent('cvm', CVM_V, 'DeleteInstancesActionTimer', { ActionTimerIds: timers.map((t) => String(t.ActionTimerId)) }, spec.region);
    }
    const importAt = (at: string): Promise<unknown> =>
      api.tencent('cvm', CVM_V, 'ImportInstancesActionTimer', { InstanceIds: [spec.instanceId], ActionTimer: { TimerAction: 'TerminateInstances', ActionTime: at } }, spec.region);
    try {
      await importAt(isoUtcSeconds(spec.releaseAt));
    } catch (err) {
      const old = timers[0]?.ActionTime;
      if (old && new Date(old).getTime() > Date.now() + 6 * 60 * 1000) await importAt(old).catch(() => undefined);
      throw err;
    }
  },

  async terminate(api, spec) {
    try {
      await api.tencent('cvm', CVM_V, 'TerminateInstances', { InstanceIds: [spec.instanceId] }, spec.region);
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
    if (spec.securityGroupId && spec.openPorts.length) {
      try {
        await api.tencent(
          'vpc',
          VPC_V,
          'DeleteSecurityGroupPolicies',
          { SecurityGroupId: spec.securityGroupId, SecurityGroupPolicySet: { Ingress: ingressRules(spec.openPorts) } },
          spec.region
        );
      } catch {
        /* 规则清理失败不影响实例销毁 */
      }
    }
  },

  async metrics(api, region, instanceId): Promise<InstanceMetrics> {
    const end = new Date();
    const start = new Date(end.getTime() - 10 * 60 * 1000);
    const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const query = async (metric: string): Promise<number | null> => {
      const data = await api.tencent(
        'monitor',
        '2018-07-24',
        'GetMonitorData',
        {
          Namespace: 'QCE/CVM',
          MetricName: metric,
          Period: 60,
          StartTime: iso(start),
          EndTime: iso(end),
          Instances: [{ Dimensions: [{ Name: 'InstanceId', Value: instanceId }] }],
        },
        region
      );
      const values: unknown[] = data?.DataPoints?.[0]?.Values ?? [];
      for (let i = values.length - 1; i >= 0; i--) {
        const v = num(values[i]);
        if (v !== null) return v;
      }
      return null;
    };
    return collectMetrics({ cpu: () => query('CPUUsage'), mem: () => query('MemUsage'), disk: () => query('CvmDiskUsage') });
  },
};
