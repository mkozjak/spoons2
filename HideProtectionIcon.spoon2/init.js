// HideProtectionIcon — hide the macOS 27.3+ System & App Protection Override
// menu bar icon, as a Hammerspoon 2 Spoon.
//
// Combines the two preference-based techniques from the upstream projects
// (stephenrobles/Protectionless and stuible/disbar):
//   1. APIUsageLiveActivityHiddenClients in com.apple.universalaccess —
//      hide the Live Activity pill (and the Dynamic Island form) for every
//      app using the override.
//   2. AXVisualSupportAgent's entry in Control Center's trackedApplications
//      (isAllowed=false) and its own NSStatusItem VisibleCC Item-0 flag —
//      hide the plain fallback symbol shown when the pill is gone.
//
// Hammerspoon 2 JS has no CFPreferences / private-API bindings, so all
// writes go through the native helper (helper.c, built with `make build`):
// hidden clients via CFPreferences and the Control Center allowlist via
// CFPropertyList + temp file + rename, so JS never hand-encodes a binary
// plist for a persistent write (restore() still encodes the transient
// pairs file fed to the helper). The JS bplist codec below is read-only
// for persistent stores (parsing DisplayInUseState /
// trackedApplications); the VisibleCC flag and the read-backs still use
// /usr/bin/defaults, so a write is verified by a separate process. No
// file is ever replaced directly for the universalaccess /
// AXVisualSupportAgent domains. Write paths use strict reads (fail
// closed); lenient reads are only for status(). Backups are cleared
// only after the corresponding write succeeds, and BACKUP_APPLIED only
// after a fully successful restore().
//
// The fallback symbol only drops when MenuBarAgent sees it go from allowed
// to not allowed, so it is nudged (allowed -> not allowed, 1.5s apart) on
// wake, agent restart and app launch, and re-checked on a 15s fast poll
// plus a 60s thorough pass (strict DisplayInUseState rescan).

const ACTIVITY_DOMAIN = "com.apple.universalaccess"
const HIDDEN_KEY = "APIUsageLiveActivityHiddenClients"
const AGENT_ID = "com.apple.accessibility.AXVisualSupportAgent"
const VISIBLE_KEY = "NSStatusItem VisibleCC Item-0"
const ITEMS_KEY = "trackedApplications"
const CONTAINER_NAME = "group.com.apple.controlcenter"
const CONTROL_CENTER_DOMAIN_PATH = "group.com.apple.controlcenter"

// Backups live in Hammerspoon's own user-defaults suite, never in the
// stores being edited, so a restore puts back exactly what was there.
const BACKUP_VISIBLE = "HideProtectionIcon.visible"
const BACKUP_ITEM = "HideProtectionIcon.trackedItem" // {existed, pairs}
const BACKUP_ACTIVITIES = "HideProtectionIcon.hiddenActivities" // string[]
const BACKUP_APPLIED = "HideProtectionIcon.applied"

let started = false
let applying = false
let restoring = false
let nudging = false
let checkTimer = null
let thoroughTimer = null
let checkPending = false
let queue = Promise.resolve()
let powerHandlers = null
let appHandlers = null

function homeDirectory() {
    try { return hs.fs.homeDirectory() } catch (e) { return process.env.HOME }
}
function universalaccessPlist() {
    return homeDirectory() + "/Library/Preferences/com.apple.universalaccess.plist"
}
function controlCenterPlist() {
    return homeDirectory() + "/Library/Group Containers/" + CONTAINER_NAME +
        "/Library/Preferences/" + CONTAINER_NAME + ".plist"
}
function log(...args) { console.log("[HideProtectionIcon]", ...args) }
function warn(...args) { console.error("[HideProtectionIcon]", ...args) }

function delay(seconds) {
    return new Promise(resolve => hs.timer.doAfter(seconds, resolve))
}

// --- Binary plist parser/encoder (bplist00) -----------------------------
// Handles dict, array, string, bool, int, real, date, data and uid.
// Enough for DisplayInUseState / trackedApplications and the top-level
// preferences plists read here; unknown types throw rather than guess.

