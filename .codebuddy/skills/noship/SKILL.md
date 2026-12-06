---
name: noship
description: This skill should be used when the user wants to apply for, provision, list, inspect, or destroy No-Ship (无舰) cloud spot nodes (Alibaba Cloud, Tencent Cloud, Volcengine) or static SSH nodes, export Clash Verge Rev / mobile subscriptions, handle spot instance reclamation, or check cloud billing via the noship CLI.
---

# No-Ship（无舰）多云竞价节点与隐私代理编排 Skill

当用户希望通过对话直接申请购买竞价实例节点（阿里云、腾讯云、火山引擎）、纳管包年包月常态化主机、获取 Clash Verge Rev / 手机端订阅、处理竞价实例被厂商回收或执行一键自沉销毁时，调用本项目的 `./bin/noship` CLI 完成操作。所有通过 CLI 执行的任务都会实时同步显示在 No-Ship 桌面端 UI 任务大盘与系统任务栏托盘中。

## 隐私与安全约束
1. 云厂商 API Key、SSH 私钥与协议密钥均由 `No-Chamber` 信封加密保护，绝不在响应中输出明文私钥；节点**公网 IP 为明文**（金库外层仍加密），会直接出现在 `endpoint` / 分享链接中，回答用户时按需给出。
2. 常态化节点纳管仅允许使用 PEM 格式 SSH 私钥（`--key-file` 或 `--key`），严禁使用密码。
3. 桌面端与手机端均**直连云主机**，本机不做流量转发。

## 常用 CLI 命令规范

### 1. 查询当前系统状态与活跃任务列表
```bash
./bin/noship status --json
./bin/noship tasks --json
```

### 2. 录入云厂商凭证（阿里云 / 腾讯云 / 火山引擎）
录入时会先调用云厂商 API 校验 AK/SK 并查询余额，鉴权失败不会保存。`account_balance` 为 `null` 表示该账号无账单接口权限，不代表余额为 0。
```bash
./bin/noship cred add --provider aliyun --ak <ACCESS_KEY> --sk <SECRET_KEY> --alias "阿里云主账号" --region cn-hongkong --json
./bin/noship cred list --json
./bin/noship cred balance <CRED_ID> --json   # 重新查询余额
```

### 3. 查询云厂商全量地域
已录入该厂商凭证时会实时调用 `DescribeRegions`（10 分钟缓存，`--refresh` 强制刷新）；否则返回内置地域表。返回的 `source` 为 `live` / `cache` / `builtin`：
```bash
./bin/noship regions --provider aliyun --json
```
用户提到某个地域（如"法兰克福""迪拜"）时，先用 `regions` 找到对应的 region ID 再执行 `types` / `up --region <ID>`。

### 4. 查询实时机型与竞价价格
机型、可用区库存与竞价单价全部来自云厂商接口（5 分钟缓存，`--refresh` 强制刷新），必须先录入该厂商凭证。`--type` 可对任意机型 ID 单独实时询价：
```bash
./bin/noship types --provider aliyun --region cn-hongkong --json
./bin/noship types --provider aliyun --region cn-hongkong --type ecs.c8i.4xlarge --json
```
- `spot_hourly_price_cny` 为实时竞价单价（元/小时）；值为 `null` 的价格字段表示云厂商未返回，回答时说"未知"，不要自行估算。
- `stock_status`：`available` 有库存 / `sold_out` 售罄 / `unknown` 未返回。
- 机型 ID 仅允许字母、数字、点、下划线与中划线（`^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$`）；用户只给出规格（如"4 核 8G"）时，从 `types` 结果中挑规格匹配且有库存的机型，不要凭空编造机型 ID。

### 5. 申请拉起 N 台竞价节点（真实下单，会产生费用）
**这会在用户的云账号里真实创建按量计费的竞价实例并扣费。** 执行前向用户确认厂商、地域、机型、单价、数量与存活时长；用户明确说"拉起 / 买 / 申请"时才执行。
支持协议：`vless-reality`（默认首选）、`hysteria2`、`tuic-v5`、`ss-2022`。未传 `--count` 时默认只申请 **1 台**；未传 `--type` 时自动选最便宜的有库存机型；默认开启被云厂商回收后自动补齐。
```bash
./bin/noship up --provider aliyun --region cn-hongkong --count 1 --type ecs.c7.large --protocol vless-reality --ttl 7200 --budget 5 --json
```
- 返回 `{ nodes, errors }`：部分台数失败时 `errors` 中有原因（如库存不足、权限不足），如实转告用户。
- 新节点状态依次为 `provisioning`（已下单）→ `booting`（已分配 IP，安装 sing-box）→ `running`，通常需要 1–5 分钟；用 `tasks --json` 查看进度，`status_detail` 为当前说明。15 分钟未就绪会变为 `failed`。
- 到期（`--ttl`）或估算费用达到 `--budget` 时自动释放；阿里云 / 腾讯云同时设置了云端定时释放。

