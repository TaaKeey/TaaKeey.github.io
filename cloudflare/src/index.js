/**
 * takey-auth — Cloudflare Worker proxy for the TaKey site.
 *
 * The browser never talks to api.github.com for stars or comments any more.
 * It sends the user's GitHub user access token to this Worker, and the Worker
 * makes the GitHub REST calls with it.
 *
 * Secrets (wrangler secret put):
 *   GITHUB_CLIENT_SECRET — never leaves this Worker.
 */

const GITHUB_API = "https://api.github.com";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const COMMENT_TITLE = "[دیدگاه سایت] نظر بازدیدکننده";
const MAX_COMMENT_LENGTH = 500;
// A visitor can change or remove their own words for a short while after
// posting; after that the thread stays as it was written.
const COMMENT_EDIT_WINDOW_MS = 15 * 60 * 1000;
const EDITED_MARK = "‹ویرایش‌شده›";
const DELETED_MARK = "‹این دیدگاه حذف شد›";
const USER_AGENT = "takey-auth-worker";

/* --------------------------------------------------------------- proposals */

const PROPOSAL_PREFIX = "[مشارکت]";
const PROPOSAL_LABEL = "approved";
const PROPOSAL_META_START = "<!-- takey-proposal";
const PROPOSAL_META_END = "takey-proposal -->";
const PROPOSAL_BODY_START = "<!-- takey-content:start -->";
const PROPOSAL_BODY_END = "<!-- takey-content:end -->";
const PROPOSAL_KINDS = {
  page: "صفحهٔ جدید",
  content: "محتوای تحلیلی",
  edit: "پیشنهاد ویرایش",
};
const PROPOSAL_TITLE_MAX = 90;
const PROPOSAL_SUMMARY_MAX = 220;
const PROPOSAL_CONTENT_MAX = 20000;
const PROPOSAL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/;

/* ------------------------------------------------------------------ config */

function config(env) {
  return {
    clientId: env.GITHUB_CLIENT_ID || "",
    appId: env.GITHUB_APP_ID || "",
    owner: env.GITHUB_REPO_OWNER || "TaaKeey",
    repo: env.GITHUB_REPO_NAME || "TaaKeey.github.io",
    callbackUrl: env.OAUTH_CALLBACK_URL || "https://taakeey.github.io/auth/callback.html",
    allowedOrigins: String(env.ALLOWED_ORIGINS || "https://taakeey.github.io")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    botToken: env.TAKEY_BOT_TOKEN || "",
    // The GitHub account that may approve community contributions.
    ownerLogin: env.GITHUB_OWNER_LOGIN || "Iran-ian",
    // A classic OAuth App has no installation step: its user tokens can star
    // and comment on public repositories themselves.
    oauthClientId: env.OAUTH_CLIENT_ID || "",
    // Scopes shown once on the GitHub authorization page (classic OAuth App).
    oauthScope: env.OAUTH_SCOPE || "public_repo",
  };
}

function buildCors(request, cfg) {
  const origin = request.headers.get("Origin") || "";
  const allowed = cfg.allowedOrigins.includes(origin);
  const headers = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (allowed) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
  });
}

function fail(message, status, extra = {}) {
  return json({ error: message }, status, extra);
}

/**
 * GitHub refused the call. Pass its own reason through so the page can tell
 * the user which app permission is missing, instead of "forbidden".
 */
function deniedBody(response, data, action) {
  const list = (value) =>
    String(value || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  return {
    error: response.status === 401 ? "unauthorized" : "forbidden",
    action,
    message: (data && data.message) || "",
    documentation_url: (data && data.documentation_url) || "",
    accepted_permissions: list(response.headers.get("X-Accepted-GitHub-Permissions")),
    oauth_scopes: list(response.headers.get("X-OAuth-Scopes")),
    app_permission_required: true,
  };
}

function githubDenied(response, data, action) {
  return json(deniedBody(response, data, action), response.status);
}

/* --------------------------------------------------------- rate limiting */

const buckets = new Map();

function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const bucket = buckets.get(key);
  if (!bucket || now > bucket.reset) {
    buckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  if (bucket.count >= limit) return false;
  bucket.count += 1;
  return true;
}

function clientKey(request, name) {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For") ||
    "unknown";
  return name + ":" + ip;
}

/* ------------------------------------------------------------- validation */

const CODE_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const STATE_PATTERN = /^[A-Za-z0-9._-]{8,128}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/;
const TOKEN_PATTERN = /^gh[a-z]_[A-Za-z0-9_]{20,}$/;
const ISSUE_NUMBER_PATTERN = /^[1-9][0-9]{0,9}$/;

function bearerToken(request) {
  const header = request.headers.get("Authorization") || "";
  const match = /^Bearer\s+(\S+)$/.exec(header);
  if (!match) return "";
  return TOKEN_PATTERN.test(match[1]) ? match[1] : "";
}

/**
 * Replies are open to every visitor, so when nobody is signed in the Worker
 * signs with the site's own token. It only ever lives here as a Worker secret
 * (TAKEY_BOT_TOKEN); the browser never sees it.
 */
function writerToken(request, cfg) {
  return bearerToken(request) || cfg.botToken || "";
}

const COMMENT_ID_PATTERN = /^[1-9][0-9]{0,19}$/;

function withinEditWindow(createdAt) {
  const time = Date.parse(String(createdAt || ""));
  if (!Number.isFinite(time)) return false;
  return Date.now() - time <= COMMENT_EDIT_WINDOW_MS;
}

/**
 * Editing and deleting need a real identity: a guest comment is posted by the
 * site's own account, so nobody can prove it is theirs afterwards.
 */
async function visitorIdentity(request) {
  const token = bearerToken(request);
  if (!token) return { error: "unauthorized" };
  const { response, data } = await githubJson("/user", token);
  if (!response.ok || !data || !data.login) return { error: "unauthorized" };
  return { token, login: String(data.login) };
}

function cleanComment(value) {
  if (typeof value !== "string") return { error: "متن دیدگاه باید متن باشد." };
  const text = value.replace(/\r\n/g, "\n").trim();
  if (!text) return { error: "متن دیدگاه خالی است." };
  if (text.length > MAX_COMMENT_LENGTH) {
    return { error: "متن دیدگاه باید حداکثر ۵۰۰ نویسه باشد." };
  }
  return { text };
}

/* --------------------------------------------------------------- GitHub */

async function github(path, token, init = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28",
    ...(init.body ? { "Content-Type": "application/json" } : {}),
  };
  // Public reads (no token) must stay anonymous: a header such as
  // "token undefined" is answered with 401 by GitHub.
  if (token) headers.Authorization = "token " + token;
  const response = await fetch(GITHUB_API + path, {
    method: init.method || "GET",
    headers,
    body: init.body,
    cf: { cacheTtl: 0 },
  });
  return response;
}

