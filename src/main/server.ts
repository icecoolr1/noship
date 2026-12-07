import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type {
  CloudProviderType,
  CreateSpotNodesPayload,
  CredentialView,
  InstanceTypeList,
  NodePublicView,
  OnboardStaticNodePayload,
  ProtocolStandard,
  RegionListResult,
  ScuttleAuditEvent,
  SpotQuote,
} from '../shared/models.js';
import type { AcmeFetch } from './acme/client.js';
import { BillingAndHealthManager } from './billing/manager.js';
import { VergeGenerator } from './clash/verge.js';
import { CloudOrchestrator, validateInstanceType, type CloudCreds, type PortRule } from './cloud/orchestrator.js';
import { ChamberEngine, generateUUIDv4 } from './crypto/chamber.js';
import { NodeMetricsCollector, parseSshMetrics, SSH_METRICS_SCRIPT } from './metrics/collector.js';
import { probeTcp, systemSshRunner, type SshRunner, type TcpProber } from './net/remote.js';
import { NodeProvisioner } from './provisioner/provisioner.js';
import { RemoteSubscriptionManager } from './subscription/remoteSub.js';
import { TerminalSessionManager, clampSize, type TerminalSpawner } from './terminal/sessions.js';
import { SystemTrayManager } from './tray/systemTray.js';
import { calculateNodePublicView, ChamberVault, type NodeRecord } from './vault/vault.js';

const PROVIDERS: CloudProviderType[] = ['aliyun', 'tencent', 'volcengine'];
const PROVIDER_LABEL: Record<CloudProviderType, string> = { aliyun: '阿里云', tencent: '腾讯云', volcengine: '火山引擎' };
const DEFAULT_REGION: Record<CloudProviderType, string> = { aliyun: 'cn-hongkong', tencent: 'ap-hongkong', volcengine: 'cn-hongkong' };

/** 云端实例刚创建时 Describe 可能暂时查不到 */
const LAUNCH_GRACE_MS = 2 * 60 * 1000;
/** 拿到 IP 后超过该时间服务仍未就绪则标记失败 (仍继续检测) */
const BOOT_TIMEOUT_MS = 15 * 60 * 1000;
/** 自动销毁失败后的重试间隔 */
const SCUTTLE_RETRY_MS = 60 * 1000;
const EXTEND_MIN_SECONDS = 30 * 60;
const EXTEND_MAX_SECONDS = 7 * 24 * 3600;
const EXTEND_MAX_TOTAL_SECONDS = 30 * 24 * 3600;

export interface SpotProvisionResult {
  nodes: NodePublicView[];
  /** 部分节点创建失败时的原因 (已成功的节点仍会返回) */
  errors: string[];
}

export interface ScuttleAllResult {
  scuttled_count: number;
  failed: Array<{ node_id: string; name: string; error: string }>;
}

export interface ControllerOptions {
  cloud?: CloudOrchestrator;
  ssh?: SshRunner;
  probe?: TcpProber;
  /** 测试时关闭后台看门狗，改为手动调用 billing.tick() */
  startWatchdog?: boolean;
  /** 节点订阅证书：ACME 请求实现与目录地址 (测试注入模拟 CA) */
  acmeFetch?: AcmeFetch;
  acmeDirectory?: string;
  /** 终端进程实现 (测试注入假进程)，默认系统 ssh */
  terminalSpawner?: TerminalSpawner;
}

/** 协议需要在云安全组放行的端口 */
function protocolPorts(protocol: ProtocolStandard, port: number): PortRule[] {
  switch (protocol) {
    case 'hysteria2':
    case 'tuic-v5':
      return [{ port, protocol: 'udp' }];
    case 'ss-2022':
      return [
        { port, protocol: 'tcp' },
        { port, protocol: 'udp' },
      ];
    case 'vless-reality':
    default:
      return [{ port, protocol: 'tcp' }];
  }
}

function isUdpOnly(protocol: ProtocolStandard): boolean {
  return protocol === 'hysteria2' || protocol === 'tuic-v5';
}

/**
 * NavigatorDesktopController (纯 TypeScript 桌面端主进程控制器)
 * 凭证校验 / 余额 / 机型 / 竞价价格 / 购机 / 状态同步 / 销毁全部走云厂商真实 API；
 * 节点部署走真实 SSH / cloud-init；延迟为本机 TCP 实测。
 */
export class NavigatorDesktopController {
  readonly engine: ChamberEngine;
  readonly vault: ChamberVault;
  readonly cloud: CloudOrchestrator;
  readonly provisioner: NodeProvisioner;
  readonly clash: VergeGenerator;
  readonly billing: BillingAndHealthManager;
  readonly tray: SystemTrayManager;
  readonly remoteSub: RemoteSubscriptionManager;
  readonly terminals: TerminalSessionManager;
  readonly metrics: NodeMetricsCollector;
  private readonly rendererDir: string;
  private readonly probe: TcpProber;
  private readonly scuttleRetryAt = new Map<string, number>();
  private readonly extending = new Set<string>();

