import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { isCodexSubagentSource } from '@/codex/utils/codexSessionMetadata'
import type { LocalCodexSessionSummary } from './codexSessions'

export type DesktopCatalogRow = LocalCodexSessionSummary & {
    createdAt: number
    archived: boolean
    hasUserEvents: boolean
}

export function catalogRevision(sessions: DesktopCatalogRow[]): string {
    return createHash('sha256').update(JSON.stringify([...sessions].sort((a, b) => a.id.localeCompare(b.id)))).digest('hex')
}

export function catalogRows(rows: Record<string, unknown>[]): DesktopCatalogRow[] {
    return rows.flatMap(row => {
        let source: unknown = row.source
        try { source = JSON.parse(String(source)) } catch { /* Plain 'vscode' / 'exec'. */ }
        if (isCodexSubagentSource(source) || row.has_user_event !== 1) return []
        if (typeof row.id !== 'string' || typeof row.cwd !== 'string' || !row.cwd
            || typeof row.rollout_path !== 'string' || !row.rollout_path) return []
        const title = typeof row.display_title === 'string' ? row.display_title.trim().slice(0, 255) : ''
        const modifiedAt = Number(row.modified_ms)
        const createdAt = Number(row.created_ms)
        if (!Number.isSafeInteger(modifiedAt) || !Number.isSafeInteger(createdAt) || createdAt <= 0 || modifiedAt <= 0) return []
        return [{ id: row.id, title: title || row.id.slice(0, 8), cwd: row.cwd, file: row.rollout_path,
            modifiedAt, createdAt, archived: row.archived === 1, hasUserEvents: true }]
    })
}

/** Native SQLite index only: never open rollout JSONL or copy transcript text. */
export async function readCodexDesktopCatalog(home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')): Promise<DesktopCatalogRow[]> {
    let names: string[]
    try { names = readdirSync(home) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
    }
    const files = names.filter(name => /^state_\d+\.sqlite$/.test(name))
        .sort((a, b) => Number(b.match(/\d+/)![0]) - Number(a.match(/\d+/)![0]))
    if (!files.length) return []
    const { Database } = await import('bun:sqlite')
    const db = new Database(join(home, files[0]), { readonly: true })
    try {
        db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250')
        const columns = new Set((db.query('PRAGMA table_info(threads)').all() as { name: string }[]).map(row => row.name))
        for (const column of ['id', 'cwd', 'rollout_path', 'title', 'source', 'created_at', 'updated_at', 'archived', 'has_user_event']) {
            if (!columns.has(column)) throw new Error('Unsupported native Codex session index schema')
        }
        const title = columns.has('name') ? "COALESCE(NULLIF(TRIM(name), ''), title)" : 'title'
        const created = columns.has('created_at_ms') ? 'COALESCE(created_at_ms, created_at * 1000)' : 'created_at * 1000'
        const updated = columns.has('updated_at_ms') ? 'COALESCE(updated_at_ms, updated_at * 1000)' : 'updated_at * 1000'
        // Desktop versions can leave has_user_event at zero even for real chats.
        // Test presence in the index, without fetching any prompt/preview text.
        const content = ['has_user_event != 0',
            ...(columns.has('first_user_message') ? ['length(first_user_message) > 0'] : []),
            ...(columns.has('preview') ? ['length(preview) > 0'] : [])].join(' OR ')
        return catalogRows(db.query(`SELECT id, cwd, rollout_path, source, archived,
            CASE WHEN ${content} THEN 1 ELSE 0 END AS has_user_event,
            ${title} AS display_title, ${created} AS created_ms, ${updated} AS modified_ms
            FROM threads WHERE ${content}`).all() as Record<string, unknown>[])
    } finally { db.close() }
}
