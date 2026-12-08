//go:build darwin && cgo

package editing

/*
#cgo LDFLAGS: -framework CoreGraphics -framework CoreText -framework CoreFoundation
#include <CoreGraphics/CoreGraphics.h>
#include <CoreText/CoreText.h>
#include <CoreFoundation/CoreFoundation.h>
#include <stdlib.h>

static void addRoundedRectPath(CGContextRef ctx, double x, double y, double w, double h, double r) {
	if (r > w / 2.0) r = w / 2.0;
	if (r > h / 2.0) r = h / 2.0;
	CGContextBeginPath(ctx);
	CGContextMoveToPoint(ctx, (CGFloat)(x + r), (CGFloat)y);
	CGContextAddLineToPoint(ctx, (CGFloat)(x + w - r), (CGFloat)y);
	CGContextAddQuadCurveToPoint(ctx, (CGFloat)(x + w), (CGFloat)y, (CGFloat)(x + w), (CGFloat)(y + r));
	CGContextAddLineToPoint(ctx, (CGFloat)(x + w), (CGFloat)(y + h - r));
	CGContextAddQuadCurveToPoint(ctx, (CGFloat)(x + w), (CGFloat)(y + h), (CGFloat)(x + w - r), (CGFloat)(y + h));
	CGContextAddLineToPoint(ctx, (CGFloat)(x + r), (CGFloat)(y + h));
	CGContextAddQuadCurveToPoint(ctx, (CGFloat)x, (CGFloat)(y + h), (CGFloat)x, (CGFloat)(y + h - r));
	CGContextAddLineToPoint(ctx, (CGFloat)x, (CGFloat)(y + r));
	CGContextAddQuadCurveToPoint(ctx, (CGFloat)x, (CGFloat)y, (CGFloat)(x + r), (CGFloat)y);
	CGContextClosePath(ctx);
}

static int renderSubtitleRGBA(
	const char *utf8Text,
	int width,
	int height,
	double fontSize,
	int marginX,
	int marginY,
	double fillR, double fillG, double fillB,
	double strokeR, double strokeG, double strokeB, double strokeA,
	double strokeFactor,
	double boxAlpha,
	double shadowAlpha,
	int positionMode,
	unsigned char *buf
) {
	if (!utf8Text || width <= 0 || height <= 0 || !buf) {
		return -1;
	}
	CFStringRef fullStr = CFStringCreateWithCString(kCFAllocatorDefault, utf8Text, kCFStringEncodingUTF8);
	if (!fullStr) {
		return -2;
	}
	CTFontRef font = CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, (CGFloat)fontSize, NULL);
	if (!font) {
		CFRelease(fullStr);
		return -3;
	}
	CFTypeRef keys[] = { kCTFontAttributeName, kCTForegroundColorFromContextAttributeName };
	CFTypeRef values[] = { font, kCFBooleanTrue };
	CFDictionaryRef attrs = CFDictionaryCreate(kCFAllocatorDefault, keys, values, 2, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);

	CFArrayRef paragraphs = CFStringCreateArrayBySeparatingStrings(kCFAllocatorDefault, fullStr, CFSTR("\n"));
	CFMutableArrayRef lines = CFArrayCreateMutable(kCFAllocatorDefault, 0, &kCFTypeArrayCallBacks);
	double maxLineWidth = (double)(width - 2 * marginX);
	if (maxLineWidth < 1.0) {
		maxLineWidth = 1.0;
	}

	CFIndex paraCount = paragraphs ? CFArrayGetCount(paragraphs) : 0;
	for (CFIndex i = 0; i < paraCount; i++) {
		CFStringRef para = (CFStringRef)CFArrayGetValueAtIndex(paragraphs, i);
		CFIndex paraLen = CFStringGetLength(para);
		if (paraLen == 0) {
			CFAttributedStringRef emptyAttr = CFAttributedStringCreate(kCFAllocatorDefault, CFSTR(" "), attrs);
			CTLineRef emptyLine = CTLineCreateWithAttributedString(emptyAttr);
			CFArrayAppendValue(lines, emptyLine);
			CFRelease(emptyLine);
			CFRelease(emptyAttr);
			continue;
		}
		CFAttributedStringRef attrStr = CFAttributedStringCreate(kCFAllocatorDefault, para, attrs);
		CTTypesetterRef typesetter = CTTypesetterCreateWithAttributedString(attrStr);
		CFIndex start = 0;
		while (start < paraLen) {
			CFIndex count = CTTypesetterSuggestClusterBreak(typesetter, start, maxLineWidth);
			if (count <= 0) {
				count = 1;
			}
			CTLineRef line = CTTypesetterCreateLine(typesetter, CFRangeMake(start, count));
			CFArrayAppendValue(lines, line);
			CFRelease(line);
			start += count;
		}
		CFRelease(typesetter);
		CFRelease(attrStr);
	}

	CFIndex lineCount = CFArrayGetCount(lines);
	double lineStep = fontSize * 1.35;
	double blockHeight = (double)lineCount * lineStep;
	if (blockHeight > (double)height * 0.8) {
		CFRelease(lines);
		if (paragraphs) CFRelease(paragraphs);
		CFRelease(attrs);
		CFRelease(font);
		CFRelease(fullStr);
		return -4;
	}

	CGColorSpaceRef colorSpace = CGColorSpaceCreateDeviceRGB();
	CGContextRef ctx = CGBitmapContextCreate(buf, (size_t)width, (size_t)height, 8, (size_t)(width * 4), colorSpace, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
	if (!ctx) {
		CGColorSpaceRelease(colorSpace);
		CFRelease(lines);
		if (paragraphs) CFRelease(paragraphs);
		CFRelease(attrs);
		CFRelease(font);
		CFRelease(fullStr);
		return -5;
	}

	CGContextSetShouldAntialias(ctx, true);
	CGContextSetShouldSmoothFonts(ctx, false);
	CGContextSetLineJoin(ctx, kCGLineJoinRound);
	CGContextSetLineCap(ctx, kCGLineCapRound);
	double strokeWidth = (fontSize / 10.0) * strokeFactor;
	if (strokeFactor > 0.0 && strokeWidth < 2.0) {
		strokeWidth = 2.0;
	}
	CGContextSetLineWidth(ctx, (CGFloat)strokeWidth);

	double baseBottomY = (double)marginY;
	if (positionMode == 1) {
		baseBottomY = ((double)height - blockHeight) / 2.0;
	} else if (positionMode == 2) {
		baseBottomY = (double)height - (double)marginY - blockHeight;
	}

	if (boxAlpha > 0.0) {
		double padX = fontSize * 0.45;
		if (padX < 8.0) padX = 8.0;
		double padY = fontSize * 0.22;
		if (padY < 4.0) padY = 4.0;
		double radius = fontSize * 0.22;
		if (radius < 4.0) radius = 4.0;
		for (CFIndex idx = 0; idx < lineCount; idx++) {
			CTLineRef line = (CTLineRef)CFArrayGetValueAtIndex(lines, idx);
			CGFloat ascent = 0, descent = 0, leading = 0;
			double typoWidth = CTLineGetTypographicBounds(line, &ascent, &descent, &leading);
			if (typoWidth <= 1.0) continue;
			double x = ((double)width - typoWidth) / 2.0;
			if (x < (double)marginX * 0.5) x = (double)marginX * 0.5;
			double y = baseBottomY + (double)(lineCount - 1 - idx) * lineStep + (double)descent;
			CGContextSaveGState(ctx);
			CGContextSetRGBFillColor(ctx, 0.0, 0.0, 0.0, (CGFloat)boxAlpha);
			addRoundedRectPath(ctx, x - padX, y - (double)descent - padY * 0.75, typoWidth + padX * 2.0, (double)ascent + (double)descent + padY * 1.5, radius);
			CGContextFillPath(ctx);
			CGContextRestoreGState(ctx);
		}
	}

	for (CFIndex idx = 0; idx < lineCount; idx++) {
		CTLineRef line = (CTLineRef)CFArrayGetValueAtIndex(lines, idx);
		CGFloat ascent = 0, descent = 0, leading = 0;
		double typoWidth = CTLineGetTypographicBounds(line, &ascent, &descent, &leading);
		double x = ((double)width - typoWidth) / 2.0;
		if (x < (double)marginX * 0.5) {
			x = (double)marginX * 0.5;
		}
		double y = baseBottomY + (double)(lineCount - 1 - idx) * lineStep + (double)descent;

		if (shadowAlpha > 0.0) {
			CGFloat comps[4] = { 0.0, 0.0, 0.0, (CGFloat)shadowAlpha };
			CGColorRef shadowColor = CGColorCreate(colorSpace, comps);
			if (shadowColor) {
				CGContextSaveGState(ctx);
				CGContextSetShadowWithColor(ctx, CGSizeMake(0.0, (CGFloat)(-fontSize * 0.06)), (CGFloat)(fontSize * 0.25), shadowColor);
				CGContextSetTextDrawingMode(ctx, kCGTextFill);
				CGContextSetRGBFillColor(ctx, (CGFloat)fillR, (CGFloat)fillG, (CGFloat)fillB, 1.0);
				CGContextSetTextPosition(ctx, (CGFloat)x, (CGFloat)y);
				CTLineDraw(line, ctx);
				CGContextRestoreGState(ctx);
				CGColorRelease(shadowColor);
			}
		}

		if (strokeFactor > 0.0 && strokeA > 0.0) {
			CGContextSetTextDrawingMode(ctx, kCGTextStroke);
			CGContextSetRGBStrokeColor(ctx, (CGFloat)strokeR, (CGFloat)strokeG, (CGFloat)strokeB, (CGFloat)strokeA);
			CGContextSetTextPosition(ctx, (CGFloat)x, (CGFloat)y);
			CTLineDraw(line, ctx);
		}

		CGContextSetTextDrawingMode(ctx, kCGTextFill);
		CGContextSetRGBFillColor(ctx, (CGFloat)fillR, (CGFloat)fillG, (CGFloat)fillB, 1.0);
		CGContextSetTextPosition(ctx, (CGFloat)x, (CGFloat)y);
		CTLineDraw(line, ctx);
	}

	CGContextRelease(ctx);
	CGColorSpaceRelease(colorSpace);
	CFRelease(lines);
	if (paragraphs) CFRelease(paragraphs);
	CFRelease(attrs);
	CFRelease(font);
	CFRelease(fullStr);
	return 0;
}
*/
import "C"

