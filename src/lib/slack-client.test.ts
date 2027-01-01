import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { resetSync } from '@logtape/logtape';
import {
  checkUploadFile,
  DRAFT_CREATE_AUTH_MESSAGE,
  SAVED_WRITE_AUTH_MESSAGE,
  SCHEDULED_MESSAGES_AUTH_MESSAGE,
  SlackClient,
  SlackTransportError,
  toScheduledMessageSummary,
} from './slack-client.ts';
import { InvalidInputError, UnsupportedAuthTypeError } from './cli-errors.ts';
import { AUTH_ERROR_CODES, SlackAuthError } from './auth-errors.ts';
import { configureLogging } from './logger.ts';
import { RateLimiter, SLACK_MIN_REQUEST_INTERVAL_MS } from './rate-limiter.ts';
import { isReadMethod } from './retry.ts';

class TestSlackClient extends SlackClient {
  public readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  private uploadCounter = 0;

  constructor() {
    super({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });
  }

  override async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ method, params });

    if (method === 'files.getUploadURLExternal') {
      this.uploadCounter += 1;
      return {
        ok: true,
        upload_url: `https://uploads.slack.test/file/${this.uploadCounter}`,
        file_id: `F${this.uploadCounter}`,
      };
    }

    if (method === 'files.completeUploadExternal') {
      const files = JSON.parse(params.files as string) as Array<{ id: string; title: string }>;
      return {
        ok: true,
        files: files.map((f) => ({ id: f.id, title: f.title })),
      };
    }

    if (method === 'reactions.remove') {
      return { ok: true };
    }

    if (method === 'chat.delete') {
      return { ok: true, channel: params.channel, ts: params.ts };
    }

    if (method === 'chat.update') {
      return { ok: true, channel: params.channel, ts: params.ts, text: params.text };
    }

    if (method === 'chat.postMessage') {
      return { ok: true, channel: params.channel, ts: '1234567890.123456' };
    }

    if (method === 'drafts.list') {
      return { ok: true, drafts: [], files: [], has_more: false };
    }

    if (method === 'drafts.create') {
      return { ok: true, draft: { id: 'Dr123' } };
    }

    if (method === 'subscriptions.thread.getView') {
      return { ok: true, threads: [], has_more: false };
    }

    if (method === 'drafts.delete') {
      return { ok: true };
    }

    if (method === 'saved.add' || method === 'saved.update') {
      return { ok: true, item: { item_id: params.item_id, item_type: 'message', ts: params.ts } };
    }

    if (method === 'saved.delete') {
      return { ok: true };
    }

    if (method === 'conversations.members') {
      return {
        ok: true,
        members: ['U1', 'U2', 'U3'],
        response_metadata: { next_cursor: '' },
      };
    }

    if (method === 'chat.getPermalink') {
      return {
        ok: true,
        channel: params.channel,
        permalink: 'https://example.slack.com/archives/C123/p1234567890123456',
      };
    }

    throw new Error(`Unexpected method: ${method}`);
  }
}

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('SlackClient.uploadFileExternal', () => {
  it('uploads a local file and shares it with the message as the initial comment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-upload-'));
    const filePath = join(dir, 'report.txt');
    await Bun.write(filePath, 'Quarterly report');

    let uploadRequest: { url: string; bodyText: string; contentType?: string } | undefined;
    globalThis.fetch = (async (input, init) => {
      const body = init?.body;
      expect(body).toBeInstanceOf(Uint8Array);
      uploadRequest = {
        url: String(input),
        bodyText: new TextDecoder().decode(body as Uint8Array),
        contentType: init?.headers instanceof Headers
          ? init.headers.get('Content-Type') ?? undefined
          : (init?.headers as Record<string, string> | undefined)?.['Content-Type'],
      };

      return new Response('', { status: 200 });
    }) as typeof fetch;

    try {
      const client = new TestSlackClient();

      await client.uploadFileExternal('C123', filePath, {
        initial_comment: 'Here is the file',
      });

      expect(client.calls).toEqual([
        {
          method: 'files.getUploadURLExternal',
          params: {
            filename: 'report.txt',
            length: 16,
          },
        },
        {
          method: 'files.completeUploadExternal',
          params: {
            files: JSON.stringify([{ id: 'F1', title: 'report.txt' }]),
            channel_id: 'C123',
            initial_comment: 'Here is the file',
          },
        },
      ]);
      expect(uploadRequest).toEqual({
        url: 'https://uploads.slack.test/file/1',
        bodyText: 'Quarterly report',
        contentType: 'application/octet-stream',
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws a clear error when the file does not exist', async () => {
    const client = new TestSlackClient();

    await expect(
      client.uploadFileExternal('C123', '/tmp/slackcli-missing-file.txt', {
        initial_comment: 'Here is the file',
      }),
    ).rejects.toThrow('File not found: /tmp/slackcli-missing-file.txt');

    expect(client.calls).toEqual([]);
  });

describe('SlackClient.uploadFilesExternal', () => {
  it('uploads several files and shares them in one message with a single comment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-multi-upload-'));
    const a = join(dir, 'a.txt');
    const b = join(dir, 'b.txt');
    const c = join(dir, 'c.txt');
    await Bun.write(a, 'alpha');
    await Bun.write(b, 'bravo!');
    await Bun.write(c, 'charlie');

    const uploads: Array<{ url: string; bodyText: string }> = [];
    globalThis.fetch = (async (input, init) => {
      uploads.push({
        url: String(input),
        bodyText: new TextDecoder().decode(init?.body as Uint8Array),
      });
      return new Response('', { status: 200 });
    }) as typeof fetch;

    try {
      const client = new TestSlackClient();

      const result = await client.uploadFilesExternal('C123', [a, b, c], {
        initial_comment: 'Three files',
        thread_ts: '1712345678.000100',
      });

      // One getUploadURLExternal + PUT per file, then exactly ONE
      // completeUploadExternal listing every uploaded file against one comment.
      expect(client.calls).toEqual([
        { method: 'files.getUploadURLExternal', params: { filename: 'a.txt', length: 5 } },
        { method: 'files.getUploadURLExternal', params: { filename: 'b.txt', length: 6 } },
        { method: 'files.getUploadURLExternal', params: { filename: 'c.txt', length: 7 } },
        {
          method: 'files.completeUploadExternal',
          params: {
            files: JSON.stringify([
              { id: 'F1', title: 'a.txt' },
              { id: 'F2', title: 'b.txt' },
              { id: 'F3', title: 'c.txt' },
            ]),
            channel_id: 'C123',
            initial_comment: 'Three files',
            thread_ts: '1712345678.000100',
          },
        },
      ]);
      expect(uploads.map((u) => u.url)).toEqual([
        'https://uploads.slack.test/file/1',
        'https://uploads.slack.test/file/2',
        'https://uploads.slack.test/file/3',
      ]);
      expect(uploads.map((u) => u.bodyText)).toEqual(['alpha', 'bravo!', 'charlie']);
      expect(result.files?.map((f) => f.id)).toEqual(['F1', 'F2', 'F3']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('validates every file before any Slack call, so one bad path posts nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-multi-badpath-'));
    const good = join(dir, 'good.txt');
    await Bun.write(good, 'ok');

    let fetchCalled = false;
    globalThis.fetch = (async (_input, _init) => {
      fetchCalled = true;
      return new Response('', { status: 200 });
    }) as typeof fetch;

    try {
      const client = new TestSlackClient();

      await expect(
        client.uploadFilesExternal('C123', [good, join(dir, 'nope.txt')], {
          initial_comment: 'should not post',
        }),
      ).rejects.toThrow(/File not found: .*nope\.txt/);

      // Nothing was uploaded and no message was completed: all-or-nothing.
      expect(client.calls).toEqual([]);
      expect(fetchCalled).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('names the file whose PUT failed and never completes the upload', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-multi-putfail-'));
    const a = join(dir, 'first.txt');
    const b = join(dir, 'second.txt');
    await Bun.write(a, 'one');
    await Bun.write(b, 'two');

    // First PUT succeeds, second fails with a non-2xx.
    let call = 0;
    globalThis.fetch = (async (_input, _init) => {
      call += 1;
      return new Response('', { status: call === 1 ? 200 : 500 });
    }) as typeof fetch;

    try {
      const client = new TestSlackClient();

      await expect(
        client.uploadFilesExternal('C123', [a, b], { initial_comment: 'partial' }),
      ).rejects.toThrow('File upload failed for second.txt: HTTP 500');

      // Two upload URLs were requested, but completeUploadExternal was NEVER
      // called, so Slack posts no partial message.
      expect(client.calls.map((c) => c.method)).toEqual([
        'files.getUploadURLExternal',
        'files.getUploadURLExternal',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('names the file whose upload-URL request failed, keeping the Slack error code', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-multi-urlfail-'));
    const a = join(dir, 'first.txt');
    const b = join(dir, 'second.txt');
    await Bun.write(a, 'one');
    await Bun.write(b, 'two');

    // A subclass that fails files.getUploadURLExternal on the SECOND file with
    // a Slack error carrying slackData — exactly how request() surfaces e.g.
    // file_upload_size_restricted. The PUT never runs for a URL that failed.
    class UrlFailClient extends TestSlackClient {
      private urlCalls = 0;
      override async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
        if (method === 'files.getUploadURLExternal') {
          this.urlCalls += 1;
          if (this.urlCalls === 2) {
            this.calls.push({ method, params });
            const err = new Error('Slack API error: An API error occurred: file_upload_size_restricted');
            (err as any).slackData = { ok: false, error: 'file_upload_size_restricted' };
            throw err;
          }
        }
        return super.request(method, params);
      }
    }

    globalThis.fetch = (async (_input, _init) => new Response('', { status: 200 })) as typeof fetch;

    try {
      const client = new UrlFailClient();

      // The message names the file AND the step...
      const err = await client
        .uploadFilesExternal('C123', [a, b], { initial_comment: 'partial' })
        .then(() => { throw new Error('expected a rejection'); }, (e: unknown) => e);
      expect((err as Error).message).toBe(
        'Upload URL request failed for second.txt: Slack API error: An API error occurred: file_upload_size_restricted',
      );
      // ...while the Slack error code is preserved on slackData, so --json still
      // reports the same `code` / `slack_error`.
      expect((err as any).slackData?.error).toBe('file_upload_size_restricted');

      // completeUploadExternal was never called: no partial message posted.
      expect(client.calls.map((c) => c.method)).toEqual([
        'files.getUploadURLExternal',
        'files.getUploadURLExternal',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects an empty file list', async () => {
    const client = new TestSlackClient();
    await expect(client.uploadFilesExternal('C123', [])).rejects.toThrow('No files to upload');
    expect(client.calls).toEqual([]);
  });
});
});

describe('SlackClient.fetchFile', () => {
  it('uses bearer authentication for standard tokens', async () => {
    let headers: Headers | undefined;
    globalThis.fetch = (async (_input, init) => {
      headers = new Headers(init?.headers);
      return new Response(new Uint8Array([0, 255, 1]), { status: 200 });
    }) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-test',
      token_type: 'bot',
    });

    const response = await client.fetchFile('https://files.slack.com/files-pri/T123-F123/report.bin');

    expect(headers?.get('Authorization')).toBe('Bearer xoxb-test');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([0, 255, 1]));
  });

  it('uses the browser session cookie for browser authentication', async () => {
    let headers: Headers | undefined;
    globalThis.fetch = (async (_input, init) => {
      headers = new Headers(init?.headers);
      return new Response('report', { status: 200 });
    }) as typeof fetch;

    const client = new TestSlackClient();
    await client.fetchFile('https://files.slack.com/files-pri/T123-F123/report.txt');

    expect(headers?.get('Cookie')).toBe('d=xoxd-test');
    expect(headers?.get('Origin')).toBe('https://app.slack.com');
    expect(headers?.has('Authorization')).toBe(false);
  });

  it('does not send credentials to a non-Slack URL', async () => {
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response('unexpected');
    }) as unknown as typeof fetch;

    const client = new TestSlackClient();

    await expect(client.fetchFile('https://example.com/private-file')).rejects.toThrow(
      'URL is not hosted by Slack',
    );
    expect(fetched).toBe(false);
  });

  it('sends both session cookies to Slack and neither to a redirected external download host', async () => {
    const requests: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      if (requests.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://downloads.example.com/signed/file.txt' },
        });
      }
      return new Response('report', { status: 200 });
    }) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      dbd_cookie: 'opaque%2F%3D',
      workspace_url: 'https://example.slack.com',
    });

    expect(await client.downloadFile('https://files.slack.com/files-pri/T123-F123/report.txt')).toBe('report');
    expect(requests).toHaveLength(2);
    expect(requests[0]!.headers.get('Cookie')).toBe('d=xoxd-test; dbd=opaque%2F%3D');
    expect(requests[1]!.url).toBe('https://downloads.example.com/signed/file.txt');
    expect(requests[1]!.headers.has('Cookie')).toBe(false);
    expect(requests[1]!.headers.has('Origin')).toBe(false);
    expect(requests[1]!.headers.has('Authorization')).toBe(false);
  });

  const FILE_URL = 'https://files.slack.com/files-pri/T123-F123/report.txt';

  function standardClient(): SlackClient {
    return new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-test',
      token_type: 'bot',
    });
  }

  // Serves the scripted responses in order and records every request.
  function scriptFetch(responses: Array<() => Response>): Array<{ url: string; headers: Headers }> {
    const requests: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      const next = responses[requests.length - 1];
      if (!next) throw new Error(`Unexpected request #${requests.length}`);
      return next();
    }) as typeof fetch;
    return requests;
  }

  function redirectTo(location: string | null, status = 302): () => Response {
    return () => new Response(null, { status, headers: location === null ? {} : { location } });
  }

  const ok = (body = 'report') => () => new Response(body, { status: 200 });

  it.each([
    ['api', false, false],
    ['workspace', true, false],
    ['files', true, true],
  ] as const)('honors %s dbd scope on each download hop', async (scope, workspaceDbd, filesDbd) => {
    const requests = scriptFetch([
      redirectTo('https://example.slack.com/report.txt'),
      redirectTo('https://other.slack.com/report.txt'),
      ok(),
    ]);
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      dbd_cookie: 'opaque%2F%3D',
      dbd_download_scope: scope,
      workspace_url: 'https://example.slack.com',
    });

    expect(await client.downloadFile(FILE_URL)).toBe('report');
    const expectedCookie = (includesDbd: boolean) => includesDbd ? 'd=xoxd-test; dbd=opaque%2F%3D' : 'd=xoxd-test';
    expect(requests.map(({ headers }) => headers.get('Cookie'))).toEqual([
      expectedCookie(filesDbd),
      expectedCookie(workspaceDbd),
      'd=xoxd-test',
    ]);
  });

  it.each([
    ['a non-HTTPS URL', 'http://files.slack.com/files-pri/T123-F123/report.txt', 'Download failed: URL is not hosted by Slack'],
    ['a look-alike host', 'https://files.slack.com.evil.com/report.txt', 'Download failed: URL is not hosted by Slack'],
    ['the bare slack.com apex', 'https://slack.com/report.txt', 'Download failed: URL is not hosted by Slack'],
    ['an unparseable URL', 'not a url', 'Download failed: invalid Slack file URL'],
  ])('rejects %s before any request', async (_label, url, message) => {
    const requests = scriptFetch([]);

    await expect(new TestSlackClient().fetchFile(url)).rejects.toThrow(message);
    expect(requests).toHaveLength(0);
  });

  it('accepts a Slack host regardless of case', async () => {
    const requests = scriptFetch([ok()]);

    await new TestSlackClient().fetchFile('https://FILES.Slack.COM/files-pri/T123-F123/report.txt');

    expect(requests[0]!.headers.get('Cookie')).toBe('d=xoxd-test');
  });

  it('URL-encodes the browser cookie value', async () => {
    const requests = scriptFetch([ok()]);
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-a/b+c=',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });

    await client.fetchFile(FILE_URL);

    expect(requests[0]!.headers.get('Cookie')).toBe('d=xoxd-a%2Fb%2Bc%3D');
  });

  it("sends the browser workspace's stored User-Agent, or the default without one", async () => {
    const requests = scriptFetch([ok(), ok()]);
    const config = {
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser' as const,
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    };

    await new SlackClient({ ...config, user_agent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/142.0.0.0' }).fetchFile(FILE_URL);
    await new SlackClient(config).fetchFile(FILE_URL);

    expect(requests.map((r) => r.headers.get('User-Agent'))).toEqual([
      'Mozilla/5.0 (X11; Linux x86_64) Chrome/142.0.0.0',
      'Mozilla/5.0 (compatible; SlackCLI/0.1.0)',
    ]);
  });

  it('drops bearer credentials on an off-Slack hop and restores them when a later hop returns to Slack', async () => {
    const requests = scriptFetch([
      redirectTo('https://downloads.example.com/signed/file.txt'),
      redirectTo('https://files-edge.slack.com/files-pri/T123-F123/report.txt'),
      ok(),
    ]);

    const response = await standardClient().fetchFile(FILE_URL);

    expect(await response.text()).toBe('report');
    expect(requests.map((r) => r.url)).toEqual([
      FILE_URL,
      'https://downloads.example.com/signed/file.txt',
      'https://files-edge.slack.com/files-pri/T123-F123/report.txt',
    ]);
    expect(requests.map((r) => r.headers.get('Authorization'))).toEqual([
      'Bearer xoxb-test',
      null,
      'Bearer xoxb-test',
    ]);
  });

  it('restores browser credentials when a later hop returns to Slack', async () => {
    const requests = scriptFetch([
      redirectTo('https://downloads.example.com/signed/file.txt'),
      redirectTo('https://files.slack.com/files-pri/T123-F123/final.txt'),
      ok(),
    ]);

    await new TestSlackClient().fetchFile(FILE_URL);

    expect(requests.map((r) => [r.headers.get('Cookie'), r.headers.get('Origin')])).toEqual([
      ['d=xoxd-test', 'https://app.slack.com'],
      [null, null],
      ['d=xoxd-test', 'https://app.slack.com'],
    ]);
  });

  it('does not forward credentials to a look-alike host reached by redirect', async () => {
    const requests = scriptFetch([redirectTo('https://files.slack.com.evil.com/report.txt'), ok()]);

    await standardClient().fetchFile(FILE_URL);

    expect(requests[1]!.url).toBe('https://files.slack.com.evil.com/report.txt');
    expect(requests[1]!.headers.has('Authorization')).toBe(false);
  });

  it.each([301, 302, 303, 307, 308])('follows a %i redirect', async (status) => {
    const requests = scriptFetch([redirectTo('https://files.slack.com/next.txt', status), ok()]);

    const response = await standardClient().fetchFile(FILE_URL);

    expect(await response.text()).toBe('report');
    expect(requests[1]!.url).toBe('https://files.slack.com/next.txt');
  });

  it('treats a non-redirect 3xx as a failed download', async () => {
    const requests = scriptFetch([redirectTo('https://files.slack.com/next.txt', 304)]);

    await expect(standardClient().fetchFile(FILE_URL)).rejects.toThrow('Download failed: HTTP 304');
    expect(requests).toHaveLength(1);
  });

  it('resolves a relative Location against the current URL', async () => {
    const requests = scriptFetch([redirectTo('../F999/other.txt'), ok()]);

    await standardClient().fetchFile(FILE_URL);

    expect(requests[1]!.url).toBe('https://files.slack.com/files-pri/F999/other.txt');
    expect(requests[1]!.headers.get('Authorization')).toBe('Bearer xoxb-test');
  });

  it('rejects a redirect with no Location and releases its body', async () => {
    let cancelled = false;
    scriptFetch([
      () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status: 302 },
        ),
    ]);

    await expect(standardClient().fetchFile(FILE_URL)).rejects.toThrow(
      'Download failed: redirect had no destination',
    );
    expect(cancelled).toBe(true);
  });

  it('rejects a redirect to an unparseable destination', async () => {
    const requests = scriptFetch([redirectTo('https://[invalid')]);

    await expect(standardClient().fetchFile(FILE_URL)).rejects.toThrow(
      'Download failed: redirect destination is invalid',
    );
    expect(requests).toHaveLength(1);
  });

  it('rejects a redirect to a non-HTTPS destination without following it', async () => {
    const requests = scriptFetch([redirectTo('http://files.slack.com/report.txt')]);

    await expect(standardClient().fetchFile(FILE_URL)).rejects.toThrow(
      'Download failed: redirect destination is not secure',
    );
    expect(requests).toHaveLength(1);
  });

  it('fails on a non-OK final status', async () => {
    scriptFetch([
      redirectTo('https://downloads.example.com/signed/file.txt'),
      () => new Response('gone', { status: 404 }),
    ]);

    await expect(standardClient().fetchFile(FILE_URL)).rejects.toThrow('Download failed: HTTP 404');
  });

  it('follows at most five redirects', async () => {
    const hops = Array.from({ length: 5 }, (_, i) => redirectTo(`https://files.slack.com/hop-${i + 1}`));
    const requests = scriptFetch([...hops, ok()]);

    const response = await standardClient().fetchFile(FILE_URL);

    expect(await response.text()).toBe('report');
    expect(requests).toHaveLength(6);
  });

  it('fails on the sixth redirect without following it', async () => {
    const hops = Array.from({ length: 6 }, (_, i) => redirectTo(`https://files.slack.com/hop-${i + 1}`));
    const requests = scriptFetch(hops);

    await expect(standardClient().fetchFile(FILE_URL)).rejects.toThrow('Download failed: too many redirects');
    expect(requests).toHaveLength(6);
  });
});

