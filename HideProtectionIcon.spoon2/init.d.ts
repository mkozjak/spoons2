interface NoLiveStatus {
    version: string
    macos: string
    bundle_id: string
    live_activity_api: boolean
    live_activity_writable: boolean
    controlcenter_access: boolean
    allowlist_applied: boolean
    launchagent_installed: boolean
    launchagent_running: boolean
    clients: { id: string, display_name: string, hidden: boolean }[]
}

declare const spoon: {
    noLivePath: string
    exclude: string[]
    verbose: boolean
    restoreOnStop: boolean
    grant(): Promise<void>
    start(): Promise<void>
    stop(): Promise<void>
    shutdown(): Promise<void>
    toggle(): Promise<void>
    hide(): Promise<void>
    show(): Promise<void>
    status(): Promise<{
        applied: boolean
        restorePending: boolean
        legacyRestorePending: boolean
        hiddenClients: string[]
        fallbackSymbolAllowed: boolean | null
        noLive: NoLiveStatus
    }>
}

export = spoon
