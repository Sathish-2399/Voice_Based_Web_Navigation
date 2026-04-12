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
const COMMAND_FILLER_PHRASES = [
  "to navigate to",
  "to go to",
  "to open",
  "navigate to",
  "take me to",
  "go to",
  "open up",
];
const COMMAND_FILLER_WORDS = new Set([
  "kindly",
  "please",
  "page",
  "section",
  "to",
]);
const CONTEXT_CONNECTORS = new Set([
  "and",
  "engineering",
  "department",
  "of",
  "for",
  "in",
  "under",
]);
const TARGET_HINT_WORDS = new Set([
  "placement",
  "placements",
  "research",
  "admission",
  "faculty",
  "syllabus",
  "curriculum",
  "lab",
  "labs",
  "course",
  "courses",
  "contact",
  "staff",
  "profile",
  "about",
]);
const TARGET_HINT_PHRASES = [
  "clubs and chapters",
  "student activities",
  "department activities",
];
const CONTEXT_ALIASES = {
  csc: ["csc", "computer science", "computer science engineering", "computer science and engineering"],
  cse: ["computer science", "computer science engineering", "computer science and engineering"],
  ece: ["electronics communication", "electronics and communication", "electronics and communication engineering"],
  eee: ["electrical electronics", "electrical and electronics", "electrical and electronics engineering"],
  it: ["information technology"],
  mech: ["mechanical", "mechanical engineering"],
  civil: ["civil", "civil engineering"],
};
const PREDEFINED_CONTEXTUAL_TARGETS = new Set([
  "placement",
  "faculty",
  "research",
  "lab",
  "labs",
  "curriculum",
  "syllabus",
  "student activities",
  "department activities",
]);
const DEPARTMENT_ALIASES = {
  csc: ["csc", "computer science", "computer science engineering", "computer science and engineering"],
  cse: ["cse", "computer science", "computer science engineering", "computer science and engineering"],
  ece: ["ece", "electronics communication", "electronics and communication", "electronics and communication engineering"],
  eee: ["eee", "electrical electronics", "electrical and electronics", "electrical and electronics engineering"],
  it: ["it", "information technology"],
  mech: ["mech", "mechanical", "mechanical engineering"],
  civil: ["civil", "civil engineering"],
};
const DEPARTMENT_ROUTE_HINTS = {
  csc: ["csc", "cse", "computer-science", "computer_science"],
  cse: ["cse", "computer-science", "computer_science"],
  ece: ["ece", "electronics-communication", "electronics_communication"],
  eee: ["eee", "electrical", "electrical-electronics"],
  it: ["it", "information-technology", "information_technology"],
  mech: ["mech", "mechanical"],
  civil: ["civil"],
};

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

  console.log("[VoiceBridge][nlp] parsed command", {
    original: command,
    cleanedCommand: intent.cleanedCommand,
    tokens: intent.tokens,
    intent: intent.intentName,
    target: intent.target || "",
    mainTarget: intent.mainTarget || "",
    contextWords: intent.contextWords || [],
    field: intent.field || "",
    value: intent.value || "",
  });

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
    const parsedIntent = parseIntent(command);
    const payload = {
      message: command,
      cleanedCommand: parsedIntent.cleanedCommand || normalizeTarget(command),
      parsedIntent: {
        type: parsedIntent.type,
        target: parsedIntent.target,
        mainTarget: parsedIntent.mainTarget,
        contextWords: parsedIntent.contextWords || [],
      },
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
        cleanedCommand: payload.cleanedCommand,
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
  const pageContext = buildPageContext();

  for (const item of pageContext.elements) {
    const key = `${item.text}|${item.href}|${item.role}`;
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    payload.push({
      text: item.text,
      type: item.type,
      sectionType: item.sectionType,
      context: item.context,
      combinedText: item.combinedText,
      structuralContext: item.structuralContext || "",
      href: item.href,
      hrefTokens: item.hrefTokens || "",
      role: item.role,
    });

    if (payload.length >= 150) {
      break;
    }
  }

  console.log("[VoiceBridge][context] backend payload elements:", payload.length);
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

function buildPageContext() {
  return {
    elements: pageElements.slice(0, 150).map((item) => ({
      text: item.text,
      type: item.type,
      sectionType: item.sectionType,
      context: item.context,
      combinedText: item.combinedText,
      structuralContext: item.structuralContext || "",
      href: item.href,
      hrefTokens: item.hrefTokens || "",
      role: item.role,
    })),
    inputs: pageInputs.slice(0, 50).map((item) => ({
      label: item.label,
      type: item.type,
      id: item.id,
      name: item.name,
    })),
  };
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
      type: classifyElementType(el),
      sectionType: detectSectionType(el),
      context: metadata.context,
      structuralContext: metadata.structuralContext,
      combinedText: `${metadata.text} ${metadata.context} ${metadata.structuralContext}`.trim(),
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
  const pageContext = buildPageContext();
  const elementLabels = pageContext.elements.map((item) => `${item.text} (${item.type})`);
  const inputLabels = pageInputs.map((item) => item.label);
  const currentSignature = JSON.stringify({
    elementCount: pageContext.elements.length,
    inputCount: pageContext.inputs.length,
    elementLabels,
    inputLabels,
  });

  if (currentSignature === lastDetectionSignature) {
    return;
  }

  lastDetectionSignature = currentSignature;

  console.log("[VoiceBridge][context] detected elements:", pageContext.elements.length, elementLabels);
  console.log("[VoiceBridge][context] detected inputs:", pageContext.inputs.length, inputLabels);
  console.log("[VoiceBridge][context] structured page context:", {
    elements: pageContext.elements.slice(0, 20),
    inputs: pageContext.inputs,
  });
}

function parseIntent(command) {
  const nlp = buildNlpContext(command);

  return {
    type: nlp.intent.type,
    intentName: nlp.intent.name,
    target: nlp.entities.target,
    field: nlp.entities.field,
    value: nlp.entities.value,
    path: extractPath(nlp.cleanedCommand),
    tokens: nlp.tokens,
    cleanedCommand: nlp.cleanedCommand,
    mainTarget: nlp.entities.mainTarget,
    contextWords: nlp.entities.contextWords,
    original: command,
  };
}

function buildNlpContext(command) {
  const normalizedCommand = normalizeText(command);
  const cleanedCommand = cleanCommandText(command);
  const tokens = tokenizeMeaningfulWords(cleanedCommand);
  const intent = detectIntent(normalizedCommand);
  const entities = extractEntities(intent, normalizedCommand, cleanedCommand);

  return {
    normalizedCommand,
    cleanedCommand,
    tokens,
    intent,
    entities,
  };
}

function cleanCommandText(command) {
  let cleaned = normalizeText(command);

  for (const phrase of COMMAND_FILLER_PHRASES.sort((left, right) => right.length - left.length)) {
    if (cleaned.startsWith(`${phrase} `)) {
      cleaned = cleaned.slice(phrase.length).trim();
      break;
    }
  }

  for (const variant of [...COMMAND_SYNONYMS.navigate, ...COMMAND_SYNONYMS.click].sort((left, right) => right.length - left.length)) {
    if (cleaned.startsWith(`${variant} `)) {
      cleaned = cleaned.slice(variant.length).trim();
      break;
    }
  }

  const words = cleaned
    .split(" ")
    .filter(Boolean)
    .filter((word) => !COMMAND_FILLER_WORDS.has(word));

  return normalizeSemanticTarget(words.join(" "));
}

function tokenizeMeaningfulWords(value) {
  return tokenize(value);
}

function detectIntent(command) {
  if (startsWithAny(command, COMMAND_SYNONYMS.fill)) {
    return { type: "FILL_FIELD", name: "FILL" };
  }

  if (startsWithAny(command, COMMAND_SYNONYMS.submit)) {
    return { type: "SUBMIT", name: "SEARCH" };
  }

  if (startsWithAny(command, COMMAND_SYNONYMS.click)) {
    return { type: "CLICK_ELEMENT", name: "CLICK" };
  }

  if (startsWithAny(command, COMMAND_SYNONYMS.navigate)) {
    return { type: "NAVIGATE", name: "NAVIGATE" };
  }

  return { type: "CLICK_ELEMENT", name: "CLICK" };
}

function extractEntities(intent, normalizedCommand, cleanedCommand) {
  if (intent.type === "FILL_FIELD") {
    const fieldValueMatch =
      normalizedCommand.match(/(?:fill|enter|type|set|write|put)\s+(.+?)\s+(?:with|as|to)\s+(.+)/) ||
      normalizedCommand.match(/(?:fill|enter|type|set|write|put)\s+(.+?)\s+(.+)/);

    if (fieldValueMatch) {
      return {
        field: normalizeTarget(fieldValueMatch[1].trim()),
        value: fieldValueMatch[2].trim(),
        target: "",
        mainTarget: "",
        contextWords: [],
      };
    }
  }

  const commandVariants =
    intent.type === "NAVIGATE"
      ? COMMAND_SYNONYMS.navigate
      : intent.type === "CLICK_ELEMENT"
        ? COMMAND_SYNONYMS.click
        : intent.type === "SUBMIT"
          ? COMMAND_SYNONYMS.submit
          : [];

  const target = commandVariants.length
    ? stripLeadingCommand(normalizedCommand, commandVariants)
    : cleanedCommand;

  const normalizedTarget = normalizeTarget(target || cleanedCommand);
  const departmentAlias = resolveDepartmentAlias(normalizedTarget);

  if (departmentAlias) {
    const departmentContextWords = expandContextAliases([departmentAlias]);

    console.log("[VoiceBridge][nlp] department navigation detected", {
      normalizedCommand,
      cleanedCommand,
      target: normalizedTarget,
      departmentAlias,
      contextWords: departmentContextWords,
    });

    return {
      target: normalizedTarget,
      mainTarget: normalizedTarget,
      contextWords: departmentContextWords,
      field: "",
      value: "",
    };
  }

  const targetDetails = splitTargetAndContext(normalizedTarget);

  console.log("[VoiceBridge][nlp] extracted entities", {
    normalizedCommand,
    cleanedCommand,
    target: targetDetails.target,
    mainTarget: targetDetails.mainTarget,
    contextWords: targetDetails.contextWords,
  });

  return {
    target: targetDetails.target,
    mainTarget: targetDetails.mainTarget,
    contextWords: targetDetails.contextWords,
    field: "",
    value: "",
  };
}

function splitTargetAndContext(target) {
  const normalizedTarget = normalizeSemanticTarget(target);
  const tokens = tokenize(normalizedTarget);

  if (!tokens.length) {
    return {
      target: "",
      mainTarget: "",
      contextWords: [],
    };
  }

  const matchedTargetPhrase = TARGET_HINT_PHRASES.find((phrase) =>
    normalizedTarget === phrase || normalizedTarget.endsWith(` ${phrase}`),
  );

  if (matchedTargetPhrase) {
    const contextPrefix = normalizeSemanticTarget(
      normalizedTarget.slice(0, normalizedTarget.lastIndexOf(matchedTargetPhrase)).trim(),
    );
    const contextWords = contextPrefix
      ? expandContextAliases(
          tokenize(contextPrefix).filter((token) => !CONTEXT_CONNECTORS.has(token)),
        )
      : [];

    return {
      target: normalizedTarget,
      mainTarget: matchedTargetPhrase,
      contextWords,
    };
  }

  const mainTargetTokens = tokens.filter((token) => TARGET_HINT_WORDS.has(token));
  const contextWords = tokens.filter(
    (token) => !TARGET_HINT_WORDS.has(token) && !CONTEXT_CONNECTORS.has(token),
  );
  const mainTarget = normalizeSemanticTarget(
    mainTargetTokens.length ? mainTargetTokens.join(" ") : tokens[tokens.length - 1],
  );
  const expandedContextWords = expandContextAliases(contextWords);

  return {
    target: normalizedTarget,
    mainTarget,
    contextWords: expandedContextWords,
  };
}

function expandContextAliases(contextWords) {
  const expanded = new Set();

  for (const word of contextWords) {
    expanded.add(word);

    const aliases = CONTEXT_ALIASES[word];
    if (aliases) {
      for (const alias of aliases) {
        expanded.add(normalizeTarget(alias));
      }
    }
  }

  return Array.from(expanded).filter(Boolean);
}

function normalizeSemanticTarget(value) {
  const normalized = normalizeTarget(value);
  const words = normalized.split(" ").filter(Boolean);

  return words
    .map((word) => singularizeKnownTarget(word))
    .join(" ")
    .trim();
}

function singularizeKnownTarget(word) {
  const singularMap = {
    placements: "placement",
    chapters: "chapters",
    labs: "labs",
    courses: "courses",
  };

  return singularMap[word] || word;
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
  let departmentMatch = findPredefinedDepartmentMatch(intent);

  if (!departmentMatch && isDepartmentNavigationIntent(intent)) {
    console.log("[VoiceBridge][predefined] expanding menus for department navigation", {
      target,
      contextWords: intent.contextWords || [],
    });
    const expanded = await expandDropdownMenus(target, intent.path);
    if (expanded) {
      refreshPageContext();
      departmentMatch = findPredefinedDepartmentMatch(intent);
    }
  }

  if (departmentMatch) {
    console.log("[VoiceBridge][predefined] using department match", {
      target,
      matchText: departmentMatch.item.text,
      sectionType: departmentMatch.item.sectionType,
      score: departmentMatch.score,
    });
    performElementAction(
      departmentMatch.item.element,
      intent.announce || `Opening ${departmentMatch.item.text}.`,
    );
    return true;
  }

  const predefinedMatch = findPredefinedContextualMatch(intent);

  if (predefinedMatch) {
    console.log("[VoiceBridge][predefined] using contextual match", {
      target,
      mainTarget: intent.mainTarget || "",
      contextWords: intent.contextWords || [],
      matchText: predefinedMatch.item.text,
      sectionType: predefinedMatch.item.sectionType,
      score: predefinedMatch.score,
    });
    performElementAction(
      predefinedMatch.item.element,
      intent.announce || `Opening ${predefinedMatch.item.text}.`,
    );
    return true;
  }

  let bestMatch = findBestElementMatch(target, intent.path, intent.contextWords || []);
  const needsExpandedSearch = shouldExpandBeforeClick(bestMatch, target, intent.contextWords || []);

  if (needsExpandedSearch || !bestMatch || !isConfidentMatch(bestMatch, MIN_ELEMENT_SCORE)) {
    const expanded = await expandDropdownMenus(target, intent.path);
    if (expanded) {
      refreshPageContext();
      bestMatch = findBestElementMatch(target, intent.path, intent.contextWords || []);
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

function findPredefinedContextualMatch(intent) {
  const mainTarget = normalizeTarget(intent.mainTarget || intent.target || "");
  const contextWords = normalizeContextWords(intent.contextWords || []);

  if (!mainTarget || !contextWords.length || !PREDEFINED_CONTEXTUAL_TARGETS.has(mainTarget)) {
    return null;
  }

  const activePageContext = getActivePageContextHints();
  const combinedContextWords = normalizeContextWords([...contextWords, ...activePageContext]);
  const pageIsContextScoped = contextWords.some((word) => activePageContext.includes(word));

  const candidates = pageElements
    .map((item) => {
      const itemText = normalizeText(item.text);
      const itemContext = normalizeText(
        `${item.context || ""} ${item.structuralContext || ""} ${item.combinedText || ""}`,
      );
      const textMatchesMainTarget =
        itemText === mainTarget ||
        itemText.includes(mainTarget) ||
        computeTokenCoverage(tokenize(mainTarget), tokenize(itemText)) === 1;

      if (!textMatchesMainTarget) {
        return null;
      }

      const contextMetrics = buildContextMatchMetrics(
        combinedContextWords,
        itemContext,
        itemText,
        item.type,
        item.sectionType,
      );

        let score = contextMetrics.score;
        const isExactMainTarget = itemText === mainTarget;
        const isSidebarTarget = item.sectionType === "sidebar" && isExactMainTarget;
        const isNavbarTarget = item.sectionType === "navbar" && isExactMainTarget;

        if (isExactMainTarget) {
          score += 1.2;
        } else if (itemText.includes(mainTarget)) {
          score += 0.8;
        }

        if (item.sectionType === "sidebar") {
          score += 1.5;
        } else if (item.sectionType === "content") {
          score += 1.0;
        } else if (item.sectionType === "navbar") {
          score -= 1.2;
        }

        if (pageIsContextScoped && isSidebarTarget) {
          score += 2.6;
        }

        if (pageIsContextScoped && isNavbarTarget) {
          score -= 2.2;
        }

        return {
          item,
          score,
          isExactMainTarget,
          isSidebarTarget,
          isNavbarTarget,
          contextCoverage: contextMetrics.coverage,
          matchedContextCount: contextMetrics.matchedCount,
        };
      })
      .filter(Boolean)
      .filter((candidate) => candidate.contextCoverage > 0);

    candidates.sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }

      if (right.isSidebarTarget !== left.isSidebarTarget) {
        return Number(right.isSidebarTarget) - Number(left.isSidebarTarget);
      }

      if (right.isExactMainTarget !== left.isExactMainTarget) {
        return Number(right.isExactMainTarget) - Number(left.isExactMainTarget);
      }

      return Number(right.contextCoverage) - Number(left.contextCoverage);
    });

    if (candidates.length > 0) {
      console.log(
        "[VoiceBridge][predefined] contextual candidates",
        candidates.slice(0, 5).map((candidate) => ({
          text: candidate.item.text,
          sectionType: candidate.item.sectionType,
          score: Number(candidate.score.toFixed(3)),
          isExactMainTarget: candidate.isExactMainTarget,
          isSidebarTarget: candidate.isSidebarTarget,
          isNavbarTarget: candidate.isNavbarTarget,
          contextCoverage: Number(candidate.contextCoverage.toFixed(3)),
          matchedContextCount: candidate.matchedContextCount,
        })),
      );
    }

  return candidates[0] || null;
}

function findPredefinedDepartmentMatch(intent) {
  const target = normalizeTarget(intent.target || "");
  const departmentAlias = resolveDepartmentAlias(target);

  if (!departmentAlias) {
    return null;
  }

  const departmentVariants = DEPARTMENT_ALIASES[departmentAlias] || [departmentAlias];
  const normalizedVariants = normalizeContextWords(departmentVariants);
  const routeHints = DEPARTMENT_ROUTE_HINTS[departmentAlias] || [departmentAlias];
  const isPureDepartmentNavigation =
    normalizedVariants.some((variant) => target === variant) ||
    normalizeTarget(intent.mainTarget || "") === target;
  const shortestVariantLength = Math.min(
    ...normalizedVariants.map((variant) => variant.length).filter(Boolean),
  );

  const candidates = pageElements
    .map((item) => {
      const itemText = normalizeText(item.text);
      const itemContext = normalizeText(
        `${item.context || ""} ${item.structuralContext || ""} ${item.combinedText || ""}`,
      );
      const hrefText = normalizeText(item.href || "");

      const exactVariantMatch = normalizedVariants.some((variant) => itemText === variant);
      const phraseVariantMatch = normalizedVariants.some((variant) => itemText.includes(variant));
      const contextVariantMatch = normalizedVariants.some(
        (variant) =>
          itemContext.includes(variant) ||
          normalizeText(item.hrefTokens || "").includes(variant) ||
          hrefText.includes(variant),
      );
      const routeHintMatch = routeHints.some(
        (hint) => normalizeText(item.hrefTokens || "").includes(hint) || hrefText.includes(hint),
      );
      const textLengthDelta = Math.max(0, itemText.length - shortestVariantLength);
      const isCompactLabel = textLengthDelta <= 24;
      const isNavigationElement =
        item.type === "menu" ||
        item.type === "link" ||
        item.sectionType === "navbar" ||
        Boolean(item.href);
      const isDepartmentMenuElement =
        (item.type === "menu" || item.sectionType === "navbar") &&
        !itemText.includes("apply now") &&
        !itemText.includes("years of study") &&
        !itemText.includes("establishment year");
      const hasLetters = /[a-z]/i.test(itemText);
      const hasDepartmentLikeText = normalizedVariants.some(
        (variant) =>
          itemText.includes(variant) ||
          itemContext.includes(variant) ||
          tokenize(variant).every((token) => itemContext.includes(token) || itemText.includes(token)),
      );

      if (!exactVariantMatch && !phraseVariantMatch && !contextVariantMatch && !routeHintMatch) {
        return null;
      }

      if (!hasLetters) {
        return null;
      }

      if (!isNavigationElement) {
        return null;
      }

      if (!hasDepartmentLikeText && !routeHintMatch) {
        return null;
      }

      if (isPureDepartmentNavigation && !isDepartmentMenuElement) {
        return null;
      }

      let score = 0;

      if (exactVariantMatch) {
        score += 2.2;
      }

      if (phraseVariantMatch) {
        score += 1.4;
      }

      if (contextVariantMatch) {
        score += 1.0;
      }

      if (routeHintMatch) {
        score += 2.0;
      }

      if (isNavigationElement) {
        score += 1.8;
      }

      if (isDepartmentMenuElement) {
        score += 2.5;
      }

      if (item.sectionType === "navbar" || item.type === "menu") {
        score += 1.2;
      }

      if (isCompactLabel) {
        score += 1.0;
      }

      if (!isCompactLabel) {
        score -= Math.min(2.2, textLengthDelta * 0.03);
      }

      if (item.sectionType === "content" && !item.href) {
        score -= 1.6;
      }

      if (item.sectionType === "content" && textLengthDelta > 50) {
        score -= 1.4;
      }

      return {
        item,
        score,
        exactVariantMatch,
        isNavigationElement,
        isDepartmentMenuElement,
        isCompactLabel,
        textLengthDelta,
        routeHintMatch,
        hasDepartmentLikeText,
      };
    })
    .filter(Boolean)
    .sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }

      if (right.exactVariantMatch !== left.exactVariantMatch) {
        return Number(right.exactVariantMatch) - Number(left.exactVariantMatch);
      }

      if (right.isNavigationElement !== left.isNavigationElement) {
        return Number(right.isNavigationElement) - Number(left.isNavigationElement);
      }

      if (right.isDepartmentMenuElement !== left.isDepartmentMenuElement) {
        return Number(right.isDepartmentMenuElement) - Number(left.isDepartmentMenuElement);
      }

      return left.textLengthDelta - right.textLengthDelta;
    });

  if (candidates.length > 0) {
    console.log(
      "[VoiceBridge][predefined] department candidates",
        candidates.slice(0, 5).map((candidate) => ({
          text: candidate.item.text,
          sectionType: candidate.item.sectionType,
          score: Number(candidate.score.toFixed(3)),
          exactVariantMatch: candidate.exactVariantMatch,
          isNavigationElement: candidate.isNavigationElement,
          isDepartmentMenuElement: candidate.isDepartmentMenuElement,
          isCompactLabel: candidate.isCompactLabel,
          textLengthDelta: candidate.textLengthDelta,
          routeHintMatch: candidate.routeHintMatch,
          hasDepartmentLikeText: candidate.hasDepartmentLikeText,
        })),
      );
    }

  return candidates[0] || null;
}

