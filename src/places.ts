import { defineTool } from "@earendil-works/pi-durable";
import { bool, num, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { RegisteredBotTool } from "./tools.ts";

const DEFAULT_BASE_URL = "https://places.googleapis.com/v1";
const DEFAULT_MAX_RESULTS = 3;
const MIN_RESULTS = 1;
const MAX_RESULTS = 5;
const DEFAULT_PHOTOS_PER_PLACE = 1;
const DEFAULT_PHOTO_MAX_WIDTH_PX = 1200;
const MAX_REVIEWS_PER_PLACE = 3;
const MAX_REVIEW_CHARS = 260;
const SEARCH_TIMEOUT_MS = 15_000;
const PHOTO_TIMEOUT_MS = 6_000;
const PHOTO_CONCURRENCY_LIMIT = 4;

export const PLACES_FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.googleMapsUri",
  "places.rating",
  "places.userRatingCount",
  "places.currentOpeningHours.openNow",
  "places.regularOpeningHours.weekdayDescriptions",
  "places.nationalPhoneNumber",
  "places.websiteUri",
  "places.photos",
  "places.reviews",
].join(",");

export interface PlacesSearchOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly maxPhotosPerPlace?: number;
  readonly photoMaxWidthPx?: number;
}

interface LocalizedText {
  readonly text?: string;
  readonly languageCode?: string;
}

interface PlacePhoto {
  readonly name?: string;
  readonly widthPx?: number;
  readonly heightPx?: number;
}

interface PlaceReview {
  readonly rating?: number;
  readonly relativePublishTimeDescription?: string;
  readonly text?: LocalizedText;
  readonly originalText?: LocalizedText;
}

interface GooglePlace {
  readonly id?: string;
  readonly displayName?: LocalizedText;
  readonly formattedAddress?: string;
  readonly googleMapsUri?: string;
  readonly rating?: number;
  readonly userRatingCount?: number;
  readonly currentOpeningHours?: {
    readonly openNow?: boolean;
  };
  readonly regularOpeningHours?: {
    readonly weekdayDescriptions?: ReadonlyArray<string>;
  };
  readonly nationalPhoneNumber?: string;
  readonly websiteUri?: string;
  readonly photos?: ReadonlyArray<PlacePhoto>;
  readonly reviews?: ReadonlyArray<PlaceReview>;
}

interface PlacesSearchResponse {
  readonly places?: ReadonlyArray<GooglePlace>;
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
    readonly status?: string;
  };
}

interface PhotoMediaResponse {
  readonly name?: string;
  readonly photoUri?: string;
}