### 6. 纳管包年包月常态化节点（自动执行 Ed25519 密钥轮换）
通过本机 `ssh` 真实登录主机安装 sing-box 并轮换密钥；主机需能访问 GitHub，且用户需自行在安全组 / 防火墙放行协议端口。
```bash
./bin/noship static add --name "HK-包年节点" --provider tencent --region ap-hongkong --ip <HOST_IP> --key-file <SSH_PEM_PATH> --protocol hysteria2 --json
```

### 竞价回收说明
回收由桌面端自动处理，没有手动命令：阿里云在回收前约 5 分钟会把节点标为 `reclaim_warning`；腾讯云 / 火山引擎无预告，实例消失后判定为已回收。已回收节点的密钥会被擦除，若剩余存活时长 > 10 分钟会自动补齐 1 台新节点（同样会扣费）。结果见 `billing --json` 的审计记录。

### 续期竞价节点
```bash
./bin/noship extend <NODE_ID> --hours 2 --json   # 0.5 到 168 小时；节点须为 running
```
- 把节点的自动释放时间往后推迟：依次更新节点内关机定时器、云端定时释放（阿里云 / 腾讯云）和本地到期时间，任一步失败都不会改本地到期时间。续期会让节点多运行、多计费，**先向用户确认时长**。
- 续期后剩余时间最多 30 天；单次最长 7 天。预算上限不会因续期而提高，到达预算上限的节点仍会被自动销毁。

### 7. 导出 Clash Verge Rev 桌面端订阅、手机远程订阅、单节点分享链接或局域网一次性订阅
```bash
./bin/noship clash --json          # 订阅链接 + YAML 预览 + share_links + remote_subscription_url
./bin/noship clash --remote --json # 手机远程订阅地址与各节点部署 / 证书状态
./bin/noship clash --remote-sync --json            # 立即部署 / 推送 / 续期
./bin/noship clash --remote-rotate --yes --json    # 更换订阅令牌 (旧地址立即失效，需用户确认)
./bin/noship clash --links --json  # 仅单节点 vless:// hysteria2:// tuic:// ss:// 分享链接
./bin/noship clash --mobile-qr --json
```
- 所有节点均为**直连云主机公网 IP**；桌面端与手机端都直连，不经过本机。
- **手机端首选 `remote_subscription_url`**（`https://<节点IP>:<端口>/<令牌>/clash.yaml`）：由节点自己通过 HTTPS 提供，证书为 Let's Encrypt 为节点 IP 签发的正式证书，手机任何网络都能导入和更新，所有客户端（含 Clash Mi / FlClash）通用。节点 running 后自动部署，通常 1 分钟内 `status` 变为 `ready`；为空时用 `--remote` 查看各节点 `status` / `detail`（常见失败：节点 80 端口不可达导致 http-01 验证失败，30 分钟后自动重试）。地址含令牌，等同密钥，提醒用户勿外传；所在节点释放后地址失效，需重新获取。
- `--links` 的 `vless://` 等单节点链接只适用于 Shadowrocket / Stash / Karing / v2rayNG；**Clash Mi / FlClash / Clash Meta 等 Mihomo 系客户端只接受 http(s) 订阅地址**，导入单节点链接会报 `Unsupported scheme 'vless'`，这类客户端用远程订阅（或 `--mobile-qr`）。
- `--mobile-qr` 返回 `sub_url`（`http://<局域网IP>:<端口>/sub/mobile?token=otm_...`）与 `lan_reachable`：手机与电脑须同一局域网，**90 秒内有效、拉取一次即失效**；`lan_reachable: false` 时说明未检测到局域网网卡，请改用 `--links` 的单节点分享链接。把 `sub_url` 或二维码交给用户时提醒时效。

### 8. 释放云端实例并 3 遍覆写擦除密钥
```bash
./bin/noship down <NODE_ID> --json
./bin/noship down --all --json
./bin/noship down <NODE_ID> --force --json   # 云端释放失败时，仅从本地移除
```
- 返回 `cloud_cascaded: false` 与 `cloud_error` 表示云端释放失败，节点仍保留在本地；先把错误告诉用户。只有用户确认实例已在控制台手动释放（或确认放弃管理）后才用 `--force`，否则实例会继续计费。

### 9. 查看节点 CPU / 内存 / 磁盘
```bash
./bin/noship metrics --json            # 读取最近一次采集
./bin/noship metrics --refresh --json  # 立即采集一次
```
- 竞价节点读云监控 API，常态节点通过 SSH 采集。取不到的指标为 `null`，回答时说"无数据"，不要说成 0。
- 内存和磁盘通常需要实例上装有云厂商监控 agent；子账号没有监控读权限时，`error` 字段会给出厂商返回的原因，如实转述。

### 10. 查询费用与审计流水
```bash
./bin/noship billing --json
```
- 费用为下单时竞价单价 × 运行时长的**估算**，不含公网流量，实际以云厂商账单为准；回答时注明"估算"。
- 余额为 `null` 时显示"—"（无账单权限），不要说成 0。节点流量没有统计。
