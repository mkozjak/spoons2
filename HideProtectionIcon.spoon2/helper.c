// HideProtectionIcon native helper — trackedApplications / hidden-clients
// writes done with CoreFoundation, so JS never hand-encodes a binary plist
// for a write (borrowing CFPropertyListSerialization / CFPreferences from
// Protectionless, disbar and NoLive's macos_bridge.m).
//
// Usage (called via hs.task.runAsync):
//   hide-protection-icon set <plist-path> <bundle-id> <true|false>
//   hide-protection-icon restore <plist-path> <bundle-id> <pairs-plist-path>
//   hide-protection-icon remove <plist-path> <bundle-id>
//   hide-protection-icon hidden-add <domain> <client-id>
//   hide-protection-icon hidden-remove <domain> <client-id>
//
// "set" flips isAllowed for every pair of the bundle (preserving the
// key/settings otherwise), inserting a new pair at the front if none
// exists. "restore" replaces every pair of the bundle with the pairs in
// the pairs plist file (a binary-plist array of [key, settings, ...]).
// "remove" drops every pair of the bundle. "hidden-add/remove" append
// or drop one client in the CFPreferences array for the domain.
// trackedApplications writes are atomic: temp file + fsync + rename,
// preserving the original file's mode and ownership. The write is
// verified by re-reading the file and comparing the parsed entries
// before exiting. Exit 0 on success (verified), 1 on failure.

#include <CoreFoundation/CoreFoundation.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

static CFStringRef make_string(const char *cstr) {
    return CFStringCreateWithCString(kCFAllocatorDefault, cstr, kCFStringEncodingUTF8);
}

static int string_equals(CFStringRef cfstr, const char *cstr) {
    if (!cfstr || CFGetTypeID(cfstr) != CFStringGetTypeID()) return 0;
    char buffer[512];
    if (!CFStringGetCString(cfstr, buffer, sizeof(buffer), kCFStringEncodingUTF8)) return 0;
    return strcmp(buffer, cstr) == 0;
}

static int key_matches(CFDictionaryRef key, const char *bundle) {
    if (!key || CFGetTypeID(key) != CFDictionaryGetTypeID()) return 0;
    CFDictionaryRef bundleDict = CFDictionaryGetValue(key, make_string("bundle"));
    if (!bundleDict || CFGetTypeID(bundleDict) != CFDictionaryGetTypeID()) return 0;
    CFStringRef idStr = CFDictionaryGetValue(bundleDict, make_string("_0"));
    if (!idStr || CFGetTypeID(idStr) != CFStringGetTypeID()) return 0;
    return string_equals(idStr, bundle);
}

static CFDataRef read_file_bytes(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return NULL; }
    long size = ftell(f);
    if (size < 0) { fclose(f); return NULL; }
    rewind(f);
    unsigned char *buf = malloc(size ? size : 1);
    if (!buf) { fclose(f); return NULL; }
    if (size > 0 && fread(buf, 1, (size_t)size, f) != (size_t)size) { free(buf); fclose(f); return NULL; }
    fclose(f);
    return CFDataCreate(kCFAllocatorDefault, buf, size);
}

static int write_atomic(const char *path, CFDataRef data) {
    // Preserve the original file's mode and ownership across the rename:
    // a fresh temp file would otherwise take the process umask (and root
    // ownership when run via sudo), silently loosening the plist.
    struct stat st;
    int have_stat = (stat(path, &st) == 0);
    char tmp[1024];
    snprintf(tmp, sizeof(tmp), "%s.tmp.%d", path, (int)getpid());
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, have_stat ? (st.st_mode & 07777) : 0666);
    if (fd < 0) return 1;
    if (have_stat) { fchmod(fd, st.st_mode); fchown(fd, st.st_uid, st.st_gid); }
    FILE *f = fdopen(fd, "wb");
    if (!f) { close(fd); unlink(tmp); return 1; }
    const unsigned char *bytes = CFDataGetBytePtr(data);
    CFIndex len = CFDataGetLength(data);
    if (len > 0 && fwrite(bytes, 1, (size_t)len, f) != (size_t)len) { fclose(f); unlink(tmp); return 1; }
    if (fflush(f) != 0 || fsync(fileno(f)) != 0) { fclose(f); unlink(tmp); return 1; }
    fclose(f);
    if (rename(tmp, path) != 0) { unlink(tmp); return 1; }
    char dir[1024];
    snprintf(dir, sizeof(dir), "%s", path);
    char *slash = strrchr(dir, '/');
    if (slash) {
        *slash = '\0';
        int dfd = open(dir, O_RDONLY);
        if (dfd >= 0) { fsync(dfd); close(dfd); }
    }
    return 0;
}

