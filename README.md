<p align="center">
  <a href="https://github.com/zshnb/baton/releases/latest">
    <img src="docs/assets/baton-logo.png" width="76" height="76" alt="Baton logo" />
  </a>
</p>

<h1 align="center">Baton</h1>

<p align="center">
  <a href="https://github.com/zshnb/baton"><img src="https://img.shields.io/github/stars/zshnb/baton?style=flat&amp;label=%E2%98%85&amp;color=5B46CE" alt="GitHub stars" /></a>
  <a href="https://github.com/zshnb/baton/releases/latest"><img src="https://img.shields.io/github/v/release/zshnb/baton?style=flat&amp;color=5B46CE" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/macOS_13.5%2B-Apple_Silicon_%7C_Intel-4493F8?style=flat" alt="Supported platform: macOS 13.5+ (Apple Silicon and Intel)" />
</p>

<h3 align="center">在一条对话里，让多个 AI 编码助手接力协作。</h3>

<p align="center">
  面向 macOS 的本地 AI 编码桌面端。直连本机已登录的 Codex、Antigravity、Claude Code、DeepSeek Harness 与 Pi，<br />
  不转卖 Token，按每条消息自由切换模型，任意历史节点无损重跑并三方对比 Diff。
</p>

<p align="center">
  <a href="https://github.com/zshnb/baton/releases/latest"><strong>下载 macOS 版</strong></a> &nbsp;·&nbsp;
  <a href="#核心特性">核心特性</a> &nbsp;·&nbsp;
  <a href="#安装与开始使用">快速上手</a> &nbsp;·&nbsp;
  <a href="docs/architecture.md">架构设计</a> &nbsp;·&nbsp;
  <a href="https://github.com/zshnb/baton/releases">Releases</a>
</p>

<p align="center">
  <img src="docs/assets/readme-hero.webp" width="100%" alt="Baton 桌面端主界面：同一对话中 Claude Code 与 Codex 接力协作，展示多模型重跑变体条与右侧 A vs B 三方 Diff 对比抽屉" />
</p>

Baton 用一套克制、轻量的原生桌面界面驱动你本机已安装并登录的编码 Agent。在同一个对话和同一个本地 Git 仓库里，把架构拆解交给一个模型，把实现与回归测试交给另一个模型；拿不准时，在任意轮次一键换模型重跑，看清差异再决定采纳哪一版。

## 为什么选择 Baton

- **复用你的现有订阅。** 不转卖 Token、不经第三方中转，直接通过本机官方 CLI 调用你已登录的账号与模型。
- **同一会话，按消息换模型。** 不必在多个终端和客户端之间来回复制上下文；左下角切换或直接输入 `@codex`、`@agy`、`@claude`、`@deepseek`、`@pi`，新模型可以按需查阅前序对话和代码改动。
- **无侵入 Git 检查点。** 每个本地轮次自动记录隐藏 Git 快照（`refs/baton/checkpoints/`），绝不污染你的提交历史与暂存区。
  自动快照会跳过单个超过 25 MiB 的未跟踪文件。这些文件不会出现在变更列表中，也无法通过回滚或安全备份恢复。Git 已跟踪的文件仍会记录改动。
- **先对比，再落地。** 在任意历史轮次重跑多个候选方案，先只读预览回复与改动、三方对比 Diff，确认满意后再点击 **Apply to workspace**。
- **手改代码安全网。** 切换或回退分支前若检测到你在编辑器里手动改过代码，自动创建安全备份并提供一键恢复命令；重跑失败或中断自动回滚，不在工作区留下半成品。
- **原生轻量，完全本地。** 基于 Tauri 2 构建，项目、对话树、检查点与偏好设置全部留在你的 Mac 本地。

---

## 支持的编码助手

只要本机安装并登录了对应官方 CLI，即可在 Baton 中直接驱动：

<p>
  <a href="https://developers.openai.com/codex/cli"><kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/icons/codex-dark.png" /><img src="docs/assets/icons/codex-light.png" alt="Codex" width="16" valign="middle" /></picture> Codex</kbd></a> &nbsp;
  <a href="https://antigravity.google/docs/getting-started?tab=cli"><kbd><img src="docs/assets/icons/antigravity.png" alt="Antigravity" width="16" valign="middle" /> Antigravity</kbd></a> &nbsp;
  <a href="https://docs.anthropic.com/en/docs/claude-code/overview"><kbd><img src="docs/assets/icons/claude.svg" alt="Claude Code" width="16" valign="middle" /> Claude Code</kbd></a> &nbsp;
  <a href="https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/index.md"><kbd><img src="docs/assets/icons/deepseek.png" alt="DeepSeek Harness" width="16" valign="middle" /> DeepSeek Harness</kbd></a> &nbsp;
  <a href="https://pi.dev"><kbd><img src="docs/assets/icons/pi.svg" alt="Pi" width="16" valign="middle" /> Pi</kbd></a>
