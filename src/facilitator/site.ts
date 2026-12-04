import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import express, { Router } from "express";

/** The landing page and docs, as plain files. From both `src/facilitator` and `dist/facilitator` this is `<root>/site`. */
export const SITE_DIR = fileURLToPath(new URL("../../site", import.meta.url));

/** Where the retired self-host guide went: the deployment guide kept in the repository. */
const DEPLOY_GUIDE = "https://github.com/IncentivNetwork/incentiv-x402-public/blob/main/docs/DEPLOY.md";

/** How long a browser or proxy may keep any answer of the site. */
const MAX_AGE_MS = 5 * 60_000;

/** The policy that every answer of the site carries, pages and redirect alike. */
function setPolicy(res: ServerResponse): void {
  res.setHeader(
    "content-security-policy",
    "default-src 'none'; style-src 'self' https://api.fontshare.com; font-src https://cdn.fontshare.com; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
}

/**
 * Serves the landing page (`/`) and the docs (`/docs/...`) from `dir` and redirects the retired self-host guide.
 * It answers only GET and HEAD; any other request, and a GET for a missing file, falls through. It is mounted by
 * main.ts after the API routes, so the facilitator's own paths (`/supported`, `/verify`, `/settle`, `/health`,
 * `/discovery/*`) are never shadowed, and a library user of `createFacilitatorApp` gets no site unless they add it.
 *
 * The pages need no script, so the content security policy allows none. The only outside origin is Fontshare,
 * for the Clash Grotesk typeface that incentiv.io uses; without it the pages fall back to the system font. The
 * redirect carries the same policy and the same five-minute cache lifetime as the pages, so it sends no referrer
 * to GitHub and a browser does not keep it for good.
 */
export function siteRouter(dir: string = SITE_DIR): Router | undefined {
  if (!existsSync(dir)) return undefined;
  const router = Router();
  // Registered for every method, not with get(), which would make Express answer OPTIONS itself.
  router.all(["/docs/self-host", "/docs/self-host.html"], (req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    setPolicy(res);
    res.setHeader("cache-control", `public, max-age=${MAX_AGE_MS / 1000}`);
    res.redirect(301, DEPLOY_GUIDE);
  });
  router.use(
    express.static(dir, {
      index: "index.html",
      extensions: ["html"],
      dotfiles: "ignore",
      maxAge: MAX_AGE_MS,
      setHeaders: setPolicy,
    }),
  );
  return router;
}
