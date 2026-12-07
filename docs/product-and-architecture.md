# No-Ship（无舰）产品需求与技术架构设计文档（v2.0 纯 TypeScript 跨平台桌面端）

> *"A No-Ship cannot be seen by prescience or any mechanical detector. It moves through Foldspace without leaving a trace."*

## 1. 产品概述与定位

### 1.1 背景与目标
为满足开发者在跨地域网络调试、技术交流与学习场景下的 VPC 网络接入需求，**No-Ship（无舰）** 提供一套运行于用户本机的**纯 TypeScript 跨平台（macOS / Windows / Linux）多云竞价节点自动化编排与零明文隐私代理桌面客户端**。

系统利用云厂商低成本的**竞价实例（Spot Instance）**实现节点“即用即买、被收回自动漂移、用完即毁”，同时兼容用户已有的**包年包月常态化主机**纳管，统一输出符合 **Clash Verge Rev (Mihomo 内核)** 标准的桌面端与移动端连接配置，并提供 **任务栏系统托盘（System Tray）+ CLI + AI Skill** 三位一体的极简操控体验。

### 1.2 核心概念映射（致敬《沙丘》）
- **`No-Ship`（无舰）**：纯 TypeScript 跨平台隐私代理桌面客户端与多云节点编排系统。
- **`No-Chamber`（无室）**：本地硬件绑定的零明文信封加密金库（Vault），封装云厂商 API Key、SSH 私钥与协议密钥，拒绝一切外部与人工明文窥探；节点公网 IP 按产品决策明文保存在金库外层加密之内。
- **`Navigator`（领航员）**：桌面端主进程控制器（`NavigatorDesktopController`），负责多云航线探测（竞价询价）、竞价回收感知与自动漂移自愈、SSH 免密加固与多协议部署。
- **`Foldspace`（折叠空间）**：面向 Clash Verge Rev 与移动端输出的动态多协议配置网络——客户端直连云主机，不在本机做任何流量转发。
- **`Scuttle`（自沉）**：云主机一键级联销毁与本地密钥 3 遍随机覆写擦除（Crypto-Shredding）。

### 1.3 五大核心安全与稳定性红线
1. **本地零明文密钥与仅软件可解密（App-Only Decryption）**：任何云厂商 API Key、SSH 私钥、协议密钥均不在本地磁盘以明文落地，且 API、CLI 与 UI 物理上不提供明文读取或导出能力；节点公网 IP 为明文（受金库外层信封加密保护）。
2. **纯密钥免密加固（Key-Only Instance Security）**：全流程禁用主机密码登录，每个节点采用独立内存生成的临时 `Ed25519` 密钥对；常态化节点纳管时自动执行密钥轮换（Key Rotation）。
3. **密钥随实例同生共死（Crypto-Shredding）**：实例自沉、被云厂商回收或常态化节点移除时，对应私钥立即执行内存清零（`Buffer.fill(0)`）与磁盘密文文件 3 遍随机覆写（`0xFF` $\to$ `0x00` $\to$ CSPRNG 随机噪声 + `fsync`）。
4. **竞价实例回收感知与自动漂移自愈（Spot Reclaim Awareness & Self-Healing）**：实时感知云厂商竞价实例提前回收预告（`reclaim_warning`）与强制收回事件（`reclaimed`），自动销毁被收回节点的本地密钥并立即在同地域漂移补齐新竞价实例，确保网络不断流。
5. **云资源零残留（Zero-Orphan Cloud Resources）**：竞价实例一键自沉（Scuttle）时，级联清理关联的弹性公网 IP、安全组与云端密钥对。

---

## 2. 纯 TypeScript 跨平台桌面端总体架构

系统摒弃复杂的多语言与浏览器插件桥接，统一收敛为 **100% 纯 TypeScript 单一代码库**，同时支持 **桌面主窗口 + 跨平台系统任务栏托盘 + `./bin/noship` CLI + AI Skill**：

