import crypto from 'node:crypto';
import net from 'node:net';
import type { RemoteSubscription } from '../../shared/models.js';
import { AcmeClient, generateAcmeAccountKey, LETSENCRYPT_DIRECTORY, type AcmeFetch } from '../acme/client.js';
import type { PortRule } from '../cloud/orchestrator.js';
import type { TcpProber } from '../net/remote.js';
import type { NodeProvisioner } from '../provisioner/provisioner.js';
import type { ChamberVault, NodeRecord } from '../vault/vault.js';
import {
  buildCertInstallScript,
  buildChallengeCleanupScript,
  buildChallengePresentScript,
  buildCurlRelayScript,
  buildSubInstallScript,
  buildSubYamlScript,
  parseCurlResponse,
} from './nodeService.js';

/** Let's Encrypt shortlived 证书约 160 小时；剩余不足 4 天时续期 (每 IP 每周约 2~3 张，远低于 5 张/周限额) */
const RENEW_BEFORE_MS = 4 * 24 * 3600 * 1000;
/** 证书申请失败后的重试间隔 (Let's Encrypt 对同一标识符验证失败有每小时 5 次限制) */
const ACME_RETRY_MS = 30 * 60 * 1000;
/** SSH / 安全组等其它失败的重试间隔 */
const OTHER_RETRY_MS = 15 * 1000;
/** 周期性检查 (证书续期、补推订阅) */
const PERIODIC_MS = 10 * 60 * 1000;
const KICK_DEBOUNCE_MS = 1500;

export interface RemoteSubDeps {
  vault: ChamberVault;
  provisioner: NodeProvisioner;
  /** 当前全部运行中节点的 Mihomo 订阅 YAML */
  renderYaml: () => string;
  /** 在节点所属云安全组放行端口 (幂等；共享安全组，不随节点释放撤销，与 22 端口相同) */
  openPorts: (node: NodeRecord, ports: PortRule[]) => Promise<void>;
  probe?: TcpProber;
  /** 直连 ACME 服务的请求实现 (默认全局 fetch)；失败时自动改由节点 curl 代发 */
  acmeFetch?: AcmeFetch;
  /** ACME 目录，默认 Let's Encrypt 正式环境；可用环境变量 NOSHIP_ACME_DIRECTORY 覆盖 (如 staging) */
  directoryUrl?: string;
  notify?: (msg: string) => void;
  /** 测试用：ACME 轮询间隔 */
  acmePollIntervalMs?: number;
}

/**
 * RemoteSubscriptionManager：让每台运行中的竞价节点自己托管 HTTPS 订阅。
 * 证书由桌面端用 ACME 为节点公网 IP 申请 (http-01 验证文件经 SSH 写到节点)，手机端无需信任自签证书；
 * 节点集合变化时把最新订阅推送到所有托管节点。凭证只在本机与节点之间经 SSH 传输，不经过任何第三方。
 */
export class RemoteSubscriptionManager {
  private readonly deps: RemoteSubDeps;
  private readonly directoryUrl: string;
  private running: Promise<void> | null = null;
  private rerun = false;
  private kickTimer: NodeJS.Timeout | null = null;
  private periodic: NodeJS.Timeout | null = null;
  /** 失败节点到达重试时间后主动补跑一轮 (不用等 10 分钟周期检查) */
  private retryTimer: NodeJS.Timeout | null = null;
  private retryAt = 0;
  private autoRun = false;
  /** 本机直连 ACME 失败过 (如办公网络拦截)：本轮后续请求直接走节点代发 */
  private relayAcme = false;

  constructor(deps: RemoteSubDeps) {
    this.deps = deps;
    this.directoryUrl = deps.directoryUrl || process.env.NOSHIP_ACME_DIRECTORY || LETSENCRYPT_DIRECTORY;
  }

  /** 开启自动调和：节点变化时 kick() 触发，并每 10 分钟检查一次续期 */
  start(): void {
    this.autoRun = true;
    if (!this.periodic) {
      this.periodic = setInterval(() => this.kick(), PERIODIC_MS);
      this.periodic.unref?.();
    }
    this.kick();
  }

