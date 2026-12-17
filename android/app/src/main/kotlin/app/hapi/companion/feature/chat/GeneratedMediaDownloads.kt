package app.hapi.companion.feature.chat

import android.content.ContentResolver
import android.net.Uri
import java.io.File
import java.io.IOException
import java.io.OutputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext

internal enum class MediaSaveStatus { Saving, Saved, Failed }

/** Hub-owned jobs survive transcript row recycling. State contains ids only,
 * never download URLs, credentials, content, or destination URIs. */
class GeneratedMediaDownloads(
    private val scope: CoroutineScope,
    private val save: suspend (imageId: String, destination: String) -> Unit,
) {
    private val mutable = MutableStateFlow<Map<String, MediaSaveStatus>>(emptyMap())
    internal val state = mutable.asStateFlow()
    fun save(imageId: String, destination: String) {
        synchronized(this) {
            if (mutable.value[imageId] == MediaSaveStatus.Saving) return
            mutable.update { it + (imageId to MediaSaveStatus.Saving) }
        }
        scope.launch {
            try {
                save.invoke(imageId, destination)
                mutable.update { it + (imageId to MediaSaveStatus.Saved) }
            } catch (cancelled: CancellationException) {
                mutable.update { it - imageId }
                throw cancelled
            } catch (_: Exception) {
                mutable.update { it + (imageId to MediaSaveStatus.Failed) }
            }
        }
    }
}

/** Fetch into an app-owned temporary file before opening the chosen document:
 * a network failure must not truncate an existing user-selected file. */
internal suspend fun saveGeneratedMediaDocument(
    cacheDir: File,
    resolver: ContentResolver,
    destination: String,
    download: suspend (OutputStream) -> Unit,
) = withContext(Dispatchers.IO) {
    val temporary = File.createTempFile("hapi-media-", ".part", cacheDir)
    try {
        temporary.outputStream().use { download(it) }
        coroutineContext.ensureActive()
        val output = resolver.openOutputStream(Uri.parse(destination), "w") ?: throw IOException("Cannot open destination")
        output.use { sink ->
            temporary.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    coroutineContext.ensureActive()
                    val count = input.read(buffer)
                    if (count < 0) break
                    sink.write(buffer, 0, count)
                }
            }
        }
    } finally { temporary.delete() }
}

internal fun generatedMediaIsImage(mimeType: String?, fileName: String): Boolean {
    val mime = mimeType?.substringBefore(';')?.trim()?.lowercase()
    if (!mime.isNullOrEmpty()) return mime.startsWith("image/")
    return fileName.substringAfterLast('.', "").lowercase() in setOf("png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "heic", "heif")
}

internal fun generatedMediaFileName(name: String): String = name.substringAfterLast('/').substringAfterLast('\\')
    .filterNot { it.isISOControl() }.trim().takeIf { it.isNotEmpty() && it != "." && it != ".." } ?: "attachment"

internal fun generatedMediaMimeType(mimeType: String?): String = mimeType?.substringBefore(';')?.trim()?.lowercase()
    ?.takeIf { it.matches(Regex("[a-z0-9!#$&^_.+\\-]+/[a-z0-9!#$&^_.+\\-]+")) } ?: "application/octet-stream"
