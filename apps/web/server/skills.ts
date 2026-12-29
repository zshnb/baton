import { constants } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { parse } from "yaml";
import { extractSkillMentions, isSkillName } from "../src/mentions.ts";
import type { Provider, Skill, SkillScope } from "../src/types.ts";
import { providerDirectory } from "./providers.ts";

const scopeOrder: SkillScope[] = ["project", "provider", "native", "user", "system"];
const cacheDuration = 30_000;
const cacheLimit = 16;
const resultsLimit = 12;
const headerBytes = 8_192;

const projectRoots: Record<Provider, string[]> = {
  codex: [".codex/skills"], claude: [".claude/skills"],
  antigravity: [".agent/skills"], deepseek: [".dsh/skills"], pi: [".pi/skills"],
};
const nativeRoots: Record<Provider, string[]> = {
  codex: [".codex/skills"], claude: [".claude/skills"], deepseek: [".dsh/skills"],
  antigravity: [".gemini/config/skills", ".gemini/skills", ".gemini/antigravity/skills"],
  pi: [".pi/agent/skills"],
};
const nativeHomeVariable: Partial<Record<Provider, string>> = {
  codex: "CODEX_HOME", claude: "CLAUDE_CONFIG_DIR", deepseek: "DSH_HOME", pi: "PI_CODING_AGENT_DIR",
};

export async function readSkillManifest(path: string, directoryName: string): Promise<Pick<Skill, "name" | "description"> | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return;
  try {
    if (!(await file.stat()).isFile()) return;
    const buffer = Buffer.alloc(headerBytes);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf8", 0, bytesRead);
    const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(text);
    const values: unknown = header?.index === 0 ? parse(header[1], { maxAliasCount: 0 }) : undefined;
    const fields = values && typeof values === "object" ? values as Record<string, unknown> : {};
    const name = typeof fields.name === "string" ? fields.name.trim() : directoryName;
    const description = [fields.description, fields.short_description].find((value) => typeof value === "string" && value.trim());
    if (isSkillName(name)) return { name, description: typeof description === "string" ? description.trim().slice(0, 1_024) : "" };
  } catch {
    // A malformed or unreadable skill should not hide the rest of the list.
  } finally {
    await file.close();
  }
}

async function scanSkills(root: string, scope: SkillScope, skills: Map<string, Skill>, files: Set<string>) {
  const directories = new Set<string>();
  async function visit(path: string, depth: number): Promise<void> {
    const identity = await realpath(path).catch(() => undefined);
    if (!identity || directories.has(identity)) return;
    directories.add(identity);
    if (depth > 0) {
      const manifest = join(path, "SKILL.md");
      const skill = await readSkillManifest(manifest, basename(path));
      if (skill) {
        const target = await realpath(manifest).catch(() => undefined);
        const key = skill.name.toLowerCase();
        if (target && !files.has(target) && !skills.has(key)) {
          files.add(target);
          skills.set(key, { ...skill, scope, path: manifest });
        }
        return;
      }
    }
    if (depth === 2) return;
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.name.startsWith(".") && entry.name !== "node_modules" && (entry.isDirectory() || entry.isSymbolicLink())) {
        await visit(join(path, entry.name), depth + 1);
      }
    }
  }
  await visit(root, 0);
}

function matchRank(skill: Skill, query: string): number {
  const name = skill.name.toLowerCase();
  if (!query || name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (skill.description.toLowerCase().includes(query)) return 3;
  let position = 0;
  for (const char of name) {
    if (char === query[position] && ++position === query.length) return 4;
  }
  return Infinity;
}

type Index = { provider: Provider; root?: string; expires: number; skills: Promise<Map<string, Skill>> };

export class SkillSearch {
  #indexes = new Map<string, Index>();
  readonly #directory: string;
  readonly #home: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #getSharedDir?: () => string;

  constructor(directory: string, { home = homedir(), env = process.env, getSharedDir }: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    getSharedDir?: () => string;
  } = {}) {
    this.#directory = directory;
    this.#home = home;
    this.#env = env;
    this.#getSharedDir = getSharedDir;
  }

  async #scan(provider: Provider, root?: string): Promise<Map<string, Skill>> {
    const profile = providerDirectory(provider, this.#directory);
    const homeVariable = nativeHomeVariable[provider];
    const configuredHome = homeVariable && this.#env[homeVariable];
    const sharedDir = this.#getSharedDir?.();
    const userRoots = [
      ...(sharedDir && isAbsolute(sharedDir) ? [sharedDir] : []),
      join(this.#home, ".agents/skills"),
    ];
    const roots: Record<SkillScope, string[]> = {
      project: root ? [".agents/skills", ...projectRoots[provider]].map((path) => join(root, path)) : [],
      provider: [join(profile, provider === "antigravity" ? "config/skills" : "skills")],
      native: [
        ...(configuredHome && isAbsolute(configuredHome) ? [join(configuredHome, "skills")] : []),
        ...nativeRoots[provider].map((path) => join(this.#home, path)),
      ],
      user: [...new Set(userRoots)],
      system: provider === "codex" ? [join(profile, "skills/.system")]
        : provider === "antigravity" ? [join(profile, "antigravity-cli/builtin/skills")] : [],
    };
    const skills = new Map<string, Skill>();
    const files = new Set<string>();
    for (const scope of scopeOrder) {
      for (const path of roots[scope]) await scanSkills(path, scope, skills, files);
    }
    return skills;
  }

  #index(provider: Provider, root?: string): Promise<Map<string, Skill>> {
    const key = JSON.stringify([provider, root]);
    const cached = this.#indexes.get(key);
    this.#indexes.delete(key);
    if (cached && cached.expires > Date.now()) {
      this.#indexes.set(key, cached);
      return cached.skills;
    }
    const entry = { provider, root, expires: Infinity, skills: this.#scan(provider, root) };
    this.#indexes.set(key, entry);
    if (this.#indexes.size > cacheLimit) this.#indexes.delete(this.#indexes.keys().next().value!);
    void entry.skills.then(
      () => { entry.expires = Date.now() + cacheDuration; },
      () => { if (this.#indexes.get(key) === entry) this.#indexes.delete(key); },
    );
    return entry.skills;
  }

  invalidate(root: string, provider?: Provider): void {
    for (const [key, entry] of this.#indexes) {
      if (entry.root === root || (provider && entry.provider === provider)) this.#indexes.delete(key);
    }
  }

  invalidateAll(): void {
    this.#indexes.clear();
  }

  async search(provider: Provider, root: string | undefined, input: string): Promise<Skill[]> {
    const query = input.trim().toLowerCase();
    const skills = await this.#index(provider, root);
    return [...skills.values()].map((skill) => ({ skill, rank: matchRank(skill, query) }))
      .filter(({ rank }) => Number.isFinite(rank))
      .sort((a, b) => a.rank - b.rank || scopeOrder.indexOf(a.skill.scope) - scopeOrder.indexOf(b.skill.scope)
        || a.skill.name.localeCompare(b.skill.name))
      .slice(0, resultsLimit).map(({ skill }) => skill);
  }

  async resolve(provider: Provider, root: string | undefined, prompt: string): Promise<Skill[]> {
    const names = new Set(extractSkillMentions(prompt).map((name) => name.toLowerCase()));
    if (!names.size) return [];
    const skills = await this.#index(provider, root);
    return [...names].flatMap((name) => {
      const skill = skills.get(name);
      return skill ? [skill] : [];
    });
  }
}
