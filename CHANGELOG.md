# Changelog

All notable changes to `@harperfast/agent-memory` are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Claude Code plugin: updates now reach installed copies. The plugin's manifests no longer pin `version` `0.1.0`,
  which kept `claude plugin update` from ever replacing an install; Claude Code now versions the plugin by this
  repository's commit, so `claude plugin marketplace update agent-memory && claude plugin update
agent-memory@agent-memory` brings an install to the current `main`. A unit test fails if a `version` comes back.

### Added

- A `curate` grant: `ScopeGrant` rows may list `curate` patterns, and a principal holding them may withdraw (with a
  reason), confirm, link and list candidates for a memory it does not own when every label of that memory matches one,
  naming the revision it reviewed. It never revises, never reaches a `user:` memory, and is refused a withdrawal that
  would restore or re-point a memory outside its patterns ([DESIGN.md](DESIGN.md#scopes-and-grants)). The engineering
  deployment gains a `curator` role (read, write and curate `global` only) for a weekly fleet job.
- MCP `supersede` tool: the existing link (`POST /Memory/<id>/supersedes`) under the same rules, so an agent can mark
  an existing memory as replaced by another existing one without writing a third copy.
- MCP `remember` and `revise` results carry a `candidatesNote` on an active, unflagged memory the caller owns when a
  returned candidate was neither applied nor judged `refines` or `unrelated`, telling the writer how to keep one
  memory per fact; the `remember` description asks writers to recall first. The Claude Code plugin's memory-routing
  skill now says when to write (end of a task, a hard-won finding) and where customer detail goes (`customer:<org>`,
  with a sanitized `global` lesson citing it).
- Engineering deployment: self-serve provisioning. Dispatch, signed in as a `provisioner` user, creates engineers'
  users, per-machine delegates and new passwords through a `Provision` resource, so onboarding no longer needs an
  admin. New role `eng-public` (reads and writes only `global`) for agents on individual AI plans. A machine user of
  another role than its person's does not act for the person, and `provision-user.sh --acts-for` now refuses such a pair
  ([deploy/engineering/README.md](deploy/engineering/README.md#self-serve-provisioning)).
- Onboarding: [docs/onboarding.md](docs/onboarding.md) and `scripts/onboarding/` take an engineer from a provisioned
  user to a verified install in each Claude profile (`install-claude-profile.sh`) and Codex (`install-codex.sh`),
  checked with `hook-test.sh`, plus update, rollback and uninstall steps.

### Changed

- Engineering deployment README: the cluster is now described as four nodes, all on GPU Fabric hosts (no hosts named
  in the repo), and its setup and embedding-truncation checks run on every node.

## [0.2.0] - 2026-11-19

### Fixed

- Claude Code plugin: a prompt with no distinctive term (`1, 2, 3`, `yes`, `please continue`) no longer recalls the
  nearest unrelated memory; the recall search is skipped, and queued change notices are still delivered.
- Claude Code plugin: a failed write of session state or the offline cache no longer discards the memories the server
  returned for that prompt or session start, and a follower spawn failure can no longer end the hook with no output.
- Claude Code plugin: when only part of the configuration is found (for example `AGENT_MEMORY_URL` without a token, as
  under a harness that replaces `HOME`), session start injects a notice saying what is missing and where it looked,
  instead of silently doing nothing.

- Live updates: a principal resolution that started before a `ScopeGrant` change is no longer cached after it, so a
  revoked grant stops event delivery on the next event instead of up to 5 s later.

- Claude Code plugin: session start injects every entry the server packed, in the server's order, within
  `AGENT_MEMORY_BOOTSTRAP_BUDGET`, for entries whose metadata is within its framing estimate. It sends that estimate
  as `entryOverhead` and `sectionItemOverhead`, so the server packs only what fits; before, about 40% of the entries were dropped at the default budget, because
  the server counted only title + content. A long pin that fits the budget is injected and kept in the offline cache
  ([#52](https://github.com/HarperFast/agent-memory/issues/52)), unless it comes within about 100 characters of the
  budget. Against a server without these parameters, or for an entry with larger metadata, the plugin injects an
  in-order prefix of the response within the budget.
- Claude Code plugin: bootstrap section entries (such as summary-tree's `orientation`) render with only their
  `section`, instead of as a memory with `id="unknown"` and `author="unknown"`.

### Added

- `getLockScope()` returns the `lockScope` (`node` or `cluster`) the running plugin applies, read live, or `undefined`
  while none runs in the worker's apps. A plugin whose sink-derived state needs writes to one memory serialized across
  nodes (summary-tree, [HarperFast/summary-tree#3](https://github.com/HarperFast/summary-tree/pull/3)) can refuse to
  start without `cluster` instead of only documenting it (README, Depending on cluster-wide write ordering). A running
  plugin of 0.1.5 or earlier reports `undefined`.
- Claude Code plugin: every session start and prompt-time recall records its outcome (`injected`, `empty`, `deduped`,
  `http_<status>`, `timeout`, `error`, `skipped`, `unconfigured`, …), latency and hit count in a size-capped
  `diagnostics.jsonl` under `AGENT_MEMORY_CACHE_DIR`, with no prompt text, memory content or credentials;
  `bin/diagnostics.mjs` summarizes it. `AGENT_MEMORY_ENV_FILE` and `AGENT_MEMORY_CACHE_DIR` are now documented.

- Delegation ([#55](https://github.com/HarperFast/agent-memory/issues/55)): `actsFor` on an agent user's
  `ScopeGrant` row (`{ id: "user:<delegate>", actsFor: <principal> }`) lets a person's agent users act for the person. A delegate may revise,
  withdraw, confirm, link and list candidates for the principal's memories (`ownerId` stays the principal; `lastEditor`,
  `confirmed.by` and the new `withdrawnBy` name the delegate) and reads and writes `user:<principal>`: its private
  writes land there, owned by the principal, so the principal and every other delegate can edit them. A delegate
  still reads only through labels, so it never reaches a memory its own grants do not. The row is read on every
  request, and clearing `actsFor` revokes the delegation on the next one; `actsFor` on a `role:` row grants nothing.
  `provision-user.sh --acts-for <user>` sets it. `resolvePrincipal` returns `actsFor`, and a custom
  principal resolver may return it.
- A delegate's bootstrap `recent` and `needsReview` sections, and its `/MemoryEvents` flag notices, include memories in
  its principal's private scope.
- The `403 not_memory_owner` from a revise (HTTP and the MCP `revise` tool) names the route left: a merged replacement
  with `supersedes: [id]`.
- `withdrawnBy`: the principal that withdrew a memory.
- `GET /Memory/bootstrap?entryOverhead=&sectionItemOverhead=`: characters a client adds around each memory and each
  contributed section item it renders (`0..10000`, default `0`; `sectionItemOverhead` defaults to `entryOverhead`).
  Each packed entry is charged title + content + its overhead, so a client that frames entries can ask for its exact
  injection budget. `used` includes the charge. Bootstrap sections receive `itemOverheadChars`, and `budgetChars` is
  now the room for one item, net of that overhead (unchanged when it is `0`).
- Claude Code plugin: recall hits carrying a `summaryTree` annotation show their topic (`topic`, `topicId`) and the
  topic's summary once per injection, sanitized like memory bodies.

## [0.1.5] - 2026-11-12

### Added

- `scanMemories({ after?, includeInactive? })` reads every memory as stored, embedding included, oldest `createdAt`
  first, for a trusted plugin building derived data (a first build, or a rebuild after it was not loaded). It
  resumes after a given row without skipping or repeating rows that share a timestamp.
- `getMemories(ids)` reads memories by id as stored, embedding included, in every status and in the order asked, for
  a trusted plugin that re-reads members it tracks instead of copying their text and vectors. Unknown ids are left
  out. It reaches the running plugin from another app, like `scanMemories`.
- `registerBootstrapSection({ name, render })` adds a section to `GET /Memory/bootstrap`, after `pinned` and
  `needsReview` and before `recent`, rendered for each caller within the budget those sections left. Its items come
  back as `memories` entries with a `section` and no `id`, so existing clients show them as stored data without a
  change.
- `registerSearchAnnotator({ name, annotate })` adds per-hit data under its name to search results with `q`
  (`GET /Memory/?q=`, MCP `recall`). It cannot change which hits come back or their order.
- A section or annotator that throws is left out and logged, and the request still succeeds. All three reach the
  running plugin from another app on the same Harper, like `registerMemorySink`.

## [0.1.4] - 2026-11-11

### Added

- `registerMemorySink`, `setPrincipalResolver`, `resolvePrincipal` and `canReadLabels` reach the running plugin
  from an app that imports the package without listing it, so agent-memory can run as its own app on the same
  Harper. Before, that app's copy kept its sinks and resolver to itself: its sinks were never called, and its
  `resolvePrincipal` ran its own version. A registration made before the plugin loads is honored, and
  `resolvePrincipal` delegates to the plugin even across versions, warning once when the major differs. It
  needs Harper's default module loading and both apps on the shared worker pool (README, From another app).
- `embeddingTruncate: true` asks the embedding model to cut each input at its own token window (Harper 5.4's
  `models.embed(..., { truncate: true })`), so token-dense content (code, IDs, CJK) no longer fails a write,
  import or search when it fits `limits.embeddingInputChars` but not the model. The character cap still applies
  first and now only bounds request size. When the model cannot truncate (Harper 5.4 refuses the option for a
  backend without the capability; an OpenAI-compatible entry needs `truncation: 'vllm'`), or on Harper 5.3, which
  ignores it, writes, imports and searches no longer fail on it: the input is cut to `limits.embeddingFallbackChars`
  instead, with one warning naming the model. A refusing model is asked again every 5 minutes, so a models entry
  that gains `truncation` is picked up without a restart. Other embedding failures behave as before.
- `limits.embeddingFallbackChars` (default 4000, 2–100000, never above `limits.embeddingInputChars`): the bound used
  when `embeddingTruncate` is on but the model cannot truncate.

### Changed

- Under Harper's default module loading, a second app listing the plugin on the same worker now fails to load,
  rather than both serving the same `memory` database with separate sinks and resolvers.

## [0.1.3] - 2026-11-09

### Added

- `lockScope: cluster` takes the lifecycle and pin record locks across the cluster, so with every node up, of
  concurrent revisions at one `If-Match` revision on different nodes exactly one succeeds. It needs record locks on
  the `memory` database (`replication.recordLocks` and an agreed home map) and the same setting on every node; without
  record locks every lifecycle write answers 503. Reads, `watch=true` included, never take a cluster lock. The
  default, `node`, keeps the previous behavior.
- `scripts/race-revisions.mjs` sends concurrent revisions at one `If-Match` revision across two or more nodes and
  exits 0 only when exactly one succeeded, every other one answered 412, and every node serves the winner's revision,
  to check `lockScope: cluster` on a live cluster.

### Changed

- Search (`GET /Memory/?q=`, MCP `recall`, bootstrap's relevant section) waits for the vector and full-text indexes
  only when a memory the caller can read was written in the last 10 seconds. Before, it waited after any commit in
  the memory database, including the watch rows a `watch=true` recall writes, so the recall that followed took
  400–1000 ms instead of a few. A memory is still found by a search right after its write returns, except one
  whose write stayed open more than 7 seconds or that replicated in from another node with an older timestamp;
  such a memory can be missed for about a second (DESIGN.md, Searchable at commit).

## [0.1.2] - 2026-10-27

### Added

- `scripts/copy-memories.mjs` copies every memory from one app running this plugin to another (withdrawn,
  superseded and expired ones included), checks the target before writing, and verifies it afterwards.
- `GET /Memory/?includeWithdrawn=true` lists withdrawn memories too, for a `super_user` only (403
  `include_withdrawn_forbidden` for anyone else); the response then carries `includeWithdrawn: true`.
- `POST /Memory/import` rows may carry `contentFlag` and `needsReview`, kept on a created row, so a copied memory
  stays quarantined and its pending review survives.

### Fixed

- A memory longer than the embedding model's context window no longer fails its write. Every embedding request
  now carries at most `limits.embeddingInputChars` characters (default 6000, 2–100000) of the memory content or
  search query, cut at a code-point boundary; the stored content stays complete and full-text search still
  covers all of it. Before, an OpenAI-compatible backend answered such content with HTTP 400, which failed
  `PUT`, MCP `remember` and `revise` with a 500, and aborted a whole `POST /Memory/import` batch. The bound
  counts characters, not tokens: 6000 fits a 2,048-token window for typical English prose, while token-dense
  content (CJK text, code) or a smaller window needs a lower value.

### Changed

- Memories longer than 6000 characters are now embedded from their first 6000 characters, on every backend.
  A deployment whose model holds more can raise `limits.embeddingInputChars` (up to `limits.contentChars`).
  Existing rows keep their vectors until their content is revised.

## [0.1.1] - 2026-10-26

### Changed

- The `harper` peer dependency is now `^5.3.1` (was `>=5.3.1`). Harper 6, which the plugin has not been tested
  against, is outside the declared range, so npm reports a peer conflict for it. Harper 5.3.1 or later within 5.x
  is supported, as before.

## [0.1.0] - 2026-10-24

First npm release. Requires Harper 5.3.1 or later (`harper` peer dependency) on RocksDB. Design and contracts:
[DESIGN.md](DESIGN.md).

### Added

- **`Memory` resource** (REST at `urlPath`, default `/Memory`): client-chosen ids, create, revise, withdraw,
  pin/unpin, hybrid search (vector + full-text, reciprocal rank fusion), `bootstrap` session context within a
  character budget, and `super_user` bulk `import`. The `memory` database tables (`Memory`, `MemoryPin`,
  `ScopeGrant`, `MemoryWatch`) are not exported; the resource is the only reader and writer.
- **Scopes and grants:** `global`, `user:<id>`, `customer:<id>` and `team:<id>` labels. Every user reads and
  writes `user:<self>`; other labels come from `ScopeGrant` rows keyed `role:<role>` or `user:<username>`,
  including namespace wildcards (`customer:*`). Scope checks run inside queries, not as a filter on top-k.
- **Supersession:** a replacement hides the memory it supersedes from default search; withdrawing the
  replacement restores it. `PUT` returns similar memories as supersession candidates, optionally classified by
  a judge model, which `auto` mode applies on create.
- **Provenance flags:** memories citing a superseded or withdrawn memory as evidence get `needsReview` until
  their owner revises or confirms them.
- **Customer-content flag:** a `global` write naming a configured customer or host is committed but readable
  only by its owner and `customer:*` readers until rescoped or confirmed; an optional model check runs after
  commit.
- **Live updates:** real-time subscriptions on `/Memory` and `/Memory/<id>` (SSE, WebSocket) with
  delivery-time read checks, and watches (`POST /Memory/watch`) delivered on `/MemoryEvents`.
- **MCP tools** (`mcp: true`): `remember`, `revise`, `recall`, `get`, `withdraw`, `pin`, `unpin`, `confirm`,
  `confirm-scope` and `watch`, plus the `memory:///{id}` resource.
- **Exports** from `@harperfast/agent-memory`: `registerMemorySink` (runs inside the lifecycle transaction),
  `setPrincipalResolver` (map app-defined identities), and `resolvePrincipal` / `canReadLabels` (authorize
  other components with the same identity and grants).

[0.2.0]: https://github.com/HarperFast/agent-memory/releases/tag/v0.2.0
[0.1.5]: https://github.com/HarperFast/agent-memory/releases/tag/v0.1.5
[0.1.4]: https://github.com/HarperFast/agent-memory/releases/tag/v0.1.4
[0.1.3]: https://github.com/HarperFast/agent-memory/releases/tag/v0.1.3
[0.1.2]: https://github.com/HarperFast/agent-memory/releases/tag/v0.1.2
[0.1.1]: https://github.com/HarperFast/agent-memory/releases/tag/v0.1.1
[0.1.0]: https://github.com/HarperFast/agent-memory/releases/tag/v0.1.0
