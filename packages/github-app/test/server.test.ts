import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createWebhookServer, verifyWebhookSignature } from "../src/server.js";

const SECRET = "test-webhook-secret-12345";

function signBody(body: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

function createMockOctokit(rawDiff: string, headFiles: Record<string, string>) {
  const createdReviews: unknown[] = [];
  const createdComments: unknown[] = [];
  const createdChecks: unknown[] = [];
  const updatedChecks: unknown[] = [];

  const octokit = {
    rest: {
      pulls: {
        get: vi.fn(async (params: { mediaType?: { format?: string } }) => {
          if (params.mediaType?.format === "diff") {
            return { data: rawDiff };
          }
          return {
            data: {
              base: { sha: "base111" },
              head: { sha: "head222" },
              draft: false,
              title: "Add user query",
            },
          };
        }),
        listReviewComments: vi.fn(async () => ({ data: [] })),
        createReview: vi.fn(async (payload: unknown) => {
          createdReviews.push(payload);
          return { data: { id: 901 } };
        }),
        createReviewComment: vi.fn(async () => ({ data: { id: 902 } })),
      },
      issues: {
        listComments: vi.fn(async () => ({ data: [] })),
        createComment: vi.fn(async (payload: unknown) => {
          createdComments.push(payload);
          return { data: { id: 801 } };
        }),
        updateComment: vi.fn(async () => ({ data: { id: 801 } })),
      },
      repos: {
        getContent: vi.fn(async (params: { path: string; ref?: string }) => {
          if (params.ref === "head222" && headFiles[params.path]) {
            return {
              data: {
                type: "file",
                size: headFiles[params.path]!.length,
                encoding: "base64",
                content: Buffer.from(headFiles[params.path]!, "utf8").toString(
                  "base64"
                ),
              },
            };
          }
          throw new Error("Not found");
        }),
      },
      git: {
        getTree: vi.fn(async () => ({
          data: {
            tree: Object.keys(headFiles).map((p) => ({ type: "blob", path: p })),
          },
        })),
      },
      checks: {
        create: vi.fn(async (payload: unknown) => {
          createdChecks.push(payload);
          return { data: { id: 701 } };
        }),
        update: vi.fn(async (payload: unknown) => {
          updatedChecks.push(payload);
          return { data: { id: 701 } };
        }),
      },
    },
  };

  return { octokit, createdReviews, createdComments, createdChecks, updatedChecks };
}

describe("GitHub App Webhook Server", () => {
  it("verifies HMAC-SHA256 webhook signatures with timing-safe comparison", () => {
    const body = '{"hello":"world"}';
    expect(verifyWebhookSignature(body, signBody(body), SECRET)).toBe(true);
    expect(verifyWebhookSignature(body, signBody(body, "wrong"), SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, "invalid-header", SECRET)).toBe(false);
    expect(verifyWebhookSignature(body, undefined, SECRET)).toBe(false);
  });

  it("enforces headers & HMAC signatures, deduplicates deliveries, and publishes non-blocking COMMENT reviews", async () => {
    const src = [
      "export function load(raw: string) {",
      "  return eval(raw);",
      "}",
    ].join("\n");
    const rawDiff = [
      "diff --git a/src/load.ts b/src/load.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/load.ts",
      "@@ -0,0 +1,3 @@",
      "+export function load(raw: string) {",
      "+  return eval(raw);",
      "+}",
    ].join("\n");

    const mock = createMockOctokit(rawDiff, { "src/load.ts": src });
    const getInstallationOctokit = vi.fn(async () => mock.octokit as never);

    const { app, queue } = createWebhookServer({
      webhookSecret: SECRET,
      getInstallationOctokit,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    // 1. Health endpoint
    const healthRes = await app.request("/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      ok: true,
      mode: "zero-token-deterministic",
    });

    // 2. Missing headers -> 400
    const missingRes = await app.request("/api/github/webhooks", {
      method: "POST",
      body: "{}",
    });
    expect(missingRes.status).toBe(400);

    // 3. Invalid signature -> 401
    const badSigRes = await app.request("/api/github/webhooks", {
      method: "POST",
      headers: {
        "x-hub-signature-256": "sha256=deadbeef",
        "x-github-delivery": "deliv-bad",
        "x-github-event": "ping",
      },
      body: "{}",
    });
    expect(badSigRes.status).toBe(401);

    // 4. Valid pull_request.opened -> immediate 202 Accepted
    const prPayload = JSON.stringify({
      action: "opened",
      number: 7,
      installation: { id: 42 },
      repository: { name: "demo", owner: { login: "Khazar451" } },
      pull_request: {
        number: 7,
        draft: false,
        base: { sha: "base111" },
        head: { sha: "head222" },
      },
    });

    const okRes = await app.request("/api/github/webhooks", {
      method: "POST",
      headers: {
        "x-hub-signature-256": signBody(prPayload),
        "x-github-delivery": "deliv-100",
        "x-github-event": "pull_request",
      },
      body: prPayload,
    });
    expect(okRes.status).toBe(202);

    // 5. Duplicate delivery ID -> 200 duplicate (not re-queued)
    const dupRes = await app.request("/api/github/webhooks", {
      method: "POST",
      headers: {
        "x-hub-signature-256": signBody(prPayload),
        "x-github-delivery": "deliv-100",
        "x-github-event": "pull_request",
      },
      body: prPayload,
    });
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toMatchObject({ status: "duplicate" });

    // Wait for async queue job to finish
    await queue.drain();

    expect(getInstallationOctokit).toHaveBeenCalledTimes(1);
    expect(mock.createdChecks).toHaveLength(1);
    expect(mock.updatedChecks).toHaveLength(1);
    expect(mock.createdComments).toHaveLength(1);
    expect(mock.createdReviews).toHaveLength(1);
    expect(mock.createdReviews[0]).toMatchObject({
      event: "COMMENT",
      pull_number: 7,
      commit_id: "head222",
    });
  });
});
