// HideProtectionIcon native helper — trackedApplications / hidden-clients
// writes done with CoreFoundation, so JS never hand-encodes a binary plist
// for a write (borrowing CFPropertyListSerialization / CFPreferences from
// Protectionless, disbar and NoLive's macos_bridge.m).
//
// Usage (called via hs.task.runAsync):
//   hide-protection-icon set <plist-path> <bundle-id> <true|false>
//   hide-protection-icon snapshot <plist-path> <bundle-id>
//   hide-protection-icon restore|matches <plist-path> <bundle-id> <pairs-plist-path>
//   hide-protection-icon remove <plist-path> <bundle-id>
//   hide-protection-icon hidden-read <domain>
//   hide-protection-icon hidden-clear-empty <domain>
//   hide-protection-icon hidden-add <domain> <client-id>
//   hide-protection-icon hidden-remove <domain> <client-id>
//   hide-protection-icon visible-read <domain> <key>
//   hide-protection-icon visible-set <domain> <key> <true|false|missing>
//
// "set" flips isAllowed for every pair of the bundle (preserving the
// key/settings otherwise), inserting a new pair at the front if none
// exists. "snapshot" returns the bundle's pairs as a hex-encoded binary
// plist. "restore" and "matches" read those pairs from a binary plist file.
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
    if (stat(path, &st) != 0) return 1;
    char tmp[1024];
    int length = snprintf(tmp, sizeof(tmp), "%s.tmp.XXXXXX", path);
    if (length < 0 || (size_t)length >= sizeof(tmp)) return 1;
    int fd = mkstemp(tmp);
    if (fd < 0) return 1;
    struct stat created;
    if (fstat(fd, &created) != 0 ||
        ((created.st_uid != st.st_uid || created.st_gid != st.st_gid) && fchown(fd, st.st_uid, st.st_gid) != 0) ||
        fchmod(fd, st.st_mode & 07777) != 0) {
        close(fd);
        unlink(tmp);
        return 1;
    }
    FILE *f = fdopen(fd, "wb");
    if (!f) { close(fd); unlink(tmp); return 1; }
    const unsigned char *bytes = CFDataGetBytePtr(data);
    CFIndex len = CFDataGetLength(data);
    if (len > 0 && fwrite(bytes, 1, (size_t)len, f) != (size_t)len) { fclose(f); unlink(tmp); return 1; }
    if (fflush(f) != 0 || fsync(fileno(f)) != 0) { fclose(f); unlink(tmp); return 1; }
    if (fclose(f) != 0) { unlink(tmp); return 1; }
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

static int arrays_equal(CFArrayRef lhs, CFArrayRef rhs) {
    if (CFArrayGetCount(lhs) != CFArrayGetCount(rhs)) return 0;
    for (CFIndex i = 0; i < CFArrayGetCount(lhs); i++) {
        if (!CFEqual(CFArrayGetValueAtIndex(lhs, i), CFArrayGetValueAtIndex(rhs, i))) return 0;
    }
    return 1;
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
    return !arrays_equal(reread_entries, entries);
}

static CFArrayRef copy_pairs(CFArrayRef entries, const char *bundle) {
    CFMutableArrayRef pairs = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
    for (CFIndex i = 0; i < CFArrayGetCount(entries); i += 2) {
        CFTypeRef key = CFArrayGetValueAtIndex(entries, i);
        if (key_matches(key, bundle)) {
            CFArrayAppendValue(pairs, key);
            CFArrayAppendValue(pairs, CFArrayGetValueAtIndex(entries, i + 1));
        }
    }
    return pairs;
}

