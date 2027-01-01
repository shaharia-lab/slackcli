import { ErrorCode, LogLevel as SlackLogLevel, WebClient } from '@slack/web-api';
import type { Logger as SlackLogger } from '@slack/web-api';
import { getLogger } from '@logtape/logtape';
import { basename } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import type {
  BrowserAuthConfig,
  DryRunWorkspace,
  SlackAuthTestResponse,
  ScheduledMessageSummary,
  SavedItemUpdate,
  SlackDraftListResponse,
  SlackScheduledMessage,
  SlackScheduledMessageListResponse,
  WorkspaceConfig,
} from '../types/index.ts';
import { parseMrkdwn } from './mrkdwn.ts';
import { extractSlackWorkspaceName, isDbdCookieValue } from './curl-parser.ts';
import { RateLimiter, slackRateLimiter } from './rate-limiter.ts';
import { decideRetry, parseRetryAfter, resolveRetryOptions } from './retry.ts';
import type { RetryOptions } from './retry.ts';
import { InvalidInputError, UnsupportedAuthTypeError } from './cli-errors.ts';
import { SlackAuthError, authErrorProfile, isAuthErrorCode } from './auth-errors.ts';
import { slackWorkspaceOrigin } from './browser-auth.ts';
import { browserUserAgent } from './user-agent.ts';
import type { SessionRefresher } from './session-refresh.ts';
import type { CanvasSectionCriteria } from './canvas-sections.ts';
import type { CanvasChange } from './canvas-write.ts';

interface ExternalUploadUrlResponse {
  upload_url?: string;
  file_id?: string;
}

export interface SlackClientOptions {
  /** Overrides the process-wide limiter. Intended for tests. */
  rateLimiter?: RateLimiter;
  /** Waits between browser-auth retries. Intended for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Overrides the browser-auth retry policy's limits. Intended for tests. */
  retry?: Partial<RetryOptions>;
  /**
   * Caps `@slack/web-api`'s own retries on the standard path, and makes a 429
   * fail at once instead of sleeping out its `Retry-After`. The SDK's defaults
   * keep retrying a dead connection for about thirty minutes and wait any
   * length a 429 asks for, which a quick check such as `auth whoami` cannot sit
   * through.
   */
  sdkRetries?: number;
  /**
   * Renews a browser session Slack refused (HTTP 401/403). When it returns
   * credentials, the failed call is repeated once with them.
   */
  refreshSession?: SessionRefresher;
}

/**
 * A browser-auth call that failed below the Slack API: a non-2xx response or a
 * `fetch` that never got one. Carries what the retry policy needs; the message
 * keeps the `Slack API error: …` shape every other failure has. `hint` says
 * what to do next when the status points somewhere more specific than the
 * connection. `sessionRejected` marks a browser session Slack refused (HTTP
 * 401/403), which is an authentication failure rather than a transport one
 * (#574); the standard path never sets it.
 */
export class SlackTransportError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | undefined,
    readonly retryAfterMs: number | undefined,
    readonly networkError: boolean,
    readonly hint?: string,
    readonly sessionRejected = false,
  ) {
    super(message);
    this.name = 'SlackTransportError';
  }
}

// files.completeUploadExternal echoes the files it attached. Only the id is
// relied on, so the shape stays deliberately narrow.
export interface ExternalUploadCompleteResponse {
  files?: Array<{ id?: string; title?: string }>;
}

const logger = getLogger(['slackcli', 'slack-client']);
const sdkLogger = getLogger(['slackcli', 'slack-web-api']);

// Where one browser call stands across its attempts: the attempt number and
// the backoff spent so far (both read by `decideRetry`), and whether its one
// session renewal has been used.
interface RetryState {
  attempt: number;
  waitedMs: number;
  refreshed: boolean;
}

// Details a transport learns about one call, for the request log line.
interface CallMeta {
  httpStatus?: number;
}

