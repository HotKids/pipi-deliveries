package me.pipi.deliveries.util;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

public final class CjkSpacingTest {
    private static Path resolveSharedFixture() {
        Path cwd = Paths.get(System.getProperty("user.dir", ".")).toAbsolutePath().normalize();
        for (Path cursor = cwd; cursor != null; cursor = cursor.getParent()) {
            Path candidate = cursor.resolve("tools/cjk_spacing_cases.json");
            if (Files.isRegularFile(candidate)) {
                return candidate;
            }
            Path mirrored = cursor.resolve("script/project/tests/fixtures/cjk-spacing-cases.v1.json");
            if (Files.isRegularFile(mirrored)) {
                return mirrored;
            }
        }
        throw new AssertionError("Could not locate tools/cjk_spacing_cases.json from " + cwd);
    }

    @Test
    public void sharedFixtureCasesMatchAndStayIdempotent() throws Exception {
        String raw = new String(Files.readAllBytes(resolveSharedFixture()), StandardCharsets.UTF_8);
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
