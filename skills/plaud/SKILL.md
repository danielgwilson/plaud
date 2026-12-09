---
name: plaud
description: Use this skill whenever you need to list/search/download/export Plaud files (audio, transcripts, AI summaries), manage tags/speakers, or trash/restore items from app.plaud.ai using the plaud CLI (agent-first, JSON-friendly).
---

# Plaud (agent-first CLI)

Use this skill to pull content out of Plaud in a way that’s reliable for agents: stable `--json` envelopes, local search, explicit paging/filters, and honest coverage boundaries.

## Prime directive: optimize for recall

Completeness and accuracy matter more than efficiency. Treat every search result as a candidate set until you have checked the coverage warnings and run enough compensating searches.

Hard filters and tidy result lists are not proof of completeness:

- A speaker/name search only finds recordings where the name was detected, labeled, or appears in searchable text. It can miss unlabeled `Speaker 1` / `Speaker 2` recordings.
- An exact project search can miss allusions, nicknames, old names, misspellings, and conversations where the project is implied but never named.
- Date filters can hide older context or recordings with surprising timestamps.
- A clipped top-N result list can hide additional candidates. If `data.coverage.riskFactors.truncated` is true, increase `--limit` and keep triangulating.
- Generic speaker terms, very short aliases, and broad multi-term fuzzy queries are high-risk candidate generators, not evidence of completeness.
- `--ids-only` protects tokens and privacy, but it does not make the result exhaustive.
- `--snippets` validates candidates; it does not prove that non-returned recordings are irrelevant.

## Default workflow (read-only)

- Sanity check: `plaud doctor --json`
- Browse recent files: `plaud files list --limit 25` (table) or `plaud files list --json --limit 25`
- Drill in: `plaud files get <id> --json`
- Link for a person to open: `plaud files link <id>` prints the web app URL; `files list`, `files get` and `files search` JSON carry it as `url`
- Pull content into an explicit scratch/export directory: `plaud files download <id> --out <dir> --what transcript,summary,json`

## Common tasks

