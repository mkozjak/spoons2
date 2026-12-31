#include <ApplicationServices/ApplicationServices.h>
#include <Carbon/Carbon.h>
#include <stdbool.h>
#include <stdio.h>

static struct {
    CGKeyCode letter;
    CGKeyCode arrow;
    UniChar character;
    CGEventFlags arrowModifiers;
    bool held;
} shortcuts[] = {
    {kVK_ANSI_H, kVK_LeftArrow,  0xf702, kCGEventFlagMaskAlternate, false},
    {kVK_ANSI_J, kVK_DownArrow,  0xf701, 0, false},
    {kVK_ANSI_K, kVK_UpArrow,    0xf700, 0, false},
    {kVK_ANSI_L, kVK_RightArrow, 0xf703, kCGEventFlagMaskAlternate, false},
};

static CGEventRef remap(CGEventTapProxy proxy, CGEventType type,
                        CGEventRef event, void *context) {
    (void)proxy;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        CGEventTapEnable(*(CFMachPortRef *)context, true);
        return event;
    }

    const CGKeyCode key = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    const CGEventFlags flags = CGEventGetFlags(event);
    const CGEventFlags modifiers = kCGEventFlagMaskAlternate | kCGEventFlagMaskShift |
        kCGEventFlagMaskCommand | kCGEventFlagMaskControl | kCGEventFlagMaskSecondaryFn;
    const bool down = type == kCGEventKeyDown;
    const int64_t repeat = CGEventGetIntegerValueField(event, kCGKeyboardEventAutorepeat);

    for (size_t i = 0; i < sizeof shortcuts / sizeof shortcuts[0]; i++) {
        if (key != shortcuts[i].letter) continue;
        if (!shortcuts[i].held && (!down || repeat || (flags & modifiers) != kCGEventFlagMaskAlternate)) {
            return event;
        }

        CGEventRef arrow = CGEventCreateKeyboardEvent(NULL, shortcuts[i].arrow, down);
        if (!arrow) return event;

        shortcuts[i].held = down;
        // Match AppKit's arrow-key characters and flags for terminal emulators.
        CGEventKeyboardSetUnicodeString(arrow, 1, &shortcuts[i].character);
        CGEventSetFlags(arrow, (flags & (kCGEventFlagMaskAlphaShift | kCGEventFlagMaskShift |
            kCGEventFlagMaskCommand | kCGEventFlagMaskControl)) |
            shortcuts[i].arrowModifiers | kCGEventFlagMaskNumericPad | kCGEventFlagMaskSecondaryFn);
        CGEventSetIntegerValueField(arrow, kCGKeyboardEventAutorepeat, repeat);
        CGEventSetTimestamp(arrow, CGEventGetTimestamp(event));
        return arrow;
    }
    return event;
}

int main(void) {
    const CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventKeyUp);
    CFMachPortRef tap = NULL;
    tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault,
                           mask, remap, &tap);
    if (!tap) {
        fputs("Could not create keyboard event tap. Check Accessibility and Input Monitoring.\n", stderr);
        return 1;
    }

    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(NULL, tap, 0);
    if (!source) {
        CFRelease(tap);
        return 1;
    }
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
    CGEventTapEnable(tap, true);
    CFRunLoopRun();
    CFRelease(source);
    CFRelease(tap);
    return 0;
}
