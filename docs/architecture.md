# Baton — 架构设计与 MVP 蓝图

> **核心定位**：**Baton** 是一款具备 ChatGPT / Antigravity 桌面端克制审美、面向重度 Coding 的 **Tauri 2 本地桌面端**。不转卖 Token，直接复用本机 **ChatGPT（Codex）** 与 **Antigravity（ACP）** 订阅，核心体验是：**单会话内每条消息自由指派任意模型接力，以及任意历史节点一键换模型重跑并三方对比 Diff。**

---

## 1. 关键架构拍板与取舍

| 决策项 | 架构选型 | 核心理由 |
| :--- | :--- | :--- |
| **桌面架构** | **Tauri 2（薄 Rust 壳）+ TypeScript/Node 本地编排 Sidecar** | 兼具 Tauri 轻量原生窗口与低内存优势，同时用 TS 共享前后端 Schema；可直接对照 T3 Code 里的 `codex` / `acp` 协议定义快速落地，未来扩展 Claude Code SDK 也零成本。（注：因 `codex app-server` 与 `agy acp` 均为纯 stdio JSON-RPC，协议边界独立于语言。） |
| **状态编排** | **轻量串行状态机 + SQLite (WAL)** | 借鉴 T3 Code 的「纯决策 + 持久化状态 + 异步副作用 + 高频输出内存旁路」，不引入全栈 Effect，用原生 TS + Zod + SQLite（Node 24 原生 `node:sqlite` 或 `better-sqlite3`）保持核心清晰克制。 |
| **数据模型** | **Branching Turn Tree（步进树）** | 会话从第一天就不是线性数组，而是绑定不可变 Git Checkpoint 的树状节点——同一节点可挂多个模型重跑变体。 |
| **重跑隔离** | **Phase 1 原地 Checkpoint 切换 → Phase 2 临时 Worktree 并发** | Phase 1 避开 `node_modules` / `.venv` / 端口冲突，快速闭环；Phase 2 借助临时 Worktree + macOS APFS `cp -c`（CoW 零空间克隆）实现主目录零打扰并发重跑。两者产出均为标准 Git Ref，UI 层零改动。 |
| **边界做减法** | **砍掉重型生态包袱** | 第一版不做 Mobile、Hosted Web、Relay 中继、多用户鉴权、Workflow 集群、内置浏览器、十余个小众 Provider，全部精力聚焦在 **消息级切模型 + 节点重跑 Diff 对比** 的极致体验。 |

---

## 2. 系统整体架构

```mermaid
flowchart TB
  subgraph TauriApp["Baton · Tauri 2 原生桌面端"]
    RustShell["Rust 壳 (窗口 / 托盘 / 全局快捷键 / 原生对话框 / Sidecar 托管)"]
    UI["React + Vite + Tailwind + @pierre/diffs (ChatGPT/Antigravity 极简交互)"]
  end

  subgraph Core["Baton 本地编排内核 (TypeScript Sidecar · localhost WS/HTTP)"]
    Orch["Turn Tree Orchestrator (按 Thread 串行锁 + 状态机)"]
    Pool["Warm Session Pool (1 Thread -> N 活跃 Harness 进程, LRU 保活)"]
    Handoff["Delta Handoff Engine (水位线增量摘要 + Git Diff Stat 注入)"]
    GitCkpt["Git Checkpoint Engine (隔离 GIT_INDEX_FILE + 隐藏 Refs + 三方 Diff)"]
    OutHub["CommandOutputHub (高频终端输出内存旁路 + 100ms 节流)"]
    MiniMcp["Mini Local MCP Server (仅 2 工具: get_turn_detail / get_turn_diff)"]
    DB[("SQLite WAL (projects / threads / turn_nodes / turn_items / sessions)")]
  end

  subgraph Harnesses["本地已登录 Coding Harness (纯 stdio JSON-RPC 2.0)"]
    Codex["codex app-server (复用 ChatGPT Plus/Pro 订阅 · 多模型/Reasoning)"]
    Agy["agy acp (复用 Antigravity Google 订阅 · Gemini/Claude/GPT)"]
  end

  RustShell -->|生命周期拉起/退出清理| Core
  UI <-->|Typed WebSocket / HTTP| Orch
  UI <-->|按需订阅命令输出| OutHub
  Orch --> DB
  Orch --> GitCkpt
  Orch --> Handoff --> Pool
  Pool <-->|stdio JSON-RPC| Codex
  Pool <-->|stdio ACP JSON-RPC| Agy
  Codex & Agy -->|高频输出旁路| OutHub
  Codex & Agy -.->|按需回查早期细节| MiniMcp --> DB & GitCkpt
```