  constructor(engine: ChamberEngine, vault: ChamberVault, listenAddr: string, rendererDir: string, opts: ControllerOptions = {}) {
    this.engine = engine;
    this.vault = vault;
    this.rendererDir = rendererDir;
    this.cloud = opts.cloud ?? new CloudOrchestrator();
    this.probe = opts.probe ?? probeTcp;
    this.provisioner = new NodeProvisioner(engine, opts.ssh ?? systemSshRunner);
    this.clash = new VergeGenerator(vault, `http://${listenAddr}`);
    this.billing = new BillingAndHealthManager(vault, {
      scuttle: async (nodeId, reason) => {
        if ((this.scuttleRetryAt.get(nodeId) ?? 0) > Date.now()) return;
        try {
          await this.scuttleSingleNode(nodeId, reason);
          this.scuttleRetryAt.delete(nodeId);
        } catch (err) {
          this.scuttleRetryAt.set(nodeId, Date.now() + SCUTTLE_RETRY_MS);
          this.tray.pushNotification(`自动销毁失败，1 分钟后重试：${(err as Error).message}`);
          throw err;
        }
      },
      syncCloud: (node) => this.syncCloudState(node),
      probeLatency: (node) => this.probeNodeLatency(node),
    });
    this.tray = new SystemTrayManager(vault, this.billing, engine.getFingerprintId());
    this.remoteSub = new RemoteSubscriptionManager({
      vault,
      provisioner: this.provisioner,
      renderYaml: () => this.clash.renderMihomoYAML().yamlText,
      openPorts: (node, ports) => this.openNodePorts(node, ports),
      probe: this.probe,
      acmeFetch: opts.acmeFetch,
      directoryUrl: opts.acmeDirectory,
      notify: (msg) => this.tray.pushNotification(msg),
    });
    this.terminals = new TerminalSessionManager({ spawner: opts.terminalSpawner });
    this.metrics = new NodeMetricsCollector({
      listNodes: () => this.vault.listRawNodeRecords(),
      cloudMetrics: async (node) => {
        if (!node.credential_id || !this.vault.hasCredential(node.credential_id) || !node.cloud_instance_id) {
          throw new Error('节点缺少可用的云凭证，无法读取云监控');
        }
        return this.withCreds(node.credential_id, (creds) => this.cloud.metrics(creds, node.region, node.cloud_instance_id));
      },
      sshMetrics: async (node) => {
        const sealed = this.vault.getSealedNodeSshKey(node.id);
        if (!sealed) throw new Error('节点缺少 SSH 密钥，无法采集');
        const r = await this.provisioner.runOnNode(
          { host: node.public_ip, port: node.ssh_port, user: node.ssh_user },
          sealed,
          node.id,
          SSH_METRICS_SCRIPT,
          30000
        );
        if (r.code !== 0) throw new Error(`SSH 采集失败 (exit ${r.code}): ${r.stderr.trim().split('\n').slice(-1)[0] ?? ''}`.slice(0, 300));
        return parseSshMetrics(r.stdout);
      },
    });
    this.clash.setRemoteSource(() => {
      const list = this.remoteSub.list();
      return { list, primary: this.remoteSub.primaryUrl(list) };
    });
    if (opts.startWatchdog !== false) {
      this.billing.startWatchdog();
      this.remoteSub.start();
      this.metrics.start();
    }
  }

  close(): void {
    this.billing.stopWatchdog();
    this.remoteSub.stop();
    this.terminals.closeAll();
    this.metrics.stop();
    this.clash.close();
    this.engine.close();
  }

  private withCreds<T>(credentialId: string, fn: (creds: CloudCreds, defaultRegion: string) => Promise<T>): Promise<T> {
    return this.vault.withDecryptedCredential(credentialId, (provider, defaultRegion, ak, sk) =>
      fn({ credentialId, provider, ak, sk }, defaultRegion)
    );
  }

  // ------------------------------------------------------------------ 凭证

  /** 真实校验 AK/SK 并查询余额；鉴权失败直接报错，不入库 */
  async addCredential(body: {
    provider: CloudProviderType;
    alias?: string;
    default_region?: string;
    access_key: string;
    secret_key: string;
  }): Promise<CredentialView> {
    if (!PROVIDERS.includes(body.provider)) throw new Error('provider 必须为 aliyun | tencent | volcengine');
    const ak = (body.access_key || '').trim();
    const sk = (body.secret_key || '').trim();
    body.access_key = '';
    body.secret_key = '';
    const region = body.default_region || DEFAULT_REGION[body.provider];
    const alias = body.alias || `${PROVIDER_LABEL[body.provider]}-主账号`;
    const result = await this.cloud.verifyAndQueryBalance(body.provider, ak, sk);
    return this.vault.saveCredential(body.provider, alias, region, ak, sk, result.balance, result.currency, result.error);
  }

  /** 重新查询某个凭证的余额 (同时复核 AK/SK 是否仍有效) */
  async refreshCredentialBalance(credentialId: string): Promise<CredentialView> {
    await this.withCreds(credentialId, async (c) => {
      try {
        const r = await this.cloud.verifyAndQueryBalance(c.provider, c.ak, c.sk);
        this.vault.updateCredentialBalance(credentialId, r.balance, r.currency, r.error, true);
      } catch (err) {
        const msg = (err as Error).message;
        this.vault.updateCredentialBalance(credentialId, null, 'CNY', msg, /AK\/SK 校验失败/.test(msg) ? false : undefined);
      }
    });
    const view = this.vault.listCredentials().find((c) => c.id === credentialId);
    if (!view) throw new Error('Credential not found');
    return view;
  }

  async refreshAllBalances(): Promise<void> {
    for (const c of this.vault.listCredentials()) {
      try {
        await this.refreshCredentialBalance(c.id);
      } catch {
        /* 单个凭证失败不影响其它 */
      }
    }
  }

  deleteCredential(credentialId: string): void {
    const inUse = this.vault.listRawNodeRecords().filter((n) => n.credential_id === credentialId);
    if (inUse.length) {
      throw new Error(`该凭证下还有 ${inUse.length} 个节点，请先销毁节点再删除凭证 (否则无法自动释放云端实例)`);
    }
    this.vault.shredCredential(credentialId);
    this.cloud.invalidateCredentialCache(credentialId);
  }

  async listRegionsWithCredential(credentialId: string, refresh = false): Promise<RegionListResult> {
    return this.vault.withDecryptedCredential(credentialId, (provider, _region, ak, sk) =>
      this.cloud.listRegions(provider, { credentialId, ak, sk }, { refresh })
    );
  }

