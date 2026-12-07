import { listProjectFiles } from "./git.ts";
import { resolveWorkspaceFile } from "./links.ts";

const resultsLimit = 12;
const candidateLimit = resultsLimit * 4;
const cacheDuration = 30_000;
const cachedProjects = 4;
const normalize = (value: string) => value.normalize("NFC").toLowerCase();

type Entry = { path: string; normalized: string; name: string };
type Match = { path: string; rank: number; distance: number };

export function indexFiles(paths: string[]): Entry[] {
  return Array.from(new Set(paths), (path) => {
    const normalized = normalize(path);
    return { path, normalized, name: normalized.slice(normalized.lastIndexOf("/") + 1) };
  });
}

function subsequenceDistance(target: string, query: string): number {
  const first = target.indexOf(query[0]);
  if (first < 0) return Infinity;
  let last = first;
  for (let i = 1; i < query.length; i++) {
    last = target.indexOf(query[i], last + 1);
    if (last < 0) return Infinity;
  }
  return (last - first - query.length + 1) * 2 + first;
}

function compare(a: Match, b: Match): number {
  return a.rank - b.rank || a.distance - b.distance || a.path.length - b.path.length
    || (a.path < b.path ? -1 : Number(a.path !== b.path));
}

export function matchFiles(files: Entry[], input: string, limit = resultsLimit): string[] {
  const query = normalize(input).replace(/^\.\//, "");
  const matches: Match[] = [];
  for (const { path, normalized, name } of files) {
    let rank = 0;
    let distance = 0;
    if (query && name !== query && normalized !== query) {
      const nameOffset = name.indexOf(query);
      const pathOffset = normalized.indexOf(query);
      if (nameOffset >= 0) {
        rank = nameOffset === 0 ? 1 : 2;
        distance = nameOffset;
      } else if (pathOffset >= 0) {
        rank = pathOffset === 0 ? 3 : 4;
        distance = pathOffset;
      } else {
        distance = subsequenceDistance(name, query);
        rank = 5;
        if (!Number.isFinite(distance)) {
          distance = subsequenceDistance(normalized, query);
          rank = 6;
        }
        if (!Number.isFinite(distance)) continue;
      }
    }
    const match = { path, rank, distance };
    if (matches.length === limit && compare(match, matches[limit - 1]) >= 0) continue;
    const position = matches.findIndex((current) => compare(match, current) < 0);
    if (position < 0) matches.push(match);
    else matches.splice(position, 0, match);
    if (matches.length > limit) matches.pop();
  }
  return matches.map(({ path }) => path);
}

export class ProjectFileSearch {
  #indexes = new Map<string, { expires: number; files: Promise<Entry[]> }>();

  #index(root: string): Promise<Entry[]> {
    const cached = this.#indexes.get(root);
    this.#indexes.delete(root);
    if (cached && cached.expires > Date.now()) {
      this.#indexes.set(root, cached);
      return cached.files;
    }
    const entry = { expires: Infinity, files: listProjectFiles(root).then(indexFiles) };
    this.#indexes.set(root, entry);
    if (this.#indexes.size > cachedProjects) this.#indexes.delete(this.#indexes.keys().next().value!);
    void entry.files.then(
      () => { entry.expires = Date.now() + cacheDuration; },
      () => { if (this.#indexes.get(root) === entry) this.#indexes.delete(root); },
    );
    return entry.files;
  }

  invalidate(root: string): void {
    this.#indexes.delete(root);
  }

  async search(root: string, query: string): Promise<string[]> {
    const candidates = matchFiles(await this.#index(root), query, candidateLimit);
    const results: string[] = [];
    for (let offset = 0; offset < candidates.length && results.length < resultsLimit; offset += resultsLimit) {
      const batch = candidates.slice(offset, offset + resultsLimit);
      const verified = await Promise.all(batch.map((path) => resolveWorkspaceFile(root, path)));
      results.push(...batch.filter((_, index) => verified[index]));
    }
    return results.slice(0, resultsLimit);
  }
}