---

## 3. 核心数据模型：Branching Turn Tree

每个对话线程（`Thread`）是一棵按 Turn 生长的树，**任意节点都可以长出多个兄弟变体（不同模型/Harness 在同一代码快照上的竞争实现）**：

```mermaid
flowchart LR
  C0["C0 (初始快照)"] --> T1["Turn 1 · Antigravity (Gemini) -> C1"]
  T1 --> T2["Turn 2 · Codex (GPT-5.4) -> C2"]
  T2 --> T3A["Turn 3a · Codex (GPT-5.4) -> C3a"]
  T2 --> T3B["Turn 3b · Antigravity (Claude) -> C3b (重跑变体)"]
  T3B -->|用户采纳 3b| T4["Turn 4 · Codex (GPT-5.4) -> C4"]
```

### SQLite 核心表结构（WAL 模式）

```sql
-- 项目（对应一个本地 Git 仓库）
CREATE TABLE projects (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  root_path       TEXT NOT NULL UNIQUE,
  created_at      INTEGER NOT NULL
);

-- 会话线程（可选绑定独立 Worktree）
CREATE TABLE threads (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  title               TEXT NOT NULL,
  cwd                 TEXT NOT NULL,         -- 主仓库或 Worktree 路径
  worktree_branch     TEXT,                  -- 若使用 Worktree 则记录分支名
  initial_checkpoint  TEXT,                  -- C0 隐藏 Git Ref
  active_leaf_turn_id TEXT,                  -- 当前主时间线末尾节点
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

-- 树状 Turn 节点（核心表：同 parent_turn_id 下的多条记录即为同一节点的候选变体）
CREATE TABLE turn_nodes (
  id                    TEXT PRIMARY KEY,
  thread_id             TEXT NOT NULL REFERENCES threads(id),
  parent_turn_id        TEXT REFERENCES turn_nodes(id),  -- NULL 表示首轮
  variant_group_id      TEXT NOT NULL,                   -- 同一轮重跑变体共享组 ID
  is_active_variant     INTEGER NOT NULL DEFAULT 1,      -- 该组中当前被采纳的变体
  prompt_text           TEXT NOT NULL,
  attachments_json      TEXT NOT NULL DEFAULT '[]',
  harness_kind          TEXT NOT NULL,                   -- 'codex' | 'antigravity'
  model_id              TEXT NOT NULL,
  model_options_json    TEXT NOT NULL DEFAULT '{}',      -- reasoning effort / thinking 等
  runtime_mode          TEXT NOT NULL DEFAULT 'supervised',
  status                TEXT NOT NULL,                   -- 'running'|'completed'|'failed'|'interrupted'
  base_checkpoint_ref   TEXT,                            -- 执行前快照 (继承父节点 after)
  after_checkpoint_ref  TEXT,                            -- 执行后隐藏 Git Ref
  diff_stat_json        TEXT,                            -- 缓存 { filesChanged, additions, deletions, files[] }
  native_thread_id      TEXT,                            -- 该节点落盘时的底层会话 ID
  native_turn_id        TEXT,                            -- Codex 原生 turnId (用于精确 Fork)
  error_message         TEXT,
  started_at            INTEGER NOT NULL,
  completed_at          INTEGER
);

-- 归一化时间线条目（用于渲染、搜索与 Delta Handoff 抽样）
CREATE TABLE turn_items (
  id              TEXT PRIMARY KEY,
  turn_id         TEXT NOT NULL REFERENCES turn_nodes(id),
  seq             INTEGER NOT NULL,
  kind            TEXT NOT NULL,   -- 'assistant_text'|'reasoning'|'command'|'file_change'|'tool'|'approval'|'question'|'plan'
  status          TEXT NOT NULL,   -- 'running'|'completed'|'failed'|'cancelled'
  payload_json    TEXT NOT NULL,   -- 结构化内容（长命令输出截断存摘要，全量按需）
  created_at      INTEGER NOT NULL
);

-- 每个分支上各 Harness 的底层 Session 映射与水位线
CREATE TABLE harness_sessions (
  id                 TEXT PRIMARY KEY,
  thread_id          TEXT NOT NULL REFERENCES threads(id),
  branch_anchor_id   TEXT NOT NULL, -- 关联的分支路径指纹，防止跨变体串味
  harness_kind       TEXT NOT NULL, -- 'codex' | 'antigravity'
  native_session_id  TEXT NOT NULL,
  last_seen_turn_id  TEXT REFERENCES turn_nodes(id),
  updated_at         INTEGER NOT NULL
);
```