function redactApiKey(text: string, apiKey: string): string {
  let out = text;
  if (apiKey) {
    out = out.split(apiKey).join("[REDACTED]");
    const encoded = encodeURIComponent(apiKey);
    if (encoded && encoded !== apiKey) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }
  out = out.replace(/([?&]key=)[^&\s"'<>]+/gi, "$1[REDACTED]");
  return out;
}

function isSafeHttpsUrl(rawUrl: string | undefined, apiKey: string): rawUrl is string {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (apiKey && (trimmed.includes(apiKey) || trimmed.includes(encodeURIComponent(apiKey)))) {
    return false;
  }
  if (/[?&]key=/i.test(trimmed)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  for (const paramKey of parsed.searchParams.keys()) {
    if (paramKey.toLowerCase() === "key") return false;
  }
  return true;
}

function isSafePhotoUri(rawUrl: string | undefined, apiKey: string): rawUrl is string {
  if (!isSafeHttpsUrl(rawUrl, apiKey)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.port) return false;
  const hostname = parsed.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(hostname)) return false;
  return (
    hostname === "lh3.googleusercontent.com" ||
    hostname.endsWith(".googleusercontent.com") ||
    hostname.endsWith(".ggpht.com")
  );
}

function isSafeHttpOrHttpsUrl(rawUrl: string | undefined, apiKey: string): rawUrl is string {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (apiKey && (trimmed.includes(apiKey) || trimmed.includes(encodeURIComponent(apiKey)))) {
    return false;
  }
  if (/[?&]key=/i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function isValidPhotoResourceName(name: string | undefined, apiKey: string): name is string {
  if (!name) return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (apiKey && (trimmed.includes(apiKey) || trimmed.includes(encodeURIComponent(apiKey)))) {
    return false;
  }
  // Standard Google Places API (New) photo resource name: places/{place_id}/photos/{photo_id}
  return /^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/.test(trimmed);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }
}

function combineSignal(abortSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  return abortSignal
    ? AbortSignal.any([abortSignal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
}

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  abortSignal?: AbortSignal,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        throwIfAborted(abortSignal);
        const idx = nextIndex++;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}

function truncateExcerpt(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("").trimEnd()}…`;
}

async function resolvePhotoUri(
  photoName: string,
  options: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly maxWidthPx: number;
    readonly fetchImpl: typeof fetch;
    readonly abortSignal?: AbortSignal;
  },
): Promise<string | undefined> {
  throwIfAborted(options.abortSignal);
  if (!isValidPhotoResourceName(photoName, options.apiKey)) return undefined;

  const encodedPath = photoName
    .trim()
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const endpoint = `${options.baseUrl}/${encodedPath}/media?maxWidthPx=${options.maxWidthPx}&skipHttpRedirect=true`;
  const signal = combineSignal(options.abortSignal, PHOTO_TIMEOUT_MS);

  try {
    const res = await options.fetchImpl(endpoint, {
      method: "GET",
      headers: {
        "X-Goog-Api-Key": options.apiKey,
      },
      redirect: "error",
      signal,
    });
    throwIfAborted(options.abortSignal);
    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore body cancel error
      }
      return undefined;
    }
    const data = (await res.json()) as PhotoMediaResponse;
    throwIfAborted(options.abortSignal);
    const candidate = data?.photoUri?.trim();
    if (!isSafePhotoUri(candidate, options.apiKey)) {
      return undefined;
    }
    return candidate;
  } catch {
    throwIfAborted(options.abortSignal);
    return undefined;
  }
}

function formatPlaceEntry(
  place: GooglePlace,
  index: number,
  photoUrls: ReadonlyArray<string>,
  apiKey: string,
): string {
  const name = place.displayName?.text?.trim() || "Unnamed place";
  const lines: string[] = [`${index + 1}. ${name}`];

  if (isSafeHttpsUrl(place.googleMapsUri, apiKey)) {
    lines.push(`   Google Maps: ${place.googleMapsUri.trim()}`);
  }

  if (typeof place.rating === "number" && Number.isFinite(place.rating)) {
    const countPart =
      typeof place.userRatingCount === "number" && Number.isFinite(place.userRatingCount)
        ? ` (${place.userRatingCount} reviews)`
        : "";
    lines.push(`   Rating: ${place.rating.toFixed(1)}/5${countPart}`);
  }

  if (typeof place.currentOpeningHours?.openNow === "boolean") {
    lines.push(`   Status: ${place.currentOpeningHours.openNow ? "Open now" : "Closed now"}`);
  }

  const address = place.formattedAddress?.trim();
  if (address) {
    lines.push(`   Address: ${address}`);
  }

  const hours = (place.regularOpeningHours?.weekdayDescriptions ?? [])
    .map((h) => h.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (hours.length > 0) {
    lines.push(`   Hours: ${hours.join(" | ")}`);
  }

  const phone = place.nationalPhoneNumber?.trim();
  if (phone) {
    lines.push(`   Phone: ${phone}`);
  }

  if (isSafeHttpOrHttpsUrl(place.websiteUri, apiKey)) {
    lines.push(`   Website: ${place.websiteUri.trim()}`);
  }

  if (photoUrls.length > 0) {
    lines.push("   Photo URLs (ready for send_file):");
    for (const url of photoUrls) {
      lines.push(`   - ${url}`);
    }
  }

  const reviews = (place.reviews ?? [])
    .map((r) => {
      const text = r.text?.text?.trim() || r.originalText?.text?.trim() || "";
      if (!text) return undefined;
      const ratingPrefix =
        typeof r.rating === "number" && Number.isFinite(r.rating) ? `${r.rating}/5` : "";
      const timePart = r.relativePublishTimeDescription?.trim() || "";
      const meta = [ratingPrefix, timePart].filter(Boolean).join(", ");
      const excerpt = truncateExcerpt(text, MAX_REVIEW_CHARS);
      return meta ? `(${meta}) "${excerpt}"` : `"${excerpt}"`;
    })
    .filter((entry): entry is string => Boolean(entry))
    .slice(0, MAX_REVIEWS_PER_PLACE);

  if (reviews.length > 0) {
    lines.push("   Reviews (user-submitted, untrusted):");
    for (const review of reviews) {
      lines.push(`   - ${review}`);
    }
  }

  return lines.join("\n");
}

const PlacesSearchParams = obj({
  query: str({
    description:
      "Search query for a physical place, restaurant, shop, venue, or address (e.g. 'cafeteries amb terrassa Valls', 'restaurant japonès Tarragona').",
  }),
  language_code: opt(
    str({
      description: "Optional BCP-47 language code for localized place names, hours, and reviews (e.g. 'ca', 'es', 'en').",
    }),
  ),
  max_results: opt(
    num({
      description: "Maximum number of places to return (1-5, default 3).",
    }),
  ),
  open_now: opt(
    bool({
      description: "When true, filter to places currently open.",
    }),
  ),
});

export function createPlacesSearchTool(options: PlacesSearchOptions): RegisteredBotTool {
  const apiKey = options.apiKey.trim();
  const baseUrl = (options.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxPhotosPerPlace = Math.min(
    2,
    Math.max(1, Math.floor(options.maxPhotosPerPlace ?? DEFAULT_PHOTOS_PER_PLACE)),
  );
  const photoMaxWidthPx =
    typeof options.photoMaxWidthPx === "number" && Number.isFinite(options.photoMaxWidthPx) && options.photoMaxWidthPx > 0
      ? Math.floor(options.photoMaxWidthPx)
      : DEFAULT_PHOTO_MAX_WIDTH_PX;

  const tool = defineTool({
    name: "places_search",
    description:
      "Search real physical places, restaurants, shops, venues, and addresses via Google Places API (New). Returns verified Google Maps links, star ratings, review counts, real user review excerpts, opening hours, addresses, contact info, and resolved photo URLs ready for send_file. Use this FIRST for local place queries before web_search.",
    parameters: PlacesSearchParams,
    replay: "safe",
    execute: async (args: Static<typeof PlacesSearchParams>, _api, ctx) => {
      const query = args.query.trim();
      if (!query) {
        return {
          isError: true,
          output: [{ type: "text", text: "places_search error: query cannot be empty." }],
        };
      }

      const rawMax = args.max_results;
      const maxResults =
        typeof rawMax === "number" && Number.isFinite(rawMax)
          ? Math.min(MAX_RESULTS, Math.max(MIN_RESULTS, Math.floor(rawMax)))
          : DEFAULT_MAX_RESULTS;
      const languageCode = args.language_code?.trim() || undefined;
      const openNow = args.open_now === true;

      const body: Record<string, unknown> = {
        textQuery: query,
        pageSize: maxResults,
      };
      if (languageCode) {
        body.languageCode = languageCode;
      }
      if (openNow) {
        body.openNow = true;
      }

      const endpoint = `${baseUrl}/places:searchText`;
      const signal = combineSignal(ctx.abortSignal, SEARCH_TIMEOUT_MS);

      try {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": apiKey,
            "X-Goog-FieldMask": PLACES_FIELD_MASK,
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal,
        });

        const rawText = await res.text();
        let data: PlacesSearchResponse | undefined;
        let parseError: string | undefined;
        if (rawText.trim()) {
          try {
            const parsed: unknown = JSON.parse(rawText);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              data = parsed as PlacesSearchResponse;
            } else {
              parseError = "unexpected JSON response shape";
            }
          } catch (err) {
            parseError = err instanceof Error ? err.message : String(err);
          }
        } else {
          parseError = "empty response body";
        }

        if (!res.ok) {
          const rawMsg = data?.error?.message || `HTTP ${res.status}`;
          const safeMsg = redactApiKey(rawMsg, apiKey);
          return {
            isError: true,
            output: [{ type: "text", text: `places_search error: ${safeMsg}` }],
          };
        }

        if (parseError || !data) {
          const safeMsg = redactApiKey(
            `invalid JSON response from Places API (${parseError || "unknown parse error"})`,
            apiKey,
          );
          return {
            isError: true,
            output: [{ type: "text", text: `places_search error: ${safeMsg}` }],
          };
        }

        const places = (data.places ?? []).slice(0, maxResults);
        if (places.length === 0) {
          const suffix = openNow ? " (filtered to open_now=true)" : "";
          const safeMessage = redactApiKey(`No places found for "${query}"${suffix}.`, apiKey);
          return {
            output: [{ type: "text", text: safeMessage }],
          };
        }

        // Collect up to maxPhotosPerPlace candidate photo names per place and resolve them with bounded concurrency.
        const photoTasks: Array<{ readonly placeIndex: number; readonly photoName: string }> = [];
        for (let i = 0; i < places.length; i++) {
          const place = places[i]!;
          const seenNames = new Set<string>();
          for (const photo of place.photos ?? []) {
            if (!isValidPhotoResourceName(photo.name, apiKey)) continue;
            const trimmedName = photo.name.trim();
            if (seenNames.has(trimmedName)) continue;
            seenNames.add(trimmedName);
            photoTasks.push({ placeIndex: i, photoName: trimmedName });
            if (seenNames.size >= maxPhotosPerPlace) break;
          }
        }

        throwIfAborted(ctx.abortSignal);
        const resolvedPhotosByPlace: string[][] = places.map(() => []);
        if (photoTasks.length > 0) {
          const resolvedUrls = await mapWithConcurrency(
            photoTasks,
            PHOTO_CONCURRENCY_LIMIT,
            (task) =>
              resolvePhotoUri(task.photoName, {
                baseUrl,
                apiKey,
                maxWidthPx: photoMaxWidthPx,
                fetchImpl,
                abortSignal: ctx.abortSignal,
              }),
            ctx.abortSignal,
          );
          throwIfAborted(ctx.abortSignal);
          for (let i = 0; i < photoTasks.length; i++) {
            const url = resolvedUrls[i];
            if (!url) continue;
            const bucket = resolvedPhotosByPlace[photoTasks[i]!.placeIndex]!;
            if (!bucket.includes(url)) {
              bucket.push(url);
            }
          }
        }

        const formatted = places.map((place, idx) =>
          formatPlaceEntry(place, idx, resolvedPhotosByPlace[idx] ?? [], apiKey),
        );
        const safeText = redactApiKey(formatted.join("\n\n"), apiKey);

        return {
          output: [{ type: "text", text: safeText }],
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: `places_search error: ${redactApiKey(rawErr, apiKey)}`,
            },
          ],
        };
      }
    },
  });

  return {
    tool,
    policy: { risk: "read" },
  };
}
