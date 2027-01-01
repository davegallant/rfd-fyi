import { afterAll, describe, expect, it } from "vitest";
import { build } from "vite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const originalEnv = {
  VITE_UMAMI_URL: process.env.VITE_UMAMI_URL,
  VITE_UMAMI_WEBSITE_ID: process.env.VITE_UMAMI_WEBSITE_ID,
};
const outputDirs = [];

afterAll(() => {
  for (const dir of outputDirs) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function buildOutput(env = {}) {
  const outDir = mkdtempSync(join(tmpdir(), "rfd-umami-test-"));
  outputDirs.push(outDir);

  for (const key of Object.keys(originalEnv)) delete process.env[key];
  Object.assign(process.env, env);

  await build({
    configFile: resolve(root, "vite.config.mjs"),
    root,
    logLevel: "silent",
    build: { outDir, emptyOutDir: true },
  });

  return {
    html: readFileSync(join(outDir, "index.html"), "utf8"),
    headers: readFileSync(join(outDir, "_headers"), "utf8"),
  };
}

describe("Umami build configuration", () => {
  it("omits analytics and keeps the default CSP when both variables are unset", async () => {
    const output = await buildOutput();

    expect(output.html).not.toContain("umami");
    expect(output.headers).toContain("script-src 'self' 'unsafe-inline'; connect-src 'self';");
    expect(output.headers).not.toContain("analytics.example");
  });

  it("omits analytics when only the URL is set", async () => {
    const output = await buildOutput({ VITE_UMAMI_URL: "https://analytics.example/script.js" });

    expect(output.html).not.toContain("data-website-id");
    expect(output.headers).toContain("script-src 'self' 'unsafe-inline'; connect-src 'self';");
  });

  it("omits analytics when only the website ID is set", async () => {
    const output = await buildOutput({ VITE_UMAMI_WEBSITE_ID: "website-id" });

    expect(output.html).not.toContain("data-website-id");
    expect(output.headers).toContain("script-src 'self' 'unsafe-inline'; connect-src 'self';");
  });

  it("injects the script and adds only its HTTPS origin to the CSP", async () => {
    const output = await buildOutput({
      VITE_UMAMI_URL: "https://analytics.example/script.js?x=1",
      VITE_UMAMI_WEBSITE_ID: "website-id",
    });

    expect(output.html).toContain(
      '<script async defer src="https://analytics.example/script.js?x=1" data-website-id="website-id"></script>',
    );
    expect(output.headers).toContain(
      "script-src 'self' 'unsafe-inline' https://analytics.example; connect-src 'self' https://analytics.example;",
    );
    expect(output.headers).toContain("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;");
    expect(output.headers).toContain("font-src 'self' https://fonts.gstatic.com;");
    expect(output.headers).toContain("img-src 'self' data:");
    expect(output.headers).toContain("Referrer-Policy: strict-origin-when-cross-origin");
  });

  it.each(["not a url", "javascript:alert(1)", "file:///tmp/script.js"])(
    "rejects an invalid or non-HTTP(S) URL: %s",
    async (url) => {
      await expect(
        buildOutput({ VITE_UMAMI_URL: url, VITE_UMAMI_WEBSITE_ID: "website-id" }),
      ).rejects.toThrow(/VITE_UMAMI_URL/);
    },
  );

  it("escapes script URL and website ID attribute values", async () => {
    const output = await buildOutput({
      VITE_UMAMI_URL: 'https://analytics.example/script.js?x="quoted"&y=<tag>',
      VITE_UMAMI_WEBSITE_ID: 'id"&<tag>',
    });

    expect(output.html).toContain(
      'src="https://analytics.example/script.js?x=&quot;quoted&quot;&amp;y=&lt;tag&gt;"',
    );
    expect(output.html).toContain('data-website-id="id&quot;&amp;&lt;tag&gt;"');
  });
});
