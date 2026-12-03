// Generic monotone multimodal context retention & deterministic system header normalization.
// BeefTV-agnostic: callers inject domain marker prefixes, doc kinds, section orders, and tail blocks.
import { defineDoc } from '@earendil-works/pi-durable';
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript';
import {
  DEFAULT_MAX_REQUEST_BYTES,
  DEFAULT_MEDIA_PART_MARKER,
  DEFAULT_MEDIA_REFERENCE_MARKER,
  formatDegradedMediaPlaceholder,
} from './media-payload.mjs';

export const DEFAULT_MAX_INLINE_IMAGE_CHARS = 4 * 1024 * 1024;
export const DEFAULT_MIN_PRUNE_IMAGE_CHARS = 16 * 1024;
export const DEFAULT_HEADER_SECTION_ORDER = ['instructions', 'codemode'];
export const DEFAULT_HISTORICAL_IMAGE_OMITTED_TEXT =
  '[Earlier media preview image folded to save context; re-inspect the media if needed]';

export function createMediaRetentionDoc(kind = 'pi-creative-media.media_retention') {
  return defineDoc({
    kind,
    version: 1,
    scope: 'conversation',
    history: 'latest',
    fork: 'current',
    initial: () => ({
      cutoffEntryId: 0,
      cutoffMessageIndex: 0,
    }),
    checkpointWhen: () => true,
  });
}

export const MediaRetentionDoc = createMediaRetentionDoc();

function isToolResultMessage(message) {
  return message?.role === 'toolResult' || message?.role === 'tool';
}

function isPrunableImagePart(part, minChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS) {
  return part?.type === 'image' && typeof part.data === 'string' && part.data.length >= minChars;
}

function hasPrunableImagePart(message, minChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS) {
  return Array.isArray(message?.content) && message.content.some((part) => isPrunableImagePart(part, minChars));
}

function inlineImageCharsOfMessage(message, minChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS) {
  if (!isToolResultMessage(message) || !Array.isArray(message?.content)) return 0;
  let total = 0;
  for (const part of message.content) {
    if (isPrunableImagePart(part, minChars)) total += part.data.length;
  }
  return total;
}

function nativeMediaBytesOfText(text, {
  nativePartStore = null,
  mediaPartMarker = DEFAULT_MEDIA_PART_MARKER,
  mediaReferenceMarker = DEFAULT_MEDIA_REFERENCE_MARKER,
} = {}) {
  if (typeof text !== 'string' || (!text.includes(mediaReferenceMarker) && !text.includes(mediaPartMarker))) return 0;
  let total = 0;
  for (const line of text.split('\n')) {
    if (line.startsWith(mediaReferenceMarker)) {
      try {
        const ref = JSON.parse(line.slice(mediaReferenceMarker.length));
        const size = typeof nativePartStore?.statSize === 'function' ? nativePartStore.statSize(ref?.id) : 0;
        total += size > 0 ? size : 0;
      } catch { /* ignore malformed */ }
    } else if (line.startsWith(mediaPartMarker)) {
      try {
        const part = JSON.parse(line.slice(mediaPartMarker.length));
        if (typeof part?.data === 'string') total += Math.floor((part.data.length * 3) / 4);
      } catch { /* ignore malformed */ }
    }
  }
  return total;
}

function nativeMediaBytesOfMessage(message, options = {}) {
  if (!isToolResultMessage(message)) return 0;
  if (typeof message.content === 'string') return nativeMediaBytesOfText(message.content, options);
  if (!Array.isArray(message.content)) return 0;
  let total = 0;
  for (const part of message.content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      total += nativeMediaBytesOfText(part.text, options);
    }
  }
  return total;
}

function foldNativeMediaMarkersInText(text, {
  mediaPartMarker = DEFAULT_MEDIA_PART_MARKER,
  mediaReferenceMarker = DEFAULT_MEDIA_REFERENCE_MARKER,
  formatDegradedNativePlaceholder = (refOrPart) => formatDegradedMediaPlaceholder(refOrPart, 'budget_exceeded'),
} = {}) {
  if (typeof text !== 'string' || (!text.includes(mediaReferenceMarker) && !text.includes(mediaPartMarker))) return text;
  let changed = false;
  const lines = text.split('\n').map((line) => {
    if (line.startsWith(mediaReferenceMarker)) {
      try {
        const ref = JSON.parse(line.slice(mediaReferenceMarker.length));
        changed = true;
        return formatDegradedNativePlaceholder(ref, 'budget_exceeded');
      } catch {
        return line;
      }
    }
    if (line.startsWith(mediaPartMarker)) {
      try {
        const part = JSON.parse(line.slice(mediaPartMarker.length));
        changed = true;
        return formatDegradedNativePlaceholder(part, 'budget_exceeded');
      } catch {
        return line;
      }
    }
    return line;
  });
  return changed ? lines.join('\n') : text;
}

