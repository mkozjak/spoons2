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
// CFPropertyList + temp file + rename. The helper also snapshots the native
// Control Center pairs and reads back the typed preferences during restore.
// The JS encoder is retained for backups recorded by older versions.
//
// The fallback symbol only drops when MenuBarAgent sees it go from allowed
// to not allowed, so it is nudged (allowed -> not allowed, 1.5s apart) on
// wake, agent restart and app launch, and re-checked on a 15s fast poll
// plus a 60s thorough pass (strict DisplayInUseState rescan).

const ACTIVITY_DOMAIN = "com.apple.universalaccess"
const AGENT_ID = "com.apple.accessibility.AXVisualSupportAgent"
const VISIBLE_KEY = "NSStatusItem VisibleCC Item-0"
const ITEMS_KEY = "trackedApplications"
const CONTAINER_NAME = "group.com.apple.controlcenter"
const CONTROL_CENTER_DOMAIN_PATH = "group.com.apple.controlcenter"

// Backups live in Hammerspoon's own user-defaults suite, never in the
// stores being edited, so a restore puts back exactly what was there.
const BACKUP_VISIBLE = "HideProtectionIcon.visible"
const BACKUP_ITEM = "HideProtectionIcon.trackedItem" // {existed, pairs}
const BACKUP_ACTIVITIES = "HideProtectionIcon.hiddenActivities"
const BACKUP_APPLIED = "HideProtectionIcon.applied"

let started = false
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
        if (marker === 0x00) return null
        if (marker === 0x08 || marker === 0x09) return marker === 0x09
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
            table[idx] = new Uint8Array([v ? 0x09 : 0x08])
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

async function runHelper(args) {
    const command = "hide-protection-icon " + args[0]
    let result
    try {
        result = await hs.task.runAsync(spoon.helperPath, args)
    } catch (error) {
        throw new Error(command + ": " + (error.message || error), { cause: error })
    }
    if (result.exitCode !== 0) {
        throw new Error(command + " exited " + result.exitCode + ": " + (result.stderr || "").trim())
    }
    return result.stdout
}

async function readHiddenClientsStrict() {
    const clients = JSON.parse(await runHelper(["hidden-read", ACTIVITY_DOMAIN]))
    if (clients !== null && (!Array.isArray(clients) || !clients.every(id => typeof id === "string"))) {
        throw new Error("Invalid hidden-client list")
    }
    return clients
}

async function readHiddenClients() {
    try { return await readHiddenClientsStrict() ?? [] } catch (e) { return [] }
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
    const value = (await runHelper(["visible-read", AGENT_ID, VISIBLE_KEY])).trim()
    if (!["true", "false", "missing"].includes(value)) throw new Error("Invalid visibility preference")
    return value
}

