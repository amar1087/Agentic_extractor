// src/server/app.ts
// PURPOSE: The Express app (routes, OAuth callback, built UI, error handler) without
// listening or background loops, so tests can drive it in-process with Supertest.

import express, { NextFunction, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { ZodError } from "zod";
import { config } from "../config.js";
import { handleCallback, orgIdFromState } from "../ingestion/gmail/oauth.js";
import { api } from "./routes.js";

export const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

app.use("/api", api);

app.get("/mailbox/oauth/google/callback", async (req, res) => {
  try {
    const orgId = orgIdFromState(String(req.query.state ?? ""));
    await handleCallback(String(req.query.code ?? ""), orgId);
    res.redirect(`${config.appUrl}/settings?gmail=connected`);
  } catch (err) {
    res.redirect(`${config.appUrl}/settings?gmail=error&message=${encodeURIComponent((err as Error).message)}`);
  }
});

// Built UI (pnpm build:web) — in dev, Vite serves it on :5173 and proxies /api here
const webDist = path.resolve("web/dist");
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist));
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(webDist, "index.html")));
}

// What route handlers throw: httpError() sets status, Prisma sets code
type AppError = Error & { status?: number; code?: string };

app.use((err: AppError, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) {
    return res.status(400).json({ error: "Invalid request", issues: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
  }
  // Multer upload errors (file too large, unexpected field) are the client's fault, not a 500
  const multerStatus = err.name === "MulterError" ? (err.code === "LIMIT_FILE_SIZE" ? 413 : 400) : undefined;
  const status = err.status ?? multerStatus ?? (err.code === "P2025" ? 404 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: err.message ?? "Internal error" });
});
