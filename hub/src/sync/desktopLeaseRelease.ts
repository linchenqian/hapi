import type { Session } from '@hapi/protocol/types'

export class DesktopLeaseReleasingError extends Error {}

/** Short admission fence. No input may be accepted between idle proof and exit. */
export class DesktopLeaseReleaseGate {
    private readonly releases = new Map<string, { id: string; until: number }>()
    begin(session: Session, proof: { id: string; pid: number; marker: string }, hasPendingInput: boolean, now = Date.now()): boolean {
        if (!session.active || session.metadata?.flavor !== 'codex' || !session.metadata.codexDesktop
            || session.metadata.startedBy !== 'runner' || session.metadata.hostPid !== proof.pid
            || session.metadata.hostStartMarker !== proof.marker || session.metadata.capabilities?.terminal !== false
            || session.metadata.capabilities.concurrentClients !== true || hasPendingInput) return false
        if (this.isReleasing(session.id, now)) return false
        this.releases.set(session.id, { id: proof.id, until: now + 15_000 })
        return true
    }
    isReleasing(sessionId: string, now = Date.now()): boolean {
        const release = this.releases.get(sessionId)
        if (!release) return false
        if (release.until <= now) { this.releases.delete(sessionId); return false }
        return true
    }
    cancel(sessionId: string, id: string): void {
        if (this.releases.get(sessionId)?.id === id) this.releases.delete(sessionId)
    }
    ended(sessionId: string): void { this.releases.delete(sessionId) }
}
