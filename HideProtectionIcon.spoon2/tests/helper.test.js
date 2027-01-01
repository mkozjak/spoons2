"use strict"
// Real-helper tests: compile helper.c against the minimal CoreFoundation
// shim (tests/cf-shim.c) and run the binary against JS-generated fixtures.
// This exercises the C write path — save_entries re-read verification,
// write_atomic permission preservation, duplicate-pair handling — that
// the JS stub in init.test.js only re-implements.
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { execFileSync, execSync } = require("node:child_process")

const AGENT_ID = "com.apple.accessibility.AXVisualSupportAgent"

// init.js loads without an hs stub at module scope (hs is only used inside
// functions), so requiring it here is safe.
const spoon = require("../init.js")
const { writeBinaryPlist, parseBinaryPlist } = spoon._test

function findCompiler() {
    for (const cc of ["cc", "gcc", "clang"]) {
        try { execSync(`command -v ${cc}`, { stdio: "ignore" }); return cc } catch { /* next */ }
    }
    return null
}
const CC = findCompiler()

function buildHelper() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hpi-helper-"))
    const bin = path.join(dir, "hide-protection-icon")
    execFileSync(CC, [
        "-I", path.join(__dirname, "cf-stub"), "-Wall", "-Wextra", "-Werror",
        path.join(__dirname, "..", "helper.c"),
        path.join(__dirname, "cf-shim.c"), "-o", bin,
    ], { stdio: "pipe" })
    return bin
}

function fixture(entries) {
    return writeBinaryPlist({ trackedApplications: writeBinaryPlist(entries) })
}
function readEntries(file) {
    const root = parseBinaryPlist(fs.readFileSync(file))
    return parseBinaryPlist(root.trackedApplications)
}

const DUP_ENTRIES = [
    { bundle: { _0: "com.example.Other" } }, { isAllowed: true },
    { bundle: { _0: AGENT_ID } }, { isAllowed: true, tag: "first" },
    { bundle: { _0: AGENT_ID } }, { isAllowed: false, tag: "second" },
]
const SINGLE_ENTRIES = [
    { bundle: { _0: "com.example.Other" } }, { isAllowed: true },
    { bundle: { _0: AGENT_ID } }, { isAllowed: true },
]

test("helper set flips every duplicate pair and preserves other settings", { skip: !CC }, () => {
    const helper = buildHelper()
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hpi-")), "cc.plist")
    fs.writeFileSync(file, fixture(DUP_ENTRIES))
    execFileSync(helper, ["set", file, AGENT_ID, "false"])
    const entries = readEntries(file)
    assert.deepEqual(entries, [
        { bundle: { _0: "com.example.Other" } }, { isAllowed: true },
        { bundle: { _0: AGENT_ID } }, { isAllowed: false, tag: "first" },
        { bundle: { _0: AGENT_ID } }, { isAllowed: false, tag: "second" },
    ])
})

test("helper remove drops every duplicate pair", { skip: !CC }, () => {
    const helper = buildHelper()
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hpi-")), "cc.plist")
    fs.writeFileSync(file, fixture(DUP_ENTRIES))
    execFileSync(helper, ["remove", file, AGENT_ID])
    assert.deepEqual(readEntries(file), [
        { bundle: { _0: "com.example.Other" } }, { isAllowed: true },
    ])
})

test("helper restore replaces every duplicate pair 1:1", { skip: !CC }, () => {
    const helper = buildHelper()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hpi-"))
    const file = path.join(dir, "cc.plist")
    const pairsFile = path.join(dir, "pairs.plist")
    fs.writeFileSync(file, fixture(DUP_ENTRIES))
    execFileSync(helper, ["set", file, AGENT_ID, "false"])
    fs.writeFileSync(pairsFile, writeBinaryPlist([
        { bundle: { _0: AGENT_ID } }, { isAllowed: true, tag: "first" },
        { bundle: { _0: AGENT_ID } }, { isAllowed: false, tag: "second" },
    ]))
    execFileSync(helper, ["restore", file, AGENT_ID, pairsFile])
    assert.deepEqual(readEntries(file), DUP_ENTRIES)
})

test("helper set inserts a new pair at the front when absent", { skip: !CC }, () => {
    const helper = buildHelper()
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hpi-")), "cc.plist")
    fs.writeFileSync(file, fixture(SINGLE_ENTRIES))
    execFileSync(helper, ["set", file, "com.example.New", "false"])
    const entries = readEntries(file)
    assert.equal(entries.length, 6)
    assert.deepEqual(entries[0], { bundle: { _0: "com.example.New" } })
    assert.equal(entries[1].isAllowed, false)
    assert.deepEqual(entries[1].location, entries[0])
    assert.deepEqual(entries[2], { bundle: { _0: "com.example.Other" } })
})

test("helper set preserves file mode and rejects bad arguments", { skip: !CC }, () => {
    const helper = buildHelper()
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hpi-")), "cc.plist")
    fs.writeFileSync(file, fixture(SINGLE_ENTRIES))
    fs.chmodSync(file, 0o600)
    execFileSync(helper, ["set", file, AGENT_ID, "false"])
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(readEntries(file)[3].isAllowed, false)
    // "maybe" is not a valid true/false: exit 1 and the file is untouched.
    const before = fs.readFileSync(file)
    assert.throws(() => execFileSync(helper, ["set", file, AGENT_ID, "maybe"], { stdio: "pipe" }))
    assert.deepEqual(fs.readFileSync(file), before)
})

test("helper set fails closed on odd-length and non-dict settings", { skip: !CC }, () => {
    const helper = buildHelper()
    const odd = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hpi-")), "cc.plist")
    fs.writeFileSync(odd, fixture([
        { bundle: { _0: "com.example.Other" } }, { isAllowed: true },
        { bundle: { _0: "com.example.Dangling" } },
    ]))
    assert.throws(() => execFileSync(helper, ["set", odd, "com.example.Other", "false"], { stdio: "pipe" }))
    const bad = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hpi-")), "cc.plist")
    fs.writeFileSync(bad, fixture([
        { bundle: { _0: AGENT_ID } }, "not-a-dict",
        { bundle: { _0: "com.example.Other" } }, { isAllowed: true },
    ]))
    assert.throws(() => execFileSync(helper, ["set", bad, AGENT_ID, "false"], { stdio: "pipe" }))
})

test("helper hidden-add / hidden-remove exit 0", { skip: !CC }, () => {
    const helper = buildHelper()
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hpi-")), "cc.plist")
    fs.writeFileSync(file, fixture(SINGLE_ENTRIES))
    execFileSync(helper, ["hidden-add", "com.apple.universalaccess", "com.example.App"])
    execFileSync(helper, ["hidden-remove", "com.apple.universalaccess", "com.example.App"])
    assert.deepEqual(readEntries(file), SINGLE_ENTRIES)
})
