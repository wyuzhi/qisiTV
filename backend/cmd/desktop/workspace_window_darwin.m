//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#include <stdatomic.h>
#include <stdint.h>

extern int beeftvWorkspaceNavigationAllowed(char *rawURL, char *allowedOrigin);
extern int beeftvWorkspaceExternalURLAllowed(char *rawURL, char *allowedOrigin);
extern void beeftvWorkspaceWindowClosed(char *windowID);

@interface BeefTVWorkspaceWindowController : NSObject <NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler>
@property (nonatomic, copy) NSString *windowID;
@property (nonatomic, copy) NSString *allowedOrigin;
@property (nonatomic, strong) NSWindow *window;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) id mouseDownMonitor;
@property (nonatomic, strong) NSEvent *lastLeftMouseDownEvent;
@property (nonatomic, assign) BOOL closedNotified;
- (BOOL)openWithID:(NSString *)windowID
               url:(NSString *)urlString
     allowedOrigin:(NSString *)allowedOrigin
             title:(NSString *)title
            isDark:(BOOL)isDark
      cascadeIndex:(NSUInteger)cascadeIndex;
- (void)focusWindow;
- (void)updateTitle:(NSString *)title;
- (void)updateTheme:(BOOL)isDark;
- (void)closeProgrammatic;
@end

static void applyBeefTVWindowTheme(NSWindow *win, WKWebView *wv, BOOL isDark) {
    if (win == nil) {
        return;
    }
    NSColor *bgColor = isDark
        ? [NSColor colorWithRed:10.0 / 255.0 green:10.0 / 255.0 blue:10.0 / 255.0 alpha:1.0]
        : [NSColor whiteColor];
    win.backgroundColor = bgColor;
    if (@available(macOS 10.14, *)) {
        NSAppearanceName appearanceName = isDark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua;
        NSAppearance *appearance = [NSAppearance appearanceNamed:appearanceName];
        if (appearance != nil) {
            win.appearance = appearance;
        }
    }
    if (wv != nil) {
        if (@available(macOS 12.0, *)) {
            wv.underPageBackgroundColor = bgColor;
        }
    }
}

static NSString *const kBeefTVDragBridgeScript =
    @"(function(){"
     "if(window.__beeftvDragBridgeInstalled)return;"
     "window.__beeftvDragBridgeInstalled=true;"
     "var interactive='a,button,input,textarea,select,option,[contenteditable],[role=\"button\"],[role=\"menuitem\"],[role=\"tab\"],[role=\"textbox\"]';"
     "function isDragTarget(el){"
     "  if(!el||!(el instanceof Element))return false;"
     "  if(el.closest(interactive))return false;"
     "  var cur=el;"
     "  while(cur&&cur!==document.documentElement){"
     "    var v=(getComputedStyle(cur).getPropertyValue('--wails-draggable')||'').trim();"
     "    if(v==='no-drag')return false;"
     "    if(v==='drag')return true;"
     "    cur=cur.parentElement;"
     "  }"
     "  return false;"
     "}"
     "document.addEventListener('mousedown',function(e){"
     "  if(e.button!==0||e.detail>1)return;"
     "  if(!isDragTarget(e.target))return;"
     "  try{window.webkit.messageHandlers.beeftvDrag.postMessage({action:'drag'});}catch(_){}"
     "},true);"
     "document.addEventListener('dblclick',function(e){"
     "  if(e.button!==0)return;"
     "  if(!isDragTarget(e.target))return;"
     "  try{window.webkit.messageHandlers.beeftvDrag.postMessage({action:'zoom'});}catch(_){}"
     "},true);"
     "})();";

static NSMutableDictionary<NSString *, BeefTVWorkspaceWindowController *> *gWorkspaceWindows = nil;
static NSUInteger gWorkspaceCascadeCounter = 0;

static NSMutableDictionary<NSString *, BeefTVWorkspaceWindowController *> *workspaceWindowStore(void) {
    if (gWorkspaceWindows == nil) {
        gWorkspaceWindows = [[NSMutableDictionary alloc] init];
    }
    return gWorkspaceWindows;
}

@implementation BeefTVWorkspaceWindowController

