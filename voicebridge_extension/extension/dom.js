// dom.js

export function getLightDOMSnapshot() {
  const links = [];
  const buttons = [];

  document.querySelectorAll("a[href]").forEach(a => {
    const text = (a.innerText || "").trim();
    if (text.length > 1) {
      links.push({
        text,
        href: a.href
      });
    }
  });

  document.querySelectorAll("button, input[type='submit']").forEach(btn => {
    const text = (btn.innerText || btn.value || "").trim();
    if (text.length > 1) {
      buttons.push({ text });
    }
  });

  return {
    title: document.title,
    url: window.location.href,
    links,
    buttons
  };
}