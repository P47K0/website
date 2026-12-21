/**
 * Main site worker: serves the static assets in public/ (unchanged) and adds a
 * small no-captcha "human visitor" counter on top of Cloudflare Web Analytics.
 *
 * - POST /api/visit         verify an invisible Turnstile token, record one
 *                            human visit per (UTC day, visitor hash).
 * - GET  /api/visit-stats   public aggregate counts for the homepage stat tile.
 * - GET  /api/blog-count    published blog article count, proxied server-side
 *                            from blog-api-proxy (see handleBlogCount below).
 * - GET  /api/feed-subscribers  estimated RSS subscriber count of the blog,
 *                            proxied server-side from blog-ui-worker (see
 *                            handleFeedSubscribers below).
 * - GET  /api/most-viewed-article  most-viewed published blog article, for a
 *                            homepage link to it, proxied server-side from
 *                            blog-api-proxy (see handleMostViewedArticle
 *                            below).
 * - GET  /api/backlog       public subset of the private GitHub Projects
 *                            backlog board (see handleBacklog below).
 * - POST /api/lab-access    forwards a "Request Login" email address to the
 *                            contact worker via service binding (see
 *                            handleLabAccess below).
 * - POST /api/assistant-usage  records one "Ask about Patrick" chat use in
 *                            the shared demo_executions table (text-analysis
 *                            D1 database) that the other AI demos also log
 *                            to. Called by assistant-widget.js only after a
 *                            real answer comes back -- not on every attempt.
 * - POST /api/music-usage   records one Generate or download press on /music/
 *                            in the same demo_executions table (demo_name
 *                            "music-generator"; feature generate,
 *                            download-mp3, download-wav, share or video).
 * - GET  /api/ai-messages-count  total "Ask about Patrick" messages sent,
 *                            counted from the same demo_executions rows.
 * - GET  /api/embeddings-count   total embeddings backing the assistant's
 *                            retrieval, proxied server-side from
 *                            assistant-worker's internal endpoint (see
 *                            handleEmbeddingsCount below) -- not meant to be
 *                            called directly from the browser.
 * - GET  /api/recent-answers    last few real "Ask about Patrick" answers,
 *                            proxied server-side from assistant-worker's
 *                            internal endpoint (see handleRecentAnswers
 *                            below) -- not meant to be called directly from
 *                            the browser.
 * - POST /api/wish-view     counts one view of /wishes/ (wish number, language,
 *                            referrer host) in Analytics Engine dataset
 *                            wishes_views (binding WISH_VIEWS), like the blog's
 *                            article view beacon: crawlers, link previews and
 *                            cross-origin posts are ignored. Always 204.
 * - GET  /wishes-stats.json public aggregate views per wish/language/source,
 *                            ?days=1..90 and ?source=external; cached 1 h.
 *                            Needs secrets CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN
 *                            (Account Analytics: Read), else empty.
 * - /go/sitemap-index       honeypot: never linked visibly, disallowed in
 *                            robots.txt; anything that requests it gets logged
 *                            separately and excluded from the human count.
 */

