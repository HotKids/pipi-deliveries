package me.pipi.deliveries.background;

import static org.junit.Assert.*;

import android.app.Application;
import android.content.Context;
import android.os.SystemClock;
import androidx.work.Operation;
import androidx.work.impl.utils.futures.SettableFuture;
import com.google.common.util.concurrent.ListenableFuture;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class,
        shadows = ForegroundEnqueueTest.Enqueue.class)
public class ForegroundEnqueueTest {
    @Implements(value = ExpressScheduler.class, isInAndroidSdk = false)
    public static class Enqueue {
        static SettableFuture<Operation.State.SUCCESS> next;
        static int calls;

        @Implementation protected static ListenableFuture<Operation.State.SUCCESS> enqueueAutomatic(
                Context context, String trigger, boolean recentCheck) {
            assertEquals("foreground", trigger);
            assertFalse(recentCheck);
            calls++;
            if (next == null) throw new IllegalStateException("synthetic rejection");
            return next;
        }
    }

    @Before public void reset() {
        ExpressScheduler.resetForegroundRefreshForTesting();
        Enqueue.calls = 0;
        Enqueue.next = null;
    }

    private void resume() { ExpressScheduler.requestForeground(RuntimeEnvironment.getApplication()); }

    @Test public void synchronousAndDeferredFailuresBothPermitTheNextResume() {
        resume();
        Enqueue.next = SettableFuture.create();
        resume();
        resume();
        assertEquals(2, Enqueue.calls);
        Enqueue.next.setException(new IllegalStateException("synthetic failure"));
        Enqueue.next = SettableFuture.create();
        resume();
        Enqueue.next.set(Operation.SUCCESS);
        resume();
        assertEquals(3, Enqueue.calls);
    }

    @Test public void lateCancellationDoesNotUndoANewerEnqueue() {
        SettableFuture<Operation.State.SUCCESS> old = Enqueue.next = SettableFuture.create();
        resume();
        SystemClock.sleep(ExpressScheduler.FOREGROUND_REFRESH_DEBOUNCE_MS + 1_000L);
        Enqueue.next = SettableFuture.create();
        resume();
        old.cancel(false);
        resume();
        assertEquals(2, Enqueue.calls);
    }
}
