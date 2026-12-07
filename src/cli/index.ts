import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { isStandaloneExecutable } from '../main/paths.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  BillingDashboardSummary,
  ClashBundle,
  MetricsSnapshot,
  CloudProviderType,
  CredentialView,
  DaemonStatus,
  InstanceTypeList,
  NodePublicView,
  OneTimeMobileToken,
  ProtocolStandard,
  RegionListResult,
  SpotQuote,
} from '../shared/models.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ADDR = process.env.NOSHIP_ADDR || '127.0.0.1:17788';
const API_BASE = `http://${DEFAULT_ADDR}/api/v1`;

async function ensureDaemonRunning(): Promise<void> {
  if (await isDaemonAlive()) {
    return;
  }
  // 独立二进制 (bun build --compile) 里 process.execPath 就是 noship 二进制本身，
  // 后台核心用 `noship --serve` 自唤，不再需要外部 Node
  const standalone = isStandaloneExecutable();
  const mainScript = path.resolve(__dirname, '../main/index.js');
  const child = spawn(process.execPath, standalone ? ['--serve'] : [mainScript], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, NOSHIP_ADDR: DEFAULT_ADDR },
  });
  child.unref();

  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    if (await isDaemonAlive()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Failed to auto-start No-Ship background service on ${DEFAULT_ADDR}`);
}

async function isDaemonAlive(): Promise<boolean> {
  try {
    const resp = await fetch(`${API_BASE}/status`);
    return resp.ok;
  } catch {
    return false;
  }
}

async function apiCall<T>(endpoint: string, init?: RequestInit): Promise<T> {
  await ensureDaemonRunning();
  const resp = await fetch(`${API_BASE}${endpoint}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data?.error || `HTTP ${resp.status}`);
  }
  return data as T;
}

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const money = (v: number | null | undefined, digits = 2): string => (typeof v === 'number' ? `¥${v.toFixed(digits)}` : '—');

const STATUS_TEXT: Record<string, string> = { provisioning: '创建中', booting: '部署中', running: '运行中', failed: '失败' };

async function resolveCredential(provider: CloudProviderType, credId: string): Promise<CredentialView> {
  const creds = await apiCall<{ credentials: CredentialView[] }>('/credentials');
  const matched = credId ? creds.credentials.find((c) => c.id === credId) : creds.credentials.find((c) => c.provider === provider);
  if (!matched) {
    throw new Error(credId ? `未找到凭证 ${credId}` : `未找到 ${provider} 的加密凭证，请先执行: noship cred add --provider ${provider} --ak <AK> --sk <SK>`);
  }
  return matched;
}

function balanceText(c: { account_balance: number | null; balance_error?: string }): string {
  if (typeof c.account_balance === 'number') return money(c.account_balance);
  return c.balance_error ? `— (${c.balance_error.slice(0, 80)})` : '—';
}

