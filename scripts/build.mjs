import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildIcns, buildIco, buildTrayIcons } from './icon.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'src');
const testsDir = path.join(rootDir, 'tests');
const distDir = path.join(rootDir, 'dist');
const checkOnly = process.argv.includes('--check-only');
// --release：产出可分发的 .app（内嵌 bun 编译的独立核心二进制，最终用户无需安装 Node.js，数据目录放入 Application Support，不含任何本机绝对路径）
const releaseBuild = process.argv.includes('--release');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;

// 类型擦除：Node 用 node:module 的 stripTypeScriptTypes（Bun 没有），Bun 用 Bun.Transpiler；
// 这样本机构建既能用 node 也能用 bun 跑，摆脱对特定来源 Node 的依赖。
let stripTs;
if (typeof Bun !== 'undefined') {
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  stripTs = (src) => transpiler.transformSync(src);
} else {
  const mod = await import('node:module');
  stripTs = (src, relToRoot) => mod.stripTypeScriptTypes(src, { mode: 'strip', sourceUrl: relToRoot });
}

function collectTSFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTSFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

const srcFiles = collectTSFiles(srcDir);
const testFiles = collectTSFiles(testsDir);
const allTsFiles = [...srcFiles, ...testFiles];

if (!checkOnly) {
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });
}

for (const file of allTsFiles) {
  const relToRoot = path.relative(rootDir, file);
  const tsSource = fs.readFileSync(file, 'utf8');
  const jsOutput = stripTs(tsSource, relToRoot);

  if (!checkOnly) {
    const subPath = file.startsWith(srcDir)
      ? path.relative(srcDir, file)
      : path.join('tests', path.relative(testsDir, file));
    const outPath = path.join(distDir, subPath.replace(/\.ts$/, '.js'));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, jsOutput, 'utf8');
  }
}

if (!checkOnly) {
  for (const asset of ['index.html', 'styles.css']) {
    const srcAsset = path.join(srcDir, 'renderer', asset);
    const dstAsset = path.join(distDir, 'renderer', asset);
    fs.mkdirSync(path.dirname(dstAsset), { recursive: true });
    fs.copyFileSync(srcAsset, dstAsset);
  }

  const cliBin = path.join(rootDir, 'bin', 'noship');
  if (fs.existsSync(cliBin)) {
    fs.chmodSync(cliBin, 0o755);
  }

  // 在 macOS 平台自动生成含顶部菜单栏托盘 (NSStatusItem) 与 WKWebView 窗口的 No-Ship.app 原生客户端包；
  // 在 Windows 平台（仅 --release）自动生成含系统托盘与 WebView2 窗口的 No-Ship 桌面客户端压缩包
  const hasBinary = !checkOnly && buildStandaloneBinary();
  if (process.platform === 'darwin') {
    buildMacNativeAppBundle(hasBinary);
  }
  if (process.platform === 'win32') {
    buildWindowsDesktopBundle(hasBinary);
  }

  console.log(`[No-Ship Build] Compiled ${allTsFiles.length} TypeScript modules into dist/`);
} else {
  console.log(`[No-Ship Check] TypeScript syntax check passed for ${allTsFiles.length} modules.`);
}