describe('SlackClient.updateMessage', () => {
  it('calls chat.update with the channel, timestamp, and new text', async () => {
    const client = new TestSlackClient();

    const response = await client.updateMessage('C123', '1234567890.123456', 'Corrected message');

    expect(client.calls).toEqual([
      {
        method: 'chat.update',
        params: {
          channel: 'C123',
          ts: '1234567890.123456',
          text: 'Corrected message',
          parse: 'none',
        },
      },
    ]);
    expect(response.ts).toBe('1234567890.123456');
  });

  // Without this, Slack applies the chat.update default (`client`) and stores
  // `&lt;https://example.com|label&gt;`, which renders as literal text: every
  // link in an edited message dies, silently, on a call that returns ok.
  it('sends parse=none so link markup survives the edit', async () => {
    const client = new TestSlackClient();

    await client.updateMessage('C123', '1234567890.123456', 'A <https://example.com|label> B');

    expect(client.calls[0]!.params.parse).toBe('none');
  });

  it('sends blocks alongside the fallback text when given (#591)', async () => {
    const client = new TestSlackClient();
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: 'Fixed' } },
      { type: 'image', slack_file: { id: 'F0123456789' }, alt_text: 'chart.png' },
    ];

    await client.updateMessage('C123', '1234567890.123456', 'Fixed', blocks);

    expect(client.calls[0]!.params).toEqual({
      channel: 'C123',
      ts: '1234567890.123456',
      text: 'Fixed',
      parse: 'none',
      blocks,
    });
  });
});

describe('SlackClient.deleteMessage', () => {
  it('calls chat.delete with the channel and timestamp only', async () => {
    const client = new TestSlackClient();

    await client.deleteMessage('C123', '1234567890.123456');

    expect(client.calls).toEqual([
      { method: 'chat.delete', params: { channel: 'C123', ts: '1234567890.123456' } },
    ]);
  });
});

describe('SlackClient.removeReaction', () => {
  it('calls reactions.remove with the channel, timestamp and emoji name', async () => {
    const client = new TestSlackClient();

    await client.removeReaction('C123', '1234567890.123456', 'eyes');

    expect(client.calls).toEqual([
      { method: 'reactions.remove', params: { channel: 'C123', timestamp: '1234567890.123456', name: 'eyes' } },
    ]);
  });
});

describe('SlackClient.getPermalink', () => {
  // Slack names this parameter `message_ts`, not `ts`; sending `ts` returns a
  // channel_not_found-style error rather than the link.
  it('calls chat.getPermalink with message_ts and returns the link', async () => {
    const client = new TestSlackClient();

    const response = await client.getPermalink('C123', '1234567890.123456');

    expect(client.calls).toEqual([
      {
        method: 'chat.getPermalink',
        params: { channel: 'C123', message_ts: '1234567890.123456' },
      },
    ]);
    expect(response.permalink).toBe(
      'https://example.slack.com/archives/C123/p1234567890123456',
    );
  });
});

