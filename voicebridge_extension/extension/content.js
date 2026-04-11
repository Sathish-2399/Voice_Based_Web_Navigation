let recognition = null;
let shouldKeepListening = false;
let recognitionActive = false;
let pageElements = [];
let pageInputs = [];
let scanTimer = null;
let lastDetectionSignature = "";
let commandDebounceTimer = null;
let pendingVoiceCommand = "";
let lastProcessedCommand = "";
let lastProcessedAt = 0;

const COMMAND_SYNONYMS = {
  navigate: ["open", "go to", "visit", "take me to", "navigate to", "show"],
  click: ["click", "press", "select", "choose", "tap"],
  fill: ["fill", "enter", "type", "set", "write", "put"],
  submit: ["submit", "send", "login", "log in", "sign in", "search"],
};

const STOP_WORDS = new Set([
  "please",
  "the",
  "a",
  "an",
  "my",
  "me",
  "up",
  "to",
  "for",
  "on",
  "in",
  "into",
  "at",
  "of",
  "page",
  "section",
  "tab",
  "website",
]);

const MIN_ELEMENT_SCORE = 0.6;
const MIN_INPUT_SCORE = 0.55;
const MIN_TOKEN_COVERAGE = 0.6;
const MIN_CONFIDENCE_GAP = 0.08;
const COMMAND_DEBOUNCE_MS = 1400;
const MIN_COMMAND_WORDS = 2;
const MIN_FILL_COMMAND_WORDS = 3;
const DUPLICATE_COMMAND_WINDOW_MS = 5000;
const INCOMPLETE_COMMANDS = new Set([
  "click",
  "enter",
  "fill",
  "go",
  "go to",
  "navigate",
  "navigate to",
  "open",
  "press",
  "search",
  "select",
  "send",
  "set",
  "show",
  "sign in",
  "submit",
  "tap",
  "type",
  "visit",
  "write",
]);
const TRAILING_INCOMPLETE_WORDS = new Set([
  "as",
  "for",
  "in",
  "into",
  "on",
  "to",
  "with",
]);

chrome.runtime.onMessage.addListener((request) => {
  if (request.action === "START_VOICE") {
    startVoice();
  }

  if (request.action === "STOP_VOICE") {
    stopVoice();
  }
});

initializeContentScript();

function initializeContentScript() {
  refreshPageContext();
  startAutoRefresh();

  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", refreshPageContext, { once: true });
    window.addEventListener("load", refreshPageContext, { once: true });
  } else {
    window.setTimeout(refreshPageContext, 250);
    window.setTimeout(refreshPageContext, 1200);
  }
}

function startVoice() {
  if (recognitionActive) {
    speakFeedback("VoiceBridge is already listening.");
    return;
  }

  const SpeechRecognition =
    window.SpeechRecognition || window.webkitSpeechRecognition;

  if (!SpeechRecognition) {
    speakFeedback("Speech recognition is not supported in this browser.");
    console.error("SpeechRecognition API unavailable");
    return;
  }

  refreshPageContext();

  shouldKeepListening = true;

  if (!recognition) {
    recognition = new SpeechRecognition();
    recognition.lang = "en-US";
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = function () {
      recognitionActive = true;
      console.log("VoiceBridge voice recognition started");
    };

    recognition.onresult = function (event) {
      const finalizedChunks = [];

      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (!result.isFinal) {
          console.log("[VoiceBridge][speech] ignored non-final result");
          continue;
        }

        const transcript = result[0]?.transcript?.trim();
        if (transcript) {
          finalizedChunks.push(transcript);
        }
      }

      const command = finalizedChunks.join(" ").trim();
      if (!command) {
        console.log("[VoiceBridge][speech] ignored empty final transcript");
        return;
      }

      queueVoiceCommand(command);
    };

    recognition.onerror = function (event) {
      recognitionActive = false;
      console.error("Speech recognition error:", event.error);

      if (event.error === "not-allowed" || event.error === "audio-capture") {
        shouldKeepListening = false;
        recognition = null;
      }

      speakFeedback("I had trouble hearing your voice.");
    };

    recognition.onend = function () {
      recognitionActive = false;

      if (recognition && shouldKeepListening) {
        window.setTimeout(() => {
          try {
            recognition.start();
          } catch (error) {
            console.error("Recognition restart failed:", error);
            recognition = null;
          }
        }, 250);
      }
    };
  }

  try {
    recognition.start();
  } catch (error) {
    console.error("Voice recognition start failed:", error);
    recognition = null;
    recognitionActive = false;
    shouldKeepListening = false;
    speakFeedback("Voice start failed. Please press Start Voice again.");
    return;
  }

  console.log("VoiceBridge is trying to listen");
}

