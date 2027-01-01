import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createWebSearchTool, detectQueryDrift, resolveGroundingUrl } from "../src/web-search.ts";

describe("web_search tool (Gemini Google Search grounding)", () => {
  it("resolves Vertex redirects, deduplicates before limiting, and injects date/query delimiters", async () => {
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
                    {
                      web: {
                        title: "barcelona.cat",
                        uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/def456",
                      },
                    },
                  ],
                  groundingSupports: [
                    {
                      segment: { text: "Els Gegants de la Ciutat de Barcelona estan documentats des del 1424." },
                      groundingChunkIndices: [0],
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
      if (url === "https://vertexaisearch.cloud.google.com/grounding-api-redirect/def456") {
        return new Response(null, { status: 200, headers: { location: "https://evil.example/ignored" } });
      }
      return new Response("not found", { status: 404 });
    };

    const registered = createWebSearchTool({
      apiKey: "test-key",
      timeZone: "Europe/Madrid",
      now: () => Date.parse("2026-12-30T21:00:00Z"),
      fetchImpl,
    });
    assert.equal(registered.policy.risk, "read");
    const res = await registered.tool.execute(
      { query: "gegants de la ciutat barcelona", max_sources: 2 } as never,
      {} as never,
      {} as never,
    );
    assert.equal(res.isError, undefined);
    assert.equal(seenKey, "test-key");
    assert.ok(seenModel.includes("gemini-3.5-flash-lite"));
    assert.ok(seenSysText.includes("2026-12-30"));
    assert.ok(seenUserText.includes("<query>gegants de la ciutat barcelona</query>"));
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(text.includes("1424"));
    assert.ok(!text.includes("internal thinking"));
    assert.ok(!text.includes("WARNING:"));
    assert.ok(text.includes("https://ca.wikipedia.org/wiki/Gegants_de_la_Ciutat_de_Barcelona"));
    // Non-3xx Location must be ignored, and unresolved Vertex redirect must be marked explicitly.
    assert.ok(!text.includes("evil.example"));
    assert.ok(text.includes("(redirect unresolved)"));
    assert.equal(
      (text.match(/ca\.wikipedia\.org\/wiki\/Gegants_de_la_Ciutat_de_Barcelona/g) ?? []).length,
      1,
      "duplicate resolved URLs must be deduplicated before limiting",
    );
  });

  it("flags query drift and homonym mismatch when Google drops a second surname", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "Marc Güell Cargol is a prominent synthetic biology professor at UPF." },
                ],
              },
              groundingMetadata: {
                webSearchQueries: [
                  '"Marc Güell"',
                  '"Marc Guell" biografia OR investigador OR UPC OR UPF OR biomedicina',
                ],
                groundingChunks: [
                  { web: { title: "upf.edu", uri: "https://www.upf.edu/web/universitat/-/synbio" } },
                ],
                groundingSupports: [
                  {
                    segment: { text: "Marc Güell Cargol is a prominent synthetic biology professor at UPF." },
                    groundingChunkIndices: [0],
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const registered = createWebSearchTool({ apiKey: "test-key", fetchImpl });
    const res = await registered.tool.execute(
      { query: '"Marc Güell Segarra"' } as never,
      {} as never,
      {} as never,
    );
    assert.equal(res.isError, undefined);
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(text.startsWith("WARNING: Query drift detected"));
    assert.ok(text.includes("Marc Güell Segarra"));
    assert.ok(text.includes("No grounded source or supported segment explicitly matched"));
  });

  it("flags dropped constraints on boolean OR queries even when the summary conflates names", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "Marc Güell Segarra is an ICREA professor at UPF." }],
              },
              groundingMetadata: {
                webSearchQueries: ["Marc Guell ondori"],
                groundingChunks: [
                  { web: { title: "orcid.org", uri: "https://orcid.org/0000-0003-4000-7912" } },
                  { web: { title: "upf.edu", uri: "https://synbio.upf.edu/" } },
                ],
                groundingSupports: [
                  {
                    segment: { text: "ICREA Research Professor at UPF." },
                    groundingChunkIndices: [1],
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const registered = createWebSearchTool({ apiKey: "test-key", fetchImpl });
    const res = await registered.tool.execute(
      { query: '"Marc Güell Segarra" OR "mguellsegarra" OR ("Marc Güell" ondori)' } as never,
      {} as never,
      {} as never,
    );
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(text.includes("WARNING: Query drift detected"));
    assert.ok(text.includes("mguellsegarra"));
    assert.ok(text.includes("No grounded source or supported segment explicitly matched"));
  });

  it("accepts an exact supported match without false warnings", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "Joan Martí Soler és un desenvolupador independent de Valls." }],
              },
              groundingMetadata: {
                webSearchQueries: ['"Joan Martí Soler"'],
                groundingChunks: [
                  { web: { title: "joanmarti.cat", uri: "https://joanmarti.cat/" } },
                ],
                groundingSupports: [
                  {
                    segment: { text: "Joan Martí Soler és un desenvolupador independent de Valls." },
                    groundingChunkIndices: [0],
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const registered = createWebSearchTool({ apiKey: "test-key", fetchImpl });
    const res = await registered.tool.execute(
      { query: '"Joan Martí Soler"' } as never,
      {} as never,
      {} as never,
    );
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(!text.includes("WARNING:"));
    assert.ok(text.includes("https://joanmarti.cat/"));
  });

  it("detectQueryDrift catches dropped unquoted proper nouns and site: filters", () => {
    const droppedSurname = detectQueryDrift("Joan Martí Soler", ["Joan Marti"]);
    assert.deepEqual(droppedSurname.missingConstraints, ["Soler"]);
    assert.equal(droppedSurname.noQueriesExecuted, false);

    const droppedSite = detectQueryDrift("site:github.com mguellsegarra", ["mguellsegarra"]);
    assert.deepEqual(droppedSite.missingConstraints, ["site:github.com"]);

    const matchedAccents = detectQueryDrift('"Joan Martí Soler"', ['"joan marti soler"']);
    assert.deepEqual(matchedAccents.missingConstraints, []);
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

  it("warns strongly on ungrounded responses and MAX_TOKENS truncation", async () => {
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
    assert.ok(text.includes("did not report any executed queries"));
    assert.ok(text.includes("NOT grounded in any web search sources"));
    assert.ok(text.includes("truncated at output token limit"));
  });

  it("marks 403/CAPTCHA responses as terminal BLOCKED without retrying or delegating", async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: "403 Forbidden: blocked by CAPTCHA challenge" } }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });

    const registered = createWebSearchTool({ apiKey: "test-key", fetchImpl });
    const res = await registered.tool.execute({ query: "vol bcn roma" } as never, {} as never, {} as never);
    assert.equal(res.isError, true);
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(text.includes("web_search BLOCKED"));
    assert.ok(text.includes("do not retry or delegate via spawn_task"));
  });
});
