# T3 Code 核心实现原理深度剖析（参考调研）

> 参考源码本地路径：`/Users/zsh/workbench/github/t3code`（上游仓库：`pingdotgg/t3code`，MIT 协议）

## 1. 产品定位与顶层架构哲学

T3 Code 的自我定位是 **“面向 Coding Agents 的开源控制平面（Control Plane）”**，目标是成为 Claude Desktop、Codex App、Cursor Glass、Conductor 的开源替代品，核心设计哲学可以浓缩为四句话：

1. **Bring Your Own Subscriptions**：不转卖模型 Token，直接驱动宿主机上已安装、已登录的本地 CLI/SDK/ACP 编码 Agent（Claude Code、Codex、Cursor、OpenCode、Grok Build、Antigravity、Kiro、Pi、Muse Code、fx 及任意 ACP Agent）。
2. **执行留在环境（Environment-Owned Execution）**：一切执行权（Agent 进程、PTY 终端、Git/Worktree、Checkpoint、SQLite 状态、文件系统）归属运行项目的 **Environment（`apps/server`）**。Web、Desktop（Electron）、Mobile（React Native）全部只是通过鉴权 RPC 与其通信的客户端——即便 Desktop 本地打包了 server，其渲染进程依然严格遵守同一远程边界（见 `docs/internals/01_architecture.md`）。
3. **复杂度收口在 Adapter 边界**：**“Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.”**（`AGENTS.md`）。编排层只读能力声明（Capabilities），绝不写 `if (provider === "claude")` 之类的分支。
4. **全栈 Effect 化与性能无妥协**：整个后端服务、RPC 传输、SQLite 持久层、Workflow 引擎与客户端同步层高度统一在 **Effect**（`effect`、`effect/rpc`、`effect/sql`、`effect/ai`、`effect/workflow`、`@effect/atom-react`）之上，并对线缆负载、渲染帧率、冷启动与内存泄漏建立了严格的自动化回归门禁。

```mermaid
flowchart TB
  subgraph Clients["多端 UI 客户端 (Dumb UI)"]
    Web["Web App (React + Vite+ + Ghostty WASM)"]
    Desktop["Desktop (Electron 44 + 内置 Server + 预览浏览器 + SnapShot)"]
    Mobile["Mobile (React Native iOS / Android)"]
  end

  subgraph SharedClient["packages/client-runtime (跨端共享运行时)"]
    Supervisor["Connection Supervisor (唯一重试/探活所有者)"]
    AtomState["Effect Atom 状态机 + 离线缓存 + 增量流同步"]
  end

  subgraph Transport["安全传输与远程接入层"]
    Direct["Local / LAN / Tailscale / SSH Tunnel"]
    Relay["T3 Connect Relay (Clerk + DPoP Bootstrap Broker, 不进常规数据面)"]
    RpcWire["packages/contracts (Typed WebSocket RPC + HTTP + 作用域鉴权)"]
  end

  subgraph Server["apps/server (Environment 控制平面)"]
    Orch["Orchestrator (按线程 KeyedLock 串行纯决策, 无 I/O)"]
    Sink["EventSink (单事务原子提交 + publishLane 有序广播)"]
    DB[("SQLite statev2.sqlite: Events / Projections / Receipts / Outbox / FTS5")]
    Worker["EffectWorker (消费 Outbox, 执行外部副作用并回写 Command)"]
    Hub["CommandOutputHub (高频命令输出旁路流控)"]
    Mcp["Built-in HTTP MCP Server (18 Toolkits + 防提权)"]
    Wf["WorkflowEngine (effect/workflow + effect/cluster 持久化工作流)"]
    Vcs["GitVcsDriver & CheckpointStore (Worktree + 隔离隐藏 Ref 快照)"]
    Pty["TerminalManager (node-pty) & Preview/Device"]
  end

  subgraph Providers["Provider Adapter 边界 (packages/provider-*)"]
    Claude["Claude (claude-agent-sdk)"]
    Codex["Codex (effect-codex-app-server JSON-RPC)"]
    Acp["Generic ACP (effect-acp / provider-acp)"]
    Others["Cursor / OpenCode / Pi / Muse / Grok / Kiro / fx"]
  end

  Web & Desktop & Mobile --> AtomState
  AtomState --> Supervisor
  Supervisor --> Direct & Relay --> RpcWire
  RpcWire --> Orch
  Orch --> Sink
  Sink --> DB
  Sink -->|PubSub 有序推送| RpcWire
  DB -->|Outbox Claim| Worker
  Worker -->|驱动调用| Providers
  Worker -->|结果回写 Command| Orch
  Providers -->|实时事件流| Sink
  Providers -->|高频命令输出旁路| Hub --> RpcWire
  Providers <-->|反向工具调用 / 委派 / 密钥 / PR| Mcp
  Mcp --> Orch
  Wf <--> Orch
  Worker --> Vcs
```