describe('SlackClient.listDrafts', () => {
  it('calls the browser-only drafts.list method for active drafts with the requested limit', async () => {
    const client = new TestSlackClient();

    const response = await client.listDrafts({ limit: 25 });

    expect(client.calls).toEqual([{
      method: 'drafts.list',
      params: { is_active: true, limit: 25 },
    }]);
    expect(response).toEqual({ ok: true, drafts: [], files: [], has_more: false });
  });

  it('fails before making a request when the workspace uses standard authentication', async () => {
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-test',
      token_type: 'bot',
    });

    await expect(client.listDrafts({ limit: 100 }))
      .rejects.toThrow('Draft listing requires browser authentication');
  });
});

describe('SlackClient.getUnreadThreadView', () => {
  it('asks for the first page of the Threads view with no parameters', async () => {
    const client = new TestSlackClient();

    await client.getUnreadThreadView();

    expect(client.calls).toEqual([{ method: 'subscriptions.thread.getView', params: {} }]);
  });

  it('passes the page cursor as current_ts', async () => {
    const client = new TestSlackClient();

    await client.getUnreadThreadView({ current_ts: '1700000000.000100' });

    expect(client.calls).toEqual([{ method: 'subscriptions.thread.getView', params: { current_ts: '1700000000.000100' } }]);
  });

  it('fails before making a request when the workspace uses standard authentication', async () => {
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-test',
      token_type: 'bot',
    });

    await expect(client.getUnreadThreadView())
      .rejects.toThrow('Reading unread messages (--messages) requires browser authentication');
  });
});

describe('SlackClient.createDraft', () => {
  it('sends mentions and links as rich_text elements, not literal text', async () => {
    const client = new TestSlackClient();

    await client.createDraft('C123', 'hi <@U1|bob> see <https://x.test|docs>');

    expect(client.calls[0]?.method).toBe('drafts.create');
    const blocks = JSON.parse(String(client.calls[0]?.params.blocks));
    expect(blocks[0].elements[0].elements).toEqual([
      { type: 'text', text: 'hi ' },
      { type: 'user', user_id: 'U1' },
      { type: 'text', text: ' see ' },
      { type: 'link', url: 'https://x.test', text: 'docs' },
    ]);
  });
});

describe('SlackClient.deleteDraft', () => {
  it('sends the draft id and current timestamp to the browser-only endpoint', async () => {
    const client = new TestSlackClient();
    const before = Date.now() / 1000;
    await client.deleteDraft('Dr123');
    const after = Date.now() / 1000;
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]?.method).toBe('drafts.delete');
    expect(client.calls[0]?.params.draft_id).toBe('Dr123');
    const timestamp = Number(client.calls[0]?.params.client_last_updated_ts);
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(after);
  });

  it('rejects standard authentication before making a request', async () => {
    const client = new SlackClient({
      workspace_id: 'T123', workspace_name: 'Test Workspace',
      auth_type: 'standard', token: 'xoxb-test', token_type: 'bot',
    });
    await expect(client.deleteDraft('Dr123'))
      .rejects.toThrow('Draft deletion requires browser authentication');
  });
});

describe('SlackClient.postMessage', () => {
  it('sends reply_broadcast only when it is true', async () => {
    const client = new TestSlackClient();

    await client.postMessage('C123', 'Fixed', { thread_ts: '1234567890.000001', reply_broadcast: true });
    await client.postMessage('C123', 'Fixed', { thread_ts: '1234567890.000001', reply_broadcast: false });

    expect(client.calls.map((call) => call.params)).toEqual([
      { channel: 'C123', text: 'Fixed', thread_ts: '1234567890.000001', reply_broadcast: true },
      { channel: 'C123', text: 'Fixed', thread_ts: '1234567890.000001' },
    ]);
  });

  it('sends unfurl_links and unfurl_media only when set, keeping an explicit false', async () => {
    const client = new TestSlackClient();

    await client.postMessage('C123', 'plain');
    await client.postMessage('C123', 'quiet', { unfurl_links: false, unfurl_media: false });

    expect(client.calls).toEqual([
      { method: 'chat.postMessage', params: { channel: 'C123', text: 'plain' } },
      {
        method: 'chat.postMessage',
        params: { channel: 'C123', text: 'quiet', unfurl_links: false, unfurl_media: false },
      },
    ]);
  });

  it('passes native table blocks with rich-text links to chat.postMessage', async () => {
    const client = new TestSlackClient();
    const blocks = [{
      type: 'table',
      column_settings: [{ is_wrapped: true }, { align: 'right' }],
      rows: [[
        { type: 'raw_text', text: 'Project' },
        {
          type: 'rich_text',
          elements: [{
            type: 'rich_text_section',
            elements: [{ type: 'link', text: 'Slack', url: 'https://slack.com' }],
          }],
        },
      ]],
    }];

    await client.postMessage('C123', 'Project status table', {
      thread_ts: '1234567890.000001',
      blocks,
    });

    expect(client.calls).toEqual([{
      method: 'chat.postMessage',
      params: {
        channel: 'C123',
        text: 'Project status table',
        thread_ts: '1234567890.000001',
        blocks,
      },
    }]);
  });

  it('passes native markdown blocks to chat.postMessage unchanged', async () => {
    const client = new TestSlackClient();
    const blocks = [{
      type: 'markdown',
      text: '# Release notes\n\nSee the [runbook](https://example.com/runbook).',
    }];

    await client.postMessage('C123', 'Release notes', { blocks });

    expect(client.calls[0]).toEqual({
      method: 'chat.postMessage',
      params: {
        channel: 'C123',
        text: 'Release notes',
        blocks,
      },
    });
  });

  it('JSON-encodes blocks for browser-session form requests', async () => {
    let body: URLSearchParams | undefined;
    globalThis.fetch = (async (_input, init) => {
      body = init?.body as URLSearchParams;
      return Response.json({ ok: true, ts: '1234567890.123456' });
    }) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });
    const blocks = [{ type: 'table', rows: [[{ type: 'raw_text', text: 'Status' }]] }];

    await client.postMessage('C123', 'Status table', { blocks });

    expect(body?.get('channel')).toBe('C123');
    expect(body?.get('text')).toBe('Status table');
    expect(body?.get('blocks')).toBe(JSON.stringify(blocks));
  });
});

describe('SlackClient.getUsersInfo', () => {
  class UsersClient extends SlackClient {
    constructor(private readonly respond: (user: string) => Promise<unknown>) {
      super({
        workspace_id: 'T123',
        workspace_name: 'Test Workspace',
        auth_type: 'browser',
        xoxd_token: 'xoxd-test',
        xoxc_token: 'xoxc-test',
        workspace_url: 'https://example.slack.com',
      });
    }

    override async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
      expect(method).toBe('users.info');
      return this.respond(String(params.user));
    }
  }

  it('returns users in request order even when lookups settle out of order', async () => {
    const delays: Record<string, number> = { U1: 30, U2: 0, U3: 10 };
    const client = new UsersClient(async (user) => {
      await new Promise((resolve) => setTimeout(resolve, delays[user]));
      return { ok: true, user: { id: user } };
    });

    const response = await client.getUsersInfo(['U1', 'U2', 'U3']);

    expect(response).toEqual({ ok: true, users: [{ id: 'U1' }, { id: 'U2' }, { id: 'U3' }] });
  });

  it('skips users that fail or come back without a user, and still resolves', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = new UsersClient(async (user) => {
        if (user === 'U2') throw new Error('user_not_found');
        if (user === 'U3') return { ok: false };
        return { ok: true, user: { id: user } };
      });

      const response = await client.getUsersInfo(['U1', 'U2', 'U3', 'U4']);

      expect(response).toEqual({ ok: true, users: [{ id: 'U1' }, { id: 'U4' }] });
      expect(errorSpy).toHaveBeenCalledWith('Failed to fetch user U2');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('returns an empty list for no ids', async () => {
    const client = new UsersClient(async () => {
      throw new Error('should not be called');
    });
    expect(await client.getUsersInfo([])).toEqual({ ok: true, users: [] });
  });
});

describe('SlackClient.getConversationMembers', () => {
  it('calls conversations.members with the channel and returns member IDs', async () => {
    const client = new TestSlackClient();

    const response = await client.getConversationMembers('C123', { limit: 100 });

    expect(client.calls).toEqual([
      { method: 'conversations.members', params: { channel: 'C123', limit: 100 } },
    ]);
    expect(response.members).toEqual(['U1', 'U2', 'U3']);
  });

  it('passes the pagination cursor through when provided', async () => {
    const client = new TestSlackClient();

    await client.getConversationMembers('C123', { limit: 50, cursor: 'next-page' });

    expect(client.calls[0]).toEqual({
      method: 'conversations.members',
      params: { channel: 'C123', limit: 50, cursor: 'next-page' },
    });
  });

  // Honest degradation: on an enterprise grid Slack blocks member enumeration.
  // The wrapper must surface enterprise_is_restricted (via the request wrapper's
  // "Slack API error:" prefix) rather than swallowing it, so the command can
  // print a clear message and exit non-zero.
  it('surfaces enterprise_is_restricted from an enterprise grid', async () => {
    globalThis.fetch = (async (_input, _init) =>
      Response.json({ ok: false, error: 'enterprise_is_restricted' })) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });

    await expect(client.getConversationMembers('C123')).rejects.toThrow('enterprise_is_restricted');
  });
});

describe('SlackClient.markConversation', () => {
  it('sends conversations.mark with the channel and ts', async () => {
    const requests: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({ url: String(input), body: String(init?.body ?? '') });
      return Response.json({ ok: true });
    }) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });

    const response = await client.markConversation('C123', '1712345678.123456');

    expect(response).toEqual({ ok: true });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toContain('/api/conversations.mark');
    const body = new URLSearchParams(requests[0].body);
    expect(body.get('channel')).toBe('C123');
    expect(body.get('ts')).toBe('1712345678.123456');
  });

  it('throws on a Slack error and does not retry the write on a 5xx', async () => {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      return new Response('upstream', { status: 503 });
    }) as unknown as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });

    await expect(client.markConversation('C123', '1712345678.123456')).rejects.toThrow();
    expect(attempts).toBe(1);
  });
});

describe('SlackClient.leaveConversation', () => {
  // Slack's conversations.leave returns { ok: false, not_in_channel: true } with
  // NO `error` field when you were already out. request() throws on ok:false, so
  // the wrapper must recover the structured payload and return it as the no-op
  // success Slack intends — not surface it as a failure.
  it('returns the not_in_channel payload as a no-op success when already out', async () => {
    globalThis.fetch = (async (_input, _init) =>
      Response.json({ ok: false, not_in_channel: true })) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });

    const response = await client.leaveConversation('C123');
    expect(response.not_in_channel).toBe(true);
  });

  it('still throws on a genuine leave error (e.g. cant_leave_general)', async () => {
    globalThis.fetch = (async (_input, _init) =>
      Response.json({ ok: false, error: 'cant_leave_general' })) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });

    await expect(client.leaveConversation('C123')).rejects.toThrow('cant_leave_general');
  });

  it('re-throws an error that carries no Slack payload (e.g. a network failure)', async () => {
    globalThis.fetch = (async () => {
      throw new Error('socket hang up');
    }) as unknown as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });

    await expect(client.leaveConversation('C123')).rejects.toThrow('socket hang up');
  });
});

