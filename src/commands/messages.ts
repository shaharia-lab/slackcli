import { Command, Option } from 'commander';
import ora from 'ora';
import { readFile } from 'node:fs/promises';
import { getAuthenticatedClient } from '../lib/auth.ts';
import { fetchDrafts, loadActiveDraft, parseDraftLimit, sendDraft, validateSendableDraft } from '../lib/drafts.ts';
import {
  error, formatDraftList, formatScheduledConfirmation, formatScheduledList, success, warning, writeJson, writeText,
} from '../lib/formatter.ts';
import { applyFields, fieldsOption, FIELDS_DESCRIPTION, FIELDS_FLAG } from '../lib/json-fields.ts';
import {
  type ResolvedThreadTarget,
  normalizeTimestamp,
  resolveMessageTarget,
  resolveThreadTarget,
  workspaceMismatchWarning,
} from '../lib/slack-url-parser.ts';
import {
  checkUploadFile,
  DRAFT_CREATE_AUTH_MESSAGE,
  DRAFT_DELETE_AUTH_MESSAGE,
  SCHEDULED_MESSAGES_AUTH_MESSAGE,
  type SlackClient,
} from '../lib/slack-client.ts';
import { buildPreview, DRY_RUN_DESCRIPTION, DRY_RUN_FLAG, emitDryRun } from '../lib/dry-run.ts';
import type { DryRunTarget, ScheduledMessageSummary } from '../types/index.ts';
import { CHANNEL_NAME_NOTE, describeCommand, USER_NAME_NOTE, type CommandHelp } from '../lib/help.ts';
import { confirmWrite } from './usergroups.ts';
import { failCommand } from '../lib/command-errors.ts';
import { InvalidInputError, NotFoundError } from '../lib/cli-errors.ts';
import { resolveIdentifier, resolveUserList, lazyClient, splitUserRefs } from '../lib/name-resolver.ts';
import { resolveMessageText } from '../lib/message-input.ts';
import { parseScheduleTime } from '../lib/schedule-time.ts';
import { deleteMessage, planMessageEdit, removeReaction } from '../lib/message.ts';
import { resolvePostThread } from '../lib/thread-parent.ts';
import {
  broadcastImageSections, postBroadcastImageMessage, uploadBroadcastImages, waitForBroadcastImages,
} from '../lib/broadcast-images.ts';

// Help text shared by several commands below.
const THREAD_TS_NOTE =
  '--thread-ts takes 1712345678.123456 or p1712345678123456.';
const REPLY_LINK_NOTE =
  'A link to a reply targets its parent thread. Without ?thread_ts= in the link, that costs one ' +
  'conversations.replies lookup (also on --dry-run); if the lookup fails, the link\'s own timestamp is used.';
const PERMALINK_MESSAGE_NOTE =
  '--permalink replaces --channel-id and --timestamp and must be a message link.';
const MESSAGE_TARGET_TEXT =
  'Name the message with --channel-id and --timestamp, or with a single --permalink.';
const MESSAGE_TEXT_NOTE =
  'One of --message or --message-file is required; they are mutually exclusive.';
const STDIN_NOTE =
  '--message-file - reads the text from piped standard input (no shell quoting, no temp file); ' +
  'one trailing newline is dropped. A terminal on stdin, more than 1 MB, or a pipe still open after 5 minutes is refused.';
const RECIPIENT_NOTE =
  '--recipient-id takes a channel ID (C...), a user ID (U..., opens a DM), a Slack URL, ' +
  'a channel name (#general) or a user (@alice, alice@example.com). A bare name must match ' +
  'only a channel or only a user; if both exist, add # or @.';
const LIMIT_NOTE = '--limit must be a positive integer (default 100).';
const MESSAGE_ID_FORMATS_NOTE =
  '--channel-id takes a channel ID, a Slack URL or a channel name; --timestamp takes 1712345678.123456 or p1712345678123456.';

