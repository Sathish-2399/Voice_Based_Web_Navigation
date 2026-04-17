
import { getLightDOMSnapshot } from "./dom.js";
"use strict";

let recognition = null;
let recognitionActive = false;
let shouldKeepListening = false;
let commandDebounceTimer = null;
let pendingVoiceCommand = "";
let lastProcessedCommand = "";
let lastProcessedAt = 0;

let currentPageData = null;
let liveNavigationElements = [];
let liveButtonElements = [];
let liveInputs = [];
let scanTimer = null;
let lastSnapshotSignature = "";

const COMMAND_DEBOUNCE_MS = 1400;
const DUPLICATE_COMMAND_WINDOW_MS = 5000;
const MIN_COMMAND_WORDS = 2;

const STOP_WORDS = new Set([
  "please", "the", "a", "an", "my", "me", "up", "to", "for", "on", "in",
  "into", "at", "of", "page", "section", "tab", "website", "show", "me",
]);

const COMMAND_SYNONYMS = {
  navigate: ["open", "go to", "visit", "take me to", "navigate to", "navigate", "show"],
  click: ["click", "press", "select", "choose", "tap"],
  fill: ["fill", "enter", "type", "set", "write", "put"],
  submit: ["submit", "send", "login", "log in", "sign in", "search"],
};

const DEPT_ALIASES = {
  csc: ["csc", "computer science", "computer science engineering", "computer science and engineering"],
  cse: ["cse", "computer science", "computer science engineering", "computer science and engineering"],
  ece: ["ece", "electronics communication", "electronics and communication", "electronics and communication engineering"],
  eee: ["eee", "electrical electronics", "electrical and electronics", "electrical and electronics engineering"],
  it: ["it", "information technology"],
  mech: ["mech", "mechanical", "mechanical engineering"],
  civil: ["civil", "civil engineering"],
  aids: ["aids", "artificial intelligence", "ai data science", "artificial intelligence and data science"],
};

const SUBPAGE_KEYWORDS = new Set([
  "placement", "placements", "research", "admission", "admissions",
  "faculty", "syllabus", "curriculum", "lab", "labs", "course", "courses",
  "contact", "staff", "profile", "about", "clubs", "chapters", "activities",
  "workshop", "workshops", "seminar", "seminars", "project", "projects",
  "result", "results", "exam", "exams", "timetable", "schedule",
]);

const BLOCKED_TEXT_TERMS = [
  "facebook",
  "twitter",
  "instagram",
  "youtube",
  "linkedin",
  "club",
  "forum",
];

chrome.runtime.onMessage.addListener((request) => {
  if (request.action === "START_VOICE") startVoice();
  if (request.action === "STOP_VOICE") stopVoice();
});

initializeContentScript();

function initializeContentScript() {
  refreshPageContext();
  startAutoRefresh();

  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", refreshPageContext, { once: true });
    window.addEventListener("load", refreshPageContext, { once: true });
  } else {
    window.setTimeout(refreshPageContext, 300);
    window.setTimeout(refreshPageContext, 1500);
  }
}

function startVoice() {
  if (recognitionActive) {
    speakFeedback("VoiceBridge is already listening.");
    return;
  }

  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) {
    speakFeedback("Speech recognition is not supported.");
    return;
  }

  refreshPageContext();
  shouldKeepListening = true;

  if (!recognition) {
    recognition = new Recognition();
    recognition.lang = "en-US";
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => {
      recognitionActive = true;
    };

    recognition.onerror = () => {
      recognitionActive = false;
      speakFeedback("Trouble hearing your voice.");
    };

    recognition.onend = () => {
      recognitionActive = false;
      if (recognition && shouldKeepListening) {
        window.setTimeout(() => {
          try {
            recognition.start();
          } catch (_) {
            recognition = null;
          }
        }, 250);
      }
    };

    recognition.onresult = (event) => {
      const chunks = [];
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (result.isFinal && result[0]?.transcript?.trim()) {
          chunks.push(result[0].transcript.trim());
        }
      }

      const command = chunks.join(" ").trim();
      if (command) queueVoiceCommand(command);
    };
  }

  try {
    recognition.start();
  } catch (_) {
    recognition = null;
    recognitionActive = false;
    shouldKeepListening = false;
    speakFeedback("Voice start failed.");
  }
}

