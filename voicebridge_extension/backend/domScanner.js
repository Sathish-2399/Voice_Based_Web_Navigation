const puppeteer = require("puppeteer");
const fs = require("fs");
const path = require("path");

// ─── Helpers ──────────────────────────────────────────────────────────────────
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function autoScroll(page) {
  try {
    await page.evaluate(async () => {
      await new Promise((resolve) => {
        let totalHeight = 0;
        const distance = 300;
        const timer = setInterval(() => {
          window.scrollBy(0, distance);
          totalHeight += distance;
          if (totalHeight >= document.body.scrollHeight) {
            clearInterval(timer);
            resolve();
          }
        }, 80);
      });
    });
  } catch (_) {}
}

// ─── Load with multiple fallback strategies ───────────────────────────────────
async function loadPage(page, url) {
  const strategies = [
    { waitUntil: "domcontentloaded", timeout: 30000, name: "domcontentloaded" },
    { waitUntil: "networkidle2",     timeout: 30000, name: "networkidle2"     },
    { waitUntil: "commit",           timeout: 15000, name: "commit"           },
  ];

  for (const s of strategies) {
    try {
      console.error(`⚡ Trying: ${s.name}...`);
      await page.goto(url, { waitUntil: s.waitUntil, timeout: s.timeout });
      console.error(`✅ Loaded via ${s.name}`);
      return true;
    } catch (_) {
      console.error(`⚠️  ${s.name} timed out, next strategy...`);
    }
  }
  console.error("⚠️  All load strategies exhausted, proceeding with partial DOM");
  return false;
}

async function blockHeavyResources(page) {
  await page.setRequestInterception(true);
  const blocked = new Set(["image", "media", "font", "stylesheet"]);
  page.on("request", (req) =>
    blocked.has(req.resourceType()) ? req.abort() : req.continue()
  );
}

// ─── Wait for page context to fully stabilise ─────────────────────────────────
async function waitForStableContext(page, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastUrl = page.url();
  while (Date.now() < deadline) {
    await sleep(800);
    const currentUrl = page.url();
    if (currentUrl === lastUrl) {
      try {
        await page.evaluate(() => document.readyState);
        console.error(`✅ Context stable at: ${currentUrl}`);
        return true;
      } catch (_) {
        console.error("⏳ Context not yet ready, retrying...");
      }
    } else {
      console.error(`🔄 Redirect: ${lastUrl} → ${currentUrl}`);
      lastUrl = currentUrl;
    }
  }
  console.error("⚠️  Context never fully stabilised, proceeding anyway");
  return false;
}

// ─── Safe evaluate with retry ─────────────────────────────────────────────────
async function safeEvaluate(page, fn, ...args) {
  const MAX = 3;
  for (let i = 1; i <= MAX; i++) {
    try {
      return await page.evaluate(fn, ...args);
    } catch (err) {
      const isCtx =
        err.message.includes("Execution context was destroyed") ||
        err.message.includes("detached") ||
        err.message.includes("Target closed");
      if (isCtx && i < MAX) {
        console.error(`⚠️  Context destroyed (attempt ${i}), waiting...`);
        await waitForStableContext(page, 8000);
      } else throw err;
    }
  }
}

