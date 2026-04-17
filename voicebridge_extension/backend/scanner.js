const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer");
const cheerio = require("cheerio");

// --- CONFIGURATION ---
const CONCURRENT_PAGES = 5;
const DELAY_MS = 50;

// --- UTILS ---
function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeUrl(urlStr, baseStr) {
  try {
    const parsed = baseStr ? new URL(urlStr, baseStr) : new URL(urlStr);
    if (!["http:", "https:"].includes(parsed.protocol)) return "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return "";
  }
}

function isValidUrl(url, maxUrlDepth = 3) {
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) return false;
    const pathParts = parsed.pathname.split("/").filter(Boolean);
    return pathParts.length <= maxUrlDepth;
  } catch {
    return false;
  }
}

function getLinkScore(link) {
  let score = 0;
  const text = (link.text || "").trim().toLowerCase();
  const href = (link.href || "").trim();

  // shorter text = more important
  if (text.length > 0 && text.length < 25) score += 2;

  // shallow URL depth = important
  try {
    const depth = new URL(href).pathname.split("/").filter(Boolean).length;
    if (depth <= 5) score += 3;
  } catch {
    // ignore
  }

  // penalize long/complex URLs
  if (href.length > 80) score -= 2;

  return score;
}

// --- FETCHING LOGIC ---
async function fetchLinksCheerio(url, retries = 1) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);

    if (!response.ok) return [];

    const contentType = response.headers.get("content-type");
    if (!contentType || !contentType.includes("text/html")) return [];

    const html = await response.text();
    const $ = cheerio.load(html);
    const links = [];

    $("a").each((_, el) => {
      const text = $(el).text().replace(/\s+/g, " ").trim();
      let href = $(el).attr("href");
      if (href) {
        href = normalizeUrl(href, url);
        if (href) links.push({ text, href });
      }
    });

    return links;
  } catch (err) {
    if (retries > 0) {
      console.log(`Retrying ${url} (Cheerio)`);
      return fetchLinksCheerio(url, retries - 1);
    }
    console.error(`[Cheerio] Error on ${url}: ${err.message}`);
    return [];
  }
}

async function fetchLinksPuppeteer(url, browser, retries = 1) {
  let page;
  try {
    page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on("request", (req) => {
      if (["image", "stylesheet", "font", "media"].includes(req.resourceType())) {
        req.abort();
      } else {
        req.continue();
      }
    });

    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: 30000,
    });

    const links = await page.evaluate(() => {
      const data = [];
      document.querySelectorAll("a").forEach((a) => {
        data.push({
          text: (a.innerText || a.textContent || "").replace(/\s+/g, " ").trim(),
          href: a.href,
        });
      });
      return data;
    });

    return links
      .map((link) => ({
        text: link.text,
        href: normalizeUrl(link.href, url),
      }))
      .filter((l) => l.href);
  } catch (err) {
    if (retries > 0) {
      if (page) await page.close().catch(() => {});
      page = null;
      console.log(`Retrying ${url} (Puppeteer)`);
      return fetchLinksPuppeteer(url, browser, retries - 1);
    }
    console.error(`[Puppeteer] Failed ${url}: ${err.message}`);
    return [];
  } finally {
    if (page) await page.close().catch(() => {});
  }
}

// --- LINK PROCESSING ---
function processLinks(rawLinks, maxLinksPerPage = 8) {
  const uniqueLinks = new Map();

  for (const link of rawLinks) {
    if (!link.href || !link.text || link.text.length < 2) continue;

    // Reject obvious non-navigation links
    const normalizedHref = link.href.toLowerCase();
    if (
      normalizedHref.includes("javascript:") ||
      normalizedHref.includes("mailto:") ||
      normalizedHref.includes("tel:") ||
      normalizedHref.includes(".pdf") ||
      normalizedHref.includes("login") ||
      normalizedHref.includes("wp-content")
    ) {
      continue;
    }

    const score = getLinkScore(link);
    const key = link.href;

    if (!uniqueLinks.has(key) || uniqueLinks.get(key).score < score) {
      uniqueLinks.set(key, { ...link, score });
    }
  }

  // Sort by score descending and select top links per page
  return Array.from(uniqueLinks.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, maxLinksPerPage);
}

// --- MAIN CRAWLER LOGIC ---
async function crawlSite(startUrl, options = {}) {
  const {
    maxPages = 20,
    maxDepth = 2,
    maxUrlDepth = 3,
    maxLinksPerPage = 8,
    outputFile = path.join(__dirname, "site_data.json"),
  } = options;

  const start = normalizeUrl(startUrl);
  if (!start) throw new Error(`Invalid URL: ${startUrl}`);
  const baseUrl = new URL(start).origin;

  const browser = await puppeteer.launch({ headless: true });

  const visited = new Set();
  const results = [];

  // queue items: { url, depth, score }
  const queue = [{ url: start, depth: 0, score: 5 }];

  try {
    while (queue.length > 0 && visited.size < maxPages) {
      const remainingSlots = maxPages - visited.size;
      const batchSize = Math.min(CONCURRENT_PAGES, remainingSlots, queue.length);

      if (batchSize <= 0) break;

      const batch = queue.splice(0, batchSize);

      // Mark as visited to prevent duplicates in the same batch
      batch.forEach((item) => visited.add(item.url));

      await Promise.all(
        batch.map(async (item) => {
          const { url, depth, score } = item;
          console.log(`Crawling: ${url} (Depth: ${depth}, Score: ${score})`);

          let rawLinks = [];
          
          // Hybrid logic: Puppeteer for important pages (score >= 4 or root), Cheerio for others
          if (score >= 4 || depth === 0) {
            rawLinks = await fetchLinksPuppeteer(url, browser);
          } else {
            rawLinks = await fetchLinksCheerio(url);
            // Fallback to Puppeteer if Cheerio yields very little
            if (rawLinks.length < 5) {
              rawLinks = await fetchLinksPuppeteer(url, browser);
            }
          }

          const topLinks = processLinks(rawLinks, maxLinksPerPage);

          // Clean navigation data output format
          const cleanNavigation = topLinks.map((l) => ({
            text: l.text,
            href: l.href,
          }));

          results.push({
            url,
            navigation: cleanNavigation,
          });

          // Add extracted links to queue if within depth limit
          if (depth < maxDepth) {
            for (const link of topLinks) {
              try {
                const parsed = new URL(link.href);
                if (parsed.origin !== baseUrl) continue; // Only crawl internal links
              } catch {
                continue;
              }

              if (!isValidUrl(link.href, maxUrlDepth)) continue;
              if (visited.has(link.href)) continue;

              const inQueue = queue.some((q) => q.url === link.href);
              if (!inQueue) {
                queue.push({ url: link.href, depth: depth + 1, score: link.score });
              }
            }

            // Keep queue sorted by score descending to process highest priority first
            queue.sort((a, b) => b.score - a.score);
          }
        })
      );

      // Minimal delay between batches
      if (DELAY_MS > 0 && queue.length > 0) {
        await new Promise((res) => setTimeout(res, DELAY_MS));
      }
    }
  } finally {
    await browser.close();
  }

  if (outputFile) {
    fs.writeFileSync(outputFile, JSON.stringify(results, null, 2));
  }

  return results;
}

module.exports = {
  crawlSite,
  getLinkScore,
  isValidUrl,
  normalizeText,
  normalizeUrl,
};

if (require.main === module) {
  const startUrl = process.argv[2] || "https://nec.edu.in";
  crawlSite(startUrl)
    .then(() => {
      console.log("Crawling finished.");
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