function findBun() {
  const candidates = [
    // 构建本身就由 bun 跑时，process.execPath 就是真实的 bun 可执行文件（npm 装的垫片解析不出它）
    typeof Bun !== 'undefined' ? process.execPath : null,
    process.env.BUN_INSTALL ? path.join(process.env.BUN_INSTALL, 'bin', 'bun') : null,
    path.join(os.homedir(), '.bun', 'bin', 'bun'),
    path.join(os.homedir(), '.bun', 'bin', 'bun.exe'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  const probe = process.platform === 'win32' ? 'where' : 'which';
  try {
    const lines = execFileSync(probe, ['bun'], { encoding: 'utf8' }).split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      // Windows 上 where 可能返回 npm 的无扩展名 sh 垫片（spawnSync 起不动），优先找真正的 .exe
      if (process.platform === 'win32') {
        if (line.toLowerCase().endsWith('.exe') && fs.existsSync(line)) return line;
        const pkgExe = path.join(path.dirname(line), 'node_modules', 'bun', 'bin', 'bun.exe');
        if (fs.existsSync(pkgExe)) return pkgExe;
      } else if (fs.existsSync(line)) {
        return line;
      }
    }
  } catch {
    /* bun not on PATH */
  }
  return null;
}

/** bun build --compile：把 CLI 入口（含 --serve 后台核心模式）编译成单个独立二进制，最终用户不需要 Node.js */
function buildStandaloneBinary() {
  const bun = findBun();
  if (!bun) {
    if (releaseBuild) {
      throw new Error('发布构建需要 bun 用来生成独立核心二进制；安装方式见 https://bun.sh （CI 会自动 npm install -g bun）');
    }
    console.warn('[No-Ship Build] 未找到 bun，跳过独立二进制（开发模式仍可用 node 直跑 dist/main/index.js）');
    return false;
  }
  const binName = process.platform === 'win32' ? 'noship.exe' : 'noship';
  const outDir = path.join(distDir, 'bin');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync(bun, ['build', '--compile', path.join(distDir, 'cli', 'index.js'), '--outfile', path.join(outDir, binName)], {
    stdio: 'inherit',
  });
  console.log(`[No-Ship Build] Standalone binary: dist/bin/${binName} (bun build --compile)`);
  return true;
}

/**
 * Windows 桌面客户端：WinForms (.NET Framework 4.8) + WebView2 原生壳，内嵌 bun 编译的独立核心 NoShipCore.exe。
 * 需要 dotnet SDK（GitHub Actions 的 windows runner 自带；NuGet 还原 Microsoft.Web.WebView2 与 net48 引用程序集）。
 * 只有 --release 才打包：非发布构建跳过，避免拖慢普通 CI 测试任务。
 */
function buildWindowsDesktopBundle(hasBinary) {
  if (!releaseBuild) return;
  if (!hasBinary) {
    throw new Error('发布构建需要 dist/bin/noship.exe 独立核心二进制（先安装 bun）');
  }
  if (process.arch !== 'x64') {
    throw new Error(`Windows 桌面客户端目前只支持 x64 构建（当前进程架构: ${process.arch}）`);
  }
  const workDir = path.join(distDir, 'windows');
  const projectDir = path.join(workDir, 'src');
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const shellSrcDir = path.join(rootDir, 'scripts', 'windows');
  for (const file of ['NoShip.csproj', 'Program.cs', 'App.config', 'app.manifest']) {
    fs.copyFileSync(path.join(shellSrcDir, file), path.join(projectDir, file));
  }
  buildIco(path.join(projectDir, 'app.ico'));

  const publishDir = path.join(workDir, 'publish');
  execFileSync(
    'dotnet',
    ['build', path.join(projectDir, 'NoShip.csproj'), '-c', 'Release', '-o', publishDir, `-p:Version=${pkgVersion}`, '-nologo'],
    { stdio: 'inherit' }
  );

  const bundleDir = path.join(workDir, 'No-Ship');
  fs.mkdirSync(bundleDir, { recursive: true });
  const required = [
    'No-Ship.exe',
    'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll',
    'WebView2Loader.dll',
  ];
  for (const file of required) {
    const from = path.join(publishDir, file);
    if (!fs.existsSync(from)) {
      throw new Error(`Windows 桌面壳构建产物缺少 ${file}（dotnet build 输出目录: ${publishDir}）`);
    }
    fs.copyFileSync(from, path.join(bundleDir, file));
  }
  // PerMonitorV2 高 DPI 支持需要与 exe 同名的 .config；缺失时不阻断（只是高 DPI 下可能缩放模糊）
  const exeConfig = path.join(publishDir, 'No-Ship.exe.config');
  if (fs.existsSync(exeConfig)) {
    fs.copyFileSync(exeConfig, path.join(bundleDir, 'No-Ship.exe.config'));
  }

  // 独立核心二进制改名为 NoShipCore.exe，放在 No-Ship.exe 旁边；网页资源放在同目录 renderer/（resolveAppPaths 的便携布局）
  fs.copyFileSync(path.join(distDir, 'bin', 'noship.exe'), path.join(bundleDir, 'NoShipCore.exe'));
  fs.cpSync(path.join(distDir, 'renderer'), path.join(bundleDir, 'renderer'), { recursive: true });

  const releaseDir = path.join(distDir, 'release');
  fs.mkdirSync(releaseDir, { recursive: true });
  const zipPath = path.join(releaseDir, `No-Ship-${pkgVersion}-windows-x64.zip`);
  fs.rmSync(zipPath, { force: true });
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `Compress-Archive -Path '${bundleDir}' -DestinationPath '${zipPath}' -Force`],
    { stdio: 'inherit' }
  );
  console.log(`[No-Ship Build] Built native Windows desktop client: dist/windows/No-Ship/No-Ship.exe`);
  console.log(`[No-Ship Build] Release archive: dist/release/${path.basename(zipPath)}`);
}