</p>

---

## 核心特性

<table>
<tr>
<td width="48%" valign="middle">

### 单会话跨模型接力

在同一条对话里，每条消息都可以自由指定不同的 Provider、模型与推理强度，或直接用 `@codex`、`@agy`、`@claude`、`@deepseek`、`@pi` 快捷路由。切换模型时，Baton 提示未读轮次，新模型可按需查询历史消息、代码变更和附件。

</td>
<td width="52%">
  <img src="docs/assets/features/relay.webp" width="100%" alt="在 Claude Code 完成上一轮后，直接通过底部模型选择器切换 Codex、Antigravity、Claude Code 或 DeepSeek 接力" />
</td>
</tr>
<tr>
<td width="48%" valign="middle">

### 任意节点换模型重跑与只读预览

每个本地轮次都会自动保存无侵入 Git 检查点。在任意历史轮次点击 **Rerun** 更换模型或微调提示词，Baton 会回到该轮起点重新生成候选方案；点击顶部变体胶囊即可只读预览结果，满意后再点 **Apply to workspace** 切换本地工作区。

</td>
<td width="52%">
  <img src="docs/assets/features/rerun-preview.webp" width="100%" alt="预览 Antigravity Gemini 3.1 Pro 重跑变体，底部显示只读预览栏与 Apply to workspace 按钮" />
</td>
</tr>
<tr>
<td width="48%" valign="middle">

### 三方 Diff 对比与分支累计改动

点击变体栏的 **Compare** 打开对比抽屉，在 **A vs B（纯分歧视图）**、**A vs Base** 与 **B vs Base** 之间自由切换，支持 **Unified / Split** 排版与一键 **Apply A / Apply B**；顶栏 **Changes** 随时检视整条活跃分支的累计改动。

</td>
<td width="52%">
  <img src="docs/assets/features/compare-diff.webp" width="100%" alt="三方 Diff 抽屉对比 Codex GPT-5.4 与 Antigravity Gemini 3.1 Pro 的 A vs B 差异" />
</td>
</tr>
<tr>
<td width="48%" valign="middle">

### 透明执行、内联审批与实时介入

流式查看思考过程（**Thinking**）、工具步骤与命令输出，权限审批与追问直接呈现在对话流中。运行中支持 **Steer**（向正在运行的 Codex 或 Pi 轮次即时补充指令），以及可配置的跟进排队模式（**Queue** / **Prefer Steer** / **Off**）。

</td>
<td width="52%">
  <img src="docs/assets/features/transparent-steps.webp" width="100%" alt="展开查看模型的 Thinking 思考摘要、文件修改步骤与 npm test 实时输出" />
</td>
</tr>
<tr>
<td width="48%" valign="middle">

### 本地 CLI 统一管理与隔离会话

在 **Settings → Providers** 一站式启用、登录、检测连接与配置自定义 CLI 路径。各编码助手都使用 Baton 专用目录隔离会话。

</td>
<td width="52%">
  <img src="docs/assets/features/providers.webp" width="100%" alt="Settings → Providers 页面展示 Codex 本地 CLI 连接状态、独立配置登录与路径设置" />
</td>
</tr>
</table>

**更多开箱即用的细节：**

- **手改代码保护**：切换或回退分支前自动检测工作区未记录的手改，备份至 `refs/baton/safety/` 并给出恢复命令；重跑失败或中断时自动还原工作区。
- **文件附件**：可以选择、粘贴或拖拽任意格式的文件（单条消息不限文件数量，合计最多 1 GB）。PNG / JPEG / WebP 图片仍可直接预览，其他文件可以从会话中下载。
- **权限模式切换**：支持全局 **Auto**（遵循安全检查并按需审批）与 **Full Access** 模式切换。
- **克制可调的阅读体验**：支持浅色 / 深色 / 跟随系统外观，以及 **Standard / Wide / Full width** 三档消息区宽度调节。
- **应用内检查更新**：在 **Settings → Updates** 检查新版并阅读更新说明；签名正式版支持一键下载安装并自动重启，本地构建可直接下载对应架构 DMG。

---

## 安装与开始使用

### 系统要求

- **macOS 13.5 及以上**（提供 Apple Silicon 与 Intel 双架构安装包）
- 本机已安装 `git`
- 至少安装并配置以下任意一个官方 CLI

### 下载桌面端

