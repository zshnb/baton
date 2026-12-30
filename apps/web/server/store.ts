import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { PermissionMode } from "@baton/harness";
import type { DisplayImageType } from "../src/images.ts";
import { promptSummary } from "../src/quotes.ts";
import type { Activity, AssistantImage, Change, ConversationWidth, FileAttachment, ImageAttachment, McpServerConfig, NativeSessionRecord, NativeSessionSummary, Opened, Project, Provider, ProviderSettings, QueueMode, SteeredMessage, Thread, ThreadReadState, ThreadView, Turn, Workspace } from "../src/types.ts";

export type StoredMcpServer = {
  id: string;
  name: string;
  config: McpServerConfig;
  updatedAt: number;
};
export type StoredMcpBinding = {
  serverId: string;
  provider: Provider;
  enabled: boolean;
  override: McpServerConfig | null;
  lastSyncedHash: string | null;
  lastSyncedAt: number | null;
};

export type StoredImage = ImageAttachment & { data: Uint8Array };
export type StoredAssistantImage = AssistantImage & { data: Uint8Array };
export type StoredDisplayImage = { id: string; name: string; mimeType: DisplayImageType; data: Uint8Array };
// A 1 GiB file exceeds SQLite’s default single-row limit.
const attachmentChunkBytes = 16 * 1024 * 1024;
export type StoredAttachment = FileAttachment & { data: Uint8Array };
type ProjectFields = Omit<Project, "id">;
type ThreadRow = Omit<Thread, "projectId"> & { projectId: string; standalone: number; path: string; customTitle: number };
// Standalone threads use their own Git workspace for checkpoints.
const selectThreads = "SELECT threads.*, projects.standalone, projects.path FROM threads JOIN projects ON projects.id = threads.projectId";

function publicThread({ standalone, path, customTitle: _customTitle, ...thread }: ThreadRow): Thread {
  return standalone ? { ...thread, projectId: null, workspacePath: path } : thread;
}
type TurnRow = Omit<Turn, "activities" | "changes" | "external" | "freshSession" | "nativeSessionId" | "images" | "assistantImages" | "attachments" | "steers" | "variants" | "canRerun" | "contextUsage"> & {
  activities: string;
  changes: string;
  contextUsage: string | null;
  external: number | null;
  freshSession: number;
  nativeSessionId: string | null;
  images: string;
  assistantImages: string;
  attachments: string;
  steers: string;
  preferred: number;
  additions: number;
  deletions: number;
};

function readActivities(json: string, provider: Provider): Activity[] {
  const activities = JSON.parse(json) as Activity[];
  if (provider !== "codex" && provider !== "antigravity") return activities;
  const result: Activity[] = [];
  const positions = new Map<string, number>();
  for (const activity of activities) {
    let id = activity.activityId;
    let update = false;
    if (!id && activity.detail && !activity.commandId) {
      try {
        const data = JSON.parse(activity.detail);
        if (provider === "antigravity" && ["tool_call", "tool_call_update"].includes(data?.sessionUpdate)) {
          id = typeof data.toolCallId === "string" ? data.toolCallId : undefined;
          update = data.sessionUpdate === "tool_call_update" && activity.label === "Tool update";
        } else if (provider === "codex" && ["started", "completed"].includes(data?.phase)) {
          id = typeof data.id === "string" ? data.id : undefined;
        } else if (provider === "codex" && activity.label === "Patch updated") {
          id = typeof data?.itemId === "string" ? data.itemId : undefined;
        }
      } catch { /* Older tool details may have been truncated before saving. */ }
    }
    const index = id ? positions.get(id) : undefined;
    if (index === undefined) {
      if (id) positions.set(id, result.length);
      result.push(activity);
    } else if (!update) {
      result[index] = activity;
    }
  }
  return result;
}