// Backlog board this site pulls from — a personal (user-owned) GitHub
// Projects v2 board, not an org. Not secret, just config.
const BACKLOG_OWNER = "P47K0";
const BACKLOG_PROJECT_NUMBER = 1;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/visit" && request.method === "POST") {
      return handleVisit(request, env);
    }
    if (url.pathname === "/api/visit-stats" && request.method === "GET") {
      return handleVisitStats(env);
    }
    if (url.pathname === "/api/blog-count" && request.method === "GET") {
      return handleBlogCount(env);
    }
    if (url.pathname === "/api/feed-subscribers" && request.method === "GET") {
      return handleFeedSubscribers();
    }
    if (url.pathname === "/api/most-viewed-article" && request.method === "GET") {
      return handleMostViewedArticle(env);
    }
    if (url.pathname === "/api/backlog" && request.method === "GET") {
      return handleBacklog(env);
    }
    if (url.pathname === "/api/lab-access" && request.method === "POST") {
      return handleLabAccess(request, env);
    }
    if (url.pathname === "/api/assistant-usage" && request.method === "POST") {
      return handleAssistantUsage(request, env);
    }
    if (url.pathname === "/api/music-usage" && request.method === "POST") {
      return handleMusicUsage(request, env);
    }
    if (url.pathname === "/api/ai-messages-count" && request.method === "GET") {
      return handleAiMessagesCount(env);
    }
    if (url.pathname === "/api/embeddings-count" && request.method === "GET") {
      return handleEmbeddingsCount(env);
    }
    if (url.pathname === "/api/recent-answers" && request.method === "GET") {
      return handleRecentAnswers(env);
    }
    if (url.pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
      return handleHome(request, env);
    }
    if (url.pathname === "/api/wish-view" && request.method === "POST") {
      return handleWishView(request, env);
    }
    if (url.pathname === "/wishes-stats.json" && request.method === "GET") {
      return handleWishStats(request, env, ctx);
    }
    if (url.pathname === "/go/sitemap-index") {
      return handleHoneypot(request, env);
    }

    return env.ASSETS.fetch(request);
  }
};

// Free alternative to Cloudflare's "Markdown for Agents" (Pro plan only): an
// agent asking for the homepage with Accept: text/markdown gets llms-full.txt,
// the CI-checked Markdown export of this same page. Browsers never send
// text/markdown, so they get index.html as before. Both variants carry
// Vary: Accept so a cache can't serve one in place of the other.
async function handleHome(request, env) {
  const accept = (request.headers.get("Accept") || "").toLowerCase();
  if (accept.includes("text/markdown")) {
    const asset = await env.ASSETS.fetch(new Request(new URL("/llms-full.txt", request.url), { method: request.method }));
    const response = new Response(asset.body, asset);
    response.headers.set("Content-Type", "text/markdown; charset=utf-8");
    response.headers.delete("X-Robots-Tag");
    response.headers.set("Vary", "Accept");
    return response;
  }
  const asset = await env.ASSETS.fetch(request);
  const response = new Response(asset.body, asset);
  response.headers.append("Vary", "Accept");
  return response;
}

async function handleVisit(request, env) {
  try {
    const { token } = await request.json();
    if (!token || typeof token !== "string") {
      return Response.json({ ok: false }, { status: 400 });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "0.0.0.0";

    const verifyRes = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        secret: env.TURNSTILE_SECRET_KEY,
        response: token,
        remoteip: ip
      })
    });
    const verify = await verifyRes.json();
    if (!verify.success) {
      return Response.json({ ok: false }, { status: 403 });
    }

    const ua = request.headers.get("User-Agent") || "";
    const { day, hash } = await dailyVisitorHash(ip, ua, env.VISITOR_HASH_SALT);

    await env.DB.prepare(
      `INSERT OR IGNORE INTO human_visits (visit_day, visitor_hash, first_seen_at)
       VALUES (?, ?, ?)`
    ).bind(day, hash, new Date().toISOString()).run();

    return Response.json({ ok: true });
  } catch (err) {
    console.error("visit error:", err.message);
    return Response.json({ ok: false }, { status: 500 });
  }
}