// Parse binary plist data with the SDK signature:
// CFPropertyListCreateWithData(alloc, data, options, &format, &error).
static CFPropertyListRef plist_parse(CFDataRef data) {
    CFPropertyListFormat format = kCFPropertyListBinaryFormat_v1_0;
    CFErrorRef error = NULL;
    CFPropertyListRef top = CFPropertyListCreateWithData(kCFAllocatorDefault, data, 0, &format, &error);
    if (!top || error) return NULL;
    if (format != kCFPropertyListBinaryFormat_v1_0) return NULL;
    return top;
}

// Serialize to binary plist data:
// CFPropertyListCreateData(alloc, propertyList, format, options, &error).
static CFDataRef plist_create_data(CFPropertyListRef propertyList) {
    CFErrorRef error = NULL;
    return CFPropertyListCreateData(kCFAllocatorDefault, propertyList, kCFPropertyListBinaryFormat_v1_0, 0, &error);
}

static int load_entries(const char *path, CFDictionaryRef *out_top, CFArrayRef *out_entries) {
    CFDataRef fileData = read_file_bytes(path);
    if (!fileData) return 1;
    CFPropertyListRef top = plist_parse(fileData);
    if (!top || CFGetTypeID(top) != CFDictionaryGetTypeID()) return 1;
    CFDataRef nested = CFDictionaryGetValue(top, make_string("trackedApplications"));
    if (!nested || CFGetTypeID(nested) != CFDataGetTypeID()) return 1;
    CFPropertyListRef entries = plist_parse(nested);
    if (!entries || CFGetTypeID(entries) != CFArrayGetTypeID()) return 1;
    // Entries are [key, settings] pairs; an odd count means a truncated
    // or corrupt array — fail closed rather than drop the trailing entry.
    if (CFArrayGetCount(entries) % 2 != 0) return 1;
    *out_top = (CFDictionaryRef)top;
    *out_entries = (CFArrayRef)entries;
    return 0;
}

static int save_entries(const char *path, CFDictionaryRef top, CFArrayRef entries) {
    CFDataRef nested = plist_create_data(entries);
    if (!nested) return 1;
    CFMutableDictionaryRef newTop = CFDictionaryCreateMutableCopy(kCFAllocatorDefault, 0, top);
    CFDictionarySetValue(newTop, make_string("trackedApplications"), nested);
    CFDataRef fileData = plist_create_data(newTop);
    if (!fileData) return 1;
    if (write_atomic(path, fileData)) return 1;
    // Verify by re-reading: the file on disk must parse back to exactly
    // the entries we intended to write. This catches a truncated write,
    // a corrupt rename target, or a concurrent clobber before we report
    // success — so exit 0 means "verified", not just "written".
    CFDictionaryRef reread_top;
    CFArrayRef reread_entries;
    if (load_entries(path, &reread_top, &reread_entries)) return 1;
    if (CFArrayGetCount(reread_entries) != CFArrayGetCount(entries)) return 1;
    for (CFIndex i = 0; i < CFArrayGetCount(entries); i++) {
        if (!CFEqual(CFArrayGetValueAtIndex(reread_entries, i),
                     CFArrayGetValueAtIndex(entries, i))) return 1;
    }
    return 0;
}

