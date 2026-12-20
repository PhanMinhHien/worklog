
let collectedData = null;
let currentTab = null;

const pageTitle = document.getElementById("pageTitle");
const pageUrl = document.getElementById("pageUrl");
const collectBtn = document.getElementById("collectBtn");
const downloadBtn = document.getElementById("downloadBtn");
const statusBox = document.getElementById("status");
const resultsBox = document.getElementById("results");

function setStatus(message, type = "") {
  statusBox.textContent = message;
  statusBox.className = "status " + type;
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function initializePopup() {
  const tabs = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });

  currentTab = tabs[0];

  if (!currentTab) {
    pageTitle.textContent = "No active page";
    return;
  }

  pageTitle.textContent = currentTab.title || "Untitled page";
  pageUrl.textContent = currentTab.url || "";
}

initializePopup();

collectBtn.addEventListener("click", async () => {
  if (!currentTab?.id) return;

  collectBtn.disabled = true;
  downloadBtn.disabled = true;
  resultsBox.classList.add("hidden");

  setStatus("Preparing page and loading lazy content...");

  try {
    const injection = await chrome.scripting.executeScript({
      target: { tabId: currentTab.id },
      func: collectPageData
    });

    const result = injection?.[0]?.result;

    if (!result) {
      throw new Error("No collection data returned.");
    }

    collectedData = result;

    document.getElementById("textCount").textContent =
      result.statistics.textElements;

    document.getElementById("charCount").textContent =
      result.statistics.characters.toLocaleString();

    document.getElementById("imageCount").textContent =
      result.statistics.images;

    document.getElementById("regionCount").textContent =
      result.statistics.regions;

    // Optional URL / CTA counter.
    const linkCountElement = document.getElementById("linkCount");

    if (linkCountElement) {
      linkCountElement.textContent =
        result.statistics.links || 0;
    }

    document.getElementById("resultNote").textContent =
      `${result.statistics.uniqueTextBlocks} unique text blocks · ` +
      `${result.statistics.links || 0} links / CTAs · ` +
      `${result.statistics.backgroundImages} CSS background images · ` +
      `${result.statistics.iframeCount} iframe(s) detected.`;

    resultsBox.classList.remove("hidden");
    downloadBtn.disabled = false;

    setStatus(
      "Collection completed successfully.",
      "success"
    );

  } catch (error) {
    console.error(error);

    setStatus(
      "Collection failed: " + (error.message || String(error)),
      "error"
    );

  } finally {
    collectBtn.disabled = false;
  }
});

downloadBtn.addEventListener("click", () => {
  if (!collectedData) return;

  const blob = new Blob(
    [JSON.stringify(collectedData, null, 2)],
    { type: "application/json" }
  );

  const url = URL.createObjectURL(blob);

  const safeTitle = (collectedData.page.title || "page")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 100);

  chrome.downloads.download({
    url,
    filename: `QC-Content/${safeTitle}_QC_Content.json`,
    saveAs: true
  }, () => {
    URL.revokeObjectURL(url);

    if (chrome.runtime.lastError) {
      console.error(chrome.runtime.lastError);
    }
  });
});


/* =========================================================
   PAGE COLLECTOR
   This function is injected into the active webpage.
========================================================= */

