/**
 * extractor.ts
 *
 * Core extraction engine for DocuBake.
 *
 * Pipeline:
 *   1. Fetch raw HTML for a target documentation URL (axios).
 *   2. Load it into cheerio and strip layout bloat (nav/footer/ads/scripts/etc).
 *   3. Isolate the main content region using a ranked selector strategy.
 *   4. Convert the remaining HTML to clean Markdown (turndown) with a custom
 *      rule that preserves code-block language hints (```ts, ```python, ...) so
 *      downstream LLMs can reliably parse syntax boundaries.
 */

import axios, { isAxiosError } from "axios";
import * as cheerio from "cheerio";
import type { AnyNode, Element as DomElement } from "domhandler";
import TurndownService from "turndown";

// ─── Public surface ───────────────────────────────────────────────────────────

/** A single Markdown bake result returned to the MCP tool layer. */
export interface BakeResult {
  url: string;
  title: string;
  markdown: string;
  wordCount: number;
}

/** Raised whenever fetching or extraction fails for a reason the caller should surface. */
export class ExtractionError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "ExtractionError";
  }
}

// ─── Selector lists ───────────────────────────────────────────────────────────

/** Elements that are pure layout/tracking bloat and carry no documentation value. */
const STRIP_SELECTORS = [
  // Structural chrome
  "nav", "footer", "header", "aside",
  // Non-renderable / non-content
  "script", "style", "noscript", "iframe", "form", "button",
  // ARIA landmarks that indicate non-content regions
  "[role='navigation']", "[role='banner']",
  "[role='contentinfo']", "[role='complementary']",
  // Common class/ID patterns across doc frameworks
  // (Docusaurus, MkDocs Material, ReadTheDocs, GitBook, Mintlify, Nextra, VitePress)
  ".sidebar", ".side-bar", ".ads", ".ad", ".advertisement",
  ".menu", ".navbar", ".nav", ".toc", ".table-of-contents",
  ".breadcrumb", ".breadcrumbs", ".cookie-banner", ".cookie-consent",
  ".newsletter-signup", ".social-share", ".edit-page-link",
  ".feedback-widget", ".search-box", ".announcement-bar",
  ".theme-toggle", ".skip-to-content", ".pagination",
  "#sidebar", "#nav", "#navbar", "#toc",
  "[aria-hidden='true']",
];

/** Candidate selectors for the "real" content region, evaluated in priority order. */
const MAIN_CONTENT_SELECTORS = [
  "main",
  "article",
  "[role='main']",
  "#main-content",
  "#content",
  ".main-content",
  ".markdown-body",       // GitHub-flavored docs
  ".theme-doc-markdown",  // Docusaurus
  ".md-content__inner",   // MkDocs Material
  ".document",            // Sphinx / ReadTheDocs
  ".docs-content",
  ".content",
  "body",
];

// ─── Constants ────────────────────────────────────────────────────────────────

const USER_AGENT =
  "Mozilla/5.0 (compatible; DocuBakeBot/1.0; +local-mcp-tool) AppleWebKit/537.36";

/** Shorthand → canonical language name map for fence annotations. */
const LANGUAGE_ALIASES: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  rb: "ruby",
  sh: "bash", shell: "bash", zsh: "bash",
  yml: "yaml",
  md: "markdown",
  "c++": "cpp",
  "c#": "csharp", cs: "csharp",
  golang: "go",
};

/** Bare language class names we recognize directly (e.g. class="python"). */
const KNOWN_LANGUAGES = new Set([
  "javascript", "typescript", "jsx", "tsx",
  "python", "bash", "shell", "json", "yaml", "html", "css", "scss",
  "go", "rust", "ruby", "java", "kotlin", "swift",
  "c", "cpp", "csharp", "php", "sql", "markdown",
  "dockerfile", "graphql", "toml", "ini", "diff",
  ...Object.keys(LANGUAGE_ALIASES),
]);

// ─── Language detection ───────────────────────────────────────────────────────

