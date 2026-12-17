import { constants, openSync, closeSync, fstatSync, readSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, relative, isAbsolute, sep } from 'node:path'
import type { DesktopCatalogRow } from './codexDesktopCatalog'
import type { ReadCodexHistoryPageRequest, ReadCodexHistoryPageResponse } from '@hapi/protocol/apiTypes'

const MAX_SCAN = 8 * 1024 * 1024
const MAX_RECORD = 8 * 1024 * 1024
const MAX_HEADER = 512 * 1024
const MAX_REPLY = 512 * 1024
const object = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

/** A bounded, read-only tail. Never resume a thread, lock a writer, or return tools/reasoning/media. */
export function readCodexHistoryPage(source: DesktopCatalogRow, request: ReadCodexHistoryPageRequest,
    home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')): Extract<ReadCodexHistoryPageResponse, { success: true }> {
    if (source.id !== request.sessionId) throw new Error('Native history identity mismatch')
    const file = realpathSync(source.file)
    const allowed = ['sessions', 'archived_sessions'].some(directory => {
        let root: string
        try { root = realpathSync(join(home, directory)) } catch { return false }
        const child = relative(root, file)
        return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child)
    })
    if (!allowed) throw new Error('Native history is outside its session directory')
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
        const stat = fstatSync(fd)
        if (!stat.isFile()) throw new Error('Native history is not a regular file')
        const header = Buffer.alloc(Math.min(stat.size, MAX_HEADER))
        const headerSize = readSync(fd, header, 0, header.length, 0)
        const headerEnd = header.subarray(0, headerSize).indexOf(10)
        if (headerEnd < 0) throw new Error('Native history header is incomplete')
        const meta = JSON.parse(header.toString('utf8', 0, headerEnd))
        if (meta.type !== 'session_meta' || meta.payload?.id !== source.id) throw new Error('Native history identity mismatch')
        // Stable across append; replacement files invalidate client cursors.
        const epoch = 0x1_0000_0000 + createHash('sha256').update(`${source.id}:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`)
            .digest().readUInt32BE(0)
        const end = Math.min(request.beforeByte ?? stat.size, stat.size)
        const start = Math.max(0, end - MAX_SCAN)
        const buffer = Buffer.alloc(end - start)
        const length = readSync(fd, buffer, 0, buffer.length, start)
        const first = start > 0 ? buffer.subarray(0, length).indexOf(10) + 1 : 0
        const messages: Extract<ReadCodexHistoryPageResponse, { success: true }>['messages'] = []
        let total = 0
        let cursor = start + first
        // Ignore an unfinished final append and any oversize line without decoding it.
        let lineEnd = buffer.subarray(0, length).lastIndexOf(10)
        while (lineEnd >= first && messages.length < request.limit) {
            const lineStart = buffer.lastIndexOf(10, lineEnd - 1) + 1
            if (lineStart < first) break
            cursor = start + lineStart
            if (lineEnd - lineStart <= MAX_RECORD) {
                try {
                    const record = JSON.parse(buffer.toString('utf8', lineStart, lineEnd))
                    const payload = object(record.payload)
                    if (record.type === 'response_item' && payload?.type === 'message'
                        && (payload.role === 'user' || payload.role === 'assistant') && payload.channel !== 'analysis'
                        && payload.phase !== 'analysis' && Array.isArray(payload.content)) {
                        const text = payload.content.map(part => {
                            const item = object(part)
                            return item && ['input_text', 'output_text', 'text'].includes(String(item.type)) && typeof item.text === 'string'
                                ? item.text : ''
                        }).filter(Boolean).join('\n').trim()
                        const at = Date.parse(record.timestamp)
                        if (text && !text.startsWith('# AGENTS.md instructions') && !text.startsWith('<environment_context>')
                            && Number.isSafeInteger(at) && at > 0) {
                            const shortened = text.length > 16_384 ? text.slice(0, 16_384) + '\n… [truncated]' : text
                            const bytes = Buffer.byteLength(shortened)
                            if (total + bytes > MAX_REPLY && messages.length) { cursor = messages[0].offset; break }
                            messages.unshift({ offset: start + lineStart, at, role: payload.role, text: shortened })
                            total += bytes
                        }
                    }
                } catch { /* A malformed/partial JSONL line cannot hide earlier history. */ }
            }
            lineEnd = lineStart - 1
        }
        if (messages.length) cursor = messages[0].offset
        else if (start === 0) cursor = 0
        else if (cursor >= end) cursor = start
        return { success: true, epoch, messages, beforeByte: cursor,
            hasMore: cursor > 0 && !(start === 0 && lineEnd <= headerEnd) }
    } finally { closeSync(fd) }
}