static int do_set(const char *path, const char *bundle, const char *allowed) {
    CFDictionaryRef top;
    CFArrayRef entries;
    if (load_entries(path, &top, &entries)) return 1;
    int found = 0;
    CFMutableArrayRef out = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
    CFBooleanRef value = strcmp(allowed, "true") == 0 ? kCFBooleanTrue : kCFBooleanFalse;
    for (CFIndex i = 0; i + 1 < CFArrayGetCount(entries); i += 2) {
        CFDictionaryRef key = CFArrayGetValueAtIndex(entries, i);
        CFDictionaryRef settings = CFArrayGetValueAtIndex(entries, i + 1);
        if (key_matches(key, bundle)) {
            found = 1;
            if (!settings || CFGetTypeID(settings) != CFDictionaryGetTypeID()) return 1;
            CFMutableDictionaryRef newSettings = CFDictionaryCreateMutableCopy(kCFAllocatorDefault, 0, settings);
            CFDictionarySetValue(newSettings, make_string("isAllowed"), value);
            CFArrayAppendValue(out, key);
            CFArrayAppendValue(out, newSettings);
        } else {
            CFArrayAppendValue(out, key);
            CFArrayAppendValue(out, settings);
        }
    }
    if (!found) {
        CFMutableDictionaryRef bundleDict = CFDictionaryCreateMutable(kCFAllocatorDefault, 0, NULL, NULL);
        CFDictionarySetValue(bundleDict, make_string("_0"), make_string(bundle));
        CFMutableDictionaryRef key = CFDictionaryCreateMutable(kCFAllocatorDefault, 0, NULL, NULL);
        CFDictionarySetValue(key, make_string("bundle"), bundleDict);
        CFMutableArrayRef locations = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
        CFArrayAppendValue(locations, key);
        CFMutableDictionaryRef settings = CFDictionaryCreateMutable(kCFAllocatorDefault, 0, NULL, NULL);
        CFDictionarySetValue(settings, make_string("isAllowed"), value);
        CFDictionarySetValue(settings, make_string("location"), key);
        CFDictionarySetValue(settings, make_string("menuItemLocations"), locations);
        CFMutableArrayRef newOut = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
        CFArrayAppendValue(newOut, key);
        CFArrayAppendValue(newOut, settings);
        for (CFIndex i = 0; i < CFArrayGetCount(out); i++) CFArrayAppendValue(newOut, CFArrayGetValueAtIndex(out, i));
        return save_entries(path, top, newOut);
    }
    return save_entries(path, top, out);
}

static int do_restore(const char *path, const char *bundle, const char *pairs_path) {
    CFDataRef pairsData = read_file_bytes(pairs_path);
    if (!pairsData) return 1;
    CFPropertyListRef pairs = plist_parse(pairsData);
    if (!pairs || CFGetTypeID(pairs) != CFArrayGetTypeID()) return 1;
    CFDictionaryRef top;
    CFArrayRef entries;
    if (load_entries(path, &top, &entries)) return 1;
    CFMutableArrayRef out = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
    CFIndex pairIdx = 0;
    int found = 0;
    for (CFIndex i = 0; i + 1 < CFArrayGetCount(entries); i += 2) {
        CFDictionaryRef key = CFArrayGetValueAtIndex(entries, i);
        CFDictionaryRef settings = CFArrayGetValueAtIndex(entries, i + 1);
        if (key_matches(key, bundle)) {
            if (!found) {
                found = 1;
                for (; pairIdx + 1 < CFArrayGetCount(pairs); pairIdx += 2) {
                    CFArrayAppendValue(out, CFArrayGetValueAtIndex(pairs, pairIdx));
                    CFArrayAppendValue(out, CFArrayGetValueAtIndex(pairs, pairIdx + 1));
                }
            }
        } else {
            CFArrayAppendValue(out, key);
            CFArrayAppendValue(out, settings);
        }
    }
    if (!found) {
        CFMutableArrayRef newOut = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
        for (CFIndex i = 0; i + 1 < CFArrayGetCount(pairs); i += 2) {
            CFArrayAppendValue(newOut, CFArrayGetValueAtIndex(pairs, i));
            CFArrayAppendValue(newOut, CFArrayGetValueAtIndex(pairs, i + 1));
        }
        for (CFIndex i = 0; i < CFArrayGetCount(out); i++) CFArrayAppendValue(newOut, CFArrayGetValueAtIndex(out, i));
        return save_entries(path, top, newOut);
    }
    return save_entries(path, top, out);
}

