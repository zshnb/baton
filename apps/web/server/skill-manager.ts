import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { providerIds, type ExternalSkill, type ManagedSkill, type Provider, type SkillPreviewResponse, type SkillProviderState, type SkillsManageResponse } from "../src/types.ts";
import { providerDirectory } from "./providers.ts";
import { readSkillManifest } from "./skills.ts";

const maxPreviewBytes = 64 * 1024;
const projectSkillRoots: Record<Provider, string[]> = {
  codex: [".agents/skills", ".codex/skills"],
  claude: [".agents/skills", ".claude/skills"],
  antigravity: [".agents/skills", ".agent/skills"],
  deepseek: [".agents/skills", ".dsh/skills"],
  pi: [".agents/skills", ".pi/skills"],
};

export class SkillManagerError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function assertSafeDirName(dirName: string): string {
  const trimmed = dirName.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.startsWith(".") || /[/\\\0]/.test(trimmed)) {
    throw new SkillManagerError(400, "Invalid skill directory name.");
  }
  return trimmed;
}

async function safeRealpath(path: string): Promise<string | undefined> {
  return realpath(path).catch(() => undefined);
}

async function samePath(left: string, right: string): Promise<boolean> {
  const [a, b] = await Promise.all([safeRealpath(left), safeRealpath(right)]);
  if (a && b) return a === b;
  return resolve(left) === resolve(right);
}

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function moveDirectory(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(source, destination, { recursive: true, verbatimSymlinks: true });
    await rm(source, { recursive: true, force: true });
  }
}

export class SkillManager {
  readonly #directory: string;
  readonly #home: string;
  readonly #getSharedDir: () => string | null;

  constructor(directory: string, getSharedDir: () => string | null, { home = homedir() } = {}) {
    this.#directory = directory;
    this.#home = home;
    this.#getSharedDir = getSharedDir;
  }

