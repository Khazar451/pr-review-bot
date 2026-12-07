import { createHmac, timingSafeEqual } from "node:crypto";
import type { Octokit } from "@octokit/rest";
import { Hono } from "hono";
import {
  HANDLED_PR_ACTIONS,
  handlePullRequestEvent,
  type PullRequestHandlerLogger,
  type PullRequestWebhookPayload,
} from "./handlers/pull-request.js";
import { WebhookJobQueue } from "./queue.js";

/**
 * Verifies GitHub's `x-hub-signature-256` HMAC-SHA256 header against the exact
 * raw request body bytes using a timing-safe comparison.
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const providedHex = signatureHeader.slice("sha256=".length);
  const expectedHex = createHmac("sha256", secret)
    .update(rawBody, "utf8")
    .digest("hex");

  const providedBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

export interface CreateServerOptions {
  webhookSecret: string;
  getInstallationOctokit: (installationId: number) => Promise<Pick<Octokit, "rest">>;
  queue?: WebhookJobQueue;
  logger?: PullRequestHandlerLogger;
}

export function createWebhookServer(options: CreateServerOptions): {
  app: Hono;
  queue: WebhookJobQueue;
} {
  const logger = options.logger ?? console;
  const queue =
    options.queue ??
    new WebhookJobQueue({
      maxConcurrency: 4,
      onError: (deliveryId, err) => {
        logger.error(`Async webhook job failed (delivery=${deliveryId})`, err);
      },
    });

  const app = new Hono();

  app.get("/health", (c) => {
    return c.json({
      ok: true,
      mode: "zero-token-deterministic",
      queue: queue.getStats(),
    });
  });

  app.post("/api/github/webhooks", async (c) => {
    const signature = c.req.header("x-hub-signature-256");
    const deliveryId = c.req.header("x-github-delivery");
    const eventName = c.req.header("x-github-event");

    if (!signature || !deliveryId || !eventName) {
      return c.json(
        { error: "Missing required GitHub webhook headers" },
        400
      );
    }

    // CRITICAL: Capture exact raw text BEFORE any JSON parsing for HMAC check
    const rawBody = await c.req.text();
    if (!verifyWebhookSignature(rawBody, signature, options.webhookSecret)) {
      return c.json({ error: "Invalid webhook signature" }, 401);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return c.json({ error: "Malformed JSON payload" }, 400);
    }

    if (eventName === "ping") {
      return c.json({ status: "pong" }, 200);
    }

    if (eventName !== "pull_request") {
      return c.json({ status: "ignored", event: eventName }, 200);
    }

    const prPayload = payload as PullRequestWebhookPayload;
    if (!HANDLED_PR_ACTIONS.has(prPayload.action)) {
      return c.json(
        { status: "ignored", event: eventName, action: prPayload.action },
        200
      );
    }

    const installationId = prPayload.installation?.id;
    if (typeof installationId !== "number") {
      return c.json({ error: "Missing installation.id in webhook payload" }, 400);
    }

    const scheduled = queue.enqueue(deliveryId, async () => {
      const octokit = await options.getInstallationOctokit(installationId);
      await handlePullRequestEvent(octokit, prPayload, logger);
    });

    if (!scheduled) {
      return c.json({ status: "duplicate", deliveryId }, 200);
    }

    // Return 202 Accepted immediately so GitHub never times out (>10s)
    return c.json({ status: "accepted", deliveryId }, 202);
  });

  return { app, queue };
}