// --help content, kept apart from the command chains below (#324).
const HELP = {
  group: {
    summary: 'Send, edit, delete, react, unreact and draft',
    description:
      'Send, edit, delete and react to messages, remove your reactions, and create, list, send or delete drafts. ' +
      'To read messages use "slackcli conversations"; to find them, "slackcli search".',
  },
  send: {
    summary: 'Send a message to a channel, DM or thread',
    description:
      'Post a message to a channel, a user (the DM is opened for you) or a thread, ' +
      'optionally with a file or Block Kit blocks. Works with both auth types. ' +
      'To leave an unsent message for a human to review, use "messages draft" instead.',
    examples: [
      'slackcli messages send --recipient-id C0123456789 --message "Deploy done"',
      'slackcli messages send --recipient-id="#general" --message "Deploy done"',
      'slackcli messages send --permalink https://acme.slack.com/archives/C0123456789/p1712345678123456 --message "Fixed"',
      'slackcli messages send --permalink https://acme.slack.com/archives/C0123456789/p1712345678123456 --message "Fixed" --broadcast',
      'slackcli messages send --recipient-id C0123456789 --thread-ts 1712345678.123456 --message "Results" --broadcast --file ./chart.png --json',
      'slackcli messages send --recipient-id U0123456789 --message-file ./note.md --json',
      'slackcli messages send --users U0123456789,U0456789012 --message "Shared heads-up"',
      'slackcli messages send --recipient-id C0123456789 --message-file - < ./report.txt',
      'slackcli messages send --recipient-id C0123456789 --message "Charts" --file a.png --file b.png --file c.pdf',
      'slackcli messages send --recipient-id C0123456789 --message "Build https://ci.example.com/42" --no-unfurl',
      'slackcli messages send --recipient-id C0123456789 --message "Deploy done" --dry-run',
    ],
    json:
      '{ channel_id, ts, permalink? } for a post; ' +
      '{ channel_id, file_id, file_ids } with --file alone (file_id is the first of file_ids); ' +
      '{ channel_id, ts, thread_ts, file_ids, permalink? } with --broadcast --file. ' +
      'permalink is omitted when its lookup fails. channel_id is always the resolved ID.',
    notes: [
      RECIPIENT_NOTE,
      CHANNEL_NAME_NOTE,
      USER_NAME_NOTE,
      THREAD_TS_NOTE,
      '--permalink replaces --recipient-id and --thread-ts: a message link replies in its thread, ' +
        'a channel link posts to the channel.',
      REPLY_LINK_NOTE,
      'One of --message or --message-file is required; they are mutually exclusive. ' +
        'With --file alone the text becomes the file comment.',
      STDIN_NOTE,
      '--file is repeatable: pass it once per attachment (--file a.png --file b.png) to share ' +
        'several files in ONE message. It is all-or-nothing — if any file fails, the error names ' +
        'which one and at which step, and no message is posted.',
      '--blocks cannot be combined with --file; the message text is the notification fallback.',
      '--broadcast also shows a thread reply in the channel (Slack\'s "Also send to #channel"). ' +
        'It needs a thread (--thread-ts or a message --permalink). With --file, PNG, JPEG, GIF and WebP ' +
        'images appear below the text in the same reply.',
      'A dry run of an image broadcast shows image blocks with null file IDs. If the send fails after ' +
        'upload, the error reports the known IDs of files that may remain in Slack.',
      '--no-unfurl posts with unfurl_links=false and unfurl_media=false so links stay clickable but ' +
        'render no preview card. It applies to text and --blocks posts and cannot be combined with --file.',
      'Sends immediately, with no confirmation prompt.',
      '--users opens (or resumes) a multi-person DM (group DM / MPIM) and posts to it: user IDs, ' +
        '@handles or emails, comma- or space-separated, 1-8 of them (more than one makes an MPIM, ' +
        'one is a 1:1 DM). It cannot be combined with --recipient-id or --permalink.',
      'A dry run to a user ID does not open the DM; it previews the user as the target. ' +
        '--users previews a group_dm target carrying the user set, also without opening it.',
    ],
    dryRun: true,
  },
  react: {
    summary: 'Add an emoji reaction to a message',
    description:
      'Add an emoji reaction to one message as the authenticated user or app. ' +
      MESSAGE_TARGET_TEXT,
    examples: [
      'slackcli messages react --channel-id C0123456789 --timestamp 1712345678.123456 --emoji thumbsup',
      'slackcli messages react --permalink https://acme.slack.com/archives/C0123456789/p1712345678123456 --emoji eyes',
      'slackcli messages react --channel-id C0123456789 --timestamp 1712345678.123456 --emoji eyes --json',
    ],
    json: '{ channel_id, ts, emoji }.',
    notes: [
      MESSAGE_ID_FORMATS_NOTE,
      CHANNEL_NAME_NOTE,
      PERMALINK_MESSAGE_NOTE,
      '--emoji is the name without colons; custom workspace emoji work too.',
      'Acts immediately, with no confirmation prompt.',
    ],
    dryRun: true,
  },
  unreact: {
    summary: 'Remove your emoji reaction from a message',
    description:
      'Remove an emoji reaction you added to one message as the authenticated user or app (reactions.remove). ' +
      MESSAGE_TARGET_TEXT,
    examples: [
      'slackcli messages unreact --channel-id C0123456789 --timestamp 1712345678.123456 --emoji eyes',
      'slackcli messages unreact --permalink https://acme.slack.com/archives/C0123456789/p1712345678123456 --emoji eyes --json',
    ],
    json:
      '{ channel_id, ts, emoji, removed, already_removed }. When Slack answers no_reaction, removed is false ' +
      'and already_removed true, and it still exits 0, so an unreact is safe to retry.',
    notes: [
      MESSAGE_ID_FORMATS_NOTE,
      CHANNEL_NAME_NOTE,
      PERMALINK_MESSAGE_NOTE,
      '--emoji is the name without colons; custom workspace emoji work too.',
      "Removes only the reaction added by the authenticated user or app (reactions.remove acts on the caller's own reaction).",
      'Acts immediately, with no confirmation prompt.',
    ],
    dryRun: true,
  },
  edit: {
    summary: 'Replace the text of a message you posted',
    description:
      'Replace the text of an existing message posted by the authenticated user or app. ' +
      MESSAGE_TARGET_TEXT,
    examples: [
      'slackcli messages edit --channel-id C0123456789 --timestamp 1712345678.123456 --message "Corrected text"',
      'slackcli messages edit --permalink https://acme.slack.com/archives/C0123456789/p1712345678123456 --message-file ./fixed.md --json',
    ],
    json: '{ channel_id, ts } of the edited message.',
    notes: [
      MESSAGE_ID_FORMATS_NOTE,
      CHANNEL_NAME_NOTE,
      PERMALINK_MESSAGE_NOTE,
      MESSAGE_TEXT_NOTE,
      STDIN_NOTE,
      'Edits immediately, with no confirmation prompt.',
      'Image blocks (from --broadcast --file) are kept: the new text is sent as sections followed by the images. ' +
        'If the message cannot be read first, a warning is printed and only the text is sent.',
    ],
    dryRun: true,
  },
  delete: {
    summary: 'Delete a message you posted',
    description:
      'Delete an existing message posted by the authenticated user or app (chat.delete). ' +
      MESSAGE_TARGET_TEXT,
    examples: [
      'slackcli messages delete --channel-id C0123456789 --timestamp 1712345678.123456',
      'slackcli messages delete --permalink https://acme.slack.com/archives/C0123456789/p1712345678123456 --yes --json',
    ],
    json:
      '{ channel_id, ts, deleted, already_deleted }. When Slack answers message_not_found, deleted is false ' +
      'and already_deleted true, and it still exits 0, so a delete is safe to retry.',
    confirms: true,
    dryRun: true,
    notes: [
      MESSAGE_ID_FORMATS_NOTE,
      CHANNEL_NAME_NOTE,
      PERMALINK_MESSAGE_NOTE,
      'Deleting is permanent. A bot token deletes only its own messages; a user or browser session ' +
        'deletes what that user could delete in Slack.',
      'Any other failure (cant_delete_message, channel_not_found, ...) exits 1 with the Slack code in slack_error.',
    ],
  },
  listDrafts: {
    summary: 'List your active (unsent) drafts',
    fields: 'each item of drafts',
    description:
      'List the authenticated user\'s active drafts, ' +
      'excluding deleted and already-sent ones and drafts with no recipient yet. ' +
      'Use it to find the draft ID for send-draft or delete-draft.',
    examples: [
      'slackcli messages list-drafts',
      'slackcli messages list-drafts --limit 25 --json',
    ],
    json:
      '{ draft_count, drafts: [{ draft_id, channel_id, text, date_created, file_ids, thread_ts?, date_scheduled? }] }. ' +
      'No drafts gives { draft_count: 0, drafts: [] }.',
    browserOnly: true,
    notes: [LIMIT_NOTE],
  },
  draft: {
    summary: 'Create an unsent draft for a human to review',
    description:
      'Create an unsent draft in a channel, DM or thread; it appears in the Slack composer for a human ' +
      'to review and send. Use "messages send" to post directly, or "messages send-draft" to post it later.',
    examples: [
      'slackcli messages draft --recipient-id C0123456789 --message "Release notes for review"',
      'slackcli messages draft --permalink https://acme.slack.com/archives/C0123456789/p1712345678123456 --message-file ./reply.md --json',
    ],
    json: '{ channel_id, draft_id, thread_ts? } (thread_ts only for a threaded draft).',
    browserOnly: true,
    notes: [
      RECIPIENT_NOTE,
      CHANNEL_NAME_NOTE,
      USER_NAME_NOTE,
      THREAD_TS_NOTE,
      '--permalink replaces --recipient-id and --thread-ts: a message link drafts a reply in its thread, ' +
        'a channel link drafts in the channel.',
      REPLY_LINK_NOTE,
      MESSAGE_TEXT_NOTE,
      STDIN_NOTE,
      'Creates the draft immediately, with no confirmation prompt.',
    ],
    dryRun: true,
  },
  sendDraft: {
    summary: 'Post an active draft, then delete the draft',
    description:
      'Post an active draft to its saved channel and thread with its original formatting, ' +
      'then delete the draft. Get the draft ID from "messages draft" or "messages list-drafts".',
    examples: [
      'slackcli messages send-draft Dr0123456789',
      'slackcli messages send-draft Dr0123456789 --yes --json',
    ],
    json:
      '{ channel_id, ts, permalink?, cleanup_error? }. cleanup_error means the message was posted ' +
      'but the draft was not deleted (exit 1): do not retry without checking.',
    browserOnly: true,
    confirms: true,
    dryRun: true,
    notes: [
      'Exception to the rule above: the draft is read (drafts.list) before the prompt, so a refusal ' +
        'still makes that one read call, but posts nothing.',
      'Scheduled drafts, drafts with files, empty drafts and drafts with several destinations are refused before posting.',
    ],
  },
  deleteDraft: {
    summary: 'Delete a draft without sending it',
    description:
      'Discard a draft without posting it. Get the draft ID from "messages draft" or "messages list-drafts"; ' +
      'use "messages send-draft" to post it instead.',
    examples: [
      'slackcli messages delete-draft Dr0123456789',
      'slackcli messages delete-draft Dr0123456789 --yes --json',
    ],
    json: '{ draft_id, deleted: true }.',
    browserOnly: true,
    confirms: true,
    dryRun: true,
  },
  schedule: {
    summary: 'Schedule a message to be posted later',
    description:
      'Hand a message to Slack to post at a future time, in a channel, a DM or a thread. Slack delivers it, ' +
      'so nothing has to stay running. List what is pending with "messages list-scheduled" and cancel with ' +
      '"messages delete-scheduled". To post now, use "messages send".',
    examples: [
      'slackcli messages schedule --recipient-id C0123456789 --message "Standup in 10 minutes" --at "2026-10-12 09:50"',
      'slackcli messages schedule --recipient-id="#general" --message "Deploy window closed" --in 2h',
      'slackcli messages schedule --recipient-id C0123456789 --message-file ./notes.md --at 2026-10-12T09:50:00+02:00 --json',
      'slackcli messages schedule --recipient-id U0123456789 --message "Reminder" --in 1h30m --dry-run',
    ],
    json:
      '{ channel_id, scheduled_message_id, post_at, thread_ts? }. post_at is Unix seconds; ' +
      'thread_ts is there only for a reply in a thread. channel_id is always the resolved ID.',
    standardOnly: true,
    notes: [
      'Exactly one of --at or --in is required. --at takes Unix seconds, ISO 8601 with an offset or Z ' +
        '(2026-10-12T09:50:00+02:00), or a local date and time ("2026-10-12 09:50", seconds optional) ' +
        'read in this machine\'s timezone. --in takes minutes, hours and days, each at most once: 45m, 2h, 3d, 1h30m.',
      'The time must be in the future and at most 120 days ahead. A date that does not exist, or a local ' +
        'time skipped when the clocks go forward, is refused; a local time that happens twice when the clocks ' +
        'go back is read as the first of the two. The resolved time is always echoed with its timezone.',
      'Slack allows 30 scheduled messages per channel in any 5-minute window, and a scheduled message ' +
        'cannot carry a file.',
      RECIPIENT_NOTE,
      CHANNEL_NAME_NOTE,
      USER_NAME_NOTE,
      THREAD_TS_NOTE,
      '--permalink replaces --recipient-id and --thread-ts: a message link schedules a reply in its thread, ' +
        'a channel link schedules in the channel.',
      REPLY_LINK_NOTE,
      MESSAGE_TEXT_NOTE,
      STDIN_NOTE,
      'With --blocks the message text is the notification fallback.',
      'Schedules immediately, with no confirmation prompt.',
      'A dry run to a user ID does not open the DM; it previews the user as the target.',
    ],
    dryRun: true,
  },
  listScheduled: {
    summary: 'List your pending scheduled messages',
    fields: 'each item of scheduled_messages',
    description:
      'List the messages waiting to be posted, sorted by the time they will post. Use it to find the ID ' +
      'for "messages delete-scheduled".',
    examples: [
      'slackcli messages list-scheduled',
      'slackcli messages list-scheduled --recipient-id C0123456789 --limit 25 --json',
    ],
    json:
      '{ scheduled_count, scheduled_messages: [{ scheduled_message_id, channel_id, post_at, date_created, text }] }. ' +
      'post_at and date_created are Unix seconds. None pending gives { scheduled_count: 0, scheduled_messages: [] }.',
    standardOnly: true,
    notes: [
      'Slack returns only the messages scheduled with the token in use; ones scheduled in the Slack app ' +
        'or by another app are not listed.',
      '--recipient-id keeps one conversation; it takes what "messages send" takes (ID, Slack URL, ' +
        '#channel, @handle or email). A user is looked up as your DM with them, which opens that DM ' +
        'if it does not exist yet.',
      LIMIT_NOTE,
      'With more pending than --limit, the soonest ones are kept.',
    ],
  },
  deleteScheduled: {
    summary: 'Cancel a pending scheduled message',
    description:
      'Cancel a scheduled message before it is posted. Get the ID from "messages schedule" or ' +
      '"messages list-scheduled".',
    examples: [
      'slackcli messages delete-scheduled Q0123ABCDEF',
      'slackcli messages delete-scheduled Q0123ABCDEF --yes --json',
      'slackcli messages delete-scheduled Q0123ABCDEF --dry-run',
    ],
    json: '{ scheduled_message_id, channel_id, deleted: true }.',
    standardOnly: true,
    confirms: true,
    dryRun: true,
    notes: [
      'Exception to the rule above: the pending list is read (chat.scheduledMessages.list) before the prompt, ' +
        'to find the message\'s channel, so a refusal still makes that read, but cancels nothing.',
      'An ID that is not in the pending list (already posted, already cancelled, or scheduled with another ' +
        'token) exits 1 with the error code not_found.',
      'Slack refuses to cancel a message in the last 60 seconds before it posts.',
    ],
  },
} satisfies Record<string, CommandHelp>;