// ─── Force ALL dropdown/submenu elements visible ───────────────────────────────
async function forceRevealAllMenus(page) {
  await safeEvaluate(page, () => {
    const style = document.createElement("style");
    style.id = "__nav_reveal__";
    style.textContent = `
      nav ul ul,
      nav ul li ul,
      nav li ul,
      nav li .sub-menu,
      nav li .dropdown-menu,
      nav li .children,
      nav li [class*="sub"],
      nav li [class*="drop"],
      nav li [class*="child"],
      nav li [class*="menu"],
      ul.menu ul,
      ul.nav ul,
      ul.navbar-nav ul,
      [role="navigation"] ul ul,
      .menu-item ul,
      .menu-item-has-children > ul,
      .menu-item-has-children > div > ul,
      .has-children > ul,
      .has-dropdown > ul,
      .parent > ul,
      [class*="mega"] ul,
      [class*="flyout"] ul,
      [class*="accordion"] ul,
      [data-submenu],
      [aria-expanded] + ul,
      [aria-haspopup] + ul {
        display: block !important;
        visibility: visible !important;
        opacity: 1 !important;
        height: auto !important;
        max-height: none !important;
        overflow: visible !important;
        position: static !important;
        pointer-events: auto !important;
        clip: auto !important;
        clip-path: none !important;
        transform: none !important;
        transition: none !important;
        animation: none !important;
      }
      nav [aria-expanded="false"] {
        aria-expanded: true !important;
      }
    `;
    document.head.appendChild(style);

    document.querySelectorAll(
      "nav [aria-expanded], [role='navigation'] [aria-expanded], .menu-item [aria-expanded]"
    ).forEach((el) => {
      el.setAttribute("aria-expanded", "true");
    });

    document.querySelectorAll(
      "nav ul ul, nav li ul, ul.menu ul, ul.nav ul, [role='navigation'] ul ul"
    ).forEach((ul) => {
      ul.style.setProperty("display", "block", "important");
      ul.style.setProperty("visibility", "visible", "important");
      ul.style.setProperty("opacity", "1", "important");
      ul.style.setProperty("height", "auto", "important");
      ul.style.setProperty("max-height", "none", "important");
      ul.style.setProperty("overflow", "visible", "important");
      ul.style.setProperty("position", "static", "important");
    });
  });
  await sleep(600);
}

// ─── Wait for JS-rendered content (React/Vue/dynamic pages) ───────────────────
async function waitForDynamicContent(page, selectors = [], timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;

  for (const selector of selectors) {
    while (Date.now() < deadline) {
      try {
        const found = await page.evaluate((sel) => {
          return document.querySelectorAll(sel).length;
        }, selector);
        if (found > 0) {
          console.error(`✅ Dynamic content found: ${selector} (${found} items)`);
          break;
        }
        await sleep(400);
      } catch (_) {
        await sleep(400);
      }
    }
  }
}

// ─── Trigger hover + focus on every nav item to fire JS-driven dropdowns ──────
async function triggerAllHovers(page) {
  try {
    await safeEvaluate(page, async () => {
      const allNavItems = document.querySelectorAll(
        `nav li,
         [role="navigation"] li,
         ul.menu li,
         ul.nav li,
         .navbar li,
         .main-navigation li,
         #primary-menu li,
         #main-menu li,
         .ast-nav-menu li,
         .site-navigation li`
      );

      const eventsToFire = [
        new MouseEvent("mouseenter", { bubbles: true, cancelable: true }),
        new MouseEvent("mouseover",  { bubbles: true, cancelable: true }),
        new MouseEvent("focus",      { bubbles: true, cancelable: true }),
        new MouseEvent("click",      { bubbles: false, cancelable: true }),
      ];

      for (const li of allNavItems) {
        eventsToFire.forEach((e) => {
          try { li.dispatchEvent(e); } catch (_) {}
        });
        const anchor = li.querySelector(":scope > a");
        if (anchor) {
          eventsToFire.forEach((e) => {
            try { anchor.dispatchEvent(e); } catch (_) {}
          });
        }
        const toggle = li.querySelector(":scope > button, :scope > [role='button']");
        if (toggle) {
          try { toggle.click(); } catch (_) {}
        }
      }

      await new Promise((r) => setTimeout(r, 500));
    });
  } catch (err) {
    console.error("⚠️  Hover trigger step skipped:", err.message);
  }
}

// ─── URL Helpers ──────────────────────────────────────────────────────────────
function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href;
  } catch {
    return url;
  }
}

function shouldSkipUrl(href) {
  const skip = [
    "javascript:", "mailto:", "tel:", "#",
    ".pdf", ".jpg", ".png", ".gif", ".css", ".js",
    "/login", "/signup", "/auth", "/logout",
    "wp-content", "wp-includes"
  ];
  return skip.some((s) => href.toLowerCase().includes(s));
}

function getOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

function toSafeFilePart(value, fallback = "site") {
  const cleaned = String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return cleaned || fallback;
}

