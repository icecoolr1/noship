import type { CloudProviderType, CloudRegion } from '../../shared/models.js';
import { requestJson, type FetchLike } from './http.js';
import { buildAliyunRPCQuery, buildTencentTC3Request, buildVolcengineRequest } from './signing.js';

export type { FetchLike } from './http.js';

export interface LiveRegionFetchOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/**
 * 内置地域表 (无凭证 / 网络不可达时的兜底)。
 * 录入凭证后会通过各云 DescribeRegions 实时拉取全量地域，并以实时结果为准。
 */
const BUILTIN_REGIONS: Record<CloudProviderType, Array<[string, string]>> = {
  aliyun: [
    ['cn-hongkong', '中国香港'],
    ['ap-southeast-1', '新加坡'],
    ['ap-northeast-1', '日本（东京）'],
    ['ap-northeast-2', '韩国（首尔）'],
    ['ap-southeast-3', '马来西亚（吉隆坡）'],
    ['ap-southeast-5', '印度尼西亚（雅加达）'],
    ['ap-southeast-6', '菲律宾（马尼拉）'],
    ['ap-southeast-7', '泰国（曼谷）'],
    ['us-west-1', '美国（硅谷）'],
    ['us-east-1', '美国（弗吉尼亚）'],
    ['eu-central-1', '德国（法兰克福）'],
    ['eu-west-1', '英国（伦敦）'],
    ['me-east-1', '阿联酋（迪拜）'],
    ['me-central-1', '沙特（利雅得）'],
    ['na-south-1', '墨西哥'],
    ['cn-qingdao', '华北1（青岛）'],
    ['cn-beijing', '华北2（北京）'],
    ['cn-zhangjiakou', '华北3（张家口）'],
    ['cn-huhehaote', '华北5（呼和浩特）'],
    ['cn-wulanchabu', '华北6（乌兰察布）'],
    ['cn-hangzhou', '华东1（杭州）'],
    ['cn-shanghai', '华东2（上海）'],
    ['cn-nanjing', '华东5（南京-本地地域）'],
    ['cn-fuzhou', '华东6（福州-本地地域）'],
    ['cn-wuhan-lr', '华中1（武汉-本地地域）'],
    ['cn-shenzhen', '华南1（深圳）'],
    ['cn-heyuan', '华南2（河源）'],
    ['cn-guangzhou', '华南3（广州）'],
    ['cn-chengdu', '西南1（成都）'],
  ],
  tencent: [
    ['ap-hongkong', '中国香港'],
    ['ap-singapore', '新加坡'],
    ['ap-tokyo', '东京'],
    ['ap-seoul', '首尔'],
    ['ap-bangkok', '曼谷'],
    ['ap-jakarta', '雅加达'],
    ['ap-taipei', '中国台北'],
    ['na-siliconvalley', '硅谷'],
    ['na-ashburn', '弗吉尼亚'],
    ['eu-frankfurt', '法兰克福'],
    ['sa-saopaulo', '圣保罗'],
    ['ap-guangzhou', '广州'],
    ['ap-shanghai', '上海'],
    ['ap-nanjing', '南京'],
    ['ap-beijing', '北京'],
    ['ap-chengdu', '成都'],
    ['ap-chongqing', '重庆'],
  ],
  volcengine: [
    ['cn-hongkong', '中国香港'],
    ['ap-southeast-1', '亚太东南（柔佛）'],
    ['ap-southeast-3', '亚太东南（雅加达）'],
    ['cn-beijing', '华北2（北京）'],
    ['cn-shanghai', '华东2（上海）'],
    ['cn-guangzhou', '华南1（广州）'],
  ],
};

export function builtinRegions(provider: CloudProviderType): CloudRegion[] {
  return (BUILTIN_REGIONS[provider] ?? []).map(([region, region_name]) => ({
    provider,
    region,
    region_name,
    status: 'available',
  }));
}

export function regionDisplayName(provider: CloudProviderType, region: string): string {
  const hit = (BUILTIN_REGIONS[provider] ?? []).find(([id]) => id === region);
  return hit ? hit[1] : region;
}

/**
 * 使用已解密的 AK/SK 调用云厂商 DescribeRegions 实时拉取全量地域。
 * 注意：请求 URL / 签名中含 AccessKeyId，任何错误信息都不得回显 URL。
 */
