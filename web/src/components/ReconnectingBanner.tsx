import { useTranslation } from '@/lib/use-translation'

function getReasonLabel(reason: string, t: (key: string) => string): string {
    if (reason === 'heartbeat-timeout') {
        return t('reconnecting.reason.heartbeatTimeout')
    }
    if (reason === 'visibility-recovery') {
        return t('reconnecting.reason.visibilityRecovery')
    }
    if (reason === 'connect-timeout') {
        return t('reconnecting.reason.connectTimeout')
    }
    if (reason === 'transport-error') {
        return t('reconnecting.reason.transportError')
    }
    if (reason === 'closed') {
        return t('reconnecting.reason.closed')
    }
    if (reason === 'error') {
        return t('reconnecting.reason.error')
    }
    return reason
}

export function ReconnectingBanner({
    isReconnecting,
    reason,
    onRetry
}: {
    isReconnecting: boolean
    reason?: string | null
    onRetry?: () => void
}) {
    const { t } = useTranslation()
    const reasonLabel = reason ? getReasonLabel(reason, t) : null

    if (!isReconnecting) {
        return null
    }

    return (
        <div className="fixed top-0 left-0 right-0 bg-[var(--app-banner-bg)] text-[var(--app-banner-text)] pb-1 pt-[calc(env(safe-area-inset-top)+0.25rem)] text-xs font-medium z-50 flex items-center justify-center gap-2 border-b border-[var(--app-divider)]">
            <span aria-hidden="true" className="motion-safe:animate-spin h-3 w-3 border-2 border-current border-t-transparent rounded-full" />
            <span role="status" title={reasonLabel ?? undefined}>{t('reconnecting.message')}</span>
            {onRetry ? (
                <button type="button" className="px-2 py-1.5 underline underline-offset-2" onClick={onRetry}>
                    {t('button.retry')}
                </button>
            ) : null}
        </div>
    )
}