---

## 4. 双 Harness 协议接入规范

两大首批目标全部是**纯本地二进制 + stdio JSON-RPC 2.0（换行分隔 JSONL）**，无需任何第三方云端中转（本机已验证 `codex-cli 0.170.0` 与 `agy 1.5.18`）：

### 4.1 ChatGPT（`codex app-server`）
- **启动与登录复用**：直接复用用户本机 `codex login` 认证（默认读取 `~/.codex`，或按实例指定 `CODEX_HOME`），启动命令 `codex app-server`。
- **核心 RPC 方法链**：
  - 握手与探测：`initialize` → `initialized` → `account/read` / `model/list`
  - 线程控制：`thread/start`、`thread/resume`、`thread/fork`（支持从指定 Turn 原生分叉）、`thread/revert`
  - **跨模型上下文原生注入**：**`thread/inject_items`** —— 直接将 Antigravity 产生的增量消息作为结构化 `user`/`assistant` 条目注入 Codex 线程，无需硬拼进用户 Prompt 文本。
  - 执行与流式控制：`turn/start`、`turn/steer`、`turn/interrupt`
  - 服务端下行事件：`item/agentMessage/delta`、`item/reasoning/*`、`item/commandExecution/outputDelta`（走内存旁路 `CommandOutputHub`）、`item/fileChange/patchUpdated`、`turn/completed`
  - 交互审批回调：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/tool/requestUserInput`

### 4.2 Antigravity（`agy acp`）
- **启动与登录复用**：启动 `agy acp --gemini-dir <dir> --app-data-dir antigravity-acp`，复用本机 Google 登录态（自动获取账号下所有可用模型，包括 Gemini / Claude / GPT 及 Thinking 等级）。
- **核心 ACP RPC 方法链**：
  - 握手：`initialize`
  - 会话控制：`session/new`、`session/load` / `session/resume`、`session/set_model`、`session/set_mode`
  - 执行与取消：`session/prompt`、`session/cancel`
  - 服务端下行事件：`session/update`（归一化文本增量、工具调用状态、Plan 更新）
  - 交互审批回调：`session/request_permission`、`elicitation/create`
- **关键协议坑点（来自 T3 Code 源码验证）**：
  1. Antigravity 的**用户提问（Ask Question）**会复用 `session/request_permission` 通道，需通过 `toolCall.toolCallId.startsWith("interaction_")` 与普通权限审批区分（参考 `/Users/zsh/workbench/github/t3code/apps/server/src/provider/acp/AntigravityProtocol.ts`）。
  2. ACP 协议不支持原生 `thread/fork` 且单进程单会话；回滚或节点分叉重跑时，通过开启新 ACP Session + 注入截至父节点的上下文实现。

### 4.3 极简统一抽象接口（`HarnessDriver`）

```ts
export interface HarnessCapabilities {
  readonly supportsNativeFork: boolean;           // Codex: true,  Antigravity: false
  readonly supportsNativeInjectItems: boolean;    // Codex: true,  Antigravity: false
  readonly supportsActiveSteer: boolean;          // Codex: true,  Antigravity: false
  readonly supportsMultiThreadPerProc: boolean;   // Codex: true,  Antigravity: false
  readonly supportsInSessionModelSwitch: boolean; // Both: true
}

export interface HarnessDriver {
  readonly kind: "codex" | "antigravity";
  readonly capabilities: HarnessCapabilities;

  probe(): Promise<{ available: boolean; signedIn: boolean; models: ModelInfo[] }>;
  openSession(input: { cwd: string; mcpServerUrl: string; resumeNativeId?: string }): Promise<HarnessSession>;
}

export interface HarnessSession {
  readonly nativeSessionId: string;
  setModel(modelId: string, options?: Record<string, unknown>): Promise<void>;
  setRuntimeMode(mode: "supervised" | "auto" | "full_access"): Promise<void>;
  injectHistory?(items: CanonicalHistoryItem[]): Promise<void>; // Codex 原生走 thread/inject_items
  forkFromTurn?(nativeTurnId: string): Promise<HarnessSession>; // Codex 原生走 thread/fork
  startTurn(input: { prompt: string; attachments: Attachment[]; inlineContext?: string }): AsyncIterable<NormalizedEvent>;
  respondApproval(requestId: string, decision: ApprovalDecision): Promise<void>;
  respondUserInput(requestId: string, answers: Record<string, string[]>): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}
