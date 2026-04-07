const express = require("express");
const cors = require("cors");

const app = express();

app.use(
  cors({
    origin: "*",
    methods: ["GET", "POST"],
    allowedHeaders: ["Content-Type"],
  }),
);

app.use(express.json());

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

app.get("/", (req, res) => {
  res.send("VoiceBridge Backend is running");
});

app.post("/process", (req, res) => {
  const userText = normalizeText(req.body.message || "");
  const elements = Array.isArray(req.body.elements) ? req.body.elements : [];
  const inputs = Array.isArray(req.body.inputs) ? req.body.inputs : [];

  console.log("Received:", userText);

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
  const target = extractCommandTarget(text, NAVIGATE_VERBS) || text;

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
  const orderedVerbs = [...verbs].sort((left, right) => right.length - left.length);

  for (const verb of orderedVerbs) {
    if (text.startsWith(verb)) {
      return normalizeTarget(text.slice(verb.length).trim());
    }
  }

  return "";
}

function findBestLabelMatch(target, items, field) {
  const normalizedTarget = normalizeTarget(target);
  const rankedMatches = [];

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

    if (label.includes(normalizedTarget)) {
      score += 0.2;
    }

    if (normalizedTarget.length >= 3 && label.startsWith(normalizedTarget)) {
      score += 0.15;
    }

    if (hrefTokens.includes(normalizedTarget)) {
      score += 0.35;
    }

    if (normalizedTarget.length >= 3 && hrefTokens.includes(`${normalizedTarget}s`)) {
      score += 0.2;
    }

    if (normalizedTarget.length >= 3 && combinedText.includes(normalizedTarget)) {
      score += 0.15;
    }

    if (normalizedContext && normalizedContext.includes(normalizedTarget)) {
      score += 0.08;
    }

    if (normalizedTarget.includes(" ") && label === normalizedTarget) {
      score += 0.2;
    }

    rankedMatches.push({
      ...item,
      score,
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

  const matchedCount = targetTokens.filter((token) =>
    labelTokens.some((labelToken) => tokenMatch(token, labelToken)),
  ).length;

  return matchedCount / targetTokens.length;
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
  return normalizeTarget(value)
    .split(" ")
    .filter(Boolean);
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

app.listen(5000, () => {
  console.log("Backend running on http://localhost:5000");
});
