import type { Session, Machine } from '@hapi/protocol/types'
import type { MessagesResponse, ReadCodexHistoryPageRequest, ReadCodexHistoryPageResponse } from '@hapi/protocol/apiTypes'
import { MACHINE_CAPABILITIES } from '@hapi/protocol/runnerCapabilities'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'

export type HistoryPageOptions = { limit: number; before?: { at: number; seq: number } | null;
    after?: { at: number; seq: number } | null; until?: { at: number; seq: number } | null; epoch?: number | null }

export function isNativeDesktopHistory(session: Session | undefined): boolean {
    const meta = session?.metadata
    return Boolean(session && !session.active && session.namespace === 'default' && meta?.codexDesktop && meta.flavor === 'codex'
        && meta.codexSessionId && meta.codexSessionId === (meta.codexDesktop.sessionId ?? meta.codexSourceSessionId) && meta.machineId)
}

export class NativeHistoryUnavailable extends Error {
    constructor() { super('Desktop history is temporarily unavailable. Keep the computer and HAPI Runner online; viewing does not require resuming the session.') }
}

/** Read-through view, separate from HAPI execution/history storage. No writes or resume RPCs. */
export class CodexHistoryView {
    private readonly cache = new Map<string, { page: MessagesResponse; at: number; bytes: number }>()
    private bytes = 0
    private readonly pending = new Map<string, Promise<MessagesResponse | null>>()
    private readonly viewed = new Set<string>()

    constructor(private readonly options: {
        session: (id: string) => Session | undefined
        machine: (id: string) => Machine | undefined
        read: (machineId: string, request: ReadCodexHistoryPageRequest) => Promise<ReadCodexHistoryPageResponse>
    }) {}

    invalidate(id: string): boolean {
        for (const [key, value] of this.cache) {
            if (key.startsWith(id + ':')) value.at = 0
        }
        return this.viewed.has(id)
    }

    async getPage(id: string, options: HistoryPageOptions): Promise<MessagesResponse | null> {
        const session = this.options.session(id)
        const meta = session?.metadata
        if (!isNativeDesktopHistory(session) || !meta?.machineId || !meta.codexSessionId) return null
        const machine = this.options.machine(meta.machineId)
        const key = `${id}:${meta.codexSessionId}:${options.before?.seq ?? 'latest'}:${options.limit}`
        const cached = this.cache.get(key)
        if (cached && (Date.now() - cached.at < 2000 || !machine?.active)) {
            return { ...cached.page, page: { ...cached.page.page, reset: Boolean(options.after) } }
        }
        if (!machine?.active || machine.namespace !== session?.namespace
            || !machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.CodexHistoryRead)) return null
        const existing = this.pending.get(key)
        if (existing) return existing
        const work = this.read(id, key, meta.machineId, meta.codexSessionId, options)
        this.pending.set(key, work)
        try { return await work ?? cached?.page ?? null } finally { this.pending.delete(key) }
    }

    private async read(id: string, key: string, machineId: string, nativeId: string, options: HistoryPageOptions): Promise<MessagesResponse | null> {
        try {
            let beforeByte = options.before ? Math.max(0, options.before.seq - 1) : undefined
            let response: Extract<ReadCodexHistoryPageResponse, { success: true }> | undefined
            // Skip tool-only regions on the server so every supported client
            // can page history without the empty-page/invisible-trace trap.
            for (let scan = 0; scan < 256; scan++) {
                const page = await this.options.read(machineId, { sessionId: nativeId, beforeByte, limit: options.limit })
                if (!page.success) return null
                response = page
                if (page.messages.length || !page.hasMore) break
                if (beforeByte !== undefined && page.beforeByte >= beforeByte) throw new Error('Native cursor did not advance')
                beforeByte = page.beforeByte
            }
            if (!response || (!response.messages.length && response.hasMore)) return null
            // A session can become active or fork while a read is in flight.
            const current = this.options.session(id)
            if (!current || current.active || current.metadata?.codexSessionId !== nativeId) return null
            const messages = response.messages.map(row => {
                const messageId = `native-codex-${nativeId}-${row.offset}`
                return { id: messageId, seq: row.offset + 1, localId: null,
                    createdAt: row.at, invokedAt: row.at, scheduledAt: null,
                    content: row.role === 'user'
                        ? { role: 'user', content: { type: 'text', text: row.text }, meta: { sentFrom: 'cli' } }
                        : { role: 'agent', content: { type: AGENT_MESSAGE_PAYLOAD_TYPE,
                            data: { type: 'message', message: row.text, id: messageId } }, meta: { sentFrom: 'cli' } }
                }
            }).sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq)
            const first = messages[0], last = messages[messages.length - 1]
            const result: MessagesResponse = { messages, page: {
                direction: options.before ? 'before' : 'latest', limit: options.limit,
                epoch: response.epoch, reset: Boolean(options.after),
                nextBeforeSeq: first?.seq ?? null, nextBeforeAt: first?.createdAt ?? null,
                nextAfterSeq: null, nextAfterAt: null,
                snapshotHeadSeq: last?.seq ?? null, snapshotHeadAt: last?.createdAt ?? null,
                hasMore: response.hasMore
            } }
            const bytes = Buffer.byteLength(JSON.stringify(result))
            const old = this.cache.get(key)
            if (old) this.bytes -= old.bytes
            this.cache.delete(key)
            this.cache.set(key, { page: result, at: Date.now(), bytes }); this.bytes += bytes
            while (this.cache.size > 128 || this.bytes > 16 * 1024 * 1024) {
                const oldest = this.cache.keys().next().value!
                this.bytes -= this.cache.get(oldest)!.bytes; this.cache.delete(oldest)
            }
            this.viewed.add(id)
            if (this.viewed.size > 256) this.viewed.delete(this.viewed.values().next().value!)
            return result
        } catch { return null }
    }
}
