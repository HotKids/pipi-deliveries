package me.pipi.deliveries.feature.express;
import android.app.Application;
import android.view.View;
import android.widget.TextView;
import me.pipi.deliveries.model.StatusSemantic;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import static org.junit.Assert.*;
@RunWith(RobolectricTestRunner.class)
@Config(sdk=31,manifest=Config.NONE,application=Application.class)
public class ExpressSenderBadgeTest {
 // Owner 2026-11-27 (修改 29, five-family): capsule base colour at 12% (0x1F) in light and 22% (0x38) in night under the appearance's text colour.
 @Test public void rebindingAReceiverHidesTheExistingSenderBadge() {
  BadgeView view=new BadgeView();
  ExpressSenderBadge.apply(view,reference(),true,StatusSemantic.DELIVERY,"派送中");
  assertEquals("寄",view.getText().toString()); assertEquals(View.VISIBLE,view.getVisibility());
  assertEquals(0xFFE65100,view.getCurrentTextColor());
  assertEquals(0x1fe65100,((android.graphics.drawable.GradientDrawable) view.getBackground()).getColor().getDefaultColor());
  assertFalse(view.getIncludeFontPadding()); assertEquals(android.graphics.Typeface.BOLD,view.requestedStyle);
  ExpressSenderBadge.apply(view,reference(),false,StatusSemantic.DANGER,"异常件");
  assertEquals(View.GONE,view.getVisibility());
 }
 @Config(qualifiers="night")
 @Test public void nightBadgeUsesDarkCapsuleFillAt22PercentUnderNightTextColour() {
  BadgeView view=new BadgeView();
  ExpressSenderBadge.apply(view,reference(),true,StatusSemantic.WAITING_PICKUP,"待取件");
  assertEquals(0xFFFF8A65,view.getCurrentTextColor());
  assertEquals(0x38ff8a65,((android.graphics.drawable.GradientDrawable) view.getBackground()).getColor().getDefaultColor());
 }
 private TextView reference() {
  TextView status = new BadgeView();
  status.setText("派送中");
  status.setTextSize(16);
  return status;
 }

 @Test @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
 public void bothLayoutsFollowTheStatusInk() {
  android.content.Context context = reference().getContext();
  for (boolean detail : new boolean[]{false, true}) {
   View root = android.view.LayoutInflater.from(context).inflate(detail
     ? me.pipi.deliveries.R.layout.activity_express_detail : me.pipi.deliveries.R.layout.item_express_list, null);
   TextView status = root.findViewById(detail ? me.pipi.deliveries.R.id.detail_status
     : me.pipi.deliveries.R.id.tv_cp_name_and_status);
   TextView tag = root.findViewById(detail ? me.pipi.deliveries.R.id.detail_sender
     : me.pipi.deliveries.R.id.tv_express_sender);
   status.setText("派送中");
   ExpressSenderBadge.apply(tag,status,true,StatusSemantic.DELIVERY,"派送中");
   View row = (View) status.getParent();
   row.measure(View.MeasureSpec.makeMeasureSpec(520,View.MeasureSpec.EXACTLY),0);
   row.layout(0,0,row.getMeasuredWidth(),row.getMeasuredHeight());
   me.pipi.deliveries.widget.CapsuleInkAssertions.aligned(status, tag);
  }
 }

 private static final class BadgeView extends TextView {
  int requestedStyle;
  BadgeView() { super(new android.view.ContextThemeWrapper(RuntimeEnvironment.getApplication(), com.google.android.material.R.style.Theme_Material3_DayNight)); }
  @Override public void setTypeface(android.graphics.Typeface typeface,int style) {
   requestedStyle=style;
   super.setTypeface(typeface,style);
  }
 }
}
