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
import { LANG_PREFS, LANG_STORAGE_KEY, getLang, localeOf, parsePref, resolveLang, setLang, t, type LangPref } from './i18n.js';
import { THEMES, THEME_LABEL_KEYS, THEME_STORAGE_KEY, THEME_TONES, parseTheme, resolveSkin, type ThemePref } from './themes.js';

type View = 'tasks' | 'static' | 'monitor' | 'terminal' | 'vault' | 'clash' | 'billing';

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
  /** 皮肤菜单是否展开 */
  skinMenuOpen: boolean;
  /** 界面语言偏好：跟随系统 / zh-CN / en，与主题一样存 localStorage */
  langPref: LangPref;
}

const API_BASE = '/api/v1';
const PROVIDERS: CloudProviderType[] = ['aliyun', 'tencent', 'volcengine'];
function providerName(p: CloudProviderType): string {
  return { aliyun: t('provider.aliyun'), tencent: t('provider.tencent'), volcengine: t('provider.volcengine') }[p];
}
const DEFAULT_REGION: Record<CloudProviderType, string> = {
  aliyun: 'cn-hongkong',
  tencent: 'ap-hongkong',
  volcengine: 'cn-hongkong',
};
function protocols(): Array<{ id: ProtocolStandard; label: string; hint: string }> {
  return [
    { id: 'vless-reality', label: 'VLESS Reality', hint: t('protocol.hint.vless-reality') },
    { id: 'hysteria2', label: 'Hysteria 2', hint: t('protocol.hint.hysteria2') },
    { id: 'tuic-v5', label: 'TUIC v5', hint: t('protocol.hint.tuic-v5') },
    { id: 'ss-2022', label: 'Shadowsocks 2022', hint: 'blake3-aes-256-gcm' },
  ];
}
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
  theme: parseTheme(localStorage.getItem(THEME_STORAGE_KEY)),
  skinMenuOpen: false,
  langPref: parsePref(localStorage.getItem(LANG_STORAGE_KEY)),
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
    state.toasts = state.toasts.filter((item) => item.id !== id);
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
  if (seconds <= 0) return t('ttl.permanent');
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function money(v: number | null | undefined, digits = 3): string {
  return typeof v === 'number' ? `¥${v.toFixed(digits)}` : '—';
}

function ttlLabel(seconds: number): string {
  return seconds >= 86400 ? t('ttl.days', { n: seconds / 86400 }) : t('ttl.hours', { n: seconds / 3600 });
}