async function handleVisitStats(env) {
  const monthPrefix = new Date().toISOString().slice(0, 7); // 'YYYY-MM'
  try {
    const [monthRow, allTimeRow] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(DISTINCT visitor_hash) AS n FROM human_visits WHERE visit_day LIKE ?`
      ).bind(`${monthPrefix}-%`).first(),
      env.DB.prepare(`SELECT COUNT(DISTINCT visitor_hash) AS n FROM human_visits`).first()
    ]);
    return Response.json(
      { thisMonth: monthRow?.n ?? 0, allTime: allTimeRow?.n ?? 0 },
      { headers: { "Cache-Control": "public, max-age=60" } }
    );
  } catch (err) {
    console.error("stats error:", err.message);
    return Response.json({ thisMonth: 0, allTime: 0 });
  }
}

// Published blog article count for the homepage stat tile. blog-api-proxy's
// /articles response is public (no key needed from the caller) but its CORS
// allow-list is locked to blog.koorevaar.com, so the browser can't call it
// directly from this site — this fetch happens server-to-server instead,
// where CORS doesn't apply, and hands the client just the count.
async function handleBlogCount(env) {
  try {
    // Dedicated count endpoint, added on blog-api-proxy's side specifically
    // so this no longer has to fetch every article just to read .length.
    // Public and key-free like /articles -- api-proxy attaches its own API
    // key server-side, nothing needed from here.
    const res = await fetch("https://blog-api-proxy.pkoorevaar.workers.dev/articles/count");
    if (!res.ok) throw new Error(`blog-api-proxy responded ${res.status}`);
    const data = await res.json();
    return Response.json(
      { count: typeof data.count === "number" ? data.count : 0 },
      { headers: { "Cache-Control": "public, max-age=300" } }
    );
  } catch (err) {
    console.error("blog-count error:", err.message);
    return Response.json({ count: 0 });
  }
}

// Estimated RSS subscriber count of the blog: blog-ui-worker derives it from
// who polls /feed.xml (hosted readers report their subscriber count in the
// User-Agent) and caches it for an hour. Server-to-server like
// handleBlogCount; 0 on any failure, which keeps the tile hidden.
async function handleFeedSubscribers() {
  try {
    const res = await fetch("https://blog.koorevaar.com/feed-subscribers.json");
    if (!res.ok) throw new Error(`blog-ui-worker responded ${res.status}`);
    const data = await res.json();
    return Response.json(
      { count: typeof data.count === "number" ? data.count : 0 },
      { headers: { "Cache-Control": "public, max-age=300" } }
    );
  } catch (err) {
    console.error("feed-subscribers error:", err.message);
    return Response.json({ count: 0 });
  }
}

// Most-viewed published blog article, for a homepage link to its detail
// page. Same trust level and call shape as handleBlogCount above -- public,
// key-free endpoint, CORS-locked to blog.koorevaar.com on api-proxy's side,
// so this fetch happens server-to-server. blog-api-proxy responds 204 with
// no body until the first twice-daily view-count sync runs after deploy --
// that's "nothing to show" rather than an error, so it's passed straight
// through rather than logged/retried.
async function handleMostViewedArticle(env) {
  try {
    const res = await fetch("https://blog-api-proxy.pkoorevaar.workers.dev/articles/most-viewed");
    if (res.status === 204) return new Response(null, { status: 204 });
    if (!res.ok) throw new Error(`blog-api-proxy responded ${res.status}`);
    const data = await res.json();
    if (!data.slug) return new Response(null, { status: 204 });
    return Response.json(
      {
        slug: data.slug,
        title: data.title,
        summary: data.summary,
        viewCount: typeof data.viewCount === "number" ? data.viewCount : 0,
        // Only ever an https URL; anything else is dropped rather than
        // handed to the homepage as an <img src>.
        coverImageUrl:
          typeof data.coverImageUrl === "string" && data.coverImageUrl.startsWith("https://")
            ? data.coverImageUrl
            : null
      },
      { headers: { "Cache-Control": "public, max-age=300" } }
    );
  } catch (err) {
    console.error("most-viewed-article error:", err.message);
    return new Response(null, { status: 204 });
  }
}

// Public subset of the private GitHub Projects backlog board. The board is
// private, so this fetch has to happen server-side with a token — items are
// hidden unless explicitly marked Visibility = "Private"; blank/other values
// are shown (the board's own default is public).
//
// GitHub's ProjectV2 `items` connection has no server-side filter argument —
// it only supports pagination/orderBy — so every item always comes back and
// exclusion has to happen below, after the fetch. `fieldValueByName` asks
// GitHub directly for the two named fields we care about (instead of listing
// every fieldValue and matching names ourselves), so the field name here
// must exactly match the board's actual field name.
async function handleBacklog(env) {
  const query = `
    query($owner: String!, $number: Int!) {
      user(login: $owner) {
        projectV2(number: $number) {
          items(first: 100) {
            nodes {
              createdAt
              content {
                ... on DraftIssue { title }
                ... on Issue { title }
                ... on PullRequest { title }
              }
              visibility: fieldValueByName(name: "Visibility") {
                ... on ProjectV2ItemFieldSingleSelectValue { name }
                ... on ProjectV2ItemFieldTextValue { text }
              }
              status: fieldValueByName(name: "Status") {
                ... on ProjectV2ItemFieldSingleSelectValue { name }
                ... on ProjectV2ItemFieldTextValue { text }
              }
              tag: fieldValueByName(name: "Tag") {
                ... on ProjectV2ItemFieldSingleSelectValue { name }
                ... on ProjectV2ItemFieldTextValue { text }
              }
              doneDate: fieldValueByName(name: "Done Date") {
                ... on ProjectV2ItemFieldDateValue { date }
              }
            }
          }
        }
      }
    }`;

  try {
    if (!env.GITHUB_BACKLOG_TOKEN) throw new Error("GITHUB_BACKLOG_TOKEN not configured");

    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.GITHUB_BACKLOG_TOKEN}`,
        "Content-Type": "application/json",
        "User-Agent": "koorevaar.com-backlog-worker"
      },
      body: JSON.stringify({
        query,
        variables: { owner: BACKLOG_OWNER, number: BACKLOG_PROJECT_NUMBER }
      })
    });

    if (!res.ok) throw new Error(`GitHub API responded ${res.status}`);
    const payload = await res.json();
    if (payload.errors) throw new Error(payload.errors.map(e => e.message).join("; "));

    const nodes = payload.data?.user?.projectV2?.items?.nodes ?? [];
    console.log("backlog raw fields:", JSON.stringify(nodes.map(n => ({
      title: n.content?.title,
      visibility: n.visibility,
      status: n.status,
      tag: n.tag,
      createdAt: n.createdAt,
      doneDate: n.doneDate
    }))));

    // A single-select field reports its value as `name`, a plain text field
    // as `text` — accept either. Compare case/whitespace-insensitively since
    // the option text is free text set on the board.
    const fieldText = fv => (fv?.name ?? fv?.text ?? "").trim();

    // Two independent ways to mark an item private: the Visibility field, or
    // a "Private:" title prefix. The title always comes through reliably
    // (unlike a custom field, it needs no name/type to match), so it's a
    // dependable fallback if the field-based signal ever misfires again.
    const isPrivate = item =>
      item.visibility.toLowerCase() === "private" ||
      item.title.trim().toLowerCase().startsWith("private:");

    const items = nodes
      .map(node => ({
        title: node.content?.title ?? "",
        status: fieldText(node.status),
        tag: fieldText(node.tag),
        visibility: fieldText(node.visibility),
        // createdAt is set by GitHub on every item, no schema change needed.
        // doneDate only exists on items closed after the "Done Date" field
        // was added (2026-09-06) or backfilled for the two known exceptions;
        // it's null/undefined for every earlier Done item.
        createdDate: node.createdAt ?? "",
        doneDate: node.doneDate?.date ?? ""
      }))
      .filter(item => item.title && !isPrivate(item))
      .map(({ title, status, tag, createdDate, doneDate }) => ({ title, status, tag, createdDate, doneDate }));

    return Response.json(
      { items },
      { headers: { "Cache-Control": "public, max-age=300" } }
    );
  } catch (err) {
    console.error("backlog error:", err.message);
    return Response.json({ items: [] });
  }
}