// One browser-auth form field: objects as JSON, everything else as a string.
// Typed `any` like the params it comes from: `unknown` makes Sonar read the
// String() branch as a possible '[object Object]' (S6551).
function browserFormValue(value: any): string {
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

// The body of a browser-auth call, token first and `undefined` params left out.
// A Blob param means a multipart FormData body with no Content-Type, so fetch
// sets the multipart type with its boundary; anything else is urlencoded.
function buildBrowserBody(
  params: Record<string, any>,
  xoxcToken: string,
): { body: FormData | URLSearchParams; contentType?: string } {
  const entries = Object.entries(params).filter(([, value]) => value !== undefined);
  if (entries.some(([, value]) => value instanceof Blob)) {
    const form = new FormData();
    form.append('token', xoxcToken);
    for (const [key, value] of entries) {
      if (value instanceof Blob) {
        form.append(key, value, (value as any).name ?? key);
      } else {
        form.append(key, browserFormValue(value));
      }
    }
    return { body: form };
  }

  const formParams: Record<string, string> = { token: xoxcToken };
  for (const [key, value] of entries) {
    formParams[key] = browserFormValue(value);
  }
  return { body: new URLSearchParams(formParams), contentType: 'application/x-www-form-urlencoded' };
}

/**
 * Whether an HTTP status on a browser-auth call means Slack refused the session
 * itself, as it does once a captured cookie such as `dbd` expires (#568).
 */
export function isBrowserSessionRejection(httpStatus: number | undefined): boolean {
  return httpStatus === 401 || httpStatus === 403;
}

/** What to do when Slack refuses a browser session with `httpStatus`. */
export function browserSessionRejectedHint(httpStatus: number): string {
  return `Slack refused the browser session (HTTP ${httpStatus}), most likely because it expired. ` +
    'Run "slackcli auth login-auto" to capture a fresh one, or import a new cURL command with "slackcli auth parse-curl".';
}

// The error for a non-2xx browser-auth response. Best effort on the body: one
// that already errored rejects its cancel(), and that must not replace the
// transport error the retry policy acts on.
//
// A 3xx lands here too: the request is sent with `redirect: 'manual'`, because
// following it would replay the body, token included, to wherever the
// Location points (#513). Slack's API does not redirect a POST, and the retry
// policy only acts on 429 and 5xx, so a redirect is a plain failure.
async function transportErrorFor(response: Response): Promise<SlackTransportError> {
  await response.body?.cancel().catch(() => {});
  const redirected = response.status >= 300 && response.status < 400;
  const rejected = isBrowserSessionRejection(response.status);
  return new SlackTransportError(
    redirected
      ? `Slack API error: refused to follow a redirect (HTTP ${response.status}) with session credentials`
      : `Slack API error: HTTP error! status: ${response.status}`,
    response.status,
    parseRetryAfter(response.headers.get('retry-after')),
    false,
    rejected ? browserSessionRejectedHint(response.status) : undefined,
    rejected,
  );
}

// The JSON of a 2xx browser-auth response. An `ok: false` payload and an
// unparseable body both become `Slack API error: …`; the former keeps the full
// payload on `slackData` so callers can inspect structured non-error fields
// (e.g. conversations.leave's `not_in_channel`, which comes back with ok:false
// but no `error` string).
async function parseBrowserResponse(response: Response): Promise<any> {
  try {
    const data: any = await response.json();
    if (!data.ok) {
      const err = new Error(data.error || 'Unknown API error');
      (err as any).slackData = data;
      throw err;
    }
    return data;
  } catch (error: any) {
    const wrapped = new Error(`Slack API error: ${error.message}`);
    if (error && typeof error === 'object' && 'slackData' in error) {
      (wrapped as any).slackData = (error as any).slackData;
    }
    throw wrapped;
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Routes @slack/web-api's own logging (rate-limit retries, response warnings,
// transport failures) into LogTape. Its debug output is dropped on purpose: it
// serialises full request bodies and responses, i.e. message text and user
// data, which the log must never hold.
function createSdkLogger(): SlackLogger {
  let level = SlackLogLevel.INFO;
  let name = 'web-api';
  const format = (msgs: unknown[]) => msgs.map((m) => (typeof m === 'string' ? m : String(m))).join(' ');
  return {
    debug: () => {},
    info: (...msgs: unknown[]) => sdkLogger.info('{sdk}: {text}', { sdk: name, text: format(msgs) }),
    warn: (...msgs: unknown[]) => sdkLogger.warn('{sdk}: {text}', { sdk: name, text: format(msgs) }),
    error: (...msgs: unknown[]) => sdkLogger.error('{sdk}: {text}', { sdk: name, text: format(msgs) }),
    setLevel: (next: SlackLogLevel) => { level = next; },
    getLevel: () => level,
    setName: (next: string) => { name = next; },
  };
}

// Slack's error code for a failed call, from whichever transport produced it.
function slackErrorCode(error: any): string | undefined {
  const code = error?.slackData?.error;
  return typeof code === 'string' && code ? code : undefined;
}

// Name the file (and the step) in a per-file upload failure, so a multi-file
// upload says WHICH file failed. The error is enriched IN PLACE and re-thrown,
// so its type, `slackData`, and every other property are preserved — `--json`
// still reports the same `code`/`slack_error`, only the human message gains the
// filename. `message` is a plain data property on Error, so assigning it is safe
// across SlackTransportError and the plain Errors request() throws.
function throwNamingFile(error: unknown, filename: string, step: string): never {
  if (error instanceof Error) {
    error.message = `${step} for ${filename}: ${error.message}`;
    throw error;
  }
  // Non-Error throwables (rare) still get the file and step named.
  throw new Error(`${step} for ${filename}: ${String(error)}`);
}

// `@slack/web-api` failures that never produced a Slack answer: no response at
// all, a non-2xx one, or a 429 the SDK was told not to wait out. Typed like the
// browser path's, so a caller can tell "Slack could not be reached" from "Slack
// refused" on either auth type. The standard path is never retried here (the
// SDK does that), so `retryAfterMs` is informational only: it is set for a 429
// and left unset otherwise.
function sdkTransportError(error: any): SlackTransportError | undefined {
  const message = `Slack API error: ${error?.message}`;
  if (error?.code === ErrorCode.RequestError) {
    return new SlackTransportError(message, undefined, undefined, true);
  }
  if (error?.code === ErrorCode.HTTPError) {
    const status = typeof error.statusCode === 'number' ? error.statusCode : undefined;
    return new SlackTransportError(message, status, undefined, false);
  }
  if (error?.code === ErrorCode.RateLimitedError) {
    const retryAfterMs = typeof error.retryAfter === 'number' ? error.retryAfter * 1000 : undefined;
    return new SlackTransportError(message, 429, retryAfterMs, false);
  }
  return undefined;
}

// A short label for the failure log line: the Slack error code when there is
// one, else the HTTP status, so a 429 or a network error never reads `undefined`.
function failureReason(slackError: string | undefined, httpStatus: number | undefined): string {
  if (slackError) return slackError;
  return httpStatus === undefined ? 'request error' : `HTTP ${httpStatus}`;
}

const FILE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_FILE_REDIRECTS = 5;

function isSlackHost(url: URL): boolean {
  return url.hostname.toLowerCase().endsWith('.slack.com');
}

// Parse a file URL and refuse anything that is not HTTPS on a Slack host, so
// credentials are never attached to the first request of a foreign URL.
function assertSlackFileUrl(url: string): URL {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('Download failed: invalid Slack file URL');
  }
  if (parsedUrl.protocol !== 'https:' || !isSlackHost(parsedUrl)) {
    throw new Error('Download failed: URL is not hosted by Slack');
  }
  return parsedUrl;
}

function buildBrowserCookieHeader(config: BrowserAuthConfig, includeDbd = true): string {
  const session = `d=${encodeURIComponent(config.xoxd_token)}`;
  const { dbd_cookie: dbd } = config;
  if (!includeDbd || dbd === undefined) return session;
  if (!isDbdCookieValue(dbd)) {
    throw new InvalidInputError('Invalid dbd cookie. Import the browser session again.');
  }
  return `${session}; dbd=${dbd}`;
}

function buildFileAuthHeaders(config: WorkspaceConfig, url: URL): Record<string, string> {
  if (config.auth_type === 'standard') {
    return { Authorization: `Bearer ${config.token}` };
  }
  // A copied Cookie header has no domain or path attributes.
  const scope = config.dbd_download_scope ?? 'files';
  const includeDbd =
    (scope === 'files' && url.origin === 'https://files.slack.com') ||
    ((scope === 'files' || scope === 'workspace') && url.origin === slackWorkspaceOrigin(config.workspace_url));
  return {
    Cookie: buildBrowserCookieHeader(config, includeDbd),
    Origin: 'https://app.slack.com',
    'User-Agent': browserUserAgent(config),
  };
}

// Returns the next URL for a redirect response, or null when the response is
// not a redirect. The redirect body is always released before validating.
async function resolveRedirect(response: Response, currentUrl: URL): Promise<URL | null> {
  if (!FILE_REDIRECT_STATUSES.has(response.status)) return null;

  const location = response.headers.get('location');
  await response.body?.cancel();
  if (!location) throw new Error('Download failed: redirect had no destination');

  let nextUrl: URL;
  try {
    nextUrl = new URL(location, currentUrl);
  } catch {
    throw new Error('Download failed: redirect destination is invalid');
  }
  if (nextUrl.protocol !== 'https:') {
    throw new Error('Download failed: redirect destination is not secure');
  }
  return nextUrl;
}

// The local checks a file upload makes before any Slack call: the path must be
// a non-empty regular file. `messages send --dry-run` runs them too (#328).
export async function checkUploadFile(filePath: string): Promise<{ filename: string; size: number }> {
  const fileStats = await stat(filePath).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new InvalidInputError(`File not found: ${filePath}`);
    }
    throw error;
  });
  if (!fileStats.isFile()) {
    throw new InvalidInputError(`Cannot upload non-file path: ${filePath}`);
  }
  if (fileStats.size === 0) {
    throw new InvalidInputError(`Cannot upload empty file: ${filePath}`);
  }
  return { filename: basename(filePath), size: fileStats.size };
}

// The refusals of the browser-only draft calls on an app token.
export const DRAFT_CREATE_AUTH_MESSAGE = 'Draft creation requires browser authentication';
export const DRAFT_LIST_AUTH_MESSAGE = 'Draft listing requires browser authentication';
export const DRAFT_DELETE_AUTH_MESSAGE = 'Draft deletion requires browser authentication';
export const UNREAD_MESSAGES_AUTH_MESSAGE = 'Reading unread messages (--messages) requires browser authentication';

// Custom-emoji writes use Slack's web-client emoji.add/emoji.remove endpoints,
// which authenticate with a browser session; a standard app token has no
// equivalent (the admin.emoji.* API is Enterprise-Grid-only and out of scope
// here). Mirrors the DRAFT_*_AUTH_MESSAGE refusals.
export const EMOJI_WRITE_AUTH_MESSAGE =
  'Managing custom emoji (emoji add/remove) requires browser authentication; ' +
  'sign in with a browser session (slackcli auth login-auto or auth login-browser)';

// A saved.list view, as the web client's Later tabs request it. Only the
// ones slackcli reads are listed.
export type SavedListFilter = 'completed';

// saved.list answers invalid_arguments to a `limit` above 50.
const SAVED_LIST_MAX_LIMIT = 50;