// ─── THE CORE EXTRACTION ENGINE ───────────────────────────────────────────────
async function extractPageData(page, url) {
  return await safeEvaluate(page, (pageUrl) => {

    // ── Metadata ──────────────────────────────────────────────────────────────
    const meta = {
      title: document.title || "",
      url: pageUrl,
      description: document.querySelector('meta[name="description"]')?.content || "",
      keywords:    document.querySelector('meta[name="keywords"]')?.content || "",
      canonical:   document.querySelector('link[rel="canonical"]')?.href || "",
      scrapedAt:   new Date().toISOString(),
    };

    // ── DOM tree helper ───────────────────────────────────────────────────────
    const SKIP_TAGS = new Set([
      "script","noscript","style","link","meta","head","iframe",
      "svg","path","br","wbr","circle","rect","polygon","polyline",
      "line","defs","clippath","pattern","symbol","use",
    ]);

    function domToJSON(node, depth) {
      if (depth > 50) return null;
      if (node.nodeType === 3) {
        const t = node.textContent.trim();
        return t ? { type: "text", content: t } : null;
      }
      if (node.nodeType !== 1) return null;

      const tag = node.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) return null;

      const attrs = {};
      for (const attr of node.attributes) {
        if (attr.name === "src" && attr.value.startsWith("data:")) {
          attrs.src = "data:[omitted]";
        } else if (attr.name === "style" && attr.value.length > 200) {
          attrs.style = attr.value.slice(0, 200) + "…";
        } else {
          attrs[attr.name] = attr.value;
        }
      }

      const children = [];
      for (const child of node.childNodes) {
        const c = domToJSON(child, depth + 1);
        if (c) children.push(c);
      }

      const out = { tag, attrs };
      if (children.length === 1 && children[0].type === "text") {
        out.text = children[0].content;
      } else if (children.length > 0) {
        out.children = children;
      }
      return out;
    }

    // ── Deep recursive menu builder ───────────────────────────────────────────
    function buildMenuItems(container, depth) {
      if (depth > 10) return [];
      const items = [];
      const liList = container.querySelectorAll(":scope > li");

      liList.forEach((li) => {
        const anchor = li.querySelector(":scope > a");
        if (!anchor) {
          const deepAnchor = li.querySelector("a");
          if (!deepAnchor) return;
        }

        const targetAnchor = anchor || li.querySelector("a");
        const item = {
          label: targetAnchor.textContent.trim().replace(/\s+/g, " "),
          href: targetAnchor.href || "#",
          children: [],
        };

        // Strategy A: Direct nested <ul>
        const directUl = li.querySelector(
          ":scope > ul, :scope > .sub-menu, :scope > .dropdown-menu, :scope > .children, :scope > .submenu"
        );
        if (directUl) {
          item.children = buildMenuItems(directUl, depth + 1);
        }

        // Strategy B: Nested <ul> inside a direct <div> wrapper
        if (item.children.length === 0) {
          const wrapperDivUl = li.querySelector(":scope > div > ul, :scope > div > .sub-menu");
          if (wrapperDivUl) {
            item.children = buildMenuItems(wrapperDivUl, depth + 1);
          }
        }

        // Strategy C: Mega menu — groups of links inside divs
        if (item.children.length === 0) {
          const megaLinks = [
            ...li.querySelectorAll(
              ":scope > div a, :scope > [class*='mega'] a, :scope > [class*='drop'] a"
            ),
          ];
          if (megaLinks.length > 0) {
            item.children = megaLinks.map((a) => ({
              label: a.textContent.trim().replace(/\s+/g, " "),
              href: a.href || "#",
              children: [],
            }));
          }
        }

        // Strategy D: Any UL anywhere inside the li (last resort)
        if (item.children.length === 0) {
          const anyNestedUl = li.querySelector("ul");
          if (anyNestedUl && anyNestedUl !== container) {
            item.children = buildMenuItems(anyNestedUl, depth + 1);
          }
        }

        items.push(item);
      });

      return items;
    }

    // ── extractNavMenus ───────────────────────────────────────────────────────
    function extractNavMenus() {
      const results = [];
      const seen = new Set();

      const navSelectors = [
        "nav",
        "[role='navigation']",
        ".main-navigation",
        ".site-navigation",
        ".primary-navigation",
        "#primary-menu",
        "#main-menu",
        "#nav",
        ".navbar",
        ".nav-menu",
        ".menu-primary",
        ".ast-nav-menu",
        ".header-menu",
        ".top-menu",
      ];

      const navEls = [];
      navSelectors.forEach((sel) => {
        try {
          document.querySelectorAll(sel).forEach((el) => {
            if (!seen.has(el)) {
              seen.add(el);
              navEls.push(el);
            }
          });
        } catch (_) {}
      });

      navEls.forEach((nav) => {
        const rootUlSelectors = [
          ":scope > ul",
          ":scope > div > ul",
          "ul.menu",
          "ul.nav-menu",
          "ul.navbar-nav",
          "ul#menu-primary-menu",
          "ul[class*='menu']",
          "ul[id*='menu']",
          "ul",
        ];

        let rootUl = null;
        for (const sel of rootUlSelectors) {
          try {
            const found = nav.querySelector(sel);
            if (found) { rootUl = found; break; }
          } catch (_) {}
        }
        if (!rootUl) return;

        const items = buildMenuItems(rootUl, 0);
        if (items.length === 0) return;

        results.push({
          id: nav.id || null,
          class: (nav.className || "").toString().trim().slice(0, 120),
          ariaLabel: nav.getAttribute("aria-label") || null,
          items,
        });
      });

      // Fallback: Scan ALL <ul> elements that look like menus
      if (results.length === 0) {
        const ulSelectors = [
          "ul.menu", "ul.nav", "ul.navbar-nav",
          "ul#menu-primary-menu",
          "ul[class*='menu']", "ul[class*='nav']",
          "ul[id*='menu']",   "ul[id*='nav']",
        ];
        const seenUl = new Set();
        ulSelectors.forEach((sel) => {
          try {
            document.querySelectorAll(sel).forEach((ul) => {
              if (seenUl.has(ul)) return;
              seenUl.add(ul);
              const items = buildMenuItems(ul, 0);
              if (items.length > 2) {
                results.push({
                  id: ul.id || null,
                  class: (ul.className || "").toString().trim().slice(0, 120),
                  ariaLabel: null,
                  items,
                });
              }
            });
          } catch (_) {}
        });
      }

      // Deduplicate menus that share the same items
      const deduped = [];
      const itemSigs = new Set();
      results.forEach((nav) => {
        const sig = nav.items.map((i) => i.href).join("|");
        if (!itemSigs.has(sig)) {
          itemSigs.add(sig);
          deduped.push(nav);
        }
      });

      return deduped;
    }

    // ── extractLinks ──────────────────────────────────────────────────────────
    function extractLinks() {
      return [...document.querySelectorAll("a[href]")]
        .map((a) => ({
          text:   a.textContent.trim().replace(/\s+/g, " ").slice(0, 150),
          href:   a.href,
          target: a.target || "_self",
          rel:    a.rel || "",
          isPDF:
            a.href.toLowerCase().endsWith(".pdf") ||
            a.querySelector("img[src*='pdf']") !== null ||
            a.innerHTML.includes("pdf"),
        }))
        .filter(
          (l) =>
            l.href &&
            !l.href.startsWith("javascript") &&
            !l.href.startsWith("data:")
        );
    }

    // ── extractPDFs ───────────────────────────────────────────────────────────
    function extractPDFs() {
      const pdfs = [];
      const seen = new Set();

      function addPdf(href, text, el) {
        if (!href || seen.has(href)) return;
        if (href.startsWith("javascript") || href.startsWith("data:")) return;
        seen.add(href);

        let section = null;
        let node = el;
        for (let i = 0; i < 6 && node; i++) {
          node = node.parentElement;
          if (!node) break;
          const h = node.querySelector("h1,h2,h3,h4,h5,h6");
          if (h) {
            section = h.textContent.trim().slice(0, 100);
            break;
          }
        }

        pdfs.push({
          text: text.trim().replace(/\s+/g, " ").slice(0, 200),
          href,
          section,
        });
      }

      document.querySelectorAll("a[href*='.pdf']").forEach((a) => {
        addPdf(a.href, a.textContent, a);
      });

      document.querySelectorAll(
        "[data-href*='.pdf'], [data-src*='.pdf'], [data-url*='.pdf']"
      ).forEach((el) => {
        const href = el.dataset.href || el.dataset.src || el.dataset.url;
        const text = el.textContent || el.getAttribute("title") || "";
        addPdf(href, text, el);
      });

      document.querySelectorAll("[onclick*='.pdf']").forEach((el) => {
        const match = el.getAttribute("onclick").match(/['"]([^'"]*\.pdf[^'"]*)['"]/i);
        if (match) addPdf(match[1], el.textContent, el);
      });

      document.querySelectorAll(
        "img[src*='pdf'], img[alt*='pdf' i], img[class*='pdf' i]"
      ).forEach((img) => {
        const parentAnchor = img.closest("a");
        if (parentAnchor && parentAnchor.href) {
          addPdf(
            parentAnchor.href,
            img.alt ||
              img.closest("*[class*='card'], li, tr")
                ?.querySelector("h3,h4,h5,strong")?.textContent ||
              "PDF",
            img
          );
        }
      });

      document.querySelectorAll(
        "[class*='faculty'] a, [class*='staff'] a, [class*='card'] a, [class*='profile'] a"
      ).forEach((a) => {
        if (!a.href) return;
        const lowerHref = a.href.toLowerCase();
        const hasIcon = !!a.querySelector("img, svg, i[class*='pdf'], span[class*='pdf']");
        if (lowerHref.includes(".pdf") || (hasIcon && !a.textContent.toLowerCase().includes("profile"))) {
          addPdf(a.href, a.textContent || a.getAttribute("title") || "", a);
        }
      });

      return pdfs;
    }

    // ── extractFacultyProfiles ────────────────────────────────────────────────
    function extractFacultyProfiles() {
      const profiles = [];
      const seen = new Set();

      const cardSelectors = [
        "[class*='faculty']",
        "[class*='staff']",
        "[class*='member']",
        "[class*='team']",
        "[class*='professor']",
      ];

      const cardEls = new Set();
      cardSelectors.forEach((sel) => {
        try {
          document.querySelectorAll(sel).forEach((el) => cardEls.add(el));
        } catch (_) {}
      });

      cardEls.forEach((card) => {
        const nameEl = card.querySelector("h2,h3,h4,h5,strong,[class*='name']");
        const name = nameEl?.textContent.trim().replace(/\s+/g, " ") || null;

        const designation =
          card.querySelector(
            "p,[class*='designation'],[class*='role'],[class*='title'],[class*='position']"
          )?.textContent.trim().replace(/\s+/g, " ") || null;

        const links = [...card.querySelectorAll("a[href]")]
          .map((a) => ({
            href: a.href,
            type: a.href.toLowerCase().includes(".pdf")
              ? "pdf"
              : a.href.includes("/faculty")
              ? "profile"
              : "external",
            label:
              a.getAttribute("title") ||
              a.getAttribute("aria-label") ||
              a.textContent.trim() ||
              "",
          }))
          .filter((l) => {
            if (seen.has(l.href)) return false;
            seen.add(l.href);
            return true;
          });

        if (name || links.length > 0) {
          profiles.push({ name, designation, links });
        }
      });

      return profiles;
    }

    // ── extractImages ─────────────────────────────────────────────────────────
    function extractImages() {
      return [...document.querySelectorAll("img")]
        .filter((img) => img.src && !img.src.startsWith("data:"))
        .map((img) => ({
          src:     img.src,
          alt:     img.alt || "",
          width:   img.naturalWidth  || img.width  || null,
          height:  img.naturalHeight || img.height || null,
          loading: img.loading || "auto",
        }));
    }

    // ── extractHeadings ───────────────────────────────────────────────────────
    function extractHeadings() {
      return [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].map((h) => ({
        level: parseInt(h.tagName[1]),
        text:  h.textContent.trim().replace(/\s+/g, " ").slice(0, 200),
        id:    h.id || null,
      }));
    }

    // ── extractNotices ────────────────────────────────────────────────────────
    function extractNotices() {
      const notices = [];
      document.querySelectorAll(
        ".flash-news,.marquee,.news-ticker,[class*='flash'],[class*='notice'],[class*='ticker'],[class*='announcement']"
      ).forEach((el) => {
        const links = [...el.querySelectorAll("a")].map((a) => ({
          text: a.textContent.trim().replace(/\s+/g, " "),
          href: a.href,
        }));
        const text = el.textContent.trim().replace(/\s+/g, " ").slice(0, 500);
        if (text || links.length > 0) notices.push({ text, links });
      });
      return notices;
    }

    // ── extractPageText ───────────────────────────────────────────────────────
    function extractPageText() {
      const walker = document.createTreeWalker(
        document.body,
        NodeFilter.SHOW_TEXT,
        {
          acceptNode(node) {
            const parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            const tag = parent.tagName.toLowerCase();
            if (["script", "style", "noscript", "head"].includes(tag))
              return NodeFilter.FILTER_REJECT;
            const style = window.getComputedStyle(parent);
            if (style.display === "none" || style.visibility === "hidden")
              return NodeFilter.FILTER_REJECT;
            const t = node.textContent.trim();
            return t ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
          },
        }
      );
      const chunks = [];
      let node;
      while ((node = walker.nextNode())) {
        const t = node.textContent.trim().replace(/\s+/g, " ");
        if (t) chunks.push(t);
      }
      return chunks.join(" ").slice(0, 50000);
    }

    // ── Final return ─────────────────────────────────────────────────────────
    return {
      meta,
      navMenus:        extractNavMenus(),
      links:           extractLinks(),
      images:          extractImages(),
      headings:        extractHeadings(),
      notices:         extractNotices(),
      pageText:        extractPageText(),
      domTree:         domToJSON(document.body, 0),
      pdfs:            extractPDFs(),
      facultyProfiles: extractFacultyProfiles(),
    };

  }, url);
}

