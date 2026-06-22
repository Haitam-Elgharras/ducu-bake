import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { extractDocsAsMarkdown, ExtractionError } from "../extractor.js";

type TestServer = {
  close: () => Promise<void>;
  url: string;
};

async function withHtml(html: string): Promise<TestServer> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind test server");
  }

  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      }),
    url: `http://127.0.0.1:${address.port}`,
  };
}

test("extractDocsAsMarkdown strips layout chrome and preserves main prose", async () => {
  const page = await withHtml(`
    <html>
      <head><title>Docs Title</title></head>
      <body>
        <nav>Navigation noise</nav>
        <main>
          <h1>Getting Started</h1>
          <p>This page explains how to install the package and authenticate your client safely.</p>
          <p>Follow these instructions carefully to avoid common setup failures in development.</p>
        </main>
        <footer>Footer noise</footer>
      </body>
    </html>
  `);

  try {
    const result = await extractDocsAsMarkdown(page.url);
    assert.equal(result.title, "Docs Title");
    assert.match(result.markdown, /# Getting Started/);
    assert.match(result.markdown, /install the package/);
    assert.doesNotMatch(result.markdown, /Navigation noise/);
    assert.doesNotMatch(result.markdown, /Footer noise/);
  } finally {
    await page.close();
  }
});

test("extractDocsAsMarkdown preserves fenced code block language hints", async () => {
  const page = await withHtml(`
    <html>
      <body>
        <article>
          <h1>API</h1>
          <p>This article includes a TypeScript example with enough surrounding text to pass extraction.</p>
          <pre><code class="language-ts">const answer: number = 42;\nconsole.log(answer);\n</code></pre>
          <p>That code sample should stay fenced and tagged.</p>
        </article>
      </body>
    </html>
  `);

  try {
    const result = await extractDocsAsMarkdown(page.url);
    assert.match(result.markdown, /```typescript\nconst answer: number = 42;/);
    assert.doesNotMatch(result.markdown, /```ts\b/);
  } finally {
    await page.close();
  }
});

test("extractDocsAsMarkdown rejects unsupported URL schemes", async () => {
  await assert.rejects(
    () => extractDocsAsMarkdown("file:///tmp/doc.html"),
    (error: unknown) => {
      assert.ok(error instanceof ExtractionError);
      assert.match(error.message, /only http\/https are allowed/);
      return true;
    },
  );
});