function stopVoice() {
  shouldKeepListening = false;
  clearPendingVoiceCommand();

  if (!recognition) {
    return;
  }

  try {
    recognition.stop();
  } catch (error) {
    console.error("Voice recognition stop failed:", error);
  }

  recognition = null;
  recognitionActive = false;
  speakFeedback("VoiceBridge stopped listening.");
}

function queueVoiceCommand(command) {
  pendingVoiceCommand = command.trim();

  if (!pendingVoiceCommand) {
    console.log("[VoiceBridge][speech] ignored blank command");
    return;
  }

  if (commandDebounceTimer) {
    clearTimeout(commandDebounceTimer);
  }

  console.log("[VoiceBridge][speech] queued command", pendingVoiceCommand);

  commandDebounceTimer = window.setTimeout(() => {
    const commandToProcess = pendingVoiceCommand;
    clearPendingVoiceCommand();
    void processVoiceCommand(commandToProcess);
  }, COMMAND_DEBOUNCE_MS);
}

function clearPendingVoiceCommand() {
  if (commandDebounceTimer) {
    clearTimeout(commandDebounceTimer);
    commandDebounceTimer = null;
  }

  pendingVoiceCommand = "";
}

async function processVoiceCommand(command) {
  const validation = validateVoiceCommand(command);

  if (!validation.valid) {
    console.log("[VoiceBridge][speech] ignored command", {
      command,
      reason: validation.reason,
    });
    return;
  }

  if (isDuplicateCommand(validation.normalizedCommand)) {
    console.log("[VoiceBridge][speech] ignored duplicate command", {
      command,
      normalizedCommand: validation.normalizedCommand,
    });
    return;
  }

  lastProcessedCommand = validation.normalizedCommand;
  lastProcessedAt = Date.now();

  console.log("[VoiceBridge][speech] accepted command", {
    command,
    normalizedCommand: validation.normalizedCommand,
    wordCount: validation.wordCount,
  });

  refreshPageContext();

  const localResult = await processCommand(command);
  if (localResult.handled) {
    return;
  }

  await handleBackendFallback(command);
}

function validateVoiceCommand(command) {
  const normalizedCommand = normalizeText(command);
  const words = normalizedCommand.split(" ").filter(Boolean);

  if (!normalizedCommand) {
    return { valid: false, reason: "empty command", normalizedCommand, wordCount: 0 };
  }

  if (INCOMPLETE_COMMANDS.has(normalizedCommand)) {
    return { valid: false, reason: "command is only an action keyword", normalizedCommand, wordCount: words.length };
  }

  if (words.length < MIN_COMMAND_WORDS) {
    return { valid: false, reason: "command too short", normalizedCommand, wordCount: words.length };
  }

  if (TRAILING_INCOMPLETE_WORDS.has(words[words.length - 1])) {
    return { valid: false, reason: "command ended before target or value", normalizedCommand, wordCount: words.length };
  }

  const intent = parseIntent(command);

  if (intent.type === "FILL_FIELD") {
    const fieldWords = tokenize(intent.field || "");
    const valueWords = tokenize(intent.value || "");

    if (words.length < MIN_FILL_COMMAND_WORDS) {
      return { valid: false, reason: "fill command too short", normalizedCommand, wordCount: words.length };
    }

    if (!fieldWords.length || !valueWords.length) {
      return { valid: false, reason: "fill command missing field or value", normalizedCommand, wordCount: words.length };
    }
  }

  if (
    (intent.type === "CLICK_ELEMENT" || intent.type === "NAVIGATE" || intent.type === "SUBMIT") &&
    !normalizeTarget(intent.target || "")
  ) {
    return { valid: false, reason: "command missing target", normalizedCommand, wordCount: words.length };
  }

  return {
    valid: true,
    reason: "",
    normalizedCommand,
    wordCount: words.length,
  };
}

function isDuplicateCommand(normalizedCommand) {
  return (
    normalizedCommand &&
    normalizedCommand === lastProcessedCommand &&
    Date.now() - lastProcessedAt < DUPLICATE_COMMAND_WINDOW_MS
  );
}

async function processCommand(command) {
  const intent = parseIntent(command);

  if (!intent.target && intent.type !== "FILL_FIELD") {
    return { handled: true };
  }

  if (intent.type === "FILL_FIELD") {
    const filled = fillField(intent);
    if (filled) {
      return { handled: true };
    }
  }

  if (intent.type === "CLICK_ELEMENT" || intent.type === "SUBMIT") {
    const clicked = await clickElement(intent);
    if (clicked) {
      return { handled: true };
    }
  }

  if (intent.type === "NAVIGATE") {
    const navigated = await navigateToTarget(intent);
    if (navigated) {
      return { handled: true };
    }
  }

  return { handled: false, intent };
}

