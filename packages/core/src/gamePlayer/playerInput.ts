import { InputPermissionCategory, system, world, type Player } from "@minecraft/server";
import type { ParticipationSession } from "../participation/participationManager";
import { trackSession } from "../participation/sessionCleanup";
import { gameServer } from "../system/server";
import { isWorldLoaded } from "../system/worldReady";

export interface InputLock {
    release(): void;
}

type Category = "Movement" | "Camera";
type Preset = Parameters<Player["camera"]["setCamera"]>;
const tags = {
    Movement: "begame:movement_locked",
    Camera: "begame:camera_locked",
    preset: "begame:camera_preset",
};

// Native permissions are shared even when two managers or games own the player.
const locks = {
    Movement: new Map<string, Set<object>>(),
    Camera: new Map<string, Set<object>>(),
};
const presets = new Map<string, Map<ParticipationSession, Preset>>();
let started = false;

function permission(player: Player, category: Category) {
    const tag = tags[category];
    const locked = locks[category].has(player.id);
    const owned = player.hasTag(tag);
    if (!locked && !owned) return;
    const key = InputPermissionCategory[category];
    const permissions = player.inputPermissions;
    const enabled = permissions.isPermissionCategoryEnabled(key);
    if (locked && enabled) {
        // Persist ownership before disabling. Never adopt an external restriction.
        if (!owned && !player.addTag(tag)) throw new Error(`Cannot mark ${tag}`);
        permissions.setPermissionCategory(key, false);
    } else if (!locked && owned) {
        if (!enabled) permissions.setPermissionCategory(key, true);
        player.removeTag(tag);
    }
}

function camera(player: Player) {
    const stack = presets.get(player.id);
    if (stack) {
        const current = [...stack.values()].at(-1)!;
        if (!player.hasTag(tags.preset) && !player.addTag(tags.preset)) throw new Error("Cannot mark camera");
        player.camera.setCamera(...current);
    } else if (player.hasTag(tags.preset)) {
        player.camera.clear();
        player.removeTag(tags.preset);
    }
}

// Leave may run inside a before-event. Coalesce a whole team's changes into
// one online lookup and at most one write per player/category per flush.
type Change = Category | "preset";
let pending = new Map<string, Map<Change, number>>();

function schedule(id: string, kind: Change, attempt = 0) {
    if (!pending.size) system.run(flush);
    const changes = pending.get(id) ?? new Map<Change, number>();
    changes.set(kind, attempt);
    pending.set(id, changes);
}

function flush() {
    const batch = pending;
    pending = new Map();
    for (const player of gameServer.getAllPlayers()) {
        const changes = batch.get(player.id);
        if (!changes || !player.isValid) continue;
        for (const [kind, attempt] of changes) {
            try {
                if (kind === "preset") camera(player);
                else permission(player, kind);
            } catch (error) {
                if (attempt < 2) schedule(player.id, kind, attempt + 1);
                else console.error(`BEGame input ${kind} failed for ${player.id}`, error);
            }
        }
    }
}

function recover(player: Player) {
    for (const category of ["Movement", "Camera"] as const) {
        if (locks[category].has(player.id) || player.hasTag(tags[category])) schedule(player.id, category);
    }
    if (presets.has(player.id) || player.hasTag(tags.preset)) schedule(player.id, "preset");
}

/** @internal Also runs at startup when no new game has requested a lock yet. */
export function startInputRecovery() {
    if (started) return;
    started = true;
    world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
        if (initialSpawn) recover(player);
    });
    // Script reload cancels queued runs. Rebuild the queue from persisted tags
    // and live locks, including players already online without a spawn event.
    world.afterEvents.worldLoad.subscribe(() => {
        pending.clear();
        gameServer.getAllPlayers().forEach(recover);
    });
    if (isWorldLoaded()) gameServer.getAllPlayers().forEach(recover);
}

/** Session-scoped input permissions and scripted camera. */
export class PlayerInput {
    private releasePreset?: () => void;
    constructor(private readonly session: ParticipationSession) {}

    lockMovement(): InputLock { return this.lock("Movement"); }
    lockCamera(): InputLock { return this.lock("Camera"); }

    private lock(category: Category): InputLock {
        if (!this.session.isActive) throw new Error("Closed participation");
        startInputRecovery();
        const id = this.session.playerId;
        const owners = locks[category];
        const tokens = owners.get(id) ?? new Set<object>();
        const token = {};
        tokens.add(token);
        owners.set(id, tokens);
        if (tokens.size === 1) schedule(id, category);
        const release = () => {
            if (!tokens.delete(token)) return;
            untrack();
            if (tokens.size) return;
            owners.delete(id);
            schedule(id, category);
        };
        const untrack = trackSession(this.session, release);
        return { release };
    }

    /** One preset per session. The most recently set live preset wins. */
    setCamera(...preset: Preset) {
        if (!this.session.isActive) throw new Error("Closed participation");
        startInputRecovery();
        const id = this.session.playerId;
        const stack = presets.get(id) ?? new Map<ParticipationSession, Preset>();
        stack.delete(this.session);
        stack.set(this.session, preset);
        presets.set(id, stack);
        this.releasePreset ??= trackSession(this.session, () => this.clearCamera());
        schedule(id, "preset");
    }

    clearCamera() {
        if (!this.releasePreset) return;
        this.releasePreset();
        this.releasePreset = undefined;
        const id = this.session.playerId;
        const stack = presets.get(id)!;
        const current = [...stack.keys()].at(-1) === this.session;
        stack.delete(this.session);
        if (!stack.size) presets.delete(id);
        if (current) schedule(id, "preset");
    }
}