function normalizeLanguage(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return LANGUAGE_ALIASES[lower] ?? lower;
}

/**
 * Recovers a language hint from a DOM element using common documentation-site
 * conventions:
 *   - data-language / data-lang attributes  (custom themes)
 *   - class="language-ts" / class="lang-ts" (Prism.js, highlight.js, Docusaurus)
 *   - class="ts"                             (bare language class)
 *
 * Takes `HTMLElement` directly — Turndown's replacement callback always hands
 * us an HTMLElement, never a Document or DocumentFragment.
 */
function detectLanguage(...nodes: Array<HTMLElement | null>): string {
  for (const node of nodes) {
    if (!node) continue;

    const dataLang =
      node.getAttribute("data-language") ?? node.getAttribute("data-lang");
    if (dataLang) return normalizeLanguage(dataLang);

    const className = node.getAttribute("class") ?? "";

    const prefixed = className.match(/(?:language|lang)-([a-zA-Z0-9+#.-]+)/i);
    if (prefixed?.[1]) return normalizeLanguage(prefixed[1]);

    const bareClasses = className.split(/\s+/).filter(Boolean);
    for (const candidate of bareClasses) {
      const normalized = normalizeLanguage(candidate.replace(/^hljs-?/, ""));
      if (KNOWN_LANGUAGES.has(normalized)) return normalized;
    }
  }
  return "";
}

// ─── Turndown setup ───────────────────────────────────────────────────────────

/** Builds a configured TurndownService instance with DocuBake's custom rules. */
function createTurndownService(): TurndownService {
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    fence: "```",
    bulletListMarker: "-",
    emDelimiter: "_",
    strongDelimiter: "**",
    hr: "---",
    linkStyle: "inlined",
  });

  // Drop residual non-content tags that may survive inside content containers.
  // "svg" is not in HTMLElementTagNameMap, so we use a FilterFunction for it.
  turndown.remove(["script", "style", "noscript", "iframe", "button"]);
  turndown.remove((node: HTMLElement) => node.nodeName.toLowerCase() === "svg");

  // Replace the default fenced-code-block rule with one that recovers the
  // original language hint and emits it as a fence annotation, e.g. ```typescript.
  turndown.addRule("fencedCodeBlockWithLanguage", {
    filter: (node: HTMLElement) =>
      node.nodeName === "PRE" &&
      !!node.firstChild &&
      node.firstChild.nodeName === "CODE",

    replacement: (_content: string, node: HTMLElement) => {
      const codeNode = node.firstChild as HTMLElement;
      // Inspect <code> first, fall back to the enclosing <pre>.
      const language = detectLanguage(codeNode, node);

      // Use raw textContent rather than the already-converted `_content` string
      // so we don't introduce spurious Markdown escapes inside the code block.
      const code = (codeNode.textContent ?? "").replace(/\n$/, "");

      return `\n\n\`\`\`${language}\n${code}\n\`\`\`\n\n`;
    },
  });

  return turndown;
}

// ─── Fetch ────────────────────────────────────────────────────────────────────

/** Fetches raw HTML for a URL, translating network failures into ExtractionError. */
async function fetchHtml(targetUrl: string): Promise<string> {
  try {
    const response = await axios.get<string>(targetUrl, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      timeout: 15_000,
      maxRedirects: 5,
      responseType: "text",
      // Keep raw string — skip axios's automatic JSON parse.
      transformResponse: (data: string) => data,
      validateStatus: (status: number) => status >= 200 && status < 400,
    });
    return response.data;
  } catch (error) {
    if (isAxiosError(error)) {
      const status = error.response?.status;
      if (status) {
        throw new ExtractionError(
          `Failed to fetch ${targetUrl} — server responded with HTTP ${status}.`,
          error,
        );
      }
      if (error.code === "ECONNABORTED") {
        throw new ExtractionError(
          `Timed out while fetching ${targetUrl} (15 s limit).`,
          error,
        );
      }
      throw new ExtractionError(
        `Failed to fetch ${targetUrl} — ${error.message}.`,
        error,
      );
    }
    throw new ExtractionError(
      `Unexpected error while fetching ${targetUrl}.`,
      error,
    );
  }
}

