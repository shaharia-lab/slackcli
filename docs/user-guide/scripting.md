# Scripting SlackCLI from shell scripts and AI agents

SlackCLI is built to be driven by scripts, cron jobs, and AI agents as much as by
hand.

## `--json`

Every read command supports `--json`: `conversations list`, `conversations read`,
`conversations get`, `conversations unread`, `conversations members list`,
`search messages`, `search channels`,
`search people`, `saved list`, `canvas list`, `canvas read`, `canvas comments`, `canvas sections`, `team info`,
`usergroups list`, `usergroups read`, `emoji list`, `emoji get`, `files info`,
`files read`, `files transcript`, `users info`, `users list`, `messages list-drafts`,
`messages list-scheduled`, `auth whoami`, `auth list`.

The writing commands support it too — `messages send`, `messages edit`, `messages delete`,
`messages react`, `messages unreact`, `messages draft`, `messages send-draft`, `messages delete-draft`, `messages schedule`,
`messages delete-scheduled`, `emoji add`, `emoji remove`, `canvas create`, `canvas edit`, the `saved` write verbs
(`add`, `update`, `complete`, `reopen`, `remove`), the `usergroups` write verbs (`create`, `update`, `add`,
`remove`, `enable`, `disable`), the `conversations` membership write/self
verbs (`members add`, `members remove`, `join`, `leave`),
`conversations mark-read`, and `users set-status` and `users clear-status` — where it returns the
identity of what was just written instead of the human success line.

JSON goes to **stdout**. Progress spinners, warnings, error messages, and the
update-available notice go to **stderr**, so a pipe normally carries only data:

```bash
slackcli conversations read C1234567890 --json | jq '.messages[].text'
```

### Shapes

```bash
# Conversations, with a resolved users array so DM ids are not opaque
slackcli conversations list --json | jq '.conversations[] | {id, name}'
slackcli conversations list --json | jq '.next_cursor'

# Messages, with a resolved users array so IDs are not opaque
slackcli conversations read C123 --json | jq '.messages[] | {ts, user, text}'
slackcli conversations read C123 --json | jq '.users[] | {id, real_name}'

# Just the thread replies to one message
slackcli conversations read --permalink="$LINK" --json | jq -r '.messages[].text'

# Search hits with their permalinks
slackcli search messages "deploy failed" --json | jq -r '.matches[] | "\(.channel.name)\t\(.permalink)"'

# Unread channels that have mentions
slackcli conversations unread --json | jq '.unread_channels[] | select(.mention_count > 0)'

# Unread replies or mentions in followed threads (browser auth; the key is absent with an app token)
slackcli conversations unread --json | jq '.threads // empty | select(.has_unreads or .mention_count > 0)'

# Every unread message and unread thread reply in one call (browser auth)
slackcli conversations unread --messages --json \
  | jq -r '.unread_channels[] | select(.messages) | .name as $n | .messages[] | "\($n)\t\(.user)\t\(.text)"'

# A canvas as Markdown
slackcli canvas read F123 --json | jq -r '.markdown' > canvas.md
```

`--json` output for messages includes `ts`, `thread_ts`, `user`, `text`, `type`,
`reply_count`, `reactions`, `bot_id`, `blocks`, `attachments`, and file metadata
when a message has attachments.

## Keeping output small: `--fields` and `--limit`

Read commands print full Slack objects: block structures, edit metadata, team
IDs, flags. For an AI agent every byte is tokens and context, so ask only for
what you use. With `--json`, `--fields` keeps just the named fields:

```bash
slackcli conversations read C0123456789 --limit 50 --json --fields ts,user,text
slackcli users info U0123456789 --json --fields id,real_name,profile.email
```

- Comma-separated field names; a dot path selects a nested value and keeps its
  nesting (`profile.email` gives `{ "profile": { "email": "…" } }`). Through an
  array, a dot path selects from each element (`reactions.name`).
- A name is matched exactly and may contain spaces, as the labels printed by
  `--resolve-fields` do: `--fields "id,fields.Start Date"`. A key that itself
  contains a comma or a dot cannot be named; ask for its parent (`fields`).
