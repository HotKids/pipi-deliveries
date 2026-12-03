package me.pipi.deliveries.util;

/** Shared ARGB compositing, WCAG contrast, and Samsung white-ink capsule clamping helpers. */
public final class ColorMath {
    private static final double LIGHT_BACKGROUND_LUMINANCE_THRESHOLD = 0.52;
    /**
     * Samsung One UI 9.0 switches status-bar capsule text/icons to black strictly above
     * {@code luminance = 0.5000} (Fold8 & S26U measured 2026-11-28: #BBBBBB 0.4969 white,
     * #BCBCBC 0.5029 black). All white-ink capsules clamp above 0.4857 (cw >= 1.96).
     */
    public static final double MAX_CAPSULE_LUMINANCE = 0.4857;
    /** Neutral translucent capsule fill shared with {@code ExpressPickupCardTokens.BUTTON_COLOR}. */
    public static final int NEUTRAL_CARD_CAPSULE_BACKGROUND = 0x29ffffff;

    private ColorMath() {}

    public static int composite(int foreground, int background) {
        int alpha = alpha(foreground);
        if (alpha <= 0) return background;
        if (alpha >= 255) return foreground;
        int inverse = 255 - alpha;
        int red = (red(foreground) * alpha + red(background) * inverse + 127) / 255;
        int green = (green(foreground) * alpha
                + green(background) * inverse + 127) / 255;
        int blue = (blue(foreground) * alpha + blue(background) * inverse + 127) / 255;
        return argb(255, red, green, blue);
    }

    public static double contrastRatio(int foreground, int background) {
        int rendered = composite(foreground, background);
        double renderedLuminance = relativeLuminance(rendered);
        double backgroundLuminance = relativeLuminance(opaque(background));
        double lighter = Math.max(renderedLuminance, backgroundLuminance);
        double darker = Math.min(renderedLuminance, backgroundLuminance);
        return (lighter + 0.05) / (darker + 0.05);
    }

    /** Preserve the semantic hue while meeting normal-text contrast on its painted surface. */
    public static int textOn(int accent, int... backgrounds) {
        int target = minimumContrast(0xff000000, backgrounds) >= minimumContrast(0xffffffff, backgrounds)
                ? 0xff000000 : 0xffffffff;
        for (int step = 0; step <= 100; step++) {
            int candidate = blendOpaque(accent, target, step / 100f);
            if (minimumContrast(candidate, backgrounds) >= 4.5) return candidate;
        }
        return target;
    }

    private static double minimumContrast(int foreground, int[] backgrounds) {
        double minimum = Double.POSITIVE_INFINITY;
        for (int background : backgrounds) {
            minimum = Math.min(minimum, contrastRatio(foreground, background));
        }
        return minimum;
    }

    public static double relativeLuminance(int color) {
        return 0.2126 * linear(red(color) / 255.0)
                + 0.7152 * linear(green(color) / 255.0)
                + 0.0722 * linear(blue(color) / 255.0);
    }

    public static boolean isLightBackground(int color) {
        return relativeLuminance(color) > LIGHT_BACKGROUND_LUMINANCE_THRESHOLD;
    }

    public static int brandedCardSecondaryColor(int surface) {
        return 0xd9000000 | (isLightBackground(surface) ? 0 : 0x00ffffff);
    }

    /**
     * Legacy OPPO p6.e.k() HSV-value > 95% black-ink helper. Both express pickup cards
     * (2026-10-08) and meal pickup cards (2026-11-28, {@link #clampCapsuleBackground}) now use
     * fixed white ink {@code 0xFFFFFFFF} instead.
     */
    public static int capsuleForeground(int background) {
        int max = Math.max(red(background), Math.max(green(background), blue(background)));
        return Math.round(max / 255f * 100f) > 95 ? 0xff000000 : 0xffffffff;
    }

    /**
     * Clamps a capsule/button background to {@link #MAX_CAPSULE_LUMINANCE} ({@code 0.4857}) via
     * OKLCH lightness reduction preserving chroma and hue.
     */
    public static int clampCapsuleBackground(int color) {
        return clampBackgroundForWhiteText(color);
    }