- Download audio: `plaud files download <id> --out <dir> --what audio --audio-format opus`
- Bulk export a scoped range: `plaud files export --zip --since 2026-01-01 --until 2026-02-01`
- Local store search: `plaud files sync --max 200`, then `plaud files search "keyword" --ids-only`
- Include snippets only when transcript/summary excerpts are appropriate for stdout: `plaud files search "keyword" --snippets`
- Trash / restore: `plaud files trash <id>` and `plaud files restore <id>`
- Sharing: `plaud files share get <id>` is read-only, but its output includes the public URL, which is a secret (anyone with it can open the content): do not paste it into tickets, chat or logs. `share create <id> --to <email> --content transcript,summary --yes` makes Plaud EMAIL a link to a real person; `--public` makes a link anyone can open. Both publish content, so only create a share when the user asked for that exact share (recipient, content, mode); never guess a recipient, and prefer a private share. Remove with `share revoke <id>` (public) or `share remove <id> <recipientId>`. After a `CONFIRM_UNCERTAIN`, check `share get` before trying again; never retry a send blindly.
- Permanent delete (cannot be undone): `plaud files delete <id> --yes`, only for files already in the trash. Never run it on a recording the user did not explicitly ask to destroy; prefer `trash`.
- Account usage (read-only): `plaud account stats --json` (totals in ms; add `--daily` for per-day counts) and `plaud account quota --json`.
- Upload a local audio file (like the web app's Import audio): `plaud files upload <audio-file> [--title "..."] --json`. MP3 uploads as-is; other formats are converted to MP3 first and need ffmpeg. Limits: 500 MB, 1 second to 5 hours, 5 MB parts. A duplicate title is refused unless you pass `--title` or `--allow-duplicate`. Check transcription with `plaud files tasks --file-id <id>`. This writes to the user's account, so only upload files the user asked for, and trash a test upload when done.
- Folders (called tags here): `plaud files tags list --json`, `tags create "Name"`, `tags rename <idOrName> --name "New"`, `tags add <tagId> <id>` (moves a file into the folder), `tags clear <id>`. `tags delete <idOrName> --yes` moves every file in the folder to the trash (it lists them first and returns `trashedFileIds`), so clear files you want to keep first.
- Speaker labels (per recording): `plaud files speakers list <id> --json` and `plaud files speakers rename <id> --from "Speaker 2" --to "Person A"`
- Apply a whole speaker assignment in one write: `plaud files speakers apply <id> --map '{"Speaker 1":"Person A","Speaker 2":"Person B"}' --dry-run`, then drop `--dry-run`; it keeps names already typed, rewrites the summary labels, and accepts `--expect-version <n>` (see `versionRead`) to avoid overwriting a recording that changed. To fix a wrong name in the summary text, add `--summary-map '{"Wrong Name":"Speaker 2","Wrong":"Speaker 2"}'` (whole words; works on its own).
- Re-run transcript/summary: `plaud files rerun <id> --wait`
- Edit a recording (writes to the account, so only on files the user asked you to change): `plaud files rename <id> "Title"`, `plaud files transcript replace <id> --find X --with Y --dry-run`, `plaud files transcript edit <id> --segment <n> --text "..."`, `plaud files notes list <id> --json` then `plaud files notes set <id> <noteId> --file summary.md`. Use `--dry-run` first on transcript edits.

## Recall-first search workflow

For comprehensive retrieval, do not stop after one exact query or one filter.

1. Start with a broad local store query:
   - `plaud files search "topic or person" --ids-only --json`
2. Read `meta.coverageWarnings` and `data.coverage.riskFactors` before judging completeness.
   - If `truncated` is true, increase `--limit` and treat the first response as incomplete.
   - If warnings mention generic speaker terms, short aliases, or multi-term fuzzy search, add more precise/adjacent queries before making a claim.
3. Run adjacent searches:
   - aliases: `Jordan`, `J. Lee`, `Jordan Lee`
   - project variants: `Project Atlas`, `Atlas project`, old names, related people, adjacent domain terms
   - people/context: cofounders, advisors, customers, topic terms, dates
   - unlabeled-speaker risk: `Speaker 1`, `Speaker 2`, `unknown`, title-known names
4. Use `--from` / `--to` to narrow only after a broad pass has established the likely time range.
5. Use `--snippets` only on likely candidates or query variants that need validation.
6. For final answers, state the coverage receipt: queries used, broad counts, high-confidence IDs, suspected misses, and why filters may be lossy.

Bad pattern:

> `plaud files search "Project Atlas"` returned two results, so these are all Project Atlas conversations.

Good pattern:

> Exact search for `Project Atlas` returned two direct hits. Adjacent searches for related people and domain language returned more candidates, so I am treating the exact hits as confirmed direct matches and the adjacent hits as review candidates. Coverage remains non-exhaustive because allusions, unlabeled speakers, and missing transcript/summary text can hide relevant recordings.

For hard fuzzy asks such as "conversations involving disagreement, urgency, or a difficult decision" or "entries with unlabeled speakers whose identities may be inferable from context", build a small query matrix first. Include direct terms, aliases, adjacent people, emotional or domain vocabulary, and generic speaker terms. Review snippets or transcripts for the resulting candidate set before making a completeness claim.

The following names and projects are synthetic examples.

Example for a person:

```bash
plaud files search "Jordan Lee" --ids-only --json
plaud files search "Jordan" --ids-only --json
plaud files search "J. Lee" --ids-only --json
plaud files search "Speaker 1 Jordan" --ids-only --json
```

Example for an alluded-to project:

```bash
plaud files search "Project Atlas" --ids-only --json
plaud files search "billing migration" --ids-only --json
plaud files search "invoice reconciliation" --ids-only --json
plaud files search "pilot customer rollout" --snippets --json
```

## Paging and filtering (precision tools, not proof)

- Prefer filters over dumping everything only after you have considered recall risk:
  - Last N: `plaud files list --json --last 30d --limit 50`
  - Date range: `plaud files list --json --from 2026-02-01 --to 2026-03-01 --limit 50`
- Page forward: `plaud files list --json --skip 50 --limit 50`
- If results change during paging, anchor with `--to` (or use a narrower range) and retry.
- If a user asks for "all", "complete", "comprehensive", or "thorough", filters are only one evidence source. Add a broad recall pass and explicitly report known blind spots.

## Auth (only when needed)

If `plaud doctor --json` indicates missing or ended auth:

- Interactive: `plaud auth login` (opens Chrome, the person signs in, the session is saved). Only a person can do this step; ask them, don't try to sign in for them.
- Headless/remote, from a machine that is signed in: `plaud auth token --refresh-token | ssh <host> plaud auth login --with-token` (the token goes over ssh stdin). For an older fixed token, pipe `plaud auth token` instead.
- Ephemeral: `PLAUD_AUTH_TOKEN=... plaud doctor --json` (nothing saved).
- HAR import (`plaud auth login --har <path>`) is a last resort: HARs often contain sensitive data.

How long access lasts:
- Sign-ins since late 2026 give a renewable session: the CLI renews its 24-hour token by itself until the session ends about 30 days after sign-in. Renewing never moves that date, so someone has to sign in about monthly.
- Older sign-ins gave a fixed token lasting about 300 days.
- `expiry` in `plaud auth status --json` or `plaud doctor --json` is the end date either way, and `renewable` says which kind it is. `doctor` fails `token.expiry` once it has passed and adds a `warning` 7 days before for a session (14 for a fixed token). Scheduled jobs should surface that warning.
- Before asking someone to sign in again, check `expiry` on every machine: another may still hold a working session that the pipe above can copy.
- `plaud auth login` won't replace a saved token that still works and lasts longer (exit 2, `EXISTING_TOKEN_LONGER`). Don't work around it with `auth logout` unless the person asked to replace the token.

Never run `plaud auth token` except piped straight into another command: it prints a full token.

Older command names (`auth show`, `auth set --stdin`, `auth import-har`, `auth clear`, `auth push`) still work but are deprecated; use the names above.

## Hard constraints (security)

- Never print/paste full tokens or HAR contents into chat/logs.
- Never pass tokens via CLI flags (use login/stdin/config/env).
- Prefer `--json` outputs; treat non-JSON text as human-only.
- `plaud files sync` stores readable local JSON details, transcript text, and summary text unless narrowed with `--what`; set `PLAUD_STORE_DIR` for scratch/temporary runs.
- Do not paste transcript/summary snippets into public issues, docs, or logs unless the user explicitly asks.

## JSON contract (for tool use)

- Stable machine-readable behavior is documented in `docs/CONTRACT_V1.md`.
- `files search --json` includes `data.coverage` and `meta.coverageWarnings`; read them before making claims about completeness.

## Public-package note

This is an unofficial CLI. Prefer Plaud's official tooling for supported auth and ordinary terminal use; use this CLI when you need JSON-first export, local store search, or de-duplication.
