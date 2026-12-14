package me.pipi.deliveries.background;

import java.util.ArrayDeque;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorCompletionService;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/** Requests overlap, but only the refresh owner commits and each waybill retains submission order. */
final class ExpressRefreshQueue implements AutoCloseable {
    private final ExecutorService executor = Executors.newFixedThreadPool(2);
    private final ExecutorCompletionService<Runnable> completed = new ExecutorCompletionService<>(executor);
    private final Map<Future<Runnable>, Object> pending = new HashMap<>();
    private final Map<Object, ArrayDeque<Future<Runnable>>> byWaybill = new HashMap<>();

    void submit(Callable<Runnable> request) { submit(new Object(), request); }

    void submit(Object waybill, Callable<Runnable> request) {
        Future<Runnable> future = completed.submit(request);
        pending.put(future, waybill);
        byWaybill.computeIfAbsent(waybill, ignored -> new ArrayDeque<>()).add(future);
    }

    void drain() {
        RuntimeException failure = null;
        try {
            while (!pending.isEmpty()) {
                Object key = pending.remove(completed.take());
                ArrayDeque<Future<Runnable>> ordered = byWaybill.get(key);
                // A later request can already be done when its predecessor is taken from the queue.
                while (ordered != null && !ordered.isEmpty() && !pending.containsKey(ordered.peek())) {
                    try {
                        Runnable commit = ordered.remove().get();
                        if (commit != null) commit.run();
                    } catch (ExecutionException failed) {
                        Throwable cause = failed.getCause();
                        if (cause instanceof Error) throw (Error) cause;
                        if (cause instanceof InterruptedException) throw (InterruptedException) cause;
                        if (cause instanceof CancellationException) throw (CancellationException) cause;
                        if (failure == null) failure = cause instanceof RuntimeException
                                ? (RuntimeException) cause : new IllegalStateException("Refresh request failed", cause);
                    }
                }
                if (ordered != null && ordered.isEmpty()) byWaybill.remove(key);
            }
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new CancellationException("Refresh interrupted");
        }
        if (failure != null) throw failure;
    }

    @Override public void close() {
        for (Future<Runnable> request : pending.keySet()) request.cancel(true);
        executor.shutdownNow();
    }
}
