package app.hapi.companion.feature.chat

import android.content.Intent
import android.os.Bundle
import android.view.accessibility.AccessibilityNodeInfo as Node
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.HapiApi
import app.hapi.data.sse.*
import app.hapi.data.store.*
import app.hapi.protocol.wire.SendMessageRequest
import java.net.Socket
import java.security.KeyStore
import java.security.cert.CertificateFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import org.junit.Test
import org.junit.Assume.assumeTrue

/** Only enabled by the loopback test harness. No saved pairing, no production Hub. */
class LoopbackChatTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private fun await(name: String, fn: () -> Boolean) {
        repeat(125) {
            if (fn()) return
            Thread.sleep(160)
        }
        error("Timeout: $name")
    }
    private fun find(node: Node? = inst.uiAutomation.rootInActiveWindow, predicate: (Node) -> Boolean): Node? {
        if (node == null) return null
        if (predicate(node)) return node
        for (i in 0 until node.childCount) find(node.getChild(i), predicate)?.let { return it }
        return null
    }

    @Test fun sendAndRecoverWithoutNavigation() {
        val bootstrap = InstrumentationRegistry.getArguments().getString("loopbackPort")?.toIntOrNull()
        assumeTrue(bootstrap != null)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val (token, id, port, pem) = Socket("10.0.2.2", checkNotNull(bootstrap)).use {
            it.soTimeout = 5000
            it.getInputStream().bufferedReader().readText().split("\n", limit = 4)
        }
        val cert = CertificateFactory.getInstance("X.509").generateCertificate(pem.byteInputStream())
        val keys = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("isolated", cert)
        }
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(keys) }
        val manager = trust.trustManagers.single() as X509TrustManager
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(manager), null) }
        val client = OkHttpClient.Builder().sslSocketFactory(tls.socketFactory, manager)
            .followRedirects(false)
            .addInterceptor { it.proceed(it.request().newBuilder().header("Authorization", "Bearer $token").build()) }
            .build()
        val base = "https://10.0.2.2:${port.toInt()}"
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val api = HapiApi(base, client)
        val sessions = SessionStore(api, scope)
        val machines = MachineStore(api, scope)
        val windows = MessageWindowStores(api, scope)
        val store = runBlocking { windows.open(id) }
        val engine = SseEngine(base, OkHttpSseTransport(client), { token }, scope)
        engine.networkChanged(NetworkRoute(1))
        val targets = StoreSyncTargets(sessions, machines, scope, windows)
        val global = GlobalSsePipe(engine, targets, scope)
        val vm = ChatViewModel(id, api, sessions, machines, LastSeenStore(scope), windows, engine, targets, scope)

        fun has(text: String) = store.state.value.messages.any { it.wire.content.toString().contains(text) }
        val monitor = inst.addMonitor(ComponentActivity::class.java.name, null, false)
        context.startActivity(Intent(context, ComponentActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        val activity = inst.waitForMonitorWithTimeout(monitor, 10000) as ComponentActivity
        inst.removeMonitor(monitor)
        try {
            global.start()
            inst.runOnMainSync {
                vm.start()
                activity.setTurnScreenOn(true)
                activity.setShowWhenLocked(true)
                activity.setContent { HapiTheme { ChatScreen(vm, ChatMedia(null) { null }, onBack = {}) } }
            }
            await("load") { has("Reply 2") }
            val args = Bundle().apply { putCharSequence(Node.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "Third") }
            await("input") { find { it.isEditable }?.performAction(Node.ACTION_SET_TEXT, args) == true }
            val send = context.getString(R.string.chat_composer_send)
            await("send") {
                var n = find { it.contentDescription?.toString() == send }
                while (n != null && !n.isClickable) n = n.parent
                n?.isEnabled == true && n.performAction(Node.ACTION_CLICK)
            }
            await("receive") { has("Reply 3") }
            // The harness drops both live streams after 14 seconds, twice.
            Thread.sleep(31_000)
            runBlocking { api.sendMessage(id, SendMessageRequest("After drops", "cutoff")) }
            await("automatic recovery") { has("Reply 4") }
            engine.networkChanged(NetworkRoute(null))
            Thread.sleep(1500)
            runBlocking { api.sendMessage(id, SendMessageRequest("Other client", "other-client-4")) }
            Thread.sleep(1500)
            check(!has("Reply 5")) { "offline gap not simulated" }
            engine.networkChanged(NetworkRoute(2))
            await("reconnect") { has("Reply 5") }
            await("visible") { find { it.text?.contains("Reply 5") == true } != null }
            check(store.state.value.messages.size == 10)
        } finally {
            inst.runOnMainSync { vm.stop(); activity.finish() }
            global.stop()
            scope.cancel()
            client.connectionPool.evictAll()
        }
    }
}