function hasNativeMediaMarker(message, {
  mediaPartMarker = DEFAULT_MEDIA_PART_MARKER,
  mediaReferenceMarker = DEFAULT_MEDIA_REFERENCE_MARKER,
} = {}) {
  if (!isToolResultMessage(message)) return false;
  if (typeof message.content === 'string') {
    return message.content.includes(mediaReferenceMarker) || message.content.includes(mediaPartMarker);
  }
  return Array.isArray(message.content) && message.content.some(
    (part) => part?.type === 'text' && typeof part.text === 'string'
      && (part.text.includes(mediaReferenceMarker) || part.text.includes(mediaPartMarker)),
  );
}

function foldToolMediaInMessage(message, options = {}) {
  const {
    minImageChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS,
    formatOmittedImageText = () => DEFAULT_HISTORICAL_IMAGE_OMITTED_TEXT,
  } = options;
  if (!isToolResultMessage(message)) return message;
  const hasImg = hasPrunableImagePart(message, minImageChars);
  const hasNative = hasNativeMediaMarker(message, options);
  if (!hasImg && !hasNative) return message;
  if (typeof message.content === 'string') {
    return { ...message, content: foldNativeMediaMarkersInText(message.content, options) };
  }
  const omittedText = formatOmittedImageText(message);
  return {
    ...message,
    content: message.content.map((part) => {
      if (isPrunableImagePart(part, minImageChars)) return { type: 'text', text: omittedText };
      if (part?.type === 'text' && typeof part.text === 'string') {
        const folded = foldNativeMediaMarkersInText(part.text, options);
        if (folded !== part.text) return { ...part, text: folded };
      }
      return part;
    }),
  };
}

// Evaluate a monotonically advancing media cutoff across inline images and native media references.
// Prefix bytes stay unchanged between turns while under budget, protecting provider KV prompt caches.
export function evaluateMonotoneMediaCutoff(messages = [], {
  cutoffEntryId = 0,
  cutoffMessageIndex = 0,
  messageEntryId = null,
  maxInlineImageChars = DEFAULT_MAX_INLINE_IMAGE_CHARS,
  maxNativeMediaBytes = DEFAULT_MAX_REQUEST_BYTES,
  minImageChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS,
  nativePartStore = null,
  mediaPartMarker = DEFAULT_MEDIA_PART_MARKER,
  mediaReferenceMarker = DEFAULT_MEDIA_REFERENCE_MARKER,
} = {}) {
  const useEntryIds = messageEntryId instanceof Map && messageEntryId.size > 0;
  let nextCutoffEntryId = Number.isFinite(cutoffEntryId) && cutoffEntryId > 0 ? Math.trunc(cutoffEntryId) : 0;
  let nextCutoffMessageIndex = Number.isFinite(cutoffMessageIndex) && cutoffMessageIndex > 0 ? Math.trunc(cutoffMessageIndex) : 0;

  const markerOptions = { nativePartStore, mediaPartMarker, mediaReferenceMarker };
  const retained = [];
  let retainedChars = 0;
  let retainedNativeBytes = 0;
  for (let idx = 0; idx < messages.length; idx += 1) {
    const message = messages[idx];
    const chars = inlineImageCharsOfMessage(message, minImageChars);
    const nativeBytes = nativeMediaBytesOfMessage(message, markerOptions);
    if (chars <= 0 && nativeBytes <= 0) continue;
    const entryId = useEntryIds ? messageEntryId.get(message) : undefined;
    const alreadyFolded = useEntryIds && typeof entryId === 'number'
      ? entryId <= nextCutoffEntryId
      : idx < nextCutoffMessageIndex;
    if (alreadyFolded) continue;
    retained.push({ idx, entryId, chars, nativeBytes });
    retainedChars += chars;
    retainedNativeBytes += nativeBytes;
  }

  const imageLimit = Number.isFinite(maxInlineImageChars) && maxInlineImageChars > 0
    ? maxInlineImageChars
    : DEFAULT_MAX_INLINE_IMAGE_CHARS;
  const nativeLimit = Number.isFinite(maxNativeMediaBytes) && maxNativeMediaBytes > 0
    ? maxNativeMediaBytes
    : DEFAULT_MAX_REQUEST_BYTES;

  let advanced = false;
  if ((retainedChars > imageLimit || retainedNativeBytes > nativeLimit) && retained.length > 1) {
    let remainingChars = retainedChars;
    let remainingNative = retainedNativeBytes;
    for (let i = 0; i < retained.length - 1 && (remainingChars > imageLimit || remainingNative > nativeLimit); i += 1) {
      const item = retained[i];
      remainingChars -= item.chars;
      remainingNative -= item.nativeBytes;
      if (useEntryIds && typeof item.entryId === 'number') {
        if (item.entryId > nextCutoffEntryId) {
          nextCutoffEntryId = item.entryId;
          advanced = true;
        }
      } else {
        const candidateIdx = item.idx + 1;
        if (candidateIdx > nextCutoffMessageIndex) {
          nextCutoffMessageIndex = candidateIdx;
          advanced = true;
        }
      }
    }
  }

  return {
    cutoffEntryId: nextCutoffEntryId,
    cutoffMessageIndex: nextCutoffMessageIndex,
    advanced,
    retainedImageChars: retainedChars,
    retainedNativeBytes,
  };
}

