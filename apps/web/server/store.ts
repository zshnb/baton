import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NativeTranscriptTurn, PermissionMode } from "@baton/harness";
import type { Activity, Change, ConversationWidth, FileAttachment, ImageAttachment, NativeSessionRecord, Opened, Project, Provider, ProviderSettings, QueueMode, SteeredMessage, Thread, ThreadReadState, ThreadView, Turn, Workspace } from "../src/types.ts";

export type StoredImage = ImageAttachment & { data: Uint8Array };
export type StoredAttachment = FileAttachment & { data: Uint8Array };
type ProjectFields = Omit<Project, "id">;
type ThreadRow = Omit<Thread, "projectId"> & { projectId: string; standalone: number; path: string };
// Standalone threads use their own Git workspace for checkpoints.
const selectThreads = "SELECT threads.*, projects.standalone, projects.path FROM threads JOIN projects ON projects.id = threads.projectId";

function publicThread({ standalone, path, ...thread }: ThreadRow): Thread {
  return standalone ? { ...thread, projectId: null, workspacePath: path } : thread;
}
type TurnRow = Omit<Turn, "activities" | "changes" | "external" | "images" | "attachments" | "steers" | "variants" | "canRerun"> & {
  activities: string;
  changes: string;
  external: number | null;
  images: string;
  attachments: string;
  steers: string;
  preferred: number;
};
type NativeOrigin = {
  id: string;
  prompt: string;
  answer: string;
  steers: string;
  sessionId: string | null;
  nativeKey: string | null;
  promptHash: string | null;
  answerHash: string | null;
  external: number | null;
};

const normalize = (text: string) => text.trim().replace(/\s+/g, " ");
const fingerprint = (text: string) => createHash("sha256").update(normalize(text)).digest("hex");

function legacyPrompt(prompt: string): string {
  const separator = "\n\nCurrent request:\n";
  const split = prompt.lastIndexOf(separator);
  return prompt.startsWith("Prior turns from the same thread (JSON):\n") && split >= 0
    ? prompt.slice(split + separator.length) : prompt;
}

