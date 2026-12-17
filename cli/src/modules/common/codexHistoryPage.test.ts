import { afterEach, describe, expect, it } from 'vitest'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCodexHistoryPage } from './codexHistoryPage'
import type { DesktopCatalogRow } from './codexDesktopCatalog'

const id = '11111111-1111-4111-8111-111111111111'
const temps: string[] = []
const line = (payload: unknown, type = 'response_item', at = 1000) => JSON.stringify({ type, timestamp: new Date(at).toISOString(), payload }) + '\n'
const message = (text: string, role = 'user', at = 1000) => line({ type: 'message', role, content: [{ type: 'input_text', text }] }, 'response_item', at)
function fixture(body = '') {
    const home = mkdtempSync(join(tmpdir(), 'hapi-native-page-')); temps.push(home)
    mkdirSync(join(home, 'sessions'))
    const file = join(home, 'sessions', 'rollout.jsonl')
    writeFileSync(file, line({ id }, 'session_meta') + body)
    const source: DesktopCatalogRow = { id, file, cwd: '/workspace', title: 'Test', createdAt: 1000, modifiedAt: 2000, hasUserEvents: true, archived: false }
    return { source, home, read: (beforeByte?: number, limit = 2) => readCodexHistoryPage(source, { sessionId: id, beforeByte, limit }, home) }
}
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('read-only native history pages', () => {
    it('reads latest and older text pages with stable offsets and no source modifications', () => {
        const f = fixture(message('one') + message('two', 'assistant', 2000) + message('three', 'user', 3000))
        const original = readFileSync(f.source.file)
        const latest = f.read()
        expect(latest.messages.map(row => row.text)).toEqual(['two', 'three'])
        expect(latest.hasMore).toBe(true)
        const older = f.read(latest.beforeByte)
        expect(older.messages.map(row => row.text)).toEqual(['one'])
        expect(older.hasMore).toBe(false)
        expect(f.read()).toEqual(latest)
        expect(readFileSync(f.source.file)).toEqual(original)
    })
    it('does not copy duplicate event records, tools, hidden reasoning, media or synthetic instructions', () => {
        const f = fixture(message('visible') + line({ type: 'user_message', message: 'visible' }, 'event_msg')
            + line({ type: 'function_call_output', output: 'terminal private output' })
            + line({ type: 'reasoning', text: 'hidden reasoning' })
            + line({ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:private' }] })
            + message('# AGENTS.md instructions\nprivate system instructions') + message('answer', 'assistant'))
        expect(f.read(undefined, 200).messages.map(row => row.text)).toEqual(['visible', 'answer'])
    })
    it('ignores an unfinished live append and reads it after completion without changing epoch', () => {
        const f = fixture(message('old'))
        const original = f.read()
        const next = message('new', 'assistant', 2000)
        appendFileSync(f.source.file, next.slice(0, -5))
        expect(f.read()).toEqual(original)
        appendFileSync(f.source.file, next.slice(-5))
        expect(f.read().messages.map(row => row.text)).toEqual(['old', 'new'])
        expect(f.read().epoch).toBe(original.epoch)
    })
    it('pages through multi-megabyte tool-only regions without decoding oversized records', () => {
        const f = fixture(message('old') + line({ type: 'function_call_output', output: 'x'.repeat(10 * 1024 * 1024) }) + message('new', 'assistant', 2000))
        const latest = f.read(undefined, 1)
        expect(latest.messages.map(row => row.text)).toEqual(['new'])
        const gap = f.read(latest.beforeByte)
        expect(gap.messages).toEqual([])
        expect(gap.hasMore).toBe(true)
        const older = f.read(gap.beforeByte)
        expect(older.messages.map(row => row.text)).toEqual(['old'])
        expect(older.hasMore).toBe(false)
    })
    it('rejects wrong identities and paths escaping the native session directories', () => {
        const f = fixture(message('safe'))
        expect(() => readCodexHistoryPage({ ...f.source, id: 'other' }, { sessionId: 'other', limit: 2 }, f.home)).toThrow('identity')
        const outside = join(f.home, 'outside.jsonl')
        writeFileSync(outside, line({ id }, 'session_meta') + message('outside'))
        const link = join(f.home, 'sessions', 'link.jsonl'); symlinkSync(outside, link)
        expect(() => readCodexHistoryPage({ ...f.source, file: link }, { sessionId: id, limit: 2 }, f.home)).toThrow('outside')
    })
})
