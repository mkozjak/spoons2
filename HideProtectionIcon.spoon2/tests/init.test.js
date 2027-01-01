"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")

const HOME = "/home/test"
const UA_PLIST = HOME + "/Library/Preferences/com.apple.universalaccess.plist"
const CC_PLIST = HOME + "/Library/Group Containers/group.com.apple.controlcenter/Library/Preferences/group.com.apple.controlcenter.plist"
const AGENT_ID = "com.apple.accessibility.AXVisualSupportAgent"

function makeHs() {
    const files = new Map()
    const defaultsStore = new Map()
    const userdefaults = new Map()
    const powerHandlers = new Map()
    const appHandlers = new Map()
    const helperCalls = []
    let spoon
    const hs = {
        fs: {
            homeDirectory: () => HOME,
            withFile(path, mode, cb) {
                if (typeof mode === "string") {
                    const handle = {
                        writeBytes(bytes) { files.set(path, bytes) },
                        flush() {}
                    }
                    cb(handle)
                    return
                }
                const bytes = files.get(path)
                const handle = {
                    size: bytes ? bytes.length : 0,
                    readBytes(n) { return bytes ? bytes.subarray(0, n) : new Uint8Array(0) }
                }
                return mode(handle)
            }
        },
        task: {
            async runAsync(path, args) {
                if (path.endsWith("/hide-protection-icon")) {
                    helperCalls.push([...args])
                    const [mode, a, b] = args
                    if (mode === "set") {
                        const root = spoon._test.parseBinaryPlist(files.get(a))
                        const entries = spoon._test.parseBinaryPlist(root.trackedApplications)
                        root.trackedApplications = spoon._test.writeBinaryPlist(
                            spoon._test.trackedWithAllowed(entries, b, args[3] === "true"))
                        // a is the plist path here; the allowed flag is args[2]
                        files.set(a, spoon._test.writeBinaryPlist(root))
                        return { exitCode: 0, stdout: "", stderr: "" }
                    }
                    if (mode === "restore") {
                        const pairs = spoon._test.parseBinaryPlist(files.get(args[3]))
                        const root = spoon._test.parseBinaryPlist(files.get(a))
                        let entries = spoon._test.parseBinaryPlist(root.trackedApplications)
                        const out = []
                        let pi = 0
                        let found = false
                        for (let i = 0; i + 1 < entries.length; i += 2) {
                            if (spoon._test.entryBundleID(entries[i]) === b) {
                                if (!found) { found = true; for (; pi + 1 < pairs.length; pi += 2) out.push(pairs[pi], pairs[pi + 1]) }
                            } else out.push(entries[i], entries[i + 1])
                        }
                        if (!found) for (let i = pairs.length - 2; i >= 0; i -= 2) out.unshift(pairs[i], pairs[i + 1])
                        root.trackedApplications = spoon._test.writeBinaryPlist(out)
                        files.set(a, spoon._test.writeBinaryPlist(root))
                        return { exitCode: 0, stdout: "", stderr: "" }
                    }
                    if (mode === "remove") {
                        const root = spoon._test.parseBinaryPlist(files.get(a))
                        const entries = spoon._test.parseBinaryPlist(root.trackedApplications)
                        const out = []
                        for (let i = 0; i + 1 < entries.length; i += 2)
                            if (spoon._test.entryBundleID(entries[i]) !== b) out.push(entries[i], entries[i + 1])
                        root.trackedApplications = spoon._test.writeBinaryPlist(out)
                        files.set(a, spoon._test.writeBinaryPlist(root))
                        return { exitCode: 0, stdout: "", stderr: "" }
                    }
                    if (mode === "hidden-add" || mode === "hidden-remove") {
                        const arr = defaultsStore.get(a + ":\u0000APIUsageLiveActivityHiddenClients") || []
                        const next = mode === "hidden-add" ? [...new Set([...arr, b])] : arr.filter(x => x !== b)
                        defaultsStore.set(a + ":\u0000APIUsageLiveActivityHiddenClients", next)
                        return { exitCode: 0, stdout: "", stderr: "" }
                    }
                    return { exitCode: 0, stdout: "", stderr: "" }
                }
                if (path === "/usr/bin/defaults") {
                    const [op, domain, key, kind, ...rest] = args
                    const storeKey = domain + ":\u0000" + key
                    if (op === "read") {
                        const v = defaultsStore.get(storeKey)
                        if (v === undefined) return { exitCode: 1, stdout: "", stderr: "not found" }
                        return { exitCode: 0, stdout: Array.isArray(v) ? "( " + v.map(x => `"${x}"`).join(", ") + " )" : v, stderr: "" }
                    }
                    if (op === "write") {
                        if (kind === "-array") defaultsStore.set(storeKey, rest)
                        else defaultsStore.set(storeKey, rest[0])
                        return { exitCode: 0, stdout: "", stderr: "" }
                    }
                    if (op === "delete") { defaultsStore.delete(storeKey); return { exitCode: 0, stdout: "", stderr: "" } }
                    return { exitCode: 0, stdout: "", stderr: "" }
                }
                if (path === "/bin/rm") { files.delete(args[0]); return { exitCode: 0, stdout: "", stderr: "" } }
                return { exitCode: 0, stdout: "", stderr: "" }
            }
        },
        userdefaults: {
            get: k => userdefaults.get(k),
            set: (k, v) => userdefaults.set(k, v),
            clear: k => userdefaults.delete(k)
        },
        timer: {
            doAfter: (sec, cb) => setTimeout(cb, 0),
            doEvery: () => ({ stop() {} })
        },
        power: { on: (evt, fn) => powerHandlers.set(evt, fn), off: () => {} },
        application: { on: (evt, fn) => appHandlers.set(evt, fn), off: () => {} },
        appinfo: { bundleIdentifier: "org.hammerspoon.Hammerspoon2" }
    }
    globalThis.hs = hs
    delete require.cache[require.resolve("../init.js")]
    spoon = require("../init.js")
    // Initial plists.
    const uaRoot = { DisplayInUseState: spoon._test.writeBinaryPlist({
        clients: [{ client: { identityKey: "bundle:com.example.App" } }],
        usage: []
    }) }
    files.set(UA_PLIST, spoon._test.writeBinaryPlist(uaRoot))
    const ccRoot = { trackedApplications: spoon._test.writeBinaryPlist([
        { bundle: { _0: "com.example.Other" } }, { isAllowed: true },
        { bundle: { _0: AGENT_ID } }, { isAllowed: true }
    ]) }
    files.set(CC_PLIST, spoon._test.writeBinaryPlist(ccRoot))
    defaultsStore.set("com.apple.universalaccess:\u0000APIUsageLiveActivityHiddenClients", [])
    defaultsStore.set(AGENT_ID + ":\u0000NSStatusItem VisibleCC Item-0", "true")
    return { hs, files, defaultsStore, userdefaults, powerHandlers, appHandlers, helperCalls }
}

