//go:build darwin && cgo

#import <Cocoa/Cocoa.h>
#import <objc/message.h>
#import <objc/runtime.h>

extern void beeftvDarwinMarkExplicitQuit(void);

static BOOL gBeefTVCloseHooksInstalled = NO;
static IMP gOrigAppShouldTerminate = NULL;
static IMP gOrigAppShouldHandleReopen = NULL;
static IMP gOrigWailsContextQuit = NULL;
static id gFullscreenHideExitObs = nil;
static uint64_t gFullscreenHideGen = 0;

void beeftvDarwinShowMainWindow(void);

static void beeftvCancelPendingFullscreenHide(void) {
    gFullscreenHideGen++;
    if (gFullscreenHideExitObs != nil) {
        [[NSNotificationCenter defaultCenter] removeObserver:gFullscreenHideExitObs];
        gFullscreenHideExitObs = nil;
    }
}

static NSWindow *beeftvFindPrimaryMainWindow(void) {
    if (NSApp == nil) {
        return nil;
    }
    // Wails v2 AppDelegate exposes `mainWindow` directly; prefer it so checkout
    // or secondary workspace NSWindows are never mistaken for the primary window.
    id<NSApplicationDelegate> delegate = [NSApp delegate];
    SEL mainWinSel = NSSelectorFromString(@"mainWindow");
    if (delegate != nil && [delegate respondsToSelector:mainWinSel]) {
        id candidate = ((id (*)(id, SEL))objc_msgSend)(delegate, mainWinSel);
        if ([candidate isKindOfClass:[NSWindow class]]) {
            return (NSWindow *)candidate;
        }
    }
    Class wailsWinClass = NSClassFromString(@"WailsWindow");
    if (wailsWinClass != Nil) {
        for (NSWindow *win in [NSApp windows]) {
            if ([win isKindOfClass:wailsWinClass]) {
                return win;
            }
        }
    }
    return nil;
}

static void beeftvSwizzledWailsContextQuit(id self, SEL _cmd) {
    // Wails AppMenu's Quit / Cmd+Q invokes -[WailsContext Quit] directly instead
    // of -[NSApp terminate:]. Mark explicit quit here so Cmd+Q never gets hidden.
    beeftvDarwinMarkExplicitQuit();
    if (gOrigWailsContextQuit != NULL) {
        ((void (*)(id, SEL))gOrigWailsContextQuit)(self, _cmd);
    }
}

static NSApplicationTerminateReply beeftvSwizzledAppShouldTerminate(id self, SEL _cmd, NSApplication *sender) {
    beeftvDarwinMarkExplicitQuit();
    if (gOrigAppShouldTerminate != NULL) {
        typedef NSApplicationTerminateReply (*TerminateFn)(id, SEL, NSApplication *);
        return ((TerminateFn)gOrigAppShouldTerminate)(self, _cmd, sender);
    }
    return NSTerminateNow;
}

static BOOL beeftvSwizzledAppShouldHandleReopen(id self, SEL _cmd, NSApplication *sender, BOOL flag) {
    NSWindow *mainWin = beeftvFindPrimaryMainWindow();
    if (mainWin != nil && (![mainWin isVisible] || [mainWin isMiniaturized])) {
        beeftvDarwinShowMainWindow();
        return YES;
    }
    if (!flag) {
        beeftvDarwinShowMainWindow();
        return YES;
    }
    if (gOrigAppShouldHandleReopen != NULL) {
        typedef BOOL (*ReopenFn)(id, SEL, NSApplication *, BOOL);
        return ((ReopenFn)gOrigAppShouldHandleReopen)(self, _cmd, sender, flag);
    }
    return YES;
}

static const char *beeftvMethodTypesOrFallback(Protocol *proto, SEL sel, NSString *fallback) {
    struct objc_method_description desc = protocol_getMethodDescription(proto, sel, NO, YES);
    if (desc.types != NULL && desc.types[0] != '\0') {
        return desc.types;
    }
    return [fallback UTF8String];
}

