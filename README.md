# Baton

Baton 是一个使用本地 Codex 与 Antigravity 登录态的编码助手客户端。[架构与实施路线图](docs/architecture.md)

## macOS 客户端

构建需要 Xcode、Rust 和当前 Mac 架构的官方 Node.js 24。应用包内已包含 Node、界面和本地编排服务，运行时使用本机的 Git、Codex 和 Antigravity。

```sh
npm ci
PATH="$HOME/.cargo/bin:$PATH" npm run desktop:build
```

在 `src-tauri/target/release/bundle/macos/` 打开 `Baton.app`。点击 **Open project** 后，可通过 macOS 文件夹选择器选择 Git 仓库。若显式指定 Rust 目标，目录路径会包含对应的目标三元组。该构建使用本机测试用的临时签名，分发版需配置 Developer ID 签名和公证。

在侧栏底部的 **Settings → Providers** 启用 Codex 或 Antigravity，配置 CLI 的绝对路径及配置目录，或者检查当前连接。支持 ChatGPT、个人 Google 账号和 Gemini Enterprise 的浏览器登录。Baton 保存 provider 设置，各 CLI 管理自己的认证凭据。

## 本地界面

需要 Node.js 24、Git，以及可在终端运行且已登录的 `codex` 和 `agy`。

```sh
npm ci
npm run dev
```

打开 [本地界面](http://127.0.0.1:4173)，初次访问会看到示例对话。使用 **Open project** 输入本地 Git 仓库路径，或创建临时仓库。发送前可以从输入框切换模型，执行期间的审批和提问会出现在对话里。单击回复旁的变更统计可查看本轮的真实 Git Diff。

项目、对话和 Diff 保存在 `~/.baton/baton.sqlite`。可用 `BATON_DATA_DIR` 切换存储目录。构建后的本地界面可通过 `npm run build` 和 `npm run preview` 启动。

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
