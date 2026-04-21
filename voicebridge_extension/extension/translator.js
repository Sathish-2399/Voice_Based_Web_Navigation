"use strict";

/**
 * translator.js — VoiceBridge Tamil ↔ English layer
 *
 * Loaded BEFORE content.js via manifest.json content_scripts array.
 * Exposes two globals used by content.js: isTamil() and maybeTranslate().
 *
 * NO import/export — plain script, fully compatible with Chrome MV3 extensions.
 */

// ─── Tamil Unicode block (U+0B80–U+0BFF) ─────────────────────────────────────
const TAMIL_UNICODE_RE = /[\u0B80-\u0BFF]/;

// ─── Tanglish trigger words (Tamil spoken/typed in Latin script) ──────────────
const TANGLISH_TRIGGER_WORDS = new Set([
  // open / go to
  "thirav", "tiravu", "thiravu", "thira", "poi", "sellungal", "sellu",
  "sellum", "sendru",
  // click / press
  "thattu", "click pannu", "press pannu", "click panni", "press panni",
  // show / display
  "kaatu", "kaattu", "kaatti", "kaani", "kaanbu",
  // fill / type
  "nirappu", "nirap", "type pannu", "type panni",
  // search
  "thedu", "thedunga", "thedungal", "search pannu",
  // submit / send
  "anuppu", "anuppungal", "submit pannu",
  // stop
  "nillu", "niruttu", "niruthunga",
  // back
  "thirumbu", "pin sellu",
]);

/**
 * isTamil(text) → boolean
 * Returns true if text contains Tamil Unicode OR known Tanglish words.
 */
function isTamil(text) {
  if (!text) return false;
  if (TAMIL_UNICODE_RE.test(text)) return true;
  const lower = text.toLowerCase();
  for (const word of TANGLISH_TRIGGER_WORDS) {
    if (lower.includes(word)) return true;
  }
  return false;
}

/**
 * googleTranslate(text) → Promise<string>
 * Free Google Translate endpoint — no API key, works for short strings.
 * sl=auto detects Tamil automatically; tl=en always targets English.
 */
async function googleTranslate(text) {
  const url =
    "https://translate.googleapis.com/translate_a/single" +
    "?client=gtx&sl=auto&tl=en&dt=t&q=" +
    encodeURIComponent(text);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error("HTTP " + res.status);
    const json = await res.json();
    // Response shape: [ [ ["translated text", "original", ...], ... ], ... ]
    const translated = (json[0] || [])
      .map(function(seg) { return seg[0] || ""; })
      .join(" ")
      .trim();
    return translated || text;
  } catch (err) {
    clearTimeout(timer);
    console.warn("[VB][translator] Google Translate failed:", err.message);
    return text; // graceful fallback — pipeline still gets something
  }
}

/**
 * maybeTranslate(text) → Promise<string>
 * Translates Tamil/Tanglish to English.
 * Returns original text unchanged if not Tamil, or if translation fails.
 * Never throws.
 */
async function maybeTranslate(text) {
  try {
    if (!isTamil(text)) return text;
    const translated = await googleTranslate(text);
    console.log("[VB][translator] Tamil \u2192 English: \"" + text + "\" \u2192 \"" + translated + "\"");
    return translated;
  } catch (_) {
    return text;
  }
}