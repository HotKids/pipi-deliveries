package me.pipi.deliveries.feature.express;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.util.LruCache;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.RemoteViews;
import android.widget.TextView;

/** Size each capsule to the visible ink of the adjacent reference text. */
public final class ExpressCapsule {
    public static final int RADIUS_DP = 6;

    private ExpressCapsule() {}

    private record Key(String text, float size, Typeface face, boolean padded, int configuration) {}
    private record Line(Rect ink, int width, int height) {}
    private static final LruCache<Key, Line> LINES = new LruCache<>(128);

    // The CJK fallback can change both the baseline and the line height after font selection.
    private static Line measure(Context context, String text, float sizePx, Typeface face, boolean padded) {
        Key key = new Key(text, sizePx, face, padded, context.getResources().getConfiguration().hashCode());
        Line cached = LINES.get(key);
        if (cached != null) return cached;
        Line line = firstLine(context, text, sizePx, face, padded,
                context.getResources().getDisplayMetrics().widthPixels);
        LINES.put(key, line);
        return line;
    }

    private static Line firstLine(Context context, String text, float sizePx, Typeface face,
            boolean padded, int maxWidth) {
        TextView probe = new TextView(context);
        probe.setTextSize(TypedValue.COMPLEX_UNIT_PX, sizePx);
        probe.setTypeface(face);
        probe.setIncludeFontPadding(padded);
        probe.setMaxLines(1);
        probe.setText(text);
        probe.measure(View.MeasureSpec.makeMeasureSpec(maxWidth, View.MeasureSpec.AT_MOST),
                View.MeasureSpec.UNSPECIFIED);
        probe.layout(0, 0, probe.getMeasuredWidth(), probe.getMeasuredHeight());
        return new Line(inkBounds(probe), probe.getWidth(), probe.getHeight());
    }

    // The detail uses regular text with font padding. Its width and contents change per shipment.
    public static Rect detailInk(Context context, String text, float sizePx, int availablePx) {
        return firstLine(context, text, sizePx, Typeface.DEFAULT, true, Math.max(1, availablePx)).ink;
    }

    /** Measure a laid-out probe without counting a tinted background as ink. */
    public static Rect inkBounds(TextView text) {
        int w = text.getWidth(), h = text.getHeight();
        if (w <= 0 || h <= 0) return new Rect(0, 0, w, h);
        Bitmap bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Drawable background = text.getBackground();
        ColorStateList colors = text.getTextColors();
        try {
            text.setBackground(null);
            text.setTextColor(Color.BLACK);
            text.draw(new Canvas(bitmap));
            int[] pixels = new int[w * h];
            bitmap.getPixels(pixels, 0, w, 0, 0, w, h);
            Rect bounds = new Rect();
            for (int y = 0; y < h; y++) {
                for (int x = 0; x < w; x++) {
                    if (Color.alpha(pixels[y * w + x]) >= 16) bounds.union(x, y, x + 1, y + 1);
                }
            }
            return bounds.isEmpty() ? new Rect(0, 0, w, h) : bounds;
        } finally {
            text.setTextColor(colors);
            text.setBackground(background);
            bitmap.recycle();
        }
    }

    private static Line headline(Context context, String text, float sp) {
        return measure(context, text, TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp,
                context.getResources().getDisplayMetrics()), Typeface.DEFAULT_BOLD, false);
    }

    public static int statusHeight(Context context, String text, float sp) {
        return headline(context, text, sp).ink.height();
    }

    // Preserve the horizontal reserve. Opposite adjustments move the ink without moving the box.
    private static Rect padding(Line label, int height, int sides) {
        int top = Math.round(height / 2f - label.ink.exactCenterY());
        int dx = Math.round(label.width / 2f - label.ink.exactCenterX());
        return new Rect(sides + dx, top, sides - dx, height - top - label.height);
    }

    private static Line measured(TextView text) {
        return measure(text.getContext(), text.getText().toString(), text.getTextSize(),
                text.getTypeface(), text.getIncludeFontPadding());
    }

    public static void align(TextView reference, TextView label, int sides) {
        Line word = measured(reference);
        Rect pad = padding(measured(label), word.ink.height(), sides);
        label.setGravity(Gravity.CENTER);
        label.setPadding(pad.left, pad.top, pad.right, pad.bottom);
        label.setTranslationY(word.ink.exactCenterY() - word.height / 2f);
    }

    public static int widgetHeight(Context context, RemoteViews views, int referenceId, String reference,
            float referenceSp) {
        Line word = headline(context, reference, referenceSp);
        int height = word.ink.height();
        // Equal and opposite insets work on API 29 hosts without changing the reference line height.
        int dy = (word.height - height) / 2 - word.ink.top;
        views.setViewPadding(referenceId, 0, dy, 0, -dy);
        return height;
    }

    public static void bind(Context context, RemoteViews views, int id, String label, int height,
            int unit, float size, int sidePx) {
        var metrics = context.getResources().getDisplayMetrics();
        float px = TypedValue.applyDimension(unit, size, metrics);
        Line line = measure(context, label, px, Typeface.create("sans-serif-medium", Typeface.NORMAL), false);
        Rect pad = padding(line, height, sidePx);
        // setHeight would replace TextView's single-line limit with a pixel limit, disabling ellipsis.
        views.setInt(id, "setMinHeight", height);
        views.setViewPadding(id, pad.left, pad.top, pad.right, pad.bottom);
    }
}