describe('SlackClient request throttling', () => {
  // A fast stand-in for the process-wide limiter: same shape, test-sized numbers.
  const testLimiter = () => new RateLimiter({ maxConcurrent: 2, minIntervalMs: 25 });

  it('paces browser-session requests and caps their concurrency', async () => {
    const starts: number[] = [];
    let inFlight = 0;
    let peakConcurrent = 0;

    globalThis.fetch = (async (_input, _init) => {
      starts.push(Date.now());
      inFlight += 1;
      peakConcurrent = Math.max(peakConcurrent, inFlight);
      // Must outlive the limiter's interval, or requests never overlap and the
      // concurrency assertion below passes vacuously.
      await new Promise((resolve) => setTimeout(resolve, 60));
      inFlight -= 1;
      return Response.json({ ok: true, user: { id: 'U1' } });
    }) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    }, { rateLimiter: testLimiter() });

    await Promise.all(['U1', 'U2', 'U3', 'U4'].map((id) => client.getUserInfo(id)));

    expect(starts).toHaveLength(4);
    expect(peakConcurrent).toBe(2);
    for (let i = 1; i < starts.length; i += 1) {
      // 5ms of slack for platform timer jitter.
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(20);
    }
  });

  it('paces standard-token requests too', async () => {
    const starts: number[] = [];

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-test',
      token_type: 'bot',
    }, { rateLimiter: testLimiter() });

    // The WebClient talks to Slack over the network; swap its transport for a stub
    // so the test exercises the limiter around `standardRequest`, not the SDK.
    (client as unknown as { webClient: { apiCall: (method: string) => Promise<unknown> } }).webClient = {
      apiCall: async () => {
        starts.push(Date.now());
        return { ok: true };
      },
    };

    await Promise.all(['U1', 'U2', 'U3'].map((id) => client.getUserInfo(id)));

    expect(starts).toHaveLength(3);
    for (let i = 1; i < starts.length; i += 1) {
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(20);
    }
  });

  // Slack counts API volume per session, not per client object, so two clients
  // must not be able to double the rate by each holding their own limiter.
  // This leans on the process-wide `slackRateLimiter`, which other tests in this
  // file also touch. Safe because it asserts the gap between its own two calls:
  // whatever advanced the singleton's clock earlier cannot shrink that gap.
  it('shares one limiter across clients when none is injected', async () => {
    const starts: number[] = [];
    globalThis.fetch = (async (_input, _init) => {
      starts.push(Date.now());
      return Response.json({ ok: true, user: { id: 'U1' } });
    }) as typeof fetch;

    const config = {
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    } as const;

    const first = new SlackClient({ ...config });
    const second = new SlackClient({ ...config });

    await Promise.all([first.getUserInfo('U1'), second.getUserInfo('U2')]);

    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(SLACK_MIN_REQUEST_INTERVAL_MS - 5);
  });

  it('releases the slot when a request fails, so later calls still run', async () => {
    let call = 0;
    globalThis.fetch = (async (_input, _init) => {
      call += 1;
      if (call === 1) throw new Error('network down');
      return Response.json({ ok: true, user: { id: 'U2' } });
    }) as typeof fetch;

    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    }, { rateLimiter: new RateLimiter({ maxConcurrent: 1, minIntervalMs: 0 }), retry: { maxRetries: 0 } });

    await expect(client.getUserInfo('U1')).rejects.toThrow('network down');
    await expect(client.getUserInfo('U2')).resolves.toMatchObject({ ok: true });
  });
});

describe('SlackClient request logging', () => {
  const browserConfig = {
    workspace_id: 'T123',
    workspace_name: 'Test Workspace',
    auth_type: 'browser',
    xoxd_token: 'xoxd-AbCdEf%2FGhIjKl%3D%3D',
    xoxc_token: 'xoxc-1234567890-1234567890-abcdef0123456789',
    workspace_url: 'https://example.slack.com',
  } as const;
  const noPacing = () => new RateLimiter({ maxConcurrent: 1, minIntervalMs: 0 });

  let logDir: string;

  afterEach(async () => {
    resetSync();
    await rm(logDir, { recursive: true, force: true });
  });

  async function logTo(): Promise<string> {
    logDir = await mkdtemp(join(tmpdir(), 'slackcli-client-log-'));
    return configureLogging({ level: 'trace', verbose: false, dir: logDir }).logFile!;
  }

  function records(file: string): Array<Record<string, any>> {
    return readFileSync(file, 'utf-8').trim().split('\n').map((line) => JSON.parse(line));
  }

  it('logs a failing browser call with its Slack error and HTTP status, and no credential', async () => {
    const file = await logTo();
    globalThis.fetch = (async (_input, _init) => Response.json({ ok: false, error: 'channel_not_found' })) as typeof fetch;

    const client = new SlackClient({ ...browserConfig }, { rateLimiter: noPacing() });
    await expect(client.postMessage('C123', 'confidential message text')).rejects.toThrow('channel_not_found');

    const text = readFileSync(file, 'utf-8');
    expect(text).not.toContain('xoxc-');
    expect(text).not.toContain('xoxd-');
    expect(text).not.toContain('AbCdEf');
    expect(text).not.toContain('confidential message text');

    const failure = records(file).find((r) => r.level === 'WARN')!;
    expect(failure.properties).toMatchObject({
      method: 'chat.postMessage',
      auth_type: 'browser',
      ok: false,
      http_status: 200,
      slack_error: 'channel_not_found',
      reason: 'channel_not_found',
    });
    expect(typeof failure.properties.duration_ms).toBe('number');
  });

  it('logs the HTTP status of a non-2xx browser response', async () => {
    const file = await logTo();
    globalThis.fetch = (async (_input, _init) => new Response('slow down', { status: 429 })) as typeof fetch;

    const client = new SlackClient({ ...browserConfig }, { rateLimiter: noPacing(), retry: { maxRetries: 0 } });
    await expect(client.getUserInfo('U1')).rejects.toThrow('status: 429');

    const failure = records(file).find((r) => r.level === 'WARN')!;
    expect(failure.properties).toMatchObject({ method: 'users.info', http_status: 429, ok: false, reason: 'HTTP 429' });
    expect(failure.properties.slack_error).toBeUndefined();
    expect(failure.message).toBe('Slack API "users.info" failed: "HTTP 429"');
    expect(failure.message).not.toContain('undefined');
  });

  it('labels a transport failure with no HTTP status as a request error', async () => {
    const file = await logTo();
    globalThis.fetch = (async (_input, _init): Promise<Response> => {
      throw new TypeError('network down');
    }) as typeof fetch;

    const client = new SlackClient({ ...browserConfig }, { rateLimiter: noPacing(), retry: { maxRetries: 0 } });
    await expect(client.getUserInfo('U1')).rejects.toThrow('network down');

    const failure = records(file).find((r) => r.level === 'WARN')!;
    expect(failure.properties).toMatchObject({ method: 'users.info', ok: false, reason: 'request error' });
    expect(failure.properties.http_status).toBeUndefined();
    expect(failure.message).not.toContain('undefined');
  });

  it('logs a successful call at info with its duration, and only param names at trace', async () => {
    const file = await logTo();
    globalThis.fetch = (async (_input, _init) => Response.json({ ok: true, user: { id: 'U1' } })) as typeof fetch;

    const client = new SlackClient({ ...browserConfig }, { rateLimiter: noPacing() });
    await client.getUserInfo('U1');

    const all = records(file);
    const ok = all.find((r) => r.level === 'INFO')!;
    expect(ok.properties).toMatchObject({ method: 'users.info', auth_type: 'browser', ok: true, http_status: 200 });
    expect(typeof ok.properties.duration_ms).toBe('number');
    const trace = all.find((r) => r.level === 'TRACE')!;
    expect(trace.properties.param_names).toEqual(['user']);
    expect(JSON.stringify(trace)).not.toContain('"U1"');
  });

  it('logs the Slack error code of a failing standard-token call', async () => {
    const file = await logTo();
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-1234567890-abcdefghijkl',
      token_type: 'bot',
    }, { rateLimiter: noPacing() });
    (client as unknown as { webClient: { apiCall: () => Promise<unknown> } }).webClient = {
      apiCall: async () => {
        throw Object.assign(new Error('An API error occurred: not_authed'), { data: { ok: false, error: 'not_authed' } });
      },
    };

    await expect(client.testAuth()).rejects.toThrow('not_authed');

    const failure = records(file).find((r) => r.level === 'WARN')!;
    expect(failure.properties).toMatchObject({
      method: 'auth.test',
      auth_type: 'standard',
      ok: false,
      slack_error: 'not_authed',
    });
    expect(readFileSync(file, 'utf-8')).not.toContain('abcdefghijkl');
  });

  it('logs a file upload with its status, size and duration, but not the upload URL or file name', async () => {
    const file = await logTo();
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-upload-log-'));
    const filePath = join(dir, 'secret-plans.txt');
    await Bun.write(filePath, 'Quarterly report');
    globalThis.fetch = (async (_input, _init) => new Response('', { status: 200 })) as typeof fetch;

    try {
      await new TestSlackClient().uploadFileExternal('C123', filePath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const text = readFileSync(file, 'utf-8');
    expect(text).not.toContain('uploads.slack.test');
    expect(text).not.toContain('secret-plans');
    const upload = records(file).find((r) => r.message.startsWith('File upload'))!;
    expect(upload.properties).toMatchObject({ http_status: 200, bytes: 16 });
    expect(typeof upload.properties.duration_ms).toBe('number');
  });

  it('logs each file download hop by host only, never the path or file name', async () => {
    const file = await logTo();
    let call = 0;
    globalThis.fetch = (async (_input, _init) => {
      call += 1;
      if (call === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://downloads.slack-edge.com/F123/secret-plans.pdf?t=xyz' },
        });
      }
      return new Response('bytes', { status: 200 });
    }) as typeof fetch;

    await new TestSlackClient().fetchFile('https://files.slack.com/files-pri/T123-F123/secret-plans.pdf');

    const text = readFileSync(file, 'utf-8');
    expect(text).not.toContain('secret-plans');
    expect(text).not.toContain('files-pri');
    const hops = records(file).filter((r) => r.message.startsWith('File download'));
    expect(hops.map((r) => r.properties)).toEqual([
      expect.objectContaining({ host: 'files.slack.com', http_status: 302, redirects: 0 }),
      expect.objectContaining({ host: 'downloads.slack-edge.com', http_status: 200, redirects: 1 }),
    ]);
  });

  it('routes @slack/web-api warnings into the log but drops its debug output', async () => {
    const file = await logTo();
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-1234567890-abcdefghijkl',
      token_type: 'bot',
    });
    const sdkLogger = (client as unknown as { webClient: { logger: { debug: (m: string) => void; info: (m: string) => void } } })
      .webClient.logger;

    sdkLogger.debug('http request body: {"text":"private words"}');
    sdkLogger.info('API Call failed due to rate limiting. Will retry in 3 seconds.');

    const text = readFileSync(file, 'utf-8');
    expect(text).not.toContain('private words');
    const retry = records(file).find((r) => r.logger === 'slackcli.slack-web-api')!;
    expect(retry.properties.text).toContain('rate limiting');
  });
});

describe('SlackClient identity getters', () => {
  const standard = (token_type: 'bot' | 'user', user_id?: string) =>
    new SlackClient({
      workspace_id: 'T1',
      workspace_name: 'w',
      auth_type: 'standard',
      token: 'xoxb-test',
      token_type,
      ...(user_id ? { user_id } : {}),
    });

  it('exposes the stored user_id, or undefined on a legacy record', () => {
    expect(standard('user', 'U_ME').storedUserId).toBe('U_ME');
    expect(standard('user').storedUserId).toBeUndefined();
  });

  it('reports a bot token only for standard auth with token_type bot', () => {
    expect(standard('bot').isBotToken).toBe(true);
    expect(standard('user').isBotToken).toBe(false);
    const browser = new SlackClient({
      workspace_id: 'T1',
      workspace_name: 'w',
      workspace_url: 'https://w.slack.com',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      user_id: 'U_ME',
    });
    expect(browser.isBotToken).toBe(false);
    expect(browser.storedUserId).toBe('U_ME');
  });
});