function buildMacNativeAppBundle(hasBinary) {
  const appBundleDir = path.join(distDir, 'mac', 'No-Ship.app', 'Contents');
  const macOSDir = path.join(appBundleDir, 'MacOS');
  const resourcesDir = path.join(appBundleDir, 'Resources');
  fs.mkdirSync(macOSDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>NoShipMac</string>
  <key>CFBundleIdentifier</key>
  <string>com.ixian.noship.desktop</string>
  <key>CFBundleName</key>
  <string>No-Ship</string>
  <key>CFBundleDisplayName</key>
  <string>No-Ship (无舰)</string>
  <key>CFBundleVersion</key>
  <string>${pkgVersion}</string>
  <key>CFBundleShortVersionString</key>
  <string>${pkgVersion}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIconName</key>
  <string>AppIcon</string>
  <key>LSUIElement</key>
  <false/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>`;
  fs.writeFileSync(path.join(appBundleDir, 'Info.plist'), infoPlist, 'utf8');

  if (!buildIcns(path.join(resourcesDir, 'AppIcon.icns'), path.join(distDir, 'mac'))) {
    console.warn('[No-Ship Build] AppIcon.icns 生成失败（sips / iconutil 不可用），将使用系统默认图标');
  }

  // 顶部菜单栏托盘图标：与 AppIcon 同一套帆船墨迹几何，只是去掉纸色底、按 18pt 规格单色 template 渲染
  buildTrayIcons(resourcesDir);

  // 开发构建：直接引用本机 node 与 dist 路径；发布构建：内置载荷并在运行时解析 node
  let launchBlock;
  let resolveNodeMethod = '';
  if (releaseBuild) {
    if (!hasBinary) {
      throw new Error('发布构建需要 dist/bin/noship 独立核心二进制（先安装 bun）');
    }
    const appPayload = path.join(resourcesDir, 'app');
    fs.rmSync(appPayload, { recursive: true, force: true });
    for (const part of ['main', 'renderer', 'shared', 'cli']) {
      fs.cpSync(path.join(distDir, part), path.join(appPayload, part), { recursive: true });
    }
    fs.writeFileSync(path.join(appPayload, 'package.json'), JSON.stringify({ type: 'module' }) + '\n', 'utf8');

    // 内嵌独立核心二进制：原生壳直接启动它（noship --serve），最终用户无需安装 Node.js
    const corePath = path.join(macOSDir, 'NoShipCore');
    fs.copyFileSync(path.join(distDir, 'bin', 'noship'), corePath);
    fs.chmodSync(corePath, 0o755);

    launchBlock = `
    NSString *corePath = [[[NSBundle mainBundle] executablePath] stringByDeletingLastPathComponent];
    corePath = [corePath stringByAppendingPathComponent:@"NoShipCore"];
    NSString *dataDir = [NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject stringByAppendingPathComponent:@"No-Ship"];
    NSMutableDictionary *env = [[NSProcessInfo processInfo].environment mutableCopy];
    if (env[@"NOSHIP_DATA_DIR"] == nil) env[@"NOSHIP_DATA_DIR"] = dataDir;
    self.backendTask = [[NSTask alloc] init];
    self.backendTask.launchPath = corePath;
    self.backendTask.arguments = @[@"--serve"];
    self.backendTask.environment = env;
    @try {
        [self.backendTask launch];
    } @catch (NSException *e) {}
`;
  } else {
    const nodeBin = process.execPath;
    const entryJs = path.join(distDir, 'main', 'index.js');
    launchBlock = `
    self.backendTask = [[NSTask alloc] init];
    self.backendTask.launchPath = @"${nodeBin}";
    self.backendTask.arguments = @[@"${entryJs}"];
    @try {
        [self.backendTask launch];
    } @catch (NSException *e) {}
`;
  }

  const objcSource = `
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

// 界面语言：默认跟随系统 (zh* -> 中文，其余 -> 英文)；网页端切换语言后经 WKScriptMessageHandler 同步过来
static NSString *gLang = nil;
static NSString *L(NSString *zh, NSString *en) { return [gLang isEqualToString:@"en"] ? en : zh; }

// 透明标题栏下 WKWebView 会吞掉鼠标事件，顶部覆盖一条透明拖拽条以支持拖动/双击缩放窗口
@interface NoShipDragStrip : NSView
@end
@implementation NoShipDragStrip
- (BOOL)mouseDownCanMoveWindow { return YES; }
- (void)mouseDown:(NSEvent *)event {
    if (event.clickCount == 2) { [self.window performZoom:nil]; return; }
    [self.window performWindowDragWithEvent:event];
}
@end

@interface AppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler>
@property (strong, nonatomic) NSWindow *window;
@property (strong, nonatomic) WKWebView *webView;
@property (strong, nonatomic) NSStatusItem *statusItem;
@property (strong, nonatomic) NSTask *backendTask;
@property (assign, nonatomic) BOOL forceQuit;
@end

@implementation AppDelegate
${resolveNodeMethod}
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSString *sysLang = [NSLocale preferredLanguages].firstObject;
    gLang = [sysLang hasPrefix:@"zh"] ? @"zh-CN" : @"en";

    // 1. 自动启动内置的纯 TypeScript 本地核心主进程
${launchBlock}
    // 2. 顶部应用主菜单：⌘Q 退出、⌘W 关闭到托盘、⌘C/⌘V/⌘A 等编辑快捷键 (WKWebView 依赖主菜单分发)
    [self buildMainMenu];

    // 3. 创建 macOS 顶部菜单栏任务栏托盘图标 (NSStatusItem)
    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
    NSImage *trayIcon = [NSImage imageNamed:@"TrayIcon"];
    trayIcon.template = YES;
    self.statusItem.button.image = trayIcon;
    self.statusItem.menu = [self buildTrayMenu];

    // 4. 创建原生桌面窗口与 WKWebView
    NSRect frame = NSMakeRect(0, 0, 1240, 820);
    NSUInteger style = NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView;
    self.window = [[NSWindow alloc] initWithContentRect:frame styleMask:style backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"No-Ship";
    self.window.titlebarAppearsTransparent = YES;
    self.window.titleVisibility = NSWindowTitleHidden;
    self.window.contentMinSize = NSMakeSize(880, 600);
    self.window.delegate = self;
    [self.window center];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.userContentController = [[WKUserContentController alloc] init];
    [config.userContentController addScriptMessageHandler:self name:@"noship"];
    NSView *container = [[NSView alloc] initWithFrame:frame];
    self.webView = [[WKWebView alloc] initWithFrame:container.bounds configuration:config];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [container addSubview:self.webView];
    NoShipDragStrip *strip = [[NoShipDragStrip alloc] initWithFrame:NSMakeRect(0, frame.size.height - 30, frame.size.width, 30)];
    strip.autoresizingMask = NSViewWidthSizable | NSViewMinYMargin;
    [container addSubview:strip];
    self.window.contentView = container;
    [self.window makeKeyAndOrderFront:nil];

    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(450 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        [self reloadWebView];
    });
}

- (NSMenuItem *)addItem:(NSString *)title action:(SEL)action key:(NSString *)key to:(NSMenu *)menu {
    NSMenuItem *item = [menu addItemWithTitle:title action:action keyEquivalent:key];
    item.target = self;
    return item;
}

- (NSMenu *)buildTrayMenu {
    NSMenu *trayMenu = [[NSMenu alloc] initWithTitle:@"No-Ship"];
    [self addItem:L(@"显示 / 隐藏主窗口", @"Show / Hide Main Window") action:@selector(toggleMainWindow) key:@"" to:trayMenu];
    [trayMenu addItem:[NSMenuItem separatorItem]];
    [self addItem:L(@"刷新节点任务列表", @"Reload Node List") action:@selector(reloadWebView) key:@"" to:trayMenu];
    [self addItem:L(@"全局紧急自沉 (销毁全部节点与密钥)", @"Emergency Scuttle All (destroy all nodes and keys)") action:@selector(triggerPanicScuttle) key:@"" to:trayMenu];
    [trayMenu addItem:[NSMenuItem separatorItem]];
    [self addItem:L(@"退出 No-Ship", @"Quit No-Ship") action:@selector(quitApp) key:@"q" to:trayMenu];
    return trayMenu;
}

// 网页端 (src/renderer/i18n.ts) 切换界面语言后发来 {type: "language", lang: "zh-CN" | "en"}，据此重建主菜单与托盘菜单
- (void)userContentController:(WKUserContentController *)userContentController didReceiveScriptMessage:(WKScriptMessage *)message {
    if (![message.name isEqualToString:@"noship"]) return;
    id body = message.body;
    if (![body isKindOfClass:[NSDictionary class]]) return;
    if (![body[@"type"] isEqualToString:@"language"]) return;
    NSString *next = [body[@"lang"] isEqualToString:@"en"] ? @"en" : @"zh-CN";
    if ([gLang isEqualToString:next]) return;
    gLang = next;
    [self buildMainMenu];
    self.statusItem.menu = [self buildTrayMenu];
}

// 标准 macOS 主菜单；target 为 nil 的项走响应链 (WKWebView 处理 copy:/paste:/undo: 等)
- (void)buildMainMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];

    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"No-Ship"];
    [appMenu addItemWithTitle:L(@"关于 No-Ship", @"About No-Ship") action:@selector(orderFrontStandardAboutPanel:) keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [self addItem:L(@"显示主窗口", @"Show Main Window") action:@selector(showMainWindow) key:@"0" to:appMenu];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:L(@"隐藏 No-Ship", @"Hide No-Ship") action:@selector(hide:) keyEquivalent:@"h"];
    NSMenuItem *hideOthers = [appMenu addItemWithTitle:L(@"隐藏其他", @"Hide Others") action:@selector(hideOtherApplications:) keyEquivalent:@"h"];
    hideOthers.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
    [appMenu addItemWithTitle:L(@"全部显示", @"Show All") action:@selector(unhideAllApplications:) keyEquivalent:@""];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [self addItem:L(@"退出 No-Ship", @"Quit No-Ship") action:@selector(quitApp) key:@"q" to:appMenu];
    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    appItem.submenu = appMenu;
    [mainMenu addItem:appItem];

    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:L(@"编辑", @"Edit")];
    [editMenu addItemWithTitle:L(@"撤销", @"Undo") action:@selector(undo:) keyEquivalent:@"z"];
    NSMenuItem *redo = [editMenu addItemWithTitle:L(@"重做", @"Redo") action:@selector(redo:) keyEquivalent:@"z"];
    redo.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagShift;
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItemWithTitle:L(@"剪切", @"Cut") action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:L(@"拷贝", @"Copy") action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:L(@"粘贴", @"Paste") action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:L(@"全选", @"Select All") action:@selector(selectAll:) keyEquivalent:@"a"];
    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    editItem.submenu = editMenu;
    [mainMenu addItem:editItem];

    NSMenu *viewMenu = [[NSMenu alloc] initWithTitle:L(@"显示", @"View")];
    [self addItem:L(@"重新载入", @"Reload") action:@selector(reloadWebView) key:@"r" to:viewMenu];
    NSMenuItem *fullScreen = [viewMenu addItemWithTitle:L(@"进入全屏幕", @"Enter Full Screen") action:@selector(toggleFullScreen:) keyEquivalent:@"f"];
    fullScreen.keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;
    NSMenuItem *viewItem = [[NSMenuItem alloc] init];
    viewItem.submenu = viewMenu;
    [mainMenu addItem:viewItem];

    NSMenu *windowMenu = [[NSMenu alloc] initWithTitle:L(@"窗口", @"Window")];
    [windowMenu addItemWithTitle:L(@"最小化", @"Minimize") action:@selector(performMiniaturize:) keyEquivalent:@"m"];
    [windowMenu addItemWithTitle:L(@"缩放", @"Zoom") action:@selector(performZoom:) keyEquivalent:@""];
    [windowMenu addItemWithTitle:L(@"关闭窗口 (驻留菜单栏)", @"Close Window (stays in the menu bar)") action:@selector(performClose:) keyEquivalent:@"w"];
    [windowMenu addItem:[NSMenuItem separatorItem]];
    [windowMenu addItemWithTitle:L(@"前置全部窗口", @"Bring All to Front") action:@selector(arrangeInFront:) keyEquivalent:@""];
    NSMenuItem *windowItem = [[NSMenuItem alloc] init];
    windowItem.submenu = windowMenu;
    [mainMenu addItem:windowItem];

    NSApp.mainMenu = mainMenu;
    NSApp.windowsMenu = windowMenu;
}

