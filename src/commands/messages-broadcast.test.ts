// `messages send --broadcast` (#512): a thread reply that Slack also shows in
// the channel, through chat.postMessage's reply_broadcast. Pins the request it
// sends on both auth types, the dry-run payload, and every refusal: no thread,
// a channel link, a --users send without --thread-ts, and non-image files.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as authLib from '../lib/auth.ts';
import { RateLimiter } from '../lib/rate-limiter.ts';
import { READ_METHODS } from '../lib/retry.ts';
import { SlackClient } from '../lib/slack-client.ts';
import type { WorkspaceConfig } from '../types/index.ts';
import { createMessagesCommand } from './messages.ts';

const STANDARD: WorkspaceConfig = {
  workspace_id: 'T0123456789',
  workspace_name: 'Acme Corp',
  auth_type: 'standard',
  token: 'xoxb-fake',
  token_type: 'bot',
};

const BROWSER: WorkspaceConfig = {
  workspace_id: 'T0123456789',
  workspace_name: 'Acme Corp',
  workspace_url: 'https://acme.slack.com',
  auth_type: 'browser',
  xoxd_token: 'xoxd-fake',
  xoxc_token: 'xoxc-fake',
};

const THREAD_LINK = 'https://acme.slack.com/archives/C0123456789/p1712345678000100';
const CHANNEL_LINK = 'https://acme.slack.com/archives/C0123456789';
const IMAGE_BROADCAST = ['--recipient-id', 'C0123456789', '--thread-ts', '1712345678.000100',
  '--message', 'Chart', '--file', 'chart.png', '--broadcast'];

interface Call {
  method: string;
  params: Record<string, unknown>;
}

let calls: Call[];
let stdout: string;
let stderr: string;

// A real SlackClient whose transport records each call and answers like Slack.
function recordingClient(config: WorkspaceConfig = STANDARD): SlackClient {
  const client = new SlackClient(config);
  let uploadCount = 0;
  spyOn(client, 'request').mockImplementation(async (method, params = {}) => {
    calls.push({ method, params });
    switch (method) {
      case 'chat.postMessage':
        return { ok: true, ts: '1712345678.000200' };
      case 'chat.getPermalink':
        return { ok: true, permalink: `${THREAD_LINK}?thread_ts=1712345678.000100` };
      case 'files.getUploadURLExternal':
        uploadCount++;
        return { ok: true, file_id: `F${uploadCount}`, upload_url: `https://uploads.slack.test/${uploadCount}` };
      case 'files.completeUploadExternal':
        return { ok: true, files: JSON.parse(params.files) };
      case 'files.info':
        return { ok: true, file: { id: params.file, mimetype: 'image/png', original_w: 4, original_h: 4 } };
      case 'conversations.info':
        return { ok: true, channel: { id: params.channel, name: 'deploys' } };
      case 'conversations.open':
        return { ok: true, channel: { id: 'G0123456789' } };
      default:
        throw new Error(`unexpected request ${method}`);
    }
  });
  return client;
}

async function send(argv: string[], client: SlackClient = recordingClient()) {
  const auth = spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(client);
  await createMessagesCommand().parseAsync(['send', ...argv], { from: 'user' });
  return auth;
}

function posts(): Array<Record<string, unknown>> {
  return calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.params);
}

// The --json failure: the last stderr line.
function jsonError() {
  const lines = stderr.trimEnd().split('\n');
  return JSON.parse(lines[lines.length - 1]).error;
}

function imageBroadcastClient() {
  const client = recordingClient();
  spyOn(client, 'uploadFilesExternal').mockResolvedValue({ files: [{ id: 'F1' }] });
  return client;
}

function slackRejection(code: string) {
  return Object.assign(new Error(`Slack API error: ${code}`), { slackData: { error: code } });
}