// ─── Count total nodes in nav tree ────────────────────────────────────────────
function countNodes(items) {
  return items.reduce((acc, i) => acc + 1 + countNodes(i.children), 0);
}

// ─── Flatten nav items for page records ─────────────────────────────────────
function flattenNav(items, list = []) {
  items.forEach((item) => {
    list.push({
      text: String(item.label || "").trim(),
      href: item.href || "",
    });
    flattenNav(item.children || [], list);
  });
  return list;
}

// ─── Convert scan to page records ─────────────────────────────────────────────
function toPageRecords(scan) {
  const navigation = [];

  for (const nav of scan.navMenus || []) {
    flattenNav(nav.items || [], navigation);
  }

  for (const link of scan.links || []) {
    const href = link.href || "";
    if (!href) continue;
    if (href.startsWith("javascript:")) continue;
    navigation.push({
      text: String(link.text || "").trim(),
      href,
    });
  }

  const uniqueNavigation = Array.from(
    new Map(
      navigation
        .filter((item) => item.href)
        .map((item) => [`${item.text.toLowerCase()}__${item.href}`, item])
    ).values()
  );

  return [
    {
      title: scan.meta?.title || "",
      url: scan.meta?.url || "",
      navigation: uniqueNavigation,
      actions: [],
      content: [scan.pageText || ""],
      headings: scan.headings || [],
      notices: scan.notices || [],
      scannedAt: scan.meta?.scrapedAt || new Date().toISOString(),
    },
  ];
}

