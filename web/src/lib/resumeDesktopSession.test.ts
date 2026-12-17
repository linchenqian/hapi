import { describe, expect, it, vi } from 'vitest'
import { resumeDesktopSession } from './resumeDesktopSession'

describe('desktop resume confirmation', () => {
    it('never asks or sends a takeover on an ordinary resume', async () => {
        const api = { resumeSession: vi.fn().mockResolvedValue('same') }; const confirm = vi.fn()
        expect(await resumeDesktopSession(api, 'same', 'default', confirm)).toBe('same')
        expect(confirm).not.toHaveBeenCalled(); expect(api.resumeSession).toHaveBeenCalledTimes(1)
    })
    it('retries once, only after explicit consent, preserving session and permissions', async () => {
        const api = { resumeSession: vi.fn().mockRejectedValueOnce(new Error('CODEX_DESKTOP_WRITER_CONFLICT')).mockResolvedValue('same') }
        const confirm = vi.fn(() => true)
        expect(await resumeDesktopSession(api, 'same', 'read-only', confirm)).toBe('same')
        expect(confirm).toHaveBeenCalledOnce()
        expect(api.resumeSession.mock.calls).toEqual([['same', { permissionMode: 'read-only' }], ['same', { permissionMode: 'read-only', forceDesktopTakeover: true }]])
    })
    it('cancel and unrelated/unknown transport failures never retry', async () => {
        for (const [message, consent] of [['CODEX_DESKTOP_WRITER_CONFLICT', false], ['timeout', true]] as const) {
            const error = new Error(message); const api = { resumeSession: vi.fn().mockRejectedValue(error) }
            await expect(resumeDesktopSession(api, 'same', undefined, () => consent)).rejects.toBe(error)
            expect(api.resumeSession).toHaveBeenCalledTimes(1)
        }
    })
    it('a failed confirmed takeover cannot automatically force again', async () => {
        const api = { resumeSession: vi.fn().mockRejectedValue(new Error('CODEX_DESKTOP_WRITER_CONFLICT')) }
        const confirm = vi.fn(() => true)
        await expect(resumeDesktopSession(api, 'same', undefined, confirm)).rejects.toThrow()
        expect(confirm).toHaveBeenCalledOnce(); expect(api.resumeSession).toHaveBeenCalledTimes(2)
    })
})
