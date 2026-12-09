import { basename } from 'node:path';
import type { FilesInfoResponse } from '@slack/web-api';
import { CliError, InvalidInputError } from './cli-errors.ts';
import type { SlackClient } from './slack-client.ts';

const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const SECTION_LIMIT = 3_000;
const MESSAGE_BLOCK_LIMIT = 50;
const FILE_INFO_ATTEMPTS = 6;
const POST_RETRY_DELAY_MS = 2_000;

// The section splitter, composed from named pattern strings (S5843). Each
// part stays a string: a part written as its own regex literal is scored
// alone, out of context (S8786). Alternation order matters: a paired fence is
// consumed before a blank line inside it can match.
const FENCE = '```';
// A fence opener either ends a line after text or starts a line.
const FENCE_AFTER_TEXT = String.raw`${FENCE}(?=[\t ]*\r?\n)`;
const FENCE_AT_LINE_START = String.raw`^[\t ]*${FENCE}`;
// Lazy, so the body stops at the first closing delimiter.
const FENCE_BODY = String.raw`[\s\S]*?${FENCE}`;
// The only capturing group: the separator between two paragraphs.
const BLANK_LINE = String.raw`(\r?\n\r?\n)`;
/** Matches a paired code fence, or a blank line outside one (group 1). */
const SECTION_SPLIT = new RegExp(
  `(?:${FENCE_AFTER_TEXT}|${FENCE_AT_LINE_START})${FENCE_BODY}|${BLANK_LINE}`,
  'gm',
);

/** Validate the inputs before uploading and split text at blank lines outside code fences. */
export function broadcastImageSections(message: string, filePaths: string[]): Array<Record<string, unknown>> {
  const nonImages = filePaths.filter((path) => !IMAGE_EXT.test(path));
  if (nonImages.length > 0) {
    throw new InvalidInputError(
      `--broadcast with --file only accepts PNG, JPEG, GIF or WebP images: ${nonImages.join(', ')}`,
      'Remove the other files or send them without --broadcast.',
    );
  }
  return imageMessageSections(message, filePaths.length);
}

/**
 * Split the text of a message that also carries `imageCount` image blocks
 * into mrkdwn sections, at blank lines outside code fences. Throws when a
 * paragraph or the whole message exceeds Slack's block limits.
 */
export function imageMessageSections(message: string, imageCount: number): Array<Record<string, unknown>> {
  const sections: string[] = [];
  let section = '';
  let start = 0;
  let separator = '';
  // Keep the exact line endings within each section. A blank line inside a
  // fence is part of that paragraph, even if the fence spans several lines.
  function addParagraph(end: number, nextSeparator: string): void {
    const paragraph = message.slice(start, end);
    if (paragraph.length > SECTION_LIMIT) {
      throw new InvalidInputError('A paragraph or code fence exceeds the 3000-character limit for a message with images');
    }
    if (section.length + separator.length + paragraph.length > SECTION_LIMIT) {
      if (section.trim()) sections.push(section);
      section = paragraph;
    } else {
      section += separator + paragraph;
    }
    separator = nextSeparator;
    start = end + nextSeparator.length;
  }

  // An opener can start a line or follow text at the end of a line.
  // Consume paired fences before looking for blank lines.
  for (const match of message.matchAll(SECTION_SPLIT)) {
    if (match[1]) addParagraph(match.index, match[1]);
  }
  addParagraph(message.length, '');
  if (section.trim()) sections.push(section);

  if (sections.length + imageCount > MESSAGE_BLOCK_LIMIT) {
    throw new InvalidInputError('A message with images can contain at most 50 text and image blocks combined');
  }
  return sections.map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } }));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * The image blocks of a message read back from Slack, reduced to the fields
 * chat.update accepts: `slack_file.id` or `image_url`, `alt_text` and a plain
 * text `title`. Slack adds read-only fields (dimensions, byte size, block_id,
 * the file's URL) that an update must not echo. Other block types and image
 * blocks with neither source are dropped.
 */
export function keptImageBlocks(blocks: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(blocks)) return [];
  const kept: Array<Record<string, unknown>> = [];
  for (const block of blocks as Array<Record<string, any> | null>) {
    if (block?.type !== 'image') continue;
    let source: Record<string, unknown>;
    if (nonEmptyString(block.slack_file?.id)) source = { slack_file: { id: block.slack_file.id } };
    else if (nonEmptyString(block.image_url)) source = { image_url: block.image_url };
    else continue;
    // Slack requires alt_text on an image block; keep the original when present.
    const image: Record<string, unknown> = {
      type: 'image',
      ...source,
      alt_text: nonEmptyString(block.alt_text) ? block.alt_text : 'image',
    };
    if (nonEmptyString(block.title?.text)) image.title = { type: 'plain_text', text: block.title.text };
    kept.push(image);
  }
  return kept;
}