  stop(): void {
    this.autoRun = false;
    if (this.periodic) clearInterval(this.periodic);
    if (this.kickTimer) clearTimeout(this.kickTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.periodic = null;
    this.kickTimer = null;
    this.retryTimer = null;
    this.retryAt = 0;
  }

  /** 安排一次重试 (已有更早的重试计划时保留更早的) */
  private scheduleRetry(delayMs: number): void {
    if (!this.autoRun) return;
    const at = Date.now() + delayMs;
    if (this.retryTimer && this.retryAt <= at) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryAt = at;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryAt = 0;
      this.kick();
    }, delayMs + 500);
    this.retryTimer.unref?.();
  }

  /** 节点集合 / 状态变化后调用 (防抖) */
  kick(): void {
    if (!this.autoRun) return;
    if (this.kickTimer) clearTimeout(this.kickTimer);
    this.kickTimer = setTimeout(() => {
      this.kickTimer = null;
      void this.reconcile().catch(() => undefined);
    }, KICK_DEBOUNCE_MS);
    this.kickTimer.unref?.();
  }

  /** 单飞执行；运行中再次调用会在本轮结束后补跑一轮 */
  reconcile(opts: { force?: boolean } = {}): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.rerun = false;
        await this.reconcileOnce(Boolean(opts.force));
      } while (this.rerun);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** 换新订阅令牌：旧地址立即失效，所有节点重新写入令牌 */
  async rotateToken(): Promise<void> {
    this.deps.vault.rotateRemoteSubToken();
    for (const n of this.hosts()) this.deps.vault.patchNode(n.id, { sub_installed: false, sub_retry_at: undefined });
    await this.reconcile({ force: true });
  }

  list(): RemoteSubscription[] {
    const { token, port } = this.deps.vault.getRemoteSubConfig();
    return this.hosts().map((n) => {
      const remaining = n.expires_at ? Math.max(0, Math.floor((new Date(n.expires_at).getTime() - Date.now()) / 1000)) : 0;
      return {
        node_id: n.id,
        node_name: n.name,
        host: n.public_ip,
        url: subscriptionUrl(n.public_ip, port, token),
        status: n.sub_status ?? 'pending',
        detail: n.sub_detail,
        cert_expires_at: n.sub_cert_expires_at,
        synced_at: n.sub_synced_at,
        remaining_ttl_seconds: remaining,
      };
    });
  }

  /** 推荐地址：已就绪且节点剩余存活时间最长的那台 */
  primaryUrl(list = this.list()): string {
    const ready = list.filter((s) => s.status === 'ready');
    ready.sort((a, b) => b.remaining_ttl_seconds - a.remaining_ttl_seconds);
    return ready[0]?.url ?? '';
  }

  // ------------------------------------------------------------------ 内部

  /** 托管节点：运行中的竞价节点 (IPv4 公网地址，可用节点专属密钥 SSH 登录) */
  private hosts(): NodeRecord[] {
    return this.deps.vault
      .listRawNodeRecords()
      .filter((n) => n.mode === 'spot' && n.status === 'running' && net.isIPv4(n.public_ip));
  }

  private async reconcileOnce(force: boolean): Promise<void> {
    const hosts = this.hosts();
    if (!hosts.length) return;
    const { token, port } = this.deps.vault.getRemoteSubConfig();
    const yamlText = this.deps.renderYaml();
    const yamlHash = crypto.createHash('sha256').update(yamlText).digest('hex');
    this.relayAcme = false;

    for (const node of hosts) {
      if (!force && node.sub_retry_at) {
        const wait = new Date(node.sub_retry_at).getTime() - Date.now();
        if (wait > 0) {
          this.scheduleRetry(wait);
          continue;
        }
      }
      const prevStatus = node.sub_status;
      const sealed = this.deps.vault.getSealedNodeSshKey(node.id);
      if (!sealed) continue;
      const target = { host: node.public_ip, port: node.ssh_port, user: node.ssh_user };
      const run = async (script: string, marker: string, what: string, timeoutMs = 120000): Promise<void> => {
        const r = await this.deps.provisioner.runOnNode(target, sealed, node.id, script, timeoutMs);
        if (r.code !== 0 || !r.stdout.includes(marker)) {
          throw new Error(`${what}失败 (退出码 ${r.code}): ${tail(r.stderr || r.stdout)}`);
        }
      };
      let phase: 'other' | 'acme' = 'other';
      try {
        if (!node.sub_installed) {
          this.patch(node, { sub_status: 'deploying', sub_detail: '放行 80 / 订阅端口并安装订阅服务' });
          await this.deps.openPorts(node, [
            { port: 80, protocol: 'tcp' },
            { port, protocol: 'tcp' },
          ]);
          await run(buildSubInstallScript(port, token), 'noship-sub-ready', '安装订阅服务', 180000);
          this.patch(node, { sub_installed: true });
          node.sub_yaml_hash = undefined;
        }

        if (node.sub_yaml_hash !== yamlHash) {
          await run(buildSubYamlScript(yamlText), 'noship-sub-yaml', '推送订阅内容');
          this.patch(node, { sub_yaml_hash: yamlHash });
        }

        const expires = node.sub_cert_expires_at ? new Date(node.sub_cert_expires_at).getTime() : 0;
        if (node.sub_cert_ip !== node.public_ip || expires - Date.now() < RENEW_BEFORE_MS) {
          phase = 'acme';
          this.patch(node, { sub_status: 'issuing', sub_detail: "向 Let's Encrypt 申请 IP 证书 (http-01)" });
          const acme = this.acmeClient(node, (script) => this.deps.provisioner.runOnNode(target, sealed, node.id, script, 60000));
          const cert = await acme.issueIpCertificate(node.public_ip, {
            present: (tok, keyAuth) => run(buildChallengePresentScript(tok, keyAuth), 'noship-acme-present', '写入验证文件', 60000),
            cleanup: (tok) => run(buildChallengeCleanupScript(tok), 'noship-acme-cleanup', '清理验证文件', 60000),
          });
          this.deps.vault.saveAcmeAccountUrl(this.directoryUrl, acme.getAccountUrl());
          phase = 'other';
          await run(buildCertInstallScript(port, cert.certPem, cert.keyPem), 'noship-sub-https', '安装证书', 60000);
          this.patch(node, { sub_cert_ip: node.public_ip, sub_cert_issued_at: new Date().toISOString(), sub_cert_expires_at: cert.notAfter });
        }

        let detail: string | undefined;
        if (this.deps.probe && (await this.deps.probe(node.public_ip, port, 3000)) === null) {
          detail = `已部署；本机暂时连不上 ${node.public_ip}:${port} (可能被本地网络 / 安全软件拦截，手机端不受影响)`;
        }
        this.patch(node, { sub_status: 'ready', sub_detail: detail, sub_synced_at: new Date().toISOString(), sub_retry_at: undefined });
      } catch (err) {
        const msg = (err as Error).message;
        const retryMs = phase === 'acme' ? ACME_RETRY_MS : OTHER_RETRY_MS;
        // 证书仍有效时保持可用，只记录续期 / 推送失败原因
        const stillValid = node.sub_cert_ip === node.public_ip && node.sub_cert_expires_at && new Date(node.sub_cert_expires_at).getTime() > Date.now();
        this.patch(node, {
          sub_status: stillValid && node.sub_installed ? 'ready' : 'failed',
          sub_detail: `${msg}；${retryMs < 60000 ? `${Math.round(retryMs / 1000)} 秒` : `${Math.round(retryMs / 60000)} 分钟`}后自动重试`,
          sub_retry_at: new Date(Date.now() + retryMs).toISOString(),
        });
        this.scheduleRetry(retryMs);
        // 15 秒一次的重试只在首次失败时通知，避免托盘通知刷屏
        if (!stillValid && prevStatus !== 'failed') this.deps.notify?.(`节点订阅部署失败 (${node.name})：${msg}`);
      }
    }
  }

  /** 先直连；网络层失败 (连接被重置 / DNS / 超时) 时改由该节点 curl 代发同一个已签名请求 */
  private acmeClient(node: NodeRecord, runScript: (script: string) => Promise<{ code: number; stdout: string; stderr: string }>): AcmeClient {
    const direct: AcmeFetch = this.deps.acmeFetch ?? ((url, init) => fetch(url, init));
    const relay: AcmeFetch = async (url, init) => {
      const r = await runScript(buildCurlRelayScript(url, init.method, init.headers, init.body));
      if (r.code !== 0) throw new Error(`节点 ${node.public_ip} 代发失败 (退出码 ${r.code}): ${tail(r.stderr || r.stdout)}`);
      return parseCurlResponse(Buffer.from(r.stdout.trim(), 'base64'), init.method);
    };
    const fetchImpl: AcmeFetch = async (url, init) => {
      if (!this.relayAcme) {
        try {
          return await direct(url, init);
        } catch {
          this.relayAcme = true;
        }
      }
      return relay(url, { method: init.method, headers: init.headers, body: init.body });
    };
    return this.buildAcme(fetchImpl);
  }

  private buildAcme(fetchImpl: AcmeFetch): AcmeClient {
    const account = this.deps.vault.getAcmeAccount(this.directoryUrl, generateAcmeAccountKey);
    return new AcmeClient({
      directoryUrl: this.directoryUrl,
      accountKeyPem: account.keyPem,
      accountUrl: account.accountUrl,
      fetchImpl,
      pollIntervalMs: this.deps.acmePollIntervalMs,
    });
  }

  private patch(node: NodeRecord, patch: Partial<NodeRecord>): void {
    Object.assign(node, patch);
    this.deps.vault.patchNode(node.id, patch);
  }
}

export function subscriptionUrl(ip: string, port: number, token: string): string {
  return `https://${ip}:${port}/${token}/clash.yaml`;
}

function tail(s: string): string {
  return s.trim().split('\n').slice(-3).join(' | ').slice(0, 300) || '无输出';
}