async function main(): Promise<void> {
  // `noship --serve`：作为独立二进制时这是后台核心模式（CLI 自启动守护进程走这条路），加载后由 main/index 自行启动
  if (process.argv[2] === '--serve') {
    await import('../main/index.js');
    return;
  }
  const rawArgs = process.argv.slice(2);
  const { positional, flags } = parseFlags(rawArgs);
  const cmd = positional[0] || 'help';
  const subCmd = positional[1] || '';
  const asJson = Boolean(flags.json);

  const output = (data: unknown, humanText?: string): void => {
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
    } else if (humanText) {
      console.log(humanText);
    } else {
      console.log(JSON.stringify(data, null, 2));
    }
  };

  switch (cmd) {
    case 'status': {
      const st = await apiCall<DaemonStatus>('/status');
      output(
        st,
        [
          `🛸 ${st.name} (${st.version})`,
          `  运行平台 / 托盘 : ${st.platform} (${st.tray.platform_tray_name})`,
          `  无室硬件指纹锁  : ${st.hardware_fingerprint} [${st.chamber_status}]`,
          `  当前活跃节点数  : ${st.active_nodes} 艘 (托盘显示: ${st.tray.badge_text})`,
          `  已封存云凭证数  : ${st.sealed_credentials} 个`,
        ].join('\n')
      );
      break;
    }

    case 'cred': {
      if (subCmd === 'add') {
        const provider = (flags.provider as CloudProviderType) || 'aliyun';
        const ak = String(flags.ak || '');
        const sk = String(flags.sk || '');
        const alias = String(flags.alias || `${provider.toUpperCase()}-CLI`);
        const region = String(
          flags.region || (provider === 'tencent' ? 'ap-hongkong' : 'cn-hongkong')
        );
        if (!ak || !sk) {
          throw new Error('用法: noship cred add --provider aliyun|tencent|volcengine --ak <AK> --sk <SK>');
        }
        const view = await apiCall<CredentialView>('/credentials', {
          method: 'POST',
          body: JSON.stringify({
            provider,
            alias,
            default_region: region,
            access_key: ak,
            secret_key: sk,
          }),
        });
        output(
          view,
          `✓ AK/SK 已通过云厂商 API 校验并加密封存: [${view.id}] ${view.alias} (${view.masked_access_key} · 可用余额 ${balanceText(view)})`
        );
        return;
      }
      if (subCmd === 'balance') {
        const id = positional[2] || String(flags.id || '');
        if (!id) throw new Error('用法: noship cred balance <cred_id>');
        const view = await apiCall<CredentialView>(`/credentials/${encodeURIComponent(id)}/balance`, { method: 'POST' });
        output(view, `${view.alias}: 可用余额 ${balanceText(view)}`);
        return;
      }
      if (subCmd === 'shred' || subCmd === 'rm') {
        const id = positional[2] || String(flags.id || '');
        if (!id) throw new Error('用法: noship cred shred <cred_id>');
        const res = await apiCall(`/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });
        output(res, `✓ 凭证 [${id}] 已完成 3 遍随机覆写销毁`);
        return;
      }
      const list = await apiCall<{ credentials: CredentialView[] }>('/credentials');
      const rows = list.credentials.map(
        (c) => `  - [${c.id}] ${c.provider.toUpperCase()} | ${c.alias} | 掩码: ${c.masked_access_key} | 余额: ${balanceText(c)}${c.verified ? '' : ' (未校验)'}`
      );
      output(list, rows.length ? `已封存云凭证 (${rows.length}):\n${rows.join('\n')}` : '暂无已封存的云厂商凭证');
      break;
    }

    case 'regions': {
      const provider = String(flags.provider || 'aliyun');
      const qs = new URLSearchParams({ provider });
      if (flags['cred-id']) qs.set('credential_id', String(flags['cred-id']));
      if (flags.refresh) qs.set('refresh', '1');
      const res = await apiCall<RegionListResult>(`/cloud/regions?${qs.toString()}`);
      const sourceText =
        res.source === 'live'
          ? '实时 DescribeRegions'
          : res.source === 'cache'
            ? '缓存 (10 分钟内的实时结果)'
            : '内置地域表 (未录入该厂商凭证或实时拉取失败)';
      const lines = res.regions.map((r) => `  - ${r.region.padEnd(18)} ${r.region_name}`);
      output(
        res,
        [
          `${res.provider.toUpperCase()} 可用地域 ${res.regions.length} 个 · 来源: ${sourceText}`,
          ...(res.error ? [`  ⚠ 实时拉取失败，已回退: ${res.error}`] : []),
          ...lines,
        ].join('\n')
      );
      break;
    }

    case 'quotes':
    case 'types':
    case 'instance-types': {
      const provider = String(flags.provider || 'aliyun');
      const qs = new URLSearchParams({ provider });
      if (flags['cred-id']) qs.set('credential_id', String(flags['cred-id']));
      if (flags.region) qs.set('region', String(flags.region));
      if (flags.type) qs.set('custom', String(flags.type));
      if (flags.refresh) qs.set('refresh', '1');
      const res = await apiCall<InstanceTypeList & { custom_quote?: SpotQuote; custom_error?: string }>(
        `/cloud/instance-types?${qs.toString()}`
      );
      const row = (q: SpotQuote): string => {
        const spec = q.cpu > 0 ? `${q.cpu}C${q.memory_gb}G` : '规格未知';
        const stock = q.stock_status === 'sold_out' ? ' 售罄' : q.stock_status === 'unknown' ? ' 无库存信息' : '';
        const disc = q.discount_percent !== null ? ` (按量 ${money(q.on_demand_price_cny, 3)}/h，省 ${q.discount_percent}%)` : '';
        const err = q.price_error ? ` [${q.price_error}]` : '';
        return `  - ${q.instance_type.padEnd(22)} ${spec.padEnd(8)} ${money(q.spot_hourly_price_cny, 3)}/h${disc} ${q.zone}${stock}${err}`;
      };
      const cq = res.custom_quote;
      output(
        res,
        [
          `${res.provider.toUpperCase()} / ${res.region} 有竞价库存的机型 (云厂商实时价格，按价格排序；--type 可查询任意机型):`,
          ...(res.error ? [`  ⚠ ${res.error}`] : []),
          ...res.types.map(row),
          ...(cq ? ['', '指定机型:', row(cq)] : []),
          ...(res.custom_error ? ['', `指定机型查询失败: ${res.custom_error}`] : []),
        ].join('\n')
      );
      break;
    }

    case 'up':
    case 'apply': {
      const provider = (flags.provider as CloudProviderType) || 'aliyun';
      const cred = await resolveCredential(provider, String(flags['cred-id'] || ''));
      const credId = cred.id;
      const region = String(flags.region || cred.default_region);
      const count = Number(flags.count || 1);
      const protocol = (flags.protocol as ProtocolStandard) || 'vless-reality';
      const ttl = Number(flags.ttl || 7200);
      const budget = Number(flags.budget || 5.0);
      const autoReplenish = flags['no-auto-replenish'] ? false : true;

      const res = await apiCall<{ created_count: number; nodes: NodePublicView[]; errors: string[] }>('/nodes/spot', {
        method: 'POST',
        body: JSON.stringify({
          credential_id: credId,
          region,
          instance_type: String(flags.type || ''),
          count,
          protocol,
          ttl_seconds: ttl,
          max_budget_cny: budget,
          auto_replenish_on_reclaim: autoReplenish,
          name_prefix: String(flags.name || `NoShip-${cred.provider.toUpperCase()}`),
        }),
      });

      const nodeLines = res.nodes.map(
        (n) =>
          `  🚀 [${n.id}] ${n.name} | ${n.provider.toUpperCase()}/${n.region}/${n.zone} | ${n.instance_type} | 实例 ${n.cloud_instance_id} | 竞价单价 ${money(n.spot_hourly_price_cny, 3)}/h`
      );
      output(
        res,
        [
          `✓ 已向云厂商下单 ${res.created_count} 台竞价实例 (真实计费)。正在分配公网 IP 并安装 sing-box，可用 noship ls 查看进度:`,
          ...nodeLines,
          ...res.errors.map((e) => `  ⚠ ${e}`),
        ].join('\n')
      );
      break;
    }

    case 'static': {
      if (subCmd !== 'add') {
        throw new Error('用法: noship static add --name <名称> --ip <IP> --key-file <PEM私钥路径> [--provider aliyun] [--protocol vless-reality]');
      }
      const ip = String(flags.ip || '');
      const keyFile = String(flags['key-file'] || '');
      const inlineKey = String(flags.key || '');
      const pem = keyFile ? fs.readFileSync(keyFile, 'utf8') : inlineKey;
      if (!ip || !pem) {
        throw new Error('必须提供 --ip 与 --key-file (或 --key) PEM 格式 SSH 私钥，严禁密码登录');
      }
      const node = await apiCall<NodePublicView>('/nodes/static', {
        method: 'POST',
        body: JSON.stringify({
          name: String(flags.name || 'Static-CLI-Node'),
          provider: (flags.provider as CloudProviderType) || 'aliyun',
          region: String(flags.region || 'cn-hongkong'),
          ip,
          ssh_port: Number(flags.port || 22),
          ssh_user: String(flags.user || 'root'),
          ssh_private_key: pem,
          protocol: (flags.protocol as ProtocolStandard) || 'vless-reality',
          monthly_fee_cny: Number(flags.fee || 0),
        }),
      });
      output(
        node,
        `✓ 已通过 SSH 部署 sing-box 并完成 Ed25519 密钥轮换: [${node.id}] ${node.name} (直连: ${node.endpoint})\n  ${node.status_detail ?? ''}`
      );
      break;
    }

    case 'ls':
    case 'tasks': {
      const res = await apiCall<{ nodes: NodePublicView[] }>('/nodes');
      if (res.nodes.length === 0) {
        output(res, '当前无活跃节点任务。可使用 `noship up --provider aliyun --count 2` 申请节点。');
        return;
      }
      const lines = res.nodes.map(
        (n) =>
          `  - [${n.id}] ${n.name} (${n.mode.toUpperCase()}) | ${n.provider.toUpperCase()}/${n.region} | ${n.protocol} | ${n.instance_type} | ${STATUS_TEXT[n.status] ?? n.status}${n.status_detail ? ` (${n.status_detail})` : ''}${n.reclaim_status === 'reclaim_warning' ? ' ⚠回收预警' : ''} | 直连: ${n.endpoint || '—'} | 延迟: ${n.latency_ms === null ? '—' : `${n.latency_ms}ms`} | 估算费用: ${money(n.accrued_cost_cny, 4)}`
      );
      output(res, `当前活跃节点任务列表 (${res.nodes.length}):\n${lines.join('\n')}`);
      break;
    }

    case 'clash': {
      if (flags['mobile-qr']) {
        const tok = await apiCall<OneTimeMobileToken>('/clash/mobile-token', { method: 'POST' });
        output(
          tok,
          [
            `📲 手机端 90 秒一次性订阅 (同一局域网扫码/打开，拉取一次即失效；节点由手机直连云主机):`,
            `  ${tok.sub_url}`,
            `  过期时间: ${tok.expires_at}`,
            ...(tok.lan_reachable ? [] : ['  ⚠ 未检测到局域网网卡，该地址仅本机可访问；可改用 noship clash --links 扫单节点分享链接']),
          ].join('\n')
        );
        return;
      }
      if (flags['remote-rotate']) {
        if (!flags.yes) throw new Error('更换订阅令牌会让旧的远程订阅地址立即失效，确认请加 --yes');
        await apiCall<ClashBundle>('/clash/remote-sub/rotate', { method: 'POST' });
      }
      const bundle = await apiCall<ClashBundle>(flags['remote-sync'] ? '/clash/remote-sub/sync' : '/clash/bundle', flags['remote-sync'] ? { method: 'POST' } : undefined);
      if (flags.remote || flags['remote-sync'] || flags['remote-rotate']) {
        const label: Record<string, string> = { pending: '等待部署', deploying: '安装订阅服务', issuing: '申请 IP 证书', ready: '可用', failed: '失败' };
        output(
          { remote_subscription_url: bundle.remote_subscription_url, remote_subscriptions: bundle.remote_subscriptions },
          [
            bundle.remote_subscription_url
              ? `📱 远程订阅 (手机任意网络导入，Let's Encrypt IP 证书): ${bundle.remote_subscription_url}`
              : '📱 暂无可用的远程订阅 (节点运行后自动部署，通常 1 分钟内完成)',
            ...bundle.remote_subscriptions.map(
              (r) =>
                `  - ${r.node_name} ${r.host} | ${label[r.status] ?? r.status}${r.cert_expires_at ? ` | 证书到期 ${r.cert_expires_at}` : ''}${r.detail ? ` | ${r.detail}` : ''}`
            ),
          ].join('\n')
        );
        return;
      }
      if (flags.yaml) {
        console.log(bundle.yaml_config_preview);
        return;
      }
      if (flags.links) {
        output(
          bundle.share_links,
          bundle.share_links.length
            ? bundle.share_links.map((l) => `# ${l.name} (${l.protocol} @ ${l.endpoint})\n${l.uri}`).join('\n\n')
            : '暂无运行中的节点'
        );
        return;
      }
      output(
        bundle,
        [
          `⚡ Clash Verge Rev 一键导入链接: ${bundle.verge_deep_link}`,
          `📋 本地动态订阅地址           : ${bundle.subscription_url}`,
          `🌐 节点直连云主机公网 IP     : 活跃节点 ${bundle.active_node_count} 个 (本机不转发流量)`,
          `📱 手机端远程订阅            : ${bundle.remote_subscription_url || '部署中 / 暂无运行中的竞价节点 (noship clash --remote 查看进度)'}`,
          `📱 其它方式                  : noship clash --links 获取单节点分享链接，或 --mobile-qr 生成一次性局域网订阅`,
        ].join('\n')
      );
      break;
    }

    case 'extend': {
      const nodeId = subCmd || String(flags.id || '');
      const hours = Number(flags.hours ?? 1);
      if (!nodeId || !Number.isFinite(hours) || hours <= 0) {
        throw new Error('用法: noship extend <node_id> [--hours 1]  (0.5 到 168 小时)');
      }
      const node = await apiCall<NodePublicView>(`/nodes/${encodeURIComponent(nodeId)}/extend`, {
        method: 'POST',
        body: JSON.stringify({ add_seconds: Math.round(hours * 3600) }),
      });
      output(node, `⏳ 节点 [${node.id}] ${node.name} 已续期 ${hours} 小时，剩余存活时间 ${Math.floor(node.remaining_ttl_seconds / 3600)}h ${Math.floor((node.remaining_ttl_seconds % 3600) / 60)}m`);
      break;
    }
    case 'down':
    case 'scuttle': {
      if (flags.all || subCmd === 'all') {
        const res = await apiCall<{ scuttled_count: number; failed: Array<{ name: string; error: string }> }>('/nodes/scuttle-all', {
          method: 'POST',
        });
        output(
          res,
          [
            `💥 已释放云端实例并销毁 ${res.scuttled_count} 台节点的密钥`,
            ...res.failed.map((f) => `  ⚠ ${f.name} 云端释放失败 (已保留，可重试或 noship down <id> --force): ${f.error}`),
          ].join('\n')
        );
        return;
      }
      const nodeId = subCmd || String(flags.id || '');
      if (!nodeId) {
        throw new Error('用法: noship down <node_id> 或 noship down --all');
      }
      const res = await apiCall<{ cloud_cascaded: boolean; cloud_error?: string }>(
        `/nodes/${encodeURIComponent(nodeId)}/scuttle${flags.force ? '?force=1' : ''}`,
        { method: 'POST' }
      );
      output(
        res,
        res.cloud_cascaded
          ? `💥 节点 [${nodeId}] 云端实例已释放，本地密钥已 3 遍覆写销毁`
          : `⚠ 节点 [${nodeId}] 已从本地移除，但云端释放失败，请到云控制台手动释放: ${res.cloud_error ?? ''}`
      );
      break;
    }

    case 'metrics': {
      const snap = await apiCall<MetricsSnapshot>(flags.refresh ? '/metrics/refresh' : '/metrics', flags.refresh ? { method: 'POST' } : undefined);
      const f = (v: number | null | undefined): string => (v === null || v === undefined ? '  —  ' : `${v.toFixed(1).padStart(5)}%`);
      output(
        snap,
        snap.nodes.length
          ? [
              `📈 节点监控 (每 ${snap.interval_seconds}s 采集；竞价=云监控 API，常态=SSH；无数据显示 —):`,
              ...snap.nodes.map(
                (n) =>
                  `  ${n.name.padEnd(22)} ${n.mode.padEnd(6)} CPU ${f(n.latest?.cpu_pct)}  内存 ${f(n.latest?.mem_pct)}  磁盘 ${f(n.latest?.disk_pct)}${n.error ? `  ⚠ ${n.error}` : ''}`
              ),
            ].join('\n')
          : '没有运行中的节点'
      );
      break;
    }

    case 'billing': {
      const bill = await apiCall<BillingDashboardSummary>('/billing/summary');
      const provLines = bill.providers.map(
        (p) =>
          `  - ${p.provider.toUpperCase()}: 竞价 ${p.active_spot_nodes} 台 / 常态 ${p.active_static_nodes} 台 | 小时费率: ¥${p.hourly_burn_cny.toFixed(3)}/h | 余额: ${money(p.account_balance)}`
      );
      output(
        bill,
        [
          `💰 No-Ship 账单汇总 (费用 = 下单时竞价单价 × 运行时长的估算，不含流量，以云厂商账单为准):`,
          `  活跃节点总数       : ${bill.total_active_nodes} (${bill.active_spot_nodes} Spot / ${bill.active_static_nodes} Static)`,
          `  当前小时燃烧率     : ¥${bill.total_hourly_burn_rate_cny.toFixed(3)} / h`,
          `  竞价回收已自动补齐 : ${bill.reclaimed_auto_healed_count} 次`,
          `  历史已结算销毁总额 : ¥${bill.historical_scuttled_cny.toFixed(4)}`,
          ...provLines,
        ].join('\n')
      );
      break;
    }

    default:
      console.log(
        [
          'No-Ship (无舰) CLI — 纯 TypeScript 多云竞价节点与零明文隐私代理命令行工具',
          '',
          '核心用法 (所有操作自动实时同步至桌面端 UI 大盘与系统任务栏托盘):',
          '  noship status                                          查看无室硬件锁与任务栏状态',
          '  noship cred add --provider aliyun|tencent|volcengine --ak <AK> --sk <SK>',
          '  noship cred list                                       查看已加密封存的云厂商凭证',
          '  noship cred balance <cred_id>                          重新查询云账户可用余额',
          '  noship regions --provider aliyun|tencent|volcengine [--refresh]  通过云 API 拉取全量地域',
          '  noship types --provider aliyun [--region cn-hongkong] [--type <机型>] [--refresh]  实时竞价机型与价格',
          '  noship up --provider aliyun [--region cn-hongkong] [--type ecs.c7.large] [--count 1] [--protocol vless-reality]  真实下单',
          '  noship static add --name HK-01 --ip <IP> --key-file <PEM路径>',
          '  noship ls | noship tasks                               查看活跃节点任务大盘',
          '  noship clash [--yaml] [--links] [--mobile-qr]          Clash Verge Rev 订阅 / 节点分享链接 / 手机一次性订阅',
          '  noship clash --remote [--remote-sync] [--remote-rotate --yes]  手机远程订阅 (节点自托管 HTTPS) 状态 / 立即同步 / 更换令牌',
          '  noship extend <node_id> [--hours 1]                    续期：推迟竞价节点的自动释放时间 (同步更新云端定时释放)',
          '  noship down <node_id> [--force] | noship down --all    释放云端实例并 3 遍覆写擦除密钥',
          '  noship metrics [--refresh]                             查看节点 CPU / 内存 / 磁盘 (--refresh 立即采集一次)',
          '  noship billing                                         查看多云实时账单与回收自沉审计流水',
        ].join('\n')
      );
  }
}

main().catch((err) => {
  console.error(`[No-Ship CLI Error] ${(err as Error).message}`);
  process.exit(1);
});