describe('SlackClient dry-run helpers (#328)', () => {
  const standard = (profile?: string) => new SlackClient({
    workspace_id: 'T1',
    workspace_name: 'Acme Corp',
    auth_type: 'standard',
    token: 'xoxb-test',
    token_type: 'bot',
    ...(profile ? { profile } : {}),
  });
  const browser = new SlackClient({
    workspace_id: 'T2',
    workspace_name: 'Acme Browser',
    workspace_url: 'https://acme.slack.com',
    auth_type: 'browser',
    xoxd_token: 'xoxd-test',
    xoxc_token: 'xoxc-test',
    profile: 'work',
  });

  it('names the workspace and profile, falling back to the workspace ID, and never a token', () => {
    expect(standard('acme').workspaceIdentity).toEqual({ name: 'Acme Corp', id: 'T1', profile: 'acme' });
    expect(standard().workspaceIdentity).toEqual({ name: 'Acme Corp', id: 'T1', profile: 'T1' });
    expect(browser.workspaceIdentity).toEqual({ name: 'Acme Browser', id: 'T2', profile: 'work' });
    expect(JSON.stringify(browser.workspaceIdentity)).not.toContain('xox');
  });

  it('refuses a browser-only call on an app token with the error the call itself throws', async () => {
    expect(() => standard().requireBrowserAuth(DRAFT_CREATE_AUTH_MESSAGE)).toThrow(UnsupportedAuthTypeError);
    expect(() => standard().requireBrowserAuth(DRAFT_CREATE_AUTH_MESSAGE)).toThrow(DRAFT_CREATE_AUTH_MESSAGE);
    expect(() => browser.requireBrowserAuth(DRAFT_CREATE_AUTH_MESSAGE)).not.toThrow();
    // Same class and message as the real call, so a dry run fails identically.
    await expect(standard().createDraft('C1', 'hi')).rejects.toThrow(DRAFT_CREATE_AUTH_MESSAGE);
  });

  it('checks an upload file without calling Slack', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-check-'));
    try {
      const filePath = join(dir, 'report.txt');
      await Bun.write(filePath, 'Quarterly report');
      expect(await checkUploadFile(filePath)).toEqual({ filename: 'report.txt', size: 16 });

      const empty = join(dir, 'empty.txt');
      await Bun.write(empty, '');
      await expect(checkUploadFile(empty)).rejects.toThrow(`Cannot upload empty file: ${empty}`);
      await expect(checkUploadFile(dir)).rejects.toThrow(`Cannot upload non-file path: ${dir}`);
      await expect(checkUploadFile(join(dir, 'missing.txt'))).rejects.toBeInstanceOf(InvalidInputError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('SlackClient browser-auth retry', () => {
  const browserConfig = {
    workspace_id: 'T123',
    workspace_name: 'Test Workspace',
    auth_type: 'browser',
    xoxd_token: 'xoxd-test',
    xoxc_token: 'xoxc-test',
    workspace_url: 'https://example.slack.com',
  } as const;

  type Step = Response | Error | (() => Promise<Response>);

  // Replays `steps` one per fetch, recording the Slack method each hit.
  function scriptFetch(steps: Step[]): string[] {
    const methods: string[] = [];
    globalThis.fetch = (async (input, _init) => {
      methods.push(String(input).split('/api/')[1]!);
      const step = steps.shift();
      if (!step) throw new Error('fetch called more often than scripted');
      if (step instanceof Error) throw step;
      return typeof step === 'function' ? step() : step;
    }) as typeof fetch;
    return methods;
  }

  const tooMany = (retryAfter?: string) =>
    new Response('slow down', { status: 429, headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter } });

  // Records every wait instead of sleeping.
  function client(options: { retry?: Record<string, number>; limiter?: RateLimiter } = {}) {
    const waits: number[] = [];
    const c = new SlackClient({ ...browserConfig }, {
      rateLimiter: options.limiter ?? new RateLimiter({ maxConcurrent: 2, minIntervalMs: 0 }),
      sleep: async (ms) => { waits.push(ms); },
      retry: { random: () => 0.5, ...options.retry },
    });
    return { c, waits };
  }

  it('retries a read after a 429, waiting Retry-After seconds', async () => {
    const methods = scriptFetch([tooMany('7'), Response.json({ ok: true, messages: [] })]);
    const { c, waits } = client();

    await expect(c.getConversationHistory('C123')).resolves.toMatchObject({ ok: true });
    expect(methods).toEqual(['conversations.history', 'conversations.history']);
    expect(waits).toEqual([7000]);
  });

  it('retries a write after a 429 — Slack rejected it, so it cannot post twice', async () => {
    const methods = scriptFetch([tooMany('2'), Response.json({ ok: true, ts: '1.2' })]);
    const { c, waits } = client();

    await expect(c.postMessage('C123', 'hello')).resolves.toMatchObject({ ok: true });
    expect(methods).toEqual(['chat.postMessage', 'chat.postMessage']);
    expect(waits).toEqual([2000]);
  });

  it('still retries a 429 whose body stream errors mid-read', async () => {
    const brokenBody = () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error('ECONNRESET mid-body')); },
    }), { status: 429, headers: { 'Retry-After': '1' } });
    const methods = scriptFetch([brokenBody(), brokenBody()]);
    const { c, waits } = client({ retry: { maxRetries: 1 } });

    const error = await c.testAuth().catch((e) => e);
    expect(error).toBeInstanceOf(SlackTransportError);
    expect(error.message).toBe('Slack API error: HTTP error! status: 429');
    expect(methods).toHaveLength(2);
    expect(waits).toEqual([1000]);
  });

  it('backs off exponentially on a 429 with no or an unusable Retry-After, never 0', async () => {
    scriptFetch([tooMany(), tooMany('0'), tooMany('Wed, 21 Oct 2015 07:28:00 GMT'), Response.json({ ok: true })]);
    const { c, waits } = client();

    await expect(c.testAuth()).resolves.toMatchObject({ ok: true });
    // base 1000ms doubling, at 75% with random() = 0.5
    expect(waits).toEqual([750, 1500, 3000]);
  });

  it('caps a single wait at maxWaitMs', async () => {
    scriptFetch([tooMany('3600'), Response.json({ ok: true })]);
    const { c, waits } = client();

    await c.testAuth();
    expect(waits).toEqual([60_000]);
  });

  it('gives up after maxRetries and throws the last error unchanged', async () => {
    const methods = scriptFetch([tooMany('1'), tooMany('1'), tooMany('1'), tooMany('1'), tooMany('1')]);
    const { c, waits } = client();

    const error = await c.testAuth().catch((e) => e);
    expect(error).toBeInstanceOf(SlackTransportError);
    expect(error.message).toBe('Slack API error: HTTP error! status: 429');
    expect(error.httpStatus).toBe(429);
    expect(methods).toHaveLength(4);
    expect(waits).toEqual([1000, 1000, 1000]);
  });

  it('stops before a wait would overrun maxTotalWaitMs', async () => {
    const methods = scriptFetch([tooMany('50'), tooMany('50'), tooMany('50'), Response.json({ ok: true })]);
    const { c, waits } = client();

    await expect(c.testAuth()).rejects.toThrow('status: 429');
    // 50s + 50s fits in 120s; a third 50s would not.
    expect(waits).toEqual([50_000, 50_000]);
    expect(methods).toHaveLength(3);
  });

  it('retries a read on a 5xx with backoff', async () => {
    const methods = scriptFetch([new Response('oops', { status: 503 }), Response.json({ ok: true, user: { id: 'U1' } })]);
    const { c, waits } = client();

    await expect(c.getUserInfo('U1')).resolves.toMatchObject({ ok: true });
    expect(methods).toHaveLength(2);
    expect(waits).toEqual([750]);
  });

  it('retries a read on a network error', async () => {
    const methods = scriptFetch([new TypeError('network down'), Response.json({ ok: true, user: { id: 'U1' } })]);
    const { c } = client();

    await expect(c.getUserInfo('U1')).resolves.toMatchObject({ ok: true });
    expect(methods).toHaveLength(2);
  });

  it('never retries a write on a 5xx — it may already have been applied', async () => {
    const methods = scriptFetch([new Response('oops', { status: 502 }), Response.json({ ok: true })]);
    const { c, waits } = client();

    await expect(c.postMessage('C123', 'hello')).rejects.toThrow('status: 502');
    expect(methods).toEqual(['chat.postMessage']);
    expect(waits).toEqual([]);
  });

  it('never retries a write on a network error', async () => {
    const methods = scriptFetch([new TypeError('network down'), Response.json({ ok: true })]);
    const { c, waits } = client();

    await expect(c.postMessage('C123', 'hello')).rejects.toThrow('Slack API error: network down');
    expect(methods).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('never retries a Slack ok:false error, and keeps its slackData', async () => {
    const methods = scriptFetch([Response.json({ ok: false, error: 'ratelimited' }), Response.json({ ok: true })]);
    const { c, waits } = client();

    const error = await c.getUserInfo('U1').catch((e) => e);
    expect(error.message).toBe('Slack API error: ratelimited');
    expect(error.slackData).toEqual({ ok: false, error: 'ratelimited' });
    expect(methods).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('does not retry an unparseable 200 body', async () => {
    const methods = scriptFetch([new Response('<html>', { status: 200 }), Response.json({ ok: true })]);
    const { c } = client();

    await expect(c.getUserInfo('U1')).rejects.toThrow('Slack API error:');
    expect(methods).toHaveLength(1);
  });

  it('leaves standard-token calls to @slack/web-api', async () => {
    const waits: number[] = [];
    const c = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-test',
      token_type: 'bot',
    }, {
      rateLimiter: new RateLimiter({ maxConcurrent: 1, minIntervalMs: 0 }),
      sleep: async (ms) => { waits.push(ms); },
    });
    let calls = 0;
    (c as unknown as { webClient: { apiCall: () => Promise<unknown> } }).webClient = {
      apiCall: async () => {
        calls += 1;
        throw Object.assign(new Error('An HTTP protocol error occurred: statusCode = 503'), { statusCode: 503 });
      },
    };

    await expect(c.getUserInfo('U1')).rejects.toThrow('statusCode = 503');
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it('releases its limiter slot while waiting, so other calls keep flowing', async () => {
    const order: string[] = [];
    let fetchedU1 = 0;
    globalThis.fetch = (async (_input, init) => {
      const user = new URLSearchParams(String(init?.body)).get('user');
      order.push(`fetch ${user}`);
      if (user === 'U1' && ++fetchedU1 === 1) return tooMany('30');
      return Response.json({ ok: true, user: { id: user } });
    }) as typeof fetch;

    let releaseWait!: () => void;
    let waitStarted!: () => void;
    const waiting = new Promise<void>((resolve) => { waitStarted = resolve; });
    const c = new SlackClient({ ...browserConfig }, {
      rateLimiter: new RateLimiter({ maxConcurrent: 1, minIntervalMs: 0 }),
      sleep: () => new Promise<void>((resolve) => {
        order.push('wait');
        releaseWait = resolve;
        waitStarted();
      }),
    });

    const first = c.getUserInfo('U1');
    await waiting;
    // Issued only once U1 is sitting out its Retry-After. Had U1 kept the only
    // slot through the wait, this call could not start until the wait ended.
    const second = c.getUserInfo('U2');
    const outcome = await Promise.race([
      second.then(() => 'U2 done'),
      new Promise((resolve) => setTimeout(() => resolve('U2 blocked'), 500)),
    ]);
    expect(outcome).toBe('U2 done');
    releaseWait();
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(['fetch U1', 'wait', 'fetch U2', 'fetch U1']);
  });
});

describe('SlackClient retry logging', () => {
  let logDir: string;

  afterEach(async () => {
    resetSync();
    await rm(logDir, { recursive: true, force: true });
  });

  it('logs each retry with method, attempt, wait and status, and no params', async () => {
    logDir = await mkdtemp(join(tmpdir(), 'slackcli-retry-log-'));
    const file = configureLogging({ level: 'trace', verbose: false, dir: logDir }).logFile!;
    let call = 0;
    globalThis.fetch = (async (_input, _init) => {
      call += 1;
      return call === 1
        ? new Response('slow down', { status: 429, headers: { 'Retry-After': '3' } })
        : Response.json({ ok: true, ts: '1.2' });
    }) as typeof fetch;

    const c = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    }, { rateLimiter: new RateLimiter({ maxConcurrent: 1, minIntervalMs: 0 }), sleep: async () => {} });
    await c.postMessage('C123', 'confidential message text');

    const text = readFileSync(file, 'utf-8');
    expect(text).not.toContain('confidential message text');
    const all = text.trim().split('\n').map((line) => JSON.parse(line));
    const retry = all.find((r) => r.message.includes('retrying'))!;
    expect(Object.keys(retry.properties)).not.toContain('text');
    expect(retry.properties).toMatchObject({
      method: 'chat.postMessage',
      auth_type: 'browser',
      attempt: 1,
      wait_ms: 3000,
      http_status: 429,
    });
    const ok = all.find((r) => r.level === 'INFO' && r.properties.ok === true)!;
    expect(ok.properties.attempt).toBe(2);
  });
});

// Slack refusing the credentials must read the same whichever transport the
// profile uses: the profile, Slack's code, what it means and how to fix it.
describe('SlackClient authentication failures', () => {
  const noPacing = () => new RateLimiter({ minIntervalMs: 0, maxConcurrent: 8 });

  function browserClient(overrides: Record<string, unknown> = {}): SlackClient {
    return new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Acme Corp',
      auth_type: 'browser',
      xoxd_token: 'xoxd-secretcookie',
      xoxc_token: 'xoxc-secrettoken',
      workspace_url: 'https://acme.slack.com',
      ...overrides,
    } as ConstructorParameters<typeof SlackClient>[0], { rateLimiter: noPacing(), retry: { maxRetries: 0 } });
  }

  function standardClient(payload: Record<string, unknown>, overrides: Record<string, unknown> = {}): SlackClient {
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Acme Corp',
      auth_type: 'standard',
      token: 'xoxb-1234567890-secrettoken',
      token_type: 'bot',
      ...overrides,
    } as ConstructorParameters<typeof SlackClient>[0], { rateLimiter: noPacing() });
    (client as unknown as { webClient: { apiCall: () => Promise<unknown> } }).webClient = {
      apiCall: async () => {
        throw Object.assign(new Error(`An API error occurred: ${payload.error}`), { data: payload });
      },
    };
    return client;
  }

  function slackReplies(payload: Record<string, unknown>): { calls: number } {
    const seen = { calls: 0 };
    globalThis.fetch = (async () => {
      seen.calls += 1;
      return new Response(JSON.stringify(payload), { status: 200 });
    }) as unknown as typeof fetch;
    return seen;
  }

  it.each([...AUTH_ERROR_CODES])('explains %s on the browser path', async (code) => {
    const payload = { ok: false, error: code };
    slackReplies(payload);

    const error = await browserClient().getUserInfo('U1').catch((err) => err);

    expect(error).toBeInstanceOf(SlackAuthError);
    expect(error.code).toBe(code);
    expect(error.slackData).toEqual(payload);
    const lines = error.message.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(`Authentication failed for profile "T123" (Acme Corp, browser auth): ${code}`);
    expect(lines[1]).toBe(`   ${error.meaning}`);
    expect(lines[2]).toBe(`   To fix: ${error.fix}`);
  });

  it.each([...AUTH_ERROR_CODES])('explains %s on the standard path', async (code) => {
    const payload = { ok: false, error: code };

    const error = await standardClient(payload).getUserInfo('U1').catch((err) => err);

    expect(error).toBeInstanceOf(SlackAuthError);
    expect(error.code).toBe(code);
    expect(error.slackData).toEqual(payload);
    const lines = error.message.split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(`Authentication failed for profile "T123" (Acme Corp, standard auth): ${code}`);
    expect(lines[1]).toBe(`   ${error.meaning}`);
    expect(lines[2]).toBe(`   To fix: ${error.fix}`);
  });

  it('points a browser profile at login-auto with its stored URL', async () => {
    slackReplies({ ok: false, error: 'invalid_auth' });
    const error = await browserClient().testAuth().catch((err) => err);
    expect(error.fix).toBe('slackcli auth login-auto --workspace-url https://acme.slack.com');
  });

  it('points a standard profile at auth login', async () => {
    const error = await standardClient({ ok: false, error: 'invalid_auth' }).testAuth().catch((err) => err);
    expect(error.fix).toBe('slackcli auth login --token <token> --workspace-name <name>');
  });

  it('tells an inactive account that logging in again will not help, on both paths', async () => {
    const payload = { ok: false, error: 'account_inactive' };
    slackReplies(payload);
    const errors = [
      await browserClient().testAuth().catch((err) => err),
      await standardClient(payload).testAuth().catch((err) => err),
    ];
    for (const error of errors) {
      expect(error.message).toContain('To fix: logging in again will not help; contact a workspace admin.');
      expect(error.message).not.toContain('slackcli auth login');
    }
  });

  it('names the profile by its profile name when it has one', async () => {
    slackReplies({ ok: false, error: 'token_revoked' });
    const fromBrowser = await browserClient({ profile: 'acme-me' }).testAuth().catch((err) => err);
    const fromStandard = await standardClient({ ok: false, error: 'token_revoked' }, { profile: 'acme-bot' })
      .testAuth().catch((err) => err);
    expect(fromBrowser.message).toStartWith('Authentication failed for profile "acme-me" (Acme Corp, browser auth): token_revoked');
    expect(fromStandard.message).toStartWith('Authentication failed for profile "acme-bot" (Acme Corp, standard auth): token_revoked');
  });

  it('never puts a credential in the message', async () => {
    slackReplies({ ok: false, error: 'invalid_auth' });
    const errors = [
      await browserClient().testAuth().catch((err) => err),
      await standardClient({ ok: false, error: 'invalid_auth' }).testAuth().catch((err) => err),
    ];
    for (const error of errors) {
      expect(error.message).not.toContain('secret');
      expect(error.message).not.toContain('xox');
    }
  });

  it('does not retry an authentication failure', async () => {
    const seen = slackReplies({ ok: false, error: 'invalid_auth' });
    const waits: number[] = [];
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Acme Corp',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://acme.slack.com',
    }, { rateLimiter: noPacing(), sleep: async (ms) => { waits.push(ms); } });

    await expect(client.getUserInfo('U1')).rejects.toBeInstanceOf(SlackAuthError);
    expect(seen.calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it.each(['channel_not_found', 'enterprise_is_restricted', 'missing_scope'])(
    'leaves the non-auth code %s unchanged on both paths',
    async (code) => {
      const payload = { ok: false, error: code };
      slackReplies(payload);
      const errors = [
        await browserClient().getUserInfo('U1').catch((err) => err),
        await standardClient(payload).getUserInfo('U1').catch((err) => err),
      ];
      expect(errors[0].message).toBe(`Slack API error: ${code}`);
      expect(errors[1].message).toBe(`Slack API error: An API error occurred: ${code}`);
      for (const error of errors) {
        expect(error).not.toBeInstanceOf(SlackAuthError);
        expect(error.slackData).toEqual(payload);
      }
    },
  );

  it('still lets leaveConversation read not_in_channel from an ok:false payload with no error code', async () => {
    slackReplies({ ok: false, not_in_channel: true });
    expect(await browserClient().leaveConversation('C1')).toEqual({ ok: false, not_in_channel: true });
  });
});

