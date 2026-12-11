# Deploying the Incentiv x402 facilitator

The facilitator verifies and settles x402 payments for the `incentiv-eoa-tx` and `incentiv-userop` schemes on Incentiv mainnet (`eip155:24101`). It holds no private key: it only submits transactions that payers already signed.

## Run exactly one instance

The facilitator keeps three things in memory: which payments are being settled, which payers are mid-payment, and which payer nonces are in use. Two instances would each believe they are the only claimant, and one payment could then be reported as a success twice. Run **one task or replica**, and restart it in place when it fails.

## Build and run

```bash
git clone https://github.com/IncentivNetwork/incentiv-x402-public
cd incentiv-x402-public
docker build -t incentiv-x402-facilitator .
docker run -p 4020:4020 -v x402-data:/data incentiv-x402-facilitator
```

## Configuration

All settings are environment variables. Defaults are Incentiv mainnet.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4020` | Listening port |
| `FACILITATOR_DATA_DIR` | `/data` in the Docker image, `./data` otherwise | Holds the settlement journal `settled.json` and, with discovery on, `catalog.json`; mount a persistent volume here |
| `INCENTIV_RPC_URL` | `https://rpc.incentiv.io` | Chain RPC; use a dedicated endpoint in production |
| `INCENTIV_BUNDLER_URL` | `https://bundler.incentiv.io` | ERC-4337 bundler, used by `incentiv-userop` |
| `TRUST_PROXY` | unset | Set to `1` behind one load balancer (an AWS ALB), so rate limits count real client addresses. The number of proxies, or their addresses (Express syntax); `true` is refused, because it would trust a forged `X-Forwarded-For`. IPv6 clients are counted per /64. |
| `VERIFY_PER_MINUTE` | `120` | Per-address limit on `/verify` |
| `SETTLE_PER_MINUTE` | `60` | Per-address limit on `/settle` |
| `DISCOVERY` | `off` | `on` enables Bazaar discovery: the catalog of paid resources, `/discovery/resources`, `/discovery/search` and the `bazaar` and `incentiv-listing` extensions in `/supported`. Unset or empty means `off`, as for every setting here; any other value stops startup. |
| `DISCOVERY_PER_MINUTE` | `120` | Per-address limit on `/discovery/resources` and `/discovery/search`, with discovery on |

## AWS notes

