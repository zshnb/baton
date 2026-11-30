# Baton

**在一条对话里，让多个 AI 编码助手接力协作。**

Baton 是一款面向 macOS 的本地 AI 编码桌面客户端，通过本机 CLI 直接连接 **Codex（ChatGPT）**、**Antigravity（Google / Gemini Enterprise）**、**Claude Code** 和 **DeepSeek Harness**。

在同一个对话和同一个本地 Git 仓库中，你可以按每条消息自由切换最擅长的模型接力写代码，也可以在任意历史节点一键换模型重跑、直观对比不同方案的代码差异，再采纳最满意的结果继续开发。

---

## 核心特性

### 单会话跨模型接力
不再需要在多个终端和客户端之间来回复制上下文。在 Baton 中，每条消息都可以自由指定不同的 Provider、模型与推理强度，或者直接在输入框使用 `@codex`、`@agy`、`@claude`、`@deepseek` 快捷指派。切换模型时，Baton 会自动移交前序对话与代码变更上下文。

### 任意节点换模型重跑与三方 Diff 对比
每一个本地轮次都会自动记录无侵入的 Git 检查点，不会污染你的分支提交历史与暂存区。
- **随时分叉重跑**：在任意历史轮次点击 **Rerun**，更换模型或微调指令，Baton 会自动回到该轮开始前的代码状态重新生成候选方案。
- **先预览，再采纳**：点击变体胶囊即可只读预览不同模型的回复与改动，确认无误后点击 **Apply to workspace** 才会切换本地工作区。
- **三方 Diff 检视**：点击 **Compare** 在抽屉中对比同组候选方案，支持 **A vs B（纯分歧视图）**、**A vs Base**、**B vs Base** 以及 **Unified / Split** 排版；顶栏 **Changes** 可随时查看整条活跃分支的累计改动。
- **手改代码保护**：切换或回退分支前，如果检测到你在编辑器里手动修改了代码，Baton 会自动创建安全备份并提供一键恢复命令；重跑失败或中断时也会自动还原，不在工作区留下半成品。

### 透明执行与顺手的工作流
- **实时过程可见**：流式查看回复、思考过程、工具步骤与命令实时输出。
- **内联审批与提问**：执行过程中的命令/文件权限审批与追问直接呈现在对话流中，并支持全局 **Auto** / **Full Access** 权限模式切换。
- **跟进消息控制**：支持运行中 **Steer**（向正在运行的 Codex 轮次即时补充指令）以及可配置的排队模式（**Queue** / **Prefer Steer** / **Off**）。
- **图片附件支持**：支持选择、粘贴或拖拽 PNG / JPEG / WebP 图片提问（单条最多 4 张，总计不超过 5 MB）。
- **克制可调的阅读体验**：支持浅色 / 深色 / 跟随系统外观，以及 **Standard / Wide / Full width** 三档消息区宽度调节。

### 打通原生客户端，数据留在本地
- **衔接原生会话**：对话右上角的 **Native sessions** 提供原生会话的继续命令。支持历史读取的 Provider 会把外部新对话同步到 Baton，并标记为 **Synced from native client**。DeepSeek ACP 支持恢复模型上下文，外部消息仍保存在 DeepSeek 的原生记录中。
- **完全本地运行**：项目、对话历史与偏好设置均存储在你的 Mac 本地，各账号凭据仍由对应官方 CLI 自行管理。

---

## 安装与开始使用

### 系统要求
- **macOS 13.5 及以上**（提供 Apple Silicon 与 Intel 安装包）
- 本机已安装 `git`
- 至少安装以下任意一个官方 CLI：
  - **Codex**（`codex`）
  - **Antigravity**（`agy`）
  - **Claude Code**（`claude`）
  - **DeepSeek Harness**（`dsh`）

