# @incentiv/x402

[x402](https://x402.org) payments on [Incentiv](https://incentiv.io) (`eip155:24101`), as plug-ins for the stock `@x402/*` packages, plus the facilitator service that verifies and settles them.

Sellers keep using `@x402/express`, `@x402/next` or `@x402/hono`. Buyers keep using `@x402/fetch` or `@x402/axios`. Each registers one Incentiv scheme.

| Scheme | Payer | Payment | Gas |
| --- | --- | --- | --- |
| `incentiv-eoa-tx` | A plain wallet (EOA) | A signed USDC transfer | Paid by the payer in CENT |
| `incentiv-userop` | An Incentiv smart account | A signed ERC-4337 user operation | Paid by the payer in USDC through the Unified Token Paymaster, or in CENT from the account |

The asset is USDC (`0x16e43840d8D79896A389a3De85aB0B0210C05685`, 6 decimals). The protocol details are in [docs/SPEC.md](docs/SPEC.md).

## Install

```bash
npm install @incentiv/x402
```

Node.js 22.18 or later.

## Sell: protect a route

```ts
import express from "express";
import { paymentMiddleware } from "@x402/express";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import { IncentivEoaTxScheme, IncentivUserOpScheme } from "@incentiv/x402";

const NETWORK = "eip155:24101" as const;
const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: process.env.FACILITATOR_URL }));
server.register(NETWORK, new IncentivEoaTxScheme());
server.register(NETWORK, new IncentivUserOpScheme());

const pay = (scheme: string) => ({ scheme, network: NETWORK, payTo: "0xYourIncentivAddress", price: "$0.01", maxTimeoutSeconds: 120 });

const app = express();
app.use(
  paymentMiddleware(
    {
      "GET /weather": {
        accepts: [pay("incentiv-eoa-tx"), pay("incentiv-userop")],
        description: "Current weather",
        mimeType: "application/json",
      },
    },
    server,
  ),
);
app.get("/weather", (_req, res) => res.json({ city: "Kyiv", tempC: 21 }));
app.listen(4021);
```

- Offer one or both schemes. A buyer pays with the first one it supports.
- `price` is in USD and is paid in USDC. `maxTimeoutSeconds` is capped at 300; 120 is a good default.
- The content is served only after payment settles. By default the handler can start before settlement. Set `extra: { paymentFlow: "upfront" }` on each payment option for routes that perform expensive work or have side effects. Upfront settlement charges before the handler starts and does not refund a later handler failure.
- `@x402/next` (`withX402`, `paymentProxy`) and `@x402/hono` (`paymentMiddleware`) take the same `server`.

### Be discoverable

Declare discovery info and sign it with the payment recipient. A facilitator with discovery on catalogs the route after a paid request carrying that signature. Publish an `application/json` document at `https://<resource-host>/.well-known/x402-incentiv` with `{"network":"eip155:24101","payTo":["<merchant-address>"]}`. If that path answers `404`, the facilitator reads the same document from `https://<resource-host>/.well-known/x402` instead, so a merchant whose `/.well-known/x402` already serves another directory's document can leave it as it is, and existing merchants that use it need no change. Only a `404` falls back: if your host answers a missing file with a `403` (common for storage buckets behind a CDN) or with an HTML page (a single-page app's catch-all route), publish the dedicated document or make that path answer `404`, or the check fails and your listings are hidden. The facilitator checks that the resource origin confirms the recipient before listing it and rechecks the document periodically, on port 443 and without following redirects. A `410` at the dedicated path removes all of the origin's listings as soon as the facilitator sees it. At a scheduled recheck, a valid document removes listings for recipients it omits. If the dedicated path returns `404`, a `404` or `410` at the shared path also removes the listings at that recheck. A failed check leaves any cached confirmation in place until it expires, then hides the listings until the origin confirms them again. Agents find verified listings through `/discovery/resources` and `/discovery/search`. Discovery is optional and off by default (`DISCOVERY=on` enables it). A facilitator that offers it lists `bazaar` and `incentiv-listing` under `extensions` in its `/supported` answer.

```ts
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { privateKeyToAccount } from "viem/accounts";
import { createMerchantListingExtension } from "@incentiv/x402";

// The key of the address the route is paid to: payTo is merchant.address in its payment options.
const merchant = privateKeyToAccount(process.env.PAY_TO_KEY as `0x${string}`);

server.registerExtension(bazaarResourceServerExtension);
server.registerExtension(createMerchantListingExtension(
  merchant.address,
  (data) => merchant.signTypedData(data),
  "https://weather.example.com",
));
// in the route config:
//   resource: "https://weather.example.com/weather",
//   serviceName: "Example Weather",
//   tags: ["weather"],
//   extensions: {
//     ...declareDiscoveryExtension({ output: { example: { city: "Kyiv", tempC: 21 } } }),
//     "incentiv-listing": {},
//   },
```

