/* Minimal CoreFoundation implementation for Linux, used only to exercise
   helper.c without a Mac. Implements the bplist parser/serializer and
   CFPreferences store that helper.c needs; the macOS build uses the real
   CoreFoundation. Not a general-purpose CF — just enough for the helper. */
#include <CoreFoundation/CoreFoundation.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct CFObject CFObject;
struct CFObject {
    int type; /* 1 string, 2 dict, 3 array, 4 data, 5 bool, 6 int, 7 real, 8 uid */
    union {
        char *str;
        struct { CFTypeRef *keys; CFTypeRef *values; CFIndex count; } dict;
        struct { CFTypeRef *items; CFIndex count; } array;
        struct { unsigned char *bytes; CFIndex length; } data;
        long long int_value;
        double real_value;
        unsigned long long uid_value;
        int bool_value;
    } u;
};

const CFAllocatorRef kCFAllocatorDefault = (const CFAllocatorRef)0;
static CFObject cf_true_obj = { .type = 5, .u.bool_value = 1 };
static CFObject cf_false_obj = { .type = 5, .u.bool_value = 0 };
const CFBooleanRef kCFBooleanTrue = (const CFBooleanRef)&cf_true_obj;
const CFBooleanRef kCFBooleanFalse = (const CFBooleanRef)&cf_false_obj;
const CFStringRef kCFPropertyListBinaryFormat = (const CFStringRef)0;
const CFStringRef kCFPreferencesCurrentUser = (const CFStringRef)0;
const CFStringRef kCFPreferencesCurrentHost = (const CFStringRef)0;
const CFStringRef kCFPreferencesAnyHost = (const CFStringRef)0;
const int kCFTypeDictionaryKeyCallBacks = 0;
const int kCFTypeDictionaryValueCallBacks = 0;
const int kCFTypeArrayCallBacks = 0;

static CFObject *new_object(int type) {
    CFObject *o = (CFObject *)calloc(1, sizeof(CFObject));
    o->type = type;
    return o;
}

CFTypeID CFGetTypeID(CFTypeRef anObject) { return ((CFObject *)anObject)->type; }
CFTypeID CFStringGetTypeID(void) { return 1; }
CFTypeID CFDictionaryGetTypeID(void) { return 2; }
CFTypeID CFArrayGetTypeID(void) { return 3; }
CFTypeID CFDataGetTypeID(void) { return 4; }

static int bytes_equal(const unsigned char *a, CFIndex alen, const unsigned char *b, CFIndex blen) {
    return alen == blen && memcmp(a, b, (size_t)alen) == 0;
}

Boolean CFEqual(CFTypeRef a, CFTypeRef b) {
    if (!a || !b) return a == b;
    CFObject *oa = (CFObject *)a, *ob = (CFObject *)b;
    if (oa->type != ob->type) return 0;
    switch (oa->type) {
        case 1: return strcmp(oa->u.str, ob->u.str) == 0;
        case 4: return bytes_equal(oa->u.data.bytes, oa->u.data.length, ob->u.data.bytes, ob->u.data.length);
        case 5: return oa->u.bool_value == ob->u.bool_value;
        case 6: return oa->u.int_value == ob->u.int_value;
        case 7: return oa->u.real_value == ob->u.real_value;
        case 8: return oa->u.uid_value == ob->u.uid_value;
        case 2: {
            if (oa->u.dict.count != ob->u.dict.count) return 0;
            for (CFIndex i = 0; i < oa->u.dict.count; i++) {
                if (!CFEqual(oa->u.dict.keys[i], ob->u.dict.keys[i])) return 0;
                if (!CFEqual(oa->u.dict.values[i], ob->u.dict.values[i])) return 0;
            }
            return 1;
        }
        case 3: {
            if (oa->u.array.count != ob->u.array.count) return 0;
            for (CFIndex i = 0; i < oa->u.array.count; i++)
                if (!CFEqual(oa->u.array.items[i], ob->u.array.items[i])) return 0;
            return 1;
        }
    }
    return 0;
}

CFDataRef CFDataCreate(CFAllocatorRef alloc, const unsigned char *bytes, CFIndex length) {
    (void)alloc;
    CFObject *o = new_object(4);
    o->u.data.length = length;
    o->u.data.bytes = (unsigned char *)malloc(length ? length : 1);
    if (length > 0) memcpy(o->u.data.bytes, bytes, (size_t)length);
    return (CFDataRef)o;
}
CFIndex CFDataGetLength(CFDataRef data) { return ((CFObject *)data)->u.data.length; }
const unsigned char *CFDataGetBytePtr(CFDataRef data) { return ((CFObject *)data)->u.data.bytes; }

