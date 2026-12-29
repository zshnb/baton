import type { ContextUsage, HarnessDriver, Probe, TurnEvent } from "@baton/harness";
import type { DisplayImageType, ImageType } from "./images.ts";

export type Provider = HarnessDriver["kind"];
export const providerIds = ["codex", "antigravity", "claude", "deepseek", "pi"] as const satisfies readonly Provider[];
export const providerName: Record<Provider, string> = { codex: "Codex", antigravity: "Antigravity", claude: "Claude Code", deepseek: "DeepSeek", pi: "Pi" };
export const providerExecutable: Record<Provider, string> = { codex: "codex", antigravity: "agy", claude: "claude", deepseek: "dsh", pi: "pi" };
export type SkillScope = "project" | "provider" | "native" | "user" | "system";
export type Skill = { name: string; description: string; scope: SkillScope; path: string };
export type SkillProviderState = "auto" | "linked" | "copied" | "off";
export type ManagedSkill = {
  dirName: string;
  name: string;
  description: string;
  path: string;
  directory: string;
  symlinkTarget?: string;
  providers: Record<Provider, SkillProviderState>;
  shadowedBy: { provider: Provider; scope: "project" | "provider"; path: string }[];
};
export type ExternalSkill = {
  name: string;
  description: string;
  scope: SkillScope;
  provider?: Provider;
  path: string;
  directory: string;
  dirName: string;
  adoptable: boolean;
};
export type SkillsManageResponse = {
  sharedDir: string;
  defaultSharedDir: string;
  autoProviders: Provider[];
  providerDirs: Record<Provider, string>;
  skills: ManagedSkill[];
  externalSkills: ExternalSkill[];
};
export type SkillPreviewResponse = {
  path: string;
  content: string;
  truncated: boolean;
  entries: { name: string; kind: "file" | "dir" }[];
};
export type McpTransport = "stdio" | "http";
export type McpServerConfig =
  | {
    transport: "stdio";
    command: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    timeoutSeconds?: number;
    extras?: Record<string, unknown>;
  }
  | {
    transport: "http";
    url: string;
    headers?: Record<string, string>;
    bearerTokenEnvVar?: string;
    timeoutSeconds?: number;
    extras?: Record<string, unknown>;
  };
export type McpSyncStatus = "synced" | "pending" | "drifted" | "disabled" | "unsupported";
export type McpProviderBinding = {
  provider: Provider;
  enabled: boolean;
  override?: McpServerConfig | null;
  status: McpSyncStatus;
  unsupportedReason?: string;
  lastSyncedAt?: number | null;
  nativePresent: boolean;
  nativeConfig?: McpServerConfig | null;
  targetFile: string;
};
export type ManagedMcpServer = {
  id: string;
  name: string;
  config: McpServerConfig;
  updatedAt: number;
  bindings: Record<Provider, McpProviderBinding>;
};
export type UnmanagedMcpServer = {
  name: string;
  providers: {
    provider: Provider;
    config: McpServerConfig;
    targetFile: string;
    readonly?: boolean;
  }[];
};
export type McpServersResponse = {
  servers: ManagedMcpServer[];
  unmanaged: UnmanagedMcpServer[];
  providerFiles: Record<Provider, string>;
};
export type McpProbeState = "connected" | "needs-auth" | "error" | "unavailable";
export type McpProbeServerResult = {
  name: string;
  status: McpProbeState;
  tools: number;
  toolNames?: string[];
  resources?: number;
  error?: string;
  authMode?: string;
};
export type McpProviderProbeResult = {
  provider: Provider;
  checkedAt: number;
  error?: string;
  servers: Record<string, McpProbeServerResult>;
};
export type McpProbeResponse = Partial<Record<Provider, McpProviderProbeResult>>;
export type McpOAuthState =
  | { status: "idle" | "succeeded" | "cancelled" }
  | { status: "waiting"; url?: string }
  | { status: "failed"; error: string };