function parseBinaryPlist(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const trailer = bytes.length - 32
    const offsetIntSize = bytes[trailer + 6]
    const objectRefSize = bytes[trailer + 7]
    const numObjects = Number(view.getBigUint64(trailer + 8, false))
    const offsetTableOffset = Number(view.getBigUint64(trailer + 24, false))
    const offsetTable = []
    for (let i = 0; i < numObjects; i++) {
        const at = offsetTableOffset + i * offsetIntSize
        offsetTable.push(offsetIntSize === 1 ? view.getUint8(at)
            : offsetIntSize === 2 ? view.getUint16(at, false)
            : offsetIntSize === 4 ? view.getUint32(at, false)
            : Number(view.getBigUint64(at, false)))
    }
    const topOffset = offsetTable[0]
    let cursor = 0
    function readLength(marker) {
        const low = marker & 0x0f
        if (low < 15) return low
        // cursor points at the length-prefix byte: 0x10=1, 0x11=2, 0x12=4, 0x13=8 length bytes follow
        const prefix = view.getUint8(cursor)
        const n = prefix === 0x10 ? 1 : prefix === 0x11 ? 2 : prefix === 0x12 ? 4 : prefix === 0x13 ? 8 : 0
        let len = 0
        for (let i = 0; i < n; i++) len = len * 256 + view.getUint8(cursor + 1 + i)
        cursor += 1 + n
        return len
    }
    function readObject(offset) {
        cursor = offset
        const marker = view.getUint8(cursor++)
        const type = marker >> 4
        if (type === 0x0) return marker === 0x0a // false / true
        if (type === 0x1) { // int: low nibble + 1 bytes, signed big-endian
            const n = (marker & 0x0f) + 1
            let v = 0
            for (let i = 0; i < n; i++) v = v * 256 + view.getUint8(cursor++)
            if (view.getUint8(cursor - n) >= 0x80) v -= 256 ** n
            return v
        }
        if (type === 0x2) { // real: 0x23 followed by an 8-byte double
            const v = view.getFloat64(cursor, false)
            cursor += 8
            return v
        }
        if (type === 0x3) { // date: 0x33 followed by an 8-byte double
            // (seconds since 2000-01-01); returns the numeric value.
            const v = view.getFloat64(cursor, false)
            cursor += 8
            return v
        }
        if (type === 0x4) { // data
            const len = readLength(marker)
            const out = new Uint8Array(len)
            out.set(bytes.subarray(cursor, cursor + len))
            cursor += len
            return out
        }
        if (type === 0x5) { // ASCII string
            const len = readLength(marker)
            let s = ""
            for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint8(cursor++))
            return s
        }
        if (type === 0x6) { // UTF-16LE string
            const len = readLength(marker)
            let s = ""
            for (let i = 0; i < len; i++) { s += String.fromCharCode(view.getUint16(cursor, true)); cursor += 2 }
            return s
        }
        if (type === 0x8) { // UID
            const n = (marker & 0x0f) + 1; let v = 0
            for (let i = 0; i < n; i++) v = v * 256 + view.getUint8(cursor++)
            return v
        }
        if (type === 0xa) { // array
            const count = readLength(marker)
            const refs = []
            for (let i = 0; i < count; i++) {
                refs.push(objectRefSize === 1 ? view.getUint8(cursor)
                    : objectRefSize === 2 ? view.getUint16(cursor, false)
                    : objectRefSize === 4 ? view.getUint32(cursor, false)
                    : Number(view.getBigUint64(cursor, false)))
                cursor += objectRefSize
            }
            return refs.map(ref => readObject(offsetTable[ref]))
        }
        if (type === 0xd) { // dict: all key refs come first, then all value refs
            const count = readLength(marker)
            const refs = []
            for (let i = 0; i < count * 2; i++) {
                refs.push(objectRefSize === 1 ? view.getUint8(cursor)
                    : objectRefSize === 2 ? view.getUint16(cursor, false)
                    : objectRefSize === 4 ? view.getUint32(cursor, false)
                    : Number(view.getBigUint64(cursor, false)))
                cursor += objectRefSize
            }
            const out = {}
            for (let i = 0; i < count; i++) {
                out[readObject(offsetTable[refs[i]])] = readObject(offsetTable[refs[count + i]])
            }
            return out
        }
        throw new Error("Unsupported bplist marker 0x" + marker.toString(16))
    }
    return readObject(topOffset)
}

