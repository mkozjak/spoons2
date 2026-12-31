#import <AppKit/NSEvent.h>
#include <ApplicationServices/ApplicationServices.h>
#include <Carbon/Carbon.h>
#include <dispatch/dispatch.h>
#include <dlfcn.h>
#include <math.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

// Contact layout from macOS's private MultitouchSupport framework.
typedef struct { float x, y; } TrackpadPoint;
typedef struct { TrackpadPoint position, velocity; } TrackpadVector;
typedef struct {
    int frame;
    double timestamp;
    int identifier, state, fingerID, handID;
    TrackpadVector normalized;
    float size;
    int reserved;
    float angle, majorAxis, minorAxis;
    TrackpadVector absolute;
    int reserved2[2];
    float density;
} TrackpadContact;

typedef void *TrackpadDevice;
typedef int (*TrackpadFrameCallback)(TrackpadDevice, TrackpadContact *, int, double, int);

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static TrackpadDevice touchDevice;
static CFTimeInterval lastFrame;
static int ids[3], startIDs[3];
static TrackpadPoint positions[3], startPositions[3];
static int fingerCount;
typedef enum { Idle, Swipe, ClickSwipe, CommandSwipe, Finished } GestureState;
static GestureState state;
static double startedAt, strokeSeconds;
static bool swallowClick;
static bool swallowTripleClick;
static bool tapCandidate, tapArmedThisStroke, physicalPress;
static double tapStartedAt;
static int tapIDs[3];
static TrackpadPoint tapPositions[3];
static bool suppressStrokeScroll;
static bool suppressScrollSequence;
static bool commandScrollEnabled;
static CFMachPortRef tap;

// Values are set once at startup, before callbacks start.
static bool swipeEnabled, swipeUpEnabled, swipeLeftEnabled, swipeRightEnabled;
static bool clickSwipeEnabled, consumeClick, consumeScroll;
static bool tripleClickLinks, threeFingerTapLinks;
static AXUIElementRef accessibility;
static const double tapSeconds = 0.25;
static const double tapDistance = 0.025;
static double swipeSeconds, clickSwipeSeconds, minimumDistance, verticalRatio, clickFreshness;

static double nowSeconds(void) {
    return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e9;
}

static bool linkAt(AXUIElementRef root, CGPoint point, char *buffer, size_t capacity) {
    AXUIElementRef element = NULL;
    if (AXUIElementCopyElementAtPosition(root, point.x, point.y, &element) != kAXErrorSuccess) {
        return false;
    }

    bool found = false;
    // Hit testing may return a text or image child of the link.
    for (int depth = 0; element && depth < 8; ++depth) {
        CFTypeRef role = NULL;
        AXUIElementCopyAttributeValue(element, kAXRoleAttribute, &role);
        bool isLink = role && CFEqual(role, CFSTR("AXLink"));
        if (role) CFRelease(role);
        if (isLink) {
            CFTypeRef value = NULL;
            AXUIElementCopyAttributeValue(element, kAXURLAttribute, &value);
            CFURLRef url = NULL;
            if (value && CFGetTypeID(value) == CFURLGetTypeID()) {
                url = CFURLCopyAbsoluteURL((CFURLRef)value);
            } else if (value && CFGetTypeID(value) == CFStringGetTypeID()) {
                url = CFURLCreateWithString(NULL, (CFStringRef)value, NULL);
            }
            if (url) {
                CFStringRef scheme = CFURLCopyScheme(url);
                bool webURL = scheme &&
                    (CFStringCompare(scheme, CFSTR("https"), kCFCompareCaseInsensitive) == kCFCompareEqualTo ||
                     CFStringCompare(scheme, CFSTR("http"), kCFCompareCaseInsensitive) == kCFCompareEqualTo);
                if (webURL && CFStringGetCString(CFURLGetString(url), buffer, capacity, kCFStringEncodingUTF8) &&
                    !strpbrk(buffer, "\r\n")) {
                    found = true;
                }
                if (scheme) CFRelease(scheme);
                CFRelease(url);
            }
            if (value) CFRelease(value);
            break;
        }

        CFTypeRef parent = NULL;
        AXUIElementCopyAttributeValue(element, kAXParentAttribute, &parent);
        CFRelease(element);
        element = parent && CFGetTypeID(parent) == AXUIElementGetTypeID() ? (AXUIElementRef)parent : NULL;
        if (parent && !element) CFRelease(parent);
    }
    if (element) CFRelease(element);
    return found;
}