function stopVoice() {
  shouldKeepListening = false;
  pendingVoiceCommand = "";
  if (commandDebounceTimer) {
    clearTimeout(commandDebounceTimer);
    commandDebounceTimer = null;
  }

  if (!recognition) return;

  try {
    recognition.stop();
  } catch (_) {}

  recognition = null;
  recognitionActive = false;
  speakFeedback("VoiceBridge stopped listening.");
}

function queueVoiceCommand(command) {
  pendingVoiceCommand = command.trim();
  if (!pendingVoiceCommand) return;

  if (commandDebounceTimer) clearTimeout(commandDebounceTimer);
  commandDebounceTimer = window.setTimeout(() => {
    const nextCommand = pendingVoiceCommand;
    pendingVoiceCommand = "";
    commandDebounceTimer = null;
    void processVoiceCommand(nextCommand);
  }, COMMAND_DEBOUNCE_MS);
}

async function processVoiceCommand(command) {
  console.log("[VB][USER COMMAND]:", command);
  const normalized = normalizeText(command);
  if (!normalized) return;
  if (normalized.split(" ").filter(Boolean).length < MIN_COMMAND_WORDS) return;
  if (normalized === lastProcessedCommand && Date.now() - lastProcessedAt < DUPLICATE_COMMAND_WINDOW_MS) return;

  lastProcessedCommand = normalized;
  lastProcessedAt = Date.now();

  refreshPageContext();
  const intent = parseIntent(command);

  if (intent.type === "FILL_FIELD") {
    if (fillField(intent)) return;
  }

  const localResult = await processCommandLocally(intent);
  if (localResult) return;

  await handleBackendFallback(command, intent);
}

function parseIntent(command) {
  const normalized = normalizeText(command);
  const type = detectIntentType(normalized);
  const cleaned = stripActionVerb(normalized, type);
  const tokens = tokenize(cleaned);

  const deptContext = tokens.find((token) => resolveDeptAlias(token)) || "";
  const subPage = tokens.find((token) => SUBPAGE_KEYWORDS.has(token)) || "";
  const rawTarget = tokens.filter((token) => !STOP_WORDS.has(token)).join(" ").trim() || cleaned;

  let field = "";
  let value = "";
  if (type === "FILL_FIELD") {
    const match = normalized.match(/(?:fill|enter|type|set|write|put)\s+(.+?)\s+(?:with|as|to)\s+(.+)/);
    if (match) {
      field = cleanText(match[1]);
      value = cleanText(match[2]);
    }
  }

  return {
    type,
    rawTarget,
    target: rawTarget,
    mainTarget: subPage || rawTarget,
    deptContext,
    subPage,
    field,
    value,
  };
}

function detectIntentType(command) {
  if (startsWithAny(command, COMMAND_SYNONYMS.fill)) return "FILL_FIELD";
  if (startsWithAny(command, COMMAND_SYNONYMS.submit)) return "SUBMIT";
  if (startsWithAny(command, COMMAND_SYNONYMS.click)) return "CLICK_ELEMENT";
  if (startsWithAny(command, COMMAND_SYNONYMS.navigate)) return "NAVIGATE";
  return "NAVIGATE";
}

function stripActionVerb(command, type) {
  const groups = {
    FILL_FIELD: COMMAND_SYNONYMS.fill,
    SUBMIT: COMMAND_SYNONYMS.submit,
    CLICK_ELEMENT: COMMAND_SYNONYMS.click,
    NAVIGATE: COMMAND_SYNONYMS.navigate,
  };

  const variants = groups[type] || COMMAND_SYNONYMS.navigate;
  for (const variant of variants.sort((a, b) => b.length - a.length)) {
    if (command.startsWith(`${variant} `)) {
      return command.slice(variant.length + 1).trim();
    }
  }

  return command;
}

