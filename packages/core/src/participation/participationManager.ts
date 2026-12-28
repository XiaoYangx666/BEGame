import { ExclusiveParticipationPolicy, type ParticipationDecision, type ParticipationPolicy } from "./policy";
import type { ParticipationBatchDecision } from "./gameParticipation";
import type { CustomEventSignal } from "../gameEvent/eventSignal";
import { closeSession } from "./sessionCleanup";

/** One admission, including offline grace. Compare by identity, not by gameKey. */
export interface ParticipationSession {
    readonly gameKey: string;
    readonly playerId: string;
    readonly isActive: boolean;
}

class Session implements ParticipationSession {
    constructor(
        readonly playerId: string,
        readonly gameKey: string,
        private readonly registry: ParticipationManager
    ) {}

    get isActive(): boolean {
        return this.registry.session(this.playerId, this.gameKey) === this;
    }
}

export interface ParticipationChange {
    readonly gameKey: string;
    readonly playerId: string;
    readonly session: ParticipationSession;
    readonly type: "joined" | "left";
    readonly reason?: string;
}

/** @internal Prepare all fallible work first. The returned commit only installs prepared values. */
export type PrepareAdmission = (sessions: readonly ParticipationSession[]) => () => void;

type Observer = (event: ParticipationChange) => void;

export class ParticipationManager {
    private readonly memberships = new Map<string, Map<string, Session>>();
    private readonly gameMembers = new Map<string, Map<string, Session>>();
    private readonly changeSubscribers = new Map<string, Set<Observer>>();
    private readonly pendingExits = new Map<string, Map<string, object>>();
    private readonly observations = new Map<string, Set<(session?: ParticipationSession) => void>>();
    // Only live during synchronous dispatch, including nested leave/join/leave.
    private readonly departing = new Map<string, Map<string, Session>>();
    private preparing = false;

    constructor(private policy: ParticipationPolicy = new ExclusiveParticipationPolicy()) {}

    session(playerId: string, gameKey: string): ParticipationSession | undefined {
        return this.memberships.get(playerId)?.get(gameKey);
    }

    /** @internal A lobby view expires permanently on the next admission. */
    observe(playerId: string) {
        let active = !this.has(playerId);
        let successor: ParticipationSession | undefined;
        const expire = (session?: ParticipationSession) => { active = false; successor = session; };
        const leases = this.observations.get(playerId) ?? new Set<typeof expire>();
        if (active) {
            leases.add(expire);
            this.observations.set(playerId, leases);
        }
        return {
            current: () => active,
            claimedBy: (session: ParticipationSession) => successor === session,
            dispose: () => {
                if (!active) return;
                expire();
                leases.delete(expire);
                if (!leases.size) this.observations.delete(playerId);
            },
        };
    }

    /**
     * Capture BEFORE releasing ownership. Even an intervening join followed by a
     * second leave cancels the action. Only outstanding actions retain an entry.
     */
    guardExit(playerId: string, action = "default"): () => boolean {
        const token = {};
        const actions = this.pendingExits.get(playerId) ?? new Map<string, object>();
        actions.set(action, token);
        this.pendingExits.set(playerId, actions);
        return () => {
            if (this.pendingExits.get(playerId)?.get(action) !== token) return false;
            actions.delete(action);
            if (!actions.size) this.pendingExits.delete(playerId);
            return !this.has(playerId);
        };
    }

    changesFor(gameKey: string): CustomEventSignal<ParticipationChange> {
        return {
            subscribe: (callback) => {
                const callbacks = this.changeSubscribers.get(gameKey) ?? new Set<Observer>();
                callbacks.add(callback);
                this.changeSubscribers.set(gameKey, callbacks);
                return { unsubscribe: () => {
                    if (!callbacks.delete(callback)) return;
                    if (!callbacks.size && this.changeSubscribers.get(gameKey) === callbacks) {
                        this.changeSubscribers.delete(gameKey);
                    }
                } };
            },
        };
    }

    private emitChange(session: Session, type: ParticipationChange["type"], reason?: string): void {
        const { playerId, gameKey } = session;
        const event: ParticipationChange = { playerId, gameKey, session, type, ...(reason && { reason }) };
        for (const callback of [...(this.changeSubscribers.get(gameKey) ?? [])]) {
            // A preceding listener may have synchronously replaced this admission.
            if (type === "joined" ? !session.isActive : this.departing.get(gameKey)?.get(playerId) !== session) break;
            try {
                callback(event);
            } catch (error) {
                console.error("Participation change callback error:", error);
            }
        }
    }

    setPolicy(policy: ParticipationPolicy) { this.policy = policy; }
    getPolicy(): ParticipationPolicy { return this.policy; }

    join(playerId: string, gameKey: string): ParticipationDecision {
        const result = this.joinAll([playerId], gameKey);
        if (result.allowed) return result;
        return { allowed: false, ...(result.reason && { reason: result.reason }) };
    }

    joinAll(playerIds: readonly string[], gameKey: string): ParticipationBatchDecision {
        return this._acquire(playerIds, gameKey);
    }

