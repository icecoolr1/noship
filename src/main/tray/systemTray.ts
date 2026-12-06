import os from 'node:os';
import type {
  DesktopPlatform,
  TrayQuickItem,
  TrayStatusSnapshot,
} from '../../shared/models.js';
import type { BillingAndHealthManager } from '../billing/manager.js';
import type { ChamberVault } from '../vault/vault.js';

/**
 * SystemTrayManager (跨平台任务栏/系统托盘管理器)
 * 适配：
 * - macOS: 顶部菜单栏 StatusBar (NSStatusItem)
 * - Windows: 右下角任务栏通知区域 (System Tray / Explorer Notification Area)
 * - Linux: 桌面状态栏 (AppIndicator / StatusNotifierItem)
 */
export class SystemTrayManager {
  private readonly vault: ChamberVault;
  private readonly billing: BillingAndHealthManager;
  private readonly fingerprintId: string;
  private minimizedToTray = false;
  private lastNotification = '';

  constructor(vault: ChamberVault, billing: BillingAndHealthManager, fingerprintId: string) {
    this.vault = vault;
    this.billing = billing;
    this.fingerprintId = fingerprintId;
  }

  getPlatform(): DesktopPlatform {
    const p = os.platform();
    if (p === 'darwin' || p === 'win32' || p === 'linux') {
      return p;
    }
    return 'darwin';
  }

  getPlatformTrayName(): string {
    switch (this.getPlatform()) {
      case 'darwin':
        return 'macOS 顶部菜单栏 (NSStatusItem)';
      case 'win32':
        return 'Windows 右下角任务栏托盘 (System Tray)';
      case 'linux':
        return 'Linux 状态栏托盘 (AppIndicator)';
    }
  }

  setMinimizedToTray(minimized: boolean): void {
    this.minimizedToTray = minimized;
  }

  isMinimizedToTray(): boolean {
    return this.minimizedToTray;
  }

  pushNotification(message: string): void {
    this.lastNotification = message;
  }

  getLastNotification(): string {
    return this.lastNotification;
  }

  buildSnapshot(): TrayStatusSnapshot {
    const summary = this.billing.buildSummary();
    const activeNodes = summary.total_active_nodes;
    const burnRate = summary.total_hourly_burn_rate_cny;
    const warnings = summary.reclaim_warnings_count;

    const badgeText =
      warnings > 0
        ? `⚠️ ${warnings} 预警 · ${activeNodes} 艘`
        : activeNodes > 0
          ? `🛸 ${activeNodes} 艘 · ¥${burnRate.toFixed(3)}/h`
          : '🛸 待命 · ¥0.000/h';

    const quickMenu: TrayQuickItem[] = [
      {
        id: 'tray-toggle-window',
        label: this.minimizedToTray ? '🖥️ 从任务栏恢复主控制台窗口' : '🔽 最小化主窗口至任务栏托盘常驻',
        sublabel: this.getPlatformTrayName(),
        action: 'toggle-window',
      },
      {
        id: 'tray-quick-aliyun',
        label: '🚀 阿里云：在凭证默认地域拉起 1 台竞价节点 (VLESS-Reality)',
        sublabel: '实时询价取最便宜的有库存机型 · 真实下单计费',
        action: 'quick-spot-aliyun',
      },
      {
        id: 'tray-quick-tencent',
        label: '🚀 腾讯云：在凭证默认地域拉起 1 台竞价节点 (VLESS-Reality)',
        sublabel: '实时询价取最便宜的有库存机型 · 真实下单计费',
        action: 'quick-spot-tencent',
      },
      {
        id: 'tray-quick-volc',
        label: '🚀 火山引擎：在凭证默认地域拉起 1 台竞价节点 (VLESS-Reality)',
        sublabel: '实时询价取最便宜的有库存机型 · 真实下单计费',
        action: 'quick-spot-volc',
      },
      {
        id: 'tray-open-clash',
        label: '⚡ 一键唤醒导入 Clash Verge Rev',
        sublabel: '节点直连云主机公网 IP',
        action: 'open-clash',
      },
      {
        id: 'tray-copy-sub',
        label: '📋 复制本地 Clash 动态订阅链接',
        sublabel: '本机订阅地址 (仅交付配置，不转发流量)',
        action: 'copy-sub',
      },
      {
        id: 'tray-scuttle-all',
        label: '💥 全局紧急自沉 (Scuttle All & 3遍覆写销毁密钥)',
        sublabel: `当前共 ${activeNodes} 台活跃节点`,
        action: 'scuttle-all',
        danger: true,
      },
    ];

    return {
      platform: this.getPlatform(),
      platform_tray_name: this.getPlatformTrayName(),
      tooltip: `No-Ship (无舰) | 活跃节点: ${activeNodes} 艘 | 费率: ¥${burnRate.toFixed(3)}/h | 硬件锁: ${this.fingerprintId}`,
      badge_text: badgeText,
      active_nodes: activeNodes,
      hourly_burn_cny: burnRate,
      chamber_locked: true,
      hardware_fingerprint: this.fingerprintId,
      minimized_to_tray: this.minimizedToTray,
      quick_menu: quickMenu,
    };
  }
}
