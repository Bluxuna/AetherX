/* global console, document, performance */ // document/performance run inside page.evaluate (browser).
import { chromium } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Use the repository's existing pinned Playwright installation; no new packages.
const directory = dirname(fileURLToPath(import.meta.url));
const pdfPath = join(directory, "AetherX-Hackathon-Pitch-Deck.pdf");
const previewDirectory = join(directory, "previews");
await mkdir(previewDirectory, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 820 }, deviceScaleFactor: 1 });
  // All slide content is local. Prevent accidental external resource requests.
  await page.route(/^https?:\/\//, (route) => route.abort());
  await page.goto(pathToFileURL(join(directory, "aetherx-pitch-deck.html")).href);
  await page.evaluate(() => document.fonts.ready);
  const audit = await page.evaluate(() => {
    const slides = [...document.querySelectorAll(".slide")];
    const problems = [];
    for (const [index, slide] of slides.entries()) {
      const bounds = slide.getBoundingClientRect();
      for (const element of slide.querySelectorAll("h1,h2,h3,p,.strip,.card,.footer,.node,.dashboard,.database,.team")) {
        const box = element.getBoundingClientRect();
        if (box.left < bounds.left - 1 || box.right > bounds.right + 1 ||
            box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1) {
          problems.push({ slide: index + 1, kind: "outside-slide", text: element.textContent.trim().slice(0, 100) });
        }
        // Text ink may extend beyond its line box without being clipped. Check
        // actual containers, not natural-height headings or inline link text.
        if (element.matches(".strip,.card,.node,.dashboard,.database,.team") &&
            (element.scrollWidth > element.clientWidth + 2 || element.scrollHeight > element.clientHeight + 2)) {
          problems.push({ slide: index + 1, kind: "overflow", text: element.textContent.trim().slice(0, 100) });
        }
      }
      const footer = slide.querySelector(".footer").getBoundingClientRect();
      for (const child of slide.children) {
        if (child.matches(".footer,.top,.connections")) continue;
        const box = child.getBoundingClientRect();
        if (box.bottom > footer.top - 8) {
          problems.push({ slide: index + 1, kind: "footer-overlap", text: child.textContent.trim().slice(0, 100) });
        }
      }
    }
    return { slides: slides.length, problems, externalResources: performance.getEntriesByType("resource").filter((entry) => /^https?:/.test(entry.name)).length };
  });
  await writeFile(join(directory, "layout-audit.json"), `${JSON.stringify(audit, null, 2)}\n`);
  if (audit.problems.length || audit.externalResources) throw new Error(`Layout audit failed: ${JSON.stringify(audit)}`);
  for (let index = 0; index < audit.slides; index++) {
    await page.locator(".slide").nth(index).screenshot({ path: join(previewDirectory, `slide-${String(index + 1).padStart(2, "0")}.png`) });
  }
  await page.pdf({ path: pdfPath, printBackground: true, preferCSSPageSize: true, tagged: true });
  await page.setContent(`<html><body style="margin:0;padding:20px;background:#252b3b;color:white;font:13px sans-serif;display:grid;grid-template-columns:repeat(4,320px);gap:16px">${
    Array.from({ length: audit.slides }, (_, index) =>
      `<div><img style="width:320px;display:block" src="${pathToFileURL(join(previewDirectory, `slide-${String(index + 1).padStart(2, "0")}.png`)).href}"><p style="margin:6px 0">Slide ${index + 1}${index >= 12 ? " · Appendix" : ""}</p></div>`).join("")
  }</body></html>`);
  await page.evaluate(async () => Promise.all([...document.images].map((image) => image.decode())));
  await page.screenshot({ path: join(previewDirectory, "contact-sheet.png"), fullPage: true });
  console.log(JSON.stringify({ pdf: pdfPath, ...audit }));
} finally {
  await browser.close();
}