  async listInstanceTypes(
    credentialId: string,
    region: string,
    opts: { refresh?: boolean; custom?: string } = {}
  ): Promise<InstanceTypeList & { custom_quote?: SpotQuote; custom_error?: string }> {
    return this.withCreds(credentialId, async (creds, defaultRegion) => {
      const list = await this.cloud.listInstanceTypes(creds, region || defaultRegion, { refresh: opts.refresh });
      const out: InstanceTypeList & { custom_quote?: SpotQuote; custom_error?: string } = list;
      if (opts.custom) {
        try {
          out.custom_quote = await this.cloud.quoteType(creds, region || defaultRegion, opts.custom);
        } catch (err) {
          out.custom_error = (err as Error).message;
        }
      }
      return out;
    });
  }

  // ------------------------------------------------------------------ 拉起

  async provisionSpotNodes(req: CreateSpotNodesPayload): Promise<SpotProvisionResult> {
    const count = Math.max(1, Math.min(10, req.count || 1));
    const protocol: ProtocolStandard = req.protocol || 'vless-reality';
    const ttlSeconds = req.ttl_seconds > 0 ? req.ttl_seconds : 7200;
    const autoReplenish = req.auto_replenish_on_reclaim ?? true;
    const instanceType = (req.instance_type || '').trim();
    validateInstanceType(instanceType);
    if (!req.credential_id) throw new Error('请先选择云凭证');

    return this.withCreds(req.credential_id, async (creds, defaultRegion) => {
      const region = req.region || defaultRegion;
      const quote = await this.cloud.resolveLaunchQuote(creds, region, instanceType);
      const nodes: NodePublicView[] = [];
      const errors: string[] = [];

      for (let i = 0; i < count; i++) {
        const nodeId = generateUUIDv4();
        const prefix = req.name_prefix || `NoShip-${creds.provider.toUpperCase()}`;
        const nodeName = `${prefix}-${nodeId.slice(0, 6)}`;
        const artifacts = this.provisioner.prepareSpotNodeArtifacts(nodeId, protocol, ttlSeconds);
        const openPorts = protocolPorts(protocol, artifacts.remotePort);

        let launched;
        try {
          launched = await this.cloud.launch(creds, {
            region,
            zone: quote.zone,
            instanceType: quote.instance_type,
            nodeName,
            userData: artifacts.cloudInitScript,
            sshPublicKey: artifacts.sshPublicKey,
            openPorts,
            ttlSeconds,
          });
        } catch (err) {
          errors.push((err as Error).message);
          break;
        }

        const now = new Date();
        const rec: NodeRecord = {
          id: nodeId,
          name: nodeName,
          mode: 'spot',
          credential_id: req.credential_id,
          provider: creds.provider,
          region,
          zone: launched.zone,
          instance_type: quote.instance_type,
          cloud_instance_id: launched.instanceId,
          vpc_id: launched.vpcId,
          security_group_id: launched.securityGroupId,
          key_pair_name: launched.keyPairName,
          protocol,
          remote_port: artifacts.remotePort,
          ssh_port: 22,
          ssh_user: 'root',
          public_ip: '',
          ssh_public_key: artifacts.sshPublicKey,
          ssh_key_fingerprint: artifacts.sshKeyFingerprint,
          password_auth_disabled: false,
          key_rotated: false,
          status: 'provisioning',
          status_detail: '云端实例创建中',
          reclaim_status: 'healthy',
          auto_replenish_on_reclaim: autoReplenish,
          spot_hourly_price_cny: quote.spot_hourly_price_cny,
          traffic_price_per_gb_cny: quote.traffic_price_per_gb_cny,
          latency_ms: null,
          open_ports: openPorts,
          cloud_extra: launched.extra,
          ttl_seconds: ttlSeconds,
          max_budget_cny: req.max_budget_cny > 0 ? req.max_budget_cny : 0,
          created_at: now.toISOString(),
          expires_at: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
          sealed_ssh_private_key: artifacts.sealedSshPrivateKey,
          sealed_protocol_secret: artifacts.sealedProtocolSecret,
        };
        this.vault.storeNode(rec);
        this.billing.markForSync(nodeId);
        nodes.push(calculateNodePublicView(rec));
      }

      if (!nodes.length) throw new Error(errors[0] ?? '节点创建失败');
      return { nodes, errors };
    });
  }

  async onboardStaticNode(req: OnboardStaticNodePayload): Promise<NodePublicView> {
    const nodeId = generateUUIDv4();
    const sshPort = req.ssh_port > 0 ? req.ssh_port : 22;
    const sshUser = req.ssh_user || 'root';
    const protocol: ProtocolStandard = req.protocol || 'vless-reality';
    const provider: CloudProviderType = PROVIDERS.includes(req.provider) ? req.provider : 'aliyun';
    const region = req.region || '';
    const name = req.name || `Static-Node-${nodeId.slice(0, 6)}`;
    const publicIp = (req.ip || '').trim();

    const privKeyBuf = Buffer.from(req.ssh_private_key || '', 'utf8');
    req.ssh_private_key = '';

    const artifacts = await this.provisioner.onboardAndRotateStaticNode(nodeId, publicIp, sshPort, sshUser, privKeyBuf, protocol);

    const monthly = req.monthly_fee_cny > 0 ? req.monthly_fee_cny : null;
    const rec: NodeRecord = {
      id: nodeId,
      name,
      mode: 'static',
      provider,
      region,
      zone: '',
      instance_type: '自有主机',
      cloud_instance_id: '',
      vpc_id: '',
      security_group_id: '',
      key_pair_name: '',
      protocol,
      remote_port: artifacts.remotePort,
      ssh_port: sshPort,
      ssh_user: sshUser,
      public_ip: publicIp,
      ssh_public_key: artifacts.sshPublicKey,
      ssh_key_fingerprint: artifacts.sshKeyFingerprint,
      password_auth_disabled: true,
      key_rotated: true,
      status: 'running',
      status_detail: `已通过 SSH 部署 sing-box；请确认云安全组 / 防火墙已放行 ${protocolPorts(protocol, artifacts.remotePort)
        .map((p) => `${p.port}/${p.protocol}`)
        .join('、')}`,
      reclaim_status: 'healthy',
      auto_replenish_on_reclaim: false,
      // 用户填写的月费折算 (元/小时)，未填写则不计费用
      spot_hourly_price_cny: monthly === null ? null : monthly / (30 * 24),
      traffic_price_per_gb_cny: null,
      latency_ms: null,
      open_ports: protocolPorts(protocol, artifacts.remotePort),
      ttl_seconds: 0,
      max_budget_cny: 0,
      created_at: new Date().toISOString(),
      sealed_ssh_private_key: artifacts.sealedSshPrivateKey,
      sealed_protocol_secret: artifacts.sealedProtocolSecret,
    };

    this.vault.storeNode(rec);
    void this.probeNodeLatency(rec).catch(() => undefined);
    return calculateNodePublicView(rec);
  }

