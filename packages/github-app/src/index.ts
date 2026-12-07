import * as fs from "node:fs";
import { serve } from "@hono/node-server";
import { App } from "@octokit/app";
import { Octokit } from "@octokit/rest";
import { createWebhookServer } from "./server.js";

function loadPrivateKey(): string {
  const inline = process.env.GITHUB_PRIVATE_KEY;
  if (inline) {
    return inline.replace(/\\n/g, "\n");
  }
  const keyPath = process.env.GITHUB_PRIVATE_KEY_PATH;
  if (keyPath) {
    return fs.readFileSync(keyPath, "utf8");
  }
  throw new Error(
    "Missing GITHUB_PRIVATE_KEY or GITHUB_PRIVATE_KEY_PATH environment variable."
  );
}

function main(): void {
  const appId = process.env.GITHUB_APP_ID;
  const webhookSecret = process.env.GITHUB_WEBHOOK_SECRET;
  const port = Number.parseInt(process.env.PORT ?? "3000", 10);

  if (!appId) {
    throw new Error("Missing GITHUB_APP_ID environment variable.");
  }
  if (!webhookSecret) {
    throw new Error("Missing GITHUB_WEBHOOK_SECRET environment variable.");
  }

  const privateKey = loadPrivateKey();

  const githubApp = new App({
    appId,
    privateKey,
    Octokit,
  });

  const { app, queue } = createWebhookServer({
    webhookSecret,
    getInstallationOctokit: async (installationId) => {
      const octokit = await githubApp.getInstallationOctokit(installationId);
      return octokit as unknown as Pick<Octokit, "rest">;
    },
  });

  const server = serve({ fetch: app.fetch, port }, (info) => {
    console.log(
      `[pr-review-bot] Zero-token GitHub App webhook server listening on http://0.0.0.0:${info.port}`
    );
  });

  const shutdown = async (signal: string) => {
    console.log(`[pr-review-bot] Received ${signal}, draining active jobs...`);
    server.close();
    await queue.drain();
    console.log("[pr-review-bot] Shutdown complete.");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main();
