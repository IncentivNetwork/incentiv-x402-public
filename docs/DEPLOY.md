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
  | `catalog_stats` | Every 10 minutes with discovery on: listings (`entries`), waiting routes (`waiting`), distinct origins they name (`origins`), cached confirmations and failures (`cachedOrigins`, `failedOrigins`), checks running (`admissionChecks`, `backgroundChecks`, `queuedChecks`), confirmations past their expiry still waiting for a refresh at the last pass (`overdueOrigins`), and since the last line, confirmations that expired before their refresh answered (`lateRefreshes`) and new listings refused for lack of a free check slot (`admissionsRefused`) |
  | `origin_refresh_late` | `lateRefreshes` or `overdueOrigins` above zero: the background checks are falling behind and listings are hidden until their origin answers again. Alert on it; check egress, DNS and CPU throttling |
| `catalog_trimmed` | The catalog dropped routes to fit limits lower than the ones `catalog.json` was saved under: on load (`removed.perRecipient`, `removed.catalog`, `removed.waiting`) or, with `domain`, when that domain's origin answered (`removed.perDomain`, `removed.waiting`). Expected after lowering a limit or removing an override, not otherwise; the routes are gone once the file is saved, so restore a copy if it was not intended |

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
- Set the container's resources as in [Discovery: Sizing](#sizing).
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

