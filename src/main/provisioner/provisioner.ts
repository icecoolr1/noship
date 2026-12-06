import crypto from 'node:crypto';
import type { EncryptedEnvelope, ProtocolStandard } from '../../shared/models.js';
import { colonFingerprint, ed25519Pkcs8ToOpenSSH, generateSelfSignedCert } from '../crypto/certs.js';
import {
  ChamberEngine,
  generateRealityX25519KeyPair,
  generateSS2022Key,
  generateUUIDv4,
  zeroBuffer,
} from '../crypto/chamber.js';
import type { SshResult, SshRunner, SshTarget } from '../net/remote.js';
import type { ProtocolSecretPayload } from '../vault/vault.js';

export interface NodeArtifacts {
  sshPublicKey: string;
  sshKeyFingerprint: string;
  sealedSshPrivateKey: EncryptedEnvelope;
  sealedProtocolSecret: EncryptedEnvelope;
  remotePort: number;
  /** 首次启动脚本 (cloud-init UserData)：安装 sing-box 并写入协议配置 */
  cloudInitScript: string;
}

/** sing-box 版本：优先取 GitHub 最新发行版，取不到时回退到该固定版本 */
const SING_BOX_FALLBACK_VERSION = '1.11.15';

/**
 * NodeProvisioner：生成节点专属 Ed25519 SSH 密钥与协议密钥，产出真实可执行的 sing-box 部署脚本；
 * 常态节点通过系统 ssh 客户端真实登录完成部署与密钥轮换。
 */
export class NodeProvisioner {
  private readonly engine: ChamberEngine;
  private readonly ssh: SshRunner;

  constructor(engine: ChamberEngine, ssh: SshRunner) {
    this.engine = engine;
    this.ssh = ssh;
  }

  prepareSpotNodeArtifacts(nodeId: string, protocol: ProtocolStandard, ttlSeconds: number): NodeArtifacts {
    const keyMat = this.engine.generateSealedEd25519Key(nodeId);
    const { secret, remotePort, tlsFiles } = generateProtocolSecret(protocol);
    const protoBuf = Buffer.from(JSON.stringify(secret), 'utf8');
    try {
      return {
        sshPublicKey: keyMat.publicKeyAuthorized,
        sshKeyFingerprint: keyMat.publicKeyFingerprint,
        sealedSshPrivateKey: keyMat.sealedPrivateKey,
        sealedProtocolSecret: this.engine.seal(protoBuf, `node-proto:${nodeId}`),
        remotePort,
        cloudInitScript: buildCloudInitScript(keyMat.publicKeyAuthorized, protocol, remotePort, secret, tlsFiles, ttlSeconds),
      };
    } finally {
      zeroBuffer(protoBuf);
    }
  }

