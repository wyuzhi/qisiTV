//go:build darwin && cgo

package mediatools

/*
#cgo LDFLAGS: -framework CoreGraphics -framework CoreText -framework CoreFoundation
#include <CoreGraphics/CoreGraphics.h>
#include <CoreText/CoreText.h>
#include <CoreFoundation/CoreFoundation.h>
#include <math.h>
#include <stdlib.h>

static void addLabelPillPath(CGContextRef ctx, double x, double y, double w, double h, double r) {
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

static void labelPadding(double fontSize, int styleMode, double *padX, double *padY) {
	if (styleMode == 0) {
		*padX = fontSize * 0.55;
		if (*padX < 6.0) *padX = 6.0;
		*padY = fontSize * 0.30;
		if (*padY < 4.0) *padY = 4.0;
	} else {
		*padX = fontSize * 0.28;
		if (*padX < 4.0) *padX = 4.0;
		*padY = fontSize * 0.28;
		if (*padY < 4.0) *padY = 4.0;
	}
}

static CTLineRef createLabelLine(CFStringRef str, double fontSize, CTFontRef *outFont) {
	CTFontRef font = CTFontCreateUIFontForLanguage(kCTFontUIFontSystem, (CGFloat)fontSize, NULL);
	if (!font) {
		return NULL;
	}
	CFTypeRef keys[] = { kCTFontAttributeName, kCTForegroundColorFromContextAttributeName };
	CFTypeRef values[] = { font, kCFBooleanTrue };
	CFDictionaryRef attrs = CFDictionaryCreate(
		kCFAllocatorDefault, keys, values, 2,
		&kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks
	);
	if (!attrs) {
		CFRelease(font);
		return NULL;
	}
	CFAttributedStringRef attrStr = CFAttributedStringCreate(kCFAllocatorDefault, str, attrs);
	CFRelease(attrs);
	if (!attrStr) {
		CFRelease(font);
		return NULL;
	}
	CTLineRef line = CTLineCreateWithAttributedString(attrStr);
	CFRelease(attrStr);
	if (!line) {
		CFRelease(font);
		return NULL;
	}
	*outFont = font;
	return line;
}

static int measureLabelBadge(
	const char *utf8Text,
	double fontSize,
	int maxWidth,
	int styleMode,
	double *outFontSize,
	int *outWidth,
	int *outHeight
) {
	if (!utf8Text || fontSize <= 0.0 || maxWidth <= 0 || !outFontSize || !outWidth || !outHeight) {
		return -1;
	}
	CFStringRef str = CFStringCreateWithCString(kCFAllocatorDefault, utf8Text, kCFStringEncodingUTF8);
	if (!str) {
		return -2;
	}
	CTFontRef font = NULL;
	CTLineRef line = createLabelLine(str, fontSize, &font);
	if (!line) {
		CFRelease(str);
		return -3;
	}
	CGFloat ascent = 0, descent = 0, leading = 0;
	double typoWidth = CTLineGetTypographicBounds(line, &ascent, &descent, &leading);
	double padX = 0, padY = 0;
	labelPadding(fontSize, styleMode, &padX, &padY);
	double totalW = typoWidth + padX * 2.0 + 2.0;

	if (totalW > (double)maxWidth && maxWidth > 20) {
		double scaled = fontSize * (((double)maxWidth - 2.0) / (typoWidth + padX * 2.0));
		if (scaled < 8.0) {
			scaled = 8.0;
		}
		CFRelease(line);
		CFRelease(font);
		fontSize = scaled;
		font = NULL;
		line = createLabelLine(str, fontSize, &font);
		if (!line) {
			CFRelease(str);
			return -4;
		}
		typoWidth = CTLineGetTypographicBounds(line, &ascent, &descent, &leading);
		labelPadding(fontSize, styleMode, &padX, &padY);
		totalW = typoWidth + padX * 2.0 + 2.0;
	}

	int w = (int)ceil(totalW);
	int h = (int)ceil((double)ascent + (double)descent + padY * 2.0 + 2.0);
	if (w < 4) w = 4;
	if (h < 4) h = 4;
	if (w > maxWidth) w = maxWidth;

	*outFontSize = fontSize;
	*outWidth = w;
	*outHeight = h;

	CFRelease(line);
	CFRelease(font);
	CFRelease(str);
	return 0;
}

static int renderLabelBadgeRGBA(
	const char *utf8Text,
	double fontSize,
	int width,
	int height,
	int styleMode,
	double opacity,
	unsigned char *buf
) {
	if (!utf8Text || width <= 0 || height <= 0 || !buf) {
		return -1;
	}
	CFStringRef str = CFStringCreateWithCString(kCFAllocatorDefault, utf8Text, kCFStringEncodingUTF8);
	if (!str) {
		return -2;
	}
	CTFontRef font = NULL;
	CTLineRef line = createLabelLine(str, fontSize, &font);
	if (!line) {
		CFRelease(str);
		return -3;
	}
	CGColorSpaceRef colorSpace = CGColorSpaceCreateDeviceRGB();
	CGContextRef ctx = CGBitmapContextCreate(
		buf, (size_t)width, (size_t)height, 8, (size_t)(width * 4),
		colorSpace, kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big
	);
	if (!ctx) {
		CGColorSpaceRelease(colorSpace);
		CFRelease(line);
		CFRelease(font);
		CFRelease(str);
		return -4;
	}

	CGContextSetShouldAntialias(ctx, true);
	CGContextSetShouldSmoothFonts(ctx, false);
	CGContextSetLineJoin(ctx, kCGLineJoinRound);
	CGContextSetLineCap(ctx, kCGLineCapRound);

	CGFloat ascent = 0, descent = 0, leading = 0;
	double typoWidth = CTLineGetTypographicBounds(line, &ascent, &descent, &leading);
	double textX = ((double)width - typoWidth) / 2.0;
	if (textX < 1.0) {
		textX = 1.0;
	}
	double textY = ((double)height - ((double)ascent + (double)descent)) / 2.0 + (double)descent;

	if (styleMode == 0) {
		double pillX = 1.0;
		double pillY = 1.0;
		double pillW = (double)width - 2.0;
		double pillH = (double)height - 2.0;
		double radius = pillH / 2.0;

		CGContextSaveGState(ctx);
		CGContextSetRGBFillColor(ctx, 15.0 / 255.0, 18.0 / 255.0, 24.0 / 255.0, (CGFloat)(0.62 * opacity));
		addLabelPillPath(ctx, pillX, pillY, pillW, pillH, radius);
		CGContextFillPath(ctx);
		CGContextRestoreGState(ctx);

		CGContextSaveGState(ctx);
		CGContextSetRGBStrokeColor(ctx, 1.0, 1.0, 1.0, (CGFloat)(0.22 * opacity));
		CGContextSetLineWidth(ctx, 1.0);
		addLabelPillPath(ctx, pillX + 0.5, pillY + 0.5, pillW - 1.0, pillH - 1.0, radius);
		CGContextStrokePath(ctx);
		CGContextRestoreGState(ctx);

		CGContextSetTextDrawingMode(ctx, kCGTextFill);
		CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, (CGFloat)opacity);
		CGContextSetTextPosition(ctx, (CGFloat)textX, (CGFloat)textY);
		CTLineDraw(line, ctx);
	} else {
		CGFloat shadowComps[4] = { 0.0, 0.0, 0.0, (CGFloat)(0.68 * opacity) };
		CGColorRef shadowColor = CGColorCreate(colorSpace, shadowComps);
		if (shadowColor) {
			CGContextSaveGState(ctx);
			CGContextSetShadowWithColor(ctx, CGSizeMake(0.0, (CGFloat)(-fontSize * 0.05)), (CGFloat)(fontSize * 0.18), shadowColor);
			CGContextSetTextDrawingMode(ctx, kCGTextFill);
			CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, (CGFloat)opacity);
			CGContextSetTextPosition(ctx, (CGFloat)textX, (CGFloat)textY);
			CTLineDraw(line, ctx);
			CGContextRestoreGState(ctx);
			CGColorRelease(shadowColor);
		}

		double strokeWidth = fontSize * 0.10;
		if (strokeWidth < 1.5) strokeWidth = 1.5;
		CGContextSetLineWidth(ctx, (CGFloat)strokeWidth);
		CGContextSetTextDrawingMode(ctx, kCGTextStroke);
		CGContextSetRGBStrokeColor(ctx, 0.0, 0.0, 0.0, (CGFloat)(0.72 * opacity));
		CGContextSetTextPosition(ctx, (CGFloat)textX, (CGFloat)textY);
		CTLineDraw(line, ctx);

		CGContextSetTextDrawingMode(ctx, kCGTextFill);
		CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, (CGFloat)opacity);
		CGContextSetTextPosition(ctx, (CGFloat)textX, (CGFloat)textY);
		CTLineDraw(line, ctx);
	}

	CGContextRelease(ctx);
	CGColorSpaceRelease(colorSpace);
	CFRelease(line);
	CFRelease(font);
	CFRelease(str);
	return 0;
}
*/
import "C"

