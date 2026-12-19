import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ChamberEngine,
  shredEnvelope,
  zeroBuffer,
} from '../main/crypto/chamber.js';
import { CloudOrchestrator, type CloudCreds } from '../main/cloud/orchestrator.js';
import { buildAliyunRPCQuery, percentEncode } from '../main/cloud/signing.js';
import type { SshRunner } from '../main/net/remote.js';
import { NavigatorDesktopController } from '../main/server.js';
import { ChamberVault } from '../main/vault/vault.js';
import type {
  BillingDashboardSummary,
  ClashBundle,
  CredentialView,
  DaemonStatus,
  InstanceTypeList,
  MetricsSnapshot,
  NodePublicView,
  OneTimeMobileToken,
  RegionListResult,
} from '../shared/models.js';
import { ipToBytes } from '../main/acme/client.js';
import { FAKE_ACME_DIRECTORY, makeFakeAcme } from './fakeAcme.js';
import { makeFakeCloud } from './fakeCloud.js';
import { TerminalEmulator, keyToSequence } from '../renderer/terminal.js';
import { buildTerminalSshArgs, type TerminalProcess, type TerminalSpawner } from '../main/terminal/sessions.js';
import { parseSshMetrics } from '../main/metrics/collector.js';
import { LANG_PREFS, getLang, localeOf, parsePref, resolveLang, setLang, t as tr, tables } from '../renderer/i18n.js';
import { isStandaloneExecutable, resolveAppPaths } from '../main/paths.js';
import { THEMES, THEME_LABEL_KEYS, THEME_TONES, parseTheme, resolveSkin } from '../renderer/themes.js';
import { renderIco } from '../../scripts/icon.mjs';

const STATIC_IP = '203.0.113.50';

/** 假 SSH：记录脚本并按脚本内容返回成功输出 */
function makeFakeSsh(opts: { fail?: boolean; failReschedule?: boolean } = {}) {
  const scripts: Array<{ host: string; user: string; script: string; keyHead: string }> = [];
  const runner: SshRunner = async (target, script) => {
    scripts.push({ host: target.host, user: target.user, script, keyHead: target.privateKey.toString('utf8').split('\n')[0] });
    if (opts.fail) return { code: 255, stdout: '', stderr: 'ssh: connect to host port 22: Connection refused' };
    if (script.includes('/proc/stat')) {
      return {
        code: 0,
        stdout: ['cpu  100 0 100 800 0 0 0 0', 'cpu  150 0 150 900 0 0 0 0', 'MemTotal:        2000000 kB', 'MemAvailable:    500000 kB', 'DF', '/dev/vda1 41152812 12345678 28000000 30% /', ''].join('\n'),
        stderr: '',
      };
    }
    if (script.includes('systemctl is-active')) return { code: 0, stdout: 'active\n', stderr: '' };
    if (script.includes('authorized_keys.noship.new')) return { code: 0, stdout: 'noship-rotated\n', stderr: '' };
    if (script.includes('noship-poweroff-rescheduled')) return { code: opts.failReschedule ? 1 : 0, stdout: opts.failReschedule ? '' : 'noship-poweroff-rescheduled\n', stderr: opts.failReschedule ? 'systemd-run: failed' : '' };
    return { code: 0, stdout: 'noship-installed\n', stderr: '' };
  };
  return { runner, scripts };
}

/** 假 TCP 探测：模拟云主机 IP 与静态主机可达 */
const fakeProbe = async (host: string): Promise<number | null> =>
  host.startsWith('198.51.100.') || host === STATIC_IP ? 12 : null;

