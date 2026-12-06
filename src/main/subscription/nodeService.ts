/**
 * 节点侧订阅服务 (python3 标准库，Debian 12 / Ubuntu 云镜像自带)：
 * - :80 只响应 /.well-known/acme-challenge/<token>，供 Let's Encrypt http-01 验证；
 * - :<订阅端口> HTTPS 只响应 /<令牌>/clash.yaml，其它路径一律 404；
 * - 不写任何访问日志 (stdout / stderr 均丢弃)。
 * 文件布局：/etc/noship-node/sub.py、/etc/noship-node/sub/{token,clash.yaml,cert.pem,key.pem,acme/}
 */

const SUB_DIR = '/etc/noship-node/sub';

const SUB_SERVER_PY = `import hmac, http.server, os, re, socketserver, ssl, sys, threading

ROOT = '${SUB_DIR}'
PORT = int(sys.argv[1])
CHALLENGE = re.compile(r'^/\\.well-known/acme-challenge/([A-Za-z0-9_-]{16,128})$')


def read(path):
    try:
        with open(path, 'rb') as f:
            return f.read()
    except OSError:
        return None


class Base(http.server.BaseHTTPRequestHandler):
    server_version = 'nginx'
    sys_version = ''
    timeout = 20

    def log_message(self, *args):
        pass

    def reply(self, code, body=b'', ctype='text/plain', extra=None):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)


class Challenge(Base):
    def do_GET(self):
        m = CHALLENGE.match(self.path.split('?')[0])
        body = read(os.path.join(ROOT, 'acme', m.group(1))) if m else None
        if body is None:
            return self.reply(404)
        self.reply(200, body)

    do_HEAD = do_GET


class Sub(Base):
    def setup(self):
        self.request.settimeout(self.timeout)
        self.request.do_handshake()
        super().setup()

    def do_GET(self):
        token = (read(os.path.join(ROOT, 'token')) or b'').strip()
        path = self.path.split('?')[0].encode()
        ok = len(token) >= 32 and hmac.compare_digest(path, b'/' + token + b'/clash.yaml')
        body = read(os.path.join(ROOT, 'clash.yaml')) if ok else None
        if body is None:
            return self.reply(404)
        self.reply(200, body, 'text/yaml; charset=utf-8', {
            'Content-Disposition': "attachment; filename*=UTF-8''No-Ship.yaml",
            'Profile-Update-Interval': '6',
        })

    do_HEAD = do_GET


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        pass


cert, key = os.path.join(ROOT, 'cert.pem'), os.path.join(ROOT, 'key.pem')
if os.path.exists(cert) and os.path.exists(key):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(cert, key)
    https = Server(('0.0.0.0', PORT), Sub)
    https.socket = ctx.wrap_socket(https.socket, server_side=True, do_handshake_on_connect=False)
    threading.Thread(target=https.serve_forever, daemon=True).start()

Server(('0.0.0.0', 80), Challenge).serve_forever()
`;

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');

const PREAMBLE = ['set -euo pipefail', 'SUDO=""; if [ "$(id -u)" -ne 0 ]; then SUDO="sudo -n"; fi'];

/** 写文件：内容 base64 传输 (避免任何引号转义问题)，先写临时文件再原子替换，权限 600 */
function writeFile(path: string, content: string): string[] {
  return [
    `printf '%s' '${b64(content)}' | base64 -d | $SUDO tee '${path}.tmp' >/dev/null`,
    `$SUDO chmod 600 '${path}.tmp'`,
    `$SUDO mv -f '${path}.tmp' '${path}'`,
  ];
}

function waitListening(port: number): string {
  return `for i in $(seq 1 20); do if ss -ltnH 2>/dev/null | grep -qE ':${port}\\s'; then break; fi; sleep 0.5; done`;
}

