import { Command } from 'commander';
import ora from 'ora';
import { open, rm } from 'node:fs/promises';
import { getAuthenticatedClient } from '../lib/auth.ts';
import { isAuthPage } from '../lib/canvas-parser.ts';
import { error, formatFileSize, warning, writeJson, writeText } from '../lib/formatter.ts';
import { applyFields, fieldsOption, FIELDS_DESCRIPTION, FIELDS_FLAG } from '../lib/json-fields.ts';
import { resolveOutputPath } from '../lib/output-path.ts';
import { normalizeIdentifier, workspaceMismatchWarning, workspaceOf } from '../lib/slack-url-parser.ts';
import type { SlackClient } from '../lib/slack-client.ts';
import type { SlackFile } from '../types/index.ts';
import { describeCommand, type CommandHelp } from '../lib/help.ts';
import { confirmWrite } from './usergroups.ts';
import { failCommand } from '../lib/command-errors.ts';
import { CliError, InvalidInputError, NotFoundError } from '../lib/cli-errors.ts';
import { parseTranscriptFormat, parseWebVtt, transcriptText, transcriptUrl } from '../lib/transcript.ts';

// --help content, kept apart from the command chains below (#324).
const HELP = {
  group: {
    summary: 'Inspect, read and download Slack files',
    description:
      'Show a file\'s metadata, print a textual file or a clip\'s transcript, or download the original bytes. ' +
      'Every command takes a file ID (F...) or a Slack file URL. For canvases, "slackcli canvas read" converts to Markdown.',
  },
  info: {
    summary: 'Show metadata for a Slack file',
    fields: 'the file record',
    description:
      'Show a file\'s ID, name, type, size, owner, creation time and permalink, without downloading it. ' +
      'Use "files read" for its content or "files download" for the bytes.',
    examples: [
      'slackcli files info F0123456789',
      'slackcli files info https://acme.slack.com/files/U0123456789/F0123456789/report.pdf --json',
    ],
    json:
      'the complete Slack file object (id, name, title, mimetype, size, user, permalink, ...). ' +
      'It can include url_private and url_private_download: treat it as private.',
    notes: ['<file-id-or-url> takes a file ID (F...) or a Slack file URL.'],
  },
  read: {
    summary: 'Print the content of a textual Slack file',
    fields: 'the file record',
    description:
      'Print a textual file (text/*, JSON, XML, email, ...) to stdout, up to 10 MB. ' +
      'For an email file it prints Slack\'s plain-text extraction unless --raw is given. ' +
      'Binary files are refused: use "files download".',
    examples: [
      'slackcli files read F0123456789',
      'slackcli files read F0123456789 --raw',
      'slackcli files read https://acme.slack.com/files/U0123456789/F0123456789/notes.txt --json',
    ],
    json: '{ id, name, title, mimetype, source, content } - source is plain_text or original.',
    notes: ['<file-id-or-url> takes a file ID (F...) or a Slack file URL.'],
  },
  transcript: {
    summary: 'Print the transcript of an audio or video clip',
    fields: 'each item of cues',
    description:
      'Print the full transcript Slack made of an audio or video clip (files info shows only a preview). ' +
      'By default it prints the text, one cue per line; --format vtt prints Slack\'s WebVTT file unchanged. ' +
      'A clip Slack is still transcribing, could not transcribe, or has no transcript for fails instead of printing nothing.',
    examples: [
      'slackcli files transcript F0123456789',
      'slackcli files transcript F0123456789 --format vtt',
      'slackcli files transcript https://acme.slack.com/files/U0123456789/F0123456789/clip.mp4 --json',
    ],
    json:
      '{ id, name, locale, status, cues: [{ start, end, text }], text } - start and end as written in the WebVTT file, ' +
      'text is the cues\' text joined by newlines.',
    notes: [
      '<file-id-or-url> takes a file ID (F...) or a Slack file URL.',
      'The transcript download is capped at 10 MB. --format vtt cannot be combined with --json.',
    ],
  },
  download: {
    summary: 'Download the original bytes of a Slack file',
    description:
      'Stream the original file to --output without converting it. Use it for binary files; ' +
      '"files read" prints textual ones. It never overwrites an existing file.',
    examples: [
      'slackcli files download F0123456789 --output ./report.pdf',
      'slackcli files download https://acme.slack.com/files/U0123456789/F0123456789/report.pdf --output ./report.pdf',
      'slackcli files download F0123456789 --output ~/Downloads/report.pdf --yes',
    ],
    confirms: true,
    notes: [
      'The confirmation applies only when --output resolves outside the current directory ' +
        '(../, an absolute path outside it, or a symlink out); a path inside it downloads with no prompt.',
      '<file-id-or-url> takes a file ID (F...) or a Slack file URL.',
    ],
  },
} satisfies Record<string, CommandHelp>;