async function collectPageData() {
  const startedAt = new Date().toISOString();

  const originalScrollY = window.scrollY;
  const originalScrollX = window.scrollX;

  const wait = ms =>
    new Promise(resolve => setTimeout(resolve, ms));

  const normalizeText = value =>
    String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\s*\n\s*/g, " ")
      .trim();

  const isVisible = element => {
    if (!(element instanceof Element)) return false;

    const style = getComputedStyle(element);

    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number(style.opacity) === 0
    ) {
      return false;
    }

    if (!element.getClientRects().length) return false;

    return true;
  };

  const getPosition = element => {
    const rect = element.getBoundingClientRect();

    return {
      x: Math.round(rect.left + window.scrollX),
      y: Math.round(rect.top + window.scrollY),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };
  };

  const getRegion = element => {
    const region = element.closest(
      "main, article, nav, header, footer, aside, section"
    );

    if (!region) return "other";

    const tag = region.tagName.toLowerCase();

    if (tag === "main" || tag === "article") return "main";
    if (tag === "nav") return "navigation";
    if (tag === "header") return "header";
    if (tag === "footer") return "footer";
    if (tag === "aside") return "aside";

    return "section";
  };

  const getElementType = element => {
    const tag = element.tagName.toLowerCase();

    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "p") return "paragraph";
    if (tag === "a") return "link";

    if (
      tag === "button" ||
      element.getAttribute("role") === "button"
    ) {
      return "button";
    }

    if (tag === "li") return "list-item";
    if (tag === "label") return "label";

    if (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select"
    ) {
      return "form-control";
    }

    if (tag === "td" || tag === "th") return "table-cell";
    if (tag === "blockquote") return "blockquote";
    if (tag === "figcaption") return "caption";

    return "text-container";
  };

  const getElementText = element => {
    const tag = element.tagName.toLowerCase();

    if (tag === "input" || tag === "textarea") {
      return normalizeText(
        element.value ||
        element.getAttribute("placeholder") ||
        element.getAttribute("aria-label")
      );
    }

    if (tag === "select") {
      return normalizeText(
        element.selectedOptions?.[0]?.textContent ||
        element.getAttribute("aria-label")
      );
    }

    return normalizeText(
      element.innerText ||
      element.textContent ||
      element.getAttribute("aria-label") ||
      element.getAttribute("alt")
    );
  };

  const getDirectText = element => {
    let value = "";

    for (const node of element.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        value += " " + node.textContent;
      }
    }

    return normalizeText(value);
  };


  /* -------------------------------------------------------
     LINK / CTA URL HELPERS
  ------------------------------------------------------- */

  const URL_ATTRIBUTES = [
    "href",
    "data-href",
    "data-url",
    "data-link",
    "data-target-url",
    "formaction",
    "action"
  ];

  const resolveUrl = value => {
    if (!value) return null;

    const raw = String(value).trim();

    if (
      !raw ||
      raw.startsWith("#") ||
      /^(javascript:|mailto:|tel:|sms:|data:)/i.test(raw)
    ) {
      return null;
    }

    try {
      return new URL(raw, document.baseURI).href;
    } catch (error) {
      return null;
    }
  };

  const getLinkDestination = element => {
    if (!(element instanceof Element)) return null;

    // 1. Inspect common URL attributes.
    for (const attribute of URL_ATTRIBUTES) {
      const value = element.getAttribute(attribute);
      const url = resolveUrl(value);

      if (url) {
        return {
          url,
          source: attribute
        };
      }
    }

    // 2. Inspect a nested anchor.
    const nestedAnchor = element.querySelector("a[href]");

    if (nestedAnchor) {
      const url = resolveUrl(
        nestedAnchor.getAttribute("href")
      );

      if (url) {
        return {
          url,
          source: "nested-anchor"
        };
      }
    }

    // 3. Inspect inline onclick for an explicit URL.
    // Do not execute JavaScript or guess dynamic destinations.
    const onclick = element.getAttribute("onclick") || "";

    const urlMatch = onclick.match(
      /(?:location(?:\.href)?\s*=\s*|location\.assign\s*\(\s*|location\.replace\s*\(\s*|window\.open\s*\(\s*)["']([^"']+)["']/i
    );

    if (urlMatch) {
      const url = resolveUrl(urlMatch[1]);

      if (url) {
        return {
          url,
          source: "onclick-url"
        };
      }
    }

    return null;
  };

  const getLinkKind = element => {
    const tag = element.tagName.toLowerCase();

    if (tag === "a" || tag === "area") {
      return "link";
    }

    if (
      tag === "button" ||
      element.getAttribute("role") === "button"
    ) {
      return "button";
    }

    return "interactive-element";
  };


  /* -------------------------------------------------------
     1. Scroll through page to trigger lazy loading.
  ------------------------------------------------------- */

  const scrollStep = Math.max(
    500,
    Math.floor(window.innerHeight * 0.75)
  );

  let previousHeight = 0;
  let stableHeightCount = 0;
  let scrollCount = 0;

  for (let y = 0; y < 100; y++) {
    window.scrollTo(0, y * scrollStep);

    await wait(180);

    const currentHeight = Math.max(
      document.body.scrollHeight,
      document.documentElement.scrollHeight
    );

    if (currentHeight === previousHeight) {
      stableHeightCount++;
    } else {
      stableHeightCount = 0;
    }

    previousHeight = currentHeight;
    scrollCount++;

    const reachedBottom =
      window.scrollY + window.innerHeight >= currentHeight - 5;

    if (reachedBottom && stableHeightCount >= 2) {
      break;
    }
  }

  // Final bottom pass.
  window.scrollTo(0, document.documentElement.scrollHeight);
  await wait(350);

  // Give images a short opportunity to finish loading.
  await wait(500);


  /* -------------------------------------------------------
     2. Collect text elements.
  ------------------------------------------------------- */

  const textElements = [];
  const seenText = new Set();

  const selector = [
    "h1", "h2", "h3", "h4", "h5", "h6",
    "p", "a", "button", "li",
    "label", "summary", "blockquote",
    "td", "th", "figcaption",
    "input", "textarea", "select",
    "[role='button']",
    "div", "span"
  ].join(",");

  const candidates = Array.from(
    document.body.querySelectorAll(selector)
  );

  for (const element of candidates) {
    if (!isVisible(element)) continue;

    const tag = element.tagName.toLowerCase();

    if (
      ["script", "style", "noscript", "template"].includes(tag)
    ) {
      continue;
    }

    const text = getElementText(element);

    if (!text) continue;

    // For generic div/span, only keep direct text.
    if (tag === "div" || tag === "span") {
      const directText = getDirectText(element);

      if (!directText) continue;
    }

    // Avoid duplicate text represented by an ancestor.
    let parent = element.parentElement;
    let duplicatedByAncestor = false;

    while (parent && parent !== document.body) {
      if (
        parent.matches(
          "h1,h2,h3,h4,h5,h6,p,a,button,li,label,summary,blockquote,td,th,figcaption"
        )
      ) {
        const parentText = getElementText(parent);

        if (parentText === text) {
          duplicatedByAncestor = true;
          break;
        }
      }

      parent = parent.parentElement;
    }

    if (duplicatedByAncestor) continue;

    const position = getPosition(element);

    const key = [
      element.tagName,
      text,
      position.x,
      position.y
    ].join("|");

    if (seenText.has(key)) continue;

    seenText.add(key);

    const style = getComputedStyle(element);

    textElements.push({
      type: getElementType(element),
      tag: tag,
      text: text,
      visible: true,
      region: getRegion(element),
      position,

      link: getLinkDestination(element)?.url || null,

      style: {
        color: style.color,
        backgroundColor: style.backgroundColor,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        textAlign: style.textAlign
      }
    });
  }

  textElements.sort((a, b) => {
    if (Math.abs(a.position.y - b.position.y) > 4) {
      return a.position.y - b.position.y;
    }

    return a.position.x - b.position.x;
  });


  /* -------------------------------------------------------
     2B. Collect links and CTA destinations.
  ------------------------------------------------------- */

  const links = [];
  const seenLinks = new Set();

  const linkSelector = [
    "a",
    "area",
    "button",
    "[role='button']",
    "[data-href]",
    "[data-url]",
    "[data-link]",
    "[data-target-url]"
  ].join(",");

  const linkCandidates = Array.from(
    document.body.querySelectorAll(linkSelector)
  );

  for (const element of linkCandidates) {
    if (!isVisible(element)) continue;

    const destination = getLinkDestination(element);

    if (!destination?.url) continue;

    const text =
      getElementText(element) ||
      normalizeText(element.getAttribute("aria-label")) ||
      normalizeText(element.getAttribute("title")) ||
      "";

    const position = getPosition(element);
    const tag = element.tagName.toLowerCase();

    const key = [
      destination.url,
      text,
      position.x,
      position.y
    ].join("|");

    if (seenLinks.has(key)) continue;

    seenLinks.add(key);

    links.push({
      text,
      url: destination.url,
      tag,
      type: getLinkKind(element),
      source: destination.source,
      visible: true,
      region: getRegion(element),
      position
    });
  }

  links.sort((a, b) => {
    if (Math.abs(a.position.y - b.position.y) > 4) {
      return a.position.y - b.position.y;
    }

    return a.position.x - b.position.x;
  });


  /* -------------------------------------------------------
     3. Collect full rendered body text.
  ------------------------------------------------------- */

  const fullText = (document.body.innerText || "")
    .replace(/\u00a0/g, " ")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();


  /* -------------------------------------------------------
     4. Collect image elements.
  ------------------------------------------------------- */

  const images = [];

  for (const img of document.querySelectorAll("img")) {
    if (!isVisible(img)) continue;

    images.push({
      type: "img",
      src: img.currentSrc || img.src || null,
      alt: img.alt || "",
      loaded: img.complete && img.naturalWidth > 0,
      naturalWidth: img.naturalWidth || 0,
      naturalHeight: img.naturalHeight || 0,
      position: getPosition(img)
    });
  }


  /* -------------------------------------------------------
     5. Collect CSS background images.
  ------------------------------------------------------- */

  const backgroundImages = [];
  const seenBackgrounds = new Set();

  for (const element of document.querySelectorAll("*")) {
    if (!isVisible(element)) continue;

    const style = getComputedStyle(element);
    const background = style.backgroundImage;

    if (!background || background === "none") continue;

    const matches = [
      ...background.matchAll(/url\(["']?(.*?)["']?\)/g)
    ];

    for (const match of matches) {
      const src = resolveUrl(match[1]);

      if (!src || seenBackgrounds.has(src)) continue;

      seenBackgrounds.add(src);

      backgroundImages.push({
        src,
        tag: element.tagName.toLowerCase(),
        className: String(element.className || "").slice(0, 200),
        position: getPosition(element),
        region: getRegion(element)
      });
    }
  }


  /* -------------------------------------------------------
     6. Detect iframe information.
     Same-origin iframe text is collected separately.
  ------------------------------------------------------- */

  const iframes = Array.from(
    document.querySelectorAll("iframe")
  );

  const iframeData = [];

  for (const iframe of iframes) {
    const item = {
      src: iframe.src || "",
      position: getPosition(iframe),
      accessible: false,
      text: ""
    };

    try {
      const frameDocument = iframe.contentDocument;

      if (frameDocument?.body) {
        item.accessible = true;

        item.text = normalizeText(
          frameDocument.body.innerText || ""
        );
      }
    } catch (error) {
      item.accessible = false;
    }

    iframeData.push(item);
  }


  /* -------------------------------------------------------
     7. Page regions.
  ------------------------------------------------------- */

  const regions = [];

  const regionSelectors = [
    ["header", "header"],
    ["navigation", "nav"],
    ["main", "main"],
    ["article", "article"],
    ["aside", "aside"],
    ["footer", "footer"]
  ];

  for (const [type, selector] of regionSelectors) {
    for (const element of document.querySelectorAll(selector)) {
      if (!isVisible(element)) continue;

      regions.push({
        type,
        position: getPosition(element),
        text: normalizeText(element.innerText || "")
      });
    }
  }


  /* -------------------------------------------------------
     8. Restore original scroll position.
  ------------------------------------------------------- */

  window.scrollTo(originalScrollX, originalScrollY);
  await wait(100);


  /* -------------------------------------------------------
     9. Return structured data.
  ------------------------------------------------------- */

  const uniqueTextBlocks = new Set(
    textElements.map(item => item.text)
  ).size;

  return {
    schemaVersion: "1.2",

    collectedAt: startedAt,

    page: {
      title: document.title,
      url: location.href,

      viewport: {
        width: window.innerWidth,
        height: window.innerHeight
      },

      document: {
        width: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight
      }
    },

    textContent: {
      fullText,
      elements: textElements
    },

    // New: dedicated URL / CTA collection.
    links,

    images,

    backgroundImages,

    iframes: iframeData,

    regions,

    statistics: {
      textElements: textElements.length,
      uniqueTextBlocks,
      characters: fullText.length,
      links: links.length,
      images: images.length,
      backgroundImages: backgroundImages.length,
      iframeCount: iframeData.length,
      regions: regions.length,
      scrollPasses: scrollCount
    }
  };
}