export class Store {
  #db: DatabaseSync;
  #turnReaders = new Map<string, StatementSync>();

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, "baton-m3.sqlite");
    this.#db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, branch TEXT NOT NULL,
        standalone INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
        activeLeafTurnId TEXT REFERENCES turns(id), initialCheckpoint TEXT
      );
      CREATE TABLE IF NOT EXISTS thread_notifications (
        threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
        completed INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, parentId TEXT REFERENCES turns(id), threadId TEXT NOT NULL REFERENCES threads(id),
        provider TEXT NOT NULL, model TEXT NOT NULL, modelLabel TEXT NOT NULL,
        prompt TEXT NOT NULL, answer TEXT NOT NULL, activities TEXT NOT NULL, changes TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, createdAt INTEGER NOT NULL, completedAt INTEGER,
        reasoning TEXT NOT NULL DEFAULT '', steers TEXT NOT NULL DEFAULT '[]',
        variantGroupId TEXT NOT NULL, branchAnchorId TEXT NOT NULL, preferred INTEGER NOT NULL DEFAULT 1,
        baseCheckpoint TEXT, afterCheckpoint TEXT, contextUsage TEXT, freshSession INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS turns_parent ON turns(parentId);
      CREATE INDEX IF NOT EXISTS turns_variant ON turns(variantGroupId);
      CREATE INDEX IF NOT EXISTS turns_thread ON turns(threadId, createdAt);
      CREATE TABLE IF NOT EXISTS turn_images (
        id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE, name TEXT NOT NULL,
        mimeType TEXT NOT NULL, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turn_images_turn ON turn_images(turnId);
      CREATE TABLE IF NOT EXISTS turn_assistant_images (
        id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE, name TEXT NOT NULL,
        mimeType TEXT NOT NULL, alt TEXT, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turn_assistant_images_turn ON turn_assistant_images(turnId);
      CREATE TABLE IF NOT EXISTS turn_attachments (
        id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE, name TEXT NOT NULL, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turn_attachments_turn ON turn_attachments(turnId);
      CREATE TABLE IF NOT EXISTS attachment_chunks (
        attachmentId TEXT NOT NULL REFERENCES turn_attachments(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (attachmentId, position)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS provider_settings (provider TEXT PRIMARY KEY, settings TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS appearance (id INTEGER PRIMARY KEY CHECK (id = 1), theme TEXT NOT NULL CHECK (theme IN ('light', 'dark')));
      CREATE TABLE IF NOT EXISTS permissions (
        id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('auto', 'full-access'))
      );
      CREATE TABLE IF NOT EXISTS queue_preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('queue', 'steer', 'off'))
      );
      CREATE TABLE IF NOT EXISTS layout_preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1), width TEXT NOT NULL CHECK (width IN ('standard', 'wide', 'full'))
      );
      CREATE TABLE IF NOT EXISTS skill_preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1), sharedDir TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        config TEXT NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mcp_bindings (
        serverId TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 0,
        override TEXT,
        lastSyncedHash TEXT,
        lastSyncedAt INTEGER,
        PRIMARY KEY (serverId, provider)
      );
      CREATE TABLE IF NOT EXISTS harness_sessions (
        threadId TEXT NOT NULL REFERENCES threads(id), provider TEXT NOT NULL, profile TEXT NOT NULL,
        nativeSessionId TEXT NOT NULL, throughTurnId TEXT REFERENCES turns(id),
        branchAnchorId TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (threadId, provider, profile, branchAnchorId, nativeSessionId)
      );
      CREATE TABLE IF NOT EXISTS workspace_recovery (
        projectId TEXT PRIMARY KEY REFERENCES projects(id), checkpoint TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_turn_origins (
        turnId TEXT PRIMARY KEY REFERENCES turns(id), sessionId TEXT NOT NULL, nativeKey TEXT,
        promptHash TEXT NOT NULL, answerHash TEXT NOT NULL, external INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS native_turn_origins_session ON native_turn_origins(sessionId);
    `);
    if (!this.#db.prepare("PRAGMA table_info(projects)").all().some(({ name }) => name === "standalone")) {
      this.#db.exec("ALTER TABLE projects ADD COLUMN standalone INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.#db.prepare("PRAGMA table_info(threads)").all().some(({ name }) => name === "customTitle")) {
      this.#db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE threads ADD COLUMN customTitle INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE threads ADD COLUMN lastActivityAt INTEGER NOT NULL DEFAULT 0;
        UPDATE threads SET lastActivityAt = coalesce((SELECT max(coalesce(completedAt, createdAt)) FROM turns WHERE threadId = threads.id), 0);
        COMMIT;
      `);
    }
    const turnColumns = this.#db.prepare("PRAGMA table_info(turns)").all().map(({ name }) => name);
    if (!turnColumns.includes("additions")) {
      this.#db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE turns ADD COLUMN additions INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE turns ADD COLUMN deletions INTEGER NOT NULL DEFAULT 0;
        UPDATE turns SET
          additions = coalesce((SELECT sum(json_extract(value, '$.additions')) FROM json_each(changes)), 0),
          deletions = coalesce((SELECT sum(json_extract(value, '$.deletions')) FROM json_each(changes)), 0);
        COMMIT;
      `);
    }
    if (!turnColumns.includes("gitBranch")) {
      this.#db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE turns ADD COLUMN gitBranch TEXT;
        ALTER TABLE turns ADD COLUMN changesBaseCheckpoint TEXT;
        COMMIT;
      `);
    }
    if (!turnColumns.includes("contextUsage")) {
      this.#db.exec("ALTER TABLE turns ADD COLUMN contextUsage TEXT");
    }
    if (!turnColumns.includes("freshSession")) {
      this.#db.exec("ALTER TABLE turns ADD COLUMN freshSession INTEGER NOT NULL DEFAULT 0");
    }
  }

  theme(): "light" | "dark" | null {
    const theme = this.#db.prepare("SELECT theme FROM appearance WHERE id = 1").get()?.theme;
    return theme === "light" || theme === "dark" ? theme : null;
  }

  saveTheme(theme: "system" | "light" | "dark"): void {
    if (theme === "system") this.#db.exec("DELETE FROM appearance WHERE id = 1");
    else this.#db.prepare("INSERT OR REPLACE INTO appearance VALUES (1, ?)").run(theme);
  }

  permissionMode(): PermissionMode {
    const mode = this.#db.prepare("SELECT mode FROM permissions WHERE id = 1").get()?.mode;
    return mode === "full-access" ? "full-access" : "auto";
  }

  savePermissionMode(mode: PermissionMode): void {
    this.#db.prepare("INSERT OR REPLACE INTO permissions VALUES (1, ?)").run(mode);
  }

  queueMode(): QueueMode {
    const mode = this.#db.prepare("SELECT mode FROM queue_preferences WHERE id = 1").get()?.mode;
    return mode === "steer" || mode === "off" ? mode : "queue";
  }

  saveQueueMode(mode: QueueMode): void {
    this.#db.prepare("INSERT OR REPLACE INTO queue_preferences VALUES (1, ?)").run(mode);
  }

  conversationWidth(): ConversationWidth {
    const width = this.#db.prepare("SELECT width FROM layout_preferences WHERE id = 1").get()?.width;
    return width === "wide" || width === "full" ? width : "standard";
  }

  saveConversationWidth(width: ConversationWidth): void {
    this.#db.prepare("INSERT OR REPLACE INTO layout_preferences VALUES (1, ?)").run(width);
  }

  skillSharedDir(): string | null {
    const value = this.#db.prepare("SELECT sharedDir FROM skill_preferences WHERE id = 1").get()?.sharedDir;
    return typeof value === "string" && value.trim() ? value : null;
  }

  saveSkillSharedDir(sharedDir: string): void {
    const trimmed = sharedDir.trim();
    if (!trimmed) this.#db.exec("DELETE FROM skill_preferences WHERE id = 1");
    else this.#db.prepare("INSERT OR REPLACE INTO skill_preferences VALUES (1, ?)").run(trimmed);
  }

  listMcpServers(): StoredMcpServer[] {
    const rows = this.#db.prepare("SELECT id, name, config, updatedAt FROM mcp_servers ORDER BY lower(name)").all() as {
      id: string; name: string; config: string; updatedAt: number;
    }[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      config: JSON.parse(row.config) as McpServerConfig,
      updatedAt: row.updatedAt,
    }));
  }

  getMcpServer(id: string): StoredMcpServer | undefined {
    const row = this.#db.prepare("SELECT id, name, config, updatedAt FROM mcp_servers WHERE id = ?").get(id) as {
      id: string; name: string; config: string; updatedAt: number;
    } | undefined;
    return row ? { id: row.id, name: row.name, config: JSON.parse(row.config) as McpServerConfig, updatedAt: row.updatedAt } : undefined;
  }

  getMcpServerByName(name: string): StoredMcpServer | undefined {
    const row = this.#db.prepare("SELECT id, name, config, updatedAt FROM mcp_servers WHERE lower(name) = lower(?)").get(name) as {
      id: string; name: string; config: string; updatedAt: number;
    } | undefined;
    return row ? { id: row.id, name: row.name, config: JSON.parse(row.config) as McpServerConfig, updatedAt: row.updatedAt } : undefined;
  }

  saveMcpServer(server: { id?: string; name: string; config: McpServerConfig; updatedAt?: number }): StoredMcpServer {
    const id = server.id ?? randomUUID();
    const updatedAt = server.updatedAt ?? Date.now();
    this.#db.prepare(`
      INSERT INTO mcp_servers (id, name, config, updatedAt) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, config = excluded.config, updatedAt = excluded.updatedAt
    `).run(id, server.name, JSON.stringify(server.config), updatedAt);
    return { id, name: server.name, config: server.config, updatedAt };
  }

  deleteMcpServer(id: string): void {
    this.#db.prepare("DELETE FROM mcp_bindings WHERE serverId = ?").run(id);
    this.#db.prepare("DELETE FROM mcp_servers WHERE id = ?").run(id);
  }

  listMcpBindings(serverId?: string): StoredMcpBinding[] {
    const rows = (serverId
      ? this.#db.prepare("SELECT serverId, provider, enabled, override, lastSyncedHash, lastSyncedAt FROM mcp_bindings WHERE serverId = ?").all(serverId)
      : this.#db.prepare("SELECT serverId, provider, enabled, override, lastSyncedHash, lastSyncedAt FROM mcp_bindings").all()) as {
      serverId: string; provider: Provider; enabled: number; override: string | null; lastSyncedHash: string | null; lastSyncedAt: number | null;
    }[];
    return rows.map((row) => ({
      serverId: row.serverId,
      provider: row.provider,
      enabled: row.enabled === 1,
      override: row.override ? JSON.parse(row.override) as McpServerConfig : null,
      lastSyncedHash: row.lastSyncedHash,
      lastSyncedAt: row.lastSyncedAt,
    }));
  }

  saveMcpBinding(binding: StoredMcpBinding): void {
    this.#db.prepare(`
      INSERT INTO mcp_bindings (serverId, provider, enabled, override, lastSyncedHash, lastSyncedAt)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(serverId, provider) DO UPDATE SET
        enabled = excluded.enabled,
        override = excluded.override,
        lastSyncedHash = excluded.lastSyncedHash,
        lastSyncedAt = excluded.lastSyncedAt
    `).run(
      binding.serverId,
      binding.provider,
      binding.enabled ? 1 : 0,
      binding.override ? JSON.stringify(binding.override) : null,
      binding.lastSyncedHash,
      binding.lastSyncedAt,
    );
  }

  providerSettings(provider: Provider): Partial<ProviderSettings> {
    const row = this.#db.prepare("SELECT settings FROM provider_settings WHERE provider = ?").get(provider);
    return row ? JSON.parse(String(row.settings)) as ProviderSettings : {};
  }

  saveProviderSettings(provider: Provider, settings: ProviderSettings): void {
    this.#db.prepare(`
      INSERT INTO provider_settings VALUES (?, ?)
      ON CONFLICT(provider) DO UPDATE SET settings = excluded.settings
    `).run(provider, JSON.stringify(settings));
  }

  workspace(): Workspace {
    return {
      projects: this.#db.prepare("SELECT id, name, path, branch FROM projects WHERE standalone = 0 ORDER BY rowid").all() as Project[],
      threads: (this.#db.prepare(`${selectThreads} ORDER BY threads.lastActivityAt DESC, threads.rowid DESC`).all() as ThreadRow[]).map(publicThread),
    };
  }

  project(id: string): Project | undefined {
    return this.#db.prepare("SELECT id, name, path, branch FROM projects WHERE id = ? AND standalone = 0")
      .get(id) as Project | undefined;
  }

  workspaceForThread(id: string): Project | undefined {
    return this.#db.prepare(`
      SELECT projects.id, projects.name, projects.path, projects.branch
      FROM projects JOIN threads ON threads.projectId = projects.id WHERE threads.id = ?
    `).get(id) as Project | undefined;
  }

  renameThread(id: string, title: string): Thread | undefined {
    this.#db.prepare("UPDATE threads SET title = ?, customTitle = 1 WHERE id = ?").run(title, id);
    return this.thread(id);
  }

  saveBranch(projectId: string, branch: string): void {
    this.#db.prepare("UPDATE projects SET branch = ? WHERE id = ? AND branch <> ?").run(branch, projectId, branch);
  }

  thread(id: string): Thread | undefined {
    const row = this.#db.prepare(`${selectThreads} WHERE threads.id = ?`).get(id) as ThreadRow | undefined;
    return row && publicThread(row);
  }

  threadNotifications(): Record<string, ThreadReadState> {
    const rows = this.#db.prepare("SELECT threadId, completed, read FROM thread_notifications")
      .all() as ({ threadId: string } & ThreadReadState)[];
    return Object.fromEntries(rows.map(({ threadId, ...state }) => [threadId, state]));
  }

  markThreadRead(id: string, through: number): ThreadReadState {
    const state = this.#db.prepare(`
      UPDATE thread_notifications SET read = MAX(read, MIN(completed, ?))
      WHERE threadId = ? RETURNING completed, read
    `).get(through, id) as ThreadReadState | undefined;
    return state ?? { completed: 0, read: 0 };
  }

  #readTurns(selection: string, id: string): Turn[] {
    const reader = this.#turnReaders.get(selection) ?? this.#db.prepare(`
      SELECT turns.*, native_turn_origins.external, native_turn_origins.sessionId AS nativeSessionId, (
        SELECT json_group_array(json_object('id', id, 'name', name, 'mimeType', mimeType))
        FROM (SELECT id, name, mimeType FROM turn_images WHERE turnId = turns.id ORDER BY rowid)
      ) AS images, (
        SELECT json_group_array(json_object('id', id, 'name', name, 'mimeType', mimeType, 'alt', alt))
        FROM (SELECT id, name, mimeType, alt FROM turn_assistant_images WHERE turnId = turns.id ORDER BY rowid)
      ) AS assistantImages, (
        SELECT json_group_array(json_object('id', id, 'name', name))
        FROM (SELECT id, name FROM turn_attachments WHERE turnId = turns.id ORDER BY rowid)
      ) AS attachments FROM turns
      LEFT JOIN native_turn_origins ON native_turn_origins.turnId = turns.id
      WHERE ${selection} ORDER BY turns.rowid
    `);
    this.#turnReaders.set(selection, reader);
    return (reader.all(id) as TurnRow[]).map(({ external, freshSession, nativeSessionId, images, assistantImages, attachments, steers, reasoning, contextUsage, gitBranch, changesBaseCheckpoint, preferred: _, additions: _added, deletions: _removed, ...row }) => {
      const parsedAssistantImages = assistantImages !== "[]"
        ? (JSON.parse(assistantImages) as (AssistantImage & { alt: string | null })[]).map(({ alt, ...item }) => (
          alt ? { ...item, alt } : item
        ))
        : undefined;
      return {
        ...row,
        ...(gitBranch ? { gitBranch } : {}),
        ...(changesBaseCheckpoint ? { changesBaseCheckpoint } : {}),
        activities: readActivities(row.activities, row.provider),
        changes: (JSON.parse(row.changes) as Change[]).map(({ patch: _, ...change }) => ({ ...change, patch: "" })),
        ...(freshSession ? { freshSession: true as const } : {}),
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(external ? { external: true as const } : {}),
        ...(images !== "[]" ? { images: JSON.parse(images) as ImageAttachment[] } : {}),
        ...(parsedAssistantImages?.length ? { assistantImages: parsedAssistantImages } : {}),
        ...(attachments !== "[]" ? { attachments: JSON.parse(attachments) as FileAttachment[] } : {}),
        ...(steers !== "[]" ? { steers: JSON.parse(steers) as SteeredMessage[] } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(contextUsage ? { contextUsage: JSON.parse(contextUsage) as Turn["contextUsage"] } : {}),
      };
    });
  }

  turn(id: string): Turn | undefined {
    return this.#readTurns("turns.id = ?", id)[0];
  }

  turns(threadId: string, leaf = this.thread(threadId)?.activeLeafTurnId): Turn[] {
    if (!leaf) return [];
    return this.#readTurns(`turns.id IN (
      WITH RECURSIVE ancestry(id, parentId) AS (
        SELECT id, parentId FROM turns WHERE id = ?
        UNION ALL SELECT t.id, t.parentId FROM turns t JOIN ancestry a ON t.id = a.parentId
      ) SELECT id FROM ancestry
    )`, leaf);
  }

  latestCheckpoint(threadId: string, leaf?: string): string | null | undefined {
    const thread = this.thread(threadId);
    const start = leaf ?? thread?.activeLeafTurnId;
    if (!start) return thread?.initialCheckpoint;
    const row = this.#db.prepare(`
      WITH RECURSIVE ancestry(parentId, afterCheckpoint) AS (
        SELECT parentId, afterCheckpoint FROM turns WHERE id = ?
        UNION ALL
        SELECT t.parentId, t.afterCheckpoint FROM turns t JOIN ancestry a ON t.id = a.parentId
        WHERE a.afterCheckpoint IS NULL
      )
      SELECT afterCheckpoint FROM ancestry WHERE afterCheckpoint IS NOT NULL LIMIT 1
    `).get(start);
    return row?.afterCheckpoint as string | undefined ?? thread?.initialCheckpoint;
  }

  legacyChangeBaselines(threadId: string) {
    return this.#db.prepare(`
      SELECT id, createdAt, completedAt, afterCheckpoint FROM turns
      WHERE threadId = ? AND gitBranch IS NULL AND completedAt IS NOT NULL
        AND baseCheckpoint IS NOT NULL AND afterCheckpoint IS NOT NULL
      ORDER BY createdAt
    `).all(threadId) as { id: string; createdAt: number; completedAt: number; afterCheckpoint: string }[];
  }

  saveChangeBaseline(id: string, branch: string, base?: string, changes?: Change[]): boolean {
    if (!changes) {
      return this.#db.prepare("UPDATE turns SET gitBranch = ? WHERE id = ? AND gitBranch IS NULL")
        .run(branch, id).changes !== 0;
    }
    return this.#db.prepare(`
      UPDATE turns SET gitBranch = ?, changesBaseCheckpoint = ?, changes = ?, additions = ?, deletions = ?
      WHERE id = ? AND gitBranch IS NULL
    `).run(branch, base ?? null, JSON.stringify(changes),
      changes.reduce((sum, change) => sum + change.additions, 0),
      changes.reduce((sum, change) => sum + change.deletions, 0), id).changes !== 0;
  }

  branchTip(id: string): string {
    const select = this.#db.prepare("SELECT id FROM turns WHERE parentId = ? ORDER BY preferred DESC, rowid DESC LIMIT 1");
    let next: string | undefined;
    while ((next = select.get(id)?.id as string | undefined)) id = next;
    return id;
  }

  view(threadId: string, leaf?: string): ThreadView {
    const thread = this.thread(threadId);
    const turns = this.turns(threadId, leaf ?? thread?.activeLeafTurnId);
    const active = new Set((leaf && leaf !== thread?.activeLeafTurnId ? this.turns(threadId, thread?.activeLeafTurnId) : turns)
      .map(({ id }) => id));
    const rows = this.#db.prepare(`
      SELECT id, parentId, variantGroupId, provider, modelLabel, status, afterCheckpoint, additions, deletions
      FROM turns WHERE threadId = ? ORDER BY rowid
    `).all(threadId) as Pick<TurnRow, "id" | "parentId" | "variantGroupId" | "provider" | "modelLabel" | "status"
      | "afterCheckpoint" | "additions" | "deletions">[];
    const groups = new Map<string, NonNullable<Turn["variants"]>>();
    const detachedRoots: NonNullable<Turn["variants"]> = [];
    for (const { afterCheckpoint, parentId, variantGroupId, ...row } of rows) {
      const summary = {
        ...row, applied: active.has(row.id), canApply: row.status === "completed" && !!afterCheckpoint, canCompare: !!afterCheckpoint,
      };
      const group = groups.get(variantGroupId!) ?? [];
      group.push(summary);
      groups.set(variantGroupId!, group);
      if (!parentId && variantGroupId !== turns[0]?.variantGroupId) detachedRoots.push(summary);
    }
    return {
      activeLeafTurnId: thread?.activeLeafTurnId ?? null, initialCheckpoint: thread?.initialCheckpoint ?? null,
      ...(detachedRoots.length ? { detachedRoots } : {}),
      turns: turns.map((turn) => {
        const group = groups.get(turn.variantGroupId!) ?? [];
        return {
          ...turn, canRerun: !turn.external && turn.status !== "running" && !!turn.baseCheckpoint,
          ...(group.length > 1 ? { variants: group } : {}),
        };
      }),
    };
  }

  branchAnchor(threadId: string): string {
    const leaf = this.thread(threadId)?.activeLeafTurnId;
    return (leaf && this.#db.prepare("SELECT branchAnchorId FROM turns WHERE id = ?").get(leaf)?.branchAnchorId as string) || "";
  }

  recovery(projectId: string): string | undefined {
    return this.#db.prepare("SELECT checkpoint FROM workspace_recovery WHERE projectId = ?").get(projectId)?.checkpoint as string | undefined;
  }

  setRecovery(projectId: string, checkpoint: string): void {
    this.#db.prepare("INSERT INTO workspace_recovery VALUES (?, ?)").run(projectId, checkpoint);
  }

  clearRecovery(projectId: string): void {
    this.#db.prepare("DELETE FROM workspace_recovery WHERE projectId = ?").run(projectId);
  }

  #activate(threadId: string, leaf: string | null): void {
    if (leaf) {
      this.#db.prepare(`
        WITH RECURSIVE ancestry(id, parentId, variantGroupId) AS (
          SELECT id, parentId, variantGroupId FROM turns WHERE id = ?
          UNION ALL SELECT t.id, t.parentId, t.variantGroupId FROM turns t JOIN ancestry a ON t.id = a.parentId
        )
        UPDATE turns SET preferred = id IN (SELECT id FROM ancestry)
        WHERE variantGroupId IN (SELECT variantGroupId FROM ancestry)
      `).run(leaf);
    }
    this.#db.prepare("UPDATE threads SET activeLeafTurnId = ? WHERE id = ?").run(leaf, threadId);
  }

  apply(threadId: string, leaf: string, projectId: string): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#activate(threadId, leaf);
      this.clearRecovery(projectId);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  subtree(id: string): Turn[] {
    return this.#readTurns(`turns.id IN (
      WITH RECURSIVE descendants(id) AS (
        SELECT id FROM turns WHERE id = ?
        UNION ALL SELECT t.id FROM turns t JOIN descendants d ON t.parentId = d.id
      ) SELECT id FROM descendants
    )`, id);
  }

  threadCheckpoints(threadId: string): string[] {
    const rows = this.#db.prepare(`
      SELECT baseCheckpoint AS checkpoint FROM turns WHERE threadId = ?
      UNION SELECT afterCheckpoint FROM turns WHERE threadId = ?
      UNION SELECT changesBaseCheckpoint FROM turns WHERE threadId = ?
      UNION SELECT initialCheckpoint FROM threads WHERE id = ?
    `).all(threadId, threadId, threadId, threadId);
    return rows.flatMap(({ checkpoint }) => typeof checkpoint === "string" ? [checkpoint] : []);
  }

  deleteBranch(turn: Turn, branch: Turn[], sessions: NativeSessionRecord[], retired: NativeSessionRecord[], projectId: string): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (this.turns(turn.threadId).some(({ id }) => id === turn.id)) this.#activate(turn.threadId, turn.parentId);
      const drop = this.#db.prepare("DELETE FROM harness_sessions WHERE threadId = ? AND nativeSessionId = ?");
      for (const session of sessions) drop.run(session.threadId, session.nativeSessionId);
      const retire = this.#db.prepare("UPDATE harness_sessions SET retired = 1, throughTurnId = NULL WHERE threadId = ? AND nativeSessionId = ?");
      for (const session of retired) retire.run(session.threadId, session.nativeSessionId);
      for (const node of branch.toReversed()) {
        this.#db.prepare("DELETE FROM native_turn_origins WHERE turnId = ?").run(node.id);
        this.#db.prepare("DELETE FROM turns WHERE id = ?").run(node.id);
      }
      this.clearRecovery(projectId);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  image(id: string): StoredDisplayImage | undefined {
    return (
      this.#db.prepare("SELECT id, name, mimeType, data FROM turn_images WHERE id = ?").get(id)
      ?? this.#db.prepare("SELECT id, name, mimeType, data FROM turn_assistant_images WHERE id = ?").get(id)
    ) as StoredDisplayImage | undefined;
  }

  saveAssistantImage(turnId: string, { id, name, mimeType, alt, data }: StoredAssistantImage): void {
    this.#db.prepare("INSERT INTO turn_assistant_images (id, turnId, name, mimeType, alt, data) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, turnId, name, mimeType, alt ?? null, data);
  }

  turnImages(turnId: string): StoredImage[] {
    return this.#db.prepare("SELECT id, name, mimeType, data FROM turn_images WHERE turnId = ? ORDER BY rowid").all(turnId) as StoredImage[];
  }

  attachmentSize(id: string): number | undefined {
    const row = this.#db.prepare(`
      SELECT length(data) + coalesce((SELECT sum(length(data)) FROM attachment_chunks WHERE attachmentId = ?), 0) AS size
      FROM turn_attachments WHERE id = ?
    `).get(id, id);
    return row?.size as number | undefined;
  }

  attachment(id: string): StoredAttachment | undefined {
    const file = this.#db.prepare("SELECT id, name, data FROM turn_attachments WHERE id = ?").get(id) as StoredAttachment | undefined;
    if (!file || file.data.length < attachmentChunkBytes) return file;
    const size = this.attachmentSize(id);
    if (!size || size === file.data.length) return file;
    const data = new Uint8Array(size);
    data.set(file.data);
    const chunks = this.#db.prepare("SELECT position, data FROM attachment_chunks WHERE attachmentId = ? ORDER BY position");
    for (const chunk of chunks.iterate(id)) data.set(chunk.data as Uint8Array, chunk.position as number);
    return { ...file, data };
  }

  turnAttachments(turnId: string): StoredAttachment[] {
    return this.#db.prepare("SELECT id FROM turn_attachments WHERE turnId = ? ORDER BY rowid").all(turnId)
      .map(({ id }) => this.attachment(id as string)!);
  }

  nativeSession(threadId: string, provider: Provider, profile: string, branchAnchorId = this.branchAnchor(threadId)): NativeSessionRecord | undefined {
    return this.#db.prepare("SELECT * FROM harness_sessions WHERE threadId = ? AND provider = ? AND profile = ? AND branchAnchorId = ? AND retired = 0 ORDER BY rowid DESC LIMIT 1")
      .get(threadId, provider, profile, branchAnchorId) as NativeSessionRecord | undefined;
  }

  #latestOriginSessionId(chain: readonly Turn[], provider: Provider, profile: string): string | undefined {
    const lookup = this.#db.prepare(`
      SELECT o.sessionId
      FROM native_turn_origins o JOIN harness_sessions s ON s.nativeSessionId = o.sessionId
      WHERE o.turnId = ? AND s.threadId = ? AND s.provider = ? AND s.profile = ?
      LIMIT 1
    `);
    for (let index = chain.length - 1; index >= 0; index--) {
      const turn = chain[index];
      if (turn.provider !== provider) continue;
      const row = lookup.get(turn.id, turn.threadId, provider, profile) as { sessionId: string } | undefined;
      if (row) return row.sessionId;
    }
  }

  nativeSessionById(
    threadId: string,
    provider: Provider,
    profile: string,
    branchAnchorId: string,
    nativeSessionId: string,
  ): NativeSessionRecord | undefined {
    return this.#db.prepare(`
      SELECT * FROM harness_sessions
      WHERE threadId = ? AND provider = ? AND profile = ? AND branchAnchorId = ? AND nativeSessionId = ? AND retired = 0
      LIMIT 1
    `).get(threadId, provider, profile, branchAnchorId, nativeSessionId) as NativeSessionRecord | undefined;
  }

  retireNativeSession(threadId: string, nativeSessionId: string): void {
    this.#db.prepare("UPDATE harness_sessions SET retired = 1, throughTurnId = NULL WHERE threadId = ? AND nativeSessionId = ?")
      .run(threadId, nativeSessionId);
  }

  activeNativeSession(
    threadId: string,
    provider: Provider,
    profile: string,
    branchAnchorId: string,
    completedTurns: readonly Turn[],
  ): NativeSessionRecord | undefined {
    const latestOrigin = this.#latestOriginSessionId(completedTurns, provider, profile);
    if (latestOrigin) {
      return this.nativeSessionById(threadId, provider, profile, branchAnchorId, latestOrigin);
    }
    return this.nativeSession(threadId, provider, profile, branchAnchorId);
  }

  hasActiveNativeSession(
    threadId: string,
    provider: Provider,
    profile: string,
    branchAnchorId: string,
    completedTurns: readonly Turn[],
  ): boolean {
    if (this.activeNativeSession(threadId, provider, profile, branchAnchorId, completedTurns)) return true;
    return provider === "codex" && !!this.latestNativeCodexTurn(completedTurns, profile);
  }

  branchNativeSessions(
    threadId: string,
    provider: Provider,
    profile: string,
    branchAnchorId: string,
    completedTurns: readonly Turn[],
  ): NativeSessionSummary[] {
    const active = this.activeNativeSession(threadId, provider, profile, branchAnchorId, completedTurns);
    const available = this.#db.prepare(`
      SELECT nativeSessionId FROM harness_sessions
      WHERE threadId = ? AND provider = ? AND profile = ? AND branchAnchorId = ? AND retired = 0
      ORDER BY rowid ASC
    `).all(threadId, provider, profile, branchAnchorId) as { nativeSessionId: string }[];
    if (!available.length) return [];
    const turnsBySession = new Map<string, Turn[]>();
    for (const turn of completedTurns) {
      if (turn.provider !== provider || !turn.nativeSessionId) continue;
      const list = turnsBySession.get(turn.nativeSessionId) ?? [];
      list.push(turn);
      turnsBySession.set(turn.nativeSessionId, list);
    }
    const summaries: NativeSessionSummary[] = [];
    for (const { nativeSessionId } of available) {
      const list = turnsBySession.get(nativeSessionId);
      if (!list?.length) continue;
      const index = summaries.length + 1;
      const first = list[0];
      const last = list.at(-1)!;
      const contextSource = list.findLast((turn) => turn.contextUsage || turn.status === "completed");
      const rawLabel = promptSummary(first.prompt).replace(/\s+/g, " ").trim()
        || first.images?.[0]?.name || first.attachments?.[0]?.name || `Session #${index}`;
      const label = rawLabel.length > 72 ? rawLabel.slice(0, 71) + "…" : rawLabel;
      summaries.push({
        id: nativeSessionId,
        provider,
        index,
        label,
        turnCount: list.length,
        lastTurnId: last.id,
        lastUsedAt: last.completedAt ?? last.createdAt,
        active: active?.nativeSessionId === nativeSessionId,
        ...(contextSource?.model ? { model: contextSource.model } : {}),
        ...(contextSource?.contextUsage ? { contextUsage: contextSource.contextUsage } : {}),
      });
    }
    return summaries;
  }

  nativeSessions(threadId: string): NativeSessionRecord[] {
    return this.#db.prepare("SELECT * FROM harness_sessions WHERE threadId = ? ORDER BY provider, profile")
      .all(threadId) as NativeSessionRecord[];
  }

  saveNativeSession(session: NativeSessionRecord): void {
    this.#db.prepare(`
      INSERT INTO harness_sessions (threadId, provider, profile, nativeSessionId, throughTurnId, branchAnchorId)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(threadId, provider, profile, branchAnchorId, nativeSessionId) DO UPDATE SET
        throughTurnId = excluded.throughTurnId
    `).run(session.threadId, session.provider, session.profile, session.nativeSessionId, session.throughTurnId, session.branchAnchorId ?? this.branchAnchor(session.threadId));
  }

  nativeTurnIds(session: NativeSessionRecord): Set<string> {
    const rows = this.#db.prepare(`
      SELECT turns.id FROM turns JOIN native_turn_origins ON native_turn_origins.turnId = turns.id
      WHERE turns.threadId = ? AND turns.provider = ? AND native_turn_origins.sessionId = ?
    `).all(session.threadId, session.provider, session.nativeSessionId) as { id: string }[];
    return new Set(rows.map(({ id }) => id));
  }

  latestNativeCodexTurn(chain: readonly Turn[], profile: string): { id: string; nativeSessionId: string; nativeKey: string } | undefined {
    const lookup = this.#db.prepare(`
      SELECT o.turnId AS id, o.sessionId AS nativeSessionId, o.nativeKey
      FROM native_turn_origins o JOIN harness_sessions s ON s.nativeSessionId = o.sessionId
      WHERE o.turnId = ? AND s.threadId = ? AND s.provider = 'codex' AND s.profile = ? AND o.nativeKey IS NOT NULL
    `);
    for (const turn of chain.toReversed()) {
      if (turn.provider !== "codex") continue;
      const point = lookup.get(turn.id, turn.threadId, profile) as { id: string; nativeSessionId: string; nativeKey: string } | undefined;
      if (point) return point;
    }
  }

  #saveOrigin(turnId: string, sessionId: string, nativeKey: string | null): void {
    // Older databases require the two fingerprint columns used by native history sync.
    this.#db.prepare(`
      INSERT INTO native_turn_origins (turnId, sessionId, nativeKey, promptHash, answerHash, external)
      VALUES (?, ?, ?, '', '', 0)
      ON CONFLICT(turnId) DO UPDATE SET sessionId = excluded.sessionId, nativeKey = excluded.nativeKey
    `).run(turnId, sessionId, nativeKey);
  }

  openProject(fields: ProjectFields): Opened {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const project = this.#db.prepare(`
        INSERT INTO projects (id, name, path, branch) VALUES (?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET branch = excluded.branch WHERE standalone = 0
        RETURNING id, name, path, branch
      `).get(randomUUID(), fields.name, fields.path, fields.branch) as Project;
      if (!project) throw new Error("This folder is the workspace of a standalone thread.");
      const latest = this.#db.prepare(`${selectThreads} WHERE threads.projectId = ?
        ORDER BY threads.lastActivityAt DESC, threads.rowid DESC LIMIT 1`).get(project.id) as ThreadRow | undefined;
      const thread = latest ? publicThread(latest) : this.createThread(project.id);
      this.#db.exec("COMMIT");
      return { project, thread };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #createStandaloneWorkspace({ name, path, branch }: ProjectFields): string {
    const id = randomUUID();
    this.#db.prepare("INSERT INTO projects (id, name, path, branch, standalone) VALUES (?, ?, ?, ?, 1)")
      .run(id, name, path, branch);
    return id;
  }

  #removeStandaloneWorkspace(id: string): void {
    this.#db.prepare("DELETE FROM projects WHERE id = ? AND standalone = 1").run(id);
  }

  createThread(project: string | ProjectFields): Thread {
    if (typeof project === "string") return this.#insertThread(project);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const thread = this.#insertThread(this.#createStandaloneWorkspace(project));
      this.#db.exec("COMMIT");
      return thread;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #insertThread(projectId: string): Thread {
    const id = randomUUID();
    this.#db.prepare("INSERT INTO threads (id, projectId, title, lastActivityAt) VALUES (?, ?, ?, ?)").run(id, projectId, "New thread", Date.now());
    return this.thread(id)!;
  }

  moveEmptyThread(id: string, project: string | ProjectFields): Thread | undefined {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.#db.prepare(`
      SELECT projectId FROM threads WHERE id = ?
        AND NOT EXISTS (SELECT 1 FROM turns WHERE threadId = threads.id)
        AND NOT EXISTS (SELECT 1 FROM harness_sessions WHERE threadId = threads.id)
      `).get(id) as { projectId: string } | undefined;
      if (current) {
        const projectId = typeof project === "string" ? project : this.#createStandaloneWorkspace(project);
        this.#db.prepare("UPDATE threads SET projectId = ? WHERE id = ?").run(projectId, id);
        if (projectId !== current.projectId) this.#removeStandaloneWorkspace(current.projectId);
      }
      this.#db.exec("COMMIT");
      return current && this.thread(id);
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  deleteThread(id: string): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const workspace = this.workspaceForThread(id);
      this.#deleteThread(id);
      if (workspace) this.#removeStandaloneWorkspace(workspace.id);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #deleteThread(id: string): void {
    this.#activate(id, null);
    this.#db.prepare("DELETE FROM native_turn_origins WHERE turnId IN (SELECT id FROM turns WHERE threadId = ?)").run(id);
    this.#db.prepare("DELETE FROM harness_sessions WHERE threadId = ?").run(id);
    this.#db.prepare("DELETE FROM turns WHERE threadId = ?").run(id);
    this.#db.prepare("DELETE FROM threads WHERE id = ?").run(id);
  }

  projectThreadIds(projectId: string): string[] {
    return (this.#db.prepare("SELECT id FROM threads WHERE projectId = ?").all(projectId) as { id: string }[])
      .map(({ id }) => id);
  }

  deleteProject(id: string): string[] {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      let threadIds: string[] = [];
      if (this.project(id)) {
        threadIds = this.projectThreadIds(id);
        for (const threadId of threadIds) this.#deleteThread(threadId);
        this.clearRecovery(id);
        this.#db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      }
      this.#db.exec("COMMIT");
      return threadIds;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  start(turn: Turn, projectId: string, { images = [], attachments = [], rerun = false }: {
    images?: StoredImage[]; attachments?: StoredAttachment[]; rerun?: boolean;
  } = {}): boolean {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (this.workspaceForThread(turn.threadId)?.id !== projectId) {
        this.#db.exec("ROLLBACK");
        return false;
      }
      turn.variantGroupId ??= turn.id;
      turn.branchAnchorId ??= this.branchAnchor(turn.threadId);
      turn.baseCheckpoint ??= null;
      turn.afterCheckpoint ??= null;
      if (!rerun && !turn.parentId) {
        const title = promptSummary(turn.prompt).replace(/\s+/g, " ").trim() || images[0]?.name || attachments[0]?.name || "New thread";
        this.#db.prepare("UPDATE threads SET title = ? WHERE id = ? AND customTitle = 0")
          .run(title.length > 38 ? title.slice(0, 37) + "…" : title, turn.threadId);
      }
      this.#db.prepare(`
        INSERT INTO turns (id, parentId, threadId, provider, model, modelLabel, prompt, answer, activities,
          changes, status, error, createdAt, completedAt, variantGroupId, branchAnchorId, baseCheckpoint, preferred, freshSession)
          VALUES (?, ?, ?, ?, ?, ?, ?, '', '[]', '[]', ?, NULL, ?, NULL, ?, ?, ?, ?, ?)
      `).run(turn.id, turn.parentId, turn.threadId, turn.provider, turn.model, turn.modelLabel,
        turn.prompt, turn.status, turn.createdAt, turn.variantGroupId, turn.branchAnchorId, turn.baseCheckpoint,
        rerun ? 0 : 1, turn.freshSession ? 1 : 0);
      this.#db.prepare("UPDATE threads SET lastActivityAt = ? WHERE id = ?").run(turn.createdAt, turn.threadId);
      if (!rerun) this.#activate(turn.threadId, turn.id);
      if (turn.baseCheckpoint) this.#db.prepare("UPDATE threads SET initialCheckpoint = coalesce(initialCheckpoint, ?) WHERE id = ?")
        .run(turn.baseCheckpoint, turn.threadId);
      for (const { id, name, mimeType, data } of images) {
        this.#db.prepare("INSERT INTO turn_images (id, turnId, name, mimeType, data) VALUES (?, ?, ?, ?, ?)")
          .run(id, turn.id, name, mimeType, data);
      }
      for (const { id, name, data } of attachments) {
        this.#db.prepare("INSERT INTO turn_attachments (id, turnId, name, data) VALUES (?, ?, ?, ?)")
          .run(id, turn.id, name, data.subarray(0, attachmentChunkBytes));
        if (data.length > attachmentChunkBytes) {
          const insert = this.#db.prepare("INSERT INTO attachment_chunks (attachmentId, position, data) VALUES (?, ?, ?)");
          for (let offset = attachmentChunkBytes; offset < data.length; offset += attachmentChunkBytes) {
            insert.run(id, offset, data.subarray(offset, offset + attachmentChunkBytes));
          }
        }
      }
      this.#db.exec("COMMIT");
      return true;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  saveSteers(turn: Turn): void {
    this.#db.prepare("UPDATE turns SET answer = ?, steers = ? WHERE id = ?")
      .run(turn.answer, JSON.stringify(turn.steers ?? []), turn.id);
  }

  saveContextUsage(id: string, usage: NonNullable<Turn["contextUsage"]>): void {
    this.#db.prepare("UPDATE turns SET contextUsage = ? WHERE id = ? AND contextUsage IS NULL")
      .run(JSON.stringify(usage), id);
  }

  finish(turn: Turn, session?: NativeSessionRecord, origin?: { nativeKey?: string }, rerunProjectId?: string): ThreadReadState | undefined {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const newlyCompleted = turn.status === "completed"
        && this.#db.prepare("SELECT status FROM turns WHERE id = ?").get(turn.id)?.status === "running";
      this.#db.prepare(`
        UPDATE turns SET answer = ?, reasoning = ?, steers = ?, activities = ?, changes = ?, additions = ?, deletions = ?,
          status = ?, error = ?, completedAt = ?, afterCheckpoint = ?, gitBranch = ?, changesBaseCheckpoint = ?, contextUsage = ? WHERE id = ?
      `).run(turn.answer, turn.reasoning ?? "", JSON.stringify(turn.steers ?? []), JSON.stringify(turn.activities), JSON.stringify(turn.changes),
        turn.changes.reduce((sum, change) => sum + change.additions, 0),
        turn.changes.reduce((sum, change) => sum + change.deletions, 0), turn.status,
        turn.error, turn.completedAt, turn.afterCheckpoint ?? null, turn.gitBranch ?? null, turn.changesBaseCheckpoint ?? null,
        turn.contextUsage ? JSON.stringify(turn.contextUsage) : null, turn.id);
      this.#db.prepare("UPDATE threads SET lastActivityAt = ? WHERE id = ?").run(turn.completedAt ?? Date.now(), turn.threadId);
      if (rerunProjectId) {
        if (turn.status === "completed") this.#activate(turn.threadId, turn.id);
        this.clearRecovery(rerunProjectId);
      }
      if (session && turn.status === "completed") {
        this.saveNativeSession({ ...session, throughTurnId: turn.id });
      } else if (session && (rerunProjectId || turn.freshSession) && (origin || (session.provider !== "claude" && session.provider !== "pi"))) {
        this.saveNativeSession({ ...session, throughTurnId: null });
        this.#db.prepare("UPDATE harness_sessions SET retired = 1 WHERE threadId = ? AND nativeSessionId = ?")
          .run(session.threadId, session.nativeSessionId);
      }
      // Branch deletion needs the link to an Antigravity session that holds a partial reply.
      const partialAntigravityReply = turn.provider === "antigravity" && turn.status === "interrupted" && turn.answer.trim();
      if (session && origin && (turn.status === "completed" || partialAntigravityReply)) {
        this.#saveOrigin(turn.id, session.nativeSessionId, origin.nativeKey ?? null);
      }
      const notification = newlyCompleted ? this.#db.prepare(`
        INSERT INTO thread_notifications (threadId, completed) VALUES (?, 1)
        ON CONFLICT(threadId) DO UPDATE SET completed = completed + 1
        RETURNING completed, read
      `).get(turn.threadId) as ThreadReadState : undefined;
      this.#db.exec("COMMIT");
      return notification;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }
}
