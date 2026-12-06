import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CloudProviderType,
  CredentialView,
  EncryptedEnvelope,
  NodeMode,
  NodePublicView,
  NodeStatus,
  ProtocolStandard,
  RemoteSubStatus,
  ScuttleAuditEvent,
  ScuttleAuditPage,
} from '../../shared/models.js';
import {
  ChamberEngine,
  generateUUIDv4,
  maskSecret,
  shredEnvelope,
  zeroBuffer,
} from '../crypto/chamber.js';

export interface CredentialRecord {
  id: string;
  provider: CloudProviderType;
  alias: string;
  default_region: string;
  masked_access_key: string;
  sealed_access_key: EncryptedEnvelope;
  sealed_secret_key: EncryptedEnvelope;
  verified: boolean;
  account_balance: number | null;
  currency: string;
  balance_updated_at?: string;
  balance_error?: string;
  created_at: string;
  updated_at: string;
}

export interface ProtocolSecretPayload {
  uuid: string;
  reality_private_key?: string;
  reality_public_key?: string;
  reality_short_id?: string;
  sni?: string;
  hy2_password?: string;
  /** Hysteria2 分享链接用的 AB:CD:.. 格式指纹 */
  hy2_cert_sha256?: string;
  /** 自签证书 DER 的 SHA-256 (hex)，Hysteria2 / TUIC 客户端固定校验 */
  cert_sha256?: string;
  tuic_password?: string;
  ss2022_password?: string;
}

export interface NodeRecord {
  id: string;
  name: string;
  mode: NodeMode;
  credential_id?: string;
  provider: CloudProviderType;
  region: string;
  zone: string;
  instance_type: string;
  cloud_instance_id: string;
  vpc_id: string;
  security_group_id: string;
  key_pair_name: string;
  protocol: ProtocolStandard;
  remote_port: number;
  ssh_port: number;
  ssh_user: string;
  /** 公网 IP 明文保存 (按产品决策无需加密)；整库文件仍有外层加密 */
  public_ip: string;
  ssh_public_key: string;
  ssh_key_fingerprint: string;
  password_auth_disabled: boolean;
  key_rotated: boolean;
  status: NodeStatus;
  status_detail?: string;
  reclaim_status?: 'healthy' | 'reclaim_warning' | 'reclaimed';
  reclaim_notice?: string;
  auto_replenish_on_reclaim?: boolean;
  install_monitor_agent?: boolean;
  monitor_agent_note?: string;
  spot_hourly_price_cny: number | null;
  traffic_price_per_gb_cny: number | null;
  latency_ms: number | null;
  latency_checked_at?: string;
  /** 云安全组中为本节点放行的端口，销毁时撤销 */
  open_ports?: Array<{ port: number; protocol: 'tcp' | 'udp' }>;
  /** 驱动私有的云资源 ID (EIP 分配 ID 等)，销毁时级联释放 */
  cloud_extra?: Record<string, string>;
  /** 最近一次云端状态同步时间 */
  cloud_synced_at?: string;
  /** 节点自托管 HTTPS 订阅 (Let's Encrypt IP 证书) 的部署状态 */
  sub_status?: RemoteSubStatus;
  sub_detail?: string;
  /** 订阅服务脚本已安装、安全组已放行 80 / 订阅端口 */
  sub_installed?: boolean;
  /** 证书签发时对应的公网 IP (IP 变化则重新签发) */
  sub_cert_ip?: string;
  sub_cert_issued_at?: string;
  sub_cert_expires_at?: string;
  /** 最近一次推送到节点的订阅内容哈希 (节点集合变化时重新推送) */
  sub_yaml_hash?: string;
  sub_synced_at?: string;
  /** 失败后的下次重试时间 (避免触发 Let's Encrypt 验证失败限流) */
  sub_retry_at?: string;
  ttl_seconds: number;
  max_budget_cny: number;
  created_at: string;
  expires_at?: string;
  sealed_ssh_private_key: EncryptedEnvelope;
  sealed_protocol_secret: EncryptedEnvelope;
}