export async function parseBlocksInput(input: string): Promise<Array<Record<string, unknown>>> {
  let source = input;
  if (input.startsWith('@')) {
    const path = input.slice(1);
    if (!path) {
      throw new InvalidInputError('--blocks file path cannot be empty');
    }
    try {
      source = await readFile(path, 'utf8');
    } catch (err: any) {
      throw new InvalidInputError(`Cannot read blocks file ${path}: ${err.message}`);
    }
  }

  let blocks: unknown;
  try {
    blocks = JSON.parse(source);
  } catch (err: any) {
    // The parser's message quotes the input, so the --json report leaves it out.
    throw new InvalidInputError(
      `Invalid blocks JSON: ${err.message}`,
      undefined,
      'Invalid blocks JSON: --blocks is not valid JSON.',
    );
  }

  if (!Array.isArray(blocks)) {
    throw new InvalidInputError('--blocks must contain a JSON array of Block Kit blocks');
  }
  for (const [index, block] of blocks.entries()) {
    if (
      typeof block !== 'object'
      || block === null
      || Array.isArray(block)
      || typeof (block as Record<string, unknown>).type !== 'string'
      || !(block as Record<string, unknown>).type
    ) {
      throw new InvalidInputError(`Block at index ${index} must be an object with a non-empty string "type"`);
    }
  }

  return blocks as Array<Record<string, unknown>>;
}