CFStringRef CFStringCreateWithCString(CFAllocatorRef alloc, const char *cstr, CFIndex encoding) {
    (void)alloc; (void)encoding;
    CFObject *o = new_object(1);
    o->u.str = strdup(cstr ? cstr : "");
    return (CFStringRef)o;
}
int CFStringGetCString(CFStringRef theString, char *buffer, CFIndex bufferSize, CFIndex encoding) {
    (void)encoding;
    const char *s = ((CFObject *)theString)->u.str;
    if ((CFIndex)strlen(s) + 1 > bufferSize) return 0;
    strcpy(buffer, s);
    return 1;
}
CFIndex CFStringGetLength(CFStringRef theString) { return (CFIndex)strlen(((CFObject *)theString)->u.str); }

/* ---- bplist parsing ---- */
static const unsigned char *g_bytes;
static CFIndex g_len;
static int g_offset_int_size;
static int g_ref_size;
static CFIndex *g_offsets;
static CFIndex g_num_objects;

static CFIndex read_length_c(int marker, const unsigned char *p, int *cursor) {
    int low = marker & 0x0f;
    if (low < 15) return low;
    /* cursor points at the length-prefix byte (e.g. 0x11 = 2 length bytes). */
    int prefix = p[*cursor];
    int n = prefix == 0x10 ? 1 : prefix == 0x11 ? 2 : prefix == 0x12 ? 4 : prefix == 0x13 ? 8 : 0;
    CFIndex len = 0;
    for (int i = 0; i < n; i++) len = len * 256 + p[*cursor + 1 + i];
    *cursor += 1 + n;
    return len;
}

static CFObject *parse_object_at(CFIndex offset);

static CFObject *parse_object_at(CFIndex offset) {
    int cursor = (int)offset;
    int marker = g_bytes[cursor++];
    int type = marker >> 4;
    if (marker == 0x08 || marker == 0x09) {
        CFObject *o = new_object(5);
        o->u.bool_value = (marker == 0x09);
        return o;
    }
    if (type == 0x1) {
        int exponent = marker & 0x0f;
        if (exponent > 3) return NULL;
        int n = 1 << exponent;
        unsigned long long v = 0;
        for (int i = 0; i < n; i++) v = v * 256 + g_bytes[cursor++];
        CFObject *o = new_object(6);
        o->u.int_value = (long long)v;
        return o;
    }
    if (marker == 0x33) {
        unsigned long long bits = 0;
        for (int i = 0; i < 8; i++) bits = bits * 256 + g_bytes[cursor++];
        CFObject *o = new_object(7);
        memcpy(&o->u.real_value, &bits, sizeof(o->u.real_value));
        return o;
    }
    if (type == 0x4) {
        CFIndex len = read_length_c(marker, g_bytes, &cursor);
        CFObject *o = new_object(4);
        o->u.data.length = len;
        o->u.data.bytes = (unsigned char *)malloc(len ? len : 1);
        memcpy(o->u.data.bytes, g_bytes + cursor, (size_t)len);
        cursor += (int)len;
        return o;
    }
    if (type == 0x5) {
        CFIndex len = read_length_c(marker, g_bytes, &cursor);
        CFObject *o = new_object(1);
        o->u.str = (char *)malloc((size_t)len + 1);
        memcpy(o->u.str, g_bytes + cursor, (size_t)len);
        o->u.str[len] = '\0';
        cursor += (int)len;
        return o;
    }
    if (type == 0x6) {
        CFIndex len = read_length_c(marker, g_bytes, &cursor);
        CFObject *o = new_object(1);
        o->u.str = (char *)malloc((size_t)len * 2 + 1);
        for (CFIndex i = 0; i < len; i++) {
            unsigned char lo = g_bytes[cursor];
            cursor += 2;
            /* Latin-1 approximation; test fixtures are ASCII bundle ids. */
            o->u.str[i] = (char)(lo < 0x80 ? lo : '?');
        }
        o->u.str[len] = '\0';
        return o;
    }
    if (type == 0x8) {
        int n = (marker & 0x0f) + 1;
        unsigned long long v = 0;
        for (int i = 0; i < n; i++) v = v * 256 + g_bytes[cursor++];
        CFObject *o = new_object(8);
        o->u.uid_value = v;
        return o;
    }
    if (type == 0xa) {
        CFIndex count = read_length_c(marker, g_bytes, &cursor);
        CFObject *o = new_object(3);
        o->u.array.items = (CFTypeRef *)calloc(count ? count : 1, sizeof(CFTypeRef));
        o->u.array.count = count;
        for (CFIndex i = 0; i < count; i++) {
            CFIndex ref = 0;
            for (int j = 0; j < g_ref_size; j++) ref = ref * 256 + g_bytes[cursor++];
            o->u.array.items[i] = (CFTypeRef)parse_object_at(g_offsets[ref]);
        }
        return o;
    }
    if (type == 0xd) {
        CFIndex count = read_length_c(marker, g_bytes, &cursor);
        CFObject *o = new_object(2);
        o->u.dict.keys = (CFTypeRef *)calloc(count ? count : 1, sizeof(CFTypeRef));
        o->u.dict.values = (CFTypeRef *)calloc(count ? count : 1, sizeof(CFTypeRef));
        o->u.dict.count = count;
        CFIndex *refs = (CFIndex *)calloc(count ? (count * 2) : 1, sizeof(CFIndex));
        for (CFIndex i = 0; i < count * 2; i++) {
            CFIndex ref = 0;
            for (int j = 0; j < g_ref_size; j++) ref = ref * 256 + g_bytes[cursor++];
            refs[i] = ref;
        }
        for (CFIndex i = 0; i < count; i++) {
            o->u.dict.keys[i] = (CFTypeRef)parse_object_at(g_offsets[refs[i]]);
            o->u.dict.values[i] = (CFTypeRef)parse_object_at(g_offsets[refs[count + i]]);
        }
        free(refs);
        return o;
    }
    return NULL;
}