// Later-list writes use Slack's web-client saved.add/saved.update/saved.delete
// endpoints, which authenticate with a browser session; an app token has no
// equivalent (stars.* is a different list).
export const SAVED_WRITE_AUTH_MESSAGE =
  'Changing the Later list (saved add/update/complete/reopen/remove) requires browser authentication; ' +
  'sign in with a browser session (slackcli auth login-auto or auth login-browser)';

// The refusal of the scheduled-message calls on browser session tokens: Slack
// answers them with `not_allowed_token_type` (#379).
export const SCHEDULED_MESSAGES_AUTH_MESSAGE =
  'Scheduled messages require a standard Slack app token (xoxb or xoxp); ' +
  'browser session tokens cannot use Slack\'s scheduling API';

// The refusal of the canvases.* calls on browser session tokens: Slack answers
// them with `not_allowed_token_type` (tested on #431 with an xoxc/xoxd session).
export const CANVAS_AUTH_MESSAGE =
  'This canvas command requires a standard Slack app token (xoxb or xoxp); ' +
  'browser session tokens cannot use Slack\'s canvases API';

// Slack's limit on profile status text. Counted in code points, as Slack
// counts characters, not UTF-16 units.
export const PROFILE_STATUS_TEXT_MAX = 100;

// users.profile.set refuses a bot token with not_allowed_token_type. A user
// token and a browser session can set the caller's own status.
export const PROFILE_STATUS_AUTH_MESSAGE =
  'Setting your profile status requires a user token (xoxp) or a browser session; ' +
  'a bot token (xoxb) cannot set a person\'s status. ' +
  'Sign in with slackcli auth login (a user token) or slackcli auth login-auto';

export const PROFILE_STATUS_AUTH_HINT =
  'Use a user token (slackcli auth login) or a browser session (slackcli auth login-auto).';

export interface ProfileStatus {
  status_text: string;
  status_emoji: string;
}

// status_expiration 0 means the status does not expire. Omitting it would keep
// a previous expiry, which would clear the new status on its own.
export interface ProfileStatusFields extends ProfileStatus {
  status_expiration: 0;
}

export function checkStatusText(text: string): void {
  if (text.length > PROFILE_STATUS_TEXT_MAX && [...text].length > PROFILE_STATUS_TEXT_MAX) {
    throw new InvalidInputError(
      `Status text is longer than Slack's limit of ${PROFILE_STATUS_TEXT_MAX} characters`,
    );
  }
}

export function profileStatusFields(status: ProfileStatus): ProfileStatusFields {
  return {
    status_text: status.status_text,
    status_emoji: status.status_emoji,
    status_expiration: 0,
  };
}

// The item a saved.* write acts on. Both parts are required: some saved.*
// methods act on the whole list when the item is left out.
function savedItemParams(channel: string, ts: string): Record<string, string> {
  if (!channel || !ts) {
    throw new InvalidInputError('A Later-list write needs both the channel ID and the message timestamp.');
  }
  return { item_type: 'message', item_id: channel, ts };
}

// chat.scheduledMessages.list page size, and a bound on the pages followed so a
// cursor that never ends cannot loop forever.
const SCHEDULED_PAGE_SIZE = 100;
const SCHEDULED_MAX_PAGES = 100;

/**
 * One entry of `chat.scheduledMessages.list` as the CLI reports it, or
 * undefined for an entry without an ID, channel or post time: such an entry
 * could be neither shown truthfully nor cancelled.
 */
export function toScheduledMessageSummary(raw: SlackScheduledMessage): ScheduledMessageSummary | undefined {
  if (typeof raw?.id !== 'string' || !raw.id) return undefined;
  if (typeof raw.channel_id !== 'string' || !raw.channel_id) return undefined;
  if (typeof raw.post_at !== 'number' || !Number.isFinite(raw.post_at)) return undefined;
  return {
    scheduled_message_id: raw.id,
    channel_id: raw.channel_id,
    post_at: raw.post_at,
    date_created: typeof raw.date_created === 'number' ? raw.date_created : 0,
    text: typeof raw.text === 'string' ? raw.text : '',
  };
}

// The params of one `chat.scheduledMessages.list` page: the channel filter and
// the cursor are sent only when there is one.
function scheduledPageParams(channel: string | undefined, cursor: string | undefined): Record<string, any> {
  const params: Record<string, any> = { limit: SCHEDULED_PAGE_SIZE };
  if (channel) params.channel = channel;
  if (cursor) params.cursor = cursor;
  return params;
}

// One page of `chat.scheduledMessages.list` as summaries, in Slack's order,
// plus how many entries had to be left out.
function summarizeScheduledPage(
  entries: SlackScheduledMessage[] | undefined,
): { summaries: ScheduledMessageSummary[]; skipped: number } {
  const summaries: ScheduledMessageSummary[] = [];
  let skipped = 0;
  for (const raw of entries ?? []) {
    const summary = toScheduledMessageSummary(raw);
    if (summary) summaries.push(summary);
    else skipped += 1;
  }
  return { summaries, skipped };
}

// The canonical workspace origin of a browser config, or an InvalidInputError
// naming the profile when its URL is not an https slack.com workspace origin.
// The URL itself is not echoed: it may be whatever a tampered file holds.
function browserOriginOf(config: BrowserAuthConfig): string {
  const origin = slackWorkspaceOrigin(config.workspace_url);
  if (origin) return origin;
  const name = config.profile ?? config.workspace_name;
  throw new InvalidInputError(
    `Workspace "${name}" has an unsafe workspace URL: it must be an https slack.com workspace origin such as https://acme.slack.com. No request was sent.`,
    'Sign in again with: slackcli auth login-auto, or slackcli auth login-browser --workspace-url https://<team>.slack.com',
  );
}

export class SlackClient {
  private config: WorkspaceConfig;
  private readonly refreshSession?: SessionRefresher;
  private readonly webClient?: WebClient;
  private readonly rateLimiter: RateLimiter;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly retryOptions: RetryOptions;
  // The only host the browser transport sends the session cookie and token to.
  private readonly browserOrigin?: string;

  constructor(config: WorkspaceConfig, options: SlackClientOptions = {}) {
    this.config = config;
    // Checked here, before any request can be built, so manual login, auto
    // capture and a stored profile all pass the same gate (#513).
    if (config.auth_type === 'browser') {
      this.browserOrigin = browserOriginOf(config);
    }
    this.refreshSession = config.auth_type === 'browser' ? options.refreshSession : undefined;
    this.rateLimiter = options.rateLimiter ?? slackRateLimiter;
    this.sleep = options.sleep ?? defaultSleep;
    this.retryOptions = resolveRetryOptions(options.retry);

    // Only use WebClient for standard auth
    if (config.auth_type === 'standard') {
      this.webClient = new WebClient(config.token, {
        logger: createSdkLogger(),
        ...(options.sdkRetries === undefined
          ? {}
          : { retryConfig: { retries: options.sdkRetries }, rejectRateLimitedCalls: true }),
      });
    }
  }

  // Make API request (handles both auth types)
  //
  // Every Slack API call in the codebase funnels through here, so this is where
  // the traffic is paced: callers like `getUsersInfo()`, `enrichSavedItems()` and
  // the unread resolver fan out one call per user/channel, and an unthrottled
  // burst trips Slack's `unexpected_api_call_volume` anomaly detection (#147).
  // The limiter applies to both auth types — the anomaly is about volume, not
  // about which transport produced it.
  //
  // Each attempt is logged with its method, auth type, duration and outcome.
  // The params are never logged (they hold message text and, on the browser
  // path, the token) — only their names, at trace.
  //
  // Browser auth retries here, per `retry.ts`: a 429 for any method, a 5xx or
  // network error for reads only. Each attempt takes its own limiter slot and
  // the wait happens between them, outside `run()`, so a call sitting out a
  // `Retry-After` does not stall every other call behind it. The standard path
  // is left to `@slack/web-api`, which retries by itself.
  //
  // An authentication failure (`auth-errors.ts`) is rethrown as a
  // `SlackAuthError`. It is not a transport error, so it is never retried.
  async request(method: string, params: Record<string, any> = {}): Promise<any> {
    if (this.config.auth_type === 'standard') {
      return this.rateLimiter.run(() => this.attempt(method, params, 1));
    }

    const state: RetryState = { attempt: 1, waitedMs: 0, refreshed: false };
    while (true) {
      try {
        return await this.rateLimiter.run(() => this.attempt(method, params, state.attempt));
      } catch (error: unknown) {
        await this.recoverFromFailure(method, error, state);
      }
    }
  }