  defaultSharedDir(): string {
    return join(this.#home, ".agents/skills");
  }

  sharedDir(): string {
    const custom = this.#getSharedDir()?.trim();
    if (custom && isAbsolute(custom)) return resolve(custom);
    return this.defaultSharedDir();
  }

  providerSkillsDir(provider: Provider): string {
    if (provider === "pi") return join(this.#home, ".pi/agent/skills");
    const profile = providerDirectory(provider, this.#directory);
    if (provider === "antigravity") return join(profile, "config/skills");
    return join(profile, "skills");
  }

  providerDirs(): Record<Provider, string> {
    return Object.fromEntries(providerIds.map((provider) => [provider, this.providerSkillsDir(provider)])) as Record<Provider, string>;
  }

  async autoProviders(): Promise<Provider[]> {
    // Codex and Pi natively auto-load ~/.agents/skills, so symlink toggles would be misleading when using it directly.
    if (await samePath(this.sharedDir(), this.defaultSharedDir())) return ["codex", "pi"];
    return [];
  }

  async #providerState(provider: Provider, dirName: string, sharedSkillDir: string, auto: Set<Provider>): Promise<{
    state: SkillProviderState;
    copyPath?: string;
  }> {
    if (auto.has(provider)) return { state: "auto" };
    const target = join(this.providerSkillsDir(provider), dirName);
    const info = await lstat(target).catch(() => undefined);
    if (!info) return { state: "off" };
    if (info.isSymbolicLink()) {
      const [realTarget, realShared] = await Promise.all([safeRealpath(target), safeRealpath(sharedSkillDir)]);
      if (realTarget && realShared && realTarget === realShared) return { state: "linked" };
      const rawLink = await readlink(target).catch(() => "");
      if (rawLink && resolve(dirname(target), rawLink) === resolve(sharedSkillDir)) return { state: "linked" };
      return { state: "copied", copyPath: join(target, "SKILL.md") };
    }
    return { state: "copied", copyPath: join(target, "SKILL.md") };
  }

  async #scanRoot(root: string, depthLimit = 1): Promise<{ dirName: string; directory: string; path: string; name: string; description: string; symlinkTarget?: string }[]> {
    const results: { dirName: string; directory: string; path: string; name: string; description: string; symlinkTarget?: string }[] = [];
    const seen = new Set<string>();
    const visit = async (dir: string, depth: number): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const full = join(dir, entry.name);
        const real = await safeRealpath(full);
        if (!real || seen.has(real)) continue;
        const manifest = join(full, "SKILL.md");
        const parsed = await readSkillManifest(manifest, entry.name);
        if (parsed) {
          seen.add(real);
          const symlinkTarget = entry.isSymbolicLink()
            ? resolve(dir, await readlink(full).catch(() => ""))
            : undefined;
          results.push({ dirName: entry.name, directory: full, path: manifest, ...parsed, symlinkTarget });
          continue;
        }
        if (depth < depthLimit) await visit(full, depth + 1);
      }
    };
    await visit(root, 1);
    return results;
  }

  async list(projectPath?: string): Promise<SkillsManageResponse> {
    const sharedDir = this.sharedDir();
    const defaultSharedDir = this.defaultSharedDir();
    const autoList = await this.autoProviders();
    const autoSet = new Set(autoList);
    const providerDirs = this.providerDirs();
    const sharedEntries = await this.#scanRoot(sharedDir, 1);
    const sharedRealPaths = new Set((await Promise.all(sharedEntries.map((entry) => safeRealpath(entry.directory)))).filter((p): p is string => !!p));
    const sharedDirNames = new Set(sharedEntries.map((entry) => entry.dirName));

    // Scan project skills once to detect shadowing and expose project-level skills.
    const projectSkillsByProvider = new Map<Provider, Map<string, string>>();
    const externalSkills: ExternalSkill[] = [];
    const seenProjectManifests = new Set<string>();
    if (projectPath) {
      for (const provider of providerIds) {
        const map = new Map<string, string>();
        for (const rel of projectSkillRoots[provider]) {
          const scanned = await this.#scanRoot(join(projectPath, rel), 2);
          for (const skill of scanned) {
            const key = skill.name.toLowerCase();
            if (!map.has(key)) map.set(key, skill.path);
            const realManifest = await safeRealpath(skill.path) ?? skill.path;
            if (!seenProjectManifests.has(realManifest)) {
              seenProjectManifests.add(realManifest);
              externalSkills.push({
                name: skill.name,
                description: skill.description,
                scope: "project",
                provider: rel === ".agents/skills" ? undefined : provider,
                path: skill.path,
                directory: skill.directory,
                dirName: skill.dirName,
                adoptable: false,
              });
            }
          }
        }
        projectSkillsByProvider.set(provider, map);
      }
    }

    const skills: ManagedSkill[] = [];
    for (const entry of sharedEntries) {
      const providers = {} as Record<Provider, SkillProviderState>;
      const shadowedBy: ManagedSkill["shadowedBy"] = [];
      for (const provider of providerIds) {
        const { state, copyPath } = await this.#providerState(provider, entry.dirName, entry.directory, autoSet);
        providers[provider] = state;
        const projectShadow = projectSkillsByProvider.get(provider)?.get(entry.name.toLowerCase());
        if (projectShadow) shadowedBy.push({ provider, scope: "project", path: projectShadow });
        if (state === "copied" && copyPath) shadowedBy.push({ provider, scope: "provider", path: copyPath });
      }
      skills.push({
        dirName: entry.dirName,
        name: entry.name,
        description: entry.description,
        path: entry.path,
        directory: entry.directory,
        ...(entry.symlinkTarget ? { symlinkTarget: entry.symlinkTarget } : {}),
        providers,
        shadowedBy,
      });
    }

    // Provider-only skills (not matching any shared skill directory or realpath).
    for (const provider of providerIds) {
      const dir = providerDirs[provider];
      const scanned = await this.#scanRoot(dir, 1);
      for (const skill of scanned) {
        const real = await safeRealpath(skill.directory);
        if (sharedDirNames.has(skill.dirName) || (real && sharedRealPaths.has(real))) continue;
        externalSkills.push({
          name: skill.name,
          description: skill.description,
          scope: "provider",
          provider,
          path: skill.path,
          directory: skill.directory,
          dirName: skill.dirName,
          adoptable: true,
        });
      }
    }

    // Built-in / system skills (read-only).
    const systemRoots: { provider: Provider; root: string }[] = [
      { provider: "codex", root: join(providerDirectory("codex", this.#directory), "skills/.system") },
      { provider: "antigravity", root: join(providerDirectory("antigravity", this.#directory), "antigravity-cli/builtin/skills") },
    ];
    for (const { provider, root } of systemRoots) {
      const scanned = await this.#scanRoot(root, 2);
      for (const skill of scanned) {
        externalSkills.push({
          name: skill.name,
          description: skill.description,
          scope: "system",
          provider,
          path: skill.path,
          directory: skill.directory,
          dirName: skill.dirName,
          adoptable: false,
        });
      }
    }

    return { sharedDir, defaultSharedDir, autoProviders: autoList, providerDirs, skills, externalSkills };
  }

  async toggle(dirName: string, provider: Provider, enabled: boolean, replaceCopy = false): Promise<void> {
    const safeName = assertSafeDirName(dirName);
    const auto = new Set(await this.autoProviders());
    if (auto.has(provider)) {
      throw new SkillManagerError(400, `${provider} automatically loads skills from the shared directory.`);
    }
    const sharedSkillDir = join(this.sharedDir(), safeName);
    if (!(await readSkillManifest(join(sharedSkillDir, "SKILL.md"), safeName))) {
      throw new SkillManagerError(404, `Shared skill "${safeName}" was not found.`);
    }
    const providerDir = this.providerSkillsDir(provider);
    const target = join(providerDir, safeName);
    const existing = await lstat(target).catch(() => undefined);

    if (enabled) {
      await mkdir(providerDir, { recursive: true, mode: 0o755 });
      if (existing) {
        if (existing.isSymbolicLink() && await samePath(target, sharedSkillDir)) return;
        if (!replaceCopy) {
          throw new SkillManagerError(409, `${provider} already has an independent copy of "${safeName}". Replace it with a link to sync from the shared directory.`);
        }
        await rm(target, { recursive: true, force: true });
      }
      await symlink(sharedSkillDir, target, "dir");
      return;
    }

    if (!existing) return;
    if (existing.isSymbolicLink()) {
      await unlink(target);
      return;
    }
    if (!replaceCopy) {
      throw new SkillManagerError(409, `${provider} has an independent copy of "${safeName}" rather than a symlink.`);
    }
    await rm(target, { recursive: true, force: true });
  }

  async syncProvider(provider: Provider, mode: "link-missing" | "replace-copies"): Promise<{ linked: number; replaced: number; skipped: number }> {
    const auto = new Set(await this.autoProviders());
    if (auto.has(provider)) {
      throw new SkillManagerError(400, `${provider} automatically loads skills from the shared directory.`);
    }
    const sharedDir = this.sharedDir();
    const sharedEntries = await this.#scanRoot(sharedDir, 1);
    const providerDir = this.providerSkillsDir(provider);
    await mkdir(providerDir, { recursive: true, mode: 0o755 });
    let linked = 0;
    let replaced = 0;
    let skipped = 0;
    for (const entry of sharedEntries) {
      const { state } = await this.#providerState(provider, entry.dirName, entry.directory, auto);
      if (state === "linked") continue;
      if (state === "off") {
        await symlink(entry.directory, join(providerDir, entry.dirName), "dir");
        linked++;
      } else if (state === "copied") {
        if (mode === "replace-copies") {
          const target = join(providerDir, entry.dirName);
          await rm(target, { recursive: true, force: true });
          await symlink(entry.directory, target, "dir");
          replaced++;
        } else {
          skipped++;
        }
      }
    }
    return { linked, replaced, skipped };
  }

  async importSkill(sourcePath: string, mode: "link" | "copy", enableProviders: Provider[] = []): Promise<{ dirName: string; name: string }> {
    const trimmed = sourcePath.trim();
    if (!trimmed || !isAbsolute(trimmed)) throw new SkillManagerError(400, "Provide an absolute path to a skill folder.");
    const resolvedSource = await safeRealpath(trimmed);
    if (!resolvedSource) throw new SkillManagerError(404, "Skill folder was not found.");
    const dirName = assertSafeDirName(basename(resolvedSource));
    const manifest = await readSkillManifest(join(resolvedSource, "SKILL.md"), dirName);
    if (!manifest) throw new SkillManagerError(400, "Selected folder does not contain a valid SKILL.md.");
    const sharedDir = this.sharedDir();
    await mkdir(sharedDir, { recursive: true, mode: 0o755 });
    const destination = join(sharedDir, dirName);
    if (await lstat(destination).catch(() => undefined)) {
      throw new SkillManagerError(409, `A shared skill named "${dirName}" already exists.`);
    }
    if (mode === "link") await symlink(resolvedSource, destination, "dir");
    else await cp(resolvedSource, destination, { recursive: true });

    const auto = new Set(await this.autoProviders());
    for (const provider of enableProviders) {
      if (auto.has(provider)) continue;
      await this.toggle(dirName, provider, true).catch(() => {});
    }
    return { dirName, name: manifest.name };
  }

  async adoptSkill(sourcePath: string, provider: Provider): Promise<{ dirName: string }> {
    const providerDir = this.providerSkillsDir(provider);
    const resolvedProviderDir = await safeRealpath(providerDir) ?? resolve(providerDir);
    const target = resolve(sourcePath);
    if (dirname(target) !== providerDir && dirname(target) !== resolvedProviderDir) {
      throw new SkillManagerError(400, "Only direct skill folders in the provider directory can be adopted.");
    }
    const dirName = assertSafeDirName(basename(target));
    const info = await lstat(target).catch(() => undefined);
    if (!info) throw new SkillManagerError(404, "Skill folder was not found.");
    if (!(await readSkillManifest(join(target, "SKILL.md"), dirName))) {
      throw new SkillManagerError(400, "Target folder does not contain a valid SKILL.md.");
    }
    const sharedDir = this.sharedDir();
    await mkdir(sharedDir, { recursive: true, mode: 0o755 });
    const destination = join(sharedDir, dirName);
    if (await lstat(destination).catch(() => undefined)) {
      throw new SkillManagerError(409, `A shared skill named "${dirName}" already exists.`);
    }
    const auto = new Set(await this.autoProviders());
    if (info.isSymbolicLink()) {
      const linkTarget = resolve(dirname(target), await readlink(target));
      await symlink(linkTarget, destination, "dir");
      await unlink(target);
      if (!auto.has(provider)) await symlink(destination, target, "dir");
    } else {
      await moveDirectory(target, destination);
      if (!auto.has(provider)) await symlink(destination, target, "dir");
    }
    return { dirName };
  }

  async deleteSkill(dirName: string): Promise<void> {
    const safeName = assertSafeDirName(dirName);
    const sharedSkillDir = join(this.sharedDir(), safeName);
    const info = await lstat(sharedSkillDir).catch(() => undefined);
    if (!info) throw new SkillManagerError(404, `Shared skill "${safeName}" was not found.`);
    const realShared = await safeRealpath(sharedSkillDir);

    // Clean up symlinks in provider dirs that pointed at this shared skill.
    const auto = new Set(await this.autoProviders());
    for (const provider of providerIds) {
      if (auto.has(provider)) continue;
      const candidate = join(this.providerSkillsDir(provider), safeName);
      const candidateInfo = await lstat(candidate).catch(() => undefined);
      if (!candidateInfo?.isSymbolicLink()) continue;
      const rawLink = resolve(dirname(candidate), await readlink(candidate).catch(() => ""));
      const realCandidate = await safeRealpath(candidate);
      if (rawLink === resolve(sharedSkillDir) || (realShared && realCandidate === realShared)) {
        await unlink(candidate).catch(() => {});
      }
    }

    // Never delete an external folder when the shared entry itself is a symlink.
    if (info.isSymbolicLink()) await unlink(sharedSkillDir);
    else await rm(sharedSkillDir, { recursive: true, force: true });
  }

  async #allowedSkillRoots(projectPath?: string): Promise<string[]> {
    const candidates = [
      this.sharedDir(),
      this.defaultSharedDir(),
      ...Object.values(this.providerDirs()),
      join(providerDirectory("codex", this.#directory), "skills/.system"),
      join(providerDirectory("antigravity", this.#directory), "antigravity-cli/builtin/skills"),
      ...(projectPath ? providerIds.flatMap((provider) => projectSkillRoots[provider].map((rel) => join(projectPath, rel))) : []),
    ];
    const roots = new Set<string>();
    for (const candidate of candidates) {
      roots.add(resolve(candidate));
      const real = await safeRealpath(candidate);
      if (real) roots.add(real);
    }
    return [...roots];
  }

  async resolveAllowedSkillFile(filePath: string, projectPath?: string): Promise<string> {
    const trimmed = filePath.trim();
    if (!trimmed || !isAbsolute(trimmed)) throw new SkillManagerError(400, "Provide an absolute skill file path.");
    const resolved = resolve(trimmed);
    const real = await safeRealpath(resolved);
    if (!real) throw new SkillManagerError(404, "Skill file was not found.");
    const roots = await this.#allowedSkillRoots(projectPath);
    // Allow either the lexical path (e.g. symlink inside ~/.agents/skills) or the real path to sit inside a skill root.
    const allowed = roots.some((root) => insideRoot(root, resolved) || insideRoot(root, real));
    if (!allowed) throw new SkillManagerError(403, "Path is outside Baton skill directories.");
    return real;
  }

  async readPreview(filePath: string, projectPath?: string): Promise<SkillPreviewResponse> {
    const realFile = await this.resolveAllowedSkillFile(filePath, projectPath);
    if (basename(realFile) !== "SKILL.md") {
      throw new SkillManagerError(400, "Only SKILL.md files can be previewed.");
    }
    const raw = await readFile(realFile);
    const truncated = raw.length > maxPreviewBytes;
    const content = raw.subarray(0, maxPreviewBytes).toString("utf8");
    const folder = dirname(realFile);
    const dirEntries = await readdir(folder, { withFileTypes: true }).catch(() => []);
    const entries = dirEntries
      .filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules")
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map((entry) => ({ name: entry.name, kind: (entry.isDirectory() ? "dir" : "file") as "file" | "dir" }));
    return { path: realFile, content, truncated, entries };
  }
}
