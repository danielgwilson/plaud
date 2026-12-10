# Plaud CLI v1 contract (agent-first)

This document defines **stable**, machine-readable behavior for agents and scripts.

Note: `plaud recordings …` is supported as an alias for `plaud files …`.

## Output rules

- When you pass `--json`, the command prints **exactly one JSON object** to stdout.
- Progress/status logs go to **stderr**.
- For mutation-style commands, stdout is always JSON (even without `--json`):
  - `plaud files download`
  - `plaud files export`
  - `plaud files trash`
  - `plaud files share create|get|revoke|remove`
  - `plaud files delete`
  - `plaud files restore`
  - `plaud files tags add`
  - `plaud files tags clear`
  - `plaud files tags create`
  - `plaud files tags rename`
  - `plaud files tags delete`
  - `plaud files rerun`
  - `plaud files speakers rename`
  - `plaud files speakers apply`
  - `plaud files sync`
  - `plaud files search`
  - `plaud files dupes`
  - `plaud store verify`
  - `plaud store clear`

## JSON envelope

### Success

```json
{
  "ok": true,
  "data": {},
  "meta": {}
}
```

`meta` is optional.

### Failure

```json
{
  "ok": false,
  "error": {
    "code": "AUTH_MISSING",
    "message": "No auth token. Run `plaud auth login`.",
    "retryable": false,
    "http": { "status": 401 }
  },
  "meta": {}
}
```

`error.http` and `meta` are optional.

## Exit codes

- `0`: success
- `1`: failure (unexpected, transient, or upstream error)
- `2`: user action required (missing auth, invalid input, invalid HAR, etc.)

## Error codes

These are best-effort and may expand in the future:

