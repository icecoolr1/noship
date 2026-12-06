import type { MetricSample, MetricsSnapshot, NodeMetricsView } from '../../shared/models.js';
import type { InstanceMetrics } from '../cloud/drivers/types.js';
import { mapLimit, pct } from '../cloud/drivers/types.js';
import type { NodeRecord } from '../vault/vault.js';

export const METRICS_INTERVAL_MS = 60 * 1000;
const HISTORY_LIMIT = 60;
const CONCURRENCY = 4;

/**
 * 在远端用 bash 采集：两次读 /proc/stat 间隔 1 秒算 CPU 使用率，/proc/meminfo 算内存，df 取根分区。
 * 只读命令，不改动节点。
 */
export const SSH_METRICS_SCRIPT = [
  'head -n 1 /proc/stat',
  'sleep 1',
  'head -n 1 /proc/stat',
  "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
  "echo DF; df -P / | tail -n 1",
].join('\n');

function cpuTimes(line: string): { idle: number; total: number } | null {
  const f = line.trim().split(/\s+/);
  if (f[0] !== 'cpu' || f.length < 5) return null;
  const n = f.slice(1).map(Number);
  if (n.some((v) => !Number.isFinite(v))) return null;
  const idle = n[3] + (n[4] ?? 0);
  return { idle, total: n.slice(0, 8).reduce((a, b) => a + b, 0) };
}

/** 解析 SSH_METRICS_SCRIPT 的输出；任何一项解析不出来就记为 null */
export function parseSshMetrics(stdout: string): InstanceMetrics {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const cpuLines = lines.filter((l) => /^cpu\s/.test(l));
  let cpu: number | null = null;
  if (cpuLines.length >= 2) {
    const a = cpuTimes(cpuLines[0]);
    const b = cpuTimes(cpuLines[1]);
    if (a && b && b.total > a.total) cpu = (1 - (b.idle - a.idle) / (b.total - a.total)) * 100;
  }
  const kb = (key: string): number | null => {
    const m = new RegExp(`^${key}:\\s+(\\d+)`).exec(lines.find((l) => l.startsWith(`${key}:`)) ?? '');
    return m ? Number(m[1]) : null;
  };
  const total = kb('MemTotal');
  const avail = kb('MemAvailable');
  const mem = total && avail !== null ? (1 - avail / total) * 100 : null;
  const dfIdx = lines.indexOf('DF');
  const dfLine = dfIdx >= 0 ? (lines[dfIdx + 1] ?? '') : '';
  const dm = /(\d+)%/.exec(dfLine);
  const disk = dm ? Number(dm[1]) : null;
  return { cpu_pct: pct(cpu), mem_pct: pct(mem), disk_pct: pct(disk) };
}

export interface MetricsCollectorDeps {
  listNodes(): NodeRecord[];
  /** 竞价节点：云监控 API */
  cloudMetrics(node: NodeRecord): Promise<InstanceMetrics>;
  /** 常态节点：SSH 采集 */
  sshMetrics(node: NodeRecord): Promise<InstanceMetrics>;
}

interface Entry {
  history: MetricSample[];
  error?: string;
  checkedAt?: string;
}

/**
 * 定期采集节点 CPU / 内存 / 磁盘并保存在内存里的短历史 (最近 60 次)。
 * 竞价节点走云厂商监控 API，常态节点没有云凭证，改走 SSH。取不到的指标保持 null，不伪造。
 */
export class NodeMetricsCollector {
  private readonly entries = new Map<string, Entry>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  private readonly deps: MetricsCollectorDeps;

  constructor(deps: MetricsCollectorDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sampleAll().catch(() => undefined), METRICS_INTERVAL_MS);
    this.timer.unref?.();
    setTimeout(() => void this.sampleAll().catch(() => undefined), 5000).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private eligible(): NodeRecord[] {
    return this.deps.listNodes().filter((n) => n.status === 'running' && n.public_ip);
  }

  /** 立即对所有运行中节点采集一次；上一轮未结束时直接返回 */
  async sampleAll(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const nodes = this.eligible();
      const alive = new Set(nodes.map((n) => n.id));
      for (const id of [...this.entries.keys()]) if (!alive.has(id)) this.entries.delete(id);
      await mapLimit(nodes, CONCURRENCY, (n) => this.sampleOne(n));
    } finally {
      this.running = false;
    }
  }

  private async sampleOne(node: NodeRecord): Promise<void> {
    const entry = this.entries.get(node.id) ?? { history: [] };
    this.entries.set(node.id, entry);
    entry.checkedAt = new Date().toISOString();
    try {
      const m = node.mode === 'spot' ? await this.deps.cloudMetrics(node) : await this.deps.sshMetrics(node);
      entry.history.push({ at: entry.checkedAt, cpu_pct: m.cpu_pct, mem_pct: m.mem_pct, disk_pct: m.disk_pct });
      if (entry.history.length > HISTORY_LIMIT) entry.history.splice(0, entry.history.length - HISTORY_LIMIT);
      const missing = [m.cpu_pct, m.mem_pct, m.disk_pct].every((v) => v === null);
      entry.error = m.note ?? (missing ? '云监控暂无数据' : undefined);
    } catch (err) {
      entry.error = (err as Error).message.slice(0, 300);
    }
  }

  snapshot(): MetricsSnapshot {
    const nodes: NodeMetricsView[] = this.eligible().map((n) => {
      const e = this.entries.get(n.id);
      const history = e?.history ?? [];
      return {
        node_id: n.id,
        name: n.name,
        mode: n.mode,
        provider: n.provider,
        region: n.region,
        source: n.mode === 'spot' ? 'cloud' : 'ssh',
        latest: history.length ? history[history.length - 1] : null,
        history: [...history],
        error: e?.error,
        checked_at: e?.checkedAt,
      };
    });
    return { interval_seconds: METRICS_INTERVAL_MS / 1000, nodes };
  }
}
