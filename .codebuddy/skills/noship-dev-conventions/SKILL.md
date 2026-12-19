---
name: noship-dev-conventions
description: This skill should be used whenever working on the No-Ship repository's source code or git history — writing commit messages, committing or pushing changes, fixing bugs, adding features, bumping versions, creating tags (GitHub releases are then automated by Actions), opening GitHub issues, or touching the CI workflows. It enforces Conventional Commits, issue-first rules for fix/feat, the tag-triggered release flow, and machine-specific build notes.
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
- 描述简短、祈使语气、不加句号。**提交信息（描述、正文、脚注）一律使用英文**，不使用中文。例：`fix(vault): handle empty credential file`。

### 提交前检查
- 运行 `npm test`，必须全部通过。
- 提交内容中不得出现：AK/SK、token（如 `ghp_…`）、私钥、节点公网 IP、本机绝对路径（如 `/Users/<用户名>/…`）、`.noship-chamber/` 或其中文件。用 `git diff --cached` 复核。
- 作者信息使用本仓库的本地 git 配置（当前为 `emilwang <qq987286912@163.com>`，GitHub 账号是 `icecoolr1`），不要使用公司或其他邮箱。
- 不要改写已推送的历史（不 force push），除非用户明确要求。
- fix / feat 的提交必须在功能分支上、且默认在独立 worktree 中进行，见第 2 节；提交前用 `git branch --show-current` 确认当前不在 `main`。docs / chore 等其他类型可直接在 `main` 提交。

## 2. 分支与合入：fix / feat 禁止直接进 main

`fix` / `feat`（包括带感叹号或 `BREAKING CHANGE` 的）**必须在新分支上开发，由人类合入 `main`**。AI 不得直接向 `main` 提交或推送这类改动，也不得自行合并 pull request。

- 分支从最新的 `main` 切出，命名为 `fix/<issue编号>-<简述>` 或 `feat/<issue编号>-<简述>`，简述用小写英文和连字符，例如 `fix/1-cred-cli-hint`。
- 一个分支只对应一个 issue；改动涉及多个 issue 时拆成多个分支。
- **默认使用 git worktree 开发**（见下方「worktree 模式」），不要在主工作目录里切分支开发 fix / feat。
- 开发完成后只推送该分支（`git push -u origin <分支名>`），并创建 pull request（英文）：标题与提交描述对应，正文写明 `Closes #<编号>`、改动说明与验证方式。创建 PR 同样需要 token。
- 合入由用户（人类）在 GitHub 上完成。AI 在 PR 创建后停止，告知用户 PR 链接并等待；用户确认已合入后，才继续第 4 节的发版步骤。
- 禁止对 `main` 使用 force push，也不要绕过 PR 直接 `git push origin main` 来合入 fix / feat。
- 其他类型（`docs`、`chore`、`ci`、`style`、`refactor`、`perf`、`test`、`build` 等，不含带感叹号或 `BREAKING CHANGE` 的）不受此限制：**不需要新建分支、不需要 worktree、不需要 PR、不需要 issue**，可以直接在 `main` 上提交并推送（`git push origin main`，仍禁止 force push）。纯文档、skill 说明、配置整理这类改动尤其如此。

### worktree 模式（fix / feat 默认）

主工作目录（下称「主目录」）始终停留在 `main`，每个 fix / feat 在与主目录同级的独立 worktree 里开发，这样多个任务可以并行，互不覆盖未提交的改动，也不会把别的任务的改动带进当前提交。

1. 创建（在主目录执行，先 `git fetch origin`）：
   ```bash
   git worktree add ../noship-<fix|feat><issue编号> -b <fix|feat>/<issue编号>-<简述> origin/main
   ```
   例：`git worktree add ../noship-fix2 -b fix/2-audit-lazy-search origin/main`。目录名统一为 `noship-<类型><编号>`，放在主目录的同级，不要放进仓库内部。
2. 之后该任务的所有读写、`npm test`、提交、推送都在这个 worktree 目录里进行；提交前用 `git branch --show-current` 确认分支正确，且 `git worktree list` 里没有别的任务占用同一分支。
3. 所有 worktree 共用同一份 `.git` 配置，作者信息与推送凭证（HTTPS 钥匙串）无需重新设置。
4. 每个 worktree 有独立的 `dist/` 与 `.noship-chamber/`：新 worktree 里没有任何凭证和节点，真实云操作仍需用户确认。需要手动验证界面时，不要用 `open dist/mac/No-Ship.app`（会占用你本机正在使用的 17788 端口），改用临时端口和临时数据目录：
   ```bash
   NOSHIP_ADDR=127.0.0.1:17790 NOSHIP_DATA_DIR=/tmp/ns-<任务名> node dist/main/index.js
   ```
   验证完毕停掉进程并删除临时目录。`npm test` 使用随机端口，可直接运行。