async function startController(
  opts: {
    fetch?: ReturnType<typeof makeFakeCloud>['fetch'];
    ssh?: SshRunner;
    acmeFetch?: ReturnType<typeof makeFakeAcme>['fetch'];
    terminalSpawner?: TerminalSpawner;
  } = {}
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noship-test-'));
  const engine = new ChamberEngine(tmpDir);
  const vault = new ChamberVault(tmpDir, engine);
  const controller = new NavigatorDesktopController(engine, vault, '127.0.0.1:0', path.resolve(process.cwd(), 'dist/renderer'), {
    cloud: new CloudOrchestrator({ fetchImpl: opts.fetch }),
    ssh: opts.ssh ?? makeFakeSsh().runner,
    probe: fakeProbe,
    startWatchdog: false,
    acmeFetch: opts.acmeFetch,
    acmeDirectory: opts.acmeFetch ? FAKE_ACME_DIRECTORY : undefined,
    terminalSpawner: opts.terminalSpawner,
  });
  const server = http.createServer(controller.createRequestHandler());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
  const call = async <T>(endpoint: string, init?: RequestInit): Promise<{ status: number; data: T }> => {
    const resp = await fetch(`${base}${endpoint}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    });
    const text = await resp.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // raw YAML
    }
    return { status: resp.status, data: parsed as T };
  };
  const raw = (endpoint: string): Promise<Response> => fetch(`${base}${endpoint}`);
  const close = (): void => {
    server.close();
    controller.close();
  };
  return { tmpDir, engine, vault, controller, call, raw, close };
}

test('No-Chamber envelope encryption, memory zeroing, and 3-pass crypto-shredding', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noship-chamber-test-'));
  const engine = new ChamberEngine(tmpDir);

  assert.ok(engine.getFingerprintId().startsWith('IXIAN-'));

  const rawSecretIp = Buffer.from('47.242.168.199', 'utf8');
  const env = engine.seal(rawSecretIp, 'node-ip:test-node-1');

  assert.ok(!Buffer.from(env.ct, 'base64').includes(rawSecretIp));

  assert.throws(() => {
    engine.open(env, 'node-ip:wrong-aad');
  });

  const opened = engine.open(env, 'node-ip:test-node-1');
  assert.equal(opened.toString('utf8'), '47.242.168.199');
  zeroBuffer(opened);
  assert.ok(opened.every((b) => b === 0));

  const keyMat = engine.generateSealedEd25519Key('node-001');
  assert.ok(keyMat.publicKeyAuthorized.startsWith('ssh-ed25519 '));
  assert.ok(keyMat.publicKeyFingerprint.startsWith('SHA256:'));

  shredEnvelope(keyMat.sealedPrivateKey);
  assert.equal(keyMat.sealedPrivateKey.shredded, true);
  assert.throws(() => {
    engine.open(keyMat.sealedPrivateKey, 'node-ssh-key:node-001');
  });

  engine.close();
});

test('凭证录入：真实 API 校验 + 余额 (鉴权失败不入库 / 子账号无账单权限余额为 null)', async () => {
  const cloud = makeFakeCloud({ badAks: ['LTAI5tBadKey0001', 'AKIDBadKey0002'], noBillingAks: ['LTAI5tSubAcct0003', 'AKLTVolcSub0004'] });
  const t = await startController({ fetch: cloud.fetch });
  try {
    const add = (provider: string, ak: string, sk: string) =>
      t.call<CredentialView & { error?: string }>('/credentials', {
        method: 'POST',
        body: JSON.stringify({ provider, alias: `${provider}-${ak.slice(-4)}`, access_key: ak, secret_key: sk }),
      });

    const ali = await add('aliyun', 'LTAI5tGoodKey0009', 'AliyunGoodSecret0009');
    assert.equal(ali.status, 201);
    assert.equal(ali.data.account_balance, 1234.56);
    assert.equal(ali.data.verified, true);
    assert.ok(!JSON.stringify(ali.data).includes('LTAI5tGoodKey0009'));
    assert.ok(!JSON.stringify(ali.data).includes('AliyunGoodSecret0009'));

    const tx = await add('tencent', 'AKIDGoodKey0010', 'TencentGoodSecret0010');
    assert.equal(tx.data.account_balance, 500.12, '腾讯云余额单位为分');

    const volc = await add('volcengine', 'AKLTGoodKey0011', 'VolcGoodSecret0011');
    assert.equal(volc.data.account_balance, 88.8);

    // 鉴权失败：400 且不入库
    const bad = await add('aliyun', 'LTAI5tBadKey0001', 'AliyunBadSecret0001');
    assert.equal(bad.status, 400);
    assert.match(bad.data.error ?? '', /AK\/SK 校验失败/);
    assert.ok(!(bad.data.error ?? '').includes('AliyunBadSecret0001'));
    const badTx = await add('tencent', 'AKIDBadKey0002', 'TencentBadSecret0002');
    assert.equal(badTx.status, 400);

    // 子账号无账单权限：DescribeRegions 确认有效，余额为 null 并附原因
    const sub = await add('aliyun', 'LTAI5tSubAcct0003', 'AliyunSubSecret0003');
    assert.equal(sub.status, 201);
    assert.equal(sub.data.account_balance, null);
    assert.match(sub.data.balance_error ?? '', /NotAuthorized/);
    const volcSub = await add('volcengine', 'AKLTVolcSub0004', 'VolcSubSecret0004');
    assert.equal(volcSub.data.account_balance, null);

    const list = await t.call<{ credentials: CredentialView[] }>('/credentials');
    assert.equal(list.data.credentials.length, 5);

    // 重新查询余额
    const refreshed = await t.call<CredentialView>(`/credentials/${ali.data.id}/balance`, { method: 'POST' });
    assert.equal(refreshed.data.account_balance, 1234.56);
    assert.ok(refreshed.data.balance_updated_at);
  } finally {
    t.close();
  }
});

test('阿里云竞价节点全流程：实时机型价格 → 真实下单 → IP/部署就绪 → 回收预警 → 回收自动补齐 → 销毁', async () => {
  const cloud = makeFakeCloud();
  const ssh = makeFakeSsh();
  const prevLanHost = process.env.NOSHIP_LAN_HOST;
  process.env.NOSHIP_LAN_HOST = '127.0.0.1';
  const t = await startController({ fetch: cloud.fetch, ssh: ssh.runner });
  try {
    const status = await t.call<DaemonStatus>('/status');
    assert.equal(status.data.chamber_status, 'SEALED_ZERO_PLAINTEXT');

    // 未录入凭证时机型列表为空并提示，不返回任何估算价格
    const noCred = await t.call<InstanceTypeList>('/cloud/instance-types?provider=aliyun&region=cn-hongkong');
    assert.equal(noCred.status, 200);
    assert.equal(noCred.data.types.length, 0);
    assert.match(noCred.data.error ?? '', /请先录入/);

    const cred = await t.call<CredentialView>('/credentials', {
      method: 'POST',
      body: JSON.stringify({ provider: 'aliyun', default_region: 'cn-hongkong', access_key: 'LTAI5tE2eKey0001', secret_key: 'AliyunE2eSecret0001' }),
    });
    assert.equal(cred.status, 201);

    // 实时机型：只含有库存的机型，价格取最新时间戳中最便宜的可用区；GPU 规格被排除
    const types = await t.call<InstanceTypeList>(`/cloud/instance-types?credential_id=${cred.data.id}&region=cn-hongkong`);
    assert.equal(types.status, 200);
    assert.deepEqual(types.data.types.map((q) => q.instance_type), ['ecs.e-c1m1.large', 'ecs.u1-c1m2.large']);
    const cheapest = types.data.types[0];
    assert.equal(cheapest.spot_hourly_price_cny, 0.035);
    assert.equal(cheapest.zone, 'cn-hongkong-b');
    assert.equal(cheapest.on_demand_price_cny, 0.33);
    assert.equal(cheapest.discount_percent, 89);
    assert.equal(cheapest.cpu, 2);

    // 指定售罄机型：拒绝下单
    const soldOut = await t.call<{ error: string }>('/nodes/spot', {
      method: 'POST',
      body: JSON.stringify({ credential_id: cred.data.id, region: 'cn-hongkong', instance_type: 'ecs.c7.large', count: 1 }),
    });
    assert.equal(soldOut.status, 400);
    assert.match(soldOut.data.error, /售罄/);

    // 非法机型 ID 不得透传
    for (const bad of ['../etc/passwd', 'ecs c7', 'a', '<script>']) {
      const r = await t.call<{ error: string }>(`/cloud/instance-types?provider=aliyun&custom=${encodeURIComponent(bad)}`);
      assert.equal(r.status, 400);
    }

    // 下单 2 台 (未指定机型 → 取实时最便宜)
    const spot = await t.call<{ created_count: number; nodes: NodePublicView[]; errors: string[] }>('/nodes/spot', {
      method: 'POST',
      body: JSON.stringify({
        credential_id: cred.data.id,
        region: 'cn-hongkong',
        count: 2,
        protocol: 'vless-reality',
        ttl_seconds: 3600,
        max_budget_cny: 10,
        auto_replenish_on_reclaim: true,
        name_prefix: 'NoShip-HK',
      }),
    });
    assert.equal(spot.status, 201);
    assert.equal(spot.data.created_count, 2);
    const [n1, n2] = spot.data.nodes;
    assert.equal(n1.status, 'provisioning');
    assert.equal(n1.public_ip, '');
    assert.equal(n1.latency_ms, null);
    assert.equal(n1.traffic_up_bytes, null);
    assert.equal(n1.spot_hourly_price_cny, 0.035);
    assert.equal(n1.instance_type, 'ecs.e-c1m1.large');
    assert.equal(n1.zone, 'cn-hongkong-b');
    assert.ok(cloud.instances.has(n1.cloud_instance_id));

    const runCalls = cloud.calls.filter((c) => c.action === 'RunInstances');
    assert.equal(runCalls.length, 2);
    const rp = runCalls[0].params;
    assert.equal(rp.SpotStrategy, 'SpotAsPriceGo');
    assert.equal(rp.InstanceChargeType, 'PostPaid');
    assert.equal(rp.InternetChargeType, 'PayByTraffic');
    assert.ok(rp.AutoReleaseTime, '云端定时释放兜底');
    assert.equal(runCalls[0].url.includes('UserData'), false, 'UserData 走 POST 表单');
    const userData = Buffer.from(rp.UserData, 'base64').toString('utf8');
    assert.ok(userData.includes('sing-box'));
    assert.ok(userData.includes('ssh-ed25519 '));
    assert.equal(cloud.actions('aliyun').filter((a) => a === 'CreateVpc').length, 1, '网络资源复用');
    for (const c of cloud.calls) assert.ok(!c.url.includes('AliyunE2eSecret0001'), 'SecretKey 不得出现在请求中');

    // 云端还没分配 IP：同步后仍为 provisioning，订阅中不出现
    await t.controller.billing.tick();
    let nodes = (await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes;
    assert.ok(nodes.every((n) => n.status === 'provisioning'));
    assert.equal((await t.call<ClashBundle>('/clash/bundle')).data.active_node_count, 0);

    // 开机并分配 IP → 端口可达 → running
    cloud.bootAll();
    for (const n of nodes) t.controller.billing.markForSync(n.id);
    await t.controller.billing.tick();
    nodes = (await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes;
    assert.ok(nodes.every((n) => n.status === 'running'), JSON.stringify(nodes.map((n) => [n.status, n.status_detail])));
    assert.ok(nodes.every((n) => /^198\.51\.100\.\d+$/.test(n.public_ip)));
    // 延迟为本机实测
    await t.controller.billing.tick();
    nodes = (await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes;
    assert.ok(nodes.every((n) => n.latency_ms === 12 && n.latency_checked_at));

    // 常态节点：真实 SSH 部署 + 新密钥验证后才轮换
    const staticRes = await t.call<NodePublicView>('/nodes/static', {
      method: 'POST',
      body: JSON.stringify({
        name: 'HK-Static',
        provider: 'tencent',
        ip: STATIC_IP,
        ssh_port: 22,
        ssh_user: 'root',
        ssh_private_key: '-----BEGIN OPENSSH PRIVATE KEY-----\nuserProvidedKeyMaterial\n-----END OPENSSH PRIVATE KEY-----',
        protocol: 'hysteria2',
        monthly_fee_cny: 0,
      }),
    });
    assert.equal(staticRes.status, 201);
    assert.equal(staticRes.data.status, 'running');
    assert.equal(staticRes.data.spot_hourly_price_cny, null, '未填月费不计费');
    assert.equal(ssh.scripts.length, 2);
    assert.equal(ssh.scripts[0].keyHead, '-----BEGIN OPENSSH PRIVATE KEY-----');
    assert.ok(ssh.scripts[0].script.includes('noship-node'));
    assert.ok(ssh.scripts[1].script.includes('authorized_keys.noship.new'), '第二步用新密钥登录后才替换 authorized_keys');

    // 金库落盘为整包加密
    const disk = fs.readFileSync(path.join(t.tmpDir, 'no-chamber.vault.enc'), 'utf8');
    assert.ok(!disk.includes(STATIC_IP));
    assert.ok(!disk.includes('LTAI5tE2eKey0001'));

    // Clash 订阅：只含 running 节点，hy2 带证书指纹 (Mihomo: 无冒号 hex)
    const bundle = (await t.call<ClashBundle>('/clash/bundle')).data;
    assert.equal(bundle.active_node_count, 3);
    assert.ok(bundle.yaml_config_preview.includes(STATIC_IP));
    assert.match(bundle.yaml_config_preview, /fingerprint: "[0-9a-f]{64}"/);
    const hy2 = bundle.share_links.find((l) => l.node_id === staticRes.data.id);
    assert.ok(hy2?.uri.startsWith('hysteria2://'));
    assert.ok(bundle.share_links.find((l) => l.protocol === 'vless-reality')?.uri.includes('security=reality'));
    const subToken = new URL(bundle.subscription_url).searchParams.get('token') ?? '';
    const sub = await t.raw(`/sub/clash?token=${encodeURIComponent(subToken)}`);
    assert.equal(sub.status, 200);
    assert.equal(sub.headers.get('subscription-userinfo'), null, '不再输出伪造的流量信息');

    // 手机一次性订阅
    const tok = await t.call<OneTimeMobileToken>('/clash/mobile-token', { method: 'POST' });
    assert.equal(tok.status, 201);
    const pull1 = await fetch(tok.data.sub_url);
    assert.equal(pull1.status, 200);
    assert.ok((await pull1.text()).includes(STATIC_IP));

    // 回收预告：阿里云 OperationLocks = Recycling
    cloud.instances.get(n1.cloud_instance_id)!.recycling = true;
    t.controller.billing.markForSync(n1.id);
    await t.controller.billing.tick();
    const warned = (await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes.find((n) => n.id === n1.id);
    assert.equal(warned?.reclaim_status, 'reclaim_warning');

    // 实例被回收 (消失) → 自动补齐 1 台并擦除旧密钥
    cloud.instances.delete(n1.cloud_instance_id);
    t.controller.billing.markForSync(n1.id);
    await t.controller.billing.tick();
    nodes = (await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes;
    assert.ok(!nodes.some((n) => n.id === n1.id));
    const replacement = nodes.find((n) => n.mode === 'spot' && n.id !== n2.id);
    assert.ok(replacement, '应补齐替补节点');
    assert.equal(replacement.status, 'provisioning');
    assert.ok(replacement.name.startsWith('NoShip-HK-'));
    assert.equal(cloud.calls.filter((c) => c.action === 'RunInstances').length, 3);

    // 删除仍有节点的凭证：拒绝
    const delCred = await t.call<{ error: string }>(`/credentials/${cred.data.id}`, { method: 'DELETE' });
    assert.equal(delCred.status, 400);

    // 云端释放失败：节点保留；force 才从本地移除并记录失败
    cloud.failTerminate.add(n2.cloud_instance_id);
    const failDel = await t.call<{ error: string }>(`/nodes/${n2.id}/scuttle`, { method: 'POST' });
    assert.equal(failDel.status, 400);
    assert.match(failDel.data.error, /IncorrectInstanceStatus/);
    assert.ok((await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes.some((n) => n.id === n2.id));
    const forced = await t.call<{ cloud_cascaded: boolean; cloud_error?: string }>(`/nodes/${n2.id}/scuttle?force=1`, { method: 'POST' });
    assert.equal(forced.status, 200);
    assert.equal(forced.data.cloud_cascaded, false);
    assert.ok(forced.data.cloud_error);

    // 全局销毁
    const all = await t.call<{ scuttled_count: number; failed: unknown[] }>('/tray/action', {
      method: 'POST',
      body: JSON.stringify({ action: 'scuttle-all' }),
    });
    assert.equal(all.status, 200);
    assert.equal(all.data.scuttled_count, 2);
    assert.equal(all.data.failed.length, 0);
    assert.ok(!cloud.instances.has(replacement.cloud_instance_id), '替补实例已在云端释放');

    const bill = (await t.call<BillingDashboardSummary>('/billing/summary')).data;
    assert.equal(bill.total_active_nodes, 0);
    assert.equal(bill.reclaimed_auto_healed_count, 1);
    assert.equal(bill.recent_scuttle_audits.length, 4);
    assert.ok(bill.recent_scuttle_audits.every((a) => a.key_shredded));
    assert.equal(bill.recent_scuttle_audits.filter((a) => !a.cloud_cascaded).length, 1);
    assert.equal(bill.scuttle_audit_total, 4);

    // 审计分页 + 搜索
    type AuditPage = { total: number; items: Array<{ node_name: string; reason: string }> };
    const page1 = (await t.call<AuditPage>('/billing/audits?limit=3&offset=0')).data;
    assert.equal(page1.total, 4);
    assert.equal(page1.items.length, 3);
    const page2 = (await t.call<AuditPage>('/billing/audits?limit=3&offset=3')).data;
    assert.equal(page2.total, 4);
    assert.equal(page2.items.length, 1);
    assert.equal([...page1.items, ...page2.items].length, 4, '分页合并后不丢不重');
    const probe = bill.recent_scuttle_audits[0];
    const byName = (await t.call<AuditPage>(`/billing/audits?q=${encodeURIComponent(probe.node_name.toUpperCase())}`)).data;
    assert.ok(byName.total >= 1 && byName.total < 4 + 1 && byName.items.some((a) => a.node_name === probe.node_name), '不区分大小写，命中目标节点');
    assert.equal((await t.call<AuditPage>('/billing/audits?q=__no_such_record__')).data.total, 0);
    const clamped = (await t.call<AuditPage>('/billing/audits?limit=-5&offset=-9')).data;
    assert.equal(clamped.items.length, 4, '非法 limit / offset 回落到默认值');
    assert.equal(bill.providers.find((p) => p.provider === 'aliyun')?.account_balance, 1234.56);
    assert.equal(bill.providers.find((p) => p.provider === 'volcengine')?.account_balance, null);

    // 节点清空后可删除凭证
    assert.equal((await t.call(`/credentials/${cred.data.id}`, { method: 'DELETE' })).status, 200);
  } finally {
    t.close();
    if (prevLanHost === undefined) delete process.env.NOSHIP_LAN_HOST;
    else process.env.NOSHIP_LAN_HOST = prevLanHost;
  }
});

test('常态节点：SSH 失败时报错且不入库', async () => {
  const t = await startController({ ssh: makeFakeSsh({ fail: true }).runner });
  try {
    const r = await t.call<{ error: string }>('/nodes/static', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Bad',
        ip: STATIC_IP,
        ssh_private_key: '-----BEGIN OPENSSH PRIVATE KEY-----\nx\n-----END OPENSSH PRIVATE KEY-----',
        protocol: 'vless-reality',
      }),
    });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /SSH 部署失败/);
    assert.equal((await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes.length, 0);
  } finally {
    t.close();
  }
});

test('竞价节点续期：节点内关机定时器 + 云端定时释放 (阿里云 / 腾讯云) + 本地到期时间，失败不改到期时间', async () => {
  const cloud = makeFakeCloud();
  const ssh = makeFakeSsh();
  const t = await startController({ fetch: cloud.fetch, ssh: ssh.runner });
  try {
    const launch = async (provider: string, ak: string, sk: string, region: string) => {
      const cred = await t.call<CredentialView>('/credentials', {
        method: 'POST',
        body: JSON.stringify({ provider, default_region: region, access_key: ak, secret_key: sk }),
      });
      const r = await t.call<{ nodes: NodePublicView[] }>('/nodes/spot', {
        method: 'POST',
        body: JSON.stringify({ credential_id: cred.data.id, region, count: 1, protocol: 'vless-reality', ttl_seconds: 3600, name_prefix: provider }),
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return r.data.nodes[0];
    };
    const ali = await launch('aliyun', 'LTAI5tExtendKey01', 'AliyunExtendSecret01', 'cn-hongkong');
    const tx = await launch('tencent', 'AKIDExtendKey0002', 'TencentExtendSecret02', 'ap-hongkong');
    const extend = (id: string, add: unknown) =>
      t.call<NodePublicView & { error?: string }>(`/nodes/${id}/extend`, { method: 'POST', body: JSON.stringify({ add_seconds: add }) });
    const expiresOf = (id: string): number => {
      const rec = t.controller.vault.getNodeRecord(id);
      return new Date(rec?.expires_at ?? 0).getTime();
    };

    // 未就绪的节点不能续期
    const early = await extend(ali.id, 3600);
    assert.equal(early.status, 400);
    assert.match(early.data.error ?? '', /尚未就绪/);

    cloud.bootAll();
    for (const n of [ali, tx]) t.controller.billing.markForSync(n.id);
    await t.controller.billing.tick();

    // 参数校验
    for (const bad of [0, 60, 8 * 24 * 3600, 'x', 1.5]) assert.equal((await extend(ali.id, bad)).status, 400, `add_seconds=${bad}`);

    // 阿里云：续期 1 小时
    const aliBefore = expiresOf(ali.id);
    const ttlBefore = t.controller.vault.getNodeRecord(ali.id)!.ttl_seconds;
    const r1 = await extend(ali.id, 3600);
    assert.equal(r1.status, 200, JSON.stringify(r1.data));
    assert.equal(expiresOf(ali.id), aliBefore + 3600_000);
    assert.equal(t.controller.vault.getNodeRecord(ali.id)!.ttl_seconds, ttlBefore + 3600);
    assert.ok(r1.data.remaining_ttl_seconds > 7000 && r1.data.remaining_ttl_seconds <= 7200);
    assert.equal(cloud.instances.get(ali.cloud_instance_id)!.releaseAt, new Date(aliBefore + 3600_000 + 600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    const resched = ssh.scripts.filter((s) => s.script.includes('noship-poweroff-rescheduled'));
    assert.equal(resched.length, 1);
    assert.match(resched[0].script, /systemd-run --unit="\$U" --on-active=\d+s \/sbin\/poweroff/);
    assert.match(resched[0].script, /systemctl stop/);
    for (const c of cloud.calls) assert.ok(!c.url.includes('AliyunExtendSecret01'), 'SecretKey 不得出现在请求中');

    // 腾讯云：先删旧定时任务再导入新时间
    const txBefore = expiresOf(tx.id);
    const r2 = await extend(tx.id, 7200);
    assert.equal(r2.status, 200, JSON.stringify(r2.data));
    assert.equal(expiresOf(tx.id), txBefore + 7200_000);
    assert.deepEqual(
      cloud.actions('tencent').filter((a) => /ActionTimer/.test(a)),
      ['DescribeInstancesActionTimer', 'DeleteInstancesActionTimer', 'ImportInstancesActionTimer']
    );
    assert.equal(cloud.instances.get(tx.cloud_instance_id)!.releaseAt, new Date(txBefore + 7200_000 + 600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'));

    // 再次续期叠加；超过 30 天上限被拒绝
    assert.equal((await extend(ali.id, 3600)).status, 200);
    assert.equal(expiresOf(ali.id), aliBefore + 7200_000);
    for (let i = 0; i < 4; i++) assert.equal((await extend(ali.id, 7 * 24 * 3600)).status, 200);
    const tooMuch = await extend(ali.id, 3 * 24 * 3600);
    assert.equal(tooMuch.status, 400);
    assert.match(tooMuch.data.error ?? '', /不能超过 30 天/);

    // 节点内关机定时器更新失败：到期时间与云端释放都保持不变
    const failing = await startController({ fetch: cloud.fetch, ssh: makeFakeSsh({ failReschedule: true }).runner });
    try {
      const cred = await failing.call<CredentialView>('/credentials', {
        method: 'POST',
        body: JSON.stringify({ provider: 'aliyun', default_region: 'cn-hongkong', access_key: 'LTAI5tExtendKey03', secret_key: 'AliyunExtendSecret03' }),
      });
      const l = await failing.call<{ nodes: NodePublicView[] }>('/nodes/spot', {
        method: 'POST',
        body: JSON.stringify({ credential_id: cred.data.id, region: 'cn-hongkong', count: 1, protocol: 'vless-reality', ttl_seconds: 3600 }),
      });
      cloud.bootAll();
      failing.controller.billing.markForSync(l.data.nodes[0].id);
      await failing.controller.billing.tick();
      const node = l.data.nodes[0];
      const before = failing.controller.vault.getNodeRecord(node.id)!.expires_at;
      const releaseBefore = cloud.instances.get(node.cloud_instance_id)!.releaseAt;
      const bad = await failing.call<{ error: string }>(`/nodes/${node.id}/extend`, { method: 'POST', body: JSON.stringify({ add_seconds: 3600 }) });
      assert.equal(bad.status, 400);
      assert.match(bad.data.error, /关机定时器更新失败/);
      assert.equal(failing.controller.vault.getNodeRecord(node.id)!.expires_at, before);
      assert.equal(cloud.instances.get(node.cloud_instance_id)!.releaseAt, releaseBefore);
    } finally {
      failing.close();
    }
  } finally {
    t.close();
  }
});

test('腾讯云 / 火山引擎驱动：实时机型价格、竞价下单参数、状态与释放', async () => {
  const cloud = makeFakeCloud();
  const orch = new CloudOrchestrator({ fetchImpl: cloud.fetch });
  const spec = (region: string, zone: string, instanceType: string) => ({
    region,
    zone,
    instanceType,
    nodeName: 'NoShip-T-abcdef',
    userData: `#!/bin/bash\n${'echo sing-box\n'.repeat(200)}`,
    sshPublicKey: 'ssh-ed25519 AAAA test',
    openPorts: [{ port: 40000, protocol: 'udp' as const }],
    ttlSeconds: 3600,
  });

  // 腾讯云
  const tx: CloudCreds = { credentialId: 'c-tx', provider: 'tencent', ak: 'AKIDDriverKey01', sk: 'TencentDriverSecret01' };
  const txTypes = await orch.listInstanceTypes(tx, 'ap-hongkong');
  assert.equal(txTypes.error, undefined);
  assert.deepEqual(txTypes.types.map((q) => q.instance_type), ['SA5.MEDIUM2'], '售罄与 GPU 机型不出现');
  assert.equal(txTypes.types[0].spot_hourly_price_cny, 0.05);
  assert.equal(txTypes.types[0].zone, 'ap-hongkong-3');
  assert.equal(txTypes.types[0].on_demand_price_cny, 0.3);
  await assert.rejects(orch.resolveLaunchQuote(tx, 'ap-hongkong', 'S5.MEDIUM4'), /售罄/);
  const txQuote = await orch.resolveLaunchQuote(tx, 'ap-hongkong', '');
  const txInst = await orch.launch(tx, spec('ap-hongkong', txQuote.zone, txQuote.instance_type));
  const txRun = cloud.calls.find((c) => c.provider === 'tencent' && c.action === 'RunInstances')!;
  assert.equal(txRun.params.InstanceChargeType, 'SPOTPAID');
  assert.equal(txRun.params.InstanceMarketOptions.MarketType, 'spot');
  assert.equal(txRun.params.ActionTimer.TimerAction, 'TerminateInstances');
  assert.equal(txRun.params.InternetAccessible.PublicIpAssigned, true);
  assert.equal(txRun.params.Placement.Zone, 'ap-hongkong-3');
  assert.equal(txRun.headers['X-TC-Region'], 'ap-hongkong');
  assert.ok(cloud.actions('tencent').includes('CreateSecurityGroupPolicies'));
  assert.equal((await orch.describe(tx, 'ap-hongkong', txInst.instanceId)).state, 'pending');
  cloud.bootAll();
  const txState = await orch.describe(tx, 'ap-hongkong', txInst.instanceId);
  assert.equal(txState.state, 'running');
  assert.match(txState.publicIp, /^198\.51\.100\./);
  await orch.terminate(tx, { region: 'ap-hongkong', instanceId: txInst.instanceId, securityGroupId: txInst.securityGroupId, openPorts: [], extra: {} });
  assert.equal((await orch.describe(tx, 'ap-hongkong', txInst.instanceId)).state, 'missing');
  // 已不存在的实例再次释放视为成功
  await orch.terminate(tx, { region: 'ap-hongkong', instanceId: txInst.instanceId, securityGroupId: '', openPorts: [], extra: {} });

  // 火山引擎
  const volc: CloudCreds = { credentialId: 'c-volc', provider: 'volcengine', ak: 'AKLTDriverKey02', sk: 'VolcDriverSecret02' };
  const vTypes = await orch.listInstanceTypes(volc, 'cn-hongkong');
  assert.deepEqual(vTypes.types.map((q) => q.instance_type), ['ecs.c3il.large']);
  assert.equal(vTypes.types[0].spot_hourly_price_cny, 0.044);
  assert.equal(vTypes.types[0].memory_gb, 4);
  assert.equal(vTypes.types[0].on_demand_price_cny, null, '火山引擎不返回原价时为 null');
  const vInst = await orch.launch(volc, spec('cn-hongkong', 'cn-hongkong-a', 'ecs.c3il.large'));
  const vRun = cloud.calls.find((c) => c.provider === 'volcengine' && c.action === 'RunInstances')!;
  assert.equal(vRun.params.SpotStrategy, 'SpotAsPriceGo');
  assert.ok(vRun.params['NetworkInterfaces.1.SubnetId']);
  assert.ok(vRun.params['NetworkInterfaces.1.SecurityGroupIds.1']);
  assert.equal(vRun.params['EipAddress.ChargeType'], 'PayByTraffic');
  assert.equal(vRun.params['EipAddress.ReleaseWithInstance'], 'true');
  assert.equal(vRun.params['Volumes.1.VolumeType'], 'ESSD_PL0');
  assert.ok(vRun.params.Password && vRun.params.Password.length >= 12);
  assert.ok(!vRun.url.includes('UserData'), '长参数走 POST 表单');
  cloud.bootAll();
  const vState = await orch.describe(volc, 'cn-hongkong', vInst.instanceId);
  assert.equal(vState.state, 'running');
  assert.ok(vState.publicIp);
  await orch.terminate(volc, { region: 'cn-hongkong', instanceId: vInst.instanceId, securityGroupId: vInst.securityGroupId, openPorts: [{ port: 40000, protocol: 'udp' }], extra: {} });
  assert.ok(cloud.actions('volcengine').includes('RevokeSecurityGroupIngress'));
  assert.equal(cloud.instances.size, 0);
});