- (void)notifyClosedOnce {
    if (self.closedNotified) {
        return;
    }
    self.closedNotified = YES;
    NSString *wid = self.windowID;
    if (wid != nil && wid.length > 0) {
        [workspaceWindowStore() removeObjectForKey:wid];
        const char *cID = [wid UTF8String];
        if (cID != NULL) {
            beeftvWorkspaceWindowClosed((char *)cID);
        }
    }
}

- (void)teardownViews {
    if (self.mouseDownMonitor != nil) {
        [NSEvent removeMonitor:self.mouseDownMonitor];
        self.mouseDownMonitor = nil;
    }
    self.lastLeftMouseDownEvent = nil;
    if (self.webView != nil) {
        [self.webView.configuration.userContentController removeScriptMessageHandlerForName:@"beeftvDrag"];
        self.webView.navigationDelegate = nil;
        self.webView.UIDelegate = nil;
        [self.webView stopLoading];
        [self.webView removeFromSuperview];
        self.webView = nil;
    }
}

- (void)closeProgrammatic {
    self.closedNotified = YES;
    [self teardownViews];
    if (self.window != nil) {
        NSWindow *win = self.window;
        self.window = nil;
        win.delegate = nil;
        [win orderOut:nil];
        [win close];
    }
}

- (BOOL)openWithID:(NSString *)windowID
               url:(NSString *)urlString
     allowedOrigin:(NSString *)allowedOrigin
             title:(NSString *)title
            isDark:(BOOL)isDark
      cascadeIndex:(NSUInteger)cascadeIndex {
    if (NSApp == nil || windowID == nil || windowID.length == 0) {
        return NO;
    }
    NSURL *targetURL = [NSURL URLWithString:urlString];
    if (targetURL == nil) {
        return NO;
    }

    self.windowID = windowID;
    self.allowedOrigin = allowedOrigin ?: @"";
    self.closedNotified = NO;

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
    config.preferences.elementFullscreenEnabled = YES;
    WKUserContentController *ucc = [[WKUserContentController alloc] init];
    [ucc addScriptMessageHandler:self name:@"beeftvDrag"];
    WKUserScript *dragScript = [[WKUserScript alloc] initWithSource:kBeefTVDragBridgeScript
                                                      injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                   forMainFrameOnly:YES];
    [ucc addUserScript:dragScript];
    config.userContentController = ucc;

    NSScreen *screen = [NSScreen mainScreen];
    NSRect visible = screen ? screen.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat width = MIN((CGFloat)1320.0, MAX((CGFloat)960.0, visible.size.width - 80.0));
    CGFloat height = MIN((CGFloat)880.0, MAX((CGFloat)680.0, visible.size.height - 80.0));

    NSRect frame = NSMakeRect(0, 0, width, height);
    NSWindowStyleMask style = NSWindowStyleMaskTitled |
                              NSWindowStyleMaskClosable |
                              NSWindowStyleMaskResizable |
                              NSWindowStyleMaskMiniaturizable |
                              NSWindowStyleMaskFullSizeContentView;
    NSWindow *win = [[NSWindow alloc] initWithContentRect:frame
                                                styleMask:style
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    win.title = (title != nil && title.length > 0) ? title : @"BeefTV";
    win.titleVisibility = NSWindowTitleHidden;
    win.titlebarAppearsTransparent = YES;
    NSToolbar *toolbar = [[NSToolbar alloc] initWithIdentifier:@"BeefTVWorkspaceToolbar"];
    win.toolbar = toolbar;
    if (@available(macOS 11.0, *)) {
        win.toolbarStyle = NSWindowToolbarStyleUnified;
        win.titlebarSeparatorStyle = NSTitlebarSeparatorStyleNone;
    }
    win.minSize = NSMakeSize(860, 600);
    win.releasedWhenClosed = NO;
    win.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    win.delegate = self;

    applyBeefTVWindowTheme(win, nil, isDark);

    NSWindow *anchor = [NSApp keyWindow] ?: [NSApp mainWindow];
    CGFloat offsetStep = (CGFloat)((cascadeIndex % 6) + 1) * 32.0;
    CGFloat originX = visible.origin.x + (visible.size.width - width) * 0.5 + offsetStep;
    CGFloat originY = visible.origin.y + (visible.size.height - height) * 0.5 - offsetStep;
    if (anchor != nil && anchor.isVisible) {
        NSRect aFrame = anchor.frame;
        originX = aFrame.origin.x + 36.0;
        originY = aFrame.origin.y - 36.0;
    }
    CGFloat maxX = visible.origin.x + visible.size.width - width;
    CGFloat maxY = visible.origin.y + visible.size.height - height;
    if (originX > maxX) originX = visible.origin.x + 28.0 + (CGFloat)((cascadeIndex % 5) * 28.0);
    if (originX < visible.origin.x) originX = visible.origin.x;
    if (originY < visible.origin.y) originY = maxY - (CGFloat)((cascadeIndex % 5) * 28.0);
    if (originY > maxY) originY = maxY;
    [win setFrameOrigin:NSMakePoint(originX, originY)];

    WKWebView *wv = [[WKWebView alloc] initWithFrame:win.contentView.bounds configuration:config];
    wv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    wv.navigationDelegate = self;
    wv.UIDelegate = self;
    applyBeefTVWindowTheme(win, wv, isDark);
    [win.contentView addSubview:wv];

    self.window = win;
    self.webView = wv;
    __weak BeefTVWorkspaceWindowController *weakSelf = self;
    self.mouseDownMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:(NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp)
                                                                  handler:^NSEvent *(NSEvent *event) {
        BeefTVWorkspaceWindowController *strongSelf = weakSelf;
        if (strongSelf != nil && event.window == strongSelf.window) {
            if (event.type == NSEventTypeLeftMouseDown) {
                strongSelf.lastLeftMouseDownEvent = event;
            } else if (event.type == NSEventTypeLeftMouseUp) {
                strongSelf.lastLeftMouseDownEvent = nil;
            }
        }
        return event;
    }];

    [wv loadRequest:[NSURLRequest requestWithURL:targetURL]];
    [NSApp activateIgnoringOtherApps:YES];
    [win makeKeyAndOrderFront:nil];
    return YES;
}

