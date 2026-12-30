type Action = (app: HSApplication) => void
type GestureBinding = "closeTab" | "cycleWindows" | Action | false | null

declare const spoon: {
    helperPath: string
    gestures: {
        clickSwipeUp?: GestureBinding
        swipeUp?: GestureBinding
    }
    closeTabMenuTitle: string
    consumeClick: boolean
    consumeScroll: boolean
    swipeSeconds: number
    clickSwipeSeconds: number
    minimumDistance: number
    verticalRatio: number
    clickFreshness: number
    actions: {
        closeTab(app: HSApplication): boolean
        cycleWindows(app: HSApplication): boolean
    }
    start(): void
    stop(): void
    shutdown(reason?: string): void
}

export = spoon
