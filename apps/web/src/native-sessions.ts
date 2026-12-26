import type { NativeSessionSummary, Provider, Turn } from "./types.ts";

export type ProjectedNativeSessions = {
  sessions: NativeSessionSummary[];
  activeId?: string;
  pendingNewIndex?: number;
};

type QueuedSessionStep = {
  provider: Provider;
  freshSession?: boolean;
  nativeSessionId?: string;
};

/**
 * Projects the effective active native session for a provider after in-flight
 * and queued turns complete, so the composer stays aligned immediately after send.
 */
export function projectProviderSessions(
  allSessions: readonly NativeSessionSummary[],
  provider: Provider,
  runningTurn?: Pick<Turn, "provider" | "freshSession" | "nativeSessionId">,
  queuedSteps: readonly QueuedSessionStep[] = [],
): ProjectedNativeSessions {
  const base = allSessions.filter((session) => session.provider === provider);
  let active: string | "new" | undefined = base.find((session) => session.active)?.id;
  let newCount = 0;

  if (runningTurn?.provider === provider) {
    if (runningTurn.freshSession) {
      active = "new";
      newCount++;
    } else if (runningTurn.nativeSessionId && base.some((session) => session.id === runningTurn.nativeSessionId)) {
      active = runningTurn.nativeSessionId;
    }
  }

  for (const step of queuedSteps) {
    if (step.provider !== provider) continue;
    if (step.freshSession) {
      active = "new";
      newCount++;
    } else if (step.nativeSessionId && base.some((session) => session.id === step.nativeSessionId)) {
      active = step.nativeSessionId;
    }
  }

  const maxIndex = base.reduce((max, session) => Math.max(max, session.index), 0);
  const sessions = base.map((session) => ({
    ...session,
    active: active !== "new" && session.id === active,
  }));

  return {
    sessions,
    activeId: active === "new" ? undefined : active,
    pendingNewIndex: active === "new" ? maxIndex + newCount : undefined,
  };
}

export function resolveContextTurn(
  displayedTurns: readonly Turn[],
  provider: Provider,
  projected: ProjectedNativeSessions,
  selectedSession?: NativeSessionSummary,
): Pick<Turn, "model" | "contextUsage"> | undefined {
  if (selectedSession) {
    return selectedSession.contextUsage || selectedSession.model
      ? { model: selectedSession.model ?? "", contextUsage: selectedSession.contextUsage }
      : undefined;
  }
  if (projected.pendingNewIndex !== undefined) {
    for (let index = displayedTurns.length - 1; index >= 0; index--) {
      const turn = displayedTurns[index];
      if (turn.provider !== provider) continue;
      if (turn.freshSession && turn.status === "running") {
        return turn.contextUsage ? turn : undefined;
      }
      break;
    }
    return undefined;
  }
  if (projected.activeId) {
    for (let index = displayedTurns.length - 1; index >= 0; index--) {
      const turn = displayedTurns[index];
      if (turn.provider !== provider || turn.nativeSessionId !== projected.activeId) continue;
      if (turn.contextUsage || turn.status === "completed") return turn;
    }
    const active = projected.sessions.find((session) => session.id === projected.activeId);
    return active && (active.contextUsage || active.model)
      ? { model: active.model ?? "", contextUsage: active.contextUsage }
      : undefined;
  }
  for (let index = displayedTurns.length - 1; index >= 0; index--) {
    const turn = displayedTurns[index];
    if (turn.provider !== provider) continue;
    if (turn.contextUsage || turn.status === "completed") return turn;
    if (turn.freshSession && turn.status === "running") return undefined;
  }
  return undefined;
}

export function timelineSessionMeta(
  visibleTurns: readonly Turn[],
  nativeSessions: readonly NativeSessionSummary[],
): { sessionNumber?: number; multiSession: boolean; switchedSession: boolean }[] {
  const numbers = new Map<string, number>();
  const counts = new Map<Provider, number>();
  for (const session of nativeSessions) {
    numbers.set(session.id, session.index);
    counts.set(session.provider, (counts.get(session.provider) ?? 0) + 1);
  }
  const seen = new Set<string>();
  const lastByProvider = new Map<Provider, string>();
  return visibleTurns.map((turn) => {
    const id = turn.nativeSessionId;
    const previousSessionId = lastByProvider.get(turn.provider);
    const sessionNumber = id ? numbers.get(id) : undefined;
    const multiSession = (counts.get(turn.provider) ?? 0) > 1;
    // Only show "Resumed session #N" when switching back to an earlier selectable session on this branch.
    const switchedSession = !turn.freshSession && !!id && sessionNumber !== undefined
      && seen.has(id) && !!previousSessionId && id !== previousSessionId;
    if (id) {
      seen.add(id);
      lastByProvider.set(turn.provider, id);
    }
    return { sessionNumber, multiSession, switchedSession };
  });
}