- (void)focusWindow {
    if (self.window == nil) {
        return;
    }
    if ([self.window isMiniaturized]) {
        [self.window deminiaturize:nil];
    }
    [NSApp activateIgnoringOtherApps:YES];
    [self.window makeKeyAndOrderFront:nil];
}

- (void)updateTitle:(NSString *)title {
    if (self.window != nil && title != nil && title.length > 0) {
        self.window.title = title;
    }
}

- (void)updateTheme:(BOOL)isDark {
    applyBeefTVWindowTheme(self.window, self.webView, isDark);
}

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)userContentController;
    if (self.window == nil || ![message.name isEqualToString:@"beeftvDrag"]) {
        return;
    }
    if (![message.body isKindOfClass:[NSDictionary class]]) {
        return;
    }
    NSString *action = ((NSDictionary *)message.body)[@"action"];
    BOOL isFullScreen = (self.window.styleMask & NSWindowStyleMaskFullScreen) != 0;
    if (isFullScreen) {
        return;
    }
    if ([action isEqualToString:@"drag"]) {
        NSEvent *ev = self.lastLeftMouseDownEvent;
        if (ev != nil && ev.type == NSEventTypeLeftMouseDown && ev.window == self.window) {
            [self.window performWindowDragWithEvent:ev];
        }
    } else if ([action isEqualToString:@"zoom"]) {
        [self.window performZoom:nil];
    }
}