async function handleBackendFallback(command) {
  try {
    const payload = {
      message: command,
      url: window.location.href,
      elements: buildBackendElementPayload(),
      inputs: pageInputs.slice(0, 50).map((item) => ({
        label: item.label,
        type: item.type,
        id: item.id,
        name: item.name,
      })),
      retryAttempts: 3,
    };

    console.log("[VoiceBridge][content] sending command to background", {
      command,
      pageUrl: payload.url,
      elementCount: payload.elements.length,
      inputCount: payload.inputs.length,
    });

    const response = await sendMessageToBackground({
      action: "PROCESS_COMMAND",
      payload,
    });

    if (!response?.ok) {
      console.error("[VoiceBridge][content] backend request failed", response);
      speakFeedback("I could not connect to the backend.");
      return;
    }

    console.log("[VoiceBridge][content] backend response", response.data);
    executeAction(response.data);
  } catch (error) {
    console.error("[VoiceBridge][content] backend error:", {
      name: error?.name,
      message: error?.message,
      stack: error?.stack,
    });
    speakFeedback("I could not connect to the backend.");
  }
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

function buildBackendElementPayload() {
  const seen = new Set();
  const payload = [];

  for (const item of pageElements) {
    const key = `${item.text}|${item.href}|${item.role}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    payload.push({
      text: item.text,
      context: item.context,
      combinedText: item.combinedText,
      href: item.href,
      hrefTokens: item.hrefTokens || "",
      role: item.role,
    });

    if (payload.length >= 150) {
      break;
    }
  }

  console.log("VoiceBridge backend payload elements:", payload.length);
  return payload;
}

function executeAction(data) {
  if (!data || data.action === "UNKNOWN") {
    speakFeedback("I could not find a matching action.");
    return;
  }

  if (data.action === "NAVIGATE" && data.page) {
    speakFeedback(data.feedback || `Opening ${data.target || "page"}.`);
    window.location.href = data.page;
    return;
  }

  if (data.action === "FILL_FIELD") {
    const fieldIntent = {
      field: data.field || data.target || "",
      value: data.value || "",
    };
    if (!fillField(fieldIntent)) {
      speakFeedback("I found the form action, but not the field.");
    }
    return;
  }

  if (data.action === "CLICK_BUTTON" || data.action === "CLICK_ELEMENT") {
    const clickIntent = {
      target: data.target || data.label || data.selector || "",
      path: data.path || [],
      selector: data.selector,
      announce: data.feedback,
    };

    if (data.selector) {
      const element = document.querySelector(data.selector);
      if (element) {
        performElementAction(element, clickIntent.announce || "Activating item.");
        return;
      }
    }

    if (!clickElement(clickIntent)) {
      speakFeedback("I found the click action, but not the element.");
    }
  }
}

function startAutoRefresh() {
  if (!scanTimer) {
    scanTimer = window.setInterval(refreshPageContext, 10000);
  }
}

function refreshPageContext() {
  pageElements = scanPageElements();
  pageInputs = scanInputs();
  logDetectedContext();
}

function scanPageElements() {
  const selectors = [
    "a[href]",
    "button",
    "[role='button']",
    "[role='menuitem']",
    "[role='link']",
    "[role='tab']",
    "[aria-haspopup='menu']",
    "input[type='submit']",
    "input[type='button']",
    "summary",
    "[onclick]",
    "nav a",
    "li a",
    ".menu a",
    ".nav a",
    ".navbar a",
    ".dropdown a",
    ".dropdown-menu a",
    "[class*='menu'] a",
    "[class*='nav'] a",
  ];

  const elements = [];
  const seen = new Set();

  document.querySelectorAll(selectors.join(",")).forEach((el) => {
    addDetectedElement(el, elements, seen);
  });

  document.querySelectorAll("a, button, li, span, div").forEach((el) => {
    addDetectedElement(el, elements, seen);
  });

  return elements;
}

function addDetectedElement(el, elements, seen) {
  if (!isVisible(el) || !looksInteractive(el)) {
    return;
  }

  const key = buildElementKey(el);
  if (seen.has(key)) {
    return;
  }

  const metadata = getElementMetadata(el);
  if (!metadata.text || metadata.text.length < 2 || metadata.text.length > 120) {
    return;
  }

  seen.add(key);
  elements.push({
    element: el,
    text: metadata.text,
    context: metadata.context,
    combinedText: `${metadata.text} ${metadata.context}`.trim(),
    href: el.href || "",
    hrefTokens: extractHrefTokens(el.href || ""),
    role: el.getAttribute("role") || el.tagName.toLowerCase(),
  });
}

function scanInputs() {
  const inputs = [];

  document.querySelectorAll("input, textarea, select").forEach((input) => {
    if (!isVisible(input)) {
      return;
    }

    const label = getInputLabel(input);
    if (!label) {
      return;
    }

    inputs.push({
      element: input,
      label,
      id: input.id || "",
      name: input.name || "",
      type: input.type || input.tagName.toLowerCase(),
    });
  });

  return inputs;
}

function logDetectedContext() {
  const elementLabels = pageElements.map((item) => item.text);
  const inputLabels = pageInputs.map((item) => item.label);
  const currentSignature = JSON.stringify({
    elementCount: pageElements.length,
    inputCount: pageInputs.length,
    elementLabels,
    inputLabels,
  });

  if (currentSignature === lastDetectionSignature) {
    return;
  }

  lastDetectionSignature = currentSignature;

  console.log("VoiceBridge detected elements:", pageElements.length, elementLabels);
  console.log("VoiceBridge detected inputs:", pageInputs.length, inputLabels);
}

function parseIntent(command) {
  const normalized = normalizeText(command);
  const fieldValueMatch =
    normalized.match(/(?:fill|enter|type|set|write|put)\s+(.+?)\s+(?:with|as|to)\s+(.+)/) ||
    normalized.match(/(?:fill|enter|type|set|write|put)\s+(.+?)\s+(.+)/);

  if (fieldValueMatch) {
    return {
      type: "FILL_FIELD",
      field: fieldValueMatch[1].trim(),
      value: fieldValueMatch[2].trim(),
      original: command,
    };
  }

  if (startsWithAny(normalized, COMMAND_SYNONYMS.submit)) {
    return {
      type: "SUBMIT",
      target: stripLeadingCommand(normalized, COMMAND_SYNONYMS.submit),
      original: command,
    };
  }

  if (startsWithAny(normalized, COMMAND_SYNONYMS.click)) {
    return {
      type: "CLICK_ELEMENT",
      target: stripLeadingCommand(normalized, COMMAND_SYNONYMS.click),
      path: extractPath(normalized),
      original: command,
    };
  }

  if (startsWithAny(normalized, COMMAND_SYNONYMS.navigate)) {
    return {
      type: "NAVIGATE",
      target: stripLeadingCommand(normalized, COMMAND_SYNONYMS.navigate),
      path: extractPath(normalized),
      original: command,
    };
  }

  return {
    type: "CLICK_ELEMENT",
    target: normalized,
    path: extractPath(normalized),
    original: command,
  };
}

function fillField(intent) {
  const fieldTarget = normalizeTarget(intent.field || intent.target || "");
  if (!fieldTarget || !intent.value) {
    return false;
  }

  const bestMatch = findBestInputMatch(fieldTarget);
  if (!bestMatch || !isConfidentMatch(bestMatch, MIN_INPUT_SCORE)) {
    return false;
  }

  const { element, label } = bestMatch.item;
  setFieldValue(element, intent.value);
  speakFeedback(`Filling ${label}.`);
  console.log("Filled", label, intent.value);
  return true;
}

async function clickElement(intent) {
  const target = normalizeTarget(intent.target || "");
  let bestMatch = findBestElementMatch(target, intent.path);
  const needsExpandedSearch = shouldExpandBeforeClick(bestMatch, target);

  if (needsExpandedSearch || !bestMatch || !isConfidentMatch(bestMatch, MIN_ELEMENT_SCORE)) {
    const expanded = await expandDropdownMenus(target, intent.path);
    if (expanded) {
      refreshPageContext();
      bestMatch = findBestElementMatch(target, intent.path);
    }
  }

  if (!bestMatch || !isConfidentMatch(bestMatch, MIN_ELEMENT_SCORE)) {
    return false;
  }

  performElementAction(
    bestMatch.item.element,
    intent.announce || `Opening ${bestMatch.item.text}.`,
  );
  return true;
}

function shouldExpandBeforeClick(match, target) {
  const targetTokens = tokenize(target);

  if (targetTokens.length <= 1 || !match) {
    return false;
  }

  const shouldExpand = !match.allTokensMatch && !match.exactPhraseMatch;

  if (shouldExpand) {
    console.log("[VoiceBridge][match] expanding menus before click", {
      target,
      bestMatch: match.item?.text || "",
      tokenCoverage: match.tokenCoverage,
      matchedTokenCount: match.matchedTokenCount,
      allTokensMatch: match.allTokensMatch,
      exactPhraseMatch: match.exactPhraseMatch,
    });
  }

  return shouldExpand;
}

async function navigateToTarget(intent) {
  const target = normalizeTarget(intent.target || "");

  if (!target) {
    return false;
  }

  const url = inferDirectUrl(target);
  if (url) {
    speakFeedback(`Opening ${target}.`);
    window.location.href = url;
    return true;
  }

  return clickElement({
    target,
    path: intent.path,
    announce: `Opening ${target}.`,
  });
}

function performElementAction(element, feedback) {
  if (!element) {
    return;
  }

  element.scrollIntoView({ behavior: "smooth", block: "center" });
  speakFeedback(feedback);

  if (element.href) {
    window.location.href = element.href;
    return;
  }

  element.click();
  window.setTimeout(refreshPageContext, 800);
}

async function expandDropdownMenus(target, path = []) {
  const menuCandidates = findDropdownCandidates(path);

  if (!menuCandidates.length) {
    return false;
  }

  for (const candidate of menuCandidates) {
    revealDropdownCandidate(candidate);
  }

  await waitForDomUpdate();

  const postExpandMatch = findBestElementMatch(target, path);
  return Boolean(postExpandMatch);
}

function findDropdownCandidates(path = []) {
  const candidates = [];
  const seen = new Set();
  const normalizedPath = path.map(normalizeTarget).filter(Boolean);

  document.querySelectorAll("nav li, .menu li, .navbar li, .dropdown, [class*='menu']").forEach((node) => {
    const submenu = node.querySelector(":scope > ul, :scope > .sub-menu, :scope > .dropdown-menu");
    if (!submenu) {
      return;
    }

    const trigger =
      node.querySelector(":scope > a, :scope > button, :scope > span") || node;
    const triggerText = normalizeText(trigger.innerText || trigger.textContent || "");
    const key = buildElementKey(trigger);

    if (seen.has(key)) {
      return;
    }

    if (
      normalizedPath.length > 0 &&
      !normalizedPath.some((segment) => triggerText.includes(segment))
    ) {
      candidates.push({ node, submenu, trigger, triggerText, priority: 0 });
      return;
    }

    const priority = normalizedPath.some((segment) => triggerText.includes(segment)) ? 2 : 1;
    seen.add(key);
    candidates.push({ node, submenu, trigger, triggerText, priority });
  });

  return candidates.sort((left, right) => right.priority - left.priority);
}

function revealDropdownCandidate(candidate) {
  const { node, submenu, trigger } = candidate;

  [node, trigger, submenu].forEach((element) => {
    if (!element) {
      return;
    }

    element.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    element.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    element.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }));
    element.dispatchEvent(new FocusEvent("focus", { bubbles: true }));
  });

  submenu.style.display = "block";
  submenu.style.visibility = "visible";
  submenu.style.opacity = "1";
  submenu.hidden = false;
  submenu.removeAttribute("hidden");

  if (trigger?.setAttribute) {
    trigger.setAttribute("aria-expanded", "true");
  }
}

function waitForDomUpdate() {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 250);
  });
}

function findBestElementMatch(target, path = []) {
  if (!pageElements.length) {
    return null;
  }

  const rankedMatches = [];
  const normalizedTarget = normalizeTarget(target);
  const normalizedPath = path.map(normalizeTarget).filter(Boolean);
  const targetTokens = tokenize(normalizedTarget);
  const isMultiWordTarget = targetTokens.length > 1;

  for (const item of pageElements) {
    const normalizedItemText = normalizeText(item.text);
    const normalizedCombinedText = normalizeText(item.combinedText);
    const normalizedHrefTokens = normalizeText(item.hrefTokens || "");
    const labelTokens = tokenize(normalizedItemText);
    const combinedTokens = tokenize(normalizedCombinedText);

    let score = 0;
    let tokenCoverage = 0;
    let exactPhraseMatch = false;
    let phraseMatchScore = 0;

    const exactLabelPhraseMatch = normalizedItemText === normalizedTarget;
    const exactCombinedPhraseMatch = normalizedCombinedText === normalizedTarget;
    const fullLabelPhraseMatch =
      Boolean(normalizedTarget) && normalizedItemText.includes(normalizedTarget);
    const fullCombinedPhraseMatch =
      Boolean(normalizedTarget) && normalizedCombinedText.includes(normalizedTarget);
    const fullHrefPhraseMatch =
      Boolean(normalizedTarget) && normalizedHrefTokens.includes(normalizedTarget);

    if (exactLabelPhraseMatch) {
      phraseMatchScore += 1.8;
      exactPhraseMatch = true;
    }

    if (exactCombinedPhraseMatch) {
      phraseMatchScore += 1.6;
      exactPhraseMatch = true;
    }

    if (fullLabelPhraseMatch) {
      phraseMatchScore += isMultiWordTarget ? 1.45 : 1.0;
      exactPhraseMatch = true;
    }

    if (fullCombinedPhraseMatch) {
      phraseMatchScore += isMultiWordTarget ? 1.2 : 0.85;
      exactPhraseMatch = true;
    }

    if (fullHrefPhraseMatch) {
      phraseMatchScore += isMultiWordTarget ? 1.1 : 1.05;
      exactPhraseMatch = true;
    }

    score += phraseMatchScore;

    const directCoverage = computeTokenCoverage(targetTokens, labelTokens);
    const combinedCoverage = computeTokenCoverage(targetTokens, combinedTokens);
    tokenCoverage = Math.max(directCoverage, combinedCoverage);
    score += tokenCoverage * (isMultiWordTarget ? 0.95 : 0.8);

    const directMatchedTokenCount = countMatchedTokens(targetTokens, labelTokens);
    const combinedMatchedTokenCount = countMatchedTokens(targetTokens, combinedTokens);
    const matchedTokenCount = Math.max(directMatchedTokenCount, combinedMatchedTokenCount);
    const allTokensMatch =
      targetTokens.length > 0 && matchedTokenCount === targetTokens.length;
    const partialTokenMatch = matchedTokenCount > 0 && !allTokensMatch;

    score += similarity(normalizedTarget, normalizedItemText) * 0.5;
    score += similarity(normalizedTarget, normalizedCombinedText) * 0.35;
    score += similarity(normalizedTarget, normalizedHrefTokens) * 0.45;

    if (allTokensMatch) {
      score += isMultiWordTarget ? 0.9 : 0.25;
    }

    if (isMultiWordTarget && partialTokenMatch) {
      score -= 0.35;
    }

    if (isMultiWordTarget && matchedTokenCount === 1) {
      score -= 0.2;
    }

    if (isMultiWordTarget && normalizedItemText.startsWith(normalizedTarget)) {
      score += 0.3;
    }

    if (targetTokens.length === 1 && normalizedTarget.length >= 3) {
      const matchingLabelTokens = labelTokens.filter((token) =>
        tokenMatch(normalizedTarget, token),
      );
      if (matchingLabelTokens.length > 0) {
        score += 0.45;
      }
    }

    if (exactPhraseMatch && normalizedItemText.length > normalizedTarget.length) {
      score += Math.min(0.25, (normalizedItemText.length - normalizedTarget.length) * 0.01);
    }

    if (normalizedPath.length > 0) {
      const contextText = normalizeText(item.context);
      const pathMatches = normalizedPath.filter((segment) =>
        contextText.includes(segment) || similarity(segment, contextText) > 0.6,
      );

      if (pathMatches.length > 0) {
        score += Math.min(0.2, pathMatches.length * 0.1);
      }
    }

    rankedMatches.push({
      item,
      score,
      tokenCoverage,
      exactPhraseMatch,
      phraseMatchScore,
      matchedTokenCount,
      allTokensMatch,
      targetTokenCount: targetTokens.length,
      labelTokenCount: labelTokens.length,
    });
  }

  rankedMatches.sort((left, right) => right.score - left.score);

  if (isMultiWordTarget && rankedMatches.length > 0) {
    console.log(
      "[VoiceBridge][match] multi-word element ranking",
      rankedMatches.slice(0, 3).map((match) => ({
        text: match.item.text,
        score: Number(match.score.toFixed(3)),
        tokenCoverage: Number(match.tokenCoverage.toFixed(3)),
        phraseMatchScore: Number(match.phraseMatchScore.toFixed(3)),
        matchedTokenCount: match.matchedTokenCount,
        allTokensMatch: match.allTokensMatch,
      })),
    );
  }

  if (!rankedMatches.length) {
    return null;
  }

  const [bestMatch, secondMatch] = rankedMatches;
  return {
    ...bestMatch,
    gap: secondMatch ? bestMatch.score - secondMatch.score : 1,
  };
}

function findBestInputMatch(target) {
  if (!pageInputs.length) {
    return null;
  }

  const rankedMatches = [];

  for (const item of pageInputs) {
    const label = normalizeText(item.label);
    const metrics = buildMatchMetrics(target, label, label);
    rankedMatches.push({
      item,
      score: metrics.score,
      tokenCoverage: metrics.tokenCoverage,
      exactPhraseMatch: metrics.exactPhraseMatch,
      targetTokenCount: metrics.targetTokenCount,
      labelTokenCount: metrics.labelTokenCount,
    });
  }

  rankedMatches.sort((left, right) => right.score - left.score);

  if (!rankedMatches.length) {
    return null;
  }

  const [bestMatch, secondMatch] = rankedMatches;
  return {
    ...bestMatch,
    gap: secondMatch ? bestMatch.score - secondMatch.score : 1,
  };
}

function getElementMetadata(element) {
  const textParts = [
    element.innerText,
    element.value,
    element.getAttribute("aria-label"),
    element.getAttribute("title"),
    element.getAttribute("alt"),
    element.getAttribute("data-testid"),
    element.getAttribute("data-title"),
    element.getAttribute("data-name"),
  ]
    .filter(Boolean)
    .map(normalizeText)
    .filter(Boolean);

  const contextParts = [];
  let current = element.parentElement;
  let depth = 0;

  while (current && depth < 3) {
    const contextText = [
      current.getAttribute("aria-label"),
      current.getAttribute("role"),
      current.innerText,
    ]
      .filter(Boolean)
      .join(" ");

    const normalized = normalizeText(contextText);
    if (normalized) {
      contextParts.push(normalized.split(" ").slice(0, 10).join(" "));
    }

    current = current.parentElement;
    depth += 1;
  }

  return {
    text: [...new Set(textParts)].join(" ").trim(),
    context: [...new Set(contextParts)].join(" ").trim(),
  };
}

function extractHrefTokens(href) {
  if (!href) {
    return "";
  }

  try {
    const url = new URL(href, window.location.href);
    return normalizeText(`${url.pathname} ${url.search} ${url.hash}`);
  } catch (error) {
    return normalizeText(href);
  }
}

function getInputLabel(input) {
  const id = input.id;
  const labelElement = id ? document.querySelector(`label[for="${id}"]`) : null;

  return normalizeText(
    input.getAttribute("aria-label") ||
      labelElement?.innerText ||
      input.placeholder ||
      input.name ||
      input.id ||
      "",
  );
}

function setFieldValue(input, value) {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  const textAreaSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  const setter =
    input.tagName === "TEXTAREA"
      ? textAreaSetter
      : nativeSetter || textAreaSetter;

  input.focus();

  if (setter) {
    setter.call(input, value);
  } else {
    input.value = value;
  }

  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function inferDirectUrl(target) {
  if (target.includes(".")) {
    const cleaned = target.replace(/\s+/g, "");
    if (/^[a-z0-9-]+\.[a-z]{2,}$/i.test(cleaned)) {
      return `https://${cleaned}`;
    }
  }

  const shortcuts = {
    google: "https://www.google.com",
    youtube: "https://www.youtube.com",
    gmail: "https://mail.google.com",
    github: "https://github.com",
    linkedin: "https://www.linkedin.com",
  };

  return shortcuts[target] || "";
}