// Look up the message's shareable link, for spreading into the --json payload.
//
// The message is already delivered by the time this runs, so a permalink
// lookup that fails (a token without the scope, a transient error) must not
// fail the command. The key is omitted rather than emitted as null, so a
// consumer can test for its presence.
export async function permalinkField(
  client: Pick<SlackClient, 'getPermalink'>,
  channelId: string,
  ts: string,
): Promise<{ permalink?: string }> {
  try {
    const response = await client.getPermalink(channelId, ts);
    return response?.permalink ? { permalink: response.permalink } : {};
  } catch {
    return {};
  }
}

// The dry-run target of a send or draft: a user ID is previewed as a DM to that
// user, because a dry run does not open the DM (conversations.open).
function recipientTarget(channelId: string, threadTs: string | undefined): DryRunTarget {
  return { kind: channelId.startsWith('U') ? 'user' : 'channel', id: channelId, thread_ts: threadTs };
}

// Warn when a pasted link points at a different workspace than the one we will call,
// rather than letting Slack answer with a misleading message_not_found.
function warnOnWorkspaceMismatch(client: SlackClient, linkWorkspace: string | undefined): void {
  const message = workspaceMismatchWarning(linkWorkspace, client.workspaceHost);
  if (message) warning(message);
}

// --recipient-id may be a channel name or a user handle/email, --channel-id a
// channel name; resolve either to an ID (no Slack call for an ID or a link).
function resolveTargetArg(
  client: SlackClient,
  raw: string | undefined,
  id: string,
  flag: '--recipient-id' | '--channel-id',
  spinner: ReturnType<typeof ora>,
): Promise<string> {
  const expected = flag === '--recipient-id' ? 'channel-or-user' : 'channel';
  return resolveIdentifier(client, raw, id, expected, flag, {
    onProgress: (text) => { spinner.text = text; },
  });
}

// The recipient of a send or draft: --recipient-id (an ID, link or name) or
// --permalink, resolved to a channel or user ID. A user's DM is not opened
// yet, so a dry run can stop here without opening it.
//
// `check` runs on the client before anything is asked of Slack, for a command
// that must refuse an auth type before its first call.
async function resolveRecipient(
  options: { permalink?: string; recipientId?: string; threadTs?: string; workspace?: string },
  spinner: ReturnType<typeof ora>,
  check?: (client: SlackClient) => void,
): Promise<{ client: SlackClient; recipientId: string; target: ResolvedThreadTarget }> {
  const target = resolveThreadTarget(
    { permalink: options.permalink, channelId: options.recipientId, threadTs: options.threadTs },
    { channel: '--recipient-id', timestamp: '--thread-ts' },
    'channel-or-user'
  );

  const client = await getAuthenticatedClient(options.workspace);
  check?.(client);
  warnOnWorkspaceMismatch(client, target.workspace);

  const recipientId = await resolveTargetArg(client, options.recipientId, target.channelId, '--recipient-id', spinner);
  // A message link without ?thread_ts= may name a reply: post under its parent (#482).
  if (target.mayBeReply) spinner.text = 'Resolving thread...';
  return { client, recipientId, target: await resolvePostThread(client, recipientId, target) };
}

// The conversation to post in: a user ID (starts with U) needs its DM opened.
async function openRecipient(client: SlackClient, recipientId: string, spinner: ReturnType<typeof ora>): Promise<string> {
  if (!recipientId.startsWith('U')) return recipientId;
  spinner.text = 'Opening direct message...';
  const dmResponse = await client.openConversation(recipientId);
  return dmResponse.channel.id;
}

// Resolve the --users value into user IDs, reusing the SAME convention as
// `conversations members add` (<users...>): IDs, @handles or emails, comma- or
// space-separated, via splitUserRefs + resolveUserList. Then enforce the only
// MPIM-specific limit: Slack's conversations.open takes 1-8 users (the caller's
// own ID is added by Slack and must not be passed). Throws InvalidInputError on
// an empty/oversized set so the command fails loudly, never posting to the
// wrong place.
async function resolveGroupDmIds(
  client: ReturnType<typeof lazyClient>,
  raw: string,
): Promise<string[]> {
  const refs = splitUserRefs([raw]);
  if (refs.length === 0) {
    throw new InvalidInputError('--users needs at least one user', 'Pass user IDs, @handles or emails, e.g. --users U0123,U0456.');
  }
  if (refs.length > 8) {
    throw new InvalidInputError(`--users accepts at most 8 users (got ${refs.length})`, 'Slack multi-person DMs are limited to 8 members (plus you).');
  }
  return resolveUserList(client.get, refs, '--users');
}

// Open (or resume) the MPIM / group DM for a set of user IDs and return its
// channel ID. conversations.open is idempotent: the same user set returns the
// same channel. On a token that cannot open it, the Slack error
// (enterprise_is_restricted / missing_scope) propagates — we never silently
// fall back to individual DMs.
async function openGroupDm(client: SlackClient, ids: string[], spinner: ReturnType<typeof ora>): Promise<string> {
  spinner.text = ids.length > 1 ? 'Opening group DM...' : 'Opening direct message...';
  const response = await client.openConversation(ids.join(','));
  return response.channel.id;
}

// Where `messages send` posts: a group DM for --users, else the single
// recipient of --recipient-id / --permalink.
interface SendTarget {
  client: SlackClient;
  recipientId: string;
  target: ResolvedThreadTarget;
  groupDmIds?: string[];
}

// --users opens (or resumes) a multi-person DM for a set of users and posts
// there. It is mutually exclusive with --recipient-id and --permalink; we
// reject the combination here (not via Commander .conflicts) so a --json
// caller gets the structured invalid_input object through failCommand. When
// set, resolve the user set, open the MPIM up front, and reuse the normal post
// path with that channel ID as the recipient. Otherwise the existing
// single-recipient path runs.
async function resolveSendTarget(
  options: { users?: string; permalink?: string; recipientId?: string; threadTs?: string; workspace?: string; dryRun?: boolean },
  spinner: ReturnType<typeof ora>,
): Promise<SendTarget> {
  if (!options.users) return resolveRecipient(options, spinner);

  if (options.recipientId || options.permalink) {
    throw new InvalidInputError(
      '--users cannot be combined with --recipient-id or --permalink',
      'Use --users for a multi-person DM, or --recipient-id / --permalink for a single channel/user — not both.',
    );
  }
  const lazy = lazyClient(() => getAuthenticatedClient(options.workspace));
  const groupDmIds = await resolveGroupDmIds(lazy, options.users);
  const client = await lazy.get();
  // No channel/permalink to resolve for a group DM — the recipient is
  // the user set. Build the thread target directly (threadTs only);
  // the channelId is filled from the opened MPIM below.
  const target: ResolvedThreadTarget = {
    channelId: '',
    threadTs: options.threadTs ? normalizeTimestamp(options.threadTs, '--thread-ts') : undefined,
  };
  // In a dry run we do NOT open the MPIM; the preview uses a dedicated
  // group_dm target built from groupDmIds. Only the real path opens the
  // conversation and yields a channel id to post to.
  const recipientId = options.dryRun ? '' : await openGroupDm(client, groupDmIds, spinner);
  return { client, recipientId, target, groupDmIds };
}

