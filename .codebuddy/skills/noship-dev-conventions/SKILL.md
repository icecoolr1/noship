---
name: noship-dev-conventions
description: This skill should be used whenever working on the No-Ship repository's source code or git history — writing commit messages, committing or pushing changes, fixing bugs, adding features, bumping versions, creating tags or GitHub releases, or opening GitHub issues. It enforces Conventional Commits, issue-first rules for fix/feat, and the tag + release flow.
---

# No-Ship 项目开发规范

在本仓库（https://github.com/icecoolr1/noship）提交、推送、发版时必须遵守以下规范。

## 1. 提交信息：约定式提交

以 [Conventional Commits 1.0.0（中文）](https://www.conventionalcommits.org/zh-hans/v1.0.0/) 为准。

```
<类型>[可选 范围][!]: <描述>

[可选 正文]

[可选 脚注]
```

规则要点：
- 类型必须有，后接可选范围 `(scope)`、可选感叹号（半角 !）、半角冒号和空格，再接描述。例：`fix(vault): ...`、`feat(cli)!: ...`。
- 新功能用 `feat`，修复 bug 用 `fix`。其他类型：`build`、`chore`、`ci`、`docs`、`style`、`refactor`、`perf`、`test`、`revert`。
- 正文与描述之间空一行；脚注与正文之间空一行；脚注格式为 `Token: 值` 或 `Token #编号`，token 用 `-` 连接（`BREAKING CHANGE` 例外）。
- 破坏性变更：在类型（或范围）后紧跟半角感叹号，或在脚注写 `BREAKING CHANGE: <说明>`（必须大写）。
- 一个提交只表达一种类型；改动涉及多种类型时拆成多个提交。
- 范围用名词，对应代码模块，例如：`vault`、`cloud`、`acme`、`subscription`、`clash`、`renderer`、`cli`、`tray`、`build`、`docs`。
- 描述简短、祈使语气、不加句号。中文或英文均可，同一个提交内保持一致。

### 提交前检查
- 运行 `npm test`，必须全部通过。
- 提交内容中不得出现：AK/SK、token（如 `ghp_…`）、私钥、节点公网 IP、本机绝对路径（如 `/Users/<用户名>/…`）、`.noship-chamber/` 或其中文件。用 `git diff --cached` 复核。
- 作者信息使用本仓库的本地 git 配置（`icecoolr1 <qq987286912@163.com>`），不要使用公司或其他邮箱。
- 不要改写已推送的历史（不 force push），除非用户明确要求。

## 2. fix / feat 必须先有 GitHub issue

只要提交类型是 `fix` 或 `feat`（包括带感叹号标记破坏性变更的），**先**在 https://github.com/icecoolr1/noship/issues 创建 issue，再提交代码。

- `fix` 的 issue 说明 bug：现象、复现步骤、期望行为、实际行为、环境（macOS 版本、Node 版本、No-Ship 版本、云厂商 / 地域，如相关）、必要的日志（先去掉密钥和 IP）。标签 `bug`。
- `feat` 的 issue 说明功能：背景 / 动机、方案、验收标准、不在范围内的内容。标签 `enhancement`。
- 提交的脚注用 `Closes #<编号>` 关联（只是相关、不应自动关闭时用 `Refs #<编号>`）。
- issue 标题与提交描述保持对应，便于生成 CHANGELOG。
- 其他类型（`docs`、`chore`、`refactor`、`test` 等）不强制 issue；若带感叹号或 `BREAKING CHANGE`，同样先建 issue 说明影响。

创建 issue 需要 GitHub token（本机没有 `gh`）。向用户索取一个对本仓库有 Issues 与 Contents 读写权限的 fine-grained token，只在单条命令的环境变量中使用，**不写入任何文件、不进入 git、不回显**，用完 `unset`，并提醒用户事后撤销该 token。

```bash
curl -sS -X POST -H "Authorization: Bearer $GH_T" -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/icecoolr1/noship/issues -d @/tmp/issue.json
```

## 3. fix / feat 必须同步发版：tag + release

`fix` / `feat`（以及任何 `BREAKING CHANGE`）合入后，必须同步打 tag 并发布 GitHub release。`docs`、`chore`、`ci`、`style`、`refactor`、`perf`、`test`、`build` 默认不发版，除非用户要求。

### 版本号与 tag 命名

[约定式提交 1.0.0-beta.4](https://www.conventionalcommits.org/zh-hans/v1.0.0-beta.4/) 只规定了提交类型与语义化版本的对应关系，**没有规定 tag 的文字格式**，因此本项目约定 tag 为 `v<MAJOR>.<MINOR>.<PATCH>`（与已发布的 `v0.0.1` 一致）：

| 提交 | 版本位 | 例 |
| --- | --- | --- |
| `fix` | PATCH +1 | `v0.0.1` → `v0.0.2` |
| `feat` | MINOR +1，PATCH 归零 | `v0.0.2` → `v0.1.0` |
| `BREAKING CHANGE` / 类型后带感叹号 | MAJOR +1，其余归零 | `v0.1.0` → `v1.0.0` |

- 同一批发布中取最高的一级。
- 变为 `1.0.0` 意味着宣布稳定版，**必须先问用户确认**，不要自行升到 1.0.0。
- 项目仍处于早期阶段时，release 勾选 pre-release；何时去掉由用户决定。

### 发版步骤

1. 在 `package.json` 修改 `version`；同步修改 `src/main/server.ts` 中状态接口的版本字符串（形如 `0.0.1-ixian`）。
2. 更新 `CHANGELOG.md` 与 `CHANGELOG.zh-CN.md`：把 `[Unreleased]` 内容归入新版本小节（Added / Changed / Fixed / Removed，写明对应 issue 编号），更新底部对比链接。
3. 运行 `npm test`，全部通过。
4. 提交发版提交：`chore(release): v<版本>`。
5. 创建带注释的 tag 并推送：
   ```bash
   git tag -a v<版本> -m "v<版本>"
   git push origin main
   git push origin v<版本>
   ```
   本仓库已为 SSH 配置专用密钥（`core.sshCommand`），无需额外参数。
6. 构建发布包：`npm run pack:mac`，产物在 `dist/release/No-Ship-<版本>-macos-arm64.zip`。构建后用 `npm run build` 恢复开发构建。校验包内不含本机路径与金库文件，并计算 `shasum -a 256`。
7. 通过 GitHub API 创建 release（`tag_name` 为 `v<版本>`，正文取自 CHANGELOG 对应小节，附 SHA-256 与免责声明，未稳定时 `prerelease: true`），再上传 zip 资源。
8. 验证：release 页面可访问、资源状态为 `uploaded`、对应 issue 已关闭或已评论发布版本。

只发布 macOS 版本；Windows / Linux 未经验证，不发布。

## 4. 对外操作与安全

- 推送、创建 tag、创建 release、创建 issue 都是对外写操作。本规范已授权 `fix` / `feat` 触发上述流程，但缺少 token 或认证失败时必须向用户索取，不得绕过或猜测。
- 不得把 token、AK/SK、私钥写入文件、提交信息、issue、release 说明或日志。
- 拉起或销毁云节点会真实扣费，任何测试之外的真实云操作都需用户确认。
- README 与 CHANGELOG 中保留「仅用作交流学习，请勿用于商业行为或违反各国法律」的免责声明，不得删除。