- `AUTH_MISSING` (exit `2`)
- `AUTH_INVALID` (usually exit `1`)
- `NOT_FOUND` (exit `1`)
- `RATE_LIMITED` (exit `1`, `retryable: true`)
- `UPSTREAM_5XX` (exit `1`, `retryable: true`)
- `TIMEOUT` (exit `1`, `retryable: true`)
- `VALIDATION` (exit `2`)
- `CONFLICT` (exit `2`)
- `EXISTING_TOKEN_LONGER` (exit `2`): login kept the saved token because it still works and ends later; nothing was saved (`auth login`; `auth logout` first to replace it)
- `NO_REFRESH_TOKEN` (exit `2`): the saved token is a fixed one and can't renew (`auth token --refresh-token`, `auth refresh`)
- `LOGIN_FAILED` (exit `1`): the browser sign-in failed, timed out, or its window was closed first (`auth login`)
- `AUTH_EXPIRED` (exit `2`): the token's `exp` has passed (`auth token`, deprecated `auth push`)
- `REMOTE_NEWER` (exit `2`): the remote's token lasts longer than this one; nothing was pushed (deprecated `auth push`, override with `--force`)
- `REMOTE_FAILED` (exit `1`): ssh or the remote `plaud` failed (deprecated `auth push`; `retryable: true` when ssh couldn't connect)
- `REMOTE_TIMEOUT` (exit `1`, `retryable: true`): ssh didn't answer in time (deprecated `auth push`; the message says whether the token may have been saved)
- `REMOTE_CHECK_FAILED` (exit `1`): the token was saved on the remote but `plaud doctor` there failed, or still uses a different token (deprecated `auth push`)
- `CHECK_FAILED` (exit `1`)
- `UNKNOWN` (exit `1`)

## Commands (JSON schemas by example)

### Saved credentials and when access ends (`expiry`)

Two kinds of saved credential exist:

- **Renewable session** (sign-ins since late 2026): a 24-hour workspace token plus a refresh token. Every command renews the 24-hour token itself (`POST /user-app/auth/workspace/refresh/<workspaceId>`) when it has less than a minute left, and once more if Plaud rejects it mid-command, then retries that call. Plaud hands back the same token until it has run out, so renewing earlier gains nothing; the config is only rewritten when the token changes, and never over a login or logout that happened meanwhile. `PLAUD_AUTH_TOKEN` is never renewed. The refresh token's own `exp` is fixed when the session starts, about 30 days later, and renewing never moves it. That date is when access ends.
- **Fixed token** (older sign-ins): one token that lasts about 300 days and can't renew. Its `exp` is when access ends.

`auth status`, `auth login`, `auth refresh` and `doctor` report that end date as `expiry`, read from the token claims with no network call:

```json
{
  "issuedAt": "2026-12-09T20:35:03.000Z",
  "expiresAt": "2027-01-08T20:35:03.000Z",
  "daysLeft": 29.9,
  "expired": false,
  "expiresSoon": false
}
```

Every field is `null` when the token has no readable numeric `exp`. `daysLeft` is rounded down to one decimal. `expiresSoon` is true inside the warning window, compared on exact time: 7 days for a renewable session, 14 for a fixed token (`doctor --warn-days` changes it; `0` never warns). Outputs that report `expiry` also carry `renewable` (true for a session).

When a renewal is refused, the command prints one line to stderr (`plaud: couldn't renew the saved session (…)`), carries on with the current token, and the API call fails if that token has run out. If the new token can't be saved, the command still uses it and says so on stderr. `plaud auth refresh` renews on demand and reports the error instead: `AUTH_INVALID` only when Plaud says the session is over, otherwise retryable.

### `plaud auth status --json`

Success:
```json
{
  "ok": true,
  "data": {
    "hasToken": true,
    "source": "config",
    "tokenRedacted": "eyJhbG…abcd",
    "renewable": true,
    "expiry": { "expiresAt": "2027-01-08T20:35:03.000Z", "daysLeft": 29.9, "expired": false, "expiresSoon": false },
    "accessExpiresAt": "2026-12-10T20:35:03.000Z",
    "validation": { "ok": true, "me": { "status": 0, "user": { "email": "…" } } }
  }
}
```

`source` is `config` or `env:PLAUD_AUTH_TOKEN`. `accessExpiresAt` is when the current 24-hour token runs out (the same as `expiry.expiresAt` for a fixed token). Exit `1` when Plaud rejects the token.

Failure (`exit 2`):
```json
{
  "ok": false,
  "error": { "code": "AUTH_MISSING", "message": "No token set", "retryable": false },
  "meta": { "hasToken": false, "source": null }
}
```

### `plaud auth login --json`

Without options, opens Chrome on the web app, waits for sign-in, then saves the signed-in workspace session from the app's local storage. If the app hasn't saved one, it asks the signed-in page for a new one. If neither works, it saves the 24-hour token alone and says it won't renew.

Success:
```json
{
  "ok": true,
  "data": {
    "saved": true,
    "via": "web-storage",
    "renewable": true,
    "tokenRedacted": "eyJhbG…abcd",
    "expiry": { "expiresAt": "2027-01-08T20:35:03.000Z", "daysLeft": 30 },
    "validation": { "ok": true, "me": { "user": { "email": "…" } } }
  }
}
```

`via` is `web-storage`, `minted`, `header-only` (24-hour token, no renewal), `legacy-token` (an older fixed token), `har`, `token` or `refresh-token`. With `header-only`, `windowClosedEarly: true` means the sign-in window was closed before the session could be read (run `auth login --force` again and leave the window open for a session that renews).

Already signed in with a working token and no `--force`: `{ "ok": true, "data": { "alreadyLoggedIn": true, "message": "…", "tokenRedacted": "…", "expiry": { … } } }`.

Options:
- `--with-token`: read a token from stdin instead of opening a browser. A refresh token (from `auth token --refresh-token`) is renewed once right away and saved as a renewable session. A plain token is checked with Plaud first (`/user/me`); `--no-verify` skips that.
- `--har <path>`: take a bearer token from a HAR export. A refresh token (from the app's renewal call) is preferred and renewed into a session; otherwise the 24-hour workspace token is saved as is.
- `--force`: open the browser even when already signed in.

Refusals, all before anything is written:
- A saved token that Plaud still accepts and that ends later than the new one (`EXISTING_TOKEN_LONGER`, exit `2`; `meta.currentExpiry`, `meta.newExpiry`, `meta.checked`). If Plaud can't confirm the saved one, it is kept too, with `retryable: true` and `meta.checked: false`. Run `plaud auth logout` first to replace it.
- A captured token (browser or HAR) that Plaud rejects (`AUTH_INVALID`, exit `1`). If Plaud can't be reached to check it, it is saved and `validation.ok` is `false`.
- The config couldn't be written (`UNKNOWN`, exit `1`).
- Not a JWT (`VALIDATION`, exit `2`), rejected by Plaud (`AUTH_INVALID`, exit `1`), Plaud unreachable while checking (that error code, `retryable: true`, exit `1`).
- Browser sign-in failed or timed out, or the sign-in window was closed (or the browser quit) before sign-in finished (`LOGIN_FAILED`, exit `1`). Closing only the first tab doesn't count: login keeps waiting while any tab of that window is open, since sign-in can move to a provider's tab. If a token was seen before the window closed, it is used.

Notes:
- Plaud's private web API may reject non-browser request fingerprints at the edge. The CLI intentionally sends browser-like request headers, including a web user-agent, so valid tokens continue to behave like Plaud web-app requests.

### `plaud auth token`

Prints the current token and a newline to stdout, renewing it first if needed. No JSON: it exists to be piped. `--refresh-token` prints the saved refresh token instead, to sign in another machine:

```bash
plaud auth token --refresh-token | ssh my-server plaud auth login --with-token
```

Exit `2` with nothing on stdout and the reason on stderr: `AUTH_MISSING` when not signed in, `AUTH_EXPIRED` when the token (or, with `--refresh-token`, the session) has run out and couldn't be renewed, or `NO_REFRESH_TOKEN` for `--refresh-token` when the saved token is a fixed one.

### `plaud auth refresh --json`

Success:
```json
{ "ok": true, "data": { "renewed": true, "saved": "written", "tokenRedacted": "eyJhbG…abcd", "accessExpiresAt": "2026-12-10T20:35:03.000Z", "expiry": { "expiresAt": "2027-01-08T20:35:03.000Z" } } }
```

`saved` is `written`, or `unchanged` when Plaud handed back the same token (it does until the current one runs out). Plaud renewed but the config couldn't be written: `UNKNOWN`, exit `1`, `meta.saved: "failed"`. A login or logout ran at the same moment, so nothing was written over it: `CONFLICT`, exit `2`, `retryable: true`.

`NO_REFRESH_TOKEN` (exit `2`) for a fixed token, `AUTH_INVALID` (exit `1`) when Plaud refuses (the session has probably ended).

### `plaud auth logout --json`

Success:
```json
{ "ok": true, "data": { "cleared": true, "hadToken": true, "envTokenSet": false } }
```

Removes `~/.config/plaud/config.json`. It doesn't unset `PLAUD_AUTH_TOKEN`.

### Deprecated auth commands

Still accepted, hidden from help, and each prints `plaud: \`plaud auth <old>\` is deprecated; use \`<new>\`.` to stderr. Their JSON is unchanged from 0.1.22.

| Old | New | Difference |
| --- | --- | --- |
| `auth show --json` | `auth status --json` | `show` makes no network call and no renewal; its `data` has no `validation`. |
| `auth set --stdin --json` | `auth login --with-token --json` | `set` saves without the longer-token check or the `/user/me` check (a refresh token is still renewed once). |
| `auth import-har <path> --json` | `auth login --har <path> --json` | `import-har` skips the longer-token check. `data`: `{ "imported": true, "tokenRedacted": "…" }`. |
| `auth clear --json` | `auth logout --json` | `data`: `{ "cleared": true }`. |
| `auth push <host> --json` | `auth token --refresh-token \| ssh <host> plaud auth login --with-token` | See below. Refuses a renewable session (`VALIDATION`, exit `2`). |

`auth push <host>` copies a fixed token over ssh in three calls (`ssh -T -o BatchMode=yes -o ConnectTimeout=15 -- <host> '<command>'`): `<remote-bin> auth show --json`, `<remote-bin> auth set --stdin --json` with the token on stdin, then `<remote-bin> doctor --json` unless `--no-verify`. `--remote-bin <path>` puts that path's folder first on the remote `PATH` (nvm keeps `node` beside `plaud`). It refuses, before writing anything: no local token (`AUTH_MISSING`), an expired one (`AUTH_EXPIRED`), one Plaud rejects (`AUTH_INVALID`), or a remote token that lasts longer (`REMOTE_NEWER`, unless `--force`). ssh problems give `REMOTE_FAILED` or `REMOTE_TIMEOUT`; a failing or mismatched remote doctor gives `REMOTE_CHECK_FAILED`. Each ssh call times out after 60 s (`PLAUD_SSH_TIMEOUT_MS`); `PLAUD_SSH_BIN` overrides `ssh`.


### `plaud whoami --json`

Success:
```json
{ "ok": true, "data": { "me": { "user": { "email": "…" } }, "raw": false } }
```

Notes:
- `--raw` returns the full `/user/me` response and may include signed URLs.

### `plaud doctor --json`

Checks, in order: `token.present`, `token.expiry`, `token.valid`, `api.listRecordings`. Read them by `name`, not position.

`token.expiry` fails only once access has ended (see `expiry` above). Within the warning window (7 days for a renewable session, 14 for a fixed token, or `--warn-days <n>`) it passes and carries a `warning` string, so a scheduled job can alert before anything breaks without treating it as an outage. Its `detail` reads `renews daily until <date> (<n> days left)` for a session and `expires <date> (<n> days left)` for a fixed token.

Success:
```json
{
  "ok": true,
  "data": {
    "checks": [
      { "name": "token.present", "ok": true },
      { "name": "token.expiry", "ok": true, "detail": "renews daily until 2027-01-08 (5 days left)", "warning": "Session ends 2027-01-08 (5 days left). Run `plaud auth login --force` to start a new session, then `plaud auth token --refresh-token | ssh <host> plaud auth login --with-token` for any other machine using it." },
      { "name": "token.valid", "ok": true, "detail": null },
      { "name": "api.listRecordings", "ok": true }
    ],
    "expiry": { "expiresAt": "2027-01-08T20:35:03.000Z", "daysLeft": 5, "expired": false, "expiresSoon": true },
    "renewable": true
  }
}
```

Failure:
```json
{
  "ok": false,
  "error": { "code": "CHECK_FAILED", "message": "One or more checks failed", "retryable": false },
  "meta": {
    "checks": [{ "name": "token.expiry", "ok": false, "detail": "expired 2026-12-02" }, { "name": "api.listRecordings", "ok": false, "detail": "…" }],
    "expiry": { "expiresAt": "2026-12-02T01:50:35.000Z", "expired": true }
  }
}
```

### `plaud files list --json`

Success:
```json
{
  "ok": true,
  "data": {
    "count": 2,
    "items": [
      {
        "id": "…",
        "name": "…",
        "durationMs": 1234,
        "createdAtMs": 1700000000000,
        "createdAt": "2024-01-01T00:00:00.000Z",
        "modifiedAtMs": 1700000000000,
        "modifiedAt": "2024-01-01T00:00:00.000Z",
        "url": "https://web.plaud.ai/file/…"
      }
    ],
    "page": { "limit": 25, "skip": 0, "nextSkip": 25, "hasMore": true, "scanned": 25 },
    "sort": { "field": "created", "order": "desc" },
    "filter": { "from": null, "to": null }
  },
  "meta": { "includeTrash": false }
}
```

### `plaud files get <id> --json`

Success:
```json
{ "ok": true, "data": { "recording": { "id": "…", "trans_result": [] }, "url": "https://web.plaud.ai/file/…" } }
```

`url` opens the recording in the Plaud web app. `files list` and `files search` items carry the same field.

### `plaud files link <id> --json`

Builds the link locally, with no auth or network call:
```json
{ "ok": true, "data": { "id": "…", "url": "https://web.plaud.ai/file/…" } }
```

Failure (not found):
```json
{ "ok": false, "error": { "code": "NOT_FOUND", "message": "Recording not found", "retryable": false } }
```

### `plaud files upload <audio-file> --json`

Uploads a local file like the web app's Import audio. Progress lines go to stderr. Success:
```json
{
  "ok": true,
  "data": {
    "id": "…",
    "url": "https://web.plaud.ai/file/…",
    "tagged": false,
    "title": "interview",
    "fileType": "MP3",
    "transcoded": true,
    "sizeBytes": 7413776,
    "parts": 2,
    "durationSec": 847.09
  }
}
```

`durationSec` is `null` when `ffprobe` is not installed (the length check is skipped).

Failure: `error.code` is one of `DUPLICATE`, `INVALID_FORMAT`, `FILE_TOO_LARGE`, `TOO_SHORT`, `TOO_LONG`, `FFMPEG_MISSING`, `UPLOAD_NETWORK_ERROR`, `CONFIRM_UNCERTAIN`, `UPLOAD_FAILED`, `FILE_NOT_FOUND`, `INVALID_ARGUMENT`, or `AUTH_MISSING` (exit 2).

### Edit commands

`files rename <id> <title>`, `files transcript edit|replace <id>`, and `files notes list|set|delete <id>` print a JSON envelope (a missing required option is reported by the argument parser as plain text, exit 1).

```json
{ "ok": true, "data": { "id": "…", "action": "files.transcript.replace", "dryRun": false, "written": true, "changed": 1, "changes": [{ "index": 0, "before": "…", "after": "…" }] } }
```

`files rename` returns `{ id, action, title, url, response }`; `files notes list` returns `{ id, count, notes }` where each note has `data_id`, `data_type`, `data_title`, `data_content`. Invalid input (empty title, bad or missing segment or note, `--expect-version` or `--expect-text` mismatch, unreadable `--file`, changing the summary's title, deleting the auto summary) returns `error.code` `VALIDATION` with exit 2. Transcript commands return `versionRead`; `notes set` returns `before`, `notes delete` returns `deleted`.

### Folder commands

`files tags create|rename|delete` print a JSON envelope: `create` returns `{ action, tag: { id, name, icon, color } }`, `rename` returns `{ action, tag, before }`, `delete` returns `{ action, deleted, trashedFileIds, note }`. A duplicate name returns `error.code` `DUPLICATE` (exit 1); a delete whose outcome cannot be confirmed returns `CONFIRM_UNCERTAIN` (check `files tags list`). Bad input, an ambiguous or unknown folder name, or `delete` without `--yes` returns `VALIDATION` (exit 2).

### `plaud account stats --json` and `plaud account quota --json`

Read-only. `stats` returns `{ totalFiles, totalDays, totalDurationMs, totalTranscribedDurationMs, recent30DaysDailyAvgMs, previous30DaysDailyAvgMs, mostActiveHour, maxFilesInOneDay, maxDurationMsInOneDay }`, plus `daily: [{ day, files, durationMs }]` with `--daily`. `quota` returns `{ isStarter, canNotify, quota }`; `quota` is `null` on plans without a limit. `maxFilesInOneDay` and `maxDurationMsInOneDay` are two separate records (usually different days). `mostActiveHour` is passed through from Plaud and its timezone is not documented. Failures use the standard error codes (`AUTH_INVALID`, `UNKNOWN`, ...), exit 1.

### `plaud files delete <id...> --yes`

Permanent deletion of files already in the trash. Success: `{ action: "delete", requested, deletedIds, stillPresentIds, response }`; `stillPresentIds` is read back after the call; if it is not empty the result is a failure envelope (`DELETE_INCOMPLETE`, exit 1) carrying the same data in `meta`, and if the read-back itself fails the result is `CONFIRM_UNCERTAIN`. The server does not check the trash, so the CLI does. Without `--yes`, or when any id is not in the trash or not found, nothing is deleted and the result is `VALIDATION` (exit 2).

### Share commands

`files share create <id>` needs a mode (`--to <email>` private, which makes Plaud email the recipients, or `--public`), `--content` (and/or `--note`) and `--yes`; without `--yes` it exits 2 with `VALIDATION` and a sentence saying what would happen. Public success: `{ id, mode: "public", url, expireAt, content, note }`. Private success: `{ id, mode: "private", recipients, content, share }`. `files share get <id>` returns `{ id, public: { url, shareKey, expireAt, content, createdAt } | null, private: { recipients: [{ recipientId, contact, status }] } | null }`. `share revoke` returns `{ id, action, revoked: true, stillShared: false }`; `share remove` returns `{ id, recipientId, action, removed }`. Share requests are never retried. When a request may or may not have taken effect (a lost reply, an expiry that did not take, a link still open after revoke) the result is a failure envelope with `error.code` `CONFIRM_UNCERTAIN`, `retryable: false` and `meta.stillShared` (`true`, `false` or `null` for unknown). A recording that already has a public link returns `VALIDATION`. In `share get`, `private` is `{ unrecognized: true, keys }` if Plaud's answer has no recipients list.

### `plaud files download <id>`

Success:
```json
{
  "ok": true,
  "data": {
    "id": "…",
    "outDir": "/abs/path",
    "written": [{ "kind": "audio", "path": "/abs/path/file.opus", "bytes": 123 }]
  }
}
```

Notes:
- `--what` supports: `transcript,summary,json,audio`
- `--audio-format` supports: `opus` (preferred) or `original`

### `plaud files export`

Success:
```json
{
  "ok": true,
  "data": {
    "exportDate": "2026-02-28T00:00:00.000Z",
    "totalFiles": 10,
    "successful": 10,
    "failed": [],
    "includesTrash": false,
    "since": null,
    "until": null,
    "outDir": null,
    "zipPath": "/abs/path.zip"
  }
}
```

### `plaud files sync`

Success:
```json
{
  "ok": true,
  "data": {
    "storeDir": "/abs/store",
    "scanned": 10,
    "selected": 10,
    "changed": 2,
    "unchanged": 8,
    "currentChanged": 2,
    "blobWrites": 4,
    "failed": [],
    "status": { "recordings": 10, "snapshots": 12, "blobs": 30 }
  },
  "meta": {
    "includeTrash": false,
    "what": { "json": true, "transcript": true, "summary": true }
  }
}
```

Notes:
- Sync writes a private local store outside the current working directory by default.
- Sync stores readable local JSON details, transcript text, and summary text unless narrowed with `--what`.
- A metadata edit such as a rename creates a new snapshot.
- Unchanged transcript/summary content reuses existing content-addressed blobs.

### `plaud files search <query>`

Success:
```json
{
  "ok": true,
  "data": {
    "storeDir": "/abs/store",
    "totalIndexed": 10,
    "items": [
      {
        "id": "synthetic-id",
        "snapshotHash": "sha256...",
        "name": "Synthetic title",
        "score": 1.23,
        "createdAt": "2026-01-01T00:00:00.000Z",
        "modifiedAt": "2026-01-01T00:00:00.000Z",
        "durationMs": 1234,
        "snippet": null,
        "hashes": { "snapshot": "sha256...", "metadata": "sha256...", "details": "sha256..." }
      }
    ],
    "coverage": {
      "exhaustive": false,
      "mode": "text",
      "fieldsSearched": ["name", "transcript", "summary", "tags", "speakers"],
      "warnings": [
        "Search results are candidates, not proof of exhaustive corpus coverage."
      ],
      "riskFactors": {
        "totalIndexedEntriesAfterFilters": 10,
        "uniqueRecordingsAfterFilters": 10,
        "dateFiltered": false,
        "historicalSnapshotsIncluded": false,
        "snippetsIncluded": false,
        "genericSpeakerEntries": 3,
        "entriesWithoutSpeakers": 0,
        "missingTranscriptEntries": 0,
        "missingSummaryEntries": 0,
        "candidateEntriesBeforeLimit": 10,
        "returnedLimit": 20,
        "truncated": false
      }
    }
  },
  "meta": {
    "localOnly": true,
    "snippets": false,
    "coverageWarnings": [
      "Search results are candidates, not proof of exhaustive corpus coverage."
    ]
  }
}
```

Notes:
- Search output is metadata-only by default, but matching uses available local title, transcript, summary, tag, and speaker text.
- Pass `--snippets` to include snippets from local transcript/summary content.
- Pass `--ids-only` for compact agent-safe result lists.
- `coverage.exhaustive` is always `false`; filters and searches produce candidates, not proof that no relevant recording exists elsewhere.
- `riskFactors.truncated` means more candidate entries existed than were returned. Increase `--limit` and keep triangulating before claiming completeness.
- With `--all-snapshots`, entry counts include historical snapshots and can exceed `uniqueRecordingsAfterFilters`; one recording may appear more than once.
- Speaker/name searches depend on detected local speaker metadata and searchable text. Generic speakers such as `Speaker 1` can hide relevant recordings.
- `coverage.warnings` also flags high-risk query shapes such as generic speaker terms, very short aliases, and broad multi-term fuzzy searches.
- For comprehensive retrieval, combine exact terms with aliases, adjacent people, broad topical searches, date sweeps, generic-speaker checks, and targeted transcript review.
- Completeness-oriented answers should include a coverage receipt: queries, filters, result counts, confirmed IDs, suspected misses, and known lossy assumptions.

Failure when no query is provided:
```json
{ "ok": false, "error": { "code": "VALIDATION", "message": "Provide a query or pass --all to list local records.", "retryable": false } }
```

Failure when a date filter is invalid:
```json
{ "ok": false, "error": { "code": "VALIDATION", "message": "Invalid --from date. Use YYYY-MM-DD or ISO-8601.", "retryable": false } }
```

### `plaud files dupes`

Success:
```json
{
  "ok": true,
  "data": {
    "storeDir": "/abs/store",
    "by": "content",
    "groups": [
      {
        "hash": "sha256...",
        "count": 2,
        "items": [{ "id": "synthetic-id", "snapshotHash": "sha256...", "name": "Synthetic title" }]
      }
    ]
  },
  "meta": { "localOnly": true }
}
```

Failure when `--by` is invalid:
```json
{ "ok": false, "error": { "code": "VALIDATION", "message": "Invalid --by value \"bogus\". Use snapshot, metadata, details, transcript, text, summary, or content.", "retryable": false } }
```

### `plaud store status --json`

Success:
```json
{ "ok": true, "data": { "storeDir": "/abs/store", "recordings": 10, "snapshots": 12, "blobs": 30, "updatedAt": "2026-01-01T00:00:00.000Z" } }
```

### `plaud store verify`

Success:
```json
{ "ok": true, "data": { "storeDir": "/abs/store", "recordings": 10, "snapshots": 12, "blobs": 30, "ok": true, "missing": [] } }
```

### `plaud store clear --yes`

Success:
```json
{ "ok": true, "data": { "storeDir": "/abs/store", "removed": true } }
```

Notes:
- `store clear` refuses filesystem root, home-directory parents, and current-working-directory parents.
- Existing custom store directories must contain a Plaud store index unless `--i-understand-this-deletes-arbitrary-path` is passed.

### `plaud files trash <id...>`

Success:
```json
{ "ok": true, "data": { "ids": ["…"], "action": "trash", "response": { "status": 0 } } }
```

### `plaud files restore <id...>`

Success:
```json
{ "ok": true, "data": { "ids": ["…"], "action": "restore", "response": { "status": 0 } } }
```

### `plaud files tags list --json`

Success:
```json
{ "ok": true, "data": { "count": 1, "tags": [{ "id": "…", "name": "…" }] } }
```

### `plaud files tags add <tagId> <id...>`

Success:
```json
{ "ok": true, "data": { "ids": ["…"], "action": "tags.add", "tagId": "…", "response": { "status": 0 } } }
```

### `plaud files tags clear <id...>`

Success:
```json
{ "ok": true, "data": { "ids": ["…"], "action": "tags.clear", "response": { "status": 0 } } }
```

### `plaud files rerun <id>`

Success:
```json
{ "ok": true, "data": { "id": "…", "action": "rerun", "waited": false, "response": { "status": 0 } } }
```

### `plaud files tasks --json`

Success:
```json
{ "ok": true, "data": { "count": 2, "tasks": [{ "file_id": "…", "task_type": "transcript" }] } }
```

### `plaud files speakers list <id> --json`

Success:
```json
{ "ok": true, "data": { "id": "…", "totalSegments": 162, "mappings": [{ "originalSpeaker": "Speaker 2", "speaker": "Person A", "count": 10 }] } }
```

### `plaud files speakers rename <id> --from "Speaker 2" --to "Person A"`

Success:
```json
{ "ok": true, "data": { "id": "…", "action": "files.speakers.rename", "dryRun": false, "changed": 10 } }
```

### `plaud files speakers apply <id> --map '{"Speaker 1":"Person A","Speaker 2":"Person B"}'`

Applies a whole speaker-name assignment to one recording in a single `PATCH /file/{id}`. Always prints JSON.

Success:
```json
{
  "ok": true,
  "data": {
    "id": "…",
    "action": "files.speakers.apply",
    "dryRun": false,
    "versionRead": 7,
    "changed": 10,
    "alreadyApplied": 0,
    "skippedRenamed": 0,
    "unmatchedLabels": [],
    "unmatchedSegments": 0,
    "summaryReplacements": 3,
    "totalSegments": 162,
    "written": true,
    "response": { "status": 0 }
  }
}
```

Failure when `--expect-version` does not match (`exit 2`, nothing written):
```json
{
  "ok": false,
  "error": { "code": "CONFLICT", "message": "Recording version is 8, expected 7. Re-read the recording (`plaud files get <id> --json`) and retry.", "retryable": false },
  "meta": { "versionRead": 8, "expectedVersion": 7 }
}
```

Notes:
- `--map <json|@file>` is an object of original (diarizer) label to new name. It matches segments by `original_speaker`.
- `--segments <json|@file>` is an array of per-segment names: `[{ "start_time": 1234, "end_time": 5678, "speaker": "Person A" }]`. An entry matches by `segment_uid` when it has one, otherwise by exact `start_time` and `end_time` (ms). Use it when one original label must be split across people. It wins over `--map` per segment.
- `--summary-map <json|@file>` is an object of summary text to replacement, for text the label rule below cannot reach (a name that was already in the summary, or a first name). Each key is replaced as a whole word in a string `ai_content`, in the same single pass as the label rule, and wins over it for the same text. On its own it writes only `ai_content`. It cannot be combined with `--no-summary`.
- Provide at least one of `--map`, `--segments`, and `--summary-map`.
- `@file` reads the JSON from that file path. Names must be non-empty strings; invalid input fails with `VALIDATION` (`exit 2`) before any request is made.
- By default only segments that are still generic (`speaker` equals `original_speaker`) change; names already typed or applied are never overwritten. They are counted in `skippedRenamed`. Pass `--overwrite` to replace them.
- `alreadyApplied` counts matched segments that already carry the requested name. They are not written and not counted as skipped.
- `unmatchedLabels` lists `--map` labels no segment uses. `unmatchedSegments` counts `--segments` entries that matched no segment.
- `versionRead` is the recording `version` before the write (`null` when absent). Pass it as `--expect-version <n>` to fail with `CONFLICT` instead of overwriting a recording that changed since you read it.
- Unless `--no-summary` is set, whole-token occurrences of each `--map` label in a string `ai_content` are replaced with the new name, but only when every segment with that original label ended up with the same new name. `Speaker 1` never matches inside `Speaker 10`. A non-string `ai_content` is left alone. `summaryReplacements` is the number of replacements.
- If nothing would change the command returns `ok` with `changed: 0`, `written: false`, and makes no write, so re-running the same assignment is safe. `--dry-run` computes the same result and never writes.
- The write body carries `support_mul_summ: true`, `trans_result` only when segments changed, and `ai_content` only when the summary changed.