function buildMatchMetrics(target, primaryLabel, secondaryLabel) {
  const normalizedTarget = normalizeTarget(target);
  const normalizedPrimary = normalizeText(primaryLabel);
  const normalizedSecondary = normalizeText(secondaryLabel);
  const targetTokens = tokenize(normalizedTarget);
  const labelTokens = tokenize(normalizedPrimary);
  const secondaryTokens = tokenize(normalizedSecondary);
  const primaryCoverage = computeTokenCoverage(targetTokens, labelTokens);
  const secondaryCoverage = computeTokenCoverage(targetTokens, secondaryTokens);
  const tokenCoverage = Math.max(primaryCoverage, secondaryCoverage);
  const baseSimilarity = Math.max(
    similarity(normalizedTarget, normalizedPrimary),
    similarity(normalizedTarget, normalizedSecondary),
  );
  const exactPhraseMatch =
    normalizedPrimary.includes(normalizedTarget) ||
    normalizedSecondary.includes(normalizedTarget);

  let score = baseSimilarity * 0.45 + tokenCoverage * 0.45;

  if (exactPhraseMatch) {
    score += 0.15;
  }

  if (tokenCoverage === 1 && labelTokens.length >= targetTokens.length) {
    score += Math.min(0.12, (targetTokens.length / Math.max(labelTokens.length, 1)) * 0.12);
  }

  if (targetTokens.length > 1 && tokenCoverage < 1) {
    score -= 0.18;
  }

  return {
    score,
    tokenCoverage,
    exactPhraseMatch,
    targetTokenCount: targetTokens.length,
    labelTokenCount: labelTokens.length,
  };
}

