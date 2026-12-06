import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChamberEngine } from './crypto/chamber.js';
import { NavigatorDesktopController } from './server.js';
import { ChamberVault } from './vault/vault.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function bootstrapDesktopApp(): Promise<void> {
  const listenAddr = process.env.NOSHIP_ADDR || '127.0.0.1:17788';
  const [host, portStr] = listenAddr.split(':');
  const port = Number(portStr) || 17788;

  const insideAppBundle = __dirname.includes('.app/Contents/Resources/');
  const dataDir =
    process.env.NOSHIP_DATA_DIR ||
    (insideAppBundle
      ? path.join(os.homedir(), 'Library', 'Application Support', 'No-Ship')
      : path.resolve(__dirname, '../../.noship-chamber'));
  const rendererDir = path.resolve(__dirname, '../renderer');

  const engine = new ChamberEngine(dataDir);
  const vault = new ChamberVault(dataDir, engine);
  const controller = new NavigatorDesktopController(engine, vault, listenAddr, rendererDir);

  const server = http.createServer(controller.createRequestHandler());

  const shutdown = (): void => {
    console.log('\n[No-Ship Desktop] Wiping in-memory master keys...');
    server.close();
    controller.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.listen(port, host, () => {
    const snap = controller.tray.buildSnapshot();
    console.log('========================================================================');
    console.log('  NO-SHIP DESKTOP CLIENT (无舰 · 纯 TypeScript 跨平台桌面客户端)');
    console.log(`  Target OS Platform     : ${snap.platform} (${snap.platform_tray_name})`);
    console.log(`  No-Chamber Fingerprint : ${engine.getFingerprintId()}`);
    console.log(`  System Tray Status     : ${snap.badge_text}`);
    console.log(`  Desktop UI & Local API : http://${listenAddr}`);
    console.log('========================================================================');

    // 启动时向云厂商重新查询一次真实余额 (同时复核凭证有效性)
    void controller.refreshAllBalances();

    // 若运行于 Electron 桌面外壳内，自动创建原生窗口与系统任务栏托盘图标
    void tryAttachElectronShell(`http://${listenAddr}`, controller);
  });
}

async function tryAttachElectronShell(
  appUrl: string,
  controller: NavigatorDesktopController
): Promise<void> {
  if (!process.versions || !('electron' in process.versions)) {
    return;
  }
  try {
    const electronModuleName = 'electron';
    const electron: any = await import(electronModuleName);
    const { app, BrowserWindow, Tray, Menu, nativeImage, shell } = electron;

    await app.whenReady();

    const win = new BrowserWindow({
      width: 1060,
      height: 740,
      title: 'No-Ship',
      backgroundColor: '#0b0e13',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    await win.loadURL(appUrl);

    // 关闭窗口时自动最小化驻留至系统任务栏托盘 (macOS Menu Bar / Windows Tray / Linux AppIndicator)
    win.on('close', (e: any) => {
      if (!app.isQuitting) {
        e.preventDefault();
        win.hide();
        controller.tray.setMinimizedToTray(true);
      }
    });

    const trayIcon = nativeImage.createEmpty();
    const sysTray = new Tray(trayIcon);

    const refreshNativeTray = (): void => {
      const snap = controller.tray.buildSnapshot();
      sysTray.setToolTip(snap.tooltip);
      sysTray.setTitle?.(snap.badge_text);
      const menu = Menu.buildFromTemplate([
        { label: snap.tooltip, enabled: false },
        { type: 'separator' },
        {
          label: '🖥️ 显示 / 隐藏主控制台窗口',
          click: () => {
            if (win.isVisible()) {
              win.hide();
              controller.tray.setMinimizedToTray(true);
            } else {
              win.show();
              win.focus();
              controller.tray.setMinimizedToTray(false);
            }
          },
        },
        {
          label: '⚡ 一键唤醒导入 Clash Verge Rev',
          click: () => {
            const bundle = controller.clash.buildClashBundle();
            void shell.openExternal(bundle.verge_deep_link);
          },
        },
        {
          label: '💥 全局紧急自沉 (Scuttle All & 销毁密钥)',
          click: async () => {
            await controller.scuttleAllNodes('系统任务栏托盘触发全局紧急自沉');
            refreshNativeTray();
          },
        },
        { type: 'separator' },
        {
          label: '退出 No-Ship 并擦除内存密钥',
          click: () => {
            app.isQuitting = true;
            controller.close();
            app.quit();
          },
        },
      ]);
      sysTray.setContextMenu(menu);
    };

    refreshNativeTray();
    setInterval(refreshNativeTray, 4000).unref?.();
  } catch {
    // Running in standalone Node.js desktop mode
  }
}

void bootstrapDesktopApp();