5. 不要在主目录里切换到功能分支，也不要在主目录堆放 fix / feat 的未提交改动。如果发现主目录当前不在 `main` 或有他人的未提交改动，不要擅自还原或提交，先告知用户。
6. 清理：PR 被人类合入、且发版完成后，在主目录执行 `git worktree remove ../noship-<类型><编号>`，再 `git branch -d <分支名>`（远端分支由用户在 GitHub 合入时删除，或由用户决定）。工作区里有未提交改动时 `git worktree remove` 会拒绝，不要加 `--force`，先问用户。

## 3. fix / feat 必须先有 GitHub issue

只要提交类型是 `fix` 或 `feat`（包括带感叹号标记破坏性变更的），**先**在 https://github.com/icecoolr1/noship/issues 创建 issue，再提交代码。

- **issue 的标题与正文一律使用英文**，不使用中文（pull request 的标题与正文同样使用英文）。
- `fix` 的 issue 说明 bug：现象、复现步骤、期望行为、实际行为、环境（macOS 版本、Node 版本、No-Ship 版本、云厂商 / 地域，如相关）、必要的日志（先去掉密钥和 IP）。标签 `bug`。
- `feat` 的 issue 说明功能：背景 / 动机、方案、验收标准、不在范围内的内容。标签 `enhancement`。
- 提交的脚注用 `Closes #<编号>` 关联（只是相关、不应自动关闭时用 `Refs #<编号>`）。
- issue 标题与提交描述保持对应，便于生成 CHANGELOG。
- 其他类型（`docs`、`chore`、`refactor`、`test` 等）不强制 issue；若带感叹号或 `BREAKING CHANGE`，同样先建 issue 说明影响。

创建 issue 需要 GitHub token（本机没有 `gh`）。向用户索取一个对本仓库有 Issues 与 Contents 读写权限的 token（classic 或 fine-grained 均可），只在单条命令的环境变量中使用，**不写入任何文件、不进入 git、不回显**，用完 `unset`，并提醒用户事后撤销该 token。

```bash
curl -sS -X POST -H "Authorization: Bearer $GH_T" -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/icecoolr1/noship/issues -d @/tmp/issue.json
```

## 4. fix / feat 必须同步发版：tag + release

`fix` / `feat`（以及任何 `BREAKING CHANGE`）**由人类合入 `main` 后**，必须同步打 tag 并发布 GitHub release。`docs`、`chore`、`ci`、`style`、`refactor`、`perf`、`test`、`build` 默认不发版，除非用户要求。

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

版本号与 CHANGELOG 的改动放在同一个功能分支里随 PR 一起合入，不单独直推 `main`。

在功能分支上（合入前）：
1. 在 `package.json` 修改 `version`；同步修改 `src/main/server.ts` 中状态接口的版本字符串（形如 `0.0.2`，与 `package.json` 一致，不加后缀）。
2. 更新 `CHANGELOG.md` 与 `CHANGELOG.zh-CN.md`：把 `[Unreleased]` 内容归入新版本小节（Added / Changed / Fixed / Removed，写明对应 issue 编号），更新底部对比链接。
3. 运行 `npm test`，全部通过。
4. 提交发版提交：`chore(release): v<版本>`，与功能提交一起推送分支并创建 PR，由人类合入。

人类合入 `main` 之后（在主目录执行，主目录应停留在 `main`）：
5. 拉取最新（`git checkout main && git pull`），确认 HEAD 就是合入后的提交，且 `package.json` 版本与要发布的版本一致。若主目录不在 `main` 或有未提交改动，不要强行切换，改用一个临时 worktree：`git worktree add ../noship-release origin/main --detach`，发完版再 `git worktree remove ../noship-release`。
6. 创建带注释的 tag 并只推送 tag：
   ```bash
   git tag -a v<版本> -m "v<版本>"
   git push origin v<版本>
   ```
   remote 为 HTTPS，推送凭证由 macOS 钥匙串的 credential helper 提供，无需额外参数。推送 tag 会触发发布工作流。
7. 发布由 `.github/workflows/release.yml` 自动完成：tag 推送后 macOS 与 Windows 两个构建任务并行跑构建与全量测试、校验 tag 与 `package.json` 版本一致、`npm install -g bun` 后各自用 `bun scripts/build.mjs --release` 打包（都内嵌 bun 编译的独立核心二进制，最终用户不需要 Node.js；Windows 包由 WinForms + WebView2 原生壳编译而成，需要 `setup-dotnet`），再由 publish 任务汇总两个压缩包、从两份 CHANGELOG 抽取对应小节生成正文（含每个文件的 SHA-256 与免责声明）并以 pre-release 创建 GitHub release、上传全部 zip 资源。AI 不再手工构建或用 API 上传。
8. 验证（等 Actions 跑完后）：workflow 结论为 success、release 页面可访问、资源状态为 `uploaded`、正文里 CHANGELOG 小节与 SHA-256 齐全、对应 issue 已关闭或已评论发布版本。失败时读取 job 日志定位原因，修好后重跑（重跑即可，或删掉 release 重新推 tag）。

