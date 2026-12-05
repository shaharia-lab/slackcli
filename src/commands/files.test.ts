import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import * as authLib from '../lib/auth.ts';
import { access, chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  confirmedOutputPath,
  createFilesCommand,
  extractedFileContent,
  formatFileInfo,
  isAuthenticationResponse,
  isTextFile,
  writeResponseToFile,
} from './files.ts';

function subcommand(name: string) {
  return createFilesCommand().commands.find((command) => command.name() === name);
}

function longOptions(name: string): string[] {
  return (subcommand(name)?.options ?? []).map((option) => option.long ?? '');
}

describe('files command', () => {
  it('exposes info, read, transcript, and download with one required file input', () => {
    expect(createFilesCommand().commands.map((command) => command.name())).toEqual([
      'info',
      'read',
      'transcript',
      'download',
    ]);
    for (const name of ['info', 'read', 'transcript', 'download']) {
      expect(subcommand(name)?.registeredArguments.map((argument) => ({
        name: argument.name(),
        required: argument.required,
      }))).toEqual([{ name: 'file-id-or-url', required: true }]);
    }
  });

  it('exposes the structured and raw output options on the right commands', () => {
    expect(longOptions('info')).toContain('--json');
    expect(longOptions('read')).toContain('--json');
    expect(longOptions('read')).toContain('--raw');
    expect(longOptions('download')).toContain('--output');
    expect(longOptions('transcript')).toEqual(['--format', '--workspace', '--json', '--fields']);
  });

  it('puts --yes on download, the only subcommand that writes to disk', () => {
    expect(longOptions('download')).toContain('--yes');
    expect(longOptions('info')).not.toContain('--yes');
    expect(longOptions('read')).not.toContain('--yes');
    expect(longOptions('transcript')).not.toContain('--yes');
  });
});

describe('confirmedOutputPath', () => {
  const realIsTTY = process.stdin.isTTY;

  function setTTY(value: boolean) {
    Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
  }

  const savedExitCode = process.exitCode;

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: realIsTTY, configurable: true });
    // A refused confirmation sets exit code 1; do not let it become the run's own.
    process.exitCode = savedExitCode ?? 0;
  });

  it('downloads to a path inside the working directory without confirming', async () => {
    // Non-TTY and no --yes: the only way this resolves is by never reaching the
    // gate, which is what "no new prompt for ordinary downloads" means.
    setTTY(false);
    expect(await confirmedOutputPath('report.pdf', false))
      .toBe(resolve(realpathSync(process.cwd()), 'report.pdf'));
  });

  it('refuses a traversal when stdin is not a TTY and --yes is absent', async () => {
    setTTY(false);
    expect(await confirmedOutputPath('../../../tmp/authorized_keys', false)).toBeNull();
  });

  it('refuses an absolute path outside the working directory unattended', async () => {
    setTTY(false);
    expect(await confirmedOutputPath('/tmp/slackcli-never-written.desktop', false)).toBeNull();
  });

  it('proceeds on an outside path when --yes is passed, returning the resolved path', async () => {
    setTTY(false);
    const outside = join(realpathSync(tmpdir()), 'slackcli-explicit.bin');
    expect(await confirmedOutputPath(outside, true)).toBe(outside);
  });

  it('returns the resolved absolute path, never the string that was typed', async () => {
    setTTY(false);
    expect(await confirmedOutputPath('./nested/../report.pdf', false))
      .toBe(resolve(realpathSync(process.cwd()), 'report.pdf'));
  });
});