static bool linkAtPointerPosition(CGPoint point, char *buffer, size_t capacity) {
    if (linkAt(accessibility, point, buffer, capacity)) return true;

    // Some applications expose a more specific hit through their own AX tree.
    CFTypeRef app = NULL;
    AXUIElementCopyAttributeValue(accessibility, kAXFocusedApplicationAttribute, &app);
    bool found = app && CFGetTypeID(app) == AXUIElementGetTypeID() &&
        linkAt((AXUIElementRef)app, point, buffer, capacity);
    if (app) CFRelease(app);
    return found;
}

static void emitLink(const char *url) {
    printf("openLinkInSafari\t%s\n", url);
    fflush(stdout);
}

static void openLinkAtPointer(void) {
    CGEventRef pointer = CGEventCreate(NULL);
    if (!pointer) return;
    CGPoint point = CGEventGetLocation(pointer);
    CFRelease(pointer);
    CFRunLoopRef runLoop = CFRunLoopGetMain();
    CFRunLoopPerformBlock(runLoop, kCFRunLoopCommonModes, ^{
        char url[8192];
        if (linkAtPointerPosition(point, url, sizeof url)) emitLink(url);
        else fputs("Three-finger gesture detected, but Accessibility found no web link under the pointer.\n", stderr);
    });
    CFRunLoopWakeUp(runLoop);
}

static void beginGesture(GestureState gesture, double now) {
    state = gesture;
    suppressStrokeScroll = true;
    strokeSeconds = gesture == ClickSwipe ? clickSwipeSeconds : swipeSeconds;
    startedAt = now;
    memcpy(startIDs, ids, sizeof startIDs);
    memcpy(startPositions, positions, sizeof startPositions);
}