- It applies to each item of the command's main list, or to the record itself
  for a command that prints one record. Every other top-level key — counts,
  `next_cursor`, `next_oldest`, `has_more`, the resolved `users` array — is kept
  as it is, so paging still works.
- Fields are printed in the order you list them. A field an item does not have
  is left out for that item, without an error; items are never dropped, so
  check the spelling if you get back `{}`.
- It needs `--json`. `--fields` without `--json`, an empty value, or a
  malformed one (`ts,,user`, `profile.`) exits 1 with `invalid_input` before
  any Slack call. Without `--fields`, output is exactly what it was.
- Pair it with `--limit`: fewer items shrink output as much as fewer fields.

Measured on a real workspace (bytes of stdout):

| Command | Full `--json` | With `--fields` | Saved |
| --- | ---: | ---: | ---: |
| `conversations read <channel> --limit 50`, `--fields ts,user,text` | 95,601 | 16,346 | 83% |
| `conversations list --limit 100`, `--fields id,name,is_member` | 8,625 | 3,204 | 63% |
| `search messages <query> --limit 20`, `--fields ts,user,text,channel.name,permalink` | 110,198 | 10,526 | 90% |
| `users list --limit 100`, `--fields id,name,email` | 2,108 | 1,092 | 48% |

Useful field sets, and what each command projects:

| Command | Projects | Useful `--fields` |
| --- | --- | --- |
| `conversations list` | each of `conversations` | `id,name,is_member` |
| `conversations read` | each of `messages` | `ts,user,text` (add `thread_ts,reply_count` for threads) |
| `conversations get` | `message` | `ts,user,text` |
| `conversations unread` | each of `unread_channels` | `id,name,mention_count` (with `--messages`: `id,name,messages.ts,messages.user,messages.text`) |
| `search messages` | each of `matches` | `ts,user,text,channel.name,permalink` |
| `search channels` | each of `channels` | `id,name` |
| `search people` | each of `people` | `id,name,real_name,profile.email` |
| `users list` | each of `users` | `id,name,email` |
| `users info` | the user record | `id,name,real_name,profile.email,tz` |
| `usergroups list` | each of `usergroups` | `id,handle,name` |
| `usergroups read` | the user group record | `id,handle,member_ids` |
| `saved list` | each of `items` | `type,channel_id,message.ts,message.text` |
| `canvas list` | each of `canvases` | `id,title,permalink` |
| `canvas read` | the canvas record | `id,title,markdown` |
| `canvas comments` | each of `comments` | `ts,user,text,replies` |
| `canvas sections` | each of `sections` | `id` |
| `files info` | the file record | `id,name,mimetype,size,permalink` |
| `files read` | the file record | `id,name,content` |
| `files transcript` | each of `cues` | `start,text` |
| `emoji list` | each of `emoji` | `name,url` |
| `emoji get` | the emoji record | `name,url` |
| `team info` | the workspace record | `id,name,domain` |
| `messages list-drafts` | each of `drafts` | `draft_id,channel_id,text` |
| `messages list-scheduled` | each of `scheduled_messages` | `scheduled_message_id,channel_id,post_at` |