const MAX_TEXT_FILE_SIZE = 10 * 1024 * 1024;

interface FileContent {
  source: 'plain_text' | 'original';
  content: string;
}

const TEXT_MIME_TYPES = new Set([
  'application/javascript',
  'application/json',
  'application/rtf',
  'application/sql',
  'application/xml',
  'application/x-httpd-php',
  'application/x-sh',
  'message/rfc822',
]);

function warnOnWorkspaceMismatch(client: SlackClient, linkWorkspace: string | undefined): void {
  const message = workspaceMismatchWarning(linkWorkspace, client.workspaceHost);
  if (message) warning(message);
}

function fileFromResponse(response: { file?: SlackFile }): SlackFile {
  if (!response.file) throw new NotFoundError('File not found');
  return response.file;
}

function fileDownloadUrl(file: SlackFile): string {
  const url = file.url_private_download || file.url_private;
  if (!url) throw new Error('No download URL is available for this file');
  return url;
}

export function isTextFile(file: SlackFile): boolean {
  if (file.filetype?.toLowerCase() === 'email') return true;
  const mimeType = file.mimetype?.split(';', 1)[0]?.trim().toLowerCase();
  if (!mimeType) return false;
  return mimeType.startsWith('text/')
    || mimeType.endsWith('+json')
    || mimeType.endsWith('+xml')
    || TEXT_MIME_TYPES.has(mimeType);
}

function isEmailFile(file: SlackFile): boolean {
  return file.filetype?.toLowerCase() === 'email'
    || file.mode?.toLowerCase() === 'email'
    || file.mimetype?.toLowerCase() === 'message/rfc822'
    || file.mimetype?.toLowerCase() === 'application/vnd.slack-email';
}

export function extractedFileContent(
  file: SlackFile,
  raw: boolean,
): FileContent | null {
  if (!raw && isEmailFile(file) && file.plain_text?.trim()) {
    return { source: 'plain_text', content: file.plain_text };
  }
  return null;
}

export async function isAuthenticationResponse(response: Response, file: SlackFile): Promise<boolean> {
  if (/\/(?:signin|ssb\/signin)(?:\/|$)/i.test(response.url)) return true;

  const responseType = response.headers.get('content-type')?.toLowerCase();
  const fileType = file.mimetype?.toLowerCase();
  if (!responseType?.includes('text/html') || fileType === 'text/html') return false;

  const reader = response.clone().body?.getReader();
  if (!reader) return false;
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  while (bytesRead < 64 * 1024) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value.subarray(0, 64 * 1024 - bytesRead);
    chunks.push(chunk);
    bytesRead += chunk.byteLength;
  }
  void reader.cancel().catch(() => {});

  const prefix = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) {
    prefix.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return isAuthPage(new TextDecoder().decode(prefix));
}

export function formatFileInfo(file: SlackFile): string {
  const title = file.title || file.name || 'Untitled';
  const lines = [`📎 ${title}`, `ID: ${file.id}`];
  if (file.name) lines.push(`Name: ${file.name}`);
  if (file.pretty_type) lines.push(`Type: ${file.pretty_type}`);
  if (file.mimetype) lines.push(`MIME type: ${file.mimetype}`);
  if (file.size !== undefined) lines.push(`Size: ${formatFileSize(file.size)} (${file.size} bytes)`);
  if (file.user) lines.push(`Owner: ${file.user}`);
  const created = file.created ?? file.timestamp;
  if (created !== undefined) lines.push(`Created: ${new Date(created * 1000).toISOString()}`);
  if (file.permalink) lines.push(`Permalink: ${file.permalink}`);
  return lines.join('\n');
}

