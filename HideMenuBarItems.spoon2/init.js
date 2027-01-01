// Keep the persisted key so an agent started before the rename can still be restored.
const OWNERSHIP = "HideProtectionIcon.noLiveAgent"

const PROTECTION_OVERRIDE = "com.apple.accessibility.AXVisualSupportAgent"
const ITEMS_ONLY = "--items-only"

let queue = Promise.resolve()

function enqueue(operation) {
    const next = queue.then(operation)
    queue = next.catch(() => {})
    return next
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

function checkPermissions(state, protectionOverride) {
    if (protectionOverride && !state.live_activity_api) {
        throw new Error("NoLive's Live Activity API is unavailable on this macOS version")
    }
    if (!state.controlcenter_access || (protectionOverride && !state.live_activity_writable)) {
        throw new Error("NoLive needs scoped preference access. Run and approve spoon.grant(), then retry.")
    }
}

function daemonFlags() {
    if (!Array.isArray(spoon.exclude) ||
        spoon.exclude.some(value => typeof value !== "string" || !value.trim() ||
            value.startsWith("-") || value.includes("\0"))) {
        throw new Error("exclude must contain bundle identifiers or absolute executable paths")
    }
    const flags = [...new Set(spoon.exclude)].flatMap(value => ["--exclude", value])
    if (!spoon.exclude.includes(PROTECTION_OVERRIDE)) flags.push(ITEMS_ONLY)
    if (spoon.verbose) flags.push("--verbose")
    return flags
}

async function start() {
    const path = spoon.noLivePath
    const flags = daemonFlags()
    const owner = hs.userdefaults.get(OWNERSHIP)
    if (owner && owner.path !== path) {
        throw new Error("Run show() before changing NoLive's path")
    }

    const state = await readStatus(path)
    if (!owner && (state.launchagent_installed || state.launchagent_running)) {
        throw new Error("A separately managed NoLive LaunchAgent exists. Uninstall it before starting the Spoon.")
    }
    const protectionOverride = !flags.includes(ITEMS_ONLY)
    const previouslyHidOverride = owner && !owner.flags.includes(ITEMS_ONLY)
    checkPermissions(state, protectionOverride)
    const changed = owner && JSON.stringify(owner.flags) !== JSON.stringify(flags)
    if (previouslyHidOverride && !protectionOverride) {
        await stop(true)
    } else if (changed) {
        const removed = owner.flags.filter((value, index, previous) =>
            previous[index - 1] === "--exclude" && !flags.includes(value))
        if (removed.length) await run(path, "restore-exclusions", ...removed)
    } else if (owner && state.launchagent_installed && state.launchagent_running) {
        return
    }

    // Install can leave a LaunchAgent on disk even when bootstrap fails.
    const keepHidden = protectionOverride
        ? (previouslyHidOverride ? owner.keepHidden : state.clients.filter(client => client.hidden).map(client => client.id))
        : []
    hs.userdefaults.set(OWNERSHIP, { path, flags, keepHidden })
    await run(path, "install", ...flags)
}

function recoveryPath(owner) {
    if (owner?.path.endsWith("/HideProtectionIcon.spoon2/NoLive.app/Contents/MacOS/nolive")) {
        return spoon.noLivePath
    }
    return owner?.path ?? spoon.noLivePath
}

async function stop(restore) {
    const owner = hs.userdefaults.get(OWNERSHIP)
    if (!owner) return

    if (!restore) {
        await run(recoveryPath(owner), "stop")
        return
    }

    const restoreArgs = owner.flags.includes(ITEMS_ONLY) ? [ITEMS_ONLY] : owner.keepHidden
    await run(recoveryPath(owner), "uninstall", ...restoreArgs)
    hs.userdefaults.clear(OWNERSHIP)
}

function report(error) {
    console.error("[HideMenuBarItems]", error.message)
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
            const path = recoveryPath(hs.userdefaults.get(OWNERSHIP))
            await run(path, "grant")
            checkPermissions(await readStatus(path), spoon.exclude.includes(PROTECTION_OVERRIDE))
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
            const state = await readStatus(recoveryPath(owner))
            return {
                applied: Boolean(owner && state.launchagent_running &&
                    (owner.flags.includes(ITEMS_ONLY) ||
                        (state.allowlist_applied && state.clients.every(client => client.hidden)))),
                restorePending: Boolean(owner),
                hiddenClients: state.clients.filter(client => client.hidden).map(client => client.id),
                fallbackSymbolAllowed: state.controlcenter_access ? !state.allowlist_applied : null,
                noLive: state
            }
        })
    }
}

module.exports = spoon
