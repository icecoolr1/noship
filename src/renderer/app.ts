import type {
  BillingDashboardSummary,
  ClashBundle,
  CloudProviderType,
  CloudRegion,
  CredentialView,
  DaemonStatus,
  InstanceTypeList,
  MetricSample,
  MetricsSnapshot,
  NodeMetricsView,
  NodePublicView,
  NodeShareLink,
  OneTimeMobileToken,
  ProtocolStandard,
  RegionListResult,
  RemoteSubscription,
  ScuttleAuditEvent,
  ScuttleAuditPage,
  SpotQuote,
} from '../shared/models.js';
import { renderQrSvg } from './qrcode.js';
import { keyToSequence, TerminalEmulator } from './terminal.js';

type View = 'tasks' | 'static' | 'monitor' | 'terminal' | 'vault' | 'clash' | 'billing';
type ThemePref = 'system' | 'dark' | 'light';

interface TermState {
  nodeId: string;
  status: 'idle' | 'connecting' | 'open' | 'closed';
  sessionId: string;
  token: string;
  nodeName: string;
  emu: TerminalEmulator | null;
  abort: AbortController | null;
  sending: Promise<void>;
  paintQueued: boolean;
  message: string;
}

interface AppState {
  term: TermState;
  view: View;
  daemonOnline: boolean;
  loadedOnce: boolean;
  status: DaemonStatus | null;
  credentials: CredentialView[];
  nodes: NodePublicView[];
  clashBundle: ClashBundle | null;
  mobileToken: OneTimeMobileToken | null;
  billing: BillingDashboardSummary | null;
  metrics: MetricsSnapshot | null;
  /** 销毁与回收审计：搜索词、已加载条目、匹配总数（分页 + 懒加载） */
  auditQuery: string;
  auditItems: ScuttleAuditEvent[];
  auditTotal: number;
  auditLoading: boolean;
  auditLoaded: boolean;
  auditError: string;
  /** 上次加载列表时 summary 中的审计总数，变化说明有新记录，需要重新拉取 */
  auditSeenTotal: number;
  regions: Partial<Record<CloudProviderType, RegionListResult>>;
  regionsLoading: Partial<Record<CloudProviderType, boolean>>;
  /** key = provider:region */
  instanceTypes: Record<string, SpotQuote[]>;
  /** key = provider:region */
  instanceTypesError: Record<string, string>;
  instanceTypesLoading: Record<string, boolean>;
  /** '' = 使用该地域推荐机型 */
  instanceType: string;
  customTypeMode: boolean;
  customType: string;
  customQuote: SpotQuote | null;
  shareNodeId: string;
  /** 手机扫码节点列表的搜索词 */
  shareFilter: string;
  provider: CloudProviderType;
  credentialId: string;
  region: string;
  protocol: ProtocolStandard;
  count: number;
  ttl: number;
  budget: number;
  autoReplenish: boolean;
  /** 新建任务面板是否展开 */
  launchOpen: boolean;
  expandedNodeId: string;
  renewMenuId: string;
  monitorFocusId: string;
  extendingId: string;
  extendResult: { id: string; ok: boolean; msg: string } | null;
  confirmPanic: boolean;
  toasts: Array<{ id: number; msg: string; type: 'info' | 'error' }>;
  busy: boolean;
  theme: ThemePref;
}

const API_BASE = '/api/v1';
const PROVIDERS: CloudProviderType[] = ['aliyun', 'tencent', 'volcengine'];
const PROVIDER_SHORT: Record<CloudProviderType, string> = {
  aliyun: '阿里云',
  tencent: '腾讯云',
  volcengine: '火山引擎',
};
const DEFAULT_REGION: Record<CloudProviderType, string> = {
  aliyun: 'cn-hongkong',
  tencent: 'ap-hongkong',
  volcengine: 'cn-hongkong',
};
const PROTOCOLS: Array<{ id: ProtocolStandard; label: string; hint: string }> = [
  { id: 'vless-reality', label: 'VLESS Reality', hint: 'XTLS-Vision · 零域名首选' },
  { id: 'hysteria2', label: 'Hysteria 2', hint: 'QUIC 高吞吐抗丢包' },
  { id: 'tuic-v5', label: 'TUIC v5', hint: 'QUIC 0-RTT 低延迟' },
  { id: 'ss-2022', label: 'Shadowsocks 2022', hint: 'blake3-aes-256-gcm' },
];
const TTL_OPTIONS = [3600, 7200, 14400, 28800, 86400];

const state: AppState = {
  term: { nodeId: '', status: 'idle', sessionId: '', token: '', nodeName: '', emu: null, abort: null, sending: Promise.resolve(), paintQueued: false, message: '' },
  view: 'tasks',
  daemonOnline: false,
  loadedOnce: false,
  status: null,
  credentials: [],
  nodes: [],
  clashBundle: null,
  mobileToken: null,
  billing: null,
  metrics: null,
  auditQuery: '',
  auditItems: [],
  auditTotal: 0,
  auditLoading: false,
  auditLoaded: false,
  auditError: '',
  auditSeenTotal: 0,
  regions: {},
  regionsLoading: {},
  instanceTypes: {},
  instanceTypesError: {},
  instanceTypesLoading: {},
  instanceType: '',
  customTypeMode: false,
  customType: '',
  customQuote: null,
  shareNodeId: '',
  shareFilter: '',
  provider: 'aliyun',
  credentialId: '',
  region: 'cn-hongkong',
  protocol: 'vless-reality',
  count: 1,
  ttl: 7200,
  budget: 5,
  autoReplenish: true,
  launchOpen: true,
  expandedNodeId: '',
  renewMenuId: '',
  monitorFocusId: '',
  extendingId: '',
  extendResult: null,
  confirmPanic: false,
  toasts: [],
  busy: false,
  theme: (localStorage.getItem('noship-theme') as ThemePref) || 'system',
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error((data as { error?: string })?.error || `HTTP ${resp.status}`);
  return data as T;
}

let toastSeq = 0;
function toast(msg: string, type: 'info' | 'error' = 'info', ms = 0): void {
  const id = ++toastSeq;
  state.toasts = [...state.toasts.slice(-2), { id, msg, type }];
  renderApp();
  window.setTimeout(() => {
    state.toasts = state.toasts.filter((t) => t.id !== id);
    renderApp();
  }, ms || (type === 'error' ? 6500 : 4200));
}