static void postCommandArrow(CGKeyCode key) {
    CGEventRef down = CGEventCreateKeyboardEvent(NULL, key, true);
    CGEventRef up = CGEventCreateKeyboardEvent(NULL, key, false);
    if (down && up) {
        CGEventSetFlags(down, kCGEventFlagMaskCommand);
        CGEventSetFlags(up, kCGEventFlagMaskCommand);
        CGEventPost(kCGSessionEventTap, down);
        CGEventPost(kCGSessionEventTap, up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
}

static int onFrame(TrackpadDevice device, TrackpadContact *contacts, int count,
                   double timestamp, int frame) {
    (void)timestamp;
    (void)frame;
    int active = 0;
    int frameIDs[3];
    TrackpadPoint framePositions[3];
    for (int i = 0; i < count; ++i) {
        // State 4 denotes a contact in the touching phase.
        if (contacts[i].state != 4) continue;
        if (active == 3) {
            ++active;
            break;
        }
        frameIDs[active] = contacts[i].identifier;
        framePositions[active++] = contacts[i].normalized.position;
    }

    pthread_mutex_lock(&lock);
    double now = nowSeconds();
    // Keep an active stroke on one device even if another device reports frames.
    if (device != touchDevice && (!active || (fingerCount && now - lastFrame < clickFreshness))) {
        pthread_mutex_unlock(&lock);
        return 0;
    }
    bool tapped = false;
    if (tapCandidate) {
        if (device != touchDevice || active > 3 || (!physicalPress && now - tapStartedAt > tapSeconds)) {
            tapCandidate = false;
        } else {
            for (int i = 0; i < active; ++i) {
                int j = 0;
                while (j < 3 && tapIDs[j] != frameIDs[i]) ++j;
                if (j == 3 || hypotf(framePositions[i].x - tapPositions[j].x,
                                    framePositions[i].y - tapPositions[j].y) > tapDistance) {
                    tapCandidate = false;
                    break;
                }
            }
            tapped = tapCandidate && active == 0 && !physicalPress;
            if (tapped) tapCandidate = false;
        }
    }
    if (device != touchDevice || active == 0) tapArmedThisStroke = false;
    if (active > 3) tapArmedThisStroke = true;
    if (threeFingerTapLinks && active == 3 && !tapArmedThisStroke && !physicalPress &&
        (device != touchDevice || state != Finished)) {
        tapArmedThisStroke = true;
        tapCandidate = true;
        tapStartedAt = now;
        memcpy(tapIDs, frameIDs, sizeof tapIDs);
        memcpy(tapPositions, framePositions, sizeof tapPositions);
    }
    if (device != touchDevice || active != fingerCount) {
        state = device == touchDevice && (active == 2 || active == 3) && active < fingerCount ? Finished : Idle;
        suppressStrokeScroll = false;
    }
    touchDevice = device;
    lastFrame = now;
    fingerCount = active;

    const char *eventName = NULL;
    if (active > 3) state = Finished;
    CGKeyCode arrow = 0;
    if (active == 2 || active == 3) {
        memcpy(ids, frameIDs, active * sizeof ids[0]);
        memcpy(positions, framePositions, active * sizeof positions[0]);
    }
    if (active == 2 && commandScrollEnabled && state != Finished) {
        CGEventFlags modifiers = CGEventSourceFlagsState(kCGEventSourceStateCombinedSessionState);
        CGEventFlags shortcutModifiers = kCGEventFlagMaskCommand | kCGEventFlagMaskShift |
                                         kCGEventFlagMaskControl | kCGEventFlagMaskAlternate;
        if ((modifiers & shortcutModifiers) != kCGEventFlagMaskCommand) {
            state = Idle;
            suppressStrokeScroll = false;
        } else if (state == Idle) {
            beginGesture(CommandSwipe, now);
        }
    }
    if (active == 3 && state == Idle && swipeEnabled) beginGesture(Swipe, now);
    if (state == Swipe || state == ClickSwipe || state == CommandSwipe) {
        bool inTime = now - startedAt <= strokeSeconds;
        bool command = state == CommandSwipe;
        bool up = inTime && (command || state == ClickSwipe || swipeUpEnabled);
        bool down = inTime && command;
        bool left = inTime && state == Swipe && swipeLeftEnabled;
        bool right = inTime && state == Swipe && swipeRightEnabled;
        // Keep a timed-out plain swipe eligible for a subsequent physical click.
        for (int i = 0; i < active; ++i) {
            int j = 0;
            while (j < active && ids[j] != startIDs[i]) ++j;
            if (j == active) {
                state = Finished;
                suppressStrokeScroll = false;
                up = down = left = right = false;
                break;
            }
            float dx = positions[j].x - startPositions[i].x;
            float dy = positions[j].y - startPositions[i].y;
            double verticalThreshold = fmax(minimumDistance, verticalRatio * fabsf(dx));
            double horizontalThreshold = fmax(minimumDistance, verticalRatio * fabsf(dy));
            up = up && dy >= verticalThreshold;
            down = down && -dy >= verticalThreshold;
            left = left && -dx >= horizontalThreshold;
            right = right && dx >= horizontalThreshold;
        }
        if (command && (up || down)) arrow = up ? kVK_DownArrow : kVK_UpArrow;
        else if (up) eventName = state == Swipe ? "swipeUp" : "clickSwipeUp";
        else if (left) eventName = "swipeLeft";
        else if (right) eventName = "swipeRight";
        if (eventName || arrow) {
            state = Finished;
            tapCandidate = false;
        }
    }
    pthread_mutex_unlock(&lock);

    if (tapped) openLinkAtPointer();
    if (arrow) postCommandArrow(arrow);
    if (eventName) {
        puts(eventName);
        fflush(stdout);
    }
    return 0;
}

// Defer the first two clicks on a link so they cannot navigate away
// before macOS recognizes the third. Replay incomplete click sequences.
static CGEventRef deferredClicks[4];
static size_t deferredCount;
static unsigned clickGeneration;
static char clickedURL[8192];
static const int64_t replayMarker = 0x5450474c494e4b;

static void finishDeferredClicks(CGEventTapProxy proxy, bool replay) {
    ++clickGeneration;
    for (size_t i = 0; i < deferredCount; ++i) {
        CGEventRef click = deferredClicks[i];
        if (replay) {
            CGEventSetIntegerValueField(click, kCGEventSourceUserData, replayMarker);
            if (proxy) CGEventTapPostEvent(proxy, click);
            else CGEventPost(kCGSessionEventTap, click);
        }
        CFRelease(click);
    }
    deferredCount = 0;
}

static bool deferClick(CGEventRef event) {
    if (deferredCount == sizeof deferredClicks / sizeof deferredClicks[0]) return false;
    CGEventRef copy = CGEventCreateCopy(event);
    if (!copy) return false;
    deferredClicks[deferredCount++] = copy;
    return true;
}

static void scheduleClickReplay(void) {
    unsigned generation = ++clickGeneration;
    int64_t delay = (int64_t)([NSEvent doubleClickInterval] * NSEC_PER_SEC);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay), dispatch_get_main_queue(), ^{
        if (generation == clickGeneration) finishDeferredClicks(NULL, true);
    });
}