function slackErrorCode(error: unknown): string | undefined {
  return (error as { slackData?: { error?: string } } | null | undefined)?.slackData?.error;
}

async function imageIsReady(
  client: Pick<SlackClient, 'getFileInfo'>,
  id: string,
  filename: string,
): Promise<boolean> {
  try {
    const { file } = await client.getFileInfo(id) as FilesInfoResponse;
    if (!file?.mimetype) return false;
    const mimeType = file.mimetype.split(';', 1)[0].trim().toLowerCase();
    if (!mimeType || mimeType === 'application/octet-stream') return false;
    if (!mimeType.startsWith('image/')) {
      throw new InvalidInputError(`Slack identified ${filename} (${id}) as ${file.mimetype}, which is not an image`);
    }
    // The upload can already exist while Slack is still generating its image
    // metadata. Require a preview or dimensions before posting.
    return Boolean(file.thumb_64 || file.thumb_360 || (Number(file.original_w) > 0 && Number(file.original_h) > 0));
  } catch (error) {
    const code = slackErrorCode(error);
    if (code === 'file_not_found' || code === 'file_not_ready') return false;
    throw error;
  }
}

export async function uploadBroadcastImages(
  client: Pick<SlackClient, 'uploadFilesExternal'>,
  filePaths: string[],
): Promise<string[]> {
  // Without a channel, completion leaves the files unshared. The broadcast
  // that references them shares them with the thread.
  const upload = await client.uploadFilesExternal(undefined, filePaths);
  return upload.files?.flatMap(({ id }) => id ? [id] : []) ?? [];
}

export async function waitForBroadcastImages(
  client: Pick<SlackClient, 'getFileInfo'>,
  filePaths: string[],
  fileIds: string[],
  sleep: (ms: number) => Promise<void> = Bun.sleep,
): Promise<Array<Record<string, unknown>>> {
  if (fileIds.length !== filePaths.length || new Set(fileIds).size !== fileIds.length) {
    throw new CliError('network', 'Slack did not return a distinct file ID for each uploaded image');
  }

  const blocks = fileIds.map((id, index) => ({
    type: 'image',
    slack_file: { id },
    alt_text: basename(filePaths[index]),
  }));
  // Share one backoff schedule across all pending files. The SlackClient
  // rate limiter still paces individual requests.
  let pending = blocks;
  for (let attempt = 0; attempt < FILE_INFO_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(2_000 * attempt);
    const ready = await Promise.all(pending.map(({ slack_file, alt_text }) => imageIsReady(client, slack_file.id, alt_text)));
    pending = pending.filter((_, index) => !ready[index]);
    if (pending.length === 0) return blocks;
  }
  const unprocessed = pending.map(({ slack_file, alt_text }) => `${alt_text} (${slack_file.id})`).join(', ');
  throw new CliError('network', `Slack did not finish processing ${unprocessed} before the image broadcast timed out`);
}

export async function postBroadcastImageMessage(
  client: Pick<SlackClient, 'postMessage'>,
  channelId: string,
  message: string,
  post: Parameters<SlackClient['postMessage']>[2],
): ReturnType<SlackClient['postMessage']> {
  try {
    return await client.postMessage(channelId, message, post);
  } catch (error) {
    const code = slackErrorCode(error);
    // Retry one explicit rejection. Transport errors may mean Slack already
    // accepted the message, so they must not trigger this fallback.
    if (code !== 'invalid_blocks' && code !== 'invalid_slack_file') throw error;
  }
  await Bun.sleep(POST_RETRY_DELAY_MS);
  return client.postMessage(channelId, message, post);
}