  /**
   * 常态节点纳管 (真实 SSH)：
   * 1. 用用户提供的私钥登录：安装 sing-box、写入协议配置、追加 No-Ship 新公钥；
   * 2. 用新私钥重新登录验证成功后，才把 authorized_keys 替换为仅含新公钥并禁用密码登录。
   * 任一步失败都会抛错，节点不会入库。
   */
  async onboardAndRotateStaticNode(
    nodeId: string,
    host: string,
    sshPort: number,
    sshUser: string,
    initialPrivateKey: Buffer,
    protocol: ProtocolStandard
  ): Promise<NodeArtifacts> {
    const keyMat = this.engine.generateSealedEd25519Key(nodeId);
    try {
      const text = initialPrivateKey.toString('utf8');
      if (!text.includes('BEGIN') || !text.includes('PRIVATE KEY')) {
        throw new Error('静态节点纳管不支持密码认证，请提供 PEM / OpenSSH 格式的 SSH 私钥');
      }
      if (!host.trim()) throw new Error('静态节点 IP 不能为空');

      const { secret, remotePort, tlsFiles } = generateProtocolSecret(protocol);
      const userTarget: SshTarget = { host, port: sshPort, user: sshUser, privateKey: initialPrivateKey };
      const step1 = await this.ssh(userTarget, buildStaticInstallScript(keyMat.publicKeyAuthorized, protocol, remotePort, secret, tlsFiles));
      if (step1.code !== 0) {
        throw new Error(`SSH 部署失败 (退出码 ${step1.code}): ${tail(step1.stderr || step1.stdout)}`);
      }

      const newKey = this.withOpenSSHKey(keyMat.sealedPrivateKey, nodeId);
      try {
        const step2 = await this.ssh({ host, port: sshPort, user: sshUser, privateKey: newKey }, buildStaticRotateScript(keyMat.publicKeyAuthorized), {
          timeoutMs: 60000,
        });
        if (step2.code !== 0) {
          throw new Error(`新密钥登录验证失败，未执行轮换 (退出码 ${step2.code}): ${tail(step2.stderr || step2.stdout)}`);
        }
      } finally {
        zeroBuffer(newKey);
      }

      const protoBuf = Buffer.from(JSON.stringify(secret), 'utf8');
      try {
        return {
          sshPublicKey: keyMat.publicKeyAuthorized,
          sshKeyFingerprint: keyMat.publicKeyFingerprint,
          sealedSshPrivateKey: keyMat.sealedPrivateKey,
          sealedProtocolSecret: this.engine.seal(protoBuf, `node-proto:${nodeId}`),
          remotePort,
          cloudInitScript: '',
        };
      } finally {
        zeroBuffer(protoBuf);
      }
    } finally {
      zeroBuffer(initialPrivateKey);
    }
  }

  /** 检查节点上 sing-box 服务是否已运行 (UDP 协议无法用 TCP 探测时使用) */
  async checkServiceActive(target: Omit<SshTarget, 'privateKey'>, sealedKey: EncryptedEnvelope, nodeId: string): Promise<boolean> {
    const key = this.withOpenSSHKey(sealedKey, nodeId);
    try {
      const r = await this.ssh({ ...target, privateKey: key }, 'systemctl is-active --quiet noship-node && echo active', { timeoutMs: 30000 });
      return r.code === 0 && r.stdout.includes('active');
    } catch {
      return false;
    } finally {
      zeroBuffer(key);
    }
  }

  /** 续期：把节点内的超时关机兜底推迟到 seconds 秒之后 (先建新定时器，再停掉旧的，中途失败不会失去兜底) */
  async rescheduleShutdown(target: Omit<SshTarget, 'privateKey'>, sealedKey: EncryptedEnvelope, nodeId: string, seconds: number): Promise<void> {
    const r = await this.runOnNode(target, sealedKey, nodeId, buildRescheduleShutdownScript(seconds), 60000);
    if (r.code !== 0 || !r.stdout.includes(RESCHEDULE_MARKER)) {
      throw new Error(`节点内关机定时器更新失败 (退出码 ${r.code}): ${tail(r.stderr || r.stdout)}`);
    }
  }

  /** 用节点专属密钥 SSH 执行脚本 (私钥只在本次调用期间解密) */
  async runOnNode(
    target: Omit<SshTarget, 'privateKey'>,
    sealedKey: EncryptedEnvelope,
    nodeId: string,
    script: string,
    timeoutMs = 120000
  ): Promise<SshResult> {
    const key = this.withOpenSSHKey(sealedKey, nodeId);
    try {
      return await this.ssh({ ...target, privateKey: key }, script, { timeoutMs });
    } finally {
      zeroBuffer(key);
    }
  }

  /** 把节点的 OpenSSH 私钥交给回调使用，回调返回后立即清零 (回调需同步完成对私钥的使用，例如写入临时文件) */
  withSshKey<T>(sealed: EncryptedEnvelope, nodeId: string, fn: (key: Buffer) => T): T {
    const key = this.withOpenSSHKey(sealed, nodeId);
    try {
      return fn(key);
    } finally {
      zeroBuffer(key);
    }
  }

