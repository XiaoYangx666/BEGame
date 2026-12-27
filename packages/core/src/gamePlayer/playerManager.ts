import type { Player } from "@minecraft/server";
import type { GameParticipation, ParticipationSession } from "../participation/participationManager";
import { BuiltinTraceEventType, type TraceSession } from "../trace/contract";
import { GamePlayer, GamePlayerConstructor } from "./gamePlayer";
import { PlayerGroupBuilder } from "./groupBuilder";

export type GamePlayerJoinDecision<T extends GamePlayer> =
    | { allowed: true; player: T }
    | { allowed: false; reason?: string };

export type GamePlayerBatchJoinDecision<T extends GamePlayer> =
    | { allowed: true; players: T[] }
    | { allowed: false; playerId: string; reason?: string };

/** Wrappers are scoped to an admission. A reconnect replaces only the native handle. */
export class GamePlayerManager<T extends GamePlayer = GamePlayer> {
    private readonly players = new Map<string, T>();
    private readonly visitors = new Map<string, T>();
    private readonly releaseViews = new Map<string, () => void>();
    private readonly tracedOnlinePlayers = new Set<string>();
    readonly groupBuilder = new PlayerGroupBuilder(this);

    constructor(
        readonly playerConstructor: GamePlayerConstructor<T>,
        private readonly participation: GameParticipation,
        private readonly traceSession?: TraceSession
    ) {
        if (traceSession) participation.changed.subscribe(event => {
            if (event.type !== "left") return;
            traceSession.participation.builtin(BuiltinTraceEventType.ParticipationReleased, {
                player: traceSession.player(event.playerId, this.players.get(event.playerId)?.name),
                reason: event.reason ?? "leave",
            });
        });
    }

    private wrapper(p: Player, session: ParticipationSession): T {
        const cached = this.players.get(p.id);
        if (cached?.session === session) return cached;
        const next = new this.playerConstructor(p);
        next._bind(session);
        return next;
    }

    /** Resolve a previously reserved playerId. Never acquires a new membership. */
    get(p: Player): T | undefined {
        const session = this.participation.session(p.id);
        if (!session) return undefined;
        const result = this.wrapper(p, session);
        if (!session.isActive) return undefined;
        result._rebind(p);
        this.players.set(p.id, result);
        this.traceOnlinePlayer(p);
        return result;
    }

    /** Never returns a participant wrapper. Mutating helpers stop working while occupied. */
    view(p: Player): T {
        if (this.participation.isDisposed) throw new Error("Cannot observe from a disposed game");
        const id = p.id;
        let visitor = this.visitors.get(id);
        if (!visitor?.isActive) {
            visitor = new this.playerConstructor(p);
            const lease = this.participation._observe(id);
            visitor._bind(lease.current);
            this.releaseViews.set(id, lease.dispose);
            this.visitors.set(id, visitor);
        } else {
            visitor._rebind(p);
        }
        return visitor;
    }

    join(p: Player): GamePlayerJoinDecision<T> {
        const result = this.admit([p], false);
        if (!result.allowed) return { allowed: false, ...(result.reason && { reason: result.reason }) };
        return { allowed: true, player: result.players[0] };
    }

    /** Returns one wrapper per distinct id, in first-occurrence order. */
    joinAll(players: readonly Player[]): GamePlayerBatchJoinDecision<T> {
        return this.admit(players, true);
    }

