package me.pipi.deliveries.network;

import java.util.concurrent.TimeUnit;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.Set;

/** One finite, cancellable lifetime shared by every request in an express query. */
public final class ExpressQueryCancellation implements AutoCloseable {
    private final Object lock = new Object();
    private final long deadlineNanos;
    private boolean cancelled;
    private ExpressQueryCancellation parent;
    private Runnable parentCancellation;
    private final Set<Runnable> activeCancellations = new LinkedHashSet<>();
    private Runnable dispatchListener;

    public ExpressQueryCancellation(long timeoutMillis) {
        if (timeoutMillis <= 0L) throw new IllegalArgumentException("timeout must be positive");
        deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMillis);
    }

    /** Each stage keeps its own budget while the screen still cancels the whole chain. */
    public ExpressQueryCancellation child(long timeoutMillis) throws InterruptedException {
        int remaining = remainingTimeoutMillis((int) Math.min(Integer.MAX_VALUE, timeoutMillis));
        ExpressQueryCancellation child = new ExpressQueryCancellation(remaining);
        child.parent = this;
        child.parentCancellation = child::cancel;
        attach(child.parentCancellation);
        return child;
    }

    @Override public void close() {
        cancel();
        if (parent != null) parent.detach(parentCancellation);
    }

    public void cancel() {
        ArrayList<Runnable> cancellations;
        synchronized (lock) {
            if (cancelled) return;
            cancelled = true;
            cancellations = new ArrayList<>(activeCancellations);
            activeCancellations.clear();
        }
        for (Runnable cancellation : cancellations) {
            try {
                cancellation.run();
            } catch (RuntimeException ignored) {
                // Cancellation remains final even if a transport has already torn itself down.
            }
        }
    }

    /** Only the transaction's commit decision shares this lock; database work stays cancellable. */
    public boolean commitIfActive(Runnable commit) {
        synchronized (lock) {
            if (cancelled || deadlineNanos - System.nanoTime() <= 0L
                    || Thread.currentThread().isInterrupted()) return false;
            commit.run();
            return true;
        }
    }

    /**
     * 4039 review (2026-12-08), dispatched (only refreshes actually sent count toward the owner's 3-refresh fallback,
     * owner 2026-12-08, 4039, `3 次真正发出去的强刷`): {@code listener} learns that a request of this query (or of one of its
     * stages) actually left: a client calls {@link #dispatched()} right before it sends, after its own early returns.
     */
    public ExpressQueryCancellation onDispatch(Runnable listener) {
        synchronized (lock) {
            dispatchListener = listener;
        }
        return this;
    }

    /** A request of this query is being sent now; tells this query's listener and every enclosing one. */
    public void dispatched() {
        Runnable listener;
        synchronized (lock) {
            listener = dispatchListener;
        }
        if (listener != null) listener.run();
        if (parent != null) parent.dispatched();
    }

    public boolean isCancelled() {
        synchronized (lock) {
            return cancelled || deadlineNanos - System.nanoTime() <= 0L;
        }
    }

    public void throwIfCancelled() throws InterruptedException {
        if (Thread.currentThread().isInterrupted() || isCancelled()) {
            throw new InterruptedException("Express query cancelled");
        }
    }

    public int remainingTimeoutMillis(int maximumMillis) throws InterruptedException {
        if (maximumMillis <= 0) throw new IllegalArgumentException("maximum must be positive");
        throwIfCancelled();
        long remainingNanos = deadlineNanos - System.nanoTime();
        if (remainingNanos <= 0L) throw new InterruptedException("Express query timed out");
        long remainingMillis = TimeUnit.NANOSECONDS.toMillis(remainingNanos);
        if (remainingMillis <= 0L) remainingMillis = 1L;
        return (int) Math.min(maximumMillis, remainingMillis);
    }

    void attach(Runnable cancellation) throws InterruptedException {
        if (cancellation == null) throw new IllegalArgumentException("cancellation is required");
        boolean cancelNow;
        synchronized (lock) {
            cancelNow = cancelled || deadlineNanos - System.nanoTime() <= 0L
                    || Thread.currentThread().isInterrupted();
            if (!cancelNow) activeCancellations.add(cancellation);
        }
        if (cancelNow) {
            try {
                cancellation.run();
            } catch (RuntimeException ignored) {
                // The caller still observes cancellation below.
            }
            throw new InterruptedException("Express query cancelled");
        }
    }

    void detach(Runnable cancellation) {
        synchronized (lock) {
            activeCancellations.remove(cancellation);
        }
    }
}
