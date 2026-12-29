import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { normalizeChatTypography, stylePrefersNoTrailingPeriods } from "../src/typography.ts";

describe("chat typography normalization", () => {
  it("strips em-dashes, en-dashes, and curly quotes while preserving code blocks and URLs", () => {
    const input =
      "Això — com dius «tu» — passa el 2026–2027. Mira `a — b` i https://example.com/a—b\n```ts\nconst x = '—';\n```";
    const out = normalizeChatTypography(input);
    assert.equal(
      out,
      'Això, com dius "tu", passa el 2026-2027. Mira `a — b` i https://example.com/a—b\n```ts\nconst x = \'—\';\n```',
    );
  });

  it("drops trailing single periods on short and multi-line replies when enabled, preserving ellipses and code", () => {
    assert.equal(
      normalizeChatTypography("Fet, queda guardat.", { stripTrailingPeriod: true }),
      "Fet, queda guardat",
    );
    assert.equal(
      normalizeChatTypography("Primera línia.\nSegona línia llarga amb més detall.", {
        stripTrailingPeriod: true,
      }),
      "Primera línia.\nSegona línia llarga amb més detall",
    );
    assert.equal(
      normalizeChatTypography("Ja ho miro...", { stripTrailingPeriod: true }),
      "Ja ho miro...",
    );
    assert.equal(
      normalizeChatTypography("Fet, queda guardat.", { stripTrailingPeriod: false }),
      "Fet, queda guardat.",
    );
  });

  it("detects no-trailing-period preference from workspace STYLE.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "minai-style-"));
    try {
      assert.equal(stylePrefersNoTrailingPeriods(dir), false);
      writeFileSync(join(dir, "STYLE.md"), "# writing style\n- Sense punts finals, com escriu Marc\n", "utf8");
      assert.equal(stylePrefersNoTrailingPeriods(dir), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