// `auth whoami` has to tell "Slack could not be reached" from "Slack refused"
// on both auth types, so the SDK's transport failures carry the same type the
// browser path throws.
describe('SlackClient standard-path transport failures', () => {
  const noPacing = () => new RateLimiter({ minIntervalMs: 0, maxConcurrent: 8 });
  const config = {
    workspace_id: 'T123',
    workspace_name: 'Acme Corp',
    auth_type: 'standard',
    token: 'xoxb-test',
    token_type: 'bot',
  } as const;

  function failingWith(sdkError: Error): SlackClient {
    const client = new SlackClient(config, { rateLimiter: noPacing() });
    (client as unknown as { webClient: { apiCall: () => Promise<unknown> } }).webClient = {
      apiCall: async () => { throw sdkError; },
    };
    return client;
  }

  it('reports a request that got no response as a network transport error', async () => {
    const sdkError = Object.assign(new Error('A request error occurred: ECONNREFUSED'), {
      code: 'slack_webapi_request_error',
    });
    const error = await failingWith(sdkError).testAuth().catch((err) => err);
    expect(error).toBeInstanceOf(SlackTransportError);
    expect(error.networkError).toBe(true);
    expect(error.httpStatus).toBeUndefined();
    expect(error.message).toBe('Slack API error: A request error occurred: ECONNREFUSED');
  });

  it('reports a non-2xx response as a transport error with its status', async () => {
    const sdkError = Object.assign(new Error('An HTTP protocol error occurred: statusCode = 503'), {
      code: 'slack_webapi_http_error',
      statusCode: 503,
    });
    const error = await failingWith(sdkError).testAuth().catch((err) => err);
    expect(error).toBeInstanceOf(SlackTransportError);
    expect(error.networkError).toBe(false);
    expect(error.httpStatus).toBe(503);
  });

  it.each([401, 403])('does not mark a standard-token HTTP %p as a rejected browser session (#574)', async (status) => {
    const sdkError = Object.assign(new Error(`An HTTP protocol error occurred: statusCode = ${status}`), {
      code: 'slack_webapi_http_error',
      statusCode: status,
    });
    const error = await failingWith(sdkError).testAuth().catch((err) => err);
    expect(error).toBeInstanceOf(SlackTransportError);
    expect(error.httpStatus).toBe(status);
    expect(error.sessionRejected).toBe(false);
    expect(error.hint).toBeUndefined();
  });

  it('reports a rate-limited call as a transport error with status 429 and the wait', async () => {
    const sdkError = Object.assign(new Error('A rate-limit has been reached, you may retry this request in 30 seconds'), {
      code: 'slack_webapi_rate_limited_error',
      retryAfter: 30,
    });
    const error = await failingWith(sdkError).testAuth().catch((err) => err);
    expect(error).toBeInstanceOf(SlackTransportError);
    expect(error.httpStatus).toBe(429);
    expect(error.retryAfterMs).toBe(30_000);
    expect(error.networkError).toBe(false);
  });

  it('leaves a Slack ok:false answer as a plain error carrying the payload', async () => {
    const payload = { ok: false, error: 'missing_scope' };
    const sdkError = Object.assign(new Error('An API error occurred: missing_scope'), {
      code: 'slack_webapi_platform_error',
      data: payload,
    });
    const error = await failingWith(sdkError).testAuth().catch((err) => err);
    expect(error).not.toBeInstanceOf(SlackTransportError);
    expect(error.slackData).toEqual(payload);
  });

  it('still reports refused credentials as a SlackAuthError', async () => {
    const sdkError = Object.assign(new Error('An API error occurred: invalid_auth'), {
      code: 'slack_webapi_platform_error',
      data: { ok: false, error: 'invalid_auth' },
    });
    await expect(failingWith(sdkError).testAuth()).rejects.toBeInstanceOf(SlackAuthError);
  });

  type SdkInternals = { retryConfig: { retries?: number }; rejectRateLimitedCalls: boolean };
  const sdk = (client: SlackClient) => (client as unknown as { webClient: SdkInternals }).webClient;
  const sdkRetryConfig = (client: SlackClient) => sdk(client).retryConfig;

  it('fails a 429 at once only when the SDK retries are capped', () => {
    expect(sdk(new SlackClient(config, { sdkRetries: 3 })).rejectRateLimitedCalls).toBe(true);
    // Every other command keeps the SDK's wait-and-retry on a 429.
    expect(sdk(new SlackClient(config)).rejectRateLimitedCalls).toBe(false);
  });

  it('caps the SDK retries only when asked to', () => {
    expect(sdkRetryConfig(new SlackClient(config, { sdkRetries: 3 }))).toEqual({ retries: 3 });
    expect(sdkRetryConfig(new SlackClient(config, { sdkRetries: 0 }))).toEqual({ retries: 0 });
    // The SDK default (ten retries) stays in place for every other command.
    expect(sdkRetryConfig(new SlackClient(config)).retries).toBe(10);
  });
});

describe('SlackClient.listSavedItems (#438)', () => {
  function clientFor(authType: 'browser' | 'standard'): { client: SlackClient; request: ReturnType<typeof spyOn> } {
    const client = new SlackClient(authType === 'browser'
      ? {
        workspace_id: 'T123',
        workspace_name: 'Test Workspace',
        auth_type: 'browser',
        xoxd_token: 'xoxd-test',
        xoxc_token: 'xoxc-test',
        workspace_url: 'https://example.slack.com',
      }
      : { workspace_id: 'T123', workspace_name: 'Test Workspace', auth_type: 'standard', token: 'xoxb-test', token_type: 'bot' });
    const request = spyOn(client, 'request').mockResolvedValue({ ok: true });
    return { client, request };
  }

  it('sends the page size to saved.list as limit, since Slack ignores count', async () => {
    const { client, request } = clientFor('browser');
    await client.listSavedItems({ count: 20, cursor: 'abc' });
    expect(request).toHaveBeenCalledWith('saved.list', { limit: 20, cursor: 'abc' });
  });

  it('caps limit at 50, above which saved.list answers invalid_arguments', async () => {
    const { client, request } = clientFor('browser');
    await client.listSavedItems({ count: 100 });
    expect(request).toHaveBeenCalledWith('saved.list', { limit: 50 });
  });

  it('passes the view filter to saved.list', async () => {
    const { client, request } = clientFor('browser');
    await client.listSavedItems({ count: 50, filter: 'completed' });
    expect(request).toHaveBeenCalledWith('saved.list', { limit: 50, filter: 'completed' });
  });

  it('sends no filter or page size when none is given', async () => {
    const { client, request } = clientFor('browser');
    await client.listSavedItems();
    expect(request).toHaveBeenCalledWith('saved.list', {});
  });

  it('keeps count and drops the filter for stars.list', async () => {
    const { client, request } = clientFor('standard');
    await client.listSavedItems({ count: 100, cursor: 'abc', filter: 'completed' });
    expect(request).toHaveBeenCalledWith('stars.list', { count: 100, cursor: 'abc' });
  });
});