前往 **[GitHub Releases](https://github.com/zshnb/baton/releases/latest)** 下载对应芯片架构的最新版 DMG：

| 平台架构 | 安装包文件名 |
| :--- | :--- |
| Apple Silicon（M 系列） | `Baton-<version>-macos-arm64.dmg` |
| Intel Mac | `Baton-<version>-macos-x64.dmg` |

打开 DMG 将 **Baton.app** 拖入「应用程序」文件夹即可使用。安装后可在 **Settings → Updates** 随时检查更新并查看更新说明。

> [!NOTE]
> 当前安装包使用临时签名、尚未经过 Apple 公证。首次打开如遇 macOS 提示无法验证开发者，请前往 **系统设置 → 隐私与安全性** 手动允许打开。

### 准备本地编码 CLI

| 编码助手 | CLI 命令 | 登录 / 配置方式 | 路由前缀 |
| :--- | :--- | :--- | :--- |
| **Codex** | `codex` | 在 Baton **Settings → Providers → Codex** 中登录（使用独立配置） | `@codex` |
| **Antigravity** | `agy` | 在 Baton **Settings → Providers → Antigravity** 中登录（支持个人 Google / Gemini Enterprise） | `@agy` |
| **Claude Code** | `claude` | 使用本机 `claude` 登录状态，支持自定义 `~/.claude` 目录 | `@claude` |
| **DeepSeek Harness** | `dsh` | 见下方安装与 API Key 配置 | `@deepseek` |
| **Pi** | `pi` | 复用 `~/.pi/agent` 登录态与模型配置，见下方说明 | `@pi` |

<details>
<summary><strong>DeepSeek Harness 安装与配置说明</strong></summary>

使用 **Node.js 24.9 或更新版本** 安装官方 CLI：

```sh
npm install -g @deepseek-ai/dsh
```

在 Baton 的 **Settings → Providers → DeepSeek → CLI & Directories** 查看会话目录，默认是 `~/.baton/provider-data/deepseek`。在该目录下的 `.env` 中配置 `DEEPSEEK_API_KEY`，再检查连接，即可用 `@deepseek` 发送消息。完整文档请参阅 [DeepSeek Harness 官方指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/index.md)。

如桌面端提示找不到 CLI，在终端运行 `command -v dsh`，将输出的绝对路径填入 **DeepSeek → CLI & Directories → CLI executable**。

</details>

<details>
<summary><strong>Pi 安装与配置说明</strong></summary>

使用 Node.js 安装官方 CLI：

```sh
npm install -g @earendil-works/pi-coding-agent
```

Pi 默认复用你本机 `~/.pi/agent` 中的认证（`pi auth login`）、自定义模型（`models.json`）、扩展与技能，同时将 Baton 对话会话隔离保存在 `~/.baton/provider-data/pi/sessions`。如需仅通过环境变量提供 API Key，也可在 `~/.baton/provider-data/pi/.env` 中配置后点击检查连接。

如桌面端提示找不到 CLI，在终端运行 `command -v pi`，将输出的绝对路径填入 **Pi → CLI & Directories → CLI executable**。

</details>

### 三步上手

1. **连接你的编码助手**：点击侧栏左下角设置按钮（`⌘,`）进入 **Settings → Providers**，启用并连接你要使用的 Provider；如需指定路径可在 **CLI & Directories** 中自定义。
2. **新建会话**：点击 **New thread**（`⌘N`）。发送第一条消息前，可以在输入框下方选择 **No project** 或已打开的项目。需要添加仓库时，点击 **Open project**（`⌘O`），也可以用 **Create scratch repo** 创建临时仓库。
3. **接力、重跑与对比**：
   - 发送消息前可以在左下角切换 Provider、模型与推理强度，也可以在消息开头输入 `@codex`、`@agy`、`@claude`、`@deepseek` 或 `@pi`，从输入框上方的列表选择模型。
   - 在项目会话的输入框里键入 `@` 和文件名或路径的片段，按 `↑` / `↓` 浏览建议，按 `Enter` 或 `Tab` 插入相对路径。
   - 点击每条回复旁的变更统计查看单轮 Diff，点击顶栏 **Changes** 查看整条活跃分支的累计改动。
   - 想换个思路试试？在任意历史轮次点 **Rerun**，完成后点 **Compare** 对比分歧，确认后一键 **Apply to workspace**。

---

## 常用快捷键

| 功能 | 快捷键 |
| :--- | :--- |
| 新建对话 | <kbd>⌘</kbd> <kbd>N</kbd> |
| 打开项目 | <kbd>⌘</kbd> <kbd>O</kbd> |
| 折叠 / 展开侧栏 | <kbd>⌘</kbd> <kbd>⇧</kbd> <kbd>S</kbd> |
| 打开设置 | <kbd>⌘</kbd> <kbd>,</kbd> |
| 发送消息 | <kbd>Enter</kbd> |
| 换行 | <kbd>Shift</kbd> + <kbd>Enter</kbd> |
| 关闭弹窗或菜单 | <kbd>Esc</kbd> |

---

## 数据存储与安全说明

- **本地数据库**：项目、对话树与偏好设置保存在 `~/.baton/baton-m3.sqlite`（可通过环境变量 `BATON_DATA_DIR` 指定其他目录），各账号凭据仍由对应官方 CLI 自行管理。
- **无侵入 Git 检查点**：快照保存于仓库隐藏引用 `refs/baton/checkpoints/`，不修改你的分支提交历史，切换时保留 Git 暂存区与 `.gitignore` 目录，遇到可能覆盖忽略文件的路径会自动停止。
- **自动安全备份**：工作区存在未记录的手改内容时，切换分支前会自动备份至 `refs/baton/safety/`，通过提示里的恢复命令可将备份完整导出到新的临时目录。
- **隔离会话目录**：Codex、Antigravity、Claude Code 和 DeepSeek 使用独立配置与会话目录；Pi 默认复用本机 `~/.pi/agent` 的登录态与模型配置，并将 Baton 会话隔离保存在 `~/.baton/provider-data/pi/sessions`。首次使用专用配置时可能需要在 **Settings → Providers** 重新登录或配置 API Key。升级后，原有 Baton 对话仍可查看和继续，旧的共享原生会话留在原来的目录。

<details>
<summary><strong>清理隔离会话目录</strong></summary>

退出 Baton 后，可以把专用目录移到废纸篓：

- Codex：`~/.baton/provider-data/codex`
- Antigravity：`~/.baton/provider-data/antigravity`
- Claude Code：`~/.baton/provider-data/claude`
- DeepSeek：`~/.baton/provider-data/deepseek`
- Pi：`~/.baton/provider-data/pi`

如设置了 `BATON_DATA_DIR`，请在对应目录下查找 `provider-data`。移走整个目录会清除其中的设置和凭据，之后可能需要重新登录。Baton 自己的聊天记录保存在单独的 SQLite 数据库中，可以在应用内逐条删除。

</details>

---

## 本地开发与自行构建

参与开发或从源码构建需要 **Node.js 24+** 与 **Git**；构建 macOS 桌面端需使用官方 Node.js 24 系列的 **24.9 或更新版本**，并安装 **Xcode** 与 **Rust**。更多架构细节请参阅 [架构设计与实施路线图](docs/architecture.md)。

### 启动本地 Web 界面

```sh
npm ci
npm run dev
```

启动后在浏览器访问 `http://127.0.0.1:4173`。生产构建可使用 `npm run build` 与 `npm run preview`。

### 从源码构建 macOS 客户端

```sh
npm ci
PATH="$HOME/.cargo/bin:$PATH" npm run desktop:build
```

构建产物位于 `src-tauri/target/release/bundle/macos/Baton.app`（指定 Rust 目标三元组时位于对应目标目录下）。

本地运行 `npm run desktop:build` 时，脚本会自动使用钥匙串中唯一可用的 Apple Development 证书，帮助 macOS 在重新构建后保留授权。首次从临时签名切换到开发证书时，可能需要重新授权一次。

如果有多张开发证书，运行 `security find-identity -v -p codesigning` 查看证书，将所选证书的 SHA-1 指纹设为环境变量 `APPLE_SIGNING_IDENTITY`。没有开发证书时默认使用临时签名，也可以显式设置 `APPLE_SIGNING_IDENTITY=-`。CI 构建跳过自动选择。

### 检查、测试与命令行原型

```sh
npm run check   # TypeScript 类型检查
npm test        # 离线回放与全链路测试
npm run probe   # 探测本机 CLI 登录状态与可用模型
npm run poc     # 在临时 Git 仓库运行跨模型接力命令行演示
```

<details>
<summary><strong>维护者发布新版本说明</strong></summary>

首次发布支持应用内更新的版本前，先生成更新签名密钥：

```sh
npx tauri signer generate --write-keys ~/.tauri/baton.key
```

在 GitHub Actions 仓库设置中配置：

- Variable `TAURI_UPDATER_PUBLIC_KEY`：公钥内容
- Secret `TAURI_SIGNING_PRIVATE_KEY`：私钥内容
- Secret `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：生成密钥时设置的密码（如有）

请妥善备份私钥，后续版本继续使用同一把密钥签名。

在 GitHub **Releases** 发布版本时，请按 [AGENTS.md](AGENTS.md) 编写面向用户的更新说明。[GitHub Actions](.github/workflows/release.yml) 会运行类型检查与测试，构建并上传 Apple Silicon 与 Intel 双架构 DMG 和签名更新包，并将 Release 正文同步为 `CHANGELOG.md` 和应用内更新说明。应用内更新检查以 GitHub 标记为 Latest 的正式版本为准。

</details>
