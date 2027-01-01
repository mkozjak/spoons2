const assert = require("node:assert/strict")
const test = require("node:test")

const key = "HideProtectionIcon.noLiveAgent"

function fixture() {
    const defaults = new Map()
    const commands = []
    const errors = new Map()
    const state = {
        live_activity_api: true,
        live_activity_writable: true,
        controlcenter_access: true,
        launchagent_installed: false,
        launchagent_running: false,
        allowlist_applied: false,
        clients: []
    }
    global.hs = {
        userdefaults: {
            get: name => defaults.get(name),
            set: (name, value) => defaults.set(name, value),
            clear: name => defaults.delete(name)
        },
        task: {
            async runAsync(path, args) {
                commands.push([path, ...args])
                const error = errors.get(args[0])
                if (error) return { exitCode: 1, stderr: error }
                if (args[0] === "install") {
                    state.launchagent_installed = true
                    state.launchagent_running = true
                }
                if (args[0] === "stop" || args[0] === "uninstall") state.launchagent_running = false
                if (args[0] === "uninstall") state.launchagent_installed = false
                return { exitCode: 0, stdout: JSON.stringify(state) }
            }
        }
    }
    delete require.cache[require.resolve("../init.js")]
    const spoon = require("../init.js")
    spoon.noLivePath = "/NoLive.app/Contents/MacOS/nolive"
    return { spoon, defaults, commands, errors, state }
}

test("forwards configured flags and reuses an active agent", async () => {
    const { spoon, commands } = fixture()
    spoon.exclude = ["com.example.menu", "/path with spaces/agent", "com.example.menu"]
    spoon.verbose = true
    await Promise.all([spoon.start(), spoon.hide()])
    assert.deepEqual(commands.map(command => command.slice(1)), [
        ["status", "--json"],
        ["install", "--exclude", "com.example.menu", "--exclude", "/path with spaces/agent", "--items-only", "--verbose"],
        ["status", "--json"]
    ])
})

test("leaves independently managed NoLive alone", async () => {
    const { spoon, state, commands } = fixture()
    state.launchagent_installed = true
    await assert.rejects(spoon.start(), /separately managed/)
    await spoon.show()
    assert.equal(commands.some(command => command.includes("uninstall")), false)
})

test("a missing grant cannot start or claim the agent", async () => {
    const { spoon, defaults, state } = fixture()
    spoon.exclude = ["com.apple.accessibility.AXVisualSupportAgent"]
    state.live_activity_writable = false
    await assert.rejects(spoon.hide(), /spoon.grant/)
    assert.equal(defaults.has(key), false)
    await assert.rejects(spoon.grant(), /scoped preference access/)
})

test("failed uninstall preserves ownership and retries with the original executable", async () => {
    const { spoon, defaults, errors, commands } = fixture()
    await spoon.hide()
    const originalPath = spoon.noLivePath
    spoon.noLivePath = "/new/path"
    await assert.rejects(spoon.start(), /before changing/)
    errors.set("uninstall", "could not verify the restore")
    await assert.rejects(spoon.show(), /could not verify/)
    assert.equal(defaults.has(key), true)
    errors.delete("uninstall")
    await spoon.show()
    assert.deepEqual(commands.at(-1), [originalPath, "uninstall", "--items-only"])
    assert.equal(defaults.has(key), false)
})

test("pause preserves restore information and show can restore after pause", async () => {
    const { spoon, defaults, commands, state } = fixture()
    spoon.restoreOnStop = false
    await spoon.start()
    await spoon.shutdown()
    assert.equal(state.launchagent_running, false)
    assert.equal(defaults.has(key), true)
    await spoon.start()
    assert.equal(state.launchagent_running, true)
    await spoon.show()
    assert.deepEqual(commands.at(-1).slice(1), ["uninstall", "--items-only"])
    assert.equal(defaults.has(key), false)
})

test("failed install can be cleaned up and status exposes backend state", async () => {
    const { spoon, defaults, errors, state } = fixture()
    errors.set("install", "bootstrap failed")
    await assert.rejects(spoon.start(), /bootstrap failed/)
    assert.equal(defaults.has(key), true)
    state.clients = [{ id: "com.example.client", hidden: true }]
    const status = await spoon.status()
    assert.equal(status.restorePending, true)
    assert.equal(status.applied, false)
    assert.deepEqual(status.hiddenClients, ["com.example.client"])
    await spoon.show()
    assert.equal(defaults.has(key), false)
})

test("pause and restart do not change which previously hidden clients are preserved", async () => {
    const { spoon, state, commands } = fixture()
    spoon.exclude = ["com.apple.accessibility.AXVisualSupportAgent"]
    state.clients = [{ id: "com.example.preexisting", hidden: true }]
    await spoon.start()
    spoon.restoreOnStop = false
    await spoon.stop()
    state.clients.push({ id: "com.example.hidden-by-agent", hidden: true })
    await spoon.start()
    await spoon.show()
    assert.deepEqual(commands.at(-1).slice(1), ["uninstall", "com.example.preexisting"])
})

test("restores an agent from before the Spoon folder rename", async () => {
    const { spoon, defaults, commands } = fixture()
    defaults.set(key, {
        path: "/spoons/HideProtectionIcon.spoon2/NoLive.app/Contents/MacOS/nolive",
        flags: ["--exclude", "com.docker.docker"],
        keepHidden: ["com.example.preexisting"]
    })
    await spoon.show()
    assert.deepEqual(commands.at(-1), [spoon.noLivePath, "uninstall", "com.example.preexisting"])
    assert.equal(defaults.has(key), false)
})

test("removing an exclusion restores the previous configuration before reinstalling", async () => {
    const { spoon, commands, errors, defaults } = fixture()
    spoon.exclude = ["com.docker.docker"]
    await spoon.start()

    spoon.exclude = []
    errors.set("restore-exclusions", "restore failed")
    await assert.rejects(spoon.start(), /restore failed/)
    assert.deepEqual(defaults.get(key).flags, ["--exclude", "com.docker.docker", "--items-only"])

    errors.delete("restore-exclusions")
    await spoon.start()
    assert.deepEqual(commands.slice(-3).map(command => command.slice(1)), [
        ["status", "--json"],
        ["restore-exclusions", "com.docker.docker"],
        ["install", "--items-only"]
    ])
    assert.deepEqual(defaults.get(key).flags, ["--items-only"])
})

test("removing the Protection Override entry restores Live Activities before switching modes", async () => {
    const { spoon, state, commands } = fixture()
    state.clients = [{ id: "com.example.preexisting", hidden: true }]
    spoon.exclude = ["com.apple.accessibility.AXVisualSupportAgent", "com.docker.docker"]
    await spoon.start()
    spoon.exclude = ["com.docker.docker"]
    await spoon.start()
    assert.deepEqual(commands.slice(-2).map(command => command.slice(1)), [
        ["uninstall", "com.example.preexisting"],
        ["install", "--exclude", "com.docker.docker", "--items-only"]
    ])
})
