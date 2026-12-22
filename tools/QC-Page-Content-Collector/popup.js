let collectedData = null;
let currentTab = null;
let fullPageCanvas = null;
let fullPageDimensions = null;

const pageTitle = document.getElementById("pageTitle");
const pageUrl = document.getElementById("pageUrl");
const collectBtn = document.getElementById("collectBtn");
const downloadBtn = document.getElementById("downloadBtn");
const statusBox = document.getElementById("status");
const resultsBox = document.getElementById("results");
const screenshotBtn = document.getElementById("screenshotBtn");
const exportFormat = document.getElementById("exportFormat");

function updateCaptureButton() {
  screenshotBtn.disabled =
    exportFormat.value !== "png" && !collectedData;
}

exportFormat.addEventListener("change", updateCaptureButton);

function setStatus(message, type = "") {
  statusBox.textContent = message;
  statusBox.className = "status " + type;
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

collectBtn.addEventListener("click", async () => {
  if (!currentTab?.id) return;

  collectBtn.disabled = true;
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
      `${result.statistics.iframeCount} iframe(s) detected.`;

    resultsBox.classList.remove("hidden");
    downloadBtn.disabled = false;
    updateCaptureButton();
    setStatus(
      "Collection completed. Capture the page to enable searchable PDF export.",
      "success",
    );
  } catch (error) {
    console.error(error);

    setStatus(
      "Collection failed: " + (error.message || String(error)),
      "error",
    );
  } finally {
    collectBtn.disabled = false;
    updateCaptureButton();
  }
});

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
      saveAs: true,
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
      { url, filename, saveAs },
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