/** 全局设置：ACME 账户私钥与远程订阅令牌加密保存 */
interface PersistedSettings {
  acme_directory?: string;
  acme_account_url?: string;
  sealed_acme_account_key?: EncryptedEnvelope;
  sealed_remote_sub_token?: EncryptedEnvelope;
  remote_sub_port?: number;
  /** 本机订阅地址 (Clash Verge 导入的 127.0.0.1 地址) 的令牌：跨重启保持不变，否则重启后 Clash 更新订阅会 401 */
  sealed_local_sub_token?: EncryptedEnvelope;
}

interface PersistedState {
  credentials: Record<string, CredentialRecord>;
  nodes: Record<string, NodeRecord>;
  audits: ScuttleAuditEvent[];
  settings: PersistedSettings;
}

/**
 * ChamberVault (No-Chamber 零明文加密持久化金库)
 * AK/SK、SSH 私钥与协议密钥经字段级 + 整包双层信封加密；节点公网 IP 明文字段保存 (仍在整包加密内)。
 * 删除/销毁时执行 3 遍文件覆写擦除。
 */
export class ChamberVault {
  private readonly engine: ChamberEngine;
  private readonly vaultPath: string;
  private state: PersistedState;

  constructor(dataDir: string, engine: ChamberEngine) {
    this.engine = engine;
    const cleanDir = path.resolve(dataDir);
    this.vaultPath = path.join(cleanDir, 'no-chamber.vault.enc');
    this.state = {
      credentials: {},
      nodes: {},
      audits: [],
      settings: {},
    };
    this.load();
  }

  saveCredential(
    provider: CloudProviderType,
    alias: string,
    defaultRegion: string,
    accessKey: string,
    secretKey: string,
    balance: number | null,
    currency: string,
    balanceError?: string
  ): CredentialView {
    const id = generateUUIDv4();
    const akBuf = Buffer.from(accessKey, 'utf8');
    const skBuf = Buffer.from(secretKey, 'utf8');

    try {
      const sealedAk = this.engine.seal(akBuf, `cred-ak:${id}`);
      const sealedSk = this.engine.seal(skBuf, `cred-sk:${id}`);
      const now = new Date().toISOString();

      const rec: CredentialRecord = {
        id,
        provider,
        alias,
        default_region: defaultRegion,
        masked_access_key: maskSecret(accessKey),
        sealed_access_key: sealedAk,
        sealed_secret_key: sealedSk,
        verified: true,
        account_balance: balance,
        currency,
        balance_updated_at: now,
        balance_error: balanceError,
        created_at: now,
        updated_at: now,
      };

      this.state.credentials[id] = rec;
      this.persist();
      return this.toCredentialView(rec);
    } finally {
      zeroBuffer(akBuf);
      zeroBuffer(skBuf);
    }
  }