import (
	"context"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"unsafe"
)

func applyVideoLabel(
	ctx context.Context,
	ffmpegBin string,
	srcPath string,
	workDir string,
	outPath string,
	facts MediaMetadata,
	opts VideoLabelOptions,
) error {
	displayW, displayH := displayDimensions(facts)
	fontSize, marginX, marginY := labelLayoutMetrics(displayW, displayH, opts.Scale)
	maxBadgeW := max(16, displayW-2*marginX)
	badgeImg, err := rasterizeLabelBadge(opts.Text, fontSize, maxBadgeW, opts.Style, opts.Opacity)
	if err != nil {
		return fmt.Errorf("%w：%v", ErrMediaProcessFailed, err)
	}
	badgePath := filepath.Join(workDir, "label-badge.png")
	if err := writeBadgePNG(badgePath, badgeImg); err != nil {
		return fmt.Errorf("%w：写入合规标识图层失败", ErrMediaProcessFailed)
	}

	var overlayExpr string
	switch opts.Position {
	case "top-left":
		overlayExpr = fmt.Sprintf("x=%d:y=%d", marginX, marginY)
	case "bottom-left":
		overlayExpr = fmt.Sprintf("x=%d:y=max(0\\,H-h-%d)", marginX, marginY)
	case "bottom-right":
		overlayExpr = fmt.Sprintf("x=max(0\\,W-w-%d):y=max(0\\,H-h-%d)", marginX, marginY)
	default: // top-right
		overlayExpr = fmt.Sprintf("x=max(0\\,W-w-%d):y=%d", marginX, marginY)
	}
	filter := fmt.Sprintf("[0:v:0][1:v]overlay=%s:format=auto", overlayExpr)
	if facts.Rotation != 0 && SupportsFFmpegFilter(ffmpegBin, "sidedata") {
		// FFmpeg 7 can carry the input display matrix through a complex overlay
		// after autorotation has already been applied to the pixels.
		filter += ",sidedata=mode=delete:type=DISPLAYMATRIX"
	}
	filter += "[vout]"
	prefixArgs := []string{
		"-protocol_whitelist", "file,pipe",
		"-i", srcPath,
		"-protocol_whitelist", "file,pipe",
		"-i", badgePath,
		"-filter_complex", filter,
	}
	return runVideoLabelEncode(ctx, ffmpegBin, workDir, facts.HasAudio, prefixArgs, "[vout]", outPath)
}