describe('file content selection', () => {
  it('prefers Slack email plain_text without requiring a textual MIME type', () => {
    expect(extractedFileContent({
      id: 'F123',
      filetype: 'email',
      mimetype: 'application/vnd.slack-email',
      plain_text: 'From: ada@example.com\n\nHello',
    }, false)).toEqual({
      source: 'plain_text',
      content: 'From: ada@example.com\n\nHello',
    });
  });

  it('uses the original file in raw mode', () => {
    expect(extractedFileContent({ id: 'F123', filetype: 'email', plain_text: 'Extracted body' }, true)).toBeNull();
  });

  it('does not print extracted text attached to a binary file', () => {
    expect(extractedFileContent({
      id: 'F123',
      mimetype: 'application/pdf',
      plain_text: 'Extracted PDF text',
    }, false)).toBeNull();
  });

  it('recognises safe textual MIME types and rejects binary MIME types', () => {
    expect(isTextFile({ id: 'F1', mimetype: 'text/plain; charset=utf-8' })).toBe(true);
    expect(isTextFile({ id: 'F2', mimetype: 'application/problem+json' })).toBe(true);
    expect(isTextFile({ id: 'F3', mimetype: 'message/rfc822' })).toBe(true);
    expect(isTextFile({ id: 'F4', filetype: 'email' })).toBe(true);
    expect(isTextFile({ id: 'F5', mimetype: 'application/pdf' })).toBe(false);
    expect(isTextFile({ id: 'F6' })).toBe(false);
  });
});

describe('authentication response detection', () => {
  it('detects a sign-in page returned for a non-HTML file', async () => {
    const response = new Response(
      '<html><title>Sign in | Slack</title><body>Authentication required</body></html>',
      { headers: { 'content-type': 'text/html' } },
    );

    expect(await isAuthenticationResponse(response, { id: 'F123', mimetype: 'application/pdf' })).toBe(true);
    expect(await response.text()).toContain('Authentication required');
  });

  it('does not reject a requested HTML file', async () => {
    const response = new Response('<html><title>Sign in instructions</title></html>', {
      headers: { 'content-type': 'text/html' },
    });

    expect(await isAuthenticationResponse(response, { id: 'F123', mimetype: 'text/html' })).toBe(false);
  });
});

describe('file metadata output', () => {
  it('shows useful metadata without private retrieval URLs', () => {
    const output = formatFileInfo({
      id: 'F123',
      name: 'report.txt',
      title: 'Report',
      mimetype: 'text/plain',
      size: 12,
      user: 'U123',
      created: 1_788_480_000,
      permalink: 'https://example.slack.com/files/U123/F123/report.txt',
      url_private: 'https://files.slack.com/private-secret',
      url_private_download: 'https://files.slack.com/download/private-secret',
    });

    expect(output).toContain('ID: F123');
    expect(output).toContain('MIME type: text/plain');
    expect(output).toContain('Size: 12 B (12 bytes)');
    expect(output).toContain('Owner: U123');
    expect(output).toContain('Permalink: https://example.slack.com/files/U123/F123/report.txt');
    expect(output).not.toContain('private-secret');
  });
});