### 下载安装
1. 前往 [GitHub Releases](https://github.com/zshnb/baton/releases) 下载对应芯片架构的最新版 DMG：
   - Apple Silicon（M 系列）：`Baton-<version>-macos-arm64.dmg`
   - Intel Mac：`Baton-<version>-macos-x64.dmg`
2. 打开 DMG，将 **Baton.app** 拖入「应用程序」文件夹。
3. 首次打开提示：当前安装包使用临时签名、尚未经过 Apple 公证。如 macOS 提示无法验证开发者，请在 **系统设置 → 隐私与安全性** 中手动允许打开。

### 连接 DeepSeek Harness

使用 Node.js 24.9 或更新版本安装官方 CLI：

```sh
npm install -g @deepseek-ai/dsh
```

在 DeepSeek Harness 的 **Settings → Models** 中保存 API Key，或在 `~/.dsh/.env` 中配置 `DEEPSEEK_API_KEY`。如果自定义了 Harness home，就在对应目录下配置。回到 Baton，在 **Settings → Providers → DeepSeek** 中检查连接，然后用 `@deepseek` 发送消息。 [DeepSeek Harness 官方指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/index.md)

如桌面端显示找不到 CLI，在终端运行 `command -v dsh`，将输出的绝对路径填入 **DeepSeek → CLI & Directories → CLI executable**。

### 三步上手
1. **连接你的编码助手**：点击侧栏底部的 **Settings → Providers**，选择并启用要使用的 Provider。可在 **CLI & Directories** 中自定义 CLI 路径与配置目录。DeepSeek 使用 Harness 管理的 API Key。
2. **打开项目**：点击 **Open project**（`⌘O`）选择一个本地 Git 仓库，或点击 **Create scratch repo** 创建临时仓库快速体验。
3. **开始接力与对比**：
   - 发送消息前在左下角切换 Provider / 模型，或用 `@codex`、`@agy`、`@claude`、`@deepseek` 直接路由。
   - 点击每条回复旁的变更统计查看单轮 Diff，点击右上角 **Changes** 查看整条分支的累计改动。
   - 想换个思路试试？在任意历史轮次点 **Rerun**，完成后点 **Compare** 对比差异，满意后一键 **Apply to workspace**。

---

## 常用快捷键

| 功能 | 快捷键 |
| :--- | :--- |
| 新建对话 | `⌘N` |
| 打开项目 | `⌘O` |
| 折叠 / 展开侧栏 | `⌘⇧S` |
| 打开设置 | `⌘,` |
| 发送消息 | `Enter` |
| 换行 | `Shift + Enter` |
| 关闭弹窗或菜单 | `Esc` |

---

## 数据存储与安全说明

- **本地数据库**：项目、对话树与设置保存在 `~/.baton/baton-m3.sqlite`（可通过环境变量 `BATON_DATA_DIR` 指定其他目录）。
- **无侵入 Git 检查点**：快照保存于仓库隐藏引用 `refs/baton/checkpoints/`，不修改你的分支提交历史，切换时保留 Git 暂存区与 `.gitignore` 目录，遇到可能覆盖忽略文件的路径会自动停止。
- **自动安全备份**：工作区存在未记录的手改内容时，切换前会自动备份至 `refs/baton/safety/`，通过提示里的恢复命令可将备份完整导出到新的临时目录。

---

## 本地开发与自行构建

如果你想参与开发或从源码构建，请准备 **Node.js 24+** 和 **Git**。构建 macOS 桌面端时使用官方 Node.js 24 系列的 **24.9 或更新版本**，并安装 **Xcode** 与 **Rust**。更多架构细节可参阅 [架构设计与实施路线图](docs/architecture.md)。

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
构建产物位于 `src-tauri/target/release/bundle/macos/Baton.app`（若指定了 Rust 目标三元组，则位于对应目标目录下）。

### 运行测试与命令行原型
```sh
npm run check   # TypeScript 类型检查
npm test        # 离线回放与全链路测试
npm run probe   # 探测本机 CLI 登录状态与可用模型
npm run poc     # 在临时 Git 仓库运行跨模型接力命令行演示
```

### 发布新版本
推送目标提交到 GitHub 并在 **Releases** 发布版本标签（如 `v1.0.0` 或 `v1.1.0-beta.1`）后，[GitHub Actions](.github/workflows/release.yml) 会自动运行检查与测试，构建 Apple Silicon 与 Intel 双架构 DMG，并生成中英文 `CHANGELOG.md` 附到对应 Release。
