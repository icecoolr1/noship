# No-Ship

**English** | [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: macOS](https://img.shields.io/badge/verified-macOS-lightgrey.svg)](#platform-support)

No-Ship (无舰) is a zero-dependency, pure TypeScript desktop client that orchestrates **spot instances on Alibaba Cloud, Tencent Cloud and Volcengine** and exports the resulting nodes as **Clash Verge Rev / Mihomo** configuration. It ships with a menu-bar / tray icon, a CLI and an AI Skill.

> The name is a tribute to the *No-Ship* of Frank Herbert's *Dune*: a vessel that travels folded space unseen.

> **Early pre-release (v0.0.1).** The project is in an early stage and still has known bugs; interfaces and data formats may change without notice.

> **Contributions are welcome — especially new cloud provider integrations.** Only three clouds are supported today and two of them are still unverified on real accounts. If you use another provider, or can test one we already ship, please see [Contributing](#contributing).

![No-Ship: spot nodes dashboard (dark)](docs/screenshots/tasks.png)

## What is it?

In one sentence: **you give No-Ship your cloud account key, click "launch", and a few minutes later you have your own proxy servers on cheap spot instances, already imported into Clash — when you are done, one click destroys them and stops billing.**

Running your own proxy node by hand means buying a server, SSH-ing in, installing a protocol, writing a Clash config, and remembering to delete the server so it does not keep charging you. No-Ship automates that whole life cycle:

| Without No-Ship | With No-Ship |
| --- | --- |
| Create a server in the cloud console, pick a region and instance type by guessing | Live regions, instance types, **spot prices and stock** are listed for you |
| SSH in, install and configure a protocol (VLESS Reality / Hysteria 2 / TUIC / SS-2022) | Deployed automatically over SSH; passwords are disabled and the key is rotated |
| Hand-write a Clash / Mihomo config and keep the IPs up to date | Subscription is generated for you; phones get an HTTPS subscription link or QR code |
| Forget the server, get a surprise bill | TTL, per-node budget cap, cloud-side scheduled release and an on-instance shutdown fallback |
| Spot instance gets reclaimed, you notice when the network drops | A watchdog detects reclaim and can launch a replacement in the same region |
| Keys left in shell history and notes | Everything secret lives in an encrypted local vault and is wiped on destroy |

**Who is it for?** People who want to learn how multi-cloud spot instances, ACME-on-IP certificates and Mihomo configs fit together, using their own cloud account. It is a local tool: there is no No-Ship server, nothing is uploaded, and your machine does not relay any traffic.

### How it works

```text
 your cloud AK/SK                    Alibaba / Tencent / Volcengine API
 (sealed in the vault)  ───────────▶  create spot instance + network + security group
                                                │
                                                ▼
                          SSH deploy sing-box (VLESS Reality / Hy2 / TUIC / SS-2022)
                                                │
                                                ▼
        node public IP ◀── Mihomo YAML ◀── No-Ship (desktop app / tray / CLI / AI Skill)
                                                │
                       ┌────────────────────────┼─────────────────────────┐
                       ▼                        ▼                         ▼
              Clash Verge Rev          Phone: HTTPS subscription    Share link / QR code
              (one-click import)       (Let's Encrypt on node IP)   (single node)
```

### Spot nodes and static nodes

No-Ship manages two kinds of nodes. They differ in who owns the server and who ends its life.

| | **Spot node** (竞价节点) | **Static node** (常态 / 常驻节点) |
| --- | --- | --- |
| What it is | A cheap, pay-as-you-go **spot (preemptible) instance** that No-Ship creates in your cloud account through the provider API | A server you **already own** — typically a monthly or yearly instance, or any VPS reachable over SSH |
| How it is added | Pick provider, region, instance type, protocol, count, lifetime and budget, then launch (UI, CLI or AI Skill) | Give No-Ship the IP and an SSH **private key** (PEM); it logs in over SSH, **disables password login**, **rotates the key** to a fresh one, and installs sing-box |
| Cloud API key needed | Yes (to create, query and release instances) | No |
| Lifetime | Temporary. Released automatically at the end of its **TTL** or when it reaches its **per-node budget**; cloud-side scheduled release is also set on Alibaba / Tencent | Long-lived. No TTL, no automatic release |
| Can be reclaimed by the provider | Yes. A watchdog detects it and can launch a replacement in the same region | No |
| Cost | Hourly spot price × runtime (an estimate) | Optional: enter your monthly fee and it is converted to an hourly figure |
| HTTPS remote subscription | Yes, each running spot node can serve it | No (static nodes still appear in the generated Clash config and share links) |
| What "destroy" does | Releases the cloud instance, then wipes the keys | Only removes it from No-Ship and wipes its keys locally. **Your server is not deleted.** |

Use spot nodes when you want disposable, cheap, short-lived nodes; use static nodes when you already pay for a server and just want it managed and added to your subscription. For static nodes, **you must open the protocol port in your own security group / firewall** — No-Ship does not touch the cloud console for hosts it did not create.

### Screenshots

The UI is available in Chinese and English: it follows the system language by default, and the language button in the sidebar footer switches between System, 中文 and English (the macOS menu bar and tray follow along). The screenshots below show the Chinese UI on a simulated cloud (no real instances, no real keys); the IPs are documentation addresses.

**Spot nodes** — launch form with live prices, and running nodes with latency, estimated cost and remaining TTL. Skins: follow-system, Dark, Light, Ginkgo Rubbing, Viewing Hall, Leaf Vein and Epinephrine, picked from the skin menu in the sidebar.

| Dark | Light |
| --- | --- |
| ![Spot nodes, dark](docs/screenshots/tasks.png) | ![Spot nodes, light](docs/screenshots/tasks-light.png) |

**Subscription** — one-click Clash Verge Rev import, per-node HTTPS remote subscription for phones, and single-node QR codes.

![Subscription page](docs/screenshots/subscription.png)

**Credentials** — AK/SK are validated against the cloud API, then sealed with AES-256-GCM; only masked values are ever shown again. The page also shows the equivalent CLI command. Credentials are created by you in the cloud console; **make sure they can query and purchase instances** (see [Required API permissions](#required-api-permissions)).

![Credentials page](docs/screenshots/credentials.png)

**Terminal** — log in to a running node from the client and use a shell on a page. It runs the system `ssh -tt` with the node's own key (decrypted only while connecting, never sent to the page), so the node's SSH port must be reachable from your machine. The local service only accepts the terminal from loopback with a matching `Host` / `Origin` and a random per-session token; sessions are closed after 15 idle minutes or when the node is destroyed. Full-screen programs such as `vim` are only partly supported. It is a UI feature and is intentionally not exposed through the CLI or the AI Skill.

**Billing** — running burn rate, estimated cost per cloud, account balance and the audit log of destroyed nodes.

![Billing page](docs/screenshots/billing.png)

**Monitoring** — CPU, memory and disk usage per node with a short history. Spot nodes read the cloud provider's monitoring API; static nodes have no cloud credential, so No-Ship collects the values over SSH. Missing data is shown as "no data", never estimated. CLI: `noship metrics`.

### Quick start

```bash
git clone https://github.com/icecoolr1/noship.git && cd noship
npm test                      # build and run the tests (uses a simulated cloud, no cost)
open dist/mac/No-Ship.app     # macOS
```

Then: **Credentials** → add an AccessKey → **Spot nodes** → pick region / instance type → **Launch** → **Subscription** → import into Clash Verge Rev. Requirements and the release archive are described in [Install](#install).

---

## Disclaimer

**This project is provided for communication, learning and research only.**

- **Do not use it for any commercial activity.**
- **Do not use it in any way that violates the laws and regulations of any country or region**, including those of your own location and of the location of the servers you operate. You are solely responsible for knowing and complying with them.
- Launching nodes creates **real, billable** resources in your own cloud account. The authors and contributors accept no liability for costs, account suspension, data loss or any other consequence of using this software.
- The software is provided "AS IS", without warranty of any kind. See [LICENSE](LICENSE).

---

## Features

- **Pure TypeScript, no npm dependencies.** Cloud API signing, ACME, ECDSA/Ed25519, AES-GCM, QR code rendering and the local HTTP server are all implemented on top of the Node.js standard library. SSH is done by calling the system `ssh`.
- **Multi-cloud, no vendor lock-in.** Every cloud sits behind one driver interface, so no single provider is required: use any one, mix several, or move between them freely. Nodes are plain sing-box on a standard Linux host and the output is a standard Mihomo / Clash config, so nothing ties you to a particular cloud. Any host reachable over SSH can also be onboarded as a static node, and [adding a provider](#adding-a-cloud-provider) only means implementing the driver.
- **Three clouds.** Alibaba Cloud (ECS), Tencent Cloud (CVM) and Volcengine (ECS): credential validation and balance lookup, live regions, live instance types with spot prices and stock, ordering, status sync and release.
- **Direct connection.** Generated configs point at the cloud host's public IP; your machine never relays traffic.
- **Protocols.** VLESS + Reality, Hysteria 2, TUIC v5, Shadowsocks-2022 (via sing-box on the node).
- **Spot reclaim handling.** A watchdog polls instance state, detects reclaimed instances and (optionally) replenishes a replacement in the same region.
- **Cost guards.** Per-node TTL and budget limits, cloud-side scheduled release (Alibaba / Tencent) and an on-instance shutdown fallback.
- **Encrypted vault ("No-Chamber").** Cloud AK/SK, node SSH private keys and protocol secrets are stored with per-secret AES-256-GCM envelope encryption; the key-encryption key is derived (HKDF-SHA256) from a hardware identifier plus a local seed. Secrets are zeroed in memory and overwritten on disk when a node is destroyed. Node public IPs are stored in plain text by design.
- **Remote subscription over HTTPS.** Each running spot node can serve its own Mihomo YAML over HTTPS using a Let's Encrypt certificate issued for its public IP (ACME `http-01`, `shortlived` profile), so a phone can import and refresh the subscription from any network. Single-node share links and a one-time LAN subscription are also available.
- **Three ways to drive it:** desktop UI (seven skins including follow-system, Chinese / English), the `noship` CLI, and an [AI Skill](#ai-skill) (`.codebuddy/skills/noship/SKILL.md`) so an assistant can drive it from natural language.

## Platform support

| Platform | Status |
| --- | --- |
| macOS (Apple Silicon) | **Verified.** Native menu-bar app + window, release archive provided. |
| Windows (x64) | **Built and smoke-tested in CI, not yet verified on a real machine.** Native tray app + window (WinForms + WebView2), release archive provided; needs the Microsoft Edge WebView2 Runtime (preinstalled on Windows 11 and most Windows 10). |
| Linux | Core (local service, vault, cloud drivers, CLI, web UI) built and tested by CI; no desktop client — use the CLI and the web UI in a browser. |

Only Alibaba Cloud has been exercised against a real account (balance, prices, ordering, release, remote subscription with a real Let's Encrypt certificate). Tencent Cloud and Volcengine are implemented against their public API documentation and covered by a simulator in `tests/fakeCloud.ts`; treat them as **experimental**. Hysteria 2 / TUIC node deployment and importing the remote subscription on a real phone client have not been verified end to end either.

## Requirements

- To **run** the macOS or Windows client: nothing — since v0.7.0 the macOS app and the Windows client embed a standalone core binary built with `bun build --compile`; no Node.js or Bun is required. The Windows client (Windows 10/11 x64) also needs the Microsoft Edge WebView2 Runtime, which is preinstalled on Windows 11 and most Windows 10 machines.
- macOS to build or run the macOS app, Windows with the .NET SDK to build the Windows client locally (CI's Windows runners build it automatically); the system `ssh` command (used to provision and manage nodes) is also bundled with Windows 10+ and common Linux distributions.
- To **develop**: Node.js 22.13+ **or** [Bun](https://bun.sh) 1.4+ (Bun also produces the standalone binary; CI installs it automatically). On Windows / Linux: `git clone`, build, then `node dist/main/index.js` / `./dist/bin/noship --serve` (web UI at `http://127.0.0.1:17788`) or the `noship` CLI. CI builds, tests and smoke-tests the standalone binary on all three systems, and builds the Windows desktop package on Windows.
- A cloud account with an AccessKey. A **sub-account** is recommended, with these permissions: ECS/CVM instances and images (read/write), VPC / subnet / security group (read/write), and read-only billing balance (optional; without it the balance shows "—"). See [Required API permissions](#required-api-permissions) for the exact actions.
- Spot nodes must be able to reach GitHub (to download sing-box). Remote subscription needs the node's TCP port 80 reachable from the public Internet; in mainland China regions port 80 may be blocked by the provider without ICP filing.

### Required API permissions

Credentials are created by you in the cloud provider's console. **Before adding one, make sure the account / sub-account can query and purchase (create) instances**, otherwise validation or launching will fail with a permission error. These are the API actions No-Ship actually calls (the "write" ones create or delete billable or network resources):

| | Alibaba Cloud (ECS / VPC / BSS) | Tencent Cloud (CVM / VPC / Billing) | Volcengine (ECS / VPC / Billing) |
| --- | --- | --- | --- |
| **Read only** (validate, regions, types, prices, stock, status, balance) | `DescribeRegions`, `DescribeAvailableResource`, `DescribeInstanceTypes`, `DescribeSpotPriceHistory`, `DescribeImages`, `DescribeInstances`, `DescribeVpcs`, `DescribeVSwitches`, `DescribeSecurityGroups`, `QueryAccountBalance` (optional) | `DescribeRegions`, `DescribeZoneInstanceConfigInfos`, `DescribeImages`, `DescribeInstances`, `DescribeVpcs`, `DescribeSubnets`, `DescribeSecurityGroups`, `DescribeInstancesActionTimer`, `DescribeAccountBalance` (optional) | `DescribeRegions`, `DescribeAvailableResource`, `DescribeInstanceTypes`, `DescribeSpotPriceHistory`, `DescribeImages`, `DescribeInstances`, `DescribeVpcs`, `DescribeSubnets`, `DescribeSecurityGroups`, `QueryBalanceAcct` (optional) |
| **Monitoring** (optional; spot-node CPU / memory / disk) | `DescribeMetricLast` (CloudMonitor; the RAM permission is named `cms:QueryMetricLast`) | `GetMonitorData` (Monitor) | `GetMetricData` (VolcObserve) |
| **Write** (launch, release and renew) | `RunInstances`, `DeleteInstances`, `CreateVpc`, `CreateVSwitch`, `CreateSecurityGroup`, `AuthorizeSecurityGroup`, `RevokeSecurityGroup`, `ModifyInstanceAutoReleaseTime` | `RunInstances`, `TerminateInstances`, `CreateVpc`, `CreateSubnet`, `CreateSecurityGroup`, `CreateSecurityGroupPolicies`, `DeleteSecurityGroupPolicies`, `DeleteInstancesActionTimer`, `ImportInstancesActionTimer` | `RunInstances`, `DeleteInstance`, `CreateVpc`, `CreateSubnet`, `CreateSecurityGroup`, `AuthorizeSecurityGroupIngress`, `AuthorizeSecurityGroupEgress`, `RevokeSecurityGroupIngress` |
| **Write, optional** (silent CloudMonitor agent install on spot nodes) | `InstallMonitoringAgent` (CloudMonitor; the RAM permission is named `cms:InstallMonitoringAgent`) | n/a | n/a |

Notes:

- The simplest setup is a **sub-account** granted the provider's ECS/CVM and VPC management permissions, plus billing read-only. The balance action is optional: without it the balance shows "—" but everything else works.
- If you need a stricter policy, grant exactly the actions above. Missing a read action breaks region / type / price lists; missing a write action breaks launch or release.
- The monitoring action is optional: without it the Monitoring page shows the provider's permission error for spot nodes and everything else keeps working. Memory and disk usually need the provider's monitoring agent on the instance; when the cloud returns none, No-Ship fills them in over SSH from the node itself (shown as "cloud + SSH"), and only shows "no data" if SSH fails too.
- Renewing a node (extending its lifetime) uses `ModifyInstanceAutoReleaseTime` on Alibaba Cloud and the `*InstancesActionTimer` actions on Tencent Cloud. Volcengine renewal makes no cloud API call.
- Static nodes need no cloud credentials at all; their metrics are collected over SSH (read-only `/proc` and `df`).
- Optional: once an Alibaba Cloud spot node is ready, No-Ship silently tries to install the CloudMonitor agent in the background (the **write** action `InstallMonitoringAgent`, RAM permission `cms:InstallMonitoringAgent`, needs Cloud Assistant). Without the permission nothing changes and the node is unaffected.
- A permission error returned by the provider is shown as-is in the UI and CLI.

### Cloud provider restrictions

No-Ship calls your cloud provider's APIs on your behalf, so **everything the provider restricts still applies**, and these rules can change at any time without notice. Please read the provider's current documentation and console prompts **before you start**. Examples:

- **Account balance or deposit.** Alibaba Cloud, for instance, may require your account to hold more than ¥100 before it lets you create spot instances. If your balance is lower, ordering will fail even though the credentials are valid.
- **Real-name verification, account status and payment method** may be required before any instance can be created.
- **Quotas and stock.** Spot capacity, per-region instance limits and vCPU quotas differ by account and change constantly; a type listed as available can still sell out before you order.
- **Region and network rules.** Some regions have extra rules, such as ICP filing for mainland China (port 80 is often blocked without it, which breaks the HTTPS remote subscription), or limits on outbound traffic and public IPs.
- **Price and reclaim behavior.** Spot prices fluctuate and instances can be reclaimed at any time; the price No-Ship shows is the provider's price at that moment.
- **Terms of service.** Using a cloud server for the purpose you have in mind may be restricted by the provider's terms or by local law. That is your responsibility; see the [disclaimer](#disclaimer).

When an order fails, No-Ship shows the provider's error message; start there. No-Ship cannot work around these limits.

### Public traffic costs

Every instance No-Ship creates lives in a VPC and has public bandwidth **billed by traffic** (capped at 100 Mbps): `InternetChargeType=PayByTraffic` on Alibaba Cloud, `TRAFFIC_POSTPAID_BY_HOUR` on Tencent Cloud, and a pay-by-traffic EIP on Volcengine. Pay-by-traffic means idle time is free, but **the traffic you use is billed**, and the cost estimate in the UI **excludes traffic**.

- **Only outbound traffic is billed.** Data the instance receives from the internet (inbound) is free; data the instance sends to the internet (outbound) is billed per GB.
- **When you use the node as a proxy, your downloads are roughly your outbound traffic.** Videos you watch and files you download through the node first enter the instance (free) and are then relayed to you (billed). Roughly:

| Content | Bitrate (approx.) | Outbound per hour (approx.) |
| --- | --- | --- |
| 1080p video | 3–5 Mbps | 1.4–2.3 GB |
| 4K video | 15–25 Mbps | 7–11 GB |

Bitrate varies by platform and source; the provider's bill is authoritative.

**Alibaba Cloud: claim the free quota with CDT.** Cloud Data Transfer (CDT) gives every account 220 GB of free outbound public traffic per month (20 GB for mainland China regions, 200 GB for regions outside mainland China). The instances No-Ship creates are VPC-type, pay-by-traffic ECS instances, which is exactly what CDT covers, so **no configuration or code change is needed**. CDT is account-level and No-Ship does not enable it for you: follow the [official guide](https://help.aliyun.com/document_detail/337835.html) and open the "云产品升级至 CDT 计费" page in the CDT console. If ECS shows "默认已升级" it is already in effect; if it shows "未升级", click "去升级" and existing instances switch over immediately. Keep in mind:

- The free quota covers **outbound** traffic only and is shared across the **whole account**: other pay-by-traffic ECS instances, EIPs and CLBs under the same account draw from it too, not per instance.
- It resets on the 1st of each month and does not roll over. Beyond the quota, pricing is tiered and starts around ¥0.8/GB for mainland BGP lines (varies by region; see the official price list), and CDT resource packs can offset it.
- For heavy traffic, prefer regions outside mainland China (200 GB instead of 20 GB), but spot prices and available types differ by region, so weigh this against the price list.

Tencent Cloud and Volcengine also bill by traffic; whether they offer a free quota or traffic packages is subject to their consoles and documentation.

## Install

### Option 1: macOS release archive

1. Download `No-Ship-<version>-macos-arm64.zip` from the [Releases](https://github.com/icecoolr1/noship/releases) page and unzip it.
2. No other dependencies — the app embeds its own standalone core (since v0.7.0; before that a Node.js 22.13+ install was required).
3. The app is **ad-hoc signed and not notarized**. Move it to `/Applications`, then on first launch right-click → **Open**, or run:

   ```bash
   xattr -dr com.apple.quarantine /Applications/No-Ship.app
   ```

Application data (the encrypted vault) is stored in `~/Library/Application Support/No-Ship`. Override with the `NOSHIP_DATA_DIR` environment variable.

### Option 2: Windows release archive (x64)

1. Download `No-Ship-<version>-windows-x64.zip` from the [Releases](https://github.com/icecoolr1/noship/releases) page and unzip it to a folder of your choice (for example `%LOCALAPPDATA%\Programs\No-Ship`). Keep the `No-Ship` folder together: `No-Ship.exe` launches the bundled core `NoShipCore.exe` and loads the UI from the `renderer` subfolder.
2. No Node.js or Bun needed. The window is rendered by the Microsoft Edge WebView2 Runtime, which is preinstalled on Windows 11 and most Windows 10 machines; if it is missing, install the [Evergreen WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/). The build is not code-signed, so SmartScreen may warn on first launch.
3. Run `No-Ship.exe`. Closing the window hides it to the notification-area tray — quit from the tray menu to stop the core. Application data (the encrypted vault) is stored in `%APPDATA%\No-Ship`; override with the `NOSHIP_DATA_DIR` environment variable. The client is built and smoke-tested in CI on Windows, but has not been verified on a real machine yet.

### Option 3: build from source

```bash
git clone https://github.com/icecoolr1/noship.git
cd noship
npm test              # compile, build dist/mac/No-Ship.app, run the test suite
open dist/mac/No-Ship.app

# or run only the local service and open http://127.0.0.1:17788
npm start

# build a distributable archive into dist/release/ (macOS on macOS, Windows on Windows)
npm run pack:mac
npm run pack:win      # Windows: needs the .NET SDK on PATH; produces No-Ship-<version>-windows-x64.zip
```

A development build keeps its vault in `<repo>/.noship-chamber` (git-ignored) and records the absolute path of the local `node` in the app, so it is not portable; use `npm run pack:mac` (or `pack:win` on Windows) for a distributable app.

## Usage

### Desktop app

1. **Credentials** — add an AccessKey. It is validated against the cloud API (balance lookup) before being stored; a failed validation is not saved.
2. **Tasks** — choose provider, credential, region, instance type (live list, or any custom type ID), protocol, count, TTL and budget, then launch. Launching **creates billable instances**.
3. **Subscription** — copy the Clash Verge Rev import link, the remote subscription URL, per-node share links, or scan the QR code.
4. The window can be closed to the tray; the tray menu shows the running cost rate, quick actions and "scuttle all".

### CLI

```bash
./bin/noship status
./bin/noship cred add --provider aliyun --ak <ACCESS_KEY> --sk <SECRET_KEY> --alias "my account"
./bin/noship cred balance <CRED_ID>
./bin/noship regions --provider tencent --refresh
./bin/noship types --provider aliyun --region cn-hongkong
./bin/noship types --provider aliyun --region cn-hongkong --type ecs.c8i.4xlarge

# Creates real billable instances. Omit --type to pick the cheapest in-stock type.
./bin/noship up --provider aliyun --region cn-hongkong --count 1 \
  --type ecs.c7.large --protocol vless-reality --ttl 7200 --budget 5

./bin/noship tasks
./bin/noship clash                 # Verge import link
./bin/noship clash --remote        # remote subscription URLs and per-node status (--remote-sync to run now)
./bin/noship clash --links         # single-node share links
./bin/noship clash --mobile-qr     # one-time LAN subscription (90 s)
./bin/noship billing

./bin/noship extend <NODE_ID> --hours 2   # push back a spot node's auto-release time (adds billing time)
./bin/noship down <NODE_ID>        # release the instance and wipe its keys
./bin/noship down <NODE_ID> --force   # remove locally only if the cloud release failed
./bin/noship down --all
```

The CLI talks to the running desktop app, so start the app first. The release archive bundles the CLI at `No-Ship.app/Contents/Resources/app/cli/index.js` (run it with `node`).

### AI Skill

The repository ships two AI Skills under `.codebuddy/skills/`. A skill is a Markdown file with a short description header; the AI assistant loads it when your request matches, then follows its instructions.

| Skill | For whom | What it does |
| --- | --- | --- |
| [`noship`](.codebuddy/skills/noship/SKILL.md) | **Users** | Lets an AI assistant operate No-Ship through the `./bin/noship` CLI from natural language: list status and tasks, add credentials, query regions and live spot prices, launch or destroy nodes, add static nodes, export Clash / phone subscriptions, check billing. |
| [`noship-dev-conventions`](.codebuddy/skills/noship-dev-conventions/SKILL.md) | **Contributors / maintainers** | Repository rules for the assistant: Conventional Commits, issue-first for `fix` / `feat`, branch + worktree + human merge, versioning, tag and release steps. See [Contributing](#contributing). |

**Using the `noship` skill.** Open this repository in an AI coding assistant that reads `.codebuddy/skills/` (such as CodeBuddy); the skill is picked up automatically. Other assistants can be pointed at `.codebuddy/skills/noship/SKILL.md` as instructions. Then just ask, for example:

- "Show my No-Ship status and running nodes."
- "List Alibaba Cloud regions and the cheapest in-stock spot types in Hong Kong."
- "Launch one VLESS Reality node in Hong Kong for 2 hours with a ¥5 budget."
- "Give me the Clash subscription for my phone." / "Destroy all nodes."

What the skill makes the assistant do, and not do:

- It calls the CLI with `--json` and reports results, including per-node errors (for example out of stock or insufficient permission), instead of hiding them.
- **Launching nodes creates billable instances.** The skill tells the assistant to confirm provider, region, instance type, price, count and lifetime first, and to launch only when you clearly ask for it. Without a count it launches just **one** node.
- `down --force` (remove locally without a confirmed cloud release) is only used after you confirm the instance is already gone, because otherwise it keeps billing.
- It never prints private keys or AK/SK, uses only PEM keys (never passwords) for static nodes, and labels costs as estimates.

The app (or the CLI's auto-started background service) must be running; everything the assistant does shows up live in the desktop UI and tray. Treat the AK/SK you type into a chat as sensitive: prefer adding credentials in the app's "Credentials" page.

### Local API

The app listens on `127.0.0.1:17788` (override with `NOSHIP_ADDR`). It is bound to the loopback interface only. Main endpoints:

```text
GET  /api/v1/cloud/regions?provider=aliyun|tencent|volcengine[&credential_id=..][&refresh=1]
GET  /api/v1/cloud/instance-types?provider=..[&credential_id=..][&region=..][&custom=<type>][&refresh=1]
POST /api/v1/credentials/:id/balance
POST /api/v1/nodes/spot                    # creates real instances
POST /api/v1/nodes/:id/scuttle[?force=1]
GET  /api/v1/billing/audits?q=<text>&offset=0&limit=20   # paged / searchable scuttle audit log
GET  /api/v1/clash/bundle
POST /api/v1/clash/remote-sub/sync
POST /api/v1/clash/remote-sub/rotate       # new subscription token; the old URL stops working
POST /api/v1/clash/mobile-token            # one-time LAN subscription
```

See [`docs/product-and-architecture.md`](docs/product-and-architecture.md) (Chinese) for the full design.

## How the remote subscription works

After a spot node is `running`, the app opens port 80 (ACME challenge only) and a subscription port in the cloud security group, installs a tiny `python3`-stdlib HTTPS service over SSH, obtains a Let's Encrypt certificate for the node's public IP via ACME `http-01`, and pushes the current Mihomo YAML to every node. The URL looks like `https://<node-ip>:<port>/<token>/clash.yaml`; a wrong token returns 404. Certificates are renewed automatically when fewer than 4 days remain. ACME failures are retried after 30 minutes (to stay within Let's Encrypt rate limits); other failures after 15 seconds. The token and the ACME account key live in the encrypted vault; the certificate private key exists only on the node. Set `NOSHIP_ACME_DIRECTORY` to use Let's Encrypt staging while testing.

## Security notes

- Secrets are never written to disk in plain text; UI, CLI and API responses show masked values only (for example `LTAI****9988`). Error messages are scrubbed of AK/SK.
- The vault key is derived from a machine identifier, so the vault file cannot be decrypted on another machine.
- Cost shown is an **estimate** (spot unit price × runtime) and excludes traffic (see [Public traffic costs](#public-traffic-costs)); the cloud bill is authoritative. Always verify in your cloud console that no instance is left running.
- Do not manage nodes that No-Ship has launched or adopted through the cloud console or the provider's API (releasing, stopping, resetting and so on). The app is not aware of such changes; to retire a node, use **Scuttle** in the app or `./bin/noship down <NODE_ID>`.
- Never commit or share `.noship-chamber/`, `~/Library/Application Support/No-Ship` or `%APPDATA%\No-Ship`.

## Project layout

```text
bin/noship                 CLI entry
docs/                      Product and architecture notes (Chinese)
scripts/                   build.mjs (TS -> JS, macOS app bundle, Windows desktop bundle, release), icon.mjs, windows/ (WinForms + WebView2 shell)
src/shared/                Shared domain types
src/main/                  Main process: crypto, vault, cloud drivers (src/main/cloud/drivers),
                           provisioner, Clash, ACME, remote subscription, billing watchdog, tray, local server
src/renderer/              UI (HTML / CSS / TypeScript, local SVG QR code)
src/cli/                   CLI implementation
tests/                     End-to-end tests with a fake cloud and fake ACME server
.codebuddy/skills/         AI Skills: noship (operate the app via CLI), noship-dev-conventions (repo rules)
```

## Contributing

**No-Ship is built to be extended, and contributions of every size are welcome** — bug reports, fixes, documentation, translations, tests, and above all **integrations for more cloud providers**.

### Where help is most valuable

1. **New cloud providers.** Candidates that fit the model (cheap or spot/preemptible instances, an HTTP API, a public IPv4): AWS, Google Cloud, Azure, Oracle Cloud, Huawei Cloud, Baidu Cloud, Vultr, Linode (Akamai), DigitalOcean, Hetzner, and others. Pick one you actually have an account on, so it can be tested for real.
2. **Verifying the clouds we already ship.** Tencent Cloud and Volcengine are implemented from public API documentation and only covered by a simulator. Running them against a real account and reporting (or fixing) what differs is a very useful contribution.
3. **Windows and Linux.** The Windows desktop client is built and smoke-tested in CI but has not been run on a real machine yet; Linux still has no desktop client and its code branches are unverified.
4. **Real-device checks.** Importing the remote subscription on Clash Mi / FlClash / other Mihomo clients, and Hysteria 2 / TUIC deployment.
5. Documentation, translations, UI polish, and tests.

### Adding a cloud provider

Every provider is one implementation of the `CloudDriver` interface in [`src/main/cloud/drivers/types.ts`](src/main/cloud/drivers/types.ts). Use [`aliyun.ts`](src/main/cloud/drivers/aliyun.ts), [`tencent.ts`](src/main/cloud/drivers/tencent.ts) and [`volcengine.ts`](src/main/cloud/drivers/volcengine.ts) as references.

1. **Driver** — create `src/main/cloud/drivers/<provider>.ts` implementing `CloudDriver`: `queryBalance`, `verify`, `listSpotTypes`, `quoteType`, `launch`, `describe`, `terminate`, `openPorts`. Prices, stock and specs must come from the provider's API, never from hard-coded tables.
2. **Request signing / HTTP** — if the provider uses a signing scheme we do not have yet, add it to [`src/main/cloud/signing.ts`](src/main/cloud/signing.ts). Keep the zero-dependency rule: Node.js standard library only.
3. **Regions** — add a live region lookup and a small built-in fallback list in [`src/main/cloud/regions.ts`](src/main/cloud/regions.ts).
4. **Register it** — add the provider id to `CloudProviderType` in `src/shared/models.ts`, then to the driver map, labels and default regions in `src/main/cloud/orchestrator.ts`, `src/main/server.ts`, `src/main/billing/manager.ts`, `src/renderer/app.ts` and the CLI usage text in `src/cli/index.ts`. A search for `volcengine` shows every place.
5. **Tests** — extend the simulator in `tests/fakeCloud.ts` and add cases to `tests/noship.test.ts`. Tests must **never** call a real provider or spend money.
6. **Docs** — update the feature list and platform-support notes in both READMEs, and add an entry to both changelogs. State honestly whether the driver was verified on a real account.

A few rules for provider code: never log or return plain-text AK/SK (errors must scrub them), always set a TTL / scheduled release where the provider supports it, and open only the ports that are needed.

### How to contribute

- **Open an issue first** for any bug fix or new feature, and describe the problem or the proposal. Issues and pull requests are written in **English**.
- Work on a **branch** (`fix/<issue>-<slug>` or `feat/<issue>-<slug>`) and open a pull request that says `Closes #<issue>`. Changes are merged by a maintainer.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat(cloud): add vultr driver`, `fix(vault): …`.
- Run `npm test` and make sure it passes before you push.
- **Never commit secrets**: AK/SK, tokens, private keys, node IPs, local absolute paths, or anything from `.noship-chamber/`. Scrub logs before pasting them into an issue.
- The detailed maintainer workflow (branches, worktrees, versioning, releases) is in [`.codebuddy/skills/noship-dev-conventions/SKILL.md`](.codebuddy/skills/noship-dev-conventions/SKILL.md) (Chinese).

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE) and that you will only add integrations and features that comply with the laws of the relevant jurisdictions and with the target provider's terms of service. See the [disclaimer](#disclaimer).

## Development

```bash
npm run check   # syntax check only
npm test        # build + run the test suite (node:test)
```

Tests use simulated cloud APIs and a simulated ACME server; they never contact real providers or incur cost.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## Acknowledgements

No-Ship stands on the shoulders of these open-source projects. Thank you to their authors and maintainers.

- **[sing-box](https://github.com/SagerNet/sing-box)** — the universal proxy platform that No-Ship deploys on each node to serve VLESS Reality, Hysteria 2, TUIC v5 and Shadowsocks-2022.
- **[Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev)** — the Mihomo-based Clash client that No-Ship's generated subscriptions and one-click import target.
- **[Bun](https://github.com/oven-sh/bun)** — the JavaScript runtime and bundler behind the standalone build: `bun build --compile` packs the local service and CLI into the single core binary embedded in the desktop client since v0.7.0, so users need no separate runtime. Bun is MIT-licensed and its runtime is redistributed inside that binary.

sing-box and Clash Verge Rev are not bundled or redistributed: sing-box is downloaded on the cloud node at deployment time, and Clash Verge Rev is installed by you. Each project is governed by its own license; please follow it.

## License

[MIT](LICENSE). Use is additionally subject to the [disclaimer](#disclaimer) above. Contributions are welcome — see [Contributing](#contributing).
