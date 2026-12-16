package me.pipi.deliveries.feature.express;

import android.content.Context;
import android.graphics.Rect;
import android.graphics.Region;
import android.util.AttributeSet;
import android.view.MotionEvent;
import android.view.TouchDelegate;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.LinearLayout;

import java.util.LinkedHashMap;
import java.util.Map;

import me.pipi.deliveries.R;

/** Keeps the two header actions reachable without forcing a minimum height on the text lines. */
public final class ExpressDetailContent extends LinearLayout {
    public ExpressDetailContent(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    @Override protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
        super.onLayout(changed, left, top, right, bottom);
        View waybill = findViewById(R.id.detail_waybill);
        View hotline = findViewById(R.id.detail_hotline_value);
        int size = Math.round(48 * getResources().getDisplayMetrics().density);
        Rect copy = bounds(waybill);
        if (findViewById(R.id.detail_hotline).getVisibility() != VISIBLE || hotline.getVisibility() != VISIBLE) {
            int extra = Math.max(0, size - copy.height());
            copy.top -= extra / 2;
            copy.bottom += extra - extra / 2;
            setTouchDelegate(new TouchDelegate(copy, waybill));
            return;
        }

        // Extend away from the shared edge so a tap on the number never copies the waybill.
        Rect dial = bounds(hotline);
        int edge = (copy.bottom + dial.top) / 2;
        copy.bottom = edge;
        copy.top = Math.min(copy.top, edge - size);
        dial.top = edge;
        dial.bottom = Math.max(dial.bottom, edge + size);
        setTouchDelegate(new TouchDelegate(copy, waybill) {
            private final TouchDelegate phone = new TouchDelegate(dial, hotline);
            private boolean dialing;

            @Override public boolean onTouchEvent(MotionEvent event) {
                if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                    dialing = dial.contains((int) event.getX(), (int) event.getY());
                }
                return dialing ? phone.onTouchEvent(event) : super.onTouchEvent(event);
            }

            @Override public AccessibilityNodeInfo.TouchDelegateInfo getTouchDelegateInfo() {
                Map<Region, View> targets = new LinkedHashMap<>();
                targets.put(new Region(copy), waybill);
                targets.put(new Region(dial), hotline);
                return new AccessibilityNodeInfo.TouchDelegateInfo(targets);
            }
        });
    }

    private Rect bounds(View child) {
        Rect rect = new Rect(0, 0, child.getWidth(), child.getHeight());
        offsetDescendantRectToMyCoords(child, rect);
        return rect;
    }
}