```text
+-----------------------------------------------------------------------------------+
|                   用户本地桌面环境 (macOS / Windows / Linux)                       |
|                                                                                   |
|  +-----------------------+  +-----------------------+  +-----------------------+  |
|  | 1. 跨平台任务栏托盘    |  | 2. 桌面端 UI 任务大盘  |  | 3. CLI & AI Skill     |  |
|  | - macOS NSStatusItem  |  | - 活跃节点任务实时列表 |  | - ./bin/noship up     |  |
|  | - Windows System Tray |  | - 竞价回收预警/自愈展示|  | - ./bin/noship tasks  |  |
|  | - Linux AppIndicator  |  | - Clash / 扫码导出面板 |  | - SKILL.md 对话式申请 |  |
|  | - 任务栏秒开/全局自沉  |  | - 多云实时账单与审计   |  | - 任务自动同步至 UI   |  |
|  +-----------+-----------+  +-----------+-----------+  +-----------+-----------+  |
|              |                          |                          |              |
|              +--------------------------+--------------------------+              |
|                                         |                                         |
|                                         v                                         |
|  +-----------------------------------------------------------------------------+  |
|  | 4. No-Ship 桌面端主进程核心 (Pure TypeScript + Node.js Runtime)              |  |
|  | +---------------------+ +---------------------+ +-------------------------+ |  |
|  | | No-Chamber 加密引擎 | | 多云编排 & 回收感知  | | SSH 免密与多协议部署器   | |  |
|  | | - 跨平台硬件UUID采集| | - 阿里云 ECS/BSS    | | - 内存生成 Ed25519/X25519| |  |
|  | | - HKDF + AES-256-GCM| | - 腾讯云 CVM/账单   | | - 常态节点自动密钥轮换   | |  |
|  | | - 3遍随机覆写擦除   | | - 火山引擎 ECS      | | - cloud-init 部署sing-box| |  |
|  | | - Buffer.fill(0)清零| | - 回收自动漂移补齐  | | - Sing-box 四协议零日志  | |  |
|  | +---------------------+ +---------------------+ +-------------------------+ |  |
|  | +-------------------------------------------------------------------------+ |  |
|  | | Clash Verge Rev (Mihomo) 直连配置生成器                        | |  |
|  | | - 节点 server 直接写云主机公网 IP + RemotePort，本机零转发      | |  |
|  | | - 内置 15s 快速探活 fallback 策略组 + 手机端分享链接 / 一次性订阅 | |  |
|  | +-------------------------------------------------------------------------+ |  |
|  +--------------------------------------|--------------------------------------+  |
+-----------------------------------------|-----------------------------------------+
                                          |
                                          v
              [远端阿里云 / 腾讯云 / 火山引擎 VPC 竞价实例池 & 常态节点池]
```

---

### 2.1 桌面端 UI 信息架构（参考 Google Antigravity Agent Manager）

| 区域 | 内容 | 设计要点 |
| :--- | :--- | :--- |
| 左侧边栏 | 品牌、任务 / 常态节点 / 凭证 / 订阅 / 账单、硬件锁状态与燃烧率、皮肤切换（跟随系统 / 深色 / 浅色 / 朱拓银杏 / 观景殿 / 叶脉留真 / Epinephrine，向上弹出菜单）、语言切换、全部自沉 | 有回收预警时「任务」项显示黄点；全部自沉需 3 秒内二次确认 |
| 顶部标题 | 页面标题与运行中 / 回收预警 / 已自愈 / 未结费用 | 只保留关键数字，降低视觉噪声 |
| 任务卡片流 | 「需要关注」组（reclaim_warning）置顶，其后「运行中」 | 折叠态显示状态点、厂商·地域·规格·协议、延迟/费用/剩余 TTL 与 TTL 进度条；展开后显示公网 IP / 直连地址、指纹、实例 ID、费率、回收策略与操作 |
| 新建竞价任务表单 | 位于任务列表顶部的标准表单面板，字段均带标签：云厂商、凭证、地域（附来源标签与刷新按钮）、机型、协议、数量、存活时长、单节点预算上限、回收策略；底部为预估费用、「复制 CLI 命令」与「拉起 N 台节点」主按钮 | 可收起为一行摘要（仍保留「拉起」按钮）；拉起成功后自动收起；`⌘K` 展开并聚焦地域；执行中显示渐变描边；机型下拉为云厂商实时返回的有库存机型与竞价单价（附「实时 / 缓存」标签与刷新按钮），末尾为「自定义机型…」，切换为自由输入框后单独实时询价 |