async function processCommandLocally(intent) {
  const target = intent.mainTarget || intent.target || intent.rawTarget;
  if (!target) return false;

  const navMatch = findBestNavigationMatch(target);
  if (navMatch && navMatch.score >= 6) {
    speakFeedback(`Opening ${navMatch.text}.`);
    window.location.href = navMatch.href;
    return true;
  }

  const buttonMatch = findBestButtonMatch(target);
  if (buttonMatch && buttonMatch.score >= 6) {
    performElementAction(buttonMatch.element, `Opening ${buttonMatch.text}.`);
    return true;
  }

  if (intent.type === "SUBMIT") {
    const submitButton = findBestButtonMatch("submit") || findBestButtonMatch("search");
    if (submitButton && submitButton.score >= 4) {
      performElementAction(submitButton.element, `Opening ${submitButton.text}.`);
      return true;
    }
  }

  return false;
}

async function handleBackendFallback(command, intent) {
  try {
    const response = await sendMessageToBackground({
      action: "PROCESS_COMMAND",
      payload: {
        transcript: command,
        message: command,
        currentUrl: window.location.href,
        parsedIntent: intent,
        currentPage: currentPageData,
lightDOM: currentPageData.lightDOM
      },
    });

    if (!response?.ok) {
      speakFeedback("Could not connect to backend.");
      return;
    }

    await executeAction(response.data);
  } catch (_) {
    speakFeedback("Could not connect to backend.");
  }
}

async function executeAction(data) {
  if (!data || data.action === "UNKNOWN") {
    speakFeedback("No matching action found.");
    return;
  }

  if (data.action === "NAVIGATE" && (data.target_url || data.page)) {
    const nextUrl = data.target_url || data.page;
    speakFeedback(data.feedback || "Opening page.");
    window.location.href = nextUrl;
    return;
  }

  if (data.action === "CLICK_ELEMENT" && data.buttonText) {
    const match = findBestButtonMatch(data.buttonText);
    if (match) {
      performElementAction(match.element, data.feedback || `Opening ${match.text}.`);
      return;
    }
  }

  if (data.action === "FILL_FIELD") {
    if (!fillField({ field: data.field || data.target || "", value: data.value || "" })) {
      speakFeedback("Found form action but not the field.");
    }
  }
}

function refreshPageContext() {
  liveNavigationElements = scanNavigationElements();
  liveButtonElements = scanButtonElements();
  liveInputs = scanInputs();
  const lightDOM = getLightDOMSnapshot();

currentPageData = {
  ...buildCurrentPageData(),
  lightDOM
};
  logPageSnapshot();
  void registerCurrentPageContext();
}

function startAutoRefresh() {
  if (!scanTimer) {
    scanTimer = window.setInterval(refreshPageContext, 10000);
  }
}

function buildCurrentPageData() {
  const content = [];
  const seenParagraphs = new Set();

  document.querySelectorAll("p").forEach((paragraph) => {
    const text = cleanText(paragraph.innerText || paragraph.textContent);
    if (text.length <= 40) return;
    const key = text.toLowerCase();
    if (seenParagraphs.has(key)) return;
    seenParagraphs.add(key);
    content.push(text);
  });

  return {
    title: cleanText(document.title),
    url: window.location.href,
    navigation: liveNavigationElements.map(({ text, href }) => ({ text, href })),
    actions: liveButtonElements.map(({ text }) => ({ text })),
    content,
  };
}

function scanNavigationElements() {
  const items = [];
  const seen = new Set();

  // 🔥 capture ALL links (not just top nav)
  document.querySelectorAll("a[href]").forEach((anchor) => {

    const text = cleanText(anchor.innerText || anchor.textContent);
    const href = normalizeUrl(anchor.href, window.location.href);

    if (!text || text.length < 2) return;
    if (!href) return;

    // ❌ skip unwanted links
    if (
      href.includes("javascript:") ||
      href.includes("mailto:") ||
      href.includes("tel:") ||
      href.includes(".pdf")
    ) return;

    // 🔥 get FULL CONTEXT (parent menu path)
    let context = "";
    let parent = anchor.parentElement;

    while (parent && parent !== document.body) {
      const parentText = cleanText(parent.innerText || "");
      if (parentText && parentText.length < 50) {
        context = parentText + " " + context;
      }
      parent = parent.parentElement;
    }

    const combinedText = (context + " " + text).trim();

    const key = combinedText.toLowerCase() + "__" + href;
    if (seen.has(key)) return;
    seen.add(key);

    items.push({
      text,
      href,
      context,        // 🔥 important
      combinedText    // 🔥 VERY IMPORTANT
    });
  });

  return items;
}