async function writeVisibleFlag(value) {
    await runHelper(["visible-set", AGENT_ID, VISIBLE_KEY, value])
    if (await readVisibleFlag() !== value) throw new Error("Visibility preference could not be verified")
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

function hasPendingRestore() {
    return [BACKUP_ITEM, BACKUP_VISIBLE, BACKUP_ACTIVITIES].some(key => hs.userdefaults.get(key) != null)
}

function readActivityBackup() {
    const saved = hs.userdefaults.get(BACKUP_ACTIVITIES)
    if (saved == null) return null
    // Older versions saved the client IDs without recording key presence.
    const backup = Array.isArray(saved) ? { ids: saved, initiallyMissing: false } : saved
    if (typeof backup?.initiallyMissing !== "boolean" ||
        !Array.isArray(backup.ids) || !backup.ids.every(id => typeof id === "string")) {
        throw new Error("Invalid hidden-client backup")
    }
    return backup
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
    const missing = clients.filter(id => !hidden?.includes(id))
    if (!missing.length) return false
    const prior = readActivityBackup()
    const initiallyMissing = prior?.initiallyMissing ?? (hidden === null)
    const recorded = new Set(prior?.ids)
    for (const id of missing) {
        // The helper may commit the write and then fail before reporting it.
        if (!recorded.has(id)) {
            recorded.add(id)
            hs.userdefaults.set(BACKUP_ACTIVITIES, { ids: [...recorded], initiallyMissing })
        }
        await runHelper(["hidden-add", ACTIVITY_DOMAIN, id])
    }
    log("applyHidden: hidden clients", JSON.stringify(missing))
    return true
}

async function applySymbol() {
    let changed = false
    const flag = await readVisibleFlag()
    const entries = await readTrackedEntriesStrict()
    if (entries.length % 2 !== 0) throw new Error("trackedApplications has odd length; leaving it alone")
    if (flag === "true") {
        if (hs.userdefaults.get(BACKUP_VISIBLE) == null) {
            hs.userdefaults.set(BACKUP_VISIBLE, "1")
        }
        await writeVisibleFlag("false")
        changed = true
    }
    if (trackedIsAllowed(entries, AGENT_ID) !== false) {
        await saveTrackedBackup()
        await runHelper(["set", controlCenterPlist(), AGENT_ID, "false"])
        changed = true
    }
    return changed
}

async function apply() {
    if (restoring) return
    try {
        await applyHidden(false)
        await applySymbol()
        hs.userdefaults.set(BACKUP_APPLIED, true)
    } catch (e) { warn("apply failed:", e.message || e) }
}

async function nudge() {
    if (!started || nudging || restoring || !hs.userdefaults.get(BACKUP_APPLIED)) return
    nudging = true
    try {
        const entries = await readTrackedEntriesStrict()
        if (trackedIsAllowed(entries, AGENT_ID) === false) {
            await saveTrackedBackup()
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

function snapshotBytes(snapshot) {
    if (typeof snapshot !== "string" || !snapshot.startsWith("62706c6973743030") ||
        snapshot.length < 82 || snapshot.length % 2 !== 0 || /[^0-9a-f]/.test(snapshot)) {
        throw new Error("Invalid Control Center snapshot")
    }
    return Uint8Array.from(snapshot.match(/../g), pair => parseInt(pair, 16))
}

async function saveTrackedBackup() {
    if (hs.userdefaults.get(BACKUP_ITEM) != null) return
    const snapshot = (await runHelper(["snapshot", controlCenterPlist(), AGENT_ID])).trim()
    snapshotBytes(snapshot)
    hs.userdefaults.set(BACKUP_ITEM, { snapshot })
}

async function restoreTracked() {
    const backup = hs.userdefaults.get(BACKUP_ITEM)
    if (backup == null) return
    let bytes
    if (backup?.snapshot !== undefined) {
        bytes = snapshotBytes(backup.snapshot)
    } else if (backup?.existed === true && Array.isArray(backup.pairs) &&
        backup.pairs.length && backup.pairs.every(pair => Array.isArray(pair) && pair.length === 2)) {
        bytes = writeBinaryPlist(backup.pairs.flat())
    } else if (backup?.existed === false && Array.isArray(backup.pairs) && backup.pairs.length === 0) {
        bytes = writeBinaryPlist([])
    } else {
        throw new Error("Invalid Control Center backup")
    }

    const temp = await hs.task.runAsync("/usr/bin/mktemp", ["-t", "HideProtectionIcon"])
    if (temp.exitCode !== 0 || !temp.stdout.trimEnd().startsWith("/")) {
        throw new Error("Could not create temporary file for Control Center restore")
    }
    const path = temp.stdout.trimEnd()
    const args = [controlCenterPlist(), AGENT_ID, path]
    try {
        await hs.fs.withFile(path, "w", f => { f.writeBytes(bytes); f.flush() })
        const matches = (await runHelper(["matches", ...args])).trim()
        if (matches === "false") {
            // Let the menu bar notice the item becoming allowed again.
            await runHelper(["set", controlCenterPlist(), AGENT_ID, "true"])
            await delay(1)
            await runHelper(["restore", ...args])
        } else if (matches !== "true") {
            throw new Error("Could not compare the Control Center backup")
        }
        if ((await runHelper(["matches", ...args])).trim() !== "true") {
            throw new Error("Control Center restore could not be verified")
        }
        hs.userdefaults.clear(BACKUP_ITEM)
    } finally {
        await hs.task.runAsync("/bin/rm", [path]).catch(() => {})
    }
}

async function restoreVisible() {
    const backup = hs.userdefaults.get(BACKUP_VISIBLE)
    if (backup == null) return
    const values = new Map([["1", "true"], ["0", "false"], ["missing", "missing"]])
    if (!values.has(backup)) throw new Error("Invalid visibility backup")
    const value = values.get(backup)
    if (await readVisibleFlag() !== value) await writeVisibleFlag(value)
    hs.userdefaults.clear(BACKUP_VISIBLE)
}

async function restoreActivities() {
    const backup = readActivityBackup()
    if (!backup) return
    const hidden = await readHiddenClientsStrict()
    let removalError
    for (const id of backup.ids.filter(id => hidden?.includes(id))) {
        try {
            await runHelper(["hidden-remove", ACTIVITY_DOMAIN, id])
        } catch (error) {
            removalError ??= error
        }
    }
    let current = await readHiddenClientsStrict()
    if (backup.initiallyMissing && current?.length === 0) {
        await runHelper(["hidden-clear-empty", ACTIVITY_DOMAIN])
        current = await readHiddenClientsStrict()
        if (current?.length === 0) throw new Error("Could not remove the temporary Live Activity preference")
    }
    if (backup.ids.some(id => current?.includes(id))) {
        throw removalError ?? new Error("Live Activity restore could not be verified")
    }
    hs.userdefaults.clear(BACKUP_ACTIVITIES)
}

async function restore() {
    restoring = true
    try {
        const failures = []
        for (const operation of [restoreTracked, restoreVisible, restoreActivities]) {
            try { await operation() } catch (error) { failures.push(error.message || String(error)) }
        }
        if (failures.length) throw new Error("Restore incomplete: " + failures.join(". "))
        hs.userdefaults.clear(BACKUP_APPLIED)
    } finally {
        restoring = false
    }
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

async function startMonitoring() {
    if (started) return
    started = true
    await apply()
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
}

function stopMonitoring() {
    started = false
    if (checkTimer) { checkTimer.stop(); checkTimer = null }
    if (thoroughTimer) { thoroughTimer.stop(); thoroughTimer = null }
    try { if (hs.power && powerHandlers) { hs.power.off("screensDidWake", powerHandlers.wake); hs.power.off("systemDidWake", powerHandlers.wake) } } catch (e) {}
    try { if (hs.application && appHandlers) hs.application.off("didLaunch", appHandlers.launch) } catch (e) {}
    powerHandlers = null; appHandlers = null
}

function showAndStopMonitoring() {
    stopMonitoring()
    return restore()
}

const spoon = {
    helperPath: __dirname + "/hide-protection-icon",
    apps: null,
    restoreOnStop: true,
    checkInterval: 15,

    bindings: {
        toggle: { pressed: () => spoon.toggle().catch(error => warn(error.message)), message: "Toggle Protection Override icon" },
        hide: { pressed: () => spoon.hide(), message: "Hide Protection Override icon" },
        show: { pressed: () => spoon.show().catch(error => warn(error.message)), message: "Show Protection Override icon" }
    },
    defaultHotkeys: {
        toggle: [["cmd", "alt"], "p"],
        hide: [["cmd", "alt", "shift"], "p"],
        show: [["cmd", "alt", "shift"], "h"]
    },

    init() {
        log("initialized (v" + (this.version || "?") + ")")
    },

    start() { return enqueue(startMonitoring) },
    stop() {
        return enqueue(() => {
            stopMonitoring()
            if (spoon.restoreOnStop) return restore()
            hs.userdefaults.clear(BACKUP_APPLIED)
        })
    },
    shutdown() { return this.stop() },
    toggle() {
        return enqueue(() => {
            if (hs.userdefaults.get(BACKUP_APPLIED) || hasPendingRestore()) return showAndStopMonitoring()
            return apply()
        })
    },
    hide() { return enqueue(apply) },
    show() { return enqueue(showAndStopMonitoring) },
    async status() {
        const hidden = await readHiddenClients()
        const entries = await readTrackedEntries()
        return {
            applied: !!hs.userdefaults.get(BACKUP_APPLIED),
            restorePending: hasPendingRestore(),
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