- (void)showMainWindow {
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

// 窗口关闭到菜单栏后，点击 Dock 图标重新唤出主窗口
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    if (!flag) [self showMainWindow];
    return YES;
}

- (void)reloadWebView {
    NSURL *url = [NSURL URLWithString:@"http://127.0.0.1:17788/?shell=mac"];
    [self.webView loadRequest:[NSURLRequest requestWithURL:url]];
}

- (void)toggleMainWindow {
    if (self.window.isVisible && NSApp.isActive) {
        [self.window orderOut:nil];
    } else {
        [self showMainWindow];
    }
}

- (void)triggerPanicScuttle {
    NSURL *url = [NSURL URLWithString:@"http://127.0.0.1:17788/api/v1/nodes/scuttle-all"];
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
    req.HTTPMethod = @"POST";
    [[[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *d, NSURLResponse *r, NSError *e) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [self reloadWebView];
        });
    }] resume];
}

// 点击关闭按钮时最小化驻留至 macOS 顶部菜单栏托盘，不中断后台隐匿隧道
- (BOOL)windowShouldClose:(NSWindow *)sender {
    if (!self.forceQuit) {
        [self.window orderOut:nil];
        return NO;
    }
    return YES;
}

// ⌘Q / 托盘「退出」/ Dock「退出」统一走 terminate:，在 applicationWillTerminate 中结束后台核心进程
- (void)quitApp {
    self.forceQuit = YES;
    [NSApp terminate:nil];
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    if (self.backendTask && self.backendTask.isRunning) {
        [self.backendTask terminate];
    }
}
@end

