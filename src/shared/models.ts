export type CloudProviderType = 'aliyun' | 'tencent' | 'volcengine';

export type NodeMode = 'spot' | 'static';

export type NodeStatus = 'provisioning' | 'booting' | 'running' | 'failed';

export type ProtocolStandard = 'vless-reality' | 'hysteria2' | 'tuic-v5' | 'ss-2022';

export type DesktopPlatform = 'darwin' | 'win32' | 'linux';

export interface EncryptedEnvelope {
  v: number;
  kn: string;
  dek: string;
  dn: string;
  ct: string;
  shredded?: boolean;
}

export interface TrayQuickItem {
  id: string;
  label: string;
  sublabel?: string;
  action: 'quick-spot-aliyun' | 'quick-spot-tencent' | 'quick-spot-volc' | 'open-clash' | 'copy-sub' | 'scuttle-all' | 'toggle-window';
  danger?: boolean;
}

export interface TrayStatusSnapshot {
  platform: DesktopPlatform;
  platform_tray_name: string;
  tooltip: string;
  badge_text: string;
  active_nodes: number;
  hourly_burn_cny: number;
  chamber_locked: boolean;
  hardware_fingerprint: string;
  minimized_to_tray: boolean;
  quick_menu: TrayQuickItem[];
}

export interface DaemonStatus {
  name: string;
  version: string;
  runtime: string;
  platform: DesktopPlatform;
  chamber_status: string;
  hardware_fingerprint: string;
  active_nodes: number;
  sealed_credentials: number;
  supported_clouds: CloudProviderType[];
  tray: TrayStatusSnapshot;
}

export interface CredentialView {
  id: string;
  provider: CloudProviderType;
  alias: string;
  default_region: string;
  masked_access_key: string;
  /** 录入时已通过真实云 API 校验 (鉴权失败的凭证不会入库) */
  verified: boolean;
  /** 云厂商账单 API 返回的可用余额；无查询权限或查询失败时为 null */
  account_balance: number | null;
  currency: string;
  balance_updated_at?: string;
  /** 余额查询失败原因 (如子账号无 BSS / Billing 权限) */
  balance_error?: string;
  created_at: string;
  updated_at: string;
}

/** 竞价机型报价：全部来自云厂商实时 API；取不到的字段为 null，界面显示「—」 */
export interface SpotQuote {
  provider: CloudProviderType;
  region: string;
  /** 价格最低且有库存的可用区 */
  zone: string;
  instance_type: string;
  /** 0 = 云厂商未返回规格 */
  cpu: number;
  memory_gb: number;
  spot_hourly_price_cny: number | null;
  on_demand_price_cny: number | null;
  /** 竞价相对按量的折扣 (%)，两者都有时才计算 */
  discount_percent: number | null;
  traffic_price_per_gb_cny: number | null;
  /** available = 有库存；sold_out = 售罄；unknown = 厂商未返回库存 */
  stock_status: 'available' | 'sold_out' | 'unknown';
  /** 价格查询失败原因 */
  price_error?: string;
}

export type RegionListSource = 'live' | 'cache' | 'builtin';

export interface CloudRegion {
  provider: CloudProviderType;
  region: string;
  region_name: string;
  status: string;
}

export interface RegionListResult {
  provider: CloudProviderType;
  source: RegionListSource;
  fetched_at: string;
  credential_id?: string;
  /** 实时拉取失败时的错误摘要 (已自动回退到内置地域表) */
  error?: string;
  regions: CloudRegion[];
}

export interface NodePublicView {
  id: string;
  name: string;
  mode: NodeMode;
  provider: CloudProviderType;
  region: string;
  zone: string;
  instance_type: string;
  cloud_instance_id: string;
  protocol: ProtocolStandard;
  remote_port: number;
  /** 云主机公网 IP (明文存储与展示；SSH 私钥 / 协议密钥 / AK·SK 仍加密)。创建中尚未分配时为空串 */
  public_ip: string;
  /** 客户端直连地址 public_ip:remote_port (桌面端与手机端均直连，本机不做转发) */
  endpoint: string;
  ssh_key_fingerprint: string;
  password_auth_disabled: boolean;
  key_rotated: boolean;
  /** provisioning = 云端创建中；booting = 已分配 IP，正在安装 sing-box；running = 服务端口可用；failed = 部署失败 */
  status: NodeStatus;
  /** 状态说明 (失败原因、云端实例状态等) */
  status_detail?: string;
  reclaim_status: 'healthy' | 'reclaim_warning' | 'reclaimed';
  reclaim_notice?: string;
  auto_replenish_on_reclaim: boolean;
  /** 下单时云厂商实时竞价单价；查询不到为 null */
  spot_hourly_price_cny: number | null;
  traffic_price_per_gb_cny: number | null;
  /** 估算费用 = 运行时长 × 实时单价 (不含流量)；单价未知为 null。以云厂商账单为准 */
  accrued_cost_cny: number | null;
  /** 节点流量：暂无真实数据来源，为 null */
  traffic_up_bytes: number | null;
  traffic_down_bytes: number | null;
  /** 本机到节点的 TCP 建连耗时实测；不可达为 null */
  latency_ms: number | null;
  latency_checked_at?: string;
  ttl_seconds: number;
  remaining_ttl_seconds: number;
  max_budget_cny: number;
  created_at: string;
}

export interface NodeShareLink {
  node_id: string;
  name: string;
  protocol: ProtocolStandard;
  endpoint: string;
  /** 标准分享链接 vless:// hysteria2:// tuic:// ss://，手机端扫码直连云主机 */
  uri: string;
}

