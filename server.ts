import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { extractDocsAsMarkdown, ExtractionError, BakeResult } from "./extractor.js";

// ─── In-memory cache ──────────────────────────────────────────────────────────

const CACHE_TTL_MS = 5 * 60 * 1_000; // 5 minutes

interface CacheEntry {
  result: BakeResult;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

async function cachedExtract(url: string): Promise<BakeResult> {
  const entry = cache.get(url);
  if (entry && Date.now() < entry.expiresAt) {
    return entry.result;
  }
  const result = await extractDocsAsMarkdown(url);
  cache.set(url, { result, expiresAt: Date.now() + CACHE_TTL_MS });
  return result;
}

const server = new McpServer({
  name: "DocuBake",
  version: "1.0.0",
});

server.registerTool("bake_docs", {
  description: [
    "Fetches a developer documentation page and returns its core technical content",
    "as clean, token-optimized Markdown.",
    "",
    "All layout chrome (navbars, footers, sidebars, ads, scripts, tracking tags)",
    "is stripped before conversion, so only the meaningful prose and code reaches",
    "the model. Code blocks retain their original language hints (```typescript,",
    "```python, etc.) so syntax boundaries remain parseable.",
    "",
    "Use this tool whenever you need to read documentation at a URL without",
    "wasting context tokens on site scaffolding.",
    "",
    "Best suited for static HTML documentation pages — not JS-rendered SPAs or auth-gated content.",
  ].join("\n"),
  inputSchema: {
    url: z
      .string()
      .url("Must be a valid http or https URL.")
      .describe(
        'The full URL of the documentation page to bake, e.g. "https://react.dev/reference/react/useState".',
      ),
  },
}, async ({ url }) => {
  try {
    const result = await cachedExtract(url);
    const header = [
      "<!-- DocuBake result -->",
      `<!-- Source : ${result.url} -->`,
      `<!-- Title  : ${result.title} -->`,
      `<!-- Words  : ${result.wordCount.toLocaleString()} -->`,
      "",
    ].join("\n");

    return {
      content: [
        {
          type: "text",
          text: header + result.markdown,
        },
      ],
    };
  } catch (err) {
    if (err instanceof ExtractionError) {
      return {
        content: [
          {
            type: "text",
            text: `DocuBake extraction failed: ${err.message}`,
          },
        ],
        isError: true,
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: "text",
          text: `DocuBake encountered an unexpected error: ${message}`,
        },
      ],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();

async function main(): Promise<void> {
  await server.connect(transport);
}

main().catch((error) => {
  console.error("DocuBake server failed to start:", error);
  process.exit(1);
});