// ─── Extract crawlable links from a scan ──────────────────────────────────────
function extractCrawlableLinks(scan) {
  const baseUrl = new URL(scan.meta.url);
  const links = new Set();

  // From navMenus
  for (const nav of scan.navMenus || []) {
    collectLinksFromItems(nav.items, links);
  }

  // From regular links (filter same-origin)
  for (const link of scan.links || []) {
    try {
      const url = new URL(link.href);
      if (url.origin === baseUrl.origin && !shouldSkipUrl(link.href)) {
        links.add(normalizeUrl(link.href));
      }
    } catch {}
  }

  return Array.from(links);
}

function collectLinksFromItems(items, links) {
  for (const item of items || []) {
    if (item.href && !item.href.startsWith("#")) {
      links.add(normalizeUrl(item.href));
    }
    collectLinksFromItems(item.children, links);
  }
}

// ─── Build file paths ───────────────────────────────────────────────────────
function buildFilePaths(url, outputDir) {
  let hostname = "site";
  try {
    hostname = new URL(url).hostname || "site";
  } catch {}

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeHost = toSafeFilePart(hostname, "site");
  const filename = `dom_scan_${safeHost}_${stamp}.json`;

  return {
    outputDir,
    filename,
    absolutePath: path.join(outputDir, filename),
  };
}