CFPropertyListRef CFPropertyListCreateWithData(CFAllocatorRef alloc, CFDataRef data, CFOptionFlags options, CFPropertyListFormat *format, CFErrorRef *error) {
    (void)alloc; (void)options; (void)error;
    g_bytes = CFDataGetBytePtr(data);
    g_len = CFDataGetLength(data);
    CFIndex trailer = g_len - 32;
    g_offset_int_size = g_bytes[trailer + 6];
    g_ref_size = g_bytes[trailer + 7];
    unsigned long long num = 0, oto = 0;
    for (int i = 0; i < 8; i++) num = num * 256 + g_bytes[trailer + 8 + i];
    for (int i = 0; i < 8; i++) oto = oto * 256 + g_bytes[trailer + 24 + i];
    g_num_objects = (CFIndex)num;
    g_offsets = (CFIndex *)calloc(g_num_objects ? g_num_objects : 1, sizeof(CFIndex));
    for (CFIndex i = 0; i < g_num_objects; i++) {
        CFIndex at = (CFIndex)oto + i * g_offset_int_size;
        CFIndex v = 0;
        for (int j = 0; j < g_offset_int_size; j++) v = v * 256 + g_bytes[at + j];
        g_offsets[i] = v;
    }
    if (format) *format = kCFPropertyListBinaryFormat_v1_0;
    CFObject *root = parse_object_at(g_offsets[0]);
    free(g_offsets);
    g_offsets = NULL;
    return (CFPropertyListRef)root;
}

/* ---- bplist serialization ---- */
typedef struct { CFObject *obj; unsigned char *enc; CFIndex len; CFIndex idx; } EncItem;
static EncItem *g_enc_table;
static CFIndex g_enc_count;

static unsigned char *enc_alloc(CFIndex len) {
    unsigned char *p = (unsigned char *)malloc(len ? len : 1);
    return p;
}

static CFIndex serialize_object(CFObject *obj, unsigned char **out);

static void write_be(unsigned char *p, unsigned long long v, int nbytes) {
    /* Big-endian: first byte is most significant. */
    for (int i = 0; i < nbytes; i++) p[i] = (unsigned char)((v >> (8 * (nbytes - 1 - i))) & 0xff);
}

