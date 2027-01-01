declare const spoon: {
    helperPath: string
    apps: string[] | null
    restoreOnStop: boolean
    checkInterval: number
    start(): Promise<void>
    stop(): Promise<void>
    shutdown(): Promise<void>
    toggle(): Promise<void>
    hide(): Promise<void>
    show(): Promise<void>
    status(): Promise<{
        applied: boolean
        restorePending: boolean
        hiddenClients: string[]
        fallbackSymbolAllowed: boolean | null
    }>
}

export = spoon