  // ------------------------------------------------------------------ 看门狗钩子

  /** 云端状态同步：分配 IP → 服务就绪检测 → 回收预告 / 实例消失 (回收) 处理 */
  async syncCloudState(node: NodeRecord): Promise<void> {
    if (node.mode !== 'spot' || !node.credential_id || !node.cloud_instance_id) return;
    if (!this.vault.hasCredential(node.credential_id)) {
      this.vault.patchNode(node.id, { status_detail: '对应云凭证已删除，无法同步实例状态' });
      return;
    }
    const state = await this.withCreds(node.credential_id, (creds) => this.cloud.describe(creds, node.region, node.cloud_instance_id));
    const now = Date.now();
    const age = now - new Date(node.created_at).getTime();
    const patch: Partial<NodeRecord> = { cloud_synced_at: new Date(now).toISOString() };

    if (state.state === 'missing') {
      if (node.status === 'provisioning' && age < LAUNCH_GRACE_MS) return;
      if (node.status === 'running' || node.status === 'booting') {
        await this.handleReclaimed(node, '云端实例已不存在');
        return;
      }
      if (node.status !== 'failed') {
        this.vault.patchNode(node.id, { ...patch, status: 'failed', status_detail: '云端未找到该实例 (可能创建失败、库存不足被取消或已被回收)' });
      }
      return;
    }

    if (state.reclaimWarning && node.reclaim_status !== 'reclaim_warning') {
      this.vault.markNodeReclaimStatus(node.id, 'reclaim_warning', state.reclaimWarning);
      this.tray.pushNotification(`竞价回收预警：${node.name} (${node.public_ip || node.cloud_instance_id})`);
    }

    if (state.state === 'failed') {
      this.vault.patchNode(node.id, { ...patch, status: 'failed', status_detail: `云端实例创建失败 (${state.rawStatus})` });
      return;
    }
    if (state.state === 'terminating' || state.state === 'stopped') {
      this.vault.patchNode(node.id, { ...patch, status_detail: `云端实例状态: ${state.rawStatus}` });
      return;
    }

    if (state.publicIp && state.publicIp !== node.public_ip) patch.public_ip = state.publicIp;
    const ip = state.publicIp || node.public_ip;

    if (node.status !== 'running') {
      if (!ip || state.state !== 'running') {
        patch.status_detail = `云端实例状态: ${state.rawStatus}${ip ? '' : '，等待分配公网 IP'}`;
      } else {
        const ready = await this.checkNodeReady({ ...node, public_ip: ip });
        if (ready) {
          patch.status = 'running';
          patch.status_detail = undefined;
          patch.password_auth_disabled = true;
          patch.key_rotated = true;
        } else if (age > BOOT_TIMEOUT_MS) {
          patch.status = 'failed';
          patch.status_detail = '实例已运行超过 15 分钟但节点服务未就绪，可 SSH 登录查看 /var/log/noship-init.log';
        } else {
          patch.status = node.status === 'failed' ? 'failed' : 'booting';
          patch.status_detail = '已分配公网 IP，正在安装 sing-box';
        }
      }
    }
    this.vault.patchNode(node.id, patch);
    if (patch.status === 'running') {
      this.remoteSub.kick();
      void this.installMonitorAgent(node);
    }
  }

  /** 节点就绪后静默安装厂商监控插件 (驱动支持时，目前仅阿里云)：后台执行，失败直接忽略，监控页会用 SSH 补采 */
  private async installMonitorAgent(node: NodeRecord): Promise<void> {
    try {
      if (node.mode !== 'spot' || !node.credential_id || !node.cloud_instance_id || !this.vault.hasCredential(node.credential_id)) return;
      await this.withCreds(node.credential_id, async (creds) => {
        if (this.cloud.supportsMonitorAgent(creds.provider)) await this.cloud.installMonitorAgent(creds, node.region, node.cloud_instance_id);
      });
    } catch {
      /* 尽力而为 */
    }
  }

  /** 在节点所属云安全组放行端口 (节点订阅服务用) */
  private async openNodePorts(node: NodeRecord, ports: PortRule[]): Promise<void> {
    if (node.mode !== 'spot' || !node.credential_id || !this.vault.hasCredential(node.credential_id)) {
      throw new Error('节点缺少可用的云凭证，无法放行订阅端口');
    }
    await this.withCreds(node.credential_id, (creds) => this.cloud.openPorts(creds, node.region, node.security_group_id, ports));
  }

  private async checkNodeReady(node: NodeRecord): Promise<boolean> {
    if (!isUdpOnly(node.protocol)) {
      return (await this.probe(node.public_ip, node.remote_port, 3000)) !== null;
    }
    // UDP 协议无法用 TCP 探测，SSH 登录检查 systemd 服务
    if ((await this.probe(node.public_ip, node.ssh_port, 3000)) === null) return false;
    const sealed = this.vault.getSealedNodeSshKey(node.id);
    if (!sealed) return false;
    return this.provisioner.checkServiceActive({ host: node.public_ip, port: node.ssh_port, user: node.ssh_user }, sealed, node.id);
  }