test('地域列表：签名 DescribeRegions 实时拉取 + 缓存 + 失败回退', async () => {
  const cloud = makeFakeCloud();
  let failNext = false;
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    if (failNext) {
      failNext = false;
      throw new Error(`connect ECONNREFUSED while calling ${url}`);
    }
    return cloud.fetch(url, init);
  };
  const t = await startController({ fetch: fetchImpl });
  const regionCalls = () => cloud.calls.filter((c) => c.action === 'DescribeRegions');
  const getRegions = async (qs: string): Promise<RegionListResult> => {
    const r = await t.call<RegionListResult>(`/cloud/regions?${qs}`);
    assert.equal(r.status, 200);
    return r.data;
  };
  try {
    const builtin = await getRegions('provider=aliyun');
    assert.equal(builtin.source, 'builtin');
    assert.ok(builtin.regions.length >= 20);
    assert.equal(cloud.calls.length, 0);

    const creds: Record<string, string> = {};
    for (const [provider, ak, sk] of [
      ['aliyun', 'LTAI5tRegionAk001', 'AliyunRegionSecret0001'],
      ['tencent', 'AKIDRegionAk002', 'TencentRegionSecret0002'],
      ['volcengine', 'AKLTRegionAk003', 'VolcRegionSecret0003'],
    ]) {
      const r = await t.call<CredentialView>('/credentials', {
        method: 'POST',
        body: JSON.stringify({ provider, alias: provider, access_key: ak, secret_key: sk }),
      });
      creds[provider] = r.data.id;
    }
    assert.equal(regionCalls().length, 0, '余额查询成功时不额外调用 DescribeRegions');

    const ali = await getRegions(`credential_id=${creds.aliyun}`);
    assert.equal(ali.source, 'live');
    assert.deepEqual(ali.regions.map((r) => r.region), ['cn-hongkong', 'eu-central-1', 'me-east-1', 'cn-hangzhou']);
    assert.ok(!('quote' in ali.regions[0]), '地域不再附带估算报价');
    const aliCall = regionCalls()[0];
    assert.ok(aliCall.url.includes('Signature='));
    assert.ok(!aliCall.url.includes('AliyunRegionSecret0001'));

    const cached = await getRegions(`credential_id=${creds.aliyun}`);
    assert.equal(cached.source, 'cache');
    assert.equal(regionCalls().length, 1);

    const tx = await getRegions('provider=tencent');
    assert.equal(tx.source, 'live');
    assert.deepEqual(tx.regions.map((r) => r.region), ['ap-hongkong', 'na-ashburn']);
    const txHeaders = regionCalls()[1].headers;
    assert.equal(txHeaders['X-TC-Version'], '2017-03-12');
    assert.ok(txHeaders.Authorization.startsWith('TC3-HMAC-SHA256 Credential=AKIDRegionAk002/'));

    const volc = await getRegions(`credential_id=${creds.volcengine}`);
    assert.equal(volc.source, 'live');
    assert.equal(volc.regions.length, 3);
    assert.ok(regionCalls()[3].url.includes('NextToken=tok2'));

    failNext = true;
    const fallback = await getRegions(`credential_id=${creds.aliyun}&refresh=1`);
    assert.equal(fallback.source, 'cache');
    assert.ok(fallback.error);
    assert.ok(!fallback.error!.includes('LTAI5tRegionAk001'));

    await t.call(`/credentials/${creds.aliyun}`, { method: 'DELETE' });
    assert.equal((await getRegions('provider=aliyun')).source, 'builtin');
  } finally {
    t.close();
  }
});