async function githubJson(path, token, init) {
  const response = await github(path, token, init);
  if (response.status === 204) return { response, data: null };
  let data = null;
  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }
  return { response, data };
}

async function tokenRequest(payload) {
  const body = new URLSearchParams(payload);
  body.set("client_id", payload.client_id);
  const response = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body,
    cf: { cacheTtl: 0 },
  });
  let data = null;
  try {
    data = await response.json();
  } catch (error) {
    data = null;
  }
  return { response, data };
}

function tokenResponse(data) {
  if (!data || data.error) {
    return {
      error: (data && (data.error_description || data.error)) || "exchange_failed",
    };
  }
  if (!data.access_token) return { error: "missing_access_token" };
  const expiresIn = Number(data.expires_in) || 0;
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || null,
    token_type: data.token_type || "bearer",
    scope: data.scope || "",
    expires_in: expiresIn,
    expires_at: expiresIn ? Date.now() + expiresIn * 1000 : 0,
  };
}

/* ----------------------------------------------------------- repository */

function repoPath(cfg) {
  return "/repos/" + cfg.owner + "/" + cfg.repo;
}

async function repoInfo(cfg) {
  const response = await fetch(GITHUB_API + repoPath(cfg), {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
    },
    cf: { cacheTtl: 60 },
  });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch (error) {
    return null;
  }
}

let botLoginCache;

/**
 * The login of the account behind TAKEY_BOT_TOKEN. Issues the site creates are
 * authored by that account, so the contributor is read from the metadata.
 */
async function botLogin(cfg) {
  if (!cfg.botToken) return "";
  if (botLoginCache === undefined) {
    try {
      const me = await githubJson("/user", cfg.botToken);
      botLoginCache = me.response.ok && me.data && me.data.login ? me.data.login : "";
    } catch (error) {
      botLoginCache = "";
    }
  }
  return botLoginCache;
}

function publicIssue(issue) {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body || "",
    created_at: issue.created_at,
    html_url: issue.html_url,
    comments: issue.comments || 0,
    edited: String(issue.body || "").includes(EDITED_MARK),
    user: issue.user
      ? {
          login: issue.user.login,
          avatar_url: issue.user.avatar_url,
          html_url: issue.user.html_url,
        }
      : null,
  };
}

async function listComments(cfg) {
  const url =
    GITHUB_API +
    repoPath(cfg) +
    "/issues?state=all&sort=created&direction=desc&per_page=100";
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
    },
    cf: { cacheTtl: 60 },
  });
  if (!response.ok) return { error: true, status: response.status };
  let issues = [];
  try {
    issues = await response.json();
  } catch (error) {
    return { error: true, status: 502 };
  }
  if (!Array.isArray(issues)) return { error: true, status: 502 };
  return {
    comments: issues
      // A closed thread was removed by its author; the page only shows live
      // conversations.
      .filter((issue) => !issue.pull_request && issue.title === COMMENT_TITLE && issue.state === "open")
      .map(publicIssue),
  };
}

/* ------------------------------------------------------------- proposals */

function proposalTitle(kind, slug) {
  return PROPOSAL_PREFIX + " " + kind + " · " + slug;
}

function proposalIssueBody(proposal) {
  return [
    PROPOSAL_META_START,
    JSON.stringify({
      v: 1,
      kind: proposal.kind,
      slug: proposal.slug,
      title: proposal.title,
      summary: proposal.summary,
      author: proposal.author,
      created: new Date().toISOString(),
    }),
    PROPOSAL_META_END,
    "",
    "### " + PROPOSAL_KINDS[proposal.kind],
    "",
    "**" + proposal.title + "**",
    "",
    proposal.summary,
    "",
    "نویسنده: @" +
      proposal.author +
      " · پیش‌نمایش: `contribute/#/u/" +
      proposal.author +
      "/" +
      proposal.slug +
      "`",
    "",
    PROPOSAL_BODY_START,
    proposal.content,
    PROPOSAL_BODY_END,
    "",
    "_این پیشنهاد با تأیید مالک سایت روی سایت اصلی اعمال می‌شود._",
  ].join("\n");
}

/**
 * Read the proposal metadata back out of an issue body. Anything that does not
 * follow the format (a normal comment, an unrelated issue) is ignored.
 */
function parseProposal(issue, botLogin) {
  if (!issue || typeof issue.title !== "string") return null;
  if (!issue.title.startsWith(PROPOSAL_PREFIX)) return null;
  const raw = issue.body || "";
  const start = raw.indexOf(PROPOSAL_META_START);
  const end = raw.indexOf(PROPOSAL_META_END);
  if (start < 0 || end <= start) return null;
  let meta = null;
  try {
    meta = JSON.parse(raw.slice(start + PROPOSAL_META_START.length, end).trim());
  } catch (error) {
    return null;
  }
  if (!meta || !PROPOSAL_KINDS[meta.kind]) return null;
  if (!PROPOSAL_SLUG_PATTERN.test(String(meta.slug || ""))) return null;
  const from = raw.indexOf(PROPOSAL_BODY_START);
  const to = raw.indexOf(PROPOSAL_BODY_END);
  const content =
    from >= 0 && to > from
      ? raw.slice(from + PROPOSAL_BODY_START.length, to).replace(/^\n+|\n+$/g, "")
      : "";
  // An issue created with the site's own token is authored by the site account,
  // so the contributor from the metadata keeps the `#/u/<login>/` address.
  const issueAuthor = issue.user && issue.user.login ? issue.user.login : "";
  const author =
    botLogin && issueAuthor === botLogin
      ? String(meta.author || issueAuthor)
      : issueAuthor || String(meta.author || "");
  return {
    number: issue.number,
    kind: meta.kind,
    kind_label: PROPOSAL_KINDS[meta.kind],
    slug: String(meta.slug),
    title: String(meta.title || ""),
    summary: String(meta.summary || ""),
    author,
    content,
    state: issue.state,
    created_at: issue.created_at,
    html_url: issue.html_url,
    labels: (issue.labels || []).map((label) =>
      typeof label === "string" ? label : label.name
    ),
  };
}

