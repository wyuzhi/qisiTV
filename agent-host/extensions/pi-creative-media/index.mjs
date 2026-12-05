// pi-creative-media: Pure, BeefTV-agnostic Pi 1.6.0 creative-media extension pack.
// Composes multimodal payload adaptation, monotone media retention, prompt-cache shifting,
// pre-commit Photon image fitting, configurable beforeCompact checkpointing,
// fail-closed durable tool approval gates, and content-progress SSE idle watchdogs.
export {
  createConfigurableCompactionExtension,
  extractBlockText,
  recordUsageToUsageDoc,
  serializeConversationTranscript,
} from './compaction.mjs';
export { createPhotonImageManager } from './fit-images.mjs';
export {
  DEFAULT_MAX_PART_BYTES,
  DEFAULT_MAX_REQUEST_BYTES,
  DEFAULT_MEDIA_MIME_TYPES,
  DEFAULT_MEDIA_PART_MARKER,
  DEFAULT_MEDIA_REFERENCE_MARKER,
  adaptAnthropicUnpinnedRequest,
  adaptMultimodalRequest,
  collectTrustedMediaSources,
  createMediaPayloadExtension,
  defaultSupportsNativeMedia,
  downgradeUnpinnedAssistantMessages,
  formatDegradedMediaPlaceholder,
  isGeminiModelId,
  mimeTypeToMediaModality,
  normalizeInputModalities,
  validateMediaPart,
} from './media-payload.mjs';
export {
  DEFAULT_HEADER_SECTION_ORDER,
  DEFAULT_HISTORICAL_IMAGE_OMITTED_TEXT,
  DEFAULT_MAX_INLINE_IMAGE_CHARS,
  DEFAULT_MIN_PRUNE_IMAGE_CHARS,
  MediaRetentionDoc,
  applyMonotoneMediaCutoff,
  createMediaRetentionDoc,
  evaluateMonotoneMediaCutoff,
  normalizeSystemHeaderMessages,
  stripHistoricalToolImages,
  syncMonotoneMediaCutoff,
  withStableSystemHeader,
} from './media-retention.mjs';
export {
  VALID_CACHE_RETENTIONS,
  adaptProviderPromptCache,
  createPromptCacheShifterExtension,
  resolveCacheRetention,
} from './prompt-cache.mjs';
export {
  DEFAULT_STREAM_IDLE_MS,
  createScopedStreamIdleFetch,
  fetchWithContentProgressIdle,
} from './stream-idle.mjs';
export {
  DEFAULT_APPROVAL_SLEEP_MS,
  createDurableToolGateExtension,
  createTerminateTask,
  redactSensitiveToolArgs,
} from './tool-gate.mjs';

import { createConfigurableCompactionExtension } from './compaction.mjs';
import { createPhotonImageManager } from './fit-images.mjs';
import { createMediaPayloadExtension } from './media-payload.mjs';
import { createPromptCacheShifterExtension } from './prompt-cache.mjs';
import { createDurableToolGateExtension } from './tool-gate.mjs';

export async function createCreativeMediaExtensions({
  compaction = null,
  fitImages = null,
  mediaPayload = null,
  promptCache = null,
  toolGate = null,
} = {}) {
  const extensions = [];
  if (mediaPayload !== false) {
    extensions.push(createMediaPayloadExtension(mediaPayload || {}));
  }
  if (promptCache !== false && promptCache) {
    extensions.push(createPromptCacheShifterExtension(promptCache));
  }
  if (compaction !== false && compaction) {
    extensions.push(createConfigurableCompactionExtension(compaction));
  }
  if (toolGate !== false && toolGate) {
    extensions.push(createDurableToolGateExtension(toolGate));
  }
  if (fitImages !== false && fitImages) {
    const manager = fitImages.manager || createPhotonImageManager(fitImages.photonOptions);
    extensions.push(await manager.createExtension(fitImages.fitOptions));
  }
  return extensions;
}
