/**
 * TaKey — مشارکت مردمی (community contributions).
 *
 * The page talks to the same Worker as the comments: proposals are issues in
 * the repository, the preview lives at contribute/#/u/<login>/<slug>, and only
 * the site owner can approve or reject a proposal. Nothing here writes to the
 * repository directly; an approved issue is applied by a GitHub Action.
 */
(() => {
  const config = Object.assign(
    {
      apiBase: "",
      repo: "TaaKeey/TaaKeey.github.io",
      owner: "Iran-ian",
      callbackUrl: "https://taakeey.github.io/auth/callback.html",
      homeUrl: "https://taakeey.github.io/",
    },
    window.TAKEY_CONFIG || {}
  );
  const auth = window.TaKeyAuth;
  const OWNER = String(config.owner || "Iran-ian").toLowerCase();
  const SITE = "https://taakeey.github.io";
  const KIND_LABELS = { page: "صفحهٔ جدید", content: "محتوای تحلیلی", edit: "پیشنهاد ویرایش" };
  const MAX_CONTENT = 20000;

  const el = (id) => document.getElementById(id);
  const fa = (value) => Number(value).toLocaleString("fa-IR");

  let published = [];
  let proposals = [];
  let me = null;
  let busy = false;

  /* ------------------------------------------------------------- helpers */

  function h(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key === "href") node.href = value;
        else if (key === "src") node.src = value;
        else if (key === "onclick") node.addEventListener("click", value);
        else if (key === "target") {
          node.target = value;
          node.rel = "noopener";
        } else if (value !== undefined && value !== null) node.setAttribute(key, value);
      }
    }
    if (children) {
      for (const child of [].concat(children)) {
        if (child) node.append(child);
      }
    }
    return node;
  }

  function stateBox(text) {
    return h("div", { class: "state", text });
  }

  function setStatus(node, text, tone) {
    if (!node) return;
    node.textContent = text || "";
    node.classList.remove("error", "ok");
    if (tone) node.classList.add(tone);
  }

  /* ---------------------------------------------------------------- text */

  function escapeHtml(value) {
    return String(value === undefined || value === null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function inline(text) {
    let out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
    out = out.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" rel="noopener nofollow">$1</a>'
    );
    return out;
  }

  // A small Markdown reader: HTML is escaped first, so a proposal can never
  // run markup from a contributor.
  function renderMarkdown(source) {
    const lines = String(source || "").replace(/\r\n/g, "\n").split("\n");
    const html = [];
    let list = null;
    let paragraph = [];
    let inCode = false;
    let code = [];

    const flushParagraph = () => {
      if (!paragraph.length) return;
      html.push("<p>" + inline(paragraph.join(" ")) + "</p>");
      paragraph = [];
    };
    const closeList = () => {
      if (!list) return;
      html.push("</" + list + ">");
      list = null;
    };

    for (const raw of lines) {
      const line = raw.replace(/\s+$/, "");
      if (/^```/.test(line)) {
        if (inCode) {
          html.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
          code = [];
          inCode = false;
        } else {
          flushParagraph();
          closeList();
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        code.push(raw);
        continue;
      }
      if (!line.trim()) {
        flushParagraph();
        closeList();
        continue;
      }
      const heading = /^(#{2,4})\s+(.*)$/.exec(line);
      if (heading) {
        flushParagraph();
        closeList();
        const level = heading[1].length;
        html.push("<h" + level + ">" + inline(heading[2]) + "</h" + level + ">");
        continue;
      }
      if (/^[-*]\s+/.test(line)) {
        flushParagraph();
        if (list !== "ul") {
          closeList();
          list = "ul";
          html.push("<ul>");
        }
        html.push("<li>" + inline(line.replace(/^[-*]\s+/, "")) + "</li>");
        continue;
      }
      if (/^\d+[.)]\s+/.test(line)) {
        flushParagraph();
        if (list !== "ol") {
          closeList();
          list = "ol";
          html.push("<ol>");
        }
        html.push("<li>" + inline(line.replace(/^\d+[.)]\s+/, "")) + "</li>");
        continue;
      }
      if (/^>\s?/.test(line)) {
        flushParagraph();
        closeList();
        html.push("<blockquote>" + inline(line.replace(/^>\s?/, "")) + "</blockquote>");
        continue;
      }
      if (/^(---|\*\*\*)$/.test(line.trim())) {
        flushParagraph();
        closeList();
        html.push("<hr>");
        continue;
      }
      paragraph.push(line.trim());
    }
    flushParagraph();
    closeList();
    if (inCode) html.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
    return html.join("\n");
  }

  function dateLabel(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toLocaleDateString("fa-IR", { year: "numeric", month: "long", day: "numeric" });
    } catch (error) {
      return date.toISOString().slice(0, 10);
    }
  }

  function isOwner() {
    return Boolean(me && me.login && String(me.login).toLowerCase() === OWNER);
  }

  /* ---------------------------------------------------------------- auth */

  function loginButton(label) {
    const button = h("button", { type: "button", class: "btn small", text: label || "ورود" });
    button.addEventListener("click", () => auth.login(location.href));
    return button;
  }

  async function renderAuth() {
    const slot = el("auth-slot");
    if (!slot) return;
    slot.textContent = "";
    const session = auth.session();
    if (!session) {
      me = null;
      slot.append(loginButton());
      updateGate();
      return;
    }
    if (!me) {
      try {
        me = await auth.me();
      } catch (error) {
        me = session.user || null;
      }
    }
    if (!me) {
      slot.append(loginButton());
      updateGate();
      return;
    }
    const wrap = h("div", { class: "identity" });
    if (me.avatar_url) {
      wrap.append(h("img", { class: "avatar", src: me.avatar_url, alt: "", width: 26, height: 26 }));
    }
    wrap.append(h("span", { class: "login", text: "@" + me.login }));
    const out = h("button", { type: "button", class: "btn ghost small", text: "خروج" });
    out.addEventListener("click", async () => {
      await auth.logout();
      me = null;
      renderPending();
      await renderAuth();
    });
    wrap.append(out);
    slot.append(wrap);
    updateGate();
  }

  function updateGate() {
    const gate = el("form-gate");
    if (!gate) return;
    gate.textContent = auth.session() ? "" : "برای ثبت پیشنهاد، از دکمهٔ ورود بالا استفاده کنید.";
  }

  /* ----------------------------------------------------------- published */

  async function loadPublished() {
    const note = el("published-note");
    try {
      const response = await fetch("published.json", { cache: "no-cache" });
      if (!response.ok) throw new Error("status");
      const data = await response.json();
      published = Array.isArray(data.items) ? data.items : [];
      setStatus(note, "");
    } catch (error) {
      published = [];
      setStatus(note, "فهرست منتشرشده‌ها هنوز آماده نیست؛ کمی بعد دوباره سر بزن.", "error");
    }
    renderPublished();
  }

  function renderPublished() {
    const list = el("published-list");
    if (!list) return;
    list.textContent = "";
    const count = el("published-count");
    if (count) {
      count.textContent = published.length ? fa(published.length) + " مورد منتشرشده" : "هنوز چیزی منتشر نشده است";
    }
    if (!published.length) {
      list.append(stateBox("هنوز مشارکتی منتشر نشده است. اولین صفحه را تو پیشنهاد بده."));
      return;
    }
    for (const item of published) {
      const card = h("article", { class: "card" });
      const badge = h("span", {
        class: "badge published" + (item.kind === "edit" ? " edit" : ""),
        text: item.kind_label || KIND_LABELS[item.kind] || "منتشرشده",
      });
      const target =
        item.kind === "edit" && item.repo_url ? item.repo_url : item.url || "#";
      const title = h(
        "h3",
        null,
        h("a", { href: target, text: item.title || item.slug })
      );
      card.append(badge, title);
      if (item.summary) card.append(h("p", { text: item.summary }));
      const meta = h("div", { class: "cardmeta" });
      meta.append(h("span", { text: "نویسنده:" }));
      meta.append(h("span", { text: "@" + item.author }));
      if (item.applied_at) meta.append(h("span", { text: "· " + dateLabel(item.applied_at) }));
      card.append(meta);
      list.append(card);
    }
  }

  /* ------------------------------------------------------------ proposals */

  async function loadProposals(options) {
    const quiet = Boolean(options && options.quiet);
    try {
      const data = await auth.request("/api/proposals");
      proposals = Array.isArray(data.proposals) ? data.proposals : [];
      if (!quiet) setStatus(el("pending-note"), "");
    } catch (error) {
      proposals = [];
      if (!quiet) setStatus(el("pending-note"), auth.messageFor(error), "error");
    }
    renderPending();
    return proposals;
  }

  function proposalLink(item) {
    return "#/u/" + encodeURIComponent(item.author) + "/" + item.slug;
  }

  function reviewButtons(item) {
    if (!isOwner()) return null;
    const bar = h("div", { class: "cardactions" });
    const ok = h("button", { type: "button", class: "btn small", text: "تأیید و انتشار" });
    ok.addEventListener("click", () => review(item.number, "approve"));
    const no = h("button", { type: "button", class: "btn small reject", text: "رد" });
    no.addEventListener("click", () => review(item.number, "reject"));
    bar.append(ok, no);
    return bar;
  }

  function proposalCard(item) {
    const card = h("article", { class: "card" });
    const approved = (item.labels || []).indexOf("approved") > -1;
    card.append(
      h("span", {
        class:
          "badge" +
          (item.kind === "edit" ? " edit" : "") +
          (approved ? " published" : ""),
        text: approved
          ? "تأییدشده — در حال انتشار"
          : item.kind_label || KIND_LABELS[item.kind] || item.kind,
      })
    );
    card.append(h("h3", null, h("a", { href: proposalLink(item), text: item.title })));
    if (item.summary) card.append(h("p", { text: item.summary }));
    const meta = h("div", { class: "cardmeta" });
    meta.append(h("span", { text: "@" + item.author }));
    if (item.created_at) meta.append(h("span", { text: "· " + dateLabel(item.created_at) }));
    if (item.number) meta.append(h("span", { text: "· پیشنهاد #" + item.number }));
    card.append(meta);
    if (!approved) {
      const actions = reviewButtons(item);
      if (actions) card.append(actions);
    }
    return card;
  }

  function renderPending() {
    const list = el("pending-list");
    if (!list) return;
    list.textContent = "";
    const count = el("pending-count");
    if (count) {
      count.textContent = proposals.length ? fa(proposals.length) + " پیشنهاد" : "هنوز پیشنهادی نیست";
    }
    if (!proposals.length) {
      list.append(stateBox("پیشنهاد بازی وجود ندارد؛ اولین نفر باش."));
      return;
    }
    for (const item of proposals) list.append(proposalCard(item));
  }

  async function review(number, decision) {
    if (busy) return;
    busy = true;
    const note = el("pending-note");
    setStatus(note, decision === "approve" ? "در حال تأیید…" : "در حال رد…");
    try {
      await auth.api("/api/proposals/" + number + "/review", {
        method: "POST",
        body: { decision },
      });
      setStatus(
        note,
        decision === "approve"
          ? "تأیید شد؛ ساخت و انتشار صفحه چند دقیقه طول می‌کشد."
          : "پیشنهاد رد شد.",
        "ok"
      );
      await loadProposals();
    } catch (error) {
      if (error && (error.code === "server_not_configured" || error.code === "forbidden")) {
        setStatus(
          note,
          "ثبت تأیید از این دکمه ممکن نشد؛ کمی بعد دوباره تلاش کنید.",
          "error"
        );
      } else {
        setStatus(note, auth.messageFor(error), "error");
      }
    } finally {
      busy = false;
    }
  }

  /* ---------------------------------------------------------------- form */

  function copilotPrompt() {
    const kind = el("kind").value;
    const slug = (el("slug").value || "my-page").trim();
    const title = el("title").value.trim() || "[عنوان پیشنهادی]";
    return [
      "تو داوطلب نوشتن یک پیشنهاد برای سایت «تا کی؟» هستی؛ مخاطب تو خوانندهٔ فارسی‌زبان است.",
      "سایت یک صفحهٔ ثابت و فارسی است؛ همه‌چیز باید ساده و روشن و بدون اصطلاح فنی باشد.",
      "",
      "هدف من: " + (KIND_LABELS[kind] || "پیشنهاد") + " با مسیر «" + slug + "» و عنوان «" + title + "».",
      "",
      "لطفاً یک پیشنهاد کامل فارسی و Markdown بنویس با این بخش‌ها:",
      "## مسئله — چه چیزی امروز اشتباه است و چرا مهم است",
      "## پیشنهاد — تغییر دقیق، مرحله‌به‌مرحله",
      kind === "edit"
        ? "## محل ویرایش — دقیقاً کدام بخش صفحهٔ اصلی تغییر کند و متن جایگزین چه باشد"
        : "## پیشنهاد — ساختار صفحه و بخش‌های آن",
      "## هزینه و ریسک — چه چیزی سخت است و چطور کم می‌شود",
      "## منابع — لینک منابع معتبر",
      "",
      "قواعد: RTL فارسی روشن و مستند، بدون HTML خام، بین ۳۰۰ تا ۱۵۰۰ واژه،",
      "هیچ اطلاعات محرمانه یا شخصی ننویس، و هیچ‌جا ادعای نتیجهٔ قطعی نکن.",
      "خروجی را طوری بده که بتوانم مستقیم در فرم «مشارکت مردمی» بچسبانم.",
    ].join("\n");
  }

  async function copyPrompt() {
    const status = el("prompt-status");
    const text = copilotPrompt();
    try {
      await navigator.clipboard.writeText(text);
      if (status) status.textContent = "متن کپی شد؛ آن را به دستیار هوش مصنوعی خودت بده و خروجی را در «متن پیشنهادی» بیاور.";
    } catch (error) {
      const area = el("prompt-text");
      if (area) {
        area.hidden = false;
        area.value = text;
        area.focus();
        area.select();
      }
      if (status) status.textContent = "کپی خودکار ممکن نشد؛ متن آماده پایین انتخاب شد، خودت کپی کن.";
    }
  }

  function initForm() {
    const form = el("proposal-form");
    if (!form) return;
    const slug = el("slug");
    const content = el("content");
    const counter = el("content-counter");

    const updateCounter = () => {
      const length = content.value.trim().length;
      if (counter) counter.textContent = fa(length) + " / " + fa(MAX_CONTENT) + " نویسه";
      if (counter) counter.classList.toggle("error", false);
    };
    content.addEventListener("input", updateCounter);
    updateCounter();

    slug.addEventListener("input", () => {
      const clean = slug.value
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+/, "")
        .slice(0, 41);
      if (clean !== slug.value) slug.value = clean;
    });

    const copy = el("copy-prompt");
    if (copy) copy.addEventListener("click", copyPrompt);

    form.addEventListener("submit", submitProposal);
  }

  async function submitProposal(event) {
    event.preventDefault();
    if (busy) return;
    const status = el("form-status");
    const button = el("submit-proposal");
    const kind = el("kind").value;
    const slug = el("slug").value.trim();
    const title = el("title").value.trim();
    const summary = el("summary").value.trim();
    const content = el("content").value.trim();

    if (!auth.session()) {
      setStatus(status, "برای ثبت پیشنهاد اول وارد شوید.", "error");
      auth.login(location.href);
      return;
    }
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)) {
      setStatus(status, "مسیر پیشنهادی باید ۲ تا ۴۱ نویسهٔ لاتین کوچک و خط تیره باشد (مثل energy-prices).", "error");
      el("slug").focus();
      return;
    }
    if (title.length < 6 || title.length > 90) {
      setStatus(status, "عنوان باید بین ۶ تا ۹۰ نویسه باشد.", "error");
      el("title").focus();
      return;
    }
    if (!summary || summary.length > 220) {
      setStatus(status, "خلاصه باید نوشته شود و حداکثر ۲۲۰ نویسه باشد.", "error");
      el("summary").focus();
      return;
    }
    if (content.length < 120) {
      setStatus(status, "متن پیشنهاد باید دست‌کم ۱۲۰ نویسه باشد.", "error");
      el("content").focus();
      return;
    }
    if (content.length > MAX_CONTENT) {
      setStatus(status, "متن پیشنهاد بیشتر از ۲۰٬۰۰۰ نویسه است.", "error");
      return;
    }
    if (!el("agree").checked) {
      setStatus(status, "برای ثبت، کادر تأیید قواعد را علامت بزنید.", "error");
      return;
    }

    busy = true;
    if (button) button.disabled = true;
    const payload = { kind, slug, title, summary, content };
    try {
      const info = await auth.siteConfig().catch(() => null);
      if (!info || info.proposal_submit !== "in_page") {
        // In-page writing is not switched on yet, so the Worker hands back the
        // prefilled proposal form and the visitor finishes it there.
        setStatus(status, "در حال آماده‌کردن فرم پیشنهاد…");
        const form = await auth.proposalForm(payload);
        const url = form && form.url;
        if (!url) throw new Error("form_unavailable");
        setStatus(status, "");
        const formLink = h("a", {
          class: "inline-link",
          href: url,
          target: "_blank",
          rel: "noopener",
          text: "فرم پیشنهاد",
        });
        status.append("ثبت مستقیم در سایت هنوز روشن نشده است؛ ", formLink);
        status.append(" باز شد و متن پیشنهاد در آن آماده است — همان‌جا ثبتش کن.");
        window.open(url, "_blank", "noopener");
        return;
      }
      setStatus(status, "در حال ثبت پیشنهاد…");
      const data = await auth.api("/api/proposals", {
        method: "POST",
        body: payload,
      });
      const proposal = data.proposal || {};
      el("proposal-form").reset();
      updateContentCounter();
      setStatus(status, "");
      const link = h("a", {
        class: "inline-link",
        href: "#/u/" + encodeURIComponent(proposal.author || (me && me.login) || "") + "/" + (proposal.slug || slug),
        text: "پیش‌نمایش پیشنهاد",
      });
      setStatus(status, "");
      status.append("پیشنهاد ثبت شد. ", link);
      status.append(" — این پیشنهاد حالا در فهرست «در انتظار بررسی» است.");
      await loadProposals();
      if (proposal.number) location.hash = "#/u/" + encodeURIComponent(proposal.author || (me && me.login) || "") + "/" + (proposal.slug || slug);
    } catch (error) {
      const code = error && error.code;
      if (code === "forbidden" || code === "server_not_configured") {
        // The visitor's own token was refused, so the Worker hands back the
        // prefilled form and the proposal is finished there instead.
        try {
          const form = await auth.proposalForm(payload);
          const url = form && form.url;
          if (!url) throw new Error("form_unavailable");
          setStatus(status, "");
          const formLink = h("a", {
            class: "inline-link",
            href: url,
            target: "_blank",
            rel: "noopener",
            text: "فرم پیشنهاد",
          });
          status.append("ثبت مستقیم ممکن نشد؛ ", formLink);
          status.append(" باز شد و متن پیشنهاد در آن آماده است — همان‌جا ثبتش کن.");
          window.open(url, "_blank", "noopener");
        } catch (fallback) {
          setStatus(status, "ثبت پیشنهاد حالا ممکن نشد؛ کمی بعد دوباره تلاش کنید.", "error");
        }
      } else {
        setStatus(status, auth.messageFor(error), "error");
      }
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  }

  function updateContentCounter() {
    const counter = el("content-counter");
    if (!counter) return;
    counter.textContent = "۰ / " + fa(MAX_CONTENT) + " نویسه";
  }

  /* --------------------------------------------------------------- views */

  function parseRoute() {
    const hash = location.hash || "";
    const byUser = /^#\/u\/([A-Za-z0-9-]{1,39})\/([a-z0-9][a-z0-9-]{1,40})\/?$/.exec(hash);
    if (byUser) return { author: byUser[1], slug: byUser[2] };
    const byNumber = /^#\/p\/([1-9][0-9]{0,9})\/?$/.exec(hash);
    if (byNumber) return { number: Number(byNumber[1]) };
    return null;
  }

  function renderViewState(text) {
    const body = el("view-body");
    if (!body) return;
    body.textContent = "";
    body.append(stateBox(text));
  }

  function renderViewError(title, detail) {
    const body = el("view-body");
    if (!body) return;
    body.textContent = "";
    body.append(h("h1", { text: title }));
    if (detail) body.append(h("p", { class: "summary", text: detail }));
    body.append(
      h(
        "p",
        { class: "tiny" },
        h("a", { class: "inline-link", href: "#top", text: "بازگشت به فهرست پیشنهادها" })
      )
    );
  }

  function renderPublishedNotice(item) {
    const body = el("view-body");
    if (!body) return;
    body.textContent = "";
    body.append(h("h1", { text: item.title || item.slug }));
    body.append(
      h("p", { class: "summary", text: "این پیشنهاد تأیید و منتشر شده است، پس نسخهٔ عمومی آن جای دیگری است." })
    );
    body.append(
      h(
        "div",
        { class: "buttons" },
        h("a", { class: "btn", href: item.url || "#", text: "مشاهدهٔ صفحهٔ منتشرشده" })
      )
    );
    body.append(h("p", { class: "tiny", text: "نویسنده: @" + item.author }));
  }

  function renderProposal(proposal) {
    const body = el("view-body");
    if (!body) return;
    body.textContent = "";

    const approved = (proposal.labels || []).indexOf("approved") > -1;
    const banner = h("div", {
      class: "view-banner" + (approved ? " published" : ""),
      text: approved
        ? "این پیشنهاد تأیید شده است؛ صفحهٔ عمومی آن از فهرست منتشرشده‌ها در دسترس است."
        : "این یک پیش‌نمایش است و در انتظار تأیید مالک سایت؛ هنوز بخشی از سایت اصلی نیست.",
    });
    body.append(banner);

    body.append(h("h1", { text: proposal.title }));
    body.append(
      h(
        "p",
        { class: "eyebrow", style: "margin:0 0 6px", text: proposal.kind_label || KIND_LABELS[proposal.kind] || "" }
      )
    );
    if (proposal.summary) body.append(h("p", { class: "summary", text: proposal.summary }));

    const meta = h("p", { class: "meta" });
    meta.append("نویسنده: ");
    meta.append(
      h("span", { text: "@" + proposal.author })
    );
    if (proposal.created_at) meta.append(" · " + dateLabel(proposal.created_at));
    if (proposal.number) meta.append(" · پیشنهاد #" + proposal.number);
    meta.append(" · مسیر: ");
    meta.append(h("code", { text: proposal.slug }));
    body.append(meta);

    if (isOwner() && proposal.state === "open") {
      const bar = h("div", { class: "ownerbar" });
      bar.append(h("span", { text: "فقط مالک سایت: " }));
      const ok = h("button", { type: "button", class: "btn small", text: "تأیید و انتشار" });
      ok.addEventListener("click", () => reviewProposal(proposal.number, "approve"));
      const no = h("button", { type: "button", class: "btn small reject", text: "رد" });
      no.addEventListener("click", () => reviewProposal(proposal.number, "reject"));
      bar.append(ok, no);
      body.append(bar);
    }

    const article = h("article", { class: "prose" });
    if (proposal.content) article.innerHTML = renderMarkdown(proposal.content);
    else article.append(h("p", { class: "tiny", text: "متنی برای نمایش ثبت نشده است." }));
    body.append(article);

    body.append(
      h(
        "p",
        { class: "tiny" },
        h("a", { class: "inline-link", href: "#top", text: "← همهٔ پیشنهادها" })
      )
    );
    document.title = proposal.title + " · مشارکت مردمی | تا کی؟";
  }

  async function reviewProposal(number, decision) {
    if (busy) return;
    busy = true;
    try {
      await auth.api("/api/proposals/" + number + "/review", {
        method: "POST",
        body: { decision },
      });
      await loadProposals();
      await route();
    } catch (error) {
      const body = el("view-body");
      if (body) body.prepend(h("p", { class: "status error", text: auth.messageFor(error) }));
    } finally {
      busy = false;
    }
  }

  async function route() {
    const target = parseRoute();
    const hub = el("hub");
    const view = el("view");
    doors: {
      if (!hub || !view) break doors;
      if (!target) {
        hub.hidden = false;
        view.hidden = true;
        document.title = "مشارکت مردمی | تا کی؟";
        return;
      }
      hub.hidden = true;
      view.hidden = false;
      window.scrollTo({ top: 0, behavior: "auto" });
      renderViewState("در حال دریافت پیشنهاد…");
      try {
        let item = null;
        if (target.number) {
          item = { number: target.number };
        } else {
          const list = await loadProposals({ quiet: true });
          item =
            list.find(
              (proposal) =>
                proposal.author.toLowerCase() === target.author.toLowerCase() &&
                proposal.slug === target.slug
            ) || null;
          if (!item) {
            const known = published.find(
              (entry) =>
                entry.author &&
                entry.author.toLowerCase() === target.author.toLowerCase() &&
                entry.slug === target.slug
            );
            if (known) {
              renderPublishedNotice(known);
              return;
            }
            renderViewError(
              "این پیشنهاد پیدا نشد.",
              "پیشنهادها فقط تا وقتی در فهرست «در انتظار بررسی» هستند در این نشانی دیده می‌شوند؛ شاید تأیید و منتقل شده یا مسیر اشتباه است."
            );
            return;
          }
        }
        const data = await auth.request("/api/proposals/" + item.number);
        if (!data || !data.proposal) throw new Error("missing");
        renderProposal(data.proposal);
      } catch (error) {
        renderViewError("نمایش پیشنهاد ممکن نشد.", auth.messageFor(error));
      }
    }
  }

  /* ----------------------------------------------------------------- init */

  async function init() {
    if (!auth) {
      const status = el("form-status");
      if (status) status.textContent = "کتابخانهٔ ورود بارگذاری نشد؛ صفحه را دوباره بارگذاری کنید.";
      return;
    }
    initForm();
    window.addEventListener("hashchange", route);
    await renderAuth();
    await Promise.all([loadPublished(), loadProposals()]);
    await route();
  }

  init();
})();
