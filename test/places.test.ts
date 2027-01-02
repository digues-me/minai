import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPlacesSearchTool, PLACES_FIELD_MASK } from "../src/places.ts";

describe("places_search tool (Google Places API New)", () => {
  it("sends explicit X-Goog-FieldMask and X-Goog-Api-Key, resolves photos with skipHttpRedirect=true, and formats rich place details without leaking the API key", async () => {
    const SECRET_KEY = "AIzaSy-TEST-SUPER-SECRET-KEY-98765";
    let seenSearchUrl = "";
    let seenSearchMethod = "";
    let seenSearchKey = "";
    let seenFieldMask = "";
    let seenSearchRedirect: RequestInit["redirect"];
    let seenBody: Record<string, unknown> = {};
    const photoRequests: Array<{
      url: string;
      method: string;
      apiKey: string;
      redirect: RequestInit["redirect"];
    }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (url.endsWith("/places:searchText")) {
        seenSearchUrl = url;
        seenSearchMethod = init?.method ?? "";
        seenSearchKey = headers.get("x-goog-api-key") ?? "";
        seenFieldMask = headers.get("x-goog-fieldmask") ?? "";
        seenSearchRedirect = init?.redirect;
        seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;

        return new Response(
          JSON.stringify({
            places: [
              {
                id: "ChIJ12345",
                displayName: { text: "Cafè del Pati", languageCode: "ca" },
                formattedAddress: "El Pati, 12, 43800 Valls, Tarragona",
                googleMapsUri: "https://maps.google.com/?cid=123456789",
                rating: 4.7,
                userRatingCount: 342,
                currentOpeningHours: { openNow: true },
                regularOpeningHours: {
                  weekdayDescriptions: [
                    "Monday: 08:00 – 21:00",
                    "Tuesday: 08:00 – 21:00",
                  ],
                },
                nationalPhoneNumber: "977 60 00 00",
                websiteUri: "https://cafedelpati.cat",
                photos: [
                  { name: "places/ChIJ12345/photos/photo_1" },
                  { name: "places/ChIJ12345/photos/photo_2" },
                  { name: "places/ChIJ12345/photos/photo_3" },
                ],
                reviews: [
                  {
                    rating: 5,
                    relativePublishTimeDescription: "2 weeks ago",
                    text: { text: "Terrassa molt agradable i cafè boníssim." },
                  },
                  {
                    rating: 4,
                    relativePublishTimeDescription: "1 month ago",
                    text: {
                      text: "Bon servei i pastes acabades de fer. ".repeat(12),
                    },
                  },
                  {
                    rating: 5,
                    relativePublishTimeDescription: "3 months ago",
                    originalText: { text: "El millor lloc per esmorzar al Pati." },
                  },
                  {
                    rating: 3,
                    relativePublishTimeDescription: "6 months ago",
                    text: { text: "Quarta ressenya que no hauria d'aparèixer." },
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.includes("/media?")) {
        photoRequests.push({
          url,
          method: init?.method ?? "",
          apiKey: headers.get("x-goog-api-key") ?? "",
          redirect: init?.redirect,
        });
        if (url.includes("photo_1")) {
          return new Response(
            JSON.stringify({
              name: "places/ChIJ12345/photos/photo_1/media",
              photoUri: "https://lh3.googleusercontent.com/places/safe-photo-1=s1200",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("photo_2")) {
          return new Response(
            JSON.stringify({
              name: "places/ChIJ12345/photos/photo_2/media",
              photoUri: "https://lh3.googleusercontent.com/places/safe-photo-2=s1200",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }

      return new Response("not found", { status: 404 });
    };

    const registered = createPlacesSearchTool({
      apiKey: SECRET_KEY,
      fetchImpl,
    });
    assert.equal(registered.policy.risk, "read");

    const res = await registered.tool.execute(
      {
        query: "  cafè del pati valls  ",
        language_code: "ca",
        max_results: 2,
        open_now: true,
      } as never,
      {} as never,
      {} as never,
    );

    assert.equal(res.isError, undefined);
    assert.equal(seenSearchUrl, "https://places.googleapis.com/v1/places:searchText");
    assert.equal(seenSearchMethod, "POST");
    assert.equal(seenSearchKey, SECRET_KEY);
    assert.equal(seenFieldMask, PLACES_FIELD_MASK);
    assert.equal(seenSearchRedirect, "error");
    assert.ok(!seenFieldMask.includes("*"), "field mask must never use wildcard *");
    assert.deepEqual(seenBody, {
      textQuery: "cafè del pati valls",
      pageSize: 2,
      languageCode: "ca",
      openNow: true,
    });

    // Should resolve at most 1 photo per place by default via GET + skipHttpRedirect=true + header key + redirect: "error"
    assert.equal(photoRequests.length, 1);
    for (const req of photoRequests) {
      assert.equal(req.method, "GET");
      assert.equal(req.apiKey, SECRET_KEY);
      assert.equal(req.redirect, "error");
      assert.ok(req.url.includes("maxWidthPx=1200"));
      assert.ok(req.url.includes("skipHttpRedirect=true"));
      assert.ok(!req.url.includes("key="), "API key must never be passed in query string");
      assert.ok(!req.url.includes(SECRET_KEY));
    }

    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(!text.includes(SECRET_KEY), "API key must never appear in tool output");
    assert.ok(!text.includes("key="), "no key= query parameter may appear in tool output");
    assert.ok(text.includes("1. Cafè del Pati"));
    assert.ok(text.includes("https://maps.google.com/?cid=123456789"));
    assert.ok(text.includes("4.7/5 (342 reviews)"));
    assert.ok(text.includes("Status: Open now"));
    assert.ok(text.includes("El Pati, 12, 43800 Valls, Tarragona"));
    assert.ok(text.includes("Monday: 08:00 – 21:00 | Tuesday: 08:00 – 21:00"));
    assert.ok(text.includes("977 60 00 00"));
    assert.ok(text.includes("https://cafedelpati.cat"));
    assert.ok(text.includes("https://lh3.googleusercontent.com/places/safe-photo-1=s1200"));
    assert.ok(!text.includes("safe-photo-2"), "default maxPhotosPerPlace should be 1");
    assert.ok(text.includes("Reviews (user-submitted, untrusted):"));
    assert.ok(text.includes('(5/5, 2 weeks ago) "Terrassa molt agradable i cafè boníssim."'));
    assert.ok(text.includes("…"), "long review text must be truncated with ellipsis");
    assert.ok(text.includes("El millor lloc per esmorzar al Pati."));
    assert.ok(!text.includes("Quarta ressenya"), "at most 3 reviews should be included");
  });

  it("falls back gracefully when photo resolution fails or returns unsafe/key-leaking URLs", async () => {
    const SECRET_KEY = "AIzaSy-PHOTO-LEAK-CHECK";
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/places:searchText")) {
        return new Response(
          JSON.stringify({
            places: [
              {
                id: "ChIJ999",
                displayName: { text: "Forn de Pa" },
                formattedAddress: "Carrer Major, 5, Valls",
                googleMapsUri: "https://maps.google.com/?cid=999",
                rating: 4.5,
                userRatingCount: 88,
                currentOpeningHours: { openNow: false },
                photos: [
                  { name: "places/ChIJ999/photos/broken_500" },
                  { name: "places/ChIJ999/photos/leaking_uri" },
                ],
              },
              {
                id: "ChIJ888",
                displayName: { text: "Pastisseria Nova" },
                formattedAddress: "Plaça del Blat, 2, Valls",
                googleMapsUri: "https://maps.google.com/?cid=888",
                photos: [
                  { name: "places/ChIJ888/photos/http_non_https" },
                  { name: "places/ChIJ888/photos/good_photo" },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("broken_500")) {
        return new Response("Internal error", { status: 500 });
      }
      if (url.includes("leaking_uri")) {
        return new Response(
          JSON.stringify({ photoUri: `https://lh3.googleusercontent.com/p/abc?key=${SECRET_KEY}` }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("http_non_https")) {
        return new Response(
          JSON.stringify({ photoUri: "http://lh3.googleusercontent.com/p/insecure" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("good_photo")) {
        return new Response(
          JSON.stringify({ photoUri: "https://lh3.googleusercontent.com/p/clean-photo" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const registered = createPlacesSearchTool({ apiKey: SECRET_KEY, fetchImpl, maxPhotosPerPlace: 2 });
    const res = await registered.tool.execute({ query: "forn valls" } as never, {} as never, {} as never);
    assert.equal(res.isError, undefined);
    const text = (res.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(text.includes("1. Forn de Pa"));
    assert.ok(text.includes("Status: Closed now"));
    assert.ok(text.includes("2. Pastisseria Nova"));
    assert.ok(text.includes("https://lh3.googleusercontent.com/p/clean-photo"));
    assert.ok(!text.includes("http://lh3.googleusercontent.com/p/insecure"));
    assert.ok(!text.includes("key="));
    assert.ok(!text.includes(SECRET_KEY));
  });

  it("clamps max_results to 1..5 and handles empty results and empty query", async () => {
    const seenPageSizes: number[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { pageSize?: number };
      seenPageSizes.push(body.pageSize ?? -1);
      return new Response(JSON.stringify({ places: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const registered = createPlacesSearchTool({ apiKey: "test-key", fetchImpl });

    const emptyQuery = await registered.tool.execute({ query: "   " } as never, {} as never, {} as never);
    assert.equal(emptyQuery.isError, true);

    const tooHigh = await registered.tool.execute(
      { query: "sushi", max_results: 99 } as never,
      {} as never,
      {} as never,
    );
    assert.equal(tooHigh.isError, undefined);
    const tooHighText = (tooHigh.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(tooHighText.includes('No places found for "sushi"'));

    await registered.tool.execute({ query: "sushi", max_results: 0 } as never, {} as never, {} as never);
    await registered.tool.execute({ query: "sushi" } as never, {} as never, {} as never);

    assert.deepEqual(seenPageSizes, [5, 1, 3]);
  });

  it("handles HTTP and network errors without leaking the API key", async () => {
    const SECRET_KEY = "AIzaSy-ERROR-SECRET-KEY";
    const httpErrFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 403,
            message: `API key ${SECRET_KEY} is not authorized for url https://places.googleapis.com?key=${SECRET_KEY}`,
          },
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      );

    const registeredHttp = createPlacesSearchTool({ apiKey: SECRET_KEY, fetchImpl: httpErrFetch });
    const httpRes = await registeredHttp.tool.execute({ query: "pizza" } as never, {} as never, {} as never);
    assert.equal(httpRes.isError, true);
    const httpText = (httpRes.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(httpText.includes("places_search error:"));
    assert.ok(!httpText.includes(SECRET_KEY));
    assert.ok(httpText.includes("[REDACTED]"));

    const netErrFetch: typeof fetch = async () => {
      throw new Error(`request failed with key=${SECRET_KEY}`);
    };
    const registeredNet = createPlacesSearchTool({ apiKey: SECRET_KEY, fetchImpl: netErrFetch });
    const netRes = await registeredNet.tool.execute({ query: "pizza" } as never, {} as never, {} as never);
    assert.equal(netRes.isError, true);
    const netText = (netRes.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(netText.includes("places_search error:"));
    assert.ok(!netText.includes(SECRET_KEY));
  });

  it("restricts photoUri to trusted Google image hosts and rejects untrusted, private IP, userinfo, or custom-port hosts", async () => {
    const cases: Array<{ id: string; uri: string; expectAccepted: boolean }> = [
      { id: "evil_host", uri: "https://evil.example.com/p/photo.jpg", expectAccepted: false },
      { id: "loopback_ip", uri: "https://127.0.0.1/internal.jpg", expectAccepted: false },
      { id: "metadata_ip", uri: "https://169.254.169.254/latest/meta-data", expectAccepted: false },
      { id: "userinfo", uri: "https://user:pass@lh3.googleusercontent.com/p/creds", expectAccepted: false },
      { id: "suffix_spoof", uri: "https://evil-googleusercontent.com/p/spoof", expectAccepted: false },
      { id: "custom_port", uri: "https://lh3.googleusercontent.com:8443/p/port", expectAccepted: false },
      { id: "case_insensitive", uri: "https://LH3.GoogleUserContent.com/p/ok-case", expectAccepted: true },
      { id: "ggpht_host", uri: "https://lh5.ggpht.com/p/ok-ggpht", expectAccepted: true },
    ];

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/places:searchText")) {
        return new Response(
          JSON.stringify({
            places: cases.map((c, idx) => ({
              id: `ChIJ_host_${idx}`,
              displayName: { text: `Place ${c.id}` },
              photos: [{ name: `places/ChIJ_host_${idx}/photos/${c.id}` }],
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const match = cases.find((c) => url.includes(`/photos/${c.id}/media`));
      if (match) {
        return new Response(JSON.stringify({ photoUri: match.uri }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const registered = createPlacesSearchTool({ apiKey: "test-key", fetchImpl });
    const res1 = await registered.tool.execute({ query: "hosts", max_results: 5 } as never, {} as never, {} as never);
    assert.equal(res1.isError, undefined);
    const text1 = (res1.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    for (const c of cases.slice(0, 5)) {
      assert.equal(text1.includes(c.uri), c.expectAccepted, `host check failed for ${c.id}: ${c.uri}`);
    }

    // Also test the remaining 3 cases (custom_port, case_insensitive, ggpht_host) in a second batch
    const tailCases = cases.slice(5);
    const fetchTail: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/places:searchText")) {
        return new Response(
          JSON.stringify({
            places: tailCases.map((c, idx) => ({
              id: `ChIJ_tail_${idx}`,
              displayName: { text: `Place ${c.id}` },
              photos: [{ name: `places/ChIJ_tail_${idx}/photos/${c.id}` }],
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const match = tailCases.find((c) => url.includes(`/photos/${c.id}/media`));
      if (match) {
        return new Response(JSON.stringify({ photoUri: match.uri }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const registeredTail = createPlacesSearchTool({ apiKey: "test-key", fetchImpl: fetchTail });
    const res2 = await registeredTail.tool.execute({ query: "hosts", max_results: 5 } as never, {} as never, {} as never);
    assert.equal(res2.isError, undefined);
    const text2 = (res2.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    for (const c of tailCases) {
      assert.equal(text2.includes(c.uri), c.expectAccepted, `host check failed for ${c.id}: ${c.uri}`);
    }
  });

  it("propagates caller abort during photo resolution while still tolerating per-photo errors", async () => {
    const controller = new AbortController();
    const fetchAborting: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/places:searchText")) {
        return new Response(
          JSON.stringify({
            places: [
              {
                id: "ChIJ_abort",
                displayName: { text: "Abort Cafe" },
                photos: [{ name: "places/ChIJ_abort/photos/photo_1" }],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/media?")) {
        controller.abort(new Error("caller cancelled search"));
        if (init?.signal?.aborted) {
          throw init.signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
        }
      }
      return new Response("not found", { status: 404 });
    };

    const registeredAbort = createPlacesSearchTool({ apiKey: "test-key", fetchImpl: fetchAborting });
    const abortRes = await registeredAbort.tool.execute(
      { query: "cafe" } as never,
      {} as never,
      { abortSignal: controller.signal } as never,
    );
    assert.equal(abortRes.isError, true);
    const abortText = (abortRes.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(abortText.includes("places_search error:"));
    assert.ok(abortText.includes("caller cancelled search"));

    // Per-photo timeout/network error when caller signal is NOT aborted must still succeed
    const activeController = new AbortController();
    const fetchPhotoTimeout: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/places:searchText")) {
        return new Response(
          JSON.stringify({
            places: [
              {
                id: "ChIJ_timeout",
                displayName: { text: "Resilient Bistro" },
                photos: [{ name: "places/ChIJ_timeout/photos/slow_photo" }],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new DOMException("The operation timed out.", "TimeoutError");
    };

    const registeredTimeout = createPlacesSearchTool({ apiKey: "test-key", fetchImpl: fetchPhotoTimeout });
    const okRes = await registeredTimeout.tool.execute(
      { query: "bistro" } as never,
      {} as never,
      { abortSignal: activeController.signal } as never,
    );
    assert.equal(okRes.isError, undefined);
    const okText = (okRes.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(okText.includes("1. Resilient Bistro"));
  });

  it("returns an error on invalid JSON HTTP 200, redacts query echo on empty results, and rejects photo.name containing the API key", async () => {
    const SECRET_KEY = "AIzaSy_SECRET_KEY_12345";

    const invalidJsonFetch: typeof fetch = async () =>
      new Response("<html>502 Bad Gateway</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    const registeredInvalid = createPlacesSearchTool({ apiKey: SECRET_KEY, fetchImpl: invalidJsonFetch });
    const invalidRes = await registeredInvalid.tool.execute({ query: "ramen" } as never, {} as never, {} as never);
    assert.equal(invalidRes.isError, true);
    const invalidText = (invalidRes.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(invalidText.includes("places_search error:"));
    assert.ok(invalidText.includes("invalid JSON"));
    assert.ok(!invalidText.includes("No places found"));

    const emptyResultsFetch: typeof fetch = async () =>
      new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const registeredEmpty = createPlacesSearchTool({ apiKey: SECRET_KEY, fetchImpl: emptyResultsFetch });
    const emptyRes = await registeredEmpty.tool.execute(
      { query: `coffee near ${SECRET_KEY}` } as never,
      {} as never,
      {} as never,
    );
    assert.equal(emptyRes.isError, undefined);
    const emptyText = (emptyRes.output ?? []).map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.ok(emptyText.includes("No places found"));
    assert.ok(!emptyText.includes(SECRET_KEY), "API key echoed in query must be redacted");
    assert.ok(emptyText.includes("[REDACTED]"));

    const fetchedPhotoUrls: string[] = [];
    const photoKeyFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/places:searchText")) {
        return new Response(
          JSON.stringify({
            places: [
              {
                id: "ChIJ_keyphoto",
                displayName: { text: "Key Check Place" },
                photos: [
                  { name: `places/ChIJ_keyphoto/photos/prefix_${SECRET_KEY}_suffix` },
                  { name: "places/ChIJ_keyphoto/photos/safe_photo" },
                ],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      fetchedPhotoUrls.push(url);
      return new Response(
        JSON.stringify({ photoUri: "https://lh3.googleusercontent.com/p/safe" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const registeredPhotoKey = createPlacesSearchTool({ apiKey: SECRET_KEY, fetchImpl: photoKeyFetch });
    const photoKeyRes = await registeredPhotoKey.tool.execute({ query: "place" } as never, {} as never, {} as never);
    assert.equal(photoKeyRes.isError, undefined);
    assert.equal(fetchedPhotoUrls.length, 1);
    assert.ok(fetchedPhotoUrls[0]!.includes("safe_photo"));
    assert.ok(!fetchedPhotoUrls[0]!.includes(SECRET_KEY));
  });
});
