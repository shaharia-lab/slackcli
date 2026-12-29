# slackcli command reference

Condensed from https://github.com/shaharia-lab/slackcli/tree/main/docs/user-guide.
`slackcli <group> <cmd> --help` is authoritative for the installed version.

## Everywhere

- `--json`: every read command, plus `messages send|edit|delete|draft|schedule|delete-scheduled`,
  `canvas create|edit`, `saved add|update|complete|reopen|remove`, `users set-status|clear-status`
  and `usergroups` writes. JSON on stdout; spinners, warnings, errors on stderr. A failure with
  `--json` exits 1 and ends stderr with one line
  `{"error":{"code","message","hint"?,"retryable","slack_error"?}}`: branch on
  `code`, never on message text.
- `--fields a,b.c` (needs `--json`): on every read command below except
  `conversations members list`, `auth` and `logs`. Keeps only those fields of each
  item of the main list (or of the single record); dot paths keep nesting; counts,
  `next_cursor`, `next_oldest`, `has_more` and `users` are kept. Missing field: omitted,
  no error. Typical: `conversations read --fields ts,user,text`,
  `conversations list --fields id,name`, `search messages --fields ts,user,text,channel.name,permalink`,
  `users list --fields id,name,email`. Bad list or no `--json`: exit 1 `invalid_input`.
- `--workspace <id|name>`: every Slack command. Accepts profile key, `--profile`
  name, `T…` ID, or workspace name. Ambiguous name: command stops, pass the profile.
- IDs accept Slack URLs (channel, DM, user, canvas, file). Timestamps accept
  `p1234567890123456`, `1234567890123456`, `1234567890.123456`.