function scanButtonElements() {
  const items = [];
  const seen = new Set();

  document.querySelectorAll("button, input[type='button'], input[type='submit'], input[type='reset'], [role='button']").forEach((button) => {
    const text = cleanText(
      button.innerText ||
      button.textContent ||
      button.value ||
      button.getAttribute("aria-label")
    );
    if (!text || text.length < 2 || !isVisible(button)) return;

    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ text, element: button });
  });

  return items;
}

function scanInputs() {
  const inputs = [];
  document.querySelectorAll("input, textarea, select").forEach((input) => {
    if (!isVisible(input)) return;
    const label = getInputLabel(input);
    if (!label) return;
    inputs.push({
      element: input,
      label,
      type: input.type || input.tagName.toLowerCase(),
    });
  });
  return inputs;
}

function findBestNavigationMatch(target) {
  const tokens = expandSearchTokens(target);
  let best = null;

  for (const item of liveNavigationElements) {
    const score = scoreCandidate(item.text, item.href, tokens);
    if (!best || score > best.score) {
      best = { ...item, score };
    }
  }

  return best && best.score > 0 ? best : null;
}

function findBestButtonMatch(target) {
  const tokens = expandSearchTokens(target);
  let best = null;

  for (const item of liveButtonElements) {
    const score = scoreCandidate(item.text, "", tokens);
    if (!best || score > best.score) {
      best = { ...item, score };
    }
  }

  return best && best.score > 0 ? best : null;
}

function scoreCandidate(text, href, tokens) {
  const normalizedText = normalizeSemanticText(text);
  const normalizedHref = normalizeSemanticText(href);
  const joinedTokens = tokens.join(" ");
  let score = 0;

  if (joinedTokens && normalizedText === joinedTokens) score += 10;
  if (joinedTokens && normalizedText.includes(joinedTokens)) score += 6;
  if (joinedTokens && normalizedHref.includes(joinedTokens)) score += 4;

  for (const token of tokens) {
    if (normalizedText === token) score += 5;
    else if (normalizedText.startsWith(token)) score += 3;
    else if (normalizedText.includes(token)) score += 2;
    if (normalizedHref.includes(token)) score += 1;
  }

  if (/previous|next|slide/i.test(text || "")) score -= 8;
  return score;
}

function expandSearchTokens(target) {
  const normalized = normalizeSemanticText(target);
  const tokens = tokenize(normalized);
  const expanded = new Set(tokens);

  for (const token of tokens) {
    const alias = resolveDeptAlias(token);
    if (alias && DEPT_ALIASES[alias]) {
      for (const variant of DEPT_ALIASES[alias]) {
        tokenize(variant).forEach((entry) => expanded.add(entry));
      }
    }
  }

  return Array.from(expanded);
}

function fillField(intent) {
  const fieldName = normalizeSemanticText(intent.field || intent.target || "");
  if (!fieldName || !intent.value) return false;

  const input = liveInputs.find((entry) => normalizeSemanticText(entry.label).includes(fieldName));
  if (!input) return false;

  setFieldValue(input.element, intent.value);
  speakFeedback(`Filling ${input.label}.`);
  return true;
}

function performElementAction(element, feedback) {
  if (!element) return;
  element.scrollIntoView({ behavior: "smooth", block: "center" });
  speakFeedback(feedback);

  if (element.href) {
    window.location.href = element.href;
    return;
  }

  element.click();
  window.setTimeout(refreshPageContext, 800);
}

function shouldRejectLink(text, href) {
  const normalizedText = normalizeSemanticText(text);
  const normalizedHref = String(href || "").toLowerCase();

  if (!normalizedText || normalizedText.length < 2) return true;
  if (!normalizedHref) return true;
  if (normalizedHref.includes("#")) return true;
  if (normalizedHref.startsWith("javascript:")) return true;
  if (normalizedHref.includes("mailto:")) return true;
  if (normalizedHref.includes("tel:")) return true;
  if (normalizedHref.includes("wp-content")) return true;
  if (normalizedHref.includes("login")) return true;
  if (normalizedHref.includes(".pdf")) return true;

  return BLOCKED_TEXT_TERMS.some((term) => normalizedText.includes(term));
}

