import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildHtmlCardXdc } from "../src/html-card.ts";

describe("buildHtmlCardXdc (webxdc-native html v1)", () => {
  it("builds a valid .html.xdc store-mode ZIP with manifest.toml, native.json, card.html, and index.html", () => {
    const built = buildHtmlCardXdc({
      title: "Resum gener 2027",
      html: `
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">CaixaBank</div><div class="kpi-value">3.719,09 €</div></div>
          <div class="kpi"><div class="kpi-label">BBVA</div><div class="kpi-value">831,88 €</div></div>
        </div>
        <table>
          <tr><th>Moviment</th><th class="num">Import</th></tr>
          <tr><td>Bon Preu</td><td class="num">-35,97 €</td></tr>
        </table>
      `,
      aspectRatio: 0.75,
    });

    assert.equal(built.filename, "resum-gener-2027.html.xdc");
    assert.equal(built.aspectRatio, 0.75);
    assert.equal(built.reservedHeightPx, 480);
    // ZIP local file header signature PK\x03\x04
    assert.equal(built.zip.readUInt32LE(0), 0x04034b50);

    const ascii = built.zip.toString("utf8");
    assert.ok(ascii.includes("manifest.toml"));
    assert.ok(ascii.includes("native.json"));
    assert.ok(ascii.includes("card.html"));
    assert.ok(ascii.includes("index.html"));
    assert.ok(ascii.includes('"type":"html"'));
    assert.ok(ascii.includes('"aspectRatio":0.75'));
    assert.ok(ascii.includes("Bon Preu"));
    assert.ok(ascii.includes('name="color-scheme" content="light dark"'));
  });

  it("clamps aspectRatio to 0.5..3.0 and strips disallowed scripts and external URLs", () => {
    const built = buildHtmlCardXdc({
      title: "Comparativa vols",
      html: `
        <script>alert(1)</script>
        <iframe src="https://evil.invalid"></iframe>
        <img src="https://evil.invalid/track.png" alt="x">
        <p onclick="steal()">BCN → ZRH <span class="badge ok">120 €</span></p>
      `,
      aspectRatio: 0.1,
    });

    assert.equal(built.aspectRatio, 0.5);
    assert.equal(built.reservedHeightPx, 720);
    const ascii = built.zip.toString("utf8");
    assert.equal(ascii.includes("<script"), false);
    assert.equal(ascii.includes("<iframe"), false);
    assert.equal(ascii.includes("evil.invalid"), false);
    assert.equal(ascii.includes("onclick="), false);
    assert.ok(ascii.includes("BCN → ZRH"));
  });
});