Each command's `--help` lists its full `--json` shape. `conversations members
list` returns plain IDs, so it has no `--fields`.

## `--dry-run`

Every command that changes something in Slack takes `--dry-run`:
`messages send`, `edit`, `delete`, `react`, `unreact`, `draft`, `send-draft`, `delete-draft`,
`schedule`, `delete-scheduled`;
`conversations members add`, `members remove`, `join`, `leave`, `mark-read`;
`emoji add`, `remove`;
`saved add`, `update`, `complete`, `reopen`, `remove`;
`canvas create`, `edit`;
`usergroups create`, `update`, `add`, `remove`, `enable`, `disable`; and
`users set-status`, `clear-status`.

A dry run does everything except the write: it picks the workspace, resolves
the target, reads `--message-file` and parses `--blocks`, runs every check the
real command runs, and prints what would be done. It never prompts and needs no
`--yes`, so it is safe to run unattended, and it exits `0` on a valid preview.

```
$ slackcli messages send --recipient-id C0123456789 --message "Deploy done" --dry-run
Dry run: nothing was sent.
  Workspace: Acme Corp (acme)
  Action:    send message
  Target:    C0123456789 (#deploys)
  Text:      Deploy done
```

With `--json` the preview is one object on stdout:

```json
{
  "dry_run": true,
  "action": "send message",
  "workspace": { "name": "Acme Corp", "id": "T0123456789", "profile": "acme" },
  "target": { "kind": "channel", "id": "C0123456789", "name": "#deploys" },
  "payload": { "text": "Deploy done" }
}
```

- `action` names the write: `send message`, `edit message`, `add reaction`, `remove reaction`,
  `create draft`, `send draft`, `delete draft`, `schedule message`,
  `delete scheduled message`, `add channel members`,
  `remove channel members`, `join channel`, `leave channel`,
  `mark conversation read`, `add emoji`, `add emoji alias`, `remove emoji`,
  `add saved item`, `update saved item`, `complete saved item`, `reopen saved item`, `remove saved item`,
  `create user group`, `update user group`, `add user group members`,
  `remove user group members`, `enable user group`, `disable user group`,
  `set status`, `clear status`.
- `workspace.profile` is the profile key the workspace is stored under. With a
  [token from the environment](authentication.md#5-a-token-from-the-environment-nothing-stored)
  nothing is stored, and it is the variable's name (`SLACKCLI_TOKEN` or
  `SLACK_BOT_TOKEN`), as in `auth whoami`.
- `target.kind` is `channel`, `user` (a DM, which a dry run does not open),
  `group_dm` (a multi-person DM from `messages send --users`, carrying the user
  set as `ids` instead of a single `id`, with no name lookup),
  `message` (with `ts`), `draft`, `scheduled_message`, `emoji`, `usergroup` or
  `profile` (your own profile status, `name` only, no `id`). `thread_ts` is set for a
  thread reply. `name` (`#channel`, `@user`, the group's name) is looked up
  for display and left out when the lookup fails.
- `payload` is exactly what would be sent: the message `text` and `blocks`;
  `post_at` (Unix seconds) for a scheduled message, and for cancelling one the
  `channel_id` and `post_at` of the message found;
  `file`, `file_size`, the `files` list, `total_size` and `comment` for an
  upload (`file`/`file_size` describe the first file, `files`/`total_size` cover
  the whole set — one or many), or with `--broadcast --file` the `text`,
  `blocks` (image blocks with `slack_file.id: null`) and `reply_broadcast`
  in place of `comment`; the `emoji`; `file` and `bytes`, or
  `alias_for`, for an added custom emoji; the `todo_state`, `date_due` (Unix
  seconds, `0` for none) and, to complete or reopen, `mark` of a saved item; the `add` or
  `remove` user IDs for a channel; for a user group, the fields to set, or
  `{ added, removed, next, noop }` where `next` is the full member list the
  write would send; `status_text`, `status_emoji` and `status_expiration`
  (always `0`) for a profile status. `team` appears when `--team` is passed.

A dry run may make read calls (resolving a user group, reading its members,
loading a draft, finding a scheduled message, naming the target) but no write call. A failure is the real
command's failure: invalid input, a missing file, bad Block Kit JSON, an
unknown group, a draft or `saved` write command on an app token or a scheduled-message command
on a browser session exits `1` with the same error. **Slack checks permissions only on the real write**, so a dry run can
pass where the write is then refused (`missing_scope`, `not_in_channel`, …).

## Exit codes

`0` on success, `1` on failure. Without `--json`, a failure prints a message to
stderr; check the exit code rather than parsing that text.

```bash
if ! slackcli messages send --recipient-id="$CHANNEL" --message="$TEXT"; then
  echo "post failed" >&2
  exit 1
fi
```

## Errors under `--json`

With `--json`, a failing command writes **one single-line JSON object as the
last line of stderr**, writes nothing to stdout, and exits `1`. The spinner's
failure line is left out, so that last line parses on its own:

```json
{"error":{"code":"auth_failed","message":"Authentication failed for profile \"acme\" (Acme Corp, browser auth): invalid_auth","hint":"slackcli auth login-auto --workspace-url https://acme.slack.com","retryable":false,"slack_error":"invalid_auth"}}
```

| Field | Meaning |
|---|---|
| `code` | One of the codes below. React to this, never to `message`. |
| `message` | What went wrong, in words. Wording may change between releases. |
| `hint` | What to do next, when there is something specific: often a command to run. Optional. |
| `retryable` | `true` only for `rate_limited` and `network`: trying again unchanged can succeed. |
| `slack_error` | Slack's own error code, verbatim, when Slack returned one (`channel_not_found`, `missing_scope`, …). Optional. |
| `file_ids` | Known IDs of completed uploads that may remain in Slack after a failed image broadcast. An empty array means Slack returned no file IDs. Optional. |

| `code` | When | What to do |
|---|---|---|
| `auth_failed` | Slack refused the stored credentials (`invalid_auth`, `token_expired`, `token_revoked`, `not_authed`, `account_inactive`), refused a browser session with HTTP `401`/`403` (usually because it expired), a download returned Slack's sign-in page, or no workspace is configured | Log in again; `hint` has the command |
| `not_found` | The channel, user, message, file, canvas, draft, pending scheduled message, user group, profile or log run does not exist (`channel_not_found`, `user_not_found`, `invalid_scheduled_message_id`, `canvas_not_found`, …), or a channel name, `@handle` or email matched nothing, or a clip has no transcript to read (`files transcript`: Slack is still transcribing it, could not, or made none) | Fix the ID or name; for a transcript still being made, retry later |
| `permission_denied` | The identity may not do this (`missing_scope`, `not_in_channel`, `restricted_action`, `enterprise_is_restricted`, `team_is_restricted`, …), or the config directory `~/.config/slackcli` is not a directory or is owned by another user (macOS and Linux) | Join the channel, add the scope, or use another profile; for the config directory, `chown` it to your user or move it aside |
| `rate_limited` | Slack throttled the call (HTTP 429, `ratelimited`), or too many messages were scheduled for one channel in a short window (`restricted_too_many`) | Wait, then retry |
| `invalid_input` | A flag, argument, link or file the command cannot use (`--limit 0`, an ambiguous `--workspace`, a channel name or handle that matches more than one ID, bad `--blocks` JSON, a missing `--file`, a draft `send-draft` cannot send, a `--at` or `--in` that is unreadable, in the past or more than 120 days ahead (also Slack's `time_in_past`, `time_too_far`), a non-text file for `files read`, a file that is not an audio or video clip for `files transcript`, `invalid_ts`, …) | Fix the input |
| `network` | Slack could not be reached, answered with a 5xx, or failed to return usable upload IDs or process an image broadcast in time | Retry. If `file_ids` is present, check Slack for the message and uploads first |
| `confirmation_required` | A write needs `--yes` when stdin is not a terminal, or the prompt was declined | Pass `--yes` once the write is confirmed |
| `unsupported_auth_type` | The command needs the other auth type: drafts need browser auth, scheduled messages and the canvas sections, create and edit commands need an app token; `users set-status` and `users clear-status` reject a bot token (`xoxb`) because it cannot set a person's status; Slack's `not_allowed_token_type` | Use a profile of the other type. For profile status, use a user token (`xoxp`) or a browser session |
| `unknown` | Anything else | Read `message` |

```bash
out=$(slackcli conversations read "$CHANNEL" --json 2>err.txt) || {
  err=$(tail -n 1 err.txt)
  case "$(jq -r '.error.code' <<<"$err")" in
    rate_limited|network) sleep 30 ;;                       # retry later
    auth_failed) slackcli auth login-auto --headless ;;     # browser profiles
    *) jq -r '.error.message' <<<"$err" >&2; exit 1 ;;
  esac
}
```

Only the last line is the error object: a spinner or a warning can come before
it. An error object never carries a token, a message's text, a file's content or
a search query. Usage errors that Commander raises before the command starts
(an unknown option, a missing argument) are still plain text, with exit code
`1`. Commands without `--json` (`auth login`, `files download`, `logs clear`, …)
are unchanged. Two commands report a partial result on stdout with exit code
`1` instead of an error object, because something did happen:
`conversations members remove` (`failed` lists the users that were not removed)
and `messages send-draft` (`cleanup_error` when the message posted but the draft
could not be deleted). `auth whoami --json` and `auth list --check --json`
likewise report a refused or unreachable profile as their own result on stdout.

An empty result is *not* a failure: a search with no hits, or an unread list with
nothing in it, exits `0`. `conversations unread --json` prints
`{ "unread_channels": [] }` then (plus `threads` with browser auth), never empty
stdout. Test the data, not the exit code:

```bash
count=$(slackcli search messages "$Q" --json | jq '.total')
[ "$count" -gt 0 ] || echo "nothing found"
```

## Patterns

**Post and keep the timestamp**, so you can edit or react later. `--json` gives
you the channel, the timestamp, and the permalink in one object:

```bash
sent=$(slackcli messages send --recipient-id=C123 --message="Working…" --json)
ts=$(jq -r '.ts' <<<"$sent")

slackcli messages react --channel-id=C123 --timestamp="$ts" --emoji=eyes
slackcli messages edit --channel-id=C123 --timestamp="$ts" --message="Done ✅"
```

The permalink is handy for handing the message to a human, or for feeding it
straight back into any command that takes `--permalink`:

```bash
link=$(jq -r '.permalink // empty' <<<"$sent")
slackcli messages send --permalink="$link" --message="…and here is the log"
```

`permalink` is looked up after delivery and is omitted if that lookup fails, so
use `// empty` (or test the key) rather than assuming it is always there.

**Send a reviewed draft** and capture the posted message identity:

```bash
sent=$(slackcli messages send-draft "$DRAFT_ID" --workspace=rafael --yes --json)
ts=$(jq -r '.ts' <<<"$sent")
```

`send-draft` removes the draft after posting. If that cleanup fails, the command
exits nonzero but still emits `channel_id`, `ts`, and `cleanup_error` in JSON.
Check the posted message before retrying, to avoid a duplicate. Use
`messages delete-draft "$DRAFT_ID" --yes --json` to discard an unneeded draft.

**Send a long or multi-line body from a file**, instead of fighting shell
quoting — useful when the text is generated by an earlier step:

```bash
generate-release-notes > /tmp/notes.md
slackcli messages send --recipient-id=C123 --message-file=/tmp/notes.md --json
```

`--message` and `--message-file` are mutually exclusive, and an empty or
unreadable file is rejected before anything is posted, so a failed generation
step cannot silently post an empty message.

**Pipe the text in** with `--message-file -` when it is already in a variable
or comes from another command. Nothing is quoted for the shell and nothing is
written to disk:

```bash
printf '%s' "$REPORT" | slackcli messages send --recipient-id=C123 --message-file - --json

slackcli messages send --recipient-id=C123 --message-file - --json <<'MSG'
Build `main` failed:
  "tests" step, see $LOG
MSG
```

Quote the heredoc delimiter (`<<'MSG'`) so the shell leaves `$` and backticks
alone. One trailing newline is dropped; the rest is sent as is. Empty input, a
terminal on standard input, more than 1 MB, or a pipe that stays open for more
than 5 minutes exits 1 with `invalid_input`, and nothing is posted. The same
works on `messages edit` and `messages draft`.

**Reply into a thread from a link** — no ID juggling:

```bash
slackcli messages send --permalink="$SLACK_LINK" --message="On it"
```

**Pick an identity explicitly** in unattended jobs, rather than depending on
whichever workspace happens to be the default:

```bash
slackcli messages send --workspace=automation-bot --recipient-id=C123 --message="Nightly build green"
```

**Pin the identity for a whole script or job** with `SLACKCLI_WORKSPACE` instead
of repeating the flag. It applies only to that process environment, so it does
not change the default other terminals use, and `--workspace` still overrides
it:

```bash
export SLACKCLI_WORKSPACE=automation-bot
slackcli messages send --recipient-id=C123 --message="Nightly build green"
slackcli conversations read C123 --limit=5 --json
```

A value that matches no stored profile fails the command with
`Workspace not found: <value> (from SLACKCLI_WORKSPACE)` rather than falling back
to the default. See
[workspaces and profiles](workspaces.md#pin-a-workspace-for-one-shell).

**In a sandbox or CI job, pass a token in the environment** instead of
logging in. With `SLACKCLI_TOKEN` or `SLACK_BOT_TOKEN` set (and neither
`--workspace` nor `SLACKCLI_WORKSPACE`), every command uses that token and
nothing is stored, so a rotated token never leaves a stale profile on disk. The
value may be a placeholder that a proxy swaps for the real token; the workspace
comes from Slack's `auth.test`. Add `SLACKCLI_NO_UPDATE_NOTIFIER=1` to keep
`~/.config/slackcli` untouched entirely:

```bash
export SLACK_BOT_TOKEN=xoxb-your-bot-token SLACKCLI_NO_UPDATE_NOTIFIER=1
slackcli auth whoami --json | jq -r '.source'   # env_token
slackcli conversations list --json
```

A refused token fails with `auth_failed`, naming the variable and never its
value. See [authentication](authentication.md#5-a-token-from-the-environment-nothing-stored).

**Check the identity before a write**, so a job stops on an expired session or
the wrong workspace instead of failing halfway. `auth whoami` exits `1` unless
Slack accepted the credentials, and its `--json` object says which profile and
user were used:

```bash
me=$(slackcli auth whoami --json) || {
  echo "slack identity check failed: $(jq -r '.status' <<<"$me")" >&2   # auth_failed | unreachable
  exit 1
}
[ "$(jq -r '.workspace_id' <<<"$me")" = "T1234567" ] || { echo "wrong workspace" >&2; exit 1; }
```

`status` is `auth_failed` when logging in again is needed (`.error.fix` holds the
command) and `unreachable` when Slack did not answer, which is worth a retry.
See [authentication](authentication.md#check-who-you-are-signed-in-as).

**Check every stored profile** at the start of a session with
`auth list --check --json`. It exits `1` unless every profile is `ok`, and each
entry's `check.status` says which ones to use and which need a new login:

```bash
slackcli auth list --check --json > profiles.json || true
jq -r '.workspaces[] | "\(.profile)\t\(.check.status)"' profiles.json
```

See [authentication](authentication.md#check-every-stored-profile).

**Paginate a search**:

```bash
page=1
while :; do
  out=$(slackcli search messages "$Q" --page="$page" --limit=100 --json)
  echo "$out" | jq -r '.matches[].permalink'
  [ "$page" -lt "$(echo "$out" | jq '.pages')" ] || break
  page=$((page + 1))
done
```

### Poll a channel or thread safely

Keep the `next_oldest` cursor between calls, and drop your own messages so a
reply you post does not wake you up again:

```bash
cursor=$(date +%s)   # start from now; or a saved cursor
while :; do
  out=$(slackcli conversations read C123 --thread-ts="$THREAD" \
          --oldest="$cursor" --exclude-self --limit=200 --json)
  jq -c '.messages[]' <<<"$out" | while read -r m; do handle "$m"; done
  cursor=$(jq -r '.next_oldest' <<<"$out")
  sleep 30
done
```

- Use the returned cursor, not a message count: counting never changes on a
  thread longer than `--limit`.
- Messages at or before `--oldest` are never returned, so the thread parent
  is not re-emitted on every poll.
- `next_oldest` still advances when every new message was your own.
- For channel history Slack returns the *newest* `--limit` messages in the
  range. If `has_more` is `true`, more arrived than you asked for: advancing
  the cursor would skip the older ones, so re-read with a larger `--limit`
  (or page back with `--latest`) before moving on.

## Notes for unattended use

- **Token freshness.** Browser tokens die with the browser session. For a
  profile made by `login-auto`, SlackCLI renews a refused session itself and
  repeats the request once (see [authentication](authentication.md#2-automatic-browser-login-easiest));
  `SLACKCLI_AUTO_REFRESH=0` turns that off. `auth_failed` then means the renewal
  was off or failed. Refresh by hand with `slackcli auth login-auto --headless`,
  which works once the profile has been signed in once.
- **Names or IDs.** Channel and user arguments accept `#channel`, `@handle` or
  an email address as well as IDs ([details](links-and-timestamps.md#channel-names-and-user-handles)).
  A name costs a paged `conversations.list` / `users.list` lookup on every run;
  an ID costs nothing, and `--json` output reports the resolved ID, so a job that
  runs often can resolve once and keep the ID. Quote a `#` in scripts.
- **Throttling.** slackcli keeps at most 2 Slack API calls in flight and leaves
  at least 200ms between them, so it does not trip Slack's
  `unexpected_api_call_volume` anomaly detection. Commands that resolve many
  users or channels (`conversations unread`, `saved list` on a long list) make
  one API call per entity, so budget wall-clock time for them and set generous
  timeouts in a scheduled job.
- **Logs.** Every command except `slackcli logs …` appends to a log file (see
  [Troubleshooting](troubleshooting.md#logs)); nothing is written to stdout, and
  stderr gets log lines only with `-v`. Set `SLACKCLI_LOG_LEVEL=off` to skip the
  file, or `SLACKCLI_LOG_DIR` to move it, e.g. in a read-only container.
- **The update notice.** SlackCLI may append a one-line "update available" notice
  after a command that succeeded. It goes to stderr and never contaminates
  `--json` on stdout, and it is never printed after a failure, so a `--json`
  error object stays the last line of stderr.
  Set `SLACKCLI_NO_UPDATE_NOTIFIER=1` to turn it and its daily request to GitHub
  off; it is off automatically when `CI` is set (`CI=true`, `CI=1`). See
  [Updating](installation.md#updating).
- **`usergroups` writes need `--yes`.** `create`, `update`, `add`, `remove`,
  `enable`, and `disable` refuse to run with a non-zero exit when stdin is not a
  terminal and `--yes` is absent, so an unattended job must pass `--yes`
  explicitly. With `--json` the refusal is a `confirmation_required` error
  object. See [User groups](usergroups.md).
- **`conversations mark-read` needs `--yes`.** Same rule: it refuses to run
  with a non-zero exit when stdin is not a terminal and `--yes` is absent. `mark-read --json` returns `previous_last_read`; keep it if
  the run may need to be undone. See [Conversations](conversations.md).
- **`messages delete-scheduled` needs `--yes`.** Same rule: it refuses to cancel
  with a non-zero exit when stdin is not a terminal and `--yes` is absent. It
  reads the pending list before asking, so a refusal still makes that one read.
  See [Messages](messages.md#messages-delete-scheduled).
- **`canvas edit --operation replace|delete` needs `--yes`.** Same rule: it
  refuses to change the canvas with a non-zero exit when stdin is not a terminal
  and `--yes` is absent. The inserts and `rename` do not ask. See
  [Canvas](canvas.md#canvas-edit).
- **`--dry-run` never needs `--yes`.** It changes nothing, so it never prompts
  and is not refused when stdin is not a terminal. See [`--dry-run`](#--dry-run).
- **`files download` needs `--yes` to write outside the working directory.** An
  `--output` path that resolves inside the current directory is unaffected. One
  that escapes it (`../…`, an absolute path, or a symlinked directory) is
  refused with a non-zero exit when stdin is not a terminal and `--yes` is
  absent. `cd` into the target directory and use a relative path, or pass
  `--yes`. See [Files](files.md).
- **`auth migrate-secrets` needs `--yes`.** Same rule: refuses to run with a
  non-zero exit when stdin is not a terminal and `--yes` is absent. See
  [Authentication](authentication.md#where-credentials-are-stored).
- **`logs clear` needs `--yes`.** Same rule: refuses to delete the log files
  with a non-zero exit when stdin is not a terminal and `--yes` is absent. See
  [Troubleshooting](troubleshooting.md#the-logs-command).
- **Credentials.** `~/.config/slackcli/workspaces.json` holds live tokens at mode
  `0600`, unless a profile was moved to the macOS Keychain backend — give a CI
  job its own bot-token profile rather than copying a personal browser session
  around.
