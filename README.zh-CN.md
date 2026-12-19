# No-Ship（无舰）

[English](README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: macOS](https://img.shields.io/badge/verified-macOS-lightgrey.svg)](#平台支持)

No-Ship（无舰）是一个**零 npm 依赖、纯 TypeScript** 的桌面客户端，用于编排**阿里云、腾讯云、火山引擎的竞价实例**，并把节点导出为 **Clash Verge Rev / Mihomo** 配置。自带菜单栏 / 托盘图标、CLI 和 AI Skill。

> 名称致敬《沙丘》中的伊克西安无舰（No-Ship）：在折叠空间中穿行而不被察觉的飞船。

> **早期预发布版本（v0.0.1）。** 项目处于早期阶段，仍有已知 bug，接口与数据格式可能在不通知的情况下变更。

> **欢迎共建，尤其欢迎接入更多云厂商。** 目前只支持三家云，其中两家还没有在真实账号上验证过。如果你在用其他云厂商，或者能帮忙验证已有的云厂商，请看[参与共建](#参与共建)。

![No-Ship：竞价节点页面（深色）](docs/screenshots/tasks.png)

## 这是什么？

一句话：**把云账号的 AccessKey 交给 No-Ship，点一下「拉起」，几分钟后你就在廉价的竞价实例上拥有了自己的代理节点，并且已经能导入 Clash；用完一键销毁，立刻停止计费。**

手动搭一台代理节点要经历：买服务器、SSH 登录、安装协议、手写 Clash 配置，还得记得删机器，否则一直扣费。No-Ship 把这整个生命周期自动化了：

| 没有 No-Ship | 使用 No-Ship |
| --- | --- |
| 在云控制台里凭感觉选地域和机型 | 实时列出地域、机型、**竞价价格与库存** |
| SSH 登录，安装并配置协议（VLESS Reality / Hysteria 2 / TUIC / SS-2022） | 通过 SSH 自动部署，并禁用密码登录、轮换密钥 |
| 手写 Clash / Mihomo 配置，IP 变了再改 | 自动生成订阅；手机可用 HTTPS 订阅链接或二维码导入 |
| 忘记释放服务器，收到意外账单 | TTL、单节点预算上限、云端定时释放，以及实例内超时关机兜底 |
| 竞价实例被回收，断网才发现 | 看门狗发现回收后，可在同地域自动补齐新节点 |
| 密钥留在 shell 历史和笔记里 | 所有机密存放在本地加密金库，销毁时擦除 |

**适合谁？** 想用自己的云账号，了解多云竞价实例、IP 证书（ACME）与 Mihomo 配置如何配合的学习者。它是纯本地工具：没有 No-Ship 服务端，不上传任何数据，你的电脑也不转发任何流量。

### 工作原理

```text
 你的云 AK/SK                         阿里云 / 腾讯云 / 火山引擎 API
 （加密封存在金库）  ───────────────▶  创建竞价实例 + 网络 + 安全组
                                                │
                                                ▼
                       SSH 部署 sing-box（VLESS Reality / Hy2 / TUIC / SS-2022）
                                                │
                                                ▼
        节点公网 IP ◀── Mihomo YAML ◀── No-Ship（桌面应用 / 托盘 / CLI / AI Skill）
                                                │
                       ┌────────────────────────┼─────────────────────────┐
                       ▼                        ▼                         ▼
              Clash Verge Rev            手机：HTTPS 远程订阅        分享链接 / 二维码
              （一键导入）             （节点公网 IP 的 Let's Encrypt 证书）  （单节点）
```

### 竞价节点与常态节点

No-Ship 管理两类节点，区别在于服务器归谁、由谁决定它的生命周期。

| | **竞价节点** | **常态（常驻）节点** |
| --- | --- | --- |
| 是什么 | No-Ship 通过云厂商 API 在你的云账号里创建的、按量计费的廉价**竞价（抢占式）实例** | 你**已经拥有**的服务器，通常是包年包月实例，或任何能 SSH 登录的 VPS |
| 如何添加 | 选择云厂商、地域、机型、协议、数量、存活时长和预算后拉起（UI、CLI 或 AI Skill） | 提供 IP 和 SSH **私钥**（PEM），No-Ship 通过 SSH 登录，**关闭密码登录**，把密钥**轮换**为全新的一把，并安装 sing-box |
| 是否需要云 API 密钥 | 需要（创建、查询、释放实例） | 不需要 |
| 生命周期 | 临时。**存活时长（TTL）**到期或达到**单节点预算**时自动释放；阿里云 / 腾讯云还会同时设置云端定时释放 | 长期。没有 TTL，不会自动释放 |
| 是否会被云厂商回收 | 会。看门狗能发现并在同地域补齐新节点 | 不会 |
| 费用 | 竞价小时单价 × 运行时长（估算） | 可选：填写月费后折算为小时费用 |
| HTTPS 远程订阅 | 支持，每台运行中的竞价节点都可提供 | 不支持（常态节点仍会出现在生成的 Clash 配置和分享链接中） |
| 「销毁」做什么 | 先释放云端实例，再擦除密钥 | 只从 No-Ship 移除并擦除本地密钥，**不会删除你的服务器** |

想要一次性、便宜、短期的节点时用竞价节点；已经为某台服务器付费、只想把它纳入管理和订阅时用常态节点。对常态节点，**你需要自己在云安全组 / 防火墙放行协议端口**，No-Ship 不会去操作不是它创建的主机的云控制台。

### 界面截图

界面支持中文 / English：默认跟随系统语言，也可以用侧边栏底部的语言按钮在「跟随系统 / 中文 / English」间切换（macOS 菜单栏和托盘会同步）。下列截图为中文界面，使用模拟云环境生成（没有真实实例和真实密钥），IP 为文档保留地址。

**竞价节点** —— 带实时价格的拉起表单，以及运行中节点的延迟、估算费用与剩余存活时间。支持跟随系统、深色、浅色、朱拓银杏、观景殿、叶脉留真、Epinephrine 七种皮肤，在侧边栏的皮肤菜单里切换。

| 深色 | 浅色 |
| --- | --- |
| ![竞价节点（深色）](docs/screenshots/tasks.png) | ![竞价节点（浅色）](docs/screenshots/tasks-light.png) |

**订阅** —— 一键导入 Clash Verge Rev、面向手机的节点 HTTPS 远程订阅，以及单节点二维码。

![订阅页面](docs/screenshots/subscription.png)

**凭证** —— AK/SK 先经云 API 校验再用 AES-256-GCM 封存，之后只显示脱敏值；页面同时给出等价的 CLI 命令。凭证由你在云厂商控制台申请，**请提前确保它具备查询和购买实例的权限**（见[所需的云 API 权限](#所需的云-api-权限)）。

![凭证页面](docs/screenshots/credentials.png)

**终端** —— 在客户端里登录运行中的节点，直接在页面里使用 shell。底层调用系统 `ssh -tt`，用节点自己的密钥（只在连接瞬间解密，不会发给页面），所以你的电脑必须能访问节点的 SSH 端口。本地服务只接受来自本机回环、`Host` / `Origin` 同源且带随机会话令牌的终端请求；空闲 15 分钟或节点被销毁时会自动断开。`vim` 这类全屏程序只做了部分支持。这是仅限界面的功能，有意不通过命令行或 AI Skill 暴露。

**账单** —— 实时燃烧率、各云厂商估算费用与账户余额，以及销毁与回收审计记录。

![账单页面](docs/screenshots/billing.png)

**监控** —— 每个节点的 CPU、内存、磁盘使用率和短期历史。竞价节点读取云厂商监控 API；常态节点没有云凭证，由 No-Ship 通过 SSH 采集。取不到的指标显示「无数据」，不会估算。命令行：`noship metrics`。

### 快速开始

```bash
git clone https://github.com/icecoolr1/noship.git && cd noship
npm test                      # 构建并运行测试（使用模拟云，不产生费用）
open dist/mac/No-Ship.app     # macOS
```

然后：**凭证** → 录入 AccessKey → **竞价节点** → 选择地域 / 机型 → **拉起** → **订阅** → 导入 Clash Verge Rev。环境要求与 release 压缩包见[安装](#安装)。

---

## 免责声明

**本项目仅用作交流学习与研究。**

- **请勿用于任何商业行为。**
- **请勿以任何方式违反任何国家或地区的法律法规**，包括你所在地以及你所操作服务器所在地的法律。了解并遵守相关法律是你自己的责任。
- 拉起节点会在你自己的云账号中创建**真实、计费**的资源。因使用本软件产生的费用、账号封禁、数据丢失或其他任何后果，作者与贡献者概不负责。
- 本软件按「现状」提供，不附带任何形式的担保，详见 [LICENSE](LICENSE)。

---

## 功能特性

- **纯 TypeScript，零 npm 依赖。** 云 API 签名、ACME、ECDSA / Ed25519、AES-GCM、二维码渲染和本地 HTTP 服务全部基于 Node.js 标准库实现，SSH 调用系统 `ssh`。
- **多云支持，无特定厂商依赖。** 所有云厂商都接在同一套驱动接口之后，不依赖任何单一厂商：可以只用一家、混合使用多家，也可以随时迁移。节点是标准 Linux 主机上的 sing-box，输出是标准的 Mihomo / Clash 配置，不会被某个云绑定。任何能通过 SSH 登录的主机也可以作为常态节点纳管，[接入新的云厂商](#如何接入一个云厂商)只需要实现对应驱动。
- **三大云厂商。** 阿里云（ECS）、腾讯云（CVM）、火山引擎（ECS）：凭证校验与余额查询、实时地域、实时机型与竞价价格 / 库存、下单、状态同步、释放。
- **客户端直连。** 生成的配置直接指向云主机公网 IP，本机不转发流量。
- **协议。** VLESS + Reality、Hysteria 2、TUIC v5、Shadowsocks-2022（节点端使用 sing-box）。
- **竞价回收感知。** 看门狗周期巡检实例状态，发现被回收后可在同地域自动补齐新节点。
- **费用保护。** 单节点 TTL 与预算上限，云端定时释放（阿里云 / 腾讯云），实例内超时关机兜底。
- **加密金库（No-Chamber）。** 云 AK/SK、节点 SSH 私钥、协议密钥各自使用 AES-256-GCM 信封加密；密钥加密密钥由硬件标识加本机种子经 HKDF-SHA256 派生。节点销毁时内存清零、磁盘文件多遍覆写。节点公网 IP 按产品决策明文保存。
- **HTTPS 远程订阅。** 每台运行中的竞价节点可用为自己公网 IP 申请的 Let's Encrypt 证书（ACME `http-01`，`shortlived` 配置）自托管 Mihomo YAML，手机在任意网络都能导入并更新订阅。也支持单节点分享链接和 90 秒一次性局域网订阅。
- **三种使用方式：** 桌面 UI（深色 / 浅色 / 跟随系统，中文 / English 界面语言），`noship` CLI，以及 [AI Skill](#ai-skill)（`.codebuddy/skills/noship/SKILL.md`），可让 AI 助手用自然语言操作。

## 平台支持

| 平台 | 状态 |
| --- | --- |
| macOS（Apple Silicon） | **已验证。** 原生菜单栏应用 + 窗口，提供 release 压缩包。 |
| Windows（x64） | **由 CI 构建并冒烟验证，尚未在真实机器上验证。** 原生托盘应用 + 窗口（WinForms + WebView2），提供 release 压缩包；需要 Microsoft Edge WebView2 Runtime（Windows 11 与大多数 Windows 10 已自带）。 |
| Linux | 核心层（本地服务、金库、云驱动、CLI、网页界面）由 CI 构建并测试；不提供桌面客户端，请用 CLI 和浏览器里的网页界面。 |

仅阿里云用真实账号验证过（余额、价格、下单、释放、含真实 Let's Encrypt 证书的远程订阅）。腾讯云与火山引擎按官方文档实现，并由 `tests/fakeCloud.ts` 模拟器覆盖，请视为**实验性**。Hysteria 2 / TUIC 节点部署，以及在真实手机客户端上导入远程订阅，也尚未端到端验证。

## 环境要求

- **运行** macOS 或 Windows 客户端：什么都不用装——v0.7.0 起 macOS 应用与 Windows 客户端都内嵌 `bun build --compile` 产出的独立核心二进制，不再依赖 Node.js 或 Bun。Windows 客户端（Windows 10/11 x64）还需要 Microsoft Edge WebView2 Runtime，Windows 11 与大多数 Windows 10 已自带。
- 构建或运行 macOS 应用需要 macOS，本机构建 Windows 客户端需要 Windows 与 .NET SDK（CI 的 Windows runner 会自动构建）；需要系统自带的 `ssh` 命令（用于部署和管理节点），Windows 10+ 和常见 Linux 发行版也已内置。
- **开发**：Node.js 22.13 及以上，或 [Bun](https://bun.sh) 1.4 及以上（独立二进制由 Bun 编译，CI 会自动安装）。Windows / Linux：`git clone` 后构建，然后 `node dist/main/index.js` / `./dist/bin/noship --serve`（网页界面在 `http://127.0.0.1:17788`）或 `noship` CLI。三个系统上的构建、测试和独立二进制冒烟均由 CI 覆盖，Windows 桌面客户端也由 CI 构建。
- 带 AccessKey 的云账号。建议使用**子账号**，权限包括：ECS/CVM 实例与镜像读写、VPC / 子网 / 安全组读写、账单余额只读（可选，无此权限时余额显示「—」）。具体的 API 动作见[所需的云 API 权限](#所需的云-api-权限)。
- 竞价节点需能访问 GitHub（下载 sing-box）。远程订阅需要节点 TCP 80 端口可从公网访问；中国内地地域如未备案，80 端口可能被云厂商拦截。

### 所需的云 API 权限

凭证由你在云厂商控制台自行申请。**添加凭证前，请先确认该账号 / 子账号具备查询和购买（创建）实例的权限**，否则校验或拉起时会报权限错误。下表是 No-Ship 实际调用的 API 动作（「写」类动作会创建或删除计费资源和网络资源）：

| | 阿里云（ECS / VPC / BSS） | 腾讯云（CVM / VPC / Billing） | 火山引擎（ECS / VPC / Billing） |
| --- | --- | --- | --- |
| **只读**（校验、地域、机型、价格、库存、状态、余额） | `DescribeRegions`、`DescribeAvailableResource`、`DescribeInstanceTypes`、`DescribeSpotPriceHistory`、`DescribeImages`、`DescribeInstances`、`DescribeVpcs`、`DescribeVSwitches`、`DescribeSecurityGroups`、`QueryAccountBalance`（可选） | `DescribeRegions`、`DescribeZoneInstanceConfigInfos`、`DescribeImages`、`DescribeInstances`、`DescribeVpcs`、`DescribeSubnets`、`DescribeSecurityGroups`、`DescribeInstancesActionTimer`、`DescribeAccountBalance`（可选） | `DescribeRegions`、`DescribeAvailableResource`、`DescribeInstanceTypes`、`DescribeSpotPriceHistory`、`DescribeImages`、`DescribeInstances`、`DescribeVpcs`、`DescribeSubnets`、`DescribeSecurityGroups`、`QueryBalanceAcct`（可选） |
| **监控**（可选；竞价节点的 CPU / 内存 / 磁盘） | `DescribeMetricLast`（云监控；RAM 权限点名为 `cms:QueryMetricLast`） | `GetMonitorData`（Monitor） | `GetMetricData`（VolcObserve） |
| **写**（拉起、释放与续期） | `RunInstances`、`DeleteInstances`、`CreateVpc`、`CreateVSwitch`、`CreateSecurityGroup`、`AuthorizeSecurityGroup`、`RevokeSecurityGroup`、`ModifyInstanceAutoReleaseTime` | `RunInstances`、`TerminateInstances`、`CreateVpc`、`CreateSubnet`、`CreateSecurityGroup`、`CreateSecurityGroupPolicies`、`DeleteSecurityGroupPolicies`、`DeleteInstancesActionTimer`、`ImportInstancesActionTimer` | `RunInstances`、`DeleteInstance`、`CreateVpc`、`CreateSubnet`、`CreateSecurityGroup`、`AuthorizeSecurityGroupIngress`、`AuthorizeSecurityGroupEgress`、`RevokeSecurityGroupIngress` |
| **写，可选**（竞价节点静默安装云监控插件） | `InstallMonitoringAgent`（云监控；RAM 权限点名为 `cms:InstallMonitoringAgent`） | 不涉及 | 不涉及 |

说明：

- 最省事的做法是建一个**子账号**，授予云厂商的 ECS/CVM 与 VPC 管理权限，再加账单只读。余额动作可选：没有它余额显示「—」，其他功能不受影响。
- 如需更严格的策略，按上表逐项授权即可。缺少读类动作会导致地域 / 机型 / 价格列表不可用；缺少写类动作会导致无法拉起或释放。
- 监控动作可选：没有它时，监控页对竞价节点显示云厂商返回的权限错误，其他功能不受影响。内存和磁盘通常需要实例上装有云厂商的监控 agent；云端没有时，No-Ship 会通过 SSH 从节点本身补采（显示为「云监控 + SSH」），SSH 也失败才显示「无数据」。
- 节点续期（延长存活时间）在阿里云调用 `ModifyInstanceAutoReleaseTime`，在腾讯云调用 `*InstancesActionTimer` 这几个动作；火山引擎的续期不调用云 API。
- 常态节点完全不需要云凭证，指标通过 SSH 采集（只读 `/proc` 与 `df`）。
- 可选：阿里云竞价节点就绪后，No-Ship 会在后台静默尝试安装云监控插件（**写**操作 `InstallMonitoringAgent`，RAM 权限 `cms:InstallMonitoringAgent`，需要云助手）。没有权限时行为不变，节点不受影响。
- 云厂商返回的权限错误会原样显示在界面和 CLI 中。

### 云厂商的业务限制

No-Ship 是代你调用云厂商的 API，所以**云厂商本身的限制依然全部生效**，而且这些规则可能随时变化、不会另行通知。请在开始前**提前了解**云厂商当前的文档和控制台提示。例如：

- **账户余额 / 保证金。** 以阿里云为例，可能要求账号余额超过 100 元才允许创建竞价实例。余额不足时，即使凭证有效，下单也会失败。
- **实名认证、账号状态和付款方式**，可能是创建任何实例的前提。
- **配额与库存。** 竞价库存、各地域实例数量上限和 vCPU 配额因账号而异且不断变化；显示有库存的机型，下单前也可能售罄。
- **地域与网络规则。** 部分地域有额外要求，例如中国内地的 ICP 备案（未备案时 80 端口常被拦截，会导致 HTTPS 远程订阅无法使用），或对出网流量、公网 IP 的限制。
- **价格与回收。** 竞价价格会波动，实例随时可能被回收；No-Ship 显示的是云厂商在当时给出的价格。
- **服务条款。** 把云服务器用于你设想的用途，可能受云厂商条款或当地法律限制，这是你自己的责任，见[免责声明](#免责声明)。

下单失败时，No-Ship 会显示云厂商返回的错误信息，请先从它入手排查。这些限制 No-Ship 无法绕过。

### 公网流量费用

No-Ship 创建的实例都是 VPC 网络，公网带宽**按使用流量计费**（上限 100 Mbps）：阿里云为 `InternetChargeType=PayByTraffic`，腾讯云为 `TRAFFIC_POSTPAID_BY_HOUR`，火山引擎为按流量计费的 EIP。按流量计费意味着空闲时不收费，但**用掉的流量要付费**，而且界面上的费用估算**不含流量**。

- **只有出方向收费。** 实例从公网接收数据（入方向）不计费；实例发往公网的数据（出方向）按 GB 计费。
- **作为代理节点使用时，你的下载量约等于出方向流量。** 你通过节点看的视频、下载的文件，先进入实例（免费），再由实例转发给你（计费）。大致量级：

| 内容 | 码率（约） | 每小时出流量（约） |
| --- | --- | --- |
| 1080p 视频 | 3–5 Mbps | 1.4–2.3 GB |
| 4K 视频 | 15–25 Mbps | 7–11 GB |

码率因平台和片源而异，以云厂商账单为准。

**阿里云：用 CDT 领取免费额度。** 云数据传输 CDT 为每个账号每月提供 220 GB 公网出流量免费额度（中国内地地域 20 GB，非内地地域 200 GB）。No-Ship 创建的是 VPC 类型、按流量计费的 ECS 实例，正好符合条件，**不需要改任何配置或代码**。CDT 是账号级的，No-Ship 不会代你开通，请按[官方文档](https://help.aliyun.com/document_detail/337835.html)到 CDT 控制台的「云产品升级至 CDT 计费」页面确认：ECS 显示「默认已升级」即已生效；显示「未升级」时点「去升级」，存量实例实时生效。注意：

- 免费额度只抵扣**出方向**流量，且按**账号**共享：同一账号下其他按流量计费的 ECS、EIP、CLB 会一起消耗，不按实例分配。
- 每月 1 日重置，不结转。超出后按阶梯计费，内地 BGP 约从 0.8 元/GB 起（各地域不同，以官网价格为准），也可以购买 CDT 流量包抵扣。
- 流量较大时优先考虑非内地地域（200 GB 而不是 20 GB），但竞价单价和可用机型因地域而异，请结合价格列表权衡。

腾讯云与火山引擎同样是按流量计费，是否有免费额度或流量包，以各自控制台和官方文档为准。

## 安装

### 方式一：macOS release 压缩包

1. 从 [Releases](https://github.com/icecoolr1/noship/releases) 下载 `No-Ship-<版本>-macos-arm64.zip` 并解压。
2. 无需安装任何依赖——应用内嵌独立核心二进制（v0.7.0 起；此前需要自行安装 Node.js 22.13+）。
3. 应用仅做 **ad-hoc 签名，未公证**。请移到 `/Applications`，首次启动时右键 →「打开」，或执行：

   ```bash
   xattr -dr com.apple.quarantine /Applications/No-Ship.app
   ```

应用数据（加密金库）保存在 `~/Library/Application Support/No-Ship`，可用环境变量 `NOSHIP_DATA_DIR` 覆盖。

### 方式二：Windows release 压缩包（x64）

1. 从 [Releases](https://github.com/icecoolr1/noship/releases) 下载 `No-Ship-<版本>-windows-x64.zip`，解压到任意目录（例如 `%LOCALAPPDATA%\Programs\No-Ship`）。`No-Ship` 文件夹里的文件要放在一起：`No-Ship.exe` 会启动同目录的 `NoShipCore.exe`，并从 `renderer` 子目录加载网页界面。
2. 无需安装 Node.js 或 Bun。窗口由 Microsoft Edge WebView2 Runtime 渲染，Windows 11 与大多数 Windows 10 已自带；如缺失请安装 [Evergreen WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。构建未做代码签名，首次启动时 SmartScreen 可能会提示。
3. 运行 `No-Ship.exe`。点关闭只会隐藏到任务栏通知区托盘，需要退出时在托盘菜单里选「退出 No-Ship」。应用数据（加密金库）保存在 `%APPDATA%\No-Ship`，可用环境变量 `NOSHIP_DATA_DIR` 覆盖。该客户端已在 CI 中构建并冒烟验证，但尚未在真实机器上验证。

### 方式三：从源码构建

```bash
git clone https://github.com/icecoolr1/noship.git
cd noship
npm test              # 编译、生成 dist/mac/No-Ship.app、运行测试
open dist/mac/No-Ship.app

# 或仅运行本地服务，访问 http://127.0.0.1:17788
npm start

# 在 dist/release/ 下生成可分发压缩包（macOS 在 macOS 上构建，Windows 在 Windows 上构建）
npm run pack:mac
npm run pack:win      # Windows：需要 PATH 中有 .NET SDK，产出 No-Ship-<版本>-windows-x64.zip
```

开发构建的金库位于 `<仓库>/.noship-chamber`（已被 git 忽略），且应用内记录了本机 `node` 的绝对路径，不可移植；需要可分发的应用请用 `npm run pack:mac`（Windows 上用 `pack:win`）。

## 使用

### 桌面应用

1. **凭证**：录入 AccessKey。保存前会先调用云 API 校验（查询余额），校验失败不会保存。
2. **任务**：选择云厂商、凭证、地域、机型（实时列表，或任意自定义机型 ID）、协议、数量、存活时长和预算后拉起。拉起会**创建计费实例**。
3. **订阅**：复制 Clash Verge Rev 导入链接、远程订阅地址、单节点分享链接，或扫码。
4. 关闭窗口会驻留托盘；托盘菜单可查看实时费率、常用操作和「全局紧急自沉」。

### CLI

```bash
./bin/noship status
./bin/noship cred add --provider aliyun --ak <ACCESS_KEY> --sk <SECRET_KEY> --alias "我的账号"
./bin/noship cred balance <CRED_ID>
./bin/noship regions --provider tencent --refresh
./bin/noship types --provider aliyun --region cn-hongkong
./bin/noship types --provider aliyun --region cn-hongkong --type ecs.c8i.4xlarge

# 会创建真实计费实例。不传 --type 时选最便宜的有库存机型。
./bin/noship up --provider aliyun --region cn-hongkong --count 1 \
  --type ecs.c7.large --protocol vless-reality --ttl 7200 --budget 5

./bin/noship tasks
./bin/noship clash                 # Verge 导入链接
./bin/noship clash --remote        # 远程订阅地址与各节点状态（--remote-sync 立即同步）
./bin/noship clash --links         # 单节点分享链接
./bin/noship clash --mobile-qr     # 一次性局域网订阅（90 秒）
./bin/noship billing

./bin/noship extend <NODE_ID> --hours 2   # 续期：推迟竞价节点的自动释放时间（会增加计费时长）
./bin/noship down <NODE_ID>           # 释放实例并擦除密钥
./bin/noship down <NODE_ID> --force   # 云端释放失败时仅从本地移除
./bin/noship down --all
```

CLI 需要连接正在运行的桌面应用，请先启动应用。release 压缩包内置了 CLI：`No-Ship.app/Contents/Resources/app/cli/index.js`（用 `node` 运行）。

### AI Skill

仓库在 `.codebuddy/skills/` 下带有两个 AI Skill。Skill 是带简短描述头的 Markdown 文件，AI 助手在你的请求匹配时加载它，并按其中的指引操作。

| Skill | 面向谁 | 作用 |
| --- | --- | --- |
| [`noship`](.codebuddy/skills/noship/SKILL.md) | **使用者** | 让 AI 助手用自然语言通过 `./bin/noship` CLI 操作 No-Ship：查看状态与任务、录入凭证、查询地域和实时竞价价格、拉起或销毁节点、纳管常态节点、导出 Clash / 手机订阅、查询账单。 |
| [`noship-dev-conventions`](.codebuddy/skills/noship-dev-conventions/SKILL.md) | **贡献者 / 维护者** | 给助手的仓库规则：约定式提交、`fix` / `feat` 先建 issue、分支 + worktree + 人类合入、版本号、tag 与 release 步骤。见[参与共建](#参与共建)。 |

**使用 `noship` skill。** 用支持读取 `.codebuddy/skills/` 的 AI 编程助手（如 CodeBuddy）打开本仓库，skill 会被自动识别；其他助手可以把 `.codebuddy/skills/noship/SKILL.md` 当作指令提供给它。然后直接对话即可，例如：

- “看一下 No-Ship 的状态和运行中的节点。”
- “列出阿里云的地域，以及香港最便宜的有库存竞价机型。”
- “在香港拉一台 VLESS Reality 节点，存活 2 小时，预算 5 元。”
- “给我手机用的 Clash 订阅。” / “销毁所有节点。”

这个 skill 会让助手做什么、不做什么：

- 调用 CLI 时带 `--json` 并如实转述结果，包括单台失败的原因（如库存不足、权限不足），不隐瞒。
- **拉起节点会创建计费实例。** skill 要求助手先和你确认云厂商、地域、机型、单价、数量和存活时长，且只在你明确说“拉起 / 买 / 申请”时才执行。没说数量时只拉 **1 台**。
- `down --force`（云端未确认释放就仅从本地移除）只在你确认实例已被手动释放后才使用，否则实例会继续计费。
- 不输出私钥和 AK/SK，常态节点只用 PEM 私钥（绝不用密码），费用一律标注为估算。

应用（或 CLI 自动拉起的后台服务）需要在运行；助手做的所有操作都会实时显示在桌面 UI 和托盘里。在对话里输入 AK/SK 属于敏感操作，建议改在应用的「凭证」页面录入。

### 本地 API

应用监听 `127.0.0.1:17788`（可用 `NOSHIP_ADDR` 修改），仅绑定回环地址。主要接口：

```text
GET  /api/v1/cloud/regions?provider=aliyun|tencent|volcengine[&credential_id=..][&refresh=1]
GET  /api/v1/cloud/instance-types?provider=..[&credential_id=..][&region=..][&custom=<机型>][&refresh=1]
POST /api/v1/credentials/:id/balance
POST /api/v1/nodes/spot                    # 创建真实实例
POST /api/v1/nodes/:id/scuttle[?force=1]
GET  /api/v1/billing/audits?q=<关键词>&offset=0&limit=20   # 分页 / 可搜索的销毁审计
GET  /api/v1/clash/bundle
POST /api/v1/clash/remote-sub/sync
POST /api/v1/clash/remote-sub/rotate       # 更换订阅令牌，旧地址立即失效
POST /api/v1/clash/mobile-token            # 一次性局域网订阅
```

完整设计见 [`docs/product-and-architecture.md`](docs/product-and-architecture.md)。

## 远程订阅的工作方式

竞价节点进入 `running` 后，应用会在云安全组放行 80 端口（仅用于 ACME 验证）和一个订阅端口，通过 SSH 安装一个仅用 `python3` 标准库的 HTTPS 服务，经 ACME `http-01` 为节点公网 IP 申请 Let's Encrypt 证书，并把最新 Mihomo YAML 推送到每个节点。订阅地址形如 `https://<节点IP>:<端口>/<令牌>/clash.yaml`，令牌错误返回 404。证书剩余不足 4 天时自动续期。ACME 失败 30 分钟后重试（避免触发 Let's Encrypt 限流），其他失败 15 秒后重试。令牌与 ACME 账户私钥保存在加密金库中，证书私钥只存在于节点上。测试时可设置 `NOSHIP_ACME_DIRECTORY` 改用 Let's Encrypt staging。

## 安全说明

- 密钥绝不以明文落盘；UI、CLI 与 API 响应只显示脱敏值（如 `LTAI****9988`），错误信息会抹除 AK/SK。
- 金库密钥由机器标识派生，金库文件无法在另一台机器上解密。
- 界面显示的费用只是**估算**（竞价单价 × 运行时长），不含流量（见[公网流量费用](#公网流量费用)），以云厂商账单为准。请务必在云控制台确认没有遗留的运行实例。
- 请勿通过云控制台或厂商 API 直接操作由 No-Ship 纳管的节点（释放、停机、重置等）。应用无法感知这类操作；需要下线节点时，请使用应用内的「自沉」或 `./bin/noship down <NODE_ID>`。
- 请勿提交或分享 `.noship-chamber/`、`~/Library/Application Support/No-Ship` 与 `%APPDATA%\No-Ship`。

## 目录结构

```text
bin/noship                 CLI 入口
docs/                      产品与架构说明
scripts/                   build.mjs（TS 转 JS、macOS 应用包、Windows 桌面包、release）、icon.mjs、windows/（WinForms + WebView2 壳）
src/shared/                共享领域类型
src/main/                  主进程：加密、金库、云驱动（src/main/cloud/drivers）、部署、Clash、ACME、
                           远程订阅、计费看门狗、托盘、本地服务
src/renderer/              UI（HTML / CSS / TypeScript，本地 SVG 二维码）
src/cli/                   CLI 实现
tests/                     使用模拟云与模拟 ACME 服务的端到端测试
.codebuddy/skills/         AI Skill：noship（通过 CLI 操作应用）、noship-dev-conventions（仓库规则）
```

## 参与共建

**No-Ship 的设计目标就是便于扩展，欢迎任何形式的贡献**：提 bug、修复、文档、翻译、测试，以及最重要的——**接入更多云厂商**。

### 最需要的帮助

1. **接入新的云厂商。** 适合的候选（有便宜的竞价 / 抢占式实例、有 HTTP API、能分配公网 IPv4）：AWS、Google Cloud、Azure、Oracle Cloud、华为云、百度智能云、Vultr、Linode（Akamai）、DigitalOcean、Hetzner 等。请选一家你确实有账号的，这样才能真实测试。
2. **验证已有的云厂商。** 腾讯云和火山引擎是按公开 API 文档实现的，只有模拟器覆盖。用真实账号跑一遍，反馈（或直接修复）与文档不一致的地方，价值很大。
3. **Windows 与 Linux。** Windows 桌面客户端已由 CI 构建并冒烟验证，但还没人在真实机器上运行过；Linux 仍没有桌面客户端，对应代码分支也未经真机验证。
4. **真机验证。** 在 Clash Mi / FlClash 等 Mihomo 客户端导入远程订阅，以及 Hysteria 2 / TUIC 节点部署。
5. 文档、翻译、界面细节和测试。

### 如何接入一个云厂商

每个云厂商就是 [`src/main/cloud/drivers/types.ts`](src/main/cloud/drivers/types.ts) 中 `CloudDriver` 接口的一个实现，可参考 [`aliyun.ts`](src/main/cloud/drivers/aliyun.ts)、[`tencent.ts`](src/main/cloud/drivers/tencent.ts)、[`volcengine.ts`](src/main/cloud/drivers/volcengine.ts)。

1. **驱动**：新建 `src/main/cloud/drivers/<厂商>.ts`，实现 `CloudDriver`：`queryBalance`、`verify`、`listSpotTypes`、`quoteType`、`launch`、`describe`、`terminate`、`openPorts`。价格、库存、规格必须来自云厂商接口，不能写死表格。
2. **请求签名 / HTTP**：如果厂商的签名方式我们还没有，加到 [`src/main/cloud/signing.ts`](src/main/cloud/signing.ts)。保持零依赖：只用 Node.js 标准库。
3. **地域**：在 [`src/main/cloud/regions.ts`](src/main/cloud/regions.ts) 中加入实时地域查询和一份简短的内置兜底列表。
4. **注册**：在 `src/shared/models.ts` 的 `CloudProviderType` 里加上厂商 ID，然后在 `src/main/cloud/orchestrator.ts`、`src/main/server.ts`、`src/main/billing/manager.ts`、`src/renderer/app.ts` 的驱动映射、名称和默认地域中登记，并更新 `src/cli/index.ts` 的用法文本。搜索 `volcengine` 就能找到所有位置。
5. **测试**：扩展 `tests/fakeCloud.ts` 里的模拟器，并在 `tests/noship.test.ts` 增加用例。测试**绝不能**调用真实云厂商，也不能产生费用。
6. **文档**：在两份 README 中更新功能列表和平台支持说明，在两份更新日志中增加条目，并如实写明该驱动是否在真实账号上验证过。

对厂商代码的几条要求：不得在日志或返回值里出现明文 AK/SK（错误信息必须抹除），厂商支持时必须设置 TTL / 定时释放，只放行必要的端口。

### 贡献流程

- 任何 bug 修复或新功能，**先提 issue** 说明问题或方案。issue 和 pull request 使用**英文**撰写。
- 在**分支**上开发（`fix/<issue编号>-<简述>` 或 `feat/<issue编号>-<简述>`），提交 pull request 并写 `Closes #<issue编号>`，由维护者合入。
- 提交信息遵循 [约定式提交](https://www.conventionalcommits.org/zh-hans/v1.0.0/)，例如 `feat(cloud): add vultr driver`、`fix(vault): …`。
- 推送前运行 `npm test`，确保通过。
- **不要提交任何敏感信息**：AK/SK、token、私钥、节点 IP、本机绝对路径，或 `.noship-chamber/` 中的任何内容。把日志贴进 issue 前请先脱敏。
- 维护者的详细流程（分支、worktree、版本号、发版）见 [`.codebuddy/skills/noship-dev-conventions/SKILL.md`](.codebuddy/skills/noship-dev-conventions/SKILL.md)。

提交贡献即表示你同意你的贡献以 [MIT 许可证](LICENSE) 授权，并且只会加入符合相关司法辖区法律以及目标云厂商服务条款的集成和功能。参见[免责声明](#免责声明)。

## 开发

```bash
npm run check   # 仅语法检查
npm test        # 构建并运行测试（node:test）
```

测试使用模拟的云 API 与 ACME 服务，不会访问真实云厂商，也不会产生费用。

## 更新日志

见 [CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md)。

## 致谢

No-Ship 站在这些开源项目的肩膀上，感谢它们的作者和维护者。

- **[sing-box](https://github.com/SagerNet/sing-box)**：通用代理平台，No-Ship 在每个节点上部署它来提供 VLESS Reality、Hysteria 2、TUIC v5 和 Shadowsocks-2022。
- **[Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev)**：基于 Mihomo 的 Clash 客户端，No-Ship 生成的订阅和一键导入都以它为目标。
- **[Bun](https://github.com/oven-sh/bun)**：独立二进制背后的 JavaScript 运行时与打包器。v0.7.0 起，`bun build --compile` 把本地服务与 CLI 打成单个核心二进制并内嵌进桌面客户端，用户无需再安装任何运行时。Bun 采用 MIT 许可证，其运行时随该二进制一并分发。

sing-box 与 Clash Verge Rev 不内置也不再分发：sing-box 在部署时由云节点自行下载，Clash Verge Rev 由你自己安装。各项目受其自身许可证约束，请遵守。

## 许可证

[MIT](LICENSE)。使用同时受上文[免责声明](#免责声明)约束。欢迎共建，见[参与共建](#参与共建)。
