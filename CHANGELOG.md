# Changelog

[English](CHANGELOG.md) | [简体中文](CHANGELOG.zh-CN.md)

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.9.0] - 2026-12-19

### Added

- A native Windows desktop client that matches the macOS app ([#35](https://github.com/icecoolr1/noship/issues/35)). It is a small WinForms (.NET Framework 4.8, in-box on Windows 10/11) shell that hosts the web UI in WebView2 and ships as `No-Ship-<version>-windows-x64.zip` together with the standalone core `NoShipCore.exe` and the `renderer/` assets, so end users need neither Node.js nor Bun. It starts the core with `NOSHIP_DATA_DIR=%APPDATA%\No-Ship`, opens a 1240×820 window (minimum 880×600) with the app icon, hides to the notification-area tray when closed, offers the same tray menu as macOS (Show / Hide Main Window, Reload Node List, Emergency Scuttle All, Quit), follows the system language and the in-app language switch through WebView2 messages, brings the existing window back when launched a second time, and kills the core when the shell exits (a job object also covers the shell being killed). The window and tray icons are generated from the same sailboat-ink artwork as a multi-size `.ico`.
- CI gains a `desktop-windows` job on `windows-latest`: it builds the Windows package, smoke-tests that the shell starts the core, the local API answers and the core exits with the shell, and uploads the zip as the `No-Ship-windows-x64` artifact. The release workflow now builds macOS and Windows packages in parallel and publishes both zips, with a SHA-256 checksum listed per asset ([#35](https://github.com/icecoolr1/noship/issues/35)).

### Changed

- The renderer now also sends language changes through `window.chrome.webview.postMessage` when the macOS WebKit message handler is not present, so the Windows shell can localize its tray menu the same way ([#35](https://github.com/icecoolr1/noship/issues/35)).

## [0.8.2] - 2026-12-08

### Fixed

- The menu-bar status item showed a hardcoded flying-saucer emoji and the app name as plain text instead of a real icon, looking unpolished next to other apps' monochrome glyph icons. It now loads a template image built from the same sailboat-ink geometry as the Dock icon (18pt, 1x/2x/3x), auto-tinted by the system for light/dark menu bars, with no text label ([#33](https://github.com/icecoolr1/noship/issues/33)).

## [0.8.1] - 2026-12-07

### Fixed

- The sail mark in the app icon looked too small in the Dock because it covered only about 56% of the tile width. The glyph is now scaled up and re-centred so it covers about 75%, with the sail, hull and both gaps keeping their proportions ([#31](https://github.com/icecoolr1/noship/issues/31)).

## [0.8.0] - 2026-12-07

### Changed

- A new macOS app icon. The generated artwork is now a warm paper rounded square with a single ink sail mark instead of the blue-to-red gradient tile with a dark hole in the middle. A 45-degree hairline gap cuts the sail and a horizontal gap separates the sail from a flat-bottomed hull, so the mark reads as a struck-through boat rather than an empty centre. The geometry is still rasterised in `scripts/icon.mjs` with `sips` / `iconutil` and no extra dependencies, and it scales from 16px to 1024px without special cases ([#29](https://github.com/icecoolr1/noship/issues/29)).

## [0.7.0] - 2026-12-07

### Added

- A standalone core binary built with `bun build --compile` (Bun is a build-time tool only; the app still has zero npm dependencies). One binary, two modes: `noship` runs the CLI, `noship --serve` boots the local service and web UI, and the CLI's auto-start spawns itself with `--serve` instead of looking for `node`. The macOS release app embeds the binary and the native shell launches it directly, so **end users no longer need Node.js at all**. Runtime paths (web UI assets, data directory) are now resolved from the real executable location, because the module directory is virtual inside a Bun executable. `scripts/build.mjs` runs under both Node and Bun. CI gains a job that compiles the binary and smoke-tests `--serve`, the web UI and the CLI self-spawn on real macOS, Ubuntu and Windows runners ([#24](https://github.com/icecoolr1/noship/issues/24)).

### Changed

- The release notes and READMEs no longer tell users to install Node.js for the client; Node.js (or Bun) is only needed for development.

## [0.6.0] - 2026-12-07

### Added

- The Ginkgo Rubbing and Leaf Vein skins now show textured botanical artwork behind the main content and vertical captions along the right edge ([#26](https://github.com/icecoolr1/noship/issues/26)).

## [0.5.0] - 2026-12-07

### Added

- Skins. The sidebar theme button now opens a skin menu instead of cycling: System (follows the OS), Dark, Light, Ginkgo Rubbing (warm paper and vermilion, serif uppercase titles), Viewing Hall (white, indigo and lime, square corners), Leaf Vein (warm grey, rust and sage, paper grain) and Epinephrine (near-black, orange and magenta). The menu marks the current skin, shows a colour swatch for each and closes on selection, Escape or a click outside. Every skin sets the whole palette, including terminal colours, from a few base colours; the existing `noship-theme` values keep working. The list lives in `src/renderer/themes.ts`, with a test that keeps it in sync with the strings and the CSS. The sidebar brand icon is removed; the name and version stay ([#22](https://github.com/icecoolr1/noship/issues/22)).

### Changed

- Dark and Light now use a warm neutral palette with an orange / vermilion accent; before they were blue-based.

## [0.4.1] - 2026-12-07

### Removed

- The "New task" button in the sidebar. On the default Tasks page with the launch form expanded it only moved focus to the region field, so it looked like it did nothing. The `⌘K` / `Ctrl+K` shortcut keeps the same behaviour: switch to the Tasks page, expand the form and focus the region field ([#20](https://github.com/icecoolr1/noship/issues/20)).

## [0.4.0] - 2026-12-07

### Added

- The desktop client now has a Chinese / English UI. It follows the system language by default (any Chinese locale picks Chinese, everything else falls back to English), and a new language button in the sidebar footer cycles System → 中文 → English; the choice is stored beside the theme and applies at once without reloading the page. `<html lang>` and date formatting follow the active language. The native macOS menu bar, tray menu and the "Node.js not found" dialog are localized too: they start from the system language and follow an in-app switch through a WebKit message handler. The message tables live in `src/renderer/i18n.ts`, and a test checks that both languages expose the same keys and placeholders. CLI output, the AI Skill and the error messages returned by the local service or by cloud providers are unchanged ([#18](https://github.com/icecoolr1/noship/issues/18)).

## [0.3.0] - 2026-12-07

### Added

- A "Monitoring" page and `noship metrics [--refresh]` show CPU, memory and disk usage per node with a short history (latest 60 samples, one per minute). Spot nodes read the cloud provider's monitoring API (Alibaba Cloud CloudMonitor `DescribeMetricLast`, Tencent Cloud Monitor `GetMonitorData`, Volcengine VolcObserve `GetMetricData`); static nodes have no cloud credential, so metrics are collected over SSH. Missing data is shown as "no data"; when a spot node's cloud monitoring has no memory or disk data (no agent installed), they are filled in over SSH from the node itself. New HTTP endpoints: `GET /api/v1/metrics` and `POST /api/v1/metrics/refresh`. The monitoring read action is optional; see "Required API permissions" in the README. The Tencent Cloud and Volcengine monitoring calls are covered by the simulator only ([#6](https://github.com/icecoolr1/noship/issues/6)).
- A "Terminal" page to log in to a running spot or static node from the client. It runs the system `ssh -tt` with the node's own key; the key is decrypted only while connecting. The terminal API (`/api/v1/terminal/*`) accepts loopback connections only, requires a matching `Host` / `Origin` and a random per-session token, allows at most 5 sessions, and closes a session after 15 idle minutes or when its node is destroyed. Colors use the theme variables (light and dark). Full-screen programs such as `vim` are only partly supported; this is not exposed through the CLI or the AI Skill ([#7](https://github.com/icecoolr1/noship/issues/7)).
- Alibaba Cloud spot nodes now install the CloudMonitor agent silently in the background once they are ready, so memory and disk can come from CloudMonitor. It uses CloudMonitor `InstallMonitoringAgent`, never blocks or fails the node, and ignores errors. It needs the RAM permission `cms:InstallMonitoringAgent` and relies on Cloud Assistant; without them nothing changes ([#13](https://github.com/icecoolr1/noship/issues/13)).
- Node cards on the Tasks page get "Monitoring" and "SSH" buttons. "Monitoring" opens the Monitoring page and highlights that node; "SSH" opens the Terminal page and connects to the node directly (if the terminal is already connected to another node, it asks you to disconnect first) ([#10](https://github.com/icecoolr1/noship/issues/10)).

## [0.2.1] - 2026-12-06

### Fixed

- The renew control now sits at the top-right of each running spot node card with a duration menu (+1h to +1d), instead of a native select inside the expanded card. The result of a renewal is shown under the node name (green on success, red with the reason on failure) as well as in a toast ([#15](https://github.com/icecoolr1/noship/issues/15)).

## [0.2.0] - 2026-12-06

### Added

- Spot nodes can be renewed: a duration select and a "Renew" button in the node card, `noship extend <NODE_ID> --hours N` and `POST /api/v1/nodes/:id/extend`. The on-instance poweroff timer, the cloud-side scheduled release (Alibaba Cloud / Tencent Cloud) and the local expiry are moved together; the local expiry changes only if the first two steps succeed. A node must be running, one renewal is 30 minutes to 7 days, and at most 30 days may remain afterwards. The budget cap is not raised ([#11](https://github.com/icecoolr1/noship/issues/11)).

## [0.1.0] - 2026-12-06

### Added

- The spot launch panel now shows the equivalent `noship up` CLI command under the title, kept in sync with the form (adds `--cred-id` when a non-default credential is selected) ([#3](https://github.com/icecoolr1/noship/issues/3)).

## [0.0.3] - 2026-12-06

### Fixed

- The scuttle audit list on the billing page is now paged and searchable: it loads 20 records at a time, loads more as you scroll to the bottom, and has a search box (node name, reason, provider, date). `GET /api/v1/billing/summary` now carries only the 20 most recent audits plus `scuttle_audit_total`; use the new `GET /api/v1/billing/audits` for the full history ([#2](https://github.com/icecoolr1/noship/issues/2)).

## [0.0.2] - 2026-12-06

### Fixed

- The CLI example on the credentials page now follows the selected provider, alias and region instead of always showing `aliyun` ([#1](https://github.com/icecoolr1/noship/issues/1)).

## [0.0.1] - 2026-12-06

First public release. This is an early, pre-stable version and still has known bugs; expect breaking changes. macOS (Apple Silicon) only; Windows and Linux are not verified.

### Added

- Pure TypeScript desktop client with zero npm dependencies: native macOS menu-bar app with a WKWebView window, local HTTP service on `127.0.0.1:17788`, CLI (`bin/noship`) and AI Skill.
- Alibaba Cloud, Tencent Cloud and Volcengine drivers: credential validation with balance lookup, live regions, live instance types with spot prices and stock, ordering, status sync, release and security-group port opening.
- Protocols: VLESS + Reality, Hysteria 2, TUIC v5, Shadowsocks-2022 via sing-box.
- Spot reclaim detection with optional automatic replenishment, per-node TTL and budget limits, cloud-side scheduled release and an on-instance shutdown fallback.
- No-Chamber encrypted vault: per-secret AES-256-GCM envelope encryption, HKDF-SHA256 key derivation from a hardware identifier and local seed, zeroing and multi-pass overwrite on destruction.
- Clash Verge Rev / Mihomo output: local subscription (stable token across restarts), single-node share links, one-time LAN subscription.
- HTTPS remote subscription served by each spot node, with Let's Encrypt certificates issued for the node's public IP through a built-in ACME client (RFC 8555 / 8738, `http-01`), automatic renewal, and a fallback that relays signed ACME requests through the node when the local network cannot reach Let's Encrypt.
- Dark / light / system theme UI, task dashboard, subscription and billing views.
- `npm run pack:mac` builds a distributable, ad-hoc signed macOS app and zip archive (`dist/release/`). The app resolves `node` at launch and stores its vault in `~/Library/Application Support/No-Ship`.
- MIT license, English and Chinese README and changelog.

### Known limitations

- Tencent Cloud and Volcengine are covered by a simulator only, not by a real account.
- Hysteria 2 / TUIC deployment and importing the remote subscription on a real phone client are not verified end to end.
- The macOS app is not notarized; first launch requires manual approval. Node.js 22.13+ must be installed separately.
- Mainland China regions may block port 80 without ICP filing, which prevents certificate issuance.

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
