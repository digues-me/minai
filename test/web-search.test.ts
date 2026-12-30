import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createWebSearchTool, resolveGroundingUrl } from "../src/web-search.ts";

describe("web_search tool (Gemini Google Search grounding)", () => {
  it("resolves Vertex grounding redirect URLs and formats summary, sources, and queries", async () => {
    let seenKey = "";
    let seenModel = "";
    let seenSysText = "";
    let seenUserText = "";
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes(":generateContent")) {
        seenModel = url;
        seenKey = new Headers(init?.headers).get("x-goog-api-key") ?? "";
        if (typeof init?.body === "string") {
          const parsed = JSON.parse(init.body) as {
            systemInstruction?: { parts?: Array<{ text?: string }> };
            contents?: Array<{ parts?: Array<{ text?: string }> }>;
          };
          seenSysText = parsed.systemInstruction?.parts?.[0]?.text ?? "";
          seenUserText = parsed.contents?.[0]?.parts?.[0]?.text ?? "";
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { thought: true, text: "internal thinking" },
                    { text: "Els Gegants de la Ciutat de Barcelona estan documentats des del 1424." },
                  ],
                },
                groundingMetadata: {
                  webSearchQueries: ["gegants de la ciutat barcelona 1424"],
                  groundingChunks: [
                    {
                      web: {
                        title: "wikipedia.org",
                        uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123",
                      },
                    },
                    {
                      web: {
                        title: "duplicate",
                        uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123",
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://ca.wikipedia.org/wiki/Gegants_de_la_Ciutat_de_Barcelona" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const registered = createWebSearchTool({ apiKey: "test-key", fetchImpl });
    assert.equal(registered.policy.risk, "read");
    const res = await registered.tool.execute(
      { query: "gegants de la ciutat barcelona" } as never,
      {} as never,
      {} as never,
    );
    assert.equal(res.isError, undefined);
    assert.equal(seenKey, "test-key");
    assert.ok(seenModel.includes("gemini-3.5-flash-lite"));
    assert.ok(seenSysText.includes("NEVER drop quotes, surnames, or qualifiers"));
    assert.ok(seenSysText.includes("more famous homonym"));
    assert.equal(seenUserText, "Search Google for the exact query: gegants de la ciutat barcelona");
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(text.includes("1424"));
    assert.ok(!text.includes("internal thinking"));
    assert.ok(text.includes("https://ca.wikipedia.org/wiki/Gegants_de_la_Ciutat_de_Barcelona"));
    assert.equal(
      (text.match(/ca\.wikipedia\.org\/wiki\/Gegants_de_la_Ciutat_de_Barcelona/g) ?? []).length,
      1,
      "duplicate resolved URLs must be deduplicated",
    );
  });

  it("handles API errors and keeps non-Vertex URLs untouched", async () => {
    const direct = await resolveGroundingUrl("https://ca.wikipedia.org/wiki/Valls");
    assert.equal(direct, "https://ca.wikipedia.org/wiki/Valls");

    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "Quota exceeded" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });

    const registered = createWebSearchTool({ apiKey: "test-key", fetchImpl });
    const res = await registered.tool.execute({ query: "valls" } as never, {} as never, {} as never);
    assert.equal(res.isError, true);
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(text.includes("Quota exceeded"));
  });

  it("notes ungrounded responses and MAX_TOKENS truncation", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: "MAX_TOKENS",
              content: { parts: [{ text: "Resposta parcial" }] },
              groundingMetadata: {},
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const registered = createWebSearchTool({ apiKey: "test-key", fetchImpl });
    const res = await registered.tool.execute({ query: "prova" } as never, {} as never, {} as never);
    assert.equal(res.isError, undefined);
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(text.includes("No web sources were returned"));
    assert.ok(text.includes("truncated at output token limit"));
  });
});
