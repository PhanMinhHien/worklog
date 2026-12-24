let collectedData = null;
let currentTab = null;
let fullPageCanvas = null;
let fullPageDimensions = null;

const pageTitle = document.getElementById("pageTitle");
const pageUrl = document.getElementById("pageUrl");
const downloadBtn = document.getElementById("downloadBtn");
const statusBox = document.getElementById("status");
const resultsBox = document.getElementById("results");
const screenshotBtn = document.getElementById("screenshotBtn");
const exportFormat = document.getElementById("exportFormat");
let isBusy = false;

function updateCaptureButton() {
  screenshotBtn.disabled = isBusy;
}

// Format chips: three buttons that set the hidden #exportFormat value.
document.querySelectorAll(".format-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    if (isBusy) return;
    exportFormat.value = chip.dataset.format;
    document
      .querySelectorAll(".format-chip")
      .forEach((c) => c.classList.toggle("active", c === chip));
  });
});


function setStatus(message, type = "") {
  statusBox.textContent = message;
  statusBox.className = "status " + (type || (isBusy ? "busy" : ""));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function initializePopup() {
  const tabs = await chrome.tabs.query({
    active: true,
    currentWindow: true,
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

// ---- Tracking links -----------------------------------------------------------------------------
// Email links point to a tracking host (go.email…/<token>) that redirects to the real page. Follow the
// redirect to learn the real URL. Unsubscribe / preference links are skipped: opening them could
// unsubscribe the test recipient.
const SKIP_RESOLVE_TEXT =
  /unsubscribe|avsluta|prenumeration|e-?postpreferens|preferen|afmeld|avmeld|abmelden|abbestell|peruuta|pr[\u00e6\u00e4\u00e9]f[e\u00e9]ren|opt.?out|manage (?:your )?(?:email|subscription)|view (?:it |this )?(?:email )?in (?:your |a )?browser|webview/i;

// Finds a redirect written inside an HTML page (meta refresh or a script), for trackers that answer
// with a normal page instead of an HTTP redirect.
function findHtmlRedirect(html, baseUrl) {
  const patterns = [
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*?url\s*=\s*['"]?([^"'>\s]+)/i,
    /(?:window\.|document\.|top\.|self\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']/i,
    /location\.(?:replace|assign)\(\s*["']([^"']+)["']\s*\)/i,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(html);

    if (match?.[1]) {
      try {
        const next = new URL(match[1].replace(/&amp;/g, "&"), baseUrl).href;
        if (/^https?:/i.test(next) && next !== baseUrl) return next;
      } catch (error) {
        /* ignore */
      }
    }
  }

  return null;
}

// Response headers of the extension's own requests, read through webRequest (observe only). Some
// trackers answer with a redirect that fetch does not follow; the Location header still tells us
// where it goes, so we can follow it ourselves, one hop at a time.
const seenResponses = new Map();

if (chrome.webRequest?.onHeadersReceived) {
  chrome.webRequest.onHeadersReceived.addListener(
    (details) => {
      if (details.tabId !== -1) return;

      const headers = {};
      (details.responseHeaders || []).forEach((h) => {
        headers[h.name.toLowerCase()] = h.value;
      });
      seenResponses.set(details.url, { status: details.statusCode, headers });
    },
    { urls: ["<all_urls>"], types: ["xmlhttprequest"] },
    ["responseHeaders"],
  );
}

function nextHopFromHeaders(requestUrl) {
  const seen = seenResponses.get(requestUrl);
  const h = seen?.headers || {};
  let target = h.location || "";

  if (!target && h.refresh) {
    target = (/url\s*=\s*['"]?([^'";\s]+)/i.exec(h.refresh) || [])[1] || "";
  }

  if (!target) return null;

  try {
    const next = new URL(target, requestUrl).href;
    return /^https?:/i.test(next) ? next : null;
  } catch (error) {
    return null;
  }
}

// One request. Returns { finalUrl } when the address is known to be the end, { next } when there is
// another hop to follow, or { error }.
async function resolveOneLink(url, hop) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);

  try {
    seenResponses.delete(url);

    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    const reached = response.url || url;

    // The request ended on a redirect that fetch did not follow: read where it points.
    if (response.status >= 300 && response.status < 400) {
      controller.abort();
      const next = nextHopFromHeaders(reached) || nextHopFromHeaders(url);

      if (next && next !== reached) return { next };

      const seen = seenResponses.get(reached) || seenResponses.get(url);
      return {
        error: `redirect (HTTP ${response.status}) without a readable address` + (seen ? ` [headers: ${Object.keys(seen.headers).join(",")}]` : " [no headers captured]"),
      };
    }

    // A normal page after at least one redirect: its address is the destination.
    if (reached !== url || hop > 0) {
      controller.abort(); // headers are enough; do not download the page
      return { finalUrl: reached };
    }

    // No HTTP redirect: look for one inside the page (meta refresh or a script).
    const type = response.headers.get("content-type") || "";

    if (/html/i.test(type)) {
      const reader = response.body?.getReader();
      let text = "";

      if (reader) {
        const decoder = new TextDecoder();

        while (text.length < 120000) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
      }

      controller.abort();
      const next = findHtmlRedirect(text, reached);

      if (next) return { next };
    }

    controller.abort();
    return { error: "no redirect (HTTP " + response.status + ")" };
  } catch (error) {
    if (error.name === "AbortError") return { error: "timeout" };
    return { error: String(error.message || error) };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveChain(startUrl) {
  let url = startUrl;
  const visited = new Set();

  for (let hop = 0; hop < 8; hop++) {
    if (visited.has(url)) return { error: "redirect loop" };
    visited.add(url);

    const result = await resolveOneLink(url, hop);

    if (result.finalUrl) return result;
    if (!result.next) return result;

    url = result.next;
  }

  return { error: "too many redirects" };
}

// Some trackers only send the destination to a real page visit, not to fetch(). Open the link in a
// background tab and take the first address outside the tracking host, then close the tab straight away,
// so later redirects made by the destination site are not followed.
// A tracker can also redirect to mailto: / tel:, which would open the mail or phone app. A temporary
// rule on that tab blocks such a redirect before Chrome follows it (needs Chrome 128 or newer).
const APP_LINK_RULE_ID = 1;

function blockAppLinks(tabId) {
  return chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [APP_LINK_RULE_ID],
    addRules: [
      {
        id: APP_LINK_RULE_ID,
        action: { type: "block" },
        condition: {
          tabIds: [tabId],
          resourceTypes: ["main_frame"],
          responseHeaders: [{ header: "location", values: ["mailto:*", "tel:*", "sms:*"] }],
        },
      },
    ],
  });
}

function resolveInTab(startUrl) {
  return new Promise(async (resolve) => {
    const startHost = new URL(startUrl).host;
    let tabId = null;
    let timer = null;
    let finished = false;

    const leftTracker = (url) => /^https?:/i.test(url) && new URL(url).host !== startHost;

    const onRequest = (details) => {
      if (leftTracker(details.url)) finish({ finalUrl: details.url });
    };
    const onHeaders = (details) => {
      const location = (details.responseHeaders || []).find(
        (h) => h.name.toLowerCase() === "location",
      )?.value;
      if (!location) return;
      const next = new URL(location, details.url).href;
      if (/^(mailto|tel|sms):/i.test(next) || leftTracker(next)) finish({ finalUrl: next });
    };

    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.webRequest.onBeforeRequest.removeListener(onRequest);
      chrome.webRequest.onHeadersReceived.removeListener(onHeaders);
      if (tabId !== null) chrome.tabs.remove(tabId).catch(() => {});
      resolve(result);
    }

    try {
      const tab = await chrome.tabs.create({ url: "about:blank", active: false });
      tabId = tab.id;
      await blockAppLinks(tabId); // if this fails, the link is not opened at all
      const filter = { urls: ["<all_urls>"], types: ["main_frame"], tabId };
      chrome.webRequest.onBeforeRequest.addListener(onRequest, filter);
      chrome.webRequest.onHeadersReceived.addListener(onHeaders, filter, ["responseHeaders"]);
      timer = setTimeout(() => finish({ error: "no redirect seen in a background tab" }), 12000);
      await chrome.tabs.update(tabId, { url: startUrl });
    } catch (error) {
      finish({ error: String(error.message || error) });
    }
  });
}

async function resolveTrackingLinks(data) {
  // Links with no size are never opened: hidden links can be bot traps or unsubscribe links.
  const links = (data.links || []).filter(
    (l) =>
      /^https?:\/\//i.test(l.url || "") &&
      !SKIP_RESOLVE_TEXT.test(l.text || "") &&
      l.position?.width > 0 &&
      l.position?.height > 0,
  );
  const unique = [...new Set(links.map((l) => l.url))];
  const resolved = new Map();
  let done = 0;
  const queue = unique.slice();

  let tabQueue = Promise.resolve(); // one background tab at a time

  async function worker() {
    while (queue.length) {
      const url = queue.shift();
      let result = await resolveChain(url);

      if (/without a readable address/.test(result.error || "")) {
        tabQueue = tabQueue.then(() => resolveInTab(url));
        result = await tabQueue;
      }

      resolved.set(url, result);
      done++;
      setStatus(`Resolving links ${done} / ${unique.length}...`);
    }
  }

  await Promise.all([worker(), worker(), worker(), worker()]);

  let ok = 0;
  (data.links || []).forEach((l) => {
    const r = resolved.get(l.url);
    if (r?.finalUrl) {
      l.finalUrl = r.finalUrl;
      ok++;
    } else if (r?.error) {
      l.resolveError = r.error;
    }
  });
  (data.textContent?.elements || []).forEach((el) => {
    const r = el.link ? resolved.get(el.link) : null;
    if (r?.finalUrl) el.finalLink = r.finalUrl;
  });

  const reasons = new Map();
  resolved.forEach((r) => {
    if (r.error) reasons.set(r.error, (reasons.get(r.error) || 0) + 1);
  });

  return {
    total: unique.length,
    resolved: ok,
    reasons: [...reasons.entries()].map(([text, count]) => `${text} ×${count}`),
  };
}

async function collectPage() {
  if (!currentTab?.id) return false;

  downloadBtn.disabled = true;
  screenshotBtn.disabled = true;
  collectedData = null;
  fullPageCanvas = null;
  fullPageDimensions = null;

  resultsBox.classList.add("hidden");

  setStatus("Preparing page and loading lazy content...");

  try {
    const injection = await chrome.scripting.executeScript({
      target: { tabId: currentTab.id },
      func: collectPageData,
    });

    const result = injection?.[0]?.result;

    if (!result) {
      throw new Error("No collection data returned.");
    }

    let resolveSummary = null;

    if (document.getElementById("resolveLinks")?.checked && result.links?.length) {
      resolveSummary = await resolveTrackingLinks(result);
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
      linkCountElement.textContent = result.statistics.links || 0;
    }

    document.getElementById("resultNote").textContent =
      `${result.statistics.uniqueTextBlocks} unique text blocks · ` +
      `${result.statistics.links || 0} links / CTAs · ` +
      `${result.statistics.backgroundImages} CSS background images · ` +
      `${result.statistics.iframeCount} iframe(s) detected.` +
      (resolveSummary
        ? ` ${resolveSummary.resolved} / ${resolveSummary.total} links resolved to their real URL.` +
          (resolveSummary.reasons.length
            ? ` Not resolved: ${resolveSummary.reasons.join("; ")}.` +
              (resolveSummary.reasons.some((r) => /failed to fetch|networkerror/i.test(r))
                ? " If this says \"Failed to fetch\": open chrome://extensions → this extension → Details → Site access, and choose \"On all sites\"."
                : "")
            : "")
        : "");

    resultsBox.classList.remove("hidden");
    downloadBtn.disabled = false;
    return true;
  } catch (error) {
    console.error(error);

    setStatus(
      "Collection failed: " + (error.message || String(error)),
      "error",
    );
    return false;
  }
}

downloadBtn.addEventListener("click", () => {
  if (!collectedData) return;

  const blob = new Blob([JSON.stringify(collectedData, null, 2)], {
    type: "application/json",
  });

  const url = URL.createObjectURL(blob);

  const safeTitle = (collectedData.page.title || "page")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 100);

  chrome.downloads.download(
    {
      url,
      filename: `QC-Content/${safeTitle}_QC_Content.json`,
      saveAs: false,
      conflictAction: "uniquify",
    },
    () => {
      URL.revokeObjectURL(url);

      if (chrome.runtime.lastError) {
        console.error(chrome.runtime.lastError);
      }
    },
  );
});

function downloadBlob(blob, filename, saveAs) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);

    chrome.downloads.download(
      { url, filename, saveAs, conflictAction: "uniquify" },
      (downloadId) => {
        const error = chrome.runtime.lastError;
        URL.revokeObjectURL(url);

        if (error) {
          reject(new Error(error.message));
        } else if (downloadId === undefined) {
          reject(new Error("The browser did not start the download."));
        } else {
          resolve(downloadId);
        }
      },
    );
  });
}