- **One task.** Use an ECS service with desired count 1, or a single EC2 instance. Do not autoscale it.
- **Persistent data (required).** Mount EFS (or an EBS volume) at `/data`. It holds settled payments, which are kept for seven days, and submission claims, which are written before submission and retained for up to seven days from the first attempt. It also holds active UserOperation history checkpoints and the discovery catalog when discovery is on. After a restart, a confirmed nonce advance starts a fresh grace period. Each update is appended to `settled.json` and synced to disk before it counts, and the file is compacted from time to time. If an append and its truncation or sync rollback both fail, no further append is allowed until a synced snapshot replaces the uncertain journal. Failed recovery snapshots are retried on later writes, so a transient storage failure does not require a process restart. On start the file and its directories are synced again before any claim in it is used. If the directory sync fails after a rewrite of the whole file, the previous state is written back; if that write fails too, a restart reads the file as the failed write left it, as if the facilitator had stopped right after that write. Without it, a payment whose settle timed out just before a restart is refused on retry (`already_settled`), so its payer is charged but not served, and, with discovery on, the catalog starts empty.
- **Settlement journal rollout.** The first successful write converts the old JSON file to the journal format. Keep the journal if an application rollback is needed and use a build that can replay it. A pre-journal binary cannot open the converted file, and an older backup may omit settlements recorded since the upgrade.
- **Upgrade permissions.** On Linux, a readable legacy JSON snapshot can start and migrate even when its mode is `0444`, provided its directory permits creating and atomically replacing files. Startup still syncs the legacy file and its directories before exposing claims. The first successful save replaces it with the journal; the journal must be writable by the facilitator for subsequent appends. Other platforms retain their writable-descriptor requirement for startup flushing. Check access using the facilitator's actual runtime identity when upgrading or installing restored data.
- **Damaged data files.** With discovery on, a `catalog.json` that cannot be read is moved aside and the catalog starts empty; paid requests rebuild it. A `settled.json` that cannot be read or synced stops startup on purpose: starting without it would forget which payments were already reported, and one payment could then serve two requests. A sync error names the directory that failed, on the volume or in the container's own filesystem: fix it and start again with the same file. An invalid complete journal line names its file, line number and whether it is the last complete line. Keep startup strict even for the last line: its position cannot prove that it was never synced or acknowledged. Do not discard it based only on an unclean stop. If the file is damaged, keep it, restore the latest backup of `/data` if there is one, and start again. Before startup, [prepare the backup without submission claims](#prepare-a-settlement-backup): a backup taken during settlement can hold a claim whose result was reported later, allowing that payment to be reported twice. If there is no backup, move the file aside and start: a payment settled before is then refused on retry (`already_settled`) rather than reported twice, so the payers of settles that were in flight are charged but not served.
- **Health check.** `GET /health` returns 200 when the RPC and the bundler both answer, and 503 otherwise. The image has a built-in container health check.
- **TLS and domain.** Terminate TLS at the load balancer and point `x402.incentiv.io` (or your chosen name) at it. Merchants set this URL as their facilitator.
- **Shutdown.** On SIGTERM it stops accepting requests and waits up to 70 seconds, because a settle can take up to 60 seconds from its chain checks to its answer, submission and a listing's signature and origin checks included. Set the ECS stop timeout to at least 75 seconds.
- **Logs.** One JSON line per event on stdout, with `time` and `event`. URLs in errors are cut to their host.

  | Event | When |
  | --- | --- |
  | `listening`, `shutdown`, `shutdown_in_progress`, `shutdown_forced` | Start (with `discovery`: `on` or `off`), stop, a repeated SIGTERM (ignored), a SIGINT after the first signal of either kind (forced stop) |
  | `settle` | Every settle: scheme, success, reason, transaction, payer, amount |
  | `payment_error` | The original error behind a refused payment (for example a provider error) |
  | `submit_unknown` | Submitting a payment got no answer (a lost connection, a timeout, a 5xx status, an internal error, a transient RPC answer such as a rate limit, or no answer within the settle window), or was refused while the payment may still land (a nonce refusal, a refused resend, its nonce is used or pending, the bundler still holds the operation, or the RPC or bundler cannot say). The claim is kept and the receipt decides; the merchant retries a `settle_timeout` with the same payload |
  | `settle_checks_timeout` | A settle's chain checks did not finish within the settle window; it answered `settle_timeout` and nothing was submitted in this attempt; an earlier submission may still land |
  | `submit_skipped` | The settle window or `validUntil` ran out between a payment's checks and its first submission, usually because the store was slow to write the claim; nothing was submitted |
  | `userop_reverted` | The full revert reason of a UserOperation that reverted on chain |
  | `store_error` | The claims and results store failed. Recording a claim or a success answers `store_unavailable` or `settle_unrecorded`; a resend of a payment submitted before is not sent again and waits for its receipt instead. If the final `nonce_used` write fails, settlement answers `settle_timeout` and retains the retryable claim. If a claim recorded too late to submit cannot be released, settlement answers `store_unavailable`, and the next settle of that payment releases the claim first; a restart before then leaves the claim until it expires. Any other failed claim release, or a failed revert write, keeps its original response |
  | `store_missing` | An initialized settlement file was observed missing before an append or snapshot write, including compaction and migration; includes its path. The process attempts to recreate it from live state. Investigate storage or operator changes; stop the facilitator before replacing its file |
  | `unexpected_error`, `error` | A bug or an unexpected failure (answered `internal error` or HTTP 500) |
  | `catalog_rejected`, `catalog_error` | A listing was refused (with the detail, when there is one), or the catalog failed; the settle result is unchanged |
  | `catalog_load_failed`, `catalog_save_failed` | `catalog.json` could not be read (moved to `catalog.json.corrupt-<time>`) or written (retried with backoff; the final write at exit is not retried) |
  | `catalog_save_timeout` | A background save of `catalog.json` did not finish within 60 seconds. Its worker is stopped, and `catalog_save_failed` follows once it has. A worker blocked on an unresponsive volume stops only when the disk answers, and no other background save starts before then |

### Prepare a settlement backup

Stop the facilitator before replacing its store. Keep the damaged file and the original backup unchanged. From a checkout with dependencies installed, prepare a new file in an existing directory:

```bash
node --import tsx scripts/strip-settlement-claims.ts /backups/settled.json /recovery/settled.json
```

The command validates and replays either the legacy JSON or the journal, removes all claims, submission markers and history checkpoints, and writes a synced journal snapshot of the retained results. Preparation runs in a private `.<output-name>.prepare-*` directory beside the destination. Read-only backup sources are supported: only the private staged copy is made owner-writable, and the published snapshot has mode `0600` on POSIX filesystems. The destination is published atomically only after claims have been stripped and the snapshot synced, and an existing destination is never overwritten. The filesystem must support hard links (for example EFS, ext4 or NTFS).

