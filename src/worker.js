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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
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