// "Request Login" button on the CKA Practice Lab card. Forwards to the
// contact worker over a service binding — same-origin from the browser's
// point of view, so no CORS surface needs opening on the (separately
// deployed, shared) contact worker. Mirrors how the Lab's own feedback
// button reaches the same contact worker.
async function handleLabAccess(request, env) {
  try {
    const data = await request.json().catch(() => null);
    const email = typeof data?.email === "string" ? data.email.trim() : "";
    if (!email || !email.includes("@")) {
      return Response.json({ success: false, message: "A valid email address is required." }, { status: 400 });
    }

    if (!env.CONTACT_WORKER) throw new Error("CONTACT_WORKER binding not configured");

    const upstream = await env.CONTACT_WORKER.fetch("https://internal/api/contact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "CKA Practice Lab visitor",
        email,
        subject: "CKA Practice Lab - Access Request",
        message: `Requesting an invite to the CKA Practice Lab (lab.koorevaar.com) for ${email}.`
      })
    });

    const result = await upstream.json().catch(() => ({ success: false, message: "Unexpected response from the contact worker." }));
    return Response.json(result, { status: upstream.ok ? 200 : 502 });
  } catch (err) {
    console.error("lab-access error:", err.message);
    return Response.json({ success: false, message: "Something went wrong. Please try again later." }, { status: 500 });
  }
}