static CFIndex serialize_object(CFObject *obj, unsigned char **out) {
    CFIndex idx = g_enc_count++;
    g_enc_table = (EncItem *)realloc(g_enc_table, sizeof(EncItem) * (size_t)g_enc_count);
    g_enc_table[idx].idx = idx;
    g_enc_table[idx].obj = obj;
    unsigned char *buf = NULL;
    CFIndex len = 0;
    if (obj->type == 5) {
        buf = enc_alloc(1);
        buf[0] = obj->u.bool_value ? 0x09 : 0x08;
        len = 1;
    } else if (obj->type == 6) {
        int exponent = 0;
        if (obj->u.int_value < 0 || obj->u.int_value > 0xffffffffLL) exponent = 3;
        else if (obj->u.int_value > 0xffff) exponent = 2;
        else if (obj->u.int_value > 0xff) exponent = 1;
        int n = 1 << exponent;
        buf = enc_alloc(1 + n);
        buf[0] = (unsigned char)(0x10 | exponent);
        unsigned long long v = (unsigned long long)obj->u.int_value;
        write_be(buf + 1, v, n);
        len = 1 + n;
    } else if (obj->type == 7) {
        unsigned long long bits;
        memcpy(&bits, &obj->u.real_value, sizeof(bits));
        buf = enc_alloc(9);
        buf[0] = 0x33;
        write_be(buf + 1, bits, 8);
        len = 9;
    } else if (obj->type == 1) {
        CFIndex slen = (CFIndex)strlen(obj->u.str);
        buf = enc_alloc(1 + 4 + slen);
        buf[0] = (unsigned char)(0x50 | (slen < 15 ? slen : 15));
        if (slen < 15) memcpy(buf + 1, obj->u.str, (size_t)slen);
        else { buf[1] = 0x11; write_be(buf + 2, (unsigned long long)slen, 2); memcpy(buf + 4, obj->u.str, (size_t)slen); }
        len = 1 + (slen < 15 ? slen : 4 + slen);
    } else if (obj->type == 4) {
        CFIndex dlen = obj->u.data.length;
        buf = enc_alloc(1 + dlen + 4);
        buf[0] = (unsigned char)(0x40 | (dlen < 15 ? dlen : 15));
        if (dlen < 15) memcpy(buf + 1, obj->u.data.bytes, (size_t)dlen);
        else { buf[1] = 0x11; write_be(buf + 2, (unsigned long long)dlen, 2); memcpy(buf + 4, obj->u.data.bytes, (size_t)dlen); }
        len = 1 + (dlen < 15 ? dlen : 4 + dlen);
    } else if (obj->type == 8) {
        int n = 1;
        while (obj->u.uid_value >= (1ULL << (8 * n)) && n < 8) n++;
        buf = enc_alloc(1 + n);
        buf[0] = (unsigned char)(0x80 | (n - 1));
        for (int i = n - 1; i >= 0; i--) buf[1 + i] = (unsigned char)((obj->u.uid_value >> (8 * i)) & 0xff);
        len = 1 + n;
    } else if (obj->type == 3) {
        CFIndex count = obj->u.array.count;
        CFIndex *refs = (CFIndex *)calloc(count ? count : 1, sizeof(CFIndex));
        for (CFIndex i = 0; i < count; i++) refs[i] = serialize_object((CFObject *)obj->u.array.items[i], NULL);
        buf = enc_alloc(1 + 4 + count * 4);
        buf[0] = (unsigned char)(0xa0 | (count < 15 ? count : 15));
        CFIndex pos = 1;
        if (count >= 15) { buf[pos++] = 0x11; write_be(buf + pos, (unsigned long long)count, 2); pos += 2; }
        for (CFIndex i = 0; i < count; i++) { write_be(buf + pos, (unsigned long long)refs[i], 4); pos += 4; }
        len = pos;
        free(refs);
    } else if (obj->type == 2) {
        CFIndex count = obj->u.dict.count;
        CFIndex *keyRefs = (CFIndex *)calloc(count ? count : 1, sizeof(CFIndex));
        CFIndex *valRefs = (CFIndex *)calloc(count ? count : 1, sizeof(CFIndex));
        for (CFIndex i = 0; i < count; i++) keyRefs[i] = serialize_object((CFObject *)obj->u.dict.keys[i], NULL);
        for (CFIndex i = 0; i < count; i++) valRefs[i] = serialize_object((CFObject *)obj->u.dict.values[i], NULL);
        buf = enc_alloc(1 + 4 + count * 8);
        buf[0] = (unsigned char)(0xd0 | (count < 15 ? count : 15));
        CFIndex pos = 1;
        if (count >= 15) { buf[pos++] = 0x11; write_be(buf + pos, (unsigned long long)count, 2); pos += 2; }
        for (CFIndex i = 0; i < count; i++) { write_be(buf + pos, (unsigned long long)keyRefs[i], 4); pos += 4; }
        for (CFIndex i = 0; i < count; i++) { write_be(buf + pos, (unsigned long long)valRefs[i], 4); pos += 4; }
        len = pos;
        free(keyRefs); free(valRefs);
    }
    g_enc_table[idx].enc = buf;
    g_enc_table[idx].len = len;
    if (out) *out = buf;
    return idx;
}