static CGEventRef onMouseEvent(CGEventTapProxy proxy, CGEventType type,
                          CGEventRef event, void *context) {
    (void)context;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        pthread_mutex_lock(&lock);
        state = Finished;
        swallowClick = false;
        swallowTripleClick = false;
        physicalPress = false;
        tapCandidate = false;
        suppressStrokeScroll = false;
        suppressScrollSequence = false;
        pthread_mutex_unlock(&lock);
        finishDeferredClicks(NULL, true);
        CGEventTapEnable(tap, true);
        return event;
    }

    if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == replayMarker) return event;

    pthread_mutex_lock(&lock);
    if (type == kCGEventScrollWheel) {
        double now = nowSeconds();
        // Keep suppressing scroll after recognition while this stroke is still active.
        bool commandStroke = fingerCount == 2;
        bool swallow = (commandStroke || consumeScroll) && suppressStrokeScroll && now - lastFrame < clickFreshness &&
                       (state == Finished || now - startedAt <= strokeSeconds);
        int64_t phase = CGEventGetIntegerValueField(event, kCGScrollWheelEventScrollPhase);
        int64_t momentum = CGEventGetIntegerValueField(event, kCGScrollWheelEventMomentumPhase);
        if (!momentum && (phase & (kCGScrollPhaseMayBegin | kCGScrollPhaseBegan))) {
            suppressScrollSequence = false;
        }

        bool horizontal = CGEventGetDoubleValueField(event, kCGScrollWheelEventFixedPtDeltaAxis2) != 0 ||
                          CGEventGetIntegerValueField(event, kCGScrollWheelEventPointDeltaAxis2) != 0;
        // A swallowed horizontal or Command stroke can still emit phase-end and momentum
        // events after the fingers lift. Drop those until the next scroll begins.
        if (swallow && (horizontal || commandStroke) && phase && !momentum) {
            suppressScrollSequence = true;
        }
        if (suppressScrollSequence && (phase || momentum)) swallow = true;

        pthread_mutex_unlock(&lock);
        return swallow ? NULL : event;
    }

    if (type == kCGEventLeftMouseDown) {
        double now = nowSeconds();
        bool candidate = fingerCount == 3 && now - lastFrame < clickFreshness && state != Finished;
        physicalPress = candidate && threeFingerTapLinks;
        tapCandidate = physicalPress;
        if (physicalPress) {
            memcpy(tapIDs, ids, sizeof tapIDs);
            memcpy(tapPositions, positions, sizeof tapPositions);
        }
        if (fingerCount) tapArmedThisStroke = true;
        swallowTripleClick = false;
        swallowClick = candidate && clickSwipeEnabled && consumeClick;
        if (candidate) {
            if (clickSwipeEnabled) beginGesture(ClickSwipe, now);
            else {
                state = Finished;
                suppressStrokeScroll = false;
            }
        }
    }
    bool pressedLink = false;
    bool swallow = swallowClick || swallowTripleClick;
    if (type == kCGEventLeftMouseUp) {
        pressedLink = physicalPress && tapCandidate;
        if (physicalPress) tapCandidate = false;
        physicalPress = false;
        swallowClick = false;
        swallowTripleClick = false;
    }
    pthread_mutex_unlock(&lock);

    if (pressedLink) openLinkAtPointer();

    if (!tripleClickLinks || swallow || type == kCGEventLeftMouseDragged) {
        if (deferredCount) finishDeferredClicks(proxy, true);
        return swallow ? NULL : event;
    }

    if (type == kCGEventLeftMouseUp && deferredCount) {
        if (deferClick(event)) return NULL;
        finishDeferredClicks(proxy, true);
    }
    if (type == kCGEventLeftMouseDown) {
        int64_t clicks = CGEventGetIntegerValueField(event, kCGMouseEventClickState);
        if (deferredCount == 4 && clicks == 3) {
            finishDeferredClicks(proxy, false);
            emitLink(clickedURL);
            swallowTripleClick = true;
            return NULL;
        }
        if (deferredCount == 2 && clicks == 2 && deferClick(event)) {
            scheduleClickReplay();
            return NULL;
        }
        if (deferredCount) finishDeferredClicks(proxy, true);
        if (clicks == 3) {
            fputs("Triple-click detected, but no web link click sequence was captured.\n", stderr);
        }
        CGEventFlags modifiers = kCGEventFlagMaskCommand | kCGEventFlagMaskShift |
                                 kCGEventFlagMaskControl | kCGEventFlagMaskAlternate;
        if (clicks == 1 && !(CGEventGetFlags(event) & modifiers) &&
            linkAt(accessibility, CGEventGetLocation(event), clickedURL, sizeof clickedURL) && deferClick(event)) {
            scheduleClickReplay();
            return NULL;
        }
    }
    return swallow ? NULL : event;
}