export async function writeResponseToFile(response: Response, outputPath: string): Promise<number> {
  // Owner-only regardless of the caller's umask: downloads are workspace content (#516).
  const handle = await open(outputPath, 'wx', 0o600);
  let bytesWritten = 0;

  try {
    const reader = response.body?.getReader();
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        let offset = 0;
        while (offset < value.byteLength) {
          const result = await handle.write(value, offset, value.byteLength - offset);
          offset += result.bytesWritten;
        }
        bytesWritten += value.byteLength;
      }
    }
    await handle.close();
    return bytesWritten;
  } catch (err) {
    await handle.close().catch(() => {});
    await rm(outputPath, { force: true });
    throw err;
  }
}

// Containment gate for `files download --output`. A path inside the working
// directory downloads exactly as before; one that escapes it is a filesystem
// write at a caller-chosen location, so it goes through the same confirmation
// convention as every other write command (--yes proceeds, a TTY prompts, a
// non-TTY without --yes refuses). SlackCLI is built to be driven by AI agents,
// where the value of --output can originate in Slack content.
//
// Returns the absolute path to write to, or null when the write was declined.
export async function confirmedOutputPath(
  rawOutput: string,
  assumeYes: boolean,
): Promise<string | null> {
  const target = resolveOutputPath(rawOutput);
  if (!target.outside) return target.resolved;

  // Name the resolved path, not the string that was typed — "../../x" says
  // nothing about where the bytes land. warning() goes to stderr, so this is
  // also safe for a caller parsing stdout.
  const symlinkNote = target.real === target.resolved ? '' : ` (real path: ${target.real})`;
  warning(`--output points outside the current directory: ${target.resolved}${symlinkNote}`);

  if (await confirmWrite(`Write the downloaded file to ${target.resolved}?`, assumeYes)) {
    return target.resolved;
  }
  return null;
}

