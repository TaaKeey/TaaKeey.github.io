/**
 * TaKey — GitHub login, starring and comments for the static site.
 *
 * Everything goes through the Cloudflare Worker (config.apiBase); the browser
 * never calls api.github.com for stars or comments. Tokens stay in localStorage.
 */
(() => {
  const config = Object.assign(
    {
      apiBase: "",
      repo: "TaaKeey/TaaKeey.github.io",
      commentTitle: "[دیدگاه سایت] نظر بازدیدکننده",
      maxComment: 500,
      callbackUrl: "https://taakeey.github.io/auth/callback.html",
      homeUrl: "https://taakeey.github.io/",
    },
    window.TAKEY_CONFIG || {}
  );

  const SESSION_KEY = "takey.auth.v1";
  const PENDING_KEY = "takey.auth.pending.v1";
  const RETURN_KEY = "takey.auth.return.v1";
  const DRAFT_KEY = "takey.comment.draft.v2";
  const LEGACY_DRAFT_KEY = "takey.comment.draft.v1";
  // The login of the account that already starred the project, so the site
  // never stars twice and an unfollow stays undone.
  const AUTO_STAR_KEY = "takey.star.done.v1";
  const REFRESH_MARGIN_MS = 60 * 1000;
  const PENDING_TTL_MS = 10 * 60 * 1000;

  let refreshing = null;

  class AuthError extends Error {
    constructor(code, status) {
      super(code);
      this.code = code;
      this.status = status || 0;
    }
  }

  function baseUrl() {
    if (config.apiBase) return config.apiBase.replace(/\/+$/, "");
    return "";
  }

  function configured() {
    return Boolean(baseUrl());
  }

  let infoCache = null;

  async function configInfo() {
    if (!infoCache) {
      try {
        infoCache = (await rawRequest("/config")) || {};
      } catch (error) {
        infoCache = {};
      }
    }
    return infoCache;
  }

  // True when the Worker holds its own token, so writing needs no sign-in.
  async function guestWrites() {
    const info = await configInfo();
    return Boolean(info.guest_writes);
  }

  /* ------------------------------------------------------------- crypto */

  function randomString(bytes) {
    const buffer = new Uint8Array(bytes);
    crypto.getRandomValues(buffer);
    let binary = "";
    for (const byte of buffer) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  async function challengeFor(verifier) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(verifier)
    );
    let binary = "";
    const bytes = new Uint8Array(digest);
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  /* ------------------------------------------------------------ session */

  function readSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      const session = JSON.parse(raw);
      if (!session || !session.access_token) return null;
      return session;
    } catch (error) {
      return null;
    }
  }

  function writeSession(session) {
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch (error) {
      /* storage may be full or blocked */
    }
  }

  function clearSession() {
    try {
      localStorage.removeItem(SESSION_KEY);
    } catch (error) {
      /* ignore */
    }
  }

  function expired(session) {
    if (!session.expires_at) return false;
    return Date.now() >= Number(session.expires_at) - REFRESH_MARGIN_MS;
  }

  function storeTokens(tokens, user) {
    const session = {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token || null,
      expires_at: tokens.expires_at || 0,
      user: user || (readSession() || {}).user || null,
    };
    writeSession(session);
    return session;
  }

  function setUser(user) {
    const session = readSession();
    if (!session) return null;
    session.user = user;
    writeSession(session);
    return session;
  }

  /* -------------------------------------------------------------- http */

  async function rawRequest(path, options) {
    const base = baseUrl();
    if (!base) throw new AuthError("not_configured");
    const init = {
      method: (options && options.method) || "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
    };
    if (options && options.token) {
      init.headers.Authorization = "Bearer " + options.token;
    }
    if (options && options.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    let response;
    try {
      response = await fetch(base + path, init);
    } catch (error) {
      throw new AuthError("network_error");
    }

    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    if (!response.ok) {
      const code = (data && data.error) || "request_failed";
      const error = new AuthError(code, response.status);
      error.detail = data;
      throw error;
    }
    return data;
  }

  async function refreshSession(session) {
    if (!session || !session.refresh_token) return null;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const tokens = await rawRequest("/oauth/refresh", {
          method: "POST",
          body: { refresh_token: session.refresh_token },
        });
        return storeTokens(tokens);
      } catch (error) {
        if (error instanceof AuthError && error.status >= 400 && error.status < 500) {
          clearSession();
          return null;
        }
        throw error;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  async function ensureSession() {
    let session = readSession();
    if (!session) return null;
    if (expired(session)) {
      session = await refreshSession(session);
      if (!session) return null;
    }
    return session;
  }

  async function authorized(path, options) {
    const opts = Object.assign({}, options);
    let session = await ensureSession();
    if (!session) throw new AuthError("unauthorized", 401);
    try {
      return await rawRequest(path, Object.assign(opts, { token: session.access_token }));
    } catch (error) {
      if (error instanceof AuthError && error.status === 401) {
        const next = await refreshSession(session);
        if (!next) throw new AuthError("unauthorized", 401);
        return rawRequest(path, Object.assign(opts, { token: next.access_token }));
      }
      throw error;
    }
  }

  /* --------------------------------------------------------------- auth */

  const GUIDE_STYLE_ID = "takey-login-guide-style";

  function guideStyles() {
    if (document.getElementById(GUIDE_STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = GUIDE_STYLE_ID;
    style.textContent =
      ".takey-login-guide{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:18px;background:#0b0d0ac9;backdrop-filter:blur(4px)}" +
      ".takey-login-guide .tlg-card{width:min(460px,100%);max-height:92vh;overflow:auto;background:#191c17;border:1px solid #3b4134;border-radius:18px;padding:22px;color:#f4f2e9;font-family:Tahoma,'Segoe UI',Arial,sans-serif;line-height:1.95;box-shadow:0 24px 70px #000a}" +
      ".takey-login-guide h2{margin:0 0 8px;font-size:19px;color:#f4f2e9}" +
      ".takey-login-guide .tlg-lead{margin:0 0 12px;font-size:13px;color:#c8ccc0}" +
      ".takey-login-guide .tlg-list{margin:0;padding:0 18px 0 0;font-size:13px;color:#d6d8d0}" +
      ".takey-login-guide .tlg-list li{margin:6px 0}" +
      ".takey-login-guide .tlg-list b{direction:ltr;display:inline-block;color:#dfff55;font-family:inherit}" +
      ".takey-login-guide .tlg-note{margin:12px 0 0;font-size:11px;color:#9aa092}" +
      ".takey-login-guide .tlg-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:16px}" +
      ".takey-login-guide .tlg-go,.takey-login-guide .tlg-cancel{border:0;cursor:pointer;font:inherit;font-size:13px;padding:10px 18px;border-radius:999px;font-weight:bold}" +
      ".takey-login-guide .tlg-go{background:#dfff55;color:#171a14}" +
      ".takey-login-guide .tlg-cancel{background:transparent;border:1px solid #5c6350;color:#c8ccc0}" +
"      .takey-login-guide .tlg-admin{margin-top:14px;border-top:1px solid #31362b;padding-top:10px;font-size:11.5px;color:#9aa092}" +
      ".takey-login-guide .tlg-admin summary{cursor:pointer;color:#c8ccc0}" +
      ".takey-login-guide .tlg-admin code{display:block;direction:ltr;text-align:left;margin:6px 0;padding:6px 8px;border-radius:8px;background:#11140f;border:1px solid #343a2e;color:#dfff55;font-size:11px;overflow-wrap:anywhere}" +
      ".takey-login-guide .tlg-admin a{color:#e4bd64}" +
      "body.takey-guide-open{overflow:hidden}";
    document.head.appendChild(style);
  }

  // A short Persian guide shown before the browser leaves for the sign-in page,
  // so a visitor without an account knows to press Create account and use Google.
  function askLoginGuide() {
    return new Promise((resolve) => {
      guideStyles();
      const overlay = document.createElement("div");
      overlay.className = "takey-login-guide";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.setAttribute("aria-labelledby", "takey-login-guide-title");
      overlay.innerHTML =
        '<div class="tlg-card">' +
        '<h2 id="takey-login-guide-title">ورود به حساب سایت</h2>' +
        '<p class="tlg-lead">برای نوشتن دیدگاه یا ثبت پیشنهاد، یک بار وارد حساب کاربری می‌شوی. بعد از آن همه‌چیز همین‌جا داخل سایت انجام می‌شود؛ لازم نیست دوباره جایی بروی.</p>' +
        '<ol class="tlg-list">' +
        '<li>در صفحهٔ بعد، اگر حساب نداری، دکمهٔ <b>Create account</b> را بزن.</li>' +
        '<li>در همان صفحه <b>Continue with Google</b> را انتخاب کن و با حساب گوگل خودت ثبت‌نام کن.</li>' +
        '<li>اگر از قبل حساب داری، فقط <b>Continue</b> را بزن و رمزت را وارد کن.</li>' +
        '<li>در پایان، دکمهٔ <b>Authorize</b> را بزن تا به همین سایت برگردی.</li>' +
        '</ol>' +
        '<p class="tlg-note">این ورود فقط برای ثبت دیدگاه و پیشنهاد است؛ رمز حساب در سایت ذخیره نمی‌شود.</p>' +
        '<details class="tlg-admin"><summary>اگر خطای redirect_uri دیدی (برای مدیر سایت)</summary>' +
        '<p>این سایت از اپ «GoldenRial Connect» (شناسهٔ ۶۰۳۲۳۷۳) استفاده می‌کند. در تنظیمات همین اپ، بخش «Identifying and authorizing users»، این آدرس باید در فهرست Callback URL باشد و ذخیره شود:</p>' +
        '<code>https://taakeey.github.io/auth/callback.html</code>' +
        '<p><a href="https://github.com/settings/apps/goldenrial-connect" target="_blank" rel="noopener">بازکردن تنظیمات همین اپ</a></p>' +
        '</details>' +
        '<div class="tlg-actions"><button type="button" class="tlg-go">ادامه و ورود</button><button type="button" class="tlg-cancel">فعلاً نه</button></div>' +
        '</div>';
      const previous = document.activeElement;
      function close(value) {
        document.removeEventListener("keydown", onKey);
        overlay.remove();
        document.body.classList.remove("takey-guide-open");
        if (previous && previous.focus) previous.focus();
        resolve(value);
      }
      function onKey(event) {
        if (event.key === "Escape") close(false);
      }
      overlay.querySelector(".tlg-go").addEventListener("click", () => close(true));
      overlay.querySelector(".tlg-cancel").addEventListener("click", () => close(false));
      overlay.addEventListener("click", (event) => {
        if (event.target === overlay) close(false);
      });
      document.addEventListener("keydown", onKey);
      document.body.classList.add("takey-guide-open");
      document.body.appendChild(overlay);
      const go = overlay.querySelector(".tlg-go");
      if (go && go.focus) go.focus();
    });
  }

  function login(returnTo) {
    if (!configured()) return Promise.reject(new AuthError("not_configured"));
    const verifier = randomString(48);
    const state = randomString(24);
    const pending = {
      verifier,
      state,
      created_at: Date.now(),
      return_to: returnTo || location.pathname + location.search + location.hash,
    };
    try {
      localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    } catch (error) {
      /* ignore */
    }
    return Promise.all([challengeFor(verifier), rawRequest("/config")]).then(
      (results) => {
        const challenge = results[0];
        const info = results[1] || {};
        if (!info.client_id) throw new AuthError("not_configured");
        const target = new URL("https://github.com/login/oauth/authorize");
        target.searchParams.set("client_id", info.client_id);
        target.searchParams.set("redirect_uri", info.callback_url || config.callbackUrl);
        target.searchParams.set("state", state);
        if (info.mode === "oauth_app") {
          // A classic OAuth App asks for scopes and needs no PKCE or install.
          target.searchParams.set("scope", info.scope || "public_repo");
        } else {
          target.searchParams.set("code_challenge", challenge);
          target.searchParams.set("code_challenge_method", "S256");
        }
        target.searchParams.set("allow_signup", "true");
        return askLoginGuide().then((proceed) => {
          if (proceed) location.assign(target.toString());
          return null;
        });
      }
    );
  }

  function readPending() {
    try {
      const raw = localStorage.getItem(PENDING_KEY);
      if (!raw) return null;
      const pending = JSON.parse(raw);
      if (!pending || !pending.verifier || !pending.state) return null;
      if (Date.now() - Number(pending.created_at || 0) > PENDING_TTL_MS) return null;
      return pending;
    } catch (error) {
      return null;
    }
  }

  function dropPending() {
    try {
      localStorage.removeItem(PENDING_KEY);
    } catch (error) {
      /* ignore */
    }
  }

  async function completeLogin() {
    const params = new URLSearchParams(location.search);
    const code = params.get("code") || "";
    const state = params.get("state") || "";
    const failed = params.get("error");

    if (failed) {
      dropPending();
      throw new AuthError("login_cancelled");
    }
    if (!code) throw new AuthError("missing_code");

    const pending = readPending();
    if (!pending) throw new AuthError("missing_pending_login");
    if (state !== pending.state) throw new AuthError("state_mismatch");

    const tokens = await rawRequest("/oauth/exchange", {
      method: "POST",
      body: {
        code,
        code_verifier: pending.verifier,
        redirect_uri: config.callbackUrl,
      },
    });
    dropPending();
    storeTokens(tokens);

    try {
      const user = await authorized("/api/me");
      setUser(user);
    } catch (error) {
      /* the token still works; the profile is fetched on the next page load */
    }

    const target = pending.return_to || config.homeUrl;
    try {
      localStorage.setItem(RETURN_KEY, target);
    } catch (error) {
      /* ignore */
    }
    return target;
  }

  function logout() {
    clearSession();
    return Promise.resolve();
  }

  function session() {
    return readSession();
  }

  async function me() {
    const user = await authorized("/api/me");
    setUser(user);
    return user;
  }

  // Public call: no session needed (the proposals list is public).
  function request(path, options) {
    return rawRequest(path, options);
  }

  // Authenticated call: "Contributions" need the signed-in token.
  function api(path, options) {
    return authorized(path, options);
  }

  // The no-install fallback: the Worker returns a prefilled issue form address.
  function proposalForm(body) {
    return authorized("/api/proposals/form", { method: "POST", body });
  }

  // /config tells the page whether it can submit in place or must use GitHub.
  function siteConfig() {
    return configInfo();
  }

  /* ------------------------------------------------------------- actions */

  async function starStatus() {
    return authorized("/api/star");
  }

  async function setStar(starred) {
    const result = await authorized("/api/star", {
      method: starred ? "PUT" : "DELETE",
    });
    if (starred) rememberStar(sessionLogin());
    return result;
  }

  // Starring the repository is how the site shows support, so a signed-in
  // visitor stars it without pressing anything. It runs once per account and
  // stays quiet when the account is not allowed to star.
  let autoStarRun = null;

  function sessionLogin() {
    const current = readSession();
    return current && current.user && current.user.login ? String(current.user.login) : "";
  }

  function rememberStar(login) {
    if (!login) return;
    try {
      localStorage.setItem(AUTO_STAR_KEY, login);
    } catch (error) {
      /* ignore */
    }
  }

  function starRemembered(login) {
    try {
      return Boolean(login) && localStorage.getItem(AUTO_STAR_KEY) === login;
    } catch (error) {
      return false;
    }
  }

  function starEvent(detail) {
    try {
      window.dispatchEvent(new CustomEvent("takey:star", { detail }));
    } catch (error) {
      /* ignore */
    }
  }

  function autoStar() {
    if (autoStarRun) return autoStarRun;
    autoStarRun = (async () => {
      let current = await ensureSession();
      if (!current) return null;
      let user = current.user;
      if (!user || !user.login) {
        try {
          user = await me();
        } catch (error) {
          return null;
        }
      }
      const login = user && user.login ? String(user.login) : "";
      if (!login) return null;
      if (starRemembered(login)) return { starred: true, cached: true };

      let status = null;
      try {
        status = await authorized("/api/star");
      } catch (error) {
        return null;
      }
      if (!status || status.starred) {
        rememberStar(login);
        return { starred: true, allowed: !status || status.allowed !== false };
      }
      if (status.allowed === false) {
        return { starred: false, allowed: false, message: status.message || "" };
      }
      try {
        const result = await authorized("/api/star", { method: "PUT" });
        rememberStar(login);
        starEvent({ starred: true, stargazers_count: result && result.stargazers_count });
        return { starred: true, stargazers_count: result && result.stargazers_count };
      } catch (error) {
        return null;
      }
    })().finally(() => {
      autoStarRun = null;
    });
    return autoStarRun;
  }

  async function repoInfo() {
    return rawRequest("/api/repo");
  }

  async function listComments() {
    const data = await rawRequest("/api/comments");
    return data.comments || [];
  }

  async function thread(number) {
    const data = await rawRequest("/api/comments/" + encodeURIComponent(number));
    return data.replies || [];
  }

  async function postComment(text) {
    // Comments are open to everyone: without a session the Worker signs with
    // the site's own token.
    if (!readSession()) {
      if (!(await guestWrites())) throw new AuthError("unauthorized", 401);
      return rawRequest("/api/comments", { method: "POST", body: { body: text } });
    }
    return authorized("/api/comments", {
      method: "POST",
      body: { body: text },
    });
  }

  async function postReply(number, text) {
    const session = readSession();
    // Replies are open to everyone: without a session the Worker signs with the
    // site's own token, so the same page can post straight away.
    if (!session) {
      if (!(await guestWrites())) throw new AuthError("unauthorized", 401);
      return rawRequest(
        "/api/comments/" + encodeURIComponent(number) + "/replies",
        { method: "POST", body: { body: text } }
      );
    }
    return authorized(
      "/api/comments/" + encodeURIComponent(number) + "/replies",
      { method: "POST", body: { body: text } }
    );
  }

  // A visitor can change their own comment or reply for a short while; the
  // Worker checks that the signed-in account is the author of that text.
  async function editComment(number, text) {
    return authorized("/api/comments/" + encodeURIComponent(number) + "/edit", {
      method: "POST",
      body: { body: text },
    });
  }

  async function deleteComment(number) {
    return authorized("/api/comments/" + encodeURIComponent(number) + "/delete", {
      method: "POST",
    });
  }

  async function editReply(number, id, text) {
    return authorized(
      "/api/comments/" + encodeURIComponent(number) + "/replies/" + encodeURIComponent(id) + "/edit",
      { method: "POST", body: { body: text } }
    );
  }

  async function deleteReply(number, id) {
    return authorized(
      "/api/comments/" + encodeURIComponent(number) + "/replies/" + encodeURIComponent(id),
      { method: "DELETE" }
    );
  }

  /* -------------------------------------------------------------- drafts */

  // Every text box on the site keeps its own draft, so the comment box, a
  // reply box and an edit box never overwrite each other and text survives the
  // round trip to the sign-in page.
  function draftKey(scope) {
    return scope && scope !== "main" ? DRAFT_KEY + ":" + scope : DRAFT_KEY;
  }

  function saveDraft(text, scope) {
    try {
      localStorage.setItem(draftKey(scope), text);
    } catch (error) {
      /* ignore */
    }
  }

  function loadDraft(scope) {
    try {
      const value = localStorage.getItem(draftKey(scope));
      if (value) return value;
      if (!scope || scope === "main") {
        return localStorage.getItem(LEGACY_DRAFT_KEY) || "";
      }
      return "";
    } catch (error) {
      return "";
    }
  }

  function clearDraft(scope) {
    try {
      localStorage.removeItem(draftKey(scope));
      if (!scope || scope === "main") localStorage.removeItem(LEGACY_DRAFT_KEY);
    } catch (error) {
      /* ignore */
    }
  }

  function takeReturnTo() {
    let value = "";
    try {
      value = localStorage.getItem(RETURN_KEY) || "";
      localStorage.removeItem(RETURN_KEY);
    } catch (error) {
      value = "";
    }
    return value;
  }

  /* ------------------------------------------------------------- messages */

  // No message ever asks a contributor to install a GitHub App: installing on
  // your own account cannot grant access to a repository you do not own.
  function permissionHint(error) {
    const detail = error && error.detail;
    if (!detail || typeof detail !== "object") return "";
    if (detail.action === "star") {
      return "برای این کار دسترسی حساب کامل نیست؛ یک بار خارج و دوباره وارد شوید.";
    }
    if (detail.action === "proposal") {
      return "ثبت پیشنهاد با این حساب ممکن نشد؛ یک بار خارج و دوباره وارد شوید.";
    }
    if (detail.action === "roadmap") {
      return "ساخت بحث رودمپ با این حساب ممکن نشد؛ کمی بعد دوباره تلاش کنید.";
    }
    if (detail.action === "comment" || detail.action === "reply") {
      return "برای ثبت دیدگاه، یک بار خارج و دوباره وارد شوید تا اجازه‌ها به‌روز شوند.";
    }
    return "";
  }

  function messageFor(error) {
    const code = error && error.code ? error.code : "request_failed";
    if (code === "forbidden" || (error && error.status === 403)) {
      const hint = permissionHint(error);
      const reason =
        error && error.detail && error.detail.message
          ? " (پاسخ سرور: " + error.detail.message + ")"
          : "";
      return (hint || "حساب شما اجازه انجام این کار را ندارد.") + reason;
    }
    const table = {
      not_configured: "اتصال به سرور تأیید هویت هنوز تنظیم نشده است.",
      invalid_kind: "نوع پیشنهاد معتبر نیست.",
      invalid_slug:
        "مسیر پیشنهادی باید ۲ تا ۴۱ نویسهٔ حروف کوچک لاتین و خط تیره باشد.",
      invalid_title: "عنوان باید بین ۶ تا ۹۰ نویسه باشد.",
      invalid_summary: "خلاصه باید نوشته شود و حداکثر ۲۲۰ نویسه باشد.",
      content_too_short: "متن پیشنهاد باید دست‌کم ۱۲۰ نویسه باشد.",
      content_too_long: "متن پیشنهاد بیشتر از ۲۰٬۰۰۰ نویسه است.",
      owner_only: "فقط مالک سایت می‌تواند پیشنهادها را تأیید یا رد کند.",
      invalid_decision: "تصمیم بررسی معتبر نیست.",
      issue_not_found: "این پیشنهاد پیدا نشد.",
      not_a_proposal: "این مورد یک پیشنهاد مشارکت نیست.",
      not_a_roadmap_item: "این مورد در رودمپ نیست.",
      details_too_long: "متن این مورد بیش از ۱٬۲۰۰ نویسه است.",
      invalid_decision: "تصمیم بررسی معتبر نیست.",
      unauthorized: "برای این کار باید وارد حساب سایت شوید.",
      network_error: "ارتباط با سرور برقرار نشد. کمی بعد دوباره تلاش کنید.",
      login_cancelled: "ورود لغو شد.",
      missing_code: "پاسخ ورود کامل نبود؛ دوباره تلاش کنید.",
      missing_pending_login: "درخواست ورود منقضی شده است؛ دوباره دکمه ورود را بزنید.",
      state_mismatch: "درخواست ورود معتبر نبود؛ دوباره تلاش کنید.",
      too_many_requests: "درخواست‌ها زیاد شده‌اند؛ یک دقیقه بعد دوباره تلاش کنید.",
      forbidden: "حساب شما اجازه انجام این کار را ندارد.",
      not_a_comment: "این مورد یک دیدگاه سایت نیست.",
      comment_not_found: "این پاسخ پیدا نشد.",
      comment_deleted: "این دیدگاه قبلاً حذف شده است.",
      edit_window_closed: "مهلت ویرایش این نوشته گذشته است؛ می‌توانی در همان بحث دوباره بنویسی.",
      repository_not_found: "پایگاه دادهٔ سایت در دسترس نیست.",
      issues_disabled: "ثبت دیدگاه در سایت غیرفعال است.",
      validation_failed: "متن دیدگاه پذیرفته نشد؛ کوتاه‌تر بنویسید.",
      invalid_body: "متن دیدگاه معتبر نیست.",
      invalid_json: "درخواست معتبر نبود؛ صفحه را دوباره بارگذاری کنید.",
      server_not_configured: "سرور دیدگاه‌ها هنوز کامل تنظیم نشده است.",
      invalid_redirect_uri: "آدرس بازگشت ورود معتبر نیست.",
    };
    return table[code] || "انجام این کار ممکن نشد؛ کمی بعد دوباره تلاش کنید.";
  }

  window.TaKeyAuth = {
    config,
    configured,
    login,
    completeLogin,
    logout,
    session,
    me,
    request,
    api,
    proposalForm,
    siteConfig,
    ensureSession,
    starStatus,
    setStar,
    autoStar,
    repoInfo,
    listComments,
    thread,
    postComment,
    postReply,
    editComment,
    deleteComment,
    editReply,
    deleteReply,
    guestWrites,
    saveDraft,
    loadDraft,
    clearDraft,
    takeReturnTo,
    messageFor,
  };

  // Any page that loads with a session finishes the support automatically:
  // signing in anywhere is enough, the visitor never has to press the button.
  if (readSession()) {
    Promise.resolve()
      .then(() => autoStar())
      .catch(() => {});
  }
})();
