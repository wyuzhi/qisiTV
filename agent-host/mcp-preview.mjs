// External MCP visual preview extractor: validates raster screenshots returned by
// MCP tools (e.g. Cua Driver window captures or DCC viewport renders) and compresses
// them via Pi's official `fitImage` + shared Photon worker into bounded inline
// thumbnails with per-call, per-turn, and per-session byte budgets.
import { fitImage } from '@earendil-works/pi-durable/images/fit';
import { getSharedPhotonImages } from './shared-photon-images.mjs';

export const ALLOWED_PREVIEW_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export const DEFAULT_PREVIEW_MAX_IMAGES_PER_CALL = 2;
export const DEFAULT_PREVIEW_MAX_IMAGES_PER_TURN = 6;
export const DEFAULT_PREVIEW_MAX_WIDTH = 640;
export const DEFAULT_PREVIEW_MAX_HEIGHT = 400;
export const DEFAULT_PREVIEW_MAX_BYTES = 48 * 1024;
export const DEFAULT_SESSION_PREVIEW_MAX_IMAGES = 16;
export const DEFAULT_SESSION_PREVIEW_MAX_BYTES = 512 * 1024;
const MAX_SOURCE_IMAGE_BYTES = 16 * 1024 * 1024;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function normalizeMimeType(value) {
  const raw = String(value || '').trim().toLowerCase().split(';')[0].trim();
  if (raw === 'image/jpg') return 'image/jpeg';
  return raw;
}

function toSafeDataUrl(mimeType, base64Data) {
  const cleaned = String(base64Data || '').replace(/\s+/g, '');
  if (!cleaned) return '';
  return `data:${mimeType};base64,${cleaned}`;
}

export function detectRasterMimeType(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes[3] !== 0xf7) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 16
    && PNG_SIGNATURE.every((b, idx) => bytes[idx] === b)
    && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  ) {
    return 'image/png';
  }
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function decodeStrictBase64(rawData) {
  const cleaned = String(rawData || '').replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleaned)) {
    return null;
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes === 0 || estimatedBytes > MAX_SOURCE_IMAGE_BYTES) {
    return null;
  }
  const decoded = Buffer.from(cleaned, 'base64');
  if (decoded.length === 0 || decoded.length > MAX_SOURCE_IMAGE_BYTES) {
    return null;
  }
  return { cleaned, bytes: new Uint8Array(decoded) };
}

export async function extractMcpPreviewImages(outputBlocks, {
  processor = undefined,
  maxImages = DEFAULT_PREVIEW_MAX_IMAGES_PER_CALL,
  maxWidth = DEFAULT_PREVIEW_MAX_WIDTH,
  maxHeight = DEFAULT_PREVIEW_MAX_HEIGHT,
  maxBytes = DEFAULT_PREVIEW_MAX_BYTES,
} = {}) {
  if (!Array.isArray(outputBlocks) || outputBlocks.length === 0 || maxImages <= 0) {
    return [];
  }

  let activeProcessor = processor;
  let processorResolved = processor !== undefined;
  const resolveProcessor = async () => {
    if (processorResolved) return activeProcessor;
    processorResolved = true;
    try {
      activeProcessor = await getSharedPhotonImages();
    } catch {
      activeProcessor = null;
    }
    return activeProcessor;
  };

  const previews = [];
  for (const block of outputBlocks) {
    if (previews.length >= maxImages) break;
    if (!block || block.type !== 'image') continue;
    const declaredMime = normalizeMimeType(block.mimeType);
    if (!ALLOWED_PREVIEW_IMAGE_MIMES.has(declaredMime)) continue;
    if (typeof block.data !== 'string' || !block.data.trim()) continue;

    const decoded = decodeStrictBase64(block.data);
    if (!decoded) continue;
    const detectedMime = detectRasterMimeType(decoded.bytes);
    if (!detectedMime || !ALLOWED_PREVIEW_IMAGE_MIMES.has(detectedMime)) continue;

    const resolved = await resolveProcessor();
    if (resolved && typeof resolved.prepare === 'function') {
      // Fail closed whenever a processor is available: never fall back to raw
      // unverified bytes if Photon rejects or fails to decode the image.
      const fitted = await fitImage(decoded.bytes, detectedMime, {
        maxWidth,
        maxHeight,
        maxBytes,
      }, resolved);
      if (fitted.kind !== 'fitted') continue;
      const outMime = normalizeMimeType(fitted.image.mimeType);
      const outData = String(fitted.image.data || '').replace(/\s+/g, '');
      if (!ALLOWED_PREVIEW_IMAGE_MIMES.has(outMime) || !outData || outData.length > maxBytes) {
        continue;
      }
      previews.push({
        dataUrl: toSafeDataUrl(outMime, outData),
        mimeType: outMime,
      });
      continue;
    }

    // Processor unavailable fallback (e.g. headless test environments): accept
    // only magic-byte-verified raster images already within maxBytes.
    if (decoded.cleaned.length <= maxBytes) {
      previews.push({
        dataUrl: toSafeDataUrl(detectedMime, decoded.cleaned),
        mimeType: detectedMime,
      });
    }
  }

  return previews;
}

