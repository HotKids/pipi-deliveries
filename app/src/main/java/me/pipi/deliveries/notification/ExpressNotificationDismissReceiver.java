package me.pipi.deliveries.notification;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Reconciles the Android 17+ express status group summary when a child notification is swiped away. */
public final class ExpressNotificationDismissReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        ExpressNotifications.dispatchStatusNotificationDismissed(this, context, intent);
    }
}