function computeTokenCoverage(targetTokens, labelTokens) {
  if (!targetTokens.length || !labelTokens.length) {
    return 0;
  }

  const matchedCount = countMatchedTokens(targetTokens, labelTokens);

  return matchedCount / targetTokens.length;
}

function countMatchedTokens(targetTokens, labelTokens) {
  if (!targetTokens.length || !labelTokens.length) {
    return 0;
  }

  return targetTokens.filter((token) =>
    labelTokens.some((labelToken) => tokenMatch(token, labelToken)),
  ).length;
}

function tokenMatch(left, right) {
  if (!left || !right) {
    return false;
  }

  if (left === right) {
    return true;
  }

  if (left.length >= 4 && right.includes(left)) {
    return true;
  }

  if (right.length >= 4 && left.includes(right)) {
    return true;
  }

  return similarity(left, right) >= 0.8;
}

function tokenize(value) {
  const normalizedValue = normalizeTarget(value);
  return normalizedValue ? normalizedValue.match(/[^\s]+/g) || [] : [];
}

function isConfidentMatch(match, minimumScore) {
  if (!match) {
    return false;
  }

  if (match.exactPhraseMatch && match.score >= 0.9) {
    return true;
  }

  if (match.score < minimumScore) {
    return false;
  }

  if (match.tokenCoverage < MIN_TOKEN_COVERAGE && !match.exactPhraseMatch) {
    return false;
  }

  if (
    match.targetTokenCount > 1 &&
    match.tokenCoverage < 1 &&
    !match.exactPhraseMatch
  ) {
    return false;
  }

  if (match.gap < MIN_CONFIDENCE_GAP && match.score < 0.9) {
    return false;
  }

  return true;
}