function entriesOf(env) {
    return env.spoon ? env.spoon : null
}
function readEntries(env) {
    return env._spoon._test.parseBinaryPlist(
        env._spoon._test.parseBinaryPlist(env.files.get(CC_PLIST)).trackedApplications)
}
function isAllowed(env, id) {
    const entries = readEntries(env)
    for (let i = 0; i + 1 < entries.length; i += 2)
        if (entries[i].bundle?._0 === id) return entries[i + 1].isAllowed
    return null
}
function hidden(env) {
    return env.defaultsStore.get("com.apple.universalaccess:\u0000APIUsageLiveActivityHiddenClients") || []
}

test("start hides the fallback symbol and hidden clients via the helper", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    await env._spoon.start()
    assert.equal(isAllowed(env, AGENT_ID), false)
    assert.ok(hidden(env).includes("com.example.App"))
    assert.ok(hidden(env).includes("org.hammerspoon.Hammerspoon2"))
    assert.equal(env.userdefaults.get("HideProtectionIcon.applied"), true)
})

test("show restores the backup pairs and clears backups", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    await env._spoon.start()
    await env._spoon.show()
    assert.equal(isAllowed(env, AGENT_ID), true)
    assert.deepEqual(hidden(env), [])
    assert.equal(env.userdefaults.get("HideProtectionIcon.trackedItem"), undefined)
    assert.equal(env.userdefaults.get("HideProtectionIcon.hiddenActivities"), undefined)
})

test("VisibleCC already false does not skip trackedApplications", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    env.defaultsStore.set(AGENT_ID + ":\u0000NSStatusItem VisibleCC Item-0", "false")
    await env._spoon.start()
    assert.equal(isAllowed(env, AGENT_ID), false)
})

test("wake nudge goes through the queue (set true, then false)", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    await env._spoon.start()
    env.helperCalls.length = 0
    env.powerHandlers.get("screensDidWake")()
    await new Promise(r => setTimeout(r, 20))
    const sets = env.helperCalls.filter(c => c[0] === "set").map(c => c[3])
    assert.deepEqual(sets, ["true", "false"])
})

test("shutdown returns a promise and restores on await", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    await env._spoon.start()
    const p = env._spoon.shutdown()
    assert.ok(p instanceof Promise)
    await p
    assert.equal(isAllowed(env, AGENT_ID), true)
})