主题：深色为默认（低饱和中性灰 + Gemini 蓝紫渐变点缀），支持跟随系统 / 深色 / 浅色；所有颜色为 CSS 变量（含二维码 `--qr-fg / --qr-bg`）。macOS 原生壳使用透明标题栏（`?shell=mac` 时为红绿灯预留顶部空间）。

### 2.2 全量地域实时拉取

| 云厂商 | 接口 | 签名 | 解析字段 |
| :--- | :--- | :--- | :--- |
| 阿里云 | `GET https://ecs.aliyuncs.com/?Action=DescribeRegions&Version=2014-05-26` | RPC 签名 V1（HMAC-SHA1，RFC3986 编码，已用官方文档示例向量校验） | `Regions.Region[].RegionId / LocalName / Status` |
| 腾讯云 | `POST https://cvm.tencentcloudapi.com/`，`X-TC-Action: DescribeRegions`，`X-TC-Version: 2017-03-12` | TC3-HMAC-SHA256 | `Response.RegionSet[].Region / RegionName / RegionState` |
| 火山引擎 | `GET https://open.volcengineapi.com/?Action=DescribeRegions&Version=2020-04-01` | HMAC-SHA256（签名头 `host;x-content-sha256;x-date`） | `Result.Regions[].RegionId`，按 `NextToken` 分页 |

- 流程：`GET /api/v1/cloud/regions` → No-Chamber 仅在回调内解密 AK/SK → 签名请求（8 秒超时）→ 结果按「热门海外 → 其它海外 → 中国内地」排序 → 解密 Buffer 立即清零。
- 缓存与兜底：按「厂商 + 凭证」缓存 10 分钟；拉取失败时优先回退到上次缓存，否则回退内置地域表，并返回已抹除 AK/SK 的错误摘要；凭证被擦除时同步清理缓存。
- 当前范围：余额、地域、机型与竞价价格、购机、状态同步与销毁均为真实 API 调用（见 2.3）。

### 2.3 真实云资源生命周期

| 环节 | 阿里云 | 腾讯云 | 火山引擎 |
| :--- | :--- | :--- | :--- |
| 凭证校验 / 余额 | BSS `QueryAccountBalance` | Billing `DescribeAccountBalance` | Billing `QueryBalanceAcct` |
| 机型与竞价价 | `DescribeAvailableResource` + `DescribeInstanceTypes` + `DescribeSpotPriceHistory` | `DescribeZoneInstanceConfigInfos`（`Price.UnitPriceDiscount`） | `DescribeAvailableResource` + `DescribeInstanceTypes` + `DescribeSpotPriceHistory` |
| 网络 | 复用或新建 `noship` VPC / 交换机 / 安全组，按节点放行协议端口与 22 | 同左（子网、安全组策略） | 同左（子网、安全组入/出方向规则） |
| 下单 | `RunInstances`（`SpotAsPriceGo` + `AutoReleaseTime`） | `RunInstances`（`SPOTPAID` + `ActionTimer`） | `RunInstances`（`SpotAsPriceGo`，一次性随机登录密码） |
| 状态同步 | `DescribeInstances`（含 `OperationLocks: Recycling` 回收预告） | `DescribeInstances` | `DescribeInstances` |
| 释放 | `DeleteInstances` + 撤销安全组规则 | `TerminateInstances` + 删除安全组策略 | `DeleteInstance` + 撤销安全组规则 |

- 节点状态：`provisioning`（已下单）→ `booting`（已分配公网 IP，cloud-init 安装 sing-box）→ `running`（TCP 端口可连通；UDP 协议经 SSH 检查 systemd 服务）；15 分钟未就绪记为 `failed`。
- 释放兜底三层：桌面端看门狗（TTL / 预算）→ 云端定时释放（阿里云、腾讯云）→ 实例内 `systemd-run` 在 TTL + 10 分钟后关机。
- 云端释放失败时节点保留在本地并记录错误，可重试或 `--force` 仅从本地移除；凭证下仍有节点时拒绝删除该凭证。
- 延迟为本机到节点端口的 TCP 建连实测；费用为下单时竞价单价 × 运行时长的估算；流量无可靠来源，不展示。

## 3. 核心功能模块设计