function extractPath(command) {
  return command
    .split(/(?:inside|under|from|in)\s+/)
    .slice(1)
    .map(normalizeTarget)
    .filter(Boolean);
}

function stripLeadingCommand(command, variants) {
  let stripped = command;

  for (const variant of variants.sort((a, b) => b.length - a.length)) {
    if (stripped.startsWith(variant)) {
      stripped = stripped.slice(variant.length).trim();
      break;
    }
  }

  if (stripped.startsWith("up ")) {
    stripped = stripped.slice(3).trim();
  }

  return normalizeTarget(stripped);
}

function startsWithAny(command, variants) {
  return variants.some((variant) => command.startsWith(variant));
}

function normalizeTarget(value) {
  return normalizeText(value)
    .split(" ")
    .filter((word) => word && !STOP_WORDS.has(word))
    .join(" ")
    .trim();
}

function normalizeText(value) {
  return (value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s.:/@-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function similarity(left, right) {
  if (!left || !right) {
    return 0;
  }

  if (left === right) {
    return 1;
  }

  if (left.includes(right) || right.includes(left)) {
    return Math.min(left.length, right.length) / Math.max(left.length, right.length);
  }

  const distance = levenshtein(left, right);
  return 1 - distance / Math.max(left.length, right.length, 1);
}

function levenshtein(left, right) {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const matrix = Array.from({ length: rows }, () => Array(cols).fill(0));

  for (let i = 0; i < rows; i += 1) {
    matrix[i][0] = i;
  }

  for (let j = 0; j < cols; j += 1) {
    matrix[0][j] = j;
  }

  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost,
      );
    }
  }

  return matrix[rows - 1][cols - 1];
}

