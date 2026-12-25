#import <Cocoa/Cocoa.h>

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

@interface Launcher : NSObject <NSApplicationDelegate, NSWindowDelegate>
@end

@implementation Launcher {
    NSWindow *_window;
    NSTextField *_status;
    NSTextView *_output;
    NSFileHandle *_reader;
    NSMutableData *_pending;
    pid_t _child;
    BOOL _quitting;
}

- (void)addOutput:(NSData *)data {
    [_pending appendData:data];
    const char *bytes = _pending.bytes;
    NSUInteger length = _pending.length;
    while (length && bytes[length - 1] != '\n') length--;
    if (data.length == 0 || _pending.length > 32768) length = _pending.length;
    if (length == 0) return;
    NSData *part = [_pending subdataWithRange:NSMakeRange(0, length)];
    [_pending replaceBytesInRange:NSMakeRange(0, length) withBytes:NULL length:0];
    NSString *line = [[NSString alloc] initWithData:part encoding:NSUTF8StringEncoding];
    if (!line) return;
    NSTextStorage *text = _output.textStorage;
    [text appendAttributedString:[[NSAttributedString alloc] initWithString:line]];
    if (text.length > 65536) [text deleteCharactersInRange:NSMakeRange(0, text.length - 65536)];
    [_output scrollRangeToVisible:NSMakeRange(text.length, 0)];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    _window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 620, 270)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
        backing:NSBackingStoreBuffered defer:NO];
    _window.title = @"AI-Ocean 1.01";
    _window.minSize = NSMakeSize(440, 200);
    _window.delegate = self;
    _status = [NSTextField labelWithString:@"正在启动本机看板…"];
    _status.font = [NSFont boldSystemFontOfSize:16];
    NSTextField *note = [NSTextField wrappingLabelWithString:@"使用期间请保持此窗口运行。退出会停止本机托管，已开启的广告仍会投放。"];
    NSScrollView *scroll = [NSTextView scrollableTextView];
    scroll.borderType = NSBezelBorder;
    _output = (NSTextView *)scroll.documentView;
    _output.editable = NO;
    _pending = [NSMutableData data];
    NSStackView *layout = [NSStackView stackViewWithViews:@[_status, note, scroll]];
    layout.orientation = NSUserInterfaceLayoutOrientationVertical;
    layout.alignment = NSLayoutAttributeLeading;
    layout.spacing = 10;
    layout.translatesAutoresizingMaskIntoConstraints = NO;
    NSView *content = _window.contentView;
    [content addSubview:layout];
    [NSLayoutConstraint activateConstraints:@[
        [layout.leadingAnchor constraintEqualToAnchor:content.leadingAnchor constant:18],
        [layout.trailingAnchor constraintEqualToAnchor:content.trailingAnchor constant:-18],
        [layout.topAnchor constraintEqualToAnchor:content.topAnchor constant:18],
        [layout.bottomAnchor constraintEqualToAnchor:content.bottomAnchor constant:-18],
        [note.widthAnchor constraintEqualToAnchor:layout.widthAnchor],
        [scroll.widthAnchor constraintEqualToAnchor:layout.widthAnchor]
    ]];
    [_window center];
    [_window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];

    int result = [self startClient];
    if (result == 0) {
        _status.stringValue = @"本机程序运行中";
    } else {
        _status.stringValue = [NSString stringWithFormat:@"启动失败（系统错误 %d）。请完整解压后重新打开。", result];
    }
}

