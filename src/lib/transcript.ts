import { CliError, InvalidInputError, NotFoundError } from './cli-errors.ts';
import type { SlackFile } from '../types/index.ts';

// `files transcript` (#526): Slack stores the full transcript of an audio or
// video clip as a WebVTT file at the file object's `vtt` URL once
// `transcription.status` is `complete`. This module decides whether a file has
// a readable transcript and parses the WebVTT into cues; the command downloads
// it through `SlackClient.downloadFile()`, so both auth types work.

export interface TranscriptCue {
  /** Cue start, as written in the WebVTT file (`00:00:01.500`). */
  start: string;
  /** Cue end, as written in the WebVTT file. */
  end: string;
  /** Cue text with markup removed; lines of one cue are joined with `\n`. */
  text: string;
}

export type TranscriptFormat = 'text' | 'vtt';

const TRANSCRIPT_FORMATS: readonly TranscriptFormat[] = ['text', 'vtt'];

// `mm:ss.ttt` or `hh:mm:ss.ttt`, where hours may have more than two digits.
const TIMESTAMP_RE = /^(?:\d+:)?\d{2}:\d{2}\.\d{3}$/;

// The character references WebVTT cue text may use. One pass, so `&amp;lt;`
// becomes `&lt;` and is not decoded a second time.
const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  nbsp: '\u00A0',
  lrm: '\u200E',
  rlm: '\u200F',
};
const ENTITY_RE = /&(amp|lt|gt|nbsp|lrm|rlm);/g;

/**
 * Validate `--format`. Throws InvalidInputError for anything but `text` or
 * `vtt`, and for `vtt` with `--json`, which prints its own structure.
 */
export function parseTranscriptFormat(value: string, json: boolean): TranscriptFormat {
  const format = TRANSCRIPT_FORMATS.find((candidate) => candidate === value);
  if (!format) {
    throw new InvalidInputError(`--format must be one of: ${TRANSCRIPT_FORMATS.join(', ')}`);
  }
  if (format === 'vtt' && json) {
    throw new InvalidInputError('--format vtt cannot be combined with --json');
  }
  return format;
}

function isMediaFile(file: SlackFile): boolean {
  const mimeType = file.mimetype?.split(';', 1)[0]?.trim().toLowerCase();
  return !!mimeType && (mimeType.startsWith('audio/') || mimeType.startsWith('video/'));
}

/**
 * The URL of a file's WebVTT transcript. Throws unless Slack reports the
 * transcript complete and gives its URL: a clip still being transcribed, one
 * Slack could not transcribe, or a file without a transcript is an error,
 * never an empty result.
 */
export function transcriptUrl(file: SlackFile): string {
  const status = file.transcription?.status;
  if (status === 'complete') {
    if (file.vtt) return file.vtt;
    throw new NotFoundError('Slack reports this clip\'s transcript as complete but returned no transcript file');
  }
  if (status === 'processing') {
    throw new NotFoundError('Slack is still transcribing this clip', 'Try again in a minute');
  }
  if (status === 'failed') {
    throw new NotFoundError('Slack could not transcribe this clip');
  }
  if (status === undefined || status === 'none') {
    if (!isMediaFile(file)) {
      throw new InvalidInputError(
        `This file is not an audio or video clip (${file.mimetype || 'unknown MIME type'}). ` +
        'Only clips have transcripts.',
      );
    }
    throw new NotFoundError('This clip has no transcript');
  }
  throw new NotFoundError(`This clip has no readable transcript (transcription status: ${status})`);
}

// In WebVTT cue text every `<` opens a tag (`<v Ada>`, `<b>`, `</c>`, the
// `<00:00:01.000>` timestamp tag) that runs to the next `>`, or to the end of
// the line when unterminated; a literal `<` is written `&lt;`. One linear scan,
// so nothing is left to rejoin into a tag.
function removeCueTags(line: string): string {
  let out = '';
  let inTag = false;
  for (const ch of line) {
    if (inTag) {
      inTag = ch !== '>';
    } else if (ch === '<') {
      inTag = true;
    } else {
      out += ch;
    }
  }
  return out;
}

function cueText(lines: string[]): string {
  return lines
    .map((line) => removeCueTags(line).replace(ENTITY_RE, (_match, name: string) => ENTITIES[name]).trim())
    .filter((line) => line !== '')
    .join('\n');
}

// A block's timing line is its first line, or its second after a cue
// identifier. `start --> end`, optionally followed by cue settings.
function parseCue(lines: string[]): TranscriptCue | null {
  const timingIndex = lines.slice(0, 2).findIndex((line) => line.includes('-->'));
  if (timingIndex === -1) return null;
  const [left, right = ''] = lines[timingIndex].split('-->', 2);
  const start = left.trim();
  const end = right.trim().split(/[ \t]/, 1)[0];
  // An unparseable timing line drops the cue, as the WebVTT parser does.
  if (!TIMESTAMP_RE.test(start) || !TIMESTAMP_RE.test(end)) return null;
  const text = cueText(lines.slice(timingIndex + 1));
  return text ? { start, end, text } : null;
}

/**
 * Parse a WebVTT file into its cues, in file order. Markup (`<v Speaker>`,
 * `<b>`, timestamp tags) is removed and character references decoded; NOTE,
 * STYLE and REGION blocks, cues with no text and cues whose timing line does
 * not parse are skipped. Throws when the content is not WebVTT at all.
 */
export function parseWebVtt(vtt: string): TranscriptCue[] {
  const normalized = vtt.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!/^WEBVTT(?:[ \t\n]|$)/.test(normalized)) {
    throw new CliError('unknown', 'The transcript Slack returned is not a WebVTT file');
  }
  // Blocks are separated by blank lines; the first is the WEBVTT header.
  const blocks = normalized.split(/\n[ \t]*\n/).slice(1);
  const cues: TranscriptCue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((line, i) => i > 0 || line.trim() !== '');
    if (lines.length === 0 || /^(?:NOTE|STYLE|REGION)(?:[ \t]|$)/.test(lines[0])) continue;
    const cue = parseCue(lines);
    if (cue) cues.push(cue);
  }
  return cues;
}

/** The transcript as plain text: one line per cue line. */
export function transcriptText(cues: TranscriptCue[]): string {
  return cues.map((cue) => cue.text).join('\n');
}