  // Decides what follows a failed browser attempt: returns to try again, or
  // rethrows the error. A non-transport error is rethrown untouched. A refused
  // session is renewed once; otherwise `decideRetry` picks the backoff, which
  // is logged and slept out here, between limiter slots.
  private async recoverFromFailure(method: string, error: unknown, state: RetryState): Promise<void> {
    if (!(error instanceof SlackTransportError)) throw error;
    if (await this.renewSessionOnce(error, state)) return;

    const decision = decideRetry({
      method,
      status: error.httpStatus,
      networkError: error.networkError,
      retryAfterMs: error.retryAfterMs,
      attempt: state.attempt,
      waitedMs: state.waitedMs,
    }, this.retryOptions);
    if (!decision.retry) throw error;

    logger.info('Slack API {method} retrying in {wait_ms} ms', {
      method,
      auth_type: this.config.auth_type,
      attempt: state.attempt,
      wait_ms: decision.waitMs,
      http_status: error.httpStatus,
    });
    await this.sleep(decision.waitMs);
    state.waitedMs += decision.waitMs;
    state.attempt += 1;
  }

  // Slack refused the session before acting on the call, so repeating it
  // once with fresh credentials cannot apply a write twice. Outside the
  // limiter and the backoff budget, like a retry wait: `attempt` and
  // `waitedMs` are left alone. Returns true when fresh credentials are in
  // place; a refresher that finds none leaves the call to `decideRetry`.
  private async renewSessionOnce(error: SlackTransportError, state: RetryState): Promise<boolean> {
    if (error.sessionRejected && !state.refreshed && this.refreshSession && this.config.auth_type === 'browser') {
      state.refreshed = true;
      const fresh = await this.refreshSession(this.config);
      if (fresh) {
        this.config = fresh;
        return true;
      }
    }
    return false;
  }

  // One attempt of one call, run inside a rate-limiter slot.
  private async attempt(method: string, params: Record<string, any>, attempt: number): Promise<any> {
    const authType = this.config.auth_type;
    const meta: CallMeta = {};
    logger.debug('Slack API {method} started', { method, auth_type: authType, attempt });
    logger.trace('Slack API {method} params', { method, param_names: Object.keys(params) });
    const startedAt = performance.now();

    try {
      const response = authType === 'standard'
        ? await this.standardRequest(method, params)
        : await this.browserRequest(method, params, meta);
      logger.info('Slack API {method} ok in {duration_ms} ms', {
        method,
        auth_type: authType,
        ok: true,
        attempt,
        http_status: meta.httpStatus,
        duration_ms: Math.round(performance.now() - startedAt),
      });
      return response;
    } catch (error: any) {
      const slackError = slackErrorCode(error);
      logger.warn('Slack API {method} failed: {reason}', {
        method,
        auth_type: authType,
        ok: false,
        attempt,
        reason: failureReason(slackError, meta.httpStatus),
        http_status: meta.httpStatus,
        slack_error: slackError,
        error_message: error?.message,
        duration_ms: Math.round(performance.now() - startedAt),
      });
      // Slack refused the credentials: say which profile, what the code means
      // and how to fix it, identically for both transports. The original
      // payload stays on `slackData`, as on every other failure.
      if (isAuthErrorCode(slackError)) {
        throw new SlackAuthError(slackError, authErrorProfile(this.config), error.slackData);
      }
      throw error;
    }
  }

  // Standard token request (using @slack/web-api)
  private async standardRequest(method: string, params: Record<string, any>): Promise<any> {
    if (!this.webClient) {
      throw new Error('WebClient not initialized');
    }

    try {
      const response = await this.webClient.apiCall(method, params);
      return response;
    } catch (error: any) {
      const wrapped = sdkTransportError(error) ?? new Error(`Slack API error: ${error.message}`);
      // @slack/web-api attaches the full Slack response payload to error.data
      // on an ok:false result. Preserve it so callers can inspect structured
      // fields (e.g. conversations.leave's `not_in_channel`) that are not part
      // of the error message string.
      if (error && typeof error === 'object' && 'data' in error) {
        (wrapped as any).slackData = (error as any).data;
      }
      throw wrapped;
    }
  }

  // Browser token request (custom implementation)
  private async browserRequest(
    method: string,
    params: Record<string, any>,
    meta: CallMeta = {},
  ): Promise<any> {
    if (this.config.auth_type !== 'browser') {
      throw new Error('Invalid auth type');
    }

    const url = `${this.browserOrigin}/api/${method}`;

    const baseHeaders: Record<string, string> = {
      'Cookie': buildBrowserCookieHeader(this.config),
      'Origin': 'https://app.slack.com',
      'User-Agent': browserUserAgent(this.config),
    };

    // A Blob param (e.g. emoji.add's image) means a multipart upload; see
    // buildBrowserBody(). Either way the call stays inside request() ->
    // attempt(), so it keeps its rate-limiter slot, retry policy and
    // auth-error mapping.
    const { body, contentType } = buildBrowserBody(params, this.config.xoxc_token);
    const headers = contentType ? { ...baseHeaders, 'Content-Type': contentType } : baseHeaders;

    let response: Response;
    try {
      response = await fetch(url, { method: 'POST', headers, body, redirect: 'manual' });
    } catch (error: any) {
      // No response at all: the request may or may not have reached Slack.
      throw new SlackTransportError(`Slack API error: ${error?.message}`, undefined, undefined, true);
    }
    meta.httpStatus = response.status;

    if (!response.ok) {
      throw await transportErrorFor(response);
    }

    return parseBrowserResponse(response);
  }

  // Test authentication
  async testAuth(): Promise<SlackAuthTestResponse> {
    return this.request('auth.test', {});
  }

  // List conversations
  async listConversations(options: {
    types?: string;
    limit?: number;
    exclude_archived?: boolean;
    cursor?: string;
  } = {}): Promise<any> {
    return this.request('conversations.list', options);
  }

  // Get conversation history
  async getConversationHistory(channel: string, options: {
    cursor?: string;
    latest?: string;
    oldest?: string;
    inclusive?: boolean;
    limit?: number;
  } = {}): Promise<any> {
    // Filter out undefined values
    const params: Record<string, any> = { channel };
    if (options.cursor) params.cursor = options.cursor;
    if (options.latest) params.latest = options.latest;
    if (options.oldest) params.oldest = options.oldest;
    if (options.inclusive !== undefined) params.inclusive = options.inclusive;
    if (options.limit) params.limit = options.limit;

    return this.request('conversations.history', params);
  }

  // Get conversation replies (thread)
  async getConversationReplies(channel: string, ts: string, options: {
    cursor?: string;
    latest?: string;
    oldest?: string;
    inclusive?: boolean;
    limit?: number;
  } = {}): Promise<any> {
    const params: Record<string, any> = { channel, ts };
    if (options.cursor) params.cursor = options.cursor;
    if (options.latest) params.latest = options.latest;
    if (options.oldest) params.oldest = options.oldest;
    if (options.inclusive !== undefined) params.inclusive = options.inclusive;
    if (options.limit) params.limit = options.limit;

    return this.request('conversations.replies', params);
  }

