/* Minimal CoreFoundation stub for Linux compile-checking helper.c only.
   The macOS build uses the real <CoreFoundation/CoreFoundation.h>.
   Declares exactly the APIs helper.c uses; not a general CF header. */
#ifndef CF_STUB_H
#define CF_STUB_H

typedef const void *CFAllocatorRef;
typedef const void *CFMutableArrayRef;
typedef const void *CFMutableDictionaryRef;
typedef const void *CFArrayRef;
typedef const void *CFBooleanRef;
typedef const void *CFDataRef;
typedef const void *CFDictionaryRef;
typedef const void *CFPropertyListRef;
typedef const void *CFStringRef;
typedef const void *CFTypeRef;
typedef long CFIndex;
typedef unsigned long CFTypeID;
typedef CFIndex CFHashCode;
typedef const void *CFURLRef;

typedef CFIndex CFComparisonResult;
typedef CFIndex CFRangeLength;
typedef unsigned long CFOptionFlags;
typedef const void *CFErrorRef;
typedef long CFPropertyListFormat;
enum {
    kCFPropertyListBinaryFormat_v1_0 = 200,
    kCFPropertyListBinaryFormat_v1_1 = 201
};
typedef unsigned char Boolean;

extern const CFAllocatorRef kCFAllocatorDefault;
extern const CFBooleanRef kCFBooleanTrue;
extern const CFBooleanRef kCFBooleanFalse;
extern const CFStringRef kCFPropertyListBinaryFormat;
extern const int kCFTypeDictionaryKeyCallBacks;
extern const int kCFTypeDictionaryValueCallBacks;
extern const int kCFTypeArrayCallBacks;
enum { kCFStringEncodingUTF8 = 0x80000400 };

CFTypeID CFGetTypeID(CFTypeRef anObject);
Boolean CFEqual(CFTypeRef anObject1, CFTypeRef anObject2);
CFTypeID CFStringGetTypeID(void);
CFTypeID CFArrayGetTypeID(void);
CFTypeID CFDataGetTypeID(void);
CFTypeID CFDictionaryGetTypeID(void);

CFDataRef CFDataCreate(CFAllocatorRef alloc, const unsigned char *bytes, CFIndex length);

extern const CFStringRef kCFPreferencesCurrentUser;
extern const CFStringRef kCFPreferencesCurrentHost;
extern const CFStringRef kCFPreferencesAnyHost;

CFArrayRef CFPreferencesCopyValue(CFStringRef key, CFStringRef applicationID, CFStringRef userName, CFStringRef hostName);
void CFPreferencesSetValue(CFStringRef key, CFPropertyListRef value, CFStringRef applicationID, CFStringRef userName, CFStringRef hostName);
Boolean CFPreferencesSynchronize(CFStringRef applicationID, CFStringRef userName, CFStringRef hostName);

CFPropertyListRef CFPropertyListCreateWithData(CFAllocatorRef alloc, CFDataRef data, CFOptionFlags options, CFPropertyListFormat *format, CFErrorRef *error);
CFDataRef CFPropertyListCreateData(CFAllocatorRef alloc, CFPropertyListRef propertyList, CFPropertyListFormat format, CFOptionFlags options, CFErrorRef *error);

CFTypeRef CFDictionaryGetValue(CFDictionaryRef theDict, CFTypeRef key);
CFMutableDictionaryRef CFDictionaryCreateMutable(CFAllocatorRef alloc, CFIndex capacity, const void *keyCallBacks, const void *valueCallBacks);
CFMutableDictionaryRef CFDictionaryCreateMutableCopy(CFAllocatorRef alloc, CFIndex capacity, CFDictionaryRef theDict);
void CFDictionarySetValue(CFMutableDictionaryRef theDict, CFTypeRef key, CFTypeRef value);

CFIndex CFArrayGetCount(CFArrayRef theArray);
CFTypeRef CFArrayGetValueAtIndex(CFArrayRef theArray, CFIndex idx);
CFMutableArrayRef CFArrayCreateMutable(CFAllocatorRef alloc, CFIndex capacity, const void *callbacks);
CFMutableArrayRef CFArrayCreateMutableCopy(CFAllocatorRef alloc, CFIndex capacity, CFArrayRef theArray);
void CFArrayAppendValue(CFMutableArrayRef theArray, CFTypeRef value);

CFStringRef CFStringCreateWithCString(CFAllocatorRef alloc, const char *cstr, CFIndex encoding);
int CFStringGetCString(CFStringRef theString, char *buffer, CFIndex bufferSize, CFIndex encoding);
CFIndex CFStringGetLength(CFStringRef theString);

const unsigned char *CFDataGetBytePtr(CFDataRef data);
CFIndex CFDataGetLength(CFDataRef data);

#endif