async function registerCurrentPageContext() {
  if (!currentPageData?.url) return;

  try {
    await sendMessageToBackground({
      action: "REGISTER_PAGE_CONTEXT",
      payload: {
        url: currentPageData.url,
        page: currentPageData,
      },
    });
  } catch (_) {}
}

function logPageSnapshot() {
  const signature = JSON.stringify({
    url: currentPageData?.url,
    navigation: (currentPageData?.navigation || []).map((item) => item.text),
    actions: (currentPageData?.actions || []).map((item) => item.text),
  });

  if (signature === lastSnapshotSignature) return;
  lastSnapshotSignature = signature;
  console.log("[VB][page]", currentPageData);
}

function getInputLabel(input) {
  const id = input.id;
  const label = id ? document.querySelector(`label[for="${id}"]`) : null;
  return cleanText(
    input.getAttribute("aria-label") ||
    label?.innerText ||
    input.placeholder ||
    input.name ||
    input.id
  );
}

function setFieldValue(input, value) {
  const prototype = input.tagName === "TEXTAREA"
    ? window.HTMLTextAreaElement.prototype
    : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;

  input.focus();
  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
  }

  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function isVisible(element) {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return rect.width > 0 && rect.height > 0;
}

function sendMessageToBackground(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

function resolveDeptAlias(word) {
  const normalized = normalizeSemanticText(word);
  for (const [alias, variants] of Object.entries(DEPT_ALIASES)) {
    if (variants.some((variant) => normalizeSemanticText(variant) === normalized)) {
      return alias;
    }
  }
  return "";
}

function normalizeUrl(value, base) {
  try {
    const url = base ? new URL(value, base) : new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

function normalizeSemanticText(value) {
  return normalizeText(value)
    .split(" ")
    .filter(Boolean)
    .filter((word) => !STOP_WORDS.has(word))
    .map((word) => ({ placements: "placement" }[word] || word))
    .join(" ")
    .trim();
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s.:/@-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function tokenize(value) {
  const normalized = normalizeSemanticText(value);
  return normalized ? normalized.split(/\s+/).filter(Boolean) : [];
}

function startsWithAny(command, variants) {
  return variants.some((variant) => command.startsWith(variant));
}

function speakFeedback(message) {
  if (!message || !window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(message);
  utterance.rate = 1;
  utterance.pitch = 1;
  window.speechSynthesis.speak(utterance);
}

// ── Element collection (current page, from live DOM) ─────────────

function collectAllElements() {
  const links = [];
  const buttons = [];
  const seen = new Set();

  document.querySelectorAll("a[href]").forEach((el) => {
    const text = cleanText(el.innerText || el.textContent);
    let href = "";
    try {
      const url = new URL(el.href, window.location.href);
      url.hash = "";
      href = url.href;
    } catch { return; }

    if (!href || href.startsWith("javascript:") || href.includes("mailto:") || href.includes("tel:")) return;

    const key = href + "__" + text;
    if (seen.has(key)) return;
    seen.add(key);

    links.push({
      text: text || "(no text)",
      href,
      isNavLink: !!el.closest("nav, header, .menu, .navbar"),
    });
  });

  document.querySelectorAll("button, input[type='button'], input[type='submit'], input[type='reset'], [role='button']").forEach((el) => {
    if (!isVisible(el)) return;
    const text = cleanText(el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "");
    if (!text || text.length < 2) return;
    const key = "btn__" + text;
    if (seen.has(key)) return;
    seen.add(key);
    buttons.push({ text, type: el.type || el.tagName.toLowerCase() });
  });

  return { links, buttons };
}

// ── Element extraction from fetched HTML string ───────────────────

function extractLinksFromHtml(html, baseUrl) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");
  const links = [];
  const buttons = [];
  const seen = new Set();

  doc.querySelectorAll("a[href]").forEach((el) => {
    const text = cleanText(el.innerText || el.textContent);
    let href = "";
    try {
      const url = new URL(el.getAttribute("href"), baseUrl);
      url.hash = "";
      href = url.href;
    } catch { return; }

    if (!href || href.startsWith("javascript:") || href.includes("mailto:") || href.includes("tel:")) return;

    const key = href + "__" + text;
    if (seen.has(key)) return;
    seen.add(key);

    links.push({
      text: text || "(no text)",
      href,
      isNavLink: !!el.closest("nav, header, .menu, .navbar"),
    });
  });

  doc.querySelectorAll("button, input[type='button'], input[type='submit'], input[type='reset'], [role='button']").forEach((el) => {
    const text = cleanText(el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "");
    if (!text || text.length < 2) return;
    const key = "btn__" + text;
    if (seen.has(key)) return;
    seen.add(key);
    buttons.push({ text, type: el.type || el.tagName.toLowerCase() });
  });

  return { links, buttons };
}

// ── Fetch a single page HTML ──────────────────────────────────────

async function fetchPage(href) {
  try {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10000);
    const response = await fetch(href, { signal: controller.signal });
    window.clearTimeout(timeout);
    if (!response.ok) return null;
    const ct = response.headers.get("content-type") || "";
    if (!ct.includes("text/html")) return null;
    return await response.text();
  } catch {
    return null;
  }
}

// ── Main crawl: root page + all same-origin sub-pages ────────────

async function crawlAndCollect() {
  const origin = window.location.origin;
  const rootUrl = window.location.href;

  const root = collectAllElements();

  const result = {
    url: rootUrl,
    title: document.title,
    scannedAt: new Date().toISOString(),
    links: root.links,
    buttons: root.buttons,
    subPages: [],
  };

  const toVisit = root.links.filter((l) => {
    try {
      const u = new URL(l.href);
      return (
        u.origin === origin &&
        l.text !== "(no text)" &&
        !l.href.includes(".pdf") &&
        !l.href.includes(".jpg") &&
        !l.href.includes(".png") &&
        !l.href.includes("wp-content") &&
        !l.href.includes("login")
      );
    } catch { return false; }
  });

  const uniqueLinks = [...new Map(toVisit.map((l) => [l.href, l])).values()];

  console.log(`[VB] Crawling ${uniqueLinks.length} sub-pages from ${rootUrl}`);

  const BATCH = 5;
  for (let i = 0; i < uniqueLinks.length; i += BATCH) {
    const batch = uniqueLinks.slice(i, i + BATCH);

    const results = await Promise.all(
      batch.map(async (link) => {
        const html = await fetchPage(link.href);
        if (!html) return null;
        const { links, buttons } = extractLinksFromHtml(html, link.href);

        const filteredLinks = links.filter((l) => {
          try { return new URL(l.href).origin === origin; } catch { return false; }
        });

        return {
          url: link.href,
          text: link.text,
          links: filteredLinks,
          buttons,
        };
      })
    );

    results.forEach((r) => { if (r) result.subPages.push(r); });

    await new Promise((res) => window.setTimeout(res, 300));
  }

  return result;
}

// ── Single crawl trigger with MutationObserver for JS-rendered navbars ──

let crawlTriggered = false;

function triggerCrawl() {
  if (crawlTriggered) return;
  const navLinks = document.querySelectorAll("nav a, header a, .menu a, .navbar a");
  if (navLinks.length < 3) return;
  crawlTriggered = true;
  console.log("[VB] Nav detected, starting crawl...");
  crawlAndCollect().then((data) => {
    console.log(`[VB] Crawl done. ${data.subPages.length} sub-pages.`);
    chrome.runtime.sendMessage({ action: "DOWNLOAD_ELEMENTS", data }, () => {
      if (chrome.runtime.lastError) console.error("[VB]", chrome.runtime.lastError.message);
    });
  }).catch((err) => console.error("[VB] Crawl failed:", err));
}

function startCrawlWatcher() {
  window.setTimeout(triggerCrawl, 2000);
  window.setTimeout(triggerCrawl, 5000); // fallback retry for slow JS sites

  const observer = new MutationObserver(() => {
    const navLinks = document.querySelectorAll("nav a, header a, .menu a, .navbar a");
    if (navLinks.length >= 3) {
      observer.disconnect();
      window.setTimeout(triggerCrawl, 500);
    }
  });

  observer.observe(document.documentElement, { childList: true, subtree: true });
  window.setTimeout(() => observer.disconnect(), 15000);
}

if (document.readyState === "loading") {
  window.addEventListener("load", startCrawlWatcher, { once: true });
} else {
  startCrawlWatcher();
}