// ---- Page-side helpers (run inside the web page through chrome.scripting) -----------------------

// Loads lazy content and measures the page.
async function qcPreparePage() {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const originalX = window.scrollX;
  const originalY = window.scrollY;

  const style = document.createElement("style");
  style.id = "qc-fullpage-style";
  style.textContent = "* { scroll-behavior: auto !important; }";
  document.documentElement.appendChild(style);

  window.__qcPinned = new Set();

  const docHeightNow = () =>
    Math.max(document.body.scrollHeight, document.documentElement.scrollHeight);

  let lastHeight = 0;
  let stable = 0;

  for (let i = 0; i < 500; i++) {
    const height = docHeightNow();
    const step = Math.max(300, Math.floor(window.innerHeight * 0.7));

    window.scrollTo(0, Math.min(i * step, Math.max(0, height - window.innerHeight)));
    await wait(250);

    const newHeight = docHeightNow();
    stable = newHeight === lastHeight ? stable + 1 : 0;
    lastHeight = newHeight;

    if (window.scrollY + window.innerHeight >= newHeight - 5 && stable >= 3) break;
  }

  await wait(800);
  window.scrollTo(0, 0);
  await wait(500);

  const root = document.documentElement;
  const width = Math.max(root.scrollWidth, document.body.scrollWidth);
  const height = docHeightNow();
  const viewportWidth = root.clientWidth;
  const viewportHeight = root.clientHeight;

  return {
    originalX,
    originalY,
    width,
    height,
    viewportWidth,
    viewportHeight,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    maxScrollX: Math.max(0, width - viewportWidth),
    maxScroll: Math.max(0, height - viewportHeight),
  };
}