// Fire-and-forget usage log for the "Ask about Patrick" chat widget, called
// from the browser only after a real answer comes back from assistant-worker
// (see assistant-widget.js) -- not on every attempt, so this counts actual
// use rather than abuse/rate-limit/retry noise. Shares the demo_executions
// table with the other AI demos, so the row shape is fixed by that existing
// schema; client_hash reuses the same salted, day-rotating hash as the
// visit counter above for the same reason -- no raw IP ever stored.
async function handleAssistantUsage(request, env) {
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "0.0.0.0";
    const ua = request.headers.get("User-Agent") || "";
    const { hash } = await dailyVisitorHash(ip, ua, env.VISITOR_HASH_SALT);

    // id is an auto-incrementing INTEGER PRIMARY KEY -- leave it out and let
    // SQLite assign it, rather than supplying a UUID string (which threw
    // "datatype mismatch: SQLITE_MISMATCH" against an INTEGER column).
    await env.TEXT_ANALYSIS_DB.prepare(
      `INSERT INTO demo_executions (demo_name, feature_name, executed_at, client_hash)
       VALUES (?, ?, ?, ?)`
    ).bind("ai-assistant", "chat", new Date().toISOString(), hash).run();

    return Response.json({ ok: true });
  } catch (err) {
    console.error("assistant-usage error:", err.message);
    // Never fail loudly for a usage-logging call -- the widget doesn't (and
    // shouldn't) act on this response either way.
    return Response.json({ ok: false }, { status: 500 });
  }
}

// Fire-and-forget usage log for the /music/ generator: one row per Generate
// or download press, in the shared demo_executions table. The feature name
// must be one of a fixed list, so the browser can't write anything else.
const MUSIC_FEATURES = new Set(["generate", "download-mp3", "download-wav", "share", "video"]);
const MUSIC_DAILY_CAP = 200;
async function handleMusicUsage(request, env) {
  try {
    const body = await request.text();
    const feature = new URLSearchParams(body).get("f") || "";
    if (!MUSIC_FEATURES.has(feature)) return Response.json({ ok: false }, { status: 400 });
    // Only count presses from this site's own pages (same check as the wish-view beacon).
    const origin = request.headers.get("Origin");
    const sameOrigin = origin
      ? origin === new URL(request.url).origin
      : request.headers.get("Sec-Fetch-Site") === "same-origin";
    if (!sameOrigin) return Response.json({ ok: false }, { status: 403 });
    const ip = request.headers.get("CF-Connecting-IP") || "0.0.0.0";
    const ua = request.headers.get("User-Agent") || "";
    const { hash } = await dailyVisitorHash(ip, ua, env.VISITOR_HASH_SALT);
    const now = new Date().toISOString();
    // Daily cap per visitor, so a script can't flood the shared table.
    const used = await env.TEXT_ANALYSIS_DB.prepare(
      `SELECT COUNT(*) AS n FROM demo_executions
       WHERE demo_name = ? AND client_hash = ? AND executed_at >= ?`
    ).bind("music-generator", hash, now.slice(0, 10)).first();
    if ((used?.n ?? 0) >= MUSIC_DAILY_CAP) return Response.json({ ok: false }, { status: 429 });
    await env.TEXT_ANALYSIS_DB.prepare(
      `INSERT INTO demo_executions (demo_name, feature_name, executed_at, client_hash)
       VALUES (?, ?, ?, ?)`
    ).bind("music-generator", feature, now, hash).run();
    return Response.json({ ok: true });
  } catch (err) {
    console.error("music-usage error:", err.message);
    return Response.json({ ok: false }, { status: 500 });
  }
}

