import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import type { ClashBundle, NodeShareLink, OneTimeMobileToken, RemoteSubscription } from '../../shared/models.js';
import { generateUUIDv4 } from '../crypto/chamber.js';
import { formatEndpoint, type ChamberVault, type NodeRecord, type ProtocolSecretPayload } from '../vault/vault.js';

const MOBILE_TOKEN_TTL_MS = 90_000;

/**
 * VergeGenerator (Clash Verge Rev / Mihomo 标准订阅生成器)
 * 节点 server 直接写云主机公网 IP + 服务端口：桌面端与手机端都直连云主机，本机不做任何流量转发。
 * 手机端优先使用节点自托管的 HTTPS 远程订阅 (Let's Encrypt IP 证书，任意网络可导入与更新)；
 * 也可扫「单节点分享链接」二维码，或扫 90 秒一次性局域网订阅 (仅交付配置文件，不经手流量)。
 */
export class VergeGenerator {
  private readonly vault: ChamberVault;
  private readonly daemonOrigin: string;
  private readonly mobileTokens = new Map<string, OneTimeMobileToken>();
  private lanServer: http.Server | null = null;
  private lanPort = 0;
  private lanServerStarting: Promise<void> | null = null;
  private remoteSource: () => { list: RemoteSubscription[]; primary: string } = () => ({ list: [], primary: '' });

  constructor(vault: ChamberVault, daemonOrigin: string) {
    this.vault = vault;
    this.daemonOrigin = daemonOrigin.replace(/\/+$/, '');
  }

  /** 节点自托管 HTTPS 订阅 (由 RemoteSubscriptionManager 提供) */
  setRemoteSource(fn: () => { list: RemoteSubscription[]; primary: string }): void {
    this.remoteSource = fn;
  }

  buildClashBundle(): ClashBundle {
    const { yamlText, activeCount } = this.renderMihomoYAML();
    const subUrl = `${this.daemonOrigin}/api/v1/sub/clash?token=${this.vault.getLocalSubToken()}`;
    const deepLink = `clash://install-config?url=${encodeURIComponent(subUrl)}&name=${encodeURIComponent('No-Ship')}`;
    const remote = this.remoteSource();

    return {
      subscription_url: subUrl,
      verge_deep_link: deepLink,
      active_node_count: activeCount,
      share_links: this.buildShareLinks(),
      supported_protocols: [
        'VLESS-XTLS-Reality',
        'Hysteria2 (QUIC)',
        'TUIC v5 (0-RTT)',
        'Shadowsocks-2022 (Blake3)',
      ],
      yaml_config_preview: yamlText,
      remote_subscription_url: remote.primary,
      remote_subscriptions: remote.list,
    };
  }

