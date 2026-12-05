//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <stdatomic.h>
#include <stdint.h>

extern int beeftvCheckoutURLAllowed(char *rawURL, char *returnOrigin);
extern int beeftvCheckoutPopupURLAllowed(char *rawURL, char *returnOrigin);
extern int beeftvCheckoutURLIsReturn(char *rawURL, char *returnOrigin);
extern void beeftvCheckoutWindowFailed(uint64_t generation, char *reason);

static const NSInteger kWebKitErrorFrameLoadInterruptedByPolicyChange = 102;

@interface BeefTVCheckoutWindowController : NSObject <NSWindowDelegate, WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, copy) NSString *returnOrigin;
@property (nonatomic, assign) uint64_t generation;
- (BOOL)openURL:(NSString *)urlString title:(NSString *)title returnOrigin:(NSString *)returnOrigin generation:(uint64_t)generation;
- (void)closeWindowProgrammatic;
@end

static BeefTVCheckoutWindowController *gCheckoutController = nil;

@implementation BeefTVCheckoutWindowController

- (void)teardownWindow {
    if (self.webView != nil) {
        self.webView.navigationDelegate = nil;
        self.webView.UIDelegate = nil;
        [self.webView stopLoading];
        [self.webView removeFromSuperview];
        self.webView = nil;
    }
    if (self.window != nil) {
        NSWindow *win = self.window;
        self.window = nil;
        win.delegate = nil;
        [win orderOut:nil];
        [win close];
    }
    self.returnOrigin = nil;
}

- (void)focusMainAppWindowExcluding:(NSWindow *)excludedWindow {
    if (NSApp == nil || ![NSApp isActive]) {
        return;
    }
    for (NSWindow *win in [NSApp windows]) {
        if (win != excludedWindow && win != self.window && [win isVisible]) {
            [win makeKeyAndOrderFront:nil];
            break;
        }
    }
}

- (BOOL)openURL:(NSString *)urlString title:(NSString *)title returnOrigin:(NSString *)returnOrigin generation:(uint64_t)generation {
    if (NSApp == nil) {
        return NO;
    }
    NSURL *targetURL = [NSURL URLWithString:urlString];
    if (targetURL == nil) {
        [self teardownWindow];
        return NO;
    }

    [self teardownWindow];
    self.returnOrigin = returnOrigin ?: @"";
    self.generation = generation;

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];

    NSRect frame = NSMakeRect(0, 0, 540, 740);
    NSWindowStyleMask style = NSWindowStyleMaskTitled |
                              NSWindowStyleMaskClosable |
                              NSWindowStyleMaskResizable |
                              NSWindowStyleMaskMiniaturizable;
    NSWindow *win = [[NSWindow alloc] initWithContentRect:frame
                                                styleMask:style
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    win.title = (title != nil && title.length > 0) ? title : @"账户充值";
    win.minSize = NSMakeSize(420, 560);
    win.releasedWhenClosed = NO;
    win.delegate = self;

    NSWindow *parent = [NSApp mainWindow];
    if (parent != nil && parent.isVisible) {
        NSRect pFrame = parent.frame;
        CGFloat x = pFrame.origin.x + (pFrame.size.width - frame.size.width) * 0.5;
        CGFloat y = pFrame.origin.y + (pFrame.size.height - frame.size.height) * 0.5;
        [win setFrameOrigin:NSMakePoint(x, y)];
    } else {
        [win center];
    }

    WKWebView *wv = [[WKWebView alloc] initWithFrame:win.contentView.bounds configuration:config];
    wv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    wv.navigationDelegate = self;
    wv.UIDelegate = self;
    [win.contentView addSubview:wv];

    self.window = win;
    self.webView = wv;

    [wv loadRequest:[NSURLRequest requestWithURL:targetURL]];
    [NSApp activateIgnoringOtherApps:YES];
    [win makeKeyAndOrderFront:nil];
    return YES;
}

- (void)closeWindowProgrammatic {
    NSWindow *closingWin = self.window;
    BOOL wasKey = (closingWin != nil && [closingWin isKeyWindow]);
    [self teardownWindow];
    if (wasKey) {
        [self focusMainAppWindowExcluding:closingWin];
    }
}

- (void)reportFailureAndCloseForGeneration:(uint64_t)gen reason:(NSString *)reason {
    if (self.generation != gen || self.window == nil) {
        return;
    }
    [self closeWindowProgrammatic];
    const char *cReason = [(reason ?: @"") UTF8String];
    beeftvCheckoutWindowFailed(gen, (char *)(cReason ? cReason : ""));
}

