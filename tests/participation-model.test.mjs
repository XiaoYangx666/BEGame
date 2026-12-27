import { expect, test } from "vitest";
import { GameContext, GameEngine, GamePlayer } from "../packages/core/dist/main.js";
import { GameManager } from "../packages/core/dist/system/gameManager.js";
import { BEGameTestEngine } from "../packages/test/dist/index.js";

const ROOM_TYPE = "participation-model-room", TAGS = ["A", "B", "C", "D"];
const PLAYER_IDS = Array.from({ length: 8 }, (_, i) => `model-p${i}`);
const SEEDS = [0x1a2b3c4d, 0x7f4a7c15], OPS_PER_SEED = 6000;
class ModelRoom extends GameEngine {
    static gameType = ROOM_TYPE;
    constructor(owner, key, config) { super(GamePlayer, owner, key, config); }
    buildContext() { return new GameContext(); }
    onStart() {}
    onStop() {}
}
const keyOf = (tag) => `${ROOM_TYPE}:${tag}`;
const pickInt = (rng, n) => Math.floor(rng() * n);
const pick = (rng, values) => values[pickInt(rng, values.length)];
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const ws = (w) => (w ? `${w.id}(active=${w.isActive},valid=${w.isValid})` : "undefined");
function mulberry32(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let v = state; v = Math.imul(v ^ (v >>> 15), v | 1); v ^= v + Math.imul(v ^ (v >>> 7), v | 61);
        return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
    };
}

