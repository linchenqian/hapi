import type { ApiClient } from '@/api/client'

/** Only a known writer conflict may offer one explicitly confirmed retry.
 * Resume happens before send; draft text/uploads have not been submitted yet. */
export async function resumeDesktopSession(
    api: Pick<ApiClient, 'resumeSession'>,
    sessionId: string,
    permissionMode: string | undefined,
    confirmTakeover: () => boolean | Promise<boolean>
): Promise<string> {
    try { return await api.resumeSession(sessionId, { permissionMode }) }
    catch (error) {
        if (!(error instanceof Error) || !error.message.includes('CODEX_DESKTOP_WRITER_CONFLICT') || !await confirmTakeover()) throw error
        return await api.resumeSession(sessionId, { permissionMode, forceDesktopTakeover: true })
    }
}