```

---

## 5. 杀手级机制一：热会话池 + 水位线 Delta Handoff

为消除“每条消息换模型”的延迟和上下文割裂，Baton 采用 **1 Thread → N 活跃进程池（LRU 保活 15 分钟）** + **按路径水位线增量交接**：

```mermaid
sequenceDiagram
  participant U as 用户
  participant O as Baton Orchestrator
  participant A as Antigravity (agy acp)
  participant C as Codex (codex app-server)
  participant G as Git Checkpoint

  U->>O: Turn 1 (选 Antigravity)
  O->>G: 抓基线 C0
  O->>A: session/prompt (原生首轮)
  A-->>O: 流式输出 + 改文件
  O->>G: 抓快照 C1, 算 diff(C0..C1)
  Note over A: 保持热连接, lastSeen = T1

  U->>O: Turn 2 (切 Codex)
  O->>O: 计算 Codex 缺失增量: [T1] + diffStat(C0..C1)
  O->>C: thread/start + thread/inject_items(T1增量)
  O->>C: turn/start (用户 Turn 2 指令)
  C-->>O: 流式输出 + 改文件
  O->>G: 抓快照 C2, 算 diff(C1..C2)
  Note over C: 保持热连接, lastSeen = T2

  U->>O: Turn 3 (切回 Antigravity)
  O->>O: 命中热池! 仅抽增量 (T1..T2] = [T2] + diffStat(C1..C2)
  O->>A: session/prompt ([Delta Context of T2] + Turn 3 指令)
  A-->>O: 零冷启动, 带着 T1 原生记忆 + T2 精确变更继续干活
  O->>G: 抓快照 C3