export class Store {
  #db: DatabaseSync;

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
        baseCheckpoint TEXT, afterCheckpoint TEXT
      );
      CREATE INDEX IF NOT EXISTS turns_parent ON turns(parentId);
      CREATE INDEX IF NOT EXISTS turns_variant ON turns(variantGroupId);
      CREATE INDEX IF NOT EXISTS turns_thread ON turns(threadId, createdAt);
      CREATE TABLE IF NOT EXISTS turn_images (
        id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE, name TEXT NOT NULL,
        mimeType TEXT NOT NULL, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turn_images_turn ON turn_images(turnId);
      CREATE TABLE IF NOT EXISTS turn_attachments (
        id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE, name TEXT NOT NULL, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turn_attachments_turn ON turn_attachments(turnId);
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
      CREATE TABLE IF NOT EXISTS harness_sessions (
        threadId TEXT NOT NULL REFERENCES threads(id), provider TEXT NOT NULL, profile TEXT NOT NULL,
        nativeSessionId TEXT NOT NULL, throughTurnId TEXT REFERENCES turns(id), forkedThroughNativeTurnId TEXT,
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
      threads: (this.#db.prepare(`${selectThreads} ORDER BY threads.rowid DESC`).all() as ThreadRow[]).map(publicThread),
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
    const rows = this.#db.prepare(`
      SELECT turns.*, native_turn_origins.external, (
        SELECT json_group_array(json_object('id', id, 'name', name, 'mimeType', mimeType))
        FROM (SELECT id, name, mimeType FROM turn_images WHERE turnId = turns.id ORDER BY rowid)
      ) AS images, (
        SELECT json_group_array(json_object('id', id, 'name', name))
        FROM (SELECT id, name FROM turn_attachments WHERE turnId = turns.id ORDER BY rowid)
      ) AS attachments FROM turns
      LEFT JOIN native_turn_origins ON native_turn_origins.turnId = turns.id
      WHERE ${selection} ORDER BY turns.rowid
    `).all(id) as TurnRow[];
    return rows.map(({ external, images, attachments, steers, reasoning, preferred: _, ...row }) => ({
      ...row,
      activities: JSON.parse(row.activities) as Activity[],
      changes: JSON.parse(row.changes) as Change[],
      ...(external ? { external: true as const } : {}),
      ...(images !== "[]" ? { images: JSON.parse(images) as ImageAttachment[] } : {}),
      ...(attachments !== "[]" ? { attachments: JSON.parse(attachments) as FileAttachment[] } : {}),
      ...(steers !== "[]" ? { steers: JSON.parse(steers) as SteeredMessage[] } : {}),
      ...(reasoning ? { reasoning } : {}),
    }));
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

  branchTip(id: string): string {
    const select = this.#db.prepare("SELECT id FROM turns WHERE parentId = ? ORDER BY preferred DESC, rowid DESC LIMIT 1");
    let next: string | undefined;
    while ((next = select.get(id)?.id as string | undefined)) id = next;
    return id;
  }

  view(threadId: string, leaf?: string): ThreadView {
    const thread = this.thread(threadId);
    const active = new Set(this.turns(threadId).map(({ id }) => id));
    const turns = this.turns(threadId, leaf);
    const summaries = (condition: string, value: string) => (this.#db.prepare(`
      SELECT id, provider, modelLabel, status, afterCheckpoint,
        coalesce((SELECT sum(json_extract(value, '$.additions')) FROM json_each(changes)), 0) AS additions,
        coalesce((SELECT sum(json_extract(value, '$.deletions')) FROM json_each(changes)), 0) AS deletions
      FROM turns WHERE ${condition} ORDER BY rowid
    `).all(value) as Array<Pick<Turn, "id" | "provider" | "modelLabel" | "status"> & { afterCheckpoint: string | null; additions: number; deletions: number }>)
      .map(({ afterCheckpoint, ...row }) => ({
        ...row, applied: active.has(row.id), canApply: row.status === "completed" && !!afterCheckpoint, canCompare: !!afterCheckpoint,
      }));
    const root = turns[0];
    const visibleRoots = root ? new Set(summaries("variantGroupId = ?", root.variantGroupId!).map(({ id }) => id)) : new Set<string>();
    const detachedRoots = summaries("threadId = ? AND parentId IS NULL", threadId).filter(({ id }) => !visibleRoots.has(id));
    return {
      activeLeafTurnId: thread?.activeLeafTurnId ?? null, initialCheckpoint: thread?.initialCheckpoint ?? null,
      ...(detachedRoots.length ? { detachedRoots } : {}),
      turns: turns.map((turn) => {
        const group = summaries("variantGroupId = ?", turn.variantGroupId!);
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
      UNION SELECT initialCheckpoint FROM threads WHERE id = ?
    `).all(threadId, threadId, threadId);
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

  image(id: string): StoredImage | undefined {
    return this.#db.prepare("SELECT id, name, mimeType, data FROM turn_images WHERE id = ?").get(id) as StoredImage | undefined;
  }

  turnImages(turnId: string): StoredImage[] {
    return this.#db.prepare("SELECT id, name, mimeType, data FROM turn_images WHERE turnId = ? ORDER BY rowid").all(turnId) as StoredImage[];
  }

  attachment(id: string): StoredAttachment | undefined {
    return this.#db.prepare("SELECT id, name, data FROM turn_attachments WHERE id = ?").get(id) as StoredAttachment | undefined;
  }

  turnAttachments(turnId: string): StoredAttachment[] {
    return this.#db.prepare("SELECT id, name, data FROM turn_attachments WHERE turnId = ? ORDER BY rowid").all(turnId) as StoredAttachment[];
  }

  nativeSession(threadId: string, provider: Provider, profile: string, branchAnchorId = this.branchAnchor(threadId)): NativeSessionRecord | undefined {
    return this.#db.prepare("SELECT * FROM harness_sessions WHERE threadId = ? AND provider = ? AND profile = ? AND branchAnchorId = ? AND retired = 0 ORDER BY rowid DESC LIMIT 1")
      .get(threadId, provider, profile, branchAnchorId) as NativeSessionRecord | undefined;
  }

  nativeSessions(threadId: string): NativeSessionRecord[] {
    return this.#db.prepare("SELECT * FROM harness_sessions WHERE threadId = ? ORDER BY provider, profile")
      .all(threadId) as NativeSessionRecord[];
  }

  saveNativeSession(session: NativeSessionRecord): void {
    this.#db.prepare(`
      INSERT INTO harness_sessions (threadId, provider, profile, nativeSessionId, throughTurnId, forkedThroughNativeTurnId, branchAnchorId)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(threadId, provider, profile, branchAnchorId, nativeSessionId) DO UPDATE SET
        throughTurnId = excluded.throughTurnId,
        forkedThroughNativeTurnId = excluded.forkedThroughNativeTurnId
    `).run(session.threadId, session.provider, session.profile, session.nativeSessionId, session.throughTurnId, session.forkedThroughNativeTurnId ?? null, session.branchAnchorId ?? this.branchAnchor(session.threadId));
  }

  nativeTurnIds(session: NativeSessionRecord, nativeKeys?: ReadonlySet<string>): Set<string> {
    const rows = this.#db.prepare(`
      SELECT turns.id, native_turn_origins.nativeKey FROM turns JOIN native_turn_origins ON native_turn_origins.turnId = turns.id
      WHERE turns.threadId = ? AND turns.provider = ? AND native_turn_origins.sessionId = ?
    `).all(session.threadId, session.provider, session.nativeSessionId) as { id: string; nativeKey: string | null }[];
    return new Set(rows.filter(({ nativeKey }) => !nativeKeys || (nativeKey !== null && nativeKeys.has(nativeKey))).map(({ id }) => id));
  }

  nativeForkPoint(chain: Turn[], profile: string): { id: string; nativeSessionId: string; nativeKey: string } | undefined {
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

  mergeNativeHistory(session: NativeSessionRecord, transcript: NativeTranscriptTurn[]): number {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.#db.prepare(`
        SELECT turns.id, turns.prompt, turns.answer, turns.steers,
          origin.sessionId, origin.nativeKey, origin.promptHash, origin.answerHash, origin.external
        FROM turns LEFT JOIN native_turn_origins AS origin ON origin.turnId = turns.id
        WHERE turns.threadId = ? AND turns.provider = ?
          AND (turns.status = 'completed' OR
            (turns.provider = 'antigravity' AND turns.status = 'interrupted' AND origin.sessionId IS NOT NULL))
          AND (origin.sessionId IS NULL OR origin.sessionId = ?)
        ORDER BY turns.rowid
      `).all(session.threadId, session.provider, session.nativeSessionId) as NativeOrigin[];
      const activeIds = new Set(this.turns(session.threadId).map(({ id }) => id));
      const linked = new Map(rows.filter(({ nativeKey, id }) => nativeKey && activeIds.has(id)).map((row) => [row.nativeKey, row]));
      const unlinked = rows.filter(({ nativeKey, id }) => !nativeKey && activeIds.has(id));
      const observed = new Set(transcript.map(({ key }) => key));
      if (observed.size !== transcript.length) throw new Error("The provider returned duplicate native turn identifiers.");
      if (session.provider === "antigravity" && [...linked.keys()].some((key) => key && !observed.has(key))) {
        throw new Error("Antigravity history was shortened. Baton kept the existing conversation.");
      }
      const chain = this.turns(session.threadId);
      let parent = chain.at(-1)?.id ?? null;
      let changed = 0;
      const updateAnswer = this.#db.prepare("UPDATE turns SET answer = ? WHERE id = ?");
      const updateSteers = this.#db.prepare("UPDATE turns SET steers = ? WHERE id = ?");
      const restoreSteerOffsets = (row: NativeOrigin, native: NativeTranscriptTurn): boolean => {
        const offsets = native.steerOffsets;
        if (row.steers === "[]" || !offsets?.length
          || (row.answer !== native.answer && row.answer !== native.legacyJoinedAnswer)) return false;
        const steers = JSON.parse(row.steers) as SteeredMessage[];
        if (steers.length !== offsets.length
          || steers.some((steer, index) => normalize(steer.prompt) !== normalize(offsets[index].prompt))
          || steers.every(({ answerOffset }) => answerOffset !== undefined)) return false;
        updateSteers.run(JSON.stringify(steers.map((steer, index) => ({
          ...steer, answerOffset: steer.answerOffset ?? offsets[index].answerOffset,
        }))), row.id);
        return true;
      };
      for (const native of transcript) {
        const promptHash = fingerprint(native.prompt);
        const answerHash = fingerprint(native.answer);
        const existing = linked.get(native.key);
        if (existing) {
          if (session.provider === "antigravity") {
            const legacyMatch = existing.external && native.legacyCombinedPrompt !== undefined &&
              existing.promptHash === fingerprint(native.legacyCombinedPrompt);
            if ((!legacyMatch && existing.promptHash !== promptHash) || (!existing.external && existing.answerHash !== answerHash)) {
              throw new Error("Antigravity history changed before its last synced message. Baton kept the existing conversation.");
            }
          }
          const restored = restoreSteerOffsets(existing, native);
          if (existing.answer === native.legacyJoinedAnswer) {
            updateAnswer.run(native.answer, existing.id);
            this.#db.prepare("UPDATE native_turn_origins SET answerHash = ? WHERE turnId = ?").run(answerHash, existing.id);
            changed++;
            continue;
          }
          if (existing.external && existing.answerHash !== answerHash) {
            const saved = normalize(existing.answer);
            if (!normalize(native.answer).startsWith(saved) && !normalize(native.legacyJoinedAnswer ?? "").startsWith(saved)) {
              throw new Error("A synced native reply was rewritten. Baton kept the existing conversation.");
            }
            this.#db.prepare("UPDATE turns SET answer = ?, completedAt = COALESCE(?, completedAt) WHERE id = ?")
              .run(native.answer, native.completedAt ?? null, existing.id);
            this.#db.prepare("UPDATE native_turn_origins SET answerHash = ? WHERE turnId = ?").run(answerHash, existing.id);
            this.#db.prepare(`
              WITH RECURSIVE
                descendants(id) AS (
                  SELECT id FROM turns WHERE id = ?
                  UNION ALL SELECT t.id FROM turns t JOIN descendants d ON t.parentId = d.id
                ),
                preceding(id, parentId, status, distance) AS (
                  SELECT p.id, p.parentId, p.status, 0 FROM turns t JOIN turns p ON p.id = t.parentId WHERE t.id = ?
                  UNION ALL SELECT p.id, p.parentId, p.status, a.distance + 1
                    FROM turns p JOIN preceding a ON p.id = a.parentId
                )
              UPDATE harness_sessions SET throughTurnId = (
                SELECT id FROM preceding WHERE status = 'completed' ORDER BY distance LIMIT 1
              )
              WHERE threadId = ? AND nativeSessionId != ? AND throughTurnId IN (SELECT id FROM descendants)
            `).run(existing.id, existing.id, session.threadId, session.nativeSessionId);
            changed++;
          } else if (restored) changed++;
          continue;
        }
        const match = unlinked.findIndex((row) => {
          const promptMatches = row.promptHash ? row.promptHash === promptHash
            : fingerprint(row.prompt) === fingerprint(session.provider === "antigravity" ? legacyPrompt(native.prompt) : native.prompt);
          return promptMatches && (row.answer === native.legacyJoinedAnswer || normalize(row.answer) === normalize(native.answer));
        });
        if (match >= 0) {
          const [row] = unlinked.splice(match, 1);
          const restored = restoreSteerOffsets(row, native);
          const reformatted = row.answer === native.legacyJoinedAnswer;
          if (reformatted) updateAnswer.run(native.answer, row.id);
          if (restored || reformatted) changed++;
          this.#saveOrigin(row.id, session.nativeSessionId, native.key, promptHash, answerHash, 0);
          continue;
        }
        const id = randomUUID();
        const now = Date.now();
        this.#db.prepare(`
          INSERT INTO turns (id, parentId, threadId, provider, model, modelLabel, prompt, answer, activities,
            changes, status, error, createdAt, completedAt, variantGroupId, branchAnchorId)
          VALUES (?, ?, ?, ?, '', 'Synced from native client', ?, ?, '[]', '[]', 'completed', NULL, ?, ?, ?, ?)
        `).run(id, parent, session.threadId, session.provider, native.prompt, native.answer,
          native.createdAt ?? now, native.completedAt ?? null, id, session.branchAnchorId ?? this.branchAnchor(session.threadId));
        this.#saveOrigin(id, session.nativeSessionId, native.key, promptHash, answerHash, 1);
        parent = id;
        this.#activate(session.threadId, id);
        changed++;
      }
      this.#db.exec("COMMIT");
      return changed;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #saveOrigin(turnId: string, sessionId: string, nativeKey: string | null, promptHash: string, answerHash: string, external: number): void {
    this.#db.prepare(`
      INSERT INTO native_turn_origins (turnId, sessionId, nativeKey, promptHash, answerHash, external)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(turnId) DO UPDATE SET sessionId = excluded.sessionId, nativeKey = excluded.nativeKey,
        promptHash = excluded.promptHash, answerHash = excluded.answerHash
    `).run(turnId, sessionId, nativeKey, promptHash, answerHash, external);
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
      const latest = this.#db.prepare("SELECT * FROM threads WHERE projectId = ? ORDER BY rowid DESC LIMIT 1")
        .get(project.id) as Thread | undefined;
      const thread = latest ?? this.createThread(project.id);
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
    this.#db.prepare("INSERT INTO threads (id, projectId, title) VALUES (?, ?, ?)").run(id, projectId, "New thread");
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
        const title = turn.prompt.replace(/\s+/g, " ").trim() || images[0]?.name || attachments[0]?.name || "New thread";
        this.#db.prepare("UPDATE threads SET title = ? WHERE id = ?")
          .run(title.length > 38 ? title.slice(0, 37) + "…" : title, turn.threadId);
      }
      this.#db.prepare(`
        INSERT INTO turns (id, parentId, threadId, provider, model, modelLabel, prompt, answer, activities,
          changes, status, error, createdAt, completedAt, variantGroupId, branchAnchorId, baseCheckpoint, preferred)
          VALUES (?, ?, ?, ?, ?, ?, ?, '', '[]', '[]', ?, NULL, ?, NULL, ?, ?, ?, ?)
      `).run(turn.id, turn.parentId, turn.threadId, turn.provider, turn.model, turn.modelLabel,
        turn.prompt, turn.status, turn.createdAt, turn.variantGroupId, turn.branchAnchorId, turn.baseCheckpoint, rerun ? 0 : 1);
      if (!rerun) this.#activate(turn.threadId, turn.id);
      if (turn.baseCheckpoint) this.#db.prepare("UPDATE threads SET initialCheckpoint = coalesce(initialCheckpoint, ?) WHERE id = ?")
        .run(turn.baseCheckpoint, turn.threadId);
      for (const { id, name, mimeType, data } of images) {
        this.#db.prepare("INSERT INTO turn_images (id, turnId, name, mimeType, data) VALUES (?, ?, ?, ?, ?)")
          .run(id, turn.id, name, mimeType, data);
      }
      for (const { id, name, data } of attachments) {
        this.#db.prepare("INSERT INTO turn_attachments (id, turnId, name, data) VALUES (?, ?, ?, ?)").run(id, turn.id, name, data);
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

  finish(turn: Turn, session?: NativeSessionRecord, origin?: { wirePrompt: string; nativeKey?: string }, rerunProjectId?: string): ThreadReadState | undefined {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const newlyCompleted = turn.status === "completed"
        && this.#db.prepare("SELECT status FROM turns WHERE id = ?").get(turn.id)?.status === "running";
      this.#db.prepare(`
        UPDATE turns SET answer = ?, reasoning = ?, steers = ?, activities = ?, changes = ?, status = ?, error = ?, completedAt = ?, afterCheckpoint = ? WHERE id = ?
      `).run(turn.answer, turn.reasoning ?? "", JSON.stringify(turn.steers ?? []), JSON.stringify(turn.activities), JSON.stringify(turn.changes), turn.status,
        turn.error, turn.completedAt, turn.afterCheckpoint ?? null, turn.id);
      if (rerunProjectId) {
        if (turn.status === "completed") this.#activate(turn.threadId, turn.id);
        this.clearRecovery(rerunProjectId);
      }
      if (session && turn.status === "completed") {
        this.saveNativeSession({ ...session, throughTurnId: turn.id });
      } else if (session && rerunProjectId && origin) {
        this.saveNativeSession({ ...session, throughTurnId: null });
        this.#db.prepare("UPDATE harness_sessions SET retired = 1 WHERE threadId = ? AND nativeSessionId = ?")
          .run(session.threadId, session.nativeSessionId);
      }
      const replayableInterruption = turn.provider === "antigravity" && turn.status === "interrupted" && turn.answer.trim();
      if (session && origin && (turn.status === "completed" || replayableInterruption)) {
        this.#saveOrigin(turn.id, session.nativeSessionId, origin.nativeKey ?? null,
          fingerprint(origin.wirePrompt), fingerprint(turn.answer), 0);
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
