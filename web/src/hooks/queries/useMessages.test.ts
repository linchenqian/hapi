import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import { clearMessageWindow } from '@/lib/message-window-store'
import { useMessages } from './useMessages'

const session = 'tail-recovery'
const latest = {
    messages: [],
    page: { direction: 'latest', epoch: 1, hasMore: false, nextBeforeAt: null, nextBeforeSeq: null,
        snapshotHeadAt: null, snapshotHeadSeq: null }
}

async function tick(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

describe('tail recovery while the selected chat stays mounted', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(async () => {
        clearMessageWindow(session)
        await tick(500)
        vi.restoreAllMocks()
        vi.useRealTimers()
    })

    it('backs off through repeated transient failures even if they finish in one frame', async () => {
        const getMessages = vi.fn()
            .mockRejectedValueOnce(new TypeError('Network error'))
            .mockRejectedValueOnce(new ApiError('Unavailable', 503))
            .mockResolvedValueOnce(latest)
        const api = { getMessages } as unknown as ApiClient
        const { unmount, result } = renderHook(() => useMessages(api, session))
        await tick(200)
        expect(getMessages).toHaveBeenCalledTimes(1)
        await tick(2_300)
        expect(getMessages).toHaveBeenCalledTimes(2)
        await tick(4_300)
        expect(getMessages).toHaveBeenCalledTimes(3)
        expect(result.current.warning).toBeNull()
        await tick(35_000)
        expect(getMessages).toHaveBeenCalledTimes(3)
        unmount()
    })

    it('defers a retry while hidden and wakes on visibility change', async () => {
        const getMessages = vi.fn().mockRejectedValueOnce(new TypeError('Network error')).mockResolvedValueOnce(latest)
        const api = { getMessages } as unknown as ApiClient
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        const { unmount } = renderHook(() => useMessages(api, session))
        await tick(300)
        await tick(10_000)
        expect(getMessages).toHaveBeenCalledTimes(1)
        visibility.mockReturnValue('visible')
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        await tick(300)
        expect(getMessages).toHaveBeenCalledTimes(2)
        unmount()
    })

    it('does not repeat permanent failures', async () => {
        const getMessages = vi.fn().mockRejectedValue(new ApiError('Forbidden', 403))
        const api = { getMessages } as unknown as ApiClient
        const { unmount } = renderHook(() => useMessages(api, session))
        await tick(300)
        await tick(60_000)
        expect(getMessages).toHaveBeenCalledTimes(1)
        unmount()
    })
})
