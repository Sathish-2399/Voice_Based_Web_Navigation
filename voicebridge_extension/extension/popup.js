// popup.js
const langSelect = document.getElementById("langSelect");

// Restore last used language
chrome.storage.local.get("vbLang", (data) => {
  if (data.vbLang) langSelect.value = data.vbLang;
});

langSelect.addEventListener("change", () => {
  chrome.storage.local.set({ vbLang: langSelect.value });
});

document.getElementById("start").addEventListener("click", async () => {
  const selectedLang = langSelect.value;
  chrome.storage.local.set({ vbLang: selectedLang });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    console.error("[VB][popup] No active tab found.");
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["translator.js", "content.js"]
    });
  } catch (err) {
    console.log("[VB][popup] Injection (may already exist):", err.message);
  }

  setTimeout(() => {
    chrome.tabs.sendMessage(
      tab.id,
      { action: "START_VOICE", lang: selectedLang },
      (response) => {
        if (chrome.runtime.lastError) {
          console.error("[VB][popup] START_VOICE failed:", chrome.runtime.lastError.message);
          return;
        }
        console.log("[VB][popup] START_VOICE response:", response);
      }
    );
  }, 150);
});