import (
	"fmt"
	"image"
	"math"
	"strings"
	"unsafe"
)

func rasterizeSubtitleFrame(text string, width, height int, style ResolvedSubtitleStyle) (image.Image, error) {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	baseFontSize := math.Min(float64(height)/24.0, float64(width)/18.0)
	fontSize := math.Max(1, math.Round(baseFontSize*style.FontScale))
	marginX := max(1, int(math.Round(float64(width)*0.08)))
	marginY := max(1, int(math.Round(float64(height)*0.07)))

	pix := make([]byte, width*height*4)
	cText := C.CString(normalized)
	defer C.free(unsafe.Pointer(cText))

	rc := C.renderSubtitleRGBA(
		cText,
		C.int(width),
		C.int(height),
		C.double(fontSize),
		C.int(marginX),
		C.int(marginY),
		C.double(style.FillR),
		C.double(style.FillG),
		C.double(style.FillB),
		C.double(style.StrokeR),
		C.double(style.StrokeG),
		C.double(style.StrokeB),
		C.double(style.StrokeA),
		C.double(style.StrokeFactor),
		C.double(style.BoxAlpha),
		C.double(style.ShadowAlpha),
		C.int(style.PositionMode),
		(*C.uchar)(unsafe.Pointer(&pix[0])),
	)
	if rc == -4 {
		return nil, fmt.Errorf("字幕过长，请拆分后导出")
	}
	if rc != 0 {
		return nil, fmt.Errorf("渲染字幕图层失败（code=%d）", int(rc))
	}
	return &image.RGBA{
		Pix:    pix,
		Stride: width * 4,
		Rect:   image.Rect(0, 0, width, height),
	}, nil
}
