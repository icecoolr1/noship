// 发布正文生成器：由 .github/workflows/release.yml 调用，也可本机运行。
// 用法：TAG=v<版本> node scripts/release-notes.mjs
// 作用：
//   1. 校验 TAG 与 package.json 的 version 一致（防打错 tag）。
//   2. 从两份 CHANGELOG 抽取对应版本小节，拼出 release 正文（含免责声明；不再附安装要求）。
//   3. 计算 dist/release/No-Ship-<版本>-*.zip（macOS / Windows，存在哪个算哪个）的 SHA-256 写入正文与 sha.txt。
// 产物：release-body.md、sha.txt
import fs from 'node:fs';
import crypto from 'node:crypto';

const tag = process.env.TAG;
if (!/^v[\dA-Za-z.]+$/.test(tag ?? '')) {
  console.error(`bad TAG: ${JSON.stringify(tag)}, expected like v0.5.0`);
  process.exit(1);
}
const ver = tag.replace(/^v/, '');

const pkgVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
if (pkgVersion !== ver) {
  console.error(`tag ${tag} does not match package.json version ${pkgVersion}`);
  process.exit(1);
}

const pick = (file) => {
  const s = fs.readFileSync(file, 'utf8');
  const m = s.match(new RegExp(`^## \\[${ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\][^\\n]*\\n([\\s\\S]*?)(?=^## \\[)`, 'm'));
  if (!m) {
    console.error(`no [${ver}] section in ${file}`);
    process.exit(1);
  }
  return m[1].trim();
};

const releaseDir = 'dist/release';
const assetPattern = new RegExp(`^No-Ship-${ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-.+\\.zip$`);
const assets = fs.existsSync(releaseDir) ? fs.readdirSync(releaseDir).filter((f) => assetPattern.test(f)).sort() : [];
if (assets.length === 0) {
  console.error(`missing No-Ship-${ver}-*.zip in ${releaseDir}; run: node scripts/build.mjs --release`);
  process.exit(1);
}
const sums = assets.map((file) => ({
  file,
  sha: crypto.createHash('sha256').update(fs.readFileSync(`${releaseDir}/${file}`)).digest('hex'),
}));

const body = [
  'Early pre-release. Still has known bugs; interfaces and data formats may change. Desktop clients are provided for macOS (Apple Silicon) and Windows (x64); the Windows client is smoke-tested in CI but has not been verified on real machines yet. Linux is not verified.',
  '早期预发布版本，仍有已知 bug。桌面客户端提供 macOS（Apple Silicon）与 Windows（x64）；Windows 客户端已在 CI 冒烟验证，但尚未在真实机器上验证。Linux 未验证。',
  '',
  pick('CHANGELOG.md'),
  '',
  pick('CHANGELOG.zh-CN.md'),
  '',
  '**Disclaimer / 免责声明**: For communication and learning only. Do not use for commercial purposes or in violation of the laws of any country or region. 仅用作交流学习，请勿用于商业行为或违反各国法律。',
  '',
  '**SHA-256**:',
  ...sums.map((s) => `- \`${s.file}\`: \`${s.sha}\``),
  '',
  'Full changelog: https://github.com/icecoolr1/noship/blob/main/CHANGELOG.md',
  '',
].join('\n');

fs.writeFileSync('release-body.md', body);
fs.writeFileSync('sha.txt', sums.map((s) => `${s.sha}  ${s.file}`).join('\n') + '\n');
console.log(`release body written (${body.length} chars)`);
for (const s of sums) console.log(`sha256 ${s.file}: ${s.sha}`);