Invalid complete records stop preparation; an incomplete journal tail is ignored under the same rules as normal startup. Staging cleanup is best-effort and does not change a successful preparation or mask its original error. After an interruption or cleanup failure, discard the leftover `.<output-name>.prepare-*` directory only once that process has stopped; never install a staging file. A retry uses a fresh staging directory. If a command fails, do not infer readiness from an existing output or an `EEXIST` response; use a new output path and wait for success.

Only after the command succeeds, install the prepared file as the stopped facilitator's `settled.json` on its persistent volume with the facilitator's actual runtime UID/GID as owner and mode `0600` on POSIX filesystems. The Docker image runs as `node` by default; account for deployment identity overrides and volume mappings instead of assuming numeric IDs. Before restarting, verify as that runtime identity that the installed file opens for reading and writing (`r+`) and that the data directory allows creating and renaming files. The prepared output initially belongs to the account that ran the tool, so an output prepared by root needs its ownership adjusted before a non-root facilitator can use it. Removing claims deliberately refuses recovery of payments that were in flight at backup time, rather than risking a second success for a payment already served.

## Kubernetes on EKS

- Configure the facilitator Deployment in your infrastructure with `replicas: 1` and `strategy.type: Recreate`. Use a persistent volume mounted at the facilitator's data directory and keep autoscaling disabled. A release waits for the old revision to terminate before starting the new one, so plan for a short interruption. During maintenance, avoid deleting a running pod directly: the ReplicaSet can start a replacement before termination finishes. Use a Deployment rollout or scale to zero and confirm the old process has stopped before scaling back up.
- Use SIGTERM and set `terminationGracePeriodSeconds` to at least 75 in the pod template. If the facilitator has a `preStop` hook, use a Kubernetes `sleep` handler and add its full duration to that minimum. Apply these settings and confirm the running pod uses them before enabling the release workflow. Changing a template does not extend the grace period of an existing pod.
- Before the first release and after changing infrastructure, verify that the running pod mounts the intended persistent storage read-write at `FACILITATOR_DATA_DIR` (`/data` by default). If using a persistent volume claim, verify the claim is bound and the running pod and Deployment template reference the same claim.
- Configure the facilitator container's HTTP `readinessProbe` to GET `/health` on its listening port (`4020` by default). Use the pod IP and either the port number or a name declared for that TCP port on the facilitator container. If using `envFrom` or a custom listening port, set `PORT` explicitly as a literal in the container's `env`. Set `timeoutSeconds` to at least 25 to allow a single RPC attempt of up to 20 seconds plus HTTP overhead. Retries may take longer. The rollout waits for Kubernetes to report the new pod as available. Use the service endpoint checks below to verify traffic through the load balancer.
- Set the `prod` environment variable `K8S_CONTAINER` to the facilitator container name. The release workflow checks the Deployment template's rollout, readiness and shutdown settings before updating that container.

### Release a version

Protect `main` with PR review and restrict the GitHub `prod` environment to the **branch** `main` only. Remove any tag policies from that environment. Configure the AWS role to require the repository's exact `prod` OIDC subject and the `sts.amazonaws.com` audience. Use the immutable subject with owner and repository IDs when enabled in the repository's OIDC settings. Limit the role to the configured ECR repository and EKS cluster, and limit its Kubernetes access to the facilitator Deployment. Enable immutable image tags on the ECR repository and protect Git release tags from updates and deletion.