  listCredentials(): CredentialView[] {
    return Object.values(this.state.credentials)
      .map((c) => this.toCredentialView(c))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async withDecryptedCredential<T>(
    credId: string,
    fn: (provider: CloudProviderType, defaultRegion: string, ak: string, sk: string) => Promise<T> | T
  ): Promise<T> {
    const rec = this.state.credentials[credId];
    if (!rec) {
      throw new Error(`Credential ${credId} not found in No-Chamber`);
    }

    const akBuf = this.engine.open(rec.sealed_access_key, `cred-ak:${credId}`);
    const skBuf = this.engine.open(rec.sealed_secret_key, `cred-sk:${credId}`);
    try {
      return await fn(
        rec.provider,
        rec.default_region,
        akBuf.toString('utf8'),
        skBuf.toString('utf8')
      );
    } finally {
      zeroBuffer(akBuf);
      zeroBuffer(skBuf);
    }
  }

  hasCredential(credId: string): boolean {
    return Boolean(this.state.credentials[credId]);
  }

  updateCredentialBalance(credId: string, balance: number | null, currency: string, error?: string, verified?: boolean): void {
    const rec = this.state.credentials[credId];
    if (!rec) return;
    if (verified !== undefined) rec.verified = verified;
    rec.account_balance = balance;
    rec.currency = currency || rec.currency;
    rec.balance_error = error;
    rec.balance_updated_at = new Date().toISOString();
    rec.updated_at = rec.balance_updated_at;
    this.persist();
  }

  shredCredential(credId: string): void {
    const rec = this.state.credentials[credId];
    if (!rec) {
      throw new Error('Credential not found');
    }
    shredEnvelope(rec.sealed_access_key);
    shredEnvelope(rec.sealed_secret_key);
    delete this.state.credentials[credId];
    this.persistWithThreePassOverwrite();
  }

  storeNode(node: NodeRecord): void {
    this.state.nodes[node.id] = node;
    this.persist();
  }

  listNodes(): NodePublicView[] {
    return Object.values(this.state.nodes)
      .map((n) => calculateNodePublicView(n))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  getNodeRecord(nodeId: string): NodeRecord | undefined {
    const rec = this.state.nodes[nodeId];
    return rec ? { ...rec } : undefined;
  }

  listRawNodeRecords(): NodeRecord[] {
    return Object.values(this.state.nodes)
      .map((n) => ({ ...n }))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  /** 更新节点的非密钥字段 (云端状态、IP、延迟实测等) */
  patchNode(
    nodeId: string,
    patch: Partial<Omit<NodeRecord, 'id' | 'sealed_ssh_private_key' | 'sealed_protocol_secret'>>
  ): void {
    const n = this.state.nodes[nodeId];
    if (!n) return;
    Object.assign(n, patch);
    this.persist();
  }

  markNodeReclaimStatus(
    nodeId: string,
    reclaimStatus: 'healthy' | 'reclaim_warning' | 'reclaimed',
    notice?: string
  ): void {
    const n = this.state.nodes[nodeId];
    if (!n) return;
    n.reclaim_status = reclaimStatus;
    n.reclaim_notice = notice;
    this.persist();
  }

  getSealedNodeSshKey(nodeId: string): EncryptedEnvelope | undefined {
    return this.state.nodes[nodeId]?.sealed_ssh_private_key;
  }

  withDecryptedNodeEndpoint<T>(
    nodeId: string,
    fn: (publicIp: string, sshPrivPem: Buffer, protoSecret: ProtocolSecretPayload) => T
  ): T {
    const n = this.state.nodes[nodeId];
    if (!n) {
      throw new Error(`Node ${nodeId} not found`);
    }

    const sshBuf = this.engine.open(n.sealed_ssh_private_key, `node-ssh-key:${nodeId}`);
    const protoBuf = this.engine.open(n.sealed_protocol_secret, `node-proto:${nodeId}`);

    try {
      const secret = JSON.parse(protoBuf.toString('utf8')) as ProtocolSecretPayload;
      return fn(n.public_ip, sshBuf, secret);
    } finally {
      zeroBuffer(sshBuf);
      zeroBuffer(protoBuf);
    }
  }

  shredAndRemoveNode(
    nodeId: string,
    reason: string,
    cloudCascaded: boolean,
    reclaimMeta?: {
      cloudError?: string;
      reclaimedByProvider?: boolean;
      replacementNodeId?: string;
      replacementNodeName?: string;
    }
  ): ScuttleAuditEvent {
    const n = this.state.nodes[nodeId];
    if (!n) {
      throw new Error(`Node ${nodeId} not found`);
    }

    const pubView = calculateNodePublicView(n);

    shredEnvelope(n.sealed_ssh_private_key);
    shredEnvelope(n.sealed_protocol_secret);

    const audit: ScuttleAuditEvent = {
      event_id: generateUUIDv4(),
      node_id: n.id,
      node_name: n.name,
      mode: n.mode,
      provider: n.provider,
      cloud_instance_id: n.cloud_instance_id,
      public_ip: n.public_ip,
      reason,
      key_shredded: true,
      cloud_cascaded: cloudCascaded,
      cloud_error: reclaimMeta?.cloudError,
      reclaimed_by_provider: reclaimMeta?.reclaimedByProvider ?? false,
      replacement_node_id: reclaimMeta?.replacementNodeId,
      replacement_node_name: reclaimMeta?.replacementNodeName,
      final_cost_cny: pubView.accrued_cost_cny,
      scuttled_at: new Date().toISOString(),
    };

    delete this.state.nodes[nodeId];
    this.state.audits.unshift(audit);
    if (this.state.audits.length > 100) {
      this.state.audits.length = 100;
    }

    this.persistWithThreePassOverwrite();
    return audit;
  }

  /**
   * 节点自托管订阅的全局参数：令牌 (加密保存，随机 32 字节) 与 HTTPS 端口 (首次随机选取，所有节点共用)。
   * 令牌即订阅凭据：只在订阅地址里出现，换令牌后旧地址立即失效。
   */
  getRemoteSubConfig(): { token: string; port: number } {
    const st = this.state.settings;
    let changed = false;
    if (!st.sealed_remote_sub_token) {
      const tok = Buffer.from(crypto.randomBytes(32).toString('base64url'), 'utf8');
      st.sealed_remote_sub_token = this.engine.seal(tok, 'remote-sub-token');
      zeroBuffer(tok);
      changed = true;
    }
    if (!st.remote_sub_port) {
      st.remote_sub_port = crypto.randomInt(20000, 32000);
      changed = true;
    }
    if (changed) this.persist();
    const buf = this.engine.open(st.sealed_remote_sub_token, 'remote-sub-token');
    try {
      return { token: buf.toString('utf8'), port: st.remote_sub_port };
    } finally {
      zeroBuffer(buf);
    }
  }

  /** 本机订阅令牌：首次生成后加密保存，App 重启 / 节点增删都不变 */
  getLocalSubToken(): string {
    const st = this.state.settings;
    if (!st.sealed_local_sub_token) {
      const tok = Buffer.from(crypto.randomBytes(16).toString('hex'), 'utf8');
      st.sealed_local_sub_token = this.engine.seal(tok, 'local-sub-token');
      zeroBuffer(tok);
      this.persist();
    }
    const buf = this.engine.open(st.sealed_local_sub_token, 'local-sub-token');
    try {
      return buf.toString('utf8');
    } finally {
      zeroBuffer(buf);
    }
  }

  rotateRemoteSubToken(): void {
    if (this.state.settings.sealed_remote_sub_token) shredEnvelope(this.state.settings.sealed_remote_sub_token);
    delete this.state.settings.sealed_remote_sub_token;
    this.getRemoteSubConfig();
  }

  /** ACME 账户 (按目录地址区分正式 / 测试环境)；首次调用生成账户私钥并加密保存 */
  getAcmeAccount(directory: string, generateKeyPem: () => string): { keyPem: string; accountUrl: string } {
    const st = this.state.settings;
    if (!st.sealed_acme_account_key || st.acme_directory !== directory) {
      if (st.sealed_acme_account_key) shredEnvelope(st.sealed_acme_account_key);
      const pem = Buffer.from(generateKeyPem(), 'utf8');
      st.sealed_acme_account_key = this.engine.seal(pem, 'acme-account-key');
      zeroBuffer(pem);
      st.acme_directory = directory;
      st.acme_account_url = '';
      this.persist();
    }
    const buf = this.engine.open(st.sealed_acme_account_key, 'acme-account-key');
    try {
      return { keyPem: buf.toString('utf8'), accountUrl: st.acme_account_url || '' };
    } finally {
      zeroBuffer(buf);
    }
  }

  saveAcmeAccountUrl(directory: string, accountUrl: string): void {
    if (this.state.settings.acme_directory !== directory || this.state.settings.acme_account_url === accountUrl) return;
    this.state.settings.acme_account_url = accountUrl;
    this.persist();
  }

  listScuttleAudits(): ScuttleAuditEvent[] {
    return [...this.state.audits];
  }

  /** 分页 + 搜索（不区分大小写的子串匹配：节点名、原因、云厂商、节点 ID、替补节点名、时间、状态关键词） */
  queryScuttleAudits(query: string, offset: number, limit: number): ScuttleAuditPage {
    const needle = query.trim().toLowerCase();
    const all = this.state.audits;
    const matched = needle
      ? all.filter((a) =>
          [
            a.node_name,
            a.reason,
            a.provider,
            a.node_id,
            a.replacement_node_name ?? '',
            a.scuttled_at,
            a.reclaimed_by_provider ? '厂商回收 reclaimed' : '',
            a.cloud_error ?? '',
          ]
            .join('\n')
            .toLowerCase()
            .includes(needle)
        )
      : all;
    return { total: matched.length, items: matched.slice(offset, offset + limit) };
  }

  private toCredentialView(rec: CredentialRecord): CredentialView {
    return {
      id: rec.id,
      provider: rec.provider,
      alias: rec.alias,
      default_region: rec.default_region,
      masked_access_key: rec.masked_access_key,
      verified: rec.verified,
      account_balance: rec.account_balance,
      currency: rec.currency,
      balance_updated_at: rec.balance_updated_at,
      balance_error: rec.balance_error,
      created_at: rec.created_at,
      updated_at: rec.updated_at,
    };
  }

  private load(): void {
    if (!fs.existsSync(this.vaultPath)) {
      return;
    }
    const raw = fs.readFileSync(this.vaultPath, 'utf8');
    const outerEnv = JSON.parse(raw) as EncryptedEnvelope;
    const plainBuf = this.engine.open(outerEnv, 'no-chamber-master-vault-v2');
    try {
      const parsed = JSON.parse(plainBuf.toString('utf8')) as Partial<PersistedState>;
      this.state = {
        credentials: parsed.credentials || {},
        nodes: parsed.nodes || {},
        audits: parsed.audits || [],
        settings: parsed.settings || {},
      };
    } finally {
      zeroBuffer(plainBuf);
    }
    const migrated = this.migrateLegacyNodes();
    const purged = this.purgeSimulatedData();
    if (migrated || purged) this.persist();
  }

  /** v2.0 早期版本：IP 字段级加密 + 本地中继端口 -> 解密为明文 public_ip，移除中继字段 */
  private migrateLegacyNodes(): boolean {
    let changed = false;
    for (const n of Object.values(this.state.nodes) as Array<NodeRecord & Record<string, unknown>>) {
      if (!n.public_ip && n.sealed_real_ip) {
        try {
          const ipBuf = this.engine.open(n.sealed_real_ip as EncryptedEnvelope, `node-ip:${n.id}`);
          n.public_ip = ipBuf.toString('utf8');
          zeroBuffer(ipBuf);
        } catch {
          n.public_ip = String(n.masked_ip ?? '');
        }
      }
      for (const legacy of ['sealed_real_ip', 'masked_ip', 'local_relay_port']) {
        if (legacy in n) {
          delete n[legacy];
          changed = true;
        }
      }
    }
    for (const a of this.state.audits as Array<ScuttleAuditEvent & { masked_ip?: string }>) {
      if (!a.public_ip && a.masked_ip) {
        a.public_ip = a.masked_ip;
        delete a.masked_ip;
        changed = true;
      }
    }
    return changed;
  }

  /**
   * 早期版本的余额 (由 AK 哈希推算) 与节点 (随机生成的实例 ID / IP) 均为本地模拟数据：
   * 余额置空待真实查询；模拟节点在云端并不存在，直接擦除其密钥并移除。
   */
  private purgeSimulatedData(): boolean {
    let changed = false;
    for (const c of Object.values(this.state.credentials)) {
      if (!c.balance_updated_at) {
        c.account_balance = null;
        c.verified = false;
        c.balance_error = '待查询';
        changed = true;
      }
    }
    // 早期常态节点纳管未真正 SSH 部署 (实例 ID 为 static-xxxxxxxx)，记录无效
    const fakeId = /^(i-(ali|tx|volc)-[0-9a-f]{10}|static-[0-9a-f]{8})$/;
    for (const n of Object.values(this.state.nodes)) {
      if (fakeId.test(n.cloud_instance_id)) {
        shredEnvelope(n.sealed_ssh_private_key);
        shredEnvelope(n.sealed_protocol_secret);
        delete this.state.nodes[n.id];
        changed = true;
      }
    }
    const before = this.state.audits.length;
    this.state.audits = this.state.audits.filter((a) => !fakeId.test(a.cloud_instance_id ?? ''));
    if (this.state.audits.length !== before) changed = true;
    return changed;
  }

  private persist(): void {
    const plainBuf = Buffer.from(JSON.stringify(this.state), 'utf8');
    try {
      const outerEnv = this.engine.seal(plainBuf, 'no-chamber-master-vault-v2');
      const tmpPath = `${this.vaultPath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(outerEnv), { mode: 0o600 });
      fs.renameSync(tmpPath, this.vaultPath);
    } finally {
      zeroBuffer(plainBuf);
    }
  }

  private persistWithThreePassOverwrite(): void {
    if (fs.existsSync(this.vaultPath)) {
      const stat = fs.statSync(this.vaultPath);
      if (stat.size > 0) {
        const fd = fs.openSync(this.vaultPath, 'r+');
        try {
          const buf = Buffer.alloc(stat.size);
          buf.fill(0xff);
          fs.writeSync(fd, buf, 0, buf.length, 0);
          fs.fsyncSync(fd);

          buf.fill(0x00);
          fs.writeSync(fd, buf, 0, buf.length, 0);
          fs.fsyncSync(fd);

          crypto.randomFillSync(buf);
          fs.writeSync(fd, buf, 0, buf.length, 0);
          fs.fsyncSync(fd);
          zeroBuffer(buf);
        } finally {
          fs.closeSync(fd);
        }
      }
    }
    this.persist();
  }
}

export function calculateNodePublicView(n: NodeRecord): NodePublicView {
  const createdMs = new Date(n.created_at).getTime();
  const hours = Math.max(0, (Date.now() - createdMs) / 3_600_000);
  const price = typeof n.spot_hourly_price_cny === 'number' ? n.spot_hourly_price_cny : null;
  const accrued = price === null ? null : hours * price;

  let remainingTtl = 0;
  if (n.expires_at) {
    const rem = Math.floor((new Date(n.expires_at).getTime() - Date.now()) / 1000);
    if (rem > 0) remainingTtl = rem;
  }

  return {
    id: n.id,
    name: n.name,
    mode: n.mode,
    provider: n.provider,
    region: n.region,
    zone: n.zone,
    instance_type: n.instance_type,
    cloud_instance_id: n.cloud_instance_id,
    protocol: n.protocol,
    remote_port: n.remote_port,
    public_ip: n.public_ip,
    endpoint: n.public_ip ? formatEndpoint(n.public_ip, n.remote_port) : '',
    ssh_key_fingerprint: n.ssh_key_fingerprint,
    password_auth_disabled: n.password_auth_disabled,
    key_rotated: n.key_rotated,
    status: n.status,
    status_detail: n.status_detail,
    reclaim_status: n.reclaim_status ?? 'healthy',
    reclaim_notice: n.reclaim_notice,
    auto_replenish_on_reclaim: n.auto_replenish_on_reclaim ?? true,
    install_monitor_agent: n.install_monitor_agent ?? false,
    monitor_agent_note: n.monitor_agent_note,
    spot_hourly_price_cny: price,
    traffic_price_per_gb_cny: typeof n.traffic_price_per_gb_cny === 'number' ? n.traffic_price_per_gb_cny : null,
    accrued_cost_cny: accrued,
    traffic_up_bytes: null,
    traffic_down_bytes: null,
    latency_ms: typeof n.latency_ms === 'number' ? n.latency_ms : null,
    latency_checked_at: n.latency_checked_at,
    ttl_seconds: n.ttl_seconds,
    remaining_ttl_seconds: remainingTtl,
    max_budget_cny: n.max_budget_cny,
    created_at: n.created_at,
  };
}

export function formatEndpoint(ip: string, port: number): string {
  return ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
}
