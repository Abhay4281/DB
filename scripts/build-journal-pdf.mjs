// Renders docs/journal/JOURNAL.md to docs/journal/kvdb-journal.pdf using a local Chrome or Edge.
// Usage: pnpm journal:pdf   (set CHROME_PATH to override the browser location)
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { marked } from "marked";
import puppeteer from "puppeteer-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "docs/journal/JOURNAL.md");
const out = path.join(root, "docs/journal/kvdb-journal.pdf");

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  const found = candidates.find((p) => p && existsSync(p));
  if (!found) throw new Error("No Chrome/Edge found. Set CHROME_PATH.");
  return found;
}

function splitFrontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = Object.fromEntries(
    m[1].split(/\r?\n/).map((line) => {
      const i = line.indexOf(":");
      return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
    }),
  );
  return { meta, body: text.slice(m[0].length) };
}

/**
 * The page is loaded with setContent, which has no base URL, so a relative <img src> would not
 * load. Local images (relative to docs/journal) are inlined as data URIs instead.
 */
function inlineImages(html) {
  const dir = path.dirname(src);
  return html.replace(/<img src="(?!https?:|data:)([^"]+)"/g, (_, file) => {
    const bytes = readFileSync(path.join(dir, decodeURI(file)));
    const type = file.endsWith(".png") ? "image/png" : "image/jpeg";
    return `<img src="data:${type};base64,${bytes.toString("base64")}"`;
  });
}

const escapeHtml = (s) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const { meta, body } = splitFrontMatter(await readFile(src, "utf8"));
const updated = new Date().toLocaleDateString("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
});

const css = `
@page { size: A4; margin: 20mm 18mm 22mm 18mm; }
* { box-sizing: border-box; }
body { font-family: "Segoe UI", system-ui, -apple-system, Helvetica, Arial, sans-serif;
       font-size: 10.5pt; line-height: 1.5; color: #1f2328; }
h1 { font-size: 20pt; margin: 0 0 10pt; padding-bottom: 6pt; border-bottom: 2px solid #0b5cad; color: #0b2e59; }
h2 { font-size: 13.5pt; margin: 18pt 0 6pt; color: #0b2e59; break-after: avoid; }
h3 { font-size: 11.5pt; margin: 14pt 0 4pt; break-after: avoid; }
p, li { orphans: 3; widows: 3; }
ul, ol { padding-left: 18pt; }
li { margin: 2pt 0; }
code { font-family: "Cascadia Mono", Consolas, Menlo, monospace; font-size: 9pt;
       font-variant-ligatures: none; font-feature-settings: "calt" 0, "liga" 0;
       background: #f2f4f7; padding: 1px 4px; border-radius: 3px; }
pre { background: #f6f8fa; border: 1px solid #d8dee4; border-radius: 6px; padding: 8pt 10pt;
      font-size: 7.9pt; line-height: 1.4; white-space: pre-wrap; }
pre code { background: none; padding: 0; font-size: inherit; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0 12pt; font-size: 9.5pt; break-inside: auto; }
tr { break-inside: avoid; }
th, td { border: 1px solid #d0d7de; padding: 4pt 6pt; text-align: left; vertical-align: top; }
th { background: #eef3f9; }
tr:nth-child(even) td { background: #fafbfc; }
blockquote { margin: 8pt 0; padding: 4pt 12pt; border-left: 3px solid #0b5cad; color: #444; background: #f5f8fc; }
strong { color: #111; }
em { color: #3a4450; }
img { max-width: 100%; border: 1px solid #d0d7de; border-radius: 6px; margin: 6pt 0; }
.page-break { break-after: page; }
.cover { height: 250mm; display: flex; flex-direction: column; justify-content: center; break-after: page; }
.cover .title { font-size: 34pt; font-weight: 700; color: #0b2e59; margin: 0; }
.cover .subtitle { font-size: 15pt; color: #3a4450; margin: 8pt 0 28pt; }
.cover .meta { font-size: 10.5pt; color: #57606a; border-top: 2px solid #0b5cad; padding-top: 10pt; }
`;

const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>${escapeHtml(meta.title ?? "Journal")}</title><style>${css}</style></head><body>
<section class="cover">
  <p class="title">${escapeHtml(meta.title ?? "Project Journal")}</p>
  <p class="subtitle">${escapeHtml(meta.subtitle ?? "")}</p>
  <div class="meta">Last updated: ${updated}</div>
</section>
${inlineImages(marked.parse(body))}
</body></html>`;

const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true });
try {
  const page = await browser.newPage();
  await page.setContent(html, { waitUntil: "load" });
  await writeFile(
    out,
    await page.pdf({
      format: "A4",
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: `<div style="width:100%;font-size:8pt;color:#8c959f;padding:0 18mm;display:flex;justify-content:space-between;">
        <span>${escapeHtml(meta.title ?? "")}</span>
        <span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
      preferCSSPageSize: true,
    }),
  );
} finally {
  await browser.close();
}
console.log(`Wrote ${path.relative(root, out)}`);