function writeBinaryPlist(value) {
    const table = []
    function build(v) {
        const idx = table.length
        table.push(null)
        if (v === true || v === false) {
            table[idx] = new Uint8Array([v ? 0x0a : 0x09])
        } else if (v instanceof Uint8Array) {
            table[idx] = v.length < 15 ? concat([new Uint8Array([0x40 | v.length]), v])
                : concat([new Uint8Array([0x4f, 0x11, (v.length >> 8) & 0xff, v.length & 0xff]), v])
        } else if (v instanceof Date) {
            const buf = new ArrayBuffer(8); new DataView(buf).setFloat64(0, (v.getTime() - Date.UTC(2000, 0, 1)) / 1000, false)
            table[idx] = concat([new Uint8Array([0x33]), new Uint8Array(buf)])
        } else if (typeof v === "number") {
            if (Number.isInteger(v)) {
                let n = 1; while (Math.abs(v) >= 256 ** n && n < 8) n++
                const bytes = new Uint8Array(n); let x = v
                for (let i = n - 1; i >= 0; i--) { bytes[i] = x & 0xff; x = Math.floor(x / 256) }
                table[idx] = concat([new Uint8Array([0x10 | (n - 1)]), bytes])
            } else {
                const buf = new ArrayBuffer(8); new DataView(buf).setFloat64(0, v, false)
                table[idx] = concat([new Uint8Array([0x23]), new Uint8Array(buf)])
            }
        } else if (typeof v === "string") {
            const ascii = /^[\x00-\x7f]*$/.test(v)
            if (ascii) {
                const bytes = new Uint8Array([...v].map(c => c.charCodeAt(0)))
                table[idx] = v.length < 15 ? concat([new Uint8Array([0x50 | v.length]), bytes])
                    : concat([new Uint8Array([0x5f, 0x11, (v.length >> 8) & 0xff, v.length & 0xff]), bytes])
            } else {
                const units = []
                for (const ch of v) { const cp = ch.codePointAt(0); if (cp > 0xffff) { const r = cp - 0x10000; units.push(0xd800 + (r >> 10), 0xdc00 + (r & 0x3ff)) } else units.push(cp) }
                const bytes = new Uint8Array(units.length * 2)
                units.forEach((u, i) => { bytes[i * 2] = u & 0xff; bytes[i * 2 + 1] = (u >> 8) & 0xff })
                table[idx] = units.length < 15 ? concat([new Uint8Array([0x60 | units.length]), bytes])
                    : concat([new Uint8Array([0x6f, 0x11, (units.length >> 8) & 0xff, units.length & 0xff]), bytes])
            }
        } else if (Array.isArray(v)) {
            const refs = v.map(item => build(item))
            const header = v.length < 15 ? new Uint8Array([0xa0 | v.length])
                : new Uint8Array([0xaf, 0x11, (v.length >> 8) & 0xff, v.length & 0xff])
            table[idx] = concat([header, ...refs.map(r => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, r, false); return b })])
        } else if (v && typeof v === "object") {
            const keys = Object.keys(v)
            // bplist dicts list all key refs first, then all value refs.
            const keyRefs = keys.map(k => build(k))
            const valueRefs = keys.map(k => build(v[k]))
            const header = keys.length < 15 ? new Uint8Array([0xd0 | keys.length])
                : new Uint8Array([0xdf, 0x11, (keys.length >> 8) & 0xff, keys.length & 0xff])
            const body = []
            for (const r of [...keyRefs, ...valueRefs]) {
                const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, r, false)
                body.push(b)
            }
            table[idx] = concat([header, ...body])
        } else {
            throw new Error("Cannot encode value in binary plist: " + String(v))
        }
        return idx
    }
    const root = build(value)
    const offsets = []
    let pos = 8 + 32
    for (const obj of table) { offsets.push(pos); pos += obj.length }
    const offsetTableOffset = pos
    const out = new Uint8Array(pos + table.length * 4 + 32)
    out.set(new TextEncoder().encode("bplist00"), 0)
    const dv = new DataView(out.buffer)
    let p = 8 + 32
    table.forEach(obj => { out.set(obj, p); p += obj.length })
    offsets.forEach((off, i) => dv.setUint32(offsetTableOffset + i * 4, off, false))
    const t = offsetTableOffset + table.length * 4
    out[t + 6] = 4 // offsetIntSize
    out[t + 7] = 4 // objectRefSize
    dv.setBigUint64(t + 8, BigInt(table.length), false)
    dv.setBigUint64(t + 16, BigInt(root), false) // top object ref, not byte offset
    dv.setBigUint64(t + 24, BigInt(offsetTableOffset), false)
    return out
}
function concat(parts) {
    const total = parts.reduce((n, p) => n + p.length, 0)
    const out = new Uint8Array(total)
    let off = 0
    for (const p of parts) { out.set(p, off); off += p.length }
    return out
}

