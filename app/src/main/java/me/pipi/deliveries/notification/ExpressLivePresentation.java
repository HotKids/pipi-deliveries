package me.pipi.deliveries.notification;

import java.util.ArrayList;
import java.util.List;
import me.pipi.deliveries.R;
import me.pipi.deliveries.data.CarrierRegistry;
import me.pipi.deliveries.feature.express.ExpressStatusColors;
import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.ExpressTimeline;
import me.pipi.deliveries.model.StatusSemantic;
import me.pipi.deliveries.util.CjkSpacing;
import me.pipi.deliveries.widget.ExpressWidgetPresentation;

/**
 * Express live-activity presentation aligned with Pipi on body Lines 2 & 3 while skipping fields
 * Lite does not own (pickup code in live activity, pickup location, product title — §9.6 #8 / L9-1..3).
 */
final class ExpressLivePresentation {
    private static final String PACKAGE_PREFIX = "\uD83D\uDCE6  ";
    private static final String COURIER_PREFIX = "\uD83D\uDC77\u200D\u2642\uFE0F  ";
    private static final String TRUCK_PREFIX = "\uD83D\uDE9A  ";

    final ExpressItem primary;
    final String title, capsule, summary, detail;
    final int smallIcon, accent, labelLength;

    private ExpressLivePresentation(ExpressItem primary, String label, int count, boolean dark) {
        this.primary = primary;
        String formattedLabel = CjkSpacing.format(label);
        labelLength = formattedLabel.length();
        title = CjkSpacing.format(formattedLabel + " " + count + " 件");
        capsule = CjkSpacing.format(formattedLabel + " " + count);
        boolean waiting = primary.semantic == StatusSemantic.WAITING_PICKUP;
        smallIcon = waiting ? R.drawable.ic_live_package : R.drawable.ic_live_delivery;
        accent = ExpressStatusColors.capsule(primary.semantic, label, dark);

        String company = primary.displayCarrierLabel();
        String rawWaybill = primary.displayWaybill();
        String waybill = rawWaybill == null ? "" : rawWaybill.trim();
        String suffix = waybill.length() <= 4 ? waybill : waybill.substring(waybill.length() - 4);
        String reference = CjkSpacing.format(suffix.isEmpty() ? company : company + " " + suffix);

        String note = primary.remark == null ? "" : primary.remark.trim();
        summary = note.isEmpty()
                ? PACKAGE_PREFIX + reference
                : PACKAGE_PREFIX + CjkSpacing.format(reference + " · " + note);

        String rawHeadline = ExpressTimeline.displayHeadline(primary);
        String courierContact = ExpressCourierContact.formatForLive(rawHeadline);
        if (!courierContact.isEmpty()) {
            detail = COURIER_PREFIX + CjkSpacing.format(courierContact);
        } else {
            String headline = CjkSpacing.format(rawHeadline);
            detail = headline.isEmpty() ? "" : TRUCK_PREFIX + headline;
        }
    }

    static ExpressLivePresentation from(List<ExpressItem> visible, boolean dark) {
        List<ExpressItem> candidates = new ArrayList<>();
        if (visible != null) for (ExpressItem item : visible) {
            if (item == null || item.carrierPending()) continue;
            candidates.add(item);
        }
        List<ExpressItem> sorted = ExpressWidgetPresentation.sorted(candidates);
        if (sorted.isEmpty()) return null;
        ExpressItem primary = sorted.get(0);
        if (primary.semantic != StatusSemantic.WAITING_PICKUP
                && primary.semantic != StatusSemantic.DELIVERY) return null;
        int count = 0;
        String label = primary.displayStatus();
        boolean sameLabel = true;
        for (ExpressItem item : sorted) if (item.semantic == primary.semantic) {
            count++;
            sameLabel &= label.equals(item.displayStatus());
        }
        if (!sameLabel) label = CarrierRegistry.statusLabels().label(primary.semantic);
        return new ExpressLivePresentation(primary, label, count, dark);
    }

    String fingerprint() {
        return NotificationDismissalStore.fingerprint(primary.rowId, primary.semantic.name(), title,
                capsule, summary, detail);
    }
}