static int fail(const char *message) {
    fprintf(stderr, "%s\n", message);
    return EXIT_FAILURE;
}

static double readPositive(const char *arg) {
    char *end;
    double value = strtod(arg, &end);
    return end != arg && *end == '\0' && isfinite(value) && value > 0 ? value : 0;
}

int main(int argc, char **argv) {
    if (argc != 15) return fail("Build and launch this helper through TrackpadGestures.spoon2.");
    swipeUpEnabled = strcmp(argv[1], "1") == 0;
    clickSwipeEnabled = strcmp(argv[2], "1") == 0;
    consumeClick = strcmp(argv[3], "1") == 0;
    swipeSeconds = readPositive(argv[4]);
    clickSwipeSeconds = readPositive(argv[5]);
    minimumDistance = readPositive(argv[6]);
    verticalRatio = readPositive(argv[7]);
    clickFreshness = readPositive(argv[8]);
    consumeScroll = strcmp(argv[9], "1") == 0;
    swipeLeftEnabled = strcmp(argv[10], "1") == 0;
    swipeRightEnabled = strcmp(argv[11], "1") == 0;
    commandScrollEnabled = strcmp(argv[12], "1") == 0;
    tripleClickLinks = strcmp(argv[13], "1") == 0;
    threeFingerTapLinks = strcmp(argv[14], "1") == 0;
    if (tripleClickLinks || threeFingerTapLinks) {
        if (!AXIsProcessTrusted()) {
            fputs("The trackpad helper lacks Accessibility access for web link detection.\n", stderr);
        }
        accessibility = AXUIElementCreateSystemWide();
        AXUIElementSetMessagingTimeout(accessibility, 0.1);
    }
    swipeEnabled = swipeUpEnabled || swipeLeftEnabled || swipeRightEnabled;
    if (!swipeSeconds || !clickSwipeSeconds || !minimumDistance || minimumDistance > 1 ||
        !verticalRatio || !clickFreshness) return fail("Invalid gesture thresholds.");

    void *framework = dlopen(
        "/System/Library/PrivateFrameworks/MultitouchSupport.framework/MultitouchSupport",
        RTLD_NOW | RTLD_LOCAL);
    if (!framework) return fail("Could not load MultitouchSupport.");

    CFArrayRef (*createDevices)(void) = dlsym(framework, "MTDeviceCreateList");
    void (*registerCallback)(TrackpadDevice, TrackpadFrameCallback) =
        dlsym(framework, "MTRegisterContactFrameCallback");
    void (*startDevice)(TrackpadDevice, int) = dlsym(framework, "MTDeviceStart");
    if (!createDevices || !registerCallback || !startDevice) {
        return fail("MultitouchSupport entry points are unavailable.");
    }

    CFArrayRef devices = createDevices();
    if (!devices) return fail("No multitouch devices found.");

    CGEventMask mask = CGEventMaskBit(kCGEventLeftMouseDown) |
                       CGEventMaskBit(kCGEventLeftMouseUp) |
                       CGEventMaskBit(kCGEventLeftMouseDragged);
    if (commandScrollEnabled || ((swipeEnabled || clickSwipeEnabled) && consumeScroll)) {
        mask |= CGEventMaskBit(kCGEventScrollWheel);
    }
    tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap,
                           kCGEventTapOptionDefault, mask, onMouseEvent, NULL);
    if (!tap) return fail("Could not create the click event tap. Check Accessibility and Input Monitoring permissions.");

    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(NULL, tap, 0);
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
    for (CFIndex i = 0; i < CFArrayGetCount(devices); ++i) {
        TrackpadDevice device = (TrackpadDevice)CFArrayGetValueAtIndex(devices, i);
        registerCallback(device, onFrame);
        startDevice(device, 0);
    }
    CGEventTapEnable(tap, true);
    CFRunLoopRun();
    return EXIT_SUCCESS;
}