// Total "Ask about Patrick" messages sent, for the homepage stat tile.
// Counts the same demo_executions rows handleAssistantUsage writes, scoped
// to this demo/feature so it doesn't pick up rows the other AI demos log to
// the same shared table.
async function handleAiMessagesCount(env) {
  try {
    const row = await env.TEXT_ANALYSIS_DB.prepare(
      `SELECT COUNT(*) AS n FROM demo_executions WHERE demo_name = ? AND feature_name = ?`
    ).bind("ai-assistant", "chat").first();
    return Response.json(
      { count: row?.n ?? 0 },
      { headers: { "Cache-Control": "public, max-age=60" } }
    );
  } catch (err) {
    console.error("ai-messages-count error:", err.message);
    return Response.json({ count: 0 });
  }
}

// Total embeddings backing the assistant's retrieval, for the homepage stat
// tile. This has to be proxied server-side, not called from the browser:
// assistant-worker's endpoint is deliberately internal-only (no CORS,
// secret-gated behind X-Embeddings-Count-Key). EMBEDDINGS_COUNT_SECRET must
// be configured as a secret on this Worker (`wrangler secret put
// EMBEDDINGS_COUNT_SECRET`) -- not done yet as of this writing.
async function handleEmbeddingsCount(env) {
  try {
    const res = await fetch("https://ai-assistant.koorevaar.com/internal/embeddings-count", {
      headers: { "X-Embeddings-Count-Key": env.EMBEDDINGS_COUNT_SECRET }
    });
    if (!res.ok) throw new Error(`assistant-worker responded ${res.status}`);
    const data = await res.json();
    return Response.json(
      { count: typeof data.count === "number" ? data.count : 0 },
      { headers: { "Cache-Control": "public, max-age=3600" } }
    );
  } catch (err) {
    console.error("embeddings-count error:", err.message);
    return Response.json({ count: 0 });
  }
}

// Last few real "Ask about Patrick" answers, for a homepage fact box. Same
// trust level and call shape as handleEmbeddingsCount above -- deliberately
// internal-only on assistant-worker's side (no CORS, secret-gated behind
// X-Recent-Answers-Key), so this fetch happens server-to-server.
// RECENT_ANSWERS_SECRET must be configured as a secret on this Worker
// (`wrangler secret put RECENT_ANSWERS_SECRET`), matching the same value set
// as RECENT_ANSWERS_SECRET on assistant-worker. The buffer is fed only by
// real visitor traffic (no backfill), so an empty result is "nothing cached
// yet" rather than an error -- passed through as 204, same as
// handleMostViewedArticle.
async function handleRecentAnswers(env) {
  try {
    const res = await fetch("https://ai-assistant.koorevaar.com/internal/recent-answers", {
      headers: { "X-Recent-Answers-Key": env.RECENT_ANSWERS_SECRET }
    });
    if (!res.ok) throw new Error(`assistant-worker responded ${res.status}`);
    const data = await res.json();
    const answers = Array.isArray(data.answers) ? data.answers.filter(a => typeof a === "string") : [];
    if (answers.length === 0) return new Response(null, { status: 204 });
    return Response.json(
      { answers },
      { headers: { "Cache-Control": "public, max-age=60" } }
    );
  } catch (err) {
    console.error("recent-answers error:", err.message);
    return new Response(null, { status: 204 });
  }
}

