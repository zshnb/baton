# Baton

Baton 是一个使用本地 Codex 与 Antigravity 登录态的编码助手客户端。[架构与实施路线图](docs/architecture.md)

## macOS 客户端

构建需要 Xcode、Rust 和当前 Mac 架构的官方 Node.js 24。应用包内已包含 Node、界面和本地编排服务，运行时使用本机的 Git、Codex 和 Antigravity。

```sh
npm ci
PATH="$HOME/.cargo/bin:$PATH" npm run desktop:build
```

在 `src-tauri/target/release/bundle/macos/` 打开 `Baton.app`。点击 **Open project** 后，可通过 macOS 文件夹选择器选择 Git 仓库。若显式指定 Rust 目标，目录路径会包含对应的目标三元组。该构建使用本机测试用的临时签名，分发版需配置 Developer ID 签名和公证。

## 发布 macOS 版本

把要发布的提交推送到 GitHub，然后在 **Releases** 发布版本，例如使用标签 `v0.1.0`。预发布可使用 `v0.2.0-beta.1` 这样的标签。

GitHub Actions 会运行类型检查和测试，按标签版本构建 Apple Silicon 和 Intel 的 DMG。中英文更新日志从上一个可达的版本标签之后的提交生成，首版使用完整提交历史。构建完成后，两个 DMG 和 `CHANGELOG.md` 会附到 Release，更新日志也会加到正文，并保留已有的手写说明。

DMG 使用临时签名，未经过 Apple 公证。macOS 可能要求在「系统设置 → 隐私与安全性」中手动允许打开。

在侧栏底部的 **Settings → Providers** 启用 Codex 或 Antigravity，配置 CLI 的绝对路径及配置目录，或者检查当前连接。支持 ChatGPT、个人 Google 账号和 Gemini Enterprise 的浏览器登录。Baton 保存 provider 设置，各 CLI 管理自己的认证凭据。

每条 Baton 对话会保存两个 provider 各自的原生会话 ID。重启后，Baton 会恢复原生会话，并补入该 provider 错过的 Baton 轮次。对话右上方的 **Native sessions → Open in Codex** 可以打开同一条原生会话，也可以复制 `codex resume` 或 `agy --conversation` 命令。在另一个客户端完成后再回到 Baton，避免同时向同一个原生会话发消息。完整的跨模型对话和 Diff 记录保留在 Baton。

新建 Codex 会话时，Baton 按实际目录匹配 Codex 原生接口中的项目，找到唯一匹配时会关联该项目。完成第一轮后，可以在 Codex 桌面端的 **Search chats** 里按标题查找。桌面侧栏的项目列表由 Codex 自己管理。Antigravity 会话保存在配置的 CLI 历史里，在同一目录启动 `agy` 后输入 `/resume` 即可浏览。

回到 Baton 窗口时会检查当前对话的原生历史，发送下一条消息前还会再检查一次。从外部客户端同步的用户消息和助手回复会标记为 **Synced from native client**，也会参与 Agent 交接。逐轮 Git Diff 来自 Baton 内执行时记录的快照。

如果 Codex 仍占用原生会话的写入权，但 Baton 已确认上一轮结束，发送时会自动在独立的 Codex 会话里接续同一条 Baton 对话。优先从最近完成的原生轮次分叉，无法分叉时使用 Baton 保存的近期历史。检测到原会话仍在执行，或工作区在接力准备期间发生变化时，Baton 会阻止本次发送。

## 本地界面

需要 Node.js 24、Git，以及可在终端运行且已登录的 `codex` 和 `agy`。

```sh
npm ci
npm run dev
```

打开 [本地界面](http://127.0.0.1:4173)，然后使用 **Open project** 输入本地 Git 仓库路径，或创建临时仓库。发送前可以从输入框切换模型，执行期间的审批和提问会出现在对话里。单击回复旁的变更统计可查看本轮的真实 Git Diff。

M3 使用新的 `~/.baton/baton-m3.sqlite` 保存项目、对话和设置。此前版本的 `baton.sqlite` 保留在原处，新版从空工作区开始。使用 `BATON_DATA_DIR` 可切换存储目录。构建后的本地界面可通过 `npm run build` 和 `npm run preview` 启动。

在有 checkpoint 的本地轮次上，点 **Rerun** 可选择模型并修改消息。成功的重跑会成为当前分支。点变体胶囊可只读预览回复和 Diff，点 **Apply to workspace** 才会切换到所选分支的末端。**Compare** 支持比较同组变体及其共同基线，**Changes** 可查看整条活跃分支的累计改动。

Checkpoint 保存于仓库的 `refs/baton/checkpoints/`。切换前发现工作区含额外改动时，Baton 将其保存在 `refs/baton/safety/`。提示中的恢复命令会把备份导出到一个新目录。切换保留 Git 暂存区，遇到会覆盖的忽略文件会停止。

## 命令行原型

```sh
npm run probe
npm run poc
```

`npm run probe` 列出两个 CLI 的登录状态和可选模型。`npm run poc` 使用当前登录账号，在自动创建的临时 Git 仓库里运行 Antigravity → Codex → Antigravity 三轮接力。终端会显示流式回复和审批请求。每轮验证文件改动与对话短语，并提交一次演示仓库的变更。运行后可从打印的路径检查提交。

原型默认使用各 CLI 的默认模型。可通过 `BATON_AGY_MODEL` 和 `BATON_CODEX_MODEL` 指定探测结果中的模型 ID。Antigravity 默认通过 `~/.gemini` 下的 `antigravity-cli` 配置复用登录态，自定义配置可设置 `BATON_GEMINI_DIR` 和 `BATON_AGY_APP_DATA_DIR`。

## 验证

```sh
npm run check
npm test
```

回放测试可离线执行，覆盖双向 JSON-RPC、流式输出、审批和提问、Codex 原生历史注入，以及切回 Antigravity 时的增量交接。