  /** 本机到节点的 TCP 建连耗时实测 (UDP 协议测 SSH 端口) */
  async probeNodeLatency(node: NodeRecord): Promise<void> {
    if (!node.public_ip) return;
    const port = isUdpOnly(node.protocol) ? node.ssh_port : node.remote_port;
    const ms = await this.probe(node.public_ip, port, 3000);
    this.vault.patchNode(node.id, { latency_ms: ms, latency_checked_at: new Date().toISOString() });
  }

  /**
   * 续期：把竞价节点的存活时间推迟 addSeconds 秒。
   * 顺序为 节点内关机兜底 → 云端定时释放 → 本地到期时间：任何一步失败都不改本地到期时间，
   * 且中途失败时「兜底更晚、云端更早」，节点最多按原计划释放，不会被提前关机。
   */
  async extendNode(nodeId: string, addSeconds: number): Promise<NodePublicView> {
    if (!Number.isInteger(addSeconds) || addSeconds < EXTEND_MIN_SECONDS || addSeconds > EXTEND_MAX_SECONDS) {
      throw new Error(`续期时长必须在 ${EXTEND_MIN_SECONDS / 60} 分钟到 ${EXTEND_MAX_SECONDS / 86400} 天之间`);
    }
    const rec = this.vault.getNodeRecord(nodeId);
    if (!rec) throw new Error(`Node ${nodeId} not found`);
    if (rec.mode !== 'spot' || !rec.cloud_instance_id || rec.ttl_seconds <= 0) throw new Error('只有带存活时长的竞价节点可以续期');
    if (rec.status !== 'running' || !rec.public_ip) throw new Error('节点尚未就绪，运行中的节点才能续期');
    if (!rec.credential_id || !this.vault.hasCredential(rec.credential_id)) throw new Error('对应云凭证已删除，无法更新云端定时释放');
    const sealed = this.vault.getSealedNodeSshKey(nodeId);
    if (!sealed) throw new Error('节点缺少 SSH 密钥，无法更新节点内关机定时器');
    if (this.extending.has(nodeId)) throw new Error('该节点正在续期，请稍后再试');

    this.extending.add(nodeId);
    try {
      const now = Date.now();
      const currentMs = rec.expires_at ? new Date(rec.expires_at).getTime() : now;
      const newExpiresMs = Math.max(currentMs, now) + addSeconds * 1000;
      if (newExpiresMs - now > EXTEND_MAX_TOTAL_SECONDS * 1000) {
        throw new Error(`续期后剩余时间不能超过 ${EXTEND_MAX_TOTAL_SECONDS / 86400} 天`);
      }
      // 节点内关机与云端释放都比到期时间晚 10 分钟，让桌面端看门狗先行销毁；云端要求至少晚于现在 31 分钟
      const shutdownInSec = Math.ceil((newExpiresMs - now) / 1000) + 600;
      await this.provisioner.rescheduleShutdown({ host: rec.public_ip, port: rec.ssh_port, user: rec.ssh_user }, sealed, nodeId, shutdownInSec);
      const releaseAt = new Date(Math.max(newExpiresMs + 600_000, now + 1860_000));
      await this.withCreds(rec.credential_id, (creds) => this.cloud.extendLifetime(creds, { region: rec.region, instanceId: rec.cloud_instance_id, releaseAt }));
      this.vault.patchNode(nodeId, { expires_at: new Date(newExpiresMs).toISOString(), ttl_seconds: rec.ttl_seconds + addSeconds });
    } finally {
      this.extending.delete(nodeId);
    }
    const updated = this.vault.getNodeRecord(nodeId);
    if (!updated) throw new Error(`Node ${nodeId} not found`);
    return calculateNodePublicView(updated);
  }

  /** 实例已被云厂商回收：按设置在剩余 TTL 内补齐替补节点，再擦除旧节点密钥 */
  private async handleReclaimed(rec: NodeRecord, detail: string): Promise<void> {
    let replacement: NodePublicView | undefined;
    let replError = '';
    const remainingTtl = rec.expires_at ? Math.floor((new Date(rec.expires_at).getTime() - Date.now()) / 1000) : rec.ttl_seconds;
    if (rec.auto_replenish_on_reclaim !== false && rec.credential_id && this.vault.hasCredential(rec.credential_id) && remainingTtl > 600) {
      try {
        const r = await this.provisionSpotNodes({
          credential_id: rec.credential_id,
          region: rec.region,
          instance_type: '',
          count: 1,
          protocol: rec.protocol,
          ttl_seconds: remainingTtl,
          max_budget_cny: rec.max_budget_cny,
          auto_replenish_on_reclaim: true,
          name_prefix: rec.name.replace(/-[0-9a-f]{6}$/, ''),
        });
        replacement = r.nodes[0];
      } catch (err) {
        replError = (err as Error).message;
      }
    }

    // 实例已不存在，仍尝试清理为该节点放行的安全组规则
    if (rec.credential_id && this.vault.hasCredential(rec.credential_id)) {
      try {
        await this.withCreds(rec.credential_id, (creds) =>
          this.cloud.terminate(creds, {
            region: rec.region,
            instanceId: rec.cloud_instance_id,
            securityGroupId: rec.security_group_id,
            openPorts: rec.open_ports ?? [],
            extra: rec.cloud_extra ?? {},
          })
        );
      } catch {
        /* 实例已消失，规则清理失败可忽略 */
      }
    }

    const reason = replacement
      ? `竞价实例被云厂商回收 (${detail})，已自动补齐替补节点 ${replacement.name}`
      : `竞价实例被云厂商回收 (${detail})${replError ? `；自动补齐失败: ${replError}` : ''}`;
    this.vault.shredAndRemoveNode(rec.id, reason, true, {
      reclaimedByProvider: true,
      replacementNodeId: replacement?.id,
      replacementNodeName: replacement?.name,
    });
    this.remoteSub.kick();
    this.tray.pushNotification(reason);
  }

