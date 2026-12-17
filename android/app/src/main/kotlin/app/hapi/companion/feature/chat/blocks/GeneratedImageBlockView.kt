package app.hapi.companion.feature.chat.blocks

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import app.hapi.companion.feature.chat.LocalChatMedia
import app.hapi.companion.ui.theme.hapi
import app.hapi.protocol.chat.GeneratedImageBlock
import coil.compose.AsyncImage
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.material3.Surface
import androidx.compose.material3.TextButton
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import app.hapi.companion.R
import app.hapi.companion.feature.chat.MediaSaveStatus
import app.hapi.companion.feature.chat.generatedMediaIsImage
import app.hapi.companion.feature.chat.generatedMediaFileName
import app.hapi.companion.feature.chat.generatedMediaMimeType

/**
 * Hub-generated image (`/api/sessions/:id/generated-images/:imageId`), loaded
 * through the per-hub authed Coil loader ([LocalChatMedia]). Tap opens a
 * simple full-screen viewer dialog. Without a loader (previews/tests) the
 * card degrades to a filename placeholder.
 */
@Composable
fun GeneratedImageBlockView(block: GeneratedImageBlock, modifier: Modifier = Modifier) {
    val media = LocalChatMedia.current
    val url = remember(media, block.imageId) { media.generatedImageUrl(block.imageId) }
    var viewerOpen by remember(block.imageId) { mutableStateOf(false) }
    var previewFailed by remember(block.imageId) { mutableStateOf(false) }

    if (!generatedMediaIsImage(block.mimeType, block.fileName) || previewFailed) {
        GeneratedFileBlockView(block, modifier)
        return
    }

    if (media.imageLoader == null || url == null) {
        Text(
            text = "🖼 ${block.fileName}",
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.hapi.hint,
            modifier = modifier.padding(vertical = 4.dp),
        )
        return
    }

    AsyncImage(
        model = url,
        imageLoader = media.imageLoader,
        contentDescription = block.fileName,
        onError = { previewFailed = true },
        contentScale = ContentScale.Fit,
        modifier = modifier
            .fillMaxWidth()
            .heightIn(max = 360.dp)
            .clip(RoundedCornerShape(12.dp))
            .clickable { viewerOpen = true },
    )

    if (viewerOpen) {
        Dialog(
            onDismissRequest = { viewerOpen = false },
            properties = DialogProperties(usePlatformDefaultWidth = false),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.92f))
                    .clickable { viewerOpen = false },
                contentAlignment = Alignment.Center,
            ) {
                AsyncImage(
                    model = url,
                    imageLoader = media.imageLoader,
                    contentDescription = block.fileName,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxSize().padding(8.dp),
                )
            }
        }
    }
}

/** Non-image generated media (including APKs) must never enter Coil. Saving
 * uses Android's document picker; no public JWT URL or automatic execution. */
@Composable
private fun GeneratedFileBlockView(block: GeneratedImageBlock, modifier: Modifier) {
    val downloads = LocalChatMedia.current.downloads
    val statuses = downloads?.state?.collectAsState()?.value
    val status = statuses?.get(block.imageId)
    val name = generatedMediaFileName(block.fileName)
    val mime = generatedMediaMimeType(block.mimeType)
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument(mime)) { destination ->
        if (destination != null) downloads?.save(block.imageId, destination.toString())
    }
    Surface(modifier = modifier.fillMaxWidth().testTag("generated-file-${block.imageId}"),
        shape = RoundedCornerShape(12.dp), color = MaterialTheme.colorScheme.surfaceContainerLow) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("▤", color = MaterialTheme.hapi.hint)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(name, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(mime, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.hapi.hint,
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
                val statusText = when (status) {
                    MediaSaveStatus.Saving -> R.string.chat_media_saving
                    MediaSaveStatus.Saved -> R.string.chat_media_saved
                    MediaSaveStatus.Failed -> R.string.chat_media_save_failed
                    null -> if (downloads == null) R.string.chat_media_unavailable else null
                }
                if (statusText != null) Text(stringResource(statusText), style = MaterialTheme.typography.labelSmall,
                    color = if (status == MediaSaveStatus.Failed) MaterialTheme.colorScheme.error else MaterialTheme.hapi.hint,
                    modifier = Modifier.testTag("generated-file-status-${block.imageId}"))
            }
            TextButton(enabled = downloads != null && status != MediaSaveStatus.Saving,
                modifier = Modifier.testTag("generated-file-download-${block.imageId}"),
                onClick = { picker.launch(name) }) {
                if (status == MediaSaveStatus.Saving) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                else Text(stringResource(R.string.chat_media_download))
            }
        }
    }
}
