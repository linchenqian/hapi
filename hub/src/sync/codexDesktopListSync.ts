import type { Machine } from '@hapi/protocol/types'
import type { ListCodexSessionsRpcResponse } from '@hapi/protocol/apiTypes'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import type { Store } from '../store'

const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

export class CodexDesktopListSync {
    private readonly due = new Map<string, number>()
    private readonly revisions = new Map<string, string>()
    private readonly catalogs = new Map<string, Extract<ListCodexSessionsRpcResponse, { success: true }>['sessions']>()
    private running = false
    private stopped = false

    constructor(private readonly options: {
        store: Store
        machines: () => Machine[]
        read: (id: string, revision?: string) => Promise<ListCodexSessionsRpcResponse>
        active: (id: string) => boolean
        refresh: (id: string) => unknown
        invalidateHistory?: (id: string) => void
        enabled: boolean
    }) {}

    stop(): void { this.stopped = true }

    async tick(now = Date.now()): Promise<void> {
        if (!this.options.enabled || this.running || this.stopped) return
        this.running = true
        try {
            for (const machine of this.options.machines()) {
                if (this.stopped) break
                if (!machine.active || machine.namespace !== 'default'
                    || !machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.CodexDesktopCatalog)
                    || now < (this.due.get(machine.id) ?? 0)) continue
                this.due.set(machine.id, now + 30_000)
                try {
                    const response = await this.options.read(machine.id, this.revisions.get(machine.id))
                    if (this.stopped || !response.success || !response.catalogRevision) continue
                    const catalog = response.unchanged ? this.catalogs.get(machine.id) : response.sessions
                    if (catalog) {
                        // Reconcile deferred archives once a live execution ends,
                        // even when the native index itself has not changed.
                        this.apply(machine, catalog)
                        this.catalogs.set(machine.id, catalog)
                    }
                    this.revisions.set(machine.id, response.catalogRevision)
                } catch {
                    // Sleep/offline/index contention is expected. Keep the last
                    // verified list, retry next tick, never remove cached history.
                }
            }
        } finally { this.running = false }
    }

    private apply(machine: Machine, sessions: Extract<ListCodexSessionsRpcResponse, { success: true }>['sessions']): void {
        const store = this.options.store
        const existing = store.sessions.getSessions().filter(session => session.namespace === machine.namespace)
        for (const source of sessions) {
            if (!source.hasUserEvents || !source.cwd || !source.createdAt || typeof source.archived !== 'boolean') continue
            const matches = existing.filter(session => {
                const meta = record(session.metadata)
                return meta.machineId === machine.id && meta.flavor === 'codex' && meta.codexSessionId === source.id
            }).sort((a, b) => Number(this.options.active(b.id)) - Number(this.options.active(a.id)) || a.createdAt - b.createdAt)
            let stored = matches[0]
            if (!stored) {
                stored = store.sessions.getOrCreateSession(`codex-desktop:${machine.id}:${source.id}`, {
                    path: source.cwd, host: machine.metadata?.host ?? '', os: machine.metadata?.platform,
                    machineId: machine.id, flavor: 'codex', name: source.title,
                    codexSessionId: source.id, codexSourceSessionId: source.id,
                    lifecycleState: source.archived ? 'archived' : 'imported',
                    ...(source.archived ? { archivedBy: 'native-desktop' } : {}),
                }, null, machine.namespace)
                existing.push(stored)
            }
            // Always merge the raw stored metadata, not a narrowed client projection.
            let applied = false
            for (let retry = 0; retry < 3; retry++) {
                const current = store.sessions.getSession(stored.id)
                if (!current) throw new Error('Desktop catalog session disappeared')
                const meta = record(current.metadata)
                const previousSource = record(meta.codexDesktop)
                const next: Record<string, unknown> = { ...meta, path: source.cwd, codexDesktop: {
                    sessionId: source.id,
                    title: source.title, archived: source.archived, modifiedAt: source.modifiedAt,
                    createdAt: source.createdAt, hasUserEvents: source.hasUserEvents
                } }
                if (!meta.titleLocked && (!previousSource.title || meta.name === previousSource.title)) next.name = source.title
                if (!this.options.active(current.id) && meta.archivedBy !== 'hub') {
                    if (source.archived) {
                        next.lifecycleState = 'archived'; next.archivedBy = 'native-desktop'
                    } else if (meta.archivedBy === 'native-desktop') {
                        next.lifecycleState = 'imported'; delete next.archivedBy; delete next.archiveReason
                    }
                }
                if (JSON.stringify(meta) === JSON.stringify(next)) { applied = true; break }
                const result = store.sessions.updateSessionMetadata(current.id, next, current.metadataVersion, machine.namespace, { allowUnarchive: true })
                if (result.result === 'success') {
                    this.options.refresh(current.id)
                    if (!this.options.active(current.id) && previousSource.modifiedAt !== source.modifiedAt) {
                        this.options.invalidateHistory?.(current.id)
                    }
                    applied = true; break
                }
                if (result.result !== 'version-mismatch') throw new Error('Desktop catalog metadata update failed')
            }
            // Do not acknowledge the revision until every row was applied.
            if (!applied) throw new Error('Desktop catalog metadata changed concurrently')
        }
    }
}
