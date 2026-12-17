package app.hapi.companion.feature.chat

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.view.MotionEvent
import android.graphics.Rect
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.setContent
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.core.app.ActivityOptionsCompat
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.feature.chat.blocks.GeneratedImageBlockView
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.GeneratedImageBlock
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class GeneratedFileSmokeTest {
    @Test fun apkCardLaunchesSavePickerAndWritesExactBytesWithoutImageDecoder() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val destination = File(context.cacheDir, "generated-file-smoke.apk")
        val bytes = ByteArray(1024 * 1024 + 17) { (it % 251).toByte() }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val downloads = GeneratedMediaDownloads(scope) { _, target ->
            saveGeneratedMediaDocument(context.cacheDir, context.contentResolver, target) { it.write(bytes) }
        }
        var picked: Intent? = null
        val registry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(code: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?) {
                picked = contract.createIntent(context, input)
                dispatchResult(code, Activity.RESULT_OK, Intent().setData(Uri.fromFile(destination)))
            }
        }
        val owner = object : ActivityResultRegistryOwner { override val activityResultRegistry = registry }
        val monitor = instrumentation.addMonitor(ComponentActivity::class.java.name, null, false)
        context.startActivity(Intent(context, ComponentActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        val activity = instrumentation.waitForMonitorWithTimeout(monitor, 10_000) as ComponentActivity
        instrumentation.removeMonitor(monitor)
        var x = 0f; var y = 0f; var height = 0; var density = 1f
        fun await(label: String, condition: () -> Boolean) {
            val deadline = SystemClock.uptimeMillis() + 10_000
            while (!condition()) { if (SystemClock.uptimeMillis() >= deadline) fail("Timed out: $label"); SystemClock.sleep(100) }
        }
        try {
            instrumentation.runOnMainSync {
                activity.setTurnScreenOn(true); activity.setShowWhenLocked(true)
                density = context.resources.displayMetrics.density
                activity.setContent {
                    HapiTheme(darkTheme = true) { Surface {
                        CompositionLocalProvider(LocalActivityResultRegistryOwner provides owner,
                            LocalChatMedia provides ChatMedia(null, downloads) { null }) {
                            GeneratedImageBlockView(GeneratedImageBlock("apk", null, 1, 1, "apk", "HAPI.apk", "application/vnd.android.package-archive", null, null),
                                Modifier.onGloballyPositioned { coordinates ->
                                    val origin = IntArray(2); activity.window.decorView.getLocationOnScreen(origin)
                                    x = origin[0] + coordinates.positionInWindow().x + coordinates.size.width * 0.9f
                                    y = origin[1] + coordinates.positionInWindow().y + coordinates.size.height / 2f
                                    height = coordinates.size.height
                                })
                        }
                    } }
                }
            }
            await("compact file card") { height > 0 }
            assertTrue("APK must not reserve a giant image preview", height < 180 * density)
            val buttonBounds = Rect()
            await("visible save button") {
                val label = context.getString(app.hapi.companion.R.string.chat_media_download)
                fun find(node: android.view.accessibility.AccessibilityNodeInfo?, depth: Int): android.view.accessibility.AccessibilityNodeInfo? {
                    if (node == null || depth > 20) return null
                    if (node.text?.toString() == label || node.contentDescription?.toString() == label) return node
                    for (index in 0 until node.childCount) find(node.getChild(index), depth + 1)?.let { return it }
                    return null
                }
                val button = find(instrumentation.uiAutomation.rootInActiveWindow, 0)
                if (button == null) false else { button.getBoundsInScreen(buttonBounds); !buttonBounds.isEmpty }
            }
            x = buttonBounds.exactCenterX(); y = buttonBounds.exactCenterY()
            val time = SystemClock.uptimeMillis()
            for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                val event = MotionEvent.obtain(time, SystemClock.uptimeMillis(), action, x, y, 0)
                try { assertTrue(instrumentation.uiAutomation.injectInputEvent(event, true)) } finally { event.recycle() }
            }
            await("save picker launched") { picked != null }
            await("download saved") {
                assertNotEquals("Save unexpectedly failed", MediaSaveStatus.Failed, downloads.state.value["apk"])
                downloads.state.value["apk"] == MediaSaveStatus.Saved
            }
            assertEquals(Intent.ACTION_CREATE_DOCUMENT, picked?.action)
            assertEquals("application/vnd.android.package-archive", picked?.type)
            assertEquals("HAPI.apk", picked?.getStringExtra(Intent.EXTRA_TITLE))
            assertArrayEquals(bytes, destination.readBytes())
        } finally {
            scope.cancel(); destination.delete()
            instrumentation.runOnMainSync { activity.finish() }
        }
    }

    @Test fun networkFailureDoesNotTruncateExistingDocumentOrLeaveTemporaryPayload() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val directory = File(context.cacheDir, "generated-media-failure-test").apply { mkdirs() }
        val destination = File(directory, "existing.apk").apply { writeText("existing contents") }
        try {
            var failed = false
            runBlocking {
                try {
                    saveGeneratedMediaDocument(directory, context.contentResolver, Uri.fromFile(destination).toString()) {
                        it.write(byteArrayOf(1, 2, 3)); throw IOException("network interrupted")
                    }
                } catch (_: IOException) { failed = true }
            }
            assertTrue(failed)
            assertEquals("existing contents", destination.readText())
            assertFalse(directory.listFiles().orEmpty().any { it.name.startsWith("hapi-media-") })
        } finally { destination.delete(); directory.delete() }
    }
}
