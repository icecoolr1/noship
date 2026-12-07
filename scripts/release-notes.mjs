// 发布正文生成器：由 .github/workflows/release.yml 调用，也可本机运行。
// 用法：TAG=v<版本> node scripts/release-notes.mjs
// 作用：
//   1. 校验 TAG 与 package.json 的 version 一致（防打错 tag）。
//   2. 从两份 CHANGELOG 抽取对应版本小节，拼出 release 正文（含免责声明与要求）。
//   3. 计算 dist/release/No-Ship-<版本>-macos-arm64.zip 的 SHA-256 写入正文与 sha.txt。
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

const zip = `dist/release/No-Ship-${ver}-macos-arm64.zip`;
if (!fs.existsSync(zip)) {
  console.error(`missing ${zip}; run: node scripts/build.mjs --release`);
  process.exit(1);
}
const sha = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');

const body = [
  'Early pre-release. Still has known bugs; interfaces and data formats may change. macOS (Apple Silicon) only; Windows and Linux are not verified.',
  '早期预发布版本，仍有已知 bug。仅支持 macOS（Apple Silicon）；Windows / Linux 未验证。',
  '',
  pick('CHANGELOG.md'),
  '',
  pick('CHANGELOG.zh-CN.md'),
  '',
  '**Requirements / 要求**',
  '- No additional runtime required — the app bundles its own standalone core. / 无需安装任何额外运行时，客户端已内嵌独立核心二进制。',
  '- Ad-hoc signed, not notarized. First launch: right-click -> Open, or `xattr -dr com.apple.quarantine /Applications/No-Ship.app`',
  '  仅 ad-hoc 签名、未公证，首次启动请右键「打开」或执行上述 xattr 命令。',
  '',
  '**Disclaimer / 免责声明**: For communication and learning only. Do not use for commercial purposes or in violation of the laws of any country or region. 仅用作交流学习，请勿用于商业行为或违反各国法律。',
  '',
  `SHA-256: \`${sha}\``,
  '',
  'Full changelog: https://github.com/icecoolr1/noship/blob/main/CHANGELOG.md',
  '',
].join('\n');

fs.writeFileSync('release-body.md', body);
fs.writeFileSync('sha.txt', `${sha}\n`);
console.log(`release body written (${body.length} chars), sha256: ${sha}`);
