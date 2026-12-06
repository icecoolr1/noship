import type {
  BillingDashboardSummary,
  CloudProviderType,
  ProviderCostSummary,
} from '../../shared/models.js';
import { calculateNodePublicView, type ChamberVault, type NodeRecord } from '../vault/vault.js';

export interface WatchdogHooks {
  /** 到期 / 超预算自动销毁 */
  scuttle: (nodeId: string, reason: string) => Promise<void>;
  /** 与云端同步实例状态 (IP 分配、启动完成、回收预告 / 已回收) */
  syncCloud: (node: NodeRecord) => Promise<void>;
  /** 本机到节点的真实延迟实测 */
  probeLatency: (node: NodeRecord) => Promise<void>;
}

const TICK_MS = 5000;
const SYNC_FAST_MS = 10_000;
const SYNC_SLOW_MS = 30_000;
const LATENCY_MS = 30_000;
/** summary 中携带的最近审计条数；完整历史走 /billing/audits 分页 */
const RECENT_AUDIT_LIMIT = 20;

/**
 * BillingAndHealthManager：账单汇总 (基于云厂商实时单价估算) 与看门狗
 * (TTL 到期 / 预算熔断自动销毁、云端状态同步、延迟实测)。
 */
export class BillingAndHealthManager {
  private readonly vault: ChamberVault;
  private readonly hooks: WatchdogHooks;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly lastSync = new Map<string, number>();
  private readonly lastProbe = new Map<string, number>();

  constructor(vault: ChamberVault, hooks: WatchdogHooks) {
    this.vault = vault;
    this.hooks = hooks;
  }

  startWatchdog(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, TICK_MS);
    this.timer.unref?.();
  }

  stopWatchdog(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  buildSummary(): BillingDashboardSummary {
    const nodes = this.vault.listNodes();
    const creds = this.vault.listCredentials();
    const audits = this.vault.listScuttleAudits();

    const empty = (provider: CloudProviderType): ProviderCostSummary => ({
      provider,
      active_spot_nodes: 0,
      active_static_nodes: 0,
      hourly_burn_cny: 0,
      accrued_cost_cny: 0,
      account_balance: null,
    });
    const provMap: Record<CloudProviderType, ProviderCostSummary> = {
      aliyun: empty('aliyun'),
      tencent: empty('tencent'),
      volcengine: empty('volcengine'),
    };

    for (const c of creds) {
      const ps = provMap[c.provider];
      if (ps && typeof c.account_balance === 'number') {
        ps.account_balance = (ps.account_balance ?? 0) + c.account_balance;
      }
    }

    let activeSpotNodes = 0;
    let activeStaticNodes = 0;
    let reclaimWarningsCount = 0;
    let totalHourlyBurn = 0;
    let activeAccrued = 0;

    for (const n of nodes) {
      if (n.mode === 'spot') activeSpotNodes++;
      else activeStaticNodes++;
      if (n.reclaim_status === 'reclaim_warning') reclaimWarningsCount++;
      totalHourlyBurn += n.spot_hourly_price_cny ?? 0;
      activeAccrued += n.accrued_cost_cny ?? 0;

      const ps = provMap[n.provider];
      if (ps) {
        if (n.mode === 'spot') ps.active_spot_nodes++;
        else ps.active_static_nodes++;
        ps.hourly_burn_cny += n.spot_hourly_price_cny ?? 0;
        ps.accrued_cost_cny += n.accrued_cost_cny ?? 0;
      }
    }

    let historicalScuttledCny = 0;
    let reclaimedAutoHealedCount = 0;
    for (const a of audits) {
      historicalScuttledCny += a.final_cost_cny ?? 0;
      if (a.reclaimed_by_provider && a.replacement_node_id) reclaimedAutoHealedCount++;
    }

    return {
      total_active_nodes: nodes.length,
      active_spot_nodes: activeSpotNodes,
      active_static_nodes: activeStaticNodes,
      reclaim_warnings_count: reclaimWarningsCount,
      reclaimed_auto_healed_count: reclaimedAutoHealedCount,
      total_hourly_burn_rate_cny: totalHourlyBurn,
      active_accrued_cost_cny: activeAccrued,
      historical_scuttled_cny: historicalScuttledCny,
      providers: [provMap.aliyun, provMap.tencent, provMap.volcengine],
      recent_scuttle_audits: audits.slice(0, RECENT_AUDIT_LIMIT),
      scuttle_audit_total: audits.length,
    };
  }

  /** 立即对某节点执行一次云端同步 (创建后调用，缩短等待 IP 的时间) */
  markForSync(nodeId: string): void {
    this.lastSync.delete(nodeId);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const nowMs = Date.now();
      for (const n of this.vault.listRawNodeRecords()) {
        if (n.expires_at && nowMs > new Date(n.expires_at).getTime()) {
          await this.safe(() => this.hooks.scuttle(n.id, 'TTL 存活时间到期自动销毁'));
          continue;
        }
        const view = calculateNodePublicView(n);
        if (n.max_budget_cny > 0 && view.accrued_cost_cny !== null && view.accrued_cost_cny >= n.max_budget_cny) {
          await this.safe(() => this.hooks.scuttle(n.id, '达到单节点预算上限自动销毁'));
          continue;
        }

        if (n.mode === 'spot') {
          const interval = n.status === 'running' ? SYNC_SLOW_MS : SYNC_FAST_MS;
          if (nowMs - (this.lastSync.get(n.id) ?? 0) >= interval) {
            this.lastSync.set(n.id, nowMs);
            await this.safe(() => this.hooks.syncCloud(n));
          }
        }

        if (n.public_ip && n.status === 'running' && nowMs - (this.lastProbe.get(n.id) ?? 0) >= LATENCY_MS) {
          this.lastProbe.set(n.id, nowMs);
          await this.safe(() => this.hooks.probeLatency(n));
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async safe(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      console.error('[No-Ship watchdog]', (err as Error).message);
    }
  }
}