- The signing key must be on the server. An unpaid request can carry a listing proof for each payment option, valid for five minutes. The key is the `payTo` address's own; for a smart account it is any key its ERC-1271 `isValidSignature` accepts, which for an Incentiv account is a key that controls its funds. So receive the payments of discoverable routes at an address of their own and move the money out regularly, or keep the key in a KMS behind the signing function, which receives an AbortSignal as its second argument for cancellable signing. The extension waits up to 2 seconds and includes the signatures it received within that time. Each extension instance signs distinct quotes in payment-option order using up to 16 concurrent signing slots with no queue. A paid retry can proceed without waiting for the signer. If no proof can be issued, the 402 keeps the route's unsigned listing declaration when it fits. The dynamic pricing marker and signatures count toward the 8 KiB `PAYMENT-REQUIRED` header budget. Declare `incentiv-listing` after the route's other extensions: x402 runs their hooks in the order declared, and the size check sees only what the hooks before it have added.
- The extension signs only routes on the origin it is given: the public HTTPS origin, with no path. Set the route's `resource` to its public URL when the server sees another host or `http`, as it does behind a proxy that ends TLS.
- The facilitator takes a signature only from a clock at most 10 seconds ahead of its own, so keep the server's clock synced.
- A listing can also be refused for lack of room: the catalog holds at most 50 listings per payment recipient, 50 per domain (its subdomains, and the sites of a hosting service such as `pages.dev`, share them) and 2,000 in all. The facilitator's `EXTENSION-RESPONSES` header then says `rejected`, with a `rejectedReason` such as `no room for this domain`.

#### Dynamic prices

A route whose price depends on the request, such as transcription billed by audio duration, can keep a single catalog listing. Declare the listing with `declareMerchantListing({ pricing: "dynamic" })` instead of `"incentiv-listing": {}`. Each 402 still quotes the exact amount, the merchant signs that quote together with the opt-in, and each payment is verified and settled against its own quote. The catalog no longer treats a new amount as a competing version of the listing, scores the listing by the amounts actually paid, and marks it with `extensions["incentiv-listing"]` = `{"info":{"pricing":"dynamic"}}` so buyers know to request the route for their own input and pay the live 402. The listed amounts, one per payment scheme, are only the last quotes paid.

```ts
import type { HTTPRequestContext } from "@x402/core/http";
import { declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { EOA_SCHEME, SCHEME, declareMerchantListing } from "@incentiv/x402";

// audioSeconds measures the audio referenced in the parsed JSON body.
// x402 calls price once per scheme. Share one measurement within each request.
const quotes = new WeakMap<HTTPRequestContext, Promise<string>>();
function transcriptionPrice(context: HTTPRequestContext): Promise<string> {
  let price = quotes.get(context);
  if (!price) {
    price = (async () => {
      const seconds = await audioSeconds(context);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("Audio duration must be positive and finite");
      return `$${(Math.ceil(seconds) * 0.0001).toFixed(4)}`;
    })();
    quotes.set(context, price);
  }
  return price;
}

const transcribe = {
  resource: "https://api.speech.example/v1/transcribe",
  description: "Speech to text at $0.006 per minute of audio, billed per started second. The 402 quotes the exact amount.",
  accepts: [EOA_SCHEME, SCHEME].map((scheme) => ({
    scheme,
    network: NETWORK,
    payTo: merchant.address,
    maxTimeoutSeconds: 120,
    extra: { paymentFlow: "upfront" },
    price: transcriptionPrice,
  })),
  extensions: {
    ...declareDiscoveryExtension({
      bodyType: "json",
      input: { audioUrl: "https://media.example/talk.mp3" },
      output: { example: { text: "Hello and welcome." } },
    }),
    ...declareMerchantListing({ pricing: "dynamic" }),
  },
};
app.use(express.json());
app.use(paymentMiddleware({ "POST /v1/transcribe": transcribe }, server));
```

Pass `https://api.speech.example` as the origin to `createMerchantListingExtension` (see Be discoverable above), or the route's 402 carries no listing proof. The paid retry runs the calculation again, so use the same audio on both requests. Describe the pricing rule in the route's `description`, since the listed amount is only an example. Switching an existing listing between fixed and dynamic pricing is a new declaration, which competes with the old one like any other change.

