import type { ParticipationDecision } from "./policy";
import type { ParticipationManager, ParticipationChange, ParticipationSession, PrepareAdmission } from "./participationManager";
import type { CustomEventSignal } from "../gameEvent/eventSignal";
import type { Subscription } from "../gameEvent/subscription";

export type ParticipationBatchDecision =
    | { allowed: true }
    | { allowed: false; playerId: string; reason?: string };

/**
 * 某一个游戏实例自己的 participation 视图。
 *
 * 游戏代码只需要关心“哪些 playerId 属于我”，无需反复传 gameKey，
 * 也无需持有 Minecraft Player。在线 GamePlayer 可以在之后按需创建。
 *
 * observer/daemon 不拥有 membership：join()/joinAll() 返回 observer-game，has()/getAll()/size
 * 始终为空；需要包装在线玩家时使用 GamePlayerManager.view()。
 */
export class GameParticipation {
    private disposed = false;
    private readonly subscriptions = new Set<Subscription>();
    /** Game-local change signal. Subscriptions are detached by State/EventManager cleanup. */
    readonly changed: CustomEventSignal<ParticipationChange>;

    constructor(
        private readonly manager: ParticipationManager,
        public readonly gameKey: string,
        private readonly ownsMemberships: boolean = true
    ) {
        const signal = manager.changesFor(gameKey);
        this.changed = {
            subscribe: (callback) => {
                if (this.disposed) return { unsubscribe() {} };
                const sub = signal.subscribe((event) => {
                    if (!this.disposed) callback(event);
                });
                this.subscriptions.add(sub);
                return { unsubscribe: () => {
                    this.subscriptions.delete(sub);
                    sub.unsubscribe();
                } };
            },
        };
    }

    private get tracked(): boolean {
        return this.ownsMemberships && !this.disposed;
    }

    get isObserver(): boolean { return !this.ownsMemberships; }
    get isDisposed(): boolean { return this.disposed; }

    session(playerId: string): ParticipationSession | undefined {
        return this.tracked ? this.manager.session(playerId, this.gameKey) : undefined;
    }

    /** A lobby may interact only with players who have no formal owner. */
    canObserve(playerId: string): boolean {
        return !this.disposed && !this.manager.has(playerId);
    }

    /** @internal */
    _observe(playerId: string) {
        if (this.disposed) throw new Error("Cannot observe from a disposed game");
        return this.manager.observe(playerId);
    }

    /** @internal Stage wrappers in the same transaction as the registry entries. */
    _acquire(ids: readonly string[], prepare: PrepareAdmission): ParticipationBatchDecision {
        if (this.disposed || !this.ownsMemberships) {
            return { allowed: false, playerId: ids[0] ?? "", reason: this.disposed ? "game-disposed" : "observer-game" };
        }
        return this.manager._acquire(ids, this.gameKey, sessions => {
            const install = prepare(sessions);
            if (this.disposed) throw new Error("Game disposed during admission");
            return install;
        });
    }

    join(playerId: string): ParticipationDecision {
        if (this.disposed) return { allowed: false, reason: "game-disposed" };
        if (!this.ownsMemberships) return { allowed: false, reason: "observer-game" };
        const result = this.joinAll([playerId]);
        return result.allowed ? result : { allowed: false, ...(result.reason && { reason: result.reason }) };
    }

    /**原子加入多个玩家：任意一个被拒绝时，不写入任何新 membership。*/
    joinAll(playerIds: readonly string[]): ParticipationBatchDecision {
        if (this.disposed) return { allowed: false, playerId: playerIds[0] ?? "", reason: "game-disposed" };
        if (!this.ownsMemberships) return { allowed: false, playerId: playerIds[0] ?? "", reason: "observer-game" };
        return this._acquire(playerIds, () => () => {});
    }

    leave(playerId: string, reason = "leave"): boolean {
        if (!this.tracked) return false;
        return this.manager.leave(playerId, this.gameKey, reason);
    }

    has(playerId: string): boolean {
        return this.tracked
            ? this.manager.has(playerId, this.gameKey)
            : false;
    }

    getAll(): readonly string[] {
        return this.tracked ? this.manager.getPlayers(this.gameKey) : [];
    }

    get size(): number {
        return this.tracked
            ? this.manager.getPlayerCount(this.gameKey)
            : 0;
    }

    /** 是否至少存在一个 membership；用于空房策略等短路查询。 */
    get hasAny(): boolean {
        return this.tracked
            ? this.manager.hasPlayers(this.gameKey)
            : false;
    }

    /** Ordinary runtime clear broadcasts membership removals to room policies. */
    clear(reason = "game-clear"): readonly string[] {
        if (!this.tracked) return [];
        return this.manager.releaseGame(this.gameKey, { reason });
    }

    /** @internal Game teardown: release ownership without re-entering subscribers. */
    _clearForDispose(): readonly string[] {
        if (this.disposed) return [];
        this.disposed = true;
        for (const sub of this.subscriptions) sub.unsubscribe();
        this.subscriptions.clear();
        if (!this.ownsMemberships) return [];
        return this.manager.releaseGame(this.gameKey, { silent: true });
    }
}