function isDepartmentNavigationIntent(intent) {
  return Boolean(resolveDepartmentAlias(normalizeTarget(intent.target || "")));
}

function resolveDepartmentAlias(value) {
  const normalizedValue = normalizeTarget(value);

  if (!normalizedValue) {
    return "";
  }

  for (const [alias, variants] of Object.entries(DEPARTMENT_ALIASES)) {
    if (variants.some((variant) => normalizedValue === normalizeTarget(variant))) {
      return alias;
    }
  }

  return "";
}

function shouldExpandBeforeClick(match, target, contextWords = []) {
  const targetTokens = tokenize(target);

  if (targetTokens.length <= 1 || !match) {
    return contextWords.length > 0 && Boolean(match) && !match.contextCoverage;
  }

  const shouldExpand =
    (!match.allTokensMatch && !match.exactPhraseMatch) ||
    (contextWords.length > 0 && !match.contextCoverage);

  if (shouldExpand) {
    console.log("[VoiceBridge][match] expanding menus before click", {
      target,
      bestMatch: match.item?.text || "",
      tokenCoverage: match.tokenCoverage,
      contextCoverage: match.contextCoverage,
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
      contextWords: intent.contextWords || [],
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

function findBestElementMatch(target, path = [], contextWords = []) {
  if (!pageElements.length) {
    return null;
  }

  const rankedMatches = [];
  const normalizedTarget = normalizeTarget(target);
  const normalizedPath = path.map(normalizeTarget).filter(Boolean);
  const targetTokens = tokenize(normalizedTarget);
  const isMultiWordTarget = targetTokens.length > 1;
  const normalizedContextWords = normalizeContextWords(contextWords);

  for (const item of pageElements) {
    const normalizedItemText = normalizeText(item.text);
    const normalizedCombinedText = normalizeText(item.combinedText);
    const normalizedHrefTokens = normalizeText(item.hrefTokens || "");
    const normalizedStructuralContext = normalizeText(item.structuralContext || "");
    const contextCorpus = normalizeText(
      `${item.context || ""} ${item.structuralContext || ""} ${item.combinedText || ""}`,
    );
    const labelTokens = tokenize(normalizedItemText);
    const combinedTokens = tokenize(normalizedCombinedText);

    let score = 0;
    let tokenCoverage = 0;
    let exactPhraseMatch = false;
    let phraseMatchScore = 0;
    let contextScore = 0;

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

    const contextMetrics = buildContextMatchMetrics(
      normalizedContextWords,
      contextCorpus,
      normalizedItemText,
      item.type,
      item.sectionType,
    );
    contextScore += contextMetrics.score;
    score += contextScore;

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
      contextScore,
      contextCoverage: contextMetrics.coverage,
      matchedContextCount: contextMetrics.matchedCount,
      matchedTokenCount,
      allTokensMatch,
      targetTokenCount: targetTokens.length,
      labelTokenCount: labelTokens.length,
    });
  }

  rankedMatches.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }

    if ((right.contextCoverage || 0) !== (left.contextCoverage || 0)) {
      return (right.contextCoverage || 0) - (left.contextCoverage || 0);
    }

    return (right.matchedTokenCount || 0) - (left.matchedTokenCount || 0);
  });

  if ((isMultiWordTarget || normalizedContextWords.length > 0) && rankedMatches.length > 0) {
    console.log(
      "[VoiceBridge][match] contextual element ranking",
      rankedMatches.slice(0, 3).map((match) => ({
        text: match.item.text,
        sectionType: match.item.sectionType,
        score: Number(match.score.toFixed(3)),
        tokenCoverage: Number(match.tokenCoverage.toFixed(3)),
        phraseMatchScore: Number(match.phraseMatchScore.toFixed(3)),
        contextScore: Number(match.contextScore.toFixed(3)),
        contextCoverage: Number((match.contextCoverage || 0).toFixed(3)),
        matchedTokenCount: match.matchedTokenCount,
        matchedContextCount: match.matchedContextCount,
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
    structuralContext: getStructuralContext(element),
  };
}

function classifyElementType(element) {
  const tagName = element.tagName.toLowerCase();
  const role = element.getAttribute("role") || "";
  const hasMenuParent = Boolean(element.closest("nav, .menu, .navbar, .dropdown, [class*='menu']"));

  if (hasMenuParent || role === "menuitem" || role === "tab") {
    return "menu";
  }

  if (tagName === "button" || role === "button") {
    return "button";
  }

  if (tagName === "a" || role === "link") {
    return "link";
  }

  return "interactive";
}

function detectSectionType(element) {
  if (element.closest("aside, .sidebar, [class*='sidebar'], [class*='side-nav'], [class*='left']")) {
    return "sidebar";
  }

  if (element.closest("nav, .menu, .navbar, .dropdown, [class*='menu'], [class*='nav']")) {
    return "navbar";
  }

  return "content";
}

function getStructuralContext(element) {
  const contextParts = [];
  const headingSelectors = "h1, h2, h3, h4, h5, h6, [role='heading'], .title, .heading, .section-title";
  const nearestSection = element.closest("section, article, aside, nav, .sidebar, .content, .department, .widget");

  if (nearestSection) {
    const headings = Array.from(nearestSection.querySelectorAll(headingSelectors))
      .slice(0, 3)
      .map((heading) => normalizeText(heading.innerText || heading.textContent || ""))
      .filter(Boolean);
    contextParts.push(...headings);
  }

  let current = element.parentElement;
  let depth = 0;

  while (current && depth < 4) {
    const siblingHeading =
      current.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6") ||
      current.previousElementSibling;

    if (siblingHeading) {
      const normalized = normalizeText(
        siblingHeading.innerText || siblingHeading.textContent || "",
      );
      if (normalized) {
        contextParts.push(normalized);
      }
    }

    current = current.parentElement;
    depth += 1;
  }

  return [...new Set(contextParts)].join(" ").trim();
}

function normalizeContextWords(contextWords = []) {
  return Array.from(
    new Set(
      contextWords
        .flatMap((word) => [normalizeTarget(word)])
        .filter(Boolean),
    ),
  );
}

function buildContextMatchMetrics(contextWords, contextCorpus, itemText, itemType, sectionType) {
  if (!contextWords.length) {
    return {
      score: 0,
      coverage: 0,
      matchedCount: 0,
    };
  }

  const matchedCount = contextWords.filter((word) => {
    if (!word) {
      return false;
    }

    return (
      contextCorpus.includes(word) ||
      itemText.includes(word) ||
      tokenize(word).some((token) => contextCorpus.includes(token))
    );
  }).length;
  const coverage = matchedCount / contextWords.length;
  let score = 0;

  if (matchedCount > 0) {
    score += coverage * 2.0;
  }

  if (coverage === 1) {
    score += 0.6;
  }

  if (coverage > 0 && (sectionType === "sidebar" || sectionType === "content")) {
    score += 0.8;
  }

  if (coverage > 0 && sectionType === "navbar") {
    score -= 1.0;
  }

  if (coverage === 0 && itemType === "menu" && sectionType === "navbar") {
    score -= 0.45;
  }

  return {
    score,
    coverage,
    matchedCount,
  };
}

function getActivePageContextHints() {
  const hints = new Set();
  const sources = [
    window.location.pathname,
    document.title,
    document.body?.innerText?.slice(0, 4000) || "",
  ];

  for (const source of sources) {
    const normalizedSource = normalizeText(source);

    Object.entries(CONTEXT_ALIASES).forEach(([alias, variants]) => {
      const matchesAlias =
        normalizedSource.includes(alias) ||
        variants.some((variant) => normalizedSource.includes(normalizeTarget(variant)));

      if (matchesAlias) {
        hints.add(alias);
        variants.forEach((variant) => hints.add(normalizeTarget(variant)));
      }
    });
  }

  const hintList = Array.from(hints);

  if (hintList.length > 0) {
    console.log("[VoiceBridge][predefined] active page context hints", hintList);
  }

  return hintList;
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
