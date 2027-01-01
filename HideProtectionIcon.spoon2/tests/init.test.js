"use strict"
const test = require("node:test")
const assert = require("node:assert/strict")

const HOME = "/home/test"
const UA_PLIST = HOME + "/Library/Preferences/com.apple.universalaccess.plist"
const CC_PLIST = HOME + "/Library/Group Containers/group.com.apple.controlcenter/Library/Preferences/group.com.apple.controlcenter.plist"
const AGENT_ID = "com.apple.accessibility.AXVisualSupportAgent"
const HIDDEN_STORE_KEY = "com.apple.universalaccess:\u0000APIUsageLiveActivityHiddenClients"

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
                    if (["snapshot", "matches", "restore"].includes(mode)) {
                        const root = spoon._test.parseBinaryPlist(files.get(a))
                        const entries = spoon._test.parseBinaryPlist(root.trackedApplications)
                        const current = []
                        for (let i = 0; i < entries.length; i += 2) {
                            if (spoon._test.entryBundleID(entries[i]) === b) current.push(entries[i], entries[i + 1])
                        }
                        if (mode === "snapshot") {
                            return { exitCode: 0, stdout: Buffer.from(spoon._test.writeBinaryPlist(current)).toString("hex") }
                        }
                        const pairs = spoon._test.parseBinaryPlist(files.get(args[3]))
                        if (mode === "matches") {
                            return { exitCode: 0, stdout: String(JSON.stringify(current) === JSON.stringify(pairs)) }
                        }
                        const out = []
                        let pi = 0
                        for (let i = 0; i + 1 < entries.length; i += 2) {
                            if (spoon._test.entryBundleID(entries[i]) === b) {
                                if (pi < pairs.length) out.push(pairs[pi++], pairs[pi++])
                            } else out.push(entries[i], entries[i + 1])
                        }
                        out.push(...pairs.slice(pi))
                        root.trackedApplications = spoon._test.writeBinaryPlist(out)
                        files.set(a, spoon._test.writeBinaryPlist(root))
                        return { exitCode: 0, stdout: "", stderr: "" }
                    }
                    if (mode.startsWith("hidden-")) {
                        const current = defaultsStore.get(HIDDEN_STORE_KEY)
                        if (mode === "hidden-read") return { exitCode: 0, stdout: JSON.stringify(current ?? null) }
                        if (mode === "hidden-clear-empty") {
                            if (current?.length === 0) defaultsStore.delete(HIDDEN_STORE_KEY)
                            return { exitCode: 0, stdout: "" }
                        }
                        const arr = current ?? []
                        const next = mode === "hidden-add" ? [...new Set([...arr, b])] : arr.filter(x => x !== b)
                        defaultsStore.set(HIDDEN_STORE_KEY, next)
                        return { exitCode: 0, stdout: "", stderr: "" }
                    }
                    if (mode === "visible-read" || mode === "visible-set") {
                        const key = a + ":\u0000" + b
                        if (mode === "visible-read") return { exitCode: 0, stdout: defaultsStore.get(key) ?? "missing" }
                        if (args[3] === "missing") defaultsStore.delete(key)
                        else defaultsStore.set(key, args[3])
                        return { exitCode: 0, stdout: "" }
                    }
                }
                if (path === "/usr/bin/mktemp") return { exitCode: 0, stdout: "/tmp/HideProtectionIcon.test\n" }
                if (path === "/bin/rm") { files.delete(args[0]); return { exitCode: 0, stdout: "", stderr: "" } }
                throw new Error("Unexpected task: " + path + " " + args[0])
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
    defaultsStore.set(HIDDEN_STORE_KEY, [])
    defaultsStore.set(AGENT_ID + ":\u0000NSStatusItem VisibleCC Item-0", "true")
    return { hs, files, defaultsStore, userdefaults, powerHandlers, appHandlers, helperCalls }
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
    return env.defaultsStore.get(HIDDEN_STORE_KEY) || []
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

test("failed tracked restore keeps its backup and restores the other preferences", async () => {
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
    await assert.rejects(env._spoon.show(), /Restore incomplete:.*restore.*boom/)
    assert.equal(env.userdefaults.get("HideProtectionIcon.applied"), true)
    assert.notEqual(env.userdefaults.get("HideProtectionIcon.trackedItem"), undefined)
    assert.equal(env.userdefaults.get("HideProtectionIcon.visible"), undefined)
    assert.deepEqual(hidden(env), [])
    assert.equal((await env._spoon.status()).restorePending, true)
    env.hs.task.runAsync = orig
    await env._spoon.show()
    assert.equal(env.userdefaults.get("HideProtectionIcon.applied"), undefined)
    assert.equal(env.userdefaults.get("HideProtectionIcon.trackedItem"), undefined)
    assert.equal((await env._spoon.status()).restorePending, false)
})

