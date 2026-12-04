// Counts one view of /wishes/ per page load, like the blog's article view beacon.
// The page posts ?m (wish number), language, referrer host and utm_source to
// /api/wish-view once it is actually shown. Everything else is served as static assets.
//
// Dataset wishes_views: index1 = blob1 = wish number, blob2 = language,
// blob3 = source (referrer host without "www.", else "utm:<value>", else "direct").
// No IP, User-Agent or anything else about the visitor is stored.

const CRAWLER_PATTERN =
  /bot\b|bot\/|crawl|spider|slurp|preview|monitor|uptime|lighthouse|headless|curl\/|wget\/|python-|go-http-client|okhttp|whatsapp|facebookexternalhit|telegram|skype|slack|validator/i;
const HOST_PATTERN = /^[a-z0-9][a-z0-9.-]{0,95}$/;
const UTM_PATTERN = /^[a-z0-9._-]{1,64}$/;

export function parseWishView(request, form) {
  const userAgent = request.headers.get("User-Agent") ?? "";
  if (userAgent === "" || CRAWLER_PATTERN.test(userAgent)) return null;

  const origin = request.headers.get("Origin");
  const sameOrigin = origin
    ? origin === new URL(request.url).origin
    : request.headers.get("Sec-Fetch-Site") === "same-origin";
  if (!sameOrigin) return null;

  const value = (name) => {
    const field = form.get(name);
    return typeof field === "string" ? field.trim().toLowerCase() : "";
  };
  const m = value("m"), lang = value("lang"), ref = value("ref"), utm = value("utm");
  if (!/^[1-9][0-9]{0,2}$/.test(m)) return null;
  if (lang !== "en" && lang !== "nl") return null;
  if (ref && !HOST_PATTERN.test(ref)) return null;
  if (utm && !UTM_PATTERN.test(utm)) return null;
  const source = ref ? ref.replace(/^www\./, "") : utm ? "utm:" + utm : "direct";
  return { m, lang, source };
}

const MAX_DAYS = 90; // Analytics Engine keeps data for 3 months
const STATS_TTL_SECONDS = 3600;

/** Views per wish, language and source over the last `days` days, most-viewed wish first.
 * Counts are sum(_sample_interval), so they stay right if Analytics Engine samples. */
async function wishStats(accountId, apiToken, days, externalOnly) {
  const sql = `
    SELECT blob1 AS m, blob2 AS lang, blob3 AS source, sum(_sample_interval) AS views
    FROM wishes_views
    WHERE timestamp > NOW() - INTERVAL '${days}' DAY
    GROUP BY m, lang, source`;
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiToken}` },
    body: sql,
  });
  if (!res.ok) throw new Error(`Analytics Engine SQL responded ${res.status}: ${await res.text()}`);
  const { data } = await res.json();

  const wishes = new Map(), sources = new Map();
  let total = 0;
  for (const row of data) {
    // Same as the blog: ?source=external drops "direct" and the user's own sites.
    if (externalOnly && (row.source === "direct" || row.source.includes("koorevaar"))) continue;
    const views = Number(row.views);
    total += views;
    const w = wishes.get(row.m) ?? { m: Number(row.m), views: 0, languages: {} };
    w.views += views;
    w.languages[row.lang] = (w.languages[row.lang] ?? 0) + views;
    wishes.set(row.m, w);
    sources.set(row.source, (sources.get(row.source) ?? 0) + views);
  }
  return {
    total,
    wishes: [...wishes.values()].sort((a, b) => b.views - a.views || a.m - b.m),
    sources: [...sources].map(([source, views]) => ({ source, views })).sort((a, b) => b.views - a.views || a.source.localeCompare(b.source)),
  };
}

// GET /wishes-stats.json?days=1..90 (default 30)&source=external. Cached for an hour per colo per variant,
// like the blog's /referrers.json. Public and unauthenticated, like that one: aggregate counts only.
async function statsResponse(request, env, ctx) {
  const url = new URL(request.url);
  const days = Math.min(MAX_DAYS, Math.max(1, Math.floor(Number(url.searchParams.get("days") ?? 30)) || 30));
  const externalOnly = url.searchParams.get("source") === "external";
  const cacheUrl = new URL("/wishes-stats.json", url.origin);
  cacheUrl.searchParams.set("days", String(days));
  if (externalOnly) cacheUrl.searchParams.set("source", "external");
  const cacheKey = new Request(cacheUrl.toString());
  const cached = await caches.default.match(cacheKey);
  if (cached) return cached;

  let stats = { total: 0, wishes: [], sources: [] };
  if (env.CF_ACCOUNT_ID && env.CF_ANALYTICS_TOKEN) {
    try {
      stats = await wishStats(env.CF_ACCOUNT_ID, env.CF_ANALYTICS_TOKEN, days, externalOnly);
    } catch (err) {
      console.error("wishes stats", err);
      return Response.json({ days, ...stats }, { headers: { "Cache-Control": "no-store" } });
    }
  }
  const response = Response.json({ days, ...stats }, { headers: { "Cache-Control": `public, max-age=${STATS_TTL_SECONDS}` } });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/wishes-stats.json" && request.method === "GET") return statsResponse(request, env, ctx);
    if (url.pathname !== "/api/wish-view") return env.ASSETS.fetch(request);
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

    // Over the per-IP limit or an invalid beacon: answer 204 like a counted one, so nothing can be probed.
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const { success } = await env.VIEW_RATE_LIMITER.limit({ key: ip });
    if (success) {
      let view = null;
      try { view = parseWishView(request, await request.formData()); } catch (e) {}
      if (view) env.WISH_VIEWS.writeDataPoint({ indexes: [view.m], blobs: [view.m, view.lang, view.source] });
    }
    return new Response(null, { status: 204 });
  },
};