---

## 2. 核心实现原理拆解

### 2.1 事件溯源 + Transactional Outbox 编排引擎（`orchestration-v2`）

T3 Code 经历过 V1 到 V2 的架构重写，现在的 `orchestration-v2` 将**领域决策**与**外部副作用**彻底解耦：

1. **纯决策编排器（`apps/server/src/orchestration-v2/Orchestrator.ts`）**
   - 通过 `KeyedLock` 对同一线程的命令严格串行化，读取当前 Projection 状态后**纯粹计算要产生的 Domain Events 和 Outbox Effects，绝不做任何外部 I/O**（不调 Provider、不碰 Git、不发网络请求）。
   - 命令被 ACK 仅代表**“意图已持久化提交”**，不代表 Provider 已经开始或完成执行；借助 `CommandReceiptStore` 实现所有命令的重试幂等性。
2. **原子提交与有序广播（`apps/server/src/orchestration-v2/EventSink.ts`）**
   - 在**单个 SQLite 事务**内同时写入 5 类数据：事件日志（`EventStore`）、读模型投影（`ProjectionStore`，作为单一事实来源）、命令回执（`CommandReceiptStore`）、副作用发件箱（`EffectOutbox`）、条目位置索引（`TurnItemPositionStore`）。
   - **并发与顺序保障**：`commitThenPublishNow` 利用 `Semaphore.make(1)` (`publishLane`) 配合 `Effect.uninterruptibleMask`，确保事务提交顺序与向内存 `PubSub` 广播事件的顺序严格一致——彻底杜绝并发写入导致的客户端事件序列号乱序丢失。
   - **写入合批与乐观锁**：面对高速流式输出的 Provider 事件，通过 `withProviderBatch` 合并为批量事务降低 SQLite 写放大；并提供 `writeIfRunCurrent`、`writeIfProviderThreadOwner`、`guardUserInputCancellations` 等条件写入，防止过期事件覆盖用户刚提交的审批回答或新轮次状态。
   - **有界事件留存**：事件日志只保留有限的重放窗口（不追求全量历史重算 Projection），持久化 Projection 即为权威状态。
3. **分道串行 Outbox 与崩溃恢复（`EffectOutbox.ts` / `EffectWorker.ts`）**
   - `EffectOutbox` 在 SQL 层实现了**按线程串行化的 Effect Lane**：同一线程里如果一个 effect 正在运行或处于退避重试期，后续 effect 必须排队（例如防止新 turn 抢在挂起的 checkpoint rollback 之前执行）；同时把 `thread-title.generate` 拆到独立并发道并限制全局并发数，不阻塞主任务。
   - **进程丢失语义分离**：
     - `PROCESS_BOUND_EFFECT_TYPES`（`provider-turn.start`、`steer`、`interrupt`、`runtime-request.respond` 等）：绑定旧子进程内存态，服务端崩溃重启后直接取消退休，绝不盲目重放。
     - `REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS`（`provider-runtime.continue`、`checkpoint.capture`、`provider-thread.rollback`、资源清理等）：崩溃恢复后可安全重入队。