### 3.1 跨平台任务栏托盘（System Tray / Menu Bar）
- **多系统原生适配**：
  - **macOS**：顶部菜单栏常驻图标（`NSStatusItem`）+ 原生 `No-Ship.app` 窗口（关闭窗口自动隐藏至菜单栏托盘，不中断后台隧道）。
  - **Windows**：右下角任务栏通知区域常驻托盘（`System Tray`）。
  - **Linux**：桌面状态栏托盘（`AppIndicator / StatusNotifierItem`）。
- **托盘实时指标与快捷动作**：
  - 托盘标题实时显示：`🛸 2 艘 · ¥0.076/h`（当存在云厂商竞价回收预警时自动变为 `⚠️ 1 预警 · 2 艘`）。
  - 托盘下拉菜单支持一键触发：
    1. `🖥️ 显示 / 隐藏主控制台窗口`
    2. `🚀 任务栏秒开：阿里云 / 腾讯云 / 火山引擎香港竞价节点`
    3. `⚡ 一键唤醒导入 Clash Verge Rev`
    4. `📋 复制本地 Clash 动态订阅链接`
    5. `💥 全局紧急自沉 (Scuttle All & 3遍覆写销毁密钥)`

### 3.2 CLI 与 AI Skill 任务化编排（UI 仅作任务大盘）
- **设计理念**：用户可以将桌面端 UI 仅作为直观的任务状态与账单监控列表，而日常“申请几台某厂商竞价节点”、“纳管静态主机”、“一键自沉”均可直接通过 `./bin/noship` CLI 或 AI Skill 对话完成。
- **状态实时同步**：CLI、AI Skill 与桌面端 UI 共享同一个本地主进程控制器（若主进程未启动，CLI 会在后台自动拉起常驻进程），CLI 申请的节点在 3 秒内自动呈现在 UI 列表与系统任务栏托盘上。

### 3.3 竞价实例被云厂商收回感知与自动漂移自愈机制
由于云厂商竞价实例（Spot Instance）存在库存波动或市场价上涨被系统随时收回的特性，端侧通过**云 API 状态巡检 + 自动补齐**闭环处理：

1. **端侧 OpenAPI 状态巡检**（`NavigatorDesktopController.syncCloudState`，由看门狗周期触发）：
   - 调用 `CloudOrchestrator.describe` → 各云 `DescribeInstances`，同步生命周期状态与公网 IP。
   - 阿里云实例出现 `OperationLocks (LockReason=Recycling)` 时判定为回收预告；腾讯云 / 火山引擎接口不提供预告，只能在实例从云端消失后判定为已回收。
2. **两阶段响应**：
   - **阶段一：回收预警（`reclaim_warning`）**：端侧在 UI 节点卡片高亮 `⚠️ 云厂商回收预警中` 并在任务栏托盘发出预警通知，提醒该实例将在数分钟内被云厂商释放。
   - **阶段二：已收回与自动补齐（`reclaimed` $\to$ Auto-Replenish）**：
     1. 若节点开启了 `被厂商回收自动补齐`（默认开启）且剩余存活时长 > 10 分钟，端侧在相同凭证与地域调用 `provisionSpotNodes` 真实下单 1 台替补竞价实例（全新 `Ed25519` 密钥与协议参数，按当前最便宜的有库存机型，TTL 为原节点剩余时长）；
     2. 立即对旧节点的 `Ed25519` 私钥与协议密钥执行 **3 遍随机覆写销毁（Crypto-Shredding）**；
     3. Clash Verge Rev 配置中的 `🛡️ 故障自动转移 (防竞价回收断流)` 策略组（15 秒快速探活）自动将流量无缝切换至替补新节点；
     4. 在「回收与自沉审计流水」中记录 `🔄 厂商回收已自愈`、旧密钥已销毁状态及替补新节点名称。

---

## 4. 购买的云主机与客户端（Clash Verge Rev / 手机端）端到端打通实现详解

从“云主机购买成功”到“电脑端 Clash Verge Rev / 手机端成功连上网”的完整打通流程分为以下四个阶段：