// Purely fold tool media older than the persisted monotone cutoff without mutating input messages.
export function applyMonotoneMediaCutoff(messages = [], {
  cutoffEntryId = 0,
  cutoffMessageIndex = 0,
  messageEntryId = null,
  minImageChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS,
  mediaPartMarker = DEFAULT_MEDIA_PART_MARKER,
  mediaReferenceMarker = DEFAULT_MEDIA_REFERENCE_MARKER,
  formatOmittedImageText = () => DEFAULT_HISTORICAL_IMAGE_OMITTED_TEXT,
  formatDegradedNativePlaceholder = (refOrPart) => formatDegradedMediaPlaceholder(refOrPart, 'budget_exceeded'),
} = {}) {
  const useEntryIds = messageEntryId instanceof Map && messageEntryId.size > 0;
  const entryCutoff = Number.isFinite(cutoffEntryId) && cutoffEntryId > 0 ? Math.trunc(cutoffEntryId) : 0;
  const indexCutoff = Number.isFinite(cutoffMessageIndex) && cutoffMessageIndex > 0 ? Math.trunc(cutoffMessageIndex) : 0;
  if (entryCutoff <= 0 && indexCutoff <= 0) return messages;
  const foldOptions = {
    minImageChars,
    mediaPartMarker,
    mediaReferenceMarker,
    formatOmittedImageText,
    formatDegradedNativePlaceholder,
  };
  return messages.map((message, idx) => {
    if (!isToolResultMessage(message) || (!hasPrunableImagePart(message, minImageChars) && !hasNativeMediaMarker(message, foldOptions))) {
      return message;
    }
    const entryId = useEntryIds ? messageEntryId.get(message) : undefined;
    const shouldFold = useEntryIds && typeof entryId === 'number'
      ? entryId <= entryCutoff
      : idx < indexCutoff;
    return shouldFold ? foldToolMediaInMessage(message, foldOptions) : message;
  });
}

// Stateless convenience helper: fold historical tool images/media while keeping the latest N media tool results.
export function stripHistoricalToolImages(messages = [], {
  keepLatest = 1,
  minImageChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS,
  mediaPartMarker = DEFAULT_MEDIA_PART_MARKER,
  mediaReferenceMarker = DEFAULT_MEDIA_REFERENCE_MARKER,
  formatOmittedImageText = () => DEFAULT_HISTORICAL_IMAGE_OMITTED_TEXT,
  formatDegradedNativePlaceholder = (refOrPart) => formatDegradedMediaPlaceholder(refOrPart, 'budget_exceeded'),
} = {}) {
  const mediaIndices = [];
  const markerOpts = { mediaPartMarker, mediaReferenceMarker };
  for (let idx = 0; idx < messages.length; idx += 1) {
    const message = messages[idx];
    if (isToolResultMessage(message) && (hasPrunableImagePart(message, minImageChars) || hasNativeMediaMarker(message, markerOpts))) {
      mediaIndices.push(idx);
    }
  }
  const keepCount = Math.max(0, Math.trunc(Number(keepLatest) || 0));
  if (mediaIndices.length <= keepCount) return messages;
  const lastFoldIdx = mediaIndices[mediaIndices.length - keepCount - 1];
  return applyMonotoneMediaCutoff(messages, {
    cutoffMessageIndex: lastFoldIdx + 1,
    minImageChars,
    mediaPartMarker,
    mediaReferenceMarker,
    formatOmittedImageText,
    formatDegradedNativePlaceholder,
  });
}