static int do_snapshot(const char *path, const char *bundle) {
    CFDictionaryRef top;
    CFArrayRef entries;
    if (load_entries(path, &top, &entries)) return 1;
    CFDataRef data = plist_create_data(copy_pairs(entries, bundle));
    if (!data) return 1;
    const unsigned char *bytes = CFDataGetBytePtr(data);
    for (CFIndex i = 0; i < CFDataGetLength(data); i++) printf("%02x", bytes[i]);
    return fflush(stdout) == EOF || ferror(stdout);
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
        CFMutableDictionaryRef bundleDict = CFDictionaryCreateMutable(kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
        CFDictionarySetValue(bundleDict, make_string("_0"), make_string(bundle));
        CFMutableDictionaryRef key = CFDictionaryCreateMutable(kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
        CFDictionarySetValue(key, make_string("bundle"), bundleDict);
        CFMutableArrayRef locations = CFArrayCreateMutable(kCFAllocatorDefault, 0, &kCFTypeArrayCallBacks);
        CFArrayAppendValue(locations, key);
        CFMutableDictionaryRef settings = CFDictionaryCreateMutable(kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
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

static int do_restore(const char *path, const char *bundle, const char *pairs_path, int compare_only) {
    CFDataRef pairsData = read_file_bytes(pairs_path);
    if (!pairsData) return 1;
    CFPropertyListRef pairs = plist_parse(pairsData);
    if (!pairs || CFGetTypeID(pairs) != CFArrayGetTypeID()) return 1;
    CFIndex count = CFArrayGetCount(pairs);
    if (count % 2 != 0) return 1;
    for (CFIndex i = 0; i < count; i += 2) {
        if (!key_matches(CFArrayGetValueAtIndex(pairs, i), bundle) ||
            CFGetTypeID(CFArrayGetValueAtIndex(pairs, i + 1)) != CFDictionaryGetTypeID()) return 1;
    }
    CFDictionaryRef top;
    CFArrayRef entries;
    if (load_entries(path, &top, &entries)) return 1;
    int matches = arrays_equal(copy_pairs(entries, bundle), pairs);
    if (compare_only) {
        puts(matches ? "true" : "false");
        return 0;
    }
    if (matches) return 0;
    CFMutableArrayRef out = CFArrayCreateMutable(kCFAllocatorDefault, 0, NULL);
    CFIndex pairIdx = 0;
    for (CFIndex i = 0; i + 1 < CFArrayGetCount(entries); i += 2) {
        CFDictionaryRef key = CFArrayGetValueAtIndex(entries, i);
        CFDictionaryRef settings = CFArrayGetValueAtIndex(entries, i + 1);
        if (key_matches(key, bundle)) {
            if (pairIdx < count) {
                CFArrayAppendValue(out, CFArrayGetValueAtIndex(pairs, pairIdx++));
                CFArrayAppendValue(out, CFArrayGetValueAtIndex(pairs, pairIdx++));
            }
        } else {
            CFArrayAppendValue(out, key);
            CFArrayAppendValue(out, settings);
        }
    }
    for (; pairIdx < count; pairIdx++) CFArrayAppendValue(out, CFArrayGetValueAtIndex(pairs, pairIdx));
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

static int sync_hidden(CFStringRef domain, const char *phase) {
    if (CFPreferencesSynchronize(domain, kCFPreferencesCurrentUser, kCFPreferencesCurrentHost)) return 0;
    fprintf(stderr, "Could not synchronize current-host hidden-client preferences %s\n", phase);
    return 1;
}

static int read_hidden(CFStringRef domain, CFStringRef key, CFArrayRef *clients) {
    CFPropertyListRef value = CFPreferencesCopyValue(key, domain, kCFPreferencesCurrentUser, kCFPreferencesCurrentHost);
    if (value) {
        if (CFGetTypeID(value) != CFArrayGetTypeID()) {
            fputs("Hidden-client preference is not an array\n", stderr);
            return 1;
        }
        for (CFIndex i = 0; i < CFArrayGetCount(value); i++) {
            if (CFGetTypeID(CFArrayGetValueAtIndex(value, i)) != CFStringGetTypeID()) {
                fputs("Hidden-client preference contains a non-string entry\n", stderr);
                return 1;
            }
        }
    }
    *clients = value;
    return 0;
}

static int print_json_string(CFStringRef string) {
    CFIndex capacity = 4 * CFStringGetLength(string) + 1;
    char *buffer = malloc((size_t)capacity);
    if (!buffer) return 1;
    if (!CFStringGetCString(string, buffer, capacity, kCFStringEncodingUTF8) ||
        !CFEqual(string, make_string(buffer))) {
        free(buffer);
        return 1;
    }
    putchar('"');
    for (const unsigned char *p = (const unsigned char *)buffer; *p; p++) {
        if (*p < 0x20) printf("\\u%04x", (unsigned int)*p);
        else {
            if (*p == '"' || *p == '\\') putchar('\\');
            putchar(*p);
        }
    }
    putchar('"');
    free(buffer);
    return ferror(stdout) ? 1 : 0;
}

enum hidden_operation { HIDDEN_READ, HIDDEN_ADD, HIDDEN_REMOVE, HIDDEN_CLEAR_EMPTY };

static int do_hidden(const char *domain, enum hidden_operation operation, const char *client_id) {
    CFStringRef domainStr = make_string(domain);
    CFStringRef keyStr = make_string("APIUsageLiveActivityHiddenClients");
    CFArrayRef current;
    if (sync_hidden(domainStr, "before reading") || read_hidden(domainStr, keyStr, &current)) return 1;
    if (operation == HIDDEN_READ) {
        if (!current) return puts("null") == EOF;
        putchar('[');
        for (CFIndex i = 0; i < CFArrayGetCount(current); i++) {
            if (i) putchar(',');
            if (print_json_string(CFArrayGetValueAtIndex(current, i))) return 1;
        }
        puts("]");
        return fflush(stdout) == EOF || ferror(stdout);
    }
    if (operation == HIDDEN_CLEAR_EMPTY) {
        if (!current || CFArrayGetCount(current) != 0) return 0;
        CFPreferencesSetValue(keyStr, NULL, domainStr, kCFPreferencesCurrentUser, kCFPreferencesCurrentHost);
        return sync_hidden(domainStr, "after clearing the empty list");
    }
    CFStringRef client = make_string(client_id);
    if (!client) return 1;
    int add = operation == HIDDEN_ADD;
    int present = 0;
    CFIndex count = current ? CFArrayGetCount(current) : 0;
    for (CFIndex i = 0; i < count; i++) {
        if (CFEqual(CFArrayGetValueAtIndex(current, i), client)) { present = 1; break; }
    }
    if (present == add) return 0;
    CFMutableArrayRef updated;
    if (add) {
        updated = current ? CFArrayCreateMutableCopy(kCFAllocatorDefault, 0, current)
                          : CFArrayCreateMutable(kCFAllocatorDefault, 0, &kCFTypeArrayCallBacks);
        CFArrayAppendValue(updated, client);
    } else {
        updated = CFArrayCreateMutable(kCFAllocatorDefault, 0, &kCFTypeArrayCallBacks);
        for (CFIndex i = 0; i < count; i++) {
            CFTypeRef item = CFArrayGetValueAtIndex(current, i);
            if (!CFEqual(item, client)) CFArrayAppendValue(updated, item);
        }
    }
    CFPreferencesSetValue(keyStr, updated, domainStr, kCFPreferencesCurrentUser, kCFPreferencesCurrentHost);
    CFArrayRef now;
    if (sync_hidden(domainStr, "after writing") || read_hidden(domainStr, keyStr, &now)) return 1;
    if (!now || !arrays_equal(now, updated)) {
        fputs("Hidden-client preference did not match after writing\n", stderr);
        return 1;
    }
    return 0;
}

static int do_visible(const char *domain, const char *key, const char *value) {
    CFStringRef domainStr = make_string(domain);
    CFStringRef keyStr = make_string(key);
    if (!CFPreferencesSynchronize(domainStr, kCFPreferencesCurrentUser, kCFPreferencesAnyHost)) return 1;
    if (value) {
        CFBooleanRef flag = NULL;
        if (strcmp(value, "true") == 0) flag = kCFBooleanTrue;
        else if (strcmp(value, "false") == 0) flag = kCFBooleanFalse;
        else if (strcmp(value, "missing") != 0) return 1;
        CFPreferencesSetValue(keyStr, flag, domainStr, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
        return !CFPreferencesSynchronize(domainStr, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    }
    CFPropertyListRef flag = CFPreferencesCopyValue(keyStr, domainStr, kCFPreferencesCurrentUser, kCFPreferencesAnyHost);
    if (flag && CFGetTypeID(flag) != CFGetTypeID(kCFBooleanTrue)) return 1;
    puts(!flag ? "missing" : CFEqual(flag, kCFBooleanTrue) ? "true" : "false");
    return 0;
}

int main(int argc, char *argv[]) {
    if (argc < 2) {
        fprintf(stderr, "usage: hide-protection-icon <set|snapshot|restore|matches|remove|hidden-read|hidden-clear-empty|hidden-add|hidden-remove|visible-read|visible-set> ...\n");
        return 1;
    }
    if (strcmp(argv[1], "set") == 0) {
        if (argc != 5) return 1;
        if (strcmp(argv[4], "true") && strcmp(argv[4], "false")) return 1;
        return do_set(argv[2], argv[3], argv[4]);
    } else if (strcmp(argv[1], "snapshot") == 0) {
        if (argc != 4) return 1;
        return do_snapshot(argv[2], argv[3]);
    } else if (strcmp(argv[1], "restore") == 0 || strcmp(argv[1], "matches") == 0) {
        if (argc != 5) return 1;
        return do_restore(argv[2], argv[3], argv[4], strcmp(argv[1], "matches") == 0);
    } else if (strcmp(argv[1], "remove") == 0) {
        if (argc != 4) return 1;
        return do_remove(argv[2], argv[3]);
    } else if (strcmp(argv[1], "hidden-read") == 0) {
        if (argc != 3) return 1;
        return do_hidden(argv[2], HIDDEN_READ, NULL);
    } else if (strcmp(argv[1], "hidden-clear-empty") == 0) {
        if (argc != 3) return 1;
        return do_hidden(argv[2], HIDDEN_CLEAR_EMPTY, NULL);
    } else if (strcmp(argv[1], "hidden-add") == 0) {
        if (argc != 4) return 1;
        return do_hidden(argv[2], HIDDEN_ADD, argv[3]);
    } else if (strcmp(argv[1], "hidden-remove") == 0) {
        if (argc != 4) return 1;
        return do_hidden(argv[2], HIDDEN_REMOVE, argv[3]);
    } else if (strcmp(argv[1], "visible-read") == 0) {
        if (argc != 4) return 1;
        return do_visible(argv[2], argv[3], NULL);
    } else if (strcmp(argv[1], "visible-set") == 0) {
        if (argc != 5) return 1;
        return do_visible(argv[2], argv[3], argv[4]);
    }
    return 1;
}