4. **高频输出旁路与背压流控（`CommandOutputHub.ts`）**
   - 命令执行的实时 stdout/stderr (`command_output.delta`) **完全绕过 EventStore 和 SQLite**，直接流向内存中的 `CommandOutputHub`（最多缓存 64 个活跃命令 tail）。
   - 客户端只有展开某条命令卡片时才按需订阅；默认以 **100ms 节流推送增量 `append`**，若慢消费者积压超过 **16KB**，自动切换为 **500ms 间隔的整块 tail `replace`**。

---

### 2.2 多 Provider 抽象与跨 Agent 便携上下文交接

T3 Code 把所有编码 Agent 的差异隔离在 `packages/provider-core/src/server/ProviderAdapter.ts` 背后：

| 集成形态 | 代表 Provider | 底层通信机制 | 关键设计约束 |
| :--- | :--- | :--- | :--- |
| **原生 SDK Adapter** | Claude Code (`ClaudeProvider.ts`) | `@anthropic-ai/claude-agent-sdk` (`query` + 自定义 spawn 钩子 & `envTrampoline`) | 独立 `ProviderInstanceId` 隔离多账号环境，剥离未配置的环境凭证 |
| **专用协议 Adapter** | Codex (`CodexProvider.ts` + `effect-codex-app-server`) | 启动 `codex app-server` 子进程，通过 Effect 封装的双向 stdio JSON-RPC 驱动 | 支持原生 thread resume/fork/rollback/`inject_items`、模型选项、用量额度探测 |
| **通用标准 ACP** | Grok / Antigravity / Kiro / fx / 社区注册表 (`effect-acp` + `provider-acp`) | 标准 **Agent Client Protocol (ACP)** | **严格遵守规范**，不在共享 ACP 适配器中为非第一方 Agent 写 vendor hack；缺的能力由编排层通过 Capabilities 优雅降级 |
| **独立包 Adapter** | Cursor / OpenCode / Pi / Muse (`packages/provider-*`) | 各自 SDK 或 RPC（`packages/provider-pi` 为官方最小参考实现） | 服务端只依赖 `provider-core` 与 `ProviderHost`，客户端定义保持浏览器/RN 安全 |

**关键工程亮点：**

- **诚实能力与权限不伪造（`docs/internals/03_providers.md`）**：Adapter 只声明底层协议真实支持的能力，绝不通过自动点击批准来伪造权限模式；所有适配器行为要求用真实 Provider 录制的协议回放 Fixture 端到端跑过真实 Orchestrator 和 Projection 来验证。
- **跨 Agent / 跨模型切换的“便携式上下文交接”（`ContextHandoffService.ts`、`ContextHandoffDelivery.ts`、`handoffBudget.ts`）**：
  1. 优先调用新 Provider 的 `injectHistory`（如 Codex 的 `thread/inject_items`）进行原生结构化历史注入；
  2. 若不支持，自动退化为 `inline` 模式，依据目标模型的上下文窗口计算安全字节预算：`window - nativeUsed - currentInput - workReserve`；
  3. 优先保留**最新一条用户消息、最新一条助手消息、首条用户消息**，再由新到旧贪婪填充完整条目；
  4. 被预算截断省略的早期条目会列出 `Omitted item IDs` 和明确的 MCP 召回指令（`t3_thread_read`），让新 Agent 按需翻阅早期细节。

---

### 2.3 无侵入 Git Checkpointing、Worktree 与原子回滚

1. **隐藏 Ref + 隔离 Git 对象区（`apps/server/src/vcs/GitVcsDriver.ts`、`CheckpointService.ts`）**
   - 所有快照保存在隐藏引用 `refs/t3/orchestration-v2/checkpoints/<scopeHash>/ordinal/<n>` 下，绝不在用户当前分支产生多余 commit。
   - 快照抓取时通过环境变量设置完全隔离的临时空间：`GIT_INDEX_FILE`、`GIT_OBJECT_DIRECTORY`、`GIT_QUARANTINE_PATH`、`GIT_ALTERNATE_OBJECT_DIRECTORIES` 以及独立的 `lfs.storage`，快照成功后才原子 publish 对象。