// --broadcast only means something on a thread reply. Checked on the flags
// before any Slack call (so --users does not open a group DM first), and again
// on the resolved target, since a --permalink may be a channel link.
const BROADCAST_HINT = 'Pass --thread-ts or a message --permalink to reply in a thread, or drop --broadcast.';

function requireBroadcastThread(broadcast: boolean | undefined, threadTs: string | undefined): void {
  if (broadcast && !threadTs) {
    throw new InvalidInputError('--broadcast needs a thread reply', BROADCAST_HINT);
  }
}

// Slack unfurls links and media by default; --no-unfurl turns both off.
const NO_UNFURL = { unfurl_links: false, unfurl_media: false } as const;

// The post fields of a `messages send` dry run, passed as one object so a
// swapped boolean cannot silently change the preview.
interface SendPayloadInput {
  filePaths?: string[];
  message: string;
  blocks?: Array<Record<string, unknown>>;
  imageSections?: Array<Record<string, unknown>>;
  broadcast?: boolean;
  noUnfurl: boolean;
}

// The dry-run payload of `messages send`: the files to upload, or the text post.
async function buildSendDryRunPayload(input: SendPayloadInput): Promise<Record<string, unknown>> {
  const { filePaths, message, blocks, imageSections, broadcast, noUnfurl } = input;
  if (!filePaths) {
    return { text: message, blocks, reply_broadcast: broadcast || undefined, ...(noUnfurl ? NO_UNFURL : {}) };
  }

  const files = await Promise.all(filePaths.map((p: string) => checkUploadFile(p)));
  // Additive shape: keep the original single-file `file`/`file_size`
  // (now the FIRST file) so existing consumers keep working, and add
  // the full `files` list plus the total size.
  return {
    file: filePaths[0],
    file_size: files[0].size,
    files: filePaths,
    total_size: files.reduce((sum, f) => sum + f.size, 0),
    ...(imageSections
      ? {
        text: message,
        blocks: [...imageSections, ...files.map(({ filename }) => ({
          type: 'image', slack_file: { id: null }, alt_text: filename,
        }))],
        reply_broadcast: true,
      }
      : { comment: message }),
  };
}

async function emitSendDryRun(
  { client, recipientId, target, groupDmIds }: SendTarget,
  input: SendPayloadInput,
  json: boolean,
  spinner: ReturnType<typeof ora>,
): Promise<void> {
  const payload = await buildSendDryRunPayload(input);
  spinner.stop();
  // A group DM previews as its own kind carrying the user set, with no
  // name lookup (a users.info on a comma list can only fail, and a
  // script reading target.id must not get a comma string — see #458).
  const previewTarget = groupDmIds
    ? { kind: 'group_dm', ids: groupDmIds, thread_ts: target.threadTs }
    : recipientTarget(recipientId, target.threadTs);
  emitDryRun(
    await buildPreview(client, 'send message', previewTarget, payload, { lookupName: !groupDmIds }),
    json,
  );
}

async function sendFiles(
  client: SlackClient,
  channelId: string,
  filePaths: string[],
  message: string,
  target: ResolvedThreadTarget,
  json: boolean,
  spinner: ReturnType<typeof ora>,
): Promise<void> {
  const upload = await client.uploadFilesExternal(channelId, filePaths, {
    initial_comment: message,
    thread_ts: target.threadTs,
  });

  spinner.succeed('Message sent successfully!');
  if (json) {
    // The upload flow returns the attached files, not a message ts, so
    // this branch cannot offer ts/permalink the way a post can.
    // Additive shape: always emit `file_ids`, and keep `file_id` as the
    // first one so single-file consumers keep working unchanged.
    const ids = upload.files?.map((f) => f.id) ?? [];
    writeJson({ channel_id: channelId, file_id: ids[0], file_ids: ids });
  } else {
    const count = upload.files?.length ?? filePaths.length;
    success(count === 1 ? 'File uploaded successfully' : `${count} files uploaded successfully`);
  }
}

async function emitSendReceipt(
  client: SlackClient,
  receipt: { channel_id: string; ts: string; thread_ts?: string; file_ids?: string[] },
  json: boolean,
  spinner: ReturnType<typeof ora>,
): Promise<void> {
  spinner.succeed('Message sent successfully!');
  if (json) {
    writeJson({
      ...receipt,
      ...(await permalinkField(client, receipt.channel_id, receipt.ts)),
    });
  } else {
    success(`Message timestamp: ${receipt.ts}`);
  }
}

// The scheduled-message commands refuse browser session tokens before any
// Slack call: name resolution would otherwise run first and then fail anyway.
function requireSchedulingAuth(client: SlackClient): void {
  client.requireStandardAuth(SCHEDULED_MESSAGES_AUTH_MESSAGE);
}

// The pending scheduled message with this ID. Slack's cancel call needs the
// channel as well as the ID, and the pending list is the only place to get it.
async function loadScheduledMessage(client: SlackClient, id: string): Promise<ScheduledMessageSummary> {
  const pending = await client.listScheduledMessages();
  const found = pending.find((message) => message.scheduled_message_id === id);
  if (!found) {
    throw new NotFoundError(
      `Scheduled message ${id} is not pending`,
      'It may already be posted or cancelled, or scheduled with another token. ' +
        'Run "slackcli messages list-scheduled" to see what is pending.',
    );
  }
  return found;
}

