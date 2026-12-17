import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ReconnectingBanner } from './ReconnectingBanner'

describe('ReconnectingBanner', () => {
    it('shows whenever the hub SSE connection is reconnecting', () => {
        render(<I18nProvider><ReconnectingBanner isReconnecting reason="error" /></I18nProvider>)

        expect(screen.getByText(/reconnecting/i)).toBeInTheDocument()
    })

    it('stays hidden while connected', () => {
        render(<I18nProvider><ReconnectingBanner isReconnecting={false} /></I18nProvider>)

        expect(screen.queryByText(/reconnecting/i)).toBeNull()
    })

    it('keeps transport details out of the message and offers an in-place retry', () => {
        const retry = vi.fn()
        render(<I18nProvider><ReconnectingBanner isReconnecting reason="closed" onRetry={retry} /></I18nProvider>)
        expect(screen.getByRole('status')).toHaveAttribute('title', 'stream closed')
        expect(screen.queryByText(/stream closed/i)).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: /retry/i }))
        expect(retry).toHaveBeenCalledTimes(1)
    })
})
