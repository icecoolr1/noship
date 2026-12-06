/**
 * 测试用三云 OpenAPI 模拟器：按真实协议解析请求 (阿里云 RPC query / 表单、腾讯云 TC3 JSON、火山引擎 query / 表单)，
 * 返回与官方文档结构一致的响应，并记录全部调用以便断言请求参数。
 */

export interface FakeCall {
  provider: 'aliyun' | 'tencent' | 'volcengine';
  host: string;
  action: string;
  params: Record<string, any>;
  headers: Record<string, string>;
  url: string;
}

export interface FakeInstance {
  provider: 'aliyun' | 'tencent' | 'volcengine';
  id: string;
  region: string;
  zone: string;
  type: string;
  status: string;
  ip: string;
  recycling?: boolean;
  /** 云端定时释放时间 (阿里云 AutoReleaseTime / 腾讯云 ActionTimer) */
  releaseAt?: string;
  userData: string;
}

export interface FakeCloudOptions {
  /** 鉴权失败的 AK */
  badAks?: string[];
  /** 云监控插件安装无权限的 AK */
  noAgentAks?: string[];
  /** 余额接口无权限的 AK (子账号) */
  noBillingAks?: string[];
  /** 云监控接口无权限的 AK */
  noMonitorAks?: string[];
  /** 云监控没有数据的指标名 (如未装监控 agent 时的内存 / 磁盘) */
  metricGaps?: string[];
}

/** 云监控模拟值：CPU 12.5% / 内存 40% / 磁盘 55% */
const FAKE_METRIC_VALUES: Record<string, number> = {
  CPUUtilization: 12.5,
  memory_usedutilization: 40,
  diskusage_utilization: 55,
  CPUUsage: 12.5,
  MemUsage: 40,
  CvmDiskUsage: 55,
  CpuTotal: 12.5,
  MemoryUsedUtilization: 40,
  DiskUsageUtilization: 55,
};

function parseForm(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of s.split('&')) {
    if (!part) continue;
    const [k, v = ''] = part.split('=');
    out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, '%20'));
  }
  return out;
}