export function createFilesCommand(): Command {
  const files = describeCommand(new Command('files'), HELP.group);

  describeCommand(files.command('info'), HELP.info)
    .argument('<file-id-or-url>', 'Slack file ID or URL')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (input, options) => {
      const spinner = ora('Fetching file metadata...').start();

      try {
        const fields = fieldsOption(options);
        const fileId = normalizeIdentifier(input, 'file', '<file-id-or-url>');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(input));
        const file = fileFromResponse(await client.getFileInfo(fileId));

        spinner.succeed(`File: ${file.title || file.name || file.id}`);
        if (options.json) {
          writeJson(applyFields('files info', file, fields));
          return;
        }
        writeText('\n' + formatFileInfo(file));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to fetch file metadata' });
      }
    });

  describeCommand(files.command('read'), HELP.read)
    .argument('<file-id-or-url>', 'Slack file ID or URL')
    .option('--raw', 'Read the original file instead of Slack-extracted plain text', false)
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (input, options) => {
      const spinner = ora('Fetching file...').start();

      try {
        const fields = fieldsOption(options);
        const fileId = normalizeIdentifier(input, 'file', '<file-id-or-url>');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(input));
        const file = fileFromResponse(await client.getFileInfo(fileId));

        let result = extractedFileContent(file, options.raw);
        if (!result) {
          if (!isTextFile(file)) {
            throw new InvalidInputError(
              `This file is not textual (${file.mimetype || 'unknown MIME type'}). ` +
              'Use files download instead.',
            );
          }
          spinner.text = 'Downloading file content...';
          const content = await client.downloadFile(fileDownloadUrl(file), MAX_TEXT_FILE_SIZE);
          if (isAuthPage(content)) {
            throw new CliError('auth_failed', 'The downloaded content is a Slack sign-in page. Your token may have expired.');
          }
          result = { source: 'original', content };
        }

        spinner.succeed(`File: ${file.title || file.name || file.id}`);
        if (options.json) {
          writeJson(applyFields('files read', {
            id: file.id,
            name: file.name,
            title: file.title,
            mimetype: file.mimetype,
            source: result.source,
            content: result.content,
          }, fields));
          return;
        }
        process.stdout.write(result.content + (result.content.endsWith('\n') ? '' : '\n'));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to read file' });
      }
    });

  describeCommand(files.command('transcript'), HELP.transcript)
    .argument('<file-id-or-url>', 'Slack file ID or URL')
    .option('--format <format>', 'Output format without --json: text or vtt', 'text')
    .option('--workspace <id|name>', 'Workspace to use')
    .option('--json', 'Output in JSON format', false)
    .option(FIELDS_FLAG, FIELDS_DESCRIPTION)
    .action(async (input, options) => {
      const spinner = ora('Fetching file metadata...').start();

      try {
        const fields = fieldsOption(options);
        const format = parseTranscriptFormat(options.format, options.json);
        const fileId = normalizeIdentifier(input, 'file', '<file-id-or-url>');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(input));
        const file = fileFromResponse(await client.getFileInfo(fileId));
        const url = transcriptUrl(file);

        spinner.text = 'Downloading transcript...';
        const vtt = await client.downloadFile(url, MAX_TEXT_FILE_SIZE);
        if (isAuthPage(vtt)) {
          throw new CliError('auth_failed', 'The downloaded content is a Slack sign-in page. Your token may have expired.');
        }
        // Parsed for --format vtt too, so only a real WebVTT file is printed.
        const cues = parseWebVtt(vtt);
        const text = transcriptText(cues);

        spinner.succeed(`Transcript: ${file.title || file.name || file.id}`);
        if (options.json) {
          writeJson(applyFields('files transcript', {
            id: file.id,
            name: file.name,
            locale: file.transcription?.locale,
            status: file.transcription?.status,
            cues,
            text,
          }, fields));
          return;
        }
        const output = format === 'vtt' ? vtt : text;
        if (output) process.stdout.write(output + (output.endsWith('\n') ? '' : '\n'));
      } catch (err: any) {
        failCommand(err, { json: options.json, spinner, context: 'Failed to read transcript' });
      }
    });

  describeCommand(files.command('download'), HELP.download)
    .argument('<file-id-or-url>', 'Slack file ID or URL')
    .requiredOption('--output <path>', 'Path for the downloaded file')
    .option('--workspace <id|name>', 'Workspace to use')
    .option(
      '--yes',
      'Skip the confirmation prompt for an output path outside the current directory '
        + '(required when stdin is not a TTY)',
      false,
    )
    .action(async (input, options) => {
      // Gate before the spinner and before any Slack call, matching the other
      // write commands: a declined download makes no API request at all.
      const outputPath = await confirmedOutputPath(options.output, options.yes);
      if (outputPath === null) process.exit(1);

      const spinner = ora('Downloading file...').start();

      try {
        const fileId = normalizeIdentifier(input, 'file', '<file-id-or-url>');
        const client = await getAuthenticatedClient(options.workspace);
        warnOnWorkspaceMismatch(client, workspaceOf(input));
        const file = fileFromResponse(await client.getFileInfo(fileId));
        const response = await client.fetchFile(fileDownloadUrl(file));
        if (await isAuthenticationResponse(response, file)) {
          await response.body?.cancel();
          throw new CliError('auth_failed', 'The downloaded content is a Slack sign-in page. Your token may have expired.');
        }
        const bytesWritten = await writeResponseToFile(response, outputPath);

        spinner.succeed(`Downloaded ${bytesWritten} bytes to ${options.output}`);
      } catch (err: any) {
        spinner.fail('Failed to download file');
        if (err?.code === 'EEXIST') {
          error(`Output file already exists: ${options.output}`);
        } else {
          error(err.message);
        }
        process.exit(1);
      }
    });

  return files;
}