function publicProposal(proposal) {
  const copy = { ...proposal };
  delete copy.content;
  return copy;
}

function cleanProposalBody(body) {
  if (!body) return { error: "invalid_json" };
  const kind = String(body.kind || "");
  if (!PROPOSAL_KINDS[kind]) return { error: "invalid_kind" };
  const slug = String(body.slug || "").trim().toLowerCase();
  if (!PROPOSAL_SLUG_PATTERN.test(slug)) return { error: "invalid_slug" };
  const title = String(body.title || "")
    .trim()
    .replace(/\s+/g, " ");
  if (title.length < 6 || title.length > PROPOSAL_TITLE_MAX) {
    return { error: "invalid_title" };
  }
  const summary = String(body.summary || "")
    .trim()
    .replace(/\s+/g, " ");
  if (!summary || summary.length > PROPOSAL_SUMMARY_MAX) {
    return { error: "invalid_summary" };
  }
  const content = String(body.content || "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (content.length < 120) return { error: "content_too_short" };
  if (content.length > PROPOSAL_CONTENT_MAX) return { error: "content_too_long" };
  return { kind, slug, title, summary, content };
}

async function listProposals(cfg) {
  const url =
    GITHUB_API +
    repoPath(cfg) +
    "/issues?state=open&sort=created&direction=desc&per_page=100";
  // A short edge cache keeps the public involvement list cheap, and an
  // anonymous read here would otherwise spend the shared Worker IP budget.
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (cfg.botToken) headers.Authorization = "token " + cfg.botToken;
  let response;
  try {
    response = await fetch(url, { headers, cf: { cacheTtl: 30 } });
  } catch (error) {
    return { error: true, status: 0 };
  }
  if (!response.ok) return { error: true, status: response.status };
  let issues = [];
  try {
    issues = await response.json();
  } catch (error) {
    return { error: true, status: 502 };
  }
  if (!Array.isArray(issues)) return { error: true, status: 502 };
  const bot = await botLogin(cfg);
  return {
    proposals: issues
      .filter((issue) => !issue.pull_request)
      .map((issue) => parseProposal(issue, bot))
      .filter(Boolean)
      .map(publicProposal),
  };
}

async function handleProposalList(cfg) {
  const result = await listProposals(cfg);
  return result.error
    ? json({ error: "github_error", github_status: result.status || 0 }, 502)
    : json({ proposals: result.proposals });
}

async function handleProposalGet(request, cfg, number) {
  if (!ISSUE_NUMBER_PATTERN.test(number)) return fail("invalid_issue_number", 400);
  const token = cfg.botToken || bearerToken(request) || "";
  const { response, data } = await githubJson(
    repoPath(cfg) + "/issues/" + number,
    token
  );
  if (response.status === 404) return fail("issue_not_found", 404);
  if (!response.ok || !data) return fail("github_error", 502);
  const proposal = parseProposal(data, await botLogin(cfg));
  if (!proposal) return fail("not_a_proposal", 404);
  return json({ proposal });
}

async function handleProposalCreate(request, cfg) {
  const token = bearerToken(request);
  if (!token) return fail("unauthorized", 401);
  if (!rateLimit(clientKey(request, "proposal"), 5, 600_000)) {
    return fail("too_many_requests", 429);
  }
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const proposal = cleanProposalBody(body);
  if (proposal.error) return fail(proposal.error, 400);

  // The author always comes from the token, never from the request body.
  const me = await githubJson("/user", token);
  if (me.response.status === 401) return fail("unauthorized", 401);
  if (!me.response.ok || !me.data || !me.data.login) return fail("github_error", 502);
  proposal.author = me.data.login;

  // The Issue belongs to the signed-in visitor: their own token writes it, so
  // GitHub records it on behalf of that account. The site's token is only a
  // fallback so the page still works if the authorization cannot write.
  const writer = token || cfg.botToken;
  const { response, data } = await githubJson(repoPath(cfg) + "/issues", writer, {
    method: "POST",
    body: JSON.stringify({
      title: proposalTitle(proposal.kind, proposal.slug),
      body: proposalIssueBody(proposal),
    }),
  });
  if (response.status === 401 || response.status === 403) {
    return githubDenied(response, data, "proposal");
  }
  if (response.status === 404) return fail("repository_not_found", 404);
  if (response.status === 410) return fail("issues_disabled", 410);
  if (response.status === 422) return fail("validation_failed", 422);
  if (!response.ok || !data) return fail("github_error", 502);
  const created = parseProposal(data, await botLogin(cfg));
  if (!created) return fail("github_error", 502);
  created.author = proposal.author;
  return json({ proposal: publicProposal(created) }, 201);
}

/**
 * No-install fallback: the same proposal as a prefilled GitHub issue form.
 * The contributor submits it with their own GitHub session, so it needs no app
 * installation and no repository permission from the site.
 */
async function handleProposalForm(request, cfg) {
  const token = bearerToken(request);
  if (!token) return fail("unauthorized", 401);
  if (!rateLimit(clientKey(request, "proposal-form"), 10, 600_000)) {
    return fail("too_many_requests", 429);
  }
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const proposal = cleanProposalBody(body);
  if (proposal.error) return fail(proposal.error, 400);

  // Only the identity is needed here, and a user authorization covers it even
  // when the app is not installed anywhere.
  const me = await githubJson("/user", token);
  if (me.response.status === 401) return fail("unauthorized", 401);
  if (!me.response.ok || !me.data || !me.data.login) return fail("github_error", 502);
  proposal.author = me.data.login;

  const url = new URL(
    "https://github.com/" + cfg.owner + "/" + cfg.repo + "/issues/new"
  );
  url.searchParams.set("title", proposalTitle(proposal.kind, proposal.slug));
  url.searchParams.set("body", proposalIssueBody(proposal));
  return json({ url: url.toString(), author: proposal.author });
}

async function ensureProposalLabel(cfg, token) {
  if (!token) return false;
  const path = repoPath(cfg) + "/labels/" + encodeURIComponent(PROPOSAL_LABEL);
  const existing = await github(path, token);
  if (existing.ok) return true;
  const created = await githubJson(repoPath(cfg) + "/labels", token, {
    method: "POST",
    body: JSON.stringify({
      name: PROPOSAL_LABEL,
      color: "dfff55",
      description: "Community contribution approved by the site owner",
    }),
  });
  return created.response.ok || created.response.status === 422;
}

async function handleProposalReview(request, cfg, number) {
  if (!ISSUE_NUMBER_PATTERN.test(number)) return fail("invalid_issue_number", 400);
  const token = bearerToken(request);
  if (!token) return fail("unauthorized", 401);
  if (!rateLimit(clientKey(request, "review"), 30, 60_000)) {
    return fail("too_many_requests", 429);
  }

  // Only the site owner may approve: the Worker checks the token's own login,
  // so a hidden button in the page is never the gate.
  const me = await githubJson("/user", token);
  if (me.response.status === 401) return fail("unauthorized", 401);
  if (!me.response.ok || !me.data || !me.data.login) return fail("github_error", 502);
  if (String(me.data.login).toLowerCase() !== cfg.ownerLogin.toLowerCase()) {
    return fail("owner_only", 403);
  }
  // The owner's own token is enough to label and close: the bot token is only
  // a fallback for the cases where the app installation cannot do it.
  const writer = token || cfg.botToken;

  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const decision = String(body.decision || "");
  if (decision !== "approve" && decision !== "reject") {
    return fail("invalid_decision", 400);
  }

  const issue = await githubJson(repoPath(cfg) + "/issues/" + number, writer);
  if (issue.response.status === 404) return fail("issue_not_found", 404);
  if (!issue.response.ok || !issue.data) return fail("github_error", 502);
  const proposal = parseProposal(issue.data, await botLogin(cfg));
  if (!proposal) return fail("not_a_proposal", 404);

  const labelsPath = repoPath(cfg) + "/issues/" + number + "/labels";

  if (decision === "approve") {
    if (proposal.labels.includes(PROPOSAL_LABEL)) {
      return json({ ok: true, decision, already: true });
    }
    if (!(await ensureProposalLabel(cfg, writer))) return fail("github_error", 502);
    const labeled = await githubJson(labelsPath, writer, {
      method: "POST",
      body: JSON.stringify({ labels: [PROPOSAL_LABEL] }),
    });
    if (!labeled.response.ok) return fail("github_error", 502);
    return json({ ok: true, decision, published: false });
  }

  // Rejecting removes the approval (if any) and closes the issue.
  await githubJson(labelsPath + "/" + PROPOSAL_LABEL, writer, {
    method: "DELETE",
  });
  const closed = await githubJson(repoPath(cfg) + "/issues/" + number, writer, {
    method: "PATCH",
    body: JSON.stringify({ state: "closed", state_reason: "not_planned" }),
  });
  return json({ ok: closed.response.ok, decision });
}

/* -------------------------------------------------------------- handlers */

async function readJson(request) {
  const type = request.headers.get("Content-Type") || "";
  if (!type.includes("application/json")) return null;
  try {
    return await request.json();
  } catch (error) {
    return null;
  }
}

/**
 * A classic OAuth App signs its token requests with OAUTH_CLIENT_SECRET, and a
 * GitHub App with GITHUB_CLIENT_SECRET.
 */
function clientSecret(env, cfg) {
  return (cfg.oauthClientId ? env.OAUTH_CLIENT_SECRET : env.GITHUB_CLIENT_SECRET) || "";
}

async function handleExchange(request, env, cfg) {
  const oauthApp = Boolean(cfg.oauthClientId);
  const secret = clientSecret(env, cfg);
  if (!secret) return fail("server_not_configured", 503);
  if (!rateLimit(clientKey(request, "exchange"), 20, 60_000)) {
    return fail("too_many_requests", 429);
  }
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const code = String(body.code || "");
  const verifier = String(body.code_verifier || "");
  const redirectUri = String(body.redirect_uri || cfg.callbackUrl);
  if (!CODE_PATTERN.test(code)) return fail("invalid_code", 400);
  if (!oauthApp && !VERIFIER_PATTERN.test(verifier)) {
    return fail("invalid_code_verifier", 400);
  }
  if (redirectUri !== cfg.callbackUrl) return fail("invalid_redirect_uri", 400);

  const payload = {
    client_id: oauthApp ? cfg.oauthClientId : cfg.clientId,
    client_secret: secret,
    code,
    redirect_uri: redirectUri,
  };
  // A classic OAuth App does not use PKCE, so it gets no verifier.
  if (!oauthApp) payload.code_verifier = verifier;
  const { data } = await tokenRequest(payload);
  const tokens = tokenResponse(data);
  if (tokens.error) return fail(tokens.error, 400);
  return json(tokens);
}

async function handleRefresh(request, env, cfg) {
  const secret = clientSecret(env, cfg);
  if (!secret) return fail("server_not_configured", 503);
  if (!rateLimit(clientKey(request, "refresh"), 30, 60_000)) {
    return fail("too_many_requests", 429);
  }
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const refreshToken = String(body.refresh_token || "");
  if (!TOKEN_PATTERN.test(refreshToken)) return fail("invalid_refresh_token", 400);

  const { data } = await tokenRequest({
    client_id: cfg.oauthClientId || cfg.clientId,
    client_secret: secret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const tokens = tokenResponse(data);
  if (tokens.error) return fail(tokens.error, 400);
  return json(tokens);
}

async function handleMe(request, cfg) {
  const token = bearerToken(request);
  if (!token) return fail("unauthorized", 401);
  const { response, data } = await githubJson("/user", token);
  if (response.status === 401) return fail("unauthorized", 401);
  if (!response.ok || !data) return fail("github_error", 502);

  return json({
    login: data.login,
    name: data.name || data.login,
    avatar_url: data.avatar_url,
    html_url: data.html_url,
    // The visitor writes with the token from their own sign-in, so a valid
    // session is all it takes: the repository owner installs the app once,
    // then every signed-in visitor can open an issue or comment.
    can_comment: true,
    installation_state: "ready",
    installed_on: cfg.ownerLogin,
    installation: null,
  });
}

async function handleStarGet(request, cfg) {
  const token = bearerToken(request);
  if (!token) return fail("unauthorized", 401);
  const { response, data } = await githubJson(
    "/user/starred/" + cfg.owner + "/" + cfg.repo,
    token
  );
  if (response.status === 204) return json({ starred: true, allowed: true });
  if (response.status === 404) return json({ starred: false, allowed: true });
  // An expired token must still refresh on the page, so 401 stays an error.
  if (response.status === 401) return githubDenied(response, data, "star");
  // A refusal is not an error for the page: it only means starring is
  // unavailable, so answer 200 with the reason instead of throwing.
  if (response.status === 403) {
    return json({ ...deniedBody(response, data, "star"), starred: false, allowed: false });
  }
  return fail("github_error", 502);
}

async function handleStarWrite(request, cfg, starred) {
  const token = bearerToken(request);
  if (!token) return fail("unauthorized", 401);
  if (!rateLimit(clientKey(request, "star"), 30, 60_000)) {
    return fail("too_many_requests", 429);
  }
  const { response, data } = await githubJson(
    "/user/starred/" + cfg.owner + "/" + cfg.repo,
    token,
    { method: starred ? "PUT" : "DELETE" }
  );
  if (response.status === 204) {
    const repo = await repoInfo(cfg);
    return json({
      starred,
      stargazers_count: repo ? repo.stargazers_count : null,
    });
  }
  if (response.status === 401 || response.status === 403) {
    return githubDenied(response, data, "star");
  }
  if (response.status === 404) return fail("repository_not_found", 404);
  return fail("github_error", 502);
}

async function handleCommentCreate(request, cfg) {
  const visitor = bearerToken(request);
  const token = writerToken(request, cfg);
  if (!token) return fail("server_not_configured", 503);
  const allowed = visitor
    ? rateLimit(clientKey(request, "comment"), 10, 60_000)
    : rateLimit(clientKey(request, "comment-anon"), 2, 600_000);
  if (!allowed) return fail("too_many_requests", 429);
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const comment = cleanComment(body.body);
  if (comment.error) return fail(comment.error, 400);

  // A signed-out comment is posted by the site's own account, so the issue
  // says who wrote it and how to reply.
  const text = visitor
    ? comment.text
    : comment.text + "\n\n_ثبت‌شده از سایت تا کی؟، بدون ورود._";
  const { response, data } = await githubJson(repoPath(cfg) + "/issues", token, {
    method: "POST",
    body: JSON.stringify({ title: COMMENT_TITLE, body: text }),
  });
  if (response.status === 401 || response.status === 403) {
    return githubDenied(response, data, "comment");
  }
  if (response.status === 404) return fail("repository_not_found", 404);
  if (response.status === 410) return fail("issues_disabled", 410);
  if (response.status === 422) return fail("validation_failed", 422);
  if (!response.ok || !data) return fail("github_error", 502);
  return json({ comment: publicIssue(data) }, 201);
}

async function handleReplyCreate(request, cfg, number) {
  const visitor = bearerToken(request);
  const token = writerToken(request, cfg);
  if (!token) return fail("server_not_configured", 503);
  if (!ISSUE_NUMBER_PATTERN.test(number)) return fail("invalid_issue_number", 400);
  // Signed-out replies all spend the site's own token, so they get a smaller
  // budget per visitor than the ones made with a real session.
  const allowed = visitor
    ? rateLimit(clientKey(request, "reply"), 10, 60_000)
    : rateLimit(clientKey(request, "reply-anon"), 3, 300_000);
  if (!allowed) return fail("too_many_requests", 429);
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const comment = cleanComment(body.body);
  if (comment.error) return fail(comment.error, 400);

  const { response, data } = await githubJson(
    repoPath(cfg) + "/issues/" + number + "/comments",
    token,
    {
      method: "POST",
      body: JSON.stringify({ body: comment.text }),
    }
  );
  if (response.status === 401 || response.status === 403) {
    return githubDenied(response, data, "reply");
  }
  if (response.status === 404) return fail("issue_not_found", 404);
  if (response.status === 410) return fail("issues_disabled", 410);
  if (response.status === 422) return fail("validation_failed", 422);
  if (!response.ok || !data) return fail("github_error", 502);
  return json(
    {
      reply: {
        id: data.id,
        body: data.body || "",
        created_at: data.created_at,
        html_url: data.html_url,
        user: data.user
          ? {
              login: data.user.login,
              avatar_url: data.user.avatar_url,
              html_url: data.user.html_url,
            }
          : null,
      },
    },
    201
  );
}

async function handleThreadGet(request, cfg, number) {
  if (!ISSUE_NUMBER_PATTERN.test(number)) return fail("invalid_issue_number", 400);
  const { response, data } = await githubJson(
    repoPath(cfg) + "/issues/" + number + "/comments?per_page=100"
  );
  if (!response.ok) return fail("github_error", 502);
  if (!Array.isArray(data)) return fail("github_error", 502);
  return json({
    replies: data.map((item) => ({
      id: item.id,
      body: item.body || "",
      created_at: item.created_at,
      html_url: item.html_url,
      user: item.user
        ? {
            login: item.user.login,
            avatar_url: item.user.avatar_url,
            html_url: item.user.html_url,
          }
        : null,
    })),
  });
}

/* --------------------------------------------------- editing comments */

// A comment written on the site is an issue with the comment title; the visitor
// who opened it is its author until GitHub hands the issue to somebody else.
async function ownedCommentIssue(request, cfg, number) {
  const who = await visitorIdentity(request);
  if (who.error) return { error: "unauthorized", status: 401 };
  const { response, data } = await githubJson(
    repoPath(cfg) + "/issues/" + number,
    who.token
  );
  if (response.status === 404) return { error: "issue_not_found", status: 404 };
  if (!response.ok || !data) return { error: "github_error" };
  if (data.title !== COMMENT_TITLE) return { error: "not_a_comment", status: 400 };
  if (!data.user || String(data.user.login) !== who.login) {
    return { error: "forbidden", status: 403 };
  }
  if (data.state !== "open") return { error: "comment_deleted", status: 410 };
  if (!withinEditWindow(data.created_at)) return { error: "edit_window_closed", status: 403 };
  return { who, issue: data };
}

async function handleCommentEdit(request, cfg, number) {
  if (!ISSUE_NUMBER_PATTERN.test(number)) return fail("invalid_issue_number", 400);
  if (!rateLimit(clientKey(request, "comment-edit"), 20, 60_000)) {
    return fail("too_many_requests", 429);
  }
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const comment = cleanComment(body.body);
  if (comment.error) return fail("invalid_body", 400);
  const owned = await ownedCommentIssue(request, cfg, number);
  if (owned.error) return fail(owned.error, owned.status || 502);

  const { response, data } = await githubJson(
    repoPath(cfg) + "/issues/" + number,
    owned.who.token,
    {
      method: "PATCH",
      body: JSON.stringify({ body: comment.text + "\n\n" + EDITED_MARK }),
    }
  );
  if (!response.ok || !data) return fail("github_error", 502);
  return json({ comment: publicIssue(data) });
}

async function handleCommentDelete(request, cfg, number) {
  if (!ISSUE_NUMBER_PATTERN.test(number)) return fail("invalid_issue_number", 400);
  if (!rateLimit(clientKey(request, "comment-delete"), 20, 60_000)) {
    return fail("too_many_requests", 429);
  }
  const owned = await ownedCommentIssue(request, cfg, number);
  if (owned.error) return fail(owned.error, owned.status || 502);

  // GitHub issues cannot be deleted by their author, so the text is replaced
  // and the thread is closed; the public list only shows open threads.
  const { response } = await githubJson(
    repoPath(cfg) + "/issues/" + number,
    owned.who.token,
    {
      method: "PATCH",
      body: JSON.stringify({ state: "closed", body: DELETED_MARK }),
    }
  );
  if (!response.ok) return fail("github_error", 502);
  return json({ deleted: true, number: Number(number) });
}

async function ownedReply(request, cfg, number, commentId) {
  const who = await visitorIdentity(request);
  if (who.error) return { error: "unauthorized", status: 401 };
  const { response, data } = await githubJson(
    repoPath(cfg) + "/issues/comments/" + commentId,
    who.token
  );
  if (response.status === 404) return { error: "comment_not_found", status: 404 };
  if (!response.ok || !data) return { error: "github_error" };
  const issueNumber = String(data.issue_url || "").split("/").pop();
  if (issueNumber !== String(number)) return { error: "comment_not_found", status: 404 };
  if (!data.user || String(data.user.login) !== who.login) {
    return { error: "forbidden", status: 403 };
  }
  if (!withinEditWindow(data.created_at)) return { error: "edit_window_closed", status: 403 };
  return { who, reply: data };
}

async function handleReplyEdit(request, cfg, number, commentId) {
  if (!ISSUE_NUMBER_PATTERN.test(number) || !COMMENT_ID_PATTERN.test(commentId)) {
    return fail("invalid_issue_number", 400);
  }
  if (!rateLimit(clientKey(request, "reply-edit"), 20, 60_000)) {
    return fail("too_many_requests", 429);
  }
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const comment = cleanComment(body.body);
  if (comment.error) return fail("invalid_body", 400);
  const owned = await ownedReply(request, cfg, number, commentId);
  if (owned.error) return fail(owned.error, owned.status || 502);

  const { response, data } = await githubJson(
    repoPath(cfg) + "/issues/comments/" + commentId,
    owned.who.token,
    {
      method: "PATCH",
      body: JSON.stringify({ body: comment.text + "\n\n" + EDITED_MARK }),
    }
  );
  if (!response.ok || !data) return fail("github_error", 502);
  return json({
    reply: {
      id: data.id,
      body: data.body || "",
      created_at: data.created_at,
      html_url: data.html_url,
      user: data.user
        ? {
            login: data.user.login,
            avatar_url: data.user.avatar_url,
            html_url: data.user.html_url,
          }
        : null,
    },
  });
}

async function handleReplyDelete(request, cfg, number, commentId) {
  if (!ISSUE_NUMBER_PATTERN.test(number) || !COMMENT_ID_PATTERN.test(commentId)) {
    return fail("invalid_issue_number", 400);
  }
  if (!rateLimit(clientKey(request, "reply-delete"), 20, 60_000)) {
    return fail("too_many_requests", 429);
  }
  const owned = await ownedReply(request, cfg, number, commentId);
  if (owned.error) return fail(owned.error, owned.status || 502);

  const { response } = await githubJson(
    repoPath(cfg) + "/issues/comments/" + commentId,
    owned.who.token,
    { method: "DELETE" }
  );
  if (!response.ok) return fail("github_error", 502);
  return json({ deleted: true, id: Number(commentId) });
}

/* --------------------------------------------------------- roadmap issues */

const ROADMAP_PREFIX = "[رودمپ]";
const ROADMAP_APPROVED = "roadmap-approved";
const ROADMAP_REJECTED = "roadmap-rejected";
const ROADMAP_DONE = "roadmap-done";
const ROADMAP_META_START = "<!-- takey-roadmap";
const ROADMAP_META_END = "takey-roadmap -->";
const ROADMAP_KINDS = { done: "پیاده‌شده", next: "رودمپ آینده" };
const ROADMAP_TITLE_MAX = 120;
const ROADMAP_DETAILS_MAX = 1200;
const ROADMAP_STATE_LABELS = [ROADMAP_APPROVED, ROADMAP_REJECTED, ROADMAP_DONE];
const ROADMAP_DECISIONS = ["open", "approved", "rejected", "done"];

/**
 * Every roadmap item is one Issue, so a discussion is a real GitHub thread and
 * the site owner can approve, reject or comment from the page itself. The title
 * carries the stable slug and the labels carry the decision.
 */
function roadmapTitle(slug) {
  return ROADMAP_PREFIX + " · " + slug;
}

function labelNames(issue) {
  return (issue.labels || []).map((label) =>
    typeof label === "string" ? label : label.name
  );
}

function roadmapState(issue) {
  const labels = labelNames(issue);
  if (labels.includes(ROADMAP_DONE)) return "done";
  if (labels.includes(ROADMAP_REJECTED)) return "rejected";
  if (labels.includes(ROADMAP_APPROVED)) return "approved";
  return issue.state === "closed" ? "rejected" : "open";
}

function roadmapIssueBody(item) {
  return [
    ROADMAP_META_START,
    JSON.stringify({
      v: 1,
      slug: item.slug,
      kind: item.kind,
      title: item.title,
      author: item.author,
      created: new Date().toISOString(),
    }),
    ROADMAP_META_END,
    "",
    "### " + ROADMAP_KINDS[item.kind],
    "",
    "**" + item.title + "**",
    "",
    item.details || "",
    "",
    "نویسندهٔ گفت‌وگو: @" + item.author,
    "",
    "_تأیید مالک سایت: برچسب `" +
      ROADMAP_APPROVED +
      "` · رد: `" +
      ROADMAP_REJECTED +
      "` · پیاده‌شد: `" +
      ROADMAP_DONE +
      "`._",
  ].join("\n");
}

function parseRoadmapIssue(issue) {
  if (!issue || typeof issue.title !== "string") return null;
  if (!issue.title.startsWith(ROADMAP_PREFIX)) return null;
  const raw = issue.body || "";
  const start = raw.indexOf(ROADMAP_META_START);
  const end = raw.indexOf(ROADMAP_META_END);
  let meta = {};
  if (start >= 0 && end > start) {
    try {
      meta = JSON.parse(raw.slice(start + ROADMAP_META_START.length, end).trim()) || {};
    } catch (error) {
      meta = {};
    }
  }
  const slug = String(
    meta.slug || issue.title.slice(ROADMAP_PREFIX.length).replace(/^[\s·]+/, "").trim()
  );
  if (!PROPOSAL_SLUG_PATTERN.test(slug)) return null;
  if (!ROADMAP_KINDS[meta.kind]) return null;
  return {
    number: issue.number,
    slug,
    kind: meta.kind,
    state: roadmapState(issue),
    comments: issue.comments || 0,
    created_at: issue.created_at,
    html_url: issue.html_url,
    author: issue.user && issue.user.login ? issue.user.login : "",
  };
}

function cleanRoadmapBody(body) {
  if (!body) return { error: "invalid_json" };
  const kind = String(body.kind || "");
  if (!ROADMAP_KINDS[kind]) return { error: "invalid_kind" };
  const slug = String(body.slug || "").trim().toLowerCase();
  if (!PROPOSAL_SLUG_PATTERN.test(slug)) return { error: "invalid_slug" };
  const title = String(body.title || "")
    .trim()
    .replace(/\s+/g, " ");
  if (title.length < 3 || title.length > ROADMAP_TITLE_MAX) {
    return { error: "invalid_title" };
  }
  // The text is Markdown, but it is never inserted into a page raw: the page
  // shows it with textContent, so HTML in it stays text.
  const details = String(body.details || "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (details.length > ROADMAP_DETAILS_MAX) return { error: "details_too_long" };
  return { kind, slug, title, details };
}

async function listRoadmap(cfg) {
  // Items are found by their title prefix, so reading the list does not depend
  // on the decision labels already existing in the repository.
  const url =
    GITHUB_API +
    repoPath(cfg) +
    "/issues?state=all&sort=created&direction=desc&per_page=100";
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (cfg.botToken) headers.Authorization = "token " + cfg.botToken;
  let response;
  try {
    response = await fetch(url, { headers, cf: { cacheTtl: 30 } });
  } catch (error) {
    return { error: true, status: 0 };
  }
  if (!response.ok) return { error: true, status: response.status };
  let issues = [];
  try {
    issues = await response.json();
  } catch (error) {
    return { error: true, status: 502 };
  }
  if (!Array.isArray(issues)) return { error: true, status: 502 };
  return {
    items: issues
      .filter((issue) => !issue.pull_request)
      .map(parseRoadmapIssue)
      .filter(Boolean),
  };
}

async function handleRoadmapList(cfg) {
  const result = await listRoadmap(cfg);
  return result.error
    ? json({ error: "github_error", github_status: result.status || 0 }, 502)
    : json({ items: result.items });
}

async function handleRoadmapThread(request, cfg) {
  const token = bearerToken(request);
  if (!token) return fail("unauthorized", 401);
  if (!rateLimit(clientKey(request, "roadmap"), 5, 600_000)) {
    return fail("too_many_requests", 429);
  }
  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const item = cleanRoadmapBody(body);
  if (item.error) return fail(item.error, 400);

  // The author always comes from the token, never from the request body.
  const me = await githubJson("/user", token);
  if (me.response.status === 401) return fail("unauthorized", 401);
  if (!me.response.ok || !me.data || !me.data.login) return fail("github_error", 502);
  item.author = me.data.login;

  const list = await listRoadmap(cfg);
  if (list.error) return fail("github_error", 502);
  const existing = list.items.find((entry) => entry.slug === item.slug);
  if (existing) return json({ item: existing, existing: true });

  // The Issue is written with the visitor's own token, so GitHub records the
  // discussion on behalf of the account that opened it.
  const { response, data } = await githubJson(repoPath(cfg) + "/issues", token, {
    method: "POST",
    body: JSON.stringify({
      title: roadmapTitle(item.slug),
      body: roadmapIssueBody(item),
    }),
  });
  if (response.status === 401 || response.status === 403) {
    return githubDenied(response, data, "roadmap");
  }
  if (response.status === 404) return fail("repository_not_found", 404);
  if (response.status === 410) return fail("issues_disabled", 410);
  if (response.status === 422) return fail("validation_failed", 422);
  if (!response.ok || !data) return fail("github_error", 502);
  const created = parseRoadmapIssue(data);
  if (!created) return fail("github_error", 502);
  return json({ item: created }, 201);
}

async function handleRoadmapState(request, cfg, number) {
  if (!ISSUE_NUMBER_PATTERN.test(number)) return fail("invalid_issue_number", 400);
  const token = bearerToken(request);
  if (!token) return fail("unauthorized", 401);
  if (!rateLimit(clientKey(request, "roadmap-state"), 30, 60_000)) {
    return fail("too_many_requests", 429);
  }

  // Only the site owner decides: the Worker checks the token's own login, so a
  // hidden button in the page is never the gate.
  const me = await githubJson("/user", token);
  if (me.response.status === 401) return fail("unauthorized", 401);
  if (!me.response.ok || !me.data || !me.data.login) return fail("github_error", 502);
  if (String(me.data.login).toLowerCase() !== cfg.ownerLogin.toLowerCase()) {
    return fail("owner_only", 403);
  }

  const body = await readJson(request);
  if (!body) return fail("invalid_json", 400);
  const decision = String(body.decision || "");
  if (!ROADMAP_DECISIONS.includes(decision)) return fail("invalid_decision", 400);

  const issuePath = repoPath(cfg) + "/issues/" + number;
  const issue = await githubJson(issuePath, token);
  if (issue.response.status === 404) return fail("issue_not_found", 404);
  if (!issue.response.ok || !issue.data) return fail("github_error", 502);
  if (!parseRoadmapIssue(issue.data)) return fail("not_a_roadmap_item", 404);

  const labelsPath = issuePath + "/labels";
  for (const name of ROADMAP_STATE_LABELS) {
    await githubJson(labelsPath + "/" + encodeURIComponent(name), token, {
      method: "DELETE",
    });
  }
  if (decision !== "open") {
    const labeled = await githubJson(labelsPath, token, {
      method: "POST",
      body: JSON.stringify({ labels: ["roadmap-" + decision] }),
    });
    if (!labeled.response.ok) return fail("github_error", 502);
  }
  const patch =
    decision === "rejected"
      ? { state: "closed", state_reason: "not_planned" }
      : decision === "done"
      ? { state: "closed", state_reason: "completed" }
      : { state: "open" };
  const updated = await githubJson(issuePath, token, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return json({ ok: updated.response.ok, decision });
}

/* ----------------------------------------------------------------- router */

export default {
  async fetch(request, env) {
    const cfg = config(env);
    const url = new URL(request.url);
    const cors = buildCors(request, cfg);
    const method = request.method;

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const origin = request.headers.get("Origin");
    if (origin && !cfg.allowedOrigins.includes(origin)) {
      return fail("origin_not_allowed", 403, cors);
    }

    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      let response;

      if (path === "/health" && method === "GET") {
        response = json({ ok: true, service: "takey-auth", time: new Date().toISOString() });
      } else if (path === "/config" && method === "GET") {
        response = json({
          client_id: cfg.oauthClientId || cfg.clientId,
          mode: cfg.oauthClientId ? "oauth_app" : "app",
          auth_mode: cfg.oauthClientId ? "oauth_app" : "app",
          scope: cfg.oauthClientId ? cfg.oauthScope : "",
          guest_writes: Boolean(cfg.botToken),
          // The form on this site is the only way to submit: the visitor's own
          // token writes the issue, so nothing is sent off to GitHub's pages.
          proposal_submit: "in_page",
          app_id: cfg.appId,
          repo: cfg.owner + "/" + cfg.repo,
          callback_url: cfg.callbackUrl,
          comment_title: COMMENT_TITLE,
          max_comment_length: MAX_COMMENT_LENGTH,
          owner: cfg.ownerLogin,
          proposal_kinds: PROPOSAL_KINDS,
        });
      } else if (path === "/oauth/exchange" && method === "POST") {
        response = await handleExchange(request, env, cfg);
      } else if (path === "/oauth/refresh" && method === "POST") {
        response = await handleRefresh(request, env, cfg);
      } else if (path === "/api/me" && method === "GET") {
        response = await handleMe(request, cfg);
      } else if (path === "/api/repo" && method === "GET") {
        const repo = await repoInfo(cfg);
        if (!repo) {
          response = fail("github_error", 502);
        } else {
          response = json({
            full_name: repo.full_name,
            html_url: repo.html_url,
            stargazers_count: repo.stargazers_count,
            forks_count: repo.forks_count,
            open_issues_count: repo.open_issues_count,
            private: repo.private,
          });
        }
      } else if (path === "/api/star" && method === "GET") {
        response = await handleStarGet(request, cfg);
      } else if (path === "/api/star" && method === "PUT") {
        response = await handleStarWrite(request, cfg, true);
      } else if (path === "/api/star" && method === "DELETE") {
        response = await handleStarWrite(request, cfg, false);
      } else if (path === "/api/comments" && method === "GET") {
        const result = await listComments(cfg);
        response = result.error
          ? fail("github_error", 502)
          : json({ comments: result.comments });
      } else if (path === "/api/comments" && method === "POST") {
        response = await handleCommentCreate(request, cfg);
      } else if (/^\/api\/comments\/[^/]+$/.test(path) && method === "GET") {
        response = await handleThreadGet(request, cfg, path.split("/").pop());
      } else if (/^\/api\/comments\/[^/]+\/replies$/.test(path) && method === "POST") {
        response = await handleReplyCreate(request, cfg, path.split("/")[3]);
      } else if (/^\/api\/comments\/[^/]+\/edit$/.test(path) && method === "POST") {
        response = await handleCommentEdit(request, cfg, path.split("/")[3]);
      } else if (/^\/api\/comments\/[^/]+\/delete$/.test(path) && method === "POST") {
        response = await handleCommentDelete(request, cfg, path.split("/")[3]);
      } else if (/^\/api\/comments\/[^/]+\/replies\/[^/]+\/edit$/.test(path) && method === "POST") {
        const parts = path.split("/");
        response = await handleReplyEdit(request, cfg, parts[3], parts[5]);
      } else if (/^\/api\/comments\/[^/]+\/replies\/[^/]+$/.test(path) && method === "DELETE") {
        const parts = path.split("/");
        response = await handleReplyDelete(request, cfg, parts[3], parts[5]);
      } else if (path === "/api/proposals" && method === "GET") {
        response = await handleProposalList(cfg);
      } else if (path === "/api/proposals" && method === "POST") {
        response = await handleProposalCreate(request, cfg);
      } else if (path === "/api/proposals/form" && method === "POST") {
        response = await handleProposalForm(request, cfg);
      } else if (/^\/api\/proposals\/[^/]+$/.test(path) && method === "GET") {
        response = await handleProposalGet(request, cfg, path.split("/").pop());
      } else if (path === "/api/roadmap" && method === "GET") {
        response = await handleRoadmapList(cfg);
      } else if (path === "/api/roadmap/thread" && method === "POST") {
        response = await handleRoadmapThread(request, cfg);
      } else if (/^\/api\/roadmap\/[^/]+\/state$/.test(path) && method === "POST") {
        response = await handleRoadmapState(request, cfg, path.split("/")[3]);
      } else if (/^\/api\/proposals\/[^/]+\/review$/.test(path) && method === "POST") {
        response = await handleProposalReview(request, cfg, path.split("/")[3]);
      } else {
        response = fail("not_found", 404);
      }

      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors)) headers.set(key, value);
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      console.error("takey-auth failure", error && error.message);
      return fail("internal_error", 500, cors);
    }
  },
};
