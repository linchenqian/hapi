import { describe, expect, it, spyOn } from 'bun:test'
import { Store } from '../store'
import { CodexDesktopListSync } from './codexDesktopListSync'
import { SessionCache } from './sessionCache'
import { EventPublisher } from './eventPublisher'
import type { Machine } from '@hapi/protocol/types'
import type { ListCodexSessionsRpcResponse } from '@hapi/protocol/apiTypes'

const source = (extra = {}) => ({ id: 'native-1', title: 'Desktop title', cwd: '/workspace', file: '/native/one.jsonl',
    createdAt: 1000, modifiedAt: 2000, archived: false, hasUserEvents: true, ...extra })
function fixture(enabled = true) {
    const store = new Store(':memory:')
    const events: unknown[] = []
    const cache = new SessionCache(store, new EventPublisher({ broadcast: (e: unknown) => events.push(e) } as never, () => 'default'))
    const machine = { id: 'machine', namespace: 'default', active: true,
        metadata: { host: 'mac', platform: 'darwin', capabilities: ['codex-desktop-catalog'] } } as Machine
    let result: ListCodexSessionsRpcResponse = { success: true, catalogRevision: 'one', sessions: [source()] }
    let calls = 0
    const revisions: (string | undefined)[] = []
    const sync = new CodexDesktopListSync({ store, enabled, machines: () => [machine],
        read: async (_id, revision) => { calls++; revisions.push(revision); return result },
        active: id => cache.getSession(id)?.active === true, refresh: id => cache.refreshSession(id) })
    return { store, cache, sync, machine, events, revisions, calls: () => calls,
        respond: (r: ListCodexSessionsRpcResponse) => { result = r } }
}

