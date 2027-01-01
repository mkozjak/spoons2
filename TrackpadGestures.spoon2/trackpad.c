#include <ApplicationServices/ApplicationServices.h>
#include <Carbon/Carbon.h>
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
static bool middleClickEnabled;
typedef enum { NoMiddleClick, TapCandidate, ClickCandidate, ClickAwaitingMouseUp } MiddleClickState;
static MiddleClickState middleClick;
static double touchStartedAt;
static int middleIDs[3];
static TrackpadPoint middlePositions[3];
static CGPoint middleLocation;
static bool repeatHorizontal, repeatArmed;
static double repeatSince;
static TrackpadPoint repeatPositions[3];
static bool suppressStrokeScroll;
static bool suppressScrollSequence;
static bool commandScrollEnabled;
static CFMachPortRef tap;

// Values are set once at startup, before callbacks start.
static bool swipeEnabled, swipeUpEnabled, swipeLeftEnabled, swipeRightEnabled;
static bool clickSwipeEnabled, consumeClick, consumeScroll;
static bool repeatLeftEnabled, repeatRightEnabled;
static double swipeSeconds, clickSwipeSeconds, minimumDistance, verticalRatio, clickFreshness;

static double nowSeconds(void) {
    return (double)clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e9;
}

static void beginGesture(GestureState gesture, double now) {
    state = gesture;
    suppressStrokeScroll = true;
    strokeSeconds = gesture == ClickSwipe ? clickSwipeSeconds : swipeSeconds;
    startedAt = now;
    memcpy(startIDs, ids, sizeof startIDs);
    memcpy(startPositions, positions, sizeof startPositions);
}

static void settleHorizontal(double now) {
    repeatArmed = false;
    repeatSince = now;
    memcpy(repeatPositions, positions, sizeof repeatPositions);
}