### 4.1 阶段一：云主机侧 VPN 服务端自动注入与拉起（购机即就绪）
1. **本地内存生成配对协议凭证（购机前）**：
   - 本地 `NodeProvisioner`（`src/main/provisioner/provisioner.ts`）在调用云厂商创建实例前，先在内存中一次性生成**云端与客户端配对的加密凭证**及随机高位监听端口 `<RemotePort>`（范围 `32000 ~ 57000`）：
     - 节点专属 `Ed25519` SSH 密钥对（公钥注入云主机，私钥信封加密存本地 `No-Chamber`）；
     - 协议层配对参数（`VLESS-Reality` 的 `UUID` + `X25519 PrivateKey/PublicKey` + `ShortID`；`Hysteria2` 的 `Password` + 证书 `SHA-256` 指纹；`TUIC v5` 的 `UUID/Password`；`SS-2022` 的 32 字节 Blake3 密钥）。
2. **云安全组与 Cloud-Init 脚本随购机 API 同步下发**：
   - 调用阿里云/腾讯云/火山引擎 `RunInstances` 时，自动绑定安全组（入方向放行 `TCP/UDP <RemotePort>`），并将 Base64 编码后的 `UserData` 初始化脚本注入云主机。
3. **云主机开机首秒自动完成免密加固与服务端监听**：
   - 云主机首次启动时自动执行 `UserData` 脚本（常态化节点则通过 SSH 连入执行）：
     - 将临时 `Ed25519` 公钥写入 `/root/.ssh/authorized_keys`，并修改 `/etc/ssh/sshd_config` 彻底禁用密码登录（`PasswordAuthentication no`）；
     - 开启 Linux 内核 `BBR` 拥塞控制（`net.ipv4.tcp_congestion_control=bbr`）；
     - 生成 `/etc/noship-node/config.json`（强制设置 `"log": {"disabled": true}` 零日志模式），启动远端 `sing-box` 服务端监听 `:::<RemotePort>`。

### 4.2 阶段二：云主机服务端与客户端（Mihomo 内核）协议参数精确配对

| 协议标准 | 云主机服务端 (`Sing-box Inbound` 配置) | 电脑/手机客户端 (`Clash Verge Rev / Mihomo` 配置) | 握手与安全校验机制 |
| :--- | :--- | :--- | :--- |
| **VLESS-XTLS-Reality** | `type: vless`<br>`listen_port: <RemotePort>`<br>`users: [{uuid, flow: xtls-rprx-vision}]`<br>`reality: {private_key, short_id}` | `type: vless`<br>`server: <PublicIP>`, `port: <RemotePort>`<br>`uuid: <uuid>`, `flow: xtls-rprx-vision`<br>`reality-opts: {public-key, short-id}` | 客户端用 X25519 `public-key` 验证云主机 `private_key`，零域名抵抗主动探测 |
| **Hysteria 2** | `type: hysteria2`<br>`listen_port: <RemotePort>`<br>`users: [{password}]`<br>`tls: {enabled: true, server_name}` | `type: hysteria2`<br>`server: <PublicIP>`, `port: <RemotePort>`<br>`password: <password>`<br>`fingerprint: <hy2_cert_sha256>` | 基于 QUIC (UDP) 暴力拥塞控制，客户端通过 `fingerprint` 固定校验云主机自签证书 SHA-256 指纹 |
| **TUIC v5** | `type: tuic`<br>`listen_port: <RemotePort>`<br>`congestion_control: bbr`<br>`users: [{uuid, password}]` | `type: tuic`<br>`server: <PublicIP>`, `port: <RemotePort>`<br>`uuid: <uuid>`, `password: <password>`<br>`congestion-controller: bbr`, `alpn: [h3]` | QUIC 0-RTT 握手，通过 `UUID + Password` 双因子认证 |
| **Shadowsocks 2022** | `type: shadowsocks`<br>`listen_port: <RemotePort>`<br>`method: 2022-blake3-aes-256-gcm`<br>`password: <32-byte-base64>` | `type: ss`<br>`server: <PublicIP>`, `port: <RemotePort>`<br>`cipher: 2022-blake3-aes-256-gcm`<br>`password: <32-byte-base64>`, `smux: {enabled: true}` | AEAD-2022 标准，32 字节强随机密钥 + Blake3 密钥派生 + 内置防重放保护 |

