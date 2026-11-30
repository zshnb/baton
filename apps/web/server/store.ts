import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NativeTranscriptTurn, PermissionMode } from "@baton/harness";
import type { Activity, Change, ImageAttachment, NativeSessionRecord, Opened, Project, Provider, ProviderSettings, QueueMode, SteeredMessage, Thread, Turn, Workspace } from "../src/types.ts";

export type StoredImage = ImageAttachment & { data: Uint8Array };
type TurnRow = Omit<Turn, "activities" | "changes" | "external" | "images" | "steers"> & {
  activities: string;
  changes: string;
  external: number | null;
  images: string;
  steers: string;
};
type NativeOrigin = {
  id: string;
  prompt: string;
  answer: string;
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
    const file = join(directory, "baton.sqlite");
    this.#db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, branch TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY, parentId TEXT REFERENCES turns(id), threadId TEXT NOT NULL REFERENCES threads(id),
        provider TEXT NOT NULL, model TEXT NOT NULL, modelLabel TEXT NOT NULL,
        prompt TEXT NOT NULL, answer TEXT NOT NULL, activities TEXT NOT NULL, changes TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, createdAt INTEGER NOT NULL, completedAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS turns_thread ON turns(threadId, createdAt);
      CREATE TABLE IF NOT EXISTS turn_images (
        id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE, name TEXT NOT NULL,
        mimeType TEXT NOT NULL, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS turn_images_turn ON turn_images(turnId);
      CREATE TABLE IF NOT EXISTS provider_settings (provider TEXT PRIMARY KEY, settings TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS appearance (id INTEGER PRIMARY KEY CHECK (id = 1), theme TEXT NOT NULL CHECK (theme IN ('light', 'dark')));
      CREATE TABLE IF NOT EXISTS permissions (
        id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('auto', 'full-access'))
      );
      CREATE TABLE IF NOT EXISTS queue_preferences (
        id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL CHECK (mode IN ('queue', 'steer', 'off'))
      );
      CREATE TABLE IF NOT EXISTS harness_sessions (
        threadId TEXT NOT NULL REFERENCES threads(id), provider TEXT NOT NULL, profile TEXT NOT NULL,
        nativeSessionId TEXT NOT NULL, throughTurnId TEXT REFERENCES turns(id), forkedThroughNativeTurnId TEXT,
        PRIMARY KEY (threadId, provider, profile)
      );
      CREATE TABLE IF NOT EXISTS native_turn_origins (
        turnId TEXT PRIMARY KEY REFERENCES turns(id), sessionId TEXT NOT NULL, nativeKey TEXT,
        promptHash TEXT NOT NULL, answerHash TEXT NOT NULL, external INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS native_turn_origins_session ON native_turn_origins(sessionId);
    `);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const turnColumns = new Set(this.#db.prepare("PRAGMA table_info(turns)").all().map(({ name }) => name));
      if (!turnColumns.has("reasoning")) this.#db.exec("ALTER TABLE turns ADD COLUMN reasoning TEXT NOT NULL DEFAULT ''");
      if (!turnColumns.has("steers")) this.#db.exec("ALTER TABLE turns ADD COLUMN steers TEXT NOT NULL DEFAULT '[]'");
      const sessionColumns = this.#db.prepare("PRAGMA table_info(harness_sessions)").all();
      if (!sessionColumns.some(({ name }) => name === "forkedThroughNativeTurnId")) {
        this.#db.exec("ALTER TABLE harness_sessions ADD COLUMN forkedThroughNativeTurnId TEXT");
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.close();
      throw error;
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
      projects: this.#db.prepare("SELECT * FROM projects ORDER BY rowid").all() as Project[],
      threads: this.#db.prepare("SELECT * FROM threads ORDER BY rowid DESC").all() as Thread[],
    };
  }

  project(id: string): Project | undefined {
    return this.#db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Project | undefined;
  }

  thread(id: string): Thread | undefined {
    return this.#db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as Thread | undefined;
  }

  turns(threadId: string): Turn[] {
    const rows = this.#db.prepare(`
      SELECT turns.*, native_turn_origins.external, (
        SELECT json_group_array(json_object('id', id, 'name', name, 'mimeType', mimeType))
        FROM (SELECT id, name, mimeType FROM turn_images WHERE turnId = turns.id ORDER BY rowid)
      ) AS images FROM turns
      LEFT JOIN native_turn_origins ON native_turn_origins.turnId = turns.id
      WHERE threadId = ? ORDER BY turns.rowid
    `)
      .all(threadId) as TurnRow[];
    return rows.map(({ external, images, steers, reasoning, ...row }) => ({
      ...row,
      activities: JSON.parse(row.activities) as Activity[],
      changes: JSON.parse(row.changes) as Change[],
      ...(external ? { external: true as const } : {}),
      ...(images !== "[]" ? { images: JSON.parse(images) as ImageAttachment[] } : {}),
      ...(steers !== "[]" ? { steers: JSON.parse(steers) as SteeredMessage[] } : {}),
      ...(reasoning ? { reasoning } : {}),
    }));
  }

  image(id: string): StoredImage | undefined {
    return this.#db.prepare("SELECT id, name, mimeType, data FROM turn_images WHERE id = ?").get(id) as StoredImage | undefined;
  }

  turnImages(turnId: string): StoredImage[] {
    return this.#db.prepare("SELECT id, name, mimeType, data FROM turn_images WHERE turnId = ? ORDER BY rowid").all(turnId) as StoredImage[];
  }

  nativeSession(threadId: string, provider: Provider, profile: string): NativeSessionRecord | undefined {
    return this.#db.prepare("SELECT * FROM harness_sessions WHERE threadId = ? AND provider = ? AND profile = ?")
      .get(threadId, provider, profile) as NativeSessionRecord | undefined;
  }

  nativeSessions(threadId: string): NativeSessionRecord[] {
    return this.#db.prepare("SELECT * FROM harness_sessions WHERE threadId = ? ORDER BY provider, profile")
      .all(threadId) as NativeSessionRecord[];
  }

  saveNativeSession(session: NativeSessionRecord): void {
    this.#db.prepare(`
      INSERT INTO harness_sessions (threadId, provider, profile, nativeSessionId, throughTurnId, forkedThroughNativeTurnId)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(threadId, provider, profile) DO UPDATE SET
        nativeSessionId = excluded.nativeSessionId, throughTurnId = excluded.throughTurnId,
        forkedThroughNativeTurnId = excluded.forkedThroughNativeTurnId
    `).run(session.threadId, session.provider, session.profile, session.nativeSessionId, session.throughTurnId, session.forkedThroughNativeTurnId ?? null);
  }

  nativeTurnIds(session: NativeSessionRecord, nativeKeys?: ReadonlySet<string>): Set<string> {
    const rows = this.#db.prepare(`
      SELECT turns.id, native_turn_origins.nativeKey FROM turns JOIN native_turn_origins ON native_turn_origins.turnId = turns.id
      WHERE turns.threadId = ? AND turns.provider = ? AND native_turn_origins.sessionId = ?
    `).all(session.threadId, session.provider, session.nativeSessionId) as { id: string; nativeKey: string | null }[];
    return new Set(rows.filter(({ nativeKey }) => !nativeKeys || (nativeKey !== null && nativeKeys.has(nativeKey))).map(({ id }) => id));
  }

  mergeNativeHistory(session: NativeSessionRecord, transcript: NativeTranscriptTurn[]): number {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.#db.prepare(`
        SELECT turns.id, turns.prompt, turns.answer, origin.sessionId, origin.nativeKey, origin.promptHash, origin.answerHash, origin.external
        FROM turns LEFT JOIN native_turn_origins AS origin ON origin.turnId = turns.id
        WHERE turns.threadId = ? AND turns.provider = ?
          AND (turns.status = 'completed' OR
            (turns.provider = 'antigravity' AND turns.status = 'interrupted' AND origin.sessionId IS NOT NULL))
          AND (origin.sessionId IS NULL OR origin.sessionId = ?)
        ORDER BY turns.rowid
      `).all(session.threadId, session.provider, session.nativeSessionId) as NativeOrigin[];
      const linked = new Map(rows.filter(({ nativeKey }) => nativeKey).map((row) => [row.nativeKey, row]));
      const unlinked = rows.filter(({ nativeKey }) => !nativeKey);
      const observed = new Set(transcript.map(({ key }) => key));
      if (observed.size !== transcript.length) throw new Error("The provider returned duplicate native turn identifiers.");
      if (session.provider === "antigravity" && [...linked.keys()].some((key) => key && !observed.has(key))) {
        throw new Error("Antigravity history was shortened. Baton kept the existing conversation.");
      }
      let parent = this.#db.prepare("SELECT id FROM turns WHERE threadId = ? ORDER BY rowid DESC LIMIT 1").get(session.threadId)?.id ?? null;
      let changed = 0;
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
          if (existing.external && existing.answerHash !== answerHash) {
            if (!normalize(native.answer).startsWith(normalize(existing.answer))) {
              throw new Error("A synced native reply was rewritten. Baton kept the existing conversation.");
            }
            this.#db.prepare("UPDATE turns SET answer = ?, completedAt = COALESCE(?, completedAt) WHERE id = ?")
              .run(native.answer, native.completedAt ?? null, existing.id);
            this.#db.prepare("UPDATE native_turn_origins SET answerHash = ? WHERE turnId = ?").run(answerHash, existing.id);
            this.#db.prepare(`
              UPDATE harness_sessions SET throughTurnId = (
                SELECT id FROM turns WHERE threadId = ? AND status = 'completed'
                  AND rowid < (SELECT rowid FROM turns WHERE id = ?) ORDER BY rowid DESC LIMIT 1
              )
              WHERE threadId = ? AND nativeSessionId != ? AND throughTurnId IN (
                SELECT id FROM turns WHERE threadId = ? AND rowid >= (SELECT rowid FROM turns WHERE id = ?)
              )
            `).run(session.threadId, existing.id, session.threadId, session.nativeSessionId, session.threadId, existing.id);
            changed++;
          }
          continue;
        }
        const match = unlinked.findIndex((row) => {
          const promptMatches = row.promptHash ? row.promptHash === promptHash
            : fingerprint(row.prompt) === fingerprint(session.provider === "antigravity" ? legacyPrompt(native.prompt) : native.prompt);
          return promptMatches && normalize(row.answer) === normalize(native.answer);
        });
        if (match >= 0) {
          const [row] = unlinked.splice(match, 1);
          this.#saveOrigin(row.id, session.nativeSessionId, native.key, promptHash, answerHash, 0);
          continue;
        }
        const id = randomUUID();
        const now = Date.now();
        this.#db.prepare(`
          INSERT INTO turns (id, parentId, threadId, provider, model, modelLabel, prompt, answer, activities,
            changes, status, error, createdAt, completedAt)
          VALUES (?, ?, ?, ?, '', 'Synced from native client', ?, ?, '[]', '[]', 'completed', NULL, ?, ?)
        `).run(id, parent, session.threadId, session.provider, native.prompt, native.answer,
          native.createdAt ?? now, native.completedAt ?? null);
        this.#saveOrigin(id, session.nativeSessionId, native.key, promptHash, answerHash, 1);
        parent = id;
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

  openProject(fields: Omit<Project, "id">): Opened {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const project = this.#db.prepare(`
        INSERT INTO projects (id, name, path, branch) VALUES (?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET branch = excluded.branch RETURNING *
      `).get(randomUUID(), fields.name, fields.path, fields.branch) as Project;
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

  createThread(projectId: string): Thread {
    const thread = { id: randomUUID(), projectId, title: "New thread" };
    this.#db.prepare("INSERT INTO threads (id, projectId, title) VALUES (?, ?, ?)")
      .run(thread.id, thread.projectId, thread.title);
    return thread;
  }

  moveEmptyThread(id: string, projectId: string): Thread | undefined {
    return this.#db.prepare(`
      UPDATE threads SET projectId = ? WHERE id = ?
        AND NOT EXISTS (SELECT 1 FROM turns WHERE threadId = threads.id)
        AND NOT EXISTS (SELECT 1 FROM harness_sessions WHERE threadId = threads.id)
      RETURNING *
    `).get(projectId, id) as Thread | undefined;
  }

  deleteThread(id: string): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare("DELETE FROM native_turn_origins WHERE turnId IN (SELECT id FROM turns WHERE threadId = ?)").run(id);
      this.#db.prepare("DELETE FROM harness_sessions WHERE threadId = ?").run(id);
      this.#db.prepare("DELETE FROM turns WHERE threadId = ?").run(id);
      this.#db.prepare("DELETE FROM threads WHERE id = ?").run(id);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  start(turn: Turn, projectId: string, images: StoredImage[] = []): boolean {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      if (this.thread(turn.threadId)?.projectId !== projectId) {
        this.#db.exec("ROLLBACK");
        return false;
      }
      const parent = this.#db.prepare("SELECT id FROM turns WHERE threadId = ? ORDER BY rowid DESC LIMIT 1").get(turn.threadId);
      if (!parent) {
        const title = turn.prompt.replace(/\s+/g, " ").trim() || images[0]?.name || "New thread";
        this.#db.prepare("UPDATE threads SET title = ? WHERE id = ?")
          .run(title.length > 38 ? title.slice(0, 37) + "…" : title, turn.threadId);
      }
      this.#db.prepare(`
        INSERT INTO turns (id, parentId, threadId, provider, model, modelLabel, prompt, answer, activities,
          changes, status, error, createdAt, completedAt) VALUES (?, ?, ?, ?, ?, ?, ?, '', '[]', '[]', ?, NULL, ?, NULL)
      `).run(turn.id, turn.parentId, turn.threadId, turn.provider, turn.model, turn.modelLabel,
        turn.prompt, turn.status, turn.createdAt);
      for (const { id, name, mimeType, data } of images) {
        this.#db.prepare("INSERT INTO turn_images (id, turnId, name, mimeType, data) VALUES (?, ?, ?, ?, ?)")
          .run(id, turn.id, name, mimeType, data);
      }
      this.#db.exec("COMMIT");
      return true;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  saveSteers(turn: Turn): void {
    this.#db.prepare("UPDATE turns SET steers = ? WHERE id = ?").run(JSON.stringify(turn.steers ?? []), turn.id);
  }

  finish(turn: Turn, session?: NativeSessionRecord, origin?: { wirePrompt: string; nativeKey?: string }): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#db.prepare(`
        UPDATE turns SET answer = ?, reasoning = ?, steers = ?, activities = ?, changes = ?, status = ?, error = ?, completedAt = ? WHERE id = ?
      `).run(turn.answer, turn.reasoning ?? "", JSON.stringify(turn.steers ?? []), JSON.stringify(turn.activities), JSON.stringify(turn.changes), turn.status,
        turn.error, turn.completedAt, turn.id);
      if (session && turn.status === "completed") {
        this.saveNativeSession({ ...session, throughTurnId: turn.id });
      }
      const replayableInterruption = turn.provider === "antigravity" && turn.status === "interrupted" && turn.answer.trim();
      if (session && origin && (turn.status === "completed" || replayableInterruption)) {
        this.#saveOrigin(turn.id, session.nativeSessionId, origin.nativeKey ?? null,
          fingerprint(origin.wirePrompt), fingerprint(turn.answer), 0);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }
}