describe('messages send --broadcast', () => {
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    calls = [];
    stdout = '';
    stderr = '';
    savedExitCode = process.exitCode;
    process.exitCode = 0;
    spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdout += chunk.toString();
      return true;
    }) as typeof process.stdout.write);
    spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    }) as typeof process.stderr.write);
    spyOn(console, 'log').mockImplementation((...args: unknown[]) => { stdout += `${args.join(' ')}\n`; });
    spyOn(console, 'error').mockImplementation((...args: unknown[]) => { stderr += `${args.join(' ')}\n`; });
  });

  afterEach(() => {
    mock.restore();
    process.exitCode = savedExitCode;
  });

  it('sends reply_broadcast with --thread-ts', async () => {
    await send(['--recipient-id', 'C0123456789', '--thread-ts', '1712345678.000100', '--message', 'Fixed', '--broadcast', '--json']);

    expect(process.exitCode).toBe(0);
    expect(posts()).toStrictEqual([
      { channel: 'C0123456789', text: 'Fixed', thread_ts: '1712345678.000100', reply_broadcast: true },
    ]);
    expect(JSON.parse(stdout).ts).toBe('1712345678.000200');
  });

  it('sends reply_broadcast in the thread a --permalink names', async () => {
    await send(['--permalink', THREAD_LINK, '--message', 'Fixed', '--broadcast']);

    expect(process.exitCode).toBe(0);
    expect(posts()).toStrictEqual([
      { channel: 'C0123456789', text: 'Fixed', thread_ts: '1712345678.000100', reply_broadcast: true },
    ]);
  });

  it('broadcasts a --users thread reply in the group DM', async () => {
    await send(['--users', 'U1111111111,U2222222222', '--thread-ts', '1712345678.000100', '--message', 'Fixed', '--broadcast']);

    expect(process.exitCode).toBe(0);
    expect(posts()).toStrictEqual([
      { channel: 'G0123456789', text: 'Fixed', thread_ts: '1712345678.000100', reply_broadcast: true },
    ]);
  });

  it('sends no reply_broadcast without --broadcast', async () => {
    await send(['--recipient-id', 'C0123456789', '--thread-ts', '1712345678.000100', '--message', 'Fixed']);

    expect(posts()).toStrictEqual([{ channel: 'C0123456789', text: 'Fixed', thread_ts: '1712345678.000100' }]);
  });

  it('sends reply_broadcast=true in the browser-auth form body', async () => {
    const bodies: URLSearchParams[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(init!.body as URLSearchParams);
      return Response.json({ ok: true, ts: '1712345678.000200' });
    }) as unknown as typeof fetch;
    try {
      const client = new SlackClient(
        BROWSER,
        { rateLimiter: new RateLimiter({ maxConcurrent: 1, minIntervalMs: 0 }), retry: { maxRetries: 0 } },
      );
      spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(client);
      await createMessagesCommand().parseAsync(
        ['send', '--recipient-id', 'C0123456789', '--thread-ts', '1712345678.000100', '--message', 'Fixed', '--broadcast'],
        { from: 'user' },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(process.exitCode).toBe(0);
    expect(bodies[0].get('reply_broadcast')).toBe('true');
    expect(bodies[0].get('thread_ts')).toBe('1712345678.000100');
  });

  it.each([
    ['no thread', ['--recipient-id', 'C0123456789']],
    ['--users without --thread-ts', ['--users', 'U1111111111,U2222222222']],
  ])('refuses --broadcast with %s before any Slack call', async (_label, target) => {
    const auth = await send([...target, '--message', 'Fixed', '--broadcast', '--json']);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(jsonError()).toMatchObject({ code: 'invalid_input', message: '--broadcast needs a thread reply' });
    expect(jsonError().hint).toContain('--thread-ts');
    expect(auth).not.toHaveBeenCalled();
    expect(calls).toStrictEqual([]);
  });

  it('refuses --broadcast with a channel link, which names no thread', async () => {
    await send(['--permalink', CHANNEL_LINK, '--message', 'Fixed', '--broadcast', '--json']);

    expect(process.exitCode).toBe(1);
    expect(jsonError().code).toBe('invalid_input');
    expect(posts()).toStrictEqual([]);
  });

  it('refuses a mix of image and non-image files before opening a group DM', async () => {
    const auth = await send([
      '--users', 'U1111111111,U2222222222', '--thread-ts', '1712345678.000100', '--message', 'Results',
      '--file', 'chart.png', '--file', 'report.pdf', '--broadcast', '--json',
    ]);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(jsonError()).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('report.pdf') });
    expect(auth).not.toHaveBeenCalled();
    expect(calls).toStrictEqual([]);
  });

  it('uploads images unshared, checks them, and posts one broadcast with delivery fields', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-broadcast-'));
    const chart = join(dir, 'chart.png');
    const graph = join(dir, 'graph.WEBP');
    const client = recordingClient();
    const text = 'Results\n\n```example```';
    const put = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(''));
    try {
      await Bun.write(chart, 'chart fixture');
      await Bun.write(graph, 'graph fixture');
      await send(['--permalink', `${THREAD_LINK}?thread_ts=1712345678.000100`, '--message', text,
        '--file', chart, '--file', graph, '--broadcast', '--json'], client);

      expect(process.exitCode).toBe(0);
      expect(put.mock.calls.map(([url, init]) => [url, init?.method])).toStrictEqual([
        ['https://uploads.slack.test/1', 'POST'],
        ['https://uploads.slack.test/2', 'POST'],
      ]);
      expect(calls).toStrictEqual([
        { method: 'files.getUploadURLExternal', params: { filename: 'chart.png', length: 13 } },
        { method: 'files.getUploadURLExternal', params: { filename: 'graph.WEBP', length: 13 } },
        { method: 'files.completeUploadExternal', params: {
          files: JSON.stringify([{ id: 'F1', title: 'chart.png' }, { id: 'F2', title: 'graph.WEBP' }]),
        } },
        { method: 'files.info', params: { file: 'F1' } },
        { method: 'files.info', params: { file: 'F2' } },
        { method: 'chat.postMessage', params: {
          channel: 'C0123456789', text, thread_ts: '1712345678.000100', reply_broadcast: true,
          blocks: [
            { type: 'section', text: { type: 'mrkdwn', text } },
            { type: 'image', slack_file: { id: 'F1' }, alt_text: 'chart.png' },
            { type: 'image', slack_file: { id: 'F2' }, alt_text: 'graph.WEBP' },
          ],
        } },
        { method: 'chat.getPermalink', params: { channel: 'C0123456789', message_ts: '1712345678.000200' } },
      ]);
      expect(JSON.parse(stdout)).toStrictEqual({
        channel_id: 'C0123456789',
        ts: '1712345678.000200',
        thread_ts: '1712345678.000100',
        file_ids: ['F1', 'F2'],
        permalink: `${THREAD_LINK}?thread_ts=1712345678.000100`,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('previews image paths and the broadcast payload without uploading or posting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-broadcast-preview-'));
    const chart = join(dir, 'chart.png');
    try {
      await Bun.write(chart, 'chart fixture');
      await send(['--recipient-id', 'C0123456789', '--thread-ts', '1712345678.000100', '--message', 'Chart',
        '--file', chart, '--broadcast', '--dry-run', '--json']);

      expect(process.exitCode).toBe(0);
      expect(JSON.parse(stdout).payload).toStrictEqual({
        file: chart,
        file_size: 13,
        files: [chart],
        total_size: 13,
        text: 'Chart',
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: 'Chart' } },
          { type: 'image', slack_file: { id: null }, alt_text: 'chart.png' },
        ],
        reply_broadcast: true,
      });
      expect(calls.every(({ method }) => READ_METHODS.has(method))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails fast with invalid_input when a .png upload has a non-image mimetype', async () => {
    const client = imageBroadcastClient();
    const info = spyOn(client, 'getFileInfo').mockResolvedValue({ file: { mimetype: 'application/pdf' } });
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);

    await send([...IMAGE_BROADCAST, '--json'], client);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(jsonError()).toMatchObject({ code: 'invalid_input', file_ids: ['F1'], retryable: false,
      message: expect.stringContaining('application/pdf') });
    expect(info).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(posts()).toStrictEqual([]);
  });

  it('reports a readiness timeout and the leftover file IDs under --json', async () => {
    const client = imageBroadcastClient();
    const info = spyOn(client, 'getFileInfo').mockResolvedValue({ file: { mimetype: 'image/png' } });
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);

    await send([...IMAGE_BROADCAST, '--json'], client);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(jsonError()).toStrictEqual({
      code: 'network',
      message: 'Slack did not finish processing chart.png (F1) before the image broadcast timed out',
      retryable: true,
      file_ids: ['F1'],
    });
    expect(info).toHaveBeenCalledTimes(6);
    expect(sleep).toHaveBeenCalledTimes(5);
    expect(posts()).toStrictEqual([]);
  });

  it('preserves the missing_scope error and reports completed uploads', async () => {
    const client = imageBroadcastClient();
    spyOn(client, 'getFileInfo').mockRejectedValue(slackRejection('missing_scope'));

    await send([...IMAGE_BROADCAST, '--json'], client);

    expect(process.exitCode).toBe(1);
    expect(jsonError()).toMatchObject({ code: 'permission_denied', slack_error: 'missing_scope', file_ids: ['F1'] });
    expect(posts()).toStrictEqual([]);
  });

  it('reports duplicate upload IDs once and never posts', async () => {
    const client = imageBroadcastClient();
    spyOn(client, 'uploadFilesExternal').mockResolvedValue({ files: [{ id: 'F1' }, { id: 'F1' }] });

    await send([...IMAGE_BROADCAST, '--file', 'graph.png', '--json'], client);

    expect(process.exitCode).toBe(1);
    expect(jsonError()).toMatchObject({ code: 'network', file_ids: ['F1'] });
    expect(calls).toStrictEqual([]);
  });

  it.each(['invalid_blocks', 'invalid_slack_file'])('retries a rejected image post once on %s', async (code) => {
    const client = imageBroadcastClient();
    const post = spyOn(client, 'postMessage').mockRejectedValueOnce(slackRejection(code));
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);

    await send([...IMAGE_BROADCAST, '--json'], client);

    expect(process.exitCode).toBe(0);
    expect(sleep.mock.calls).toStrictEqual([[2_000]]);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0]).toStrictEqual(post.mock.calls[1]);
    expect(calls.map(({ method }) => method)).toStrictEqual(['files.info', 'chat.postMessage', 'chat.getPermalink']);
    expect(JSON.parse(stdout)).toMatchObject({ ts: '1712345678.000200', file_ids: ['F1'] });
  });

  it('stops after the second rejection and reports the leftover file IDs', async () => {
    const client = imageBroadcastClient();
    const post = spyOn(client, 'postMessage').mockRejectedValue(slackRejection('invalid_blocks'));
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);

    await send([...IMAGE_BROADCAST, '--json'], client);

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(post).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(jsonError()).toMatchObject({ code: 'invalid_input', slack_error: 'invalid_blocks', file_ids: ['F1'] });
  });

  it('does not retry an ambiguous post failure and names the uploads in text mode', async () => {
    const client = imageBroadcastClient();
    const post = spyOn(client, 'postMessage').mockRejectedValue(new Error('Connection dropped'));
    const sleep = spyOn(Bun, 'sleep').mockResolvedValue(undefined);

    await send(IMAGE_BROADCAST, client);

    expect(process.exitCode).toBe(1);
    expect(post).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(stderr).toContain('Uploads may remain in Slack. File IDs: F1.');
  });

  it('shows reply_broadcast in the dry-run payload and writes nothing', async () => {
    await send(['--recipient-id', 'C0123456789', '--thread-ts', '1712345678.000100', '--message', 'Fixed', '--broadcast', '--dry-run', '--json']);

    expect(process.exitCode).toBe(0);
    const preview = JSON.parse(stdout);
    expect(preview.payload).toStrictEqual({ text: 'Fixed', reply_broadcast: true });
    expect(calls.every((c) => READ_METHODS.has(c.method))).toBe(true);
  });

  it('leaves reply_broadcast out of the dry-run payload without --broadcast', async () => {
    await send(['--recipient-id', 'C0123456789', '--thread-ts', '1712345678.000100', '--message', 'Fixed', '--dry-run', '--json']);

    expect(JSON.parse(stdout).payload).toStrictEqual({ text: 'Fixed' });
  });

  it('refuses a dry run of --broadcast without a thread', async () => {
    await send(['--recipient-id', 'C0123456789', '--message', 'Fixed', '--broadcast', '--dry-run', '--json']);

    expect(process.exitCode).toBe(1);
    expect(jsonError().code).toBe('invalid_input');
  });
});