CFDataRef CFPropertyListCreateData(CFAllocatorRef alloc, CFPropertyListRef propertyList, CFPropertyListFormat format, CFOptionFlags options, CFErrorRef *error) {
    (void)alloc; (void)format; (void)options; (void)error;
    g_enc_count = 0;
    g_enc_table = NULL;
    serialize_object((CFObject *)propertyList, NULL);
    CFIndex root = 0;
    CFIndex pos = 8 + 32;
    CFIndex *offsets = (CFIndex *)calloc(g_enc_count ? g_enc_count : 1, sizeof(CFIndex));
    for (CFIndex i = 0; i < g_enc_count; i++) { offsets[i] = pos; pos += g_enc_table[i].len; }
    CFIndex offsetTableOffset = pos;
    CFIndex total = pos + g_enc_count * 4 + 32;
    unsigned char *out = (unsigned char *)calloc(1, (size_t)total);
    memcpy(out, "bplist00", 8);
    CFIndex p = 8 + 32;
    for (CFIndex i = 0; i < g_enc_count; i++) { memcpy(out + p, g_enc_table[i].enc, (size_t)g_enc_table[i].len); p += g_enc_table[i].len; }
    for (CFIndex i = 0; i < g_enc_count; i++) write_be(out + offsetTableOffset + i * 4, (unsigned long long)offsets[i], 4);
    CFIndex t = offsetTableOffset + g_enc_count * 4;
    out[t + 6] = 4; out[t + 7] = 4;
    write_be(out + t + 8, (unsigned long long)g_enc_count, 8);
    write_be(out + t + 16, (unsigned long long)root, 8);
    write_be(out + t + 24, (unsigned long long)offsetTableOffset, 8);
    free(offsets);
    for (CFIndex i = 0; i < g_enc_count; i++) free(g_enc_table[i].enc);
    free(g_enc_table);
    g_enc_table = NULL; g_enc_count = 0;
    return CFDataCreate(kCFAllocatorDefault, out, total);
}

CFMutableDictionaryRef CFDictionaryCreateMutable(CFAllocatorRef alloc, CFIndex capacity, const void *keyCallBacks, const void *valueCallBacks) {
    (void)alloc; (void)keyCallBacks; (void)valueCallBacks; (void)capacity;
    CFObject *o = new_object(2);
    o->u.dict.keys = (CFTypeRef *)calloc(1, sizeof(CFTypeRef));
    o->u.dict.values = (CFTypeRef *)calloc(1, sizeof(CFTypeRef));
    o->u.dict.count = 0;
    return (CFMutableDictionaryRef)o;
}
CFMutableDictionaryRef CFDictionaryCreateMutableCopy(CFAllocatorRef alloc, CFIndex capacity, CFDictionaryRef theDict) {
    (void)alloc; (void)capacity;
    CFObject *src = (CFObject *)theDict;
    CFObject *o = new_object(2);
    o->u.dict.keys = (CFTypeRef *)calloc(src->u.dict.count ? src->u.dict.count : 1, sizeof(CFTypeRef));
    o->u.dict.values = (CFTypeRef *)calloc(src->u.dict.count ? src->u.dict.count : 1, sizeof(CFTypeRef));
    o->u.dict.count = src->u.dict.count;
    for (CFIndex i = 0; i < src->u.dict.count; i++) {
        o->u.dict.keys[i] = src->u.dict.keys[i];
        o->u.dict.values[i] = src->u.dict.values[i];
    }
    return (CFMutableDictionaryRef)o;
}
CFTypeRef CFDictionaryGetValue(CFDictionaryRef theDict, CFTypeRef key) {
    CFObject *d = (CFObject *)theDict;
    for (CFIndex i = 0; i < d->u.dict.count; i++)
        if (CFEqual(d->u.dict.keys[i], key)) return d->u.dict.values[i];
    return NULL;
}
void CFDictionarySetValue(CFMutableDictionaryRef theDict, CFTypeRef key, CFTypeRef value) {
    CFObject *d = (CFObject *)theDict;
    for (CFIndex i = 0; i < d->u.dict.count; i++) {
        if (CFEqual(d->u.dict.keys[i], key)) { d->u.dict.values[i] = value; return; }
    }
    d->u.dict.keys = (CFTypeRef *)realloc(d->u.dict.keys, sizeof(CFTypeRef) * (size_t)(d->u.dict.count + 1));
    d->u.dict.values = (CFTypeRef *)realloc(d->u.dict.values, sizeof(CFTypeRef) * (size_t)(d->u.dict.count + 1));
    d->u.dict.keys[d->u.dict.count] = key;
    d->u.dict.values[d->u.dict.count] = value;
    d->u.dict.count++;
}

