let detector = null
let watchingWake = false
let wakeTimer = null

function onWake() {
    wakeTimer?.stop()
    // Give macOS time to bring the trackpad back before enumerating devices.
    wakeTimer = hs.timer.doAfter(1, () => {
        wakeTimer = null
        spoon.stop()
        spoon.start()
    })
}

function selectTab(app, safariTitle, menuTitles) {
    if (app.bundleID === "com.apple.Safari") {
        return app.selectMenuItemByPath(["Window", safariTitle])
    }

    return menuTitles.some(title => app.selectMenuItemByName(title))
}

const openLinkScript = `
on run argv
    set linkURL to item 1 of argv
    tell application id "com.apple.Safari"
        if (count of windows) is 0 then
            make new document with properties {URL:linkURL}
        else
            tell front window
                set current tab to (make new tab at end of tabs with properties {URL:linkURL})
            end tell
        end if
        activate
    end tell
end run
`

function openLinkInSafari(url) {
    if (!/^https?:\/\//i.test(url)) return

    const task = hs.task.create("/usr/bin/osascript", ["-e", openLinkScript, url],
        (code, reason, error) => {
            if (code !== 0) {
                console.error(`[TrackpadGestures] Safari tab action failed (${reason}, ${code}) ${error ?? ""}`)
            }
        })
    if (task) task.start()
    else console.error("[TrackpadGestures] Could not start Safari tab action")
}

const actions = {
    closeTab(app) {
        return app.selectMenuItemByName(spoon.closeTabMenuTitle)
    },

    previousTab(app) {
        return selectTab(app, "Show Previous Tab", spoon.previousTabMenuTitles)
    },

    nextTab(app) {
        return selectTab(app, "Show Next Tab", spoon.nextTabMenuTitles)
    },

    cycleWindows(app) {
        const windows = app.visibleWindows
            .filter(win => win.isStandard && !win.isMinimized)
            .sort((a, b) => a.id - b.id)
        if (windows.length < 2) return false

        const focusedID = app.focusedWindow?.id
        const current = windows.findIndex(win => win.id === focusedID)
        return windows[(current + 1) % windows.length].focus()
    }
}

const spoon = {
    helperPath: __dirname + "/trackpad",

    gestures: {
        clickSwipeUp: "closeTab",
        swipeUp: "cycleWindows",
        swipeRight: "previousTab",
        swipeLeft: "nextTab"
    },
    closeTabMenuTitle: "Close Tab",
    previousTabMenuTitles: ["Show Previous Tab", "Select Previous Tab", "Previous Tab", "Go to Previous Tab"],
    nextTabMenuTitles: ["Show Next Tab", "Select Next Tab", "Next Tab", "Go to Next Tab"],
    consumeClick: true,
    restartOnWake: true,
    consumeScroll: true,
    commandScroll: true,
    tripleClickLinks: false,
    threeFingerTapLinks: true,
    swipeSeconds: 0.65,
    clickSwipeSeconds: 0.65,
    minimumDistance: 0.1,
    verticalRatio: 1.5,
    clickFreshness: 0.10,
    actions,

    start() {
        if (detector) return

        const bindings = new Map()
        for (const gesture of ["swipeUp", "clickSwipeUp", "swipeLeft", "swipeRight"]) {
            const binding = spoon.gestures[gesture]
            if (binding === false || binding == null) continue
            const action = typeof binding === "string" && Object.hasOwn(actions, binding)
                ? actions[binding]
                : binding
            if (typeof action !== "function") {
                throw new Error(`Invalid action for ${gesture}: ${String(binding)}`)
            }
            bindings.set(gesture, action)
        }
        if (!bindings.size && !spoon.commandScroll && !spoon.tripleClickLinks && !spoon.threeFingerTapLinks) return

        const args = [
            Number(bindings.has("swipeUp")),
            Number(bindings.has("clickSwipeUp")),
            Number(spoon.consumeClick),
            spoon.swipeSeconds,
            spoon.clickSwipeSeconds,
            spoon.minimumDistance,
            spoon.verticalRatio,
            spoon.clickFreshness,
            Number(spoon.consumeScroll),
            Number(bindings.has("swipeLeft")),
            Number(bindings.has("swipeRight")),
            Number(spoon.commandScroll),
            Number(spoon.tripleClickLinks),
            Number(spoon.threeFingerTapLinks)
        ].map(String)

        let pending = ""
        const task = hs.task.create(spoon.helperPath, args, (code, reason, error) => {
            if (detector !== task) return

            detector = null
            console.error(`[TrackpadGestures] Detector exited (${reason}, ${code}) ${error ?? ""}`)
        }, null, (stream, data) => {
            if (detector !== task) return

            if (stream === "stderr") {
                console.error(`[TrackpadGestures] ${data.trim()}`)
                return
            }

            const lines = (pending + data).split("\n")
            pending = lines.pop()
            for (const line of lines) {
                const linkPrefix = "openLinkInSafari\t"
                if (line.startsWith(linkPrefix)) {
                    openLinkInSafari(line.slice(linkPrefix.length))
                    continue
                }

                const action = bindings.get(line)
                if (!action) continue

                const app = hs.application.frontmost()
                if (app) action(app)
            }
        })

        if (!task) {
            console.error(`[TrackpadGestures] Could not create a task for ${spoon.helperPath}`)
            return
        }

        detector = task
        task.start()
        if (spoon.restartOnWake && !watchingWake) {
            hs.power.on("systemDidWake", onWake)
            watchingWake = true
        }
    },

    stop() {
        wakeTimer?.stop()
        wakeTimer = null
        if (watchingWake) {
            hs.power.off("systemDidWake", onWake)
            watchingWake = false
        }
        const task = detector
        detector = null
        task?.terminate()
    },

    shutdown() {
        spoon.stop()
    }
}

module.exports = spoon
