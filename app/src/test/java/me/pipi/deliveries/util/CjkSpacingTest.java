package me.pipi.deliveries.util;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

public final class CjkSpacingTest {
    private static String readSharedFixtureJson(Path startDir) throws Exception {
        for (Path cursor = startDir == null ? null : startDir.toAbsolutePath().normalize();
                cursor != null;
                cursor = cursor.getParent()) {
            Path candidate = cursor.resolve("tools/cjk_spacing_cases.json");
            if (Files.isRegularFile(candidate)) {
                return new String(Files.readAllBytes(candidate), StandardCharsets.UTF_8);
            }
            Path localResource = cursor.resolve("src/test/resources/cjk_spacing_cases.json");
            if (Files.isRegularFile(localResource)) {
                return new String(Files.readAllBytes(localResource), StandardCharsets.UTF_8);
            }
            Path mirrored = cursor.resolve("script/project/tests/fixtures/cjk-spacing-cases.v1.json");
            if (Files.isRegularFile(mirrored)) {
                return new String(Files.readAllBytes(mirrored), StandardCharsets.UTF_8);
            }
        }
        try (InputStream in = CjkSpacingTest.class.getResourceAsStream("/cjk_spacing_cases.json")) {
            if (in != null) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buffer = new byte[4096];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                }
                return new String(out.toByteArray(), StandardCharsets.UTF_8);
            }
        }
        throw new AssertionError("Could not locate cjk_spacing_cases.json from " + startDir);
    }

    @Test
    public void sharedFixtureCasesMatchAndStayIdempotent() throws Exception {
        String raw = readSharedFixtureJson(Paths.get(System.getProperty("user.dir", ".")));
        assertFixtureCases(raw);
    }

    @Test
    public void standaloneDeliveriesCheckoutResolvesBundledClasspathFixture() throws Exception {
        String raw = readSharedFixtureJson(Paths.get("/nonexistent_standalone_pipi_deliveries/app"));
        assertFixtureCases(raw);
    }

    private static void assertFixtureCases(String raw) throws Exception {
        JSONObject root = new JSONObject(raw);
        JSONArray cases = root.getJSONArray("cases");
        assertTrue("Expected at least 27 shared CJK spacing cases, got " + cases.length(),
                cases.length() >= 27);
        for (int i = 0; i < cases.length(); i++) {
            JSONObject item = cases.getJSONObject(i);
            String input = item.getString("input");
            String expected = item.getString("expected");
            String actual = CjkSpacing.format(input);
            assertEquals("Case #" + i + " input=" + input, expected, actual);
            assertEquals("Idempotence #" + i + " input=" + input, expected, CjkSpacing.format(actual));
            assertEquals("CharSequence #" + i + " input=" + input,
                    expected, CjkSpacing.format(new StringBuilder(input)).toString());
        }
        assertEquals("", CjkSpacing.format((String) null));
        assertEquals("", CjkSpacing.format((CharSequence) null));
    }
}