    public static int clampBackgroundForWhiteText(int backgroundColor) {
        int opaque = 0xff000000 | backgroundColor;
        if (relativeLuminance(opaque) <= MAX_CAPSULE_LUMINANCE) return opaque;
        double[] lab = toOklab(opaque);
        double lo = 0.0;
        double hi = lab[0];
        for (int step = 0; step < 32; step++) {
            double mid = (lo + hi) * 0.5;
            if (relativeLuminance(oklabToOpaqueArgb(mid, lab[1], lab[2])) <= MAX_CAPSULE_LUMINANCE) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        return oklabToOpaqueArgb(lo, lab[1], lab[2]);
    }

    public static double oklabChroma(int color) {
        double[] lab = toOklab(0xff000000 | color);
        return Math.hypot(lab[1], lab[2]);
    }

    public static double oklabDistance(int first, int second) {
        double[] firstLab = toOklab(0xff000000 | first);
        double[] secondLab = toOklab(0xff000000 | second);
        double dL = firstLab[0] - secondLab[0];
        double dA = firstLab[1] - secondLab[1];
        double dB = firstLab[2] - secondLab[2];
        return Math.sqrt(dL * dL + dA * dA + dB * dB);
    }

    /**
     * Owner 2026-12-03 (I19-2 / 3.14 / Popup 4 A2): shared across meal and express pickup cards.
     * When a clamped button fill has insufficient contrast and low chroma or perceptual distance
     * ({@code < 0.12}) against the rendered dark card surface, fall back to
     * {@link #NEUTRAL_CARD_CAPSULE_BACKGROUND} ({@code 0x29FFFFFF}) while keeping white ink.
     */
    public static boolean isCapsuleTooCloseToSurface(int clampedCapsuleArgb, int opaqueSurfaceArgb) {
        int capsule = opaque(clampedCapsuleArgb);
        int surface = opaque(opaqueSurfaceArgb);
        return (contrastRatio(capsule, surface) < 1.55 && oklabChroma(capsule) < 0.12)
                || oklabDistance(capsule, surface) < 0.12;
    }

    public static int resolveCardCapsuleBackground(int rawButtonColor, int opaqueSurfaceArgb) {
        int clamped = clampCapsuleBackground(rawButtonColor);
        return isCapsuleTooCloseToSurface(clamped, opaqueSurfaceArgb)
                ? NEUTRAL_CARD_CAPSULE_BACKGROUND
                : clamped;
    }

    private static double[] toOklab(int opaqueColor) {
        double lr = linear(red(opaqueColor) / 255.0);
        double lg = linear(green(opaqueColor) / 255.0);
        double lb = linear(blue(opaqueColor) / 255.0);
        double l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
        double m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
        double s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
        return new double[]{
                0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
                1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
                0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
        };
    }

    private static int oklabToOpaqueArgb(double okL, double okA, double okB) {
        double lRoot = Math.max(0.0, okL + 0.3963377774 * okA + 0.2158037573 * okB);
        double mRoot = Math.max(0.0, okL - 0.1055613458 * okA - 0.0638541728 * okB);
        double sRoot = Math.max(0.0, okL - 0.0894841775 * okA - 1.2914855480 * okB);
        double l = lRoot * lRoot * lRoot;
        double m = mRoot * mRoot * mRoot;
        double s = sRoot * sRoot * sRoot;
        double lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
        double lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
        double lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
        return 0xff000000
                | (linearToSrgbByte(lr) << 16)
                | (linearToSrgbByte(lg) << 8)
                | linearToSrgbByte(lb);
    }

    private static int linearToSrgbByte(double linearChannel) {
        double clamped = Math.max(0.0, Math.min(1.0, linearChannel));
        double srgb = clamped <= 0.0031308
                ? 12.92 * clamped
                : 1.055 * Math.pow(clamped, 1.0 / 2.4) - 0.055;
        return (int) Math.min(255L, Math.max(0L, Math.round(srgb * 255.0)));
    }

    public static int opaque(int color) {
        return argb(255, red(color), green(color), blue(color));
    }

    public static int blendOpaque(int source, int target, float amount) {
        float clamped = Math.max(0f, Math.min(1f, amount));
        float inverse = 1f - clamped;
        return argb(
                255,
                Math.round(red(source) * inverse + red(target) * clamped),
                Math.round(green(source) * inverse + green(target) * clamped),
                Math.round(blue(source) * inverse + blue(target) * clamped));
    }

    public static int argb(int alpha, int red, int green, int blue) {
        return (alpha << 24) | (red << 16) | (green << 8) | blue;
    }

    private static double linear(double channel) {
        return channel <= 0.04045
                ? channel / 12.92
                : Math.pow((channel + 0.055) / 1.055, 2.4);
    }

    private static int alpha(int color) {
        return color >>> 24;
    }

    private static int red(int color) {
        return (color >>> 16) & 0xff;
    }

    private static int green(int color) {
        return (color >>> 8) & 0xff;
    }

    private static int blue(int color) {
        return color & 0xff;
    }
}