export const queueModes = ["queue", "steer", "off"] as const;
export type QueueMode = typeof queueModes[number];
export const conversationWidths = ["standard", "wide", "full"] as const;
export type ConversationWidth = typeof conversationWidths[number];
export type PublicRelease = {
  version: string;
  notes?: string;
  url: string;
  downloadUrl?: string;
};
export type Project = { id: string; name: string; path: string; branch: string };
export type Thread = { id: string; projectId: string | null; title: string; lastActivityAt?: number; activeLeafTurnId?: string | null; initialCheckpoint?: string | null; workspacePath?: string };
export type NativeSessionRecord = {
  threadId: string;
  provider: Provider;
  profile: string;
  nativeSessionId: string;
  throughTurnId: string | null;
  branchAnchorId?: string;
};
export type NativeSessionSummary = {
  id: string;
  provider: Provider;
  index: number;
  label: string;
  turnCount: number;
  lastTurnId: string;
  lastUsedAt: number;
  active: boolean;
  model?: string;
  contextUsage?: ContextUsage;
};
export type Change = { path: string; additions: number; deletions: number; patch: string; binary: boolean; status?: "A" | "M" | "D" };
export type Activity = { label: string; kind: "command" | "file_change" | "tool" | "plan"; detail?: string; files?: string[]; activityId?: string; commandId?: string };
export type CommandOutput = { text: string; truncated: boolean; finished: boolean };
export type CommandOutputFrame = CommandOutput & { mode: "append" | "replace" };
export const maxCommandTail = 16_384;
export type SteeredMessage = { id: string; prompt: string; createdAt: number; answerOffset?: number };
export type Interaction = Extract<TurnEvent, { kind: "approval" | "question" }>;
export type ImageAttachment = { id: string; name: string; mimeType: ImageType };
export type AssistantImage = { id: string; name: string; mimeType: DisplayImageType; alt?: string };
export type FileAttachment = { id: string; name: string };
export type TurnVariantSummary = Pick<Turn, "id" | "provider" | "modelLabel" | "status"> & {
  additions: number; deletions: number; applied: boolean; canApply: boolean; canCompare: boolean;
};
export type WorkspaceChange = { backupRef?: string; retainedCodexHistory?: boolean };
export type ThreadView = WorkspaceChange & {
  activeLeafTurnId: string | null; initialCheckpoint: string | null; turns: Turn[];
  detachedRoots?: TurnVariantSummary[];
  activeNativeProviders?: Provider[];
  nativeSessions?: NativeSessionSummary[];
};
export type VariantDiff = { left: Change[]; right: Change[]; divergence: Change[]; applied: "left" | "right" | null };
export type Turn = {
  id: string;
  parentId: string | null;
  threadId: string;
  variantGroupId?: string;
  branchAnchorId?: string;
  baseCheckpoint?: string | null;
  afterCheckpoint?: string | null;
  changesBaseCheckpoint?: string;
  gitBranch?: string;
  variants?: TurnVariantSummary[];
  canRerun?: boolean;
  provider: Provider;
  model: string;
  modelLabel: string;
  prompt: string;
  images?: ImageAttachment[];
  assistantImages?: AssistantImage[];
  attachments?: FileAttachment[];
  answer: string;
  contextUsage?: ContextUsage;
  reasoning?: string;
  steers?: SteeredMessage[];
  activities: Activity[];
  changes: Change[];
  status: "running" | "completed" | "interrupted" | "failed";
  error: string | null;
  createdAt: number;
  completedAt: number | null;
  freshSession?: true;
  nativeSessionId?: string;
  external?: true;
};

export type Workspace = { projects: Project[]; threads: Thread[] };
export type ThreadReadState = { completed: number; read: number };
export type Opened = { project: Project; thread: Thread };
export type ProjectDeletion = { threadIds: string[]; backupRef?: string };
export type ProviderSettings = {
  enabled: boolean;
  executable: string;
  googleMethod: "oauth-personal" | "oauth-business";
  hiddenModelIds?: string[];
};
export type ProviderStatus = Probe & { enabled: boolean; error?: string };
export type Catalog = Record<Provider, ProviderStatus & Pick<ProviderSettings, "hiddenModelIds">>;
export type LoginState =
  | { status: "idle" | "succeeded" | "cancelled" }
  | { status: "waiting"; url?: string }
  | { status: "failed"; error: string };
export type ProvidersResponse = Record<Provider, { settings: ProviderSettings; login: LoginState; profileDirectory: string }>;
export type StreamMessage =
  | { type: "history"; turns: Turn[] }
  | { type: "turn"; turn: Turn }
  | { type: "text"; text: string }
  | { type: "assistant_image"; image: AssistantImage }
  | { type: "reasoning"; text: string }
  | { type: "context_usage"; usage: ContextUsage }
  | { type: "preparing"; startedAt: number }
  | { type: "error"; error: string; code?: string }
  | { type: "command"; activity: Activity }
  | { type: "steerable"; enabled: boolean }
  | { type: "steer"; message: SteeredMessage }
  | { type: "activity"; label: string; activity?: Activity; awaitingQuestion?: boolean }
  | { type: "interaction"; interaction: Interaction }
  | { type: "resolved"; requestId: string }
  | { type: "finished"; turn: Turn; thread?: Thread; view?: ThreadView; notification?: ThreadReadState & { title: string } };

export function updateActivity(activities: Activity[], activity: Activity): Activity[] {
  const index = activities.findIndex(({ commandId, activityId }) => activity.commandId
    ? commandId === activity.commandId : !!activity.activityId && activityId === activity.activityId);
  if (index >= 0) return activities.map((previous, position) => position === index
    ? { ...(previous.files && { files: previous.files }), ...activity } : previous);
  return [...activities, activity];
}