// Scrolls to a tile, then finds and hides everything that stays put on screen while the page scrolls
// (fixed / sticky headers, a header clone a script shows after scrolling, shadow-DOM headers, chat
// widgets). Doing this at every tile also catches headers that only appear at some scroll positions.
// In the first row a header on the top edge stays: it is in its real place there.
async function qcShowTile(x, y, isFirstRow, maxScroll) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const frames = () =>
    new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const pinned = (window.__qcPinned = window.__qcPinned || new Set());

  // Every element, including those inside shadow roots.
  const allElements = () => {
    const out = [];
    const walk = (root) => {
      root.querySelectorAll("*").forEach((el) => {
        out.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      });
    };
    walk(document.body);
    return out;
  };
  const parentOf = (el) => el.parentElement || (el.getRootNode && el.getRootNode().host) || null;

  window.scrollTo(x, y);
  await frames();
  await wait(400);

  const visible = allElements().filter((el) => {
    if (el.__qcHidden) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.top < vh && r.bottom > 0;
  });
  const before = new Map(visible.map((el) => [el, el.getBoundingClientRect().top]));

  // Nudge the page a little: pinned elements do not move with it.
  const nudge = y + 30 <= maxScroll ? 30 : y - 30 >= 0 ? -30 : 0;

  if (nudge) {
    window.scrollTo(x, y + nudge);
    await frames();
    await wait(250);

    const still = visible.filter((el) => {
      if (!el.isConnected) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && Math.abs(r.top - before.get(el)) < 1;
    });
    const stillSet = new Set(still);

    still.forEach((el) => {
      for (let p = parentOf(el); p; p = parentOf(p)) {
        if (stillSet.has(p)) return; // outermost only
      }
      pinned.add(el);
    });

    window.scrollTo(x, y);
    await frames();
    await wait(250);
  }

  pinned.forEach((el) => {
    if (el.__qcHidden || !el.isConnected) return;

    const r = el.getBoundingClientRect();
    const isHeader = r.top <= 5 && r.bottom > 0 && r.height < vh * 0.35 && r.width >= vw * 0.5;

    if (isFirstRow && isHeader) return;

    // opacity hides the whole subtree; visibility alone does not, because a child can set
    // "visibility: visible" for itself and stay on screen.
    el.__qcHidden = {
      value: el.style.getPropertyValue("visibility"),
      priority: el.style.getPropertyPriority("visibility"),
      opacity: el.style.getPropertyValue("opacity"),
      opacityPriority: el.style.getPropertyPriority("opacity"),
    };
    el.style.setProperty("visibility", "hidden", "important");
    el.style.setProperty("opacity", "0", "important");
  });

  await frames();
  return pinned.size;
}