// ─── HTML stripping & content selection ──────────────────────────────────────

/** Picks the best available "main content" cheerio element, falling back to <body>. */
function selectMainContent(
  $: cheerio.CheerioAPI,
): cheerio.Cheerio<AnyNode> {
  for (const selector of MAIN_CONTENT_SELECTORS) {
    const candidate = $(selector).first();
    if (candidate.length && candidate.text().trim().length > 100) {
      return candidate;
    }
  }
  console.warn(
    "[DocuBake] selectMainContent: no content selector exceeded the 100-char threshold — falling back to <body>.",
  );
  return $("body");
}

// ─── Public pipeline ──────────────────────────────────────────────────────────

/**
 * Fetches a documentation URL and converts its core content into clean,
 * token-optimized Markdown with code-block language hints preserved.
 */
export async function extractDocsAsMarkdown(targetUrl: string): Promise<BakeResult> {
  // ── 1. Validate URL ──────────────────────────────────────────────────────
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    throw new ExtractionError(`"${targetUrl}" is not a valid absolute URL.`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new ExtractionError(
      `Unsupported URL scheme "${parsedUrl.protocol}" — only http/https are allowed.`,
    );
  }

  // ── 2. Fetch ─────────────────────────────────────────────────────────────
  const html = await fetchHtml(targetUrl);

  // ── 3. Parse & extract title ─────────────────────────────────────────────
  const $ = cheerio.load(html);

  const title =
    $("title").first().text().trim() ||
    $("h1").first().text().trim() ||
    parsedUrl.hostname;

  // ── 4. Strip HTML comments (trackers, IE conditionals, build metadata) ───
  $("*")
    .contents()
    .filter((_: number, node: AnyNode) => node.type === "comment")
    .remove();

  // ── 5. Strip layout / tracking bloat ────────────────────────────────────
  for (const selector of STRIP_SELECTORS) {
    $(selector).remove();
  }

  // ── 6. Sanitise leftover attributes ─────────────────────────────────────
  // Remove style/event-handler attributes that add no semantic value.
  $("[style]").removeAttr("style");
  $("[onclick]").removeAttr("onclick");

  // Preserve class attributes ONLY on <pre>/<code> elements — they carry
  // the language hint DocuBake reads to annotate fenced code blocks.
  $("[class]").each((_: number, el: AnyNode) => {
    const domEl = el as DomElement;
    const tag = domEl.tagName?.toLowerCase();
    if (tag !== "pre" && tag !== "code") {
      $(domEl).removeAttr("class");
    }
  });

  // ── 7. Locate main content region ───────────────────────────────────────
  const main = selectMainContent($);
  const contentHtml = main.html() ?? "";

  if (!contentHtml.trim()) {
    throw new ExtractionError(
      `No extractable content remained at ${targetUrl} after stripping layout elements. ` +
        `The page may be JS-rendered (SPA) or protected by authentication.`,
    );
  }

  // ── 8. Convert to Markdown ───────────────────────────────────────────────
  const turndown = createTurndownService();
  let markdown = turndown.turndown(contentHtml);

  // Collapse 3+ consecutive blank lines left behind by stripped elements.
  markdown = markdown.replace(/\n{3,}/g, "\n\n").trim();

  if (!markdown) {
    throw new ExtractionError(
      `Markdown conversion produced empty output for ${targetUrl}.`,
    );
  }

  const wordCount = markdown
    .replace(/^#{1,6}\s+/gm, "")        // ATX headings (### ...)
    .replace(/^-{3,}\s*$/gm, "")        // setext hr / thematic break (---)
    .replace(/^`{3}[^\n]*\n?/gm, "")   // fenced code fence lines (``` ...)
    .split(/\s+/)
    .filter(Boolean).length;

  return { url: targetUrl, title, markdown, wordCount };
}
