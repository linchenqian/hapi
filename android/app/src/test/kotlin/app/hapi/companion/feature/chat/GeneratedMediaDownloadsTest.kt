@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
package app.hapi.companion.feature.chat

import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.runCurrent
import org.junit.Assert.*
import org.junit.Test

class GeneratedMediaDownloadsTest {
    @Test fun `APK and other files are not image previews and legacy images still work`() {
        assertFalse(generatedMediaIsImage("application/vnd.android.package-archive", "HAPI.apk"))
        assertFalse(generatedMediaIsImage("video/mp4", "clip.mp4"))
        assertFalse(generatedMediaIsImage(null, "HAPI.apk"))
        assertFalse(generatedMediaIsImage("application/octet-stream", "fake.png"))
        assertTrue(generatedMediaIsImage("IMAGE/PNG; charset=binary", "picture"))
        assertTrue(generatedMediaIsImage(null, "picture.JPG"))
        assertEquals("HAPI.apk", generatedMediaFileName("../some/path/HAPI.apk"))
        assertEquals("file.apk", generatedMediaFileName("C:\\some\\file.apk"))
        assertEquals("attachment", generatedMediaFileName(".."))
        assertEquals("application/octet-stream", generatedMediaMimeType("invalid/type\nheader"))
        assertEquals("image/png", generatedMediaMimeType("IMAGE/PNG; charset=binary"))
    }

    @Test fun `download stays owned outside a recycled row and duplicate taps cannot start duplicate writes`() = runTest {
        val finish = CompletableDeferred<Unit>()
        var calls = 0
        val downloads = GeneratedMediaDownloads(backgroundScope) { id, destination ->
            assertEquals("apk", id); assertEquals("document", destination)
            calls++; finish.await()
        }
        downloads.save("apk", "document")
        assertEquals(MediaSaveStatus.Saving, downloads.state.value["apk"])
        downloads.save("apk", "ignored-duplicate")
        runCurrent()
        assertEquals(1, calls)
        finish.complete(Unit); runCurrent()
        assertEquals(MediaSaveStatus.Saved, downloads.state.value["apk"])
    }

    @Test fun `failure is visible and can be retried without leaking a destination into state`() = runTest {
        var fail = true
        val downloads = GeneratedMediaDownloads(backgroundScope) { _, _ -> if (fail) throw IOException("offline") }
        downloads.save("apk", "private-document-uri"); runCurrent()
        assertEquals(MediaSaveStatus.Failed, downloads.state.value["apk"])
        fail = false
        downloads.save("apk", "private-document-uri"); runCurrent()
        assertEquals(mapOf("apk" to MediaSaveStatus.Saved), downloads.state.value)
    }
}