- (void)windowWillClose:(NSNotification *)notification {
    (void)notification;
    [self teardownViews];
    if (self.window != nil) {
        self.window.delegate = nil;
        self.window = nil;
    }
    [self notifyClosedOnce];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    if (webView != nil && self.window != nil) {
        [webView reload];
    }
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    NSURL *url = navigationAction.request.URL;
    NSString *abs = url.absoluteString ?: @"";
    const char *cAbs = [abs UTF8String];
    const char *cOrigin = [(self.allowedOrigin ?: @"") UTF8String];

    if (@available(macOS 11.3, *)) {
        if (navigationAction.shouldPerformDownload) {
            if (cAbs != NULL && cOrigin != NULL && beeftvWorkspaceNavigationAllowed((char *)cAbs, (char *)cOrigin) != 0) {
                decisionHandler(WKNavigationActionPolicyDownload);
            } else {
                decisionHandler(WKNavigationActionPolicyCancel);
            }
            return;
        }
    }

    BOOL isMainFrame = (navigationAction.targetFrame == nil || navigationAction.targetFrame.isMainFrame);
    if (isMainFrame) {
        // Prevent bare blob: main-frame navigation from detaching the workspace UI.
        if (url != nil && [[url.scheme lowercaseString] isEqualToString:@"blob"]) {
            decisionHandler(WKNavigationActionPolicyCancel);
            return;
        }
        if (cAbs != NULL && cOrigin != NULL && beeftvWorkspaceNavigationAllowed((char *)cAbs, (char *)cOrigin) != 0) {
            decisionHandler(WKNavigationActionPolicyAllow);
            return;
        }
        decisionHandler(WKNavigationActionPolicyCancel);
        if (url != nil && cAbs != NULL && beeftvWorkspaceExternalURLAllowed((char *)cAbs, (char *)(cOrigin ? cOrigin : "")) != 0) {
            [[NSWorkspace sharedWorkspace] openURL:url];
        }
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse
decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
    (void)webView;
    if (@available(macOS 11.3, *)) {
        if (!navigationResponse.canShowMIMEType) {
            decisionHandler(WKNavigationResponsePolicyDownload);
            return;
        }
    }
    decisionHandler(WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)webView
navigationAction:(WKNavigationAction *)navigationAction
didBecomeDownload:(WKDownload *)download API_AVAILABLE(macos(11.3)) {
    (void)webView;
    (void)navigationAction;
    download.delegate = self;
}

- (void)webView:(WKWebView *)webView
navigationResponse:(WKNavigationResponse *)navigationResponse
didBecomeDownload:(WKDownload *)download API_AVAILABLE(macos(11.3)) {
    (void)webView;
    (void)navigationResponse;
    download.delegate = self;
}

- (void)download:(WKDownload *)download
decideDestinationUsingResponse:(NSURLResponse *)response
suggestedFilename:(NSString *)suggestedFilename
completionHandler:(void (^)(NSURL * _Nullable destination))completionHandler API_AVAILABLE(macos(11.3)) {
    (void)download;
    (void)response;
    NSSavePanel *panel = [NSSavePanel savePanel];
    panel.canCreateDirectories = YES;
    panel.nameFieldStringValue = (suggestedFilename != nil && suggestedFilename.length > 0) ? suggestedFilename : @"download";
    if (self.window != nil) {
        [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
            completionHandler(result == NSModalResponseOK ? panel.URL : nil);
        }];
    } else {
        NSModalResponse result = [panel runModal];
        completionHandler(result == NSModalResponseOK ? panel.URL : nil);
    }
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)configuration;
    (void)windowFeatures;
    NSURL *url = navigationAction.request.URL;
    NSString *abs = url.absoluteString ?: @"";
    const char *cAbs = [abs UTF8String];
    const char *cOrigin = [(self.allowedOrigin ?: @"") UTF8String];
    if (url == nil || cAbs == NULL) {
        return nil;
    }
    // Keep same-origin workspace links inside the window instead of sending them
    // to an external browser (which has no window session cookie and gets 403).
    if (cOrigin != NULL && beeftvWorkspaceNavigationAllowed((char *)cAbs, (char *)cOrigin) != 0) {
        if (![[url.scheme lowercaseString] isEqualToString:@"blob"]) {
            [webView loadRequest:navigationAction.request];
        }
        return nil;
    }
    if (beeftvWorkspaceExternalURLAllowed((char *)cAbs, (char *)(cOrigin ? cOrigin : "")) != 0) {
        [[NSWorkspace sharedWorkspace] openURL:url];
    }
    return nil;
}