  private withOpenSSHKey(sealed: EncryptedEnvelope, nodeId: string): Buffer {
    const pem = this.engine.open(sealed, `node-ssh-key:${nodeId}`);
    try {
      return ed25519Pkcs8ToOpenSSH(pem, `noship-${nodeId}`);
    } finally {
      zeroBuffer(pem);
    }
  }
}

const RESCHEDULE_MARKER = 'noship-poweroff-rescheduled';

function buildRescheduleShutdownScript(seconds: number): string {
  const secs = Math.max(60, Math.floor(seconds));
  return [
    'set -e',
    'U="noship-poweroff-$(date +%s)"',
    `systemd-run --unit="$U" --on-active=${secs}s /sbin/poweroff >/dev/null`,
    // 旧定时器 (创建节点时的 run-uNNN 或上一次续期的 noship-poweroff-*) 都是执行 poweroff 的 transient 单元
    'for f in /run/systemd/transient/*.service; do',
    '  [ -e "$f" ] || continue',
    '  grep -q poweroff "$f" || continue',
    '  n=$(basename "$f" .service)',
    '  [ "$n" = "$U" ] && continue',
    '  systemctl stop "$n.timer" "$n.service" 2>/dev/null || true',
    'done',
    `echo ${RESCHEDULE_MARKER}`,
  ].join('\n');
}

function tail(s: string): string {
  return s.trim().split('\n').slice(-3).join(' | ').slice(0, 300) || '无输出';
}

interface TlsFiles {
  certPem: string;
  keyPem: string;
}

function generateProtocolSecret(protocol: ProtocolStandard): {
  secret: ProtocolSecretPayload;
  remotePort: number;
  tlsFiles?: TlsFiles;
} {
  const uuid = generateUUIDv4();
  const remotePort = crypto.randomInt(32000, 57000);
  const secret: ProtocolSecretPayload = { uuid };
  let tlsFiles: TlsFiles | undefined;

  switch (protocol) {
    case 'hysteria2':
    case 'tuic-v5': {
      secret.sni = protocol === 'hysteria2' ? 'bing.com' : 'www.apple.com';
      const cert = generateSelfSignedCert(secret.sni);
      secret.cert_sha256 = cert.sha256Hex;
      tlsFiles = { certPem: cert.certPem, keyPem: cert.keyPem };
      if (protocol === 'hysteria2') {
        secret.hy2_password = generateUUIDv4();
        secret.hy2_cert_sha256 = colonFingerprint(cert.sha256Hex);
      } else {
        secret.tuic_password = generateUUIDv4();
      }
      break;
    }
    case 'ss-2022':
      secret.ss2022_password = generateSS2022Key();
      break;
    case 'vless-reality':
    default: {
      const reality = generateRealityX25519KeyPair();
      secret.reality_private_key = reality.privateKeyB64Url;
      secret.reality_public_key = reality.publicKeyB64Url;
      secret.reality_short_id = reality.shortIdHex;
      secret.sni = 'www.microsoft.com';
      break;
    }
  }
  return { secret, remotePort, tlsFiles };
}

