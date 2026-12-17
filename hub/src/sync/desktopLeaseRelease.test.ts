import { describe, expect, it, spyOn } from 'bun:test'
import { DesktopLeaseReleaseGate, DesktopLeaseReleasingError } from './desktopLeaseRelease'
import { Store } from '../store'
import { SyncEngine } from './syncEngine'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Hono } from 'hono'
import { createMessagesRoutes } from '../web/routes/messages'
import type { WebAppEnv } from '../web/middleware/auth'
import type { RpcGateway } from './rpcGateway'

function fixture() {
    const store = new Store(':memory:')
    const io = { of: () => ({ adapter: { rooms: new Map() }, to: () => ({ emit() {} }) }) }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    const session = engine.getOrCreateSession('desktop-lease-test', { host: 'mac', path: '/workspace', flavor: 'codex',
        startedBy: 'runner', hostPid: 123, hostStartMarker: 'generation', machineId: 'mac', codexSessionId: '11111111-1111-4111-8111-111111111111',
        capabilities: { terminal: false, concurrentClients: true },
        codexDesktop: { title: 'Test', archived: false, modifiedAt: 2, createdAt: 1, hasUserEvents: true } }, null, 'default')
    session.active = true
    const proof = { id: '11111111-1111-4111-8111-111111111111', pid: 123, marker: 'generation' }
    return { store, engine, session, proof }
}
describe('desktop lease release admission', () => {
    it('passes a fresh one-shot grant only for explicit force, on the original capable machine', async () => {
        const f = fixture(); f.session.active = false
        const machine = f.engine.getOrCreateMachine('mac', { host: 'mac', platform: 'darwin', happyCliVersion: 'test', capabilities: ['codex-desktop-handoff'] }, null, 'default')
        machine.active = true
        const gateway = (f.engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
        const spawn = spyOn(gateway, 'spawnSession').mockResolvedValue({ type: 'error', message: 'Controlled pre-start test failure' })
        try {
            await f.engine.resumeSession(f.session.id, 'default')
            expect(spawn).toHaveBeenCalledTimes(1); expect(spawn.mock.calls[0][18]).toEqual({})
            await f.engine.resumeSession(f.session.id, 'default', { forceDesktopTakeover: true })
            const grant = spawn.mock.calls[1][18]?.takeover
            expect(grant?.id).toMatch(/^[a-f0-9-]{36}$/); expect(grant!.expiresAt).toBeGreaterThan(Date.now())
            expect(spawn.mock.calls[1][0]).toBe('mac')
            await f.engine.resumeSession(f.session.id, 'default', { forceDesktopTakeover: true })
            expect(spawn.mock.calls[2][18]?.takeover?.id).not.toBe(grant?.id)
            await f.engine.resumeSession(f.session.id, 'other', { forceDesktopTakeover: true })
            expect(spawn).toHaveBeenCalledTimes(3)
            machine.metadata!.capabilities = []
            expect(await f.engine.resumeSession(f.session.id, 'default', { forceDesktopTakeover: true })).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(spawn).toHaveBeenCalledTimes(3)
        } finally { spawn.mockRestore(); f.engine.stop(); f.store.close() }
    })
    it('fails closed on pending input including scheduled and uncertain input', () => {
        for (const scheduledAt of [null, Date.now() + 60_000]) {
            const f = fixture()
            try {
                f.store.messages.addMessage(f.session.id, { role: 'user', content: { type: 'text', text: 'next input' } }, 'pending', scheduledAt)
                expect(f.engine.beginDesktopIdleRelease(f.session, f.proof)).toBe(false)
                expect(f.engine.desktopLeaseRelease.isReleasing(f.session.id)).toBe(false)
            } finally { f.engine.stop(); f.store.close() }
        }
    })
    it('fences REST sends without storing or consuming the draft, then allows a canceled release', async () => {
        const f = fixture()
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => { c.set('namespace', 'default'); await next() })
        app.route('/api', createMessagesRoutes(() => f.engine))
        try {
            expect(f.engine.beginDesktopIdleRelease(f.session, f.proof)).toBe(true)
            const response = await app.request(`/api/sessions/${f.session.id}/messages`, { method: 'POST',
                headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'keep my draft', localId: 'draft' }) })
            expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ code: 'session_inactive' })
            expect(f.store.messages.getMessages(f.session.id)).toHaveLength(0)
            await expect(f.engine.sendMessage(f.session.id, { text: 'non-REST path' })).rejects.toBeInstanceOf(DesktopLeaseReleasingError)
            f.engine.desktopLeaseRelease.cancel(f.session.id, 'wrong')
            expect(f.engine.desktopLeaseRelease.isReleasing(f.session.id)).toBe(true)
            f.engine.desktopLeaseRelease.cancel(f.session.id, f.proof.id)
            expect(f.engine.desktopLeaseRelease.isReleasing(f.session.id)).toBe(false)
        } finally { f.engine.stop(); f.store.close() }
    })
    it('requires the same live Runner process generation and expires stalled fences', () => {
        const f = fixture(); const gate = new DesktopLeaseReleaseGate()
        try {
            expect(gate.begin(f.session, { ...f.proof, pid: 124 }, false, 100)).toBe(false)
            expect(gate.begin(f.session, { ...f.proof, marker: 'reused-pid' }, false, 100)).toBe(false)
            expect(gate.begin({ ...f.session, metadata: { ...f.session.metadata!, startedBy: 'terminal' } }, f.proof, false, 100)).toBe(false)
            expect(gate.begin(f.session, f.proof, false, 100)).toBe(true)
            expect(gate.isReleasing(f.session.id, 15_099)).toBe(true)
            expect(gate.isReleasing(f.session.id, 15_100)).toBe(false)
        } finally { f.engine.stop(); f.store.close() }
    })
})