- `--permalink <url>` replaces channel + timestamp on `messages send|react|unreact|edit|delete|draft`,
  `saved add|update|complete|reopen|remove`, `conversations read|get|mark-read`. A reply link targets the parent thread
  (`get` and `mark-read` use the linked message's own timestamp).
- `--dry-run` on every Slack write (`messages send|edit|delete|react|unreact|draft|send-draft|delete-draft|schedule|delete-scheduled`,
  `conversations members add|remove`, `join`, `leave`, `mark-read`, `canvas create|edit`,
  `saved add|update|complete|reopen|remove`, `users set-status|clear-status`, every `usergroups` write):
  resolves and validates, writes nothing, never prompts or needs `--yes`, exits 0.
  With `--json`: `{dry_run: true, action, workspace: {name,id,profile}, target: {kind,id?,name?,ts?,thread_ts?}, payload}`.
- Exit `0` success (empty result is success), `1` failure.
- Text is Slack mrkdwn: `*bold*` `_italic_` `~strike~` `` `code` `` ```blocks```
  `<https://url|label>`. Standard Markdown only via `--blocks` with a `markdown` block.

## auth

| Command | Notes |
|---|---|
| `auth login-auto [--workspace-url U] [--timeout S] [--headless]` | Browser capture, enrols every signed-in workspace. `--headless` only after one interactive run. |
| `auth login --token=xox[bp]-… --workspace-name=N [--profile=P]` | App token, validated before saving. |
| `auth login-browser --xoxd=… --xoxc=… --workspace-url=https://t.slack.com [--profile=P]` | Browser tokens by hand. |
| `auth parse-curl [--login] [--from-clipboard] [cmd]` | Tokens from DevTools "Copy as cURL"; accepts a pipe. |
| `auth whoami [--workspace W] [--json]` | Active profile + user, verified with one `auth.test`. Exit 1 on `status` `auth_failed` / `unreachable`. |
| `auth list [--check] [--json]` | Stored profiles, default marked; local config only. Exit 0 even when empty. `--check`: one `auth.test` per profile, `check.status` `ok` / `auth_failed` / `unreachable`; exit 1 unless all `ok`. |
| `auth set-default <ws>` / `auth remove <ws>` / `auth logout [--keep-browser-session]` | |

`xoxb` tokens cannot search messages. Drafts and `conversations get` on a
thread reply need browser auth.

## conversations

```
conversations list [--types=public_channel,private_channel,mpim,im] [--limit=100] [--exclude-archived] [--cursor=C] [--json]
conversations read <channel|#name|url> [--limit=100] [--thread-ts=TS] [--exclude-replies] [--oldest=UNIX] [--latest=UNIX] [--json]
conversations read --permalink=URL [--json]        # that message's thread
conversations get <channel> <ts> | --permalink=URL [--json]
conversations unread [--types=channels|dms|groups] [--messages [--max-conversations=10] [--limit=20]] [--json]
conversations mark-read <channel|#name|url> --ts=TS | --permalink=URL [--yes] [--dry-run] [--json]
```

JSON: `list` → `conversations[]`, `users[]`, `next_cursor` (null on last page).
`read` → `messages[]{ts,thread_ts,user,text,reply_count,reactions,blocks,attachments}`,
`users[]`; oldest first. `unread` → `unread_channels[]{…,mention_count}`, plus
`threads{has_unreads,mention_count}` (browser auth only: followed threads, workspace-wide).
`unread --messages` (browser auth only; app token → `unsupported_auth_type`) adds the content in one
call: `unread_channels[]{…,last_read,latest,messages[],has_more?}` (messages newer than `last_read`,
oldest first; no `messages` key past `--max-conversations`), `threads.items[]{channel_id,thread_ts,
root,unread_replies[],has_more?}` (no `items` key if Slack's thread view failed), and `users[]`.
Standard token: `get` resolves top-level messages only; use `read --thread-ts=<parent>`.
`mark-read` → `{channel_id,ts,previous_last_read}`; moves the read cursor to that message (never threads).
Undo: mark again with `--ts=<previous_last_read>` (null when Slack reports none). Needs `--yes` unattended.

## messages

```
messages send --recipient-id=<C…|U…|url|"#name"|@handle|email> (--message=T | --message-file=F|-) [--thread-ts=TS [--broadcast]] [--file=PATH]… [--blocks=JSON|@file] [--no-unfurl] [--json]
messages send --permalink=URL --message=T [--broadcast]   # reply in that thread
messages send --users=<U…[,U…]…> (--message=T | --message-file=F|-) [--thread-ts=TS [--broadcast]] [--file=PATH]… [--blocks=JSON|@file] [--no-unfurl] [--json]   # group DM (MPIM), 1-8 users
messages edit (--channel-id=C --timestamp=TS | --permalink=URL) (--message=T | --message-file=F|-) [--json]
messages delete (--channel-id=C --timestamp=TS | --permalink=URL) [--yes] [--json]   # chat.delete; retry-safe
messages react (--channel-id=C --timestamp=TS | --permalink=URL) --emoji=NAME [--json]
messages unreact (--channel-id=C --timestamp=TS | --permalink=URL) --emoji=NAME [--json]   # reactions.remove, your own reaction only; retry-safe
messages draft --recipient-id=C (--message=T | --message-file=F|-) [--json]    # browser auth only
messages send-draft Dr… [--yes] [--json]                                     # post, then delete draft
messages delete-draft Dr… [--yes] [--json]                                   # discard draft
messages list-drafts [--limit=100] [--json]                                  # browser auth only
messages schedule --recipient-id=<…> (--message=T | --message-file=F|-) (--at=TIME | --in=DUR) [--thread-ts=TS] [--blocks=JSON|@file] [--json]   # app token only
messages list-scheduled [--recipient-id=<…>] [--limit=100] [--json]          # app token only
messages delete-scheduled Q… [--yes] [--json]                                # app token only; cancel
```

`U…`, `@handle` or email recipient opens a DM. Any channel or user argument takes
`"#name"` / `name` / `@handle` / email (exact match; quote `#`); a bare name that is
both a channel and a user is refused. `--file` is repeatable (one per attachment; several files
share one message, all-or-nothing) and is exclusive with `--blocks`. `--broadcast` also shows a
thread reply in the channel and needs `--thread-ts` or a message `--permalink`.
With `--broadcast --file`, use PNG, JPEG, GIF or WebP images. The images appear
as blocks in the same reply. A dry run shows those blocks with null file IDs.
If the send fails after upload, check `error.file_ids` for uploads that may
remain in Slack. `--no-unfurl` posts without link previews and is
exclusive with `--file`. `--emoji` takes a name without colons. Only the
authenticated identity's messages can be edited or deleted. Editing keeps the
image blocks of a broadcast reply (it reads the message first; if the read
fails it warns and sends only text).
JSON: `send` → `{channel_id, ts, permalink?}` (`permalink` omitted if lookup fails);
with `--file` alone → `{channel_id, file_id, file_ids}` (`file_id` is the first of `file_ids`);
with `--broadcast --file` → `{channel_id, ts, thread_ts, file_ids, permalink?}`.
`edit` → `{channel_id, ts}`. `delete` → `{channel_id,ts,deleted,already_deleted}`
(`message_not_found` exits 0 with `deleted:false,already_deleted:true`). `draft` → `{channel_id, draft_id}`.
`list-drafts` → `{draft_count, drafts[]{draft_id,channel_id,text,date_created,file_ids,thread_ts?,date_scheduled?}}`.
`send-draft` → `{channel_id,ts,permalink?}`; on cleanup failure it also returns
`cleanup_error` and exits nonzero. `delete-draft` → `{draft_id,deleted:true}`.
Scheduling (app token `xoxb`/`xoxp` only; a browser profile → `unsupported_auth_type`):
`--at` takes Unix seconds, ISO 8601 with offset/`Z`, or local `"YYYY-MM-DD HH:MM"` (machine
timezone); `--in` takes `45m`, `2h`, `3d`, `1h30m`. Exactly one; must be future and ≤120 days,
else `invalid_input`. No `--file`. `schedule` → `{channel_id, scheduled_message_id, post_at, thread_ts?}`
(`post_at` Unix seconds). `list-scheduled` → `{scheduled_count, scheduled_messages[]{scheduled_message_id,
channel_id,post_at,date_created,text}}`, only messages scheduled with this token. `delete-scheduled`
→ `{scheduled_message_id, channel_id, deleted:true}`; an ID not pending → `not_found`; Slack
refuses a cancel in the last 60 s before posting.

## search

```
search messages ["q"] [--in=chan] [--from=user] [--limit=20] [--page=1] [--sort=timestamp|score] [--sort-dir=desc|asc] [--json]
search channels "q" [--limit=N] [--json]
search people "q" [--limit=N] [--json]
```

Slack operators work in `q`: `in: from: before: after: on: during: has: is: with:`. On `messages`, `q` is
optional when `--in` or `--from` is given; `--json` `query` echoes the full query sent, operators included.
JSON: `messages` → `{total, page, pages, matches[]{permalink, channel.name, …}}`;
`channels` → `{total, channels[]{id,name,…}}`; `people` → `{total, people[]{id,…}}`.
Standard auth filters up to 1000 entries locally for channels/people.

## team, usergroups

```
team info [--team=T…] [--json]
usergroups list [--include-disabled] [--team=T…] [--json]
usergroups read <S…|@handle|"Name"> [--json]
usergroups create "Name" --handle=h [--description=D] [--channels=C1,C2] [--team=T…] --yes
usergroups update <group> [--name=N] [--handle=H] [--description=D] --yes
usergroups add <group> U1 U2 --yes   |   usergroups remove <group> U1 --yes
usergroups enable <group> --yes      |   usergroups disable <group> --yes
```

Writes refuse without `--yes` when stdin is not a TTY (always, for an agent).
`add`/`remove` read-modify-write the full member list; a group cannot be emptied,
disable it instead. Enterprise Grid writes need `--team=T…`.

## users

```
users info <U…|@handle|email> [--resolve-fields] [--json]
users list [--status=all|active|deactivated] [--limit=200] [--resolve-fields] [--json]   # --status is account state
users set-status --text=T --emoji=:name: [--yes] [--dry-run] [--json]   # your own profile status
users clear-status [--yes] [--dry-run] [--json]
```

`set-status` needs both flags; an empty string clears that field. Text is at most 100
characters. The status never expires. Both writes need a user token (`xoxp`) or a browser
session; a bot token (`xoxb`) → `unsupported_auth_type` before any call. They refuse without
`--yes` when stdin is not a TTY. JSON: `{status_text, status_emoji, status_expiration: 0}`.
Read a status with `users info <U…> --json` (`profile.status_text`, `profile.status_emoji`).

## saved, canvas, files, emoji, update, logs

```
saved list [--limit=N] [--state=saved|to_do|completed] [--json]
saved add (--channel-id=C --timestamp=TS | --permalink=URL) [--due=TIME] [--json]   # browser auth only; a to-do, due now by default
saved update (--channel-id=C --timestamp=TS | --permalink=URL) [--state=saved|to_do] [--due=TIME | --no-due] [--json]
saved complete|reopen (--channel-id=C --timestamp=TS | --permalink=URL) [--json]   # reopen: back to to_do, due now
saved remove (--channel-id=C --timestamp=TS | --permalink=URL) [--yes] [--json]    # off the Later list; message untouched
canvas list [--limit=20] [--channel=C] [--json]
canvas read <F…|url> | --channel=C [--raw] [--json]     # Markdown; --json has `markdown`
canvas comments <F…|url> [--limit=100] [--json]   # comments + replies; undocumented F→C conversation, browser session
canvas sections <F…|url> (--type=h1,h2,any_header,list,… | --contains=T) [--json]   # app token only; section IDs
canvas create (--title=T | --markdown-file=F|-) [--channel=C] [--json]          # app token only; {canvas_id}
canvas edit <F…|url> --operation=OP [--section=ID] [--markdown-file=F|-] [--title=T] [--yes] [--json]   # app token only; replace/delete need --yes
files info <F…|url> [--json]                            # --json has private URLs
files read <F…|url> [--raw] [--json]                    # text only, 10 MB cap; {id,name,title,mimetype,source,content}
files transcript <F…|url> [--format text|vtt] [--json]  # clip transcript; {id,name,locale,status,cues:[{start,end,text}],text}; not ready/none → error
files download <F…|url> --output PATH                   # refuses to overwrite
emoji list [--filter=SUBSTR] [--limit=N] [--no-aliases] [--json]   |   emoji get <name> [--json]
emoji add <name> (--file=PATH | --alias-for=NAME) [--json]   |   emoji remove <name> [--yes] [--json]   # browser auth only; remove is retry-safe
update check   |   update                               # refuses under Homebrew / from source
logs path [--json]   |   logs show [--last=N | --run=ID] [--json]   |   logs clear [--yes]   # log is redacted
```

## Recipes

```bash
slackcli search channels "eng" --json | jq -r '.channels[] | "\(.id)\t\(.name)"'
slackcli conversations unread --json | jq '.unread_channels[] | select(.mention_count > 0)'
slackcli conversations unread --messages --json --fields id,name,messages.user,messages.text   # catch up in one call (browser auth)
slackcli conversations read --permalink="$LINK" --json | jq -r '.messages[].text'
sent=$(slackcli messages send --recipient-id=C123 --message="Working…" --json); ts=$(jq -r .ts <<<"$sent")
slackcli messages edit --channel-id=C123 --timestamp="$ts" --message="Done"
slackcli canvas read F123 --json | jq -r .markdown > canvas.md
```

## Errors

`error.code` with `--json` (`retryable` is true only for `rate_limited` and `network`):

| `code` | Typical cause | Action |
|---|---|---|
| `auth_failed` | `No workspace configured`; `invalid_auth` `not_authed` `token_revoked`; browser session refused with HTTP 401/403 (expired); sign-in page on canvas read | No workspace: authenticate (phase 2). Browser: `auth login-auto --headless`; standard: re-login. `hint` has the command |
| `not_found` | `Workspace not found`, `channel_not_found`, unknown user group | `auth list` / fix the ID |
| `invalid_input` | `matches multiple profiles`, bad flag value or link | `auth list` and pass the profile key / fix the input |
| `unsupported_auth_type` | `not_allowed_token_type` on search; drafts on an app token; scheduling on a browser profile; `users set-status` / `clear-status` on a bot token | Needs `xoxp` or browser auth; scheduling needs an app-token profile |
| `permission_denied` | `not_in_channel`, `missing_scope` | Join the channel or add the scope |
| `confirmation_required` | a write without `--yes` | Confirm with user, add `--yes` |
| `rate_limited` / `network` | throttled / Slack unreachable | Wait and retry |
| `unknown` | anything else, e.g. `target_team_must_be_specified_in_org_context` (`slack_error`) | Read `message`; for that one add `--team=T…` |