// ─── SINGLE PAGE SCAN ─────────────────────────────────────────────────────────
async function scanSinglePage(url, options = {}) {
  const fastMode = Boolean(options.fastMode);
  const outputDir = options.outputDir || path.join(__dirname, "scans");
  fs.mkdirSync(outputDir, { recursive: true });

  const fileInfo = buildFilePaths(url, outputDir);
  const browser = await puppeteer.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--window-size=1440,900",
    ],
  });

  const started = Date.now();

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
        "AppleWebKit/537.36 (KHTML, like Gecko) " +
        "Chrome/122.0.0.0 Safari/537.36"
    );

    if (fastMode) {
      console.error("🚫 Fast mode: blocking heavy resources");
      await blockHeavyResources(page);
    }

    console.error("🌐 Loading:", url);
    await loadPage(page, url);

    console.error("⏳ Waiting for stable context...");
    await waitForStableContext(page, 12000);
    await sleep(1500);

    console.error("🖱️  Triggering hover events on all nav items...");
    await triggerAllHovers(page);
    await sleep(800);

    console.error("👁️  Force-revealing all hidden submenus...");
    await forceRevealAllMenus(page);
    await sleep(800);

    console.error("🖱️  Second hover pass after CSS reveal...");
    await triggerAllHovers(page);
    await sleep(600);

    console.error("📜 Auto-scrolling page...");
    await autoScroll(page);
    await sleep(500);

    console.error("⏳ Waiting for dynamic content (PDFs, cards)...");
    await waitForDynamicContent(page, [
      "a[href*='.pdf']",
      "[class*='faculty'] a",
      "[class*='card'] a",
    ]);

    console.error("👁️  Final submenu reveal pass...");
    await forceRevealAllMenus(page);
    await sleep(400);

    console.error("🔍 Extracting DOM...");
    const data = await extractPageData(page, url);
    const elapsed = ((Date.now() - started) / 1000).toFixed(2);

    const output = {
      _info: {
        tool: "dom_scanner",
        url: data.meta.url,
        scrapedAt: data.meta.scrapedAt,
        elapsedSeconds: parseFloat(elapsed),
        outputFile: fileInfo.absolutePath,
      },
      meta: data.meta,
      summary: {
        navMenus:             data.navMenus.length,
        totalLinks:           data.links.length,
        totalImages:          data.images.length,
        totalHeadings:        data.headings.length,
        notices:              data.notices.length,
        pageTextChars:        data.pageText.length,
        totalPDFs:            data.pdfs.length,
        totalFacultyProfiles: data.facultyProfiles.length,
        totalNavNodes:        data.navMenus.reduce((acc, nav) => acc + countNodes(nav.items), 0),
      },
      navMenus:        data.navMenus,
      headings:        data.headings,
      notices:         data.notices,
      links:           data.links,
      images:          data.images,
      pageText:        data.pageText,
      domTree:         data.domTree,
      pdfs:            data.pdfs,
      facultyProfiles: data.facultyProfiles,
    };

    const json = JSON.stringify(output, null, 2);
    fs.writeFileSync(fileInfo.absolutePath, json, "utf8");

    const kb = (Buffer.byteLength(json, "utf8") / 1024).toFixed(1);
    console.error(`\n✅ Done in ${elapsed}s`);
    console.error(`📄 Saved  → ${fileInfo.absolutePath}`);
    console.error(`📦 Size   → ${kb} KB`);
    console.error(`🧭 Menus  → ${data.navMenus.length}`);
    console.error(`🔗 Links  → ${data.links.length}`);
    console.error(`🖼️  Images → ${data.images.length}`);
    console.error(`📰 Notices→ ${data.notices.length}`);
    console.error(`📝 Text   → ${data.pageText.length} chars`);
    console.error(`📕 PDFs   → ${data.pdfs.length}`);
    console.error(`👩‍🏫 Faculty → ${data.facultyProfiles.length}`);

    // ── Pretty-print nav preview ──────────────────────────────────────────────
    console.error("\n📋 Navigation Menu Preview:");
    data.navMenus.forEach((nav, ni) => {
      console.error(`  [Nav ${ni + 1}] ${nav.ariaLabel || nav.id || nav.class || "unnamed"}`);
      nav.items.forEach((item) => {
        console.error(`    ├─ ${item.label} (${item.children.length} children)`);
        item.children.slice(0, 8).forEach((child) => {
          console.error(`    │   ├─ ${child.label} (${child.children.length} sub-items)`);
          child.children.slice(0, 5).forEach((sub) => {
            console.error(`    │   │   ├─ ${sub.label} (${sub.children.length} sub-sub-items)`);
            sub.children.slice(0, 3).forEach((subsub) => {
              console.error(`    │   │   │   └─ ${subsub.label}`);
            });
          });
        });
      });
    });

    const totalNavNodes = data.navMenus.reduce(
      (acc, nav) => acc + countNodes(nav.items),
      0
    );
    console.error(`\n🌲 Total nav nodes extracted: ${totalNavNodes}`);

    return {
      output,
      pages: toPageRecords(output),
      fileInfo,
      elapsedSeconds: parseFloat(elapsed),
      sizeKB: parseFloat(kb),
    };

  } catch (err) {
    console.error("❌ Fatal:", err.message);
    throw err;
  } finally {
    await browser.close();
  }
}