test('旧版金库迁移：明文 public_ip + 清除旧字段 + 清理早期伪造的余额与节点', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noship-migrate-test-'));
  const engine = new ChamberEngine(tmpDir);
  const realIp = '203.0.113.9';

  const legacyNode = {
    id: 'legacy-node-1',
    name: 'Legacy-HK',
    mode: 'spot',
    provider: 'aliyun',
    region: 'cn-hongkong',
    zone: 'cn-hongkong-a',
    instance_type: 'ecs.c7.large',
    cloud_instance_id: 'i-legacy-1',
    vpc_id: 'vpc-legacy',
    security_group_id: 'sg-legacy',
    key_pair_name: 'kp-legacy',
    protocol: 'vless-reality',
    remote_port: 24443,
    ssh_port: 22,
    ssh_user: 'root',
    sealed_real_ip: engine.seal(Buffer.from(realIp, 'utf8'), 'node-ip:legacy-node-1'),
    masked_ip: '203.0.***.***',
    local_relay_port: 40123,
    ssh_public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILegacy',
    ssh_key_fingerprint: 'SHA256:legacy',
    password_auth_disabled: true,
    key_rotated: true,
    status: 'running',
    spot_hourly_price_cny: 0.1,
    traffic_price_per_gb_cny: 0.8,
    latency_ms: 30,
    ttl_seconds: 3600,
    max_budget_cny: 5,
    created_at: new Date().toISOString(),
    sealed_ssh_private_key: engine.seal(Buffer.from('legacy-key', 'utf8'), 'node-ssh-key:legacy-node-1'),
    sealed_protocol_secret: engine.seal(Buffer.from('{}', 'utf8'), 'node-proto:legacy-node-1'),
  };
  const legacyAudit = {
    id: 'audit-legacy-1',
    node_id: 'legacy-node-0',
    node_name: 'Legacy-Old',
    masked_ip: '198.51.***.***',
    reason: 'legacy reclaim',
    key_shredded: true,
    cloud_cascaded: true,
    scuttled_at: new Date().toISOString(),
  };
  // 早期版本伪造的数据：AK 哈希余额、随机实例 ID 的竞价节点、未真正部署的常态节点
  const fakeSpot = { ...legacyNode, id: 'fake-spot', cloud_instance_id: 'i-ali-0123456789', sealed_real_ip: undefined, public_ip: '47.242.1.1' };
  const fakeStatic = { ...legacyNode, id: 'fake-static', mode: 'static', cloud_instance_id: 'static-0123abcd', sealed_real_ip: undefined, public_ip: '47.243.1.1' };
  const legacyCred = {
    id: 'cred-legacy',
    provider: 'aliyun',
    alias: 'old',
    default_region: 'cn-hongkong',
    masked_access_key: 'LTAI****0001',
    sealed_access_key: engine.seal(Buffer.from('LTAI5tLegacy0001', 'utf8'), 'cred-ak:cred-legacy'),
    sealed_secret_key: engine.seal(Buffer.from('LegacySecret0001', 'utf8'), 'cred-sk:cred-legacy'),
    verified: true,
    account_balance: 898.75,
    currency: 'CNY',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const legacyState = {
    credentials: { 'cred-legacy': legacyCred },
    nodes: { 'legacy-node-1': legacyNode, 'fake-spot': fakeSpot, 'fake-static': fakeStatic },
    audits: [legacyAudit, { ...legacyAudit, id: 'audit-fake', cloud_instance_id: 'i-tx-abcdef0123' }],
  };
  fs.writeFileSync(
    path.join(tmpDir, 'no-chamber.vault.enc'),
    JSON.stringify(engine.seal(Buffer.from(JSON.stringify(legacyState), 'utf8'), 'no-chamber-master-vault-v2')),
    { mode: 0o600 }
  );

  const vault = new ChamberVault(tmpDir, engine);
  const raw = vault.listRawNodeRecords();
  assert.equal(raw.length, 1, '伪造的竞价 / 常态节点应被清除');
  assert.equal(raw[0].id, 'legacy-node-1');
  const cred = vault.listCredentials()[0];
  assert.equal(cred.account_balance, null, '旧版 AK 哈希余额应清空');
  assert.equal(cred.verified, false);
  assert.equal(vault.listScuttleAudits().length, 1);
  assert.equal(raw[0].public_ip, realIp, '旧 sealed_real_ip 应解密为明文 public_ip');
  const rawObj = raw[0] as unknown as Record<string, unknown>;
  for (const legacyKey of ['sealed_real_ip', 'masked_ip', 'local_relay_port']) {
    assert.ok(!(legacyKey in rawObj), `${legacyKey} 应被移除`);
  }

  const view = vault.listNodes()[0];
  assert.equal(view.public_ip, realIp);
  assert.equal(view.endpoint, `${realIp}:24443`);

  // 迁移结果已持久化：重新加载不再包含旧字段
  const reloaded = new ChamberVault(tmpDir, engine);
  const reloadedNode = reloaded.listRawNodeRecords()[0] as unknown as Record<string, unknown>;
  assert.equal(reloadedNode.public_ip, realIp);
  assert.ok(!('sealed_real_ip' in reloadedNode));
  assert.ok(!('masked_ip' in reloadedNode));
  engine.close();
});

test('Aliyun RPC signature matches the official documentation vector & RFC3986 percent-encoding', () => {
  const { signature } = buildAliyunRPCQuery(
    'testid',
    'testsecret',
    { Action: 'DescribeRegions', Format: 'XML' },
    { method: 'GET', now: new Date('2016-02-23T12:46:24Z'), nonce: '3ee8c1b8-83d3-44af-a94f-4e0ad82fd6cf' }
  );
  assert.equal(signature, 'OLeaidS1JvxuMvnyHOwuJ+uX5qY=');
  assert.equal(percentEncode("a b*c!'()~"), 'a%20b%2Ac%21%27%28%29~');
});

/** 假节点 SSH：按脚本里的 base64 写文件 / rm 维护每台主机的虚拟文件系统，并回显脚本中的完成标记 */
function makeNodeFsSsh(relayTo?: { current?: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<Response> }) {
  const files = new Map<string, Map<string, string>>();
  const scripts: Array<{ host: string; script: string }> = [];
  const relayed: string[] = [];
  const runner: SshRunner = async (target, script) => {
    scripts.push({ host: target.host, script });
    const curl = /(?:\| )?curl -sS -m 30 -i (.*?) \|? ?(?:<\/dev\/null )?\| base64/.exec(script);
    if (curl && relayTo?.current) {
      const args = [...curl[1].matchAll(/-([A-Za-z]) '((?:[^']|'\\'')*)'|-([A-Za-z]) (\S+)|'([^']+)'$/g)];
      const headers: Record<string, string> = {};
      let method = 'GET';
      let url = '';
      for (const a of args) {
        if (a[1] === 'H' && a[2].includes(': ')) headers[a[2].split(': ')[0]] = a[2].slice(a[2].indexOf(': ') + 2);
        if (a[3] === 'X') method = a[4];
        if (a[5]) url = a[5];
      }
      if (/ -I( |$)/.test(curl[1])) method = 'HEAD';
      url ||= /'(https:[^']+)'\s*(?:<\/dev\/null\s*)?\| base64/.exec(script)?.[1] ?? '';
      const bodyB64 = /^printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d \| curl/m.exec(script)?.[1];
      const res = await relayTo.current(url, { method, headers, body: bodyB64 === undefined ? undefined : Buffer.from(bodyB64, 'base64').toString('utf8') });
      relayed.push(`${method} ${new URL(url).pathname}`);
      const head = [`HTTP/2 ${res.status}`, ...[...res.headers].map(([k, v]) => `${k}: ${v}`)].join('\r\n');
      const raw = Buffer.concat([Buffer.from(`${head}\r\n\r\n`, 'latin1'), Buffer.from(await res.arrayBuffer())]);
      return { code: 0, stdout: raw.toString('base64'), stderr: '' };
    }
    const fsOf = files.get(target.host) ?? new Map<string, string>();
    files.set(target.host, fsOf);
    const out: string[] = [];
    for (const line of script.split('\n')) {
      const w = /^printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d \| \$SUDO tee '([^']+)'/.exec(line);
      if (w) fsOf.set(w[2].replace(/\.tmp$/, ''), Buffer.from(w[1], 'base64').toString('utf8'));
      const rm = /^\$SUDO rm -f '([^']+)'/.exec(line);
      if (rm) fsOf.delete(rm[1]);
      const echo = /(?:^|&& )echo (noship-[a-z-]+)$/.exec(line);
      if (echo) out.push(echo[1]);
    }
    return { code: 0, stdout: out.join('\n') + '\n', stderr: '' };
  };
  return { runner, files, scripts, relayed };
}