2. **增量 Stat 缓存优化（`apps/server/src/vcs/checkpointCaptureIndex.ts`）**
   - 在 Git 公共目录 `.git/t3-checkpoint-indexes/` 中为每个 Checkpoint Scope 缓存上次抓取的 scratch index，并结合 Git 配置与各级 `.gitattributes` 的 stat 指纹校验有效性，利用 `git diff-tree` 同步差异避免大仓库下每轮全量 rehash。
3. **里程碑解耦与对话/文件协同回滚**
   - Provider Turn 结束即标记 Run 为 `completed`，随后在线程 Effect Lane 上异步执行 `checkpoint.capture`；编排决策层在捕获完成前仍视其为 `waiting`，确保后续操作严格排队。
   - 回滚前先校验底层 Provider 是否支持回滚会话，并对所有关联仓库预拍恢复前快照，确保多仓库恢复的 All-or-None 原子性。

---

### 2.4 双向 MCP 闭环与持久化 Workflow 引擎

1. **内置 HTTP MCP Server（`apps/server/src/mcp/McpHttpServer.ts`、`McpToolAccess.ts`）**
   - 暴露 18 个工具集（`orchestrator`、`thread`、`worktree`、`pullRequests`、`issues`、`workflow`、`preview`、`device`、`html` 等），支持 `delegate_task` 跨 Agent 委派、`t3_thread_transfer` fork/merge_back、`request_secret` 私密卡片采集密钥不进上下文、`t3_submit_output` 结构化输出。
   - `McpToolAccess` 用私有 `unique symbol` + 自定义 lint 规则强制每个工具声明访问级别，并结合 `DispatchModeLimit` 确保子 Agent 和外部客户端无法提权。
2. **持久化工作流引擎（`apps/server/src/workflows/WorkflowEngine.ts`）**
   - 构建在 `effect/workflow` + `effect/cluster`（`ClusterWorkflowEngine` + `SingleRunner` + `DurableDeferred`）之上，支持版本化、Webhook 去重、Cron 触发、并发池及断点续传。

---

### 2.5 Remote-First 安全架构与跨端同步

- **零数据面 Relay（`docs/internals/06_t3-connect.md`）**：T3 Connect Relay 仅作为受信任 Broker 配合 DPoP 密钥绑定签发一次性 bootstrap 凭证，常规 HTTP/WS 流量直连宿主机隧道。
- **跨端共享运行时与 Wire Budget（`packages/client-runtime`、`ThreadStream.ts`）**：Web / Desktop / Mobile 共享单一连接监督者（`supervisor.ts`）与 Effect `Atom` 状态机；断线重连优先增量 replay，缺失超过 128 条或 1MB 自动降级为有界快照，剥离原始工具大输出体。

---

### 2.6 极致性能工程与前沿技术选型

- **前端编译与防泄漏（`docs/internals/10_web-ui.md`）**：`vite-plus` + React Compiler 100% 强制覆盖，禁用手写 `useMemo`/`useCallback`，大型长生命周期组件使用 `useStableCallback` 防止 V8 共享闭包链内存泄漏。
- **重型组件与原生工具（`native/`）**：终端采用编译为 WASM 的 **Ghostty VT 引擎（`libghostty-vt`）**；Diff/文件树/列表/搜索采用 `@pierre/diffs`、`@pierre/trees`、`@legendapp/list`、`@ff-labs/fff-node`；配 Rust `resource-monitor`、Wayland 截屏工具及 Swift `apple-speech` / `transcribe-cpp` 离线语音。

---

## 3. 对 Baton 的核心借鉴与取舍

- **直接吸收**：按线程串行状态机 + SQLite 事务、高频输出内存旁路（`CommandOutputHub`）、隔离 `GIT_INDEX_FILE` + 隐藏 Ref 快照、Codex `thread/inject_items` & `thread/fork` 协议能力、Antigravity `agy acp` 接入与 `interaction_` 坑点规避、迷你 MCP 按需历史回查、`@pierre/diffs` 渲染器。
- **果断做减法**：砍掉多端三外壳、Relay/DPoP/Peer Link、企业级 Policy、Workflow 集群、全栈 Effect 重度心智负担与 10+ 厂商维护成本。