func rasterizeLabelBadge(text string, fontSize float64, maxWidth int, style string, opacity float64) (image.Image, error) {
	styleMode := C.int(0)
	if style == "minimal" {
		styleMode = 1
	}
	cText := C.CString(text)
	defer C.free(unsafe.Pointer(cText))

	var resolvedSize C.double
	var badgeW, badgeH C.int
	if rc := C.measureLabelBadge(cText, C.double(fontSize), C.int(maxWidth), styleMode, &resolvedSize, &badgeW, &badgeH); rc != 0 {
		return nil, fmt.Errorf("测量合规标识尺寸失败（code=%d）", int(rc))
	}
	w, h := int(badgeW), int(badgeH)
	pix := make([]byte, w*h*4)
	if rc := C.renderLabelBadgeRGBA(cText, resolvedSize, badgeW, badgeH, styleMode, C.double(opacity), (*C.uchar)(unsafe.Pointer(&pix[0]))); rc != 0 {
		return nil, fmt.Errorf("渲染合规标识图层失败（code=%d）", int(rc))
	}
	return &image.RGBA{
		Pix:    pix,
		Stride: w * 4,
		Rect:   image.Rect(0, 0, w, h),
	}, nil
}

func writeBadgePNG(path string, img image.Image) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if err := png.Encode(f, img); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}