With discovery on, the facilitator itself makes DNS lookups and HTTPS requests on port 443 to the hosts of listed resources: one when a new listing is checked (at most one every 30 seconds per host when its last answer does not list the listing's recipient), then about one per host every 25 minutes, and at most one every 30 seconds while a host fails. Each of these checks is a request for `/.well-known/x402-incentiv`, plus one for `/.well-known/x402` when the first answers `404`. The facilitator remembers failures and denials together for at most 128 hosts without a valid confirmation; when more hosts fail or deny, they are read in turn, so one can be read sooner than 30 seconds, but the facilitator never runs more than twenty checks at once: twelve background checks and eight for new listings, each kind in its own slots. Allow that egress, or nothing is confirmed and the catalog serves nothing. The facilitator connects only to public addresses, but where the network can, also limit its egress to the public internet: a network rule covers ranges the facilitator does not know as reserved.

Upgrading to the first release that checks resource origins: confirmations are kept in memory, so after every start each listing is hidden until its origin is checked again, which the background checks do up to twelve origins at a time: seconds for a small catalog, and up to about half an hour for a full one (5,000 listings and 2,000 waiting routes, each on its own host) whose origins all take the full two seconds. New listings keep their own eight check slots meanwhile. At that check, an origin that answers `404` or `410`, or a document that does not list the recipient, loses its listings for good, so tell merchants beforehand to publish `/.well-known/x402` (see the README). A listing saved with a URL the check cannot use, one with a port or a hostname ending in a dot, is never confirmed: it stays hidden, keeps its place under the catalog's usual rules, and is dropped after 30 days without a payment. `catalog.json` keeps its format, so rolling back keeps the listings, and the earlier release serves them without the origin check.

Before upgrading a facilitator with discovery enabled to v0.2.1, take a copy of `catalog.json` and check each origin and recipient pair in the saved listings and waiting routes. From the facilitator's network, send an HTTPS GET to `/.well-known/x402-incentiv` without following redirects. Use the facilitator's `Accept: application/json` and `User-Agent: Mozilla/5.0 (compatible; incentiv-x402)` headers on both paths because hosts may serve different documents based on those headers. If the dedicated path returns `404`, check `/.well-known/x402` on the same origin. The document used for confirmation must return `200` with `application/json`, declare `eip155:24101`, and include the saved recipients. Both reads share a two-second limit. Have merchants correct any failures before deploying.

A `403` from a bucket or CDN, a redirect, or catch-all HTML at the dedicated path prevents confirmation. After the upgrade restart, affected listings stay hidden until confirmation succeeds. A `410` at the dedicated path removes the origin's listings. Payments can still settle in either case.

Before rolling back to a version that checks only `/.well-known/x402`, make sure that path lists each Incentiv recipient. An older facilitator removes listings if it receives a `404`, a `410`, or a valid recipient document that omits the recipient. An incompatible document keeps the listings hidden. Take a copy of `catalog.json` before rolling back. The older version drops the dynamic pricing marker and can drop payment options whose amounts differ, so a rollback can also change how the catalog displays and versions those routes.

`catalog.json` keeps every served listing, up to 5,000 entries of 8,192 JSON characters each, plus their keys and payment scores. It also keeps every waiting route and competing version with what it has earned: payers, amount paid, last payment and each version's score and fingerprint. That adds at most about 8.5 MiB at the catalog's limits, where every waiting route has a 2,048-character URL and 32 payers, and about 8 MiB for the benchmark catalog below. The details of waiting routes and competing versions, the listing text that is not served, share a separate **8 MiB** UTF-8 budget. Each snapshot alternates between waiting routes and competing versions, giving each registrable domain a turn within each group. A domain's most recently paid waiting routes are considered first. A version saved without its details keeps competing after a restart. Its next payment carries the signed listing again, and every decision about the version is made with that payment, so a restart loses only the merging of schemes paid before it. Existing files remain readable. A catalog with details over the budget schedules a bounded save on startup, even before any new payment arrives.

A background save takes a snapshot of the catalog in one step on the event loop and copies it to a worker in small batches, then the worker serializes, writes and syncs it. The facilitator publishes the file by renaming it only if a newer snapshot has not already been published. Startup reads and shutdown flushes remain synchronous. Deployments that bundle the facilitator need to ship the catalog snapshot worker as a separate entry. The package and facilitator image already include it. The worker holds its own copy of the catalog while it saves, so a save needs more memory than the earlier synchronous one, as the table below shows. The snapshot carries all the competition kept in memory, and the worker serializes it to choose which details fit the 8 MiB budget. Save time and memory grow with the competition, up to the full catalog measured below. A background write can overlap a shutdown flush, so leave space for roughly three catalog snapshots, and keep room for `settled.json` beside them, because writes that fail there refuse or retry settles, as `store_error` above describes.

A synthetic full catalog with 2,000 listings, two alternate versions each, 2,000 waiting routes with three versions each, listings of about 7,985 characters, URLs of about 1,900 characters and 32 payers on every row (the limit) was benchmarked in a Linux container with Node 24.22.2. The bounded sizes include scores for all 2,000 waiting routes. The timing and memory figures are from the original benchmark before score-only versions were saved. A save is timed from the call that starts it until the file is published: taking the snapshot, copying it to the worker, JSON serialization, writing and syncing the temporary file. Times and memory are medians of three to five runs. The event-loop pause is the longest gap between ticks of a 1 ms timer over that whole interval, the most seen in five saves; taking the snapshot accounts for 20 to 35 ms of it. The earlier synchronous serialization blocked the event loop for all of its time. Memory is the growth of the process's resident memory during one save.

| Listing content | Previous size | Bounded size | Previous synchronous serialization | Background save | Longest event-loop pause | Memory during a save, previous / now |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| ASCII | 106 MiB | 38.1 MiB | 1.0 s | 1.5 s | 58 ms | 140 / 400 MiB |
| UTF-8-heavy | 192 MiB | 52.4 MiB | 2.2 s | 1.9 s | 33 ms | 245 / 500 MiB |

In 0.3.0 the catalog holds 5,000 listings. The same synthetic shape at that size (5,000 listings with two alternate versions each, 2,000 waiting routes with three versions each, 32 payers on every row) was benchmarked in the facilitator's image (Node 24.22.3, 4 GiB memory limit) under 20 reads a second (a list of 100 and a search) and 5 paid, signature-checked writes a second, while five background saves ran back to back. Half the writes update listings already published and half are new routes, which the full catalog refuses. From 0.5 CPU up every update succeeded; the 0.25 CPU run is detailed below the table. A save counts only once its file is published; saves that time out or fail are counted apart. Times are medians; the event-loop figures are its 99th percentile and longest pause over the whole run. The 1 CPU rows give the range over four runs (ASCII) and three runs (UTF-8-heavy).

| CPU limit | Listing content | Background save | Saves published | Event-loop pause, p99 / longest | Load at startup | Save at shutdown | Peak resident memory |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0.25 | ASCII | 76 s | 1 of 5 | 7.1 s / 27 s | 18.2 s | 10.6 s | 1.09 GiB |
| 0.5 | ASCII | 4.9 s | 5 of 5 | 0.11 s / 1.8 s | 3.5 s | 1.0 s | 1.33 GiB |
| 1 | ASCII | 0.95–1.14 s | 5 of 5 | 57–63 ms / 77–264 ms | 1.4–1.9 s | 0.4–0.7 s | 1.35–1.44 GiB |
| 1 | UTF-8-heavy | 1.36–1.98 s | 5 of 5 | 58–65 ms / 86–430 ms | 2.1–2.6 s | 0.8–1.0 s | 1.69–1.82 GiB |
| none | ASCII | 0.6 s | 5 of 5 | 10 ms / 68 ms | 1.2 s | 0.4 s | 1.43 GiB |

At 0.25 CPU four of the five saves passed the 60-second timeout and failed (`catalog_save_timeout`, then `catalog_save_failed`), so the file fell behind the catalog. Its writes, by outcome: of 876 updates, 742 succeeded and 134 were refused for want of a valid listing signature. Of 875 new routes, 716 were refused for lack of room, 26 because the origin check did not confirm the recipient in time, and 133 for want of a valid signature. The run outlasted a proof's five minutes, and the benchmark signs its writes before it starts, so the signature refusals are expired proofs or checks that ran out of time under the CPU limit; the benchmark doesn't record which.

Reads keep the catalog in serving order and update it as listings are paid, so a request scans only for its page and its total. At 0.25 CPU and 2,000 listings, median times including the JSON, previous release to 0.3.0: a list of 20, 4.2 to 0.7 ms; a list of 100, 4.7 to 0.9 ms; a search for a common word, 3.3 to 0.1 ms; a search for a rare word, 2.2 to 0.9 ms. At 5,000 they are 1.7, 1.8, 0.1 and 1.4 ms, and 9 ms for a search of ten words that all but match every listing. Both releases return the same results.

The release that first bounded this file can load waiting routes and competing versions saved with their details. Its startup save counts entire rows against its own 8 MiB budget and writes only what fits, so the next restart can lose more competition. Score-only versions are dropped on load, and later payments earn their scores again. Rolling back to a release that saved the listings alone is safe and needs no migration. It reads the file, keeps every listing and drops waiting routes and competing versions, which later payments earn again. A release from before merchant signatures also keeps the listings, but it takes unsigned listings again, so while it runs any payer can add or change one. Rolling forward from it drops every listing once more, as on the first upgrade.

With discovery on, a resource is cataloged when a payment for it settles successfully, its route declared Bazaar discovery info (`declareDiscoveryExtension`) and its merchant signed the listing (`createMerchantListingExtension`, see the README) and the resource's origin lists the merchant in `https://<host>/.well-known/x402-incentiv`, or in `https://<host>/.well-known/x402` when the dedicated path answers `404`. There is no manual registration. The merchant sees the outcome in the facilitator's `EXTENSION-RESPONSES` header: `bazaar.status` is `success` or `rejected`. A listing can also be refused for lack of room: at most 200 listings per payment recipient, 200 per domain (its subdomains, and the sites of a hosting service such as `pages.dev`, share them) and 5,000 in all, apart from the overrides below; `rejectedReason` then names the limit, such as `no room for this domain`.

### Limits and overrides

The catalog keeps at most 5,000 listings, 200 per payment recipient and 200 per registrable domain, and remembers at most 2,000 waiting routes, 200 per recipient and 200 per domain. These values live in `src/facilitator/discovery-config.ts` (`DISCOVERY_LIMITS`) and change through code review, not the environment.

`DISCOVERY_QUOTA_OVERRIDES` in the same file gives one domain and recipient pair a larger limit. This facilitator gives `opendata.best` and `0x963dc7b86aB157b18B94FECBC82FD316f67e96ff` 500. Only listings with both that domain and that recipient grow past 200. Under the domain, the other recipients' listings keep 200, and under the recipient, its listings on other domains keep 200; all of them together count toward the 500. No slots are reserved: the pair competes for the 5,000 like any other listing. Each start checks the overrides before `catalog.json` is read and stops on a rule that is malformed (a subdomain, an uppercase or public-suffix domain, an address with a bad checksum, a limit not above 200 or above 2,000) or that names a domain or recipient another rule names.

To give another partner a larger limit, add one entry to `DISCOVERY_QUOTA_OVERRIDES`, `{ domain, payTo, limit }`, and ship it through a pull request. Overrides apply together, each to its own pair. The overrides reserve nothing, so they don't need to add up to less than 5,000, but the more listings they let a few partners hold, the less room the catalog leaves for everyone else.

Raising a limit registers nothing by itself: a route refused under the old limit is listed once it is paid again, and a merchant's own payment to itself is enough. Lowering a limit, or removing an override, trims the catalog the next time it loads: each recipient at once, keeping its strongest listings, and each domain when its origin next answers, keeping its most recently paid. Each trim logs `catalog_trimmed` with what it removed.

### Sizing

Run one pod (see [Run exactly one instance](#run-exactly-one-instance)). The figures below are for discovery at its limits; without discovery the facilitator needs far less.

| Resource | Request | Limit |
| --- | --- | --- |
| CPU | 1 CPU (`1000m`) | none, or at least 1 CPU |
| Memory | 2 GiB | 4 GiB |

These are provisional, measured on synthetic catalogs at the limits (`scripts/bench-discovery.ts`; table below). At full size the facilitator holds about 270 MiB of heap and 600 to 715 MiB resident, and a background save copies the catalog to a worker, so resident memory peaks at 1.7 to 1.9 GiB with mostly non-ASCII listings. Under a memory limit of 1.5 GiB that worst case is killed during a save; from 2 GiB it runs, so the 4 GiB limit leaves about twice what it needs. CPU decides the rest. With 0.25 CPU as a hard limit, a full catalog under 20 reads and 5 paid writes a second needs more CPU than it gets: background saves take over a minute, past their 60-second timeout, so most of them fail, and the event loop stalls for seconds at a time, which delays settles and origin checks too. At 0.5 CPU saves take about 5 seconds and the event loop still pauses for up to 2 seconds. At 1 CPU every figure keeps a wide margin. A catalog far below the limits needs less, but it can fill without a deploy, so size for the limits.

Keep room on the volume for three copies of the catalog: a full one with listings near their size limit is about 64 MiB once saved, 72 MiB with mostly non-ASCII text, beside `settled.json`.

### Raising the limits

The total limits (`maxEntries`, `maxPendingKeys`) decide memory and origin checks. Raising a limit per recipient or per domain costs nothing more, since the total still caps the catalog, but fewer domains or recipients can then fill it.

Before raising the total limits, check two constants in `src/facilitator/origin-verifier.ts`. At worst every listing and waiting route has its own origin, and every origin must be refreshed before its confirmation expires:

- `OriginVerifier.backgroundSlots` needs about one slot for each 650 origins, plus one: 12 for 7,000 origins, 14 for 8,000, 16 for 10,000, 19 for 12,000. Raise `OriginVerifier.concurrency` with it (background plus admission slots), and allow for that many outbound reads at once.
- `MAX_CACHED_ORIGINS` (8,192) must hold every origin the catalog names. Past it, confirmations are evicted and their listings stay hidden: at 10,000 origins, 1,798 healthy listings were.

Measured on the pod above (1 CPU, 4 GiB limit) with the worst-case shape and load of the table below, limits raised to fit each catalog:

| Listings / waiting | Content | Peak resident memory | Background save | Longest event-loop pause | Load at startup | Save at shutdown |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 5,000 / 2,000 | ASCII | 1.39 GiB | 1.0 s | 78 ms | 1.7 s | 0.4 s |
| 7,500 / 2,000 | ASCII | 1.67 GiB | 1.9 s | 213 ms | 1.9 s | 0.7 s |
| 7,500 / 2,000 | UTF-8-heavy | 2.16 GiB | 2.6 s | 316 ms | 3.8 s | 1.3 s |
| 10,000 / 2,000 | ASCII | 1.92 GiB | 3.4 s | 495 ms | 3.0 s | 1.1 s |
| 10,000 / 2,000 | UTF-8-heavy | 2.62 GiB | 4.2 s | 2.3 s | 4.5 s | 1.7 s |
| 10,000 / 5,000 | ASCII | 2.24 GiB | 4.8 s | 686 ms | 5.5 s | 1.6 s |
| 15,000 / 2,000 | ASCII | 2.63 GiB | 5.3 s | 2.2 s | 5.4 s | 1.9 s |

So this pod holds about 10,000 listings and 2,000 waiting routes, with 20 background slots, a cache of 16,384 origins and a memory request of 3 GiB. Past about 10,000 near-limit listings, single event-loop pauses reach seconds, and settles wait through them. Memory grows about 0.13 GiB per 1,000 listings (0.19 GiB with mostly non-ASCII text). Measure again with `scripts/bench-discovery.ts --load --max-entries <n> --max-waiting <n>` before deploying a raise.

### Upgrading to 0.3.0

Listings move from 50 to 200 per recipient and per domain, and from 2,000 to 5,000 in all, so the first start of 0.3.0 trims nothing. `catalog.json` keeps its format, and 0.3.0 reads files written by earlier releases whole. `test/upgrade.test.ts` checks this on a catalog that v0.2.1's own code wrote at its limits (`test/fixtures/catalog-v0.2.1.json`): 0.3.0 loads it without trimming or rewriting it, serves what v0.2.1 served, writes it back the same and admits the routes v0.2.1 kept waiting. Make the fixture again with `scripts/upgrade-fixture.ts` whenever the catalog format changes.

1. Size the pod as above and check the volume has room for three copies of the catalog at its new size, beside `settled.json`.
2. With the facilitator still running, copy `catalog.json` off its volume and keep that copy (for example `kubectl -n x402 cp <pod>:/data/catalog.json catalog.json.before-0.3.0`). Note the listing count from `GET /discovery/resources?limit=1` (`pagination.total`).
3. Deploy. As after every start, listings are hidden until their origins answer again: seconds for a small catalog, up to about half an hour for a full one.
4. Check the first `catalog_stats` line (10 minutes after the start): `entries` at least the count noted, `overdueOrigins` and `lateRefreshes` at 0. Watch for `origin_refresh_late`.

### Rolling back from 0.3.0

An earlier release applies its own limits when it loads `catalog.json` and writes the trimmed file back at once, without logging it (0.3.0 and later log `catalog_trimmed`). Starting v0.2.1 once on a 0.3.0 catalog keeps 2,000 listings and 50 per recipient. Starting 0.3.0 again on that file does not bring the others back, and neither does restoring a backup into the earlier release. So keep a copy of the 0.3.0 catalog through the rollback:

1. Stop the facilitator (scale to zero, or dispatch the rollback and let the old pod terminate) and copy the current `catalog.json` off the volume as `catalog.json.0.3.0`.
2. Roll back to the earlier tag as in [Roll back a release](#roll-back-a-release). Its first start trims the catalog.
3. To return to 0.3.0, stop the facilitator, put `catalog.json.0.3.0` (or the copy taken before the upgrade) back as `catalog.json`, then deploy 0.3.0. Listings paid while the earlier release ran are replaced by the copy's; later payments bring them back.

## After deploying

1. Check `https://<your-host>/health` returns HTTP 200 with both `rpc` and `bundler` set to `ok`. Check `https://<your-host>/supported` lists the facilitator's schemes.
2. For a paid check, run `npm run e2e` from a checkout of the deployed commit with a funded test payer (see the README). It starts its own facilitator and merchant on localhost instead of calling the deployed instance, so it checks the release's code, not the deployment, and it spends real funds on Incentiv mainnet.
3. Give merchants the seller quickstart in the README.