- (int)startClient {
    NSString *root = NSBundle.mainBundle.resourcePath;
#if defined(__arm64__)
    NSString *node = [root stringByAppendingPathComponent:@"runtime/darwin-arm64/bin/node"];
#else
    NSString *node = [root stringByAppendingPathComponent:@"runtime/darwin-x64/bin/node"];
#endif
    NSString *entry = [root stringByAppendingPathComponent:@"src/standalone/client.mjs"];
    char *arguments[] = {(char *)node.fileSystemRepresentation, (char *)entry.fileSystemRepresentation, NULL};
    unsetenv("NODE_OPTIONS");
    unsetenv("NODE_PATH");
    if (setenv("AI_OCEAN_STANDALONE", "1", 1) != 0) return errno;

    NSPipe *pipe = [NSPipe pipe];
    _reader = pipe.fileHandleForReading;
    NSFileHandle *writer = pipe.fileHandleForWriting;
    int readFD = _reader.fileDescriptor, writeFD = writer.fileDescriptor;
    posix_spawnattr_t attributes;
    posix_spawn_file_actions_t files;
    int result = posix_spawnattr_init(&attributes);
    if (result != 0) return result;
    result = posix_spawn_file_actions_init(&files);
    if (result == 0) {
        sigset_t defaults;
        sigemptyset(&defaults);
        sigaddset(&defaults, SIGTERM);
        sigaddset(&defaults, SIGINT);
        result = posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF);
        if (result == 0) result = posix_spawnattr_setsigdefault(&attributes, &defaults);
        if (result == 0) result = posix_spawnattr_setpgroup(&attributes, 0);
        if (result == 0) result = posix_spawn_file_actions_addchdir_np(&files, root.fileSystemRepresentation);
        if (result == 0) result = posix_spawn_file_actions_addopen(&files, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
        if (result == 0) result = posix_spawn_file_actions_adddup2(&files, writeFD, STDOUT_FILENO);
        if (result == 0) result = posix_spawn_file_actions_adddup2(&files, writeFD, STDERR_FILENO);
        if (result == 0) result = posix_spawn_file_actions_addclose(&files, readFD);
        if (result == 0) result = posix_spawn_file_actions_addclose(&files, writeFD);
        if (result == 0) result = posix_spawn(&_child, arguments[0], &files, &attributes, arguments, environ);
        posix_spawn_file_actions_destroy(&files);
    }
    posix_spawnattr_destroy(&attributes);
    [writer closeFile];
    if (result != 0) {
        _child = 0;
        [_reader closeFile];
        return result;
    }

    __weak Launcher *launcher = self;
    _reader.readabilityHandler = ^(NSFileHandle *stream) {
        NSData *data = stream.availableData;
        if (data.length == 0) stream.readabilityHandler = nil;
        dispatch_async(dispatch_get_main_queue(), ^{ [launcher addOutput:data]; });
    };
    pid_t child = _child;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        siginfo_t info;
        int ready;
        do { ready = waitid(P_PID, child, &info, WEXITED | WNOWAIT); } while (ready < 0 && errno == EINTR);
        // The child still owns its PID until waitpid reaps it.
        if (ready == 0) kill(-child, SIGKILL);
        int status;
        pid_t waited;
        do { waited = waitpid(child, &status, 0); } while (waited < 0 && errno == EINTR);
        int code = waited != child ? -1 : WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
        dispatch_async(dispatch_get_main_queue(), ^{ [launcher clientStopped:code]; });
    });
    return 0;
}

- (void)clientStopped:(int)code {
    _child = 0;
    if (_quitting) {
        [NSApp terminate:self];
    } else {
        _status.stringValue = code == 0 ? @"本机程序已停止" :
            [NSString stringWithFormat:@"本机程序已退出（退出码 %d）。请查看下方提示。", code];
    }
}

- (BOOL)windowShouldClose:(NSWindow *)window {
    [NSApp terminate:self];
    return NO;
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)app {
    if (_child <= 0) return NSTerminateNow;
    if (_quitting) return NSTerminateCancel;
    _quitting = YES;
    _status.stringValue = @"正在退出…";
    kill(_child, SIGTERM);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 18 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self->_child > 0) kill(-self->_child, SIGKILL);
    });
    return NSTerminateCancel;
}

@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        Launcher *launcher = [Launcher new];
        app.delegate = launcher;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        NSMenu *mainMenu = [[NSMenu alloc] initWithTitle:@""];
        NSMenuItem *appMenuItem = [mainMenu addItemWithTitle:@"AI-Ocean" action:NULL keyEquivalent:@""];
        NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"AI-Ocean"];
        [appMenu addItemWithTitle:@"退出 AI-Ocean" action:@selector(terminate:) keyEquivalent:@"q"];
        appMenuItem.submenu = appMenu;
        app.mainMenu = mainMenu;
        signal(SIGTERM, SIG_IGN);
        signal(SIGINT, SIG_IGN);
        dispatch_source_t terminate = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
        dispatch_source_t interrupt = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, dispatch_get_main_queue());
        dispatch_source_set_event_handler(terminate, ^{ [app terminate:nil]; });
        dispatch_source_set_event_handler(interrupt, ^{ [app terminate:nil]; });
        dispatch_resume(terminate);
        dispatch_resume(interrupt);
        [app run];
        dispatch_source_cancel(terminate);
        dispatch_source_cancel(interrupt);
    }
    return 0;
}