describe('SlackClient.lookupUserByEmail', () => {
  it('calls users.lookupByEmail with the address, through request()', async () => {
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });
    const request = spyOn(client, 'request').mockResolvedValue({ ok: true, user: { id: 'U1' } });

    await expect(client.lookupUserByEmail('alice@example.com')).resolves.toEqual({ ok: true, user: { id: 'U1' } });
    expect(request).toHaveBeenCalledWith('users.lookupByEmail', { email: 'alice@example.com' });
  });

  it('is a read method, so a 5xx or network failure is retried', () => {
    expect(isReadMethod('users.lookupByEmail')).toBe(true);
  });
});

describe('SlackClient scheduled messages (#379)', () => {
  type Call = { method: string; params: Record<string, unknown> };

  // A standard-auth client whose transport is replaced by canned answers.
  function standardClient(answers: unknown[] = [{ ok: true }]): { client: SlackClient; calls: Call[] } {
    const client = new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'standard',
      token: 'xoxb-test',
      token_type: 'bot',
    });
    const calls: Call[] = [];
    let next = 0;
    spyOn(client, 'request').mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      const answer = answers[Math.min(next, answers.length - 1)];
      next += 1;
      return answer;
    });
    return { client, calls };
  }

  const pending = (id: string, postAt: number, extra: Record<string, unknown> = {}) => ({
    id,
    channel_id: 'C123',
    post_at: postAt,
    date_created: 1791000000,
    text: `text of ${id}`,
    ...extra,
  });

  it('schedules with channel, text and post_at, adding thread_ts and blocks only when given', async () => {
    const { client, calls } = standardClient([{ ok: true, scheduled_message_id: 'Q1', post_at: 1791791400 }]);
    const blocks = [{ type: 'divider' }];

    const response = await client.scheduleMessage('C123', 'Standup', 1791791400);
    await client.scheduleMessage('C123', 'Standup', 1791791400, { thread_ts: '1712345678.000100', blocks });

    expect(response).toEqual({ ok: true, scheduled_message_id: 'Q1', post_at: 1791791400 });
    expect(calls).toEqual([
      { method: 'chat.scheduleMessage', params: { channel: 'C123', text: 'Standup', post_at: 1791791400 } },
      {
        method: 'chat.scheduleMessage',
        params: { channel: 'C123', text: 'Standup', post_at: 1791791400, thread_ts: '1712345678.000100', blocks },
      },
    ]);
  });

  it('lists one page with no channel filter and maps Slack\'s fields to the reported ones', async () => {
    const { client, calls } = standardClient([{
      ok: true,
      scheduled_messages: [pending('Q2', 1791800000), pending('Q1', 1791791400)],
      response_metadata: { next_cursor: '' },
    }]);

    const found = await client.listScheduledMessages();

    expect(calls).toEqual([{ method: 'chat.scheduledMessages.list', params: { limit: 100 } }]);
    // Soonest first, whatever order Slack answered in.
    expect(found).toEqual([
      { scheduled_message_id: 'Q1', channel_id: 'C123', post_at: 1791791400, date_created: 1791000000, text: 'text of Q1' },
      { scheduled_message_id: 'Q2', channel_id: 'C123', post_at: 1791800000, date_created: 1791000000, text: 'text of Q2' },
    ]);
  });

  it('follows cursors to the end and passes the channel filter on every page', async () => {
    const { client, calls } = standardClient([
      { ok: true, scheduled_messages: [pending('Q3', 30)], response_metadata: { next_cursor: 'c1' } },
      { ok: true, scheduled_messages: [pending('Q1', 10)], response_metadata: { next_cursor: 'c2' } },
      { ok: true, scheduled_messages: [pending('Q2', 20)] },
    ]);

    const found = await client.listScheduledMessages({ channel: 'C123' });

    expect(calls.map((call) => call.params)).toEqual([
      { limit: 100, channel: 'C123' },
      { limit: 100, channel: 'C123', cursor: 'c1' },
      { limit: 100, channel: 'C123', cursor: 'c2' },
    ]);
    expect(found.map((message) => message.scheduled_message_id)).toEqual(['Q1', 'Q2', 'Q3']);
  });

  it('reads every page before applying the limit, so the soonest ones win wherever they are', async () => {
    const { client, calls } = standardClient([
      { ok: true, scheduled_messages: [pending('Q4', 40), pending('Q5', 50)], response_metadata: { next_cursor: 'c1' } },
      { ok: true, scheduled_messages: [pending('Q3', 30), pending('Q2', 20)], response_metadata: { next_cursor: 'c2' } },
      { ok: true, scheduled_messages: [pending('Q1', 10)] },
    ]);

    const found = await client.listScheduledMessages({ limit: 3 });

    // The first page alone already holds two; stopping there would miss Q1-Q3.
    expect(calls).toHaveLength(3);
    expect(found.map((message) => message.scheduled_message_id)).toEqual(['Q1', 'Q2', 'Q3']);
  });

  it('returns everything when the limit is larger than what is pending', async () => {
    const { client } = standardClient([{ ok: true, scheduled_messages: [pending('Q2', 20), pending('Q1', 10)] }]);
    const found = await client.listScheduledMessages({ limit: 100 });
    expect(found.map((message) => message.scheduled_message_id)).toEqual(['Q1', 'Q2']);
  });

  it('stops on a cursor that repeats instead of looping', async () => {
    const { client, calls } = standardClient([
      { ok: true, scheduled_messages: [pending('Q1', 10)], response_metadata: { next_cursor: 'same' } },
      { ok: true, scheduled_messages: [pending('Q2', 20)], response_metadata: { next_cursor: 'same' } },
    ]);

    const found = await client.listScheduledMessages();

    expect(calls).toHaveLength(2);
    expect(found).toHaveLength(2);
  });

  it('gives up after 100 pages of a cursor that never ends', async () => {
    let page = 0;
    const { client } = standardClient();
    const request = spyOn(client, 'request').mockImplementation(async () => {
      page += 1;
      return { ok: true, scheduled_messages: [], response_metadata: { next_cursor: `c${page}` } };
    });

    expect(await client.listScheduledMessages()).toEqual([]);
    expect(request).toHaveBeenCalledTimes(100);
  });

  it('returns an empty list for an answer with no scheduled_messages', async () => {
    const { client } = standardClient([{ ok: true }]);
    expect(await client.listScheduledMessages()).toEqual([]);
  });

  it('leaves out an entry it could not show or cancel, and keeps the rest', async () => {
    const { client } = standardClient([{
      ok: true,
      scheduled_messages: [
        pending('Q1', 10),
        { channel_id: 'C123', post_at: 20 },
        pending('', 30),
        pending('Q4', 40, { channel_id: undefined }),
        pending('Q5', 50, { post_at: 'soon' }),
        null,
        pending('Q7', 70, { text: undefined, date_created: undefined }),
      ],
    }]);

    expect(await client.listScheduledMessages()).toEqual([
      { scheduled_message_id: 'Q1', channel_id: 'C123', post_at: 10, date_created: 1791000000, text: 'text of Q1' },
      { scheduled_message_id: 'Q7', channel_id: 'C123', post_at: 70, date_created: 0, text: '' },
    ]);
    expect(toScheduledMessageSummary({})).toBeUndefined();
    expect(toScheduledMessageSummary({ id: 'Q1', channel_id: 'C1', post_at: Number.NaN })).toBeUndefined();
  });

  it('logs the unusable entries once per page, as a count and nothing else', async () => {
    const logDir = await mkdtemp(join(tmpdir(), 'slackcli-scheduled-log-'));
    try {
      const file = configureLogging({ level: 'trace', verbose: false, dir: logDir }).logFile!;
      const { client, calls } = standardClient([
        {
          ok: true,
          scheduled_messages: [pending('', 10, { text: 'confidential draft' }), null, pending('Q1', 20)],
          response_metadata: { next_cursor: 'c1' },
        },
        { ok: true, scheduled_messages: [pending('Q2', 30)], response_metadata: { next_cursor: 'c2' } },
        { ok: true, scheduled_messages: [pending('Q3', 40, { channel_id: undefined })] },
      ]);

      const found = await client.listScheduledMessages();

      expect(found.map((message) => message.scheduled_message_id)).toEqual(['Q1', 'Q2']);
      // Strict: no `channel` or `cursor` key at all when there is none to send.
      expect(calls.map((call) => call.params)).toStrictEqual([
        { limit: 100 },
        { limit: 100, cursor: 'c1' },
        { limit: 100, cursor: 'c2' },
      ]);
      const text = readFileSync(file, 'utf-8');
      expect(text).not.toContain('confidential draft');
      const warnings = text.trim().split('\n').map((line) => JSON.parse(line))
        .filter((record) => record.message.includes('unusable entries'));
      // A page with nothing to skip logs nothing.
      expect(warnings.map((record) => record.properties.skipped)).toEqual([2, 1]);
      expect(warnings.map((record) => record.level)).toEqual(['WARN', 'WARN']);
      for (const record of warnings) expect(Object.keys(record.properties).sort()).toEqual(['run_id', 'skipped']);
    } finally {
      resetSync();
      await rm(logDir, { recursive: true, force: true });
    }
  });

  it('cancels by channel and scheduled message ID', async () => {
    const { client, calls } = standardClient();

    await client.deleteScheduledMessage('C123', 'Q1');

    expect(calls).toEqual([{
      method: 'chat.deleteScheduledMessage',
      params: { channel: 'C123', scheduled_message_id: 'Q1' },
    }]);
  });

  it('treats only the list call as safe to repeat', () => {
    expect(isReadMethod('chat.scheduledMessages.list')).toBe(true);
    expect(isReadMethod('chat.scheduleMessage')).toBe(false);
    expect(isReadMethod('chat.deleteScheduledMessage')).toBe(false);
  });

  it('refuses all three on browser session tokens before making a request', async () => {
    const browser = new TestSlackClient();

    expect(() => browser.requireStandardAuth(SCHEDULED_MESSAGES_AUTH_MESSAGE)).toThrow(UnsupportedAuthTypeError);
    await expect(browser.scheduleMessage('C123', 'hi', 1791791400)).rejects.toThrow(UnsupportedAuthTypeError);
    await expect(browser.listScheduledMessages()).rejects.toThrow(SCHEDULED_MESSAGES_AUTH_MESSAGE);
    await expect(browser.deleteScheduledMessage('C123', 'Q1')).rejects.toThrow(SCHEDULED_MESSAGES_AUTH_MESSAGE);
    expect(browser.calls).toEqual([]);
    // The refusal names the token type that does work.
    expect(SCHEDULED_MESSAGES_AUTH_MESSAGE).toContain('standard Slack app token (xoxb or xoxp)');
  });

  it('lets a standard token through the guard', () => {
    expect(() => standardClient().client.requireStandardAuth(SCHEDULED_MESSAGES_AUTH_MESSAGE)).not.toThrow();
  });
});

