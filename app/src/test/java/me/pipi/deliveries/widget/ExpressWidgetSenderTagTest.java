package me.pipi.deliveries.widget;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import android.app.Application;
import android.appwidget.AppWidgetManager;
import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.text.TextPaint;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.RemoteViews;
import android.widget.TextView;

import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import me.pipi.deliveries.R;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.StatusSemantic;

import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.GraphicsMode;
import org.robolectric.util.ReflectionHelpers;

/**
 * Owner 2026-11-21 ("Lite 也加寄标签"): the Lite widgets carry Pipi's small 寄 tag, shown only for an
 * outgoing parcel. Owner 2026-12-08 (「差不多样式就是 4*2 小组件前后对调 保持跟状态词一模一样的框跟圆角
 * 然后寄的圆角始终保留 即使状态词没外框」「颜色也跟随」「那就按照 11-27 定的」): it follows the status
 * capsule on every 4×2 row and the status word on the 2×2 card. Wide rows share the status
 * capsule's height and type. Both sizes keep the status colours and 6dp corners.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35, manifest = Config.NONE, application = Application.class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
public final class ExpressWidgetSenderTagTest {
    private static final int[] WIDE_COMPANY_IDS = {
            R.id.widget_express_company1, R.id.widget_express_company2, R.id.widget_express_company3};
    private static final int[] WIDE_SENDER_IDS = {
            R.id.widget_express_sender1, R.id.widget_express_sender2, R.id.widget_express_sender3};
    private static final int[] WIDE_STATUS_IDS = {
            R.id.widget_express_status1, R.id.widget_express_status2, R.id.widget_express_status3};

    private static final StatusSemantic[] SEMANTICS = {StatusSemantic.TRANSIT,
            StatusSemantic.DELIVERY, StatusSemantic.WAITING_PICKUP, StatusSemantic.COMPLETED};
    private static final String[] LABELS = {"运输中", "派送中", "待取件", "已签收"};

    @Test public void theCompactLayoutCarriesOneHiddenTagRightAfterTheStatusWord() {
        assertCompactTag(RuntimeEnvironment.getApplication());
    }

    @Test public void everyWideRowCarriesOneHiddenTagRightAfterTheStatusCapsule() {
        assertWideTags(RuntimeEnvironment.getApplication());
    }

    @Test @Config(qualifiers = "night")
    public void bothLayoutsKeepTheirTagsAtNight() {
        Context context = RuntimeEnvironment.getApplication();
        assertCompactTag(context);
        assertWideTags(context);
    }

    @Test public void tagsTakeTheStatusCapsuleColoursByDay() throws Exception {
        assertTagsFollowTheStatus(RuntimeEnvironment.getApplication());
    }

    @Test @Config(qualifiers = "night")
    public void tagsTakeTheStatusCapsuleColoursAtNight() throws Exception {
        assertTagsFollowTheStatus(RuntimeEnvironment.getApplication());
    }

    /**
     * Each bound 寄 tag shows exactly the status capsule's fill and text colour for its status: the
     * 4×2 row's capsule beside it, and on the frameless 2×2 status word the capsule that status would
     * have on a 4×2 row.
     */
    private static void assertTagsFollowTheStatus(Context context) throws Exception {
        boolean night = (context.getResources().getConfiguration().uiMode
                & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        for (int index = 0; index < SEMANTICS.length; index++) {
            String label = LABELS[index] + (night ? " night" : " day");
            ExpressItem item = parcel(1, true, SEMANTICS[index], LABELS[index]);
            List<ExpressItem> rows = List.of(item, parcel(2, false, SEMANTICS[index], LABELS[index]));
            View wide = render(context, "updateWide", R.layout.express_widget_4x2, rows, 360, 220)
                    .apply(context, new FrameLayout(context));
            TextView tag = wide.findViewById(WIDE_SENDER_IDS[0]);
            TextView status = wide.findViewById(WIDE_STATUS_IDS[0]);
            assertEquals(label, View.VISIBLE, tag.getVisibility());
            wide.measure(View.MeasureSpec.makeMeasureSpec(dp(context, 360), View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(dp(context, 220), View.MeasureSpec.EXACTLY));
            wide.layout(0, 0, wide.getMeasuredWidth(), wide.getMeasuredHeight());
            TextView identity = wide.findViewById(WIDE_COMPANY_IDS[0]);
            CapsuleInkAssertions.aligned(identity, status);
            CapsuleInkAssertions.aligned(identity, tag);
            int statusFill = fill(status);
            assertEquals(label + " 4×2 fill", statusFill, fill(tag));
            assertEquals(label + " 4×2 fill is the status tint",
                    me.pipi.deliveries.feature.express.ExpressStatusColors.widgetBadgeFill(context, item),
                    statusFill);
            assertEquals(label + " 4×2 text", status.getCurrentTextColor(), tag.getCurrentTextColor());
            assertEquals(label + " the capsule's corners", corner(status), corner(tag), 0.01f);
            assertEquals(label, dp(context, 6f), corner(tag), 0.01f);

            View compact = render(context, "updateCompact", R.layout.express_widget_2x2,
                    List.of(item), 180, 189).apply(context, new FrameLayout(context));
            TextView compactTag = compact.findViewById(R.id.widget_compact_sender);
            assertEquals(label, View.VISIBLE, compactTag.getVisibility());
            assertEquals(label + " 2×2 fill", statusFill, fill(compactTag));
            assertEquals(label + " 2×2 text", status.getCurrentTextColor(),
                    compactTag.getCurrentTextColor());
            assertEquals(label, dp(context, 6f), corner(compactTag), 0.01f);
        }
    }

    @Test public void wideRowsShowTheTagOnlyForAnOutgoingParcelAndAReapplyClearsIt()
            throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        List<ExpressItem> mixed = List.of(parcel(1, true), parcel(2, false), parcel(3, true));
        View root = render(context, "updateWide", R.layout.express_widget_4x2, mixed, 360, 220)
                .apply(context, new FrameLayout(context));
        int[] expected = {View.VISIBLE, View.GONE, View.VISIBLE};
        for (int index = 0; index < 3; index++) {
            assertEquals("row " + index, expected[index],
                    root.findViewById(WIDE_SENDER_IDS[index]).getVisibility());
            // The identity text stays the plain "承运商 尾号" with the tag beside it.
            String identity = ((TextView) root.findViewById(WIDE_COMPANY_IDS[index]))
                    .getText().toString();
            assertEquals(ExpressWidgetPresentation.rowIdentity(mixed.get(index)), identity);
            assertFalse(identity.contains("寄"));
        }
        // A receiving parcel in the first row and two hidden rows clear every stale tag.
        render(context, "updateWide", R.layout.express_widget_4x2,
                List.of(parcel(4, false)), 360, 220).reapply(context, root);
        for (int id : WIDE_SENDER_IDS) {
            assertEquals(View.GONE, root.findViewById(id).getVisibility());
        }
        render(context, "updateWide", R.layout.express_widget_4x2,
                mixed, 360, 220).reapply(context, root);
        render(context, "updateWide", R.layout.express_widget_4x2,
                List.of(), 360, 220).reapply(context, root);
        for (int id : WIDE_SENDER_IDS) {
            assertEquals("The empty card hides every tag", View.GONE,
                    root.findViewById(id).getVisibility());
        }
    }

    /**
     * Fourth review R4-NEW-08 ③ (owner 2026-11-23「报告里的都直接做」): as on Pipi, an extreme carrier name on a wide
     * row ellipsizes before the status capsule and the 寄 tag after it, also at a large font scale.
     */
    @Test public void aLongCarrierNameYieldsToTheTagAndTheStatusOnWideRows() throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        for (float scale : new float[] {1.0f, 1.3f}) {
            RuntimeEnvironment.setFontScale(scale);
            try {
                List<ExpressItem> items = List.of(longCarrier(1, true), longCarrier(2, false), parcel(3, true));
                View root = render(context, "updateWide", R.layout.express_widget_4x2, items, 360, 220)
                        .apply(context, new FrameLayout(context));
                root.measure(View.MeasureSpec.makeMeasureSpec(dp(context, 360f), View.MeasureSpec.EXACTLY),
                        View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
                root.layout(0, 0, root.getMeasuredWidth(), root.getMeasuredHeight());
                int unspecified = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED);
                for (int index = 0; index < 3; index++) {
                    String label = "scale " + scale + " row " + index;
                    TextView identity = root.findViewById(WIDE_COMPANY_IDS[index]);
                    TextView status = root.findViewById(WIDE_STATUS_IDS[index]);
                    View line = (View) identity.getParent();
                    TextView tag = root.findViewById(WIDE_SENDER_IDS[index]);
                    if (tag.getVisibility() == View.VISIBLE) {
                        assertEquals(label + " top", status.getTop(), tag.getTop());
                        assertEquals(label + " bottom", status.getBottom(), tag.getBottom());
                        assertEquals(label + " type", status.getTextSize(), tag.getTextSize(), 0.01f);
                    }
                    for (TextView kept : new TextView[] {tag, status}) {
                        if (kept.getVisibility() == View.GONE) continue;
                        int laidOut = kept.getWidth();
                        kept.measure(unspecified, unspecified);
                        assertEquals(label + " keeps its natural width", kept.getMeasuredWidth(), laidOut);
                        assertTrue(label + " stays inside the row", kept.getRight() <= line.getWidth());
                    }
                    if (index < 2) {
                        assertTrue(label + " the carrier name ellipsizes", identity.getWidth()
                                < identity.getPaint().measureText(identity.getText().toString()));
                    }
                }
            } finally {
                RuntimeEnvironment.setFontScale(1.0f);
            }
        }
    }

    @Test public void theCompactCardShowsTheTagForAnOutgoingParcelAtEveryScale() throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        float scaled = context.getResources().getDisplayMetrics().scaledDensity;
        // Scale 0.9 (clamped), 1.0 and 1.1 (clamped).
        for (int[] size : new int[][]{{130, 160}, {157, 189}, {201, 240}}) {
            String label = size[0] + "x" + size[1];
            ExpressItem sender = parcel(1, true);
            View root = render(context, "updateCompact", R.layout.express_widget_2x2,
                    List.of(sender), size[0], size[1]).apply(context, new FrameLayout(context));
            TextView tag = root.findViewById(R.id.widget_compact_sender);
            TextView status = root.findViewById(R.id.widget_priority_status);
            TextView company = root.findViewById(R.id.widget_compact_company);
            assertEquals(label, View.VISIBLE, tag.getVisibility());
            assertEquals(label, 12f, company.getTextSize() / scaled, 0.01f);
            root.measure(View.MeasureSpec.makeMeasureSpec(dp(context, size[0]), View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(dp(context, size[1]), View.MeasureSpec.EXACTLY));
            root.layout(0, 0, root.getMeasuredWidth(), root.getMeasuredHeight());
            CapsuleInkAssertions.aligned(status, tag);
            assertEquals(label, 11f, tag.getTextSize() / scaled, 0.01f);
            ExpressWidgetLayout.Compact layout = ExpressWidgetLayout.compact(size[0], size[1]);
            assertEquals(label + " the status word steps down only for the tag",
                    ExpressWidgetProvider.compactStatusTextSp(context,
                            ExpressWidgetPresentation.statusText(sender), true, size[0], layout),
                    status.getTextSize() / scaled, 0.01f);
            // The carrier line stays plain.
            assertFalse(company.getText().toString().contains("寄"));

            // A receiving parcel reapplied onto the same views hides the tag and restores 20sp.
            render(context, "updateCompact", R.layout.express_widget_2x2,
                    List.of(parcel(2, false)), size[0], size[1]).reapply(context, root);
            assertEquals(label, View.GONE, tag.getVisibility());
            assertEquals(label, 20f, status.getTextSize() / scaled, 0.01f);

            render(context, "updateCompact", R.layout.express_widget_2x2,
                    List.of(sender), size[0], size[1]).reapply(context, root);
            assertEquals(label, View.VISIBLE, tag.getVisibility());
            render(context, "updateCompact", R.layout.express_widget_2x2,
                    List.of(), size[0], size[1]).reapply(context, root);
            assertEquals(label + " empty card", View.GONE, tag.getVisibility());
        }
    }

    @Test public void theCompactHeadlineFitsTheWholeTagAndOtherHeadlinesKeepTheirSize() {
        Context context = RuntimeEnvironment.getApplication();
        ExpressWidgetLayout.Compact standard = ExpressWidgetLayout.compact(180f, 189f);
        // A receiving parcel keeps the fixed size exactly.
        assertEquals(20f, ExpressWidgetProvider.compactStatusTextSp(
                context, "派送中", false, 160f, ExpressWidgetLayout.compact(160f, 189f)), 0f);
        // At a standard width the status word keeps 20sp beside the tag.
        assertEquals(20f, ExpressWidgetProvider.compactStatusTextSp(
                context, "派送中", true, 180f, standard), 0f);
        DisplayMetrics metrics = context.getResources().getDisplayMetrics();
        for (float width : new float[]{130f, 140f, 157f, 160f, 180f, 201f}) {
            ExpressWidgetLayout.Compact layout = ExpressWidgetLayout.compact(width, 189f);
            for (StatusSemantic semantic : new StatusSemantic[]{StatusSemantic.TRANSIT,
                    StatusSemantic.DELIVERY, StatusSemantic.WAITING_PICKUP,
                    StatusSemantic.COMPLETED}) {
                String status = ExpressWidgetPresentation.statusText(parcel(1, true, semantic));
                float sp = ExpressWidgetProvider.compactStatusTextSp(
                        context, status, true, width, layout);
                assertTrue(status + " at " + width + "dp", sp <= 20f && sp >= 14f);
                if (sp <= 14f) continue;
                TextPaint paint = new TextPaint(TextPaint.ANTI_ALIAS_FLAG);
                paint.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
                paint.setTextSize(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP,
                        ExpressWidgetProvider.compactSenderTextSp(layout), metrics));
                float tag = paint.measureText("寄") + 2f * context.getResources().getDimension(
                        R.dimen.express_widget_sender_tag_padding_horizontal)
                        + context.getResources().getDimension(R.dimen.express_widget_sender_tag_gap);
                paint.setTypeface(Typeface.create("sans-serif", Typeface.BOLD));
                paint.setTextSize(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp, metrics));
                float available = (width - 2f * layout.paddingDp - layout.courierLogoSizeDp - 9f)
                        * metrics.density;
                assertTrue(status + " + 寄 tag fits at " + sp + "sp, " + width + "dp",
                        paint.measureText(status) + tag <= available);
            }
        }
    }

    private static void assertCompactTag(Context context) {
        View root = LayoutInflater.from(context).inflate(R.layout.express_widget_2x2, null);
        TextView tag = root.findViewById(R.id.widget_compact_sender);
        TextView status = root.findViewById(R.id.widget_priority_status);
        assertEquals("寄", tag.getText().toString());
        assertEquals("寄件", tag.getContentDescription().toString());
        assertEquals(View.GONE, tag.getVisibility());
        assertEquals(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 11f,
                context.getResources().getDisplayMetrics()), tag.getTextSize(), 0.01f);
        assertEquals(1, tag.getMaxLines());
        // Right after the status word on the same line, before the carrier line.
        assertSame(status.getParent(), tag.getParent());
        ViewGroup line = (ViewGroup) status.getParent();
        assertEquals(line.indexOfChild(status) + 1, line.indexOfChild(tag));
        assertSame(root.findViewById(R.id.widget_compact_identity), line.getParent());
        assertEquals(dp(context, 6f), corner(tag), 0.01f);
        int horizontal = context.getResources().getDimensionPixelSize(
                R.dimen.express_widget_sender_tag_padding_horizontal);
        assertEquals(horizontal, tag.getPaddingStart());
        assertEquals(horizontal, tag.getPaddingEnd());
        assertEquals(android.view.Gravity.CENTER, tag.getGravity());
        assertEquals(context.getResources().getDimensionPixelSize(
                        R.dimen.express_widget_sender_tag_gap),
                ((ViewGroup.MarginLayoutParams) tag.getLayoutParams()).getMarginStart());
        // The status word shrinks first; the tag never does.
        assertEquals(1f, ((LinearLayout.LayoutParams) status.getLayoutParams()).weight, 0f);
        assertEquals(0f, ((LinearLayout.LayoutParams) tag.getLayoutParams()).weight, 0f);
    }

    private static void assertWideTags(Context context) {
        View root = LayoutInflater.from(context).inflate(
                R.layout.express_widget_4x2, new FrameLayout(context), false);
        for (int index = 0; index < 3; index++) {
            String label = "row " + index;
            TextView identity = root.findViewById(WIDE_COMPANY_IDS[index]);
            TextView tag = root.findViewById(WIDE_SENDER_IDS[index]);
            TextView status = root.findViewById(WIDE_STATUS_IDS[index]);
            ViewGroup line = (ViewGroup) identity.getParent();
            assertSame(label, line, tag.getParent());
            assertSame(label, line, status.getParent());
            // 承运商 尾号, then the status capsule, then the 寄 tag.
            assertEquals(label, line.indexOfChild(identity) + 1, line.indexOfChild(status));
            assertEquals(label, line.indexOfChild(status) + 1, line.indexOfChild(tag));

            assertEquals(label, View.GONE, tag.getVisibility());
            assertEquals("寄", tag.getText().toString());
            assertEquals("寄件", tag.getContentDescription().toString());
            assertEquals(dp(context, 6f), corner(tag), 0.01f);
            LinearLayout.LayoutParams params = (LinearLayout.LayoutParams) tag.getLayoutParams();
            assertEquals(context.getResources().getDimensionPixelSize(
                    R.dimen.express_widget_sender_tag_gap), params.getMarginStart());
            assertEquals("The tag never shrinks", 0f, params.weight, 0f);
            int horizontal = context.getResources().getDimensionPixelSize(
                    R.dimen.express_widget_sender_tag_padding_horizontal);
            assertEquals(horizontal, tag.getPaddingStart());
            assertEquals(horizontal, tag.getPaddingEnd());
            assertEquals(ViewGroup.LayoutParams.WRAP_CONTENT, status.getLayoutParams().height);
            assertEquals(status.getLayoutParams().height, params.height);
            assertEquals(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, 11f,
                    context.getResources().getDisplayMetrics()), status.getTextSize(), 0.01f);
            assertEquals(status.getTextSize(), tag.getTextSize(), 0.01f);
            assertEquals("The tag shares the capsule's medium weight",
                    status.getTypeface().getWeight(), tag.getTypeface().getWeight());
            assertEquals(1, tag.getMaxLines());
            // The capsule keeps its own 6dp gap after the identity.
            assertEquals(dp(context, 6f),
                    ((ViewGroup.MarginLayoutParams) status.getLayoutParams()).getMarginStart());
        }
    }

    private static int fill(TextView view) {
        assertTrue(view.getBackground() instanceof GradientDrawable);
        return ((GradientDrawable) view.getBackground()).getColor().getDefaultColor();
    }

    private static float corner(TextView view) {
        assertTrue(view.getBackground() instanceof GradientDrawable);
        return ((GradientDrawable) view.getBackground()).getCornerRadius();
    }

    private static RemoteViews render(Context context, String method, int layout,
            List<ExpressItem> items, int widthDp, int heightDp) throws Exception {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        var shadow = Shadows.shadowOf(manager);
        int widgetId = shadow.createWidget(
                ExpressWidgetHeaderGeometryTest.NoOpWidgetProvider.class, layout);
        Bundle options = new Bundle();
        options.putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, widthDp);
        options.putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, widthDp);
        options.putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, heightDp);
        options.putInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, heightDp);
        manager.updateAppWidgetOptions(widgetId, options);
        Method update = ExpressWidgetProvider.class.getDeclaredMethod(method, Context.class,
                AppWidgetManager.class, int[].class, List.class);
        update.setAccessible(true);
        update.invoke(null, context, manager, new int[] {widgetId}, new ArrayList<>(items));
        Map<Integer, ?> infos = ReflectionHelpers.getField(shadow, "widgetInfos");
        return ReflectionHelpers.getField(infos.get(widgetId), "lastRemoteViews");
    }

    /** An unrecognized carrier code shows as is, so a long one fills the identity. */
    private static ExpressItem longCarrier(int row, boolean sender) {
        return new ExpressItem(row, "", "ZZ12345678" + row, "UNRECOGNIZEDCARRIERCODEWITHAVERYLONGNAME", "",
                StatusSemantic.TRANSIT, "运输中", "快件已到达转运中心", "", "[]", "", "interface5", "")
                .withAccountListMetadata("", 0L, sender);
    }

    private static ExpressItem parcel(int row, boolean sender) {
        return parcel(row, sender, StatusSemantic.TRANSIT);
    }

    private static ExpressItem parcel(int row, boolean sender, StatusSemantic semantic) {
        return parcel(row, sender, semantic, "运输中");
    }

    private static ExpressItem parcel(int row, boolean sender, StatusSemantic semantic, String status) {
        return new ExpressItem(row, "", "SF12345678" + row, "SF", "顺丰速运", semantic,
                status, "快件已到达转运中心", "", "[]", "", "interface5", "")
                .withAccountListMetadata("", 0L, sender);
    }

    private static int dp(Context context, float value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