export async function fetchLiveRegions(
  provider: CloudProviderType,
  ak: string,
  sk: string,
  opts: LiveRegionFetchOptions = {}
): Promise<CloudRegion[]> {
  const fetchImpl: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? 8000;
  let regions: CloudRegion[];
  switch (provider) {
    case 'aliyun':
      regions = await fetchAliyunRegions(ak, sk, fetchImpl, timeoutMs);
      break;
    case 'tencent':
      regions = await fetchTencentRegions(ak, sk, fetchImpl, timeoutMs);
      break;
    case 'volcengine':
      regions = await fetchVolcengineRegions(ak, sk, fetchImpl, timeoutMs);
      break;
    default:
      throw new Error(`Unsupported cloud provider: ${String(provider)}`);
  }
  if (regions.length === 0) {
    throw new Error(`${provider} DescribeRegions 返回空地域列表`);
  }
  return regions;
}

async function fetchAliyunRegions(
  ak: string,
  sk: string,
  fetchImpl: FetchLike,
  timeoutMs: number
): Promise<CloudRegion[]> {
  const { query } = buildAliyunRPCQuery(
    ak,
    sk,
    { Action: 'DescribeRegions', AcceptLanguage: 'zh-CN', InstanceChargeType: 'PostPaid' },
    { method: 'GET' }
  );
  const data = await requestJson(
    fetchImpl,
    `https://ecs.aliyuncs.com/?${query}`,
    { method: 'GET' },
    timeoutMs,
    '阿里云 DescribeRegions'
  );
  if (data.Code) {
    throw new Error(`阿里云 DescribeRegions 失败: ${data.Code}: ${data.Message ?? ''}`.trim());
  }
  if (data.__httpStatus >= 400) throw new Error(`阿里云 DescribeRegions 失败: HTTP ${data.__httpStatus}`);
  const list: Array<{ RegionId: string; LocalName?: string; Status?: string }> =
    data?.Regions?.Region ?? [];
  return list.map((r) => ({
    provider: 'aliyun' as const,
    region: r.RegionId,
    region_name: r.LocalName || regionDisplayName('aliyun', r.RegionId),
    status: r.Status || 'available',
  }));
}

async function fetchTencentRegions(
  ak: string,
  sk: string,
  fetchImpl: FetchLike,
  timeoutMs: number
): Promise<CloudRegion[]> {
  const req = buildTencentTC3Request(ak, sk, {
    service: 'cvm',
    host: 'cvm.tencentcloudapi.com',
    action: 'DescribeRegions',
    version: '2017-03-12',
    region: 'ap-guangzhou',
    payload: '{}',
  });
  const data = await requestJson(
    fetchImpl,
    req.url,
    { method: 'POST', headers: req.headers, body: req.body },
    timeoutMs,
    '腾讯云 DescribeRegions'
  );
  const err = data?.Response?.Error;
  if (err) throw new Error(`腾讯云 DescribeRegions 失败: ${err.Code}: ${err.Message ?? ''}`.trim());
  if (data.__httpStatus >= 400) throw new Error(`腾讯云 DescribeRegions 失败: HTTP ${data.__httpStatus}`);
  const list: Array<{ Region: string; RegionName?: string; RegionState?: string }> =
    data?.Response?.RegionSet ?? [];
  return list.map((r) => ({
    provider: 'tencent' as const,
    region: r.Region,
    region_name: r.RegionName || regionDisplayName('tencent', r.Region),
    status: !r.RegionState || r.RegionState === 'AVAILABLE' ? 'available' : r.RegionState.toLowerCase(),
  }));
}

async function fetchVolcengineRegions(
  ak: string,
  sk: string,
  fetchImpl: FetchLike,
  timeoutMs: number
): Promise<CloudRegion[]> {
  const out: CloudRegion[] = [];
  let nextToken = '';
  for (let page = 0; page < 10; page++) {
    const query: Record<string, string> = {
      Action: 'DescribeRegions',
      Version: '2020-04-01',
      MaxResults: '100',
    };
    if (nextToken) query.NextToken = nextToken;
    const req = buildVolcengineRequest(ak, sk, { service: 'ecs', region: 'cn-beijing', query });
    const data = await requestJson(
      fetchImpl,
      req.url,
      { method: req.method, headers: req.headers },
      timeoutMs,
      '火山引擎 DescribeRegions'
    );
    const err = data?.ResponseMetadata?.Error;
    if (err) throw new Error(`火山引擎 DescribeRegions 失败: ${err.Code}: ${err.Message ?? ''}`.trim());
    if (data.__httpStatus >= 400) throw new Error(`火山引擎 DescribeRegions 失败: HTTP ${data.__httpStatus}`);
    const list: Array<{ RegionId: string }> = data?.Result?.Regions ?? [];
    for (const r of list) {
      out.push({
        provider: 'volcengine',
        region: r.RegionId,
        region_name: regionDisplayName('volcengine', r.RegionId),
        status: 'available',
      });
    }
    nextToken = data?.Result?.NextToken || '';
    if (!nextToken) break;
  }
  return out;
}