### 4.3 阶段三：客户端配置下发与策略组编排
- **电脑端（Clash Verge Rev）一键打通**：
  - 点击「⚡ 一键唤醒导入 Clash Verge Rev」或执行 `./bin/noship clash`，触发 `clash://install-config?url=...` 深度链接，自动导入包含 `🚀 No-Ship 折叠空间`、`⚡ 自动测速最优`、`⚖️ 多节点带宽聚合`、`🛡️ 故障自动转移 (防竞价回收断流)` 四大策略组的 Mihomo YAML 配置。
- **手机端扫码打通**（推荐远程订阅，所有客户端通用；Clash Mi / FlClash / Clash Meta 等 Mihomo 系客户端只接受 http(s) 订阅地址，不能导入单节点链接）：
  - **远程订阅（节点自托管 HTTPS）**：`RemoteSubscriptionManager` 在节点变为 `running` 后自动执行：① 云安全组放行 `80/tcp` 与订阅端口（全局共用、首次随机选取，与 22 端口一样不随单节点释放撤销）；② 用节点专属 SSH 密钥安装 `noship-sub` systemd 服务（python3 标准库：`:80` 只响应 `/.well-known/acme-challenge/<token>`，订阅端口 HTTPS 只响应 `/<令牌>/clash.yaml`，常量时间比较令牌，不记日志）；③ 推送当前全部运行中节点的 Mihomo YAML；④ 桌面端零依赖 ACME 客户端（`src/main/acme/client.ts`，RFC 8555 + RFC 8738，ES256 JWS，无邮箱注册）为节点公网 IP 下单（`identifiers: [{type: ip}]`，`profile: shortlived`），经 SSH 写入 http-01 验证文件，finalize 后把证书链与私钥写入节点并重启服务。证书约 160 小时有效，剩余不足 4 天自动续期（每 IP 每周约 2~3 张，低于 Let's Encrypt 5 张/周限额）；验证失败 30 分钟后重试，证书仍有效时继续可用。节点增减时 YAML 哈希变化，自动重推到全部节点。UI / CLI 推荐「已就绪且剩余存活时间最长」的节点地址；该节点释放后地址失效，需重新扫码。订阅令牌（32 字节随机）与 ACME 账户私钥加密存于金库 `settings`，证书私钥只存在于节点；可一键更换令牌使旧地址失效。
  - **单节点分享链接**：UI 为每个运行中节点渲染标准 `vless:// / hysteria2:// / tuic:// / ss://` 分享链接二维码，扫码即直连云主机，与电脑是否开机无关。
  - **局域网一次性订阅**（远程订阅不可用时的备选）：点击生成后，`POST /api/v1/clash/mobile-token` 临时在局域网网卡（`0.0.0.0` 随机端口，仅响应 `/sub/mobile`）开启一个只交付配置的 HTTP 端口，二维码指向 `http://<LAN-IP>:<port>/sub/mobile?token=otm_...`；令牌 90 秒过期或拉取一次后立即自毁，端口随之关闭（二次访问返回 `410 Gone`）。手机与电脑需在同一局域网；未检测到局域网网卡时提示改用单节点扫码。

### 4.4 阶段四：数据面穿透与直连（客户端直连云主机，本机零转发）

```text
[第 1 步：浏览器 / 开发工具发起请求]
       │  进入本地 Clash Verge Rev / FlClash (mixed-port 7897 / TUN 虚拟网卡)
       ▼
[第 2 步：Mihomo 按 YAML 中的直连地址建链]
       │  用配对的 VLESS-Reality / Hysteria2 / TUIC / SS-2022 密钥加密封装请求
       │  直接连接 <PublicIP>:<RemotePort>（server 字段即云主机公网 IP）
       ▼
[第 3 步：跨公网加密隧道传输 (Linux BBR 加速)]
       │  流量不经过 No-Ship 主进程，本机 CPU / 带宽 / 端口不参与转发
       ▼
[第 4 步：云主机 Sing-box 零日志服务端 (:::<RemotePort>) 解密并访问目标站点]
```

**为什么不走本机中继**：早期版本在 `127.0.0.1` 上做透明转发并用掩码隐藏公网 IP。实际使用中它带来三个确定的问题——手机端必须依赖电脑在线、本机带宽成为瓶颈、崩溃即断网。现在的设计是「配置由 No-Ship 生成，流量由客户端直连」，公网 IP 明文可查，排障与核对账单更直接；密钥仍然只存在于加密金库中。
