# Balcha GYM Backend Foundation

This package contains the backend foundation, authentication and session services,
business APIs, and the authentication HTTP layer. It does not contain frontend migration.

## Requirements

- Node.js 22 (the installed MongoDB packages require Node.js 20.19 or newer)
- An explicitly configured MongoDB URI for local development
- The isolated MongoDB replica-set test fixture for backend tests and bootstrap verification
- Explicit local frontend origins and generated CSRF/rate-limit keys for development

## Local configuration

Copy `.env.example` to `.env` and replace placeholders locally:

```bash
cp server/.env.example server/.env
```

Never commit `.env` or real credentials.

Generate independent random secrets locally; do not use the placeholders in
`.env.example` as values. Configure `CSRF_HMAC_KEYS` as comma-separated
`key-id:base64url-key` entries and `CSRF_ACTIVE_KEY_ID` to select the active key.
`RATE_LIMIT_HMAC_KEY` is a separate base64url-encoded random key. Production startup
also requires HTTPS frontend origins, `TRUSTED_PROXY_MODE=cidrs`, and explicit narrow
`TRUSTED_PROXY_CIDRS` supplied by the deployment owner. Development origins must be
explicit local HTTP origins; proxy trust defaults to `none`.

Test mode is fail-closed: set `TEST_MONGODB_URI` and `TEST_MONGODB_DB_NAME`.
Test database connections are restricted to loopback MongoDB targets. The tests use
`MongoMemoryReplSet` on `127.0.0.1`; Atlas and remote MongoDB hosts are rejected.

## Commands

Run the backend development process:

```bash
npm run dev --prefix server
```

Run backend tests:

```bash
npm test --prefix server
```

Run backend lint:

```bash
npm run lint --prefix server
```

The one-time interactive Owner bootstrap command is available for explicitly configured
non-production environments:

```bash
npm run bootstrap:owner --prefix server
```

It refuses production and test mode, requires `MONGODB_URI` and `MONGODB_DB_NAME`,
and requires a TTY that supports hidden password entry. Production bootstrap remains
disabled until a separately approved procedure exists. Tests call the bootstrap service
directly against the isolated replica-set fixture.

Scan legacy Locker records and persist malformed layouts and unresolved Member references
for review:

```bash
npm run quarantine:legacy-lockers --prefix server
```

The command is local-only: it accepts only a single literal `127.0.0.1` `mongodb://`
endpoint with an explicit database path matching `MONGODB_DB_NAME`. It rejects production
and test modes, hostnames, SRV and multi-host URIs, URI query options (including proxy and
replica-set options), and malformed or ambiguous database paths, regardless of whether
settings came from the shell or `.env`. It connects with direct single-host routing, requires a local
transaction-capable replica set (mongos is rejected), checks transaction support before
loading application models or creating indexes, then reuses that same connection for the
scan. The scan runs in a transaction, keeps source Locker records
unchanged, and creates pending reviews without applying repairs. Its report distinguishes
Lockers inspected, anomalies detected, reviews inserted, and existing reviews deduplicated.
Review IDs use issue-specific v2 fingerprints derived from the authoritative raw BSON
source in the same transaction; full source snapshots are retained separately. Unsupported
fingerprint values abort detection rather than collapsing to a shared identity. Existing
legacy review records are preserved and may coexist with a new v2 review after rollout.

## Locker read APIs

Both Locker read endpoints require an active Owner or Receptionist session. The route
validates the session and the service revalidates and fences it inside its transaction.
GET requests do not require a CSRF token. Responses use the standard
`{ "status": "ok", "data": ... }` envelope and receive the existing private, no-cache
headers.

### `GET /api/lockers`

Optional query parameters:

- `limit`: page size, default `25`, maximum `100`.
- `cursor`: opaque keyset cursor validated and scoped to the Locker listing.

Lockers with missing or invalid numbers are returned first in stable `_id` order and
marked `review_required`; valid Locker numbers follow in ascending order. The response
data contains `lockers`, `pageSize`, `nextCursor`, and `previousCursor`. Each Locker
DTO contains its public `id`, `number`, `status`, derived `occupiedCount`, `availableCount`,
`reviewRequiredCount`, and four slot DTOs ordered by `slotNumber`. A slot is available
only when its layout is valid and its Member reference is explicitly `null`. An
occupied slot exposes only the Member resource ID, public Member ID, name, and photo
URL. Counts are derived and never stored.

Keyset pagination continues through the invalid-number bucket and then crosses into
the valid-number bucket. BSON numeric values, including `Decimal128`, are validated
without lossy conversion.

Malformed Locker numbers or layouts, active anomaly-review records, duplicate Locker
numbers, unresolved Member references, and archived Member references are reported as
`review_required`. Malformed or quarantined Locker layouts expose four review-required slots. An
unresolved or archived Member slot is unavailable and exposes no Member details.
Other well-formed slots may still be reported normally. Raw Locker records and anomaly
review evidence are never included in the response.

### `GET /api/locker-assignments`

At least one filter is required:

- `lockerNumber`: positive Locker number; resolves to the Locker ObjectId.
- `slotNumber`: integer from `1` to `4`.
- `memberId`: public Member ID (`GYM-...`) or Member resource ID.