// ─── MULTI-PAGE CRAWL ─────────────────────────────────────────────────────────
async function crawlMultiplePages(startUrl, options = {}) {
  const maxPages = options.maxPages || 10;
  const visited = new Set();
  const toVisit = [startUrl];
  const allScans = [];
  const allPages = [];

  console.error(`[CRAWL] Starting multi-page crawl from ${startUrl}, max: ${maxPages}`);

  while (toVisit.length > 0 && visited.size < maxPages) {
    const url = toVisit.shift();
    if (visited.has(url)) continue;

    console.error(`[CRAWL] Scanning (${visited.size + 1}/${maxPages}): ${url}`);

    try {
      const result = await scanSinglePage(url, options);
      if (!result) continue;

      visited.add(url);

      // Store clean page object
      const pageObj = {
        meta: result.output.meta,
        navMenus: result.output.navMenus,
        links: result.output.links,
        headings: result.output.headings,
        notices: result.output.notices,
        pdfs: result.output.pdfs,
        facultyProfiles: result.output.facultyProfiles,
        pageText: result.output.pageText,
      };
      allScans.push(pageObj);

      // Add to page records
      allPages.push(...result.pages);

      // Discover new links
      const newLinks = extractCrawlableLinks(result.output)
        .filter(link => !visited.has(link) && !toVisit.includes(link));

      toVisit.push(...newLinks);
      console.error(`[CRAWL] Discovered ${newLinks.length} new links from ${url}`);

    } catch (err) {
      console.error(`[CRAWL] Failed to scan ${url}:`, err.message);
    }
  }

  console.error(`[CRAWL] Completed. Scanned ${visited.size} pages.`);

  // Save combined results
  const outputDir = options.outputDir || path.join(__dirname, "scans");
  const combinedFile = path.join(outputDir, `crawl_${toSafeFilePart(startUrl)}_${Date.now()}.json`);

  const combinedOutput = {
    _info: {
      tool: "dom_scanner_crawl",
      startUrl,
      pagesScanned: visited.size,
      scrapedAt: new Date().toISOString(),
      outputFile: combinedFile,
    },
    pages: allScans,
  };

  fs.writeFileSync(combinedFile, JSON.stringify(combinedOutput, null, 2), "utf8");
  console.error(`[CRAWL] Combined output saved to: ${combinedFile}`);

  return {
    scans: allScans,
    pages: allPages,
    fileInfo: { absolutePath: combinedFile, filename: path.basename(combinedFile) },
    totalPages: visited.size,
  };
}

