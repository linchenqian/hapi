// Run with bun scripts/dev/chat-recovery-e2e.ts. Uses a private database,
// loopback-only listeners and a fixed reply instead of starting a model.
// With debug + androidTest APKs installed on a disposable Android emulator:
// bun scripts/dev/chat-recovery-e2e.ts --android emulator-5554
// Requires node, adb and keytool (or ANDROID_HOME and JAVA_HOME).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

async function availablePort() {
    const socket = createServer()
    await new Promise<void>((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve))
    const address = socket.address()
    assert(address && typeof address !== 'string')
    await new Promise<void>(resolve => socket.close(() => resolve()))
    return address.port
}

async function eventually(predicate: () => Promise<boolean>, label: string) {
    const until = Date.now() + 8_000
    do {
        if (await predicate()) return
        await delay(60)
    } while (Date.now() < until)
    throw new Error('Timed out: ' + label)
}

const serial = process.argv[2] === '--android' ? process.argv[3] : undefined
if (process.argv.length > 2) assert(serial && /^emulator-\d+$/.test(serial), 'Pass --android emulator-<port>')
const port = await availablePort()
const dir = mkdtempSync(join(tmpdir(), 'hapi-chat-e2e-'))
const baseUrl = 'http://127.0.0.1:' + port
const accessToken = crypto.randomUUID()
process.umask(0o077)
// The Hub and the CLI both resolve their configuration at import time.
for (const key of Object.keys(process.env)) {
    if (/^(HAPI_|TELEGRAM_|SERVERCHAN_|FCM_|APNS_|DB_PATH|DANGEROUSLY_LOG_TO_SERVER)/.test(key)) delete process.env[key]
}
Object.assign(process.env, {
    HAPI_HOME: dir, HAPI_LISTEN_HOST: '127.0.0.1', HAPI_LISTEN_PORT: String(port),
    HAPI_API_URL: baseUrl, HAPI_PUBLIC_URL: baseUrl, CLI_API_TOKEN: accessToken,
    HAPI_IOS_PUSH: 'off', HAPI_ANDROID_PUSH: 'off', DB_PATH: join(dir, 'hub.db')
})
const output = console.log
let loggedQuery = false
console.log = (...args) => {
    if (args.some(value => typeof value === 'string' && value.includes('/api/events?'))) loggedQuery = true
}
let stage = 'startup'
async function run() {
    const { startHub } = await import('../../hub/src/startHub')
    const { ApiClient: Cli } = await import('../../cli/src/api/api')
    const { ApiClient: Web } = await import('../../web/src/api/client')
    const hub = await startHub({ args: [] })
    try {
        stage = 'authentication'
        const auth = await fetch(baseUrl + '/api/auth', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accessToken })
        })
        assert.equal(auth.status, 200)
        const { token } = await auth.json() as { token: string }
        const client = new Web(token, { baseUrl })
        const cli = await Cli.create()
        const session = await cli.getOrCreateSession({
            tag: 'isolated-test', metadata: { path: dir, host: 'localhost', flavor: 'codex', name: 'Recovery' }, state: null
        })
        const id = session.id
        let consumed = 0
        const worker = cli.sessionSyncClient(session)
        const keepAlive = setInterval(() => worker.keepAlive(false, 'remote'), 3_000)
        const streams: AbortController[] = []
        try {
            worker.onUserMessage((_message, localId) => {
                consumed++
                if (localId) worker.emitMessagesConsumed([localId], { clearQueuedThinkingGrace: true })
                worker.sendAgentMessage({ type: 'message', message: 'Reply ' + consumed })
            })
            await eventually(async () => (await client.getSessions()).sessions.some(s => s.id === id && s.active), 'CLI connection')
            const subscribe = async (cursor?: string) => {
                const abort = new AbortController()
                streams.push(abort)
                const url = new URL('/api/events', baseUrl)
                url.searchParams.set('sessionId', id)
                url.searchParams.set('token', token)
                const result = await fetch(url, {
                    headers: cursor ? { 'Last-Event-ID': cursor } : {},
                    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(25_000)])
                })
                assert.equal(result.status, 200)
                assert.equal(result.headers.get('x-accel-buffering'), 'no')
                assert.match(result.headers.get('cache-control') ?? '', /no-transform/)
                const reader = result.body!.getReader()
                const decoder = new TextDecoder()
                let pending = ''
                async function next(type: string, search = '') {
                    while (true) {
                        while (!pending.includes('\n\n')) {
                            const chunk = await reader.read()
                            assert(!chunk.done, 'stream closed')
                            pending += decoder.decode(chunk.value, { stream: true })
                        }
                        const end = pending.indexOf('\n\n')
                        const frame = pending.slice(0, end)
                        pending = pending.slice(end + 2)
                        const data = JSON.parse(/^data: (.+)$/m.exec(frame)![1])
                        if (data.type === type && frame.includes(search)) {
                            return { data, cursor: /^id: (.+)$/m.exec(frame)?.[1] }
                        }
                    }
                }
                const hello = await next('connection-changed')
                assert.equal(hello.data.data.resume, cursor ? 'ok' : 'gap')
                return { next, close: () => abort.abort() }
            }
            stage = 'first send'
            const first = await subscribe()
            await client.sendMessage(id, 'First', 'recovery-1')
            const cursor = (await first.next('message-received', 'Reply 1')).cursor
            assert(cursor)
            first.close()
            stage = 'response loss and disconnected send'
            await client.sendMessage(id, 'First', 'recovery-1')
            await client.sendMessage(id, 'Second', 'recovery-2')
            await eventually(async () => (await client.getQueuedState(id, ['recovery-1', 'recovery-2']))
                .invokedLocalMessages.length === 2, 'consumption')
            stage = 'resume and replay'
            const resumed = await subscribe(cursor)
            await resumed.next('message-received', 'Reply 2')
            await resumed.next('heartbeat')
            assert.equal(consumed, 2, 'a repeated id must not reach the worker twice')
            stage = 'pagination'
            const { page, messages } = await client.getMessages(id, { limit: 2 })
            assert.equal(messages.length, 2)
            assert(page.hasMore)
            const before = await client.getMessages(id, {
                beforeAt: page.nextBeforeAt, beforeSeq: page.nextBeforeSeq, limit: 2
            })
            assert.equal(before.messages.length, 2)
            assert(!before.page.hasMore)
            const rows = [...before.messages, ...messages]
            assert.equal(new Set(rows.map(m => m.id)).size, 4)
            assert.deepEqual(rows.map(m => m.localId ?? null), ['recovery-1', null, 'recovery-2', null])
            assert(!loggedQuery, 'request logger exposed a query string')
            output('PASS: auth, real CLI, three POSTs / two invocations, SSE replay + heartbeat, two pages / four unique rows')
            if (serial) {
                stage = 'Android UI and network recovery'
                resumed.close()
                const bridge = Bun.spawn(['node', join(import.meta.dir, 'chat-recovery-android.mjs')], {
                    stdin: 'pipe', stdout: 'inherit', stderr: 'inherit'
                })
                bridge.stdin.write(JSON.stringify({ dir, baseUrl, token, id, serial }))
                bridge.stdin.end()
                assert.equal(await bridge.exited, 0)
                assert.equal(consumed, 5, 'recovery must not invoke a user turn twice')
            }
        } finally {
            for (const stream of streams) stream.abort()
            clearInterval(keepAlive)
            worker.close()
        }
    } finally {
        await hub.stop()
    }
}

let failed = false
try {
    await run()
} catch (error) {
    // HTTP client errors can contain a complete Authorization header.
    console.error('FAILED at', stage, error instanceof Error ? error.name : 'unknown',
        error instanceof Error ? error.stack?.split('\n').filter(s => s.trim().startsWith('at ')).slice(0, 4) : '')
    failed = true
} finally {
    console.log = output
    rmSync(dir, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
