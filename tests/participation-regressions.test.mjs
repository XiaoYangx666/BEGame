import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { InputPermissionCategory as Category } from "@minecraft/server";
import { ExclusivePlayerGroupSet, GameContext, GameEngine, GamePlayer, PlayerGroup } from "../packages/core/dist/main.js";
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

test("a queued stop command cannot stop a replacement with the same key", async () => {
    let command;
    registerServerGameCommands({
        registerEnum() {},
        registerCommand(def, handler) { if (def.name === "game:game") command = handler; },
    }, manager);
    command({}, "stop", Room.gameType, "A");
    a.stopGame();
    const next = manager.startGame(Room, {}, "A");
    const current = join(next);
    await env.advanceTicks(1);
    expect(manager.getGameByKey(next.key)).toBe(next);
    expect(current.isValid).toBe(true);
});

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

test("independent exit actions can run once and a replacement supersedes only its own action", () => {
    join(a);
    const old = manager.participation.guardExit(player.id);
    const movement = manager.participation.guardExit(player.id, "movement");
    const current = manager.participation.guardExit(player.id);
    manager.leavePlayerFromAll(player.id);
    expect([old(), movement(), current(), movement(), current()]).toEqual([false, true, true, false, false]);
});

test("hub is obsolete even if the intervening game has also released the player", async () => {
    leaveViaHub();
    join(b);
    b.playerManager.leave(player.id);
    player.teleport(arena);
    await env.advanceTicks(1);
    expect(player.location).toEqual(arena);
});

test("rejoining does not revive a previous session, visitor or team assignment", async () => {
    const visitor = b.playerManager.view(player);
    const old = join(a);
    const team = a.groupBuilder.fromPlayers([player]);
    const events = [];
    team.changed.subscribe(e => events.push(e.type));
    expect(join(a)).toBe(old);
    a.playerManager.leave(player.id);
    expect(team.size).toBe(0);
    expect(visitor.isActive).toBe(false);
    expect(b.playerManager.view(player)).not.toBe(visitor);
    const current = join(a);
    expect(current.session).not.toBe(old.session);
    expect(old.session.isActive).toBe(false);
    expect(() => team.add(old)).toThrow();
    team.add(current);
    team.delete(old);
    await env.advanceTicks(1);
    expect(team.getById(player.id)).toBe(current);
    expect(events).toEqual(["added"]);
});

test("an interrupted batch releases only new sessions and preserves same-key replacements", () => {
    const first = join(a);
    const q = env.connectPlayer("q"), r = env.connectPlayer("r");
    let replacement;
    const sub = a.participation.changed.subscribe(e => {
        if (e.type !== "joined" || e.playerId !== q.id) return;
        sub.unsubscribe();
        expect(a.playerManager.getById(r.id)?.isActive).toBe(true);
        a.playerManager.leave(q.id);
        replacement = a.playerManager.join(q).player;
    });
    expect(a.playerManager.joinAll([player, q, r]).allowed).toBe(false);
    expect(a.playerManager.get(player)).toBe(first);
    expect(a.playerManager.get(q)).toBe(replacement);
    expect(replacement.isActive).toBe(true);
    expect(manager.participation.has(r.id)).toBe(false);
});

test("throwing wrapper constructors cannot leave partial admissions", () => {
    class Fragile extends GamePlayer {
        constructor(p) {
            super(p);
            if (p.id === "q") throw Error("bad wrapper");
        }
    }
    class FragileRoom extends GameEngine {
        static gameType = "fragile";
        constructor(owner, key) { super(Fragile, owner, key); }
        buildContext() { return new GameContext(); }
        onStart() {}
    }
    const room = manager.startGame(FragileRoom);
    expect(() => room.playerManager.joinAll([player, env.connectPlayer("q")])).toThrow("bad wrapper");
    expect(room.playerManager.size).toBe(0);
    expect(manager.participation.membershipCount).toBe(0);
    join(a);
});

test("team changes are exclusive during notifications and reject overlapping initial teams", () => {
    const member = join(a);
    const red = a.groupBuilder.fromPlayers([player]);
    const blue = a.groupBuilder.fromPlayers([player]);
    expect(() => new ExclusivePlayerGroupSet([red, blue])).toThrow(/Duplicate team/);
    blue.clear();
    const teams = new ExclusivePlayerGroupSet([red, blue]);
    const seen = [];
    teams.changed.subscribe(() => seen.push([red.size, blue.size]));
    blue.add(member);
    expect(seen).toEqual([[0, 1], [0, 1]]);
    teams.assign(member, red);
    expect(teams.findGroupById(player.id)).toBe(red);
});

test("hub must not teleport a player out of B after a same-tick transfer", async () => {
    leaveViaHub();
    join(b);
    player.teleport(arena);
    await env.advanceTicks(1);
    expect(b.participation.has(player.id)).toBe(true);
    expect(player.location).toEqual(arena);
});