test('ACME 工具：IPv4 / IPv6 字节序转换', () => {
  assert.equal(ipToBytes('47.251.11.131').toString('hex'), '2ffb0b83');
  assert.equal(ipToBytes('2001:db8::1').toString('hex'), '20010db8000000000000000000000001');
  assert.equal(ipToBytes('::ffff:1.2.3.4').toString('hex'), '00000000000000000000ffff01020304');
  assert.throws(() => ipToBytes('999.1.1.1'));
});

test('节点自托管远程订阅：放行端口 → SSH 安装 → ACME IP 证书 → 节点变化重推 → 续期 → 失败重试 → 换令牌', async () => {
  const cloud = makeFakeCloud();
  const relayTo: { current?: ReturnType<typeof makeFakeAcme>['fetch'] } = {};
  const ssh = makeNodeFsSsh(relayTo);
  const failIps = new Set<string>();
  const acme = makeFakeAcme({
    validate: (ip, token) => (failIps.has(ip) ? undefined : ssh.files.get(ip)?.get(`/etc/noship-node/sub/acme/${token}`)),
  });
  relayTo.current = acme.fetch;
  acme.state.badNonceOnce = true;
  let directBlocked = false;
  const directFetch: typeof acme.fetch = async (url, init) => {
    if (directBlocked) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return acme.fetch(url, init);
  };
  const t = await startController({ fetch: cloud.fetch, ssh: ssh.runner, acmeFetch: directFetch });
  try {
    const cred = await t.call<CredentialView>('/credentials', {
      method: 'POST',
      body: JSON.stringify({ provider: 'aliyun', default_region: 'cn-hongkong', access_key: 'LTAI5tSubKey0001', secret_key: 'AliyunSubSecret0001' }),
    });
    const launch = async (): Promise<NodePublicView> => {
      const r = await t.call<{ nodes: NodePublicView[] }>('/nodes/spot', {
        method: 'POST',
        body: JSON.stringify({ credential_id: cred.data.id, region: 'cn-hongkong', count: 1, protocol: 'vless-reality', ttl_seconds: 3600, name_prefix: 'Sub' }),
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      cloud.bootAll();
      t.controller.billing.markForSync(r.data.nodes[0].id);
      await t.controller.billing.tick();
      const n = (await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes.find((x) => x.id === r.data.nodes[0].id)!;
      assert.equal(n.status, 'running');
      return n;
    };

    // 无运行节点：无远程订阅
    let bundle = (await t.call<ClashBundle>('/clash/bundle')).data;
    assert.equal(bundle.remote_subscription_url, '');
    assert.deepEqual(bundle.remote_subscriptions, []);

    const n1 = await launch();
    bundle = (await t.call<ClashBundle>('/clash/bundle')).data;
    assert.equal(bundle.remote_subscriptions[0].status, 'pending');
    assert.equal(bundle.remote_subscription_url, '', '未就绪前不给推荐地址');

    bundle = (await t.call<ClashBundle>('/clash/remote-sub/sync', { method: 'POST' })).data;
    const r1 = bundle.remote_subscriptions[0];
    assert.equal(r1.status, 'ready', r1.detail);
    const m = /^https:\/\/(198\.51\.100\.\d+):(\d+)\/([A-Za-z0-9_-]{43})\/clash\.yaml$/.exec(bundle.remote_subscription_url);
    assert.ok(m, bundle.remote_subscription_url);
    const [, ip1, portStr, token] = m;
    const port = Number(portStr);
    assert.equal(ip1, n1.public_ip);
    assert.ok(port >= 20000 && port < 32000);

    // 安全组放行 80 与订阅端口
    const authz = cloud.calls.filter((c) => c.action === 'AuthorizeSecurityGroup').map((c) => JSON.stringify(c.params));
    assert.ok(authz.some((p) => p.includes('80/80')), '放行 80/tcp');
    assert.ok(authz.some((p) => p.includes(`${port}/${port}`)), '放行订阅端口');

    // 节点文件：服务脚本、令牌、订阅内容、证书；验证文件已清理
    const f1 = ssh.files.get(ip1)!;
    assert.ok(f1.get('/etc/noship-node/sub.py')?.includes('acme-challenge'));
    assert.equal(f1.get('/etc/noship-node/sub/token'), token);
    assert.ok(f1.get('/etc/noship-node/sub/clash.yaml')?.includes(`server: ${ip1}`));
    assert.equal([...f1.keys()].filter((k) => k.includes('/acme/')).length, 0, '验证文件已清理');
    const cert = new (await import('node:crypto')).X509Certificate(f1.get('/etc/noship-node/sub/cert.pem')!);
    assert.ok(cert.checkIP(ip1));
    const key = (await import('node:crypto')).createPrivateKey(f1.get('/etc/noship-node/sub/key.pem')!);
    assert.ok(cert.checkPrivateKey(key), '证书与私钥匹配');
    assert.ok(cert.checkIssued(new (await import('node:crypto')).X509Certificate(acme.caPem)));
    assert.ok(r1.cert_expires_at && new Date(r1.cert_expires_at).getTime() > Date.now() + 150 * 3600e3);

    // 订单：IP 标识符 + shortlived profile；badNonce 自动重试
    const order1 = [...acme.orders.values()][0];
    assert.deepEqual(order1.identifiers, [{ type: 'ip', value: ip1 }]);
    assert.equal(order1.profile, 'shortlived');
    assert.equal(acme.state.badNonceOnce, false);

    // 令牌 / ACME 账户私钥不以明文落盘
    const disk = fs.readFileSync(path.join(t.tmpDir, 'no-chamber.vault.enc'), 'utf8');
    assert.ok(!disk.includes(token));
    assert.ok(!disk.includes('BEGIN PRIVATE KEY'));

    // 无变化：再次同步不产生 SSH 与 ACME 调用
    const sshBefore = ssh.scripts.length;
    const ordersBefore = acme.orders.size;
    await t.controller.remoteSub.reconcile();
    assert.equal(ssh.scripts.length, sshBefore);
    assert.equal(acme.orders.size, ordersBefore);

    assert.equal(ssh.relayed.length, 0, '直连可用时不经节点代发');

    // 第二台节点上线 (本机直连 ACME 被网络拦截 → 由节点 curl 代发已签名请求)：节点 1 收到含两台节点的新订阅，节点 2 获得自己的证书
    const n2 = await launch();
    directBlocked = true;
    await t.controller.remoteSub.reconcile();
    directBlocked = false;
    assert.ok(ssh.relayed.some((r) => r.startsWith('POST /new-order')), JSON.stringify(ssh.relayed));
    assert.ok(ssh.relayed.some((r) => r.startsWith('HEAD /new-nonce') || r.startsWith('GET /directory')));
    assert.ok(ssh.relayed.some((r) => r.startsWith('POST /cert/')));
    bundle = (await t.call<ClashBundle>('/clash/bundle')).data;
    assert.equal(bundle.remote_subscriptions.length, 2);
    assert.ok(bundle.remote_subscriptions.every((r) => r.status === 'ready'));
    for (const ip of [n1.public_ip, n2.public_ip]) {
      const yaml = ssh.files.get(ip)!.get('/etc/noship-node/sub/clash.yaml')!;
      assert.ok(yaml.includes(`server: ${n1.public_ip}`) && yaml.includes(`server: ${n2.public_ip}`), `${ip} 订阅含全部节点`);
    }
    assert.equal(acme.orders.size, 2);

    // 证书剩余不足 4 天：自动续期
    t.vault.patchNode(n1.id, { sub_cert_expires_at: new Date(Date.now() + 24 * 3600e3).toISOString() });
    await t.controller.remoteSub.reconcile();
    assert.equal(acme.orders.size, 3);
    assert.ok(new Date(t.vault.getNodeRecord(n1.id)!.sub_cert_expires_at!).getTime() > Date.now() + 150 * 3600e3);

    // 续期验证失败：证书仍有效时保持可用并记录重试；已过期则标记失败
    failIps.add(n2.public_ip);
    t.vault.patchNode(n2.id, { sub_cert_expires_at: new Date(Date.now() + 3600e3).toISOString() });
    await t.controller.remoteSub.reconcile();
    let r2 = (await t.call<ClashBundle>('/clash/bundle')).data.remote_subscriptions.find((r) => r.node_id === n2.id)!;
    assert.equal(r2.status, 'ready');
    assert.match(r2.detail ?? '', /http-01 验证失败.*30 分钟后自动重试/);
    const ordersAfterFail = acme.orders.size;
    await t.controller.remoteSub.reconcile();
    assert.equal(acme.orders.size, ordersAfterFail, '重试间隔内不再申请 (避免触发限流)');
    t.vault.patchNode(n2.id, { sub_cert_expires_at: new Date(Date.now() - 1000).toISOString() });
    await t.controller.remoteSub.reconcile({ force: true });
    r2 = (await t.call<ClashBundle>('/clash/bundle')).data.remote_subscriptions.find((r) => r.node_id === n2.id)!;
    assert.equal(r2.status, 'failed');
    failIps.clear();
    await t.controller.remoteSub.reconcile({ force: true });
    r2 = (await t.call<ClashBundle>('/clash/bundle')).data.remote_subscriptions.find((r) => r.node_id === n2.id)!;
    assert.equal(r2.status, 'ready');

    // 更换令牌：旧地址失效，节点令牌文件更新
    bundle = (await t.call<ClashBundle>('/clash/remote-sub/rotate', { method: 'POST' })).data;
    const newToken = /\/([A-Za-z0-9_-]{43})\/clash\.yaml$/.exec(bundle.remote_subscription_url)![1];
    assert.notEqual(newToken, token);
    assert.equal(ssh.files.get(n1.public_ip)!.get('/etc/noship-node/sub/token'), newToken);
    assert.equal(ssh.files.get(n2.public_ip)!.get('/etc/noship-node/sub/token'), newToken);

    // 节点 1 销毁：剩余节点的订阅不再包含它
    await t.call(`/nodes/${n1.id}/scuttle`, { method: 'POST' });
    await t.controller.remoteSub.reconcile();
    const yaml2 = ssh.files.get(n2.public_ip)!.get('/etc/noship-node/sub/clash.yaml')!;
    assert.ok(!yaml2.includes(`server: ${n1.public_ip}`));
    assert.ok(yaml2.includes(`server: ${n2.public_ip}`));
    bundle = (await t.call<ClashBundle>('/clash/bundle')).data;
    assert.ok(bundle.remote_subscription_url.startsWith(`https://${n2.public_ip}:${port}/`));
  } finally {
    t.close();
    fs.rmSync(t.tmpDir, { recursive: true, force: true });
  }
});

test('终端模拟器：换行 / 光标定位 / 清行 / SGR 颜色 / 滚动 / 备用屏幕 / 宽字符', () => {
  const t = new TerminalEmulator(20, 4);
  t.write('hello\r\nworld');
  assert.deepEqual(t.text().slice(0, 2), ['hello', 'world']);
  t.write('\r\x1b[2KX');
  assert.equal(t.text()[1], 'X', 'ESC[2K 清行后重写');
  t.write('\x1b[1;3HAB');
  assert.equal(t.text()[0], 'heABo', 'ESC[row;colH 定位后覆盖');
  t.write('\x1b[1;31mred\x1b[0m plain');
  const html = t.renderHtml();
  assert.match(html, /class="t-bold t-fg-p1"|class="t-fg-p1 t-bold"/);
  assert.ok(!html.includes('#'), '前 16 色走主题变量，不写死颜色');
  t.write('\x1b[38;2;10;20;30mrgb\x1b[0m');
  assert.match(t.renderHtml(), /color:#0a141e/);

  // 反色：没有指定前景 / 背景色时互换默认色，走主题变量而不是内联颜色
  const inv = new TerminalEmulator(20, 2);
  inv.write('\x1b[7mX\x1b[0m');
  assert.match(inv.renderHtml(), /t-fg-default-bg/);
  assert.match(inv.renderHtml(), /t-bg-default-fg/);
  assert.ok(!/style="color:default/.test(inv.renderHtml()));

  // 超出屏幕行数：顶部行进入回滚历史
  const s = new TerminalEmulator(10, 2);
  s.write('a\r\nb\r\nc');
  assert.deepEqual(s.text(), ['b', 'c']);
  assert.ok(s.renderHtml().includes('>a<') || s.renderHtml().startsWith('<div>a</div>'));

  // 备用屏幕：进入后不污染主屏幕，退出后恢复
  const a = new TerminalEmulator(10, 3);
  a.write('main');
  a.write('\x1b[?1049h\x1b[2Jvim');
  assert.equal(a.text()[0], 'vim');
  a.write('\x1b[?1049l');
  assert.equal(a.text()[0], 'main');

  // 自动换行与中文宽字符
  const w = new TerminalEmulator(6, 3);
  w.write('abcdefgh');
  assert.deepEqual(w.text().slice(0, 2), ['abcdef', 'gh']);
  const c = new TerminalEmulator(6, 2);
  c.write('你好a');
  assert.equal(c.cursor().x, 5, '每个宽字符占 2 列');
  // OSC 标题序列与未知序列被吞掉
  const o = new TerminalEmulator(20, 2);
  o.write('\x1b]0;title\x07ok\x1b[?2004h');
  assert.equal(o.text()[0], 'ok');
});

test('终端键盘映射：方向键 / 控制键 / 组合键', () => {
  const k = (key: string, extra: Partial<{ ctrlKey: boolean; altKey: boolean; metaKey: boolean; shiftKey: boolean }> = {}) =>
    keyToSequence({ key, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, ...extra });
  assert.equal(k('Enter'), '\r');
  assert.equal(k('ArrowUp'), '\x1b[A');
  assert.equal(k('c', { ctrlKey: true }), '\x03');
  assert.equal(k('d', { ctrlKey: true }), '\x04');
  assert.equal(k('a'), 'a');
  assert.equal(k('x', { altKey: true }), '\x1bx');
  assert.equal(k('c', { metaKey: true }), null, 'Cmd 组合键留给系统 (复制 / 粘贴)');
  assert.equal(k('Shift'), null);
});

test('终端 SSH 参数：强制 -tt、窗口大小用 stty、地址与用户名白名单', () => {
  const args = buildTerminalSshArgs('/tmp/k', '/tmp/kh', { host: '198.51.100.7', port: 22, user: 'root' }, { cols: 120, rows: 30 });
  assert.equal(args[0], '-tt');
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('root@198.51.100.7'));
  assert.match(args[args.length - 1], /^stty cols 120 rows 30 /);
  assert.match(buildTerminalSshArgs('/k', '/kh', { host: 'h', port: 22, user: 'u' }, { cols: 9999, rows: 1 }).at(-1)!, /cols 300 rows 5 /, '窗口大小被限制在合理范围');
  for (const host of ['-oProxyCommand=evil', 'a b', 'x;y', '']) {
    assert.throws(() => buildTerminalSshArgs('/k', '/kh', { host, port: 22, user: 'root' }, { cols: 80, rows: 24 }), /地址不合法/);
  }
  assert.throws(() => buildTerminalSshArgs('/k', '/kh', { host: 'h', port: 22, user: '-oFoo=1' }, { cols: 80, rows: 24 }), /用户名不合法/);
  assert.throws(() => buildTerminalSshArgs('/k', '/kh', { host: 'h', port: 0, user: 'root' }, { cols: 80, rows: 24 }), /端口不合法/);
});

test('节点终端会话：打开 → 输入输出 → 令牌 / 来源校验 → 关闭 → 节点销毁时断开', async () => {
  const opened: Array<{ host: string; port: number; user: string; keyHead: string; cols: number; rows: number }> = [];
  const procs: Array<TerminalProcess & { emit(s: string): void; exit(code: number): void; written: string[] }> = [];
  const spawner: TerminalSpawner = (target, size) => {
    opened.push({ host: target.host, port: target.port, user: target.user, keyHead: target.privateKey.toString('utf8').split('\n')[0], cols: size.cols, rows: size.rows });
    const dataCbs: Array<(c: Buffer) => void> = [];
    const exitCbs: Array<(c: number) => void> = [];
    const written: string[] = [];
    let dead = false;
    const p = {
      written,
      write: (d: Buffer) => {
        written.push(d.toString('utf8'));
        dataCbs.forEach((cb) => cb(Buffer.from(`echo:${d.toString('utf8')}`)));
      },
      onData: (cb: (c: Buffer) => void) => void dataCbs.push(cb),
      onExit: (cb: (c: number) => void) => void exitCbs.push(cb),
      kill: () => {
        if (!dead) {
          dead = true;
          exitCbs.forEach((cb) => cb(129));
        }
      },
      emit: (s: string) => dataCbs.forEach((cb) => cb(Buffer.from(s))),
      exit: (code: number) => exitCbs.forEach((cb) => cb(code)),
    };
    procs.push(p);
    return p;
  };
  const t = await startController({ terminalSpawner: spawner });
  try {
    const nodeRes = await t.call<NodePublicView>('/nodes/static', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Term-Static',
        provider: 'tencent',
        ip: STATIC_IP,
        ssh_private_key: '-----BEGIN OPENSSH PRIVATE KEY-----\nuserProvidedKeyMaterial\n-----END OPENSSH PRIVATE KEY-----',
        protocol: 'vless-reality',
      }),
    });
    const node = nodeRes.data;
    const base = (t.raw('/status') as Promise<Response>).then((r) => r.url.replace(/\/status$/, ''));
    const url = await base;

    // 打开会话：用节点的 OpenSSH 密钥、节点 IP 与用户，大小被限制
    const open = await t.call<{ session_id: string; token: string; node_name: string }>('/terminal/sessions', {
      method: 'POST',
      body: JSON.stringify({ node_id: node.id, cols: 100, rows: 28 }),
    });
    assert.equal(open.status, 201);
    assert.equal(open.data.node_name, 'Term-Static');
    assert.deepEqual(opened[0], { host: STATIC_IP, port: 22, user: 'root', keyHead: '-----BEGIN OPENSSH PRIVATE KEY-----', cols: 100, rows: 28 });
    const { session_id: sid, token } = open.data;
    assert.ok(token.length >= 40);
    // 响应里不得出现私钥
    assert.ok(!JSON.stringify(open.data).includes('PRIVATE KEY'));

    // 订阅输出 (SSE)，先写入再回放
    procs[0].emit('welcome\r\n');
    const stream = await fetch(`${url}/terminal/sessions/${sid}/stream`, { headers: { 'X-Terminal-Token': token } });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = stream.body!.getReader();
    let raw = '';
    let seen = '';
    const dec = new TextDecoder();
    const readUntil = async (needle: string): Promise<void> => {
      for (let i = 0; i < 20 && !seen.includes(needle); i++) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += dec.decode(value, { stream: true });
        let idx: number;
        while ((idx = raw.indexOf('\n\n')) >= 0) {
          const frame = raw.slice(0, idx);
          raw = raw.slice(idx + 2);
          seen += frame.startsWith('event: exit') ? 'event: exit' : Buffer.from(frame.slice(6), 'base64').toString('utf8');
        }
      }
      assert.ok(seen.includes(needle), `期望收到 ${needle}，实际 ${JSON.stringify(seen)}`);
    };
    await readUntil('welcome');

    // 输入 → 远端收到并回显
    const input = await fetch(`${url}/terminal/sessions/${sid}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Terminal-Token': token },
      body: JSON.stringify({ data: 'ls\r' }),
    });
    assert.equal(input.status, 200);
    assert.deepEqual(procs[0].written, ['ls\r']);
    await readUntil('echo:ls');

    // 安全：没有令牌 / 错误令牌 / 跨站 Origin 都被拒绝，且不会写入远端
    for (const headers of [{}, { 'X-Terminal-Token': 'wrong' }, { 'X-Terminal-Token': token, Origin: 'https://evil.example' }]) {
      const r = await fetch(`${url}/terminal/sessions/${sid}/input`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ data: 'rm -rf /\r' }) });
      assert.equal(r.status, 400, JSON.stringify(headers));
    }
    const crossOpen = await fetch(`${url}/terminal/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
      body: JSON.stringify({ node_id: node.id }),
    });
    assert.equal(crossOpen.status, 400);
    assert.equal(opened.length, 1, '跨站请求不能打开终端');
    // 伪造 Host (DNS 重绑定) 被拒绝
    const rebinding = await new Promise<number>((resolve, reject) => {
      const u = new URL(`${url}/terminal/sessions`);
      const rq = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { Host: 'evil.example', 'Content-Type': 'application/json' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      rq.on('error', reject);
      rq.end(JSON.stringify({ node_id: node.id }));
    });
    assert.equal(rebinding, 400);
    assert.deepEqual(procs[0].written, ['ls\r']);

    // 不存在的节点 / 非运行节点
    const bad = await t.call<{ error: string }>('/terminal/sessions', { method: 'POST', body: JSON.stringify({ node_id: 'nope' }) });
    assert.equal(bad.status, 400);

    // 关闭会话：进程被终止，流收到 exit
    const del = await fetch(`${url}/terminal/sessions/${sid}`, { method: 'DELETE', headers: { 'X-Terminal-Token': token } });
    assert.equal(del.status, 200);
    await readUntil('event: exit');

    // 再开一个会话，销毁节点时会话被断开
    const open2 = await t.call<{ session_id: string; token: string }>('/terminal/sessions', { method: 'POST', body: JSON.stringify({ node_id: node.id }) });
    assert.equal(open2.status, 201);
    let killed = false;
    const origKill = procs[1].kill;
    procs[1].kill = () => {
      killed = true;
      origKill();
    };
    await t.call(`/nodes/${node.id}/scuttle`, { method: 'POST' });
    assert.ok(killed, '节点销毁后终端会话被断开');
  } finally {
    t.close();
    fs.rmSync(t.tmpDir, { recursive: true, force: true });
  }
});

