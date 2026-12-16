package me.pipi.deliveries.feature.express;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;

import android.app.Application;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.ListView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.AbstractExecutorService;
import java.util.concurrent.TimeUnit;
import me.pipi.deliveries.R;
import me.pipi.deliveries.background.ExpressScheduler;
import me.pipi.deliveries.data.ExpressRepository;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.android.controller.ActivityController;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.shadows.ShadowToast;
import org.robolectric.util.ReflectionHelpers;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, application = Application.class, shadows = ColdHomeLoadTest.Scheduler.class)
public final class ColdHomeLoadTest {
    @Test @Config(sdk = {Config.OLDEST_SDK, 36}, qualifiers = "mdpi")
    public void homeScrollsBehindTheNavigationBarButStopsAboveIt() {
        try (ActivityController<ExpressListActivity> controller =
                     Robolectric.buildActivity(ExpressListActivity.class).create()) {
            ExpressListActivity activity = controller.get();
            View root = activity.findViewById(R.id.express_list_content_layout);
            ListView list = activity.findViewById(android.R.id.list);
            View empty = activity.findViewById(R.id.emptyView);
            WindowInsetsCompat bars = new WindowInsetsCompat.Builder()
                    .setInsets(WindowInsetsCompat.Type.systemBars(), Insets.of(2, 30, 4, 24))
                    .build();
            ViewCompat.dispatchApplyWindowInsets(root, bars);
            ViewCompat.dispatchApplyWindowInsets(root, bars);
            root.measure(View.MeasureSpec.makeMeasureSpec(400, View.MeasureSpec.EXACTLY),
                    View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY));
            root.layout(0, 0, 400, 800);
            assertEquals(800, activity.findViewById(R.id.home_content_region).getBottom());
            assertEquals(30, activity.findViewById(R.id.top_app_bar).getTop());
            assertEquals(2, root.getPaddingLeft());
            assertEquals(4, root.getPaddingRight());
            assertFalse(list.getClipToPadding());
            assertEquals(28 + 24, list.getPaddingBottom());
            assertEquals(24, empty.getPaddingBottom());
            assertFalse(activity.getWindow().isNavigationBarContrastEnforced());
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                ViewCompat.dispatchApplyWindowInsets(root, new WindowInsetsCompat.Builder(bars)
                        .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, 312)).build());
                assertEquals(312, root.getPaddingBottom() + list.getPaddingBottom() - 28);
                assertEquals(312, root.getPaddingBottom() + empty.getPaddingBottom());
            }
            ViewCompat.dispatchApplyWindowInsets(root, new WindowInsetsCompat.Builder()
                    .setInsets(WindowInsetsCompat.Type.systemBars(), Insets.of(0, 22, 48, 0)).build());
            assertEquals(48, root.getPaddingRight());
            assertEquals(0, root.getPaddingBottom());
            assertEquals(28, list.getPaddingBottom());
            assertEquals(0, empty.getPaddingBottom());
        }
    }

    @Test public void theFirstLifecycleQueuesOneLocalReadAndReturningQueuesAnother() throws Exception {
        Application app = org.robolectric.RuntimeEnvironment.getApplication();
        // Match ExpressListReceiverPrivacyTest: Robolectric does not grant declared signature permissions.
        org.robolectric.Shadows.shadowOf(app).grantPermissions(
                app.getPackageName() + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION");
        ActivityController<ExpressListActivity> controller = Robolectric.buildActivity(ExpressListActivity.class);
        QueuedReads reads = new QueuedReads();
        ReflectionHelpers.setField(controller.get(), "databaseWorker", reads);
        controller.create().start();
        assertEquals("the initial read must not be discarded behind a duplicate scan", 1, reads.tasks.size());
        controller.stop().start();
        assertEquals("a later return still reloads persisted state", 2, reads.tasks.size());
        controller.stop().destroy();
        awaitPublications();
    }

    @Test @Config(shadows = FailedRows.class)
    public void aFailedReadReplacesTheAccountPhaseResult() throws Exception {
        checkPullResult(true);
    }

    @Test public void aNewerReadPresentsTheAccountResultOnceAndDoesNotWaitForDetails() throws Exception {
        checkPullResult(false);
    }

    private void checkPullResult(boolean fail) throws Exception {
        Application app = org.robolectric.RuntimeEnvironment.getApplication();
        org.robolectric.Shadows.shadowOf(app).grantPermissions(
                app.getPackageName() + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION");
        ActivityController<ExpressListActivity> controller = Robolectric.buildActivity(ExpressListActivity.class);
        QueuedReads reads = new QueuedReads();
        ExpressListActivity activity = controller.get();
        ReflectionHelpers.setField(activity, "databaseWorker", reads);
        controller.create().start();
        try {
            ShadowToast.reset();
            ReflectionHelpers.setField(activity, "pullRefreshPending", true);
            ReflectionHelpers.setField(activity, "pullRefreshWorkId", "pull-test");
            BroadcastReceiver receiver = ReflectionHelpers.getField(activity, "changes");
            Intent phase = new Intent(ExpressRepository.ACTION_SYNC_ACCOUNT_PHASE)
                    .putExtra(ExpressRepository.EXTRA_SYNC_WORK_ID, "pull-test")
                    .putExtra(ExpressRepository.EXTRA_SYNC_ATTEMPTED, 1)
                    .putExtra(ExpressRepository.EXTRA_SYNC_SUCCEEDED, 1)
                    .putExtra(ExpressRepository.EXTRA_SYNC_ACCOUNT_LIST_UPDATED, true);
            receiver.onReceive(activity, phase);
            assertEquals(0, ShadowToast.shownToastCount());
            int phaseRead = reads.tasks.size() - 1;
            receiver.onReceive(activity, new Intent(ExpressRepository.ACTION_CHANGED));
            reads.tasks.get(phaseRead).run();
            assertEquals("a superseded read cannot settle a pull", 0, ShadowToast.shownToastCount());
            reads.tasks.get(phaseRead + 1).run();
            assertEquals(fail ? ExpressToastCopy.STATE_LOAD_FAILED : ExpressToastCopy.LIST_UPDATED,
                    ShadowToast.getTextOfLatestToast());
            Intent complete = new Intent(phase).setAction(ExpressRepository.ACTION_SYNC_FINISHED);
            receiver.onReceive(activity, complete);
            if (fail) reads.tasks.get(phaseRead + 2).run();
            else assertEquals("unchanged reads are skipped", phaseRead + 2, reads.tasks.size());
            assertEquals(1, ShadowToast.shownToastCount());
            assertEquals(false, ReflectionHelpers.<Boolean>getField(activity, "pullRefreshPending").booleanValue());
        } finally {
            controller.stop().destroy();
            awaitPublications();
        }
    }

    @Implements(value = ExpressRepository.class, isInAndroidSdk = false)
    public static class FailedRows {
        @Implementation public ExpressRepository.HomeRows homeRows(String bindingSource) {
            throw new IllegalStateException("Synthetic read failure");
        }
    }

    static void awaitPublications() throws Exception {
        // Keep background publication inside this test's lifetime, before Robolectric removes its runtime.
        java.util.concurrent.ExecutorService worker = ReflectionHelpers.getStaticField(
                me.pipi.deliveries.data.ExpressRepository.class, "PUBLICATION_WORKER");
        worker.submit(() -> {}).get(10L, TimeUnit.SECONDS);
    }

    @Implements(value = ExpressScheduler.class, isInAndroidSdk = false)
    public static class Scheduler {
        @Implementation public static void requestForeground(Context context) {}
    }

    private static final class QueuedReads extends AbstractExecutorService {
        final List<Runnable> tasks = new ArrayList<>();
        @Override public void execute(Runnable task) { tasks.add(task); }
        @Override public void shutdown() {}
        @Override public List<Runnable> shutdownNow() { return List.of(); }
        @Override public boolean isShutdown() { return false; }
        @Override public boolean isTerminated() { return false; }
        @Override public boolean awaitTermination(long timeout, TimeUnit unit) { return true; }
    }
}
