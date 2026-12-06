# No-Ship

**English** | [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: macOS](https://img.shields.io/badge/verified-macOS-lightgrey.svg)](#platform-support)

No-Ship (无舰) is a zero-dependency, pure TypeScript desktop client that orchestrates **spot instances on Alibaba Cloud, Tencent Cloud and Volcengine** and exports the resulting nodes as **Clash Verge Rev / Mihomo** configuration. It ships with a menu-bar / tray icon, a CLI and an AI Skill.

> The name is a tribute to the *No-Ship* of Frank Herbert's *Dune*: a vessel that travels folded space unseen.

> **Early pre-release (v0.0.1).** The project is in an early stage and still has known bugs; interfaces and data formats may change without notice.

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
- **Three clouds.** Alibaba Cloud (ECS), Tencent Cloud (CVM) and Volcengine (ECS): credential validation and balance lookup, live regions, live instance types with spot prices and stock, ordering, status sync and release.
- **Direct connection.** Generated configs point at the cloud host's public IP; your machine never relays traffic.
- **Protocols.** VLESS + Reality, Hysteria 2, TUIC v5, Shadowsocks-2022 (via sing-box on the node).
- **Spot reclaim handling.** A watchdog polls instance state, detects reclaimed instances and (optionally) replenishes a replacement in the same region.
- **Cost guards.** Per-node TTL and budget limits, cloud-side scheduled release (Alibaba / Tencent) and an on-instance shutdown fallback.
- **Encrypted vault ("No-Chamber").** Cloud AK/SK, node SSH private keys and protocol secrets are stored with per-secret AES-256-GCM envelope encryption; the key-encryption key is derived (HKDF-SHA256) from a hardware identifier plus a local seed. Secrets are zeroed in memory and overwritten on disk when a node is destroyed. Node public IPs are stored in plain text by design.
- **Remote subscription over HTTPS.** Each running spot node can serve its own Mihomo YAML over HTTPS using a Let's Encrypt certificate issued for its public IP (ACME `http-01`, `shortlived` profile), so a phone can import and refresh the subscription from any network. Single-node share links and a one-time LAN subscription are also available.
- **Three ways to drive it:** desktop UI (dark / light / system theme), the `noship` CLI, and an AI Skill at `.codebuddy/skills/noship/SKILL.md`.

## Platform support

| Platform | Status |
| --- | --- |
| macOS (Apple Silicon) | **Verified.** Native menu-bar app + window, release archive provided. |
| Windows | Source paths exist but are **not verified**. No release is provided. |
| Linux | Source paths exist but are **not verified**. No release is provided. |

Only Alibaba Cloud has been exercised against a real account (balance, prices, ordering, release, remote subscription with a real Let's Encrypt certificate). Tencent Cloud and Volcengine are implemented against their public API documentation and covered by a simulator in `tests/fakeCloud.ts`; treat them as **experimental**. Hysteria 2 / TUIC node deployment and importing the remote subscription on a real phone client have not been verified end to end either.

## Requirements

- Node.js **22.13 or newer** (developed and tested on 24).
- macOS to build or run the native app; the system `ssh` command (used to provision and manage nodes).
- A cloud account with an AccessKey. A **sub-account** is recommended, with these permissions: ECS/CVM instances and images (read/write), VPC / subnet / security group (read/write), and read-only billing balance (optional; without it the balance shows "—").
- Spot nodes must be able to reach GitHub (to download sing-box). Remote subscription needs the node's TCP port 80 reachable from the public Internet; in mainland China regions port 80 may be blocked by the provider without ICP filing.

## Install

### Option 1: macOS release archive

1. Download `No-Ship-<version>-macos-arm64.zip` from the [Releases](https://github.com/icecoolr1/noship/releases) page and unzip it.
2. Install Node.js 22.13+ (for example `brew install node`). The app looks for `node` in `$NOSHIP_NODE`, `/opt/homebrew/bin`, `/usr/local/bin`, then your login shell's `PATH`.
3. The app is **ad-hoc signed and not notarized**. Move it to `/Applications`, then on first launch right-click → **Open**, or run:

   ```bash
   xattr -dr com.apple.quarantine /Applications/No-Ship.app
   ```

Application data (the encrypted vault) is stored in `~/Library/Application Support/No-Ship`. Override with the `NOSHIP_DATA_DIR` environment variable.

### Option 2: build from source

```bash
git clone https://github.com/icecoolr1/noship.git
cd noship
npm test              # compile, build dist/mac/No-Ship.app, run the test suite
open dist/mac/No-Ship.app

# or run only the local service and open http://127.0.0.1:17788
npm start

# build a distributable archive into dist/release/
npm run pack:mac
```

A development build keeps its vault in `<repo>/.noship-chamber` (git-ignored) and records the absolute path of the local `node` in the app, so it is not portable; use `npm run pack:mac` for a distributable app.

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

./bin/noship down <NODE_ID>        # release the instance and wipe its keys
./bin/noship down <NODE_ID> --force   # remove locally only if the cloud release failed
./bin/noship down --all
```

The CLI talks to the running desktop app, so start the app first. The release archive bundles the CLI at `No-Ship.app/Contents/Resources/app/cli/index.js` (run it with `node`).

### Local API

The app listens on `127.0.0.1:17788` (override with `NOSHIP_ADDR`). It is bound to the loopback interface only. Main endpoints:

```text
GET  /api/v1/cloud/regions?provider=aliyun|tencent|volcengine[&credential_id=..][&refresh=1]
GET  /api/v1/cloud/instance-types?provider=..[&credential_id=..][&region=..][&custom=<type>][&refresh=1]
POST /api/v1/credentials/:id/balance
POST /api/v1/nodes/spot                    # creates real instances
POST /api/v1/nodes/:id/scuttle[?force=1]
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
- Cost shown is an **estimate** (spot unit price × runtime) and excludes traffic; the cloud bill is authoritative. Always verify in your cloud console that no instance is left running.
- Never commit or share `.noship-chamber/` or `~/Library/Application Support/No-Ship`.

## Project layout

```text
bin/noship                 CLI entry
docs/                      Product and architecture notes (Chinese)
scripts/                   build.mjs (TS -> JS, macOS app bundle, release), icon.mjs
src/shared/                Shared domain types
src/main/                  Main process: crypto, vault, cloud drivers, provisioner, Clash, ACME,
                           remote subscription, billing watchdog, tray, local server
src/renderer/              UI (HTML / CSS / TypeScript, local SVG QR code)
src/cli/                   CLI implementation
tests/                     End-to-end tests with a fake cloud and fake ACME server
.codebuddy/skills/noship/  AI Skill definition
```

## Development

```bash
npm run check   # syntax check only
npm test        # build + run the test suite (node:test)
```

Tests use simulated cloud APIs and a simulated ACME server; they never contact real providers or incur cost.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE). Use is additionally subject to the [disclaimer](#disclaimer) above.