CFMutableArrayRef CFArrayCreateMutable(CFAllocatorRef alloc, CFIndex capacity, const void *callbacks) {
    (void)alloc; (void)capacity; (void)callbacks;
    CFObject *o = new_object(3);
    o->u.array.items = (CFTypeRef *)calloc(1, sizeof(CFTypeRef));
    o->u.array.count = 0;
    return (CFMutableArrayRef)o;
}
CFMutableArrayRef CFArrayCreateMutableCopy(CFAllocatorRef alloc, CFIndex capacity, CFArrayRef theArray) {
    (void)alloc; (void)capacity;
    CFObject *src = (CFObject *)theArray;
    CFObject *o = new_object(3);
    o->u.array.items = (CFTypeRef *)calloc(src->u.array.count ? src->u.array.count : 1, sizeof(CFTypeRef));
    o->u.array.count = src->u.array.count;
    for (CFIndex i = 0; i < src->u.array.count; i++) o->u.array.items[i] = src->u.array.items[i];
    return (CFMutableArrayRef)o;
}
CFIndex CFArrayGetCount(CFArrayRef theArray) { return ((CFObject *)theArray)->u.array.count; }
CFTypeRef CFArrayGetValueAtIndex(CFArrayRef theArray, CFIndex idx) { return ((CFObject *)theArray)->u.array.items[idx]; }
void CFArrayAppendValue(CFMutableArrayRef theArray, CFTypeRef value) {
    CFObject *a = (CFObject *)theArray;
    a->u.array.items = (CFTypeRef *)realloc(a->u.array.items, sizeof(CFTypeRef) * (size_t)(a->u.array.count + 1));
    a->u.array.items[a->u.array.count++] = value;
}

static CFTypeRef g_pref_store = NULL;
static int g_pref_loaded = 0;
CFArrayRef CFPreferencesCopyValue(CFStringRef key, CFStringRef applicationID, CFStringRef userName, CFStringRef hostName) {
    (void)key; (void)applicationID; (void)userName; (void)hostName;
    if (!g_pref_loaded) {
        g_pref_loaded = 1;
        const char *path = getenv("HPI_TEST_PREFERENCES");
        FILE *file = path ? fopen(path, "rb") : NULL;
        if (file) {
            unsigned char bytes[4096];
            size_t count = fread(bytes, 1, sizeof(bytes), file);
            fclose(file);
            if (count > 0) {
                CFDataRef data = CFDataCreate(kCFAllocatorDefault, bytes, (CFIndex)count);
                g_pref_store = CFPropertyListCreateWithData(kCFAllocatorDefault, data, 0, NULL, NULL);
            }
        }
    }
    return (CFArrayRef)g_pref_store;
}
void CFPreferencesSetValue(CFStringRef key, CFPropertyListRef value, CFStringRef applicationID, CFStringRef userName, CFStringRef hostName) {
    (void)key; (void)applicationID; (void)userName; (void)hostName;
    g_pref_loaded = 1;
    g_pref_store = (CFTypeRef)value;
}
Boolean CFPreferencesSynchronize(CFStringRef applicationID, CFStringRef userName, CFStringRef hostName) {
    (void)applicationID; (void)userName; (void)hostName;
    return 1;
}