/** 安装 sing-box、写入配置与 TLS 证书并以 systemd 服务启动 ($SUDO 由调用脚本定义) */
function installSingBoxSnippet(protocol: ProtocolStandard, port: number, secret: ProtocolSecretPayload, tls?: TlsFiles): string[] {
  const config = buildSingBoxConfig(protocol, port, secret, Boolean(tls));
  const lines = [
    'ARCH=$(uname -m); case "$ARCH" in x86_64|amd64) SB_ARCH=amd64;; aarch64|arm64) SB_ARCH=arm64;; *) echo "unsupported arch $ARCH" >&2; exit 1;; esac',
    'if ! command -v sing-box >/dev/null 2>&1; then',
    `  SB_VER=$(curl -fsSL -m 15 https://api.github.com/repos/SagerNet/sing-box/releases/latest 2>/dev/null | grep -o '"tag_name": *"v[0-9.]*"' | grep -o '[0-9][0-9.]*' | head -n1 || true)`,
    `  SB_VER=\${SB_VER:-${SING_BOX_FALLBACK_VERSION}}`,
    '  for i in 1 2 3; do curl -fsSL -m 120 -o /tmp/sb.tgz "https://github.com/SagerNet/sing-box/releases/download/v${SB_VER}/sing-box-${SB_VER}-linux-${SB_ARCH}.tar.gz" && break; sleep 5; done',
    '  tar -xzf /tmp/sb.tgz -C /tmp',
    '  $SUDO install -m 0755 /tmp/sing-box-${SB_VER}-linux-${SB_ARCH}/sing-box /usr/local/bin/sing-box',
    '  rm -rf /tmp/sb.tgz /tmp/sing-box-*',
    'fi',
    '$SUDO mkdir -p /etc/noship-node',
  ];
  if (tls) {
    lines.push(
      `printf '%s' '${tls.certPem}' | $SUDO tee /etc/noship-node/cert.pem >/dev/null`,
      `printf '%s' '${tls.keyPem}' | $SUDO tee /etc/noship-node/key.pem >/dev/null`
    );
  }
  lines.push(
    `printf '%s' '${config}' | $SUDO tee /etc/noship-node/config.json >/dev/null`,
    '$SUDO chmod 600 /etc/noship-node/*',
    '/usr/local/bin/sing-box check -c /etc/noship-node/config.json || $SUDO /usr/local/bin/sing-box check -c /etc/noship-node/config.json',
    `printf '%s\\n' '[Unit]' 'Description=No-Ship node' 'After=network-online.target' '' '[Service]' 'ExecStart=/usr/local/bin/sing-box run -c /etc/noship-node/config.json' 'Restart=always' 'RestartSec=3' 'LimitNOFILE=1048576' '' '[Install]' 'WantedBy=multi-user.target' | $SUDO tee /etc/systemd/system/noship-node.service >/dev/null`,
    '$SUDO systemctl daemon-reload',
    '$SUDO systemctl enable --now noship-node',
    '$SUDO systemctl restart noship-node',
    '$SUDO sysctl -w net.core.default_qdisc=fq >/dev/null 2>&1 || true',
    '$SUDO sysctl -w net.ipv4.tcp_congestion_control=bbr >/dev/null 2>&1 || true',
    // 系统镜像自带防火墙时放行协议端口 (云安全组另行放行)
    `if command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -q active; then $SUDO ufw allow ${port}/tcp; $SUDO ufw allow ${port}/udp; fi`,
    `if command -v firewall-cmd >/dev/null 2>&1 && $SUDO firewall-cmd --state >/dev/null 2>&1; then $SUDO firewall-cmd --add-port=${port}/tcp --add-port=${port}/udp; fi`
  );
  return lines;
}

function buildCloudInitScript(
  authorizedKey: string,
  protocol: ProtocolStandard,
  port: number,
  secret: ProtocolSecretPayload,
  tls: TlsFiles | undefined,
  ttlSeconds: number
): string {
  const lines = [
    '#!/bin/bash',
    'set -euo pipefail',
    'SUDO=""',
    'exec >/var/log/noship-init.log 2>&1',
    'mkdir -p /root/.ssh && chmod 700 /root/.ssh',
    `printf '%s\\n' '${authorizedKey}' > /root/.ssh/authorized_keys`,
    'chmod 600 /root/.ssh/authorized_keys',
    "sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication no/; s/^#\\?KbdInteractiveAuthentication.*/KbdInteractiveAuthentication no/; s/^#\\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config",
    'systemctl reload sshd 2>/dev/null || systemctl reload ssh 2>/dev/null || true',
    ...installSingBoxSnippet(protocol, port, secret, tls),
  ];
  if (ttlSeconds > 0) {
    // 云端定时释放与桌面端看门狗之外的最后兜底：超时 10 分钟仍未被销毁则关机停止计算计费
    lines.push(`systemd-run --on-active=${ttlSeconds + 600}s /sbin/poweroff || true`);
  }
  lines.push('touch /run/noship-ready');
  return lines.join('\n');
}

