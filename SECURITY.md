# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue.

Include what you found, how to reproduce it, and what an attacker could do with it. We aim to acknowledge reports within three working days.

## Scope

In scope:

- The `incentiv-eoa-tx` and `incentiv-userop` schemes: anything that lets a payment verify or settle when it should not, pay a different recipient or amount than quoted, settle twice, or be reported as a success to more than one request.
- The facilitator service: anything that lets a request bypass verification, exhaust the service, or read data it should not.

Out of scope:

- Contracts on Incentiv (EntryPoint, account factory, paymaster, TransferGate). Report those to the Incentiv team.
- Issues that need a payer's private key, or a facilitator run against the deployment guide's "exactly one instance" rule.

## Design notes for reviewers

- The facilitator holds no private key. It submits transactions and user operations that payers already signed.
- Expiry is enforced by the facilitator, not by the chain. A signed payment that was never settled stays valid on chain until its nonce is used.
- The facilitator's single-claimant guarantee (one payment, one served request) relies on claims kept in its persistent store (`/data`) and on in-memory in-flight tracking. It holds only for a single instance with persistent storage.
- Discovery is optional and off by default. When it is on, settling a USDC payment can publish listing details authorized by the payment recipient. The facilitator verifies an EIP-712 signature for an EOA or an ERC-1271 signature for a deployed account. These signatures authenticate the payment recipient's authorization. Verification reads only from the configured chain RPC. The resource origin separately confirms the recipient through its periodically checked HTTPS `/.well-known/x402-incentiv` document, or `/.well-known/x402` when the dedicated path answers `404`. Origin checks use a validated public IP, hostname TLS verification, these two fixed request paths, one deadline for both, and bounded responses without redirects. Only the origin's own answer over TLS removes listings: a DNS answer is not authenticated, so an empty or non-public one only fails the check. The catalog keeps at most 200 listings per registrable domain (the ICANN section of the Public Suffix List; an IPv4 address counts alone and an IPv6 address with its /48), across all hosts and payment recipients. Once the catalog or a domain is full, another recipient's listing gives up its place only after seven days without a settled payment, and a payment to oneself counts, so a party holds up to 200 listings for each quota key it controls for one small payment per listing a week; holding all 5,000 takes 25 keys, each a registered domain, an IPv4 address or an IPv6 /48. An operator override (`src/facilitator/discovery-config.ts`) raises the limit for one domain and recipient pair only, and only the routes that have both use the extra slots: confirming the domain takes its origin, and listing for the recipient takes its signature. The sites of a free hosting service such as `pages.dev` share one quota, so one tenant can hold all of it this way and keep the service's other sites out of the catalog; a merchant that needs a quota of its own lists on its own domain. A route refused for lack of room keeps what it was paid while it waits, up to 200 per recipient, 200 per domain and 2,000 in all. Once 2,000 wait, a new one paid at least as much as the least paid route of the domains with the most takes that route's place; a party can pay its own routes from another address, so it can push those domains down toward the count of its own. Treat listing content as untrusted input. The catalog only accepts `https` resources, refusing loopback, private, link-local, unique-local and unspecified IP literals as well as `localhost` and `.localhost`, `.local` and `.internal` names. Consumers fetching cataloged resources must still apply their own checks at request time, since a public name can resolve to a private or loopback IP address. The facilitator never compiles a listing's JSON schema, and rejects one that uses regular expressions (`pattern`, `patternProperties`) or references (`$ref`, `$id`, `$anchor`), since consumers that call the Bazaar SDK's default extraction would compile it. Consumers should still treat every served field, schemas included, as untrusted input.
- Errors from the chain, the bundler and libraries reach clients as one line with URLs removed, or as a generic message for unexpected errors. The facilitator's own validation messages are returned as written. Full errors go to the facilitator's log, with each URL cut to its host.
- Signing a listing takes a key that controls the payment recipient: the `payTo` address's own, or for a smart account any key its ERC-1271 check accepts, which for an Incentiv account controls its funds. A seller's server can put a listing proof valid for five minutes in a 402 response, so it needs online access to the signing key. Discovery puts no key on the facilitator, which only checks the signatures.