void beeftvInstallDarwinCloseHooks(void) {
    @autoreleasepool {
        if (NSApp == nil) {
            return;
        }
        void (^work)(void) = ^{
            @autoreleasepool {
                if (gBeefTVCloseHooksInstalled) {
                    return;
                }
                id<NSApplicationDelegate> delegate = [NSApp delegate];
                if (delegate == nil) {
                    return;
                }
                Class cls = object_getClass(delegate);
                if (cls == Nil) {
                    return;
                }
                gBeefTVCloseHooksInstalled = YES;

                // 1. Hook WailsContext.Quit so Cmd+Q and AppMenu Quit always exit.
                Class wailsCtxClass = NSClassFromString(@"WailsContext");
                if (wailsCtxClass != Nil) {
                    SEL quitSel = NSSelectorFromString(@"Quit");
                    Method quitMethod = class_getInstanceMethod(wailsCtxClass, quitSel);
                    if (quitMethod != NULL) {
                        gOrigWailsContextQuit = method_setImplementation(quitMethod, (IMP)beeftvSwizzledWailsContextQuit);
                    }
                }

                // 2. Hook AppDelegate.applicationShouldTerminate: for Dock Quit / OS shutdown.
                BOOL addedDelegateMethod = NO;
                SEL termSel = @selector(applicationShouldTerminate:);
                Method termMethod = class_getInstanceMethod(cls, termSel);
                if (termMethod != NULL) {
                    gOrigAppShouldTerminate = method_setImplementation(termMethod, (IMP)beeftvSwizzledAppShouldTerminate);
                } else {
                    NSString *fallback = [NSString stringWithFormat:@"%s@:@", @encode(NSApplicationTerminateReply)];
                    const char *types = beeftvMethodTypesOrFallback(@protocol(NSApplicationDelegate), termSel, fallback);
                    class_addMethod(cls, termSel, (IMP)beeftvSwizzledAppShouldTerminate, types);
                    addedDelegateMethod = YES;
                }

                // 3. Hook or add applicationShouldHandleReopen:hasVisibleWindows: for Dock click restore.
                SEL reopenSel = @selector(applicationShouldHandleReopen:hasVisibleWindows:);
                Method reopenMethod = class_getInstanceMethod(cls, reopenSel);
                if (reopenMethod != NULL) {
                    gOrigAppShouldHandleReopen = method_setImplementation(reopenMethod, (IMP)beeftvSwizzledAppShouldHandleReopen);
                } else {
                    NSString *fallback = [NSString stringWithFormat:@"%s@:@%s", @encode(BOOL), @encode(BOOL)];
                    const char *types = beeftvMethodTypesOrFallback(@protocol(NSApplicationDelegate), reopenSel, fallback);
                    class_addMethod(cls, reopenSel, (IMP)beeftvSwizzledAppShouldHandleReopen, types);
                    addedDelegateMethod = YES;
                }

                // AppKit caches delegate selector responses in setDelegate:. Refresh the
                // delegate pointer while holding a strong reference so newly added methods fire.
                if (addedDelegateMethod) {
                    id<NSApplicationDelegate> strongDelegate = delegate;
                    [NSApp setDelegate:nil];
                    [NSApp setDelegate:strongDelegate];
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

void beeftvDarwinHideMainWindow(void) {
    @autoreleasepool {
        if (NSApp == nil) {
            return;
        }
        void (^work)(void) = ^{
            @autoreleasepool {
                NSWindow *mainWin = beeftvFindPrimaryMainWindow();
                if (mainWin == nil) {
                    return;
                }
                if ((mainWin.styleMask & NSWindowStyleMaskFullScreen) != 0) {
                    if (gFullscreenHideExitObs != nil) {
                        // Already exiting fullscreen to hide; ignore duplicate close click.
                        return;
                    }
                    uint64_t gen = ++gFullscreenHideGen;
                    NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
                    __weak NSWindow *weakWin = mainWin;
                    gFullscreenHideExitObs = [nc addObserverForName:NSWindowDidExitFullScreenNotification
                                                             object:mainWin
                                                              queue:[NSOperationQueue mainQueue]
                                                         usingBlock:^(__unused NSNotification *note) {
                                                             if (gFullscreenHideGen != gen) {
                                                                 return;
                                                             }
                                                             beeftvCancelPendingFullscreenHide();
                                                             NSWindow *win = weakWin;
                                                             if (win != nil) {
                                                                 [win orderOut:nil];
                                                             }
                                                         }];
                    // Bounded cleanup if AppKit vetoes fullscreen exit (no failure notification exists).
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                        if (gFullscreenHideGen == gen) {
                            beeftvCancelPendingFullscreenHide();
                        }
                    });
                    [mainWin toggleFullScreen:nil];
                    return;
                }
                beeftvCancelPendingFullscreenHide();
                [mainWin orderOut:nil];
            }
        };
        if ([NSThread isMainThread]) {
            work();
        } else {
            dispatch_async(dispatch_get_main_queue(), work);
        }
    }
}

void beeftvDarwinShowMainWindow(void) {
    @autoreleasepool {
        if (NSApp == nil) {
            return;
        }
        void (^work)(void) = ^{
            @autoreleasepool {
                beeftvCancelPendingFullscreenHide();
                NSWindow *mainWin = beeftvFindPrimaryMainWindow();
                if (mainWin == nil) {
                    return;
                }
                if ([mainWin isMiniaturized]) {
                    [mainWin deminiaturize:nil];
                }
                [mainWin makeKeyAndOrderFront:nil];
                [NSApp activateIgnoringOtherApps:YES];
            }
        };
        if ([NSThread isMainThread]) {
            work();
        } else {
            dispatch_async(dispatch_get_main_queue(), work);
        }
    }
}
