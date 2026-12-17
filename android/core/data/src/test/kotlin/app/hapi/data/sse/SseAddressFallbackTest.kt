package app.hapi.data.sse

import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketTimeoutException
import java.util.concurrent.atomic.AtomicInteger
import javax.net.SocketFactory
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SseAddressFallbackTest {
    @Test fun aStalledFirstAddressDoesNotConsumeTheWholeHandshakeBudget() = runBlocking {
        val server = MockWebServer().apply { start() }
        val slowAttempts = AtomicInteger()
        val sockets = object : SocketFactory() {
            override fun createSocket(): Socket = object : Socket() {
                override fun connect(endpoint: SocketAddress, timeout: Int) {
                    if ((endpoint as InetSocketAddress).address is Inet6Address) {
                        slowAttempts.incrementAndGet()
                        Thread.sleep(timeout.toLong())
                        throw SocketTimeoutException("simulated blackholed first address")
                    }
                    super.connect(endpoint, timeout)
                }
            }
            override fun createSocket(host: String, port: Int): Socket = error("unused")
            override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int): Socket = error("unused")
            override fun createSocket(host: InetAddress, port: Int): Socket = error("unused")
            override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int): Socket = error("unused")
        }
        val base = OkHttpClient.Builder().socketFactory(sockets).dns(object : Dns {
            override fun lookup(hostname: String) = listOf(InetAddress.getByName("2001:db8::1"), InetAddress.getByName("127.0.0.1"))
        }).build()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val origin = server.url("/").newBuilder().host("dual-stack.test").build().toString().trimEnd('/')
        val engine = SseEngine(origin, OkHttpSseTransport(base), { "test-only-token" }, scope)
        val key = SseSubscriptionKey.Session("test")
        server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream")
            .setBody("data: {\"type\":\"connection-changed\",\"data\":{\"status\":\"connected\"}}\n\n"))
        try {
            val handshake = scope.async(start = CoroutineStart.UNDISPATCHED) {
                engine.events(key).first { it is EngineEvent.Handshake }
            }
            engine.subscribe(key)
            withTimeout(8_000) { handshake.await() }
            assertTrue(slowAttempts.get() >= 1)
            assertEquals(1, server.requestCount)
        } finally {
            engine.unsubscribe(key); scope.cancel(); base.connectionPool.evictAll(); server.shutdown()
        }
    }
}