export function createMessagesCommand(): Command {
  const messages = describeCommand(new Command('messages'), HELP.group);

  // Send message
  describeCommand(messages.command('send'), HELP.send)
    .option('--recipient-id <id>', 'Channel/user ID, Slack URL, #channel, @handle or email')
    // Open (or resume) a multi-person DM (MPIM / group DM) and post ONE message
    // all recipients see in a single shared private thread. Takes user IDs,
    // @handles or emails, comma- or space-separated — the same <users...>
    // convention as `conversations members add`. 2-8 users make an MPIM; a
    // single user is a 1:1 DM. Mutually exclusive with --recipient-id and
    // --permalink; the conflict and the 1-8 count are enforced in the action
    // through failCommand(InvalidInputError) so --json callers get the
    // structured `invalid_input` object (not Commander's plain-text conflict).
    .option('--users <list>', 'User IDs, @handles or emails (comma- or space-separated) for a multi-person DM (group DM / MPIM)')
    .option('--message <text>', 'Message text content')
    .addOption(
      new Option('--message-file <path>', 'Read the message text from a UTF-8 file, or stdin with -')
        .conflicts('message')
    )
    .option('--thread-ts <timestamp>', 'Thread to reply in (1234567890.123456 or p1234567890123456)')
    .option('--permalink <url>', 'Slack message link; replies in that message\'s thread (replaces --recipient-id and --thread-ts)')
    .addOption(
      // Repeatable: pass --file once per attachment to share several files in
      // ONE message (--file a.png --file b.csv), the way the Slack UI attaches
      // multiple files to a single post. The collector always yields an array.
      new Option('--file <path>', 'Attach a file to the message (repeatable: pass --file once per attachment to share several files in one message)')
        .argParser<string[]>((value, previous) => (previous ?? []).concat([value]))
    )
    .addOption(
      new Option('--blocks <json|@file>', 'Block Kit JSON array, inline or loaded from @file')
        .conflicts('file')
    )
    .option('--broadcast', 'Also send the thread reply to the channel (needs a thread; images only with --file)')
    .addOption(
      // Commander stores the negated flag as options.unfurl (default true).
      new Option('--no-unfurl', 'Suppress link and media preview cards (text/--blocks posts, not --file)')
        .conflicts('file')
    )
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the delivered message as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (options) => {
      const spinner = ora('Sending message...').start();
      let unsharedFileIds: string[] | undefined;

      try {
        requireBroadcastThread(options.broadcast, options.threadTs || options.permalink);
        const message = await resolveMessageText(options);
        const blocks = options.blocks ? await parseBlocksInput(options.blocks) : undefined;
        // Validate before resolving the target, which may open a group DM.
        const filePaths: string[] | undefined = options.file;
        const imageSections = options.broadcast && filePaths ? broadcastImageSections(message, filePaths) : undefined;

        const send = await resolveSendTarget(options, spinner);
        requireBroadcastThread(options.broadcast, send.target.threadTs);

        if (options.dryRun) {
          const input: SendPayloadInput = {
            filePaths,
            message,
            blocks,
            imageSections,
            broadcast: options.broadcast,
            noUnfurl: options.unfurl === false,
          };
          await emitSendDryRun(send, input, options.json, spinner);
          return;
        }

        const { client, target } = send;
        const channelId = await openRecipient(client, send.recipientId, spinner);

        spinner.text = 'Sending message...';
        if (filePaths && !imageSections) {
          await sendFiles(client, channelId, filePaths, message, target, options.json, spinner);
          return;
        }

        const post = {
          thread_ts: target.threadTs,
          blocks,
          ...(options.broadcast ? { reply_broadcast: true } : {}),
          ...(options.unfurl === false ? NO_UNFURL : {}),
        };
        if (filePaths && imageSections) {
          unsharedFileIds = await uploadBroadcastImages(client, filePaths);
          const imageBlocks = await waitForBroadcastImages(client, filePaths, unsharedFileIds);
          post.blocks = [...imageSections, ...imageBlocks];
        }

        const response = unsharedFileIds
          ? await postBroadcastImageMessage(client, channelId, message, post)
          : await client.postMessage(channelId, message, post);
        const receipt = {
          channel_id: channelId,
          ts: response.ts,
          ...(unsharedFileIds ? { thread_ts: target.threadTs, file_ids: unsharedFileIds } : {}),
        };
        unsharedFileIds = undefined;
        await emitSendReceipt(client, receipt, options.json, spinner);
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to send message', unsharedFileIds });
      }
    });

  // Add reaction to message
  describeCommand(messages.command('react'), HELP.react)
    .option('--channel-id <id>', 'Channel ID, URL or name where the message is')
    .option('--timestamp <ts>', 'Message timestamp (1234567890.123456 or p1234567890123456)')
    .option('--permalink <url>', 'Slack message link (replaces --channel-id and --timestamp)')
    .requiredOption('--emoji <name>', 'Emoji name (e.g., thumbsup, heart, fire)')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the result as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (options) => {
      const spinner = ora('Adding reaction...').start();

      try {
        const target = resolveMessageTarget(
          { permalink: options.permalink, channelId: options.channelId, timestamp: options.timestamp },
          { channel: '--channel-id', timestamp: '--timestamp' }
        );

        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);
        const channelId = await resolveTargetArg(client, options.channelId, target.channelId, '--channel-id', spinner);

        if (options.dryRun) {
          spinner.stop();
          emitDryRun(
            await buildPreview(
              client,
              'add reaction',
              { kind: 'message', id: channelId, ts: target.timestamp },
              { emoji: options.emoji },
              { lookupName: true },
            ),
            options.json,
          );
          return;
        }

        await client.addReaction(channelId, target.timestamp, options.emoji);

        spinner.succeed('Reaction added successfully!');
        if (options.json) {
          writeJson({ channel_id: channelId, ts: target.timestamp, emoji: options.emoji });
        } else {
          success(`Added :${options.emoji}: to message ${target.timestamp}`);
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to add reaction' });
      }
    });

  // Remove a reaction from a message
  describeCommand(messages.command('unreact'), HELP.unreact)
    .option('--channel-id <id>', 'Channel ID, URL or name where the message is')
    .option('--timestamp <ts>', 'Message timestamp (1234567890.123456 or p1234567890123456)')
    .option('--permalink <url>', 'Slack message link (replaces --channel-id and --timestamp)')
    .requiredOption('--emoji <name>', 'Emoji name (e.g., thumbsup, heart, fire)')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the result as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (options) => {
      const spinner = ora('Removing reaction...').start();

      try {
        const target = resolveMessageTarget(
          { permalink: options.permalink, channelId: options.channelId, timestamp: options.timestamp },
          { channel: '--channel-id', timestamp: '--timestamp' }
        );

        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);
        const channelId = await resolveTargetArg(client, options.channelId, target.channelId, '--channel-id', spinner);
        spinner.stop();

        if (options.dryRun) {
          emitDryRun(
            await buildPreview(
              client,
              'remove reaction',
              { kind: 'message', id: channelId, ts: target.timestamp },
              { emoji: options.emoji },
              { lookupName: true },
            ),
            options.json,
          );
          return;
        }

        spinner.start('Removing reaction...');
        const result = await removeReaction(client, channelId, target.timestamp, options.emoji);
        if (result.already_removed) {
          spinner.warn(`No :${result.emoji}: reaction from you on message ${result.ts}; nothing removed`);
        } else {
          spinner.succeed('Reaction removed successfully!');
        }
        if (options.json) {
          writeJson(result);
        } else if (result.removed) {
          success(`Removed :${result.emoji}: from message ${result.ts}`);
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to remove reaction' });
      }
    });

  // Edit an existing message
  describeCommand(messages.command('edit'), HELP.edit)
    .option('--channel-id <id>', 'Channel ID, URL or name where the message is')
    .option('--timestamp <ts>', 'Message timestamp (1234567890.123456 or p1234567890123456)')
    .option('--permalink <url>', 'Slack message link (replaces --channel-id and --timestamp)')
    .option('--message <text>', 'New message text content')
    .addOption(
      new Option('--message-file <path>', 'Read the new message text from a UTF-8 file, or stdin with -')
        .conflicts('message')
    )
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the updated message as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (options) => {
      const spinner = ora('Updating message...').start();

      try {
        const message = await resolveMessageText(options);
        const target = resolveMessageTarget(
          { permalink: options.permalink, channelId: options.channelId, timestamp: options.timestamp },
          { channel: '--channel-id', timestamp: '--timestamp' }
        );

        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);
        const channelId = await resolveTargetArg(client, options.channelId, target.channelId, '--channel-id', spinner);
        // Read the message first so an edit keeps its image blocks (#591).
        const { blocks, warning: readWarning } = await planMessageEdit(client, channelId, target.timestamp, message);
        if (readWarning) {
          spinner.stop();
          warning(readWarning);
          spinner.start();
        }

        if (options.dryRun) {
          spinner.stop();
          emitDryRun(
            await buildPreview(
              client,
              'edit message',
              { kind: 'message', id: channelId, ts: target.timestamp },
              blocks ? { text: message, blocks } : { text: message },
              { lookupName: true },
            ),
            options.json,
          );
          return;
        }

        const response = await client.updateMessage(
          channelId,
          target.timestamp,
          message,
          blocks,
        );

        spinner.succeed('Message updated successfully!');
        if (options.json) {
          writeJson({ channel_id: channelId, ts: response.ts });
        } else {
          success(`Message timestamp: ${response.ts}`);
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to update message' });
      }
    });

  // Delete an existing message
  describeCommand(messages.command('delete'), HELP.delete)
    .option('--channel-id <id>', 'Channel ID, URL or name where the message is')
    .option('--timestamp <ts>', 'Message timestamp (1234567890.123456 or p1234567890123456)')
    .option('--permalink <url>', 'Slack message link (replaces --channel-id and --timestamp)')
    .option('--yes', 'Confirm deletion without a prompt', false)
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the deleted message as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (options) => {
      const spinner = ora('Deleting message...').start();

      try {
        const target = resolveMessageTarget(
          { permalink: options.permalink, channelId: options.channelId, timestamp: options.timestamp },
          { channel: '--channel-id', timestamp: '--timestamp' }
        );

        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, target.workspace);
        const channelId = await resolveTargetArg(client, options.channelId, target.channelId, '--channel-id', spinner);
        spinner.stop();

        if (options.dryRun) {
          emitDryRun(
            await buildPreview(
              client,
              'delete message',
              { kind: 'message', id: channelId, ts: target.timestamp },
              undefined,
              { lookupName: true },
            ),
            options.json,
          );
          return;
        }
        if (!(await confirmWrite(`Delete message ${target.timestamp} in ${channelId}?`, options.yes, options.json))) {
          // confirmWrite() set the exit code and, under --json, reported the refusal.
          if (!options.json) error('Message was not deleted');
          return;
        }

        spinner.start('Deleting message...');
        const result = await deleteMessage(client, channelId, target.timestamp);
        if (result.already_deleted) {
          spinner.warn(`Message ${result.ts} not found in ${result.channel_id}; it may already be deleted`);
        } else {
          spinner.succeed('Message deleted');
        }
        if (options.json) {
          writeJson(result);
        } else if (result.deleted) {
          success(`Message timestamp: ${result.ts}`);
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to delete message' });
      }
    });

  // List active draft messages
  describeCommand(messages.command('list-drafts'), HELP.listDrafts)
    .option('--limit <number>', 'Maximum number of drafts to return', '100')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output drafts as JSON', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (options) => {
      const spinner = ora('Fetching active drafts...').start();

      try {
        const fields = fieldsOption(options);
        const limit = parseDraftLimit(options.limit);
        const client = await getAuthenticatedClient(options.workspace);
        const drafts = await fetchDrafts(client, {
          limit,
          onProgress: (message) => { spinner.text = message; },
        });

        if (drafts.length === 0) {
          spinner.succeed('No active drafts found');
        } else {
          spinner.succeed(`Found ${drafts.length} active drafts`);
        }

        if (options.json) {
          writeJson(applyFields('messages list-drafts', { draft_count: drafts.length, drafts }, fields));
          return;
        }
        if (drafts.length > 0) {
          writeText('\n' + formatDraftList(drafts));
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to list drafts' });
      }
    });

  // Create draft message
  describeCommand(messages.command('draft'), HELP.draft)
    .option('--recipient-id <id>', 'Channel/user ID, Slack URL, #channel, @handle or email')
    .option('--message <text>', 'Message text content')
    .addOption(
      new Option('--message-file <path>', 'Read the message text from a UTF-8 file, or stdin with -')
        .conflicts('message')
    )
    .option('--thread-ts <timestamp>', 'Thread to draft a reply in (1234567890.123456 or p1234567890123456)')
    .option('--permalink <url>', 'Slack message link; drafts a reply in that message\'s thread (replaces --recipient-id and --thread-ts)')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the created draft as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (options) => {
      const spinner = ora('Creating draft...').start();

      try {
        const message = await resolveMessageText(options);
        const { client, recipientId, target } = await resolveRecipient(options, spinner);

        if (options.dryRun) {
          client.requireBrowserAuth(DRAFT_CREATE_AUTH_MESSAGE);
          spinner.stop();
          emitDryRun(
            await buildPreview(client, 'create draft', recipientTarget(recipientId, target.threadTs), { text: message }, { lookupName: true }),
            options.json,
          );
          return;
        }

        const channelId = await openRecipient(client, recipientId, spinner);

        spinner.text = 'Creating draft...';
        const response = await client.createDraft(channelId, message, {
          thread_ts: target.threadTs,
        });

        spinner.succeed('Draft created successfully!');
        if (options.json) {
          // A draft is unsent, so it has no message ts and no permalink. The
          // draft id is what a follow-up call has to work with.
          writeJson({
            channel_id: channelId,
            draft_id: response.draft.id,
            ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
          });
        } else {
          success(`Draft ID: ${response.draft.id}`);
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to create draft' });
      }
    });

  describeCommand(messages.command('send-draft'), HELP.sendDraft)
    .argument('<draft-id>', 'ID returned by messages draft or list-drafts')
    .option('--yes', 'Confirm sending without a prompt', false)
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the posted message as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (draftId, options) => {
      const spinner = ora('Loading draft...').start();
      try {
        const client = await getAuthenticatedClient(options.workspace);
        const draft = await loadActiveDraft(client, draftId);
        const { channelId, threadTs, text, blocks } = validateSendableDraft(draft);
        spinner.stop();
        if (options.dryRun) {
          emitDryRun(
            await buildPreview(
              client,
              'send draft',
              { kind: 'channel', id: channelId, thread_ts: threadTs },
              { draft_id: draftId, text, blocks },
              { lookupName: true },
            ),
            options.json,
          );
          return;
        }
        if (!(await confirmWrite(`Send draft ${draftId} to ${channelId}?`, options.yes, options.json))) {
          // confirmWrite() set the exit code and, under --json, reported the refusal.
          if (!options.json) error('Draft was not sent');
          return;
        }
        spinner.start('Sending draft...');
        const result = await sendDraft(client, draftId, draft);
        if (result.cleanup_error) {
          spinner.fail('Draft posted, but cleanup failed');
          if (options.json) writeJson(result);
          error(`Posted message ${result.channel_id}/${result.ts}; draft ${draftId} remains: ${result.cleanup_error}. Do not retry send-draft without checking the posted message.`);
          process.exitCode = 1;
          return;
        }
        spinner.succeed('Draft sent and deleted');
        if (options.json) writeJson(result);
        else success(`Message timestamp: ${result.ts}`);
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to send draft' });
      }
    });

  describeCommand(messages.command('delete-draft'), HELP.deleteDraft)
    .argument('<draft-id>', 'ID returned by messages draft or list-drafts')
    .option('--yes', 'Confirm deletion without a prompt', false)
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the deleted draft ID as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (draftId, options) => {
      const spinner = ora('Deleting draft...').start();
      try {
        if (!draftId.trim()) throw new InvalidInputError('Draft ID cannot be empty');
        const client = await getAuthenticatedClient(options.workspace);
        spinner.stop();
        if (options.dryRun) {
          client.requireBrowserAuth(DRAFT_DELETE_AUTH_MESSAGE);
          emitDryRun(await buildPreview(client, 'delete draft', { kind: 'draft', id: draftId }), options.json);
          return;
        }
        if (!(await confirmWrite(`Delete draft ${draftId}?`, options.yes, options.json))) {
          // confirmWrite() set the exit code and, under --json, reported the refusal.
          if (!options.json) error('Draft was not deleted');
          return;
        }
        spinner.start('Deleting draft...');
        await client.deleteDraft(draftId);
        spinner.succeed('Draft deleted');
        if (options.json) writeJson({ draft_id: draftId, deleted: true });
        else success(`Deleted draft ${draftId}`);
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to delete draft' });
      }
    });

  // Schedule a message for later
  describeCommand(messages.command('schedule'), HELP.schedule)
    .option('--recipient-id <id>', 'Channel/user ID, Slack URL, #channel, @handle or email')
    .option('--message <text>', 'Message text content')
    .addOption(
      new Option('--message-file <path>', 'Read the message text from a UTF-8 file, or stdin with -')
        .conflicts('message')
    )
    .option('--thread-ts <timestamp>', 'Thread to schedule a reply in (1234567890.123456 or p1234567890123456)')
    .option('--permalink <url>', 'Slack message link; schedules a reply in that message\'s thread (replaces --recipient-id and --thread-ts)')
    .option('--blocks <json|@file>', 'Block Kit JSON array, inline or loaded from @file')
    .option('--at <time>', 'When to post: Unix seconds, ISO 8601 with an offset, or a local "YYYY-MM-DD HH:MM"')
    .option('--in <duration>', 'How long from now to post: 45m, 2h, 3d, 1h30m')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the scheduled message as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (options) => {
      const spinner = ora('Scheduling message...').start();

      try {
        const message = await resolveMessageText(options);
        const blocks = options.blocks ? await parseBlocksInput(options.blocks) : undefined;
        // After the text is read, so a slow pipe on stdin does not eat into --in.
        const postAt = parseScheduleTime({ at: options.at, in: options.in });
        const { client, recipientId, target } = await resolveRecipient(options, spinner, requireSchedulingAuth);

        if (options.dryRun) {
          spinner.stop();
          emitDryRun(
            await buildPreview(
              client,
              'schedule message',
              recipientTarget(recipientId, target.threadTs),
              { post_at: postAt, text: message, blocks },
              { lookupName: true },
            ),
            options.json,
          );
          return;
        }

        const channelId = await openRecipient(client, recipientId, spinner);

        spinner.text = 'Scheduling message...';
        const response = await client.scheduleMessage(channelId, message, postAt, {
          thread_ts: target.threadTs,
          blocks,
        });
        const scheduled = {
          channel_id: channelId,
          scheduled_message_id: response.scheduled_message_id as string,
          post_at: typeof response.post_at === 'number' ? response.post_at : postAt,
          ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        };

        spinner.succeed('Message scheduled');
        if (options.json) {
          writeJson(scheduled);
        } else {
          writeText(formatScheduledConfirmation(scheduled));
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to schedule message' });
      }
    });

  // List pending scheduled messages
  describeCommand(messages.command('list-scheduled'), HELP.listScheduled)
    .option('--recipient-id <id>', 'Only this conversation: channel/user ID, Slack URL, #channel, @handle or email')
    .option('--limit <number>', 'Maximum number of scheduled messages to return', '100')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output scheduled messages as JSON', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (options) => {
      const spinner = ora('Fetching scheduled messages...').start();

      try {
        const fields = fieldsOption(options);
        const limit = parseDraftLimit(options.limit);

        let client: SlackClient;
        let channel: string | undefined;
        if (options.recipientId === undefined) {
          client = await getAuthenticatedClient(options.workspace);
          requireSchedulingAuth(client);
        } else {
          const recipient = await resolveRecipient(
            { recipientId: options.recipientId, workspace: options.workspace },
            spinner,
            requireSchedulingAuth,
          );
          client = recipient.client;
          channel = await openRecipient(client, recipient.recipientId, spinner);
        }

        spinner.text = 'Fetching scheduled messages...';
        const scheduled = await client.listScheduledMessages({ channel, limit });
        spinner.succeed(
          scheduled.length === 0 ? 'No scheduled messages found' : `Found ${scheduled.length} scheduled messages`,
        );

        if (options.json) {
          writeJson(applyFields(
            'messages list-scheduled',
            { scheduled_count: scheduled.length, scheduled_messages: scheduled },
            fields,
          ));
          return;
        }
        if (scheduled.length > 0) {
          writeText('\n' + formatScheduledList(scheduled));
        }
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to list scheduled messages' });
      }
    });

  // Cancel a pending scheduled message
  describeCommand(messages.command('delete-scheduled'), HELP.deleteScheduled)
    .argument('<scheduled-message-id>', 'ID returned by messages schedule or list-scheduled')
    .option('--yes', 'Confirm cancelling without a prompt', false)
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output the cancelled message ID as JSON', false)
    .option(DRY_RUN_FLAG, DRY_RUN_DESCRIPTION, false)
    .action(async (rawId, options) => {
      const spinner = ora('Loading scheduled message...').start();
      try {
        const id = rawId.trim();
        if (!id) throw new InvalidInputError('Scheduled message ID cannot be empty');
        const client = await getAuthenticatedClient(options.workspace);
        requireSchedulingAuth(client);
        const pending = await loadScheduledMessage(client, id);
        spinner.stop();
        if (options.dryRun) {
          emitDryRun(
            await buildPreview(
              client,
              'delete scheduled message',
              { kind: 'scheduled_message', id },
              { channel_id: pending.channel_id, post_at: pending.post_at },
            ),
            options.json,
          );
          return;
        }
        if (!(await confirmWrite(`Cancel scheduled message ${id} in ${pending.channel_id}?`, options.yes, options.json))) {
          // confirmWrite() set the exit code and, under --json, reported the refusal.
          if (!options.json) error('Scheduled message was not cancelled');
          return;
        }
        spinner.start('Cancelling scheduled message...');
        await client.deleteScheduledMessage(pending.channel_id, id);
        spinner.succeed('Scheduled message cancelled');
        const result = { scheduled_message_id: id, channel_id: pending.channel_id, deleted: true };
        if (options.json) writeJson(result);
        else success(`Cancelled scheduled message ${id}`);
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to cancel scheduled message' });
      }
    });

  return messages;
}
