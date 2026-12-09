// `messages edit` end to end in process (#591): the edit reads the message
// first and keeps its image blocks. The client is a real SlackClient whose
// `request` seam is stubbed, so the chat.update params are the ones Slack
// would receive, on both auth types.
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import * as authLib from '../lib/auth.ts';
import { SlackClient } from '../lib/slack-client.ts';
import type { WorkspaceConfig } from '../types/index.ts';
import { createMessagesCommand } from './messages.ts';

const TS = '1712345678.000100';
const CHANNEL = 'C0123456789';

const BROWSER: WorkspaceConfig = {
  workspace_id: 'T0123456789',
  workspace_name: 'Acme Corp',
  workspace_url: 'https://acme.slack.com',
  profile: 'acme',
  auth_type: 'browser',
  xoxd_token: 'xoxd-fake',
  xoxc_token: 'xoxc-fake',
};

const STANDARD: WorkspaceConfig = {
  workspace_id: 'T0123456789',
  workspace_name: 'Acme Corp',
  auth_type: 'standard',
  token: 'xoxb-fake',
  token_type: 'bot',
};

// The blocks of a broadcast reply as Slack returns them on a read.
const READ_BACK_BLOCKS = [
  { type: 'section', block_id: 's1', text: { type: 'mrkdwn', text: 'results', verbatim: false } },
  {
    type: 'image', block_id: 'i1', slack_file: { id: 'F0000000001', url: 'https://files.slack.com/a.png' },
    image_url: 'https://files.slack.com/a.png', image_width: 800, image_height: 600, image_bytes: 1000,
    is_animated: false, fallback: '800x600px image', alt_text: 'a.png',
  },
  {
    type: 'image', block_id: 'i2', slack_file: { id: 'F0000000002' }, alt_text: 'b.png',
    title: { type: 'plain_text', text: 'Latency', emoji: true },
  },
];

const KEPT_IMAGES = [
  { type: 'image', slack_file: { id: 'F0000000001' }, alt_text: 'a.png' },
  { type: 'image', slack_file: { id: 'F0000000002' }, alt_text: 'b.png', title: { type: 'plain_text', text: 'Latency' } },
];

type Read = { blocks?: unknown[] } | undefined | Error;

let calls: Array<{ method: string; params: Record<string, any> }>;
let stdout: string;
let stderr: string;

function clientFor(config: WorkspaceConfig, read: Read): SlackClient {
  const client = new SlackClient(config);
  spyOn(client, 'request').mockImplementation(async (method: string, params: Record<string, any> = {}) => {
    calls.push({ method, params });
    if (method === 'messages.list' || method === 'conversations.history') {
      if (read instanceof Error) throw read;
      const messages = read ? [{ ts: TS, ...read }] : [];
      return method === 'messages.list' ? { ok: true, messages: { [CHANNEL]: messages } } : { ok: true, messages };
    }
    if (method === 'chat.update') return { ok: true, channel: CHANNEL, ts: TS };
    if (method === 'conversations.info') return { ok: true, channel: { id: CHANNEL, name: 'deploys' } };
    throw new Error(`unexpected call ${method}`);
  });
  return client;
}

async function run(config: WorkspaceConfig, read: Read, extra: string[] = []): Promise<void> {
  spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue(clientFor(config, read));
  await createMessagesCommand().parseAsync(
    ['edit', '--channel-id', CHANNEL, '--timestamp', TS, '--message', 'results, fixed typo', '--json', ...extra],
    { from: 'user' },
  );
}

function update() {
  const found = calls.filter(({ method }) => method === 'chat.update');
  expect(found).toHaveLength(1);
  return found[0]!.params;
}

describe('messages edit keeps image blocks (#591)', () => {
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
    process.exitCode = savedExitCode ?? 0;
  });

  it.each([
    ['browser', BROWSER, 'messages.list'],
    ['standard', STANDARD, 'conversations.history'],
  ] as const)('sends the new text as a section followed by the kept images (%s auth)', async (_, config, read) => {
    await run(config, { blocks: READ_BACK_BLOCKS });

    expect(process.exitCode).toBe(0);
    expect(calls.map(({ method }) => method)).toEqual([read, 'chat.update']);
    expect(update()).toEqual({
      channel: CHANNEL,
      ts: TS,
      text: 'results, fixed typo',
      parse: 'none',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'results, fixed typo' } }, ...KEPT_IMAGES],
    });
    // The --json shape is unchanged, and nothing was warned.
    expect(JSON.parse(stdout)).toEqual({ channel_id: CHANNEL, ts: TS });
    expect(stderr).not.toContain('Could not');
  });

  it('keeps a text-only update for a message without images', async () => {
    await run(BROWSER, { blocks: [{ type: 'rich_text', elements: [] }] });

    expect(update()).toEqual({ channel: CHANNEL, ts: TS, text: 'results, fixed typo', parse: 'none' });
    expect(stderr).not.toContain('Could not');
  });

  it('warns on stderr and sends only the text when the read fails', async () => {
    await run(BROWSER, new Error('Slack API error: ratelimited'));

    expect(process.exitCode).toBe(0);
    expect(update()).toEqual({ channel: CHANNEL, ts: TS, text: 'results, fixed typo', parse: 'none' });
    expect(stderr).toContain('Could not read the message');
    expect(JSON.parse(stdout)).toEqual({ channel_id: CHANNEL, ts: TS });
  });

  it('warns and sends only the text when the message cannot be found (an app-token thread reply)', async () => {
    await run(STANDARD, undefined);

    expect(update()).toEqual({ channel: CHANNEL, ts: TS, text: 'results, fixed typo', parse: 'none' });
    expect(stderr).toContain('Could not find the message');
  });

  it('fails before writing when the text and images exceed the 50-block limit', async () => {
    const images = Array.from({ length: 50 }, (_, i) => ({ type: 'image', slack_file: { id: `F${i}` }, alt_text: `${i}.png` }));
    await run(BROWSER, { blocks: images });

    expect(process.exitCode).toBe(1);
    expect(calls.map(({ method }) => method)).toEqual(['messages.list']);
    expect(JSON.parse(stderr.trimEnd().split('\n').at(-1)!).error.code).toBe('invalid_input');
  });

  it('shows the planned blocks in a dry run and never writes', async () => {
    await run(BROWSER, { blocks: READ_BACK_BLOCKS }, ['--dry-run']);

    expect(process.exitCode).toBe(0);
    expect(calls.map(({ method }) => method)).not.toContain('chat.update');
    const preview = JSON.parse(stdout);
    expect(preview.dry_run).toBe(true);
    expect(preview.payload).toEqual({
      text: 'results, fixed typo',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'results, fixed typo' } }, ...KEPT_IMAGES],
    });
  });

  it('keeps the text-only preview for a message without images', async () => {
    await run(BROWSER, { blocks: [] }, ['--dry-run']);

    expect(JSON.parse(stdout).payload).toEqual({ text: 'results, fixed typo' });
  });
});