  validateSubscriptionToken(token: string): boolean {
    if (!token) return false;
    const a = Buffer.from(token);
    const b = Buffer.from(this.vault.getLocalSubToken());
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /**
   * 签发 90 秒一次性手机订阅：临时在局域网网卡上开启一个只响应 /sub/mobile 的 HTTP 端口，
   * 令牌被拉取或过期后立即关闭该端口。订阅内容里的节点均为云主机公网 IP 直连。
   */
  async issueOneTimeMobileToken(): Promise<OneTimeMobileToken> {
    const lanHost = detectLanIPv4();
    await this.ensureLanServer();
    const token = `otm_${generateUUIDv4().replace(/-/g, '')}`;
    const host = lanHost || '127.0.0.1';
    const entry: OneTimeMobileToken = {
      token,
      sub_url: `http://${host}:${this.lanPort}/sub/mobile?token=${token}`,
      lan_host: host,
      lan_reachable: Boolean(lanHost),
      expires_at: new Date(Date.now() + MOBILE_TOKEN_TTL_MS).toISOString(),
      consumed: false,
    };
    this.mobileTokens.set(token, entry);
    setTimeout(() => {
      this.mobileTokens.delete(token);
      this.maybeCloseLanServer();
    }, MOBILE_TOKEN_TTL_MS).unref?.();
    return entry;
  }

  consumeOneTimeMobileToken(token: string): string {
    const entry = this.mobileTokens.get(token);
    if (!entry) {
      throw new Error('一次性订阅令牌不存在或已被擦除');
    }
    const expired = Date.now() > new Date(entry.expires_at).getTime();
    this.mobileTokens.delete(token);
    if (entry.consumed || expired) {
      throw new Error('一次性订阅令牌已阅后即焚或已过期');
    }
    entry.consumed = true;
    return this.renderMihomoYAML().yamlText;
  }

  close(): void {
    this.mobileTokens.clear();
    this.maybeCloseLanServer();
  }

  private async ensureLanServer(): Promise<void> {
    if (this.lanServer) return;
    if (this.lanServerStarting) return this.lanServerStarting;
    this.lanServerStarting = new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const url = new URL(req.url || '/', 'http://lan');
        res.setHeader('Connection', 'close');
        if (req.method !== 'GET' || url.pathname !== '/sub/mobile') {
          res.writeHead(404);
          res.end();
          return;
        }
        try {
          const yamlText = this.consumeOneTimeMobileToken(url.searchParams.get('token') || '');
          res.writeHead(200, {
            'Content-Type': 'text/yaml; charset=utf-8',
            'Content-Disposition': 'attachment; filename="No-Ship.yaml"',
          });
          res.end(yamlText);
        } catch (err) {
          res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: (err as Error).message }));
        }
        this.maybeCloseLanServer();
      });
      srv.once('error', reject);
      srv.listen(0, '0.0.0.0', () => {
        this.lanServer = srv;
        this.lanPort = (srv.address() as { port: number }).port;
        resolve();
      });
    }).finally(() => {
      this.lanServerStarting = null;
    });
    return this.lanServerStarting;
  }

  private maybeCloseLanServer(): void {
    if (this.lanServer && this.mobileTokens.size === 0) {
      this.lanServer.close();
      this.lanServer.closeIdleConnections?.();
      this.lanServer = null;
      this.lanPort = 0;
    }
  }

  private runningNodesWithSecrets(): Array<{ n: NodeRecord; s: ProtocolSecretPayload }> {
    const out: Array<{ n: NodeRecord; s: ProtocolSecretPayload }> = [];
    for (const n of this.vault.listRawNodeRecords()) {
      if (n.status !== 'running' || !n.public_ip) continue;
      try {
        const s = this.vault.withDecryptedNodeEndpoint(n.id, (_ip, _ssh, proto) => proto);
        out.push({ n, s });
      } catch {
        // 已销毁或损坏的密钥，跳过
      }
    }
    return out;
  }

  buildShareLinks(): NodeShareLink[] {
    return this.runningNodesWithSecrets().map(({ n, s }) => ({
      node_id: n.id,
      name: n.name,
      protocol: n.protocol,
      endpoint: formatEndpoint(n.public_ip, n.remote_port),
      uri: buildShareUri(n, s),
    }));
  }

  renderMihomoYAML(): { yamlText: string; activeCount: number } {
    const lines: string[] = [
      '# Generated by No-Ship Desktop Client for Clash Verge Rev (Mihomo Core)',
      '# Nodes connect directly to the cloud host public IP (no local forwarding)',
      'mixed-port: 7897',
      'allow-lan: false',
      'mode: rule',
      'log-level: silent',
      'ipv6: true',
      'unified-delay: true',
      'tcp-concurrent: true',
      'find-process-mode: strict',
      'external-controller: 127.0.0.1:9097',
      '',
      'dns:',
      '  enable: true',
      '  ipv6: true',
      '  enhanced-mode: fake-ip',
      '  fake-ip-range: 198.18.0.1/16',
      '  nameserver:',
      '    - https://223.5.5.5/dns-query',
      '    - https://1.12.12.12/dns-query',
      '',
      'proxies:',
    ];

    const proxyNames: string[] = [];
    let activeCount = 0;

    for (const { n, s } of this.runningNodesWithSecrets()) {
      activeCount++;
      const proxyName = `🛸 ${n.name} [${n.mode.toUpperCase()}/${n.region}]`;
      proxyNames.push(proxyName);

      const host = n.public_ip;
      const port = n.remote_port;

      switch (n.protocol) {
        case 'hysteria2':
          lines.push(
            `  - name: ${JSON.stringify(proxyName)}`,
            '    type: hysteria2',
            `    server: ${host}`,
            `    port: ${port}`,
            `    password: ${JSON.stringify(s.hy2_password || '')}`,
            `    sni: ${s.sni || 'bing.com'}`,
            '    skip-cert-verify: false',
            `    fingerprint: ${JSON.stringify(s.cert_sha256 || '')}`,
            '    up: "100 Mbps"',
            '    down: "200 Mbps"'
          );
          break;
        case 'tuic-v5':
          lines.push(
            `  - name: ${JSON.stringify(proxyName)}`,
            '    type: tuic',
            `    server: ${host}`,
            `    port: ${port}`,
            `    uuid: ${JSON.stringify(s.uuid)}`,
            `    password: ${JSON.stringify(s.tuic_password || '')}`,
            `    sni: ${s.sni || 'www.apple.com'}`,
            '    skip-cert-verify: false',
            `    fingerprint: ${JSON.stringify(s.cert_sha256 || '')}`,
            '    udp-relay-mode: native',
            '    congestion-controller: bbr',
            '    alpn:',
            '      - h3'
          );
          break;
        case 'ss-2022':
          lines.push(
            `  - name: ${JSON.stringify(proxyName)}`,
            '    type: ss',
            `    server: ${host}`,
            `    port: ${port}`,
            '    cipher: 2022-blake3-aes-256-gcm',
            `    password: ${JSON.stringify(s.ss2022_password || '')}`,
            '    udp: true',
            '    smux:',
            '      enabled: true'
          );
          break;
        case 'vless-reality':
        default:
          lines.push(
            `  - name: ${JSON.stringify(proxyName)}`,
            '    type: vless',
            `    server: ${host}`,
            `    port: ${port}`,
            `    uuid: ${JSON.stringify(s.uuid)}`,
            '    network: tcp',
            '    tls: true',
            '    udp: true',
            '    flow: xtls-rprx-vision',
            `    servername: ${s.sni || 'www.cloudflare.com'}`,
            '    client-fingerprint: chrome',
            '    reality-opts:',
            `      public-key: ${JSON.stringify(s.reality_public_key || '')}`,
            `      short-id: ${JSON.stringify(s.reality_short_id || '')}`
          );
          break;
      }
    }

    if (proxyNames.length === 0) {
      const placeholder = '⏳ 暂无活跃无舰节点 (请先创建竞价实例或纳管节点)';
      lines.push(`  - name: ${JSON.stringify(placeholder)}`, '    type: direct');
      proxyNames.push(placeholder);
    }

    const quotedProxies = proxyNames.map((name) => `      - ${JSON.stringify(name)}`).join('\n');

    lines.push(
      '',
      'proxy-groups:',
      '  - name: "🚀 No-Ship 折叠空间"',
      '    type: select',
      '    proxies:',
      '      - "⚡ 自动测速最优"',
      '      - "⚖️ 多节点带宽聚合"',
      '      - "🛡️ 故障自动转移 (防竞价回收断流)"',
      quotedProxies,
      '  - name: "⚡ 自动测速最优"',
      '    type: url-test',
      '    url: https://www.gstatic.com/generate_204',
      '    interval: 60',
      '    tolerance: 30',
      '    proxies:',
      quotedProxies,
      '  - name: "⚖️ 多节点带宽聚合"',
      '    type: load-balance',
      '    strategy: consistent-hashing',
      '    url: https://www.gstatic.com/generate_204',
      '    interval: 60',
      '    proxies:',
      quotedProxies,
      '  - name: "🛡️ 故障自动转移 (防竞价回收断流)"',
      '    type: fallback',
      '    url: https://www.gstatic.com/generate_204',
      '    interval: 15',
      '    proxies:',
      quotedProxies,
      '',
      'rules:',
      '  - GEOIP,LAN,DIRECT,no-resolve',
      '  - GEOIP,CN,DIRECT',
      '  - MATCH,🚀 No-Ship 折叠空间',
      ''
    );

    return { yamlText: lines.join('\n'), activeCount };
  }
}