// --- defaults / plist helpers -------------------------------------------

async function runDefaults(args) {
    const r = await hs.task.runAsync("/usr/bin/defaults", args)
    if (r.exitCode !== 0) throw new Error("defaults " + args.join(" ") + " exited " + r.exitCode + ": " + (r.stderr || "").trim())
    return r.stdout
}

async function runHelper(args) {
    const r = await hs.task.runAsync(spoon.helperPath, args)
    if (r.exitCode !== 0) throw new Error("hide-protection-icon " + args.join(" ") + " exited " + r.exitCode + ": " + (r.stderr || "").trim())
    return r.stdout
}

async function readHiddenClientsStrict() {
    const out = await runDefaults(["read", ACTIVITY_DOMAIN, HIDDEN_KEY])
    return [...out.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(m => m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"))
}

async function readHiddenClients() {
    try { return await readHiddenClientsStrict() } catch (e) { return [] }
}

async function readPlistBytes(path) {
    return hs.fs.withFile(path, f => {
        const n = f.size
        return n > 0 ? f.readBytes(n) : f.readBytes(0)
    })
}

async function getDisplayClientsStrict() {
    const bytes = await readPlistBytes(universalaccessPlist())
    if (!bytes || !(bytes instanceof Uint8Array) || bytes.length < 8) throw new Error("universalaccess plist missing or truncated")
    const root = parseBinaryPlist(bytes)
    const state = root && root.DisplayInUseState
    if (!(state instanceof Uint8Array)) throw new Error("DisplayInUseState missing")
    const record = parseBinaryPlist(state)
    const sources = []
    if (Array.isArray(record.clients)) sources.push(...record.clients.map(c => c && c.client))
    if (Array.isArray(record.usage)) sources.push(...record.usage.map(u => u && u.source))
    const seen = new Set()
    const ids = []
    for (const client of sources) {
        const key = client && client.identityKey
        if (typeof key !== "string") continue
        const prefix = key.startsWith("bundle:") ? "bundle:" : key.startsWith("path:") ? "path:" : null
        if (!prefix) continue
        const id = key.slice(prefix.length)
        if (id && !seen.has(id)) { seen.add(id); ids.push(id) }
    }
    return ids
}

async function getDisplayClients() {
    try { return await getDisplayClientsStrict() } catch (e) { return [] }
}

async function readVisibleFlag() {
    try {
        const out = await runDefaults(["read", AGENT_ID, VISIBLE_KEY])
        const t = out.trim()
        if (t === "true" || t === "false") return { exists: true, value: t === "true" }
    } catch (e) { /* missing key */ }
    return { exists: false, value: null }
}

async function writeVisibleFlag(value) {
    if (value === null) {
        try { await runDefaults(["delete", AGENT_ID, VISIBLE_KEY]) } catch (e) { /* already gone */ }
    } else {
        await runDefaults(["write", AGENT_ID, VISIBLE_KEY, "-bool", value ? "true" : "false"])
    }
}

async function readTrackedEntriesStrict() {
    const bytes = await readPlistBytes(controlCenterPlist())
    if (!bytes || !(bytes instanceof Uint8Array) || bytes.length < 8) throw new Error("Control Center plist missing or truncated")
    const root = parseBinaryPlist(bytes)
    const raw = root && root[ITEMS_KEY]
    if (raw instanceof Uint8Array) {
        const entries = parseBinaryPlist(raw)
        if (!Array.isArray(entries)) throw new Error("trackedApplications is not an array")
        return entries
    }
    if (Array.isArray(raw)) return raw
    throw new Error("trackedApplications missing")
}

async function readTrackedEntries() {
    try { return await readTrackedEntriesStrict() } catch (e) { return [] }
}

function entryBundleID(key) {
    return key && typeof key === "object" && key.bundle && typeof key.bundle === "object"
        ? key.bundle._0 : null
}
function trackedIsAllowed(entries, target) {
    const matches = []
    for (let i = 0; i + 1 < entries.length; i += 2) {
        if (entryBundleID(entries[i]) === target) matches.push(entries[i + 1])
    }
    if (!matches.length) return null
    const first = matches[0] && matches[0].isAllowed
    return matches.every(m => m && m.isAllowed === first) ? first : null
}
function trackedWithAllowed(entries, target, allowed) {
    const out = [...entries]
    let found = false
    for (let i = 0; i + 1 < out.length; i += 2) {
        if (entryBundleID(out[i]) === target) {
            found = true
            const settings = out[i + 1] && typeof out[i + 1] === "object" ? { ...out[i + 1] } : {}
            settings.isAllowed = allowed
            out[i + 1] = settings
        }
    }
    if (!found) {
        const key = { bundle: { _0: target } }
        out.unshift(key, { isAllowed: allowed, location: key, menuItemLocations: [key] })
    }
    return out
}

// --- Core operations ------------------------------------------------------
// All read-modify-write work is serialized through `queue` so concurrent
// triggers (timer, wake, app launch) cannot interleave a write.

function enqueue(fn) {
    const run = queue.then(fn)
    queue = run.catch(() => {})
    return run
}

async function applyHidden(thorough) {
    let clients = thorough ? await getDisplayClientsStrict() : await getDisplayClients()
    const self = (typeof hs.appinfo !== "undefined" && hs.appinfo.bundleIdentifier) || "org.hammerspoon.Hammerspoon2"
    if (!clients.includes(self)) clients.push(self)
    if (spoon.apps) clients = clients.filter(id => spoon.apps.includes(id))
    if (!clients.length) return false
    // Write paths are strict: a corrupt hidden-clients value fails closed
    // instead of degrading to Hammerspoon-only. (thorough only widens the
    // DisplayInUseState read; the hidden-clients read is strict either way.)
    const hidden = await readHiddenClientsStrict()
    const missing = clients.filter(id => !hidden.includes(id))
    if (!missing.length) return false
    // Record the backup incrementally, only for ids actually hidden, so a
    // mid-loop helper failure never leaves a backup claiming clients that
    // were not hidden. A pre-existing backup is preserved.
    const prior = hs.userdefaults.get(BACKUP_ACTIVITIES)
    const merged = [...new Set(Array.isArray(prior) ? prior : [])]
    for (const id of missing) {
        await runHelper(["hidden-add", ACTIVITY_DOMAIN, id])
        if (!merged.includes(id)) merged.push(id)
        hs.userdefaults.set(BACKUP_ACTIVITIES, [...merged])
    }
    log("applyHidden: hidden clients", JSON.stringify(missing))
    return true
}

async function applySymbol() {
    let changed = false
    const flag = await readVisibleFlag()
    if (flag.exists && hs.userdefaults.get(BACKUP_VISIBLE) === undefined) {
        hs.userdefaults.set(BACKUP_VISIBLE, flag.exists ? (flag.value ? "1" : "0") : "missing")
    }
    if (flag.exists && flag.value !== false) { await writeVisibleFlag(false); changed = true }
    const entries = await readTrackedEntriesStrict()
    if (entries.length % 2 !== 0) throw new Error("trackedApplications has odd length; leaving it alone")
    if (trackedIsAllowed(entries, AGENT_ID) !== false) {
        const pairs = []
        for (let i = 0; i + 1 < entries.length; i += 2) {
            if (entryBundleID(entries[i]) === AGENT_ID) pairs.push([entries[i], entries[i + 1]])
        }
        if (hs.userdefaults.get(BACKUP_ITEM) === undefined) {
            hs.userdefaults.set(BACKUP_ITEM, { existed: pairs.length > 0, pairs })
        }
        await runHelper(["set", controlCenterPlist(), AGENT_ID, "false"])
        changed = true
    }
    return changed
}

async function apply() {
    if (restoring) return
    applying = true
    try {
        await applyHidden(false)
        await applySymbol()
        hs.userdefaults.set(BACKUP_APPLIED, true)
    } catch (e) { warn("apply failed:", e.message || e) }
    finally { applying = false }
}

async function nudge() {
    if (nudging || restoring || !hs.userdefaults.get(BACKUP_APPLIED)) return
    nudging = true
    try {
        const entries = await readTrackedEntriesStrict()
        if (trackedIsAllowed(entries, AGENT_ID) === false) {
            await runHelper(["set", controlCenterPlist(), AGENT_ID, "true"])
            await delay(1.5)
            const again = await readTrackedEntriesStrict()
            if (trackedIsAllowed(again, AGENT_ID) === true) {
                await runHelper(["set", controlCenterPlist(), AGENT_ID, "false"])
            }
        }
    } catch (e) { warn("nudge failed:", e.message || e) }
    finally { nudging = false }
}

async function restore() {
    if (restoring) return
    restoring = true
    try {
        const backup = hs.userdefaults.get(BACKUP_ITEM)
        if (backup) {
            await runHelper(["set", controlCenterPlist(), AGENT_ID, "true"])
            await delay(1)
            if (Array.isArray(backup.pairs) && backup.pairs.length) {
                const tmpPath = controlCenterPlist() + ".pairs.tmp"
                hs.fs.withFile(tmpPath, "w", f => { f.writeBytes(writeBinaryPlist(backup.pairs.flat())); f.flush() })
                await runHelper(["restore", controlCenterPlist(), AGENT_ID, tmpPath])
                await hs.task.runAsync("/bin/rm", [tmpPath]).catch(() => {})
            } else if (!backup.existed) {
                await runHelper(["remove", controlCenterPlist(), AGENT_ID])
            }
            hs.userdefaults.clear(BACKUP_ITEM)
        }
        const visibleBackup = hs.userdefaults.get(BACKUP_VISIBLE)
        if (visibleBackup !== undefined) {
            await writeVisibleFlag(visibleBackup === "missing" ? null : visibleBackup === "1")
            hs.userdefaults.clear(BACKUP_VISIBLE)
        }
        const activities = hs.userdefaults.get(BACKUP_ACTIVITIES)
        if (Array.isArray(activities) && activities.length) {
            const hidden = await readHiddenClientsStrict()
            const toUnhide = activities.filter(id => hidden.includes(id))
            for (const id of toUnhide) await runHelper(["hidden-remove", ACTIVITY_DOMAIN, id])
            hs.userdefaults.clear(BACKUP_ACTIVITIES)
        }
        hs.userdefaults.clear(BACKUP_APPLIED)
    } catch (e) { warn("restore failed:", e.message || e) }
    finally { restoring = false }
}

async function check(thorough) {
    if (checkPending) return
    checkPending = true
    return enqueue(async () => {
        try {
            // Guard inside try: the finally below must always reset
            // checkPending, otherwise a skipped check wedges all later ones.
            if (!started || restoring) return
            await applyHidden(thorough)
            await applySymbol()
        } catch (e) { warn("check failed:", e.message || e) }
        finally { checkPending = false }
    })
}

const spoon = {
    helperPath: __dirname + "/hide-protection-icon",
    apps: null,
    restoreOnStop: true,
    checkInterval: 15,

    bindings: {
        toggle: { pressed: () => spoon.toggle(), message: "Toggle Protection Override icon" },
        hide: { pressed: () => spoon.hide(), message: "Hide Protection Override icon" },
        show: { pressed: () => spoon.show(), message: "Show Protection Override icon" }
    },
    defaultHotkeys: {
        toggle: [["cmd", "alt"], "p"],
        hide: [["cmd", "alt", "shift"], "p"],
        show: [["cmd", "alt", "shift"], "h"]
    },

    init() {
        log("initialized (v" + (this.version || "?") + ")")
    },

    async start() {
        if (started) return
        started = true
        await enqueue(apply)
        if (spoon.checkInterval > 0) {
            checkTimer = hs.timer.doEvery(spoon.checkInterval, () => { check(false).catch(() => {}) })
            thoroughTimer = hs.timer.doEvery(60, () => { check(true).catch(() => {}) })
        }
        try {
            powerHandlers = { wake: () => { enqueue(nudge).catch(() => {}) } }
            if (hs.power && typeof hs.power.on === "function") {
                hs.power.on("screensDidWake", powerHandlers.wake)
                hs.power.on("systemDidWake", powerHandlers.wake)
            }
        } catch (e) {}
        try {
            appHandlers = {
                launch: app => {
                    if (!app) return
                    if (app.bundleID === "com.apple.MenuBarAgent" || app.bundleID === AGENT_ID) {
                        enqueue(nudge).catch(() => {})
                    } else {
                        check(true).catch(() => {})
                    }
                }
            }
            if (hs.application && typeof hs.application.on === "function") {
                hs.application.on("didLaunch", appHandlers.launch)
            }
        } catch (e) {}
    },

    async stop() {
        if (!started) return
        started = false
        if (checkTimer) { checkTimer.stop(); checkTimer = null }
        if (thoroughTimer) { thoroughTimer.stop(); thoroughTimer = null }
        try { if (hs.power && powerHandlers) { hs.power.off("screensDidWake", powerHandlers.wake); hs.power.off("systemDidWake", powerHandlers.wake) } } catch (e) {}
        try { if (hs.application && appHandlers) hs.application.off("didLaunch", appHandlers.launch) } catch (e) {}
        powerHandlers = null; appHandlers = null
        if (spoon.restoreOnStop) await enqueue(restore)
        else hs.userdefaults.clear(BACKUP_APPLIED)
    },

    shutdown() {
        if (started) return this.stop()
        return Promise.resolve()
    },

    async toggle() {
        if (hs.userdefaults.get(BACKUP_APPLIED) && !restoring) return enqueue(restore)
        return enqueue(apply).then(() => hs.userdefaults.set(BACKUP_APPLIED, true))
    },
    async hide() { await enqueue(apply); hs.userdefaults.set(BACKUP_APPLIED, true) },
    async show() { await enqueue(restore) },
    async status() {
        const hidden = await readHiddenClients()
        const entries = await readTrackedEntries()
        return {
            applied: !!hs.userdefaults.get(BACKUP_APPLIED),
            hiddenClients: hidden,
            fallbackSymbolAllowed: trackedIsAllowed(entries, AGENT_ID)
        }
    }
}

spoon._test = {
    parseBinaryPlist,
    writeBinaryPlist,
    entryBundleID,
    trackedIsAllowed,
    trackedWithAllowed,
    getDisplayClientsStrict,
    readHiddenClientsStrict,
    readTrackedEntriesStrict
}

module.exports = spoon