/** 安装 / 更新订阅服务并写入令牌 (幂等) */
export function buildSubInstallScript(port: number, token: string): string {
  const unit = [
    '[Unit]',
    'Description=No-Ship subscription',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=/usr/bin/python3 -I /etc/noship-node/sub.py ${port}`,
    'Restart=always',
    'RestartSec=3',
    'NoNewPrivileges=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'PrivateTmp=yes',
    'StandardOutput=null',
    'StandardError=null',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
  return [
    ...PREAMBLE,
    'command -v python3 >/dev/null 2>&1 || { $SUDO apt-get update -y && $SUDO apt-get install -y python3; } || $SUDO yum install -y python3',
    `$SUDO mkdir -p ${SUB_DIR}/acme`,
    `$SUDO chmod 700 ${SUB_DIR}`,
    ...writeFile('/etc/noship-node/sub.py', SUB_SERVER_PY),
    ...writeFile(`${SUB_DIR}/token`, token),
    `printf '%s' '${b64(unit)}' | base64 -d | $SUDO tee /etc/systemd/system/noship-sub.service >/dev/null`,
    '$SUDO systemctl daemon-reload',
    '$SUDO systemctl enable noship-sub >/dev/null 2>&1',
    '$SUDO systemctl restart noship-sub',
    `if command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -q active; then $SUDO ufw allow 80/tcp; $SUDO ufw allow ${port}/tcp; fi`,
    `if command -v firewall-cmd >/dev/null 2>&1 && $SUDO firewall-cmd --state >/dev/null 2>&1; then $SUDO firewall-cmd --add-port=80/tcp --add-port=${port}/tcp; fi`,
    waitListening(80),
    'systemctl is-active --quiet noship-sub && echo noship-sub-ready',
  ].join('\n');
}

/** 推送订阅内容 (服务每次请求都重新读取，无需重启) */
export function buildSubYamlScript(yamlText: string): string {
  return [...PREAMBLE, ...writeFile(`${SUB_DIR}/clash.yaml`, yamlText), 'echo noship-sub-yaml'].join('\n');
}

export function buildChallengePresentScript(token: string, keyAuthorization: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('ACME token 格式非法');
  return [...PREAMBLE, `$SUDO mkdir -p ${SUB_DIR}/acme`, ...writeFile(`${SUB_DIR}/acme/${token}`, keyAuthorization), 'echo noship-acme-present'].join('\n');
}

export function buildChallengeCleanupScript(token: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('ACME token 格式非法');
  return [...PREAMBLE, `$SUDO rm -f '${SUB_DIR}/acme/${token}'`, 'echo noship-acme-cleanup'].join('\n');
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * 在节点上用 curl 代发一个 HTTP 请求 (本机网络无法直连 ACME 服务时使用)。
 * 只转发已在本机签好名的 JWS 请求体，账户私钥不离开本机；响应 (含响应头) 以 base64 输出。
 */
export function buildCurlRelayScript(url: string, method: string, headers: Record<string, string>, body?: string): string {
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[\x21-\x7e]*$/.test(url)) throw new Error('代发地址不合法');
  if (!/^(GET|HEAD|POST)$/.test(method)) throw new Error('代发方法不合法');
  const args = ['curl', '-sS', '-m', '30', '-i', '-H', shellQuote('Expect:')];
  for (const [k, v] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]+$/.test(k) || /[\r\n]/.test(v)) throw new Error('代发请求头不合法');
    args.push('-H', shellQuote(`${k}: ${v}`));
  }
  if (method === 'HEAD') args.push('-I');
  else args.push('-X', method);
  const lines = ['set -o pipefail'];
  if (body !== undefined) {
    args.push('--data-binary', '@-', shellQuote(url));
    lines.push(`printf '%s' '${b64(body)}' | base64 -d | ${args.join(' ')} | base64 | tr -d '\\n'`);
  } else {
    args.push(shellQuote(url));
    lines.push(`${args.join(' ')} </dev/null | base64 | tr -d '\\n'`);
  }
  return lines.join('\n');
}

/** 解析 curl -i 输出 (跳过 1xx 中间响应) */
export function parseCurlResponse(raw: Buffer, method: string): Response {
  let rest = raw;
  for (;;) {
    const sep = rest.indexOf('\r\n\r\n');
    const head = (sep < 0 ? rest : rest.subarray(0, sep)).toString('latin1');
    const body = sep < 0 ? Buffer.alloc(0) : rest.subarray(sep + 4);
    const lines = head.split('\r\n');
    const m = /^HTTP\/[\d.]+ (\d{3})/.exec(lines[0] || '');
    if (!m) throw new Error('节点代发的响应无法解析');
    const status = Number(m[1]);
    if (status >= 100 && status < 200 && /^HTTP\//.test(body.toString('latin1', 0, 5))) {
      rest = body;
      continue;
    }
    const headers = new Headers();
    for (const l of lines.slice(1)) {
      const i = l.indexOf(':');
      if (i > 0) headers.append(l.slice(0, i).trim(), l.slice(i + 1).trim());
    }
    const noBody = method === 'HEAD' || status === 204 || status === 304;
    return new Response(noBody ? null : new Uint8Array(body), { status, headers });
  }
}

/** 安装证书并重启服务 (重启后 HTTPS 端口才会加载新证书) */
export function buildCertInstallScript(port: number, certPem: string, keyPem: string): string {
  return [
    ...PREAMBLE,
    ...writeFile(`${SUB_DIR}/key.pem`, keyPem),
    ...writeFile(`${SUB_DIR}/cert.pem`, certPem),
    '$SUDO systemctl restart noship-sub',
    waitListening(port),
    `ss -ltnH 2>/dev/null | grep -qE ':${port}\\s' && echo noship-sub-https`,
  ].join('\n');
}
