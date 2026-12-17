import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { MessagesResponse } from '@/types/api'
import { fetchOlderMessages, getMessageWindowState, setMessageViewMode, syncTailMessages } from './message-window-store'

// Explicit, read-only operator check. Never contacts a server in the normal suite.
describe.skipIf(!process.env.HAPI_PAGINATION_LIVE)('live NAS history pagination', () => {
    it('reaches migrated conversation history through the real API without stopping on child traces', async () => {
        const base = process.env.HAPI_TEST_HUB!
        const sessionId = process.env.HAPI_TEST_SESSION!
        const ca = process.env.HAPI_TEST_CA!
        const settings = process.env.HAPI_TEST_SETTINGS!
        expect(new URL(base).protocol).toBe('https:')
        expect(sessionId).toMatch(/^[a-f0-9-]{36}$/)
        const accessToken = JSON.parse(readFileSync(settings, 'utf8')).cliApiToken
        let jwt: string | undefined
        function request(path: string, body?: unknown) {
            const config = ['silent', 'show-error', 'max-time = 20',
                'url = ' + JSON.stringify(base + path), 'cacert = ' + JSON.stringify(ca),
                'write-out = "\\nSTATUS:%{http_code}"']
            if (jwt) config.push('header = ' + JSON.stringify('Authorization: Bearer ' + jwt))
            if (body) config.push('header = "Content-Type: application/json"', 'data = ' + JSON.stringify(JSON.stringify(body)))
            const response = spawnSync('/usr/bin/curl', ['--config', '-'], {
                input: config.join('\n') + '\n', encoding: 'utf8', timeout: 25_000, maxBuffer: 8_000_000
            })
            expect(response.status).toBe(0)
            const split = response.stdout.lastIndexOf('\nSTATUS:')
            expect(Number(response.stdout.slice(split + 8))).toBe(200)
            return JSON.parse(response.stdout.slice(0, split))
        }
        jwt = request('/api/auth', { accessToken }).token
        expect(jwt).toBeTruthy()
        let apiCalls = 0
        const api = { getMessages: async (_id: string, options: Record<string, unknown>) => {
            apiCalls++
            const query = new URLSearchParams(Object.entries(options).filter(([,value]) => value !== null && value !== undefined)
                .map(([key,value]) => [key,String(value)]))
            return request('/api/sessions/' + sessionId + '/messages?' + query) as MessagesResponse
        } } as unknown as ApiClient
        await syncTailMessages(api, sessionId)
        setMessageViewMode(sessionId, 'history')
        let loads = 0
        let largestScan = 0
        let migrated = false
        while (loads < 160 && getMessageWindowState(sessionId).hasMore) {
            const before = apiCalls
            const result = await fetchOlderMessages(api, sessionId)
            expect(result.kind).toBe('applied')
            largestScan = Math.max(largestScan, apiCalls - before)
            loads++
            const state = getMessageWindowState(sessionId)
            expect(state.messages.length).toBeLessThanOrEqual(1_700)
            migrated ||= state.messages.some(message => Boolean((message.content as { meta?: { nasCopySourceMessageId?: string } })?.meta?.nasCopySourceMessageId))
            if (migrated) break
        }
        expect(migrated).toBe(true)
        expect(largestScan).toBeGreaterThan(1)
        console.log(JSON.stringify({ liveReadOnly: true, historyReached: migrated, loads, apiCalls, largestScan,
            retainedRows: getMessageWindowState(sessionId).messages.length }))
    }, 180_000)
})