    private admit(input: readonly Player[], batch: boolean): GamePlayerBatchJoinDecision<T> {
        const native = new Map<string, Player>();
        const trace = this.traceSession;
        for (const player of input) {
            if (!native.has(player.id) || player.isValid) native.set(player.id, player);
            trace?.participation.builtin(BuiltinTraceEventType.ParticipationAcquire, {
                player: trace.player(player.id, player.name),
                ...(batch && { batch: true }),
            });
        }
        const ids = [...native.keys()];
        if (this.participation.isDisposed) {
            return { allowed: false, playerId: ids[0] ?? "", reason: "game-disposed" };
        }
        if (this.participation.isObserver) {
            const occupied = ids.find(id => !this.participation.canObserve(id));
            if (occupied !== undefined) return { allowed: false, playerId: occupied, reason: "player-occupied" };
            return { allowed: true, players: [...native.values()].map(p => this.view(p)) };
        }

        const wrappers: T[] = [];
        const added = new Set<string>();
        const result = this.participation._acquire(ids, sessions => {
            for (const session of sessions) {
                if (!session.isActive) added.add(session.playerId);
                wrappers.push(this.wrapper(native.get(session.playerId)!, session));
            }
            return () => {
                for (const wrapper of wrappers) {
                    wrapper._rebind(native.get(wrapper.id)!);
                    this.players.set(wrapper.id, wrapper);
                }
            };
        });
        if (!result.allowed) {
            trace?.participation.builtin(BuiltinTraceEventType.ParticipationAcquireRejected, {
                player: trace.player(result.playerId, native.get(result.playerId)?.name),
                ...(result.reason && { reason: result.reason }),
                ...(batch && { batch: true }),
            });
            return result;
        }
        for (const wrapper of wrappers) {
            this.traceOnlinePlayer(native.get(wrapper.id)!);
            if (added.has(wrapper.id)) {
                trace?.participation.builtin(BuiltinTraceEventType.ParticipationJoined, {
                    player: trace.player(wrapper.id, wrapper.name),
                    ...(batch && { batch: true }),
                });
            }
        }
        return { allowed: true, players: wrappers };
    }

    /** Includes the last released wrapper for leave handlers; check isActive before use. */
    getById(playerId: string): T | undefined {
        if (this.participation.isObserver) return this.visitors.get(playerId);
        const wrapper = this.players.get(playerId);
        const session = this.participation.session(playerId);
        return !session || wrapper?.session === session ? wrapper : undefined;
    }

    private get cache() { return this.participation.isObserver ? this.visitors : this.players; }
    get isDisposed() { return this.participation.isDisposed; }
    get isObserver() { return this.participation.isObserver; }
    getAll(): T[] { return [...this.cache.values()]; }
    getParticipantIds(): readonly string[] { return this.participation.getAll(); }
    hasParticipant(playerId: string): boolean { return this.participation.has(playerId); }

    leave(playerId: string, reason = "leave"): boolean {
        if (this.participation.isObserver) {
            this.releaseViews.get(playerId)?.();
            this.releaseViews.delete(playerId);
            return this.visitors.delete(playerId);
        }
        return this.participation.leave(playerId, reason);
    }

    deactivate(p: Player) { this.leave(p.id, "deactivate"); }
    get size() { return this.cache.size; }
    get activeSize() {
        let count = 0;
        for (const player of this.cache.values()) if (player.isActive) count++;
        return count;
    }
    get validSize() {
        let count = 0;
        for (const player of this.cache.values()) if (player.isValid) count++;
        return count;
    }

    dispose() {
        const ids = this.participation._clearForDispose();
        try {
            for (const id of ids) {
                this.traceSession?.participation.builtin(BuiltinTraceEventType.ParticipationReleased, {
                    player: this.traceSession.player(id, this.players.get(id)?.name),
                    reason: "game-dispose",
                });
            }
        } finally {
            this.players.clear();
            for (const release of this.releaseViews.values()) release();
            this.releaseViews.clear();
            this.visitors.clear();
            this.tracedOnlinePlayers.clear();
        }
    }

    private traceOnlinePlayer(player: Player) {
        if (!this.traceSession) return;
        this.traceSession.registerPlayer(player.id, player.name);
        if (this.tracedOnlinePlayers.has(player.id)) return;
        this.tracedOnlinePlayers.add(player.id);
        this.traceSession.noteConnection(player.id, player.name, true);
    }
}