test('终端会话上限与空闲超时', async () => {
  const { TerminalSessionManager } = await import('../main/terminal/sessions.js');
  const kills: number[] = [];
  const spawner: TerminalSpawner = () => {
    const exitCbs: Array<(c: number) => void> = [];
    return {
      write: () => undefined,
      onData: () => undefined,
      onExit: (cb) => void exitCbs.push(cb),
      kill: () => {
        kills.push(1);
        exitCbs.forEach((cb) => cb(129));
      },
    };
  };
  const m = new TerminalSessionManager({ spawner, maxSessions: 2, idleMs: 50 });
  const target = { host: '198.51.100.9', port: 22, user: 'root', privateKey: Buffer.from('k') };
  m.open(target, { nodeId: 'a', nodeName: 'A' }, { cols: 80, rows: 24 });
  m.open(target, { nodeId: 'b', nodeName: 'B' }, { cols: 80, rows: 24 });
  assert.throws(() => m.open(target, { nodeId: 'c', nodeName: 'C' }, { cols: 80, rows: 24 }), /上限/);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(kills.length, 2, '空闲超时后两个会话都被断开');
  m.closeAll();
});

test('SSH 采集输出解析：CPU 取两次采样差值、内存用 MemAvailable、磁盘取根分区；缺项记为 null', () => {
  const out = ['cpu  100 0 100 800 0 0 0 0', 'cpu  150 0 150 900 0 0 0 0', 'MemTotal: 2000000 kB', 'MemAvailable: 500000 kB', 'DF', '/dev/vda1 41152812 12345678 28000000 30% /'].join('\n');
  assert.deepEqual(parseSshMetrics(out), { cpu_pct: 50, mem_pct: 75, disk_pct: 30 });
  const partial = parseSshMetrics('cpu  1 0 1 8 0 0 0 0\nGarbage');
  assert.deepEqual(partial, { cpu_pct: null, mem_pct: null, disk_pct: null });
});

