package me.pipi.deliveries.network;

import java.nio.charset.StandardCharsets;
import java.util.Collections;

import org.json.JSONObject;

/**
 * Test support: the express gateway clients on a stub transport that answers each post itself, so no request leaves
 * the test. Public for the tests of other packages; the identity is synthetic.
 */
public final class StubGateway {
    /** Answers one post with the response body. */
    public interface Answer {
        String post(String path, JSONObject payload) throws Exception;
    }

    private StubGateway() {
    }

    public static ExpressDiscoveryClient discovery(Answer answer) {
        return new ExpressDiscoveryClient(transport(answer),
                new JSONObject(Collections.singletonMap("synthetic", true)));
    }

    public static ExpressSubscriptionClient subscription(Answer answer) {
        return new ExpressSubscriptionClient(transport(answer));
    }

    static ExpressGatewayTransport transport(Answer answer) {
        return new ExpressGatewayTransport() {
            @Override public boolean configured() {
                return true;
            }

            @Override public HttpClient.Response post(String path, JSONObject payload) throws Exception {
                return new HttpClient.Response(200, answer.post(path, payload).getBytes(StandardCharsets.UTF_8));
            }
        };
    }
}
