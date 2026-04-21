require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const { normalizeText, normalizeUrl } = require("./scanner");
const { scanDomSite, scanSinglePage } = require("./domScanner");

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

const PORT = process.env.PORT || 5000;
const OUTPUT_FILE = path.join(__dirname, "site_data.json");
const SCAN_OUTPUT_DIR = path.join(__dirname, "scans");
const activeCrawls = new Set();
const siteMemory = new Map();

const SCORING_CONFIG = {
  WEIGHTS: {
    PAGE_TITLE: 3,
    PAGE_URL: 2,
    NAV_TEXT: 4,
    NAV_HREF: 2,
    ACTION_TEXT: 1,
    CONTENT: 0.25,
    BEST_NAV_TEXT: 6,
    BEST_NAV_HREF: 2,
    BEST_NAV_PAGE_TITLE: 1,
    BEST_ACTION_TEXT: 6,
  },
  THRESHOLDS: {
    CLICK_ACTION: 12,
    NAVIGATE_LINK: 12,
    NAVIGATE_PAGE: 10,
  },
  CONFIDENCE_DIVISORS: {
    ACTION: 20,
    LINK: 20,
    PAGE: 18,
  },
  MATCH_SCORES: {
    EXACT_PHRASE: 8,
    INCLUDES_PHRASE: 5,
    EXACT_TOKEN: 4,
    STARTS_WITH_TOKEN: 2,
    INCLUDES_TOKEN: 1,
  },
};

function searchInLightDOM(lightDOM, tokens) {
  if (!lightDOM) return 0;

  let score = 0;

  const allText = [
    ...(lightDOM.links || []).map(l => l.text),
    ...(lightDOM.buttons || []).map(b => b.text),
    lightDOM.title || ""
  ].join(" ").toLowerCase();

  tokens.forEach(t => {
    if (allText.includes(t)) score += 2;
  });

  return score;
}

function getOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return "";
  }
}

