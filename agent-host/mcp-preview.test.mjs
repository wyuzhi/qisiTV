import { describe, expect, test } from 'bun:test';
import {
  collectTurnToolPreviews,
  countTurnPreviewImages,
  DEFAULT_SESSION_PREVIEW_MAX_BYTES,
  detectRasterMimeType,
  extractMcpPreviewImages,
  pruneSessionTurnPreviews,
} from './mcp-preview.mjs';
import { durableStreamEvents } from './durable-turn-projection.mjs';

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const SVG_BASE64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64');

describe('mcp-preview', () => {
  test('extracts safe raster previews via Pi fitImage and rejects SVG / fake / unknown MIME types', async () => {
    const calls = [];
    const fakeProcessor = {
      async prepare(bytes, mimeType, limits) {
        calls.push({ byteLength: bytes.length, mimeType, limits });
        return {
          data: TINY_PNG_BASE64,
          mimeType: 'image/jpeg',
          resized: { from: { width: 1920, height: 1080 }, to: { width: 640, height: 360 } },
        };
      },
    };

    const output = [
      { type: 'text', text: 'window state' },
      { type: 'image', mimeType: 'image/svg+xml', data: SVG_BASE64 },
      // Disguised SVG claiming image/png must be dropped before touching processor AND must not steal a slot.
      { type: 'image', mimeType: 'image/png', data: SVG_BASE64 },
      { type: 'image', mimeType: 'image/png', data: 'not!!valid!!base64' },
      { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
      { type: 'image', mimeType: 'image/jpg', data: TINY_PNG_BASE64 },
      { type: 'image', mimeType: 'image/webp', data: TINY_PNG_BASE64 },
    ];

    const previews = await extractMcpPreviewImages(output, { processor: fakeProcessor, maxImages: 2 });
    expect(previews).toHaveLength(2);
    expect(calls).toHaveLength(2);
    // Detected magic bytes win over misdeclared image/jpg MIME!
    expect(calls[0].mimeType).toBe('image/png');
    expect(calls[1].mimeType).toBe('image/png');
    expect(previews[0]).toEqual({
      dataUrl: `data:image/jpeg;base64,${TINY_PNG_BASE64}`,
      mimeType: 'image/jpeg',
    });
    expect(calls[0].limits).toEqual({ maxWidth: 640, maxHeight: 400, maxBytes: 48 * 1024 });
  });

  test('fails closed when processor rejects or throws instead of falling back to raw bytes', async () => {
    const rejectingProcessor = {
      async prepare() {
        return undefined;
      },
    };
    const throwingProcessor = {
      async prepare() {
        throw new Error('corrupt image');
      },
    };

    expect(await extractMcpPreviewImages([
      { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ], { processor: rejectingProcessor, maxBytes: 1024 })).toEqual([]);

    expect(await extractMcpPreviewImages([
      { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
    ], { processor: throwingProcessor, maxBytes: 1024 })).toEqual([]);
  });

  test('falls back safely only for magic-byte-verified raster images within maxBytes when processor is unavailable', async () => {
    const oversizedPngHeader = Buffer.concat([
      Buffer.from(TINY_PNG_BASE64, 'base64'),
      Buffer.alloc(2048, 0x00),
    ]).toString('base64');
    const previews = await extractMcpPreviewImages([
      { type: 'image', mimeType: 'image/png', data: SVG_BASE64 },
      { type: 'image', mimeType: 'image/png', data: oversizedPngHeader },
      { type: 'image', mimeType: 'image/jpg', data: TINY_PNG_BASE64 },
    ], { processor: null, maxBytes: 1024 });

    expect(previews).toEqual([
      {
        dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
        mimeType: 'image/png',
      },
    ]);
    expect(detectRasterMimeType(Buffer.from('<svg></svg>'))).toBeNull();
  });

  test('collectTurnToolPreviews skips errors, unsafe mimes, and enforces per-turn cap', () => {
    const okImg = { dataUrl: `data:image/jpeg;base64,${TINY_PNG_BASE64}`, mimeType: 'image/jpeg', width: 640, height: 360 };
    const svgImg = { dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', mimeType: 'image/svg+xml' };
    const log = [
      { toolCallId: 'c1', tool: 'mcp__cua_driver__get_window_state', label: 'cua-driver/get_window_state', isError: false, ms: 210, previewImages: [okImg, svgImg] },
      { toolCallId: 'c2', tool: 'mcp__cua_driver__get_window_state', label: 'cua-driver/get_window_state', isError: true, ms: 50, previewImages: [okImg] },
      { toolCallId: 'c3', tool: 'mcp__cua_driver__zoom', label: 'cua-driver/zoom', isError: false, ms: 120, previewImages: [okImg, okImg] },
    ];

    expect(countTurnPreviewImages(log)).toBe(5);
    const collected = collectTurnToolPreviews(log, 2);
    expect(collected).toHaveLength(2);
    expect(collected[0]).toEqual({
      toolCallId: 'c1',
      tool: 'mcp__cua_driver__get_window_state',
      label: 'cua-driver/get_window_state',
      ms: 210,
      previewImages: [okImg],
    });
    expect(collected[1].previewImages).toHaveLength(1);
  });

  test('pruneSessionTurnPreviews keeps newest screenshots and caps long sessions well under 4 MiB /history proxy limit', () => {
    const heavyDataUrl = `data:image/jpeg;base64,${'A'.repeat(42 * 1024)}`;
    // 25 turns x 6 images x 42 KB = ~6.3 MB raw -> must prune oldest turns cleanly under 512 KB.
    const turns = Array.from({ length: 25 }, (_, i) => ({
      turnId: `t-${i}`,
      reply: `turn ${i}`,
      toolCalls: Array.from({ length: 6 }, (_, j) => ({
        toolCallId: `c-${i}-${j}`,
        tool: 'mcp__cua_driver__get_window_state',
        label: 'cua-driver/get_window_state',
        isError: false,
        ms: 150,
        previewImages: [{ dataUrl: heavyDataUrl, mimeType: 'image/jpeg' }],
      })),
    }));

    const pruned = pruneSessionTurnPreviews(turns);
    expect(pruned).toHaveLength(25);
    const serializedBytes = Buffer.byteLength(JSON.stringify({ turns: pruned }), 'utf8');
    expect(serializedBytes).toBeLessThan(1024 * 1024);

    let totalKeptImages = 0;
    let totalPreviewChars = 0;
    for (const turn of pruned) {
      for (const call of turn.toolCalls) {
        if (call.previewImages) {
          totalKeptImages += call.previewImages.length;
          for (const img of call.previewImages) totalPreviewChars += img.dataUrl.length;
        }
      }
    }
    expect(totalKeptImages).toBeGreaterThan(0);
    expect(totalPreviewChars).toBeLessThanOrEqual(DEFAULT_SESSION_PREVIEW_MAX_BYTES);
    // Newest turn keeps its previews; oldest turn keeps toolCall metadata without previewImages.
    expect(pruned.at(-1)?.toolCalls.at(-1)?.previewImages).toHaveLength(1);
    expect(pruned[0]?.toolCalls[0]?.tool).toBe('mcp__cua_driver__get_window_state');
    expect(pruned[0]?.toolCalls[0]?.previewImages).toBeUndefined();
  });

  test('durableStreamEvents forwards tool_previews cleanly', () => {
    const items = [{ tool: 'mcp__cua_driver__get_window_state', previewImages: [{ dataUrl: `data:image/png;base64,${TINY_PNG_BASE64}`, mimeType: 'image/png' }] }];
    expect(durableStreamEvents({ type: 'tool_previews', items })).toEqual([{ type: 'tool_previews', items }]);
  });
});
