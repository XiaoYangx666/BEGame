import type { ParticipationSession } from "./participationManager";

// Internal only: detach in-memory indexes before any public leave notification.
// Do not run gameplay code or Bedrock writes from these callbacks.
const cleanup = new WeakMap<ParticipationSession, Set<(silent: boolean) => void>>();

export function trackSession(session: ParticipationSession, detach: (silent: boolean) => void) {
    let callbacks = cleanup.get(session);
    if (!callbacks) cleanup.set(session, callbacks = new Set());
    callbacks.add(detach);
    return () => callbacks.delete(detach);
}

export function closeSession(session: ParticipationSession, silent: boolean) {
    const callbacks = cleanup.get(session);
    if (!callbacks) return;
    cleanup.delete(session);
    for (const detach of callbacks) {
        try { detach(silent); }
        catch (error) { console.error("Participation cleanup failed:", error); }
    }
}
