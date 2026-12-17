import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const readCatalog = vi.hoisted(() => vi.fn())
vi.mock('./codexDesktopCatalog', () => ({ readCodexDesktopCatalog: readCatalog, catalogRevision: vi.fn() }))
import { ApiMachineClient } from '../../api/apiMachine'
import type { Machine } from '../../api/types'

const id = '11111111-1111-4111-8111-111111111111'
const temps: string[] = []
const previousHome = process.env.CODEX_HOME
afterEach(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
    readCatalog.mockReset()
})

describe('native history machine RPC authorization', () => {
    it('reads only the indexed allowed conversation, rejects foreign roots and ignores client-supplied filenames', async () => {
        const home = mkdtempSync(join(tmpdir(), 'hapi-history-rpc-')); temps.push(home)
        const workspace = join(home, 'workspace'); mkdirSync(workspace)
        const outside = join(home, 'outside'); mkdirSync(outside)
        const sessions = join(home, 'sessions'); mkdirSync(sessions)
        const file = join(sessions, 'native.jsonl')
        const original = JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n'
            + JSON.stringify({ type: 'response_item', timestamp: '2026-10-30T10:00:00Z', payload: {
                type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'read-only answer' }] } }) + '\n'
        writeFileSync(file, original); process.env.CODEX_HOME = home
        const source = { id, file, cwd: workspace, title: 'Test', createdAt: 1000, modifiedAt: 2000, hasUserEvents: true, archived: false }
        readCatalog.mockResolvedValue([source])
        const client = new ApiMachineClient('test-token', { id: 'mac' } as Machine, [workspace])
        const manager = (client as unknown as { rpcHandlerManager: { handleRequest: (args: { method: string; params: string }) => Promise<string> } }).rpcHandlerManager
        const call = async (sessionId: string) => JSON.parse(await manager.handleRequest({ method: 'mac:read-codex-history-page',
            params: JSON.stringify({ sessionId, limit: 20, file: '/etc/passwd' }) }))
        try {
            expect(await call(id)).toMatchObject({ success: true, messages: [{ text: 'read-only answer' }] })
            readCatalog.mockResolvedValue([{ ...source, cwd: outside }])
            expect(await call(id)).toEqual({ success: false, error: 'Native history is not available within workspace roots' })
            expect(await call('../../other')).toEqual({ success: false, error: 'Invalid native history request' })
            expect(readFileSync(file, 'utf8')).toBe(original)
        } finally { client.shutdown() }
    })
})
