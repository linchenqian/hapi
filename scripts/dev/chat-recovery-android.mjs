// Invoked by chat-recovery-e2e.ts via Node for PKCS12 support. The only
// credential accepted here is the throwaway Hub's token, passed via stdin.
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { once } from 'node:events'
import assert from 'node:assert/strict'

async function listen(server) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return server.address().port
}

function testCertificate(dir) {
    const tool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'keytool') : 'keytool'
    const file = join(dir, 'emulator.p12')
    const passphrase = crypto.randomUUID()
    const options = { env: { ...process.env, HAPI_TEST_PASSWORD: passphrase }, stdio: ['ignore', 'pipe', 'pipe'] }
    const store = ['-keystore', file, '-storetype', 'PKCS12', '-storepass:env', 'HAPI_TEST_PASSWORD', '-alias', 'loopback']
    execFileSync(tool, [
        '-genkeypair', '-keyalg', 'RSA', '-validity', '1', '-dname', 'CN=10.0.2.2',
        '-ext', 'SAN=IP:10.0.2.2', ...store
    ], options)
    const pem = execFileSync(tool, ['-exportcert', '-rfc', ...store], options).toString()
    return { tls: { pfx: readFileSync(file), passphrase }, pem }
}

async function run({ dir, baseUrl, token, id, serial }) {
    assert(/^emulator-\d+$/.test(serial))
    assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl))
    const { tls, pem } = testCertificate(dir)
    const drops = { global: 0, session: 0 }
    const proxy = createHttpsServer(tls, (req, res) => {
        if (!req.url.startsWith('/api/')) {
            res.writeHead(404).end()
            return
        }
        const upstream = request(baseUrl + req.url, { headers: req.headers, method: req.method }, response => {
            const url = new URL(req.url, baseUrl)
            if (url.pathname === '/api/events' && response.statusCode === 200) {
                const key = url.searchParams.has('sessionId') ? 'session' : 'global'
                if (drops[key] < 2) {
                    const timer = setTimeout(() => {
                        drops[key]++
                        res.destroy()
                    }, 14_000)
                    res.once('close', () => clearTimeout(timer))
                }
            }
            res.writeHead(response.statusCode, response.headers)
            response.on('error', () => res.destroy())
            response.pipe(res)
        })
        upstream.on('error', () => res.destroy())
        res.on('close', () => upstream.destroy())
        req.pipe(upstream)
    })
    // The Android emulator maps 10.0.2.2 to host loopback. Only share the
    // ephemeral test connection once, never a machine or production credential.
    const bootstrap = createServer(socket => {
        bootstrap.close()
        socket.on('error', () => socket.destroy())
        socket.end([token, id, proxy.address().port, pem].join('\n'))
    })
    try {
        await listen(proxy)
        const port = await listen(bootstrap)
        const adb = process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, 'platform-tools', 'adb') : 'adb'
        const test = spawn(adb, [
            '-s', serial, 'shell', 'am', 'instrument', '-w', '-e', 'loopbackPort', String(port),
            '-e', 'class', 'app.hapi.companion.feature.chat.LoopbackChatTest',
            'run.hapi.companion.test/androidx.test.runner.AndroidJUnitRunner'
        ], { timeout: 115_000 })
        let result = ''
        test.stdout.on('data', chunk => { result += chunk })
        test.stderr.resume()
        const [status] = await once(test, 'close')
        if (status || !result.includes('OK (1 test)')) {
            console.error('Android instrumentation failed:', result.match(/Timeout: [a-z ]+/)?.[0] ?? 'check test APK and emulator')
            process.exitCode = 1
            return
        }
        assert.deepEqual(drops, { global: 2, session: 2 })
        console.log('PASS: Android UI send, two 14s disconnects per stream, offline replay and visible reply')
    } finally {
        bootstrap.close()
        proxy.closeAllConnections()
        proxy.close()
    }
}

let input = ''
for await (const part of process.stdin) input += part
await run(JSON.parse(input))
