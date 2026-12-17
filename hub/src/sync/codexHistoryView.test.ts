import { describe, expect, it } from 'bun:test'
import { CodexHistoryView } from './codexHistoryView'
import type { Machine, Session } from '@hapi/protocol/types'
import type { ReadCodexHistoryPageResponse } from '@hapi/protocol/apiTypes'

function fixture() {
    const session = { id: 'hapi', namespace: 'default', active: false, metadata: { flavor: 'codex', machineId: 'mac',
        codexSessionId: 'native', codexSourceSessionId: 'native', codexDesktop: { hasUserEvents: true } } } as Session
    const machine = { id: 'mac', active: true, namespace: 'default', metadata: { capabilities: ['read-codex-history-page'] } } as Machine
    let result: ReadCodexHistoryPageResponse = { success: true, epoch: 999, beforeByte: 100, hasMore: true,
        messages: [{ offset: 100, at: 1000, role: 'user', text: 'question' }, { offset: 200, at: 2000, role: 'assistant', text: 'answer' }] }
    const calls: unknown[] = []
    const view = new CodexHistoryView({ session: () => session, machine: () => machine,
        read: async (_id, request) => { calls.push(request); return result } })
    return { session, machine, view, calls, respond: (response: ReadCodexHistoryPageResponse) => { result = response } }
}

describe('native read-through history (never resumes execution)', () => {
    it('serves inactive desktop history with original times and never queues user rows', async () => {
        const f = fixture()
        const page = await f.view.getPage('hapi', { limit: 20 })
        expect(page?.messages.map(row => [row.seq, row.createdAt, row.invokedAt, row.localId])).toEqual([[101, 1000, 1000, null], [201, 2000, 2000, null]])
        expect(page?.page).toMatchObject({ direction: 'latest', epoch: 999, nextBeforeSeq: 101, hasMore: true })
        expect(f.session.active).toBe(false)
        expect(f.calls).toEqual([{ sessionId: 'native', beforeByte: undefined, limit: 20 }])
    })
    it('translates older cursors, deduplicates concurrent reads and resets forward Hub windows', async () => {
        const f = fixture()
        const [a, b] = await Promise.all([f.view.getPage('hapi', { limit: 20 }), f.view.getPage('hapi', { limit: 20 })])
        expect(a).toEqual(b); expect(f.calls).toHaveLength(1)
        expect((await f.view.getPage('hapi', { limit: 20, after: { seq: 3, at: 123 }, epoch: 1 }))?.page.reset).toBe(true)
        await f.view.getPage('hapi', { limit: 20, before: { seq: 101, at: 1000 } })
        expect(f.calls[1]).toMatchObject({ beforeByte: 100 })
    })
    it('keeps execution, forks and namespace boundaries separate from the read-only view', async () => {
        const f = fixture(); f.session.active = true
        expect(await f.view.getPage('hapi', { limit: 20 })).toBeNull()
        f.session.active = false; f.session.metadata!.codexSessionId = 'forked'
        expect(await f.view.getPage('hapi', { limit: 20 })).toBeNull()
        f.session.metadata!.codexSessionId = 'native'; f.session.namespace = 'other'
        expect(await f.view.getPage('hapi', { limit: 20 })).toBeNull()
        expect(f.calls).toHaveLength(0)
    })
    it('keeps cached history available during sleep and invalidates only histories that were opened', async () => {
        const f = fixture()
        const page = await f.view.getPage('hapi', { limit: 20 })
        f.machine.active = false
        expect(await f.view.getPage('hapi', { limit: 20 })).toEqual(page)
        expect(f.view.invalidate('unopened')).toBe(false)
        expect(f.view.invalidate('hapi')).toBe(true)
        expect(await f.view.getPage('hapi', { limit: 20 })).toEqual(page)
        f.machine.active = true
        await f.view.getPage('hapi', { limit: 20 })
        expect(f.calls).toHaveLength(2)
    })
    it('skips empty tool-only pages without exposing a false end of history', async () => {
        const f = fixture()
        const read = new CodexHistoryView({ session: () => f.session, machine: () => f.machine,
            read: async (_id, request) => request.beforeByte === undefined
                ? { success: true, epoch: 999, messages: [], beforeByte: 500, hasMore: true }
                : { success: true, epoch: 999, messages: [{ offset: 100, at: 1000, role: 'user', text: 'older' }], beforeByte: 100, hasMore: false } })
        const page = await read.getPage('hapi', { limit: 20 })
        expect(page?.messages).toHaveLength(1)
        expect(page?.page.hasMore).toBe(false)
    })
})