- (void)webView:(WKWebView *)webView
runOpenPanelWithParameters:(WKOpenPanelParameters *)parameters
          initiatedByFrame:(WKFrameInfo *)frame
         completionHandler:(void (^)(NSArray<NSURL *> * _Nullable URLs))completionHandler {
    (void)webView;
    (void)frame;
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseFiles = YES;
    panel.canChooseDirectories = parameters.allowsDirectories;
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection;
    if (self.window != nil) {
        [panel beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse result) {
            if (result == NSModalResponseOK) {
                completionHandler(panel.URLs);
            } else {
                completionHandler(nil);
            }
        }];
    } else {
        NSModalResponse result = [panel runModal];
        completionHandler(result == NSModalResponseOK ? panel.URLs : nil);
    }
}

- (void)webView:(WKWebView *)webView
runJavaScriptAlertPanelWithMessage:(NSString *)message
                  initiatedByFrame:(WKFrameInfo *)frame
                 completionHandler:(void (^)(void))completionHandler {
    (void)webView;
    (void)frame;
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"BeefTV";
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:@"确定"];
    if (self.window != nil) {
        [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
            (void)returnCode;
            completionHandler();
        }];
    } else {
        [alert runModal];
        completionHandler();
    }
}

- (void)webView:(WKWebView *)webView
runJavaScriptConfirmPanelWithMessage:(NSString *)message
                    initiatedByFrame:(WKFrameInfo *)frame
                   completionHandler:(void (^)(BOOL result))completionHandler {
    (void)webView;
    (void)frame;
    NSAlert *alert = [[NSAlert alloc] init];
    alert.messageText = @"BeefTV";
    alert.informativeText = message ?: @"";
    [alert addButtonWithTitle:@"确定"];
    [alert addButtonWithTitle:@"取消"];
    if (self.window != nil) {
        [alert beginSheetModalForWindow:self.window completionHandler:^(NSModalResponse returnCode) {
            completionHandler(returnCode == NSAlertFirstButtonReturn);
        }];
    } else {
        completionHandler([alert runModal] == NSAlertFirstButtonReturn);
    }
}

@end