function buildElementKey(element) {
  return [
    element.tagName,
    element.id,
    typeof element.className === "string" ? element.className : "",
    element.getAttribute("role"),
    element.getAttribute("aria-label"),
    element.innerText,
  ]
    .filter(Boolean)
    .join("|");
}

function isVisible(element) {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);

  return (
    rect.width > 0 &&
    rect.height > 0 &&
    style.visibility !== "hidden" &&
    style.display !== "none"
  );
}

function looksInteractive(element) {
  const style = window.getComputedStyle(element);
  const hasClickHandler =
    typeof element.onclick === "function" ||
    element.hasAttribute("onclick") ||
    element.getAttribute("role") === "button" ||
    element.getAttribute("role") === "link" ||
    element.getAttribute("role") === "menuitem" ||
    element.getAttribute("role") === "tab";
  const clickableTag = ["A", "BUTTON", "SUMMARY"].includes(element.tagName);
  const pointerCursor = style.cursor === "pointer";
  const hasHref = Boolean(element.href);
  const hasTabIndex = element.tabIndex >= 0;
  const clickableChild = Boolean(element.querySelector("a[href], button"));

  return (
    hasClickHandler ||
    clickableTag ||
    pointerCursor ||
    hasHref ||
    hasTabIndex ||
    clickableChild
  );
}

function speakFeedback(message) {
  if (!message || !window.speechSynthesis) {
    return;
  }

  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(message);
  utterance.rate = 1;
  utterance.pitch = 1;
  window.speechSynthesis.speak(utterance);
}