## Buy: pay for a route

```ts
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";
import { IncentivEoaTxClientScheme } from "@incentiv/x402";

const client = new x402Client();
client.register("eip155:24101", new IncentivEoaTxClientScheme({ owner: privateKeyToAccount(process.env.PAYER_KEY as `0x${string}`) }));

const fetchWithPayment = wrapFetchWithPayment(fetch, client);
const res = await fetchWithPayment("https://api.example.com/weather");
```

To pay from a smart account instead, register `IncentivUserOpClientScheme`:

```ts
import { IncentivUserOpClientScheme } from "@incentiv/x402";

const scheme = new IncentivUserOpClientScheme({ owner, gas: "token" }); // gas: "token" (USDC, the default) or "native" (CENT)
client.register("eip155:24101", scheme);
console.log(await scheme.account()); // the smart account that pays
```

Both clients decode what they are about to sign and refuse anything that is not exactly the quoted payment. With `gas: "token"`, the smart-account client also refuses a gas fee above `maxGasFee` (USDC atomic units, default `250_000n`, 0.25 USDC), and refuses to pay gas in any token other than USDC. With `gas: "native"`, it refuses an operation that may cost more than `maxNativeGasCost` in CENT (wei, default 100 CENT, exported as `DEFAULT_MAX_NATIVE_GAS_COST`).

### Funding a payer

| Payer | Holds | Address |
| --- | --- | --- |
| EOA (`incentiv-eoa-tx`) | USDC for prices, CENT for gas | Your wallet address, the same on every chain |
| Smart account (`incentiv-userop`) | USDC for prices and, by default, gas | Derived from your key; it exists **only on Incentiv** |

**Fund the smart account on Incentiv only.** Its address has no contract on other chains, so funds sent to it on Ethereum or elsewhere cannot be moved by your key. To bridge in, set it as the recipient in the Incentiv Bridge.

An EOA can have one payment settling at a time, and cannot pay while it has a pending transaction. A smart account can have many payments in flight, because each uses its own nonce lane.

## Run the facilitator

```bash
docker build -t incentiv-x402-facilitator .
docker run -p 4020:4020 -v x402-data:/data incentiv-x402-facilitator
```

It serves `/supported`, `/verify`, `/settle` and `/health`, and with `DISCOVERY=on` also `/discovery/resources` and `/discovery/search`. It holds no private key. **Run exactly one instance, with persistent storage at `/data`.** Configuration, AWS notes and operations are in [docs/DEPLOY.md](docs/DEPLOY.md).

## Costs

The facilitator charges nothing. The buyer pays gas on top of the price, unlike `exact` on networks whose facilitators pay gas. On 2026-11-19, a payment cost about 2 CENT of gas from an EOA, or about 0.03 USDC through the paymaster, whose minimum is 0.026 USDC.

## Develop

| Command | Does |
| --- | --- |
| `npm test` | Unit tests. One test reads the live EntryPoint to check the user operation hash. |
| `npm run build` | Compiles `src` to `dist` |
| `npm run facilitator` | Runs the facilitator from source on `PORT` (default 4020) |
| `npm run keys` | Generates throwaway payer and merchant keys into the gitignored `.env.e2e` |
| `npm run where` | Shows the test addresses' balances on Incentiv and Ethereum |
| `npm run fund-smart-account [-- 0.5] [--dry]` | Moves USDC from the test EOA to its smart account on Incentiv |
| `npm run e2e` | Mainnet end-to-end test for `incentiv-eoa-tx`. Needs 0.10 USDC and 12 CENT at the test EOA. |
| `npm run e2e:userop` | The same for `incentiv-userop`. Needs 0.40 USDC at the test smart account. `E2E_GAS=cent` pays gas in CENT. |

The end-to-end tests spend real funds on mainnet; Incentiv has no testnet. `E2E_ONLY="paid request,replaying"` runs a subset.

## Limitations

- These are custom schemes. Clients without this package cannot pay, and stock `exact` clients do not recognise them. `exact` needs EIP-3009 or a working Permit2 proxy, and neither is available on Incentiv today; see the spec.
- Expiry is enforced by the facilitator, not the chain. A signed payment that is never settled stays valid on chain until its nonce is used.
- The facilitator's guarantees rely on in-memory state, so it must run as a single instance.

## Security

See [SECURITY.md](SECURITY.md). Report vulnerabilities privately.

## License

[MIT](LICENSE)