describe('desktop catalog sync', () => {
    it('creates one visible inactive row, no messages, and does not start an execution', async () => {
        const f = fixture(); await f.sync.tick(0)
        const [stored] = f.store.sessions.getSessions()
        expect(f.store.sessions.getSessions()).toHaveLength(1)
        expect(f.cache.getSession(stored.id)).toMatchObject({ active: false, hasConversationContent: true,
            createdAt: 1000, metadata: { codexSessionId: 'native-1', path: '/workspace' } })
        expect(f.store.messages.getMessages(stored.id, 100)).toHaveLength(0)
        const version = stored.metadataVersion
        await f.sync.tick(30_000)
        expect(f.store.sessions.getSessions()).toHaveLength(1)
        expect(f.store.sessions.getSession(stored.id)?.metadataVersion).toBe(version)
    })
    it('reuses imported identity and preserves raw fields, manual title, pin and archive', async () => {
        const f = fixture()
        const old = f.store.sessions.getOrCreateSession('original-import', { path: '/workspace', host: 'mac', machineId: 'machine',
            flavor: 'codex', codexSessionId: 'native-1', name: 'My title', titleLocked: true,
            lifecycleState: 'archived', archivedBy: 'hub', customField: 'preserve' }, null, 'default')
        f.store.sessions.setSessionPinMode(old.id, 'global', 'default')
        f.store.sessions.updateSessionMetadata(old.id, old.metadata, old.metadataVersion, 'default', { titleLocked: true, allowTitleUpdate: true })
        await f.sync.tick(0)
        expect(f.store.sessions.getSessions()).toHaveLength(1)
        const stored = f.store.sessions.getSession(old.id)!
        expect(stored.globalPinned).toBe(true)
        expect(stored.metadata).toMatchObject({ name: 'My title', lifecycleState: 'archived', archivedBy: 'hub', customField: 'preserve' })
    })
    it('follows native rename, archive and unarchive without deleting history', async () => {
        const f = fixture(); await f.sync.tick(0)
        const [old] = f.store.sessions.getSessions()
        f.store.messages.addMessage(old.id, { role: 'user', content: { type: 'text', text: 'original' } })
        f.respond({ success: true, catalogRevision: 'two', sessions: [source({ title: 'Renamed', archived: true })] })
        await f.sync.tick(30_000)
        expect(f.store.sessions.getSession(old.id)?.metadata).toMatchObject({ name: 'Renamed', lifecycleState: 'archived', archivedBy: 'native-desktop' })
        f.respond({ success: true, catalogRevision: 'three', sessions: [source({ title: 'Renamed' })] })
        await f.sync.tick(60_000)
        expect(f.store.sessions.getSession(old.id)?.metadata).toMatchObject({ lifecycleState: 'imported' })
        expect(f.store.messages.getMessages(old.id, 10)).toHaveLength(1)
    })
    it('preserves the catalog during sparse live CLI metadata updates', async () => {
        const f = fixture(); await f.sync.tick(0)
        const [old] = f.store.sessions.getSessions()
        f.store.sessions.updateSessionMetadata(old.id, { path: '/workspace', host: 'mac', lifecycleState: 'running' }, old.metadataVersion, 'default')
        expect(f.store.sessions.getSession(old.id)?.metadata).toHaveProperty('codexDesktop')
    })
    it('defers native archive while active and reconciles it after execution ends on an unchanged revision', async () => {
        const f = fixture(); await f.sync.tick(0)
        const [old] = f.store.sessions.getSessions()
        f.cache.getSession(old.id)!.active = true
        f.respond({ success: true, catalogRevision: 'two', sessions: [source({ archived: true })] })
        await f.sync.tick(30_000)
        expect(f.store.sessions.getSession(old.id)?.metadata).toMatchObject({ lifecycleState: 'imported' })
        f.cache.getSession(old.id)!.active = false
        f.respond({ success: true, catalogRevision: 'two', unchanged: true, sessions: [] })
        await f.sync.tick(60_000)
        expect(f.store.sessions.getSession(old.id)?.metadata).toMatchObject({ lifecycleState: 'archived', archivedBy: 'native-desktop' })
    })
    it('does not acknowledge a revision when concurrent metadata updates exhaust retries', async () => {
        const f = fixture(); await f.sync.tick(0)
        const [old] = f.store.sessions.getSessions()
        f.respond({ success: true, catalogRevision: 'two', sessions: [source({ title: 'Renamed' })] })
        const update = spyOn(f.store.sessions, 'updateSessionMetadata').mockReturnValue({ result: 'version-mismatch', version: old.metadataVersion, value: old.metadata })
        await f.sync.tick(30_000)
        update.mockRestore()
        await f.sync.tick(60_000)
        expect(f.revisions).toEqual([undefined, 'one', 'one'])
        expect(f.store.sessions.getSession(old.id)?.metadata).toMatchObject({ name: 'Renamed' })
    })
    it('uses revision deltas and skips offline, unupgraded or other-namespace machines', async () => {
        const f = fixture(); await f.sync.tick(0); await f.sync.tick(1000)
        expect(f.calls()).toBe(1)
        f.respond({ success: true, unchanged: true, catalogRevision: 'one', sessions: [] })
        await f.sync.tick(30_000)
        expect(f.revisions).toEqual([undefined, 'one'])
        expect(f.store.sessions.getSessions()).toHaveLength(1)
        f.machine.active = false; await f.sync.tick(60_000)
        f.machine.active = true; f.machine.metadata!.capabilities = []; await f.sync.tick(90_000)
        f.machine.metadata!.capabilities = ['codex-desktop-catalog']; f.machine.namespace = 'other'; await f.sync.tick(120_000)
        expect(f.calls()).toBe(2)
    })
    it('retains the last list on errors, missing source entries and sleep, and can be disabled', async () => {
        const f = fixture(); await f.sync.tick(0)
        f.respond({ success: false, error: 'temporarily unavailable' }); await f.sync.tick(30_000)
        f.respond({ success: true, catalogRevision: 'empty', sessions: [] }); await f.sync.tick(60_000)
        expect(f.store.sessions.getSessions()).toHaveLength(1)
        f.sync.stop(); await f.sync.tick(90_000); expect(f.calls()).toBe(3)
        const off = fixture(false); await off.sync.tick(0); expect(off.calls()).toBe(0)
    })
})