Filters may be combined. Optional `limit` and `cursor` use the same `25` default and
`100` maximum as Locker listing. History is ordered newest first by `(createdAt, _id)`.
The response data contains `events`, `pageSize`, `nextCursor`, and `previousCursor`.
Cursor values are validated and bound to the active filter set. There is no unfiltered
global history query.

Event DTOs whitelist the event ID, Locker number, slot number, action, Member reference,
and timestamp. Member details are limited to public identifiers and name; archived
Members expose only their resource ID. Historical actor attribution comes only from
the stored actor snapshot (`id`, `name`, and `role`). Legacy events without a valid
snapshot remain readable with the `actor` field omitted.

These GET operations do not create or modify Locker anomaly-review records, Locker
documents, Members, or assignment events. Existing scan and mutation workflows remain
responsible for anomaly-review records. History is read-only and append-only records
are neither rewritten nor backfilled.

New Locker assignment and release history events retain an immutable actor snapshot
(`id`, `name`, and `role`) from the authenticated Staff record at event time, alongside
the existing `actorStaffId` reference. Historical Locker events are not rewritten;
legacy events may have no `actorSnapshot`, and reads leave that field absent.

Run the existing frontend independently:

```bash
npm run dev
npm run test
npm run test:e2e
npm run lint
npm run build
```

The backend listens only on `127.0.0.1` by default and is not wired into Vite in this phase.

## Security and lifecycle notes

- Staff credentials use Argon2id (`m=19456`, `t=2`, `p=1`, 32-byte output). The initial
  Owner operation and all multi-record security operations must use transactions.
  Session and invitation TTL indexes are cleanup-only; request authorization must
  check expiry explicitly. The active Owner count is indexed for queries but cannot be
  enforced by a simple unique index; transactional updates to the AuthControl singleton
  provide the concurrency fence.
- Session and invitation records persist SHA-256 token hashes only. The Owner bootstrap
  CLI never accepts passwords as arguments, prints no password, and fails if secure
  hidden terminal input is unavailable.
- The authentication rate limiter stores atomic shared counters in MongoDB, keyed by
  HMAC-SHA-256 fingerprints rather than raw identifiers, IP addresses, or invitation
  tokens. The service currently allows 5 login failures per normalized identifier/IP
  pair, 30 login attempts per IP, 5 invitation attempts per invitation-fingerprint/IP
  pair plus 10 per IP, 5 password-change failures per staff/IP pair, and 20
  password-change attempts per IP per 15-minute window. Pre-auth challenge creation
  separately allows 5 attempts per invitation-fingerprint/IP pair and 10 per IP per
  15-minute window. These thresholds are implementation defaults and require policy
  review before production use. Rejections return a `Retry-After` duration based on
  the remaining window calculated with MongoDB server time. All backend instances
  must use the same explicitly provisioned HMAC key (minimum 32 bytes) and database;
  there is no default key. Counter writes use the
  MongoDB primary and TTL cleanup is bounded to the rate-limit window plus one hour.
  Rotating the HMAC key invalidates existing counters and can reset active limits.
  Storage or index-initialization failures raise an error; callers must fail closed
  rather than proceed with the protected operation.
- Authentication mutations require an exact configured Origin and synchronizer CSRF
  token where applicable. Authenticated GET requests may omit Origin; a supplied
  Origin must still be allowlisted. Credentialed CORS is restricted to configured
  origins and is not a substitute for these checks.
- Session and pre-auth cookies are HttpOnly, SameSite=Lax, host-only, and Secure in
  production. Production frontend and API origins must be same-site. Session CSRF
  tokens are stable per session and returned only to the frontend in login/session
  JSON; pre-auth CSRF tokens are challenge-bound. Neither is stored in browser
  persistent storage.
- Owners manually deliver one-time invitation tokens. Issuance returns the raw token
  once in a no-store response; no recovery endpoint or external delivery provider is
  configured. A lost response requires invitation replacement.
- Security audit events are append-only and have no automatic TTL deletion. Retention
  remains an operational policy decision.
- SIGINT and SIGTERM use persistent handlers. Concurrent shutdown calls/signals share
  one cleanup attempt. HTTP idle connections close immediately; active connections
  receive the configured grace period and are then forcibly closed. MongoDB
  disconnection is attempted even if HTTP cleanup fails. A failed cleanup is logged
  and rejects the attempt; a later signal or explicit call retries only cleanup that
  did not succeed. Successful shutdown clears the lifecycle so the server can start
  again.
- Pino receives sanitized error objects: raw error messages and stack traces are not
  logged, including during startup, request handling, and shutdown. HTTP error
  responses do not include raw stack traces.
- Mongoose 9 uses the MongoDB 7.9 driver line, and mongodb-memory-server 12 resolves
  MongoDB 7.10. Both satisfy the MongoDB driver's patched versions for
  `GHSA-qmhq-mh7j-xr7c` (7.8.0+) and `GHSA-77w5-j825-v4qm` (7.8.0+ on 7.x).
  The upgrade from Mongoose 8 is required because its current 8.x line declares
  MongoDB `~6.20.0`, which cannot include the SRV-advisory fix.
