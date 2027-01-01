type Action = (app: HSApplication) => void
type GestureBinding = "closeTab" | "cycleWindows" | "previousTab" | "nextTab" | Action | false | null

declare const spoon: {
    helperPath: string
    gestures: {
        clickSwipeUp?: GestureBinding
        swipeUp?: GestureBinding
        swipeLeft?: GestureBinding
        swipeRight?: GestureBinding
    }
    closeTabMenuTitle: string
    previousTabMenuTitles: string[]
    nextTabMenuTitles: string[]
    consumeClick: boolean
    restartOnWake: boolean
    consumeScroll: boolean
    commandScroll: boolean
    tripleClickLinks: boolean
    threeFingerTapLinks: boolean
    swipeSeconds: number
    clickSwipeSeconds: number
    minimumDistance: number
    verticalRatio: number
    clickFreshness: number
    actions: {
        closeTab(app: HSApplication): boolean
        previousTab(app: HSApplication): boolean
        nextTab(app: HSApplication): boolean
        cycleWindows(app: HSApplication): boolean
    }
    start(): void
    stop(): void
    shutdown(reason?: string): void
}

export = spoon