// ─── EXPORT FUNCTIONS ─────────────────────────────────────────────────────────
module.exports = {
  scanSinglePage,
  crawlMultiplePages,
  scanDomSite: crawlMultiplePages,  // Alias for backward compatibility
};

// ─── CLI ENTRY POINT ──────────────────────────────────────────────────────────
if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    const url = args.find((a) => !a.startsWith("--") && !a.endsWith(".json"));
    const outputFile = args.find((a) => a.endsWith(".json"));
    const fastMode = args.includes("--fast");
    const singleMode = args.includes("--single");

    // Parse --max-pages=20
    const maxPagesArg = args.find((a) => a.startsWith("--max-pages="));
    const maxPages = maxPagesArg ? parseInt(maxPagesArg.split("=")[1], 10) || 10 : 10;

    if (!url) {
      console.error("❌  Please provide a URL");
      console.error("👉  Usage: node domScanner.js <url> [output.json] [--fast] [--single] [--max-pages=N]");
      process.exit(1);
    }

    try {
      if (singleMode) {
        console.error("🔹 Running SINGLE page scan (--single flag detected)");
        await scanSinglePage(url, { fastMode, outputFile });
      } else {
        console.error(`🔹 Running MULTI-PAGE crawl (max: ${maxPages} pages)`);
        await crawlMultiplePages(url, { fastMode, outputFile, maxPages });
      }
    } catch (err) {
      console.error("❌ Fatal:", err.message);
      process.exit(1);
    }
  })();
}