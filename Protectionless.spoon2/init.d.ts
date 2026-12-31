declare const spoon: {
    apps: string[] | null
    restoreOnStop: boolean
    checkInterval: number
    start(): Promise<void>
    stop(): Promise<void>
    shutdown(): void
    toggle(): Promise<void>
    hide(): Promise<void>
    show(): Promise<void>
    status(): Promise<{
        applied: boolean
        hiddenClients: string[]
        fallbackSymbolAllowed: boolean | null
    }>
}

export = spoon