function esc(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTTL(seconds: number): string {
  if (seconds <= 0) return '常驻';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function money(v: number | null | undefined, digits = 3): string {
  return typeof v === 'number' ? `¥${v.toFixed(digits)}` : '—';
}

function ttlLabel(seconds: number): string {
  return seconds >= 86400 ? `${seconds / 86400} 天` : `${seconds / 3600} 小时`;
}

function relTime(iso: string): string {
  const diff = Math.max(0, Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

const ICONS: Record<string, string> = {
  tasks: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3M17 6l3 3M15 8l2 2"/>',
  link: '<path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  pulse: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  warn: '<path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4M12 17h.01"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  bolt: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  shield: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3z"/>',
  terminal: '<path d="m5 8 4 4-4 4M12 16h7"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3M21 14v7h-4M14 21v-3"/>',
};

function icon(name: string, size = 16): string {
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ''}</svg>`;
}

function applyTheme(): void {
  const root = document.documentElement;
  if (state.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', state.theme);
}

// ---------------------------------------------------------------------------
// data
// ---------------------------------------------------------------------------

function providerCreds(p: CloudProviderType = state.provider): CredentialView[] {
  return state.credentials.filter((c) => c.provider === p);
}

function currentRegionList(): CloudRegion[] {
  return state.regions[state.provider]?.regions ?? [];
}

function typesKey(): string {
  return `${state.provider}:${state.region}`;
}

/** 当前生效的机型 ID：自定义 > 下拉选择 > 该地域最便宜的有库存机型 (云厂商实时返回) */
function effectiveInstanceType(): string {
  if (state.customTypeMode) return state.customType.trim();
  const types = state.instanceTypes[typesKey()] ?? [];
  if (state.instanceType && types.some((q) => q.instance_type === state.instanceType)) return state.instanceType;
  return types.find((q) => q.stock_status !== 'sold_out')?.instance_type ?? '';
}

function currentQuote(): SpotQuote | undefined {
  if (state.customTypeMode) {
    return state.customQuote && state.customQuote.instance_type === state.customType.trim() ? state.customQuote : undefined;
  }
  const type = effectiveInstanceType();
  return (state.instanceTypes[typesKey()] ?? []).find((q) => q.instance_type === type);
}

function specLabel(q: SpotQuote): string {
  return q.cpu > 0 ? `${q.cpu}C${q.memory_gb}G` : '规格未知';
}

function priceLabel(q: SpotQuote): string {
  if (q.stock_status === 'sold_out') return '售罄';
  return typeof q.spot_hourly_price_cny === 'number' ? `¥${q.spot_hourly_price_cny}/h` : '价格未知';
}

async function loadInstanceTypes(custom = '', refresh = false): Promise<void> {
  const key = typesKey();
  const qs = new URLSearchParams({ provider: state.provider, region: state.region });
  if (state.credentialId) qs.set('credential_id', state.credentialId);
  if (custom) qs.set('custom', custom);
  if (refresh) qs.set('refresh', '1');
  state.instanceTypesLoading[key] = true;
  renderApp();
  try {
    const res = await api<InstanceTypeList & { custom_quote?: SpotQuote; custom_error?: string }>(`/cloud/instance-types?${qs.toString()}`);
    state.instanceTypes[key] = res.types;
    if (res.error) state.instanceTypesError[key] = res.error;
    else delete state.instanceTypesError[key];
    if (custom) {
      state.customQuote = res.custom_quote ?? null;
      if (res.custom_error) toast(res.custom_error, 'error');
    }
  } catch (err) {
    state.instanceTypesError[key] = (err as Error).message;
    if (custom) toast((err as Error).message, 'error');
  } finally {
    state.instanceTypesLoading[key] = false;
  }
  renderApp();
}

function syncCredentialSelection(): void {
  const creds = providerCreds();
  if (!creds.some((c) => c.id === state.credentialId)) {
    state.credentialId = creds[0]?.id ?? '';
  }
}

function syncRegionSelection(): void {
  const list = currentRegionList();
  if (list.length > 0 && !list.some((r) => r.region === state.region)) {
    const preferred = list.find((r) => r.region === DEFAULT_REGION[state.provider]);
    state.region = (preferred ?? list[0]).region;
  }
}

async function loadRegions(provider: CloudProviderType, refresh = false): Promise<void> {
  if (state.regionsLoading[provider]) return;
  state.regionsLoading[provider] = true;
  renderApp();
  try {
    const qs = new URLSearchParams({ provider });
    const cred = providerCreds(provider).find((c) => c.id === state.credentialId) ?? providerCreds(provider)[0];
    if (cred) qs.set('credential_id', cred.id);
    if (refresh) qs.set('refresh', '1');
    state.regions[provider] = await api<RegionListResult>(`/cloud/regions?${qs.toString()}`);
    if (refresh) {
      const r = state.regions[provider]!;
      if (r.error) toast(`实时拉取失败，已回退内置地域表：${r.error}`, 'error');
      else toast(`已从 ${PROVIDER_SHORT[provider]} API 拉取 ${r.regions.length} 个地域`);
    }
  } catch (err) {
    if (refresh) toast((err as Error).message, 'error');
  } finally {
    state.regionsLoading[provider] = false;
    if (provider === state.provider) syncRegionSelection();
    renderApp();
  }
}

const AUDIT_PAGE = 20;
let auditSeq = 0;
let auditTimer: number | undefined;
let auditObserver: IntersectionObserver | null = null;

/** 加载审计列表：reset=从头加载（搜索 / 有新记录），否则追加下一页；keep=重载时至少保留的条数，避免已展开的内容被收起 */
async function loadAudits(opts: { reset?: boolean; keep?: number } = {}): Promise<void> {
  if (!opts.reset && (state.auditLoading || state.auditItems.length >= state.auditTotal)) return;
  const seq = ++auditSeq;
  const offset = opts.reset ? 0 : state.auditItems.length;
  const limit = opts.reset ? Math.min(100, Math.max(AUDIT_PAGE, opts.keep ?? 0)) : AUDIT_PAGE;
  state.auditLoading = true;
  try {
    const page = await api<ScuttleAuditPage>(
      `/billing/audits?q=${encodeURIComponent(state.auditQuery)}&offset=${offset}&limit=${limit}`
    );
    if (seq !== auditSeq) return;
    state.auditItems = opts.reset ? page.items : [...state.auditItems, ...page.items];
    state.auditTotal = page.total;
    state.auditSeenTotal = state.billing?.scuttle_audit_total ?? page.total;
    state.auditError = '';
  } catch (err) {
    if (seq === auditSeq) state.auditError = (err as Error).message || '加载失败';
  } finally {
    if (seq === auditSeq) {
      state.auditLoaded = true;
      state.auditLoading = false;
      renderApp();
    }
  }
}

async function refreshAll(): Promise<void> {
  const prevCredKey = state.credentials.map((c) => c.id).join(',');
  try {
    const [status, credRes, nodeRes, clashBundle, billing] = await Promise.all([
      api<DaemonStatus>('/status'),
      api<{ credentials: CredentialView[] }>('/credentials'),
      api<{ nodes: NodePublicView[] }>('/nodes'),
      api<ClashBundle>('/clash/bundle'),
      api<BillingDashboardSummary>('/billing/summary'),
    ]);
    state.daemonOnline = true;
    state.status = status;
    state.credentials = credRes.credentials || [];
    state.nodes = nodeRes.nodes || [];
    state.clashBundle = clashBundle;
    state.billing = billing;
    if (state.view === 'monitor') state.metrics = await api<MetricsSnapshot>('/metrics');
    if (state.auditLoaded && !state.auditLoading && billing.scuttle_audit_total !== state.auditSeenTotal) {
      void loadAudits({ reset: true, keep: state.auditItems.length });
    }
    syncCredentialSelection();
    const credKey = state.credentials.map((c) => c.id).join(',');
    if (!state.loadedOnce || credKey !== prevCredKey) {
      state.regions = {};
      state.instanceTypes = {};
      void loadRegions(state.provider);
      void loadInstanceTypes(state.customTypeMode ? state.customType.trim() : '');
    }
    state.loadedOnce = true;
  } catch {
    state.daemonOnline = false;
  }
  renderApp();
}

// ---------------------------------------------------------------------------
// render
// ---------------------------------------------------------------------------

/** 3 秒轮询会整体重绘，这里保存/恢复表单输入与焦点，避免打断用户输入 */
function captureForm(root: HTMLElement): {
  values: Map<string, string>;
  focusId: string;
  selStart: number | null;
  selEnd: number | null;
  scroll: number;
  shareScroll: number;
} {
  const values = new Map<string, string>();
  root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input[id], textarea[id], select[id]').forEach((el) => {
    if (!el.id.startsWith('c-')) values.set(el.id, el.value);
  });
  const active = document.activeElement as HTMLInputElement | null;
  const scroller = root.querySelector('.content');
  return {
    values,
    focusId: active?.id ?? '',
    selStart: active && 'selectionStart' in active ? active.selectionStart : null,
    selEnd: active && 'selectionEnd' in active ? active.selectionEnd : null,
    scroll: scroller?.scrollTop ?? 0,
    shareScroll: root.querySelector('.share-list')?.scrollTop ?? 0,
  };
}

function restoreForm(root: HTMLElement, snap: ReturnType<typeof captureForm>, sameView: boolean): void {
  if (!sameView) return;
  snap.values.forEach((v, id) => {
    const el = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    if (el) el.value = v;
  });
  const scroller = root.querySelector('.content');
  if (scroller) scroller.scrollTop = snap.scroll;
  const shareList = root.querySelector('.share-list');
  if (shareList) shareList.scrollTop = snap.shareScroll;
  if (snap.focusId) {
    const el = document.getElementById(snap.focusId) as HTMLInputElement | null;
    if (el) {
      el.focus();
      try {
        if (snap.selStart !== null) el.setSelectionRange(snap.selStart, snap.selEnd);
      } catch {
        /* number / select 不支持 selection */
      }
    }
  }
}

let lastRenderedView: View | null = null;

function renderApp(): void {
  const root = document.getElementById('app');
  if (!root) return;
  const snap = captureForm(root);
  const sameView = lastRenderedView === state.view;

  root.innerHTML = `
    <div class="shell">
      ${renderSidebar()}
      <main class="main">
        ${renderHeader()}
        <div class="content${state.view === 'terminal' ? ' term-page' : ''}">
          ${!state.daemonOnline && state.loadedOnce ? `<div class="banner danger">${icon('warn')} 本地服务 127.0.0.1:17788 未响应，正在重连…</div>` : ''}
          ${renderView()}
        </div>
      </main>
    </div>
    <div class="toasts">
      ${state.toasts.map((t) => `<div class="toast ${t.type}">${t.type === 'error' ? icon('warn') : icon('shield')}<span>${esc(t.msg)}</span></div>`).join('')}
    </div>
  `;

  restoreForm(root, snap, sameView);
  lastRenderedView = state.view;
  bindEvents();
  if (state.view === 'terminal') paintTerminal();
  if (state.view === 'billing' && !state.auditLoaded && !state.auditLoading) void loadAudits({ reset: true });
}

function renderSidebar(): string {
  const attention = state.nodes.filter((n) => n.reclaim_status === 'reclaim_warning').length;
  const burn = state.billing?.total_hourly_burn_rate_cny ?? 0;
  const nav: Array<{ id: View; label: string; icon: string; count?: number; alert?: boolean }> = [
    { id: 'tasks', label: '竞价节点', icon: 'tasks', count: state.nodes.length, alert: attention > 0 },
    { id: 'static', label: '常态节点', icon: 'server' },
    { id: 'monitor', label: '监控', icon: 'pulse' },
    { id: 'terminal', label: '终端', icon: 'terminal' },
    { id: 'vault', label: '凭证', icon: 'key', count: state.credentials.length },
    { id: 'clash', label: '订阅', icon: 'link' },
    { id: 'billing', label: '账单', icon: 'chart' },
  ];
  const themeIcon = state.theme === 'dark' ? 'moon' : state.theme === 'light' ? 'sun' : 'monitor';
  const themeText = state.theme === 'dark' ? '深色' : state.theme === 'light' ? '浅色' : '跟随系统';
  return `
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-mark"></div>
        <div class="brand-text">
          <div class="brand-name">No-Ship</div>
          <div class="brand-sub">无舰 · ${esc(state.status?.version ?? 'v2')}</div>
        </div>
      </div>
      <button class="new-task" id="btn-new-task">${icon('plus')}<span>新建任务</span><kbd>⌘K</kbd></button>
      <nav class="nav">
        ${nav
          .map(
            (n) => `
          <button class="nav-item ${state.view === n.id ? 'active' : ''}" data-view="${n.id}">
            ${icon(n.icon)}<span>${n.label}</span>
            ${n.alert ? '<i class="nav-alert"></i>' : ''}
            ${n.count ? `<em>${n.count}</em>` : ''}
          </button>`
          )
          .join('')}
      </nav>
      <div class="sidebar-foot">
        <div class="foot-card">
          <div class="foot-row"><span class="dot ${state.daemonOnline ? 'ok' : 'bad'}"></span><span>${state.daemonOnline ? 'No-Chamber 已锁定' : '服务离线'}</span></div>
          <div class="foot-fp" title="硬件指纹">${esc(state.status?.hardware_fingerprint ?? '—')}</div>
          <div class="foot-row muted"><span>燃烧率</span><strong class="mono">¥${burn.toFixed(3)}/h</strong></div>
        </div>
        <div class="foot-actions">
          <button class="ghost-btn" id="btn-theme" title="主题：${themeText}">${icon(themeIcon)}<span>${themeText}</span></button>
          <button class="ghost-btn danger ${state.confirmPanic ? 'armed' : ''}" id="btn-panic" ${state.nodes.length === 0 || state.busy ? 'disabled' : ''} title="一键自沉全部节点">
            ${icon('bolt')}<span>${state.confirmPanic ? '再次点击确认' : '全部自沉'}</span>
          </button>
        </div>
      </div>
    </aside>
  `;
}

function renderHeader(): string {
  const titles: Record<View, [string, string]> = {
    tasks: ['竞价节点', '每个节点即一个任务 · UI / CLI / AI Skill 实时同步'],
    static: ['常态节点', '纳管包年包月主机 · 仅密钥登录 · 密钥纳管即轮换'],
    terminal: ['终端', '通过 SSH 登录节点 · 密钥只在连接瞬间解密 · 仅限本机访问'],
    monitor: ['监控', 'CPU / 内存 / 磁盘 · 竞价节点读云监控 · 常态节点 SSH 定期采集'],
    vault: ['凭证', 'AK/SK 盲写封存 · 硬件指纹绑定 · 无导出接口'],
    clash: ['订阅', 'Clash Verge Rev / Mihomo 标准 · 桌面端与移动端'],
    billing: ['账单', '实时计费 · 回收自愈与自沉审计'],
  };
  const [title, sub] = titles[state.view];
  const b = state.billing;
  return `
    <header class="header">
      <div>
        <h1>${title}</h1>
        <p>${sub}</p>
      </div>
      <div class="header-stats">
        <div class="hstat"><span>运行中</span><strong>${state.nodes.length}</strong></div>
        <div class="hstat"><span>回收预警</span><strong class="${(b?.reclaim_warnings_count ?? 0) > 0 ? 'warn' : ''}">${b?.reclaim_warnings_count ?? 0}</strong></div>
        <div class="hstat"><span>已自愈</span><strong>${b?.reclaimed_auto_healed_count ?? 0}</strong></div>
        <div class="hstat" title="运行时长 × 云厂商实时竞价单价，不含流量；以云厂商账单为准"><span>估算费用</span><strong class="mono">¥${(b?.active_accrued_cost_cny ?? 0).toFixed(3)}</strong></div>
      </div>
    </header>
  `;
}

function renderView(): string {
  switch (state.view) {
    case 'tasks':
      return renderTasks();
    case 'static':
      return renderStatic();
    case 'terminal':
      return renderTerminal();
    case 'monitor':
      return renderMonitor();
    case 'vault':
      return renderVault();
    case 'clash':
      return renderClash();
    case 'billing':
      return renderBilling();
  }
}

// ---- tasks ---------------------------------------------------------------

function renderTasks(): string {
  const attention = state.nodes.filter((n) => n.reclaim_status === 'reclaim_warning');
  const running = state.nodes.filter((n) => n.reclaim_status !== 'reclaim_warning');

  if (state.nodes.length === 0) {
    return `
      ${renderLaunchPanel()}
      <div class="empty compact">
        <h2>还没有运行中的任务</h2>
        <p>填好上方配置后点击「拉起节点」，也可以在终端或 AI Skill 中申请，结果会实时同步到这里。</p>
      </div>
    `;
  }

  return `
    ${renderLaunchPanel()}
    ${attention.length ? `<div class="group-label warn">${icon('warn', 14)} 需要关注 <span>${attention.length}</span></div>${attention.map(renderTaskCard).join('')}` : ''}
    ${running.length ? `<div class="group-label">运行中 <span>${running.length}</span></div>${running.map(renderTaskCard).join('')}` : ''}
  `;
}

function renderTaskCard(n: NodePublicView): string {
  const warn = n.reclaim_status === 'reclaim_warning' || n.status === 'failed';
  const expanded = state.expandedNodeId === n.id;
  const statusChip: Record<string, string> = {
    provisioning: '<span class="chip">云端创建中</span>',
    booting: '<span class="chip">部署中</span>',
    failed: '<span class="chip warn">部署失败</span>',
    running: '',
  };
  const proto = PROTOCOLS.find((p) => p.id === n.protocol)?.label ?? n.protocol;
  const renewable = n.mode === 'spot' && n.ttl_seconds > 0 && n.status === 'running';
  const renewing = state.extendingId === n.id;
  const result = state.extendResult?.id === n.id ? state.extendResult : null;
  const ttlPct = n.ttl_seconds > 0 ? Math.max(0, Math.min(100, (n.remaining_ttl_seconds / n.ttl_seconds) * 100)) : 100;
  return `
    <article class="task ${warn ? 'is-warn' : ''} ${expanded ? 'is-open' : ''} ${renewable ? 'has-renew' : ''} ${state.renewMenuId === n.id ? 'menu-open' : ''}">
      <div class="task-top">
      <button class="task-head" data-toggle-node="${esc(n.id)}">
        <span class="status-dot ${warn ? 'warn' : 'run'}"></span>
        <div class="task-main">
          <div class="task-title">
            <strong>${esc(n.name)}</strong>
            <span class="chip ${n.mode}">${n.mode === 'spot' ? 'Spot' : 'Static'}</span>
            ${statusChip[n.status] ?? ''}
          </div>
          <div class="task-meta">
            ${esc(PROVIDER_SHORT[n.provider])} · ${esc(n.region)} · ${esc(n.instance_type)} · ${esc(proto)} · ${relTime(n.created_at)}
          </div>
          ${
            n.status === 'running' && n.public_ip
              ? `<div class="task-quick">
            <span class="btn sm" role="button" tabindex="0" data-open-monitor="${esc(n.id)}" title="查看该节点的 CPU / 内存 / 磁盘">${icon('pulse', 14)} 监控</span>
            <span class="btn sm" role="button" tabindex="0" data-open-ssh="${esc(n.id)}" title="打开终端并 SSH 登录该节点">${icon('terminal', 14)} SSH</span>
          </div>`
              : ''
          }
          ${n.reclaim_status === 'reclaim_warning' && n.reclaim_notice ? `<div class="task-notice">${icon('warn', 13)} ${esc(n.reclaim_notice)}</div>` : ''}
          ${result ? `<div class="extend-result ${result.ok ? 'ok' : 'err'}" role="status">${icon(result.ok ? 'shield' : 'warn', 13)}<span>${esc(result.msg)}</span></div>` : ''}
          ${n.status !== 'running' && n.status_detail ? `<div class="task-notice ${n.status === 'failed' ? '' : 'info'}">${icon(n.status === 'failed' ? 'warn' : 'refresh', 13)} ${esc(n.status_detail)}</div>` : ''}
        </div>
        <div class="task-kpis">
          <div title="本机到节点的 TCP 建连耗时"><span>延迟</span><strong>${typeof n.latency_ms === 'number' ? `${n.latency_ms}<small>ms</small>` : '—'}</strong></div>
          <div title="运行时长 × 实时竞价单价，不含流量"><span>估算费用</span><strong class="mono">${money(n.accrued_cost_cny)}</strong></div>
          <div><span>剩余</span><strong>${formatTTL(n.remaining_ttl_seconds)}</strong></div>
        </div>
        <span class="caret">${icon('chevron', 14)}</span>
      </button>
      ${
        renewable
          ? `<div class="task-renew">
        <button class="btn sm" data-renew-toggle="${esc(n.id)}" ${renewing ? 'disabled' : ''} aria-haspopup="menu" aria-expanded="${state.renewMenuId === n.id}" title="推迟自动释放时间；同步更新云端定时释放与节点内关机兜底">${icon('refresh', 14)}<span>${renewing ? '续期中…' : '续期'}</span></button>
        ${
          state.renewMenuId === n.id && !renewing
            ? `<div class="renew-menu" role="menu">${TTL_OPTIONS.map((t) => `<button role="menuitem" data-renew="${esc(n.id)}" data-seconds="${t}">+${ttlLabel(t)}</button>`).join('')}</div>`
            : ''
        }
      </div>`
          : ''
      }
      </div>
      ${n.mode === 'spot' && n.ttl_seconds > 0 ? `<div class="ttl-bar"><i style="width:${ttlPct.toFixed(1)}%"></i></div>` : ''}
      ${
        expanded
          ? `
        <div class="task-body">
          <dl class="kv">
            <div><dt>公网 IP</dt><dd class="mono">${esc(n.public_ip || '分配中…')}</dd></div>
            <div><dt>直连地址</dt><dd class="mono">${esc(n.endpoint || '—')}</dd></div>
            <div><dt>SSH 指纹</dt><dd class="mono">${esc(n.ssh_key_fingerprint.slice(0, 28))}…</dd></div>
            <div><dt>实例 ID</dt><dd class="mono">${esc(n.cloud_instance_id)}</dd></div>
            <div><dt>流量</dt><dd class="muted">— <small>暂无真实数据来源</small></dd></div>
            <div><dt>费率</dt><dd class="mono">${typeof n.spot_hourly_price_cny === 'number' ? `¥${n.spot_hourly_price_cny}/h` : '—'}${typeof n.traffic_price_per_gb_cny === 'number' ? ` · ¥${n.traffic_price_per_gb_cny}/GB` : ' · 流量按厂商计费'}</dd></div>
            <div><dt>安全</dt><dd>${n.password_auth_disabled ? '禁用密码登录' : '—'} · ${n.key_rotated ? '密钥已轮换' : '—'}</dd></div>
            <div><dt>回收策略</dt><dd>${n.mode === 'spot' ? (n.auto_replenish_on_reclaim ? '被回收后自动补齐' : '仅销毁密钥') : '常态运行'}</dd></div>
          </dl>
          <div class="task-actions">
            <span class="spacer"></span>
            <button class="btn sm danger" data-scuttle="${esc(n.id)}">${icon('trash', 14)} ${n.mode === 'spot' ? '释放实例并销毁密钥' : '移除并销毁密钥'}</button>
          </div>
        </div>`
          : ''
      }
    </article>
  `;
}

function renderLaunchPanel(): string {
  const creds = providerCreds();
  const regionList = currentRegionList();
  const regionRes = state.regions[state.provider];
  const loading = state.regionsLoading[state.provider];
  const quote = currentQuote();
  const unitPrice = quote?.spot_hourly_price_cny ?? null;
  const est = unitPrice !== null ? unitPrice * state.count : null;
  const tKey = typesKey();
  const typesLoading = state.instanceTypesLoading[tKey];
  const typesError = state.instanceTypesError[tKey];
  const overseas = regionList.filter((r) => !isMainland(r.region));
  const mainland = regionList.filter((r) => isMainland(r.region));
  const sourceLabel = !regionRes
    ? '加载中'
    : regionRes.source === 'live'
      ? `实时 · ${regionRes.regions.length}`
      : regionRes.source === 'cache'
        ? `缓存 · ${regionRes.regions.length}`
        : `内置 · ${regionRes.regions.length}`;
  const types = state.instanceTypes[tKey] ?? [];
  const effType = effectiveInstanceType();
  const typeOptions = [...types];
  const regionName = regionList.find((r) => r.region === state.region)?.region_name ?? state.region;
  const protoLabel = PROTOCOLS.find((p) => p.id === state.protocol)?.label ?? state.protocol;
  const noCred = creds.length === 0;
  const launchLabel = state.busy ? '正在拉起…' : `拉起 ${state.count} 台节点`;
  const launchBtn = `<button class="btn primary launch-btn" id="c-launch" ${state.busy || noCred || !effType ? 'disabled' : ''} title="${noCred ? '请先录入凭证' : '在云厂商真实创建竞价实例，按量计费'}">
      ${state.busy ? '<span class="loader"></span>' : icon('bolt', 15)}<span>${launchLabel}</span>
    </button>`;

  if (!state.launchOpen) {
    return `
      <section class="panel launch collapsed">
        <div class="launch-head">
          <div class="launch-title">
            <h2>新建竞价任务</h2>
            <p>${esc(PROVIDER_SHORT[state.provider])} · ${esc(regionName)} · ${esc(effType || '未选择机型')} · ${esc(protoLabel)} · ${ttlLabel(state.ttl)}后自动释放${est !== null ? ` · <span class="mono">¥${est.toFixed(3)}/h</span>` : ''}</p>
          </div>
          <button class="btn" id="c-toggle">${icon('plus', 14)}<span>展开配置</span></button>
          ${launchBtn}
        </div>
      </section>
    `;
  }

  const typeField = state.customTypeMode
    ? `<div class="input-row">
         <input id="c-type-custom" type="text" spellcheck="false" autocomplete="off" placeholder="输入机型 ID，如 ecs.c8i.large，回车实时查询库存与价格" value="${esc(state.customType)}" />
         <button class="btn sm" id="c-type-reset" title="返回预设机型列表">预设机型</button>
       </div>`
    : `<select id="c-type" ${typeOptions.length === 0 ? 'class="placeholder"' : ''}>
         ${typeOptions.length === 0 ? `<option value="">${typesLoading ? '正在向云厂商查询竞价库存与价格…' : noCredHint(noCred, typesError)}</option>` : ''}
         ${typeOptions
           .map((q) => `<option value="${esc(q.instance_type)}" ${q.instance_type === effType ? 'selected' : ''} ${q.stock_status === 'sold_out' ? 'disabled' : ''}>${esc(q.instance_type)} · ${specLabel(q)} · ${priceLabel(q)}</option>`)
           .join('')}
         <option value="__custom">自定义机型…</option>
       </select>`;
  const regionOption = (r: CloudRegion): string =>
    `<option value="${esc(r.region)}" ${r.region === state.region ? 'selected' : ''}>${esc(r.region_name)} · ${esc(r.region)}</option>`;

  return `
    <section class="panel launch ${state.busy ? 'busy' : ''}">
      <div class="launch-head">
        <div class="launch-title">
          <h2>新建竞价任务</h2>
          <p>在云厂商真实创建竞价实例（按量计费），桌面与手机直连；到期或达到预算上限自动释放。</p>
        </div>
        <button class="btn sm" id="c-toggle">收起</button>
      </div>
      <p class="launch-cli-line">CLI：<code id="launch-cli">${esc(launchCli())}</code></p>

      <div class="launch-grid">
        <div class="field">
          <label for="c-provider">云厂商</label>
          <select id="c-provider">
            ${PROVIDERS.map((p) => `<option value="${p}" ${p === state.provider ? 'selected' : ''}>${PROVIDER_SHORT[p]}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="c-cred">凭证${noCred ? ` <button class="label-link" data-view="vault">去录入</button>` : ''}</label>
          <select id="c-cred" ${noCred ? 'disabled' : ''}>
            ${
              noCred
                ? `<option value="">未录入${PROVIDER_SHORT[state.provider]}凭证</option>`
                : creds.map((c) => `<option value="${esc(c.id)}" ${c.id === state.credentialId ? 'selected' : ''}>${esc(c.alias)} · ${esc(c.masked_access_key)}</option>`).join('')
            }
          </select>
        </div>
        <div class="field span-2">
          <label for="c-region">
            地域
            <span class="label-aside">
              <span class="source-tag ${regionRes?.source ?? ''}" title="${esc(regionRes?.error ?? '地域列表来源')}">${sourceLabel}</span>
              <button class="icon-btn sm ${loading ? 'spin' : ''}" id="c-refresh-regions" title="通过云 API 重新拉取全量地域">${icon('refresh', 13)}</button>
            </span>
          </label>
          <select id="c-region">
            ${regionList.length === 0 ? `<option>${loading ? '正在拉取地域…' : '无可用地域'}</option>` : ''}
            ${overseas.length ? `<optgroup label="海外及港澳台">${overseas.map(regionOption).join('')}</optgroup>` : ''}
            ${mainland.length ? `<optgroup label="中国内地">${mainland.map(regionOption).join('')}</optgroup>` : ''}
          </select>
        </div>

        <div class="field span-2">
          <label for="${state.customTypeMode ? 'c-type-custom' : 'c-type'}">
            机型
            <span class="label-aside">
              <span class="source-tag ${types.length && !typesError ? 'live' : ''}">${typesLoading ? '查询中' : types.length ? `实时 · ${types.length}` : '—'}</span>
              <button class="icon-btn sm ${typesLoading ? 'spin' : ''}" id="c-refresh-types" title="重新查询该地域竞价库存与价格">${icon('refresh', 13)}</button>
            </span>
          </label>
          ${typeField}
          ${typesError && types.length ? `<span class="field-hint warn-text">${esc(typesError)}</span>` : ''}
        </div>
        <div class="field">
          <label for="c-protocol">协议</label>
          <select id="c-protocol">
            ${PROTOCOLS.map((p) => `<option value="${p.id}" ${p.id === state.protocol ? 'selected' : ''}>${p.label}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="c-count">数量</label>
          <div class="affix"><input id="c-count" type="number" min="1" max="10" value="${state.count}" /><span>台</span></div>
        </div>

        <div class="field">
          <label for="c-ttl">存活时长</label>
          <select id="c-ttl">
            ${TTL_OPTIONS.map((t) => `<option value="${t}" ${t === state.ttl ? 'selected' : ''}>${ttlLabel(t)}后自动释放</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="c-budget">单节点预算上限</label>
          <div class="affix"><span>¥</span><input id="c-budget" type="number" min="1" step="1" value="${state.budget}" /></div>
        </div>
        <div class="field span-2">
          <label>回收策略</label>
          <label class="toggle boxed">
            <input id="c-auto" type="checkbox" ${state.autoReplenish ? 'checked' : ''} />
            <i></i><span>被厂商回收时自动在同地域补齐一台</span>
          </label>
        </div>
      </div>

      <div class="launch-foot">
        <div class="launch-est">
          ${
            quote && est !== null
              ? `<span>实时竞价</span><strong class="mono">¥${est.toFixed(3)}/h</strong><span class="muted">${state.count > 1 ? `${state.count} 台 × ¥${unitPrice} · ` : ''}${esc(quote.instance_type)} · ${specLabel(quote)} · ${esc(quote.zone)}${typeof quote.traffic_price_per_gb_cny === 'number' ? ` · 流量 ¥${quote.traffic_price_per_gb_cny}/GB` : ' · 流量另计'}</span>`
              : quote
                ? `<span class="muted">${esc(quote.instance_type)} · 价格未知${quote.price_error ? `：${esc(quote.price_error)}` : ''}</span>`
                : `<span class="muted">${state.customTypeMode ? '输入机型 ID 后回车查询库存与价格' : typesLoading ? '正在查询价格…' : noCred ? '录入凭证后可查询实时竞价价格' : '请选择机型'}</span>`
          }
        </div>
        <button class="btn" id="c-copy-cli" title="复制等价的 noship CLI 命令">${icon('terminal', 14)}<span>复制 CLI 命令</span></button>
        ${launchBtn}
      </div>
    </section>
  `;
}

function noCredHint(noCred: boolean, err?: string): string {
  if (noCred) return '录入凭证后查询该地域竞价库存';
  return err ? `查询失败：${err}` : '该地域暂无可用竞价机型';
}

function launchCli(): string {
  const effType = effectiveInstanceType();
  const creds = providerCreds();
  const credArg = state.credentialId && creds.length > 1 && creds[0]?.id !== state.credentialId ? ` --cred-id ${state.credentialId}` : '';
  return `./bin/noship up --provider ${state.provider}${credArg} --region ${state.region}${effType ? ` --type ${effType}` : ''} --count ${state.count} --protocol ${state.protocol} --ttl ${state.ttl} --budget ${state.budget}${state.autoReplenish ? '' : ' --no-auto-replenish'}`;
}

function isMainland(region: string): boolean {
  if (region === 'cn-hongkong') return false;
  return region.startsWith('cn-') || /^ap-(guangzhou|shanghai|nanjing|beijing|chengdu|chongqing|shenzhen|tianjin)/.test(region);
}

// ---- static --------------------------------------------------------------

function renderStatic(): string {
  return `
    <section class="panel">
      <div class="panel-head">
        <div><h2>纳管常态节点</h2><p>CLI：<code>noship static add --name HK-01 --ip &lt;IP&gt; --key-file &lt;PEM&gt;</code></p></div>
      </div>
      <div class="note">${icon('shield', 14)}<span>通过本机 <code>ssh</code> 用初始私钥真实登录：安装 sing-box 并写入协议配置，再用新生成的 Ed25519 密钥重新登录验证成功后，才替换 <code>authorized_keys</code> 并关闭密码认证。需要主机能访问 GitHub 下载 sing-box，并在云安全组 / 防火墙放行协议端口。</span></div>
      <div class="grid">
        <div class="field"><label>节点名称</label><input id="static-name" type="text" value="HK-包年-01" /></div>
        <div class="field"><label>云厂商</label>
          <select id="static-provider">${PROVIDERS.map((p) => `<option value="${p}">${PROVIDER_SHORT[p]}</option>`).join('')}</select>
        </div>
        <div class="field"><label>地域 (可选)</label><input id="static-region" type="text" placeholder="例如 cn-hongkong" /></div>
        <div class="field"><label>公网 IP</label><input id="static-ip" type="text" autocomplete="off" spellcheck="false" placeholder="服务器公网 IPv4 / IPv6" /></div>
        <div class="field"><label>SSH 端口 / 用户</label>
          <div class="pair"><input id="static-ssh-port" type="number" value="22" /><input id="static-ssh-user" type="text" value="root" /></div>
        </div>
        <div class="field"><label>协议 / 月费 (¥，可选)</label>
          <div class="pair">
            <select id="static-protocol">${PROTOCOLS.map((p) => `<option value="${p.id}">${p.label}</option>`).join('')}</select>
            <input id="static-monthly-fee" type="number" min="0" placeholder="不填则不计费" />
          </div>
        </div>
        <div class="field span-all"><label>初始 SSH 私钥 (PEM)</label>
          <textarea id="static-ssh-key" rows="5" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
        </div>
      </div>
      <div class="panel-actions">
        <span class="spacer"></span>
        <button class="btn primary" id="btn-onboard-static">${icon('shield', 14)} 轮换密钥并纳管</button>
      </div>
    </section>
  `;
}

// ---- vault ---------------------------------------------------------------

function credCliCommand(provider: CloudProviderType, region: string, alias: string): string {
  const quote = (s: string): string => (/^[A-Za-z0-9._-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, '\\$1')}"`);
  const parts = ['noship cred add', `--provider ${provider}`, '--ak <AK>', '--sk <SK>'];
  if (alias.trim()) parts.push(`--alias ${quote(alias.trim())}`);
  if (region.trim()) parts.push(`--region ${quote(region.trim())}`);
  return parts.join(' ');
}

function renderVault(): string {
  return `
    <section class="panel">
      <div class="panel-head">
        <div><h2>录入云厂商凭证</h2><p>CLI：<code id="cred-cli">${esc(credCliCommand(state.provider, DEFAULT_REGION[state.provider], ''))}</code></p></div>
      </div>
      <div class="grid">
        <div class="field"><label>云厂商</label>
          <select id="cred-provider">${PROVIDERS.map((p) => `<option value="${p}" ${p === state.provider ? 'selected' : ''}>${PROVIDER_SHORT[p]}</option>`).join('')}</select>
        </div>
        <div class="field"><label>备注</label><input id="cred-alias" type="text" placeholder="例如：个人主账号" /></div>
        <div class="field"><label>默认地域</label><input id="cred-region" type="text" value="${esc(DEFAULT_REGION[state.provider])}" /></div>
        <div class="field"><label>AccessKey ID / SecretId</label><input id="cred-ak" type="password" autocomplete="off" placeholder="LTAI… / AKID…" /></div>
        <div class="field"><label>AccessKey Secret / SecretKey</label><input id="cred-sk" type="password" autocomplete="off" placeholder="写入后不可读回" /></div>
      </div>
      <div class="panel-actions">
        <span class="muted small">先调用云厂商 API 校验并查询余额，鉴权失败不会保存 · AES-256-GCM 加密 · 不可读回</span>
        <span class="spacer"></span>
        <button class="btn primary" id="btn-save-cred" ${state.busy ? 'disabled' : ''}>${icon('key', 14)} 校验并加密封存</button>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><div><h2>已封存凭证</h2><p>余额来自云厂商账单接口；子账号无账单权限时显示「—」</p></div></div>
      ${
        state.credentials.length === 0
          ? '<div class="empty-inline">尚无凭证</div>'
          : `<div class="rows">${state.credentials
              .map(
                (c) => `
            <div class="row">
              <span class="prov-badge ${c.provider}">${PROVIDER_SHORT[c.provider].slice(0, 1)}</span>
              <div class="row-main">
                <strong>${esc(c.alias)}</strong>
                <span class="muted mono small">${esc(c.masked_access_key)} · ${esc(c.default_region)} · ${relTime(c.created_at)}</span>
              </div>
              <div class="row-side">
                <span class="mono">${typeof c.account_balance === 'number' ? `${c.currency === 'USD' ? '$' : '¥'}${c.account_balance.toFixed(2)}` : '—'}</span>
                <span class="muted small" title="${esc(c.balance_error ?? '')}">${c.balance_error ? esc(c.balance_error.slice(0, 40)) : c.balance_updated_at ? `更新于 ${relTime(c.balance_updated_at)}` : ''}</span>
              </div>
              ${c.verified ? '' : '<span class="chip warn">未校验</span>'}
              <button class="icon-btn sm" data-refresh-balance="${esc(c.id)}" title="重新查询余额">${icon('refresh', 13)}</button>
              <button class="btn sm danger" data-shred-cred="${esc(c.id)}">${icon('trash', 14)} 擦除</button>
            </div>`
              )
              .join('')}</div>`
      }
    </section>
  `;
}

// ---- clash ---------------------------------------------------------------

function shareSearchText(l: NodeShareLink, n: NodePublicView | undefined): string {
  const proto = PROTOCOLS.find((p) => p.id === l.protocol)?.label ?? l.protocol;
  return [l.name, l.endpoint, proto, l.protocol, n ? PROVIDER_SHORT[n.provider] : '', n?.region ?? '', n?.instance_type ?? ''].join(' ').toLowerCase();
}

function shareMatches(text: string, filter: string): boolean {
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return words.every((w) => text.includes(w));
}

/** 左侧可搜索、可滚动的节点列表 + 右侧所选节点二维码；节点再多也只占固定高度 */
function renderShareBrowser(links: NodeShareLink[], selected: NodeShareLink | undefined): string {
  const byId = new Map(state.nodes.map((n) => [n.id, n]));
  const matched = links.filter((l) => shareMatches(shareSearchText(l, byId.get(l.node_id)), state.shareFilter)).length;
  const selNode = selected ? byId.get(selected.node_id) : undefined;
  return `<div class="share">
      <div class="share-side">
        <div class="share-search">
          ${icon('search', 14)}
          <input id="share-filter" type="search" placeholder="搜索名称 / IP / 地域 / 协议" value="${esc(state.shareFilter)}" autocomplete="off" spellcheck="false" />
          <span class="share-count mono" id="share-count">${state.shareFilter.trim() ? `${matched}/${links.length}` : links.length}</span>
        </div>
        <div class="share-list" role="listbox">
          ${links
            .map((l) => {
              const n = byId.get(l.node_id);
              const text = shareSearchText(l, n);
              const proto = PROTOCOLS.find((p) => p.id === l.protocol)?.label ?? l.protocol;
              return `<button class="share-item ${l === selected ? 'active' : ''}" role="option" aria-selected="${l === selected}" data-share-node="${esc(l.node_id)}" data-search="${esc(text)}" ${shareMatches(text, state.shareFilter) ? '' : 'hidden'}>
                  <span class="share-item-main">
                    <strong>${esc(l.name)}</strong>
                    <span class="mono">${esc(l.endpoint)}</span>
                  </span>
                  <span class="share-item-sub">${n ? `${esc(PROVIDER_SHORT[n.provider])} · ${esc(n.region)} · ` : ''}${esc(proto)}${typeof n?.latency_ms === 'number' ? ` · <span class="mono">${n.latency_ms}ms</span>` : ''}</span>
                </button>`;
            })
            .join('')}
          <div class="share-none" id="share-none" ${matched ? 'hidden' : ''}>没有匹配的节点</div>
        </div>
      </div>
      ${
        selected
          ? `<div class="qr share-qr">
              <div class="qr-box">${renderQrSvg(selected.uri, 184)}</div>
              <div class="qr-meta">
                <strong class="share-qr-name">${esc(selected.name)}</strong>
                <div class="muted small mono">${esc(selected.endpoint)}${selNode ? ` · ${esc(PROVIDER_SHORT[selNode.provider])} ${esc(selNode.region)}` : ''}</div>
                <div class="muted small">单节点分享链接（含协议密钥，请勿外传）</div>
                <code class="uri">${esc(selected.uri.slice(0, 64))}…</code>
                <button class="btn sm" id="btn-copy-share">${icon('copy', 14)} 复制链接</button>
              </div>
            </div>`
          : ''
      }
    </div>`;
}

const REMOTE_SUB_LABEL: Record<RemoteSubscription['status'], string> = {
  pending: '等待部署',
  deploying: '安装订阅服务',
  issuing: '申请 IP 证书',
  ready: '可用',
  failed: '失败',
};

function fmtLeft(iso: string | undefined): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return '已过期';
  const h = Math.floor(ms / 3_600_000);
  return h >= 24 ? `${Math.floor(h / 24)} 天 ${h % 24} 小时` : `${h} 小时 ${Math.floor((ms % 3_600_000) / 60_000)} 分`;
}

/** 节点自托管 HTTPS 订阅：Let's Encrypt IP 证书，手机任意网络都能导入与更新 */
function renderRemoteSub(b: ClashBundle | null): string {
  const subs = b?.remote_subscriptions ?? [];
  const url = b?.remote_subscription_url ?? '';
  const primary = subs.find((r) => r.url === url);
  const rows = subs
    .map((r) => {
      const chip = r.status === 'ready' ? 'ok' : r.status === 'failed' ? 'warn' : '';
      return `<div class="remote-sub-row">
          <span class="chip ${chip}">${esc(REMOTE_SUB_LABEL[r.status] ?? r.status)}</span>
          <strong>${esc(r.node_name)}</strong>
          <span class="mono muted small">${esc(r.host)}</span>
          ${r.cert_expires_at ? `<span class="muted small">证书剩余 ${esc(fmtLeft(r.cert_expires_at))}</span>` : ''}
          ${r.detail ? `<div class="remote-sub-detail small ${r.status === 'failed' ? 'warn-text' : 'muted'}">${esc(r.detail)}</div>` : ''}
        </div>`;
    })
    .join('');
  return `
      <div class="panel-head compact"><div><h2>远程订阅（推荐）</h2><p>订阅由节点自己通过 HTTPS 提供，证书是 Let's Encrypt 为节点公网 IP 签发的正式证书；手机在任何网络下都能导入，并可随时「更新订阅」拿到最新节点。Clash Mi / FlClash / Stash / Shadowrocket 均可直接使用</p></div></div>
      ${
        url
          ? `<div class="qr">
              <div class="qr-box">${renderQrSvg(url, 168)}</div>
              <div class="qr-meta">
                <strong>${esc(primary?.node_name ?? '')}</strong>
                <code class="uri">${esc(url)}</code>
                <div class="muted small">地址含订阅令牌（等同节点密钥），请勿外传；该节点释放后地址失效，需在此重新扫码</div>
                <button class="btn sm" id="btn-copy-remote-sub">${icon('copy', 14)} 复制订阅地址</button>
              </div>
            </div>`
          : `<div class="empty-inline">${subs.length ? '正在为节点部署订阅服务并申请证书，通常 1 分钟内完成…' : '暂无运行中的竞价节点'}</div>`
      }
      ${rows ? `<div class="remote-sub-list">${rows}</div>` : ''}
      <div class="panel-actions">
        <button class="btn" id="btn-sync-remote-sub" ${subs.length ? '' : 'disabled'}>${icon('refresh', 14)} 立即同步</button>
        <button class="btn" id="btn-rotate-remote-sub" ${subs.length ? '' : 'disabled'}>${icon('key', 14)} 更换订阅令牌</button>
      </div>
      <div class="divider"></div>`;
}

function renderClash(): string {
  const b = state.clashBundle;
  const links = b?.share_links ?? [];
  const selected = links.find((l) => l.node_id === state.shareNodeId) ?? links[0];
  const tok = state.mobileToken;
  const tokAlive = tok && !tok.consumed && new Date(tok.expires_at).getTime() > Date.now();
  return `
    <section class="panel">
      <div class="panel-head"><div><h2>桌面端 · Clash Verge Rev</h2><p>订阅中的节点直接指向云主机公网 IP，本机只提供订阅文件，不转发任何流量</p></div></div>
      <div class="sub-url mono">${esc(b?.subscription_url ?? '')}</div>
      <div class="panel-actions">
        <a class="btn primary" href="${esc(b?.verge_deep_link ?? '#')}">${icon('bolt', 14)} 导入 Clash Verge Rev</a>
        <button class="btn" id="btn-copy-sub">${icon('copy', 14)} 复制订阅链接</button>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><div><h2>手机端</h2><p>手机直接连接云主机，与电脑是否开机无关</p></div></div>
      ${renderRemoteSub(b)}
      <div class="panel-head compact"><div><h2>单节点扫码</h2></div></div>
      <div class="field-hint client-hint">
        <div><strong>Shadowrocket / Stash / Karing / v2rayNG</strong>：可扫下方单节点二维码（<span class="mono">vless:// hysteria2:// tuic:// ss://</span>）</div>
        <div><strong>Clash Mi / FlClash / Clash Meta / Mihomo 系</strong>：只支持 http(s) 订阅地址，扫单节点二维码会报 “Unsupported scheme”，请用上方「远程订阅」</div>
      </div>
      ${links.length === 0 ? '<div class="empty-inline">暂无运行中的节点</div>' : renderShareBrowser(links, selected)}
      <div class="divider"></div>
      <div class="panel-head compact"><div><h2>局域网一次性订阅</h2><p>远程订阅不可用时的备选：手机与电脑需在同一局域网，90 秒内拉取一次后端口立即关闭。之后客户端「更新订阅」会失败，已导入的配置不受影响，节点变化后重新扫一次即可</p></div></div>
      ${
        tokAlive && tok
          ? `<div class="qr">
              <div class="qr-box">${renderQrSvg(tok.sub_url, 160)}</div>
              <div class="qr-meta">
                <code class="uri">${esc(tok.sub_url)}</code>
                <div class="muted small">过期时间 ${new Date(tok.expires_at).toLocaleTimeString()}</div>
                ${tok.lan_reachable ? '' : `<div class="warn-text small">${icon('warn', 13)} 未检测到局域网网卡，该地址仅本机可访问；Shadowrocket / Stash 可改用上方单节点扫码，Clash 系客户端需连到与电脑相同的 Wi-Fi</div>`}
                <button class="btn sm" id="btn-copy-mobile">${icon('copy', 14)} 复制订阅地址</button>
              </div>
            </div>`
          : ''
      }
      <div class="panel-actions">
        <button class="btn" id="btn-issue-mobile-qr" ${links.length === 0 ? 'disabled' : ''}>${icon('qr', 14)} 生成一次性订阅二维码</button>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><div><h2>配置预览</h2><p>url-test · load-balance · fallback (防竞价回收断流)</p></div></div>
      <pre class="code">${esc(b?.yaml_config_preview ?? '# 暂无节点')}</pre>
    </section>
  `;
}

// ---- billing -------------------------------------------------------------

function renderAuditRow(a: ScuttleAuditEvent): string {
  return `
            <div class="row">
              <span class="status-dot ${a.reclaimed_by_provider ? 'warn' : 'off'}"></span>
              <div class="row-main">
                <strong>${esc(a.node_name)}</strong>
                <span class="muted small">${esc(a.reason)} · ${new Date(a.scuttled_at).toLocaleString()}</span>
                ${a.cloud_error ? `<span class="small warn-text">云端释放失败：${esc(a.cloud_error)}</span>` : ''}
              </div>
              ${a.reclaimed_by_provider ? '<span class="chip warn">厂商回收</span>' : ''}
              ${a.mode === 'spot' ? (a.cloud_cascaded ? '<span class="chip ok">实例已释放</span>' : '<span class="chip warn">需手动释放</span>') : ''}
              ${a.key_shredded ? '<span class="chip ok">密钥已销毁</span>' : ''}
              <span class="mono">${typeof a.final_cost_cny === 'number' ? `¥${a.final_cost_cny.toFixed(4)}` : '—'}</span>
            </div>`;
}

/** 审计面板：搜索 + 分页 + 滚动到底部自动懒加载（数据由 /billing/audits 提供） */
function renderAuditPanel(): string {
  const searching = state.auditQuery.trim() !== '';
  const total = state.billing?.scuttle_audit_total ?? state.auditTotal;
  const loaded = state.auditItems.length;
  let body: string;
  if (state.auditError) {
    body = `<div class="empty-inline warn-text">加载失败：${esc(state.auditError)}</div>`;
  } else if (!state.auditLoaded) {
    body = '<div class="empty-inline">加载中…</div>';
  } else if (loaded === 0) {
    body = `<div class="empty-inline">${searching ? '没有匹配的记录' : '暂无记录'}</div>`;
  } else {
    body = `<div class="rows">${state.auditItems.map(renderAuditRow).join('')}</div>`;
  }
  const more =
    loaded > 0 && loaded < state.auditTotal
      ? `<div class="audit-more" id="audit-sentinel"><button class="btn" id="btn-audit-more" ${state.auditLoading ? 'disabled' : ''}>${state.auditLoading ? '加载中…' : `加载更多（${loaded} / ${state.auditTotal}）`}</button></div>`
      : loaded > AUDIT_PAGE
        ? `<div class="empty-inline">已显示全部 ${loaded} 条</div>`
        : '';
  return `
    <section class="panel">
      <div class="panel-head"><div><h2>销毁与回收审计</h2><p>记录云端释放结果、密钥覆写与替补节点；滚动到底部自动加载更多</p></div></div>
      <div class="audit-search">
        ${icon('search', 14)}
        <input id="audit-q" type="search" placeholder="搜索节点名 / 原因 / 云厂商 / 日期" value="${esc(state.auditQuery)}" autocomplete="off" spellcheck="false" />
        <span class="share-count mono">${searching ? `${state.auditTotal}/${total}` : total}</span>
      </div>
      ${body}
      ${more}
    </section>
`;
}
function renderTerminal(): string {
  const t = state.term;
  const nodes = state.nodes.filter((n) => n.status === 'running' && n.public_ip);
  const sel = nodes.find((n) => n.id === t.nodeId)?.id ?? nodes[0]?.id ?? '';
  const live = t.status === 'open' || t.status === 'connecting';
  const statusText = { idle: '未连接', connecting: '连接中…', open: `已连接 ${t.nodeName}`, closed: '已断开' }[t.status];
  return `
    <section class="panel">
      <div class="panel-head">
        <div><h2>节点终端</h2><p>通过系统 ssh 登录节点（竞价节点的 SSH 端口已在安全组放行；常态节点需自行放行）。窗口大小在连接时确定；全屏程序（vim 等）支持有限。空闲 15 分钟自动断开。</p></div>
      </div>
      <div class="term-bar">
        <select id="term-node" ${live ? 'disabled' : ''}>
          ${nodes.length ? nodes.map((n) => `<option value="${esc(n.id)}" ${n.id === sel ? 'selected' : ''}>${esc(n.name)} · ${esc(n.public_ip)} · ${n.mode === 'spot' ? 'Spot' : 'Static'}</option>`).join('') : '<option value="">没有运行中的节点</option>'}
        </select>
        ${live ? `<button class="btn" id="term-disconnect">${icon('bolt', 14)} 断开</button>` : `<button class="btn" id="term-connect" ${nodes.length ? '' : 'disabled'}>${icon('terminal', 14)} 连接</button>`}
        <span class="term-status ${t.status}">${statusText}</span>
      </div>
      ${t.message ? `<div class="mon-note">${icon('warn', 13)}<span>${esc(t.message)}</span></div>` : ''}
    </section>
    <div class="term-wrap">
      <div id="term-screen" class="term"></div>
      <textarea id="term-input" class="term-input" aria-label="终端输入" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
    </div>
  `;
}

function paintTerminal(): void {
  const el = document.getElementById('term-screen');
  const t = state.term;
  if (!el) return;
  el.innerHTML = t.emu ? t.emu.renderHtml() : '<div class="term-empty">选择节点后点击「连接」</div>';
  // 保持光标所在行可见 (屏幕下方是固定行数的空白，不能直接滚到底)
  const cur = el.querySelector<HTMLElement>('.t-cursor');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

function schedulePaint(): void {
  const t = state.term;
  if (t.paintQueued) return;
  t.paintQueued = true;
  requestAnimationFrame(() => {
    t.paintQueued = false;
    if (state.view === 'terminal') paintTerminal();
  });
}

function termSend(data: string): void {
  const t = state.term;
  if (t.status !== 'open' || !data) return;
  const { sessionId, token } = t;
  t.sending = t.sending.then(async () => {
    try {
      await fetch(`${API_BASE}/terminal/sessions/${sessionId}/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Terminal-Token': token },
        body: JSON.stringify({ data }),
      });
    } catch {
      /* 连接断开由输出流负责提示 */
    }
  });
}

function measureTerminal(): { cols: number; rows: number } {
  const el = document.getElementById('term-screen');
  if (!el) return { cols: 100, rows: 30 };
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  probe.textContent = 'M'.repeat(20);
  el.appendChild(probe);
  const box = probe.getBoundingClientRect();
  const cw = box.width / 20 || 8;
  probe.remove();
  const cs = getComputedStyle(el);
  const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3 || 17;
  const innerW = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 4;
  const innerH = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - 2;
  return {
    cols: Math.max(40, Math.min(240, Math.floor(innerW / cw))),
    rows: Math.max(10, Math.min(100, Math.floor(innerH / lh))),
  };
}

async function termConnect(): Promise<void> {
  const t = state.term;
  const sel = (document.getElementById('term-node') as HTMLSelectElement | null)?.value || t.nodeId;
  if (!sel) return;
  t.nodeId = sel;
  t.status = 'connecting';
  t.message = '';
  renderApp();
  const { cols, rows } = measureTerminal();
  try {
    const r = await api<{ session_id: string; token: string; node_name: string }>('/terminal/sessions', {
      method: 'POST',
      body: JSON.stringify({ node_id: sel, cols, rows }),
    });
    t.sessionId = r.session_id;
    t.token = r.token;
    t.nodeName = r.node_name;
    t.emu = new TerminalEmulator(cols, rows);
    t.status = 'open';
    renderApp();
    document.getElementById('term-input')?.focus();
    void termReadStream(r.session_id, r.token);
  } catch (err) {
    t.status = 'closed';
    t.message = (err as Error).message;
    renderApp();
  }
}

async function termReadStream(sessionId: string, token: string): Promise<void> {
  const t = state.term;
  const ctl = new AbortController();
  t.abort = ctl;
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let exitCode: string | null = null;
  try {
    const resp = await fetch(`${API_BASE}/terminal/sessions/${sessionId}/stream`, { headers: { 'X-Terminal-Token': token }, signal: ctl.signal });
    if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
    const reader = resp.body.getReader();
    const textDecoder = new TextDecoder('utf-8');
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const isExit = frame.startsWith('event: exit');
        const data = frame.split('\n').find((l) => l.startsWith('data: '))?.slice(6) ?? '';
        if (isExit) exitCode = data;
        else if (data && t.emu) {
          const bin = atob(data);
          const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
          t.emu.write(textDecoder.decode(bytes, { stream: true }));
          schedulePaint();
        }
      }
    }
  } catch (err) {
    if ((err as Error).name !== 'AbortError') t.message = `连接中断: ${(err as Error).message}`;
  }
  if (t.sessionId === sessionId) {
    t.status = 'closed';
    if (exitCode !== null && exitCode !== '0') t.message = `会话已结束 (exit ${exitCode})；如果没有任何输出，请确认节点 SSH 端口可达`;
    renderApp();
  }
}

function termDisconnect(): void {
  const t = state.term;
  if (t.sessionId && t.token) {
    void fetch(`${API_BASE}/terminal/sessions/${t.sessionId}`, { method: 'DELETE', headers: { 'X-Terminal-Token': t.token } }).catch(() => undefined);
  }
  t.abort?.abort();
  t.status = 'closed';
  renderApp();
}

function meter(label: string, value: number | null): string {
  const level = value === null ? 'none' : value >= 90 ? 'bad' : value >= 75 ? 'warn' : 'ok';
  return `
    <div class="meter ${level}">
      <div class="meter-top"><span>${label}</span><strong class="mono">${value === null ? '无数据' : `${value.toFixed(1)}%`}</strong></div>
      <div class="meter-bar"><i style="width:${value === null ? 0 : Math.max(2, value)}%"></i></div>
    </div>`;
}

function sparkline(history: MetricSample[], key: 'cpu_pct' | 'mem_pct' | 'disk_pct'): string {
  const vals = history.map((h) => h[key]);
  if (vals.filter((v) => v !== null).length < 2) return '<svg class="spark" viewBox="0 0 120 28"></svg>';
  const step = 120 / Math.max(1, vals.length - 1);
  let d = '';
  vals.forEach((v, i) => {
    if (v === null) return;
    d += `${d ? 'L' : 'M'}${(i * step).toFixed(1)} ${(26 - (Math.min(100, v) / 100) * 24).toFixed(1)}`;
  });
  return `<svg class="spark" viewBox="0 0 120 28" preserveAspectRatio="none"><path d="${d}"/></svg>`;
}

function renderMonitorCard(n: NodeMetricsView): string {
  const l = n.latest;
  return `
    <article class="mon-card ${state.monitorFocusId === n.node_id ? 'is-focus' : ''}" data-mon-node="${esc(n.node_id)}">
      <div class="mon-head">
        <span class="prov-badge ${n.provider}">${PROVIDER_SHORT[n.provider].slice(0, 1)}</span>
        <div class="task-main">
          <div class="task-title"><strong>${esc(n.name)}</strong><span class="chip ${n.mode}">${n.mode === 'spot' ? 'Spot' : 'Static'}</span></div>
          <div class="task-meta">${esc(PROVIDER_SHORT[n.provider])} · ${esc(n.region)} · ${{ cloud: '云监控 API', 'cloud+ssh': '云监控 API + SSH 补采', ssh: 'SSH 采集' }[n.source]}${n.checked_at ? ` · ${relTime(n.checked_at)}` : ''}</div>
        </div>
      </div>
      <div class="mon-meters">
        <div>${meter('CPU', l?.cpu_pct ?? null)}${sparkline(n.history, 'cpu_pct')}</div>
        <div>${meter('内存', l?.mem_pct ?? null)}${sparkline(n.history, 'mem_pct')}</div>
        <div>${meter('磁盘', l?.disk_pct ?? null)}${sparkline(n.history, 'disk_pct')}</div>
      </div>
      ${n.error ? `<div class="mon-note">${icon('warn', 13)}<span>${esc(n.error)}</span></div>` : ''}
    </article>`;
}

function scrollToMonitorNode(): void {
  const id = state.monitorFocusId;
  if (!id) return;
  document.querySelector(`[data-mon-node="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center' });
}

function renderMonitor(): string {
  const nodes = state.metrics?.nodes ?? [];
  const interval = state.metrics?.interval_seconds ?? 60;
  return `
    <section class="panel">
      <div class="panel-head">
        <div><h2>节点监控</h2><p>每 ${interval} 秒采集一次，保留最近 60 次。竞价节点读取云厂商监控（内存和磁盘通常需要实例装有云监控 agent；云端没有时自动通过 SSH 补采，仍取不到才显示「无数据」）；常态节点没有云凭证，通过 SSH 读取 /proc 与 df。</p></div>
        <div class="mon-actions"><button class="btn" id="btn-refresh-metrics">${icon('refresh', 14)} 立即采集</button></div>
      </div>
      ${nodes.length ? '' : '<p class="muted">没有运行中的节点。</p>'}
    </section>
    <div class="mon-grid">${nodes.map(renderMonitorCard).join('')}</div>
  `;
}

function renderBilling(): string {
  const b = state.billing;
  const stats: Array<[string, string]> = [
    ['节点', `${b?.active_spot_nodes ?? 0} Spot · ${b?.active_static_nodes ?? 0} Static`],
    ['燃烧率', `¥${(b?.total_hourly_burn_rate_cny ?? 0).toFixed(3)}/h`],
    ['运行中估算', `¥${(b?.active_accrued_cost_cny ?? 0).toFixed(4)}`],
    ['回收自愈', `${b?.reclaimed_auto_healed_count ?? 0} 次`],
    ['历史估算', `¥${(b?.historical_scuttled_cny ?? 0).toFixed(4)}`],
  ];
  return `
    <div class="stat-grid">
      ${stats.map(([k, v]) => `<div class="stat"><span>${k}</span><strong>${v}</strong></div>`).join('')}
    </div>
    <section class="panel">
      <div class="panel-head"><div><h2>按云厂商</h2><p>费用 = 下单时实时竞价单价 × 运行时长的估算，不含公网流量；实际以云厂商账单为准</p></div></div>
      <table class="table">
        <thead><tr><th>云厂商</th><th>Spot</th><th>Static</th><th>小时费率</th><th>估算费用</th><th>余额</th></tr></thead>
        <tbody>
          ${(b?.providers ?? [])
            .map(
              (p) => `<tr>
                <td><span class="prov-badge ${p.provider}">${PROVIDER_SHORT[p.provider].slice(0, 1)}</span>${PROVIDER_SHORT[p.provider]}</td>
                <td>${p.active_spot_nodes}</td><td>${p.active_static_nodes}</td>
                <td class="mono">¥${p.hourly_burn_cny.toFixed(3)}</td>
                <td class="mono">¥${p.accrued_cost_cny.toFixed(4)}</td>
                <td class="mono">${typeof p.account_balance === 'number' ? `¥${p.account_balance.toFixed(2)}` : '—'}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </section>
    ${renderAuditPanel()}
  `;
}

// ---------------------------------------------------------------------------
// events
// ---------------------------------------------------------------------------

function on<K extends keyof HTMLElementEventMap>(
  selector: string,
  event: K,
  handler: (el: HTMLElement, ev: HTMLElementEventMap[K]) => void
): void {
  document.querySelectorAll<HTMLElement>(selector).forEach((el) => el.addEventListener(event, (ev) => handler(el, ev)));
}

async function guarded(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

function bindEvents(): void {
  on('[data-view]', 'click', (el) => {
    state.view = el.dataset.view as View;
    state.monitorFocusId = '';
    state.confirmPanic = false;
    renderApp();
    if (state.view === 'monitor') void api<MetricsSnapshot>('/metrics').then((m) => { state.metrics = m; renderApp(); }).catch(() => undefined);
  });

  on('#btn-new-task', 'click', () => focusComposer());

  // 节点卡片快捷入口：跳到监控页并定位到该节点 / 打开终端并直接 SSH 连接
  for (const sel of ['[data-open-monitor]', '[data-open-ssh]']) {
    on(sel, 'keydown', (el, ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        el.click();
      }
    });
  }
  on('[data-open-monitor]', 'click', (el) => {
    state.monitorFocusId = el.dataset.openMonitor ?? '';
    state.view = 'monitor';
    state.confirmPanic = false;
    renderApp();
    scrollToMonitorNode();
    void api<MetricsSnapshot>('/metrics')
      .then((m) => {
        state.metrics = m;
        renderApp();
        scrollToMonitorNode();
      })
      .catch(() => undefined);
  });
  on('[data-open-ssh]', 'click', (el) => {
    const id = el.dataset.openSsh ?? '';
    const t = state.term;
    state.view = 'terminal';
    state.confirmPanic = false;
    if (t.status === 'open' || t.status === 'connecting') {
      renderApp();
      if (t.nodeId !== id) toast('终端已连接其他节点，请先断开再连接', 'error');
      return;
    }
    t.nodeId = id;
    void termConnect();
  });

  // 审计列表：搜索（防抖后从头加载）、手动加载更多、滚动到底部懒加载
  on('#audit-q', 'input', (el) => {
    state.auditQuery = (el as HTMLInputElement).value;
    window.clearTimeout(auditTimer);
    auditTimer = window.setTimeout(() => void loadAudits({ reset: true }), 300);
  });
  on('#btn-audit-more', 'click', () => void loadAudits());
  auditObserver?.disconnect();
  auditObserver = null;
  const sentinel = document.getElementById('audit-sentinel');
  if (sentinel && 'IntersectionObserver' in window) {
    auditObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadAudits();
      },
      { root: document.querySelector('.content'), rootMargin: '0px 0px 160px 0px' }
    );
    auditObserver.observe(sentinel);
  }

  on('#btn-theme', 'click', () => {
    state.theme = state.theme === 'system' ? 'dark' : state.theme === 'dark' ? 'light' : 'system';
    localStorage.setItem('noship-theme', state.theme);
    applyTheme();
    renderApp();
  });

  on('#btn-panic', 'click', () => {
    if (!state.confirmPanic) {
      state.confirmPanic = true;
      renderApp();
      window.setTimeout(() => {
        state.confirmPanic = false;
        renderApp();
      }, 3000);
      return;
    }
    state.confirmPanic = false;
    state.busy = true;
    renderApp();
    void guarded(async () => {
      const res = await api<{ scuttled_count: number; failed: Array<{ name: string; error: string }> }>('/nodes/scuttle-all', { method: 'POST' });
      if (res.failed.length) {
        toast(`已销毁 ${res.scuttled_count} 个节点；${res.failed.length} 个云端释放失败已保留：${res.failed[0].error}`, 'error');
      } else {
        toast(`已释放云端实例并销毁 ${res.scuttled_count} 个节点的密钥`);
      }
      await refreshAll();
    }).finally(() => {
      state.busy = false;
      renderApp();
    });
  });

  // launch panel
  on('#c-provider', 'change', (el) => {
    state.provider = (el as HTMLSelectElement).value as CloudProviderType;
    syncCredentialSelection();
    state.region = DEFAULT_REGION[state.provider];
    state.instanceType = '';
    state.customTypeMode = false;
    state.customType = '';
    state.customQuote = null;
    void loadInstanceTypes();
    if (!state.regions[state.provider]) void loadRegions(state.provider);
    else syncRegionSelection();
    renderApp();
  });
  on('#c-cred', 'change', (el) => {
    state.credentialId = (el as HTMLSelectElement).value;
    void loadRegions(state.provider);
    renderApp();
  });
  on('#c-refresh-regions', 'click', () => void loadRegions(state.provider, true));
  on('#c-refresh-types', 'click', () => void loadInstanceTypes(state.customTypeMode ? state.customType.trim() : '', true));
  on('#c-region', 'change', (el) => {
    state.region = (el as HTMLSelectElement).value;
    state.instanceType = '';
    void loadInstanceTypes(state.customTypeMode ? state.customType.trim() : '');
    renderApp();
  });
  on('#c-type', 'change', (el) => {
    const v = (el as HTMLSelectElement).value;
    if (v === '__custom') {
      state.customType = state.customType || effectiveInstanceType();
      state.customTypeMode = true;
      renderApp();
      const input = document.getElementById('c-type-custom') as HTMLInputElement | null;
      input?.focus();
      input?.select();
      if (state.customType) void loadInstanceTypes(state.customType.trim());
      return;
    }
    state.instanceType = v;
    renderApp();
  });
  on('#c-type-custom', 'input', (el) => {
    state.customType = (el as HTMLInputElement).value;
  });
  on('#c-type-custom', 'change', (el) => {
    state.customType = (el as HTMLInputElement).value.trim();
    if (state.customType) void loadInstanceTypes(state.customType);
    else renderApp();
  });
  on('#c-type-custom', 'keydown', (el, ev) => {
    if ((ev as KeyboardEvent).key === 'Enter') (el as HTMLInputElement).blur();
  });
  on('#c-type-reset', 'click', () => {
    state.customTypeMode = false;
    state.customQuote = null;
    renderApp();
  });
  on('#c-protocol', 'change', (el) => {
    state.protocol = (el as HTMLSelectElement).value as ProtocolStandard;
    renderApp();
  });
  on('#c-ttl', 'change', (el) => {
    state.ttl = Number((el as HTMLSelectElement).value) || 7200;
    renderApp();
  });
  const syncLaunchCli = (): void => {
    const cli = document.getElementById('launch-cli');
    if (cli) cli.textContent = launchCli();
  };
  on('#c-count', 'input', (el) => {
    const n = Number((el as HTMLInputElement).value);
    if (n >= 1 && n <= 10) state.count = n;
    syncLaunchCli();
  });
  on('#c-budget', 'input', (el) => {
    const n = Number((el as HTMLInputElement).value);
    if (n >= 1) state.budget = n;
    syncLaunchCli();
  });
  on('#c-count', 'change', (el) => {
    state.count = Math.max(1, Math.min(10, Number((el as HTMLInputElement).value) || 1));
    renderApp();
  });
  on('#c-budget', 'change', (el) => {
    state.budget = Math.max(1, Number((el as HTMLInputElement).value) || 5);
    renderApp();
  });
  on('#c-auto', 'change', (el) => {
    state.autoReplenish = (el as HTMLInputElement).checked;
    renderApp();
  });
  on('#c-copy-cli', 'click', () => {
    void navigator.clipboard.writeText(launchCli()).then(() => toast('已复制等价 CLI 命令'));
  });
  on('#c-toggle', 'click', () => {
    state.launchOpen = !state.launchOpen;
    renderApp();
  });
  on('#c-launch', 'click', () => void launchSpot());

  // task cards
  on('[data-toggle-node]', 'click', (el, ev) => {
    if ((ev.target as HTMLElement).closest('[data-open-monitor],[data-open-ssh]')) return;
    const id = el.dataset.toggleNode ?? '';
    state.expandedNodeId = state.expandedNodeId === id ? '' : id;
    state.renewMenuId = '';
    renderApp();
  });
  on('[data-renew-toggle]', 'click', (el, ev) => {
    ev.stopPropagation();
    const id = el.dataset.renewToggle ?? '';
    state.renewMenuId = state.renewMenuId === id ? '' : id;
    renderApp();
  });
  on('[data-renew]', 'click', (el, ev) => {
    ev.stopPropagation();
    const nodeId = el.dataset.renew ?? '';
    const add = Number(el.dataset.seconds) || 3600;
    state.renewMenuId = '';
    state.extendingId = nodeId;
    state.extendResult = null;
    renderApp();
    void (async () => {
      const finish = (ok: boolean, msg: string): void => {
        const result = { id: nodeId, ok, msg };
        state.extendResult = result;
        window.setTimeout(() => {
          if (state.extendResult === result) {
            state.extendResult = null;
            renderApp();
          }
        }, 15000);
      };
      try {
        const node = await api<NodePublicView>(`/nodes/${encodeURIComponent(nodeId)}/extend`, {
          method: 'POST',
          body: JSON.stringify({ add_seconds: add }),
        });
        const msg = `续期成功：已延长 ${ttlLabel(add)}，剩余 ${formatTTL(node.remaining_ttl_seconds)}`;
        finish(true, msg);
        toast(`${node.name} ${msg}`, 'info', 6500);
      } catch (err) {
        const msg = `续期失败：${(err as Error).message}`;
        finish(false, msg);
        toast(msg, 'error', 9000);
      } finally {
        state.extendingId = '';
      }
      await refreshAll().catch(() => undefined);
      renderApp();
    })();
  });
  on('[data-scuttle]', 'click', (el) => {
    const nodeId = el.dataset.scuttle ?? '';
    void guarded(async () => {
      try {
        await api(`/nodes/${encodeURIComponent(nodeId)}/scuttle`, { method: 'POST' });
        toast('云端实例已释放，节点密钥已覆写销毁');
      } catch (err) {
        const msg = (err as Error).message;
        if (!window.confirm(`${msg}\n\n是否仍从本地移除该节点？(云端实例需你到控制台手动释放，否则会继续计费)`)) throw err;
        await api(`/nodes/${encodeURIComponent(nodeId)}/scuttle?force=1`, { method: 'POST' });
        toast('已从本地移除；请到云控制台手动释放实例', 'error');
      }
      state.expandedNodeId = '';
      await refreshAll();
    });
  });

  // static
  on('#btn-onboard-static', 'click', () => {
    const v = (id: string): string => (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
    const ipEl = document.getElementById('static-ip') as HTMLInputElement | null;
    const keyEl = document.getElementById('static-ssh-key') as HTMLTextAreaElement | null;
    if (!ipEl?.value || !keyEl?.value) {
      toast('请填写主机 IP 与 PEM 私钥（不支持密码登录）', 'error');
      return;
    }
    const body = JSON.stringify({
      name: v('static-name') || 'Static-Node',
      provider: v('static-provider') || 'aliyun',
      region: v('static-region'),
      ip: ipEl.value,
      ssh_port: Number(v('static-ssh-port')) || 22,
      ssh_user: v('static-ssh-user') || 'root',
      ssh_private_key: keyEl.value,
      protocol: v('static-protocol') || 'vless-reality',
      monthly_fee_cny: Number(v('static-monthly-fee')) || 0,
    });
    ipEl.value = '';
    keyEl.value = '';
    void guarded(async () => {
      const node = await api<NodePublicView>('/nodes/static', { method: 'POST', body });
      toast(`已部署并纳管 ${node.name}，远端密钥已轮换`);
      state.view = 'tasks';
      await refreshAll();
    });
  });

  // vault
  const syncCredCli = (): void => {
    const val = (id: string): string => (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
    const cli = document.getElementById('cred-cli');
    if (!cli) return;
    const provider = (val('cred-provider') || 'aliyun') as CloudProviderType;
    cli.textContent = credCliCommand(provider, val('cred-region'), val('cred-alias'));
  };
  on('#cred-provider', 'change', (el) => {
    const region = document.getElementById('cred-region') as HTMLInputElement | null;
    if (region) region.value = DEFAULT_REGION[(el as HTMLSelectElement).value as CloudProviderType];
    syncCredCli();
  });
  on('#cred-region', 'input', syncCredCli);
  on('#cred-alias', 'input', syncCredCli);
  on('#btn-save-cred', 'click', () => {
    const v = (id: string): string => (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';
    const akEl = document.getElementById('cred-ak') as HTMLInputElement | null;
    const skEl = document.getElementById('cred-sk') as HTMLInputElement | null;
    if (!akEl?.value || !skEl?.value) {
      toast('请填写 AccessKey 与 SecretKey', 'error');
      return;
    }
    const provider = (v('cred-provider') || 'aliyun') as CloudProviderType;
    const body = JSON.stringify({
      provider,
      alias: v('cred-alias') || `${PROVIDER_SHORT[provider]}-主账号`,
      default_region: v('cred-region') || DEFAULT_REGION[provider],
      access_key: akEl.value,
      secret_key: skEl.value,
    });
    akEl.value = '';
    skEl.value = '';
    void guarded(async () => {
      const view = await api<CredentialView>('/credentials', { method: 'POST', body });
      toast(
        typeof view.account_balance === 'number'
          ? `凭证 ${view.alias} 校验通过，可用余额 ¥${view.account_balance.toFixed(2)}`
          : `凭证 ${view.alias} 校验通过；余额查询失败: ${view.balance_error ?? '未知原因'}`
      );
      state.provider = provider;
      state.credentialId = view.id;
      await refreshAll();
    });
  });
  on('[data-refresh-balance]', 'click', (el) => {
    const id = el.dataset.refreshBalance ?? '';
    void guarded(async () => {
      const view = await api<CredentialView>(`/credentials/${encodeURIComponent(id)}/balance`, { method: 'POST' });
      toast(typeof view.account_balance === 'number' ? `${view.alias} 可用余额 ¥${view.account_balance.toFixed(2)}` : `余额查询失败: ${view.balance_error ?? '未知原因'}`, typeof view.account_balance === 'number' ? 'info' : 'error');
      await refreshAll();
    });
  });
  on('[data-shred-cred]', 'click', (el) => {
    const id = el.dataset.shredCred ?? '';
    void guarded(async () => {
      await api(`/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast('凭证已覆写擦除');
      await refreshAll();
    });
  });

  // clash
  on('#btn-copy-sub', 'click', () => {
    if (state.clashBundle?.subscription_url) {
      void navigator.clipboard.writeText(state.clashBundle.subscription_url).then(() => toast('已复制订阅链接'));
    }
  });
  on('[data-share-node]', 'click', (el) => {
    selectShareNode(el.dataset.shareNode ?? '');
  });
  // 只在 DOM 上显隐，不整体重绘，保证输入不卡顿；state 中保存搜索词供 3 秒轮询重绘时恢复
  on('#share-filter', 'input', (el) => {
    state.shareFilter = (el as HTMLInputElement).value;
    const items = [...document.querySelectorAll<HTMLElement>('.share-item')];
    let shown = 0;
    for (const item of items) {
      const ok = shareMatches(item.dataset.search ?? '', state.shareFilter);
      item.hidden = !ok;
      if (ok) shown++;
    }
    const count = document.getElementById('share-count');
    if (count) count.textContent = state.shareFilter.trim() ? `${shown}/${items.length}` : String(items.length);
    const none = document.getElementById('share-none');
    if (none) none.hidden = shown > 0;
  });
  on('#share-filter', 'keydown', (_el, ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp' && ev.key !== 'Enter') return;
    const visible = [...document.querySelectorAll<HTMLElement>('.share-item:not([hidden])')];
    if (!visible.length) return;
    ev.preventDefault();
    const cur = visible.findIndex((i) => i.classList.contains('active'));
    let next = 0;
    if (ev.key === 'ArrowDown') next = cur < 0 ? 0 : Math.min(cur + 1, visible.length - 1);
    else if (ev.key === 'ArrowUp') next = cur < 0 ? 0 : Math.max(cur - 1, 0);
    else next = cur < 0 ? 0 : cur;
    selectShareNode(visible[next].dataset.shareNode ?? '');
  });
  on('#btn-copy-share', 'click', () => {
    const links = state.clashBundle?.share_links ?? [];
    const sel = links.find((l) => l.node_id === state.shareNodeId) ?? links[0];
    if (sel) void navigator.clipboard.writeText(sel.uri).then(() => toast('已复制节点分享链接'));
  });
  on('#btn-copy-remote-sub', 'click', () => {
    const url = state.clashBundle?.remote_subscription_url;
    if (url) void navigator.clipboard.writeText(url).then(() => toast('已复制远程订阅地址'));
  });
  on('#term-connect', 'click', () => void termConnect());
  on('#term-disconnect', 'click', () => termDisconnect());
  on('#term-node', 'change', (el) => {
    state.term.nodeId = (el as HTMLSelectElement).value;
  });
  on('#term-screen', 'click', () => document.getElementById('term-input')?.focus());
  on('#term-input', 'keydown', (el, ev) => {
    const kev = ev as KeyboardEvent;
    if (kev.isComposing || kev.key === 'Process') return;
    const seq = keyToSequence(kev);
    if (seq !== null) {
      kev.preventDefault();
      termSend(seq);
    }
  });
  const flushTermInput = (el: HTMLElement, ev: Event): void => {
    if ((ev as InputEvent).isComposing) return;
    const ta = el as HTMLTextAreaElement;
    if (!ta.value) return;
    termSend(ta.value);
    ta.value = '';
  };
  on('#term-input', 'input', flushTermInput);
  on('#term-input', 'compositionend', flushTermInput);
  on('#btn-refresh-metrics', 'click', (el) => {
    void guarded(async () => {
      (el as HTMLButtonElement).disabled = true;
      el.innerHTML = `${icon('refresh', 14)} 采集中…`;
      state.metrics = await api<MetricsSnapshot>('/metrics/refresh', { method: 'POST' });
      renderApp();
    });
  });
  on('#btn-sync-remote-sub', 'click', (el) => {
    void guarded(async () => {
      (el as HTMLButtonElement).disabled = true;
      el.innerHTML = `${icon('refresh', 14)} 同步中…`;
      state.clashBundle = await api<ClashBundle>('/clash/remote-sub/sync', { method: 'POST' });
      const failed = state.clashBundle.remote_subscriptions.filter((r) => r.status === 'failed').length;
      toast(failed ? `${failed} 个节点同步失败，详见列表` : '已同步到全部节点', failed ? 'error' : 'info');
      renderApp();
    });
  });
  on('#btn-rotate-remote-sub', 'click', () => {
    if (!window.confirm('更换订阅令牌后，旧的远程订阅地址立即失效，手机需重新扫码导入。继续？')) return;
    void guarded(async () => {
      state.clashBundle = await api<ClashBundle>('/clash/remote-sub/rotate', { method: 'POST' });
      toast('已更换订阅令牌，请重新扫码');
      renderApp();
    });
  });
  on('#btn-copy-mobile', 'click', () => {
    if (state.mobileToken?.sub_url) {
      void navigator.clipboard.writeText(state.mobileToken.sub_url).then(() => toast('已复制一次性订阅链接'));
    }
  });
  on('#btn-issue-mobile-qr', 'click', () => {
    void guarded(async () => {
      state.mobileToken = await api<OneTimeMobileToken>('/clash/mobile-token', { method: 'POST' });
      toast(state.mobileToken.lan_reachable ? '已生成 90 秒一次性订阅，请用手机扫码' : '未检测到局域网网卡，建议使用单节点扫码', state.mobileToken.lan_reachable ? 'info' : 'error');
      renderApp();
    });
  });
}

function focusComposer(): void {
  if (state.view !== 'tasks' || !state.launchOpen) {
    state.view = 'tasks';
    state.launchOpen = true;
    renderApp();
  }
  const scroller = document.querySelector('.content');
  if (scroller) scroller.scrollTop = 0;
  const el = document.getElementById('c-region') as HTMLSelectElement | null;
  el?.focus();
  document.querySelector('.launch')?.classList.add('pulse');
  window.setTimeout(() => document.querySelector('.launch')?.classList.remove('pulse'), 900);
}

function selectShareNode(nodeId: string): void {
  state.shareNodeId = nodeId;
  renderApp();
  document.querySelector('.share-item.active')?.scrollIntoView({ block: 'nearest' });
}

async function launchSpot(): Promise<void> {
  if (!state.credentialId) {
    toast(`请先录入${PROVIDER_SHORT[state.provider]}凭证`, 'error');
    state.view = 'vault';
    renderApp();
    return;
  }
  state.busy = true;
  renderApp();
  await guarded(async () => {
    const res = await api<{ nodes: NodePublicView[]; errors: string[] }>('/nodes/spot', {
      method: 'POST',
      body: JSON.stringify({
        credential_id: state.credentialId,
        region: state.region,
        instance_type: effectiveInstanceType(),
        count: state.count,
        protocol: state.protocol,
        ttl_seconds: state.ttl,
        max_budget_cny: state.budget,
        auto_replenish_on_reclaim: state.autoReplenish,
        name_prefix: `NoShip-${state.provider.toUpperCase()}`,
      }),
    });
    if (res.errors.length) toast(`已下单 ${res.nodes.length} 台，其余失败：${res.errors[0]}`, 'error');
    else toast(`已向云厂商下单 ${res.nodes.length} 台竞价实例，正在分配 IP 并部署 sing-box`);
    state.launchOpen = false;
    await refreshAll();
  });
  state.busy = false;
  renderApp();
}

document.addEventListener('click', (ev) => {
  if (state.renewMenuId && !(ev.target as Element | null)?.closest('.task-renew')) {
    state.renewMenuId = '';
    renderApp();
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && state.renewMenuId) {
    state.renewMenuId = '';
    renderApp();
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    focusComposer();
  }
});

document.addEventListener('DOMContentLoaded', () => {
  if (new URLSearchParams(location.search).get('shell') === 'mac') {
    document.documentElement.classList.add('shell-mac');
  }
  applyTheme();
  renderApp();
  void refreshAll();
  // 每 3 秒同步 CLI / AI Skill 创建或销毁的任务；聚焦在表单控件或下拉展开时跳过，避免打断输入
  window.setInterval(() => {
    const active = document.activeElement?.tagName;
    if (state.busy || active === 'SELECT') return;
    // 终端打开时不整页重绘，避免打断输入；离开终端页或断开后恢复
    if (state.view === 'terminal' && state.term.status === 'open') return;
    void refreshAll();
  }, 3000);
});
