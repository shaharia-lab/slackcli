// `messages send --broadcast` (#512): a thread reply that Slack also shows in
// the channel, through chat.postMessage's reply_broadcast. Pins the request it
// sends on both auth types, the dry-run payload, and every refusal: no thread,
// a channel link, a --users send without --thread-ts, and --file.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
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
  spyOn(client, 'request').mockImplementation(async (method, params = {}) => {
    calls.push({ method, params });
    switch (method) {
      case 'chat.postMessage':
        return { ok: true, ts: '1712345678.000200' };
      case 'chat.getPermalink':
        return { ok: true, permalink: `${THREAD_LINK}?thread_ts=1712345678.000100` };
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

  it('refuses --broadcast with --file, whose upload flow cannot broadcast', async () => {
    const command = createMessagesCommand();
    command.commands.find((candidate) => candidate.name() === 'send')!
      .exitOverride()
      .configureOutput({ writeErr: () => {} });

    await expect(command.parseAsync([
      'send', '--recipient-id=C0123456789', '--thread-ts=1712345678.000100', '--message=Fixed', '--file=report.txt', '--broadcast',
    ], { from: 'user' })).rejects.toThrow("option '--broadcast' cannot be used with option '--file <path>'");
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
