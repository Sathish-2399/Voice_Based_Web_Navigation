const BACKEND_CANDIDATES = [
  "http://localhost:5000",
  "http://127.0.0.1:5000",
];
const DEFAULT_RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1200;

console.log("[VoiceBridge][background] service worker started");

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request?.action !== "PROCESS_COMMAND") {
    return false;
  }

  processBackendRequest(request.payload, sender)
    .then((result) => sendResponse(result))
    .catch((error) => {
      console.error("[VoiceBridge][background] unexpected processing error:", error);
      sendResponse({
        ok: false,
        error: error.message || "Unknown background error",
        details: serializeError(error),
      });
    });

  return true;
});

async function processBackendRequest(payload, sender) {
  const attempts = [];
  const retryAttempts = Number.isInteger(payload?.retryAttempts)
    ? payload.retryAttempts
    : DEFAULT_RETRY_ATTEMPTS;

  console.log("[VoiceBridge][background] processing command", {
    tabId: sender?.tab?.id || null,
    pageUrl: payload?.url || "",
    retryAttempts,
  });

  for (const baseUrl of BACKEND_CANDIDATES) {
    const testUrl = `${baseUrl}/test`;

    try {
      const healthResponse = await fetchWithTimeout(testUrl, {
        method: "GET",
        headers: { Accept: "text/plain" },
      });

      if (!healthResponse.ok) {
        attempts.push({
          baseUrl,
          stage: "healthcheck",
          status: healthResponse.status,
          statusText: healthResponse.statusText,
          error: `Healthcheck failed with status ${healthResponse.status}`,
        });
        continue;
      }

      console.log(`[VoiceBridge][background] backend reachable at ${baseUrl}`);
      return await postProcessWithRetry(baseUrl, payload, retryAttempts);
    } catch (error) {
      const details = serializeError(error);
      attempts.push({
        baseUrl,
        stage: "healthcheck",
        ...details,
      });
      console.error(`[VoiceBridge][background] backend healthcheck failed for ${baseUrl}:`, error);
    }
  }

  return {
    ok: false,
    error: "Backend unavailable",
    details: {
      attempts,
      advice: [
        "Make sure the Node backend is running on port 5000.",
        "Open http://localhost:5000/test in a browser and confirm it returns Backend working.",
        "If localhost fails, try 127.0.0.1:5000.",
        "Reload the extension after changing manifest permissions.",
      ],
    },
  };
}

async function postProcessWithRetry(baseUrl, payload, retryAttempts) {
  let lastError = null;

  for (let attempt = 1; attempt <= retryAttempts; attempt += 1) {
    try {
      console.log(`[VoiceBridge][background] POST /process attempt ${attempt}/${retryAttempts}`);
      const response = await fetchWithTimeout(`${baseUrl}/process`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
      });

      const responseText = await response.text();
      let data = null;

      try {
        data = responseText ? JSON.parse(responseText) : null;
      } catch (error) {
        throw new Error(
          `Backend returned non-JSON response from ${baseUrl}/process: ${responseText || "<empty>"}`,
        );
      }

      if (!response.ok) {
        throw new Error(
          `Backend returned HTTP ${response.status} ${response.statusText}: ${responseText}`,
        );
      }

      console.log("[VoiceBridge][background] backend response received", data);
      return {
        ok: true,
        baseUrl,
        data,
      };
    } catch (error) {
      lastError = error;
      console.error(
        `[VoiceBridge][background] POST /process failed on attempt ${attempt}/${retryAttempts}:`,
        error,
      );

      if (attempt < retryAttempts) {
        await delay(RETRY_DELAY_MS);
      }
    }
  }

  return {
    ok: false,
    error: lastError?.message || "Backend request failed",
    details: serializeError(lastError),
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function serializeError(error) {
  if (!error) {
    return { message: "Unknown error" };
  }

  return {
    name: error.name || "Error",
    message: error.message || String(error),
    stack: error.stack || "",
  };
}