  // ------------------------------------------------------------------ 销毁

  /**
   * 销毁节点：先调用云厂商真实释放接口，成功 (或实例已不存在) 后才擦除本地密钥。
   * 云端释放失败时节点保留以便重试；force=true 时仍从本地移除并在审计中记录失败原因。
   */
  async scuttleSingleNode(nodeId: string, reason: string, opts: { force?: boolean } = {}): Promise<ScuttleAuditEvent> {
    const rec = this.vault.getNodeRecord(nodeId);
    if (!rec) throw new Error(`Node ${nodeId} not found`);

    this.terminals.closeForNode(nodeId);
    let cascaded = true;
    let cloudError: string | undefined;
    if (rec.mode === 'spot' && rec.cloud_instance_id) {
      if (!rec.credential_id || !this.vault.hasCredential(rec.credential_id)) {
        cascaded = false;
        cloudError = `对应云凭证已删除，无法自动释放实例 ${rec.cloud_instance_id}，请到云控制台手动释放`;
      } else {
        try {
          await this.withCreds(rec.credential_id, (creds) =>
            this.cloud.terminate(creds, {
              region: rec.region,
              instanceId: rec.cloud_instance_id,
              securityGroupId: rec.security_group_id,
              openPorts: rec.open_ports ?? [],
              extra: rec.cloud_extra ?? {},
            })
          );
        } catch (err) {
          cascaded = false;
          cloudError = (err as Error).message;
        }
      }
      if (!cascaded && !opts.force) {
        this.vault.patchNode(nodeId, { status_detail: `销毁失败: ${cloudError}` });
        throw new Error(`云端实例释放失败，节点已保留以便重试: ${cloudError}`);
      }
    }
    const audit = this.vault.shredAndRemoveNode(nodeId, reason, cascaded, { cloudError });
    this.remoteSub.kick();
    return audit;
  }

  async scuttleAllNodes(reason = '全局紧急销毁 (Scuttle All)'): Promise<ScuttleAllResult> {
    const result: ScuttleAllResult = { scuttled_count: 0, failed: [] };
    for (const n of this.vault.listRawNodeRecords()) {
      try {
        await this.scuttleSingleNode(n.id, reason);
        result.scuttled_count++;
      } catch (err) {
        result.failed.push({ node_id: n.id, name: n.name, error: (err as Error).message });
      }
    }
    return result;
  }

  /** 为运行中的节点打开一个交互式终端 (SSH)；私钥只在建立连接的瞬间解密 */
  openTerminal(nodeId: string, cols: unknown, rows: unknown): { session_id: string; token: string; node_name: string } {
    const rec = this.vault.getNodeRecord(nodeId);
    if (!rec) throw new Error('节点不存在');
    if (rec.status !== 'running' || !rec.public_ip) throw new Error('节点尚未就绪，无法打开终端');
    const sealed = this.vault.getSealedNodeSshKey(nodeId);
    if (!sealed) throw new Error('节点缺少 SSH 密钥，无法打开终端');
    const { id, token } = this.provisioner.withSshKey(sealed, nodeId, (key) =>
      this.terminals.open({ host: rec.public_ip, port: rec.ssh_port, user: rec.ssh_user, privateKey: key }, { nodeId, nodeName: rec.name }, clampSize(cols, rows))
    );
    return { session_id: id, token, node_name: rec.name };
  }

