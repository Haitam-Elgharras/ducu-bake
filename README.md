# DocuBake 🔥

A local **Model Context Protocol (MCP) server** that fetches developer documentation pages and converts them into clean, token-optimized Markdown while stripping layout chrome so AI agents can read docs cheaply and accurately.

> [!WARNING]
> DocuBake fetches **raw HTML only**. Pages that render content exclusively via JavaScript (React SPAs, Next.js app-router pages, etc.) or that require authentication will return empty or near-empty results. See [Troubleshooting](#troubleshooting) below.

## What it does

1. **Fetches** a documentation URL
2. **Strips** navbars, footers, sidebars, ads, scripts, tracking tags, HTML comments
3. **Locates** the main content region using ranked selectors (works with Docusaurus, MkDocs, ReadTheDocs, GitBook, Mintlify, Nextra, VitePress, Sphinx, plain HTML)
4. **Converts** the clean HTML to Markdown via Turndown
5. **Preserves** fenced code block language hints (` ```typescript `, ` ```python `, etc.) so downstream LLMs parse syntax boundaries cleanly

---

## Project Layout

```
docubake/
├── extractor.ts       # Core pipeline: fetch → strip → Markdown
├── server.ts          # MCP server entrypoint over stdio
├── tests/
│   └── extractor.test.ts
├── dist/              # Compiled JS output (after npm run build)
├── package.json
└── tsconfig.json
```

---

## Quick Setup

```bash
# 1. Clone / download the project
cd docubake

# 2. Install dependencies
npm install

# 3. Build the TypeScript
npm run build

# 4. Run local tests
npm test

# 5. Wire into Claude Desktop or Cursor (see Configuration below)
```

---

## The `bake_docs` Tool

**Input:**

| Parameter | Type   | Required | Description                                  |
|-----------|--------|----------|----------------------------------------------|
| `url`     | string | ✅        | Full `http(s)://` URL of the documentation page |

**Output:** A Markdown string with a short metadata header comment. The `<!-- Words : N -->` header lets agents estimate token costs before processing the full content.

```markdown
<!-- DocuBake result -->
<!-- Source : https://docs.example.com/api/auth -->
<!-- Title  : Authentication - Example Docs -->
<!-- Words  : 1,243 -->

# Authentication

Install the SDK first:

```bash
npm install @example/sdk
```

...
```

---

## Configuration

### Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "docubake": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/docubake/dist/server.js"]
    }
  }
}
```

Replace `/ABSOLUTE/PATH/TO/docubake` with the real path on your machine.

### Cursor (`.cursor/mcp.json` in your home dir or project root)

```json
{
  "mcpServers": {
    "docubake": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/docubake/dist/server.js"]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.docubake]
command = "node"
args = ["/ABSOLUTE/PATH/TO/docubake/dist/server.js"]
```

If you want it available only for one workspace, keep the server block above and add the project trust entry separately:

```toml
[projects."/ABSOLUTE/PATH/TO/your/project"]
trust_level = "trusted"
```

### Claude Code (via CLI)

```bash
claude mcp add docubake -- node /ABSOLUTE/PATH/TO/docubake/dist/server.js
```

---

## Usage Examples

Once configured, ask Claude (or any MCP-aware agent):

> "Use bake_docs to read https://zod.dev and summarize the key APIs."

> "Read the React useState hook documentation at https://react.dev/reference/react/useState."

> "Fetch the FastMCP TypeScript getting-started page and show me how to add a tool."

---

## Limitations

- **JS-rendered / SPA pages** won't work — the server fetches raw HTML only. If a framework renders content exclusively client-side, the page will appear empty after stripping.
- **Auth-gated pages** (login walls, paid tier docs) will return a 403/401.
- **Rate limits** — some doc sites block frequent automated fetches. The built-in 15 s timeout and polite User-Agent string reduce this risk.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `ExtractionError: No extractable content remained…` | Page is JS-rendered (SPA) — raw HTML has no content nodes after stripping. | Use a browser-based fetcher or find a static mirror of the docs. |
| `ExtractionError: Failed to fetch … HTTP 401/403` | Page requires authentication or blocks bots. | Log in and copy the raw HTML manually, or use a docs API if available. |
| Result is mostly boilerplate / near-empty | Content selector fell back to `<body>` — check server stderr for the `[DocuBake] selectMainContent` warning. | Report the site URL as an issue so a targeted selector can be added. |
| Word count looks too low | Markdown syntax tokens were stripped before counting (by design). | The count reflects actual prose/code words, not raw characters. |

---

## Development

```bash
npm run build   # Compile TypeScript → dist/
npm test        # Build + run extractor tests
npm run watch   # Compile on every file change
```