Set `AWS_ROLE_ARN`, `AWS_REGION`, `ECR_REPOSITORY`, `EKS_CLUSTER`, `K8S_NAMESPACE`, `K8S_DEPLOYMENT` and `K8S_CONTAINER` as variables in `prod`. Push a `vX.Y.Z` tag on a commit already on `main`. Run **Deploy facilitator** from `main` in GitHub Actions with that tag, or use `gh workflow run deploy.yml --ref main -f tag=vX.Y.Z`. The workflow tests the tagged commit using the current CI matrix before building or reusing the immutable image and deploying by digest. Tag creation by itself does not start a deployment. It publishes the npm package; see [Publish the npm package](#publish-the-npm-package).

This workflow releases code already on `main`. For fixes under coordinated disclosure, deploy the verified build privately before publishing the source and retain the commit and image digest for verification at publication.

The release workflow records the tested Git commit and the digest reported by Buildx in AWS Systems Manager Parameter Store under `/x402/releases/<ECR_REPOSITORY>/<tag>`. Grant `ssm:GetParameters` and create-only `ssm:PutParameter` on this path to the trusted release role. Enforce the `ssm:Overwrite` IAM condition, deny deletion to the release role and keep write access separate from general ECR publishing access. A rerun or rollback checks the existing version tag against this record. For a legacy tag without a record, choose a new version tag and build it through the release workflow.

Keep staged `candidate-*` images until their versions are published so a rerun can finish an interrupted publication. ECR lifecycle rules expire images and all their tags. A rule matching `candidate-*` can therefore expire an image with a release tag. Preview lifecycle policies and confirm that they retain in-progress releases, the running image and supported rollback images. To clean up a published candidate, verify that its version tag points to the same digest and remove only the candidate tag by name.

Production deployments run one at a time. Each image update records the highest requested version in `x402.incentiv.io/highest-release` and the newest requested source commit by Git ancestry in `x402.incentiv.io/newest-release-commit`, even if the rollout fails. Keep both Deployment annotations when applying infrastructure changes. When adopting this workflow for an existing release, seed them from its verified version and commit. If only the version is present, the workflow resolves its immutable Git tag.

To rerun a release, use its immutable tag and original commit. For a new release after the first, create a higher version tag on the newest requested source commit or a descendant. Both limits continue to apply to normal releases after a rollback.

### Roll back a release

Select a tag with a verified existing ECR image. Inspect the Deployment's current image and copy its `UID:generation` from the same read. Substitute your namespace and Deployment name in this command.

```bash
kubectl -n x402 get deployment facilitator \
  -o go-template='{{.metadata.uid}}:{{.metadata.generation}}{{"\n"}}{{range .spec.template.spec.containers}}{{.name}} {{.image}}{{"\n"}}{{end}}'
```

Dispatch **Deploy facilitator** from `main` with the target tag, `rollback` set to `true`, and the inspected value in `rollback_from`. The workflow checks that the Deployment UID and generation still match. If either differs, inspect the new release before dispatching another rollback.

Release and rollback commits must include `c81d10f`, the release baseline with durable submission recovery and the publication fixes. Before changing the Deployment, the workflow also runs the verified target image without network access against a disposable settlement journal. It checks replay and rewrite of results, submission claims, history checkpoints and persisted removals. It requires an observed append for the small fixture and an observed snapshot rewrite for the fixture with 1,024 extra updates. A writer with a different compaction threshold is rejected until the fixture is updated and tested to exercise its rewrite path. An incompatible image is rejected even with `rollback: true`; the source baseline alone does not establish storage compatibility. Keep a verified journal-compatible rollback image available before enabling this format in production, and check rollback compatibility using a staging copy of the current data. Extend the compatibility fixture whenever the persisted format changes. Keep the current journal during rollback; replacing it with an older backup can lose settlements. Discovery catalog rollback compatibility is described under [Discovery](#discovery): an older release retains the listings and drops waiting routes and competing versions, which later payments rebuild. The settlement journal compatibility check still applies to every deployment.

## Publish the npm package

Pushing a `vX.Y.Z` tag runs **Publish to npm**. The workflow requires the tag to point to a commit on `main` and to match the `package.json` version at that commit, tests that commit with the CI matrix and publishes `@incentiv/x402` with provenance through npm trusted publishing. No npm token is stored in GitHub. A prerelease tag such as `v0.2.0-rc.1` publishes under the `next` dist-tag; only a release moves `latest`. To publish an existing tag again after a failed run, dispatch the workflow from `main` with the tag, or use `gh workflow run publish.yml --ref main -f tag=vX.Y.Z`. A version that is already on npm is not published again.

Bump the version in `package.json` through a pull request before tagging. The same tag can then be deployed with **Deploy facilitator**.

Restrict the GitHub `npm` environment to the branch `main` and tags `v*`. In the package settings on npmjs.com, add a trusted publisher for the GitHub repository `IncentivNetwork/incentiv-x402-public`, workflow `publish.yml` and environment `npm`. Then require two-factor authentication and disallow tokens for publishing. Trusted publishers can only be added to a package that already exists, so the first version is published once by an owner of the `@incentiv` npm organization.

## Endpoints

| Method and path | Purpose |
| --- | --- |
| `GET /supported` | Schemes and extensions on offer (`bazaar` and `incentiv-listing` among them, with discovery on) |
| `POST /verify`, `POST /settle` | The x402 facilitator API |
| `GET /health` | RPC and bundler status |
| `GET /discovery/resources` | With discovery on: list cataloged paid resources; filters `type`, `payTo`, `scheme`, `network`, `limit`, `offset` |
| `GET /discovery/search?query=` | With discovery on: search cataloged resources |

## Discovery

Discovery is optional and off by default; set `DISCOVERY=on` to enable it. With it off, the facilitator keeps no catalog and does not read or write `catalog.json`, `/discovery/*` answers 404, `/supported` does not list `bazaar` or `incentiv-listing`, and `/settle` sends no `EXTENSION-RESPONSES` header.

Upgrading a deployment that served discovery before it became optional: set `DISCOVERY=on` to keep it. With it off, an existing `catalog.json` stays in the data directory unused and can be deleted; if discovery is switched on later, the file is loaded again and its entries go through the current rules.

Upgrading to the first release that requires merchant signatures: with discovery on, its first start drops every listing and waiting route in `catalog.json`, because payers wrote them, and records that in the file. The catalog is empty until merchants who sign their listings are paid again. Tell merchants beforehand: a route is listed again only once its server signs its listing (see the README).

With discovery on, the facilitator itself makes DNS lookups and HTTPS requests on port 443 to the hosts of listed resources: one when a new listing is checked (at most one every 30 seconds per host when its last answer does not list the listing's recipient), then about one per host every 25 minutes, and at most one every 30 seconds while a host fails. Each of these checks is a request for `/.well-known/x402-incentiv`, plus one for `/.well-known/x402` when the first answers `404`. The facilitator remembers failures and denials together for at most 128 hosts without a valid confirmation; when more hosts fail or deny, they are read in turn, so one can be read sooner than 30 seconds, but the background checks never run more than sixteen a second. Allow that egress, or nothing is confirmed and the catalog serves nothing. The facilitator connects only to public addresses, but where the network can, also limit its egress to the public internet: a network rule covers ranges the facilitator does not know as reserved.

Upgrading to the first release that checks resource origins: confirmations are kept in memory, so after every start each listing is hidden until its origin is checked again, which the background checks do up to sixteen origins at a time: seconds for a small catalog, and up to about a quarter of an hour for a full one whose origins answer slowly. At that check, an origin that answers `404` or `410`, or a document that does not list the recipient, loses its listings for good, so tell merchants beforehand to publish `/.well-known/x402` (see the README). A listing saved with a URL the check cannot use, one with a port or a hostname ending in a dot, is never confirmed: it stays hidden, keeps its place under the catalog's usual rules, and is dropped after 30 days without a payment. `catalog.json` keeps its format, so rolling back keeps the listings, and the earlier release serves them without the origin check.

Before upgrading a facilitator with discovery enabled to v0.2.1, take a copy of `catalog.json` and check each origin and recipient pair in the saved listings and waiting routes. From the facilitator's network, send an HTTPS GET to `/.well-known/x402-incentiv` without following redirects. Use the facilitator's `Accept: application/json` and `User-Agent: Mozilla/5.0 (compatible; incentiv-x402)` headers on both paths because hosts may serve different documents based on those headers. If the dedicated path returns `404`, check `/.well-known/x402` on the same origin. The document used for confirmation must return `200` with `application/json`, declare `eip155:24101`, and include the saved recipients. Both reads share a two-second limit. Have merchants correct any failures before deploying.

A `403` from a bucket or CDN, a redirect, or catch-all HTML at the dedicated path prevents confirmation. After the upgrade restart, affected listings stay hidden until confirmation succeeds. A `410` at the dedicated path removes the origin's listings. Payments can still settle in either case.

Before rolling back to a version that checks only `/.well-known/x402`, make sure that path lists each Incentiv recipient. An older facilitator removes listings if it receives a `404`, a `410`, or a valid recipient document that omits the recipient. An incompatible document keeps the listings hidden. Take a copy of `catalog.json` before rolling back. The older version drops the dynamic pricing marker and can drop payment options whose amounts differ, so a rollback can also change how the catalog displays and versions those routes.

`catalog.json` keeps every served listing, up to 2,000 entries of 8,192 JSON characters each, plus their keys and payment scores. It also keeps every waiting route and competing version with what it has earned: payers, amount paid, last payment and each version's score and fingerprint. That adds at most about 8.5 MiB at the catalog's limits, where every waiting route has a 2,048-character URL and 32 payers, and about 8 MiB for the benchmark catalog below. The details of waiting routes and competing versions, the listing text that is not served, share a separate **8 MiB** UTF-8 budget. Each snapshot alternates between waiting routes and competing versions, giving each registrable domain a turn within each group. A domain's most recently paid waiting routes are considered first. A version saved without its details keeps competing after a restart. Its next payment carries the signed listing again, and every decision about the version is made with that payment, so a restart loses only the merging of schemes paid before it. Existing files remain readable. A catalog with details over the budget schedules a bounded save on startup, even before any new payment arrives.

A background save takes a snapshot of the catalog in one step on the event loop and copies it to a worker in small batches, then the worker serializes, writes and syncs it. The facilitator publishes the file by renaming it only if a newer snapshot has not already been published. Startup reads and shutdown flushes remain synchronous. Deployments that bundle the facilitator need to ship the catalog snapshot worker as a separate entry. The package and facilitator image already include it. The worker holds its own copy of the catalog while it saves, so a save needs more memory than the earlier synchronous one, as the table below shows. The snapshot carries all the competition kept in memory, and the worker serializes it to choose which details fit the 8 MiB budget. Save time and memory grow with the competition, up to the full catalog measured below. A background write can overlap a shutdown flush, so leave space for roughly three catalog snapshots, and keep room for `settled.json` beside them, because writes that fail there refuse or retry settles, as `store_error` above describes.

A synthetic full catalog with 2,000 listings, two alternate versions each, 2,000 waiting routes with three versions each, listings of about 7,985 characters, URLs of about 1,900 characters and 32 payers on every row (the limit) was benchmarked in a Linux container with Node 24.22.2. The bounded sizes include scores for all 2,000 waiting routes. The timing and memory figures are from the original benchmark before score-only versions were saved. A save is timed from the call that starts it until the file is published: taking the snapshot, copying it to the worker, JSON serialization, writing and syncing the temporary file. Times and memory are medians of three to five runs. The event-loop pause is the longest gap between ticks of a 1 ms timer over that whole interval, the most seen in five saves; taking the snapshot accounts for 20 to 35 ms of it. The earlier synchronous serialization blocked the event loop for all of its time. Memory is the growth of the process's resident memory during one save.

| Listing content | Previous size | Bounded size | Previous synchronous serialization | Background save | Longest event-loop pause | Memory during a save, previous / now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| ASCII | 106 MiB | 38.1 MiB | 1.0 s | 1.5 s | 58 ms | 140 / 400 MiB |
| UTF-8-heavy | 192 MiB | 52.4 MiB | 2.2 s | 1.9 s | 33 ms | 245 / 500 MiB |

The release that first bounded this file can load waiting routes and competing versions saved with their details. Its startup save counts entire rows against its own 8 MiB budget and writes only what fits, so the next restart can lose more competition. Score-only versions are dropped on load, and later payments earn their scores again. Rolling back to a release that saved the listings alone is safe and needs no migration. It reads the file, keeps every listing and drops waiting routes and competing versions, which later payments earn again. A release from before merchant signatures also keeps the listings, but it takes unsigned listings again, so while it runs any payer can add or change one. Rolling forward from it drops every listing once more, as on the first upgrade.

With discovery on, a resource is cataloged when a payment for it settles successfully, its route declared Bazaar discovery info (`declareDiscoveryExtension`) and its merchant signed the listing (`createMerchantListingExtension`, see the README) and the resource's origin lists the merchant in `https://<host>/.well-known/x402-incentiv`, or in `https://<host>/.well-known/x402` when the dedicated path answers `404`. There is no manual registration. The merchant sees the outcome in the facilitator's `EXTENSION-RESPONSES` header: `bazaar.status` is `success` or `rejected`. A listing can also be refused for lack of room: at most 50 listings per payment recipient, 50 per domain (its subdomains, and the sites of a hosting service such as `pages.dev`, share them) and 2,000 in all; `rejectedReason` then names the limit, such as `no room for this domain`.

## After deploying

1. Check `https://<your-host>/health` returns HTTP 200 with both `rpc` and `bundler` set to `ok`. Check `https://<your-host>/supported` lists the facilitator's schemes.
2. For a paid check, run `npm run e2e` from a checkout of the deployed commit with a funded test payer (see the README). It starts its own facilitator and merchant on localhost instead of calling the deployed instance, so it checks the release's code, not the deployment, and it spends real funds on Incentiv mainnet.
3. Give merchants the seller quickstart in the README.