function buildStaticInstallScript(
  newAuthorizedKey: string,
  protocol: ProtocolStandard,
  port: number,
  secret: ProtocolSecretPayload,
  tls?: TlsFiles
): string {
  return [
    'set -euo pipefail',
    'SUDO=""; if [ "$(id -u)" -ne 0 ]; then SUDO="sudo -n"; fi',
    'command -v curl >/dev/null 2>&1 || { $SUDO apt-get update -y && $SUDO apt-get install -y curl; } || $SUDO yum install -y curl',
    ...installSingBoxSnippet(protocol, port, secret, tls),
    'mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys',
    `grep -qxF '${newAuthorizedKey}' ~/.ssh/authorized_keys || printf '%s\\n' '${newAuthorizedKey}' >> ~/.ssh/authorized_keys`,
    'chmod 600 ~/.ssh/authorized_keys',
    'echo noship-installed',
  ].join('\n');
}

function buildStaticRotateScript(newAuthorizedKey: string): string {
  return [
    'set -euo pipefail',
    'SUDO=""; if [ "$(id -u)" -ne 0 ]; then SUDO="sudo -n"; fi',
    `printf '%s\\n' '${newAuthorizedKey}' > ~/.ssh/authorized_keys.noship.new`,
    'chmod 600 ~/.ssh/authorized_keys.noship.new && mv ~/.ssh/authorized_keys.noship.new ~/.ssh/authorized_keys',
    "$SUDO sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication no/; s/^#\\?KbdInteractiveAuthentication.*/KbdInteractiveAuthentication no/' /etc/ssh/sshd_config",
    '$SUDO systemctl reload sshd 2>/dev/null || $SUDO systemctl reload ssh 2>/dev/null || true',
    'echo noship-rotated',
  ].join('\n');
}

function buildSingBoxConfig(protocol: ProtocolStandard, port: number, s: ProtocolSecretPayload, hasTls: boolean): string {
  const tlsFiles = hasTls
    ? { certificate_path: '/etc/noship-node/cert.pem', key_path: '/etc/noship-node/key.pem' }
    : {};
  let inbound: Record<string, unknown>;
  switch (protocol) {
    case 'hysteria2':
      inbound = {
        type: 'hysteria2',
        tag: 'in',
        listen: '::',
        listen_port: port,
        users: [{ password: s.hy2_password }],
        tls: { enabled: true, server_name: s.sni, alpn: ['h3'], ...tlsFiles },
      };
      break;
    case 'tuic-v5':
      inbound = {
        type: 'tuic',
        tag: 'in',
        listen: '::',
        listen_port: port,
        congestion_control: 'bbr',
        users: [{ uuid: s.uuid, password: s.tuic_password }],
        tls: { enabled: true, server_name: s.sni, alpn: ['h3'], ...tlsFiles },
      };
      break;
    case 'ss-2022':
      inbound = {
        type: 'shadowsocks',
        tag: 'in',
        listen: '::',
        listen_port: port,
        method: '2022-blake3-aes-256-gcm',
        password: s.ss2022_password,
        multiplex: { enabled: true },
      };
      break;
    case 'vless-reality':
    default:
      inbound = {
        type: 'vless',
        tag: 'in',
        listen: '::',
        listen_port: port,
        users: [{ uuid: s.uuid, flow: 'xtls-rprx-vision' }],
        tls: {
          enabled: true,
          server_name: s.sni,
          reality: {
            enabled: true,
            handshake: { server: s.sni, server_port: 443 },
            private_key: s.reality_private_key,
            short_id: [s.reality_short_id],
          },
        },
      };
      break;
  }
  return JSON.stringify({ log: { level: 'warn', timestamp: true }, inbounds: [inbound], outbounds: [{ type: 'direct', tag: 'direct' }] });
}