/** pending = 等待部署；deploying = SSH 安装订阅服务；issuing = 申请 IP 证书；ready = 可用；failed = 失败 (稍后自动重试) */
export type RemoteSubStatus = 'pending' | 'deploying' | 'issuing' | 'ready' | 'failed';

/** 节点自托管的 HTTPS 订阅：证书为 Let's Encrypt 签发的公网 IP 证书，手机任意网络都能导入与更新 */
export interface RemoteSubscription {
  node_id: string;
  node_name: string;
  host: string;
  /** https://<节点IP>:<端口>/<令牌>/clash.yaml */
  url: string;
  status: RemoteSubStatus;
  detail?: string;
  cert_expires_at?: string;
  synced_at?: string;
  /** 节点剩余存活时间 (秒) */
  remaining_ttl_seconds: number;
}

export interface ClashBundle {
  /** 本机订阅 (仅 127.0.0.1 可访问，供桌面端 Clash Verge Rev 使用) */
  subscription_url: string;
  verge_deep_link: string;
  active_node_count: number;
  share_links: NodeShareLink[];
  supported_protocols: string[];
  yaml_config_preview: string;
  /** 推荐给手机使用的远程订阅地址 (已就绪且剩余时间最长的节点)；没有就绪节点时为空串 */
  remote_subscription_url: string;
  remote_subscriptions: RemoteSubscription[];
}

export interface OneTimeMobileToken {
  token: string;
  /** 局域网一次性订阅地址：仅用于把配置交给手机，节点流量仍由手机直连云主机 */
  sub_url: string;
  lan_host: string;
  /** false 表示未检测到局域网网卡，sub_url 只能本机访问 */
  lan_reachable: boolean;
  expires_at: string;
  consumed: boolean;
}

export interface InstanceTypeList {
  provider: CloudProviderType;
  region: string;
  /** 该地域当前有竞价库存的机型 (云厂商实时返回，含实时竞价价)；也可在申请时传入任意自定义机型 ID */
  types: SpotQuote[];
  fetched_at?: string;
  /** 查询失败原因 (如未录入凭证) */
  error?: string;
}

export interface ProviderCostSummary {
  provider: CloudProviderType;
  active_spot_nodes: number;
  active_static_nodes: number;
  hourly_burn_cny: number;
  accrued_cost_cny: number;
  /** 该厂商下所有凭证余额之和；全部未知时为 null */
  account_balance: number | null;
}

export interface ScuttleAuditEvent {
  event_id: string;
  node_id: string;
  node_name: string;
  mode: NodeMode;
  provider: CloudProviderType;
  cloud_instance_id: string;
  public_ip: string;
  reason: string;
  key_shredded: boolean;
  /** 云端实例已确认释放 (TerminateInstances 成功或实例已不存在) */
  cloud_cascaded: boolean;
  /** 云端释放失败原因：需到云控制台手动确认 */
  cloud_error?: string;
  reclaimed_by_provider?: boolean;
  replacement_node_id?: string;
  replacement_node_name?: string;
  final_cost_cny: number | null;
  scuttled_at: string;
}

export interface ScuttleAuditPage {
  /** 匹配搜索条件的总数（不是本页条数） */
  total: number;
  items: ScuttleAuditEvent[];
}

export interface BillingDashboardSummary {
  total_active_nodes: number;
  active_spot_nodes: number;
  active_static_nodes: number;
  reclaim_warnings_count: number;
  reclaimed_auto_healed_count: number;
  total_hourly_burn_rate_cny: number;
  active_accrued_cost_cny: number;
  historical_scuttled_cny: number;
  providers: ProviderCostSummary[];
  /** 仅最近 N 条；完整历史请用 GET /billing/audits 分页获取 */
  recent_scuttle_audits: ScuttleAuditEvent[];
  /** 审计记录总数，前端据此判断是否需要重新拉取列表 */
  scuttle_audit_total: number;
}

export interface CreateSpotNodesPayload {
  credential_id: string;
  region: string;
  instance_type: string;
  count: number;
  protocol: ProtocolStandard;
  ttl_seconds: number;
  max_budget_cny: number;
  auto_replenish_on_reclaim?: boolean;
  name_prefix: string;
}

export interface OnboardStaticNodePayload {
  name: string;
  provider: CloudProviderType;
  region: string;
  ip: string;
  ssh_port: number;
  ssh_user: string;
  ssh_private_key: string;
  protocol: ProtocolStandard;
  monthly_fee_cny: number;
}

/** 单次采集的资源使用率 (百分比 0-100)；取不到的指标为 null，不做估算 */
export interface MetricSample {
  at: string;
  cpu_pct: number | null;
  mem_pct: number | null;
  disk_pct: number | null;
}

export interface NodeMetricsView {
  node_id: string;
  name: string;
  mode: NodeMode;
  provider: CloudProviderType;
  region: string;
  /** cloud = 云厂商监控 API (竞价节点)；cloud+ssh = 云监控缺内存 / 磁盘时用 SSH 补采；ssh = 通过 SSH 定期采集 (常态节点) */
  source: 'cloud' | 'cloud+ssh' | 'ssh';
  latest: MetricSample | null;
  /** 最近若干次采集，按时间升序 */
  history: MetricSample[];
  /** 最近一次采集失败 / 部分指标缺失的原因 */
  error?: string;
  checked_at?: string;
}

export interface MetricsSnapshot {
  interval_seconds: number;
  nodes: NodeMetricsView[];
}
