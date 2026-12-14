package me.pipi.deliveries.widget;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Rect;
import android.graphics.drawable.Drawable;
import android.view.View;
import android.widget.TextView;

/** Check painted pixels, independently of font metrics, gravity and layout padding. */
public final class CapsuleInkAssertions {
    private CapsuleInkAssertions() {}

    public static void aligned(TextView reference, TextView capsule) {
        Rect word = ink(reference);
        Rect label = ink(capsule);
        int top = y(reference) + word.top;
        int origin = y(capsule);
        assertEquals("visible height", word.height(), capsule.getHeight(), 1);
        assertEquals("visible top", top, origin, 1);
        assertEquals("visible bottom", top + word.height(), origin + capsule.getHeight(), 1);
        assertEquals("ink horizontal centre", capsule.getWidth() / 2f, label.exactCenterX(), 1f);
        assertEquals("ink vertical centre", capsule.getHeight() / 2f, label.exactCenterY(), 1f);
        assertEquals("no clipped characters", 0, capsule.getLayout().getEllipsisCount(0));
    }

    public static void scaledDetail(TextView reference, TextView capsule) {
        Rect word = ink(reference);
        Rect label = ink(capsule);
        float scale = capsule.getScaleY();
        assertEquals("uniform scale", scale, capsule.getScaleX(), 0.001f);
        assertEquals("visible top", y(reference) + word.top, y(capsule), 1);
        assertEquals("visible height", word.height(), capsule.getHeight() * scale, 1f);
        assertEquals("centred glyph x", capsule.getWidth() / 2f, label.exactCenterX(), 1f);
        assertEquals("centred glyph y", capsule.getHeight() / 2f, label.exactCenterY(), 1f);
        assertEquals("no clipped characters", 0, capsule.getLayout().getEllipsisCount(0));
    }

    private static int y(View view) {
        float offset = view.getY();
        while (view.getParent() instanceof View parent) {
            offset += parent.getY();
            view = parent;
        }
        return Math.round(offset);
    }

    private static Rect ink(TextView view) {
        int w = view.getWidth(), h = view.getHeight();
        Bitmap bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Drawable background = view.getBackground();
        android.content.res.ColorStateList oldColors = view.getTextColors();
        try {
            view.setBackground(null);
            view.setTextColor(android.graphics.Color.BLACK);
            view.draw(new Canvas(bitmap));
            Rect bounds = new Rect();
            for (int y = 0; y < h; y++) {
                for (int x = 0; x < w; x++) {
                    if ((bitmap.getPixel(x, y) >>> 24) >= 16) bounds.union(x, y, x + 1, y + 1);
                }
            }
            assertTrue("missing ink", !bounds.isEmpty());
            return bounds;
        } finally {
            view.setTextColor(oldColors);
            view.setBackground(background);
            bitmap.recycle();
        }
    }
}