```

**两重保底确保上下文又准又省 Token**：
1. **代码变更实证优先**：Delta 上下文中不仅放对话结论，还放 Git Checkpoint 算出的**精确变更文件与关键 hunk 摘要**——接棒模型不会靠猜，一眼知道上一任改了哪里。
2. **超预算按需 MCP 召回**：单次交接上下文严格控制在预算内（默认 12k–16k tokens）；被省略的早期 Turn 会列出 `turnId`，并在头部提示模型如有需要可调用本地迷你 MCP 的 `get_turn_detail(turnId)` 或 `get_turn_diff(turnId)` 自取。

---

## 6. 杀手级机制二：任意节点换模型重跑 + 三方 Diff 对比

### 6.1 无侵入 Git Checkpoint（零污染主分支）
- 每次抓快照使用临时环境变量隔离，完全不触碰用户的 `.git/index` 和分支提交历史：
  - `GIT_INDEX_FILE=<tmpIndex>`（配合独立缓存 index 避免大仓库全量 rehash）
  - `GIT_OBJECT_DIRECTORY` / `GIT_QUARANTINE_PATH` 隔离临时对象
  - `git add -A` → `git write-tree` → `git commit-tree` → `git update-ref refs/baton/checkpoints/<threadId>/<turnId> <commitOid>`
- 快照 ref 不可变，随时可零开销计算任意两个节点间的 diff。

### 6.2 节点重跑与对比全流程（以在 `Turn 3a` 上点「换 Antigravity 重跑」为例）

1. **安全前置检查**：检测当前磁盘是否有用户手动修改但尚未记录的脏变更；若有，先自动拍一个隐藏快照 `refs/baton/safety/<timestamp>` 防止任何数据丢失。
2. **还原起点快照 `C2`**（`Turn 3a.base_checkpoint_ref`）：
   - *Phase 1（原地切换）*：将主工作区原子检出至 `C2`（`git read-tree --reset -u` + 清理未追踪新增文件，保留 `.gitignore` 忽略项如 `node_modules`）。
   - *Phase 2（后台并发 Worktree）*：基于 `C2` 拉起隐藏临时 Worktree，主工作区维持 `C3a` 毫发无损，可边看 `3a` 边等 `3b` 跑完。
3. **对齐目标 Harness 的上下文至 `Turn 2`**：
   - 若重跑目标是 **Codex** 且 `Turn 2` 曾跑过 Codex → 直接 `thread/fork` 从 `Turn 2` 原生分叉；否则新建线程 + `thread/inject_items([T1..T2])`。
   - 若重跑目标是 **Antigravity** → 开启新 ACP Session + 注入 `[T1..T2]` 紧凑历史与 `diff(C0..C2)`。
4. **执行 `Turn 3b` 并抓取快照 `C3b`**，挂载为 `Turn 3a` 的兄弟节点（共享 `parent_turn_id = T2` 与 `variant_group_id`）。
5. **三方 Diff 对比抽屉（基于 `@pierre/diffs`）**：
   - 视图 1：**A 方案改动** `git diff C2..C3a`
   - 视图 2：**B 方案改动** `git diff C2..C3b`
   - 视图 3：**A vs B 纯分歧视图** `git diff C3a..C3b`（过滤掉两个模型写得一样的部分，直接聚焦思路与实现差异）
6. **一键采纳（Apply & Continue）**：点击采纳 B 方案后，将主工作区恢复至 `C3b`，把 `Turn 3b` 设为该组 `is_active_variant = 1` 并推进 `threads.active_leaf_turn_id = T3b`。后续 `Turn 4` 严格沿 `T1 → T2 → T3b` 链路构造上下文，被淘汰的 `T3a` 彻底隔离出主线（但仍可随时回看或切换回来）。

---

## 7. 桌面端 UI 信息架构（ChatGPT / Antigravity 风格）

坚持**“默认态极简对话流，重度 Coding 能力按需展开”**：

- **左侧栏（240px，可一键折叠）**：项目列表 + 按项目分组的 Thread 列表（仅展示标题、运行态微光点、分支名与总变更行统计）。
- **主对话区（居中阅读列，最大宽度舒适排版）**：
  - 每条 Assistant 卡片顶部有克制的**模型身份条**：如 `Codex · GPT-5.4` 或 `Antigravity · Gemini 3`，右侧挂载两个轻入口：`+42 -11`（点击展开本步 Diff）和 `↻ 换模型重跑`。
  - 当该节点存在多个重跑变体时，卡片顶部自动浮现**变体切换胶囊**：
    `[ Codex · GPT-5.4 (+42/-11) ]` · `[ Antigravity · Gemini 3 (+28/-9) ✓ 已采纳 ]` · `[ ⚖️ 对比 Diff ]`
  - 工具调用、命令输出默认折叠为单行状态条，点击展开才实时订阅 `CommandOutputHub`；审批/提问渲染为清晰内联操作卡片。
- **底部 Composer**：类 ChatGPT/Antigravity 悬浮圆角输入框，左下角一键切换下条消息的 **Harness + 模型 + Reasoning/Thinking**（支持快捷输入 `@codex` / `@agy`），右侧支持权限模式切换、拖入/粘贴截图、`@` 搜索引用仓库文件。
- **右侧滑出抽屉（按需展开，不常驻抢占空间）**：
  - 模式 A：单步 / 整线程 Git Diff 检视器（`@pierre/diffs` + 文件树）；
  - 模式 B：**变体三方 Diff 对比视图**（支持 `vs 基准` 与 `A vs B 纯分歧` 一键切换，底部常驻「预览磁盘状态」与「采纳此方案」）。

---

## 8. 四阶段 MVP 实施路线图

| 阶段 | 周期建议 | 核心交付物 | 验收标准（可直接自用） |
| :--- | :--- | :--- | :--- |
| **M1 · 双协议核心 POC** | 第 1 周 | Monorepo 骨架 + `CodexDriver` (`codex app-server`) + `AntigravityDriver` (`agy acp`) + JSON-RPC 帧录制回放测试 | 用一条脚本在真实 Git 仓库里完成：`Turn 1 Antigravity 改代码 → Turn 2 Codex via thread/inject_items 接力 → Turn 3 回 Antigravity`，全程流式输出与审批正常。 |
| **M2 · Tauri 桌面端闭环** | 第 2 周 | Tauri 2 壳 + TS Sidecar 托管 + SQLite Turn Tree + React 极简对话流 + 审批卡片 + 隔离 Git Checkpoint 自动抓取 | 可以在原生 macOS Tauri 窗口里打开本地项目、每条消息自由切 Codex/Antigravity 写代码、点击每条消息查看真实 Diff。 |
| **M3 · 杀手功能：节点重跑对比 Diff** | 第 3 周 | Turn 变体分组 + Phase 1 原地 Checkpoint 回滚重跑 + `@pierre/diffs` 三方对比抽屉（含 `A vs B` 分歧模式）+ 一键采纳 & 安全备份 | 在任意历史消息上点「换模型重跑」，跑完瞬间对比两个模型的改法差异，点「采纳」后无缝继续下一轮对话。 |
| **M4 · 重度 Coding 打磨** | 第 4 周 | Phase 2 隐藏 Worktree 后台并发重跑 + 迷你回查 MCP（`get_turn_detail`/`get_turn_diff`）+ `CommandOutputHub` 流控 + `@` 文件引用/截图粘贴 + 快捷键 | 作为主力日常 Coding 客户端稳定狗食，切换无卡顿、无内存泄漏、无丢代码风险。 |
