import { afterEach, beforeEach, expect, test } from "vitest";
import { GameContext, GameEngine, GamePlayer } from "../packages/core/dist/main.js";
import { registerServerGameCommands } from "../packages/core/dist/server/gameCommand.js";
import { GameManager } from "../packages/core/dist/system/gameManager.js";
import { BEGameTestEngine } from "../packages/test/dist/index.js";

class Room extends GameEngine {
    static gameType = "participation-probe";
    constructor(owner, key, config) { super(GamePlayer, owner, key, config); }
    buildContext() { return new GameContext(); }
    onStart() {}
    onStop() {}
}

let env, manager, player, a, b;
beforeEach(() => {
    env = new BEGameTestEngine();
    env.reset();
    player = env.connectPlayer("p");
    // A failed constructor can leak an owner outside the registered games.
    // Use a fresh registry so that leak cannot affect the next scenario.
    manager = new GameManager();
    a = manager.startGame(Room, {}, "A");
    b = manager.startGame(Room, {}, "B");
});
afterEach(() => {
    manager.disposeAll();
    env.reset();
});

function join(room) {
    const result = room.playerManager.join(player);
    expect(result.allowed).toBe(true);
    expect(room.participation.has(player.id)).toBe(true);
    return result.player;
}

test("view in A must not revive A's released wrapper while B owns the player", () => {
    const old = join(a);
    a.playerManager.leave(player.id);
    join(b);
    expect(old.isValid).toBe(false);
    expect(a.playerManager.join(player).allowed).toBe(false);
    a.playerManager.view(player);
    old.sendMessage("stale A");
    expect({ owners: manager.participation.getGames(player.id), valid: old.isValid,
        delivered: player.messages.includes("stale A") })
        .toEqual({ owners: [b.key], valid: false, delivered: false });
});

test("duplicate input must not leave a ghost member after managed cleanup", async () => {
    const input = [player, player];
    const result = a.playerManager.joinAll(input);
    expect(result.allowed).toBe(true);
    expect(a.participation.size).toBe(1);
    const team = a.groupBuilder.fromPlayers(input);
    a.bindParticipantGroups(team);
    const before = team.size;
    manager.leavePlayerFromAll(player.id);
    await env.advanceTicks(1);
    expect({ before, after: team.size, members: a.participation.size })
        .toEqual({ before: 1, after: 0, members: 0 });
});

for (const method of ["join", "joinAll"]) {
    test(`${method}: a synchronous joined listener transfers ownership to B`, () => {
        a.participation.changed.subscribe(event => {
            if (event.type !== "joined") return;
            a.playerManager.leave(event.playerId);
            b.playerManager.join(player);
        });
        const result = a.playerManager[method](method === "join" ? player : [player]);
        expect(manager.participation.getGames(player.id)).toEqual([b.key]);
        expect({ allowed: result.allowed, activeInA: a.playerManager.activeSize })
            .toEqual({ allowed: false, activeInA: 0 });
    });
}

const hub = { x: 444, y: 5, z: 444 };
const arena = { x: 2519, y: 83, z: 2411 };

test("a constructor throwing after buildContext must release its player", () => {
    class BrokenRoom extends Room {
        static gameType = "broken-probe";
        buildContext() {
            const result = this.playerManager.join(player);
            if (!result.allowed) throw new Error("unexpected admission failure");
            return new GameContext();
        }
        constructor(...args) {
            super(...args);
            throw new Error("failed after super");
        }
    }
    expect(() => manager.startGame(BrokenRoom)).toThrow("failed after super");
    expect(manager.hasGame(BrokenRoom)).toBe(false);
    const owners = manager.participation.getGames(player.id);
    const result = b.playerManager.join(player);
    expect({ owners, canJoinB: result.allowed }).toEqual({ owners: [], canJoinB: true });
});

function leaveViaHub() {
    const handlers = new Map();
    registerServerGameCommands({
        registerEnum() {},
        registerCommand(def, handler) { handlers.set(def.name, handler); },
    }, manager, { hub: p => p.teleport(hub) });
    join(a);
    handlers.get("game:hub")({ sourceEntity: player });
    expect(a.participation.size).toBe(0);
    expect(player.location).not.toEqual(hub);
}

test("hub still teleports a player who remains unassigned", async () => {
    leaveViaHub();
    await env.advanceTicks(1);
    expect(player.location).toEqual(hub);
});

test("hub must not teleport a player out of B after a same-tick transfer", async () => {
    leaveViaHub();
    join(b);
    player.teleport(arena);
    await env.advanceTicks(1);
    expect(b.participation.has(player.id)).toBe(true);
    expect(player.location).toEqual(arena);
});