桌面客户端发布 macOS（Apple Silicon）与 Windows（x64）包；Linux 的核心层由 `.github/workflows/ci.yml` 构建并跑测试，但不发布客户端。

## 5. 对外操作与安全

- 推送分支、创建 PR、创建 tag、创建 issue 都是对外写操作。本规范已授权 `fix` / `feat` 触发上述流程（合入 `main` 除外，必须由人类完成），但缺少 token 或认证失败时必须向用户索取，不得绕过或猜测。release 由 tag 触发的 GitHub Actions 自动创建与上传，不再手工调用 API（见第 4 节第 7 步）。
- 不得把 token、AK/SK、私钥写入文件、提交信息、issue、release 说明或日志。
- 拉起或销毁云节点会真实扣费，任何测试之外的真实云操作都需用户确认。
- README 与 CHANGELOG 中保留「仅用作交流学习，请勿用于商业行为或违反各国法律」的免责声明，不得删除。

## 6. CI 与 Actions

- `.github/workflows/ci.yml`：push 到 `main` 和所有 PR 触发，在 `macos-latest`、`ubuntu-latest`、`windows-latest` 三个系统各跑一次 `node scripts/build.mjs` + `node --test ./dist/tests/noship.test.js`。仓库零 npm 依赖，不需要 install 步骤。另有 `desktop-windows` 任务在 `windows-latest` 上用 `bun scripts/build.mjs --release` 编译 WinForms + WebView2 壳并打包，冒烟验证壳启动核心、核心随壳退出，并把 zip 作为 `No-Ship-windows-x64` artifact 上传。
- 推送任何提交到 `main`（包括 docs / ci 这类直推提交）后，应等 CI 跑完确认全绿再继续；失败时读 job 日志定位，先修再推。
- `.github/workflows/release.yml`：只在推送 `v*` tag 时触发（见第 4 节）；分支推送不应触发它。工作流里不要把 `${{ github.* }}` 写进 `run:` 命令，一律通过 `env:` 传入（防注入）；需要生成正文等逻辑时放进 `scripts/` 下的独立脚本，不要把代码内联进 YAML——YAML 双引号的转义规则和 shell/JS 不一样，曾因此产出解析失败的无效工作流。
- Linux 目前只覆盖核心层（本地服务、金库、云驱动、CLI、网页端载荷），没有桌面客户端，验证界面用 CLI 和浏览器打开 `http://127.0.0.1:17788`。Windows 桌面客户端由 `desktop-windows` 任务构建与冒烟（本机没有 Windows 工具链时，改 `scripts/windows/` 下的 C# 或 `scripts/build.mjs` 的 Windows 打包逻辑后靠 CI 验证）；Windows 上的桌面壳、托盘与 WebView2 行为尚未在真机上人工验证。

## 7. 本机开发环境注意事项

- **本机构建用 bun**（已装在 `~/.bun/bin/bun`，安装见 https://bun.sh ）：
  ```bash
  export PATH="$HOME/.bun/bin:$PATH"
  bun scripts/build.mjs                 # TS -> JS + 独立二进制 + macOS .app
  bun test ./dist/tests/noship.test.js  # 测试（node:test 语法，bun 直接兼容）
  ```
  `scripts/build.mjs` 同时兼容 node（≥22.13）与 bun：node 用 `stripTypeScriptTypes`，bun 用 `Bun.Transpiler`。这台机器没有 npm，文档里的 `npm test` 等价于上面两条命令。CI 上仍用 node 跑测试、用 bun 编译独立二进制。
- **默认 SDK 链接会失败**：`MacOSX27.0.sdk` 报 `unknown architecture arm64e.x1-macos`（空程序也复现）。构建原生客户端时显式指定可用 SDK：
  ```bash
  SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk node scripts/build.mjs
  ```
- **`node scripts/build.mjs --release` 会清掉 `dist/release/` 之外的产物，随后跑普通构建又会删掉 `dist/release/`**：发布包生成后如需保留，先 `cp` 到 `/tmp` 再做别的；release 工作流不受影响（它一次跑完）。构建出的 zip 不可复现，同一代码两次打包 SHA-256 不同。
- **沙箱会拦截 `osascript` 退出应用**（权限违例 -10004）：结束本机客户端进程用 `pgrep -f ... | xargs kill`（SIGTERM）代替 `osascript quit`。
- 本机开发构建跑在 `dist/mac/No-Ship.app`、端口 17788；验证改动时先停旧进程再 `open`，否则 `open` 只会把旧实例带到前台。