test("thorough check fails closed on a corrupt DisplayInUseState", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    await env._spoon.start()
    env.files.set(UA_PLIST, new Uint8Array([0, 1, 2]))
    env.helperCalls.length = 0
    env.appHandlers.get("didLaunch")({ bundleID: "com.example.NewApp" })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(env.helperCalls.filter(c => c[0] === "hidden-add").length, 0)
})

test("shutdown when not started returns a resolved promise", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    const p = env._spoon.shutdown()
    assert.ok(p instanceof Promise)
    await p // must not throw
    assert.equal(env.userdefaults.get("HideProtectionIcon.applied"), undefined)
})

test("checkPending resets after a check skipped while stopped", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    await env._spoon.start()
    await env._spoon.stop() // started=false, restore runs
    // A check enqueued while stopped hits the !started guard. With the
    // wedge bug, checkPending would stay true forever.
    env.appHandlers.get("didLaunch")({ bundleID: "com.example.NewApp" })
    await new Promise(r => setTimeout(r, 20))
    await env._spoon.start() // re-apply (hides App again)
    // A new client appears only after start's apply, so only a launch
    // check can hide it.
    const uaRoot = { DisplayInUseState: env._spoon._test.writeBinaryPlist({
        clients: [
            { client: { identityKey: "bundle:com.example.App" } },
            { client: { identityKey: "bundle:com.example.NewApp" } },
        ],
        usage: []
    }) }
    env.files.set(UA_PLIST, env._spoon._test.writeBinaryPlist(uaRoot))
    env.appHandlers.get("didLaunch")({ bundleID: "com.example.NewApp" })
    await new Promise(r => setTimeout(r, 20))
    assert.ok(hidden(env).includes("com.example.NewApp"))
})

test("failed restore keeps BACKUP_APPLIED so it can be retried", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    await env._spoon.start()
    assert.equal(env.userdefaults.get("HideProtectionIcon.applied"), true)
    // Fail the first "restore" helper call (the pairs-file write).
    const orig = env.hs.task.runAsync
    env.hs.task.runAsync = async (p, args) => {
        if (p.endsWith("/hide-protection-icon") && args[0] === "restore") {
            return { exitCode: 1, stdout: "", stderr: "boom" }
        }
        return orig(p, args)
    }
    await env._spoon.show()
    assert.equal(env.userdefaults.get("HideProtectionIcon.applied"), true)
    assert.notEqual(env.userdefaults.get("HideProtectionIcon.trackedItem"), undefined)
    env.hs.task.runAsync = orig
    await env._spoon.show()
    assert.equal(env.userdefaults.get("HideProtectionIcon.applied"), undefined)
    assert.equal(env.userdefaults.get("HideProtectionIcon.trackedItem"), undefined)
})

test("trackedWithAllowed updates every duplicate pair", () => {
    const entries = [
        { bundle: { _0: "com.example.Other" } }, { isAllowed: true },
        { bundle: { _0: AGENT_ID } }, { isAllowed: true, tag: "first" },
        { bundle: { _0: AGENT_ID } }, { isAllowed: false, tag: "second" },
    ]
    const out = require("../init.js")._test.trackedWithAllowed(entries, AGENT_ID, false)
    assert.equal(out[1].isAllowed, true)
    assert.equal(out[3].isAllowed, false)
    assert.equal(out[5].isAllowed, false)
    assert.equal(out[3].tag, "first")
    assert.equal(out[5].tag, "second")
})

test("codec round-trips dict/array/string/bool/int/real/data", () => {
    const { writeBinaryPlist, parseBinaryPlist } = require("../init.js")._test
    const value = {
        name: "HideProtectionIcon",
        flag: true,
        count: 42,
        ratio: 1.5,
        blob: new Uint8Array([1, 2, 3]),
        list: ["a", "b", 7],
        nested: { inner: "value" },
    }
    const parsed = parseBinaryPlist(writeBinaryPlist(value))
    assert.equal(parsed.name, value.name)
    assert.equal(parsed.flag, true)
    assert.equal(parsed.count, 42)
    assert.equal(parsed.ratio, 1.5)
    assert.deepEqual([...parsed.blob], [1, 2, 3])
    assert.deepEqual(parsed.list, value.list)
    assert.deepEqual(parsed.nested, value.nested)
})

test("codec parse throws on an unsupported marker", () => {
    const { parseBinaryPlist } = require("../init.js")._test
    assert.throws(() => parseBinaryPlist(new Uint8Array([0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])))
})

test("strict tracked read throws on a corrupt plist", async () => {
    const env = makeHs()
    env._spoon = require("../init.js")
    env.files.set(CC_PLIST, new Uint8Array([0, 1, 2]))
    await assert.rejects(env._spoon._test.readTrackedEntriesStrict())
})