int main(int argc, const char * argv[]) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        AppDelegate *delegate = [[AppDelegate alloc] init];
        app.delegate = delegate;
        [app run];
    }
    return 0;
}
`;

  const srcPath = path.join(distDir, 'mac', 'NoShipMac.m');
  const binPath = path.join(macOSDir, 'NoShipMac');
  fs.writeFileSync(srcPath, objcSource, 'utf8');
  try {
    execFileSync('/usr/bin/clang', [
      '-fobjc-arc',
      '-framework',
      'Cocoa',
      '-framework',
      'WebKit',
      srcPath,
      '-o',
      binPath,
    ]);
    fs.unlinkSync(srcPath);
    if (releaseBuild) {
      // 无开发者证书时使用 ad-hoc 签名，保证 Apple Silicon 上可启动（仍需用户首次手动放行）
      const appDir = path.join(distDir, 'mac', 'No-Ship.app');
      execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appDir]);
      const releaseDir = path.join(distDir, 'release');
      fs.mkdirSync(releaseDir, { recursive: true });
      const zipPath = path.join(releaseDir, `No-Ship-${pkgVersion}-macos-${process.arch}.zip`);
      fs.rmSync(zipPath, { force: true });
      execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', appDir, zipPath]);
      console.log(`[No-Ship Build] Release archive: dist/release/${path.basename(zipPath)}`);
    }
    console.log(`[No-Ship Build] Built native macOS Menu-Bar & Desktop client: dist/mac/No-Ship.app`);
  } catch (err) {
    // clang / 框架头不可用时不阻断其余构建，但必须打印原因，避免静默产出缺少可执行文件的 .app
    console.warn(`[No-Ship Build] macOS 原生壳编译失败: ${String(err?.stderr || err?.message || err).trim()}`);
  }
}