describe('SlackClient emoji writes go through request() (maintainer feedback)', () => {
  function browserClient() {
    return new SlackClient({
      workspace_id: 'T123',
      workspace_name: 'Test Workspace',
      auth_type: 'browser',
      xoxd_token: 'xoxd-test',
      xoxc_token: 'xoxc-test',
      workspace_url: 'https://example.slack.com',
    });
  }

  afterEach(() => { /* each test restores its own fetch spy in finally */ });

  it('emoji.add with an image sends multipart/form-data with the browser cookie', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-emoji-mp-'));
    const file = join(dir, 'party.png');
    await import('node:fs/promises').then((m) => m.writeFile(file, Buffer.from([1, 2, 3, 4])));
    let captured: { url: string; headers: Headers; body: unknown } | undefined;
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: any, init: any) => {
      captured = { url: String(input), headers: new Headers(init?.headers), body: init?.body };
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch);
    try {
      await browserClient().addEmoji('party', file);
      expect(captured?.url).toBe('https://example.slack.com/api/emoji.add');
      expect(captured?.body).toBeInstanceOf(FormData);
      const form = captured!.body as FormData;
      expect(form.get('mode')).toBe('data');
      expect(form.get('name')).toBe('party');
      expect(form.get('token')).toBe('xoxc-test');
      expect(form.get('image')).toBeInstanceOf(Blob);
      // fetch sets multipart Content-Type itself; we must NOT force urlencoded.
      expect(captured?.headers.get('Content-Type')).not.toBe('application/x-www-form-urlencoded');
      expect(captured?.headers.get('Cookie')).toBe('d=xoxd-test');
    } finally {
      fetchSpy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('emoji.remove (no file) stays urlencoded', async () => {
    let captured: { body: unknown; headers: Headers } | undefined;
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (_input: any, init: any) => {
      captured = { body: init?.body, headers: new Headers(init?.headers) };
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch);
    try {
      await browserClient().removeEmoji('party');
      expect(captured?.body).toBeInstanceOf(URLSearchParams);
      expect((captured!.body as URLSearchParams).get('name')).toBe('party');
      expect(captured?.headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('SlackClient Later-list writes (#436)', () => {
  const TS = '1712345678.000100';

  it('adds a message as a to-do with saved.add', async () => {
    const client = new TestSlackClient();

    await client.addSavedItem('C123', TS, 1791791400);

    expect(client.calls).toEqual([{
      method: 'saved.add',
      params: { item_type: 'message', item_id: 'C123', ts: TS, date_due: 1791791400, todo_state: 'to_do' },
    }]);
  });

  it.each([
    [{ date_due: 0 }],
    [{ date_due: 1791791400 }],
    [{ todo_state: 'saved', date_due: 0 }],
    [{ todo_state: 'to_do', date_due: 1791791400 }],
    [{ mark: 'completed', todo_state: 'completed', date_due: 0 }],
    [{ mark: 'uncompleted', todo_state: 'to_do', date_due: 1791791400 }],
  ] as const)('sends saved.update %p for the one item', async (update) => {
    const client = new TestSlackClient();

    await client.updateSavedItem('C123', TS, update);

    expect(client.calls).toEqual([{
      method: 'saved.update',
      params: { item_type: 'message', item_id: 'C123', ts: TS, ...update },
    }]);
  });

  it('removes one item with saved.delete', async () => {
    const client = new TestSlackClient();

    await client.deleteSavedItem('C123', TS);

    expect(client.calls).toEqual([{
      method: 'saved.delete',
      params: { item_type: 'message', item_id: 'C123', ts: TS },
    }]);
  });

  // Some saved.* methods act on the whole list when no item is named, so every
  // write must name one.
  it('refuses to send a write without item_id or ts', async () => {
    const client = new TestSlackClient();

    await expect(client.addSavedItem('', TS, 1791791400)).rejects.toThrow(InvalidInputError);
    await expect(client.updateSavedItem('C123', '', { date_due: 0 })).rejects.toThrow(InvalidInputError);
    await expect(client.deleteSavedItem('', '')).rejects.toThrow(InvalidInputError);
    expect(client.calls).toEqual([]);
  });

  it('keeps the writes out of the retried read methods', () => {
    expect(isReadMethod('saved.list')).toBe(true);
    expect(isReadMethod('saved.add')).toBe(false);
    expect(isReadMethod('saved.update')).toBe(false);
    expect(isReadMethod('saved.delete')).toBe(false);
  });

  it('refuses all three on a standard app token before making a request', async () => {
    const client = new SlackClient({
      workspace_id: 'T123', workspace_name: 'Test Workspace',
      auth_type: 'standard', token: 'xoxb-test', token_type: 'bot',
    });
    const request = spyOn(client, 'request');

    await expect(client.addSavedItem('C123', TS, 1791791400)).rejects.toThrow(UnsupportedAuthTypeError);
    await expect(client.updateSavedItem('C123', TS, { date_due: 0 })).rejects.toThrow(SAVED_WRITE_AUTH_MESSAGE);
    await expect(client.deleteSavedItem('C123', TS)).rejects.toThrow(SAVED_WRITE_AUTH_MESSAGE);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('SlackClient session refresh (#611)', () => {
  const stale = {
    workspace_id: 'T123',
    workspace_name: 'Acme',
    auth_type: 'browser',
    xoxd_token: 'xoxd-old',
    xoxc_token: 'xoxc-old',
    workspace_url: 'https://acme.slack.com',
  } as const;
  const fresh = { ...stale, xoxd_token: 'xoxd-new', xoxc_token: 'xoxc-new' };
  const noPacing = () => new RateLimiter({ minIntervalMs: 0, maxConcurrent: 8 });

  // Answers 403 to the old session and `ok` to the new one, recording what was sent.
  function slack(status = 403) {
    const sent: Array<{ method: string; xoxc: string | null; cookie: string | null }> = [];
    globalThis.fetch = (async (input, init) => {
      const xoxc = new URLSearchParams(String(init?.body)).get('token');
      sent.push({
        method: String(input).split('/api/')[1]!,
        xoxc,
        cookie: new Headers(init?.headers).get('Cookie'),
      });
      return xoxc === 'xoxc-new' ? Response.json({ ok: true, ts: '1.2' }) : new Response('denied', { status });
    }) as typeof fetch;
    return sent;
  }

  function client(refreshSession?: (config: unknown) => Promise<unknown>) {
    return new SlackClient({ ...stale }, {
      rateLimiter: noPacing(),
      sleep: async () => {},
      ...(refreshSession ? { refreshSession: refreshSession as never } : {}),
    });
  }

  it('repeats the call once with the refreshed credentials', async () => {
    const sent = slack();
    const seen: unknown[] = [];
    const c = client(async (config) => { seen.push(config); return fresh; });

    await expect(c.getUserInfo('U1')).resolves.toMatchObject({ ok: true });

    expect(seen).toEqual([stale]);
    expect(sent.map((s) => [s.xoxc, s.cookie])).toEqual([
      ['xoxc-old', 'd=xoxd-old'],
      ['xoxc-new', 'd=xoxd-new'],
    ]);
  });

  it('keeps using the refreshed credentials for later calls without refreshing again', async () => {
    const sent = slack();
    let refreshes = 0;
    const c = client(async () => { refreshes += 1; return fresh; });

    await c.getUserInfo('U1');
    await c.getUserInfo('U2');

    expect(refreshes).toBe(1);
    expect(sent.map((s) => s.xoxc)).toEqual(['xoxc-old', 'xoxc-new', 'xoxc-new']);
  });

  it('repeats a write, because Slack refused the session before acting on it', async () => {
    const sent = slack();
    const c = client(async () => fresh);

    await expect(c.postMessage('C123', 'hello')).resolves.toMatchObject({ ok: true });

    expect(sent.map((s) => s.method)).toEqual(['chat.postMessage', 'chat.postMessage']);
  });

  it('fails with the original session error when nothing could be refreshed', async () => {
    const sent = slack(401);
    const c = client(async () => null);

    const error = await c.getUserInfo('U1').catch((err) => err);

    expect(error).toBeInstanceOf(SlackTransportError);
    expect(error.sessionRejected).toBe(true);
    expect(error.httpStatus).toBe(401);
    expect(sent).toHaveLength(1);
  });

  it('tries the refresh only once per call, even when the new session is refused too', async () => {
    const sent = slack();
    let refreshes = 0;
    const c = client(async () => { refreshes += 1; return { ...fresh, xoxc_token: 'xoxc-still-bad' }; });

    const error = await c.getUserInfo('U1').catch((err) => err);

    expect(error.sessionRejected).toBe(true);
    expect(refreshes).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it.each([400, 404, 429, 500, 503])('does not refresh on HTTP %p', async (status) => {
    slack(status);
    let refreshes = 0;
    const c = new SlackClient({ ...stale }, {
      rateLimiter: noPacing(),
      sleep: async () => {},
      retry: { maxRetries: 0 },
      refreshSession: async () => { refreshes += 1; return fresh; },
    });

    await expect(c.getUserInfo('U1')).rejects.toBeInstanceOf(SlackTransportError);
    expect(refreshes).toBe(0);
  });

  it('does not refresh on a Slack error code such as channel_not_found', async () => {
    globalThis.fetch = (async () => Response.json({ ok: false, error: 'channel_not_found' })) as unknown as typeof fetch;
    let refreshes = 0;
    const c = client(async () => { refreshes += 1; return fresh; });

    await expect(c.getConversationInfo('C1')).rejects.toThrow('channel_not_found');
    expect(refreshes).toBe(0);
  });

  it('never refreshes a standard token, whose HTTP 401 is not a browser session', async () => {
    let refreshes = 0;
    const c = new SlackClient({
      workspace_id: 'T123', workspace_name: 'Acme', auth_type: 'standard', token: 'xoxb-test', token_type: 'bot',
    }, {
      rateLimiter: noPacing(),
      refreshSession: async () => { refreshes += 1; return fresh; },
    });
    (c as unknown as { webClient: { apiCall: () => Promise<unknown> } }).webClient = {
      apiCall: async () => {
        throw Object.assign(new Error('401'), { code: 'slack_webapi_http_error', statusCode: 401 });
      },
    };

    await expect(c.testAuth()).rejects.toBeInstanceOf(SlackTransportError);
    expect(refreshes).toBe(0);
  });

  // Answers each call with the next scripted status (200 = ok), recording the
  // xoxc token it carried and every backoff the client slept out.
  function scripted(statuses: number[], maxRetries: number) {
    const sent: Array<string | null> = [];
    const waits: number[] = [];
    let refreshes = 0;
    globalThis.fetch = (async (_input, init) => {
      sent.push(new URLSearchParams(String(init?.body)).get('token'));
      const status = statuses.shift() ?? 500;
      if (status === 200) return Response.json({ ok: true });
      return new Response('nope', { status, headers: status === 429 ? { 'Retry-After': '1' } : {} });
    }) as typeof fetch;
    const c = new SlackClient({ ...stale }, {
      rateLimiter: noPacing(),
      sleep: async (ms) => { waits.push(ms); },
      retry: { maxRetries },
      refreshSession: async () => { refreshes += 1; return fresh; },
    });
    return { c, sent, waits, refreshes: () => refreshes };
  }

  it('does not count the renewal against the retry budget', async () => {
    const { c, sent, waits, refreshes } = scripted([403, 429, 200], 1);

    await expect(c.getUserInfo('U1')).resolves.toMatchObject({ ok: true });

    expect(refreshes()).toBe(1);
    expect(sent).toEqual(['xoxc-old', 'xoxc-new', 'xoxc-new']);
    expect(waits).toEqual([1000]);
  });

  it('still renews the session after a retry has been spent', async () => {
    const { c, sent, waits, refreshes } = scripted([429, 403, 200], 1);

    await expect(c.getUserInfo('U1')).resolves.toMatchObject({ ok: true });

    expect(refreshes()).toBe(1);
    expect(sent).toEqual(['xoxc-old', 'xoxc-old', 'xoxc-new']);
    expect(waits).toEqual([1000]);
  });

  it('rethrows a non-transport error untouched, without renewing or retrying', async () => {
    let calls = 0;
    let refreshes = 0;
    const boom = new TypeError('boom');
    const c = new SlackClient({ ...stale }, {
      rateLimiter: noPacing(),
      sleep: async () => {},
      refreshSession: async () => { refreshes += 1; return fresh; },
    });
    const browser = c as unknown as { browserRequest: () => Promise<unknown> };
    browser.browserRequest = async () => { calls += 1; throw boom; };

    await expect(c.getUserInfo('U1')).rejects.toBe(boom);
    expect(calls).toBe(1);
    expect(refreshes).toBe(0);
  });

  it('behaves as before when no refresher is given', async () => {
    const sent = slack();
    const error = await client().getUserInfo('U1').catch((err) => err);
    expect(error.sessionRejected).toBe(true);
    expect(sent).toHaveLength(1);
  });
});
