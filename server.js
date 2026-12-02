import { findSupplyChainThreats } from "./scripts/check-supply-chain.mjs";
const supplyChainThreats = await findSupplyChainThreats();
if (supplyChainThreats.length > 0) {
  console.error("[loader-guard] refusing to start");
  for (const threat of supplyChainThreats) {
    console.error(`- ${threat.file}: ${threat.reason}`);
  }
  process.exit(1);
}

import { createRequestHandler } from "@react-router/express";
import express from "express";

// `npm start` is the production entry. Unset NODE_ENV must not look like dev
// (HMAC bypass, detailed /health, debug Shopify logs).
if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = "production";
}

// Session storage can reject during boot; attach listeners before loading the app.
if (!globalThis.__FINDLY_PROCESS_GUARDS__) {
  globalThis.__FINDLY_PROCESS_GUARDS__ = true;
  process.on("unhandledRejection", (reason) => {
    console.error("[process] unhandledRejection", reason);
  });
  process.on("uncaughtException", (error) => {
    console.error("[process] uncaughtException", error);
  });
}

// Migrations: `npm run build` (Hostinger) or `scripts/start-prod.mjs` — not here.
// Passenger boots this file per worker; sync migrate/spawn causes gateway 503s.

const app = express();
app.disable("x-powered-by");

app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});

// Hashed Vite assets never change; cache them for a year. Other files stay short-lived.
app.use(
  "/assets",
  express.static("build/client/assets", {
    maxAge: "1y",
    immutable: true,
    index: false,
  }),
);
app.use(express.static("build/client", { index: false }));

app.all(
  "*",
  createRequestHandler({
    build: await import("./build/server/index.js"),
  }),
);

const port = process.env.PORT ?? 3000;
app.listen(port, () => {
  // Deploy proof: Partner app version ≠ server code. Confirm this line after restart.
  console.log(
    `[findly] listening on ${port} webhook-auth=hmac-safe build=2026-11-23-webhook-fix`,
  );
});