static const char *repeatSwipe(double now) {
    bool still = true;
    bool left = repeatLeftEnabled, right = repeatRightEnabled;
    for (int i = 0; i < 3; ++i) {
        float dx = positions[i].x - repeatPositions[i].x;
        float dy = positions[i].y - repeatPositions[i].y;
        double threshold = fmax(minimumDistance, verticalRatio * fabsf(dy));
        double tolerance = fmin(0.01, minimumDistance / 8);
        still = still && fabsf(dx) <= tolerance && fabsf(dy) <= tolerance;
        left = left && -dx >= threshold;
        right = right && dx >= threshold;
    }

    // Require a pause before rearming so one continuous swipe fires only once.
    if (!repeatArmed) {
        if (!still) settleHorizontal(now);
        else if (now - repeatSince >= 0.15) repeatArmed = true;
    }
    if (repeatArmed) {
        if (still) repeatSince = now;
        else if (now - repeatSince > swipeSeconds) settleHorizontal(now);
        else if (left || right) {
            settleHorizontal(now);
            return left ? "swipeLeft" : "swipeRight";
        }
    }
    return NULL;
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

// Adapted from MiddleClick's TouchHandler.swift (artginzburg/MiddleClick, GPL-3.0).
// The port shares this helper's contact stream and defers physical clicks for swipe arbitration.
static void postMiddleClick(CGPoint location) {
    CGEventRef down = CGEventCreateMouseEvent(NULL, kCGEventOtherMouseDown, location, kCGMouseButtonCenter);
    CGEventRef up = CGEventCreateMouseEvent(NULL, kCGEventOtherMouseUp, location, kCGMouseButtonCenter);
    if (down && up) {
        CGEventPost(kCGHIDEventTap, down);
        CGEventPost(kCGHIDEventTap, up);
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
}

static bool updateMiddleClick(int previousCount, int active, const int *frameIDs,
                              const TrackpadPoint *framePositions, double now) {
    if (!previousCount && active) {
        touchStartedAt = now;
        middleClick = NoMiddleClick;
    }
    if (active == 3 && previousCount < 3 && state == Idle) {
        middleClick = TapCandidate;
        memcpy(middleIDs, frameIDs, sizeof middleIDs);
        memcpy(middlePositions, framePositions, sizeof middlePositions);
    }
    if (active > 3 || (middleClick == TapCandidate && now - touchStartedAt > 0.3)) {
        middleClick = NoMiddleClick;
    }
    if (middleClick != TapCandidate && middleClick != ClickCandidate) return false;

    // Reject motion even if the fingers later return to their starting positions.
    for (int i = 0; i < active; ++i) {
        int j = 0;
        while (j < 3 && frameIDs[i] != middleIDs[j]) ++j;
        if (j == 3 ||
            fabsf(framePositions[i].x - middlePositions[j].x) +
            fabsf(framePositions[i].y - middlePositions[j].y) >= fmin(0.05 / 3, minimumDistance / 2)) {
            middleClick = NoMiddleClick;
            return false;
        }
    }
    if (active) return false;
    bool tapGesture = middleClick == TapCandidate;
    middleClick = !tapGesture && swallowClick ? ClickAwaitingMouseUp : NoMiddleClick;
    if (tapGesture) {
        CGEventRef pointer = CGEventCreate(NULL);
        if (!pointer) return false;
        middleLocation = CGEventGetLocation(pointer);
        CFRelease(pointer);
    }
    return middleClick != ClickAwaitingMouseUp;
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
    int previousCount = device == touchDevice ? fingerCount : 0;
    if (device != touchDevice || active != fingerCount) {
        state = device == touchDevice && (active == 2 || active == 3) && active < fingerCount ? Finished : Idle;
        suppressStrokeScroll = false;
        repeatHorizontal = false;
    }
    touchDevice = device;
    lastFrame = now;
    fingerCount = active;

    bool postMiddle = middleClickEnabled &&
        updateMiddleClick(previousCount, active, frameIDs, framePositions, now);
    CGPoint clickLocation = middleLocation;
    const char *eventName = NULL;
    if (active > 3) state = Finished;
    CGKeyCode arrow = 0;
    if (active == 2 || active == 3) {
        memcpy(ids, frameIDs, active * sizeof ids[0]);
        memcpy(positions, framePositions, active * sizeof positions[0]);
    }
    if (repeatHorizontal) {
        // Contact array order can change. Keep the repeat baseline indexed by ID.
        for (int i = 0; i < 3; ++i) {
            int j = i;
            while (j < 3 && ids[j] != startIDs[i]) ++j;
            if (j == 3) {
                repeatHorizontal = false;
                break;
            }
            TrackpadPoint point = positions[i];
            positions[i] = positions[j];
            positions[j] = point;
            ids[j] = ids[i];
            ids[i] = startIDs[i];
        }
        if (repeatHorizontal) eventName = repeatSwipe(now);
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
            middleClick = NoMiddleClick;
            state = Finished;
            repeatHorizontal = (left && repeatLeftEnabled) || (right && repeatRightEnabled);
            if (repeatHorizontal) {
                memcpy(startIDs, ids, sizeof startIDs);
                settleHorizontal(now);
            }
        }
    }
    pthread_mutex_unlock(&lock);

    if (postMiddle) postMiddleClick(clickLocation);
    if (arrow) postCommandArrow(arrow);
    if (eventName) {
        puts(eventName);
        fflush(stdout);
    }
    return 0;
}

static CGEventRef onMouseEvent(CGEventTapProxy proxy, CGEventType type,
                          CGEventRef event, void *context) {
    (void)proxy;
    (void)context;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        pthread_mutex_lock(&lock);
        state = Finished;
        swallowClick = false;
        repeatHorizontal = false;
        middleClick = NoMiddleClick;
        suppressStrokeScroll = false;
        suppressScrollSequence = false;
        pthread_mutex_unlock(&lock);
        CGEventTapEnable(tap, true);
        return event;
    }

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
        repeatHorizontal = false;
        double now = nowSeconds();
        bool candidate = fingerCount == 3 && now - lastFrame < clickFreshness && state != Finished;
        bool middlePress = middleClickEnabled && candidate && (!clickSwipeEnabled || consumeClick);
        middleClick = middlePress ? ClickCandidate : NoMiddleClick;
        if (middlePress) {
            middleLocation = CGEventGetLocation(event);
            memcpy(middleIDs, ids, sizeof middleIDs);
            memcpy(middlePositions, positions, sizeof middlePositions);
        }
        swallowClick = middlePress || (candidate && clickSwipeEnabled && consumeClick);
        if (candidate) {
            if (clickSwipeEnabled) beginGesture(ClickSwipe, now);
            else {
                state = Finished;
                suppressStrokeScroll = false;
            }
        }
    }
    if (type == kCGEventLeftMouseDragged) middleClick = NoMiddleClick;
    bool postMiddle = type == kCGEventLeftMouseUp && middleClick == ClickAwaitingMouseUp;
    CGPoint clickLocation = middleLocation;
    if (postMiddle) middleClick = NoMiddleClick;
    bool swallow = swallowClick;
    if (type == kCGEventLeftMouseUp) {
        swallowClick = false;
    }
    pthread_mutex_unlock(&lock);

    if (postMiddle) postMiddleClick(clickLocation);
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
    if (argc != 13 && argc != 15 && argc != 16) return fail("Build and launch this helper through TrackpadGestures.spoon2.");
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
    repeatLeftEnabled = swipeLeftEnabled && argc >= 15 && strcmp(argv[13], "1") == 0;
    repeatRightEnabled = swipeRightEnabled && argc >= 15 && strcmp(argv[14], "1") == 0;
    middleClickEnabled = argc == 16 && strcmp(argv[15], "1") == 0;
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