function qcRestorePage(originalX, originalY) {
  (window.__qcPinned || new Set()).forEach((el) => {
    if (el.__qcHidden) {
      if (el.__qcHidden.value) {
        el.style.setProperty("visibility", el.__qcHidden.value, el.__qcHidden.priority);
      } else {
        el.style.removeProperty("visibility");
      }
      if (el.__qcHidden.opacity) {
        el.style.setProperty("opacity", el.__qcHidden.opacity, el.__qcHidden.opacityPriority);
      } else {
        el.style.removeProperty("opacity");
      }
      delete el.__qcHidden;
    }
  });

  delete window.__qcPinned;
  document.getElementById("qc-fullpage-style")?.remove();
  window.scrollTo(originalX, originalY);
  return true;
}

async function runInPage(tabId, func, args = []) {
  const injection = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args,
  });

  return injection?.[0]?.result;
}

function dataUrlToBlob(dataUrl) {
  const [head, body] = dataUrl.split(",");
  const mime = /data:([^;]+)/.exec(head)?.[1] || "image/png";
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  return new Blob([bytes], { type: mime });
}

async function captureFullPageScreenshot() {
  if (!currentTab?.id) return;

  const selectedFormat = exportFormat.value;

  if (selectedFormat !== "png" && !collectedData) {
    setStatus("Collect page content before exporting a searchable PDF.", "error");
    updateCaptureButton();
    return;
  }

  const tabId = currentTab.id;

  screenshotBtn.disabled = true;
  exportFormat.disabled = true;
  fullPageCanvas = null;
  fullPageDimensions = null;

  setStatus("Preparing full-page capture...");

  let originalScroll = null;
  let captureSucceeded = false;
  let pngBlob = null;
  let tileCount = 0;
  const safeTitle = (currentTab.title || "page")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 100);

  try {
    // STEP 1: Load lazy content, measure the page, find pinned elements.
    const page = await runInPage(tabId, qcPreparePage);

    if (!page) throw new Error("Unable to prepare webpage.");

    originalScroll = page;

    // STEP 2: Tile positions.
    const { viewportWidth, viewportHeight } = page;
    const overlap = Math.min(120, Math.floor(viewportHeight * 0.15));
    const step = Math.max(200, viewportHeight - overlap);
    const rows = [0];

    for (let y = step; y < page.maxScroll; y += step) rows.push(y);
    if (page.maxScroll > 0) rows.push(page.maxScroll);

    const uniqueRows = [...new Set(rows)];
    const cols = [0];
    const hOverlap = Math.min(120, Math.floor(viewportWidth * 0.15));
    const hStep = Math.max(200, viewportWidth - hOverlap);

    for (let x = hStep; x < page.maxScrollX; x += hStep) cols.push(x);
    if (page.maxScrollX > 0) cols.push(page.maxScrollX);

    const uniqueCols = [...new Set(cols)];

    // STEP 3: Capture the visible part of the tab for each tile.
    // Chrome allows about 2 captures per second, so keep a gap between them.
    const shots = [];
    const total = uniqueRows.length * uniqueCols.length;
    let lastCapture = 0;

    for (let row = 0; row < uniqueRows.length; row++) {
      for (let column = 0; column < uniqueCols.length; column++) {
        const x = uniqueCols[column];
        const y = uniqueRows[row];

        setStatus(`Capturing section ${row * uniqueCols.length + column + 1} / ${total}...`);

        await runInPage(tabId, qcShowTile, [x, y, row === 0, page.maxScroll]);

        const gap = 650 - (Date.now() - lastCapture);
        if (gap > 0) await wait(gap);

        const dataUrl = await chrome.tabs.captureVisibleTab(currentTab.windowId, {
          format: "png",
        });
        lastCapture = Date.now();

        if (!dataUrl) throw new Error(`Capture failed at section ${shots.length + 1}.`);

        shots.push({ dataUrl, x, y });
      }
    }

    // STEP 4: Stitch the tiles into one canvas.
    setStatus("Stitching screenshots into one full-page image...");

    const bitmaps = [];

    for (const shot of shots) {
      bitmaps.push({
        bitmap: await createImageBitmap(dataUrlToBlob(shot.dataUrl)),
        x: shot.x,
        y: shot.y,
      });
    }

    const first = bitmaps[0].bitmap;
    // The tab picture includes the scrollbar; only the content area is used.
    const scaleX = first.width / page.innerWidth;
    const scaleY = first.height / page.innerHeight;

    let canvasScale = 1;
    const maxSide = 32000;
    const maxArea = 200e6;
    const fullW = page.width * scaleX;
    const fullH = page.height * scaleY;
    canvasScale = Math.min(1, maxSide / fullW, maxSide / fullH, Math.sqrt(maxArea / (fullW * fullH)));

    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(fullW * canvasScale);
    canvas.height = Math.ceil(fullH * canvasScale);

    const ctx = canvas.getContext("2d");

    if (!ctx) throw new Error("Unable to create screenshot canvas.");

    for (const item of bitmaps) {
      const nextX = uniqueCols.find((cx) => cx > item.x) ?? page.width;
      const nextY = uniqueRows.find((ry) => ry > item.y) ?? page.height;
      const visibleWidth = Math.min(nextX - item.x, viewportWidth);
      const visibleHeight = Math.min(nextY - item.y, viewportHeight);
      const sourceWidth = Math.min(item.bitmap.width, Math.ceil(visibleWidth * scaleX));
      const sourceHeight = Math.min(item.bitmap.height, Math.ceil(visibleHeight * scaleY));

      ctx.drawImage(
        item.bitmap,
        0,
        0,
        sourceWidth,
        sourceHeight,
        Math.round(item.x * scaleX * canvasScale),
        Math.round(item.y * scaleY * canvasScale),
        Math.round(visibleWidth * scaleX * canvasScale),
        Math.round(visibleHeight * scaleY * canvasScale),
      );

      item.bitmap.close();
    }

    // STEP 5: Export the stitched image.
    pngBlob = await new Promise((resolve) => {
      canvas.toBlob(resolve, "image/png");
    });

    if (!pngBlob) throw new Error("Unable to export stitched screenshot.");

    fullPageCanvas = canvas;
    fullPageDimensions = { width: page.width, height: page.height };
    tileCount = shots.length;
    captureSucceeded = true;
  } catch (error) {
    console.error("Full-page screenshot error:", error);

    setStatus(
      "Screenshot failed: " + (error.message || String(error)),
      "error",
    );
  } finally {
    // Show hidden elements again and put the page back where it was.
    if (originalScroll) {
      try {
        await runInPage(tabId, qcRestorePage, [
          originalScroll.originalX,
          originalScroll.originalY,
        ]);
      } catch (error) {
        console.warn("Restore failed:", error);
      }
    }

    if (!captureSucceeded) {
      exportFormat.disabled = false;
      screenshotBtn.disabled = false;
      updateCaptureButton();
    }
  }

  if (!captureSucceeded) return;

  try {
    const saved = [];

    if (selectedFormat === "png" || selectedFormat === "both") {
      setStatus("Saving full-page PNG...");
      await downloadBlob(pngBlob, `QC-Content/${safeTitle}_Fullpage.png`, false);
      saved.push("PNG");
    }

    if (selectedFormat === "pdf" || selectedFormat === "both") {
      setStatus("Building searchable PDF...");
      const pdfBlob = await buildSearchablePdfBlob();
      setStatus("Saving searchable PDF...");
      await downloadBlob(pdfBlob, `QC-Content/${safeTitle}_Searchable.pdf`, false);
      saved.push("PDF");
    }

    setStatus(
      `✓ Saved ${saved.join(" + ")} to Downloads/QC-Content. ` +
        `Drop the PDF into QC Toolkit — it already carries the page data.`,
      "success",
    );
  } catch (error) {
    console.error("Page export error:", error);
    setStatus(`Export failed: ${error.message || String(error)}`, "error");
  } finally {
  }
}