test("null user-defaults reads are treated as absent backups", async () => {
    const env = makeHs()
    env.hs.userdefaults.get = key => env.userdefaults.get(key) ?? null
    const spoon = require("../init.js")

    assert.equal((await spoon.status()).restorePending, false)
    await spoon.show()
    await spoon.hide()
    assert.equal((await spoon.status()).applied, true)
    assert.equal((await spoon.status()).restorePending, true)
    assert.ok(env.userdefaults.has("HideProtectionIcon.trackedItem"))
    await spoon.show()
    assert.equal((await spoon.status()).restorePending, false)
    assert.deepEqual(hidden(env), [])
})

test("manual hide records a client before the helper can commit and fail", async () => {
    const env = makeHs()
    const spoon = require("../init.js")
    const backup = "HideProtectionIcon.hiddenActivities"
    const preexisting = "com.example.AlreadyHidden"
    hidden(env).push(preexisting)
    const original = env.hs.task.runAsync
    env.hs.task.runAsync = async (path, args) => {
        if (args[0] !== "hidden-add") return original(path, args)
        assert.deepEqual(env.userdefaults.get(backup), { ids: ["com.example.App"], initiallyMissing: false })
        await original(path, args)
        return { exitCode: 1, stderr: "interrupted after write" }
    }

    await spoon.hide()
    assert.deepEqual(hidden(env), [preexisting, "com.example.App"])
    assert.equal((await spoon.status()).applied, false)
    assert.equal((await spoon.status()).restorePending, true)
    await spoon.show()
    assert.deepEqual(hidden(env), [preexisting])
    assert.equal((await spoon.status()).restorePending, false)
})

test("show keeps the backup when a successful helper exit does not persist the removal", async () => {
    const env = makeHs()
    const spoon = require("../init.js")
    await spoon.hide()
    const original = env.hs.task.runAsync
    env.hs.task.runAsync = async (path, args) => {
        if (args[0] === "hidden-remove") return { exitCode: 0, stdout: "" }
        return original(path, args)
    }
    await assert.rejects(spoon.show(), /Live Activity restore could not be verified/)
    assert.equal((await spoon.status()).restorePending, true)
    env.hs.task.runAsync = original
    await spoon.show()
    assert.deepEqual(hidden(env), [])
    assert.equal((await spoon.status()).restorePending, false)
})

test("show removes a previously absent preference only when it is empty", async () => {
    const env = makeHs()
    const spoon = require("../init.js")
    env.defaultsStore.delete(HIDDEN_STORE_KEY)
    await spoon.hide()
    await spoon.show()
    assert.equal(env.defaultsStore.has(HIDDEN_STORE_KEY), false)

    await spoon.hide()
    hidden(env).push("com.example.AddedLater")
    await spoon.show()
    assert.deepEqual(hidden(env), ["com.example.AddedLater"])
})

test("show verifies a legacy Control Center backup", async () => {
    const env = makeHs()
    const spoon = require("../init.js")
    await spoon.hide()
    env.userdefaults.set("HideProtectionIcon.trackedItem", {
        existed: true,
        pairs: [[{ bundle: { _0: AGENT_ID } }, { isAllowed: true, tag: "legacy" }]]
    })
    await spoon.show()
    const entries = spoon._test.parseBinaryPlist(
        spoon._test.parseBinaryPlist(env.files.get(CC_PLIST)).trackedApplications)
    assert.deepEqual(entries[3], { isAllowed: true, tag: "legacy" })
})

test("queued show stops monitoring and drains pending apply work", async () => {
    const env = makeHs()
    const spoon = require("../init.js")
    await Promise.all([spoon.start(), spoon.show()])
    env.appHandlers.get("didLaunch")({ bundleID: "com.example.Other" })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(hidden(env), [])
    assert.equal((await spoon.status()).restorePending, false)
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

test("codec reads the standard binary-plist boolean markers", () => {
    const { parseBinaryPlist } = require("../init.js")._test
    // [false, true] serialized by Python's plistlib.
    const bytes = Buffer.from("YnBsaXN0MDCiAQIICQgLDAAAAAAAAAEBAAAAAAAAAAMAAAAAAAAAAAAAAAAAAAAN", "base64")
    assert.deepEqual(parseBinaryPlist(bytes), [false, true])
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