test('三云监控驱动：CPU / 内存 / 磁盘使用率、无数据为 null、无权限报错', async () => {
  const cloud = makeFakeCloud({ noMonitorAks: ['LTAIDenied0001', 'AKIDDenied0001', 'AKLTDenied0001'], metricGaps: ['memory_usedutilization', 'MemUsage', 'MemoryUsedUtilization'] });
  const orch = new CloudOrchestrator({ fetchImpl: cloud.fetch });
  const creds: Array<[CloudCreds, string]> = [
    [{ credentialId: 'm-ali', provider: 'aliyun', ak: 'LTAIMetric00001', sk: 'AliMetricSecret01' }, 'cn-hongkong'],
    [{ credentialId: 'm-tx', provider: 'tencent', ak: 'AKIDMetric00001', sk: 'TxMetricSecret001' }, 'ap-hongkong'],
    [{ credentialId: 'm-volc', provider: 'volcengine', ak: 'AKLTMetric00001', sk: 'VolcMetricSecret1' }, 'cn-hongkong'],
  ];
  for (const [c, region] of creds) {
    const m = await orch.metrics(c, region, 'i-test0001');
    assert.equal(m.cpu_pct, 12.5, `${c.provider} cpu`);
    assert.equal(m.mem_pct, null, `${c.provider} 云监控无内存数据时为 null，不伪造`);
    assert.equal(m.disk_pct, 55, `${c.provider} disk (多挂载点取最高 / 最近值)`);
    assert.equal(m.note, undefined);
  }
  const ali = cloud.calls.find((c) => c.action === 'DescribeMetricLast')!;
  assert.equal(ali.params.Namespace, 'acs_ecs_dashboard');
  assert.deepEqual(JSON.parse(ali.params.Dimensions), [{ instanceId: 'i-test0001' }]);
  const tx = cloud.calls.find((c) => c.action === 'GetMonitorData')!;
  assert.equal(tx.params.Namespace, 'QCE/CVM');
  assert.equal(tx.headers['X-TC-Region'], 'ap-hongkong');
  const vc = cloud.calls.find((c) => c.action === 'GetMetricData')!;
  assert.equal(vc.params.Namespace, 'VCM_ECS');
  for (const c of cloud.calls) assert.ok(!c.url.includes('MetricSecret'), 'SecretKey 不得出现在请求中');

  // 子账号没有监控读权限：三项全部失败时抛出原因
  await assert.rejects(orch.metrics({ credentialId: 'd1', provider: 'aliyun', ak: 'LTAIDenied0001', sk: 'AliDeniedSecret01' }, 'cn-hongkong', 'i-x'), /NoPermission/);
  await assert.rejects(orch.metrics({ credentialId: 'd2', provider: 'tencent', ak: 'AKIDDenied0001', sk: 'TxDeniedSecret0001' }, 'ap-hongkong', 'ins-x'), /UnauthorizedOperation/);
  await assert.rejects(orch.metrics({ credentialId: 'd3', provider: 'volcengine', ak: 'AKLTDenied0001', sk: 'VolcDeniedSecret01' }, 'cn-hongkong', 'i-x'), /AccessDenied/);
});

test('节点监控页：竞价节点走云监控 API，常态节点走 SSH 采集，缺权限时给出原因', async () => {
  const cloud = makeFakeCloud();
  const ssh = makeFakeSsh();
  const t = await startController({ fetch: cloud.fetch, ssh: ssh.runner });
  try {
    const cred = await t.call<CredentialView>('/credentials', {
      method: 'POST',
      body: JSON.stringify({ provider: 'aliyun', default_region: 'cn-hongkong', access_key: 'LTAIMon000002', secret_key: 'AliMonSecret0002' }),
    });
    const spot = await t.call<{ nodes: NodePublicView[] }>('/nodes/spot', {
      method: 'POST',
      body: JSON.stringify({ credential_id: cred.data.id, region: 'cn-hongkong', count: 1, protocol: 'vless-reality', ttl_seconds: 3600, max_budget_cny: 10, name_prefix: 'Mon' }),
    });
    const spotNode = spot.data.nodes[0];
    cloud.bootAll();
    t.controller.billing.markForSync(spotNode.id);
    await t.controller.billing.tick();
    await t.call('/nodes/static', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Mon-Static',
        provider: 'tencent',
        ip: STATIC_IP,
        ssh_private_key: '-----BEGIN OPENSSH PRIVATE KEY-----\nuserProvidedKeyMaterial\n-----END OPENSSH PRIVATE KEY-----',
        protocol: 'vless-reality',
      }),
    });

    const before = (await t.call<MetricsSnapshot>('/metrics')).data;
    assert.equal(before.nodes.length, 2);
    assert.ok(before.nodes.every((n) => n.latest === null && n.history.length === 0), '未采集前没有数据');

    const snap = (await t.call<MetricsSnapshot>('/metrics/refresh', { method: 'POST' })).data;
    const s = snap.nodes.find((n) => n.node_id === spotNode.id)!;
    assert.equal(s.source, 'cloud');
    assert.equal(s.latest?.cpu_pct, 12.5);
    assert.equal(s.latest?.disk_pct, 55);
    assert.equal(s.error, undefined);
    const st = snap.nodes.find((n) => n.mode === 'static')!;
    assert.equal(st.source, 'ssh');
    assert.deepEqual([st.latest?.cpu_pct, st.latest?.mem_pct, st.latest?.disk_pct], [50, 75, 30]);
    assert.ok(ssh.scripts.some((x) => x.script.includes('/proc/stat') && x.host === STATIC_IP));

    // 再采一次：历史累加，且不会因为一次失败丢掉旧数据
    await t.call('/metrics/refresh', { method: 'POST' });
    const again = (await t.call<MetricsSnapshot>('/metrics')).data.nodes.find((n) => n.node_id === spotNode.id)!;
    assert.equal(again.history.length, 2);

    // 销毁后不再出现
    await t.call(`/nodes/${spotNode.id}/scuttle`, { method: 'POST' });
    assert.equal((await t.call<MetricsSnapshot>('/metrics')).data.nodes.length, 1);
  } finally {
    t.close();
    fs.rmSync(t.tmpDir, { recursive: true, force: true });
  }
});

test('节点监控页：竞价节点云监控缺内存 / 磁盘时用 SSH 补采，CPU 仍取云监控', async () => {
  const cloud = makeFakeCloud({ metricGaps: ['memory_usedutilization', 'diskusage_utilization'] });
  const ssh = makeFakeSsh();
  const t = await startController({ fetch: cloud.fetch, ssh: ssh.runner });
  try {
    const cred = await t.call<CredentialView>('/credentials', {
      method: 'POST',
      body: JSON.stringify({ provider: 'aliyun', default_region: 'cn-hongkong', access_key: 'LTAIMon000003', secret_key: 'AliMonSecret0003' }),
    });
    const spot = await t.call<{ nodes: NodePublicView[] }>('/nodes/spot', {
      method: 'POST',
      body: JSON.stringify({ credential_id: cred.data.id, region: 'cn-hongkong', count: 1, protocol: 'vless-reality', ttl_seconds: 3600, max_budget_cny: 10, name_prefix: 'Fill' }),
    });
    cloud.bootAll();
    t.controller.billing.markForSync(spot.data.nodes[0].id);
    await t.controller.billing.tick();
    const n = (await t.call<MetricsSnapshot>('/metrics/refresh', { method: 'POST' })).data.nodes[0];
    assert.equal(n.source, 'cloud+ssh');
    assert.deepEqual([n.latest?.cpu_pct, n.latest?.mem_pct, n.latest?.disk_pct], [12.5, 75, 30]);
    assert.equal(n.error, undefined);
  } finally {
    t.close();
    fs.rmSync(t.tmpDir, { recursive: true, force: true });
  }
});

test('阿里云：节点就绪时静默安装一次云监控插件，失败不影响节点', async () => {
  const cloud = makeFakeCloud({ noAgentAks: ['LTAIAgentDeny01'] });
  const t = await startController({ fetch: cloud.fetch });
  try {
    const mk = async (ak: string, sk: string) => {
      const cred = await t.call<CredentialView>('/credentials', {
        method: 'POST',
        body: JSON.stringify({ provider: 'aliyun', default_region: 'cn-hongkong', access_key: ak, secret_key: sk }),
      });
      const r = await t.call<{ nodes: NodePublicView[] }>('/nodes/spot', {
        method: 'POST',
        body: JSON.stringify({ credential_id: cred.data.id, region: 'cn-hongkong', count: 1, protocol: 'vless-reality', ttl_seconds: 3600, max_budget_cny: 10, name_prefix: 'Agent' }),
      });
      return r.data.nodes[0];
    };
    const ok = await mk('LTAIAgentOk0001', 'AliAgentSecret001');
    const denied = await mk('LTAIAgentDeny01', 'AliAgentSecret002');
    assert.equal(cloud.calls.filter((c) => c.action === 'InstallMonitoringAgent').length, 0, '节点就绪前不调用');

    cloud.bootAll();
    for (const n of [ok, denied]) t.controller.billing.markForSync(n.id);
    await t.controller.billing.tick();
    await new Promise((r) => setTimeout(r, 50));

    const calls = cloud.calls.filter((c) => c.action === 'InstallMonitoringAgent');
    assert.equal(calls.length, 2, '每个节点一次');
    assert.ok(calls.some((c) => c.params['InstanceIds.1'] === ok.cloud_instance_id));
    const list = (await t.call<{ nodes: NodePublicView[] }>('/nodes')).data.nodes;
    assert.ok(list.every((n) => n.status === 'running'), '无权限也不影响节点');

    await t.controller.billing.tick();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(cloud.calls.filter((c) => c.action === 'InstallMonitoringAgent').length, 2, '不会重复安装');
  } finally {
    t.close();
    fs.rmSync(t.tmpDir, { recursive: true, force: true });
  }
});