// One click does everything: collect → capture → build → save.
async function runAll() {
  if (isBusy) return;

  isBusy = true;
  screenshotBtn.disabled = true;
  document.body.classList.add("busy");

  try {
    if (await collectPage()) {
      await captureFullPageScreenshot();
    }
  } finally {
    isBusy = false;
    document.body.classList.remove("busy");
    exportFormat.disabled = false;
    screenshotBtn.disabled = false;
  }
}

screenshotBtn.addEventListener("click", runAll);

/* =========================================================
   PAGE COLLECTOR
   This function is injected into the active webpage.
========================================================= */

async function collectPageData() {
  const startedAt = new Date().toISOString();

  const originalScrollY = window.scrollY;
  const originalScrollX = window.scrollX;

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const normalizeText = (value) =>
    String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\s*\n\s*/g, " ")
      .trim();

  const isVisible = (element) => {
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

  const getPosition = (element) => {
    const rect = element.getBoundingClientRect();

    return {
      x: Math.round(rect.left + window.scrollX),
      y: Math.round(rect.top + window.scrollY),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  };

  const getRegion = (element) => {
    const region = element.closest(
      "main, article, nav, header, footer, aside, section",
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

  const getElementType = (element) => {
    const tag = element.tagName.toLowerCase();

    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "p") return "paragraph";
    if (tag === "a") return "link";

    if (tag === "button" || element.getAttribute("role") === "button") {
      return "button";
    }

    if (tag === "li") return "list-item";
    if (tag === "label") return "label";

    if (tag === "input" || tag === "textarea" || tag === "select") {
      return "form-control";
    }

    if (tag === "td" || tag === "th") return "table-cell";
    if (tag === "blockquote") return "blockquote";
    if (tag === "figcaption") return "caption";

    return "text-container";
  };

  const getElementText = (element) => {
    const tag = element.tagName.toLowerCase();

    if (tag === "input" || tag === "textarea") {
      return normalizeText(
        element.value ||
          element.getAttribute("placeholder") ||
          element.getAttribute("aria-label"),
      );
    }

    if (tag === "select") {
      return normalizeText(
        element.selectedOptions?.[0]?.textContent ||
          element.getAttribute("aria-label"),
      );
    }

    return normalizeText(
      element.innerText ||
        element.textContent ||
        element.getAttribute("aria-label") ||
        element.getAttribute("alt"),
    );
  };

  const getDirectText = (element) => {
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
    "action",
  ];

  const resolveUrl = (value) => {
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

  const getLinkDestination = (element) => {
    if (!(element instanceof Element)) return null;

    // 1. Inspect common URL attributes.
    for (const attribute of URL_ATTRIBUTES) {
      const value = element.getAttribute(attribute);
      const url = resolveUrl(value);

      if (url) {
        return {
          url,
          source: attribute,
        };
      }
    }

    // 2. Inspect a nested anchor.
    const nestedAnchor = element.querySelector("a[href]");

    if (nestedAnchor) {
      const url = resolveUrl(nestedAnchor.getAttribute("href"));

      if (url) {
        return {
          url,
          source: "nested-anchor",
        };
      }
    }

    // 3. Inspect inline onclick for an explicit URL.
    // Do not execute JavaScript or guess dynamic destinations.
    const onclick = element.getAttribute("onclick") || "";

    const urlMatch = onclick.match(
      /(?:location(?:\.href)?\s*=\s*|location\.assign\s*\(\s*|location\.replace\s*\(\s*|window\.open\s*\(\s*)["']([^"']+)["']/i,
    );

    if (urlMatch) {
      const url = resolveUrl(urlMatch[1]);

      if (url) {
        return {
          url,
          source: "onclick-url",
        };
      }
    }

    return null;
  };

  const getLinkKind = (element) => {
    const tag = element.tagName.toLowerCase();

    if (tag === "a" || tag === "area") {
      return "link";
    }

    if (tag === "button" || element.getAttribute("role") === "button") {
      return "button";
    }

    return "interactive-element";
  };

  /* -------------------------------------------------------
     1. Scroll through page to trigger lazy loading.
  ------------------------------------------------------- */

  const scrollStep = Math.max(500, Math.floor(window.innerHeight * 0.75));

  let previousHeight = 0;
  let stableHeightCount = 0;
  let scrollCount = 0;

  for (let y = 0; y < 100; y++) {
    window.scrollTo(0, y * scrollStep);

    await wait(180);

    const currentHeight = Math.max(
      document.body.scrollHeight,
      document.documentElement.scrollHeight,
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
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "p",
    "a",
    "button",
    "li",
    "label",
    "summary",
    "blockquote",
    "td",
    "th",
    "figcaption",
    "input",
    "textarea",
    "select",
    "[role='button']",
    "div",
    "span",
  ].join(",");

  const candidates = Array.from(document.body.querySelectorAll(selector));

  for (const element of candidates) {
    if (!isVisible(element)) continue;

    const tag = element.tagName.toLowerCase();

    if (["script", "style", "noscript", "template"].includes(tag)) {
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
          "h1,h2,h3,h4,h5,h6,p,a,button,li,label,summary,blockquote,td,th,figcaption",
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

    const key = [element.tagName, text, position.x, position.y].join("|");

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
        textAlign: style.textAlign,
      },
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
    "[data-target-url]",
  ].join(",");

  const linkCandidates = Array.from(
    document.body.querySelectorAll(linkSelector),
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

    const key = [destination.url, text, position.x, position.y].join("|");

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
      position,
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
      position: getPosition(img),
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

    const matches = [...background.matchAll(/url\(["']?(.*?)["']?\)/g)];

    for (const match of matches) {
      const src = resolveUrl(match[1]);

      if (!src || seenBackgrounds.has(src)) continue;

      seenBackgrounds.add(src);

      backgroundImages.push({
        src,
        tag: element.tagName.toLowerCase(),
        className: String(element.className || "").slice(0, 200),
        position: getPosition(element),
        region: getRegion(element),
      });
    }
  }

  /* -------------------------------------------------------
     6. Detect iframe information.
     Same-origin iframe text is collected separately.
  ------------------------------------------------------- */

  const iframes = Array.from(document.querySelectorAll("iframe"));

  const iframeData = [];

  for (const iframe of iframes) {
    const item = {
      src: iframe.src || "",
      position: getPosition(iframe),
      accessible: false,
      text: "",
    };

    try {
      const frameDocument = iframe.contentDocument;

      if (frameDocument?.body) {
        item.accessible = true;

        item.text = normalizeText(frameDocument.body.innerText || "");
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
    ["footer", "footer"],
  ];

  for (const [type, selector] of regionSelectors) {
    for (const element of document.querySelectorAll(selector)) {
      if (!isVisible(element)) continue;

      regions.push({
        type,
        position: getPosition(element),
        text: normalizeText(element.innerText || ""),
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

  const uniqueTextBlocks = new Set(textElements.map((item) => item.text)).size;

  return {
    schemaVersion: "1.2",

    collectedAt: startedAt,

    page: {
      title: document.title,
      url: location.href,

      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },

      document: {
        width: document.documentElement.scrollWidth,
        height: document.documentElement.scrollHeight,
      },
    },

    textContent: {
      fullText,
      elements: textElements,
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
      scrollPasses: scrollCount,
    },
  };
}

// ========================================
// SEARCHABLE PDF EXPORT
// ========================================

const PDF_PAGE_WIDTH_PT = 595.28;
const PDF_MAX_PAGE_PT = 14000;
const PDF_IMAGE_TILE_HEIGHT_PX = 2048;

let pdfFontsCache = null;

// Convert ArrayBuffer to Base64
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

// Load local Unicode fonts
async function loadPdfFonts() {
  if (pdfFontsCache) return pdfFontsCache;

  const regularUrl = chrome.runtime.getURL("fonts/NotoSans-Regular.ttf");

  const boldUrl = chrome.runtime.getURL("fonts/NotoSans-Bold.ttf");

  const [regularResponse, boldResponse] = await Promise.all([
    fetch(regularUrl),
    fetch(boldUrl),
  ]);

  if (!regularResponse.ok || !boldResponse.ok) {
    throw new Error("Could not load PDF font files.");
  }

  const [regularBuffer, boldBuffer] = await Promise.all([
    regularResponse.arrayBuffer(),
    boldResponse.arrayBuffer(),
  ]);

  pdfFontsCache = {
    regular: arrayBufferToBase64(regularBuffer),
    bold: arrayBufferToBase64(boldBuffer),
  };

  return pdfFontsCache;
}

// Packs the collected page data (gzip + base64) so it can travel inside the PDF itself.
// QC Toolkit reads it back, so one PDF is enough: picture, searchable text and the exact
// text / links / positions the JSON would have held.
const QC_PDF_DATA_PREFIX = "QCJSON1:";

async function packQcDataForPdf(data) {
  const json = JSON.stringify(data);

  if (typeof CompressionStream !== "function") {
    // Very old browser: store uncompressed (UTF-8 → base64).
    return "raw." + arrayBufferToBase64(new TextEncoder().encode(json).buffer);
  }

  const stream = new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();

  return "gz." + arrayBufferToBase64(buffer);
}

// Get text alignment
function getPdfAlignment(value) {
  if (value === "center") return "center";
  if (value === "right" || value === "end") return "right";
  return "left";
}

// Build the stitched page image with an invisible, searchable text layer.
async function buildSearchablePdfBlob() {
  if (!collectedData) {
    throw new Error("Collect page content before exporting a searchable PDF.");
  }

  if (!fullPageCanvas) {
    throw new Error("Capture the full page before exporting the PDF.");
  }

  if (!window.jspdf?.jsPDF) {
    throw new Error("jsPDF library is not loaded.");
  }

  const fonts = await loadPdfFonts();
  const { jsPDF } = window.jspdf;
  const elements = collectedData.textContent?.elements || [];
  const pageWidthPx = Math.max(1, Number(fullPageDimensions?.width));
  const pageHeightPx = Math.max(1, Number(fullPageDimensions?.height));
  const scale = Math.min(
    PDF_PAGE_WIDTH_PT / pageWidthPx,
    PDF_MAX_PAGE_PT / pageHeightPx,
  );
  const pdfWidthPt = pageWidthPx * scale;
  const pdfHeightPt = pageHeightPx * scale;
  const doc = new jsPDF({
    orientation: pdfWidthPt > pdfHeightPt ? "landscape" : "portrait",
    unit: "pt",
    format: [pdfWidthPt, pdfHeightPt],
    compress: true,
  });

  doc.addFileToVFS("NotoSans-Regular.ttf", fonts.regular);
  doc.addFont("NotoSans-Regular.ttf", "NotoSans", "normal");
  doc.addFileToVFS("NotoSans-Bold.ttf", fonts.bold);
  doc.addFont("NotoSans-Bold.ttf", "NotoSans", "bold");

  const sortedElements = [...elements].sort((a, b) => {
    const ay = Number(a.position?.y || 0);
    const by = Number(b.position?.y || 0);
    if (ay !== by) return ay - by;
    return Number(a.position?.x || 0) -
        Number(b.position?.x || 0);
  });

  for (
    let sourceY = 0;
    sourceY < fullPageCanvas.height;
    sourceY += PDF_IMAGE_TILE_HEIGHT_PX
  ) {
    const sourceTop = Math.max(0, sourceY - (sourceY > 0 ? 1 : 0));
    const sourceBottom = Math.min(
      fullPageCanvas.height,
      sourceY + PDF_IMAGE_TILE_HEIGHT_PX,
    );
    const sourceHeight = sourceBottom - sourceTop;
    const tileCanvas = document.createElement("canvas");
    tileCanvas.width = fullPageCanvas.width;
    tileCanvas.height = sourceHeight;

    const tileContext = tileCanvas.getContext("2d");
    if (!tileContext) {
      throw new Error("Unable to create a canvas for PDF image tiles.");
    }

    tileContext.drawImage(
      fullPageCanvas,
      0,
      sourceTop,
      fullPageCanvas.width,
      sourceHeight,
      0,
      0,
      fullPageCanvas.width,
      sourceHeight,
    );
    doc.addImage(
      tileCanvas.toDataURL("image/png"),
      "PNG",
      0,
      (sourceTop / fullPageCanvas.height) * pdfHeightPt,
      pdfWidthPt,
      (sourceHeight / fullPageCanvas.height) * pdfHeightPt,
    );
    tileCanvas.width = 0;
    tileCanvas.height = 0;
  }

  for (const element of sortedElements) {
    const text = String(element.text || "").trim();
    const position = element.position || {};
    const x = Number(position.x || 0);
    const y = Number(position.y || 0);
    const width = Number(position.width || 0);

    if (!text || width <= 0 || y < 0 || y >= pageHeightPx) {
      continue;
    }

    const style = element.style || {};
    const fontSizePx = parseFloat(style.fontSize) || 14;
    const fontSizePt = Math.max(1, fontSizePx * scale);
    const isBold =
      Number(style.fontWeight) >= 600 ||
      style.fontWeight === "bold";
    const alignment = getPdfAlignment(style.textAlign);
    const textX =
      (x + (alignment === "center" ? width / 2 : alignment === "right" ? width : 0)) *
      scale;

    doc.setFont("NotoSans", isBold ? "bold" : "normal");
    doc.setFontSize(fontSizePt);
    doc.text(text, textX, y * scale + fontSizePt * 0.85, {
      align: alignment,
      maxWidth: width * scale,
      lineHeightFactor: 1.15,
      renderingMode: "invisible",
    });
  }

  // Embed the collected data (see QC_PDF_DATA_PREFIX). Kept in the "keywords" field of the PDF info
  // dictionary: it is plain ASCII, survives every PDF reader, and QC Toolkit reads it with pdf.js.
  // Clickable links: a transparent hot-spot over each link / CTA, so the PDF keeps working URLs.
  const linkItems = [
    ...(collectedData.links || []).map((item) => ({
      url: item.url,
      position: item.position,
    })),
    ...elements.map((item) => ({ url: item.link, position: item.position })),
  ];
  const seenLinkAreas = new Set();

  for (const item of linkItems) {
    const url = String(item.url || "");
    const p = item.position || {};
    const w = Number(p.width || 0);
    const h = Number(p.height || 0);

    if (!/^https?:\/\//i.test(url) || w <= 0 || h <= 0) continue;

    const key = [url, p.x, p.y, w, h].join("|");
    if (seenLinkAreas.has(key)) continue;
    seenLinkAreas.add(key);

    if (Number(p.y) < 0 || Number(p.y) >= pageHeightPx) continue;

    doc.link(
      Number(p.x || 0) * scale,
      Number(p.y || 0) * scale,
      w * scale,
      h * scale,
      { url },
    );
  }

  const packed = await packQcDataForPdf(collectedData);

  doc.setProperties({
    title: collectedData.page?.title || "QC page capture",
    subject: "QC Page Content Collector " + chrome.runtime.getManifest().version,
    keywords: QC_PDF_DATA_PREFIX + packed,
  });

  return doc.output("blob");
}
