"use strict";
// translator.js loaded before this via manifest — isTamil() and maybeTranslate() are globals.

// ── Double-injection guard ────────────────────────────────────────────────────
if (window.__voiceBridgeLoaded) {
  throw new Error("[VB] content.js already loaded, skipping.");
}
window.__voiceBridgeLoaded = true;

// ─────────────────────────────────────────────────────────────────────────────
// LIGHT DOM SNAPSHOT
// ─────────────────────────────────────────────────────────────────────────────
function getLightDOMSnapshot() {
  const links = [], buttons = [];
  document.querySelectorAll("a[href]").forEach(a => {
    const text = (a.innerText || "").trim();
    if (text.length > 1) links.push({ text, href: a.href });
  });
  document.querySelectorAll("button, input[type='submit']").forEach(btn => {
    const text = (btn.innerText || btn.value || "").trim();
    if (text.length > 1) buttons.push({ text });
  });
  return { title: document.title, url: window.location.href, links, buttons };
}

// ─────────────────────────────────────────────────────────────────────────────
// STATE
// ─────────────────────────────────────────────────────────────────────────────
let recognition           = null;
let recognitionActive     = false;
let shouldKeepListening   = false;
let restartTimer          = null;

// Language mode set by popup selection
let SELECTED_LANG = "en-IN"; // default; overridden by START_VOICE message
// For bilingual mode only
const BILINGUAL_LANGS = ["en-IN", "ta-IN"];
let   langIndex       = 0;

let commandDebounceTimer  = null;
let pendingVoiceCommand   = "";
let lastProcessedCommand  = "";
let lastProcessedAt       = 0;
let lastRawText           = "";
let lastRawAt             = 0;

let currentPageData        = null;
let liveNavigationElements = [];
let liveButtonElements     = [];
let liveInputs             = [];
let scanTimer              = null;
let lastSnapshotSignature  = "";

const COMMAND_DEBOUNCE_MS         = 1200;
const DUPLICATE_COMMAND_WINDOW_MS = 5000;
const DUPLICATE_RAW_MS            = 2500;
const MIN_COMMAND_WORDS           = 1;
const LANG_SWITCH_DELAY_MS        = 300;  // gap between stop and restart

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTS
// ─────────────────────────────────────────────────────────────────────────────
const STOP_WORDS = new Set([
  "please","the","a","an","my","me","up","to","for","on","in",
  "into","at","of","page","section","tab","website","show","me",
]);

const COMMAND_SYNONYMS = {
  navigate: ["open","go to","visit","take me to","navigate to","navigate","show"],
  click:    ["click","press","select","choose","tap"],
  fill:     ["fill","enter","type","set","write","put"],
  submit:   ["submit","send","login","log in","sign in","search"],
};

const DEPT_ALIASES = {
  csc:  ["csc","computer science","computer science engineering","computer science and engineering"],
  cse:  ["cse","computer science","computer science engineering","computer science and engineering"],
  ece:  ["ece","electronics communication","electronics and communication","electronics and communication engineering"],
  eee:  ["eee","electrical electronics","electrical and electronics","electrical and electronics engineering"],
  it:   ["it","information technology"],
  mech: ["mech","mechanical","mechanical engineering"],
  civil:["civil","civil engineering"],
  aids: ["aids","artificial intelligence","ai data science","artificial intelligence and data science"],
};

const SUBPAGE_KEYWORDS = new Set([
  "placement","placements","research","admission","admissions",
  "faculty","syllabus","curriculum","lab","labs","course","courses",
  "contact","staff","profile","about","clubs","chapters","activities",
  "workshop","workshops","seminar","seminars","project","projects",
  "result","results","exam","exams","timetable","schedule",
]);

const BLOCKED_TEXT_TERMS = ["facebook","twitter","instagram","youtube","linkedin","club","forum"];

const FIELD_ALIASES = {
  "name":    ["name","your name","full name","username"],
  "email":   ["email","your email","e-mail","mail"],
  "message": ["message","your message","msg","comment","description"],
  "phone":   ["phone","mobile","number","contact"],
  "subject": ["subject","title","topic"],
};