export function makeFakeCloud(opts: FakeCloudOptions = {}) {
  const calls: FakeCall[] = [];
  const instances = new Map<string, FakeInstance>();
  const failTerminate = new Set<string>();
  let seq = 0;
  let ipSeq = 10;
  const nextId = (p: string) => `${p}${(++seq).toString(16).padStart(8, '0')}`;
  const nextIp = () => `198.51.100.${ipSeq++}`;
  const vpcs: Record<string, string> = {};
  const sgs: Record<string, string> = {};
  const subnets: Record<string, string> = {};

  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

  // ------------------------------------------------------------------ 阿里云
  function aliyun(host: string, p: Record<string, string>): Response {
    const ak = p.AccessKeyId;
    const err = (Code: string, Message = '') => json({ Code, Message, RequestId: 'r' }, 400);
    if (opts.badAks?.includes(ak)) return err('InvalidAccessKeyId.NotFound', 'Specified access key is not found.');
    const region = p.RegionId;
    switch (p.Action) {
      case 'QueryAccountBalance':
        if (opts.noBillingAks?.includes(ak)) return err('NotAuthorized', 'You are not authorized to do this action.');
        return json({ Code: '200', Success: true, Data: { AvailableAmount: '1234.56', Currency: 'CNY' } });
      case 'DescribeMetricLast': {
        if (opts.noMonitorAks?.includes(ak)) return err('NoPermission', 'You are not authorized to query metrics.');
        if (opts.metricGaps?.includes(p.MetricName)) return json({ Code: '200', Datapoints: '[]' });
        const v = FAKE_METRIC_VALUES[p.MetricName];
        // 磁盘按挂载点返回多个数据点
        const points = p.MetricName === 'diskusage_utilization' ? [{ Average: 30 }, { Average: v }] : [{ Average: v }];
        return json({ Code: '200', Datapoints: JSON.stringify(points.map((x) => ({ ...x, instanceId: JSON.parse(p.Dimensions)[0].instanceId }))) });
      }
      case 'DescribeRegions':
        return json({
          Regions: {
            Region: [
              { RegionId: 'cn-hangzhou', LocalName: '华东1（杭州）', Status: 'available' },
              { RegionId: 'eu-central-1', LocalName: '德国（法兰克福）', Status: 'available' },
              { RegionId: 'cn-hongkong', LocalName: '中国香港', Status: 'available' },
              { RegionId: 'me-east-1', LocalName: '阿联酋（迪拜）', Status: 'available' },
            ],
          },
        });
      case 'DescribeAvailableResource': {
        const all = [
          { zone: 'cn-hongkong-b', type: 'ecs.e-c1m1.large', status: 'Available', cat: 'WithStock' },
          { zone: 'cn-hongkong-c', type: 'ecs.e-c1m1.large', status: 'Available', cat: 'WithStock' },
          { zone: 'cn-hongkong-b', type: 'ecs.c7.large', status: 'SoldOut', cat: 'WithoutStock' },
          { zone: 'cn-hongkong-b', type: 'ecs.gn6i-c4g1.xlarge', status: 'Available', cat: 'WithStock' },
          { zone: 'cn-hongkong-c', type: 'ecs.u1-c1m2.large', status: 'Available', cat: 'WithStock' },
        ].filter((r) => !p.InstanceType || r.type === p.InstanceType);
        const zones = [...new Set(all.map((r) => r.zone))];
        return json({
          AvailableZones: {
            AvailableZone: zones.map((z) => ({
              ZoneId: z,
              AvailableResources: {
                AvailableResource: [
                  {
                    Type: 'InstanceType',
                    SupportedResources: {
                      SupportedResource: all.filter((r) => r.zone === z).map((r) => ({ Value: r.type, Status: r.status, StatusCategory: r.cat })),
                    },
                  },
                ],
              },
            })),
          },
        });
      }
      case 'DescribeInstanceTypes': {
        const specs: Record<string, [number, number]> = {
          'ecs.e-c1m1.large': [2, 2],
          'ecs.u1-c1m2.large': [2, 4],
          'ecs.c7.large': [2, 4],
        };
        const ids = Object.keys(p).filter((k) => k.startsWith('InstanceTypes.')).map((k) => p[k]);
        return json({
          InstanceTypes: {
            InstanceType: ids.filter((id) => specs[id]).map((id) => ({ InstanceTypeId: id, CpuCoreCount: specs[id][0], MemorySize: specs[id][1] })),
          },
        });
      }
      case 'DescribeSpotPriceHistory': {
        const t = p.InstanceType;
        const rows =
          t === 'ecs.e-c1m1.large'
            ? [
                { ZoneId: 'cn-hongkong-b', SpotPrice: 0.041, OriginPrice: 0.33, Timestamp: '2026-12-05T01:00:00Z' },
                { ZoneId: 'cn-hongkong-b', SpotPrice: 0.035, OriginPrice: 0.33, Timestamp: '2026-12-05T02:00:00Z' },
                { ZoneId: 'cn-hongkong-c', SpotPrice: 0.052, OriginPrice: 0.33, Timestamp: '2026-12-05T02:00:00Z' },
              ]
            : t === 'ecs.u1-c1m2.large'
              ? [{ ZoneId: 'cn-hongkong-c', SpotPrice: 0.06, OriginPrice: 0.5, Timestamp: '2026-12-05T02:00:00Z' }]
              : [];
        return json({ SpotPrices: { SpotPriceType: rows } });
      }
      case 'DescribeVpcs': {
        const id = vpcs[`aliyun:${region}`];
        const list = id && (!p.VpcId || p.VpcId === id) ? [{ VpcId: id, VpcName: 'noship-vpc', Status: 'Available' }] : [];
        return json({ Vpcs: { Vpc: list } });
      }
      case 'CreateVpc': {
        const id = nextId('vpc-');
        vpcs[`aliyun:${region}`] = id;
        return json({ VpcId: id });
      }
      case 'DescribeVSwitches': {
        const list = Object.entries(subnets)
          .filter(([k]) => k.startsWith(`aliyun:${region}:`))
          .map(([k, id], i) => ({ VSwitchId: id, ZoneId: k.split(':')[2], CidrBlock: `172.16.${i + 1}.0/24`, Status: 'Available' }))
          .filter((v) => !p.VSwitchId || v.VSwitchId === p.VSwitchId);
        return json({ VSwitches: { VSwitch: list } });
      }
      case 'CreateVSwitch': {
        const id = nextId('vsw-');
        subnets[`aliyun:${region}:${p.ZoneId}`] = id;
        return json({ VSwitchId: id });
      }
      case 'DescribeSecurityGroups': {
        const id = sgs[`aliyun:${region}`];
        return json({ SecurityGroups: { SecurityGroup: id ? [{ SecurityGroupId: id, SecurityGroupName: 'noship-sg' }] : [] } });
      }
      case 'CreateSecurityGroup': {
        const id = nextId('sg-');
        sgs[`aliyun:${region}`] = id;
        return json({ SecurityGroupId: id });
      }
      case 'AuthorizeSecurityGroup':
      case 'RevokeSecurityGroup':
        return json({ RequestId: 'r' });
      case 'DescribeImages':
        return json({ Images: { Image: [{ ImageId: 'debian_12_8_x64_20G_alibase_20241201.vhd', ImageName: 'debian_12_8_x64_20G_alibase_20241201.vhd', CreationTime: '2024-12-01' }] } });
      case 'RunInstances': {
        const id = nextId('i-j6c');
        instances.set(id, { provider: 'aliyun', id, region, zone: p.ZoneId, type: p.InstanceType, status: 'Pending', ip: '', userData: p.UserData, releaseAt: p.AutoReleaseTime });
        return json({ InstanceIdSets: { InstanceIdSet: [id] } });
      }
      case 'DescribeInstances': {
        const ids: string[] = JSON.parse(p.InstanceIds || '[]');
        const list = ids.map((id) => instances.get(id)).filter((i): i is FakeInstance => Boolean(i));
        return json({
          Instances: {
            Instance: list.map((i) => ({
              InstanceId: i.id,
              Status: i.status,
              PublicIpAddress: { IpAddress: i.ip ? [i.ip] : [] },
              EipAddress: { IpAddress: '' },
              OperationLocks: { LockReason: i.recycling ? [{ LockReason: 'Recycling' }] : [] },
            })),
          },
        });
      }
      case 'ModifyInstanceAutoReleaseTime': {
        const inst = instances.get(p.InstanceId);
        if (!inst) return err('InvalidInstanceId.NotFound', 'not found');
        inst.releaseAt = p.AutoReleaseTime;
        return json({ RequestId: 'r' });
      }
      case 'InstallMonitoringAgent':
        if (opts.noAgentAks?.includes(ak)) return err('NoPermission', 'You are not authorized to install the agent.');
        return json({ Code: '200', Success: true, RequestId: 'r' });
      case 'DeleteInstances': {
        const id = p['InstanceId.1'];
        if (failTerminate.has(id)) return err('IncorrectInstanceStatus', 'The current status of the instance does not support this operation.');
        if (!instances.has(id)) return err('InvalidInstanceId.NotFound', 'not found');
        instances.delete(id);
        return json({ RequestId: 'r' });
      }
      default:
        return err('InvalidAction.NotFound', `fake aliyun: ${p.Action}`);
    }
  }

  // ------------------------------------------------------------------ 腾讯云
  function tencent(action: string, region: string, body: any, auth: string): Response {
    const err = (Code: string, Message = '') => json({ Response: { Error: { Code, Message }, RequestId: 'r' } });
    const ok = (o: Record<string, unknown>) => json({ Response: { ...o, RequestId: 'r' } });
    if (opts.badAks?.some((a) => auth.includes(`Credential=${a}/`))) return err('AuthFailure.SecretIdNotFound', 'The SecretId is not found');
    switch (action) {
      case 'DescribeAccountBalance':
        if (opts.noBillingAks?.some((a) => auth.includes(`Credential=${a}/`))) return err('UnauthorizedOperation', 'no billing permission');
        return ok({ Balance: 50012, RealBalance: 50012 });
      case 'GetMonitorData': {
        if (opts.noMonitorAks?.some((a) => auth.includes(`Credential=${a}/`))) return err('UnauthorizedOperation', 'no monitor permission');
        if (opts.metricGaps?.includes(body.MetricName)) return ok({ DataPoints: [{ Values: [null, null] }] });
        return ok({ DataPoints: [{ Values: [99, FAKE_METRIC_VALUES[body.MetricName], null] }] });
      }
      case 'DescribeRegions':
        return ok({
          RegionSet: [
            { Region: 'ap-hongkong', RegionName: '华南地区(中国香港)', RegionState: 'AVAILABLE' },
            { Region: 'na-ashburn', RegionName: '美国东部(弗吉尼亚)', RegionState: 'AVAILABLE' },
          ],
        });
      case 'DescribeZoneInstanceConfigInfos': {
        const rows = [
          { Zone: 'ap-hongkong-2', InstanceType: 'SA5.MEDIUM2', Cpu: 2, Memory: 2, Status: 'SELL', Price: { UnitPrice: 0.3, UnitPriceDiscount: 0.06, ChargeUnit: 'HOUR' } },
          { Zone: 'ap-hongkong-3', InstanceType: 'SA5.MEDIUM2', Cpu: 2, Memory: 2, Status: 'SELL', Price: { UnitPrice: 0.3, UnitPriceDiscount: 0.05, ChargeUnit: 'HOUR' } },
          { Zone: 'ap-hongkong-2', InstanceType: 'S5.MEDIUM4', Cpu: 2, Memory: 4, Status: 'SOLD_OUT', Price: { UnitPrice: 0.4, UnitPriceDiscount: 0.08, ChargeUnit: 'HOUR' } },
          { Zone: 'ap-hongkong-2', InstanceType: 'GN7.LARGE20', Cpu: 4, Memory: 15, Status: 'SELL', Price: { UnitPrice: 3, UnitPriceDiscount: 0.9, ChargeUnit: 'HOUR' } },
        ];
        const typeFilter = (body.Filters ?? []).find((f: any) => f.Name === 'instance-type')?.Values ?? [];
        return ok({ InstanceTypeQuotaSet: rows.filter((r) => !typeFilter.length || typeFilter.includes(r.InstanceType)) });
      }
      case 'DescribeVpcs': {
        const id = vpcs[`tencent:${region}`];
        const isDefault = (body.Filters ?? []).some((f: any) => f.Name === 'is-default');
        return ok({ VpcSet: id && !isDefault ? [{ VpcId: id, CidrBlock: '172.16.0.0/16' }] : [] });
      }
      case 'CreateVpc': {
        const id = nextId('vpc-');
        vpcs[`tencent:${region}`] = id;
        return ok({ Vpc: { VpcId: id } });
      }
      case 'DescribeSubnets':
        return ok({
          SubnetSet: Object.entries(subnets)
            .filter(([k]) => k.startsWith(`tencent:${region}:`))
            .map(([k, id]) => ({ SubnetId: id, Zone: k.split(':')[2], CidrBlock: '172.16.200.0/24' })),
        });
      case 'CreateSubnet': {
        const id = nextId('subnet-');
        subnets[`tencent:${region}:${body.Zone}`] = id;
        return ok({ Subnet: { SubnetId: id } });
      }
      case 'DescribeSecurityGroups': {
        const id = sgs[`tencent:${region}`];
        return ok({ SecurityGroupSet: id ? [{ SecurityGroupId: id }] : [] });
      }
      case 'CreateSecurityGroup': {
        const id = nextId('sg-');
        sgs[`tencent:${region}`] = id;
        return ok({ SecurityGroup: { SecurityGroupId: id } });
      }
      case 'CreateSecurityGroupPolicies':
      case 'DeleteSecurityGroupPolicies':
        return ok({});
      case 'DescribeImages':
        return ok({ ImageSet: [{ ImageId: 'img-debian12', OsName: 'Debian 12.4 64bit', ImageName: 'Debian 12.4 64位', CreatedTime: '2024-12-01' }] });
      case 'RunInstances': {
        const id = nextId('ins-');
        instances.set(id, { provider: 'tencent', id, region, zone: body.Placement.Zone, type: body.InstanceType, status: 'PENDING', ip: '', userData: body.UserData, releaseAt: body.ActionTimer?.ActionTime });
        return ok({ InstanceIdSet: [id] });
      }
      case 'DescribeInstances': {
        const list = (body.InstanceIds ?? []).map((id: string) => instances.get(id)).filter(Boolean) as FakeInstance[];
        return ok({ InstanceSet: list.map((i) => ({ InstanceId: i.id, InstanceState: i.status, PublicIpAddresses: i.ip ? [i.ip] : null })) });
      }
      case 'DescribeInstancesActionTimer': {
        const list = (body.InstanceIds ?? []).map((id: string) => instances.get(id)).filter((i: FakeInstance | undefined) => i?.releaseAt);
        return ok({ ActionTimers: list.map((i: FakeInstance) => ({ ActionTimerId: `timer-${i.id}`, InstanceId: i.id, ActionTime: i.releaseAt, Status: 'UNDO', TimerAction: 'TerminateInstances' })) });
      }
      case 'DeleteInstancesActionTimer': {
        for (const tid of body.ActionTimerIds as string[]) {
          const inst = instances.get(tid.replace(/^timer-/, ''));
          if (inst) inst.releaseAt = undefined;
        }
        return ok({});
      }
      case 'ImportInstancesActionTimer': {
        const inst = instances.get(body.InstanceIds[0]);
        if (!inst) return err('InvalidInstanceId.NotFound', 'not found');
        if (inst.releaseAt) return err('FailedOperation.MutActionTimerExist', 'timer exists');
        inst.releaseAt = body.ActionTimer.ActionTime;
        return ok({ ActionTimerIds: [`timer-${inst.id}`] });
      }
      case 'TerminateInstances': {
        const id = body.InstanceIds[0];
        if (!instances.has(id)) return err('InvalidInstanceId.NotFound', 'not found');
        instances.delete(id);
        return ok({});
      }
      default:
        return err('InvalidAction', `fake tencent: ${action}`);
    }
  }

  // ------------------------------------------------------------------ 火山引擎
  function volc(p: Record<string, string>, auth: string, jsonBody: any = {}): Response {
    const err = (Code: string, Message = '') => json({ ResponseMetadata: { Error: { Code, Message } } }, 400);
    const ok = (o: Record<string, unknown>) => json({ ResponseMetadata: { Action: p.Action }, Result: o });
    if (opts.badAks?.some((a) => auth.includes(`Credential=${a}/`))) return err('InvalidAccessKey', 'AccessKey invalid');
    const region = /Credential=[^/]+\/\d{8}\/([^/]+)\//.exec(auth)?.[1] ?? '';
    switch (p.Action) {
      case 'GetMetricData': {
        if (opts.noMonitorAks?.some((a) => auth.includes(`Credential=${a}/`))) return err('AccessDenied', 'no monitor permission');
        if (opts.metricGaps?.includes(jsonBody.MetricName)) return ok({ MetricDataResults: [{ DataPoints: [] }] });
        return ok({ MetricDataResults: [{ DataPoints: [{ Timestamp: 1, Value: 99 }, { Timestamp: 2, Value: FAKE_METRIC_VALUES[jsonBody.MetricName] }] }] });
      }
      case 'QueryBalanceAcct':
        if (opts.noBillingAks?.some((a) => auth.includes(`Credential=${a}/`))) return err('AccessDenied', 'no permission');
        return ok({ AvailableBalance: '88.80', CashBalance: '88.80' });
      case 'DescribeRegions': {
        const page2 = Boolean(p.NextToken);
        return ok(page2 ? { Regions: [{ RegionId: 'cn-hongkong' }], NextToken: '' } : { Regions: [{ RegionId: 'cn-beijing' }, { RegionId: 'ap-southeast-1' }], NextToken: 'tok2' });
      }
      case 'DescribeAvailableResource':
        return ok({
          AvailableZones: [
            {
              ZoneId: 'cn-hongkong-a',
              AvailableResources: [
                {
                  Type: 'InstanceType',
                  SupportedResources: [
                    { Value: 'ecs.c3il.large', Status: 'Available' },
                    { Value: 'ecs.g3il.large', Status: 'SoldOut' },
                  ].filter((r) => !p.InstanceTypeId || r.Value === p.InstanceTypeId),
                },
              ],
            },
          ],
        });
      case 'DescribeInstanceTypes':
        return ok({ InstanceTypes: [{ InstanceTypeId: 'ecs.c3il.large', Processor: { Cpus: 2 }, Memory: { Size: 4096 } }] });
      case 'DescribeSpotPriceHistory':
        return ok({ SpotPrices: p.InstanceTypeId === 'ecs.c3il.large' ? [{ ZoneId: 'cn-hongkong-a', SpotPrice: 0.0442, Timestamp: '2026-12-05T02:00:00Z' }] : [] });
      case 'DescribeVpcs': {
        const id = vpcs[`volc:${region}`];
        return ok({ Vpcs: id ? [{ VpcId: id, VpcName: 'noship-vpc', Status: 'Available' }] : [] });
      }
      case 'CreateVpc': {
        const id = nextId('vpc-');
        vpcs[`volc:${region}`] = id;
        return ok({ VpcId: id });
      }
      case 'DescribeSubnets':
        return ok({
          Subnets: Object.entries(subnets)
            .filter(([k]) => k.startsWith(`volc:${region}:`))
            .map(([k, id]) => ({ SubnetId: id, ZoneId: k.split(':')[2], CidrBlock: '172.16.1.0/24', Status: 'Available' })),
        });
      case 'CreateSubnet': {
        const id = nextId('subnet-');
        subnets[`volc:${region}:${p.ZoneId}`] = id;
        return ok({ SubnetId: id });
      }
      case 'DescribeSecurityGroups': {
        const id = sgs[`volc:${region}`];
        return ok({ SecurityGroups: id ? [{ SecurityGroupId: id, SecurityGroupName: 'noship-sg', Status: 'Available' }] : [] });
      }
      case 'CreateSecurityGroup': {
        const id = nextId('sg-');
        sgs[`volc:${region}`] = id;
        return ok({ SecurityGroupId: id });
      }
      case 'AuthorizeSecurityGroupIngress':
      case 'AuthorizeSecurityGroupEgress':
      case 'RevokeSecurityGroupIngress':
        return ok({});
      case 'DescribeImages':
        return ok({ Images: [{ ImageId: 'image-debian12', ImageName: 'Debian 12 64 bit', Platform: 'Debian', PlatformVersion: '12', CreatedAt: '2024-12-01' }] });
      case 'RunInstances': {
        const id = nextId('i-yc');
        instances.set(id, { provider: 'volcengine', id, region, zone: p.ZoneId, type: p.InstanceTypeId, status: 'CREATING', ip: '', userData: p.UserData });
        return ok({ InstanceIds: [id] });
      }
      case 'DescribeInstances': {
        const i = instances.get(p['InstanceIds.1']);
        return ok({ Instances: i ? [{ InstanceId: i.id, Status: i.status, EipAddress: { IpAddress: i.ip } }] : [] });
      }
      case 'DeleteInstance': {
        if (!instances.has(p.InstanceId)) return err('InvalidInstance.NotFound', 'not found');
        instances.delete(p.InstanceId);
        return ok({});
      }
      default:
        return err('InvalidAction', `fake volc: ${p.Action}`);
    }
  }

  const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const u = new URL(url);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = typeof init.body === 'string' ? init.body : '';
    if (u.hostname.endsWith('aliyuncs.com')) {
      const p = init.method === 'POST' ? parseForm(body) : parseForm(u.search.slice(1));
      calls.push({ provider: 'aliyun', host: u.hostname, action: p.Action, params: p, headers, url });
      return aliyun(u.hostname, p);
    }
    if (u.hostname.endsWith('tencentcloudapi.com')) {
      const action = headers['X-TC-Action'];
      const payload = body ? JSON.parse(body) : {};
      calls.push({ provider: 'tencent', host: u.hostname, action, params: payload, headers, url });
      return tencent(action, headers['X-TC-Region'] ?? '', payload, headers.Authorization ?? '');
    }
    if (u.hostname === 'open.volcengineapi.com') {
      const isJson = body.startsWith('{');
      const jsonBody = isJson ? JSON.parse(body) : {};
      const p = { ...parseForm(u.search.slice(1)), ...(init.method === 'POST' && !isJson ? parseForm(body) : {}) };
      calls.push({ provider: 'volcengine', host: u.hostname, action: p.Action, params: isJson ? { ...p, ...jsonBody } : p, headers, url });
      return volc(p, headers.Authorization ?? '', jsonBody);
    }
    return new Response('{}', { status: 404 });
  };

  return {
    fetch,
    calls,
    instances,
    failTerminate,
    /** 模拟云端开机完成并分配公网 IP */
    bootAll(): void {
      for (const i of instances.values()) {
        if (!i.ip) i.ip = nextIp();
        i.status = i.provider === 'aliyun' ? 'Running' : 'RUNNING';
      }
    },
    actions(provider?: FakeCall['provider']): string[] {
      return calls.filter((c) => !provider || c.provider === provider).map((c) => c.action);
    },
  };
}
