import type { HarnessDriver, Probe, TurnEvent } from "@baton/harness";
import type { ImageType } from "./images.ts";

export type Provider = HarnessDriver["kind"];
export const providerIds = ["codex", "antigravity", "claude"] as const satisfies readonly Provider[];
export type Project = { id: string; name: string; path: string; branch: string };
export type Thread = { id: string; projectId: string; title: string };
export type NativeSessionRecord = {
  threadId: string;
  provider: Provider;
  profile: string;
  nativeSessionId: string;
  throughTurnId: string | null;
  forkedThroughNativeTurnId?: string | null;
};
export type NativeSessionLink = {
  provider: Provider;
  nativeSessionId: string;
  resumeCommand: string;
  desktopUrl?: string;
  profileNote?: string;
};
export type Change = { path: string; additions: number; deletions: number; patch: string; binary: boolean };
export type Activity = { label: string; kind: "command" | "file_change" | "tool" | "plan"; detail?: string };
export type Interaction = Extract<TurnEvent, { kind: "approval" | "question" }>;
export type ImageAttachment = { id: string; name: string; mimeType: ImageType };
export type Turn = {
  id: string;
  parentId: string | null;
  threadId: string;
  provider: Provider;
  model: string;
  modelLabel: string;
  prompt: string;
  images?: ImageAttachment[];
  answer: string;
  activities: Activity[];
  changes: Change[];
  status: "running" | "completed" | "interrupted" | "failed";
  error: string | null;
  createdAt: number;
  completedAt: number | null;
  external?: true;
};

export type Workspace = { projects: Project[]; threads: Thread[] };
export type Opened = { project: Project; thread: Thread };
export type ProviderSettings = {
  enabled: boolean;
  executable: string;
  home: string;
  appDataDir: string;
  googleMethod: "oauth-personal" | "oauth-business";
};
export type ProviderStatus = Probe & { enabled: boolean; error?: string };
export type Catalog = Record<Provider, ProviderStatus>;
export type LoginState =
  | { status: "idle" | "succeeded" | "cancelled" }
  | { status: "waiting"; url?: string }
  | { status: "failed"; error: string };
export type ProvidersResponse = Record<Provider, { settings: ProviderSettings; login: LoginState }>;
export type StreamMessage =
  | { type: "history"; turns: Turn[] }
  | { type: "turn"; turn: Turn }
  | { type: "text"; text: string }
  | { type: "activity"; label: string }
  | { type: "interaction"; interaction: Interaction }
  | { type: "resolved"; requestId: string }
  | { type: "finished"; turn: Turn };
export type NativeSyncResult = { changed: number; turns: Turn[] };
