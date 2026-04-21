"use strict";

const BACKEND_CANDIDATES = ["http://localhost:5000", "http://127.0.0.1:5000"];
const DEFAULT_RETRY = 3;
const RETRY_DELAY_MS = 1200;
const KEY_MEMORY = "voicebridgeMemory";

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const { action, payload } = request || {};

  if (action === "DOWNLOAD_ELEMENTS") {
    const json = JSON.stringify(request.data, null, 2);

    // Convert to base64 (service workers don't support createObjectURL)
    const base64 = btoa(unescape(encodeURIComponent(json)));
    const dataUrl = "data:application/json;base64," + base64;

    const filename =
      "elements_" +
      (request.data?.url || "page")
        .replace(/https?:\/\//, "")
        .replace(/[^a-z0-9]/gi, "_")
        .slice(0, 60) +
      "_" +
      Date.now() +
      ".json";

    chrome.downloads.download({ url: dataUrl, filename, saveAs: false }, () => {
      if (chrome.runtime.lastError) {
        console.error(
          "[VB] Download failed:",
          chrome.runtime.lastError.message,
        );
      }
    });

    sendResponse({ ok: true });
    return true;
  }
  if (action === "PROCESS_COMMAND") {
    processBackendRequest(payload, sender?.tab?.url)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (action === "REGISTER_PAGE_CONTEXT") {
    registerPageContext(payload)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (action === "GET_SITE_MEMORY") {
    getSiteMemory(payload?.origin || sender?.tab?.url)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  if (action === "CRAWL_WEBSITE") {
    triggerBackendCrawl(
      request?.url || sender?.tab?.url,
      request?.options || {},
      sender?.tab?.id,
    )
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }

  return false;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab?.url) return;
  if (!isHomepage(tab.url)) return;
  void triggerBackendCrawl(tab.url, {}, tabId);
});

async function processBackendRequest(payload, fallbackUrl) {
  const currentUrl = normalizeUrl(
    payload?.currentUrl || payload?.url || fallbackUrl,
  );
  const siteMemory = await getSiteMemory(currentUrl);
  const requestPayload = {
    ...payload,
    currentUrl,
    url: currentUrl,
    siteMemory: siteMemory.pages,
  };

  for (const base of BACKEND_CANDIDATES) {
    try {
      const health = await fetchTimeout(
        `${base}/test`,
        { method: "GET" },
        5000,
      );
      if (!health.ok) continue;
      return await postWithRetry(
        `${base}/process`,
        requestPayload,
        DEFAULT_RETRY,
      );
    } catch (error) {
      console.warn("[VB][bg] backend unavailable:", base, error.message);
    }
  }

  throw new Error("Backend unavailable");
}

async function triggerBackendCrawl(url, options, tabId) {
  const targetUrl = normalizeUrl(url);
  if (!targetUrl) throw new Error("Invalid crawl URL");

  for (const base of BACKEND_CANDIDATES) {
    try {
      const response = await fetchTimeout(
        `${base}/crawl`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: targetUrl, ...options }),
        },
        65000,
      );

      const data = await response.json();
      if (!response.ok) throw new Error(data?.error || "Crawl failed");

      if (data?.scan) {
        console.log("[VB][DOM_SCAN] JSON received from backend.", {
          url: data?.url || targetUrl,
          elapsedSeconds: data?.elapsedSeconds,
          outputFilename: data?.outputFilename,
          navMenus: data?.scan?.summary?.navMenus,
          totalLinks: data?.scan?.summary?.totalLinks,
        });

        const fallbackName =
          "dom_scan_" +
          targetUrl.replace(/https?:\/\//, "").replace(/[^a-z0-9]/gi, "_").slice(0, 60) +
          "_" +
          Date.now() +
          ".json";

        try {
          const downloadId = await downloadJsonFile(
            data.scan,
            data.outputFilename || fallbackName,
          );
          console.log("[VB][DOM_SCAN] JSON download started.", {
            downloadId,
            tabId,
            filename: data.outputFilename || fallbackName,
          });
          notifyTab(tabId, {
            action: "DOM_SCAN_DOWNLOAD_COMPLETE",
            payload: {
              downloadId,
              filename: data.outputFilename || fallbackName,
              url: data?.url || targetUrl,
            },
          });
        } catch (downloadError) {
          console.warn("[VB][DOM_SCAN] Auto-download failed:", downloadError.message);
          notifyTab(tabId, {
            action: "DOM_SCAN_DOWNLOAD_FAILED",
            payload: {
              filename: data.outputFilename || fallbackName,
              error: downloadError.message,
              url: data?.url || targetUrl,
            },
          });
        }
      }

      return data;
    } catch (error) {
      console.warn("[VB][bg] crawl request failed:", base, error.message);
    }
  }

  throw new Error("Unable to start backend crawl");
}

async function registerPageContext(payload) {
  const page = payload?.page;
  const url = normalizeUrl(payload?.url || page?.url);
  if (!url || !page) throw new Error("Missing page context");

  const origin = new URL(url).origin;
  const memory = await loadObject(KEY_MEMORY);
  const sitePages = memory[origin] || {};
  sitePages[url] = {
  ...page,
  lightDOM: payload.lightDOM || page.lightDOM,
  url,
  registeredAt: new Date().toISOString(),
};

  await saveObject(KEY_MEMORY, { ...memory, [origin]: sitePages });
  return { origin, totalPages: Object.keys(sitePages).length };
}

async function getSiteMemory(originOrUrl) {
  const origin = resolveOrigin(originOrUrl);
  const memory = await loadObject(KEY_MEMORY);
  const pages = Object.values(memory[origin] || {});
  return { origin, pages };
}

async function loadObject(key) {
  const stored = await chrome.storage.local.get(key);
  return stored[key] || {};
}

async function saveObject(key, value) {
  await chrome.storage.local.set({ [key]: value });
}

async function postWithRetry(url, payload, retries) {
  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchTimeout(
        url,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
        65000,
      );

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.error || `HTTP ${response.status}`);
      }

      return data;
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await delay(RETRY_DELAY_MS);
      }
    }
  }

  throw lastError || new Error("Backend request failed");
}

async function fetchTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeoutId);
  }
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

function resolveOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return value || "";
  }
}

function isHomepage(value) {
  try {
    const url = new URL(value);
    return !url.pathname || url.pathname === "/";
  } catch {
    return false;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function downloadJsonFile(payload, filename) {
  const json = JSON.stringify(payload, null, 2);
  const base64 = btoa(unescape(encodeURIComponent(json)));
  const dataUrl = "data:application/json;base64," + base64;

  return chrome.downloads.download({
    url: dataUrl,
    filename: filename || `dom_scan_${Date.now()}.json`,
    saveAs: false,
  });
}

function notifyTab(tabId, message) {
  if (!tabId) return;

  chrome.tabs.sendMessage(tabId, message, () => {
    if (chrome.runtime.lastError) {
      console.warn("[VB][bg] Could not notify tab:", chrome.runtime.lastError.message);
    }
  });
}