    /** @internal No user notifications until both indexes and all wrappers are installed. */
    _acquire(ids: readonly string[], gameKey: string, prepare?: PrepareAdmission): ParticipationBatchDecision {
        if (this.preparing) throw new Error("Cannot join during participation policy or wrapper construction");
        const sessions: Session[] = [];
        const added: Session[] = [];
        const retained: Session[] = [];
        this.preparing = true;
        try {
            for (const playerId of new Set(ids)) {
                const current = this.memberships.get(playerId);
                let session = current?.get(gameKey);
                if (session) {
                    retained.push(session);
                } else {
                    const decision = this.policy.canJoin({
                        playerId, targetGameKey: gameKey,
                        currentGameKeys: current ? [...current.keys()] : [],
                    });
                    if (!decision.allowed) {
                        return { allowed: false, playerId, ...(decision.reason && { reason: decision.reason }) };
                    }
                    session = new Session(playerId, gameKey, this);
                    added.push(session);
                }
                sessions.push(session);
            }
            const install = prepare?.(sessions);
            // A constructor can release an earlier member or stop its own game.
            const revoked = retained.find(s => !s.isActive);
            if (revoked) return { allowed: false, playerId: revoked.playerId, reason: "join-superseded" };
            // Installation is private, synchronous and free of observers.
            install?.();
            for (const session of added) {
                const { playerId } = session;
                const games = this.memberships.get(playerId) ?? new Map<string, Session>();
                const players = this.gameMembers.get(gameKey) ?? new Map<string, Session>();
                games.set(gameKey, session);
                players.set(playerId, session);
                this.memberships.set(playerId, games);
                this.gameMembers.set(gameKey, players);
                this.pendingExits.delete(playerId);
                this.departing.get(gameKey)?.delete(playerId);
                this.observations.get(playerId)?.forEach(expire => expire(session));
                this.observations.delete(playerId);
            }
        } finally {
            this.preparing = false;
        }

        for (const session of added) this.emitChange(session, "joined");
        const lost = sessions.find(session => !session.isActive);
        if (!lost) return { allowed: true };

        // A listener changed the batch. Never release pre-existing or replacement sessions.
        this.release(added, "join-superseded");
        return { allowed: false, playerId: lost.playerId, reason: "join-superseded" };
    }

    private release(sessions: readonly Session[], reason: string, silent = false): void {
        const removed = sessions.filter(session => session.isActive);
        for (const { playerId, gameKey } of removed) {
            const games = this.memberships.get(playerId)!;
            const players = this.gameMembers.get(gameKey)!;
            games.delete(gameKey);
            players.delete(playerId);
            if (!games.size) this.memberships.delete(playerId);
            if (!players.size) this.gameMembers.delete(gameKey);
        }
        if (!silent) {
            for (const session of removed) {
                const pending = this.departing.get(session.gameKey) ?? new Map<string, Session>();
                pending.set(session.playerId, session);
                this.departing.set(session.gameKey, pending);
            }
        }
        for (const session of removed) closeSession(session, silent);
        if (!silent) {
            for (const session of removed) {
                const pending = this.departing.get(session.gameKey);
                if (!pending) continue;
                this.emitChange(session, "left", reason);
                pending.delete(session.playerId);
                if (!pending.size) this.departing.delete(session.gameKey);
            }
        }
    }

    leave(playerId: string, gameKey: string, reason = "leave"): boolean {
        const session = this.memberships.get(playerId)?.get(gameKey);
        if (!session) return false;
        this.release([session], reason);
        return true;
    }

    leaveAll(playerId: string, reason = "leave-all"): readonly string[] {
        const sessions = [...(this.memberships.get(playerId)?.values() ?? [])];
        this.release(sessions, reason);
        return sessions.map(s => s.gameKey);
    }

    releaseGame(gameKey: string, options: { readonly silent?: boolean; readonly reason?: string } = {}): readonly string[] {
        const sessions = [...(this.gameMembers.get(gameKey)?.values() ?? [])];
        this.release(sessions, options.reason ?? "game-clear", options.silent);
        return sessions.map(s => s.playerId);
    }

    has(playerId: string, gameKey?: string): boolean {
        const games = this.memberships.get(playerId);
        return gameKey === undefined ? !!games?.size : games?.has(gameKey) === true;
    }

    getGames(playerId: string): readonly string[] {
        return [...(this.memberships.get(playerId)?.keys() ?? [])];
    }

    getPlayers(gameKey: string): readonly string[] {
        return [...(this.gameMembers.get(gameKey)?.keys() ?? [])];
    }

    hasPlayers(gameKey: string): boolean { return this.gameMembers.has(gameKey); }
    getPlayerCount(gameKey: string): number { return this.gameMembers.get(gameKey)?.size ?? 0; }
    get playerCount(): number { return this.memberships.size; }
    get membershipCount(): number {
        let count = 0;
        for (const games of this.memberships.values()) count += games.size;
        return count;
    }
}

export * from "./policy";
export * from "./gameParticipation";