describe('writeResponseToFile', () => {
  it('preserves binary bytes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-download-'));
    const output = join(dir, 'file.bin');
    const bytes = new Uint8Array([0, 255, 128, 10, 13, 1]);

    try {
      expect(await writeResponseToFile(new Response(bytes), output)).toBe(bytes.byteLength);
      expect(new Uint8Array(await readFile(output))).toEqual(bytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('creates the file owner-only under umask 022 (#516)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-download-'));
    const output = join(dir, 'private.txt');
    const previous = process.umask(0o022);

    try {
      await writeResponseToFile(new Response('content'), output);
      expect((await stat(output)).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previous);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not overwrite an existing file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-download-'));
    const output = join(dir, 'existing.txt');
    await writeFile(output, 'keep me');
    await chmod(output, 0o644);

    try {
      await expect(writeResponseToFile(new Response('replacement'), output)).rejects.toMatchObject({
        code: 'EEXIST',
      });
      expect(await readFile(output, 'utf8')).toBe('keep me');
      if (process.platform !== 'win32') expect((await stat(output)).mode & 0o777).toBe(0o644);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('removes a partial file when the response stream fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'slackcli-download-'));
    const output = join(dir, 'partial.bin');
    let firstChunk = true;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (firstChunk) {
          firstChunk = false;
          controller.enqueue(new Uint8Array([1, 2, 3]));
          return;
        }
        controller.error(new Error('connection lost'));
      },
    });

    try {
      await expect(writeResponseToFile(new Response(body), output)).rejects.toThrow('connection lost');
      await expect(access(output)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('files read --json failures (#326)', () => {
  let stdout: string;
  let stderr: string;
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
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

  async function read(info: unknown, content = '') {
    spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue({
      workspaceHost: 'acme.slack.com',
      getFileInfo: async () => info,
      downloadFile: async () => content,
    } as any);
    await createFilesCommand().parseAsync(['read', 'F0123456789', '--json'], { from: 'user' });
    const lines = stderr.trimEnd().split('\n');
    return JSON.parse(lines[lines.length - 1]).error;
  }

  const file = { id: 'F0123456789', name: 'notes.txt', url_private: 'https://files.slack.com/F0123456789' };

  it('reports a sign-in page as auth_failed', async () => {
    const error = await read(
      { ok: true, file: { ...file, mimetype: 'text/plain' } },
      '<html><title>Sign in | Slack</title><body>Authentication required</body></html>',
    );
    expect(error).toEqual({
      code: 'auth_failed',
      message: 'The downloaded content is a Slack sign-in page. Your token may have expired.',
      retryable: false,
    });
    expect(stdout).toBe('');
    expect(process.exitCode).toBe(1);
  });

  it('reports a non-text file as invalid_input', async () => {
    const error = await read({ ok: true, file: { ...file, mimetype: 'image/png' } });
    expect(error.code).toBe('invalid_input');
    expect(error.message).toContain('This file is not textual (image/png)');
    expect(stdout).toBe('');
  });

  it('reports a response without a file as not_found', async () => {
    const error = await read({ ok: true });
    expect(error).toEqual({ code: 'not_found', message: 'File not found', retryable: false });
    expect(stdout).toBe('');
  });
});

describe('files transcript (#526)', () => {
  let stdout: string;
  let stderr: string;
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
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

  const VTT_URL = 'https://files.slack.com/files-tmb/T0123456789-F0123456789-abc123/file.vtt';
  const VTT = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nSo I was thinking\n\n00:00:02.000 --> 00:00:04.500\nwe ship &amp; test\n';
  const clip = {
    id: 'F0123456789',
    name: 'clip.mp4',
    title: 'Clip',
    mimetype: 'video/mp4',
    url_private: 'https://files.slack.com/files-pri/T0123456789-F0123456789/clip.mp4',
    vtt: VTT_URL,
    transcription: { status: 'complete', locale: 'en-US', preview: { content: 'So I was', has_more: true } },
  };

  function stub(file: unknown, content = VTT) {
    const downloads: Array<{ url: string; maxBytes: number }> = [];
    const infoCalls: string[] = [];
    spyOn(authLib, 'getAuthenticatedClient').mockResolvedValue({
      workspaceHost: 'acme.slack.com',
      getFileInfo: async (id: string) => {
        infoCalls.push(id);
        return { ok: true, file };
      },
      downloadFile: async (url: string, maxBytes: number) => {
        downloads.push({ url, maxBytes });
        return content;
      },
    } as any);
    return { downloads, infoCalls };
  }

  async function transcript(args: string[]) {
    await createFilesCommand().parseAsync(['transcript', ...args], { from: 'user' });
  }

  function lastError() {
    const lines = stderr.trimEnd().split('\n');
    return JSON.parse(lines[lines.length - 1]).error;
  }

  it('prints the transcript text, one cue per line, from the vtt URL under the 10 MB cap', async () => {
    const { downloads, infoCalls } = stub(clip);
    await transcript(['F0123456789']);
    expect(stdout).toBe('So I was thinking\nwe ship & test\n');
    expect(infoCalls).toEqual(['F0123456789']);
    expect(downloads).toEqual([{ url: VTT_URL, maxBytes: 10 * 1024 * 1024 }]);
    expect(process.exitCode).toBe(0);
  });

  it('accepts a Slack file URL', async () => {
    const { infoCalls } = stub(clip);
    await transcript(['https://acme.slack.com/files/U0123456789/F0123456789/clip.mp4']);
    expect(infoCalls).toEqual(['F0123456789']);
    expect(stdout).toBe('So I was thinking\nwe ship & test\n');
  });

  it('prints the WebVTT file unchanged with --format vtt', async () => {
    stub(clip);
    await transcript(['F0123456789', '--format', 'vtt']);
    expect(stdout).toBe(VTT);
  });

  it('adds a final newline to a WebVTT file without one', async () => {
    stub(clip, 'WEBVTT\n\n00:00.000 --> 00:01.000\nHi');
    await transcript(['F0123456789', '--format', 'vtt']);
    expect(stdout).toBe('WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n');
  });

  it('prints nothing for a complete transcript with no cues', async () => {
    stub(clip, 'WEBVTT\n');
    await transcript(['F0123456789']);
    expect(stdout).toBe('');
    expect(process.exitCode).toBe(0);
  });

  it('prints { id, name, locale, status, cues, text } with --json', async () => {
    stub(clip);
    await transcript(['F0123456789', '--json']);
    expect(JSON.parse(stdout)).toEqual({
      id: 'F0123456789',
      name: 'clip.mp4',
      locale: 'en-US',
      status: 'complete',
      cues: [
        { start: '00:00:00.000', end: '00:00:02.000', text: 'So I was thinking' },
        { start: '00:00:02.000', end: '00:00:04.500', text: 'we ship & test' },
      ],
      text: 'So I was thinking\nwe ship & test',
    });
  });

  it('projects each cue with --fields', async () => {
    stub(clip);
    await transcript(['F0123456789', '--json', '--fields', 'start']);
    const out = JSON.parse(stdout);
    expect(out.cues).toEqual([{ start: '00:00:00.000' }, { start: '00:00:02.000' }]);
    expect(out.text).toBe('So I was thinking\nwe ship & test');
  });

  it.each([
    [['--format', 'srt'], '--format must be one of: text, vtt'],
    [['--format', 'VTT'], '--format must be one of: text, vtt'],
    [['--format', 'srt', '--json'], '--format must be one of: text, vtt'],
    [['--format', 'vtt', '--json'], '--format vtt cannot be combined with --json'],
    [['--fields', 'text'], '--fields only applies to --json output; add --json'],
  ])('refuses %j before any Slack call', async (extra, message) => {
    const { infoCalls, downloads } = stub(clip);
    await transcript(['F0123456789', ...extra]);
    expect(infoCalls).toEqual([]);
    expect(downloads).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(message);
  });

  it.each([
    ['processing', { transcription: { status: 'processing' } }, 'not_found', 'Slack is still transcribing this clip'],
    ['failed', { transcription: { status: 'failed' } }, 'not_found', 'Slack could not transcribe this clip'],
    ['none', { transcription: { status: 'none' } }, 'not_found', 'This clip has no transcript'],
    ['no transcription', { transcription: undefined }, 'not_found', 'This clip has no transcript'],
    ['complete without vtt', { vtt: undefined }, 'not_found',
      'Slack reports this clip\'s transcript as complete but returned no transcript file'],
    ['an unknown status', { transcription: { status: 'queued' } }, 'not_found',
      'This clip has no readable transcript (transcription status: queued)'],
    ['a non-media file', { mimetype: 'application/pdf', transcription: undefined, vtt: undefined }, 'invalid_input',
      'This file is not an audio or video clip (application/pdf). Only clips have transcripts.'],
  ])('fails on %s without downloading', async (_name, override, code, message) => {
    const { downloads } = stub({ ...clip, ...override });
    await transcript(['F0123456789', '--json']);
    expect(lastError()).toMatchObject({ code, message, retryable: false });
    expect(downloads).toEqual([]);
    expect(stdout).toBe('');
    expect(process.exitCode).toBe(1);
  });

  it('reports a sign-in page as auth_failed, for --format vtt too', async () => {
    stub(clip, '<html><title>Sign in | Slack</title><body>Authentication required</body></html>');
    await transcript(['F0123456789', '--format', 'vtt']);
    expect(stdout).toBe('');
    expect(stderr).toContain('The downloaded content is a Slack sign-in page');
    expect(process.exitCode).toBe(1);
  });

  it('refuses content that is not WebVTT, for --format vtt too', async () => {
    stub(clip, '<html><body>Something else</body></html>');
    await transcript(['F0123456789', '--format', 'vtt']);
    expect(stdout).toBe('');
    expect(stderr).toContain('The transcript Slack returned is not a WebVTT file');
    expect(process.exitCode).toBe(1);
  });

  it('reports a response without a file as not_found', async () => {
    stub(undefined);
    await transcript(['F0123456789', '--json']);
    expect(lastError()).toEqual({ code: 'not_found', message: 'File not found', retryable: false });
  });
});