function tokenize(value) {
  return normalizeText(value)
    .toLowerCase()
    .replace(/[^\w\s/:.-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function scoreTextMatch(targetText, tokens) {
  const normalized = normalizeText(targetText).toLowerCase();
  if (!normalized) return 0;

  let score = 0;
  const joinedTokens = tokens.join(" ");
  if (joinedTokens && normalized === joinedTokens) score += SCORING_CONFIG.MATCH_SCORES.EXACT_PHRASE;
  if (joinedTokens && normalized.includes(joinedTokens)) score += SCORING_CONFIG.MATCH_SCORES.INCLUDES_PHRASE;

  for (const token of tokens) {
    if (normalized === token) score += SCORING_CONFIG.MATCH_SCORES.EXACT_TOKEN;
    else if (normalized.startsWith(token)) score += SCORING_CONFIG.MATCH_SCORES.STARTS_WITH_TOKEN;
    else if (normalized.includes(token)) score += SCORING_CONFIG.MATCH_SCORES.INCLUDES_TOKEN;
  }

  return score;
}

function tokenCoverage(text, tokens) {
  const normalized = normalizeText(text).toLowerCase();

  let matched = 0;

  for (const token of tokens) {
    if (normalized.includes(token)) {
      matched++;
    }
  }

  return matched / tokens.length;
}

function scorePage(page, tokens) {
  let score = 0;
  score += scoreTextMatch(page.title, tokens) * SCORING_CONFIG.WEIGHTS.PAGE_TITLE;
  score += scoreTextMatch(page.url, tokens) * SCORING_CONFIG.WEIGHTS.PAGE_URL;

  for (const link of page.navigation || []) {
    score += scoreTextMatch(link.text, tokens) * SCORING_CONFIG.WEIGHTS.NAV_TEXT;
    score += scoreTextMatch(link.href, tokens) * SCORING_CONFIG.WEIGHTS.NAV_HREF;
  }

  for (const action of page.actions || []) {
    score += scoreTextMatch(action.text, tokens) * SCORING_CONFIG.WEIGHTS.ACTION_TEXT;
  }

  for (const paragraph of page.content || []) {
    score += scoreTextMatch(paragraph, tokens) * 0.25;
  }

  return score;
}

// function findBestNavigationTarget(pages, tokens) {
//   let best = null;

//   for (const page of pages) {
//     for (const link of page.navigation || []) {
//       let score = 0;
//       score += scoreTextMatch(link.text, tokens) * SCORING_CONFIG.WEIGHTS.BEST_NAV_TEXT;
//       score += scoreTextMatch(link.href, tokens) * SCORING_CONFIG.WEIGHTS.BEST_NAV_HREF;
//       score += scoreTextMatch(page.title, tokens) * SCORING_CONFIG.WEIGHTS.BEST_NAV_PAGE_TITLE;
//       if (!best || score > best.score) {
//         best = { score, page, link };
//       }
//     }
//   }

//   return best && best.score > 0 ? best : null;
// }

function findBestPage(pages, tokens) {
  let best = null;
  for (const page of pages) {
    const score = scorePage(page, tokens);
    if (!best || score > best.score) {
      best = { score, page };
    }
  }
  return best && best.score > 0 ? best : null;
}

function findBestAction(currentPage, tokens) {
  if (!currentPage) return null;

  let best = null;
  for (const action of currentPage.actions || []) {
    const score = scoreTextMatch(action.text, tokens) * SCORING_CONFIG.WEIGHTS.BEST_ACTION_TEXT;
    if (!best || score > best.score) {
      best = { score, action };
    }
  }

  return best && best.score > 0 ? best : null;
}

function resolvePagesForRequest(currentUrl, payloadSiteMemory) {
  const origin = getOrigin(currentUrl);
  const crawledPages = siteMemory.get(origin) || [];
  if (crawledPages.length > 0) return crawledPages;
  return Array.isArray(payloadSiteMemory) ? payloadSiteMemory : [];
}

function findBestNavigationPath(pages, tokens) {
  const pageMap = new Map();
  pages.forEach(p => pageMap.set(p.url, p));

  const departments = tokens.filter(t =>
    ["cse","aids","ece","eee","it","civil","mech"].includes(t)
  );

  const subpages = tokens.filter(t =>
    ["placement","placements"].includes(t)
  );

  let bestPath = null;

  for (const startPage of pages) {

    const pageText = (startPage.title + " " + startPage.url).toLowerCase();

    // ✅ STEP 1: FILTER BY DEPARTMENT (VERY IMPORTANT)
    if (departments.length > 0) {
      const matchDept = departments.some(d => pageText.includes(d));
      if (!matchDept) continue;
    }

    let coverage = tokenCoverage(startPage.title + " " + startPage.url, tokens);

    // ❌ skip if not all tokens matched
    if (tokens.length > 1 && coverage < 1) continue;

    let firstScore = coverage * 10;

    for (const link of startPage.navigation || []) {

      const linkText = (link.text + " " + link.href).toLowerCase();

      let linkTextFull = link.text + " " + link.href;

let coverage = tokenCoverage(linkTextFull, tokens);

// ❌ enforce full match for multi-word commands
if (tokens.length > 1 && coverage < 1) continue;

let secondScore = coverage * 10;

      // ✅ BOOST placement inside correct dept
      if (subpages.length > 0 && linkText.includes("placement")) {
        secondScore += 10;
      }

      // ❌ PENALIZE wrong department links
      if (departments.length > 0) {
        const wrongDept = ["cse","aids","ece","eee","it","civil","mech"]
          .filter(d => !departments.includes(d));

        if (wrongDept.some(d => linkText.includes(d))) {
          secondScore -= 15;
        }
      }

      const totalScore = firstScore + secondScore;

      if (!bestPath || totalScore > bestPath.score) {
        bestPath = {
          score: totalScore,
          steps: [
            { page: startPage.url },
            { page: link.href, text: link.text }
          ]
        };
      }
    }
  }

  return bestPath;
}

app.get("/test", (_req, res) => {
  res.type("text/plain").send("ok");
});

async function runDomScan(req, res) {
  const url = normalizeUrl(req.body?.url);
  if (!url) {
    return res.status(400).json({ error: "Valid URL is required" });
  }

  const origin = getOrigin(url);
  if (activeCrawls.has(origin)) {
    return res.json({ status: "already_running", message: `Crawl already in progress for ${origin}` });
  }

  activeCrawls.add(origin);

  try {
    const result = await scanDomSite(url, {
  fastMode: Boolean(req.body?.fastMode),
  outputDir: SCAN_OUTPUT_DIR,
  maxPages: req.body?.maxPages || 10  // Control crawl depth
});
    const pages = result.pages || [];

    siteMemory.set(origin, pages);
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(pages, null, 2));

    return res.json({
      status: "completed",
      origin,
      mode: "dom_scan",
      url,
      pages: pages.length,
      elapsedSeconds: result.elapsedSeconds,
      outputFile: result.fileInfo.absolutePath,
      outputFilename: result.fileInfo.filename,
      sizeKB: result.sizeKB,
      scan: result.output,
    });
  } catch (error) {
    console.error("[VB][DOM_SCAN] Failed:", error.message);
    return res.status(500).json({ error: error.message });
  } finally {
    activeCrawls.delete(origin);
  }
}

app.post("/crawl", runDomScan);
app.post("/scan-dom", runDomScan);

app.get("/scan-latest", (_req, res) => {
  if (!fs.existsSync(SCAN_OUTPUT_DIR)) {
    return res.status(404).json({ error: "No scan files found." });
  }

  const files = fs
    .readdirSync(SCAN_OUTPUT_DIR)
    .map((name) => ({
      name,
      abs: path.join(SCAN_OUTPUT_DIR, name),
      mtimeMs: fs.statSync(path.join(SCAN_OUTPUT_DIR, name)).mtimeMs,
    }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (files.length === 0) {
    return res.status(404).json({ error: "No scan files found." });
  }

  try {
    const latest = files[0];
    const payload = JSON.parse(fs.readFileSync(latest.abs, "utf8"));
    return res.json({
      status: "ok",
      file: latest.name,
      path: latest.abs,
      data: payload,
    });
  } catch (error) {
    return res.status(500).json({ error: `Failed to read latest scan: ${error.message}` });
  }
});

app.post("/process", async (req, res) => {
  const transcript = req.body?.transcript || req.body?.message || "";
  const parsedIntent = req.body?.parsedIntent || {};
  const currentUrl = normalizeUrl(req.body?.currentUrl || req.body?.url);
  const currentPage = req.body?.currentPage || null;

  if (!transcript || !currentUrl) {
    return res.status(400).json({ action: "UNKNOWN", feedback: "Missing transcript or current URL." });
  }

  const tokens = Array.from(
    new Set([
      ...tokenize(transcript),
      ...tokenize(parsedIntent.target),
      ...tokenize(parsedIntent.mainTarget),
      ...tokenize(parsedIntent.deptContext),
      ...tokenize(parsedIntent.subPage),
    ])
  );

  const lightDOMScore = searchInLightDOM(req.body.lightDOM, tokens);

  const localAction = findBestAction(currentPage, tokens);
  if (localAction && localAction.score >= SCORING_CONFIG.THRESHOLDS.CLICK_ACTION) {
    return res.json({
      action: "CLICK_ELEMENT",
      buttonText: localAction.action.text,
      confidence: Math.min(0.99, localAction.score / SCORING_CONFIG.CONFIDENCE_DIVISORS.ACTION),
      feedback: `Opening ${localAction.action.text}.`,
    });
  }

  const pages = resolvePagesForRequest(currentUrl, req.body?.siteMemory);
  const bestPath = findBestNavigationPath(pages, tokens);

if (bestPath && bestPath.score >= SCORING_CONFIG.THRESHOLDS.NAVIGATE_LINK) {
  const finalStep = bestPath.steps[bestPath.steps.length - 1];

  console.log("[VB][PATH SELECTED]:", bestPath);

  return res.json({
    action: "NAVIGATE",
    target_url: finalStep.page,
    page: finalStep.page,
    target: finalStep.text || finalStep.page,
    confidence: Math.min(0.99, bestPath.score / 25),
    feedback: `Opening ${finalStep.text || "page"}.`,
  });
}

  const bestPage = findBestPage(pages, tokens);
  if (bestPage && bestPage.score >= SCORING_CONFIG.THRESHOLDS.NAVIGATE_PAGE) {
    return res.json({
      action: "NAVIGATE",
      target_url: bestPage.page.url,
      page: bestPage.page.url,
      target: bestPage.page.title || bestPage.page.url,
      confidence: Math.min(0.95, bestPage.score / SCORING_CONFIG.CONFIDENCE_DIVISORS.PAGE),
      feedback: `Opening ${bestPage.page.title || "page"}.`,
    });
  }

  return res.json({
    action: "UNKNOWN",
    confidence: 0,
    feedback: "No matching navigation target found.",
  });
});

app.listen(PORT, () => {
  console.log(`VoiceBridge server running on port ${PORT}`);
});
