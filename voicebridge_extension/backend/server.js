const express = require("express");
const cors = require("cors");

const app = express();
const PORT = Number(process.env.PORT) || 5000;

app.use((req, res, next) => {
  const startedAt = Date.now();
  console.log(`[VoiceBridge][backend] ${req.method} ${req.originalUrl} from ${req.ip}`);

  res.on("finish", () => {
    console.log(
      `[VoiceBridge][backend] ${req.method} ${req.originalUrl} -> ${res.statusCode} in ${Date.now() - startedAt}ms`,
    );
  });

  next();
});

app.use(
  cors({
    origin: "*",
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type"],
  }),
);

app.use(express.json({ limit: "1mb" }));

app.use((error, req, res, next) => {
  if (error instanceof SyntaxError && "body" in error) {
    console.error("[VoiceBridge][backend] invalid JSON body", error.message);
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  next(error);
});

const NAVIGATION_SHORTCUTS = {
  google: "https://www.google.com",
  youtube: "https://www.youtube.com",
  gmail: "https://mail.google.com",
  github: "https://github.com",
  linkedin: "https://www.linkedin.com",
  leetcode: "https://leetcode.com",
  problems: "https://leetcode.com/problemset/",
  problemset: "https://leetcode.com/problemset/",
};

const FILL_VERBS = ["fill", "enter", "type", "set", "write", "put"];
const CLICK_VERBS = ["click", "press", "select", "choose", "tap", "open"];
const NAVIGATE_VERBS = ["go to", "navigate to", "visit", "take me to", "open"];
const MIN_MATCH_SCORE = 0.5;
const MIN_TOKEN_COVERAGE = 0.34;
const MIN_CONFIDENCE_GAP = 0.04;
const LEADING_COMMAND_FILLERS = new Set(["up", "page", "section", "please", "the"]);
const TRAILING_COMMAND_NOISE = new Set(["page", "section", "please"]);
const TARGET_HINT_PHRASES = ["clubs and chapters", "student activities", "department activities"];

app.get("/", (req, res) => {
  res.send("VoiceBridge Backend is running");
});

app.get("/test", (req, res) => {
  console.log("[VoiceBridge][backend] test route hit");
  res.status(200).send("Backend working");
});

app.post("/process", (req, res) => {
  console.log("[VoiceBridge][backend] request body:", JSON.stringify(req.body, null, 2));

  const userText = normalizeText(req.body.cleanedCommand || req.body.message || "");
  const elements = Array.isArray(req.body.elements) ? req.body.elements : [];
  const inputs = Array.isArray(req.body.inputs) ? req.body.inputs : [];

  console.log("[VoiceBridge][backend] normalized command:", userText);
  console.log(
    `[VoiceBridge][backend] payload sizes: elements=${elements.length}, inputs=${inputs.length}`,
  );

  if (!userText) {
    return res.json({ action: "UNKNOWN" });
  }

  const fillIntent = parseFillIntent(userText);
  if (fillIntent) {
    const fieldMatch = findBestLabelMatch(fillIntent.field, inputs, "label");
    if (!isConfidentMatch(fieldMatch)) {
      return res.json({ action: "UNKNOWN" });
    }

    return res.json({
      action: "FILL_FIELD",
      field: fieldMatch?.id || fieldMatch?.name || fieldMatch?.label || fillIntent.field,
      target: fieldMatch?.label || fillIntent.field,
      value: fillIntent.value,
      feedback: `Filling ${fieldMatch?.label || fillIntent.field}.`,
    });
  }

  const directNavigation = findDirectNavigation(userText);
  if (directNavigation) {
    return res.json({
      action: "NAVIGATE",
      page: directNavigation.url,
      target: directNavigation.target,
      feedback: `Opening ${directNavigation.target}.`,
    });
  }

  const clickTarget = extractCommandTarget(userText, CLICK_VERBS);
  if (clickTarget) {
    const match = findBestLabelMatch(clickTarget, elements, "text");
    console.log("Click target:", clickTarget, "Best match:", summarizeMatch(match));
    if (isConfidentMatch(match)) {
      return res.json({
        action: "CLICK_ELEMENT",
        target: match.text,
        feedback: `Opening ${match.text}.`,
      });
    }
  }

  const navigateTarget = extractCommandTarget(userText, NAVIGATE_VERBS);
  if (navigateTarget) {
    const match = findBestLabelMatch(navigateTarget, elements, "text");
    console.log("Navigate target:", navigateTarget, "Best match:", summarizeMatch(match));
    if (isConfidentMatch(match)) {
      return res.json({
        action: "CLICK_ELEMENT",
        target: match.text,
        feedback: `Opening ${match.text}.`,
      });
    }
  }

  const looseElementMatch = findBestLabelMatch(userText, elements, "text");
  console.log("Loose target:", userText, "Best match:", summarizeMatch(looseElementMatch));
  if (isConfidentMatch(looseElementMatch)) {
    return res.json({
      action: "CLICK_ELEMENT",
      target: looseElementMatch.text,
      feedback: `Opening ${looseElementMatch.text}.`,
    });
  }

  return res.json({ action: "UNKNOWN" });
});

function parseFillIntent(text) {
  const pattern =
    /(?:fill|enter|type|set|write|put)\s+(.+?)\s+(?:with|as|to)\s+(.+)/;
  const match = text.match(pattern);

  if (match) {
    return {
      field: match[1].trim(),
      value: match[2].trim(),
    };
  }

  for (const verb of FILL_VERBS) {
    if (text.startsWith(`${verb} `)) {
      const remainder = text.slice(verb.length).trim();
      const words = remainder.split(" ");

      if (words.length >= 2) {
        return {
          field: words[0],
          value: words.slice(1).join(" "),
        };
      }
    }
  }

  return null;
}

function findDirectNavigation(text) {
  const target = cleanCommandTarget(extractCommandTarget(text, NAVIGATE_VERBS) || text);

  if (NAVIGATION_SHORTCUTS[target]) {
    return { target, url: NAVIGATION_SHORTCUTS[target] };
  }

  if (/^[a-z0-9-]+\.[a-z]{2,}$/i.test(target.replace(/\s+/g, ""))) {
    return {
      target,
      url: `https://${target.replace(/\s+/g, "")}`,
    };
  }

  return null;
}

function extractCommandTarget(text, verbs) {
  const normalizedText = normalizeText(text);
  const orderedVerbs = [...verbs].sort((left, right) => right.length - left.length);

  for (const verb of orderedVerbs) {
    if (normalizedText.startsWith(verb)) {
      const rawTarget = normalizedText.slice(verb.length).trim();
      const cleanedTarget = cleanCommandTarget(rawTarget);

      console.log("[VoiceBridge][backend] extracted command target", {
        original: text,
        verb,
        rawTarget,
        cleanedTarget,
        tokens: tokenize(cleanedTarget),
      });

      return cleanedTarget;
    }
  }

  return "";
}

function cleanCommandTarget(value) {
  const words = normalizeText(value)
    .split(" ")
    .filter(Boolean);

  while (words.length > 0 && LEADING_COMMAND_FILLERS.has(words[0])) {
    words.shift();
  }

  while (words.length > 0 && TRAILING_COMMAND_NOISE.has(words[words.length - 1])) {
    words.pop();
  }

  return normalizeSemanticTarget(words.join(" "));
}

function findBestLabelMatch(target, items, field) {
  const normalizedTarget = normalizeTarget(target);
  const rankedMatches = [];
  const targetTokens = tokenize(normalizedTarget);
  const isMultiWordTarget = targetTokens.length > 1;

  console.log("[VoiceBridge][backend] matching target", {
    target,
    cleanedTarget: normalizedTarget,
    tokens: targetTokens,
  });

  for (const item of items) {
    const label = normalizeText(item[field] || "");
    if (!label) {
      continue;
    }

    const combinedText = normalizeText(item.combinedText || "");
    const normalizedContext = normalizeText(item.context || "");
    const hrefTokens = normalizeText(item.hrefTokens || item.href || "");

    const metrics = buildMatchMetrics(
      normalizedTarget,
      `${label} ${combinedText}`.trim(),
      `${normalizedContext} ${hrefTokens}`.trim(),
    );
    let score = metrics.score;
    let phraseMatchScore = 0;

    const exactLabelPhraseMatch = label === normalizedTarget;
    const exactCombinedPhraseMatch = combinedText === normalizedTarget;
    const fullLabelPhraseMatch =
      Boolean(normalizedTarget) && label.includes(normalizedTarget);
    const fullCombinedPhraseMatch =
      Boolean(normalizedTarget) && combinedText.includes(normalizedTarget);
    const fullHrefPhraseMatch =
      Boolean(normalizedTarget) && hrefTokens.includes(normalizedTarget);

    if (exactLabelPhraseMatch) {
      phraseMatchScore += 1.8;
    }

    if (exactCombinedPhraseMatch) {
      phraseMatchScore += 1.5;
    }

    if (fullLabelPhraseMatch) {
      phraseMatchScore += isMultiWordTarget ? 1.4 : 0.2;
    }

    if (fullCombinedPhraseMatch) {
      phraseMatchScore += isMultiWordTarget ? 1.1 : 0.15;
    }

    if (fullHrefPhraseMatch) {
      phraseMatchScore += isMultiWordTarget ? 0.9 : 0.35;
    }

    score += phraseMatchScore;

    const labelTokens = tokenize(label);
    const combinedTokens = tokenize(combinedText);
    const matchedTokenCount = Math.max(
      countMatchedTokens(targetTokens, labelTokens),
      countMatchedTokens(targetTokens, combinedTokens),
    );
    const allTokensMatch =
      targetTokens.length > 0 && matchedTokenCount === targetTokens.length;
    const partialTokenMatch = matchedTokenCount > 0 && !allTokensMatch;

    if (normalizedTarget.length >= 3 && label.startsWith(normalizedTarget)) {
      score += 0.15;
    }

    if (normalizedTarget.length >= 3 && hrefTokens.includes(`${normalizedTarget}s`)) {
      score += 0.2;
    }

    if (normalizedContext && normalizedContext.includes(normalizedTarget)) {
      score += 0.08;
    }

    if (allTokensMatch) {
      score += isMultiWordTarget ? 0.9 : 0.25;
    }

    if (isMultiWordTarget && partialTokenMatch) {
      score -= 0.35;
    }

    if (isMultiWordTarget && matchedTokenCount === 1) {
      score -= 0.2;
    }

    rankedMatches.push({
      ...item,
      score,
      phraseMatchScore,
      matchedTokenCount,
      allTokensMatch,
      tokenCoverage: metrics.tokenCoverage,
      exactPhraseMatch: metrics.exactPhraseMatch,
      targetTokenCount: metrics.targetTokenCount,
      labelTokenCount: metrics.labelTokenCount,
      targetLength: metrics.targetLength,
    });
  }

  rankedMatches.sort((left, right) => right.score - left.score);

  if (isMultiWordTarget && rankedMatches.length > 0) {
    console.log(
      "[VoiceBridge][backend] multi-word label ranking",
      rankedMatches.slice(0, 3).map((match) => ({
        text: match.text || match.label,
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

function normalizeTarget(value) {
  return normalizeText(value)
    .split(" ")
    .filter(
      (word) =>
        word &&
        !["please", "the", "a", "an", "me", "my", "to", "for", "page"].includes(word),
      )
      .join(" ")
      .trim();
}

function normalizeSemanticTarget(value) {
  const normalized = normalizeTarget(value);

  for (const phrase of TARGET_HINT_PHRASES) {
    if (normalized === phrase || normalized.endsWith(` ${phrase}`)) {
      return normalized;
    }
  }

  return normalized
    .split(" ")
    .filter(Boolean)
    .map((word) => (word === "placements" ? "placement" : word))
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

function buildMatchMetrics(target, primaryLabel, secondaryLabel) {
  const targetTokens = tokenize(target);
  const primaryTokens = tokenize(primaryLabel);
  const secondaryTokens = tokenize(secondaryLabel);
  const primaryCoverage = computeTokenCoverage(targetTokens, primaryTokens);
  const secondaryCoverage = computeTokenCoverage(targetTokens, secondaryTokens);
  const tokenCoverage = Math.max(primaryCoverage, secondaryCoverage);
  const baseSimilarity = Math.max(
    similarity(target, primaryLabel),
    similarity(target, secondaryLabel),
  );
  const exactPhraseMatch =
    primaryLabel.includes(target) || secondaryLabel.includes(target);

  let score = baseSimilarity * 0.45 + tokenCoverage * 0.45;

  if (exactPhraseMatch) {
    score += 0.15;
  }

  if (tokenCoverage === 1 && primaryTokens.length >= targetTokens.length) {
    score += Math.min(0.12, (targetTokens.length / Math.max(primaryTokens.length, 1)) * 0.12);
  }

  if (targetTokens.length > 1 && tokenCoverage < 1) {
    score -= 0.18;
  }

  return {
    score,
    tokenCoverage,
    exactPhraseMatch,
    targetTokenCount: targetTokens.length,
    labelTokenCount: primaryTokens.length,
    targetLength: target.length,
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

function isConfidentMatch(match) {
  if (!match) {
    return false;
  }

  if (match.score < MIN_MATCH_SCORE) {
    return false;
  }

  if (
    match.targetTokenCount === 1 &&
    match.targetLength >= 3 &&
    match.score >= 0.72
  ) {
    return true;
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

function summarizeMatch(match) {
  if (!match) {
    return null;
  }

  return {
    text: match.text || match.label,
    score: Number(match.score?.toFixed(3)),
    tokenCoverage: Number(match.tokenCoverage?.toFixed(3)),
    phraseMatchScore: Number(match.phraseMatchScore?.toFixed(3) || 0),
    matchedTokenCount: match.matchedTokenCount || 0,
    allTokensMatch: Boolean(match.allTokensMatch),
    exactPhraseMatch: match.exactPhraseMatch,
    gap: Number(match.gap?.toFixed(3)),
  };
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

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[VoiceBridge][backend] listening on http://localhost:${PORT}`);
  console.log(`[VoiceBridge][backend] test endpoint: http://localhost:${PORT}/test`);
});
