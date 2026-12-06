import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "@yoal/db";
import { buildPrincipal } from "./orgs.ts";
import { createCore } from "./index.ts";
import { LocalObjectStore } from "./object-store.ts";
import type { Core } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "yoal-source-"));
const opened = createDb({ path: ":memory:" });
const core: Core = createCore({
  db: opened.db,
  sqlite: opened.sqlite,
  version: "0.1.0",
  config: {
    dataDir: dir,
    platformOrigin: "https://control.test",
    contentDomain: "sites.test",
    objectStore: new LocalObjectStore(
      join(dir, "objects"),
      "https://control.test",
      "object-secret-123",
    ),
    masterKey: new Uint8Array(32).fill(7),
    siteCookieSecret: "site-cookie-secret-123",
    objectStoreSecret: "object-secret-123",
    desiredAgentVersion: "0.1.0",
    now: () => Date.now(),
  },
});

const owner = buildPrincipal({
  kind: "user",
  userId: "user_src",
  orgId: "org_src",
  role: "owner",
});

afterAll(() => {
  opened.sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(
  slug: string,
  files: Array<{ path: string; content: string; encoding: "utf8" }> = [
    { path: "index.html", content: "<h1>hello</h1>", encoding: "utf8" },
    { path: "assets/app.js", content: 'console.log("hi")', encoding: "utf8" },
    { path: "assets/site.css", content: "body{color:red}", encoding: "utf8" },
  ],
) {
  await core.projects.create(owner, {
    name: slug,
    slug,
    runtime: "static",
    placement: "edge",
    productionAccess: "public",
    previewAccess: "platform",
  });
  const project = core.projects.requireRow(owner, slug);
  const deployment = await core.uploads.deployInline(owner, project, files);
  return { project: core.projects.requireRow(owner, slug), deployment };
}

describe("source viewer service", () => {

  test("never serves paths outside the manifest, including .br twins", async () => {
    const { project } = await setup("source-guard");
    await expect(
      core.source.file(owner, project, undefined, "../secret"),
    ).rejects.toThrow("not found");
    await expect(
      core.source.file(owner, project, undefined, "index.html.br"),
    ).rejects.toThrow("not found");
  });
});