int beeftvOpenWorkspaceWindow(const char *windowID, const char *urlStr, const char *allowedOrigin, const char *titleStr, int isDark) {
    @autoreleasepool {
        if (windowID == NULL || windowID[0] == '\0' || urlStr == NULL || urlStr[0] == '\0') {
            return 0;
        }
        if (NSApp == nil) {
            return 0;
        }
        NSString *idNS = [NSString stringWithUTF8String:windowID];
        NSString *urlNS = [NSString stringWithUTF8String:urlStr];
        NSString *originNS = (allowedOrigin != NULL) ? [NSString stringWithUTF8String:allowedOrigin] : @"";
        NSString *titleNS = (titleStr != NULL) ? [NSString stringWithUTF8String:titleStr] : @"BeefTV";
        if (idNS == nil || urlNS == nil) {
            return 0;
        }

        int (^openWork)(void) = ^int(void) {
            NSMutableDictionary<NSString *, BeefTVWorkspaceWindowController *> *store = workspaceWindowStore();
            BeefTVWorkspaceWindowController *existing = store[idNS];
            if (existing != nil && existing.window != nil) {
                [existing focusWindow];
                return 1;
            }
            BeefTVWorkspaceWindowController *controller = [[BeefTVWorkspaceWindowController alloc] init];
            NSUInteger idx = gWorkspaceCascadeCounter++;
            if (![controller openWithID:idNS url:urlNS allowedOrigin:originNS title:titleNS isDark:(isDark != 0) cascadeIndex:idx]) {
                return 0;
            }
            store[idNS] = controller;
            return 1;
        };

        if ([NSThread isMainThread]) {
            return openWork();
        }

        __block int ok = 0;
        __block atomic_bool timedOut = ATOMIC_VAR_INIT(false);
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        dispatch_async(dispatch_get_main_queue(), ^{
            @autoreleasepool {
                if (!atomic_load(&timedOut) && NSApp != nil) {
                    ok = openWork();
                    // Re-check timedOut after openWork in case the semaphore timed out
                    // mid-creation: close immediately so no orphaned 403 window survives.
                    if (ok != 0 && atomic_load(&timedOut)) {
                        BeefTVWorkspaceWindowController *orphan = workspaceWindowStore()[idNS];
                        if (orphan != nil) {
                            [workspaceWindowStore() removeObjectForKey:idNS];
                            [orphan closeProgrammatic];
                        }
                        ok = 0;
                    }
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

int beeftvFocusWorkspaceWindow(const char *windowID) {
    @autoreleasepool {
        if (windowID == NULL || windowID[0] == '\0' || NSApp == nil) {
            return 0;
        }
        NSString *idNS = [NSString stringWithUTF8String:windowID];
        if (idNS == nil) {
            return 0;
        }

        int (^focusWork)(void) = ^int(void) {
            BeefTVWorkspaceWindowController *controller = workspaceWindowStore()[idNS];
            if (controller == nil || controller.window == nil) {
                return 0;
            }
            [controller focusWindow];
            return 1;
        };

        if ([NSThread isMainThread]) {
            return focusWork();
        }

        __block int ok = 0;
        __block atomic_bool timedOut = ATOMIC_VAR_INIT(false);
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        dispatch_async(dispatch_get_main_queue(), ^{
            @autoreleasepool {
                if (!atomic_load(&timedOut) && NSApp != nil) {
                    ok = focusWork();
                }
                dispatch_semaphore_signal(sem);
            }
        });
        dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC));
        if (dispatch_semaphore_wait(sem, deadline) != 0) {
            atomic_store(&timedOut, true);
            return 0;
        }
        return ok;
    }
}

void beeftvSetWorkspaceWindowTitle(const char *windowID, const char *titleStr) {
    @autoreleasepool {
        if (windowID == NULL || windowID[0] == '\0' || titleStr == NULL || titleStr[0] == '\0' || NSApp == nil) {
            return;
        }
        NSString *idNS = [NSString stringWithUTF8String:windowID];
        NSString *titleNS = [NSString stringWithUTF8String:titleStr];
        if (idNS == nil || titleNS == nil) {
            return;
        }
        void (^work)(void) = ^{
            @autoreleasepool {
                BeefTVWorkspaceWindowController *controller = workspaceWindowStore()[idNS];
                if (controller != nil) {
                    [controller updateTitle:titleNS];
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

void beeftvSetWorkspaceWindowTheme(const char *windowID, int isDark) {
    @autoreleasepool {
        if (windowID == NULL || windowID[0] == '\0' || NSApp == nil) {
            return;
        }
        NSString *idNS = [NSString stringWithUTF8String:windowID];
        if (idNS == nil) {
            return;
        }
        BOOL darkFlag = (isDark != 0);
        void (^work)(void) = ^{
            @autoreleasepool {
                BeefTVWorkspaceWindowController *controller = workspaceWindowStore()[idNS];
                if (controller != nil) {
                    [controller updateTheme:darkFlag];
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

void beeftvSetMainWindowTheme(int isDark) {
    @autoreleasepool {
        if (NSApp == nil) {
            return;
        }
        BOOL darkFlag = (isDark != 0);
        void (^work)(void) = ^{
            @autoreleasepool {
                NSMutableSet<NSWindow *> *secondary = [NSMutableSet set];
                if (gWorkspaceWindows != nil) {
                    for (BeefTVWorkspaceWindowController *c in [gWorkspaceWindows allValues]) {
                        if (c.window != nil) {
                            [secondary addObject:c.window];
                        }
                    }
                }
                for (NSWindow *win in [NSApp windows]) {
                    if ([secondary containsObject:win]) {
                        continue;
                    }
                    if ((win.styleMask & NSWindowStyleMaskTitled) == 0) {
                        continue;
                    }
                    if ([win isKindOfClass:[NSPanel class]]) {
                        continue;
                    }
                    applyBeefTVWindowTheme(win, nil, darkFlag);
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

void beeftvCloseAllWorkspaceWindows(void) {
    @autoreleasepool {
        if (NSApp == nil) {
            return;
        }
        void (^work)(void) = ^{
            @autoreleasepool {
                if (gWorkspaceWindows == nil) {
                    return;
                }
                NSArray<BeefTVWorkspaceWindowController *> *all = [gWorkspaceWindows allValues];
                [gWorkspaceWindows removeAllObjects];
                for (BeefTVWorkspaceWindowController *controller in all) {
                    [controller closeProgrammatic];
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