function relTime(iso: string): string {
  const diff = Math.max(0, Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return t('rel.now');
  if (diff < 3600) return t('rel.minutes', { n: Math.floor(diff / 60) });
  if (diff < 86400) return t('rel.hours', { n: Math.floor(diff / 3600) });
  return t('rel.days', { n: Math.floor(diff / 86400) });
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

const systemLightQuery = window.matchMedia('(prefers-color-scheme: light)');

/** 应用皮肤：在 <html> 上写 data-theme（具体皮肤）与 data-tone（明暗基调）；跟随系统时按系统明暗选 dark / light */
function applyTheme(): void {
  const root = document.documentElement;
  const skin = resolveSkin(state.theme, systemLightQuery.matches);
  root.setAttribute('data-theme', skin);
  root.setAttribute('data-tone', THEME_TONES[skin]);
}

systemLightQuery.addEventListener('change', () => {
  if (state.theme === 'system') applyTheme();
});

/** 应用界面语言：更新 <html lang>，并通知桌面端原生壳（macOS 菜单栏 / Windows 托盘）同步语言 */
function applyLanguage(): void {
  setLang(resolveLang(state.langPref, navigator.language));
  document.documentElement.lang = getLang();
  const shell = (window as unknown as {
    webkit?: { messageHandlers?: Record<string, { postMessage: (msg: unknown) => void }> };
    chrome?: { webview?: { postMessage: (msg: unknown) => void } };
  });
  try {
    const message = { type: 'language', lang: getLang() };
    if (shell?.webkit?.messageHandlers?.noship) shell.webkit.messageHandlers.noship.postMessage(message);
    else shell?.chrome?.webview?.postMessage(message);
  } catch {
    /* 浏览器或独立运行时没有原生壳通道 */
  }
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
  return q.cpu > 0 ? `${q.cpu}C${q.memory_gb}G` : t('node.specUnknown');
}

function priceLabel(q: SpotQuote): string {
  if (q.stock_status === 'sold_out') return t('node.soldOut');
  return typeof q.spot_hourly_price_cny === 'number' ? `¥${q.spot_hourly_price_cny}/h` : t('node.priceUnknown');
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
      if (r.error) toast(t('region.fetchFailed', { error: r.error }), 'error');
      else toast(t('region.fetched', { provider: providerName(provider), n: r.regions.length }));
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
    if (seq === auditSeq) state.auditError = (err as Error).message || t('common.loading');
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
        ${state.view === 'terminal' ? '' : '<div class="skin-artwork" aria-hidden="true"></div>'}
        <div class="content${state.view === 'terminal' ? ' term-page' : ''}">
          ${!state.daemonOnline && state.loadedOnce ? `<div class="banner danger">${icon('warn')} ${t('banner.offline')}</div>` : ''}
          ${renderView()}
        </div>
      </main>
    </div>
    <div class="toasts">
      ${state.toasts.map((item) => `<div class="toast ${item.type}">${item.type === 'error' ? icon('warn') : icon('shield')}<span>${esc(item.msg)}</span></div>`).join('')}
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
    { id: 'tasks', label: t('nav.tasks'), icon: 'tasks', count: state.nodes.length, alert: attention > 0 },
    { id: 'static', label: t('nav.static'), icon: 'server' },
    { id: 'monitor', label: t('nav.monitor'), icon: 'pulse' },
    { id: 'terminal', label: t('nav.terminal'), icon: 'terminal' },
    { id: 'vault', label: t('nav.vault'), icon: 'key', count: state.credentials.length },
    { id: 'clash', label: t('nav.clash'), icon: 'link' },
    { id: 'billing', label: t('nav.billing'), icon: 'chart' },
  ];
  const themeText = t(THEME_LABEL_KEYS[state.theme]);
  const skinSwatch = (id: ThemePref): string => (id === 'system' ? icon('monitor', 14) : `<i class="skin-dot" data-theme="${id}"></i>`);
  const skinMenu = state.skinMenuOpen
    ? `<div class="skin-menu" role="menu" aria-label="${t('theme.menu')}">
        ${THEMES.map(
          (id) =>
            `<button role="menuitemradio" aria-checked="${state.theme === id}" class="${state.theme === id ? 'active' : ''}" data-skin="${id}">${skinSwatch(id)}<span>${t(THEME_LABEL_KEYS[id])}</span></button>`
        ).join('')}
      </div>`
    : '';
  const langText = t(state.langPref === 'system' ? 'lang.system' : state.langPref === 'zh-CN' ? 'lang.zh' : 'lang.en');
  return `
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-text">
          <div class="brand-name">No-Ship</div>
          <div class="brand-sub">${esc(t('brand.sub', { version: state.status?.version ?? 'v2' }))}</div>
        </div>
      </div>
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
          <div class="foot-row"><span class="dot ${state.daemonOnline ? 'ok' : 'bad'}"></span><span>${state.daemonOnline ? t('sidebar.chamberLocked') : t('sidebar.offline')}</span></div>
          <div class="foot-fp" title="${t('sidebar.fingerprint')}">${esc(state.status?.hardware_fingerprint ?? '—')}</div>
          <div class="foot-row muted"><span>${t('common.burnRate')}</span><strong class="mono">¥${burn.toFixed(3)}/h</strong></div>
        </div>
        <div class="foot-actions">
          <div class="skin-wrap">
            <button class="ghost-btn" id="btn-theme" aria-haspopup="menu" aria-expanded="${state.skinMenuOpen}" title="${t('theme.title', { theme: themeText })}">${skinSwatch(state.theme)}<span>${themeText}</span></button>
            ${skinMenu}
          </div>
          <button class="ghost-btn" id="btn-lang" title="${t('lang.title', { lang: langText })}">${icon('globe')}<span>${langText}</span></button>
          <button class="ghost-btn danger ${state.confirmPanic ? 'armed' : ''}" id="btn-panic" ${state.nodes.length === 0 || state.busy ? 'disabled' : ''} title="${t('panic.title')}">
            ${icon('bolt')}<span>${state.confirmPanic ? t('panic.confirm') : t('panic.label')}</span>
          </button>
        </div>
      </div>
    </aside>
  `;
}

function renderHeader(): string {
  const titles: Record<View, [string, string]> = {
    tasks: [t('nav.tasks'), t('header.tasks.sub')],
    static: [t('nav.static'), t('header.static.sub')],
    terminal: [t('nav.terminal'), t('header.terminal.sub')],
    monitor: [t('nav.monitor'), t('header.monitor.sub')],
    vault: [t('nav.vault'), t('header.vault.sub')],
    clash: [t('nav.clash'), t('header.clash.sub')],
    billing: [t('nav.billing'), t('header.billing.sub')],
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
        <div class="hstat"><span>${t('common.running')}</span><strong>${state.nodes.length}</strong></div>
        <div class="hstat"><span>${t('common.reclaimWarnings')}</span><strong class="${(b?.reclaim_warnings_count ?? 0) > 0 ? 'warn' : ''}">${b?.reclaim_warnings_count ?? 0}</strong></div>
        <div class="hstat"><span>${t('common.autoHealed')}</span><strong>${b?.reclaimed_auto_healed_count ?? 0}</strong></div>
        <div class="hstat" title="${t('common.estimateTitle')}"><span>${t('common.estimatedCost')}</span><strong class="mono">¥${(b?.active_accrued_cost_cny ?? 0).toFixed(3)}</strong></div>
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
        <h2>${t('tasks.emptyTitle')}</h2>
        <p>${t('tasks.emptyBody')}</p>
      </div>
    `;
  }

  return `
    ${renderLaunchPanel()}
    ${attention.length ? `<div class="group-label warn">${icon('warn', 14)} ${t('tasks.attention')} <span>${attention.length}</span></div>${attention.map(renderTaskCard).join('')}` : ''}
    ${running.length ? `<div class="group-label">${t('common.running')} <span>${running.length}</span></div>${running.map(renderTaskCard).join('')}` : ''}
  `;
}

function renderTaskCard(n: NodePublicView): string {
  const warn = n.reclaim_status === 'reclaim_warning' || n.status === 'failed';
  const expanded = state.expandedNodeId === n.id;
  const statusChip: Record<string, string> = {
    provisioning: t('node.status.provisioning'),
    booting: t('node.status.booting'),
    failed: t('node.status.failed'),
    running: '',
  };
  const proto = protocols().find((p) => p.id === n.protocol)?.label ?? n.protocol;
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
            ${esc(providerName(n.provider))} · ${esc(n.region)} · ${esc(n.instance_type)} · ${esc(proto)} · ${relTime(n.created_at)}
          </div>
          ${
            n.status === 'running' && n.public_ip
              ? `<div class="task-quick">
            <span class="btn sm" role="button" tabindex="0" data-open-monitor="${esc(n.id)}" title="${t('node.monitorTitle')}">${icon('pulse', 14)} ${t('node.monitor')}</span>
            <span class="btn sm" role="button" tabindex="0" data-open-ssh="${esc(n.id)}" title="${t('node.sshTitle')}">${icon('terminal', 14)} SSH</span>
          </div>`
              : ''
          }
          ${n.reclaim_status === 'reclaim_warning' && n.reclaim_notice ? `<div class="task-notice">${icon('warn', 13)} ${esc(n.reclaim_notice)}</div>` : ''}
          ${result ? `<div class="extend-result ${result.ok ? 'ok' : 'err'}" role="status">${icon(result.ok ? 'shield' : 'warn', 13)}<span>${esc(result.msg)}</span></div>` : ''}
          ${n.status !== 'running' && n.status_detail ? `<div class="task-notice ${n.status === 'failed' ? '' : 'info'}">${icon(n.status === 'failed' ? 'warn' : 'refresh', 13)} ${esc(n.status_detail)}</div>` : ''}
        </div>
        <div class="task-kpis">
          <div title="${t('node.latencyTitle')}"><span>${t('node.latency')}</span><strong>${typeof n.latency_ms === 'number' ? `${n.latency_ms}<small>ms</small>` : '—'}</strong></div>
          <div title="${t('node.estimateTitle')}"><span>${t('common.estimatedCost')}</span><strong class="mono">${money(n.accrued_cost_cny)}</strong></div>
          <div><span>${t('node.remaining')}</span><strong>${formatTTL(n.remaining_ttl_seconds)}</strong></div>
        </div>
        <span class="caret">${icon('chevron', 14)}</span>
      </button>
      ${
        renewable
          ? `<div class="task-renew">
        <button class="btn sm" data-renew-toggle="${esc(n.id)}" ${renewing ? 'disabled' : ''} aria-haspopup="menu" aria-expanded="${state.renewMenuId === n.id}" title="${t('node.renewTitle')}">${icon('refresh', 14)}<span>${renewing ? t('node.renewing') : t('node.renew')}</span></button>
        ${
          state.renewMenuId === n.id && !renewing
            ? `<div class="renew-menu" role="menu">${TTL_OPTIONS.map((opt) => `<button role="menuitem" data-renew="${esc(n.id)}" data-seconds="${opt}">+${ttlLabel(opt)}</button>`).join('')}</div>`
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
            <div><dt>${t('common.publicIp')}</dt><dd class="mono">${esc(n.public_ip || t('node.ipPending'))}</dd></div>
            <div><dt>${t('node.endpoint')}</dt><dd class="mono">${esc(n.endpoint || '—')}</dd></div>
            <div><dt>${t('node.sshFingerprint')}</dt><dd class="mono">${esc(n.ssh_key_fingerprint.slice(0, 28))}…</dd></div>
            <div><dt>${t('node.instanceId')}</dt><dd class="mono">${esc(n.cloud_instance_id)}</dd></div>
            <div><dt>${t('node.traffic')}</dt><dd class="muted">— <small>${t('node.trafficNone')}</small></dd></div>
            <div><dt>${t('node.rate')}</dt><dd class="mono">${typeof n.spot_hourly_price_cny === 'number' ? `¥${n.spot_hourly_price_cny}/h` : '—'}${typeof n.traffic_price_per_gb_cny === 'number' ? ` · ¥${n.traffic_price_per_gb_cny}/GB` : ' · ' + t('node.trafficByProvider')}</dd></div>
            <div><dt>${t('node.security')}</dt><dd>${n.password_auth_disabled ? t('node.passwordDisabled') : '—'} · ${n.key_rotated ? t('node.keyRotated') : '—'}</dd></div>
            <div><dt>${t('node.reclaimPolicy')}</dt><dd>${n.mode === 'spot' ? (n.auto_replenish_on_reclaim ? t('node.replenish') : t('node.keysOnly')) : t('node.alwaysOn')}</dd></div>
          </dl>
          <div class="task-actions">
            <span class="spacer"></span>
            <button class="btn sm danger" data-scuttle="${esc(n.id)}">${icon('trash', 14)} ${n.mode === 'spot' ? t('node.releaseAndDestroy') : t('node.removeAndDestroy')}</button>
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
    ? t('region.loading')
    : regionRes.source === 'live'
      ? t('region.live', { n: regionRes.regions.length })
      : regionRes.source === 'cache'
        ? t('region.cached', { n: regionRes.regions.length })
        : t('region.builtin', { n: regionRes.regions.length });
  const types = state.instanceTypes[tKey] ?? [];
  const effType = effectiveInstanceType();
  const typeOptions = [...types];
  const regionName = regionList.find((r) => r.region === state.region)?.region_name ?? state.region;
  const protoLabel = protocols().find((p) => p.id === state.protocol)?.label ?? state.protocol;
  const noCred = creds.length === 0;
  const launchLabel = state.busy ? t('launch.buttonBusy') : t(state.count === 1 ? 'launch.buttonOne' : 'launch.buttonMany', { n: state.count });
  const launchBtn = `<button class="btn primary launch-btn" id="c-launch" ${state.busy || noCred || !effType ? 'disabled' : ''} title="${noCred ? t('launch.titleNoCred') : t('launch.title')}">
      ${state.busy ? '<span class="loader"></span>' : icon('bolt', 15)}<span>${launchLabel}</span>
    </button>`;

  if (!state.launchOpen) {
    return `
      <section class="panel launch collapsed">
        <div class="launch-head">
          <div class="launch-title">
            <h2>${t('launch.heading')}</h2>
            <p>${esc(t('launch.summary', { provider: providerName(state.provider), region: regionName, type: effType || t('launch.typeUnselected'), protocol: protoLabel, ttl: ttlLabel(state.ttl) }))}${est !== null ? ` · <span class="mono">¥${est.toFixed(3)}/h</span>` : ''}</p>
          </div>
          <button class="btn" id="c-toggle">${icon('plus', 14)}<span>${t('launch.showOptions')}</span></button>
          ${launchBtn}
        </div>
      </section>
    `;
  }

  const typeField = state.customTypeMode
    ? `<div class="input-row">
         <input id="c-type-custom" type="text" spellcheck="false" autocomplete="off" placeholder="${t('launch.customPlaceholder')}" value="${esc(state.customType)}" />
         <button class="btn sm" id="c-type-reset" title="${t('launch.presetTypesTitle')}">${t('launch.presetTypes')}</button>
       </div>`
    : `<select id="c-type" ${typeOptions.length === 0 ? 'class="placeholder"' : ''}>
         ${typeOptions.length === 0 ? `<option value="">${typesLoading ? t('launch.querying') : noCredHint(noCred, typesError)}</option>` : ''}
         ${typeOptions
           .map((q) => `<option value="${esc(q.instance_type)}" ${q.instance_type === effType ? 'selected' : ''} ${q.stock_status === 'sold_out' ? 'disabled' : ''}>${esc(q.instance_type)} · ${specLabel(q)} · ${priceLabel(q)}</option>`)
           .join('')}
         <option value="__custom">${t('launch.customType')}</option>
       </select>`;
  const regionOption = (r: CloudRegion): string =>
    `<option value="${esc(r.region)}" ${r.region === state.region ? 'selected' : ''}>${esc(r.region_name)} · ${esc(r.region)}</option>`;

  return `
    <section class="panel launch ${state.busy ? 'busy' : ''}">
      <div class="launch-head">
        <div class="launch-title">
          <h2>${t('launch.heading')}</h2>
          <p>${t('launch.intro')}</p>
        </div>
        <button class="btn sm" id="c-toggle">${t('launch.hideOptions')}</button>
      </div>
      <p class="launch-cli-line">CLI${t('punct.colon')}<code id="launch-cli">${esc(launchCli())}</code></p>

      <div class="launch-grid">
        <div class="field">
          <label for="c-provider">${t('common.provider')}</label>
          <select id="c-provider">
            ${PROVIDERS.map((p) => `<option value="${p}" ${p === state.provider ? 'selected' : ''}>${providerName(p)}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="c-cred">${t('launch.credential')}${noCred ? ` <button class="label-link" data-view="vault">${t('launch.credentialAdd')}</button>` : ''}</label>
          <select id="c-cred" ${noCred ? 'disabled' : ''}>
            ${
              noCred
                ? `<option value="">${t('launch.credentialMissing', { provider: providerName(state.provider) })}</option>`
                : creds.map((c) => `<option value="${esc(c.id)}" ${c.id === state.credentialId ? 'selected' : ''}>${esc(c.alias)} · ${esc(c.masked_access_key)}</option>`).join('')
            }
          </select>
        </div>
        <div class="field span-2">
          <label for="c-region">
            ${t('launch.region')}
            <span class="label-aside">
              <span class="source-tag ${regionRes?.source ?? ''}" title="${esc(regionRes?.error ?? t('launch.regionSourceTitle'))}">${sourceLabel}</span>
              <button class="icon-btn sm ${loading ? 'spin' : ''}" id="c-refresh-regions" title="${t('launch.refreshRegionsTitle')}">${icon('refresh', 13)}</button>
            </span>
          </label>
          <select id="c-region">
            ${regionList.length === 0 ? `<option>${loading ? t('launch.fetchingRegions') : t('launch.noRegions')}</option>` : ''}
            ${overseas.length ? `<optgroup label="${t('launch.overseas')}">${overseas.map(regionOption).join('')}</optgroup>` : ''}
            ${mainland.length ? `<optgroup label="${t('launch.mainland')}">${mainland.map(regionOption).join('')}</optgroup>` : ''}
          </select>
        </div>

        <div class="field span-2">
          <label for="${state.customTypeMode ? 'c-type-custom' : 'c-type'}">
            ${t('launch.type')}
            <span class="label-aside">
              <span class="source-tag ${types.length && !typesError ? 'live' : ''}">${typesLoading ? t('launch.queryingShort') : types.length ? t('region.live', { n: types.length }) : '—'}</span>
              <button class="icon-btn sm ${typesLoading ? 'spin' : ''}" id="c-refresh-types" title="${t('launch.refreshTypesTitle')}">${icon('refresh', 13)}</button>
            </span>
          </label>
          ${typeField}
          ${typesError && types.length ? `<span class="field-hint warn-text">${esc(typesError)}</span>` : ''}
        </div>
        <div class="field">
          <label for="c-protocol">${t('launch.protocol')}</label>
          <select id="c-protocol">
            ${protocols().map((p) => `<option value="${p.id}" ${p.id === state.protocol ? 'selected' : ''}>${p.label}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="c-count">${t('launch.count')}</label>
          <div class="affix"><input id="c-count" type="number" min="1" max="10" value="${state.count}" /><span>${t('launch.countUnit')}</span></div>
        </div>

        <div class="field">
          <label for="c-ttl">${t('launch.lifetime')}</label>
          <select id="c-ttl">
            ${TTL_OPTIONS.map((opt) => `<option value="${opt}" ${opt === state.ttl ? 'selected' : ''}>${t('launch.autoRelease', { ttl: ttlLabel(opt) })}</option>`).join('')}
          </select>
        </div>
        <div class="field">
          <label for="c-budget">${t('launch.budget')}</label>
          <div class="affix"><span>¥</span><input id="c-budget" type="number" min="1" step="1" value="${state.budget}" /></div>
        </div>
        <div class="field span-2">
          <label>${t('node.reclaimPolicy')}</label>
          <label class="toggle boxed">
            <input id="c-auto" type="checkbox" ${state.autoReplenish ? 'checked' : ''} />
            <i></i><span>${t('launch.replenishHint')}</span>
          </label>
        </div>
      </div>

      <div class="launch-foot">
        <div class="launch-est">
          ${
            quote && est !== null
              ? `<span>${t('launch.liveSpot')}</span><strong class="mono">¥${est.toFixed(3)}/h</strong><span class="muted">${state.count > 1 ? t('launch.countPrice', { n: state.count, price: unitPrice }) : ''}${esc(quote.instance_type)} · ${specLabel(quote)} · ${esc(quote.zone)}${typeof quote.traffic_price_per_gb_cny === 'number' ? t('launch.trafficPrice', { price: quote.traffic_price_per_gb_cny }) : t('launch.trafficExtra')}</span>`
              : quote
                ? `<span class="muted">${esc(quote.instance_type)} · ${t('node.priceUnknown')}${quote.price_error ? `${t('punct.colon')}${esc(quote.price_error)}` : ''}</span>`
                : `<span class="muted">${state.customTypeMode ? t('launch.enterTypeHint') : typesLoading ? t('launch.queryingPrice') : noCred ? t('launch.noCredPrice') : t('launch.pickType')}</span>`
          }
        </div>
        <button class="btn" id="c-copy-cli" title="${t('launch.copyCliTitle')}">${icon('terminal', 14)}<span>${t('launch.copyCli')}</span></button>
        ${launchBtn}
      </div>
    </section>
  `;
}

function noCredHint(noCred: boolean, err?: string): string {
  if (noCred) return t('launch.noCredStock');
  return err ? t('launch.queryFailed', { error: err }) : t('launch.noTypes');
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
        <div><h2>${t('static.heading')}</h2><p>CLI${t('punct.colon')}<code>noship static add --name HK-01 --ip &lt;IP&gt; --key-file &lt;PEM&gt;</code></p></div>
      </div>
      <div class="note">${icon('shield', 14)}<span>${t('static.note')}</span></div>
      <div class="grid">
        <div class="field"><label>${t('static.name')}</label><input id="static-name" type="text" value="${t('static.nameDefault')}" /></div>
        <div class="field"><label>${t('common.provider')}</label>
          <select id="static-provider">${PROVIDERS.map((p) => `<option value="${p}">${providerName(p)}</option>`).join('')}</select>
        </div>
        <div class="field"><label>${t('static.regionOptional')}</label><input id="static-region" type="text" placeholder="${t('static.regionPlaceholder')}" /></div>
        <div class="field"><label>${t('common.publicIp')}</label><input id="static-ip" type="text" autocomplete="off" spellcheck="false" placeholder="${t('static.ipPlaceholder')}" /></div>
        <div class="field"><label>${t('static.sshPortUser')}</label>
          <div class="pair"><input id="static-ssh-port" type="number" value="22" /><input id="static-ssh-user" type="text" value="root" /></div>
        </div>
        <div class="field"><label>${t('static.feeLabel')}</label>
          <div class="pair">
            <select id="static-protocol">${protocols().map((p) => `<option value="${p.id}">${p.label}</option>`).join('')}</select>
            <input id="static-monthly-fee" type="number" min="0" placeholder="${t('static.feePlaceholder')}" />
          </div>
        </div>
        <div class="field span-all"><label>${t('static.initialKey')}</label>
          <textarea id="static-ssh-key" rows="5" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
        </div>
      </div>
      <div class="panel-actions">
        <span class="spacer"></span>
        <button class="btn primary" id="btn-onboard-static">${icon('shield', 14)} ${t('static.submit')}</button>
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
        <div><h2>${t('vault.addHeading')}</h2><p>CLI${t('punct.colon')}<code id="cred-cli">${esc(credCliCommand(state.provider, DEFAULT_REGION[state.provider], ''))}</code></p></div>
      </div>
      <div class="grid">
        <div class="field"><label>${t('common.provider')}</label>
          <select id="cred-provider">${PROVIDERS.map((p) => `<option value="${p}" ${p === state.provider ? 'selected' : ''}>${providerName(p)}</option>`).join('')}</select>
        </div>
        <div class="field"><label>${t('vault.alias')}</label><input id="cred-alias" type="text" placeholder="${t('vault.aliasPlaceholder')}" /></div>
        <div class="field"><label>${t('vault.defaultRegion')}</label><input id="cred-region" type="text" value="${esc(DEFAULT_REGION[state.provider])}" /></div>
        <div class="field"><label>AccessKey ID / SecretId</label><input id="cred-ak" type="password" autocomplete="off" placeholder="LTAI… / AKID…" /></div>
        <div class="field"><label>AccessKey Secret / SecretKey</label><input id="cred-sk" type="password" autocomplete="off" placeholder="${t('vault.secretPlaceholder')}" /></div>
      </div>
      <div class="panel-actions">
        <span class="muted small">${t('vault.note')}</span>
        <span class="spacer"></span>
        <button class="btn primary" id="btn-save-cred" ${state.busy ? 'disabled' : ''}>${icon('key', 14)} ${t('vault.submit')}</button>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><div><h2>${t('vault.sealedHeading')}</h2><p>${t('vault.sealedSub')}</p></div></div>
      ${
        state.credentials.length === 0
          ? `<div class="empty-inline">${t('vault.empty')}</div>`
          : `<div class="rows">${state.credentials
              .map(
                (c) => `
            <div class="row">
              <span class="prov-badge ${c.provider}">${providerName(c.provider).slice(0, 1)}</span>
              <div class="row-main">
                <strong>${esc(c.alias)}</strong>
                <span class="muted mono small">${esc(c.masked_access_key)} · ${esc(c.default_region)} · ${relTime(c.created_at)}</span>
              </div>
              <div class="row-side">
                <span class="mono">${typeof c.account_balance === 'number' ? `${c.currency === 'USD' ? '$' : '¥'}${c.account_balance.toFixed(2)}` : '—'}</span>
                <span class="muted small" title="${esc(c.balance_error ?? '')}">${c.balance_error ? esc(c.balance_error.slice(0, 40)) : c.balance_updated_at ? t('vault.updated', { time: relTime(c.balance_updated_at) }) : ''}</span>
              </div>
              ${c.verified ? '' : `<span class="chip warn">${t('vault.unverified')}</span>`}
              <button class="icon-btn sm" data-refresh-balance="${esc(c.id)}" title="${t('vault.refreshTitle')}">${icon('refresh', 13)}</button>
              <button class="btn sm danger" data-shred-cred="${esc(c.id)}">${icon('trash', 14)} ${t('vault.shred')}</button>
            </div>`
              )
              .join('')}</div>`
      }
    </section>
  `;
}

// ---- clash ---------------------------------------------------------------

function shareSearchText(l: NodeShareLink, n: NodePublicView | undefined): string {
  const proto = protocols().find((p) => p.id === l.protocol)?.label ?? l.protocol;
  return [l.name, l.endpoint, proto, l.protocol, n ? providerName(n.provider) : '', n?.region ?? '', n?.instance_type ?? ''].join(' ').toLowerCase();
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
          <input id="share-filter" type="search" placeholder="${t('share.filterPlaceholder')}" value="${esc(state.shareFilter)}" autocomplete="off" spellcheck="false" />
          <span class="share-count mono" id="share-count">${state.shareFilter.trim() ? `${matched}/${links.length}` : links.length}</span>
        </div>
        <div class="share-list" role="listbox">
          ${links
            .map((l) => {
              const n = byId.get(l.node_id);
              const text = shareSearchText(l, n);
              const proto = protocols().find((p) => p.id === l.protocol)?.label ?? l.protocol;
              return `<button class="share-item ${l === selected ? 'active' : ''}" role="option" aria-selected="${l === selected}" data-share-node="${esc(l.node_id)}" data-search="${esc(text)}" ${shareMatches(text, state.shareFilter) ? '' : 'hidden'}>
                  <span class="share-item-main">
                    <strong>${esc(l.name)}</strong>
                    <span class="mono">${esc(l.endpoint)}</span>
                  </span>
                  <span class="share-item-sub">${n ? `${esc(providerName(n.provider))} · ${esc(n.region)} · ` : ''}${esc(proto)}${typeof n?.latency_ms === 'number' ? ` · <span class="mono">${n.latency_ms}ms</span>` : ''}</span>
                </button>`;
            })
            .join('')}
          <div class="share-none" id="share-none" ${matched ? 'hidden' : ''}>${t('share.noMatch')}</div>
        </div>
      </div>
      ${
        selected
          ? `<div class="qr share-qr">
              <div class="qr-box">${renderQrSvg(selected.uri, 184)}</div>
              <div class="qr-meta">
                <strong class="share-qr-name">${esc(selected.name)}</strong>
                <div class="muted small mono">${esc(selected.endpoint)}${selNode ? ` · ${esc(providerName(selNode.provider))} ${esc(selNode.region)}` : ''}</div>
                <div class="muted small">${t('share.linkHint')}</div>
                <code class="uri">${esc(selected.uri.slice(0, 64))}…</code>
                <button class="btn sm" id="btn-copy-share">${icon('copy', 14)} ${t('share.copyLink')}</button>
              </div>
            </div>`
          : ''
      }
    </div>`;
}

function remoteSubLabel(status: RemoteSubscription['status']): string {
  return {
    pending: t('sub.status.pending'),
    deploying: t('sub.status.deploying'),
    issuing: t('sub.status.issuing'),
    ready: t('sub.status.ready'),
    failed: t('sub.status.failed'),
  }[status];
}

function fmtLeft(iso: string | undefined): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return t('sub.expired');
  const h = Math.floor(ms / 3_600_000);
  return h >= 24 ? t('sub.leftDaysHours', { d: Math.floor(h / 24), h: h % 24 }) : t('sub.leftHoursMin', { h, m: Math.floor((ms % 3_600_000) / 60_000) });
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
          <span class="chip ${chip}">${esc(remoteSubLabel(r.status) ?? r.status)}</span>
          <strong>${esc(r.node_name)}</strong>
          <span class="mono muted small">${esc(r.host)}</span>
          ${r.cert_expires_at ? `<span class="muted small">${t('sub.certLeft', { time: fmtLeft(r.cert_expires_at) })}</span>` : ''}
          ${r.detail ? `<div class="remote-sub-detail small ${r.status === 'failed' ? 'warn-text' : 'muted'}">${esc(r.detail)}</div>` : ''}
        </div>`;
    })
    .join('');
  return `
      <div class="panel-head compact"><div><h2>${t('sub.remoteHeading')}</h2><p>${t('sub.remoteIntro')}</p></div></div>
      ${
        url
          ? `<div class="qr">
              <div class="qr-box">${renderQrSvg(url, 168)}</div>
              <div class="qr-meta">
                <strong>${esc(primary?.node_name ?? '')}</strong>
                <code class="uri">${esc(url)}</code>
                <div class="muted small">${t('sub.remoteWarn')}</div>
                <button class="btn sm" id="btn-copy-remote-sub">${icon('copy', 14)} ${t('sub.copyUrl')}</button>
              </div>
            </div>`
          : `<div class="empty-inline">${subs.length ? t('sub.deploying') : t('sub.noSpotNodes')}</div>`
      }
      ${rows ? `<div class="remote-sub-list">${rows}</div>` : ''}
      <div class="panel-actions">
        <button class="btn" id="btn-sync-remote-sub" ${subs.length ? '' : 'disabled'}>${icon('refresh', 14)} ${t('sub.syncNow')}</button>
        <button class="btn" id="btn-rotate-remote-sub" ${subs.length ? '' : 'disabled'}>${icon('key', 14)} ${t('sub.rotateToken')}</button>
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
      <div class="panel-head"><div><h2>${t('sub.desktopHeading')}</h2><p>${t('sub.desktopIntro')}</p></div></div>
      <div class="sub-url mono">${esc(b?.subscription_url ?? '')}</div>
      <div class="panel-actions">
        <a class="btn primary" href="${esc(b?.verge_deep_link ?? '#')}">${icon('bolt', 14)} ${t('sub.importVerge')}</a>
        <button class="btn" id="btn-copy-sub">${icon('copy', 14)} ${t('sub.copyLink')}</button>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><div><h2>${t('sub.mobileHeading')}</h2><p>${t('sub.mobileIntro')}</p></div></div>
      ${renderRemoteSub(b)}
      <div class="panel-head compact"><div><h2>${t('sub.singleQrHeading')}</h2></div></div>
      <div class="field-hint client-hint">
        <div>${t('sub.scanOpen')}<span class="mono">vless:// hysteria2:// tuic:// ss://</span>${t('sub.scanClose')}</div>
        <div>${t('sub.clashFamily')}</div>
      </div>
      ${links.length === 0 ? `<div class="empty-inline">${t('sub.noRunningNodes')}</div>` : renderShareBrowser(links, selected)}
      <div class="divider"></div>
      <div class="panel-head compact"><div><h2>${t('sub.lanHeading')}</h2><p>${t('sub.lanIntro')}</p></div></div>
      ${
        tokAlive && tok
          ? `<div class="qr">
              <div class="qr-box">${renderQrSvg(tok.sub_url, 160)}</div>
              <div class="qr-meta">
                <code class="uri">${esc(tok.sub_url)}</code>
                <div class="muted small">${t('sub.expiresAt', { time: new Date(tok.expires_at).toLocaleTimeString(localeOf(getLang())) })}</div>
                ${tok.lan_reachable ? '' : `<div class="warn-text small">${icon('warn', 13)} ${t('sub.noLan')}</div>`}
                <button class="btn sm" id="btn-copy-mobile">${icon('copy', 14)} ${t('sub.copyUrl')}</button>
              </div>
            </div>`
          : ''
      }
      <div class="panel-actions">
        <button class="btn" id="btn-issue-mobile-qr" ${links.length === 0 ? 'disabled' : ''}>${icon('qr', 14)} ${t('sub.genQr')}</button>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head"><div><h2>${t('sub.previewHeading')}</h2><p>${t('sub.previewIntro')}</p></div></div>
      <pre class="code">${esc(b?.yaml_config_preview ?? t('sub.previewEmpty'))}</pre>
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
                <span class="muted small">${esc(a.reason)} · ${new Date(a.scuttled_at).toLocaleString(localeOf(getLang()))}</span>
                ${a.cloud_error ? `<span class="small warn-text">${esc(t('audit.cloudReleaseFailed', { error: a.cloud_error }))}</span>` : ''}
              </div>
              ${a.reclaimed_by_provider ? `<span class="chip warn">${t('audit.reclaimed')}</span>` : ''}
              ${a.mode === 'spot' ? (a.cloud_cascaded ? `<span class="chip ok">${t('audit.instanceReleased')}</span>` : `<span class="chip warn">${t('audit.releaseManually')}</span>`) : ''}
              ${a.key_shredded ? `<span class="chip ok">${t('audit.keysDestroyed')}</span>` : ''}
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
    body = `<div class="empty-inline warn-text">${esc(t('audit.loadFailed', { error: state.auditError }))}</div>`;
  } else if (!state.auditLoaded) {
    body = `<div class="empty-inline">${t('common.loadingDots')}</div>`;
  } else if (loaded === 0) {
    body = `<div class="empty-inline">${searching ? t('audit.noMatch') : t('audit.empty')}</div>`;
  } else {
    body = `<div class="rows">${state.auditItems.map(renderAuditRow).join('')}</div>`;
  }
  const more =
    loaded > 0 && loaded < state.auditTotal
      ? `<div class="audit-more" id="audit-sentinel"><button class="btn" id="btn-audit-more" ${state.auditLoading ? 'disabled' : ''}>${state.auditLoading ? t('common.loadingDots') : t('audit.loadMore', { loaded, total: state.auditTotal })}</button></div>`
      : loaded > AUDIT_PAGE
        ? `<div class="empty-inline">${t('audit.allShown', { n: loaded })}</div>`
        : '';
  return `
    <section class="panel">
      <div class="panel-head"><div><h2>${t('audit.heading')}</h2><p>${t('audit.intro')}</p></div></div>
      <div class="audit-search">
        ${icon('search', 14)}
        <input id="audit-q" type="search" placeholder="${t('audit.searchPlaceholder')}" value="${esc(state.auditQuery)}" autocomplete="off" spellcheck="false" />
        <span class="share-count mono">${searching ? `${state.auditTotal}/${total}` : total}</span>
      </div>
      ${body}
      ${more}
    </section>
`;
}
function renderTerminal(): string {
  const term = state.term;
  const nodes = state.nodes.filter((n) => n.status === 'running' && n.public_ip);
  const sel = nodes.find((n) => n.id === term.nodeId)?.id ?? nodes[0]?.id ?? '';
  const live = term.status === 'open' || term.status === 'connecting';
  const statusText = { idle: t('term.idle'), connecting: t('term.connecting'), open: t('term.connected', { name: term.nodeName }), closed: t('term.closed') }[term.status];
  return `
    <section class="panel">
      <div class="panel-head">
        <div><h2>${t('term.heading')}</h2><p>${t('term.intro')}</p></div>
      </div>
      <div class="term-bar">
        <select id="term-node" ${live ? 'disabled' : ''}>
          ${nodes.length ? nodes.map((n) => `<option value="${esc(n.id)}" ${n.id === sel ? 'selected' : ''}>${esc(n.name)} · ${esc(n.public_ip)} · ${n.mode === 'spot' ? 'Spot' : 'Static'}</option>`).join('') : `<option value="">${t('common.noRunningNodes')}</option>`}
        </select>
        ${live ? `<button class="btn" id="term-disconnect">${icon('bolt', 14)} ${t('term.disconnect')}</button>` : `<button class="btn" id="term-connect" ${nodes.length ? '' : 'disabled'}>${icon('terminal', 14)} ${t('term.connect')}</button>`}
        <span class="term-status ${term.status}">${statusText}</span>
      </div>
      ${term.message ? `<div class="mon-note">${icon('warn', 13)}<span>${esc(term.message)}</span></div>` : ''}
    </section>
    <div class="term-wrap">
      <div id="term-screen" class="term"></div>
      <textarea id="term-input" class="term-input" aria-label="${t('term.inputLabel')}" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
    </div>
  `;
}

function paintTerminal(): void {
  const el = document.getElementById('term-screen');
  const term = state.term;
  if (!el) return;
  el.innerHTML = term.emu ? term.emu.renderHtml() : `<div class="term-empty">${t('term.placeholder')}</div>`;
  // 保持光标所在行可见 (屏幕下方是固定行数的空白，不能直接滚到底)
  const cur = el.querySelector<HTMLElement>('.t-cursor');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

function schedulePaint(): void {
  const term = state.term;
  if (term.paintQueued) return;
  term.paintQueued = true;
  requestAnimationFrame(() => {
    term.paintQueued = false;
    if (state.view === 'terminal') paintTerminal();
  });
}

function termSend(data: string): void {
  const term = state.term;
  if (term.status !== 'open' || !data) return;
  const { sessionId, token } = term;
  term.sending = term.sending.then(async () => {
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
  const term = state.term;
  const sel = (document.getElementById('term-node') as HTMLSelectElement | null)?.value || term.nodeId;
  if (!sel) return;
  term.nodeId = sel;
  term.status = 'connecting';
  term.message = '';
  renderApp();
  const { cols, rows } = measureTerminal();
  try {
    const r = await api<{ session_id: string; token: string; node_name: string }>('/terminal/sessions', {
      method: 'POST',
      body: JSON.stringify({ node_id: sel, cols, rows }),
    });
    term.sessionId = r.session_id;
    term.token = r.token;
    term.nodeName = r.node_name;
    term.emu = new TerminalEmulator(cols, rows);
    term.status = 'open';
    renderApp();
    document.getElementById('term-input')?.focus();
    void termReadStream(r.session_id, r.token);
  } catch (err) {
    term.status = 'closed';
    term.message = (err as Error).message;
    renderApp();
  }
}

async function termReadStream(sessionId: string, token: string): Promise<void> {
  const term = state.term;
  const ctl = new AbortController();
  term.abort = ctl;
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
        else if (data && term.emu) {
          const bin = atob(data);
          const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
          term.emu.write(textDecoder.decode(bytes, { stream: true }));
          schedulePaint();
        }
      }
    }
  } catch (err) {
    if ((err as Error).name !== 'AbortError') term.message = t('term.lost', { error: (err as Error).message });
  }
  if (term.sessionId === sessionId) {
    term.status = 'closed';
    if (exitCode !== null && exitCode !== '0') term.message = t('term.ended', { code: exitCode });
    renderApp();
  }
}

function termDisconnect(): void {
  const term = state.term;
  if (term.sessionId && term.token) {
    void fetch(`${API_BASE}/terminal/sessions/${term.sessionId}`, { method: 'DELETE', headers: { 'X-Terminal-Token': term.token } }).catch(() => undefined);
  }
  term.abort?.abort();
  term.status = 'closed';
  renderApp();
}

function meter(label: string, value: number | null): string {
  const level = value === null ? 'none' : value >= 90 ? 'bad' : value >= 75 ? 'warn' : 'ok';
  return `
    <div class="meter ${level}">
      <div class="meter-top"><span>${label}</span><strong class="mono">${value === null ? t('mon.noData') : `${value.toFixed(1)}%`}</strong></div>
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
        <span class="prov-badge ${n.provider}">${providerName(n.provider).slice(0, 1)}</span>
        <div class="task-main">
          <div class="task-title"><strong>${esc(n.name)}</strong><span class="chip ${n.mode}">${n.mode === 'spot' ? 'Spot' : 'Static'}</span></div>
          <div class="task-meta">${esc(providerName(n.provider))} · ${esc(n.region)} · ${{ cloud: t('mon.source.cloud'), 'cloud+ssh': t('mon.source.cloudSsh'), ssh: t('mon.source.ssh') }[n.source]}${n.checked_at ? ` · ${relTime(n.checked_at)}` : ''}</div>
        </div>
      </div>
      <div class="mon-meters">
        <div>${meter('CPU', l?.cpu_pct ?? null)}${sparkline(n.history, 'cpu_pct')}</div>
        <div>${meter(t('mon.memory'), l?.mem_pct ?? null)}${sparkline(n.history, 'mem_pct')}</div>
        <div>${meter(t('mon.disk'), l?.disk_pct ?? null)}${sparkline(n.history, 'disk_pct')}</div>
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
        <div><h2>${t('mon.heading')}</h2><p>${t('mon.intro', { interval })}</p></div>
        <div class="mon-actions"><button class="btn" id="btn-refresh-metrics">${icon('refresh', 14)} ${t('mon.collectNow')}</button></div>
      </div>
      ${nodes.length ? '' : `<p class="muted">${t('mon.empty')}</p>`}
    </section>
    <div class="mon-grid">${nodes.map(renderMonitorCard).join('')}</div>
  `;
}

function renderBilling(): string {
  const b = state.billing;
  const stats: Array<[string, string]> = [
    [t('billing.nodes'), `${b?.active_spot_nodes ?? 0} Spot · ${b?.active_static_nodes ?? 0} Static`],
    [t('common.burnRate'), `¥${(b?.total_hourly_burn_rate_cny ?? 0).toFixed(3)}/h`],
    [t('billing.runningEstimate'), `¥${(b?.active_accrued_cost_cny ?? 0).toFixed(4)}`],
    [t('billing.autoHealed'), t('billing.healedCount', { n: b?.reclaimed_auto_healed_count ?? 0 })],
    [t('billing.historical'), `¥${(b?.historical_scuttled_cny ?? 0).toFixed(4)}`],
  ];
  return `
    <div class="stat-grid">
      ${stats.map(([k, v]) => `<div class="stat"><span>${k}</span><strong>${v}</strong></div>`).join('')}
    </div>
    <section class="panel">
      <div class="panel-head"><div><h2>${t('billing.byProviderHeading')}</h2><p>${t('billing.byProviderIntro')}</p></div></div>
      <table class="table">
        <thead><tr><th>${t('common.provider')}</th><th>Spot</th><th>Static</th><th>${t('billing.hourlyRate')}</th><th>${t('common.estimatedCost')}</th><th>${t('billing.balance')}</th></tr></thead>
        <tbody>
          ${(b?.providers ?? [])
            .map(
              (p) => `<tr>
                <td><span class="prov-badge ${p.provider}">${providerName(p.provider).slice(0, 1)}</span>${providerName(p.provider)}</td>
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
    const term = state.term;
    state.view = 'terminal';
    state.confirmPanic = false;
    if (term.status === 'open' || term.status === 'connecting') {
      renderApp();
      if (term.nodeId !== id) toast(t('term.busy'), 'error');
      return;
    }
    term.nodeId = id;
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

  on('#btn-theme', 'click', (_el, ev) => {
    ev.stopPropagation();
    state.skinMenuOpen = !state.skinMenuOpen;
    renderApp();
  });
  on('[data-skin]', 'click', (el, ev) => {
    ev.stopPropagation();
    state.theme = parseTheme(el.dataset.skin);
    state.skinMenuOpen = false;
    localStorage.setItem(THEME_STORAGE_KEY, state.theme);
    applyTheme();
    renderApp();
  });

  on('#btn-lang', 'click', () => {
    // 跟随系统 → 中文 → English → 跟随系统
    state.langPref = LANG_PREFS[(LANG_PREFS.indexOf(state.langPref) + 1) % LANG_PREFS.length];
    localStorage.setItem(LANG_STORAGE_KEY, state.langPref);
    applyLanguage();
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
        toast(t('toast.scuttleAllPartial', { n: res.scuttled_count, m: res.failed.length, error: res.failed[0].error }), 'error');
      } else {
        toast(t('toast.scuttleAllDone', { n: res.scuttled_count }));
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
    void navigator.clipboard.writeText(launchCli()).then(() => toast(t('toast.copyCli')));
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
        const msg = t('toast.renewed', { added: ttlLabel(add), left: formatTTL(node.remaining_ttl_seconds) });
        finish(true, msg);
        toast(`${node.name} ${msg}`, 'info', 6500);
      } catch (err) {
        const msg = t('toast.renewFailed', { error: (err as Error).message });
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
        toast(t('toast.scuttled'));
      } catch (err) {
        const msg = (err as Error).message;
        if (!window.confirm(t('toast.removeAnyway', { msg }))) throw err;
        await api(`/nodes/${encodeURIComponent(nodeId)}/scuttle?force=1`, { method: 'POST' });
        toast(t('toast.removedLocal'), 'error');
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
      toast(t('toast.staticMissing'), 'error');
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
      toast(t('toast.onboarded', { name: node.name }));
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
      toast(t('toast.credMissing'), 'error');
      return;
    }
    const provider = (v('cred-provider') || 'aliyun') as CloudProviderType;
    const body = JSON.stringify({
      provider,
      alias: v('cred-alias') || t('vault.aliasDefault', { provider: providerName(provider) }),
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
          ? t('toast.credVerified', { alias: view.alias, balance: view.account_balance.toFixed(2) })
          : t('toast.credVerifiedNoBalance', { alias: view.alias, error: view.balance_error ?? t('toast.unknownReason') })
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
      toast(typeof view.account_balance === 'number' ? t('toast.balance', { alias: view.alias, balance: view.account_balance.toFixed(2) }) : t('toast.balanceFailed', { error: view.balance_error ?? t('toast.unknownReason') }), typeof view.account_balance === 'number' ? 'info' : 'error');
      await refreshAll();
    });
  });
  on('[data-shred-cred]', 'click', (el) => {
    const id = el.dataset.shredCred ?? '';
    void guarded(async () => {
      await api(`/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast(t('toast.credShredded'));
      await refreshAll();
    });
  });

  // clash
  on('#btn-copy-sub', 'click', () => {
    if (state.clashBundle?.subscription_url) {
      void navigator.clipboard.writeText(state.clashBundle.subscription_url).then(() => toast(t('toast.subLinkCopied')));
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
    if (sel) void navigator.clipboard.writeText(sel.uri).then(() => toast(t('toast.shareLinkCopied')));
  });
  on('#btn-copy-remote-sub', 'click', () => {
    const url = state.clashBundle?.remote_subscription_url;
    if (url) void navigator.clipboard.writeText(url).then(() => toast(t('toast.remoteSubCopied')));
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
      el.innerHTML = `${icon('refresh', 14)} ${t('toast.collecting')}`;
      state.metrics = await api<MetricsSnapshot>('/metrics/refresh', { method: 'POST' });
      renderApp();
    });
  });
  on('#btn-sync-remote-sub', 'click', (el) => {
    void guarded(async () => {
      (el as HTMLButtonElement).disabled = true;
      el.innerHTML = `${icon('refresh', 14)} ${t('toast.syncing')}`;
      state.clashBundle = await api<ClashBundle>('/clash/remote-sub/sync', { method: 'POST' });
      const failed = state.clashBundle.remote_subscriptions.filter((r) => r.status === 'failed').length;
      toast(failed ? t('toast.syncFailed', { n: failed }) : t('toast.synced'), failed ? 'error' : 'info');
      renderApp();
    });
  });
  on('#btn-rotate-remote-sub', 'click', () => {
    if (!window.confirm(t('toast.rotateConfirm'))) return;
    void guarded(async () => {
      state.clashBundle = await api<ClashBundle>('/clash/remote-sub/rotate', { method: 'POST' });
      toast(t('toast.rotated'));
      renderApp();
    });
  });
  on('#btn-copy-mobile', 'click', () => {
    if (state.mobileToken?.sub_url) {
      void navigator.clipboard.writeText(state.mobileToken.sub_url).then(() => toast(t('toast.mobileCopied')));
    }
  });
  on('#btn-issue-mobile-qr', 'click', () => {
    void guarded(async () => {
      state.mobileToken = await api<OneTimeMobileToken>('/clash/mobile-token', { method: 'POST' });
      toast(state.mobileToken.lan_reachable ? t('toast.mobileIssued') : t('toast.mobileNoLan'), state.mobileToken.lan_reachable ? 'info' : 'error');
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
    toast(t('toast.providerCredFirst', { provider: providerName(state.provider) }), 'error');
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
    if (res.errors.length) toast(t('toast.partialOrder', { n: res.nodes.length, error: res.errors[0] }), 'error');
    else toast(t('toast.ordered', { n: res.nodes.length }));
    state.launchOpen = false;
    await refreshAll();
  });
  state.busy = false;
  renderApp();
}

document.addEventListener('click', (ev) => {
  if (state.skinMenuOpen && !(ev.target as Element | null)?.closest('.skin-wrap')) {
    state.skinMenuOpen = false;
    renderApp();
  }
  if (state.renewMenuId && !(ev.target as Element | null)?.closest('.task-renew')) {
    state.renewMenuId = '';
    renderApp();
  }
});

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && state.skinMenuOpen) {
    state.skinMenuOpen = false;
    renderApp();
    return;
  }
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
  applyLanguage();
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
