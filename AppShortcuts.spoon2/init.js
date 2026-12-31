const terminalID = "com.apple.Terminal"
const heldKeys = new Set()
const heldArrows = new Map()
let watcher = null
let dragging = false

function tabFrames(window) {
    for (const group of hs.ax.findByRole("AXTabGroup", window)) {
        const tabs = group.attributeValue("AXTabs") ??
            group.children().filter(child => child.role === "AXRadioButton")
        const frames = tabs.map(tab => ({
            frame: tab.frame,
            selected: tab.attributeValue("AXSelected") === true ||
                tab.value === 1 || tab.value === true
        }))
        if (frames.length > 1 &&
            frames.every(({ frame }) => frame && frame.w > 0 && frame.h > 0) &&
            frames.filter(tab => tab.selected).length === 1) {
            return frames.sort((a, b) => a.frame.x - b.frame.x)
        }
    }
    return []
}

function moveTab(app, direction) {
    if (dragging || hs.application.frontmost()?.pid !== app.pid) return
    const focused = app.focusedWindow
    const window = focused && hs.ax.windowElement(focused)
    if (!window) return

    const tabs = tabFrames(window)
    const index = tabs.findIndex(tab => tab.selected)
    if (index < 0 || !tabs[index + direction]) return

    const from = tabs[index].frame
    const to = tabs[index + direction].frame
    const x = from.x + from.w / 2
    const y = from.y + from.h / 2
    // Cross the neighbor's midpoint while staying inside the tab strip.
    const target = to.x + to.w * (direction < 0 ? 0.25 : 0.75)
    const { leftMouseDown, leftMouseDragged, leftMouseUp } = hs.eventtap.eventTypes
    const events = [
        hs.eventtap.makeMouseEvent(leftMouseDown, x, y, 0),
        hs.eventtap.makeMouseEvent(leftMouseDragged, (x + target) / 2, y, 0),
        hs.eventtap.makeMouseEvent(leftMouseDragged, target, y, 0),
        hs.eventtap.makeMouseEvent(leftMouseUp, target, y, 0)
    ]
    if (events.some(event => !event)) return
    for (const event of events) event.flags = []

    dragging = true
    events[0].post(app)
    // Give Terminal time to enter and update its drag tracking loop.
    hs.timer.doAfter(0.03, () => events[1].post(app))
    hs.timer.doAfter(0.06, () => events[2].post(app))
    hs.timer.doAfter(0.09, () => {
        events[3].post(app)
        dragging = false
    })
}

const spoon = {
    start() {
        if (watcher) return
        const { keyDown, keyUp } = hs.eventtap.eventTypes
        const keys = hs.keycodes.map
        const arrows = new Map([
            [keys.h, keys.left],
            [keys.j, keys.down],
            [keys.k, keys.up],
            [keys.l, keys.right]
        ])
        watcher = hs.eventtap.addWatcher([keyDown, keyUp], event => {
            const code = event.keyCode
            const flags = event.flags
            let arrow = heldArrows.get(code)
            if (event.code === keyUp) {
                heldArrows.delete(code)
                if (heldKeys.delete(code)) return hs.eventtap.consume
            } else if (arrow === undefined && !heldKeys.has(code) &&
                flags.includes("alt") &&
                !["cmd", "shift", "ctrl", "fn"].some(modifier => flags.includes(modifier))) {
                arrow = arrows.get(code)
                if (arrow !== undefined) heldArrows.set(code, arrow)
            }
            if (arrow !== undefined) {
                event.keyCode = arrow
                event.flags = flags.filter(modifier => modifier !== "alt")
                return hs.eventtap.emit
            }
            if (event.code === keyUp) return hs.eventtap.emit
            if (heldKeys.has(code)) return hs.eventtap.consume

            const direction = code === keys.h ? -1 : code === keys.l ? 1 : 0
            if (!direction) return hs.eventtap.emit

            if (!flags.includes("cmd") || !flags.includes("shift") ||
                ["alt", "ctrl", "fn"].some(modifier => flags.includes(modifier))) {
                return hs.eventtap.emit
            }
            const app = hs.application.frontmost()
            if (app?.bundleID !== terminalID) return hs.eventtap.emit

            heldKeys.add(code)
            const currentWatcher = watcher
            hs.timer.doAfter(0, () => {
                if (watcher === currentWatcher) moveTab(app, direction)
            })
            return hs.eventtap.consume
        })
        if (!watcher) throw new Error("Could not create the keyboard shortcut event tap")
        watcher.start()
        if (!watcher.isEnabled()) {
            spoon.stop()
            throw new Error("Could not start the keyboard shortcut event tap")
        }
    },

    stop() {
        if (!watcher) return
        hs.eventtap.removeWatcher(watcher)
        watcher = null
        heldKeys.clear()
        heldArrows.clear()
    }
}

module.exports = spoon