  // Post message
  async postMessage(channel: string, text: string, options: {
    thread_ts?: string;
    blocks?: Array<Record<string, unknown>>;
    // Also post a thread reply to the channel ("Also send to #channel").
    reply_broadcast?: boolean;
    unfurl_links?: boolean;
    unfurl_media?: boolean;
  } = {}): Promise<any> {
    const params: Record<string, any> = { channel, text };
    if (options.thread_ts) params.thread_ts = options.thread_ts;
    if (options.blocks) params.blocks = options.blocks;
    if (options.reply_broadcast) params.reply_broadcast = true;
    // Send these only when set: a truthiness guard would drop an explicit false.
    if (options.unfurl_links !== undefined) params.unfurl_links = options.unfurl_links;
    if (options.unfurl_media !== undefined) params.unfurl_media = options.unfurl_media;

    return this.request('chat.postMessage', params);
  }

  // Resolve the shareable link for a message. Callers treat this as optional
  // metadata: it is a second API call after a message is already delivered, so
  // a failure here must never turn a successful send into a failed one.
  async getPermalink(channel: string, messageTs: string): Promise<any> {
    return this.request('chat.getPermalink', { channel, message_ts: messageTs });
  }

  async updateMessage(
    channel: string,
    ts: string,
    text: string,
    blocks?: Array<Record<string, unknown>>,
  ): Promise<any> {
    // `parse` must be explicit: chat.update defaults it to `client` (unlike
    // chat.postMessage, which defaults to `none`), and that escapes the
    // `<url|label>` markup in the text, so editing a message kills its links.
    const params: Record<string, any> = { channel, ts, text, parse: 'none' };
    // With blocks, the text is the notification fallback (as in postMessage).
    if (blocks) params.blocks = blocks;
    return this.request('chat.update', params);
  }

  async deleteMessage(channel: string, ts: string): Promise<any> {
    return this.request('chat.delete', { channel, ts });
  }

  async uploadFileExternal(channel: string, filePath: string, options: {
    initial_comment?: string;
    thread_ts?: string;
  } = {}): Promise<ExternalUploadCompleteResponse> {
    return this.uploadFilesExternal(channel, [filePath], options);
  }

  // Upload one or more local files and share them in a SINGLE message, the way
  // the Slack UI attaches several files to one post. files.completeUploadExternal
  // takes a `files` array and a single `initial_comment`, so each path gets its
  // own getUploadURLExternal + PUT, then one completeUploadExternal call lists
  // every uploaded file id against the one comment/thread. Without a channel,
  // completion leaves the files unshared for use in image blocks.
  //
  // All-or-nothing: every path is validated up front, and any failure (a bad
  // path, an upload-URL error, a thrown or non-2xx PUT) throws before
  // completeUpload is called, naming the file and the step while keeping the
  // error's type and slackData intact. Slack never shares an upload ticket that
  // completeUpload did not reference, so a mid-way failure leaves no partial
  // message posted.
  async uploadFilesExternal(channel: string | undefined, filePaths: string[], options: {
    initial_comment?: string;
    thread_ts?: string;
  } = {}): Promise<ExternalUploadCompleteResponse> {
    if (filePaths.length === 0) {
      throw new InvalidInputError('No files to upload');
    }

    // Validate every file before any Slack call, so a bad path aborts the whole
    // upload before a single byte is sent.
    const files = await Promise.all(
      filePaths.map(async (filePath) => ({ filePath, ...(await checkUploadFile(filePath)) })),
    );

    const uploaded: Array<{ id: string; title: string }> = [];
    for (const { filePath, filename, size } of files) {
      let uploadUrlResponse: ExternalUploadUrlResponse;
      try {
        uploadUrlResponse = await this.request('files.getUploadURLExternal', {
          filename,
          length: size,
        }) as ExternalUploadUrlResponse;
      } catch (error) {
        // e.g. file_upload_size_restricted — name the file while keeping the
        // error's type and slackData so --json still reports the same code.
        throwNamingFile(error, filename, 'Upload URL request failed');
      }

      if (!uploadUrlResponse.upload_url || !uploadUrlResponse.file_id) {
        throw new Error(`Slack API error: missing upload URL or file ID for ${filename}`);
      }

      const fileBytes = await readFile(filePath);
      const uploadStartedAt = performance.now();
      let uploadResponse: Response;
      try {
        uploadResponse = await fetch(uploadUrlResponse.upload_url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
          },
          body: fileBytes,
        });
      } catch (error) {
        // A thrown fetch (network error) names the file too, not just a non-2xx.
        throwNamingFile(error, filename, 'File upload failed');
      }
      logger.info('File upload returned HTTP {http_status}', {
        http_status: uploadResponse.status,
        bytes: size,
        duration_ms: Math.round(performance.now() - uploadStartedAt),
      });

      if (!uploadResponse.ok) {
        throw new Error(`File upload failed for ${filename}: HTTP ${uploadResponse.status}`);
      }

