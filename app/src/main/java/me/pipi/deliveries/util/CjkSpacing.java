package me.pipi.deliveries.util;

/**
 * Display-only CJK / ASCII alphanumeric spacing helper (owner 2026-11-30 §6.11:
 * 「中英文之前应该要加空格 ios 的是对的」「全都加」「完全没有例外」).
 *
 * <p>Inserts a single ASCII space between any CJK ideograph and any ASCII letter or digit
 * ({@code [A-Za-z0-9]}), without modifying full-width punctuation boundaries or pure ASCII runs.
 * Storage, deduplication, notification gates, carrier recognition, search, and clipboard copy
 * always retain raw unspaced values.</p>
 */
public final class CjkSpacing {
    private CjkSpacing() {}

    public static String format(String text) {
        if (text == null || text.length() < 2) return text == null ? "" : text;
        int len = text.length();
        StringBuilder out = null;
        int prevKind = 0; // 0 = other, 1 = CJK ideograph, 2 = ASCII alphanumeric
        int index = 0;
        while (index < len) {
            int cp = text.codePointAt(index);
            int charCount = Character.charCount(cp);
            int kind = classify(cp);
            if ((prevKind == 1 && kind == 2) || (prevKind == 2 && kind == 1)) {
                if (out == null) {
                    out = new StringBuilder(len + 8);
                    out.append(text, 0, index);
                }
                out.append(' ');
            }
            if (out != null) {
                out.appendCodePoint(cp);
            }
            prevKind = kind;
            index += charCount;
        }
        return out == null ? text : out.toString();
    }

    public static CharSequence format(CharSequence text) {
        if (text == null) return "";
        if (text instanceof String str) return format(str);
        return format(text.toString());
    }

    public static boolean isCjkIdeograph(int cp) {
        return (cp >= 0x4E00 && cp <= 0x9FFF)
                || (cp >= 0x3400 && cp <= 0x4DBF)
                || (cp >= 0xF900 && cp <= 0xFAFF)
                || (cp >= 0x20000 && cp <= 0x323AF);
    }

    public static boolean isAsciiAlnum(int cp) {
        return (cp >= '0' && cp <= '9')
                || (cp >= 'A' && cp <= 'Z')
                || (cp >= 'a' && cp <= 'z');
    }

    private static int classify(int cp) {
        if (isAsciiAlnum(cp)) return 2;
        if (isCjkIdeograph(cp)) return 1;
        return 0;
    }
}