static int do_remove(const char *path, const char *bundle) {
    CFDictionaryRef top;
    CFArrayRef entries;
    if (load_entries(path, &top, &entries)) return 1;
    CFMutableArrayRef out = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
    for (CFIndex i = 0; i + 1 < CFArrayGetCount(entries); i += 2) {
        CFDictionaryRef key = CFArrayGetValueAtIndex(entries, i);
        if (!key_matches(key, bundle)) {
            CFArrayAppendValue(out, key);
            CFArrayAppendValue(out, CFArrayGetValueAtIndex(entries, i + 1));
        }
    }
    return save_entries(path, top, out);
}

static int do_hidden(const char *domain, const char *client_id, int add) {
    CFStringRef domainStr = make_string(domain);
    CFStringRef keyStr = make_string("APIUsageLiveActivityHiddenClients");
    CFArrayRef current = CFPreferencesCopyValue(keyStr, domainStr, kCFPreferencesCurrentUser, kCFPreferencesCurrentHost);
    if (current && CFGetTypeID(current) != CFArrayGetTypeID()) return 1;
    CFMutableArrayRef updated = current ? CFArrayCreateMutableCopy(kCFAllocatorDefault, 0, current)
                                          : CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
    int present = 0;
    for (CFIndex i = 0; i < CFArrayGetCount(updated); i++) {
        if (string_equals((CFStringRef)CFArrayGetValueAtIndex(updated, i), client_id)) { present = 1; break; }
    }
    if (add && !present) {
        CFArrayAppendValue(updated, make_string(client_id));
    } else if (!add && present) {
        CFMutableArrayRef filtered = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
        for (CFIndex i = 0; i < CFArrayGetCount(updated); i++) {
            CFStringRef item = (CFStringRef)CFArrayGetValueAtIndex(updated, i);
            if (!string_equals(item, client_id)) CFArrayAppendValue(filtered, item);
        }
        updated = filtered;
    }
    CFPreferencesSetValue(keyStr, updated, domainStr, kCFPreferencesCurrentUser, kCFPreferencesCurrentHost);
    CFPreferencesSynchronize(domainStr, kCFPreferencesCurrentUser, kCFPreferencesCurrentHost);
    CFArrayRef now = CFPreferencesCopyValue(keyStr, domainStr, kCFPreferencesCurrentUser, kCFPreferencesCurrentHost);
    if (!now) return 1;
    int ok = 0;
    for (CFIndex i = 0; i < CFArrayGetCount(now); i++) {
        if (string_equals((CFStringRef)CFArrayGetValueAtIndex(now, i), client_id)) ok = 1;
    }
    return add ? (ok ? 0 : 1) : (!ok ? 0 : 1);
}

int main(int argc, char *argv[]) {
    if (argc < 2) {
        fprintf(stderr, "usage: hide-protection-icon <set|restore|remove|hidden-add|hidden-remove> ...\n");
        return 1;
    }
    if (strcmp(argv[1], "set") == 0) {
        if (argc != 5) return 1;
        if (strcmp(argv[4], "true") && strcmp(argv[4], "false")) return 1;
        return do_set(argv[2], argv[3], argv[4]);
    } else if (strcmp(argv[1], "restore") == 0) {
        if (argc != 5) return 1;
        return do_restore(argv[2], argv[3], argv[4]);
    } else if (strcmp(argv[1], "remove") == 0) {
        if (argc != 4) return 1;
        return do_remove(argv[2], argv[3]);
    } else if (strcmp(argv[1], "hidden-add") == 0) {
        if (argc != 4) return 1;
        return do_hidden(argv[2], argv[3], 1);
    } else if (strcmp(argv[1], "hidden-remove") == 0) {
        if (argc != 4) return 1;
        return do_hidden(argv[2], argv[3], 0);
    }
    return 1;
}