  /**
   * 终端等同于远程命令执行，必须额外防护：只接受本机回环连接、Host / Origin 必须是本机同源
   * (防 DNS 重绑定与跨站请求)，并且读写都要带会话令牌。
   */
  private assertTerminalRequestAllowed(req: http.IncomingMessage): void {
    const remote = req.socket.remoteAddress ?? '';
    if (!(remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) throw new Error('终端只允许本机访问');
    const host = String(req.headers.host ?? '');
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) throw new Error('终端只允许通过本机地址访问');
    const origin = String(req.headers.origin ?? '');
    if (origin) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        /* 非法 Origin */
      }
      if (originHost !== host) throw new Error('终端拒绝跨站请求');
    }
  }

  private resolveCredentialId(credentialId: string, provider: string): string {
    if (credentialId) return credentialId;
    return this.vault.listCredentials().find((c) => c.provider === provider)?.id ?? '';
  }

  createRequestHandler(): http.RequestListener {
    return async (req, res) => {
      try {
        const origin = req.headers.origin || '';
        if (origin.startsWith('http://127.0.0.1') || origin.startsWith('http://localhost') || origin.startsWith('file://')) {
          res.setHeader('Access-Control-Allow-Origin', origin);
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

        if (req.method === 'OPTIONS') {
          res.writeHead(204);
          res.end();
          return;
        }

        const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1:17788');
        const pathname = parsedUrl.pathname;

        if (req.method === 'GET' && !pathname.startsWith('/api/')) {
          this.serveDesktopAsset(pathname, res);
          return;
        }

        if (pathname === '/api/v1/status' && req.method === 'GET') {
          const nodes = this.vault.listNodes();
          const creds = this.vault.listCredentials();
          sendJSON(res, 200, {
            name: 'No-Ship Desktop Client (Pure TypeScript)',
            version: '0.4.1',
            runtime: `Node.js ${process.version} / TypeScript`,
            platform: this.tray.getPlatform(),
            chamber_status: 'SEALED_ZERO_PLAINTEXT',
            hardware_fingerprint: this.engine.getFingerprintId(),
            active_nodes: nodes.length,
            sealed_credentials: creds.length,
            supported_clouds: PROVIDERS,
            tray: this.tray.buildSnapshot(),
          });
          return;
        }

        if (pathname === '/api/v1/tray/action' && req.method === 'POST') {
          const body = await readJsonBody<{ action: string }>(req);
          if (body.action === 'toggle-window') {
            this.tray.setMinimizedToTray(!this.tray.isMinimizedToTray());
            sendJSON(res, 200, { tray: this.tray.buildSnapshot() });
            return;
          }
          if (body.action === 'scuttle-all') {
            const r = await this.scuttleAllNodes('任务栏托盘触发全局紧急销毁');
            sendJSON(res, 200, { ...r, tray: this.tray.buildSnapshot() });
            return;
          }
          const quick: Record<string, CloudProviderType> = {
            'quick-spot-aliyun': 'aliyun',
            'quick-spot-tencent': 'tencent',
            'quick-spot-volc': 'volcengine',
          };
          const targetProv = quick[body.action];
          if (targetProv) {
            const cred = this.vault.listCredentials().find((c) => c.provider === targetProv);
            if (!cred) {
              sendJSON(res, 400, { error: `请先录入${PROVIDER_LABEL[targetProv]}的 AccessKey，再从任务栏拉起节点` });
              return;
            }
            const created = await this.provisionSpotNodes({
              credential_id: cred.id,
              region: cred.default_region,
              instance_type: '',
              count: 1,
              protocol: 'vless-reality',
              ttl_seconds: 7200,
              max_budget_cny: 5.0,
              auto_replenish_on_reclaim: true,
              name_prefix: `Tray-${targetProv.toUpperCase()}`,
            });
            sendJSON(res, 201, { ...created, tray: this.tray.buildSnapshot() });
            return;
          }
          sendJSON(res, 400, { error: 'Unknown tray action' });
          return;
        }

        if (pathname === '/api/v1/credentials' && req.method === 'GET') {
          sendJSON(res, 200, { credentials: this.vault.listCredentials() });
          return;
        }

        if (pathname === '/api/v1/credentials' && req.method === 'POST') {
          const body = await readJsonBody<{
            provider: CloudProviderType;
            alias: string;
            default_region: string;
            access_key: string;
            secret_key: string;
          }>(req);
          sendJSON(res, 201, await this.addCredential(body));
          return;
        }

        const balanceMatch = /^\/api\/v1\/credentials\/([^/]+)\/balance$/.exec(pathname);
        if (balanceMatch && req.method === 'POST') {
          sendJSON(res, 200, await this.refreshCredentialBalance(decodeURIComponent(balanceMatch[1])));
          return;
        }

        if (pathname.startsWith('/api/v1/credentials/') && req.method === 'DELETE') {
          const id = decodeURIComponent(pathname.slice('/api/v1/credentials/'.length));
          this.deleteCredential(id);
          sendJSON(res, 200, { shredded: true, id });
          return;
        }

        if (pathname === '/api/v1/cloud/regions' && req.method === 'GET') {
          const provider = (parsedUrl.searchParams.get('provider') || '') as CloudProviderType | '';
          const credentialId = this.resolveCredentialId(parsedUrl.searchParams.get('credential_id') || '', provider);
          const refresh = parsedUrl.searchParams.get('refresh') === '1';
          if (credentialId) {
            sendJSON(res, 200, await this.listRegionsWithCredential(credentialId, refresh));
            return;
          }
          if (!provider || !PROVIDERS.includes(provider)) {
            sendJSON(res, 400, { error: 'provider 必须为 aliyun | tencent | volcengine' });
            return;
          }
          sendJSON(res, 200, await this.cloud.listRegions(provider));
          return;
        }

        if (pathname === '/api/v1/cloud/instance-types' && req.method === 'GET') {
          const provider = (parsedUrl.searchParams.get('provider') || '') as CloudProviderType;
          const credentialId = this.resolveCredentialId(parsedUrl.searchParams.get('credential_id') || '', provider);
          const custom = (parsedUrl.searchParams.get('custom') || '').trim();
          validateInstanceType(custom);
          const region = parsedUrl.searchParams.get('region') || '';
          if (!credentialId) {
            if (!PROVIDERS.includes(provider)) {
              sendJSON(res, 400, { error: 'provider 必须为 aliyun | tencent | volcengine' });
              return;
            }
            const empty: InstanceTypeList = {
              provider,
              region: region || DEFAULT_REGION[provider],
              types: [],
              error: `请先录入${PROVIDER_LABEL[provider]}的 AccessKey，机型与竞价价格需用真实账号实时查询`,
            };
            sendJSON(res, 200, empty);
            return;
          }
          sendJSON(
            res,
            200,
            await this.listInstanceTypes(credentialId, region, { refresh: parsedUrl.searchParams.get('refresh') === '1', custom })
          );
          return;
        }

        if (pathname === '/api/v1/nodes' && req.method === 'GET') {
          sendJSON(res, 200, { nodes: this.vault.listNodes() });
          return;
        }

        if (pathname === '/api/v1/nodes/spot' && req.method === 'POST') {
          const body = await readJsonBody<CreateSpotNodesPayload>(req);
          const created = await this.provisionSpotNodes(body);
          sendJSON(res, 201, { created_count: created.nodes.length, nodes: created.nodes, errors: created.errors });
          return;
        }

        if (pathname === '/api/v1/nodes/static' && req.method === 'POST') {
          const body = await readJsonBody<OnboardStaticNodePayload>(req);
          sendJSON(res, 201, await this.onboardStaticNode(body));
          return;
        }

        if (pathname === '/api/v1/nodes/scuttle-all' && req.method === 'POST') {
          const r = await this.scuttleAllNodes();
          sendJSON(res, r.failed.length ? 207 : 200, r);
          return;
        }

        if (pathname.startsWith('/api/v1/nodes/') && req.method === 'POST') {
          const parts = pathname.slice('/api/v1/nodes/'.length).split('/');
          const nodeId = decodeURIComponent(parts[0]);
          const action = parts[1] || 'scuttle';
          if (action === 'extend') {
            const body = await readJsonBody<{ add_seconds?: number }>(req);
            sendJSON(res, 200, await this.extendNode(nodeId, Number(body.add_seconds)));
            return;
          }
          if (action !== 'scuttle') {
            sendJSON(res, 404, { error: 'Not Found' });
            return;
          }
          const force = parsedUrl.searchParams.get('force') === '1';
          const audit = await this.scuttleSingleNode(nodeId, force ? '用户强制从本地移除节点' : '用户手动销毁节点', { force });
          sendJSON(res, 200, { scuttled: true, node_id: nodeId, key_shredded: true, cloud_cascaded: audit.cloud_cascaded, cloud_error: audit.cloud_error });
          return;
        }

        if (pathname.startsWith('/api/v1/terminal/')) {
          this.assertTerminalRequestAllowed(req);
          const token = String(req.headers['x-terminal-token'] ?? '');
          if (pathname === '/api/v1/terminal/sessions' && req.method === 'POST') {
            const body = await readJsonBody<{ node_id?: string; cols?: number; rows?: number }>(req);
            sendJSON(res, 201, this.openTerminal(String(body.node_id ?? ''), body.cols, body.rows));
            return;
          }
          const m = /^\/api\/v1\/terminal\/sessions\/([0-9a-f]{16})\/(stream|input)$/.exec(pathname);
          if (m && m[2] === 'stream' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
            const unsubscribe = this.terminals.subscribe(m[1], token, (ev) => {
              if (ev.type === 'data') res.write(`data: ${ev.data.toString('base64')}\n\n`);
              else {
                res.write(`event: exit\ndata: ${ev.code}\n\n`);
                res.end();
              }
            });
            res.on('close', unsubscribe);
            return;
          }
          if (m && m[2] === 'input' && req.method === 'POST') {
            const body = await readJsonBody<{ data?: string }>(req);
            this.terminals.input(m[1], token, Buffer.from(String(body.data ?? ''), 'utf8'));
            sendJSON(res, 200, { ok: true });
            return;
          }
          const d = /^\/api\/v1\/terminal\/sessions\/([0-9a-f]{16})$/.exec(pathname);
          if (d && req.method === 'DELETE') {
            this.terminals.close(d[1], token);
            sendJSON(res, 200, { closed: true });
            return;
          }
          sendJSON(res, 404, { error: 'Not Found' });
          return;
        }

        if (pathname === '/api/v1/metrics' && req.method === 'GET') {
          sendJSON(res, 200, this.metrics.snapshot());
          return;
        }

        if (pathname === '/api/v1/metrics/refresh' && req.method === 'POST') {
          await this.metrics.sampleAll();
          sendJSON(res, 200, this.metrics.snapshot());
          return;
        }

        if (pathname === '/api/v1/clash/bundle' && req.method === 'GET') {
          sendJSON(res, 200, this.clash.buildClashBundle());
          return;
        }

        if (pathname === '/api/v1/clash/remote-sub/sync' && req.method === 'POST') {
          await this.remoteSub.reconcile({ force: true });
          sendJSON(res, 200, this.clash.buildClashBundle());
          return;
        }

        if (pathname === '/api/v1/clash/remote-sub/rotate' && req.method === 'POST') {
          await this.remoteSub.rotateToken();
          sendJSON(res, 200, this.clash.buildClashBundle());
          return;
        }

        if (pathname === '/api/v1/clash/mobile-token' && req.method === 'POST') {
          sendJSON(res, 201, await this.clash.issueOneTimeMobileToken());
          return;
        }

        if (pathname === '/api/v1/sub/clash' && req.method === 'GET') {
          const token = parsedUrl.searchParams.get('token') || '';
          if (!this.clash.validateSubscriptionToken(token)) {
            sendJSON(res, 401, { error: 'invalid subscription token' });
            return;
          }
          const { yamlText } = this.clash.renderMihomoYAML();
          res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8', 'Profile-Update-Interval': '1' });
          res.end(yamlText);
          return;
        }

        if (pathname === '/api/v1/sub/mobile' && req.method === 'GET') {
          const token = parsedUrl.searchParams.get('token') || '';
          try {
            const yamlText = this.clash.consumeOneTimeMobileToken(token);
            res.writeHead(200, { 'Content-Type': 'text/yaml; charset=utf-8' });
            res.end(yamlText);
          } catch (err) {
            sendJSON(res, 410, { error: (err as Error).message });
          }
          return;
        }

        if (pathname === '/api/v1/billing/summary' && req.method === 'GET') {
          sendJSON(res, 200, this.billing.buildSummary());
          return;
        }

        if (pathname === '/api/v1/billing/audits' && req.method === 'GET') {
          const q = parsedUrl.searchParams.get('q') || '';
          const rawOffset = Math.floor(Number(parsedUrl.searchParams.get('offset')));
          const rawLimit = Math.floor(Number(parsedUrl.searchParams.get('limit')));
          const offset = rawOffset >= 0 ? rawOffset : 0;
          const limit = rawLimit >= 1 ? Math.min(100, rawLimit) : 20;
          sendJSON(res, 200, this.vault.queryScuttleAudits(q.slice(0, 100), offset, limit));
          return;
        }

        sendJSON(res, 404, { error: 'Not Found' });
      } catch (err) {
        sendJSON(res, 400, { error: (err as Error).message });
      }
    };
  }

  private serveDesktopAsset(pathname: string, res: http.ServerResponse): void {
    const relFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const resolved = path.resolve(this.rendererDir, relFile);
    if (!resolved.startsWith(path.resolve(this.rendererDir)) || !fs.existsSync(resolved)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved);
    const mime =
      ext === '.html'
        ? 'text/html; charset=utf-8'
        : ext === '.css'
          ? 'text/css; charset=utf-8'
          : ext === '.js'
            ? 'application/javascript; charset=utf-8'
            : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    res.end(fs.readFileSync(resolved));
  }
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {} as T;
  return JSON.parse(raw) as T;
}

function sendJSON(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}
