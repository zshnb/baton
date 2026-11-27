import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Activity, Change, Opened, Project, Provider, ProviderSettings, Thread, Turn, Workspace } from "../src/types.ts";

type TurnRow = Omit<Turn, "activities" | "changes"> & { activities: string; changes: string };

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
      CREATE TABLE IF NOT EXISTS provider_settings (provider TEXT PRIMARY KEY, settings TEXT NOT NULL);
    `);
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
    const rows = this.#db.prepare("SELECT * FROM turns WHERE threadId = ? ORDER BY createdAt, rowid")
      .all(threadId) as TurnRow[];
    return rows.map((row) => ({
      ...row,
      activities: JSON.parse(row.activities) as Activity[],
      changes: JSON.parse(row.changes) as Change[],
    }));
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

  start(turn: Turn): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const parent = this.#db.prepare("SELECT id FROM turns WHERE threadId = ? ORDER BY rowid DESC LIMIT 1").get(turn.threadId);
      if (!parent) {
        const title = turn.prompt.replace(/\s+/g, " ").trim();
        this.#db.prepare("UPDATE threads SET title = ? WHERE id = ?")
          .run(title.length > 38 ? title.slice(0, 37) + "…" : title, turn.threadId);
      }
      this.#db.prepare(`
        INSERT INTO turns (id, parentId, threadId, provider, model, modelLabel, prompt, answer, activities,
          changes, status, error, createdAt, completedAt) VALUES (?, ?, ?, ?, ?, ?, ?, '', '[]', '[]', ?, NULL, ?, NULL)
      `).run(turn.id, turn.parentId, turn.threadId, turn.provider, turn.model, turn.modelLabel,
        turn.prompt, turn.status, turn.createdAt);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  finish(turn: Turn): void {
    this.#db.prepare(`
      UPDATE turns SET answer = ?, activities = ?, changes = ?, status = ?, error = ?, completedAt = ? WHERE id = ?
    `).run(turn.answer, JSON.stringify(turn.activities), JSON.stringify(turn.changes), turn.status,
      turn.error, turn.completedAt, turn.id);
  }

  close(): void {
    this.#db.close();
  }
}
