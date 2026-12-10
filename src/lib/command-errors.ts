// How a failing command reports its failure: free text by default, or one
// structured JSON object on stderr when the command runs with `--json` (#326).
//
// `classifyError()` turns any thrown value into a stable `code` from a closed
// set (documented in docs/user-guide/scripting.md), using only types and Slack's
// own error codes, never the wording of a message. `failCommand()` is the one
// failure path command files call from their `catch` blocks.

import type { Ora } from 'ora';
import { SlackAuthError } from './auth-errors.ts';
import { CliError, type ErrorCode } from './cli-errors.ts';
import { error as printError, hint as printHint } from './formatter.ts';
import { redactText } from './logs.ts';
import { SlackTransportError } from './slack-client.ts';
import { SlackUrlParseError } from './slack-url-parser.ts';

export { ERROR_CODES, type ErrorCode } from './cli-errors.ts';

/** The `error` member of the object a failing `--json` command writes to stderr. */
export interface CommandErrorObject {
  code: ErrorCode;
  message: string;
  hint?: string;
  retryable: boolean;
  /** Slack's own error code, verbatim, when Slack returned one. */
  slack_error?: string;
  /** IDs Slack returned for unshared uploads that may remain after a failure. */
  file_ids?: string[];
}

// Slack error codes with a meaning more specific than `unknown`. The five
// authentication codes are not here: the client already turns them into a
// `SlackAuthError`, which is classified first.
const SLACK_CODE_MAP: Readonly<Record<string, ErrorCode>> = {
  channel_not_found: 'not_found',
  user_not_found: 'not_found',
  users_not_found: 'not_found',
  message_not_found: 'not_found',
  no_reaction: 'not_found',
  thread_not_found: 'not_found',
  file_not_found: 'not_found',
  file_deleted: 'not_found',
  no_such_subteam: 'not_found',
  team_not_found: 'not_found',
  invalid_scheduled_message_id: 'not_found',
  // canvases.*: an unknown or inaccessible canvas, or one moved to the trash.
  canvas_not_found: 'not_found',
  canvas_deleted: 'not_found',

  missing_scope: 'permission_denied',
  not_in_channel: 'permission_denied',
  restricted_action: 'permission_denied',
  restricted_action_read_only_channel: 'permission_denied',
  restricted_action_thread_only_channel: 'permission_denied',
  restricted_action_non_threadable_channel: 'permission_denied',
  access_denied: 'permission_denied',
  no_permission: 'permission_denied',
  permission_denied: 'permission_denied',
  enterprise_is_restricted: 'permission_denied',
  // A workspace-level login on a workspace migrated into an Enterprise Grid org (#597).
  team_is_restricted: 'permission_denied',
  team_access_not_granted: 'permission_denied',
  ekm_access_denied: 'permission_denied',
  // canvases.*: canvases turned off for the team, or a free-team limit.
  canvas_disabled_user_team: 'permission_denied',
  free_teams_cannot_create_standalone_canvases: 'permission_denied',
  free_teams_cannot_edit_standalone_canvases: 'permission_denied',
  free_team_canvas_tab_already_exists: 'permission_denied',
  cant_update_message: 'permission_denied',
  cant_delete_message: 'permission_denied',

  ratelimited: 'rate_limited',
  rate_limited: 'rate_limited',
  // chat.scheduleMessage: too many messages scheduled for one channel in a short window.
  restricted_too_many: 'rate_limited',

  invalid_arguments: 'invalid_input',
  invalid_arg_name: 'invalid_input',
  invalid_array_arg: 'invalid_input',
  invalid_form_data: 'invalid_input',
  invalid_ts: 'invalid_input',
  invalid_timestamp: 'invalid_input',
  invalid_ts_latest: 'invalid_input',
  invalid_ts_oldest: 'invalid_input',
  invalid_cursor: 'invalid_input',
  invalid_limit: 'invalid_input',
  invalid_blocks: 'invalid_input',
  invalid_blocks_format: 'invalid_input',
  invalid_slack_file: 'invalid_input',
  invalid_name: 'invalid_input',
  invalid_users: 'invalid_input',
  msg_too_long: 'invalid_input',
  no_text: 'invalid_input',
  too_many_attachments: 'invalid_input',
  time_in_past: 'invalid_input',
  time_too_far: 'invalid_input',
  // canvases.*: Markdown Slack cannot apply, or a canvas past its size limit.
  canvas_editing_failed: 'invalid_input',
  canvas_creation_failed: 'invalid_input',
  canvas_too_large: 'invalid_input',

  not_allowed_token_type: 'unsupported_auth_type',

  service_unavailable: 'network',
  request_timeout: 'network',
  internal_error: 'network',
};

/**
 * The recovery a Slack code calls for, when the CLI can name one. It wins over
 * a call site's generic hint in both modes, as a transport error's does.
 */
const SLACK_HINT_MAP: Readonly<Record<string, string>> = {
  team_is_restricted:
    'This workspace is part of an Enterprise Grid org, and Slack refuses this call for its workspace-level login. ' +
    'Use the org-level login: pass --workspace <org-id>, or run "slackcli auth set-default <org-id>".',
};

/** Only these can succeed on a plain retry; everything else needs a change first. */
const RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['rate_limited', 'network']);

// Slack's code for a failed call, as both transports attach it (`slackData`).
function slackErrorOf(err: unknown): string | undefined {
  const code = (err as { slackData?: { error?: unknown } } | null | undefined)?.slackData?.error;
  return typeof code === 'string' && code ? code : undefined;
}

