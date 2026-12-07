import type { Change } from "./types.ts";

export function totals(changes: Change[]) {
  return changes.reduce((result, file) => ({
    additions: result.additions + file.additions, deletions: result.deletions + file.deletions,
  }), { additions: 0, deletions: 0 });
}

export function Stat({ additions, deletions }: { additions: number; deletions: number }) {
  return <span className="stat"><span className="added">+{additions}</span><span className="deleted">−{deletions}</span></span>;
}