- (void)windowWillClose:(NSNotification *)notification {
    NSWindow *closingWin = (NSWindow *)notification.object ?: self.window;
    if (self.webView != nil) {
        self.webView.navigationDelegate = nil;
        self.webView.UIDelegate = nil;
        [self.webView stopLoading];
        self.webView = nil;
    }
    if (self.window != nil) {
        self.window.delegate = nil;
        self.window = nil;
    }
    self.returnOrigin = nil;
    [self focusMainAppWindowExcluding:closingWin];
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    NSURL *url = navigationAction.request.URL;
    NSString *abs = url.absoluteString ?: @"";
    BOOL isMainFrame = (navigationAction.targetFrame == nil || navigationAction.targetFrame.isMainFrame);

    if (isMainFrame) {
        const char *cAbs = [abs UTF8String];
        const char *cOrigin = [(self.returnOrigin ?: @"") UTF8String];
        if (cAbs != NULL && cOrigin != NULL && beeftvCheckoutURLIsReturn((char *)cAbs, (char *)cOrigin) != 0) {
            uint64_t expectedGen = self.generation;
            decisionHandler(WKNavigationActionPolicyCancel);
            dispatch_async(dispatch_get_main_queue(), ^{
                if (self.generation == expectedGen) {
                    [self closeWindowProgrammatic];
                }
            });
            return;
        }
        if (cAbs == NULL || beeftvCheckoutURLAllowed((char *)cAbs, (char *)(cOrigin ? cOrigin : "")) == 0) {
            decisionHandler(WKNavigationActionPolicyCancel);
            return;
        }
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView
didFailProvisionalNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    if (error == nil) {
        return;
    }
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
        return;
    }
    if ([error.domain isEqualToString:@"WebKitErrorDomain"] && error.code == kWebKitErrorFrameLoadInterruptedByPolicyChange) {
        return;
    }
    uint64_t gen = self.generation;
    dispatch_async(dispatch_get_main_queue(), ^{
        [self reportFailureAndCloseForGeneration:gen reason:@"应用内支付窗口加载失败，请点击「在系统浏览器中打开」完成付款。"];
    });
}

- (void)webView:(WKWebView *)webView
didFailNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    if (error == nil) {
        return;
    }
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
        return;
    }
    if ([error.domain isEqualToString:@"WebKitErrorDomain"] && error.code == kWebKitErrorFrameLoadInterruptedByPolicyChange) {
        return;
    }
    uint64_t gen = self.generation;
    dispatch_async(dispatch_get_main_queue(), ^{
        [self reportFailureAndCloseForGeneration:gen reason:@"应用内支付窗口加载中断，请点击「在系统浏览器中打开」完成付款。"];
    });
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    (void)webView;
    uint64_t gen = self.generation;
    dispatch_async(dispatch_get_main_queue(), ^{
        [self reportFailureAndCloseForGeneration:gen reason:@"应用内支付窗口异常退出，请点击「在系统浏览器中打开」完成付款。"];
    });
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
forNavigationAction:(WKNavigationAction *)navigationAction
windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)configuration;
    (void)windowFeatures;
    // Handle bank 3DS / payment popups within the same checkout WebView when HTTPS-allowed.
    // Ignore empty or about:blank popups so scripts never wipe the active checkout page.
    NSURL *url = navigationAction.request.URL;
    NSString *abs = url.absoluteString ?: @"";
    const char *cAbs = [abs UTF8String];
    const char *cOrigin = [(self.returnOrigin ?: @"") UTF8String];
    if (url == nil || cAbs == NULL || cAbs[0] == '\0') {
        return nil;
    }
    if (cOrigin != NULL && beeftvCheckoutURLIsReturn((char *)cAbs, (char *)cOrigin) != 0) {
        uint64_t expectedGen = self.generation;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (self.generation == expectedGen) {
                [self closeWindowProgrammatic];
            }
        });
        return nil;
    }
    if (beeftvCheckoutPopupURLAllowed((char *)cAbs, (char *)(cOrigin ? cOrigin : "")) != 0) {
        [webView loadRequest:navigationAction.request];
    }
    return nil;
}

@end

int beeftvOpenCheckoutWindow(const char *urlStr, const char *titleStr, const char *returnOriginStr, uint64_t generation) {
    @autoreleasepool {
        if (urlStr == NULL || urlStr[0] == '\0') {
            return 0;
        }
        // Fail fast in headless / --harness-runtime processes where Cocoa has not started.
        if (NSApp == nil) {
            return 0;
        }
        NSString *urlNS = [NSString stringWithUTF8String:urlStr];
        NSString *titleNS = (titleStr != NULL) ? [NSString stringWithUTF8String:titleStr] : @"账户充值";
        NSString *originNS = (returnOriginStr != NULL) ? [NSString stringWithUTF8String:returnOriginStr] : @"";
        if (urlNS == nil) {
            return 0;
        }

        if ([NSThread isMainThread]) {
            if (gCheckoutController == nil) {
                gCheckoutController = [[BeefTVCheckoutWindowController alloc] init];
            }
            return [gCheckoutController openURL:urlNS title:titleNS returnOrigin:originNS generation:generation] ? 1 : 0;
        }

        __block int ok = 0;
        __block atomic_bool timedOut = ATOMIC_VAR_INIT(false);
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        dispatch_async(dispatch_get_main_queue(), ^{
            @autoreleasepool {
                if (!atomic_load(&timedOut) && NSApp != nil) {
                    if (gCheckoutController == nil) {
                        gCheckoutController = [[BeefTVCheckoutWindowController alloc] init];
                    }
                    ok = [gCheckoutController openURL:urlNS title:titleNS returnOrigin:originNS generation:generation] ? 1 : 0;
                }
                dispatch_semaphore_signal(sem);
            }
        });
        dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC));
        if (dispatch_semaphore_wait(sem, deadline) != 0) {
            atomic_store(&timedOut, true);
            return 0;
        }
        return ok;
    }
}

void beeftvCloseCheckoutWindow(void) {
    @autoreleasepool {
        if (NSApp == nil) {
            return;
        }
        void (^work)(void) = ^{
            @autoreleasepool {
                if (gCheckoutController != nil) {
                    [gCheckoutController closeWindowProgrammatic];
                }
            }
        };
        if ([NSThread isMainThread]) {
            work();
        } else {
            dispatch_async(dispatch_get_main_queue(), work);
        }
    }
}