async function captureFullPageScreenshot() {
  if (!currentTab?.id) return;

  const selectedFormat = exportFormat.value;

  if (selectedFormat !== "png" && !collectedData) {
    setStatus("Collect page content before exporting a searchable PDF.", "error");
    updateCaptureButton();
    return;
  }

  const target = { tabId: currentTab.id };

  screenshotBtn.disabled = true;
  collectBtn.disabled = true;
  exportFormat.disabled = true;
  fullPageCanvas = null;
  fullPageDimensions = null;

  setStatus("Preparing full-page capture...");

  let attached = false;
  let originalScroll = null;
  let restorePage = false;
  let captureSucceeded = false;
  let pngBlob = null;
  let tileCount = 0;
  const safeTitle = (currentTab.title || "page")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 100);

  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;

    await chrome.debugger.sendCommand(target, "Page.enable");

    // STEP 1: Prepare page and trigger lazy loading.
    const prepared = await chrome.debugger.sendCommand(
      target,
      "Runtime.evaluate",
      {
        expression: `
          (async () => {
            const wait = ms =>
              new Promise(resolve => setTimeout(resolve, ms));

            const originalX = window.scrollX;
            const originalY = window.scrollY;

            // Disable smooth scrolling temporarily.
            const smoothStyle = document.createElement("style");
            smoothStyle.id = "qc-fullpage-style";
            smoothStyle.textContent = "* { scroll-behavior: auto !important; }";
            document.documentElement.appendChild(smoothStyle);

            // Hide fixed and sticky elements to avoid repeated headers.
            const hiddenElements = [];

            document.querySelectorAll("*").forEach(el => {
              const position = getComputedStyle(el).position;

              if (
                (position === "fixed" || position === "sticky") &&
                el !== document.body &&
                el !== document.documentElement
              ) {
                hiddenElements.push({
                  el,
                  visibility: el.style.getPropertyValue("visibility"),
                  priority: el.style.getPropertyPriority("visibility")
                });

                el.style.setProperty(
                  "visibility",
                  "hidden",
                  "important"
                );
              }
            });
            window.__qcFullPageCaptureState = { hiddenElements };

            // Scroll down to trigger lazy-loaded content.
            let lastHeight = 0;
            let stable = 0;

            for (let i = 0; i < 500; i++) {
              const height = Math.max(
                document.body.scrollHeight,
                document.documentElement.scrollHeight
              );

              const step = Math.max(
                300,
                Math.floor(window.innerHeight * 0.7)
              );

              window.scrollTo(0, Math.min(
                i * step,
                Math.max(0, height - window.innerHeight)
              ));

              await wait(250);

              const newHeight = Math.max(
                document.body.scrollHeight,
                document.documentElement.scrollHeight
              );

              stable = newHeight === lastHeight
                ? stable + 1
                : 0;

              lastHeight = newHeight;

              if (
                window.scrollY + window.innerHeight >= newHeight - 5 &&
                stable >= 3
              ) {
                break;
              }
            }

            await wait(800);

            // Recalculate dimensions after lazy loading.
            const docWidth = Math.max(
              document.documentElement.scrollWidth,
              document.body.scrollWidth
            );

            const docHeight = Math.max(
              document.documentElement.scrollHeight,
              document.body.scrollHeight
            );

            return {
              originalX,
              originalY,
              width: docWidth,
              height: docHeight,
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
              maxScrollX: Math.max(0, docWidth - window.innerWidth),
              maxScroll: Math.max(
                0,
                docHeight - window.innerHeight
              )
            };
          })()
        `,
        awaitPromise: true,
        returnByValue: true,
      },
    );

    const page = prepared.result?.value;

    if (!page) {
      throw new Error("Unable to prepare webpage.");
    }

    originalScroll = page;
    restorePage = true;

    // STEP 2: Calculate screenshot positions.
    const viewportHeight = page.viewportHeight;
    const viewportWidth = page.viewportWidth;

    const overlap = Math.min(120, Math.floor(viewportHeight * 0.15));

    const step = Math.max(200, viewportHeight - overlap);

    const positions = [0];

    for (let y = step; y < page.maxScroll; y += step) {
      positions.push(y);
    }

    // Always capture the exact bottom position.
    if (page.maxScroll > 0) {
      positions.push(page.maxScroll);
    }

    const uniquePositions = [...new Set(positions)];
    const horizontalPositions = [0];
    const horizontalOverlap = Math.min(120, Math.floor(viewportWidth * 0.15));
    const horizontalStep = Math.max(200, viewportWidth - horizontalOverlap);

    for (let x = horizontalStep; x < page.maxScrollX; x += horizontalStep) {
      horizontalPositions.push(x);
    }

    if (page.maxScrollX > 0) {
      horizontalPositions.push(page.maxScrollX);
    }

    const uniqueHorizontalPositions = [...new Set(horizontalPositions)];

    // STEP 3: Capture individual viewport screenshots.
    const screenshots = [];

    for (let row = 0; row < uniquePositions.length; row++) {
      const y = uniquePositions[row];

      for (let column = 0; column < uniqueHorizontalPositions.length; column++) {
        const x = uniqueHorizontalPositions[column];
        const section = row * uniqueHorizontalPositions.length + column + 1;
        const sectionCount =
          uniquePositions.length * uniqueHorizontalPositions.length;

        setStatus(`Capturing section ${section} / ${sectionCount}...`);

        await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
          expression: `
            window.scrollTo(${x}, ${y});
            new Promise(resolve => requestAnimationFrame(() =>
              requestAnimationFrame(resolve)
            ));
          `,
          awaitPromise: true,
        });

        await new Promise((resolve) => setTimeout(resolve, 300));

        const shot = await chrome.debugger.sendCommand(
          target,
          "Page.captureScreenshot",
          {
            format: "png",
            fromSurface: true,
            captureBeyondViewport: false,
          },
        );

        if (!shot.data) {
          throw new Error(`Capture failed at section ${section}.`);
        }

        screenshots.push({
          data: shot.data,
          x,
          y,
        });
      }
    }

    // STEP 4: Stitch all screenshots into one canvas.
    setStatus("Stitching screenshots into one full-page image...");

    const bitmaps = [];

    for (const shot of screenshots) {
      const binary = atob(shot.data);
      const bytes = new Uint8Array(binary.length);

      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }

      const blob = new Blob([bytes], {
        type: "image/png",
      });

      bitmaps.push({
        bitmap: await createImageBitmap(blob),
        x: shot.x,
        y: shot.y,
      });
    }

    const first = bitmaps[0].bitmap;

    const scaleX = first.width / viewportWidth;
    const scaleY = first.height / viewportHeight;

    const canvas = document.createElement("canvas");

    canvas.width = Math.ceil(page.width * scaleX);
    canvas.height = Math.ceil(page.height * scaleY);

    const ctx = canvas.getContext("2d");

    if (!ctx) {
      throw new Error("Unable to create screenshot canvas.");
    }

    // Draw only non-overlapping tile regions.
    for (const item of bitmaps) {
      const nextX =
        uniqueHorizontalPositions.find((x) => x > item.x) ?? page.width;
      const nextY =
        uniquePositions.find((y) => y > item.y) ?? page.height;
      const visibleWidth = Math.min(nextX - item.x, viewportWidth);
      const visibleHeight = Math.min(nextY - item.y, viewportHeight);
      const sourceWidth = Math.min(
        item.bitmap.width,
        Math.ceil(visibleWidth * scaleX),
      );
      const sourceHeight = Math.min(
        item.bitmap.height,
        Math.ceil(visibleHeight * scaleY),
      );

      ctx.drawImage(
        item.bitmap,
        0,
        0,
        sourceWidth,
        sourceHeight,
        Math.round(item.x * scaleX),
        Math.round(item.y * scaleY),
        Math.round(visibleWidth * scaleX),
        Math.round(visibleHeight * scaleY),
      );

      item.bitmap.close();
    }

    // STEP 5: Export stitched image.
    pngBlob = await new Promise((resolve) => {
      canvas.toBlob(resolve, "image/png");
    });

    if (!pngBlob) {
      throw new Error("Unable to export stitched screenshot.");
    }

    fullPageCanvas = canvas;
    fullPageDimensions = {
      width: page.width,
      height: page.height,
    };
    tileCount = screenshots.length;
    captureSucceeded = true;
  } catch (error) {
    console.error("Full-page screenshot error:", error);

    setStatus(
      "Screenshot failed: " + (error.message || String(error)),
      "error",
    );
  } finally {
    // Restore original scroll position and hidden elements.
    if (attached && restorePage && originalScroll) {
      try {
        await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
          expression: `
              (() => {
                const state = window.__qcFullPageCaptureState;

                for (const item of state?.hiddenElements || []) {
                  if (item.visibility) {
                    item.el.style.setProperty(
                      "visibility",
                      item.visibility,
                      item.priority
                    );
                  } else {
                    item.el.style.removeProperty("visibility");
                  }
                }

                delete window.__qcFullPageCaptureState;

                document.getElementById(
                  "qc-fullpage-style"
                )?.remove();

                window.scrollTo(
                  ${originalScroll.originalX},
                  ${originalScroll.originalY}
                );
              })();
            `,
        });
      } catch (error) {
        console.warn("Restore failed:", error);
      }
    }

    if (attached) {
      try {
        await chrome.debugger.detach(target);
      } catch (error) {
        console.warn(error);
      }
    }

    if (!captureSucceeded) {
      exportFormat.disabled = false;
      screenshotBtn.disabled = false;
      collectBtn.disabled = false;
      updateCaptureButton();
    }
  }

  if (!captureSucceeded) return;

  try {
    if (selectedFormat === "png" || selectedFormat === "both") {
      setStatus("Saving full-page PNG...");
      await downloadBlob(
        pngBlob,
        `QC-Content/${safeTitle}_Fullpage.png`,
        selectedFormat === "png",
      );
    }

    if (selectedFormat === "pdf" || selectedFormat === "both") {
      setStatus("Building searchable PDF...");
      const pdfBlob = await buildSearchablePdfBlob();
      await downloadBlob(
        pdfBlob,
        `QC-Content/${safeTitle}_Searchable.pdf`,
        selectedFormat === "pdf",
      );
    }

    const formats =
      selectedFormat === "both"
        ? "PNG and searchable PDF"
        : selectedFormat === "pdf"
          ? "Searchable PDF"
          : "Full-page PNG";
    setStatus(
      `${formats} exported. ${fullPageCanvas.width} × ${fullPageCanvas.height}px · ${tileCount} tiles.` +
        (selectedFormat !== "png" ? " The PDF also carries the page data, so QC Toolkit needs only this file." : ""),
      "success",
    );
  } catch (error) {
    console.error("Page export error:", error);
    setStatus(`Export failed: ${error.message || String(error)}`, "error");
  } finally {
    exportFormat.disabled = false;
    screenshotBtn.disabled = false;
    collectBtn.disabled = false;
    updateCaptureButton();
  }
}

screenshotBtn.addEventListener("click", captureFullPageScreenshot);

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
  const packed = await packQcDataForPdf(collectedData);

  doc.setProperties({
    title: collectedData.page?.title || "QC page capture",
    subject: "QC Page Content Collector " + chrome.runtime.getManifest().version,
    keywords: QC_PDF_DATA_PREFIX + packed,
  });

  return doc.output("blob");
}