function detectLanIPv4(): string {
  if (process.env.NOSHIP_LAN_HOST) return process.env.NOSHIP_LAN_HOST;
  const candidates: string[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/^(utun|tun|tap|docker|veth|br-|vmnet|vboxnet|bridge|llw|awdl)/i.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) candidates.push(a.address);
    }
  }
  const privateFirst = candidates.find((ip) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
  return privateFirst ?? candidates[0] ?? '';
}

/** 生成标准分享链接 (Shadowrocket / Stash / Karing / v2rayN 可直接导入)；Clash Mi / FlClash 等 Mihomo 系客户端只接受 http 订阅地址 */
export function buildShareUri(n: NodeRecord, s: ProtocolSecretPayload): string {
  const host = n.public_ip.includes(':') ? `[${n.public_ip}]` : n.public_ip;
  const tag = `#${encodeURIComponent(n.name)}`;
  const q = (params: Record<string, string>): string =>
    Object.entries(params)
      .filter(([, v]) => v !== '')
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');
  switch (n.protocol) {
    case 'hysteria2':
      return `hysteria2://${encodeURIComponent(s.hy2_password || '')}@${host}:${n.remote_port}?${q({
        sni: s.sni || 'bing.com',
        insecure: '0',
        pinSHA256: s.hy2_cert_sha256 || '',
      })}${tag}`;
    case 'tuic-v5':
      return `tuic://${s.uuid}:${encodeURIComponent(s.tuic_password || '')}@${host}:${n.remote_port}?${q({
        sni: s.sni || 'www.apple.com',
        congestion_control: 'bbr',
        udp_relay_mode: 'native',
        alpn: 'h3',
        fingerprint: s.cert_sha256 || '',
      })}${tag}`;
    case 'ss-2022':
      return `ss://${encodeURIComponent(`2022-blake3-aes-256-gcm:${s.ss2022_password || ''}`)}@${host}:${n.remote_port}${tag}`;
    case 'vless-reality':
    default:
      return `vless://${s.uuid}@${host}:${n.remote_port}?${q({
        encryption: 'none',
        flow: 'xtls-rprx-vision',
        security: 'reality',
        sni: s.sni || 'www.cloudflare.com',
        fp: 'chrome',
        pbk: s.reality_public_key || '',
        sid: s.reality_short_id || '',
        type: 'tcp',
      })}${tag}`;
  }
}
