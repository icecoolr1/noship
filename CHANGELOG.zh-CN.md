# 更新日志

[English](CHANGELOG.md) | [简体中文](CHANGELOG.zh-CN.md)

本文件记录项目所有值得注意的变更。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.9.0] - 2026-12-19

### 新增

- 新增与 macOS 能力对齐的 Windows 原生桌面客户端（[#35](https://github.com/icecoolr1/noship/issues/35)）。它是一个小型 WinForms（.NET Framework 4.8，Windows 10/11 自带）壳，用 WebView2 承载网页界面，并与独立核心 `NoShipCore.exe`、`renderer/` 资源一起打成 `No-Ship-<版本>-windows-x64.zip`，最终用户不需要 Node.js 或 Bun。壳以 `NOSHIP_DATA_DIR=%APPDATA%\No-Ship` 启动核心，打开带应用图标的 1240×820 窗口（最小 880×600），点关闭时隐藏到任务栏通知区托盘，托盘菜单与 macOS 一致（显示 / 隐藏主窗口、刷新节点任务列表、全局紧急自沉、退出 No-Ship），默认跟随系统语言并通过 WebView2 消息同步界面内切换的语言，再次启动时唤回已有窗口，退出时结束核心进程（Job 对象保证壳被强杀时核心也不会成为孤儿进程）。窗口与托盘图标由与 macOS 相同的帆船墨迹几何生成多尺寸 `.ico`。
- CI 新增 `windows-latest` 上的 `desktop-windows` 任务：构建 Windows 发布包，冒烟验证壳能启动核心、本地接口可访问、壳退出后核心随之退出，并把 zip 作为 `No-Ship-windows-x64` artifact 上传。发布工作流改为并行构建 macOS 与 Windows 发布包并同时上传两个 zip，正文按文件分别列出 SHA-256 校验和（[#35](https://github.com/icecoolr1/noship/issues/35)）。

### 变更

- 网页端在不存在 macOS WebKit 消息通道时，改用 `window.chrome.webview.postMessage` 发送语言切换消息，让 Windows 壳也能用同样的方式本地化托盘菜单（[#35](https://github.com/icecoolr1/noship/issues/35)）。

## [0.8.2] - 2026-12-08

### 修复

- 菜单栏托盘状态项原来是硬编码的飞碟 emoji 加应用名文字，不是真正的图标，和旁边其他应用的单色图标风格不搭。现在改为加载与 Dock 图标同一套帆船墨迹几何生成的模板图片（18pt，1x/2x/3x），由系统按菜单栏明暗自动着色，不再显示文字（[#33](https://github.com/icecoolr1/noship/issues/33)）。

## [0.8.1] - 2026-12-07

### 修复

- 应用图标里的帆船在 Dock 中显得太小，原因是图形只占方块宽度的约 56%。现在整体放大并居中，占比约 75%，帆、船身和两道缝的比例不变（[#31](https://github.com/icecoolr1/noship/issues/31)）。

## [0.8.0] - 2026-12-07

### 变更

- 更换 macOS 应用图标。生成的图形改为暖纸色圆角方块加一枚单色墨迹帆船，不再是蓝紫红渐变底、中间挖一个暗色圆洞的样式。帆上有一道 45° 细缝，帆与平底船身之间再留一道横缝，读起来是一艘被划去的船，而不是空心的圆。几何仍由 `scripts/icon.mjs` 绘制，用 `sips` / `iconutil` 打包，不引入任何依赖，16px 到 1024px 各档尺寸共用同一套形状（[#29](https://github.com/icecoolr1/noship/issues/29)）。

## [0.7.0] - 2026-12-07

### 新增

- 用 `bun build --compile` 产出独立核心二进制（bun 仅为构建工具，项目仍零 npm 依赖）。一个二进制两种用法：`noship` 跑 CLI，`noship --serve` 启动本地服务与网页界面；CLI 自启动后台核心改为用 `--serve` 自唤，不再寻找 `node`。macOS 发布包内嵌该二进制，原生壳直接启动它，**最终用户完全不再需要安装 Node.js**。独立二进制里的模块目录是 bunfs 虚拟路径，网页资源与数据目录改为按真实可执行文件位置解析。`scripts/build.mjs` 同时兼容 node 与 bun。CI 新增独立二进制任务，在真实的 macOS、Ubuntu、Windows runner 上编译并冒烟验证 `--serve`、网页界面与 CLI 自启动（[#24](https://github.com/icecoolr1/noship/issues/24)）。

### 变更

- 发布说明与 README 不再要求用户为客户端安装 Node.js；Node.js（或 bun）只在开发时需要。

## [0.6.0] - 2026-12-07

### 新增

- 朱拓银杏和叶脉留真皮肤在主内容背后加入带颗粒纹理的叶片拓印，并在右侧加入竖排题款（[#26](https://github.com/icecoolr1/noship/issues/26)）。

## [0.5.0] - 2026-12-07

### 新增

- 皮肤功能。侧边栏的主题按钮改为点击弹出皮肤菜单，不再循环切换：跟随系统、深色、浅色、朱拓银杏（暖纸 + 朱砂，衬线大写标题）、观景殿（纯白 + 靛蓝 + 荧光黄，直角）、叶脉留真（暖灰 + 红棕 + 鼠尾草绿，带纸纹）、Epinephrine（近黑 + 橙 + 品红）。菜单标出当前皮肤，每项带色块，选择、按 Esc 或点击别处后关闭。每个皮肤由少量原色推导出整套配色（含终端色板）；原有的 `noship-theme` 偏好值继续有效。皮肤清单在 `src/renderer/themes.ts`，并有测试保证它与文案和 CSS 定义一致。侧边栏的品牌图标已去掉，只保留名称和版本号（[#22](https://github.com/icecoolr1/noship/issues/22)）。

### 变更

- 深色与浅色改用暖中性色板，强调色为橙色 / 朱砂；此前以蓝色为主。

## [0.4.1] - 2026-12-07

### 移除

- 侧边栏的「新建任务」按钮。在默认的任务页、表单已展开时，它只会把焦点移到地域字段，看起来像没有反应。`⌘K` / `Ctrl+K` 快捷键行为不变：切到任务页、展开表单并聚焦地域（[#20](https://github.com/icecoolr1/noship/issues/20)）。

## [0.4.0] - 2026-12-07

### 新增

- 客户端界面支持中文 / 英文。默认跟随系统语言（任一中文 locale 用中文，其余回退英文），侧边栏底部新增语言按钮，在「跟随系统 → 中文 → English」间循环切换；偏好与主题一样保存在本机，切换即时生效、无需重载页面。`<html lang>` 与日期格式随当前语言变化。macOS 原生菜单栏、托盘菜单和「未找到 Node.js」提示也一并本地化：默认取系统语言，在界面内切换后通过 WebKit 消息通道同步重建。文案表在 `src/renderer/i18n.ts`，并有测试保证两种语言的 key 与占位符一致。命令行输出、AI Skill，以及本地服务和云厂商返回的错误信息保持不变（[#18](https://github.com/icecoolr1/noship/issues/18)）。

## [0.3.0] - 2026-12-07

### 新增

- 新增「监控」页和 `noship metrics [--refresh]`，展示每个节点的 CPU、内存、磁盘使用率及短期历史（最近 60 次，每分钟一次）。竞价节点读取云厂商监控 API（阿里云云监控 `DescribeMetricLast`、腾讯云 Monitor `GetMonitorData`、火山引擎 VolcObserve `GetMetricData`）；常态节点没有云凭证，通过 SSH 采集。取不到的指标显示「无数据」；竞价节点的云监控没有内存或磁盘数据（没装 agent）时，会通过 SSH 从节点本身补采。新增 HTTP 接口：`GET /api/v1/metrics`、`POST /api/v1/metrics/refresh`。监控读权限为可选，见 README 的「所需的云 API 权限」。腾讯云和火山引擎的监控调用目前只有模拟器测试（[#6](https://github.com/icecoolr1/noship/issues/6)）。
- 新增「终端」页，可在客户端里登录运行中的竞价或常态节点。底层调用系统 `ssh -tt`，使用节点自己的密钥，密钥只在连接瞬间解密。终端接口（`/api/v1/terminal/*`）只接受本机回环连接，要求 `Host` / `Origin` 同源并带随机会话令牌，最多同时 5 个会话，空闲 15 分钟或节点被销毁时自动断开。颜色使用主题变量，深色和浅色均适配。`vim` 这类全屏程序只做了部分支持；不通过命令行或 AI Skill 暴露（[#7](https://github.com/icecoolr1/noship/issues/7)）。
- 阿里云竞价节点就绪后，会在后台静默安装云监控插件，让内存和磁盘可以来自云监控。通过云监控 `InstallMonitoringAgent` 执行，不阻塞也不影响节点，出错直接忽略。需要 RAM 权限 `cms:InstallMonitoringAgent` 并依赖云助手，没有时行为不变（[#13](https://github.com/icecoolr1/noship/issues/13)）。
- 任务页的节点卡片新增「监控」「SSH」两个按钮：「监控」跳到监控页并高亮该节点；「SSH」跳到终端页并直接连接该节点（终端已连着其他节点时会提示先断开）（[#10](https://github.com/icecoolr1/noship/issues/10)）。

## [0.2.1] - 2026-12-06

### 修复

- 续期入口移到每张运行中竞价节点卡片的右上角，并改为带时长菜单（+1 小时到 +1 天）的按钮，不再是展开区里的原生下拉框。续期结果会显示在节点名称下方（成功为绿色，失败为红色并带原因），同时保留右下角通知（[#15](https://github.com/icecoolr1/noship/issues/15)）。

## [0.2.0] - 2026-12-06

### 新增

- 竞价节点支持续期：节点卡片上的时长下拉框与「续期」按钮、`noship extend <NODE_ID> --hours N`、`POST /api/v1/nodes/:id/extend`。节点内关机定时器、云端定时释放（阿里云 / 腾讯云）与本地到期时间会一起推迟，只有前两步成功才更新本地到期时间。节点须为运行中，单次续期 30 分钟到 7 天，续期后剩余时间最多 30 天，预算上限不会提高（[#11](https://github.com/icecoolr1/noship/issues/11)）。

## [0.1.0] - 2026-12-06

### 新增

- 竞价任务面板的标题下现在会显示等价的 `noship up` CLI 命令，并随表单实时更新（选中非默认凭证时附带 `--cred-id`）（[#3](https://github.com/icecoolr1/noship/issues/3)）。

## [0.0.3] - 2026-12-06

### 修复

- 账单页的「销毁与回收审计」列表现在支持分页和搜索：每次加载 20 条，滚动到底部自动加载更多，并提供搜索框（节点名、原因、云厂商、日期）。`GET /api/v1/billing/summary` 现在只携带最近 20 条审计以及 `scuttle_audit_total`，完整历史请使用新增的 `GET /api/v1/billing/audits`（[#2](https://github.com/icecoolr1/noship/issues/2)）。

## [0.0.2] - 2026-12-06

### 修复

- 凭证页的 CLI 示例命令现在会随所选云厂商、备注和地域更新，不再固定显示 `aliyun`（[#1](https://github.com/icecoolr1/noship/issues/1)）。

## [0.0.1] - 2026-12-06

首个公开版本。属于早期预发布版本，仍有已知 bug，后续可能有不兼容变更。仅支持 macOS（Apple Silicon）；Windows 与 Linux 未验证。

### 新增

- 纯 TypeScript、零 npm 依赖的桌面客户端：原生 macOS 菜单栏应用（WKWebView 窗口）、监听 `127.0.0.1:17788` 的本地 HTTP 服务、CLI（`bin/noship`）和 AI Skill。
- 阿里云、腾讯云、火山引擎驱动：凭证校验与余额查询、实时地域、实时机型与竞价价格 / 库存、下单、状态同步、释放、安全组端口放行。
- 协议：通过 sing-box 支持 VLESS + Reality、Hysteria 2、TUIC v5、Shadowsocks-2022。
- 竞价回收感知与可选的自动补齐，单节点 TTL 与预算上限，云端定时释放，实例内超时关机兜底。
- No-Chamber 加密金库：逐条 AES-256-GCM 信封加密，由硬件标识与本机种子经 HKDF-SHA256 派生密钥，销毁时清零并多遍覆写。
- Clash Verge Rev / Mihomo 输出：本机订阅（令牌跨重启保持不变）、单节点分享链接、一次性局域网订阅。
- 每台竞价节点自托管的 HTTPS 远程订阅：内置 ACME 客户端（RFC 8555 / 8738，`http-01`）为节点公网 IP 申请 Let's Encrypt 证书，自动续期；本机无法直连 Let's Encrypt 时，自动改由节点转发已签名的 ACME 请求。
- 深色 / 浅色 / 跟随系统主题 UI，任务大盘、订阅与账单视图。
- `npm run pack:mac` 构建可分发的、ad-hoc 签名的 macOS 应用及 zip 压缩包（`dist/release/`）。应用在启动时查找 `node`，金库保存在 `~/Library/Application Support/No-Ship`。
- MIT 许可证，中英文 README 与更新日志。

### 已知限制

- 腾讯云与火山引擎仅由模拟器覆盖，未用真实账号验证。
- Hysteria 2 / TUIC 部署，以及在真实手机客户端导入远程订阅，尚未端到端验证。
- macOS 应用未公证，首次启动需手动放行；需自行安装 Node.js 22.13+。
- 中国内地地域如未备案，80 端口可能被拦截，导致无法签发证书。

[Unreleased]: https://github.com/icecoolr1/noship/compare/v0.9.0...HEAD
[0.9.0]: https://github.com/icecoolr1/noship/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/icecoolr1/noship/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/icecoolr1/noship/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/icecoolr1/noship/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/icecoolr1/noship/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/icecoolr1/noship/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/icecoolr1/noship/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/icecoolr1/noship/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/icecoolr1/noship/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/icecoolr1/noship/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/icecoolr1/noship/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/icecoolr1/noship/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/icecoolr1/noship/compare/v0.0.3...v0.1.0
[0.0.3]: https://github.com/icecoolr1/noship/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/icecoolr1/noship/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/icecoolr1/noship/releases/tag/v0.0.1