export function countTurnPreviewImages(log) {
  let total = 0;
  for (const item of Array.isArray(log) ? log : []) {
    if (Array.isArray(item?.previewImages)) {
      total += item.previewImages.length;
    }
  }
  return total;
}

export function collectTurnToolPreviews(log, maxTotal = DEFAULT_PREVIEW_MAX_IMAGES_PER_TURN) {
  const out = [];
  let remaining = Math.max(0, Number(maxTotal) || 0);
  for (const item of Array.isArray(log) ? log : []) {
    if (remaining <= 0) break;
    if (!item || item.isError === true || !Array.isArray(item.previewImages) || item.previewImages.length === 0) {
      continue;
    }
    const safeImages = item.previewImages
      .filter((img) => img && typeof img.dataUrl === 'string' && img.dataUrl.startsWith('data:image/') && ALLOWED_PREVIEW_IMAGE_MIMES.has(normalizeMimeType(img.mimeType)))
      .slice(0, remaining)
      .map((img) => ({
        dataUrl: img.dataUrl,
        mimeType: normalizeMimeType(img.mimeType),
        ...(Number.isSafeInteger(img.width) && img.width > 0 ? { width: img.width } : {}),
        ...(Number.isSafeInteger(img.height) && img.height > 0 ? { height: img.height } : {}),
      }));
    if (safeImages.length === 0) continue;
    remaining -= safeImages.length;
    out.push({
      ...(item.toolCallId ? { toolCallId: String(item.toolCallId) } : {}),
      tool: String(item.tool || ''),
      ...(item.label ? { label: String(item.label) } : {}),
      ...(Number.isFinite(item.ms) ? { ms: item.ms } : {}),
      previewImages: safeImages,
    });
  }
  return out;
}

// Keep persisted session turns safely within the HTTP /history proxy cap by
// preserving the newest preview thumbnails and stripping previewImages from
// older turns once the session-wide image count or byte budget is reached.
export function pruneSessionTurnPreviews(turns, {
  maxImages = DEFAULT_SESSION_PREVIEW_MAX_IMAGES,
  maxTotalBytes = DEFAULT_SESSION_PREVIEW_MAX_BYTES,
} = {}) {
  if (!Array.isArray(turns) || turns.length === 0) return [];
  let remainingImages = Math.max(0, Number(maxImages) || 0);
  let remainingBytes = Math.max(0, Number(maxTotalBytes) || 0);
  const result = new Array(turns.length);

  for (let turnIdx = turns.length - 1; turnIdx >= 0; turnIdx -= 1) {
    const turn = turns[turnIdx];
    if (!turn || !Array.isArray(turn.toolCalls) || turn.toolCalls.length === 0) {
      result[turnIdx] = turn;
      continue;
    }
    let turnChanged = false;
    const nextCalls = new Array(turn.toolCalls.length);
    for (let callIdx = turn.toolCalls.length - 1; callIdx >= 0; callIdx -= 1) {
      const call = turn.toolCalls[callIdx];
      if (!call || !Array.isArray(call.previewImages) || call.previewImages.length === 0) {
        nextCalls[callIdx] = call;
        continue;
      }
      const keptReversed = [];
      for (let imgIdx = call.previewImages.length - 1; imgIdx >= 0; imgIdx -= 1) {
        const img = call.previewImages[imgIdx];
        const size = typeof img?.dataUrl === 'string' ? img.dataUrl.length : 0;
        if (size > 0 && remainingImages > 0 && size <= remainingBytes) {
          keptReversed.push(img);
          remainingImages -= 1;
          remainingBytes -= size;
        }
      }
      if (keptReversed.length === call.previewImages.length) {
        nextCalls[callIdx] = call;
      } else {
        turnChanged = true;
        const { previewImages: _dropped, ...rest } = call;
        nextCalls[callIdx] = keptReversed.length > 0
          ? { ...rest, previewImages: keptReversed.reverse() }
          : rest;
      }
    }
    result[turnIdx] = turnChanged ? { ...turn, toolCalls: nextCalls } : turn;
  }

  return result;
}