// Read and monotonically advance a durable MediaRetentionDoc in Pi Durable runtime storage.
export async function syncMonotoneMediaCutoff(runtime, context, messages, messageEntryId, {
  doc = MediaRetentionDoc,
  maxInlineImageChars = DEFAULT_MAX_INLINE_IMAGE_CHARS,
  maxNativeMediaBytes = DEFAULT_MAX_REQUEST_BYTES,
  minImageChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS,
  nativePartStore = null,
  mediaPartMarker = DEFAULT_MEDIA_PART_MARKER,
  mediaReferenceMarker = DEFAULT_MEDIA_REFERENCE_MARKER,
} = {}) {
  const snap = await runtime.snapshot(doc, runtime.conversationId, context).catch(() => null);
  const cutoffEval = evaluateMonotoneMediaCutoff(messages, {
    cutoffEntryId: snap?.cutoffEntryId || 0,
    cutoffMessageIndex: snap?.cutoffMessageIndex || 0,
    messageEntryId,
    maxInlineImageChars,
    maxNativeMediaBytes,
    minImageChars,
    nativePartStore,
    mediaPartMarker,
    mediaReferenceMarker,
  });
  if (cutoffEval.advanced) {
    await runtime.commit(async (tx) => {
      const retention = await tx.doc(doc, runtime.conversationId);
      if (cutoffEval.cutoffEntryId > (retention.cutoffEntryId || 0)) {
        retention.cutoffEntryId = cutoffEval.cutoffEntryId;
      }
      if (cutoffEval.cutoffMessageIndex > (retention.cutoffMessageIndex || 0)) {
        retention.cutoffMessageIndex = cutoffEval.cutoffMessageIndex;
      }
      return undefined;
    }, context).catch(() => {});
  }
  return cutoffEval;
}

// Pin stable system sections from the initial system message in deterministic key order,
// keeping the leading header byte-identical across restarts while preserving later tool-delta messages.
export function normalizeSystemHeaderMessages(messages = [], {
  headerSectionOrder = DEFAULT_HEADER_SECTION_ORDER,
} = {}) {
  const firstSystemIdx = messages.findIndex((m) => m && m.role === 'system');
  if (firstSystemIdx < 0) return messages.slice();
  const initialSections = messages[firstSystemIdx]?.sections || {};
  const replayed = getCurrentSystemMessage(messages);
  const rawSections = replayed?.sections || {};
  const orderedSections = {};
  for (const key of headerSectionOrder) {
    const initialVal = initialSections[key];
    const val = typeof initialVal === 'string' && initialVal.length > 0 ? initialVal : rawSections[key];
    if (typeof val === 'string' && val.length > 0 && !(key in initialSections && initialVal === null)) {
      orderedSections[key] = val;
    }
  }
  return messages.flatMap((message, idx) => {
    if (!message || message.role !== 'system') return [message];
    if (idx === firstSystemIdx) {
      return [{ ...message, content: '', sections: orderedSections }];
    }
    const hasToolsAdded = Array.isArray(message.toolsAdded) && message.toolsAdded.length > 0;
    const hasToolsRemoved = Array.isArray(message.toolsRemoved) && message.toolsRemoved.length > 0;
    if (!hasToolsAdded && !hasToolsRemoved) return [];
    const nextMsg = { ...message, content: '' };
    delete nextMsg.sections;
    return [nextMsg];
  });
}

// Compose stable header normalization, monotone media cutoff folding, and an optional transient tail message.
export function withStableSystemHeader(messages = [], {
  headerSectionOrder = DEFAULT_HEADER_SECTION_ORDER,
  isTransientTailMessage = (message) => message?.transientTail === true,
  transientTailProperties = { transientTail: true },
  tailBlocks = [],
  mediaCutoffEntryId = 0,
  mediaCutoffMessageIndex = 0,
  messageEntryId = null,
  minImageChars = DEFAULT_MIN_PRUNE_IMAGE_CHARS,
  mediaPartMarker = DEFAULT_MEDIA_PART_MARKER,
  mediaReferenceMarker = DEFAULT_MEDIA_REFERENCE_MARKER,
  formatOmittedImageText = () => DEFAULT_HISTORICAL_IMAGE_OMITTED_TEXT,
  formatDegradedNativePlaceholder = (refOrPart) => formatDegradedMediaPlaceholder(refOrPart, 'budget_exceeded'),
} = {}) {
  const normalized = applyMonotoneMediaCutoff(
    normalizeSystemHeaderMessages(messages, { headerSectionOrder }).filter(
      (message, idx, arr) => !(idx === arr.length - 1 && isTransientTailMessage(message)),
    ),
    {
      cutoffEntryId: mediaCutoffEntryId,
      cutoffMessageIndex: mediaCutoffMessageIndex,
      messageEntryId,
      minImageChars,
      mediaPartMarker,
      mediaReferenceMarker,
      formatOmittedImageText,
      formatDegradedNativePlaceholder,
    },
  );
  const nonEmptyTailBlocks = (Array.isArray(tailBlocks) ? tailBlocks : [])
    .map((block) => (typeof block === 'string' ? block.trim() : ''))
    .filter(Boolean);
  if (nonEmptyTailBlocks.length === 0) {
    return normalized;
  }
  return [
    ...normalized,
    {
      role: 'user',
      ...(transientTailProperties && typeof transientTailProperties === 'object' ? transientTailProperties : {}),
      content: [{ type: 'text', text: nonEmptyTailBlocks.join('\n\n') }],
      timestamp: Date.now(),
    },
  ];
}