async function handleHoneypot(request, env) {
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "0.0.0.0";
    const ua = request.headers.get("User-Agent") || "";
    const { day, hash } = await dailyVisitorHash(ip, ua, env.VISITOR_HASH_SALT);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO honeypot_hits (visit_day, visitor_hash, hit_at)
       VALUES (?, ?, ?)`
    ).bind(day, hash, new Date().toISOString()).run();
  } catch (err) {
    console.error("honeypot error:", err.message);
  }
  return new Response("Not Found", { status: 404 }); // never reveal it's a trap
}

// Daily-rotating hash: no cookies, no raw IP stored, dedupes one visit per
// visitor per UTC day without any way to correlate a visitor across days.
async function dailyVisitorHash(ip, ua, salt) {
  const day = new Date().toISOString().slice(0, 10); // 'YYYY-MM-DD' UTC
  const enc = new TextEncoder().encode(`${ip}|${ua}|${day}|${salt}`);
  const digest = await crypto.subtle.digest("SHA-256", enc);
  const hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
  return { day, hash };
}


// ---- /wishes/ view counter (POST /api/wish-view, GET /wishes-stats.json) ----

const WISH_CRAWLER_PATTERN =
  /bot\b|bot\/|crawl|spider|slurp|preview|monitor|uptime|lighthouse|headless|curl\/|wget\/|python-|go-http-client|okhttp|whatsapp|facebookexternalhit|telegram|skype|slack|validator/i;
const WISH_HOST_PATTERN = /^[a-z0-9][a-z0-9.-]{0,95}$/;
const WISH_UTM_PATTERN = /^[a-z0-9._-]{1,64}$/;

// The view a beacon reports, or null when it doesn't come from a page of this
// site (Origin, else Sec-Fetch-Site), comes from a crawler or a client without
// a User-Agent, or carries values that aren't plain.
function parseWishView(request, form) {
  const userAgent = request.headers.get("User-Agent") ?? "";
  if (userAgent === "" || WISH_CRAWLER_PATTERN.test(userAgent)) return null;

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
  if (ref && !WISH_HOST_PATTERN.test(ref)) return null;
  if (utm && !WISH_UTM_PATTERN.test(utm)) return null;
  const source = ref ? ref.replace(/^www\./, "") : utm ? "utm:" + utm : "direct";
  return { m, lang, source };
}

// Dataset wishes_views: index1 = blob1 = wish number, blob2 = language,
// blob3 = source. Nothing about the visitor is stored. Always 204, also for a
// beacon that isn't counted, so a script probing it learns nothing.
async function handleWishView(request, env) {
  try {
    const view = parseWishView(request, await request.formData());
    if (view && env.WISH_VIEWS) {
      // Optional per-IP limit; the binding can only be added through wrangler config.
      const limited = env.VIEW_RATE_LIMITER
        ? !(await env.VIEW_RATE_LIMITER.limit({ key: request.headers.get("CF-Connecting-IP") ?? "" })).success
        : false;
      if (!limited) env.WISH_VIEWS.writeDataPoint({ indexes: [view.m], blobs: [view.m, view.lang, view.source] });
    }
  } catch (err) {
    console.error("wish view beacon", err);
  }
  return new Response(null, { status: 204 });
}

// Views per wish, language and source over the last `days` days, most-viewed
// wish first. Counts are sum(_sample_interval), so they stay right if
// Analytics Engine samples.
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

// Public and unauthenticated, like the blog's /referrers.json: aggregate counts
// only. Cached for an hour per colo per variant.
async function handleWishStats(request, env, ctx) {
  const url = new URL(request.url);
  const days = Math.min(90, Math.max(1, Math.floor(Number(url.searchParams.get("days") ?? 30)) || 30));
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
  const response = Response.json({ days, ...stats }, { headers: { "Cache-Control": "public, max-age=3600" } });
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}