// ─────────────────────────────────────────────────────────────────────────────
// MESSAGE LISTENER
// ─────────────────────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "START_VOICE") {
  sendResponse(startVoice(request.lang || "en-IN"));
  return true;
  }
  if (request.action === "STOP_VOICE")  { stopVoice(); sendResponse({ ok: true, state: "stopped" }); return true; }
  if (request.action === "DOM_SCAN_DOWNLOAD_COMPLETE") { sendResponse({ ok: true }); return true; }
  if (request.action === "DOM_SCAN_DOWNLOAD_FAILED")   { sendResponse({ ok: true }); return true; }
  return false;
});

initializeContentScript();

function initializeContentScript() {
  refreshPageContext();
  startAutoRefresh();
  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", refreshPageContext, { once: true });
    window.addEventListener("load",             refreshPageContext, { once: true });
  } else {
    window.setTimeout(refreshPageContext, 300);
    window.setTimeout(refreshPageContext, 1500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// VOICE ENGINE
//
// HOW LANG ALTERNATION WORKS:
//   Round 1 → en-IN  (listens ~3-5s, catches English + Tanglish)
//   Round 2 → ta-IN  (listens ~3-5s, catches Tamil script speech)
//   Round 3 → en-IN  ... and so on
//
// If a result fires during any round, we process it immediately.
// On onend (timeout or result), we flip lang and restart.
// This guarantees Tamil speech is caught every other cycle (~3-5s wait max).
//
// "aborted" errors (self-caused by stop()) are silently ignored.
// ─────────────────────────────────────────────────────────────────────────────

function currentLang() {
  if (SELECTED_LANG === "bilingual") {
    return BILINGUAL_LANGS[langIndex % BILINGUAL_LANGS.length];
  }
  return SELECTED_LANG; // "en-IN" or "ta-IN" — fixed, no alternation
}

function nextLang() {
  if (SELECTED_LANG === "bilingual") {
    langIndex = (langIndex + 1) % BILINGUAL_LANGS.length;
  }
  // For fixed lang modes, langIndex stays 0 — always same lang
  return currentLang();
}

function buildEngine() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Recognition) return null;

  const lang = currentLang();
  const r    = new Recognition();
  r.lang           = lang;
  r.continuous     = false;   // single-utterance mode — cleaner for alternation
  r.interimResults = false;
  r.maxAlternatives = 3;

  r.onstart = () => {
    recognitionActive = true;
    console.log("[VB][voice] Listening (" + lang + ")");
  };

  r.onerror = (event) => {
    if (event.error === "aborted" || event.error === "no-speech") return; // safe to ignore
    console.warn("[VB][voice] Error (" + lang + "):", event.error);
    if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      speakFeedback("Microphone permission was blocked.");
      shouldKeepListening = false;
    }
  };

  r.onend = () => {
    recognitionActive = false;
    if (!shouldKeepListening) return;
    if (SELECTED_LANG === "bilingual") {
      nextLang(); // only alternate in bilingual mode
    }
    scheduleRestart();
  };

  r.onresult = (event) => {
    const candidates = [];
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      if (!res.isFinal) continue;
      for (let a = 0; a < res.length; a++) {
        const t = (res[a].transcript || "").trim();
        if (t) candidates.push({ text: t, conf: res[a].confidence || 0 });
      }
    }
    if (!candidates.length) return;

    candidates.sort((a, b) => b.conf - a.conf);
    const best = candidates[0].text;

    // Dedup — same text within 2.5s (e.g. echo from other source)
    const norm = best.toLowerCase().trim();
    const now  = Date.now();
    if (norm === lastRawText && now - lastRawAt < DUPLICATE_RAW_MS) return;
    lastRawText = norm;
    lastRawAt   = now;

    console.log("[VB][voice] Got result (" + lang + "):", best,
                "| conf:", candidates[0].conf.toFixed(2));

    handleRawTranscript(best);
  };

  return r;
}

