import { describe, expect, it, spyOn } from 'bun:test'
import { Hono } from 'hono'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import type { RpcGateway } from './rpcGateway'
import { createMessagesRoutes } from '../web/routes/messages'
import type { WebAppEnv } from '../web/middleware/auth'
import type { MessagesResponse } from '@hapi/protocol/apiTypes'

function fixture() {
    const store = new Store(':memory:')
    const io = { of: () => ({ adapter: { rooms: new Map() }, to: () => ({ emit() {} }) }) }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    const session = engine.getOrCreateSession('desktop-history', { host: 'mac', path: '/workspace', flavor: 'codex',
        machineId: 'mac', codexSessionId: '11111111-1111-4111-8111-111111111111', codexSourceSessionId: '11111111-1111-4111-8111-111111111111',
        codexDesktop: { title: 'Test', archived: false, modifiedAt: 2000, createdAt: 1000, hasUserEvents: true },
        lifecycleState: 'imported' }, null, 'default')
    const machine = engine.getOrCreateMachine('mac', { host: 'mac', platform: 'darwin', happyCliVersion: 'test', capabilities: ['read-codex-history-page'] }, null, 'default')
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
    app.route('/api', createMessagesRoutes(() => engine))
    return { store, engine, session, machine, app }
}

describe('GET native history through the ordinary production message API', () => {
    it('loads history without resuming execution or persisting native rows, and preserves queued HAPI inputs', async () => {
        const f = fixture(); f.machine.active = true
        const gateway = (f.engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
        const read = spyOn(gateway, 'readCodexHistoryPage').mockResolvedValue({ success: true, epoch: 10000000000, hasMore: false, beforeByte: 100,
            messages: [{ offset: 100, at: 1000, role: 'assistant', text: 'read-only answer' }] })
        const queued = f.store.messages.addMessage(f.session.id, { role: 'user', content: { type: 'text', text: 'scheduled input' } }, 'queued-input')
        try {
            const response = await f.app.request(`/api/sessions/${f.session.id}/messages?limit=20`)
            expect(response.status).toBe(200)
            const body = await response.json() as MessagesResponse
            expect(body.messages).toHaveLength(2)
            expect(body.messages[0]).toMatchObject({ localId: null, invokedAt: 1000 })
            expect(body.messages[1]).toMatchObject({ id: queued.id, localId: 'queued-input', invokedAt: null })
            expect(read).toHaveBeenCalledTimes(1)
            expect(f.engine.getSession(f.session.id)?.active).toBe(false)
            expect(f.store.messages.getMessages(f.session.id)).toHaveLength(1)
        } finally { read.mockRestore(); f.engine.stop(); f.store.close() }
    })
    it('reports temporary unavailability rather than erasing a new desktop history window with an empty page', async () => {
        const f = fixture()
        try {
            const response = await f.app.request(`/api/sessions/${f.session.id}/messages?limit=20`)
            expect(response.status).toBe(503)
            expect(await response.json()).toMatchObject({ code: 'native_history_unavailable' })
            expect(f.store.messages.getMessages(f.session.id)).toHaveLength(0)
        } finally { f.engine.stop(); f.store.close() }
    })
})