test("old formal snapshots and consumed lobby views cannot select a replacement session", () => {
    const lobby = new PlayerGroup(GamePlayer, [b.playerManager.view(player)]);
    const first = join(a);
    const team = a.groupBuilder.fromGroup(lobby);
    expect(team.getById(player.id)).toBe(first);
    const snapshot = team.clone();
    a.playerManager.leave(player.id);
    join(a);
    expect(a.groupBuilder.fromGroup(snapshot).size).toBe(0);
    expect(a.groupBuilder.fromGroup(lobby).size).toBe(0);
});

test("a nested rejoin and leave invalidates pending left notifications across the batch", () => {
    join(a);
    const q = env.connectPlayer("q");
    a.playerManager.join(q);
    const seen = [];
    const sub = a.participation.changed.subscribe(() => {
        sub.unsubscribe();
        for (const p of [player, q]) {
            a.playerManager.join(p);
            a.playerManager.leave(p.id, "second");
        }
    });
    a.participation.changed.subscribe(e => seen.push(e.reason ?? e.type));
    a.participation.clear("first");
    expect(seen).toEqual(["joined", "second", "joined", "second"]);
});

const enabled = category => player.inputPermissions.isPermissionCategoryEnabled(category);

test("movement and camera are independent, reference counted and released on silent disposal", async () => {
    const input = join(a).input;
    const first = input.lockMovement(), second = input.lockMovement();
    input.lockCamera();
    await env.advanceTicks(1);
    first.release();
    first.release();
    await env.advanceTicks(1);
    expect(enabled(Category.Movement)).toBe(false);
    second.release();
    await env.advanceTicks(1);
    expect(enabled(Category.Movement)).toBe(true);
    expect(enabled(Category.Camera)).toBe(false);
    manager.disposeAll();
    expect(() => input.lockMovement()).toThrow();
    await env.advanceTicks(1);
    expect(enabled(Category.Camera)).toBe(true);
    expect(player.getTags()).toEqual([]);
});

test("a stale release cannot undo a new room's lock or camera preset", async () => {
    const input = join(a).input;
    const old = input.lockMovement();
    const clear = vi.spyOn(player.camera, "clear");
    const set = vi.spyOn(player.camera, "setCamera");
    input.setCamera("first");
    await env.advanceTicks(1);
    expect(set).toHaveBeenCalledWith("first");
    a.playerManager.leave(player.id);
    const current = join(b).input;
    current.lockMovement();
    current.setCamera("second");
    old.release();
    input.clearCamera();
    await env.advanceTicks(1);
    expect(set).toHaveBeenLastCalledWith("second");
    expect(set).toHaveBeenCalledTimes(2);
    expect(clear).not.toHaveBeenCalled();
    expect(enabled(Category.Movement)).toBe(false);
    b.stopGame();
    await env.advanceTicks(1);
    expect(clear).toHaveBeenCalledOnce();
    expect(enabled(Category.Movement)).toBe(true);
});

test("reconnect reapplies live locks and recovers orphaned tags but preserves external permissions", async () => {
    const input = join(a).input;
    player.inputPermissions.setPermissionCategory(Category.Camera, false);
    input.lockMovement();
    input.lockCamera();
    await env.advanceTicks(1);
    env.disconnectPlayer(player.id);
    player.inputPermissions.setPermissionCategory(Category.Movement, true);
    env.connectPlayer(player.id);
    await env.advanceTicks(1);
    expect(enabled(Category.Movement)).toBe(false);
    env.disconnectPlayer(player.id);
    a.playerManager.leave(player.id, "disconnect-timeout");
    await env.advanceTicks(1);
    env.connectPlayer(player.id);
    await env.advanceTicks(1);
    expect(enabled(Category.Movement)).toBe(true);
    expect(enabled(Category.Camera)).toBe(false);
    expect(player.getTags()).toEqual([]);
});

test("failed construction rolls back pending controls before the first write", async () => {
    class Broken extends Room {
        buildContext() {
            const input = this.playerManager.join(player).player.input;
            input.lockCamera();
            input.lockMovement();
            input.setCamera("bad");
            throw Error("broken");
        }
    }
    const writes = vi.spyOn(player.inputPermissions, "setPermissionCategory");
    const set = vi.spyOn(player.camera, "setCamera");
    expect(() => manager.startGame(Broken, {}, "broken")).toThrow("broken");
    await env.advanceTicks(1);
    expect(writes).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(player.getTags()).toEqual([]);
});

test("script reload recovers an online player's camera and permissions without another spawn", async () => {
    const room = env.manager.startGame(Room, {}, "reload");
    const input = join(room).input;
    const clear = vi.spyOn(player.camera, "clear");
    input.lockCamera();
    input.lockMovement();
    input.setCamera("minecraft:free");
    await env.advanceTicks(1);
    expect(enabled(Category.Camera)).toBe(false);
    expect(enabled(Category.Movement)).toBe(false);
    await env.reload({ snapshot: () => null, restore: () => {} });
    await env.advanceTicks(1);
    expect(enabled(Category.Camera)).toBe(true);
    expect(enabled(Category.Movement)).toBe(true);
    expect(clear).toHaveBeenCalledOnce();
    expect(player.getTags()).toEqual([]);
});
