package me.pipi.deliveries.network;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.app.Application;
import android.content.Context;

import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.SocketAddress;
import java.net.URI;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

import me.pipi.deliveries.model.ExpressItem;
import me.pipi.deliveries.model.StatusSemantic;

import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

/**
 * 4039 review (2026-12-08), dispatched, rounds 4 and 5 (only refreshes actually sent count toward the owner's 3-refresh
 * fallback, owner 2026-12-08, 4039, `3 次真正发出去的强刷`): the gateway transport tells the query right before its request
 * leaves ({@link ExpressQueryCancellation#dispatched}), past its own early returns, and never when the client or the
 * transport returns before sending. Synthetic rows; the gateway is a stub ({@link StubGateway}), or the signed gateway
 * stopped at its cancellation check before it signs or sends anything, with every connection blocked and recorded
 * ({@link NoNetwork}), so nothing leaves the test.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 31, manifest = Config.NONE, application = Application.class)
public final class ExpressDispatchHookTest {
    private static final String PHONE = "13800000008";
    private static final String EMPTY = "{\"code\":0}";

    private Context context;
    private final AtomicBoolean dispatched = new AtomicBoolean();
    private final List<Boolean> dispatchedAtPost = new ArrayList<>();

    @Before public void setUp() {
        context = RuntimeEnvironment.getApplication();
    }

    @Test public void anAccountDetailTellsItsQueryRightBeforeItsPost() throws Exception {
        try (ExpressQueryCancellation query = query()) {
            assertNull(StubGateway.discovery(answer()).refreshKnown(context, row("INTERFACE5"), true, query));
        }
        assertEquals("told before the post", Collections.singletonList(true), dispatchedAtPost);
    }

    @Test public void anAccountDetailThatReturnsBeforeSendingNeverTellsItsQuery() throws Exception {
        try (ExpressQueryCancellation query = query()) {
            assertNull("not an interface 5 row: no request",
                    StubGateway.discovery(answer()).refreshKnown(context, row("INTERFACE6"), true, query));
        }
        assertTrue(dispatchedAtPost.isEmpty());
        assertFalse(dispatched.get());
    }

    @Test public void aPickerQueryTellsItsQueryRightBeforeItsPost() throws Exception {
        try (ExpressQueryCancellation query = query()) {
            StubGateway.subscription(answer()).queryManual(context, "SF1000000000088", query);
            fail("the stub's answer holds no track");
        } catch (ExpressApi.NoTrackException noTrack) {
            // Only the order of the hook and the post is under test.
        }
        assertEquals("told before the post", Collections.singletonList(true), dispatchedAtPost);
    }

    @Test public void aPickerQueryThatReturnsBeforeSendingNeverTellsItsQuery() throws Exception {
        try (ExpressQueryCancellation query = query()) {
            StubGateway.subscription(answer()).queryManual(context, "SF1", query);
            fail("a number too short is refused before any request");
        } catch (IllegalArgumentException refused) {
            // Expected: the client returns before sending.
        }
        assertTrue(dispatchedAtPost.isEmpty());
        assertFalse(dispatched.get());
    }

    @Test public void anInterruptedPickerQueryNeverTellsItsQuery() throws Exception {
        try (ExpressQueryCancellation query = query()) {
            Thread.currentThread().interrupt();
            StubGateway.subscription(answer()).queryManual(context, "SF1000000000088", query);
            fail("the transport stops an interrupted query before it sends");
        } catch (InterruptedException stopped) {
            // Expected: the transport's own early return.
        } finally {
            Thread.interrupted();
        }
        assertTrue(dispatchedAtPost.isEmpty());
        assertFalse(dispatched.get());
    }

    /**
     * The production gateway client, built against the build's own gateway URL: a cancelled query stops at the client's
     * own early return, before its signer (whose enrolment would post to the gateway) and before any connection. Every
     * connection is blocked and recorded meanwhile, so a regressed order fails here without reaching the network.
     */
    @Test public void aCancelledQueryOnTheSignedGatewayNeverTellsItsQuery() throws Exception {
        try (NoNetwork network = NoNetwork.install()) {
            ExpressQueryCancellation account = query();
            account.cancel();
            Exception accountStopped = null;
            try {
                new ExpressDiscoveryClient(null, new JSONObject(Collections.singletonMap("synthetic", true)))
                        .refreshKnown(context, row("INTERFACE5"), true, account);
            } catch (Exception stopped) {
                accountStopped = stopped;
            }
            assertStoppedBeforeSigning("the account detail", accountStopped);
            ExpressQueryCancellation picker = query();
            picker.cancel();
            Exception pickerStopped = null;
            try {
                new ExpressSubscriptionClient().queryManual(context, "SF1000000000088", picker);
            } catch (Exception stopped) {
                pickerStopped = stopped;
            }
            assertStoppedBeforeSigning("the Picker", pickerStopped);
            assertEquals("no connection was attempted", Collections.emptyList(), network.attempts());
        }
        assertFalse("neither query was told", dispatched.get());
    }

    /** The query stopped as cancelled at {@link ExpressGatewayClient}'s own early return, before its signer ran. */
    private static void assertStoppedBeforeSigning(String query, Exception stopped) {
        if (stopped == null) fail(query + ": the signed gateway stops a cancelled query before it signs or sends");
        if (!(stopped instanceof InterruptedException)) {
            throw new AssertionError(query + ": stopped as cancelled, not by " + stopped, stopped);
        }
        StackTraceElement caller = null;
        for (StackTraceElement frame : stopped.getStackTrace()) {
            if (!frame.getClassName().equals(ExpressQueryCancellation.class.getName())) {
                caller = frame;
                break;
            }
        }
        assertEquals(query + ": stopped by the gateway client's own early return, before its signer",
                ExpressGatewayClient.class.getName() + ".post",
                caller == null ? "" : caller.getClassName() + "." + caller.getMethodName());
    }

    private ExpressQueryCancellation query() {
        return new ExpressQueryCancellation(10_000L).onDispatch(() -> dispatched.set(true));
    }

    /** The stub gateway: records whether the query had been told when the post arrived. */
    private StubGateway.Answer answer() {
        return (path, payload) -> {
            dispatchedAtPost.add(dispatched.get());
            return EMPTY;
        };
    }

    private static ExpressItem row(String owner) {
        return new ExpressItem(1L, PHONE, "ZT1000000000088", "ZTO", "中通快递",
                StatusSemantic.TRANSIT, "运输中", "快件已发往上海", "2026-09-26 08:00:00", "[]", "",
                owner, "", 1L, 1L, owner, "");
    }

    /**
     * Blocks and records every connection a JDK URL connection would open while installed: the default
     * {@link ProxySelector} is consulted before any lookup or socket, and refuses. Installing it proves it with a
     * canary to a loopback port the test owns; closing it restores the previous selector.
     */
    private static final class NoNetwork implements AutoCloseable {
        private static final String CANARY = "https://127.0.0.1:9/synthetic-canary";

        private final List<String> attempts = Collections.synchronizedList(new ArrayList<>());
        private final ProxySelector previous = ProxySelector.getDefault();

        static NoNetwork install() throws Exception {
            NoNetwork guard = new NoNetwork();
            ProxySelector.setDefault(new ProxySelector() {
                @Override public List<Proxy> select(URI uri) {
                    guard.attempts.add(String.valueOf(uri));
                    throw new IllegalStateException("synthetic test: no network");
                }

                @Override public void connectFailed(URI uri, SocketAddress address, IOException failure) {
                    // Nothing connects while the guard is installed.
                }
            });
            try {
                HttpURLConnection canary = (HttpURLConnection) new URL(CANARY).openConnection();
                try {
                    canary.connect();
                    fail("the guard refuses the canary");
                } catch (IOException | RuntimeException refused) {
                    // Expected: refused before any socket.
                } finally {
                    canary.disconnect();
                }
                assertEquals("the guard sees a connection", Collections.singletonList(CANARY), guard.attempts());
                guard.attempts.clear();
                return guard;
            } catch (Throwable failure) {
                guard.close();
                throw failure;
            }
        }

        List<String> attempts() {
            synchronized (attempts) {
                return new ArrayList<>(attempts);
            }
        }

        @Override public void close() {
            ProxySelector.setDefault(previous);
        }
    }
}