test('界面语言：中英文案表的 key 与占位符完全一致', () => {
  const { 'zh-CN': zh, en } = tables();
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), '两种语言的 key 集合必须相同');
  const placeholders = (s: string): string[] => (s.match(/\{\w+\}/g) ?? []).sort();
  for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
    assert.ok(zh[key].length > 0 && en[key].length > 0, `${key} 不能为空`);
    assert.ok(!/[\u4e00-\u9fff]/.test(en[key]) || key === 'lang.zh', `${key} 的英文文案不应残留中文`);
    assert.deepEqual(placeholders(en[key]), placeholders(zh[key]), `${key} 的占位符不一致`);
  }
  for (const key of ['theme.dark', 'launch.heading', 'nav.tasks']) assert.ok(!/[\u4e00-\u9fff]/.test(en[key]));
  for (const key of ['theme.dark', 'launch.heading', 'nav.tasks']) assert.ok(/[\u4e00-\u9fff]/.test(zh[key]));
});

test('界面语言：跟随系统时中文系统用中文，其余回退英文；手动指定优先', () => {
  assert.deepEqual(LANG_PREFS, ['system', 'zh-CN', 'en']);
  assert.equal(resolveLang('system', 'zh-CN'), 'zh-CN');
  assert.equal(resolveLang('system', 'zh-Hant-TW'), 'zh-CN');
  assert.equal(resolveLang('system', 'zh'), 'zh-CN');
  assert.equal(resolveLang('system', 'en-US'), 'en');
  assert.equal(resolveLang('system', 'ja-JP'), 'en');
  assert.equal(resolveLang('system', undefined), 'en');
  assert.equal(resolveLang('zh-CN', 'en-US'), 'zh-CN');
  assert.equal(resolveLang('en', 'zh-CN'), 'en');
  assert.equal(parsePref('en'), 'en');
  assert.equal(parsePref('zh-CN'), 'zh-CN');
  assert.equal(parsePref('system'), 'system');
  assert.equal(parsePref('xx'), 'system');
  assert.equal(parsePref(null), 'system');
});

test('界面语言：t() 插值、冒号随语言变化、切换后即时生效', () => {
  setLang('zh-CN');
  assert.equal(getLang(), 'zh-CN');
  assert.equal(localeOf(getLang()), 'zh-CN');
  assert.equal(tr('nav.tasks'), '竞价节点');
  assert.equal(tr('launch.buttonOne', { n: 1 }), '拉起 1 台节点');
  assert.equal(tr('toast.scuttleAllPartial', { n: 2, m: 1, error: 'boom' }), '已销毁 2 个节点；1 个云端释放失败已保留：boom');

  setLang('en');
  assert.equal(getLang(), 'en');
  assert.equal(localeOf(getLang()), 'en-US');
  assert.equal(tr('nav.tasks'), 'Spot nodes');
  assert.equal(tr('launch.buttonOne', { n: 1 }), 'Launch 1 node');
  assert.equal(tr('launch.buttonMany', { n: 3 }), 'Launch 3 nodes');
  assert.equal(tr('toast.scuttleAllPartial', { n: 2, m: 1, error: 'boom' }), 'Destroyed 2 nodes; 1 kept because their cloud release failed: boom');
  assert.equal(tr('brand.sub', { version: 'v0.4.0' }), 'v0.4.0');

  // 未提供的占位符原样保留，不会变成 undefined
  assert.equal(tr('region.live'), 'Live · {n}');
  setLang('zh-CN');
});

test('皮肤：清单、文案与 CSS 定义保持一致', () => {
  const css = fs.readFileSync(new URL('../renderer/styles.css', import.meta.url), 'utf8');
  const { 'zh-CN': zh, en } = tables();
  assert.deepEqual(Object.keys(THEME_LABEL_KEYS).sort(), [...THEMES].sort(), '每个皮肤都要有文案 key');
  for (const id of THEMES) {
    assert.ok(THEME_LABEL_KEYS[id] in zh && THEME_LABEL_KEYS[id] in en, `${id} 缺少中英文文案`);
    if (id === 'system') continue;
    assert.ok(id in THEME_TONES, `${id} 缺少明暗基调`);
    assert.ok(css.includes(`[data-theme='${id}']`), `styles.css 缺少皮肤 ${id} 的原色定义`);
  }
  assert.deepEqual(Object.keys(THEME_TONES).sort(), THEMES.filter((id) => id !== 'system').sort());
});

test('皮肤：旧偏好值继续有效，未知值回退为跟随系统，跟随系统按明暗选皮肤', () => {
  for (const old of ['system', 'dark', 'light']) assert.equal(parseTheme(old), old);
  assert.equal(parseTheme('ginkgo'), 'ginkgo');
  assert.equal(parseTheme(null), 'system');
  assert.equal(parseTheme('my-skin'), 'system');
  assert.equal(resolveSkin('system', true), 'light');
  assert.equal(resolveSkin('system', false), 'dark');
  assert.equal(resolveSkin('hall', false), 'hall');
});

test('独立二进制：路径解析按真实可执行文件位置推导，开发态按源码布局', () => {
  // 1. 开发 / 普通 Node 运行：按 moduleDir 所在的 dist 布局推导（期望值用 path.resolve 构造，Windows 上是盘符路径）
  const dev = resolveAppPaths({ execPath: '/usr/local/bin/node', moduleDir: '/repo/dist/main', standalone: false, homedir: '/home/u' });
  assert.equal(dev.rendererDir, path.resolve('/repo/dist/renderer'));
  assert.equal(dev.dataDir, path.resolve('/repo/.noship-chamber'));

  // 2. 独立二进制 + 便携布局：可执行文件旁边有 renderer/ 时优先用它
  const portableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noship-paths-'));
  fs.mkdirSync(path.join(portableDir, 'renderer'));
  const portable = resolveAppPaths({ execPath: path.join(portableDir, 'noship'), moduleDir: '/$bunfs/root/dist/cli', standalone: true, homedir: '/home/u' });
  assert.equal(portable.rendererDir, path.join(portableDir, 'renderer'));
  assert.equal(portable.dataDir, path.join(portableDir, '.noship-chamber'));
  fs.rmSync(portableDir, { recursive: true, force: true });

  // 3. 独立二进制 + 仓库 dist 布局：可执行文件在 bin/ 子目录，网页在上一级的 renderer/
  const distRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'noship-dist-'));
  const binDir = path.join(distRoot, 'bin');
  fs.mkdirSync(binDir);
  fs.mkdirSync(path.join(distRoot, 'renderer'));
  const distLayout = resolveAppPaths({ execPath: path.join(binDir, 'noship'), moduleDir: '/$bunfs/root/dist/cli', standalone: true, homedir: '/home/u' });
  assert.equal(distLayout.rendererDir, path.join(distRoot, 'renderer'));
  fs.rmSync(distRoot, { recursive: true, force: true });

  // 4. macOS .app 包内：网页取 Resources 里的载荷，数据目录放 Application Support
  const appBundle = resolveAppPaths({
    execPath: '/Applications/No-Ship.app/Contents/MacOS/NoShipCore',
    moduleDir: '/$bunfs/root/dist/main',
    standalone: true,
    homedir: '/Users/x',
  });
  assert.equal(appBundle.rendererDir, path.resolve('/Applications/No-Ship.app/Contents/Resources/app/renderer'));
  assert.equal(appBundle.dataDir, path.join('/Users/x', 'Library', 'Application Support', 'No-Ship'));
  assert.ok(appBundle.insideAppBundle);

  // 5. 环境变量永远最优先
  const envCase = resolveAppPaths({
    execPath: '/usr/local/bin/node',
    moduleDir: '/repo/dist/main',
    standalone: false,
    homedir: '/home/u',
    env: { NOSHIP_DATA_DIR: '/d', NOSHIP_RENDERER_DIR: '/r' },
  });
  assert.equal(envCase.rendererDir, '/r');
  assert.equal(envCase.dataDir, '/d');
});

test('独立二进制：识别 bun build --compile 形态（Bun.isStandaloneExecutable 优先，虚拟路径特征兜底）', () => {
  const noFlag = null;
  // macOS / Linux 的虚拟根是 /$bunfs/root，Windows 是 B:\~BUN\root
  assert.ok(isStandaloneExecutable(['bun', '/$bunfs/root/dist/cli/index.js', 'status'], { bun: '1.4.5' }, noFlag));
  assert.ok(isStandaloneExecutable(['bun', 'B:\\~BUN\\root\\dist\\cli\\index.js', 'status'], { bun: '1.4.5' }, noFlag));
  assert.ok(isStandaloneExecutable(['bun', '/repo/dist/cli/index.js', 'status'], { bun: '1.4.5' }, { isStandaloneExecutable: true }), '标记优先于路径');
  assert.ok(!isStandaloneExecutable(['bun', '/$bunfs/root/dist/cli/index.js', 'status'], { bun: '1.4.5' }, { isStandaloneExecutable: false }), 'bun run 普通脚本不判为独立二进制');
  assert.ok(!isStandaloneExecutable(['bun', '/$bunfs/root/dist/cli/index.js', 'status'], {}), '非 bun 运行时不判为独立二进制');
  assert.ok(!isStandaloneExecutable(['node', '/repo/dist/cli/index.js', 'status'], { bun: '1.4.5' }, noFlag), '普通脚本路径不判为独立二进制');
  assert.ok(!isStandaloneExecutable(['bun', '/$bunfs/root/dist/cli/index.js', 'status'], {}, null), '非 bun 运行时即使路径像虚拟根也不判为独立二进制');
});

test('Windows 图标：多尺寸 ICO 的每帧都是 32 位 BGRA DIB，偏移与长度自洽', () => {
  const ico = renderIco();
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4);
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  assert.equal(count, sizes.length);
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16;
    const size = sizes[i];
    assert.equal(ico[entry] === 0 ? 256 : ico[entry], size);
    assert.equal(ico[entry + 1] === 0 ? 256 : ico[entry + 1], size);
    assert.equal(ico.readUInt16LE(entry + 4), 1);
    assert.equal(ico.readUInt16LE(entry + 6), 32);
    const bytes = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    const maskBytes = Math.floor((size + 31) / 32) * 4 * size;
    assert.equal(bytes, 40 + size * size * 4 + maskBytes);
    assert.ok(offset + bytes <= ico.length);
    assert.equal(ico.readUInt32LE(offset), 40);
    assert.equal(ico.readInt32LE(offset + 4), size);
    assert.equal(ico.readInt32LE(offset + 8), size * 2);
    assert.equal(ico.readUInt16LE(offset + 14), 32);
  }
});

test('Windows 桌面壳：csproj / manifest / App.config 的 XML 注释不含 --，且所有注释都正常闭合', () => {
  const files = ['NoShip.csproj', 'app.manifest', 'App.config'];
  for (const file of files) {
    const xml = fs.readFileSync(new URL(`../../scripts/windows/${file}`, import.meta.url), 'utf8');
    const opens = xml.match(/<!--/g) ?? [];
    const comments = xml.match(/<!--[\s\S]*?-->/g) ?? [];
    assert.equal(comments.length, opens.length, `${file} 存在未闭合的 XML 注释`);
    for (const comment of comments) {
      const body = comment.slice(4, -3);
      assert.ok(!body.includes('--'), `${file} 的 XML 注释不能包含 --（MSBuild 会报 MSB4025）: ${comment.slice(0, 60)}`);
    }
  }
});
