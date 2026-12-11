import express, { type Express } from "express";
import type { Address } from "viem";
import type { LocalAccount } from "viem/accounts";
import { paymentMiddleware } from "@x402/express";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { OriginVerifier } from "../src/facilitator/origin-verifier.js";
import { Catalog, createMerchantListingExtension, DEFAULT_TIMEOUT_SECONDS, EOA_SCHEME, IncentivEoaTxScheme, IncentivUserOpScheme, NETWORK, SCHEME } from "../src/index.js";

/**
 * The public origin the demo route is listed under. The catalog keeps only public https resources, and the merchant
 * signs listings for its configured origin alone, so the route is served on localhost but declared here.
 */
export const MERCHANT_ORIGIN = "https://weather.example.com";

/**
 * The facilitator's catalog for a run. Nothing serves `/.well-known/x402-incentiv` or `/.well-known/x402` on the demo origin, so the catalog's
 * origin check confirms the merchant there and nowhere else; the unit tests cover the real check.
 */
export function demoCatalog(payTo: Address): Catalog {
  const catalog = new Catalog();
  catalog.requireOriginControl(new OriginVerifier(undefined, async (origin) =>
    origin === MERCHANT_ORIGIN ? new Set([payTo.toLowerCase()]) : undefined,
  ));
  return catalog;
}

/**
 * A demo merchant: one paid, discoverable route that accepts either Incentiv scheme, built from stock x402 packages.
 * The merchant's key signs the route's listing, as a facilitator with discovery on requires.
 */
export function createMerchant(opts: { facilitatorUrl: string; merchant: LocalAccount; price?: string }): Express {
  const payTo = opts.merchant.address;
  const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: opts.facilitatorUrl }));
  server.register(NETWORK, new IncentivEoaTxScheme());
  server.register(NETWORK, new IncentivUserOpScheme());
  server.registerExtension(bazaarResourceServerExtension);
  server.registerExtension(createMerchantListingExtension(payTo, (data) => opts.merchant.signTypedData(data), MERCHANT_ORIGIN));
  const option = (scheme: string) => ({ scheme, network: NETWORK, payTo, price: opts.price ?? "$0.01", maxTimeoutSeconds: DEFAULT_TIMEOUT_SECONDS });
  const app = express();
  app.use(
    paymentMiddleware(
      {
        "GET /weather": {
          resource: `${MERCHANT_ORIGIN}/weather`,
          accepts: [option(EOA_SCHEME), option(SCHEME)],
          description: "Current weather in Kyiv",
          mimeType: "application/json",
          serviceName: "Incentiv Demo Weather",
          tags: ["weather", "demo"],
          extensions: {
            ...declareDiscoveryExtension({
              output: { example: { city: "Kyiv", tempC: 21 }, schema: { type: "object", properties: { city: { type: "string" }, tempC: { type: "number" } } } },
            }),
            "incentiv-listing": {},
          },
        },
      },
      server,
    ),
  );
  app.get("/weather", (_req, res) => res.json({ city: "Kyiv", tempC: 21 }));
  return app;
}