      uploaded.push({ id: uploadUrlResponse.file_id, title: filename });
    }

    const params: Record<string, string> = { files: JSON.stringify(uploaded) };
    if (channel !== undefined) params.channel_id = channel;
    if (options.initial_comment) params.initial_comment = options.initial_comment;
    if (options.thread_ts) params.thread_ts = options.thread_ts;

    return this.request('files.completeUploadExternal', params);
  }

  // Create draft message
  async createDraft(channelId: string, text: string, options: {
    thread_ts?: string;
  } = {}): Promise<any> {
    this.requireBrowserAuth(DRAFT_CREATE_AUTH_MESSAGE);

    const destinations: any = [{ channel_id: channelId }];
    if (options.thread_ts) {
      destinations[0].thread_ts = options.thread_ts;
      destinations[0].broadcast = false;
    }

    const params: Record<string, any> = {
      client_msg_id: crypto.randomUUID(),
      blocks: JSON.stringify(parseMrkdwn(text)),
      destinations: JSON.stringify(destinations),
      file_ids: '[]',
      is_from_composer: 'false',
    };

    return this.request('drafts.create', params);
  }

  // List active drafts (browser auth only; Slack has no public API for drafts).
  async listDrafts(options: { limit?: number } = {}): Promise<SlackDraftListResponse> {
    this.requireBrowserAuth(DRAFT_LIST_AUTH_MESSAGE);

    const params: Record<string, any> = { is_active: true };
    if (options.limit !== undefined) params.limit = options.limit;
    return this.request('drafts.list', params);
  }

  // Slack's internal delete endpoint compares this timestamp to the server's
  // current time. Reusing the draft's last_updated_ts causes draft_has_conflict.
  async deleteDraft(draftId: string): Promise<void> {
    this.requireBrowserAuth(DRAFT_DELETE_AUTH_MESSAGE);
    await this.request('drafts.delete', {
      draft_id: draftId,
      client_last_updated_ts: (Date.now() / 1000).toFixed(7),
    });
  }

  // Schedule a message for later (standard auth only). Like chat.postMessage,
  // this is a write: `retry.ts` never repeats it after an ambiguous failure,
  // and on this path the only retries are the ones `@slack/web-api` makes by
  // itself for every call, exactly as for a post.
  async scheduleMessage(channel: string, text: string, postAt: number, options: {
    thread_ts?: string;
    blocks?: Array<Record<string, unknown>>;
  } = {}): Promise<any> {
    this.requireStandardAuth(SCHEDULED_MESSAGES_AUTH_MESSAGE);

    const params: Record<string, any> = { channel, text, post_at: postAt };
    if (options.thread_ts) params.thread_ts = options.thread_ts;
    if (options.blocks) params.blocks = options.blocks;

    return this.request('chat.scheduleMessage', params);
  }

  // The pending scheduled messages (standard auth only), soonest first. Slack
  // returns only the ones scheduled with the calling token. Every page is read
  // before `limit` is applied: Slack documents no order for this list, so the
  // soonest `limit` messages can only be picked from all of them.
  async listScheduledMessages(options: { channel?: string; limit?: number } = {}): Promise<ScheduledMessageSummary[]> {
    this.requireStandardAuth(SCHEDULED_MESSAGES_AUTH_MESSAGE);

    const found: ScheduledMessageSummary[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < SCHEDULED_MAX_PAGES; page++) {
      const params = scheduledPageParams(options.channel, cursor);
      const response: SlackScheduledMessageListResponse = await this.request('chat.scheduledMessages.list', params);

      const { summaries, skipped } = summarizeScheduledPage(response.scheduled_messages);
      found.push(...summaries);
      if (skipped > 0) {
        logger.warn('chat.scheduledMessages.list returned {skipped} unusable entries', { skipped });
      }

      const next = response.response_metadata?.next_cursor;
      if (!next || next === cursor) break;
      cursor = next;
    }

    found.sort((a, b) => a.post_at - b.post_at || a.scheduled_message_id.localeCompare(b.scheduled_message_id));
    return options.limit === undefined ? found : found.slice(0, options.limit);
  }

  // Cancel a pending scheduled message (standard auth only).
  async deleteScheduledMessage(channel: string, scheduledMessageId: string): Promise<void> {
    this.requireStandardAuth(SCHEDULED_MESSAGES_AUTH_MESSAGE);
    await this.request('chat.deleteScheduledMessage', { channel, scheduled_message_id: scheduledMessageId });
  }

  // Get user info
  async getUserInfo(userId: string): Promise<any> {
    return this.request('users.info', { user: userId });
  }

  // Throw what users.profile.set throws for a bot token, without calling Slack.
  // Dry runs use it so they fail the way the real write would.
  requireOwnProfileWrite(): void {
    if (this.isBotToken) {
      throw new UnsupportedAuthTypeError(PROFILE_STATUS_AUTH_MESSAGE, PROFILE_STATUS_AUTH_HINT);
    }
  }

  // Set the signed-in user's own profile status. Never sends a user id, so an
  // admin token cannot retarget someone else.
  async setOwnStatus(status: ProfileStatus): Promise<ProfileStatusFields> {
    this.requireOwnProfileWrite();
    const fields = profileStatusFields(status);
    await this.request('users.profile.set', { profile: JSON.stringify(fields) });
    return fields;
  }

  // Get multiple users info
  // Lookups are issued together; the rate limiter still paces them.
  async getUsersInfo(userIds: string[]): Promise<any> {
    const responses = await Promise.all(
      userIds.map(async (userId) => {
        try {
          return await this.getUserInfo(userId);
        } catch {
          // Skip users we can't fetch
          console.error(`Failed to fetch user ${userId}`);
          return undefined;
        }
      })
    );
    // Promise.all keeps input order, so users come back in the order asked.
    const users = responses.filter((response) => response?.ok && response.user).map((response) => response.user);
    return { ok: true, users };
  }

  // Look a user up by email address (standard tokens need users:read.email)
  async lookupUserByEmail(email: string): Promise<any> {
    return this.request('users.lookupByEmail', { email });
  }

  // Open a conversation (DM)
  async openConversation(users: string): Promise<any> {
    return this.request('conversations.open', { users });
  }

  // Add reaction to message
  async addReaction(channel: string, timestamp: string, name: string): Promise<any> {
    return this.request('reactions.add', {
      channel,
      timestamp,
      name
    });
  }

  // Remove reaction from message
  async removeReaction(channel: string, timestamp: string, name: string): Promise<any> {
    return this.request('reactions.remove', {
      channel,
      timestamp,
      name
    });
  }

  // List saved items (browser: saved.list, standard: stars.list). saved.list
  // takes its page size as `limit` (at most 50) and ignores `count`; without a
  // `filter` it returns only uncompleted items (#438). stars.list has no filter.
  async listSavedItems(options: {
    count?: number;
    cursor?: string;
    filter?: SavedListFilter;
  } = {}): Promise<any> {
    const params: Record<string, any> = {};
    if (options.cursor) params.cursor = options.cursor;

    if (this.config.auth_type === 'browser') {
      if (options.count) params.limit = Math.min(options.count, SAVED_LIST_MAX_LIMIT);
      if (options.filter) params.filter = options.filter;
      return this.request('saved.list', params);
    }
    if (options.count) params.count = options.count;
    return this.request('stars.list', params);
  }

  // Add a message to the Later list as a to-do, due at `dateDue` (Unix
  // seconds). Browser auth only — see SAVED_WRITE_AUTH_MESSAGE.
  async addSavedItem(channel: string, ts: string, dateDue: number): Promise<any> {
    this.requireBrowserAuth(SAVED_WRITE_AUTH_MESSAGE);
    return this.request('saved.add', {
      ...savedItemParams(channel, ts),
      date_due: dateDue,
      todo_state: 'to_do',
    });
  }

  // Change one Later-list item. Browser auth only.
  async updateSavedItem(channel: string, ts: string, update: SavedItemUpdate): Promise<any> {
    this.requireBrowserAuth(SAVED_WRITE_AUTH_MESSAGE);
    return this.request('saved.update', { ...savedItemParams(channel, ts), ...update });
  }

  // Remove one item from the Later list. Browser auth only.
  async deleteSavedItem(channel: string, ts: string): Promise<any> {
    this.requireBrowserAuth(SAVED_WRITE_AUTH_MESSAGE);
    return this.request('saved.delete', savedItemParams(channel, ts));
  }

  // Batch-fetch messages by channel + timestamp (browser auth only).
  // Groups are {channel, timestamps[]} — Slack returns full message objects
  // regardless of whether they're top-level or thread replies.
  async listMessages(messageIds: Array<{ channel: string; timestamps: string[] }>): Promise<any> {
    return this.request('messages.list', {
      message_ids: JSON.stringify(messageIds),
    });
  }

  // Search messages
  async searchMessages(query: string, options: {
    count?: number;
    page?: number;
    sort?: string;
    sort_dir?: string;
  } = {}): Promise<any> {
    const params: Record<string, any> = { query };
    if (options.count) params.count = options.count;
    if (options.page) params.page = options.page;
    if (options.sort) params.sort = options.sort;
    if (options.sort_dir) params.sort_dir = options.sort_dir;
    return this.request('search.messages', params);
  }

  // Search by module (browser: search.modules, standard: falls back to search.all)
  async searchModules(query: string, module: 'channels' | 'people', options: {
    count?: number;
    cursor?: string;
  } = {}): Promise<any> {
    if (this.config.auth_type === 'browser') {
      const params: Record<string, any> = {
        query,
        module,
        count: options.count || 20,
      };
      if (options.cursor) params.cursor = options.cursor;
      return this.request('search.modules', params);
    }

    // Standard auth: no search.modules available — fall back to
    // listing + client-side filtering (may be slow on large workspaces)
    if (module === 'channels') {
      return this.listConversations({
        types: 'public_channel,private_channel',
        limit: 1000,
        exclude_archived: true,
      });
    } else {
      return this.listUsers({ limit: 1000 });
    }
  }

  // List users
  async listUsers(options: {
    cursor?: string;
    limit?: number;
  } = {}): Promise<any> {
    const params: Record<string, any> = {};
    if (options.cursor) params.cursor = options.cursor;
    if (options.limit) params.limit = options.limit;
    return this.request('users.list', params);
  }

  // Get team custom-profile field definitions (ID -> label/type map)
  async getTeamProfile(): Promise<any> {
    return this.request('team.profile.get', {});
  }

  // Get conversation info
  async getConversationInfo(channel: string): Promise<any> {
    return this.request('conversations.info', { channel });
  }

  // List the member IDs of a conversation (read-only, cursor-paginated).
  // On an enterprise grid Slack answers conversations.members with
  // enterprise_is_restricted regardless of team scoping; that surfaces as a
  // "Slack API error: enterprise_is_restricted" here for the caller to degrade on.
  async getConversationMembers(channel: string, options: {
    cursor?: string;
    limit?: number;
  } = {}): Promise<any> {
    const params: Record<string, any> = { channel };
    if (options.cursor) params.cursor = options.cursor;
    if (options.limit) params.limit = options.limit;
    return this.request('conversations.members', params);
  }

  // Invite one or more users to a conversation. conversations.invite takes a
  // comma-separated `users` list and adds them all in one call; Slack returns
  // the updated channel object. On an enterprise org the optional team (T-id)
  // scopes the write to one workspace.
  async inviteToConversation(channel: string, users: string, options: { team?: string } = {}): Promise<any> {
    const params: Record<string, any> = { channel, users };
    if (options.team) params.team_id = options.team;
    return this.request('conversations.invite', params);
  }

  // Remove a single user from a conversation. conversations.kick takes exactly
  // one `user` (unlike invite's list), so the command loops per id.
  async kickFromConversation(channel: string, user: string, options: { team?: string } = {}): Promise<any> {
    const params: Record<string, any> = { channel, user };
    if (options.team) params.team_id = options.team;
    return this.request('conversations.kick', params);
  }

  // Join a public channel as the authenticated user. conversations.join is a
  // self-op (no target user) and returns the joined channel object.
  async joinConversation(channel: string): Promise<any> {
    return this.request('conversations.join', { channel });
  }

  // Leave a conversation as the authenticated user. conversations.leave is a
  // self-op. On success Slack returns { ok: true }; when you were already out
  // it responds with { ok: false, not_in_channel: true } and NO `error` field,
  // which request() throws on. We catch that specific case and return the
  // payload so callers can treat it as the no-op success Slack intends,
  // re-throwing any genuine error.
  async leaveConversation(channel: string): Promise<any> {
    try {
      return await this.request('conversations.leave', { channel });
    } catch (err: any) {
      const data = err?.slackData;
      if (data?.not_in_channel === true) {
        return data;
      }
      throw err;
    }
  }

  // Move the read cursor of a conversation to `ts` (conversations.mark). A
  // write: it changes what the authenticated user sees as unread.
  async markConversation(channel: string, ts: string): Promise<any> {
    return this.request('conversations.mark', { channel, ts });
  }

  // Get team (workspace) info. team.info works for both auth types. On an
  // enterprise org, an optional team (T-id) scopes the lookup to one workspace;
  // omitted, Slack returns the token's own workspace.
  async getTeamInfo(options: { team?: string } = {}): Promise<any> {
    const params: Record<string, any> = {};
    if (options.team) params.team = options.team;
    return this.request('team.info', params);
  }

  // List user groups ("subteams"). include_count returns user_count;
  // include_disabled returns groups whose date_delete is non-zero. On an
  // enterprise org, team_id scopes the listing to one workspace.
  async listUsergroups(options: {
    include_disabled?: boolean;
    team_id?: string;
  } = {}): Promise<any> {
    const params: Record<string, any> = { include_count: true };
    if (options.include_disabled) params.include_disabled = true;
    if (options.team_id) params.team_id = options.team_id;
    return this.request('usergroups.list', params);
  }

  // List the member user IDs of a user group.
  async listUsergroupUsers(usergroup: string, options: {
    include_disabled?: boolean;
    team_id?: string;
  } = {}): Promise<any> {
    const params: Record<string, any> = { usergroup };
    if (options.include_disabled) params.include_disabled = true;
    if (options.team_id) params.team_id = options.team_id;
    return this.request('usergroups.users.list', params);
  }

  // Create a user group. On an enterprise org, team_id (a workspace T-id) is
  // REQUIRED — Slack rejects org-context creates without it.
  async createUsergroup(name: string, options: {
    handle?: string;
    description?: string;
    channels?: string;
    team_id?: string;
  } = {}): Promise<any> {
    const params: Record<string, any> = { name, include_count: true };
    if (options.handle) params.handle = options.handle;
    if (options.description) params.description = options.description;
    if (options.channels) params.channels = options.channels;
    if (options.team_id) params.team_id = options.team_id;
    return this.request('usergroups.create', params);
  }

  // Update a user group's name, handle, and/or description.
  async updateUsergroup(usergroup: string, options: {
    name?: string;
    handle?: string;
    description?: string;
    team_id?: string;
  } = {}): Promise<any> {
    const params: Record<string, any> = { usergroup, include_count: true };
    if (options.name !== undefined) params.name = options.name;
    if (options.handle !== undefined) params.handle = options.handle;
    if (options.description !== undefined) params.description = options.description;
    if (options.team_id) params.team_id = options.team_id;
    return this.request('usergroups.update', params);
  }

  // Replace a user group's full member list. Slack's usergroups.users.update
  // is a WHOLE-LIST set operation, not an incremental add/remove — callers that
  // want add/remove semantics must read the current list, modify it, and pass
  // the result here. `users` is a comma-separated list of user IDs.
  async setUsergroupUsers(usergroup: string, users: string, options: {
    team_id?: string;
  } = {}): Promise<any> {
    const params: Record<string, any> = { usergroup, users, include_count: true };
    if (options.team_id) params.team_id = options.team_id;
    return this.request('usergroups.users.update', params);
  }

  // Enable (restore) a disabled user group.
  async enableUsergroup(usergroup: string, options: { team_id?: string } = {}): Promise<any> {
    const params: Record<string, any> = { usergroup, include_count: true };
    if (options.team_id) params.team_id = options.team_id;
    return this.request('usergroups.enable', params);
  }

  // Disable (archive) a user group.
  async disableUsergroup(usergroup: string, options: { team_id?: string } = {}): Promise<any> {
    const params: Record<string, any> = { usergroup, include_count: true };
    if (options.team_id) params.team_id = options.team_id;
    return this.request('usergroups.disable', params);
  }

  // List the workspace's custom emoji (emoji.list works for both auth types).
  // Returns { ok, emoji: { <name>: <image-url|"alias:<other>"> } }.
  async listEmoji(): Promise<any> {
    return this.request('emoji.list', {});
  }

  // Add a custom emoji from a local image via the web-client emoji.add endpoint
  // (mode=data). Browser auth only — see EMOJI_WRITE_AUTH_MESSAGE. The endpoint
  // needs multipart/form-data, so the image goes in as a Blob param, which
  // browserRequest() sends as a multipart body inside request().
  async addEmoji(name: string, filePath: string): Promise<any> {
    this.requireBrowserAuth(EMOJI_WRITE_AUTH_MESSAGE);
    const fileBytes = await readFile(filePath);
    const image = new Blob([fileBytes]);
    // Named so browserRequest's multipart branch sets the form field's filename.
    (image as any).name = basename(filePath);
    return this.request('emoji.add', { mode: 'data', name, image });
  }

  // Create an alias of an existing emoji via emoji.add (mode=alias). No file, so
  // this rides the standard urlencoded request() path. Browser auth only.
  async addEmojiAlias(name: string, aliasFor: string): Promise<any> {
    this.requireBrowserAuth(EMOJI_WRITE_AUTH_MESSAGE);
    return this.request('emoji.add', { mode: 'alias', name, alias_for: aliasFor });
  }

  // Remove a custom emoji via emoji.remove. Browser auth only. The caller treats
  // the no-such-emoji error as an idempotent no-op (mirrors messages unreact); a
  // policy denial (e.g. enterprise_is_restricted) is a real permission error.
  async removeEmoji(name: string): Promise<any> {
    this.requireBrowserAuth(EMOJI_WRITE_AUTH_MESSAGE);
    return this.request('emoji.remove', { name });
  }

  // Get unread counts (browser: client.counts, standard: conversations.list with unread data)
  async getUnreadCounts(): Promise<any> {
    if (this.config.auth_type === 'browser') {
      return this.request('client.counts', {});
    }
    return this.listConversations({
      types: 'public_channel,private_channel,mpim,im',
      limit: 1000,
    });
  }

  // One page of the Threads view: followed threads, the ones with unread
  // replies first, newest activity first (browser auth only; undocumented).
  // `current_ts` is an exclusive upper bound on a thread's latest reply; the
  // caller pages by passing the last thread's `latest_reply`. The response's
  // `max_ts` does not page (see normalizeThreadView in unread-messages.ts).
  async getUnreadThreadView(options: { current_ts?: string } = {}): Promise<any> {
    this.requireBrowserAuth(UNREAD_MESSAGES_AUTH_MESSAGE);

    const params: Record<string, any> = {};
    if (options.current_ts) params.current_ts = options.current_ts;
    return this.request('subscriptions.thread.getView', params);
  }

  // List canvas files
  async listCanvases(options: {
    limit?: number;
    channel?: string;
  } = {}): Promise<any> {
    const params: Record<string, any> = { types: 'canvas' };
    if (options.limit) params.count = options.limit;
    if (options.channel) params.channel = options.channel;
    return this.request('files.list', params);
  }

  // The IDs of a canvas's sections that match the criteria (standard auth
  // only). Slack needs at least one criterion; buildSectionCriteria() in
  // canvas-sections.ts guarantees it.
  async lookupCanvasSections(canvasId: string, criteria: CanvasSectionCriteria): Promise<any> {
    this.requireStandardAuth(CANVAS_AUTH_MESSAGE);
    return this.request('canvases.sections.lookup', {
      canvas_id: canvasId,
      criteria: JSON.stringify(criteria),
    });
  }

  // Create a canvas (standard auth only), optionally tabbed in a channel.
  // Returns the new canvas's ID. A write: never repeated after an ambiguous
  // failure, so a retry cannot create a second canvas.
  async createCanvas(options: { title?: string; markdown?: string; channelId?: string } = {}): Promise<string> {
    this.requireStandardAuth(CANVAS_AUTH_MESSAGE);

    const params: Record<string, any> = {};
    if (options.title !== undefined) params.title = options.title;
    if (options.markdown !== undefined) {
      params.document_content = JSON.stringify({ type: 'markdown', markdown: options.markdown });
    }
    if (options.channelId) params.channel_id = options.channelId;

    const response = await this.request('canvases.create', params);
    if (typeof response?.canvas_id !== 'string' || response.canvas_id === '') {
      throw new Error('Slack created the canvas but returned no canvas ID');
    }
    return response.canvas_id;
  }

  // Apply one change to a canvas (standard auth only); Slack takes exactly
  // one per call. buildCanvasChange() in canvas-write.ts validates it.
  async editCanvas(canvasId: string, change: CanvasChange): Promise<void> {
    this.requireStandardAuth(CANVAS_AUTH_MESSAGE);
    await this.request('canvases.edit', { canvas_id: canvasId, changes: JSON.stringify([change]) });
  }

  // Get file info (used to get canvas download URL)
  async getFileInfo(fileId: string): Promise<any> {
    return this.request('files.info', { file: fileId });
  }

  // Fetch a Slack-hosted file with the configured authentication. Returning the
  // response lets callers either buffer textual content or stream binary bytes.
  async fetchFile(url: string): Promise<Response> {
    let currentUrl = assertSlackFileUrl(url);
    for (let redirects = 0; redirects <= MAX_FILE_REDIRECTS; redirects += 1) {
      // Decided per hop: credentials go only to Slack hosts, never to a
      // redirected download host, and come back if a later hop returns to Slack.
      const response = await fetch(currentUrl, {
        headers: isSlackHost(currentUrl) ? buildFileAuthHeaders(this.config, currentUrl) : {},
        redirect: 'manual',
      });
      // Host only: file paths can carry file names.
      logger.debug('File download from {host} returned HTTP {http_status}', {
        host: currentUrl.hostname,
        http_status: response.status,
        redirects,
      });

      const nextUrl = await resolveRedirect(response, currentUrl);
      if (nextUrl) {
        currentUrl = nextUrl;
        continue;
      }

      if (!response.ok) {
        throw new Error(`Download failed: HTTP ${response.status}`);
      }

      return response;
    }

    throw new Error('Download failed: too many redirects');
  }

  // Download file content with auth and a size guard.
  async downloadFile(url: string, maxBytes: number = 10 * 1024 * 1024): Promise<string> {
    const response = await this.fetchFile(url);

    // Early exit when Content-Length is known and exceeds limit
    const contentLength = response.headers.get('content-length');
    if (contentLength && Number.parseInt(contentLength, 10) > maxBytes) {
      await response.body?.cancel();
      throw new Error(`File too large: ${contentLength} bytes (max ${maxBytes})`);
    }

    // Stream-based size guard (handles chunked transfer / missing Content-Length)
    const reader = response.body?.getReader();
    if (!reader) {
      return '';
    }

    const chunks: Uint8Array[] = [];
    let bytesRead = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        await reader.cancel();
        throw new Error(`File too large: exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }

    const merged = new Uint8Array(bytesRead);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return new TextDecoder().decode(merged);
  }

  // Get canvas file ID associated with a channel or DM
  async getChannelCanvasId(channelId: string): Promise<string | null> {
    const response = await this.getConversationInfo(channelId);
    const props = response?.channel?.properties;
    if (!props) return null;

    // Standard channel canvas
    if (props.canvas?.file_id) return props.canvas.file_id;

    // DM / private conversation (stored as meeting_notes)
    if (props.meeting_notes?.file_id) return props.meeting_notes.file_id;

    // Fallback: check tabs for a canvas entry
    const canvasTab = props.tabs?.find((t: any) => t.type === 'canvas');
    if (canvasTab?.data?.file_id) return canvasTab.data.file_id;

    return null;
  }

  // Check auth type
  get authType(): string {
    return this.config.auth_type;
  }

  // Authenticated user/bot id saved at login; absent on legacy records.
  get storedUserId(): string | undefined {
    return this.config.user_id;
  }

  // True for a standard-auth bot token (xoxb), whose bot_id is not stored.
  get isBotToken(): boolean {
    return this.config.auth_type === 'standard' && this.config.token_type === 'bot';
  }

  // Workspace subdomain, used to spot links pasted from a different workspace.
  // Only browser auth stores a workspace URL; standard auth has no reliable
  // subdomain (its workspace_name is chosen by the user at login).
  get workspaceHost(): string | undefined {
    if (this.config.auth_type !== 'browser') return undefined;
    return extractSlackWorkspaceName(this.config.workspace_url);
  }

  // Which workspace and profile this client acts on, for a dry-run preview.
  // The profile key follows the stored-record rule: its profile name, else its
  // workspace ID. No credential is included.
  get workspaceIdentity(): DryRunWorkspace {
    return {
      name: this.config.workspace_name,
      id: this.config.workspace_id,
      profile: this.config.profile ?? this.config.workspace_id,
    };
  }

  // Throw what a browser-only call throws on an app token, without making the
  // call. Dry runs of the draft commands use it to fail the way the real write
  // would.
  requireBrowserAuth(message: string): void {
    if (this.config.auth_type === 'standard') {
      throw new UnsupportedAuthTypeError(message);
    }
  }

  // The mirror image: throw what a standard-only call throws on browser
  // session tokens, without making the call.
  requireStandardAuth(message: string): void {
    if (this.config.auth_type !== 'standard') {
      throw new UnsupportedAuthTypeError(message);
    }
  }
}
