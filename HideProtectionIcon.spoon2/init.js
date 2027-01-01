const OWNERSHIP = "HideProtectionIcon.noLiveAgent"
const LEGACY_BACKUPS = ["trackedItem", "visible", "hiddenActivities"]

let queue = Promise.resolve()

function enqueue(operation) {
    const next = queue.then(operation)
    queue = next.catch(() => {})
    return next
}

function legacyRecoveryPending() {
    return LEGACY_BACKUPS.some(key => hs.userdefaults.get("HideProtectionIcon." + key) != null)
}

function checkLegacyRecovery() {
    if (legacyRecoveryPending()) {
        throw new Error("Old HideProtectionIcon recovery data is pending. Run show() with the previous Spoon version before using NoLive.")
    }
}

async function run(path, ...args) {
    const command = "NoLive " + args[0]
    let result
    try {
        result = await hs.task.runAsync(path, args)
    } catch (error) {
        throw new Error(command + ": " + error.message, { cause: error })
    }
    if (result.exitCode !== 0) {
        const detail = (result.stderr || "").trim() || (result.stdout || "").trim()
        throw new Error(command + " exited " + result.exitCode + (detail ? ": " + detail : ""))
    }
    return result.stdout
}

async function readStatus(path) {
    const state = JSON.parse(await run(path, "status", "--json"))
    if (!Array.isArray(state?.clients) || typeof state.launchagent_installed !== "boolean" ||
        typeof state.launchagent_running !== "boolean" || typeof state.controlcenter_access !== "boolean" ||
        typeof state.live_activity_writable !== "boolean" || typeof state.live_activity_api !== "boolean" ||
        typeof state.allowlist_applied !== "boolean") {
        throw new Error("NoLive returned an incompatible status response")
    }
    return state
}

function checkPermissions(state) {
    if (!state.live_activity_api) {
        throw new Error("NoLive's Live Activity API is unavailable on this macOS version")
    }
    if (!state.live_activity_writable || !state.controlcenter_access) {
        throw new Error("NoLive needs scoped preference access. Run and approve spoon.grant(), then retry.")
    }
}

function daemonFlags() {
    if (spoon.apps != null) {
        throw new Error("NoLive monitors all Protection Override clients. Remove the old apps setting before starting.")
    }
    if (!Array.isArray(spoon.exclude) ||
        spoon.exclude.some(value => typeof value !== "string" || !value.trim() ||
            value.startsWith("-") || value.includes("\0"))) {
        throw new Error("exclude must contain bundle identifiers or absolute executable paths")
    }
    const flags = [...new Set(spoon.exclude)].flatMap(value => ["--exclude", value])
    if (spoon.verbose) flags.push("--verbose")
    return flags
}

async function start() {
    checkLegacyRecovery()
    const path = spoon.noLivePath
    const flags = daemonFlags()
    const owner = hs.userdefaults.get(OWNERSHIP)
    if (owner && (owner.path !== path || JSON.stringify(owner.flags) !== JSON.stringify(flags))) {
        throw new Error("Run show() before changing NoLive's path or daemon options")
    }

    const state = await readStatus(path)
    if (!owner && (state.launchagent_installed || state.launchagent_running)) {
        throw new Error("A separately managed NoLive LaunchAgent exists. Uninstall it before starting the Spoon.")
    }
    checkPermissions(state)
    if (owner && state.launchagent_installed && state.launchagent_running) return

    // Install can leave a LaunchAgent on disk even when bootstrap fails.
    if (!owner) {
        const keepHidden = state.clients.filter(client => client.hidden).map(client => client.id)
        hs.userdefaults.set(OWNERSHIP, { path, flags, keepHidden })
    }
    await run(path, "install", ...flags)
}

async function stop(restore) {
    const owner = hs.userdefaults.get(OWNERSHIP)
    if (!owner) {
        if (restore) checkLegacyRecovery()
        return
    }

    if (!restore) {
        await run(owner.path, "stop")
        return
    }

    await run(owner.path, "uninstall", ...owner.keepHidden)
    hs.userdefaults.clear(OWNERSHIP)
}

function report(error) {
    console.error("[HideProtectionIcon]", error.message)
}

const spoon = {
    noLivePath: __dirname + "/NoLive.app/Contents/MacOS/nolive",
    exclude: [],
    verbose: false,
    restoreOnStop: true,

    bindings: {
        toggle: { pressed: () => spoon.toggle().catch(report), message: "Toggle Protection Override icon" },
        hide: { pressed: () => spoon.hide().catch(report), message: "Hide Protection Override icon" },
        show: { pressed: () => spoon.show().catch(report), message: "Show Protection Override icon" }
    },
    defaultHotkeys: {
        toggle: [["cmd", "alt"], "p"],
        hide: [["cmd", "alt", "shift"], "p"],
        show: [["cmd", "alt", "shift"], "h"]
    },

    init() {},
    grant() {
        return enqueue(async () => {
            const path = hs.userdefaults.get(OWNERSHIP)?.path ?? spoon.noLivePath
            await run(path, "grant")
            checkPermissions(await readStatus(path))
        })
    },
    start() { return enqueue(start) },
    hide() { return enqueue(start) },
    stop() { return enqueue(() => stop(spoon.restoreOnStop)) },
    shutdown() { return this.stop() },
    show() { return enqueue(() => stop(true)) },
    toggle() {
        return enqueue(() => hs.userdefaults.get(OWNERSHIP) ? stop(true) : start())
    },
    status() {
        return enqueue(async () => {
            const owner = hs.userdefaults.get(OWNERSHIP)
            const legacyPending = legacyRecoveryPending()
            const state = await readStatus(owner?.path ?? spoon.noLivePath)
            return {
                applied: Boolean(owner && state.launchagent_running && state.allowlist_applied &&
                    state.clients.every(client => client.hidden)),
                restorePending: Boolean(owner || legacyPending),
                legacyRestorePending: legacyPending,
                hiddenClients: state.clients.filter(client => client.hidden).map(client => client.id),
                fallbackSymbolAllowed: state.controlcenter_access ? !state.allowlist_applied : null,
                noLive: state
            }
        })
    }
}

module.exports = spoon
