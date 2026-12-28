# plaud

![CI](https://github.com/danielgwilson/plaud/actions/workflows/ci.yml/badge.svg)
![npm](https://img.shields.io/npm/v/plaud)

Export, sync, search, and de-duplicate Plaud recordings with speaker-labeled transcripts and optional AI summaries.

## Official Plaud Tools Exist Now

Plaud now ships official tooling. For supported auth and general terminal use, start with Plaud's official CLI:

```bash
npm install -g @plaud-ai/cli
```

Official docs:
- [Plaud CLI](https://docs.plaud.ai/plaud-mcp-cli/cli)
- [Plaud MCP](https://docs.plaud.ai/plaud-mcp-cli/mcp)

This package remains an **unofficial advanced exporter** for JSON-first and bulk workflows that Plaud's official CLI does not yet cover. Use it when you specifically need stable machine-readable output, bulk transcript/summary export, ZIP export, or the packaged agent skill.

## Disclaimer

This is an **unofficial** project (not affiliated with Plaud). It uses a captured Plaud bearer token and private web endpoints, so it may break if Plaud changes their web app.

Operational note: Plaud's private web API may reject non-browser request fingerprints at the edge even when the bearer token is valid. The CLI sends browser-like request headers, including a web user-agent, to match Plaud's web app requests.

Security note: **do not** share tokens or `*.har` files (HARs often contain `Authorization` headers).

## Terminology

Plaud’s web UI uses “Files”. This CLI uses `files` as the primary command group, with `recordings` kept as an alias for compatibility: `plaud files …` (preferred) or `plaud recordings …`.

## Install (npm)

Global (recommended for frequent use):

```bash
npm i -g plaud
plaud auth login
```

No install (convenient for agents/one-offs):

```bash
npx -y plaud auth status --json
```

## Install (skill)

```bash
npx -y skills add -g danielgwilson/plaud --skill plaud
```

## Publishing (maintainers)

This repo is configured for npm **trusted publishing** from GitHub Actions.

- Workflow: `.github/workflows/publish.yml`
- npm Trusted Publisher workflow filename: `publish.yml`

## Install (local)

```bash
git clone https://github.com/danielgwilson/plaud.git
cd plaud
npm install
npm link
```

Requirements:
- Node.js 22+ (tested on Node 24)

## Auth

Sign in (opens Chrome; saves the session to `~/.config/plaud/config.json`, mode 0600):

```bash
plaud auth login
```

Check it:

```bash
plaud auth status
plaud doctor
```

| Command | What it does |
| --- | --- |
| `plaud auth login` | Sign in through the browser. `--force` signs in again when already signed in. |
| `plaud auth login --with-token` | Save a token read from stdin instead (checked with Plaud first; `--no-verify` skips that). |
| `plaud auth login --har <path>` | Take the token from a HAR export. Last resort: HARs hold sensitive data. |
| `plaud auth status` | Who is signed in, where the token comes from, and when access ends. |
| `plaud auth token` | Print the current token for piping into another command. `--refresh-token` prints the refresh token. |
| `plaud auth refresh` | Renew the 24-hour token now. Normally automatic. |
| `plaud auth logout` | Remove the saved token from this machine. |

**How long a sign-in lasts.** Workspace access lasts about 24 hours. The service can reject renewal before the refresh token expires, especially after a machine has been offline. Browser login saves the recorder API’s secure HTTP-only session cookies alongside the tokens in the private local config. When renewal is rejected, the CLI uses that sign-in to request a fresh session for the same account and workspace. This recovery is local to the machine where you signed in. Token export and SSH copy omit browser cookies. Logout removes the local config.

The online status response includes `browserRecoveryUntil`, the advertised expiry of the browser renewal cookie, usually about 30 days from login. The service can revoke it earlier. If the browser session expires, sign in again. Refresh JSON distinguishes a later access expiry (`advanced`) from a successful request that left the existing expiry unchanged. Use `auth refresh --reexchange` to test the browser recovery path. It requests a new workspace session and may invalidate a copy of the old session on another machine.

**Login won't make things worse.** If the saved token still works and lasts longer than the new one, login keeps it and says so (exit 2, `EXISTING_TOKEN_LONGER`). To replace it anyway, run `plaud auth logout` first.

### Headless machines

A server or VM can't open the browser, so sign in on a machine that can and pipe the session over ssh:

```bash
plaud auth login
plaud auth token --refresh-token | ssh my-server plaud auth login --with-token
```

The token travels on ssh's stdin, so it never shows up in a command line or on screen. The server renews the 24-hour token itself until the session ends, then needs the same pipe again after the next sign-in. For an older fixed token, pipe `plaud auth token` instead.

Non-interactive ssh shells often don't load nvm, so `plaud` may not be on the server's PATH over ssh. Link it somewhere that is (`ln -s "$(command -v plaud)" ~/.local/bin/plaud` on the server) or call it by its full path.

Older names still work but print a pointer to the new one: `auth show` (now `status`), `auth set --stdin` (now `login --with-token`), `auth import-har` (now `login --har`), `auth clear` (now `logout`), and `auth push` (now the pipe above; it still copies fixed tokens).

Or via env var (no local storage):

```bash
export PLAUD_AUTH_TOKEN="eyJ..."
```

Tip (Node 22+): you can also use Node’s `--env-file` if you want to load a local `.env` without adding any dependency to the CLI:

```bash
node --env-file .env "$(command -v plaud)" auth status --json
```

## Export

Create a single ZIP (default):

```bash
plaud files export --zip
```

Export to a directory:

```bash
plaud files export --out ./plaud-transcripts --formats txt,json,md
```

## Download a single recording

```bash
plaud files list --json --limit 10
plaud files download <id> --out ./plaud-download --what transcript,summary,json
plaud files download <id> --out ./plaud-download --what audio --audio-format opus
plaud files link <id>
```

`files link` prints the recording's Plaud web app URL without calling the API. `files list`, `files get` and `files search` JSON include the same link as `url`.

## Upload a local audio file

```bash
plaud files upload ./interview.m4a --title "Candidate interview" --json
```

This does what the Plaud web app's "Import audio" does, so the new file is transcribed and summarized like any recording. Progress goes to stderr; stdout is the result (`--json` gives `id`, `url`, `title`, `sizeBytes`, `parts`, `durationSec`).

- Plaud stores MP3. An `.mp3` uploads as-is. Any other audio or video file (m4a, wav, ogg, opus, mp4, ...) is converted first with the same ffmpeg settings the web app uses (mono, 16 kHz), so **ffmpeg must be installed** (`brew install ffmpeg`). Plaud's native `.asr` files are not supported.
- Files are sent in 5 MB parts, so a multi-hour recording works. Limits match the web app: up to 500 MB, at least 1 second, at most 5 hours.
- A file with the same title as an existing one is refused (`DUPLICATE`); pass `--title` to rename it or `--allow-duplicate`. `--tag <tagId>` files it under a tag.
- Failures return stable codes: `DUPLICATE`, `INVALID_FORMAT`, `FILE_TOO_LARGE`, `TOO_SHORT`, `TOO_LONG`, `FFMPEG_MISSING`, `UPLOAD_NETWORK_ERROR`, `CONFIRM_UNCERTAIN` (check `files list` before retrying), `FILE_NOT_FOUND`.
- Check transcription with `plaud files tasks --file-id <id>`; undo an upload with `plaud files trash <id>`.

## Edit a recording

```bash
plaud files rename <id> "Candidate interview"
plaud files transcript edit <id> --segment 0 --text "Corrected sentence." --dry-run
plaud files transcript replace <id> --find "Plod" --with "Plaud"
plaud files notes list <id> --json
plaud files notes set <id> <noteId> --file summary.md
```

- `rename` changes the title, like editing it in the web app.
- `transcript edit` replaces the text of one segment (zero-based index; the `trans_result` array in `files get --json`). `transcript replace` is a literal, case-sensitive find and replace across all segments. Both keep speaker names and timings, and `--dry-run` shows the change without writing it. Transcript writes replace the whole transcript, so use `--expect-version <n>` (from `versionRead`) to refuse if the recording changed since you read it, and `--expect-text` on `transcript edit` to guard against a shifted segment index.
- `notes list` shows the summary and any other notes with their ids. `notes set` changes a note's text (the summary is a note); the summary's title is fixed by Plaud. `notes delete` removes a note, but Plaud refuses to delete the auto summary. To regenerate a summary instead, use `plaud files rerun <id> --wait`.

## Folders (tags)

Plaud's web app calls these folders; this CLI calls them tags. A file sits in at most one folder.

```bash
plaud files tags list --json
plaud files tags create "Hiring" --color "#c149eb"
plaud files tags rename "Hiring" --name "Hiring 2026"
plaud files tags add <tagId> <fileId> [<fileId>...]   # move files into a folder
plaud files tags clear <fileId>                        # take files out of their folder
plaud files tags delete "Hiring 2026" --yes
```

- `rename` also changes `--icon` and `--color`. A folder can be named by its id or by its name (case-insensitive; a name shared by two folders is refused, so use the id).
- **`delete` moves every file in the folder to the trash** (within a few seconds), not just out of the folder. Without `--yes` it refuses and lists the files it would trash; with `--yes` it returns `trashedFileIds`, so `plaud files restore <ids...>` undoes it. Clear files you want to keep first.
- A duplicate folder name returns `DUPLICATE`.

## Account usage

```bash
plaud account stats            # files, hours recorded, recent daily average
plaud account stats --json --daily
plaud account quota --json
```

`stats` reads the same numbers as the web app's usage page. Durations are milliseconds, like `files list`. `quota` reports the transcription quota only for plans that have a limit; other plans answer `isStarter: false` with no quota. Both are read-only.

## Delete permanently

```bash
plaud files trash <id>            # reversible: plaud files restore <id>
plaud files delete <id> --yes     # permanent, only for files already in the trash
```

`files delete` is the web app's "Delete permanently" and **cannot be undone**: the recording, audio and transcript are gone. Plaud's server itself does **not** check the trash: a raw delete removes an active recording too (checked on a test clip), so this CLI is the safeguard. It refuses unless every id is already in the trash (one active or unknown id blocks the whole batch and nothing is deleted), it needs `--yes`, and it reads the files back afterwards (`deletedIds`, `stillPresentIds`). Files still present after the call return `DELETE_INCOMPLETE` (exit 1); an outcome it cannot confirm returns `CONFIRM_UNCERTAIN`.

## Share a recording

Sharing sends content to other people, so nothing is shared by default: you pick the mode, the content, and confirm with `--yes`.

```bash
plaud files share get <id>                                    # what is shared now (read-only)
plaud files share create <id> --to ann@example.com --content transcript,summary --yes
plaud files share create <id> --public --content transcript --expire 2026-12-31 --yes
plaud files share revoke <id>                                 # remove the public link
plaud files share remove <id> <recipientId>                   # stop sharing with one person
```

- **Private** (`--to <email>`; repeat or comma-separate): Plaud **emails each recipient** a link that only they can open. You must pick a mode: with neither `--to` nor `--public` the command refuses.
- **Public** (`--public`, must be explicit): anyone with the URL can open the content, until `--expire` (`2026-12-31` means the end of that day in UTC; a date-time needs `Z` or an offset). The CLI reads the link back to check the expiry took; if it did not, or a create fails midway, it removes the link again and reports `CONFIRM_UNCERTAIN` with `stillShared` in `meta` when it could not confirm. A recording that already has a public link is refused; revoke it first.
- The public URL is a secret: treat `share create --public` and `share get` output like a password and do not paste it into tickets or chat unless that is the point.
- `--content` takes `audio`, `transcript`, `summary`, `overview` (comma-separated), and `--note <noteId>` adds specific notes. Highlights are not supported. Recordings in the trash cannot be shared.
- Without `--yes` the command only prints what it would do, including how long the link stays open. A share request is sent once and never retried; if a reply is lost you get `CONFIRM_UNCERTAIN` (not retryable): check `share get` before trying again. `--json` returns the public `url`.

## Speaker labels

```bash
plaud files speakers list <id>
plaud files speakers rename <id> --from "Speaker 2" --to "Person A"
plaud files speakers apply <id> --map '{"Speaker 1":"Person A","Speaker 2":"Person B"}' --dry-run
```

`speakers apply` writes a whole assignment to one recording in a single request. `--map` (or `@file.json`) maps the original diarizer label to a name; `--segments` names individual segments by `segment_uid` or exact `start_time`/`end_time` when one label must be split across people. It only changes segments that are still generic (pass `--overwrite` to replace names already typed), rewrites matching labels in the AI summary unless `--no-summary`, and fails with `CONFLICT` if `--expect-version` no longer matches. `--summary-map '{"Pat Lee":"Speaker 2"}'` replaces other summary text as whole words, such as a wrong name or a first name; on its own it rewrites only the summary. Re-running the same assignment is a no-op. See `docs/CONTRACT_V1.md` for the output fields.

## Local Store, Search, and De-Dupe

For larger libraries, sync file details into a private local store. The store is local-only, content-addressed, and kept outside the current working directory by default. By default, sync stores readable JSON details, transcripts, and summaries on your machine with restrictive file permissions.

```bash
plaud files sync
plaud files search "project kickoff"
plaud files search "project kickoff" --snippets
plaud files dupes --by content
plaud store status
plaud store path
plaud store verify
```

The default store location follows the OS data directory conventions. You can override it per command or process:

```bash
plaud files sync --store ./scratch-store --max 50
PLAUD_STORE_DIR=./scratch-store plaud files search "follow up"
```

De-dupe is intentionally conservative:
- a rename or metadata edit creates a new snapshot
- unchanged transcript or summary content reuses the existing content blob
- `plaud files dupes --by content` groups matching transcript/summary content
- `plaud files dupes --by snapshot` only groups fully identical snapshots

Search output is metadata-only by default. Search itself uses available local title, transcript, summary, tag, and speaker text. Pass `--snippets` only when you want transcript/summary excerpts in stdout. Use `--ids-only` for compact agent-safe result lists.

Search is a candidate generator, not proof of exhaustive coverage. Every `files search --json` response includes `data.coverage` and `meta.coverageWarnings`; agents should read those fields before claiming they found "all" matching recordings.

Important recall traps:
- speaker/name matches only work when the speaker or name was detected or present in searchable text; unlabeled `Speaker 1` / `Speaker 2` segments can hide relevant recordings
- date filters, speaker/name queries, exact names, and project names improve precision but can reduce recall
- `data.coverage.riskFactors.truncated` means more candidate entries existed than were returned; increase `--limit` before treating the set as reviewed
- generic speaker terms, very short aliases, and broad multi-term fuzzy queries are high-risk and may return noisy candidate pools
- alluded-to projects may not contain the project name at all
- a comprehensive pass should triangulate: broad topical terms, aliases, adjacent people, date sweeps, generic-speaker risk, and targeted transcript review of candidates

For "all", "complete", or "thorough" retrieval tasks, include a coverage receipt in your answer: the queries and filters you used, broad result counts, confirmed IDs, suspected misses, and the lossy filters/search fields that limit the claim.

Use `plaud store clear --yes` to delete the local store. This never clears Plaud cloud data, and the command refuses dangerous paths such as `/`, your home directory, and the current working directory.

Notes:
- `plaud files export` prints a JSON summary to stdout; progress goes to stderr.
- `plaud files sync` prints a JSON summary to stdout; progress goes to stderr.
- (`plaud recordings …` is supported as an alias for `plaud files …`.)
- Tokens are stored at `~/.config/plaud/config.json` with `0600` permissions.

## Agent-first JSON contract

See `docs/CONTRACT_V1.md`.