function scheduleRestart() {
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  restartTimer = window.setTimeout(() => {
    restartTimer = null;
    if (!shouldKeepListening) return;
    try {
      recognition = buildEngine();
      if (recognition) recognition.start();
    } catch (e) {
      console.warn("[VB][voice] Restart failed:", e.message);
      // Try again after a longer delay
      restartTimer = window.setTimeout(scheduleRestart, 1000);
    }
  }, LANG_SWITCH_DELAY_MS);
}

function handleRawTranscript(rawText) {
  // Always attempt translation when Tamil mode or bilingual, or if Tamil detected
  const looksLikeTamil = isTamil(rawText);
  const shouldTranslate = SELECTED_LANG === "ta-IN" || SELECTED_LANG === "bilingual" || looksLikeTamil;

  if (shouldTranslate && looksLikeTamil) {
    console.log("[VB][voice] Tamil input:", rawText);
    maybeTranslate(rawText).then(english => {
      console.log("[VB][voice] Translated:", english);
      speakFeedback("Tamil command received.");
      queueVoiceCommand(english);
    });
  } else if (SELECTED_LANG === "ta-IN" && !looksLikeTamil) {
    // Tamil mode but got Latin-script Tanglish or accidental English — still process
    console.log("[VB][voice] Tamil-mode Latin input:", rawText);
    maybeTranslate(rawText).then(english => {
      queueVoiceCommand(english);
    });
  } else {
    console.log("[VB][voice] English input:", rawText);
    queueVoiceCommand(rawText);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// START / STOP
// ─────────────────────────────────────────────────────────────────────────────
function startVoice(langOverride) {
    if (langOverride) {
    SELECTED_LANG = langOverride;
    langIndex = 0;
  }
  console.log("[VB][voice] Start requested. lang:", SELECTED_LANG, "url:", window.location.href);
  console.log("[VB][voice] Start requested. url:", window.location.href);

  if (recognitionActive) {
    speakFeedback("VoiceBridge is already listening. Speak in Tamil or English.");
    return { ok: true, state: "already_listening" };
  }

  if (!window.SpeechRecognition && !window.webkitSpeechRecognition) {
    speakFeedback("Speech recognition is not supported.");
    return { ok: false, error: "Speech recognition not supported." };
  }

  refreshPageContext();
  shouldKeepListening = true;
  langIndex           = 0;   // always start with en-IN

  recognition = buildEngine();
  if (!recognition) {
    speakFeedback("Could not create voice engine.");
    return { ok: false, error: "Recognition build failed." };
  }

  try {
    recognition.start();
    speakFeedback("VoiceBridge is listening. Speak in Tamil or English.");
    return { ok: true, state: "starting" };
  } catch (e) {
    recognition         = null;
    recognitionActive   = false;
    shouldKeepListening = false;
    speakFeedback("Voice start failed.");
    return { ok: false, error: e.message };
  }
}

function stopVoice() {
  shouldKeepListening = false;
  if (restartTimer)        { clearTimeout(restartTimer); restartTimer = null; }
  if (commandDebounceTimer){ clearTimeout(commandDebounceTimer); commandDebounceTimer = null; }
  pendingVoiceCommand = "";
  if (recognition) {
    try { recognition.stop(); } catch (_) {}
    recognition = null;
  }
  recognitionActive = false;
  speakFeedback("VoiceBridge stopped listening.");
}

// ─────────────────────────────────────────────────────────────────────────────
// COMMAND QUEUE
// ─────────────────────────────────────────────────────────────────────────────
function queueVoiceCommand(command) {
  pendingVoiceCommand = command.trim();
  if (!pendingVoiceCommand) return;
  if (commandDebounceTimer) clearTimeout(commandDebounceTimer);
  commandDebounceTimer = window.setTimeout(() => {
    const next = pendingVoiceCommand;
    pendingVoiceCommand  = "";
    commandDebounceTimer = null;
    void processVoiceCommand(next);
  }, COMMAND_DEBOUNCE_MS);
}

// ─────────────────────────────────────────────────────────────────────────────
// COMMAND PROCESSING
// ─────────────────────────────────────────────────────────────────────────────
async function processVoiceCommand(command) {
  console.log("[VB][USER COMMAND]:", command);
  const normalized = normalizeText(command);
  if (!normalized) return;
  if (normalized.split(" ").filter(Boolean).length < MIN_COMMAND_WORDS) return;
  if (normalized === lastProcessedCommand &&
      Date.now() - lastProcessedAt < DUPLICATE_COMMAND_WINDOW_MS) return;

  lastProcessedCommand = normalized;
  lastProcessedAt      = Date.now();

  refreshPageContext();
  const intent = parseIntent(command);
  console.log("[VB][intent]:", intent);

  if (intent.type === "FILL_FIELD") {
    if (fillField(intent)) return;
  }

  const localResult = await processCommandLocally(intent);
  if (localResult) return;

  await handleBackendFallback(command, intent);
}

// ─────────────────────────────────────────────────────────────────────────────
// INTENT PARSING
// ─────────────────────────────────────────────────────────────────────────────
function parseIntent(command) {
  const normalized = normalizeText(command);
  const type       = detectIntentType(normalized);
  const cleaned    = stripActionVerb(normalized, type);
  const tokens     = tokenize(cleaned);

  const deptContext = tokens.find(t => resolveDeptAlias(t)) || "";
  const subPage     = tokens.find(t => SUBPAGE_KEYWORDS.has(t)) || "";
  const rawTarget   = tokens.filter(t => !STOP_WORDS.has(t)).join(" ").trim() || cleaned;

  let field = "", value = "";

  if (type === "FILL_FIELD") {
    // Strategy 1: "enter name with/as/to/is Satish"
    const m1 = normalized.match(
      /(?:fill|enter|type|set|write|put)\s+(.+?)\s+(?:with|as|to|is)\s+(.+)/
    );
    if (m1) { field = cleanText(m1[1]); value = cleanText(m1[2]); }

    // Strategy 2: "name is Satish" (after verb stripped)
    if (!field || !value) {
      const m2 = cleaned.match(/^(.+?)\s+(?:is|as|with|to)\s+(.+)$/);
      if (m2) { field = cleanText(m2[1]); value = cleanText(m2[2]); }
    }

    // Strategy 3: "name Satish"
    if (!field || !value) {
      for (const [key] of Object.entries(FIELD_ALIASES)) {
        if (cleaned.startsWith(key + " ")) {
          field = key;
          value = cleaned.slice(key.length).trim();
          break;
        }
      }
    }

    console.log("[VB][fill parsed] field:", field, "| value:", value);
  }

  return {
    type, rawTarget, target: rawTarget,
    mainTarget: subPage || rawTarget,
    deptContext, subPage, field, value,
  };
}

function detectIntentType(command) {
  if (startsWithAny(command, COMMAND_SYNONYMS.fill))     return "FILL_FIELD";
  if (startsWithAny(command, COMMAND_SYNONYMS.submit))   return "SUBMIT";
  if (startsWithAny(command, COMMAND_SYNONYMS.click))    return "CLICK_ELEMENT";
  if (startsWithAny(command, COMMAND_SYNONYMS.navigate)) return "NAVIGATE";
  return "NAVIGATE";
}

function stripActionVerb(command, type) {
  const groups = {
    FILL_FIELD:    COMMAND_SYNONYMS.fill,
    SUBMIT:        COMMAND_SYNONYMS.submit,
    CLICK_ELEMENT: COMMAND_SYNONYMS.click,
    NAVIGATE:      COMMAND_SYNONYMS.navigate,
  };
  const variants = (groups[type] || COMMAND_SYNONYMS.navigate)
    .sort((a, b) => b.length - a.length);
  for (const v of variants) {
    if (command.startsWith(v + " ")) return command.slice(v.length + 1).trim();
  }
  return command;
}

// ─────────────────────────────────────────────────────────────────────────────
// FILL FIELD
// ─────────────────────────────────────────────────────────────────────────────
function fillField(intent) {
  const fieldQuery = (intent.field || "").toLowerCase().trim();
  const value      = (intent.value || "").trim();

  if (!fieldQuery || !value) {
    console.warn("[VB][fill] Missing field or value.", intent);
    return false;
  }

  const candidates = new Set([fieldQuery]);
  for (const [key, aliases] of Object.entries(FIELD_ALIASES)) {
    if (fieldQuery === key ||
        aliases.some(a => a.includes(fieldQuery) || fieldQuery.includes(a))) {
      aliases.forEach(a => candidates.add(a));
      candidates.add(key);
      break;
    }
  }

  console.log("[VB][fill] Matching:", fieldQuery, "candidates:", [...candidates]);

  let bestInput = null, bestScore = 0;
  for (const inp of liveInputs) {
    const lbl = (inp.label || "").toLowerCase();
    let score = 0;
    for (const c of candidates) {
      if (lbl === c)             score = Math.max(score, 10);
      else if (lbl.includes(c)) score = Math.max(score, 6);
      else if (c.includes(lbl)) score = Math.max(score, 4);
    }
    if (score > bestScore) { bestScore = score; bestInput = inp; }
  }

  if (!bestInput) {
    console.warn("[VB][fill] No input found for:", fieldQuery);
    speakFeedback("Could not find the " + fieldQuery + " field.");
    return false;
  }

  console.log("[VB][fill] Filling:", bestInput.label, "→", value);
  setFieldValue(bestInput.element, value);
  speakFeedback("Filling " + bestInput.label + " with " + value + ".");
  bestInput.element.focus();
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// LOCAL COMMAND HANDLING
// ─────────────────────────────────────────────────────────────────────────────
async function processCommandLocally(intent) {
  const target = intent.mainTarget || intent.target || intent.rawTarget;
  if (!target) return false;

  const navMatch = findBestNavigationMatch(target);
  if (navMatch && navMatch.score >= 6) {
    speakFeedback("Opening " + navMatch.text + ".");
    window.location.href = navMatch.href;
    return true;
  }

  const buttonMatch = findBestButtonMatch(target);
  if (buttonMatch && buttonMatch.score >= 6) {
    performElementAction(buttonMatch.element, "Opening " + buttonMatch.text + ".");
    return true;
  }

  if (intent.type === "SUBMIT") {
    const sb = findBestButtonMatch("submit") || findBestButtonMatch("search");
    if (sb && sb.score >= 4) { performElementAction(sb.element, "Submitting."); return true; }
  }

  return false;
}

async function handleBackendFallback(command, intent) {
  try {
    const response = await sendMessageToBackground({
      action: "PROCESS_COMMAND",
      payload: {
        transcript:   command,
        message:      command,
        currentUrl:   window.location.href,
        parsedIntent: intent,
        currentPage:  currentPageData,
        lightDOM:     currentPageData ? currentPageData.lightDOM : null,
      },
    });
    if (!response?.ok) { speakFeedback("Could not connect to backend."); return; }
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
    speakFeedback(data.feedback || "Opening page.");
    window.location.href = data.target_url || data.page;
    return;
  }
  if (data.action === "CLICK_ELEMENT" && data.buttonText) {
    const m = findBestButtonMatch(data.buttonText);
    if (m) { performElementAction(m.element, data.feedback || "Opening " + m.text + "."); return; }
  }
  if (data.action === "FILL_FIELD") {
    if (!fillField({ field: data.field || data.target || "", value: data.value || "" })) {
      speakFeedback("Found form action but not the field.");
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// PAGE CONTEXT
// ─────────────────────────────────────────────────────────────────────────────
function refreshPageContext() {
  liveNavigationElements = scanNavigationElements();
  liveButtonElements     = scanButtonElements();
  liveInputs             = scanInputs();
  const lightDOM = getLightDOMSnapshot();
  currentPageData = { ...buildCurrentPageData(), lightDOM };
  logPageSnapshot();
  void registerCurrentPageContext();
}

function startAutoRefresh() {
  if (!scanTimer) scanTimer = window.setInterval(refreshPageContext, 10000);
}

function buildCurrentPageData() {
  const content = [], seen = new Set();
  document.querySelectorAll("p").forEach(p => {
    const text = cleanText(p.innerText || p.textContent);
    if (text.length <= 40) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    content.push(text);
  });
  return {
    title:      cleanText(document.title),
    url:        window.location.href,
    navigation: liveNavigationElements.map(({ text, href }) => ({ text, href })),
    actions:    liveButtonElements.map(({ text }) => ({ text })),
    content,
  };
}

function scanNavigationElements() {
  const items = [], seen = new Set();
  document.querySelectorAll("a[href]").forEach(anchor => {
    const text = cleanText(anchor.innerText || anchor.textContent);
    const href = normalizeUrl(anchor.href, window.location.href);
    if (!text || text.length < 2 || !href) return;
    if (href.includes("javascript:") || href.includes("mailto:") ||
        href.includes("tel:") || href.includes(".pdf")) return;
    let context = "", parent = anchor.parentElement;
    while (parent && parent !== document.body) {
      const pt = cleanText(parent.innerText || "");
      if (pt && pt.length < 50) context = pt + " " + context;
      parent = parent.parentElement;
    }
    const combinedText = (context + " " + text).trim();
    const key = combinedText.toLowerCase() + "__" + href;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ text, href, context, combinedText });
  });
  return items;
}

function scanButtonElements() {
  const items = [], seen = new Set();
  document.querySelectorAll(
    "button,input[type='button'],input[type='submit'],input[type='reset'],[role='button']"
  ).forEach(btn => {
    const text = cleanText(
      btn.innerText || btn.textContent || btn.value || btn.getAttribute("aria-label")
    );
    if (!text || text.length < 2 || !isVisible(btn)) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ text, element: btn });
  });
  return items;
}

function scanInputs() {
  const inputs = [];
  document.querySelectorAll("input,textarea,select").forEach(input => {
    if (!isVisible(input)) return;
    const label = getInputLabel(input);
    if (!label) return;
    inputs.push({ element: input, label, type: input.type || input.tagName.toLowerCase() });
  });
  console.log("[VB][inputs] Found:", inputs.map(i => i.label));
  return inputs;
}

// ─────────────────────────────────────────────────────────────────────────────
// MATCHING
// ─────────────────────────────────────────────────────────────────────────────
function findBestNavigationMatch(target) {
  const tokens = expandSearchTokens(target);
  let best = null;
  for (const item of liveNavigationElements) {
    const score = scoreCandidate(item.text, item.href, tokens);
    if (!best || score > best.score) best = { ...item, score };
  }
  return best && best.score > 0 ? best : null;
}

function findBestButtonMatch(target) {
  const tokens = expandSearchTokens(target);
  let best = null;
  for (const item of liveButtonElements) {
    const score = scoreCandidate(item.text, "", tokens);
    if (!best || score > best.score) best = { ...item, score };
  }
  return best && best.score > 0 ? best : null;
}

function scoreCandidate(text, href, tokens) {
  const nt = normalizeSemanticText(text);
  const nh = normalizeSemanticText(href);
  const jt = tokens.join(" ");
  let score = 0;
  if (jt && nt === jt)        score += 10;
  if (jt && nt.includes(jt)) score += 6;
  if (jt && nh.includes(jt)) score += 4;
  for (const token of tokens) {
    if (nt === token)              score += 5;
    else if (nt.startsWith(token)) score += 3;
    else if (nt.includes(token))   score += 2;
    if (nh.includes(token)) score += 1;
  }
  if (/previous|next|slide/i.test(text || "")) score -= 8;
  return score;
}

function expandSearchTokens(target) {
  const tokens   = tokenize(normalizeSemanticText(target));
  const expanded = new Set(tokens);
  for (const token of tokens) {
    const alias = resolveDeptAlias(token);
    if (alias && DEPT_ALIASES[alias]) {
      DEPT_ALIASES[alias].forEach(v => tokenize(v).forEach(e => expanded.add(e)));
    }
  }
  return Array.from(expanded);
}

// ─────────────────────────────────────────────────────────────────────────────
// UTILITIES
// ─────────────────────────────────────────────────────────────────────────────
function performElementAction(element, feedback) {
  if (!element) return;
  element.scrollIntoView({ behavior: "smooth", block: "center" });
  speakFeedback(feedback);
  if (element.href) { window.location.href = element.href; return; }
  element.click();
  window.setTimeout(refreshPageContext, 800);
}

async function registerCurrentPageContext() {
  if (!currentPageData?.url) return;
  try {
    await sendMessageToBackground({
      action: "REGISTER_PAGE_CONTEXT",
      payload: { url: currentPageData.url, page: currentPageData },
    });
  } catch (_) {}
}

function logPageSnapshot() {
  const sig = JSON.stringify({
    url:        currentPageData?.url,
    navigation: (currentPageData?.navigation || []).map(i => i.text),
    actions:    (currentPageData?.actions    || []).map(i => i.text),
  });
  if (sig === lastSnapshotSignature) return;
  lastSnapshotSignature = sig;
  console.log("[VB][page]", currentPageData);
}

function getInputLabel(input) {
  const id    = input.id;
  const label = id ? document.querySelector('label[for="' + id + '"]') : null;
  return cleanText(
    input.getAttribute("aria-label") || label?.innerText ||
    input.placeholder || input.name || input.id
  );
}

function setFieldValue(input, value) {
  const proto  = input.tagName === "TEXTAREA"
    ? window.HTMLTextAreaElement.prototype
    : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  input.focus();
  if (setter) setter.call(input, value); else input.value = value;
  input.dispatchEvent(new Event("input",  { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function isVisible(el) {
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return rect.width > 0 && rect.height > 0;
}

function sendMessageToBackground(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, response => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

function resolveDeptAlias(word) {
  const n = normalizeSemanticText(word);
  for (const [alias, variants] of Object.entries(DEPT_ALIASES)) {
    if (variants.some(v => normalizeSemanticText(v) === n)) return alias;
  }
  return "";
}

function normalizeUrl(value, base) {
  try {
    const url = base ? new URL(value, base) : new URL(value);
    if (!["http:","https:"].includes(url.protocol)) return "";
    url.hash = "";
    return url.href;
  } catch { return ""; }
}

function normalizeSemanticText(value) {
  return normalizeText(value)
    .split(" ").filter(Boolean)
    .filter(w => !STOP_WORDS.has(w))
    .map(w => ({ placements: "placement" }[w] || w))
    .join(" ").trim();
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase().normalize("NFKD")
    .replace(/[^\w\s.:/@-]/g, " ")
    .replace(/\s+/g, " ").trim();
}

function cleanText(value)  { return String(value || "").replace(/\s+/g, " ").trim(); }
function tokenize(value)   { const n = normalizeSemanticText(value); return n ? n.split(/\s+/).filter(Boolean) : []; }
function startsWithAny(cmd, variants) { return variants.some(v => cmd.startsWith(v)); }

function speakFeedback(message) {
  if (!message || !window.speechSynthesis) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(message);
  u.rate = 1; u.pitch = 1;
  window.speechSynthesis.speak(u);
}

// ─────────────────────────────────────────────────────────────────────────────
// LEGACY CRAWL (disabled)
// ─────────────────────────────────────────────────────────────────────────────
function collectAllElements() {
  const links = [], buttons = [], seen = new Set();
  document.querySelectorAll("a[href]").forEach(el => {
    const text = cleanText(el.innerText || el.textContent);
    let href = "";
    try { const u = new URL(el.href, window.location.href); u.hash = ""; href = u.href; } catch { return; }
    if (!href || href.startsWith("javascript:") || href.includes("mailto:") || href.includes("tel:")) return;
    const key = href + "__" + text;
    if (seen.has(key)) return; seen.add(key);
    links.push({ text: text || "(no text)", href, isNavLink: !!el.closest("nav,header,.menu,.navbar") });
  });
  document.querySelectorAll("button,input[type='button'],input[type='submit'],input[type='reset'],[role='button']").forEach(el => {
    if (!isVisible(el)) return;
    const text = cleanText(el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "");
    if (!text || text.length < 2) return;
    const key = "btn__" + text; if (seen.has(key)) return; seen.add(key);
    buttons.push({ text, type: el.type || el.tagName.toLowerCase() });
  });
  return { links, buttons };
}

function extractLinksFromHtml(html, baseUrl) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const links = [], buttons = [], seen = new Set();
  doc.querySelectorAll("a[href]").forEach(el => {
    const text = cleanText(el.innerText || el.textContent);
    let href = "";
    try { const u = new URL(el.getAttribute("href"), baseUrl); u.hash = ""; href = u.href; } catch { return; }
    if (!href || href.startsWith("javascript:") || href.includes("mailto:") || href.includes("tel:")) return;
    const key = href + "__" + text; if (seen.has(key)) return; seen.add(key);
    links.push({ text: text || "(no text)", href, isNavLink: !!el.closest("nav,header,.menu,.navbar") });
  });
  doc.querySelectorAll("button,input[type='button'],input[type='submit'],input[type='reset'],[role='button']").forEach(el => {
    const text = cleanText(el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "");
    if (!text || text.length < 2) return;
    const key = "btn__" + text; if (seen.has(key)) return; seen.add(key);
    buttons.push({ text, type: el.type || el.tagName.toLowerCase() });
  });
  return { links, buttons };
}

async function fetchPage(href) {
  try {
    const ctrl = new AbortController();
    const t = window.setTimeout(() => ctrl.abort(), 10000);
    const res = await fetch(href, { signal: ctrl.signal });
    window.clearTimeout(t);
    if (!res.ok) return null;
    if (!(res.headers.get("content-type") || "").includes("text/html")) return null;
    return await res.text();
  } catch { return null; }
}

async function crawlAndCollect() {
  const origin = window.location.origin, rootUrl = window.location.href;
  const root = collectAllElements();
  const result = { url: rootUrl, title: document.title, scannedAt: new Date().toISOString(),
                   links: root.links, buttons: root.buttons, subPages: [] };
  const uniqueLinks = [...new Map(
    root.links.filter(l => {
      try {
        const u = new URL(l.href);
        return u.origin === origin && l.text !== "(no text)" &&
               !l.href.includes(".pdf") && !l.href.includes(".jpg") &&
               !l.href.includes("wp-content") && !l.href.includes("login");
      } catch { return false; }
    }).map(l => [l.href, l])
  ).values()];
  for (let i = 0; i < uniqueLinks.length; i += 5) {
    const results = await Promise.all(uniqueLinks.slice(i, i+5).map(async link => {
      const html = await fetchPage(link.href); if (!html) return null;
      const { links, buttons } = extractLinksFromHtml(html, link.href);
      return { url: link.href, text: link.text,
               links: links.filter(l => { try { return new URL(l.href).origin===origin; } catch{return false;} }),
               buttons };
    }));
    results.forEach(r => { if (r) result.subPages.push(r); });
    await new Promise(res => window.setTimeout(res, 300));
  }
  return result;
}

let crawlTriggered = false;
function triggerCrawl() {
  if (crawlTriggered) return;
  if (document.querySelectorAll("nav a,header a,.menu a,.navbar a").length < 3) return;
  crawlTriggered = true;
  crawlAndCollect().then(data => {
    chrome.runtime.sendMessage({ action: "DOWNLOAD_ELEMENTS", data }, () => {
      if (chrome.runtime.lastError) console.error("[VB]", chrome.runtime.lastError.message);
    });
  }).catch(err => console.error("[VB] Crawl failed:", err));
}

function startCrawlWatcher() {
  window.setTimeout(triggerCrawl, 2000);
  window.setTimeout(triggerCrawl, 5000);
  const obs = new MutationObserver(() => {
    if (document.querySelectorAll("nav a,header a,.menu a,.navbar a").length >= 3) {
      obs.disconnect(); window.setTimeout(triggerCrawl, 500);
    }
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });
  window.setTimeout(() => obs.disconnect(), 15000);
}

const ENABLE_LEGACY_CLIENT_CRAWL = false;
if (ENABLE_LEGACY_CLIENT_CRAWL) {
  if (document.readyState === "loading") window.addEventListener("load", startCrawlWatcher, { once: true });
  else startCrawlWatcher();
}