// A transport failure that never produced a Slack answer. A browser session
// Slack refused is an authentication failure, so scripts can renew it (#574).
function transportCode(err: SlackTransportError): ErrorCode {
  if (err.sessionRejected) return 'auth_failed';
  if (err.httpStatus === 429) return 'rate_limited';
  if (err.networkError) return 'network';
  if (err.httpStatus !== undefined && err.httpStatus >= 500) return 'network';
  return 'unknown';
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') return String(err);
  // undefined, null, or an object that is not an Error: nothing worth printing.
  return 'Unknown error';
}

interface Classified {
  code: ErrorCode;
  message: string;
  hint?: string;
  slackError?: string;
}

function classify(err: unknown): Classified {
  if (err instanceof SlackAuthError) {
    // The message is three lines (who, meaning, fix); the fix is the hint.
    return { code: 'auth_failed', message: err.message.split('\n')[0], hint: err.fix, slackError: err.code };
  }
  if (err instanceof CliError) {
    return { code: err.code, message: err.jsonMessage ?? err.message, hint: err.hint };
  }
  if (err instanceof SlackUrlParseError) {
    return { code: 'invalid_input', message: err.message };
  }
  const slackError = slackErrorOf(err);
  if (slackError) {
    return {
      code: SLACK_CODE_MAP[slackError] ?? 'unknown',
      message: messageOf(err),
      hint: SLACK_HINT_MAP[slackError],
      slackError,
    };
  }
  if (err instanceof SlackTransportError) {
    return { code: transportCode(err), message: messageOf(err), hint: err.hint };
  }
  return { code: 'unknown', message: messageOf(err) };
}

/**
 * Classify any thrown value. Pure. `message` and `hint` are redacted of Slack
 * credentials; they never carry request parameters, since no error message the
 * CLI builds does.
 */
export function classifyError(err: unknown): CommandErrorObject {
  return toErrorObject(classify(err));
}

// The documented field order, so every error object reads the same.
function toErrorObject({ code, message, hint, slackError }: Classified): CommandErrorObject {
  return {
    code,
    message: redactText(message),
    ...(hint ? { hint: redactText(hint) } : {}),
    retryable: RETRYABLE_CODES.has(code),
    ...(slackError ? { slack_error: slackError } : {}),
  };
}

/** The single line a failing `--json` command writes to stderr. */
export function renderJsonError(error: CommandErrorObject): string {
  return JSON.stringify({ error }) + '\n';
}

export interface FailCommandOptions {
  /** The command's `--json` flag. */
  json?: boolean;
  /** The command's running spinner, if any: failed in text mode, stopped silently in JSON mode. */
  spinner?: Pick<Ora, 'fail' | 'stop'>;
  /** Text mode: the spinner's failure line, printed above the error. */
  context?: string;
  /** The dim line under the error in text mode, and `hint` under `--json`; in both, an error's own hint wins (in text mode, only a transport error's or a Slack code's from `SLACK_HINT_MAP`). */
  hint?: string;
  /** Replaces the error's own message, in both modes. */
  message?: string;
  /** Acknowledged unshared uploads when the subsequent send fails. */
  unsharedFileIds?: readonly string[];
}

/**
 * Report a command failure and set exit code 1. Returns instead of exiting, so
 * a pending write is never cut short (#73): the caller returns right after.
 *
 * Text mode prints what command files always printed: with a spinner and a
 * `context`, the spinner fails with `context` and the message follows as an
 * error line; with a spinner and no `context`, the spinner fails with the
 * message itself; with no spinner, just the error line.
 *
 * JSON mode stops the spinner without printing and writes one single-line
 * `{"error":{…}}` object to stderr. stdout is never written.
 */
export function failCommand(err: unknown, options: FailCommandOptions = {}): void {
  const { json, spinner, context, hint, unsharedFileIds } = options;
  const fileIds = unsharedFileIds && [...new Set(unsharedFileIds)];
  process.exitCode = 1;

  if (json) {
    spinner?.stop();
    const classified = classify(err);
    const error = toErrorObject({
      ...classified,
      message: options.message ?? classified.message,
      hint: classified.hint ?? hint,
    });
    if (fileIds) error.file_ids = fileIds;
    process.stderr.write(renderJsonError(error));
    return;
  }

  let message = options.message ?? messageOf(err);
  if (fileIds) {
    const details = fileIds.length ? `File IDs: ${fileIds.join(', ')}.` : 'Slack returned no file IDs.';
    message += `\nUploads may remain in Slack. ${details}`;
  }
  // A transport error's own hint wins over the call site's, as under --json:
  // it names the recovery a rejected browser session needs (#568), where a
  // call site can only offer a generic hint. So does a Slack code's own hint
  // (#597). No other error's hint reaches text.
  const textHint = (err instanceof SlackTransportError ? err.hint : undefined) ?? slackCodeHint(err) ?? hint;
  if (spinner && context === undefined) {
    spinner.fail(message);
    if (textHint) printHint(textHint);
    return;
  }
  spinner?.fail(context);
  printError(message, textHint);
}

// The hint SLACK_HINT_MAP holds for a Slack error, only when classify() would
// read that code too (an auth or CLI error is classified first).
function slackCodeHint(err: unknown): string | undefined {
  if (err instanceof SlackAuthError || err instanceof CliError) return undefined;
  const slackError = slackErrorOf(err);
  return slackError ? SLACK_HINT_MAP[slackError] : undefined;
}

// Set once per run from the program's preAction hook, for the last-resort
// handlers in process-errors.ts, which have no command options to read.
let jsonErrorMode = false;

/** Record whether the running command has `--json` set. */
export function setJsonErrorMode(on: boolean): void {
  jsonErrorMode = on;
}

/** Whether the running command has `--json` set (false before any command runs). */
export function isJsonErrorMode(): boolean {
  return jsonErrorMode;
}