function runSimulation(seed, players) {
    const manager = new GameManager(), rng = mulberry32(seed);
    const owner = new Map(PLAYER_IDS.map((id) => [id, null]));
    const members = new Map(TAGS.map((tag) => [keyOf(tag), new Set()]));
    const everLeft = new Map(PLAYER_IDS.map((id) => [id, new Set()]));
    const rooms = new Map(TAGS.map((tag) => [tag, null])), disposed = [], lastDestroyed = new Map(), log = [];
    const cov = { joinNew: 0, joinRepeat: 0, joinCross: 0, batchOk: 0, batchDeny: 0, batchDup: 0, leave: 0,
        leaveAll: 0, rejoin: 0, rejoinRecreate: 0, destroyMembers: 0, recreate: 0, getHit: 0, getMiss: 0,
        viewFree: 0, viewOther: 0, staleView: 0, staleDisposed: 0 };
    let step = 0, opLine = "", token = 0;
    const active = () => TAGS.map((tag) => rooms.get(tag)).filter((rec) => rec?.alive);
    const byKey = (key) => active().find((rec) => rec.key === key);
    function fail(detail) {
        throw new Error(`participation model mismatch (seed=0x${seed.toString(16)}, step=${step})\n` +
            `op: ${opLine}\ndetail: ${detail}\nrecent operations:\n${log.join("\n")}`);
    }
    const check = (condition, detail) => { if (!condition) fail(detail); };
    const record = (line) => { if (log.length === 16) log.shift(); log.push(line); };
    function sendStale(wrapper, player) {
        const message = `stale:${seed.toString(16)}:${step}:${token++}`;
        wrapper.sendMessage(message);
        check(!player.messages.includes(message), `stale wrapper delivered message ${ws(wrapper)}`);
    }
    function checkRetired(rec, probe = false) {
        for (const [id, wrappers] of rec.retired) for (const wrapper of wrappers) {
            check(!wrapper.isValid && !wrapper.isActive, `retired wrapper revived ${rec.tag}/${id} ${ws(wrapper)}`);
            if (probe) sendStale(wrapper, players.get(id));
        }
    }
    function retireCurrent(rec, id, why) {
        const wrapper = rec.current.get(id);
        if (!wrapper) return;
        rec.current.delete(id); (rec.retired.get(id) ?? rec.retired.set(id, new Set()).get(id)).add(wrapper);
        check(!wrapper.isValid && !wrapper.isActive, `wrapper not invalidated (${why}) ${rec.tag}/${id} ${ws(wrapper)}`);
    }
    function startRoom(tag) {
        const key = keyOf(tag), previous = disposed.filter((rec) => rec.tag === tag).at(-1);
        check(!manager.getGameByKey(key), `room key occupied before start ${key}`);
        const instance = manager.startGame(ModelRoom, {}, tag);
        check(instance.key === key && manager.getGameByKey(key) === instance && manager.getGame(ModelRoom, tag) === instance, `started room not registered ${key}`);
        if (previous) { check(instance !== previous.instance && previous.instance.lifecycle === "disposed", `same-name recreate reused old ${key}`); checkRetired(previous); cov.recreate++; }
        members.set(key, new Set());
        const rec = { tag, key, instance, alive: true, current: new Map(), retired: new Map(), previousMembers: new Set(lastDestroyed.get(tag) ?? []) };
        rooms.set(tag, rec); return rec;
    }
    function destroyRoom(rec, method) {
        const before = [...members.get(rec.key)];
        if (method === 0) manager.stopGame(ModelRoom, rec.tag, "model-stop"); else manager.stopGameByKey(rec.key, "model-stop");
        check(rec.instance.lifecycle === "disposed" && manager.getGameByKey(rec.key) === undefined && manager.hasGame(ModelRoom, rec.tag) === false, `stop failed ${rec.key}`);
        for (const id of before) { owner.set(id, null); retireCurrent(rec, id, "destroy"); }
        members.get(rec.key).clear(); checkRetired(rec);
        check(rec.instance.participation.size === 0 && rec.instance.participation.getAll().length === 0 && rec.instance.playerManager.getParticipantIds().length === 0, `disposed participation not empty ${rec.key}`);
        rec.alive = false; rooms.set(rec.tag, null); disposed.push(rec); lastDestroyed.set(rec.tag, new Set(before));
        if (before.length > 0) cov.destroyMembers++;
    }
    function applyJoin(rec, id, wrapper) {
        const before = owner.get(id), repeat = before === rec.key;
        check(before === null || repeat, `model join owner conflict ${id} owner=${before}`);
        if (!repeat) {
            if (rec.previousMembers.has(id)) cov.rejoinRecreate++;
            if (everLeft.get(id).has(rec.key)) cov.rejoin++;
            owner.set(id, rec.key); members.get(rec.key).add(id);
            check(!rec.retired.get(id)?.has(wrapper), `rejoin reused retired wrapper ${rec.tag}/${id}`);
        }
        check(wrapper?.isValid && wrapper.isActive, `join wrapper invalid ${rec.tag}/${id} ${ws(wrapper)}`);
        const current = rec.current.get(id);
        check(current === undefined || current === wrapper, `current wrapper mismatch ${rec.tag}/${id}`);
        rec.current.set(id, wrapper); return repeat;
    }
    function verify() {
        let playerCount = 0, membershipCount = 0;
        for (const id of PLAYER_IDS) {
            const game = owner.get(id); if (game) playerCount++;
            check(same([...manager.participation.getGames(id)], game ? [game] : []), `player->games mismatch ${id} owner=${game}`);
            check(manager.participation.has(id) === (game !== null), `has(player) mismatch ${id}`);
        }
        for (const tag of TAGS) {
            const key = keyOf(tag), expected = [...members.get(key)], actual = [...manager.participation.getPlayers(key)];
            membershipCount += expected.length;
            check(same(actual, expected), `games->players mismatch ${key} expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
            check(manager.participation.getPlayerCount(key) === expected.length && manager.participation.hasPlayers(key) === (expected.length > 0), `game count mismatch ${key}`);
        }
        check(manager.participation.playerCount === playerCount && manager.participation.membershipCount === membershipCount, "global counts mismatch");
        for (const rec of active()) {
            const expected = [...members.get(rec.key)];
            check(rec.instance.lifecycle === "running" && manager.getGameByKey(rec.key) === rec.instance, `room lifecycle/lookup ${rec.key}`);
            check(same([...rec.instance.participation.getAll()], expected) && rec.instance.participation.size === expected.length &&
                rec.instance.participation.hasAny === (expected.length > 0) && same([...rec.instance.playerManager.getParticipantIds()], expected), `room participation ${rec.tag}`);
            for (const id of PLAYER_IDS) {
                const isMember = owner.get(id) === rec.key, wrapper = rec.instance.playerManager.getById(id);
                check(rec.instance.participation.has(id) === isMember && rec.instance.playerManager.hasParticipant(id) === isMember, `room membership ${rec.tag}/${id}`);
                if (isMember) check(wrapper?.isValid && wrapper.isActive && rec.current.get(id) === wrapper, `member wrapper invalid ${rec.tag}/${id} ${ws(wrapper)}`);
            }
            checkRetired(rec);
        }
    }
    function doView(rec, player) {
        const id = player.id, before = owner.get(id), cached = rec.instance.playerManager.getById(id);
        const visitor = rec.instance.playerManager.view(player);
        check(visitor && visitor.id === id && visitor !== rec.instance.playerManager.getById(id), `view cache mismatch ${rec.tag}/${id} ${ws(visitor)}`);
        check(visitor.isActive === (before === null) && visitor.isValid === visitor.isActive, `observer activity ${rec.tag}/${id} owner=${before} ${ws(visitor)}`);
        if (before === rec.key) {
            const current = rec.instance.playerManager.getById(id);
            check(cached === current && current?.isValid && current.isActive && rec.current.get(id) === current, `view disturbed participant ${rec.tag}/${id}`);
        } else if (before === null) cov.viewFree++; else cov.viewOther++;
        checkRetired(rec); return visitor;
    }
    function batchInput(rec) {
        const allIds = [...PLAYER_IDS], input = [], strategy = rng();
        if (strategy < 0.3) { const blocked = allIds.find((id) => owner.get(id) !== null && owner.get(id) !== rec.key); if (blocked) input.push(players.get(blocked)); }
        else if (strategy < 0.6) { const cand = allIds.filter((id) => owner.get(id) === null || owner.get(id) === rec.key); if (cand.length) { const n = 1 + pickInt(rng, 4); for (let i = 0; i < n; i++) input.push(players.get(pick(rng, cand))); } }
        if (input.length === 0) { const n = 1 + pickInt(rng, 4); for (let i = 0; i < n; i++) input.push(players.get(pick(rng, allIds))); }
        else if (rng() < 0.5) input.push(players.get(pick(rng, allIds)));
        if (input.length >= 2 && rng() < 0.35) input[1] = input[0]; else if (rng() < 0.25) input.push(input[0]);
        return input;
    }

    function runOp(kind) {
        if (active().length === 0 && kind !== "start") kind = "start";
        if (kind === "join") {
            let rec, player;
            if (rng() < 0.38) { const owned = PLAYER_IDS.filter((id) => owner.get(id) !== null); if (owned.length) { const id = pick(rng, owned); player = players.get(id); rec = byKey(owner.get(id)); } }
            if (!rec) { rec = pick(rng, active()); player = players.get(pick(rng, PLAYER_IDS)); }
            const id = player.id, before = owner.get(id), allowed = before === null || before === rec.key, wrapperBefore = rec.instance.playerManager.getById(id);
            opLine = `join room=${rec.tag} player=${id} owner=${before}`;
            const result = rec.instance.playerManager.join(player);
            if (allowed) {
                check(result.allowed === true && result.player && rec.instance.playerManager.getById(id) === result.player, `join allowed mismatch ${rec.tag}/${id}`);
                if (applyJoin(rec, id, result.player)) cov.joinRepeat++; else cov.joinNew++;
            } else {
                cov.joinCross++;
                check(result.allowed === false && rec.instance.playerManager.getById(id) === wrapperBefore, `cross-join not atomic ${rec.tag}/${id}`);
                checkRetired(rec);
            }
        } else if (kind === "joinAll") {
            const rec = pick(rng, active()), input = batchInput(rec), raw = input.map((p) => p.id), unique = [...new Set(raw)];
            if (unique.length < raw.length) cov.batchDup++;
            const before = new Map(unique.map((id) => [id, owner.get(id)])), wrappersBefore = new Map(unique.map((id) => [id, rec.instance.playerManager.getById(id)]));
            const blocked = unique.find((id) => before.get(id) !== null && before.get(id) !== rec.key);
            opLine = `joinAll room=${rec.tag} players=${JSON.stringify(raw)} blocked=${blocked ?? "none"}`;
            const result = rec.instance.playerManager.joinAll(input);
            if (blocked) {
                cov.batchDeny++;
                check(result.allowed === false && result.playerId === blocked, `batch rejection mismatch expected=${blocked} result=${JSON.stringify(result)}`);
                for (const id of unique) check(rec.instance.playerManager.getById(id) === wrappersBefore.get(id), `rejected batch changed wrappers ${rec.tag}/${id}`);
                checkRetired(rec);
            } else {
                cov.batchOk++;
                check(result.allowed === true && Array.isArray(result.players) && same(result.players.map((w) => w.id), unique), `batch wrappers not unique/ordered ${rec.tag}`);
                for (let i = 0; i < unique.length; i++) { const id = unique[i]; check(rec.instance.playerManager.getById(id) === result.players[i], `batch wrapper not cache ${rec.tag}/${id}`); if (before.get(id) === null) cov.joinNew++; applyJoin(rec, id, result.players[i]); }
            }
        } else if (kind === "leave") {
            let id, rec;
            if (rng() < 0.85) { const owned = PLAYER_IDS.filter((playerId) => owner.get(playerId) !== null); if (owned.length) { id = pick(rng, owned); rec = byKey(owner.get(id)); } }
            if (!rec) { rec = pick(rng, active()); id = pick(rng, PLAYER_IDS); }
            const wasMember = owner.get(id) === rec.key;
            opLine = `leave room=${rec.tag} player=${id} member=${wasMember}`;
            const result = rec.instance.playerManager.leave(id, "model-leave");
            if (wasMember) { cov.leave++; check(result === true, `member leave returned false ${rec.tag}/${id}`); owner.set(id, null); members.get(rec.key).delete(id); everLeft.get(id).add(rec.key); retireCurrent(rec, id, "leave"); }
            else checkRetired(rec);
        } else if (kind === "leaveAll") {
            const owned = PLAYER_IDS.filter((id) => owner.get(id) !== null), id = owned.length && rng() < 0.85 ? pick(rng, owned) : pick(rng, PLAYER_IDS), game = owner.get(id);
            opLine = `leavePlayerFromAll player=${id} owner=${game}`; manager.leavePlayerFromAll(id);
            if (game) { cov.leaveAll++; const rec = byKey(game); check(rec, `owner room missing ${game}`); owner.set(id, null); members.get(game).delete(id); everLeft.get(id).add(game); retireCurrent(rec, id, "leave-all"); }
        } else if (kind === "get") {
            const rec = pick(rng, active()), id = pick(rng, PLAYER_IDS), shouldHave = owner.get(id) === rec.key, wrapperBefore = rec.instance.playerManager.getById(id);
            opLine = `get room=${rec.tag} player=${id} member=${shouldHave}`;
            const wrapper = rec.instance.playerManager.get(players.get(id));
            if (shouldHave) { cov.getHit++; check(wrapper?.isValid && wrapper.isActive && rec.instance.playerManager.getById(id) === wrapper && rec.current.get(id) === wrapper, `member get mismatch ${rec.tag}/${id} ${ws(wrapper)}`); }
            else { cov.getMiss++; check(wrapper === undefined && rec.instance.playerManager.getById(id) === wrapperBefore, `non-member get changed wrapper ${rec.tag}/${id} ${ws(wrapper)}`); checkRetired(rec); }
        } else if (kind === "view") {
            const rec = pick(rng, active()), player = players.get(pick(rng, PLAYER_IDS));
            opLine = `view room=${rec.tag} player=${player.id} owner=${owner.get(player.id)}`; doView(rec, player);
        } else if (kind === "staleView") {
            const candidates = [];
            for (const rec of active()) for (const id of PLAYER_IDS) if (owner.get(id) !== rec.key && (rec.retired.get(id)?.size ?? 0) > 0) candidates.push({ rec, id });
            if (candidates.length === 0) { const rec = pick(rng, active()), player = players.get(pick(rng, PLAYER_IDS)); opLine = `staleView-fallback room=${rec.tag} player=${player.id}`; doView(rec, player); }
            else {
                const { rec, id } = pick(rng, candidates), before = owner.get(id);
                opLine = `staleView room=${rec.tag} player=${id} owner=${before}`; doView(rec, players.get(id)); checkRetired(rec, true);
                check(rec.instance.playerManager.get(players.get(id)) === undefined && owner.get(id) === before, `stale view changed access ${rec.tag}/${id}`); cov.staleView++;
            }
        } else if (kind === "destroy") {
            const rec = pick(rng, active()), method = pickInt(rng, 2);
            opLine = `destroy room=${rec.tag} via=${method === 0 ? "stopGame" : "stopGameByKey"}`; destroyRoom(rec, method);
        } else if (kind === "start") {
            const destroyed = TAGS.filter((tag) => rooms.get(tag) === null);
            if (destroyed.length === 0) {
                const rec = pick(rng, active()); opLine = `start-duplicate room=${rec.tag}`; let threw = false;
                try { manager.startGame(ModelRoom, {}, rec.tag); } catch { threw = true; }
                check(threw && manager.getGameByKey(rec.key) === rec.instance && rec.instance.lifecycle === "running", `duplicate start accepted ${rec.tag}`);
            } else { const tag = pick(rng, destroyed), hadPrior = disposed.some((rec) => rec.tag === tag); opLine = `start room=${tag} recreate=${hadPrior}`; startRoom(tag); }
        } else if (kind === "staleDisposed") {
            if (disposed.length === 0) { const rec = pick(rng, active()), player = players.get(pick(rng, PLAYER_IDS)); opLine = `staleDisposed-fallback room=${rec.tag} player=${player.id}`; doView(rec, player); }
            else {
                const rec = pick(rng, disposed), player = players.get(pick(rng, PLAYER_IDS)), id = player.id, before = owner.get(id), method = pickInt(rng, 6);
                const names = ["join", "joinAll", "get", "leave", "view", "sendStale"];
                opLine = `staleDisposed method=${names[method]} room=${rec.tag} player=${id} owner=${before}`;
                if (method === 0) check(rec.instance.playerManager.join(player).allowed === false, `disposed join allowed ${rec.tag}/${id}`);
                else if (method === 1) { const second = players.get(pick(rng, PLAYER_IDS)); check(rec.instance.playerManager.joinAll([player, second]).allowed === false, `disposed joinAll allowed ${rec.tag}/${id}`); }
                else if (method === 2) check(rec.instance.playerManager.get(player) === undefined, `disposed get returned wrapper ${rec.tag}/${id}`);
                else if (method === 3) check(rec.instance.playerManager.leave(id, "stale") === false, `disposed leave returned true ${rec.tag}/${id}`);
                else if (method === 4) { let threw = false; try { rec.instance.playerManager.view(player); } catch (error) { threw = error instanceof Error && /Cannot observe from a disposed game/.test(error.message); } check(threw, `disposed view did not throw expected error ${rec.tag}/${id}`); }
                else { const all = [...rec.retired.values()].flatMap((set) => [...set]); if (all.length) { const wrapper = pick(rng, all); sendStale(wrapper, players.get(wrapper.id)); } }
                check(rec.instance.lifecycle === "disposed" && rec.instance.participation.size === 0 && rec.instance.participation.getAll().length === 0 && rec.instance.playerManager.getParticipantIds().length === 0, `stale disposed mutated room ${rec.tag}`);
                for (const staleId of PLAYER_IDS) check(rec.instance.participation.has(staleId) === false && rec.instance.playerManager.hasParticipant(staleId) === false, `stale disposed gained participant ${rec.tag}/${staleId}`);
                check(owner.get(id) === before, `stale disposed changed owner ${id} before=${before}`); checkRetired(rec); cov.staleDisposed++;
            }
        } else fail(`unknown op ${kind}`);
    }

    try {
        for (const tag of ["A", "B", "C"]) startRoom(tag);
        verify();
        const kinds = [["join", 18], ["joinAll", 18], ["leave", 12], ["leaveAll", 4], ["get", 7], ["view", 10], ["staleView", 5], ["destroy", 7], ["start", 7], ["staleDisposed", 5]];
        const total = kinds.reduce((sum, [, weight]) => sum + weight, 0);
        for (step = 1; step <= OPS_PER_SEED; step++) {
            let roll = rng() * total, kind = kinds[0][0];
            for (const [name, weight] of kinds) if ((roll -= weight) < 0) { kind = name; break; }
            opLine = kind; record(`#${step} ${kind}`); runOp(kind);
            log[log.length - 1] = `#${step} ${opLine}`; verify();
        }
        const minimums = { joinNew: 80, joinRepeat: 80, joinCross: 40, batchOk: 80, batchDeny: 40, batchDup: 40, leave: 80, leaveAll: 20, rejoin: 20, rejoinRecreate: 10, destroyMembers: 20, recreate: 20, getHit: 20, getMiss: 20, viewFree: 20, viewOther: 20, staleView: 10, staleDisposed: 30 };
        for (const [name, minimum] of Object.entries(minimums)) check(cov[name] >= minimum, `insufficient coverage for ${name} minimum=${minimum} actual=${cov[name]}`);
        return cov;
    } finally { try { manager.disposeAll({ includeDaemon: true }); } catch { /* keep model failure */ } }
}

test("seeded PRNG is reproducible and distinct seeds diverge", () => {
    const sample = (seed) => { const rng = mulberry32(seed); return Array.from({ length: 256 }, () => rng()); };
    expect(sample(SEEDS[0])).toEqual(sample(SEEDS[0]));
    expect(sample(SEEDS[1])).not.toEqual(sample(SEEDS[0]));
});
test("random participation model matches independent reference model", () => {
    const env = new BEGameTestEngine(); env.reset();
    try {
        const players = new Map(PLAYER_IDS.map((id) => [id, env.connectPlayer(id, id)]));
        let total = 0; for (const seed of SEEDS) { runSimulation(seed, players); total += OPS_PER_SEED; }
        expect(total).toBeGreaterThanOrEqual(10000);
    } finally { env.reset(); }
}, 60000);
