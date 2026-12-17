import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { catalogRows, catalogRevision } from './codexDesktopCatalog'

const row = (extra: Record<string, unknown> = {}) => ({
    id: 'native-1', cwd: '/workspace', rollout_path: '/native/one.jsonl', source: 'vscode',
    display_title: 'Native title', created_ms: 1000, modified_ms: 2000, archived: 0, has_user_event: 1, ...extra
})

describe('native desktop metadata catalog', () => {
    it('reads the real SQLite index including desktop chats with legacy has_user_event=0', () => {
        const home = mkdtempSync(join(tmpdir(), 'hapi-catalog-sqlite-'))
        try {
            const code = `
                import { Database } from 'bun:sqlite';
                import { readCodexDesktopCatalog } from ${JSON.stringify(resolve('src/modules/common/codexDesktopCatalog.ts'))};
                const db = new Database(${JSON.stringify(join(home, 'state_5.sqlite'))});
                db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, title TEXT, name TEXT, source TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER, has_user_event INTEGER, first_user_message TEXT, preview TEXT)');
                const insert = db.query('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
                insert.run('legacy', '/workspace', '/nonexistent.jsonl', 'Old title', 'Renamed', 'vscode', 1, 2, 1, 0, 'private prompt', '');
                insert.run('child', '/workspace', '/child.jsonl', 'Child', null, JSON.stringify({subagent:{other:'guardian'}}), 1, 2, 0, 1, 'child prompt', '');
                insert.run('empty', '/workspace', '/empty.jsonl', 'Empty', null, 'exec', 1, 2, 0, 0, '', '');
                db.close();
                const rows = await readCodexDesktopCatalog(${JSON.stringify(home)});
                console.log(JSON.stringify(rows));
            `
            const output = execFileSync('bun', ['-e', code], { encoding: 'utf8' })
            expect(JSON.parse(output)).toEqual([{ id: 'legacy', title: 'Renamed', cwd: '/workspace', file: '/nonexistent.jsonl',
                createdAt: 1000, modifiedAt: 2000, archived: true, hasUserEvents: true }])
            expect(output).not.toContain('private prompt')
        } finally { rmSync(home, { recursive: true, force: true }) }
    })
    it('returns metadata only, including archive state, without transcript content', () => {
        const [actual] = catalogRows([row({ archived: 1, first_user_message: 'not to be copied' })])
        expect(actual).toMatchObject({ id: 'native-1', title: 'Native title', archived: true, modifiedAt: 2000 })
        expect(actual).not.toHaveProperty('messages')
        expect(actual).not.toHaveProperty('lastUserMessage')
        expect(JSON.stringify(actual)).not.toContain('not to be copied')
    })
    it('excludes subagents, empty threads and invalid index rows', () => {
        expect(catalogRows([
            row({ source: JSON.stringify({ subagent: { other: 'guardian' } }) }),
            row({ has_user_event: 0 }), row({ modified_ms: NaN }), row({ cwd: null }), row({ rollout_path: '' })
        ])).toEqual([])
    })
    it('detects title/archive changes even without an updated timestamp', () => {
        const original = catalogRevision(catalogRows([row()]))
        expect(catalogRevision(catalogRows([row({ display_title: 'Renamed' })]))).not.toBe(original)
        expect(catalogRevision(catalogRows([row({ archived: 1 })]))).not.toBe(original)
        const a = row(), b = row({ id: 'native-2' })
        expect(catalogRevision(catalogRows([a, b]))).toBe(catalogRevision(catalogRows([b, a])))
    })
})
