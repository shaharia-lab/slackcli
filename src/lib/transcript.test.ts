import { describe, expect, it } from 'bun:test';
import { CliError, InvalidInputError, NotFoundError } from './cli-errors.ts';
import { parseTranscriptFormat, parseWebVtt, transcriptText, transcriptUrl } from './transcript.ts';
import type { SlackFile } from '../types/index.ts';

const VTT_URL = 'https://files.slack.com/files-tmb/T0123456789-F0123456789-abc123/file.vtt';

describe('parseWebVtt', () => {
  it('parses cues in file order with their start, end and text', () => {
    expect(parseWebVtt('WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHello\n\n00:00:01.500 --> 00:00:03.000\nworld\n'))
      .toEqual([
        { start: '00:00:00.000', end: '00:00:01.500', text: 'Hello' },
        { start: '00:00:01.500', end: '00:00:03.000', text: 'world' },
      ]);
  });

  it('accepts a BOM, CRLF and lone CR line endings', () => {
    const expected = [{ start: '00:01.000', end: '00:02.000', text: 'Hi' }];
    expect(parseWebVtt('\uFEFFWEBVTT\r\n\r\n00:01.000 --> 00:02.000\r\nHi\r\n')).toEqual(expected);
    expect(parseWebVtt('WEBVTT\r\r00:01.000 --> 00:02.000\rHi\r')).toEqual(expected);
  });

  it('skips the header block, including header text after WEBVTT', () => {
    expect(parseWebVtt('WEBVTT - Slack transcript\nKind: captions\nLanguage: en\n\n00:00.000 --> 00:01.000\nHi'))
      .toEqual([{ start: '00:00.000', end: '00:01.000', text: 'Hi' }]);
  });

  it('reads a cue identifier line before the timing line', () => {
    expect(parseWebVtt('WEBVTT\n\ncue-1\n00:00.000 --> 00:01.000\nHi'))
      .toEqual([{ start: '00:00.000', end: '00:01.000', text: 'Hi' }]);
  });

  it('drops cue settings after the end time', () => {
    expect(parseWebVtt('WEBVTT\n\n00:00.000 --> 00:01.000 align:start position:10%\nHi'))
      .toEqual([{ start: '00:00.000', end: '00:01.000', text: 'Hi' }]);
    expect(parseWebVtt('WEBVTT\n\n00:00.000 --> 00:01.000\tline:0\nHi'))
      .toEqual([{ start: '00:00.000', end: '00:01.000', text: 'Hi' }]);
  });

  it('accepts hours with more than two digits', () => {
    expect(parseWebVtt('WEBVTT\n\n100:00:00.000 --> 100:00:01.000\nLate')[0])
      .toEqual({ start: '100:00:00.000', end: '100:00:01.000', text: 'Late' });
  });

  it('removes markup and keeps the text inside it', () => {
    expect(parseWebVtt('WEBVTT\n\n00:00.000 --> 00:02.000\n<v Ada Lovelace>So <b>I</b> was <00:00:01.000><c.loud>thinking</c></v>'))
      .toEqual([{ start: '00:00.000', end: '00:02.000', text: 'So I was thinking' }]);
  });

  it('drops an unterminated tag to the end of its line only', () => {
    expect(parseWebVtt('WEBVTT\n\n00:00.000 --> 00:01.000\nkept <b unterminated\nnext line')[0].text)
      .toBe('kept\nnext line');
  });

  it('keeps a lone > and a decoded &lt; that looks like a tag', () => {
    expect(parseWebVtt('WEBVTT\n\n00:00.000 --> 00:01.000\n3 > 2 and &lt;b&gt; stays')[0].text)
      .toBe('3 > 2 and <b> stays');
  });

  it('decodes character references once', () => {
    expect(parseWebVtt('WEBVTT\n\n00:00.000 --> 00:01.000\nA &amp; B &lt;tag&gt; &amp;lt; &nbsp;x&lrm;&rlm; &copy;')[0].text)
      .toBe('A & B <tag> &lt; \u00A0x\u200E\u200F &copy;');
  });

  it('keeps the lines of a multi-line cue, dropping blank-after-markup ones', () => {
    expect(parseWebVtt('WEBVTT\n\n00:00.000 --> 00:01.000\nfirst line\n<i></i>\n  second line  ')[0].text)
      .toBe('first line\nsecond line');
  });

  it('skips NOTE, STYLE and REGION blocks', () => {
    const vtt = [
      'WEBVTT',
      'NOTE a comment\nwith two lines',
      'STYLE\n::cue { color: red }',
      'REGION\nid:fred',
      'NOTE',
      '00:00.000 --> 00:01.000\nHi',
    ].join('\n\n');
    expect(parseWebVtt(vtt)).toEqual([{ start: '00:00.000', end: '00:01.000', text: 'Hi' }]);
  });

  it('does not take a cue text that starts with NOTE for a comment', () => {
    expect(parseWebVtt('WEBVTT\n\n00:00.000 --> 00:01.000\nNOTE this down')[0].text).toBe('NOTE this down');
  });

  it('skips cues with no text and cues whose timing line does not parse', () => {
    const vtt = [
      'WEBVTT',
      '00:00.000 --> 00:01.000',
      '00:00.000 --> 00:01.000\n<b> </b>',
      '0:00.000 --> 00:01.000\nshort minutes',
      '00:00.00 --> 00:01.000\nshort fraction',
      '00:00.000 --> \nno end',
      '00:00.000 -> 00:01.000\nnot an arrow',
      'id\nnot a timing line\ntext',
      '00:02.000 --> 00:03.000\nkept',
    ].join('\n\n');
    expect(parseWebVtt(vtt)).toEqual([{ start: '00:02.000', end: '00:03.000', text: 'kept' }]);
  });

  it('tolerates several blank lines and whitespace-only separator lines between cues', () => {
    expect(parseWebVtt('WEBVTT\n\n\n\n00:00.000 --> 00:01.000\nA\n \t\n00:01.000 --> 00:02.000\nB\n\n\n'))
      .toEqual([
        { start: '00:00.000', end: '00:01.000', text: 'A' },
        { start: '00:01.000', end: '00:02.000', text: 'B' },
      ]);
  });

  it('returns no cues for a header-only file', () => {
    expect(parseWebVtt('WEBVTT')).toEqual([]);
    expect(parseWebVtt('WEBVTT\n')).toEqual([]);
  });

  it.each([
    ['empty content', ''],
    ['an HTML page', '<html><body>Not found</body></html>'],
    ['a word that only starts with WEBVTT', 'WEBVTTX\n\n00:00.000 --> 00:01.000\nHi'],
    ['a lowercase header', 'webvtt\n\n00:00.000 --> 00:01.000\nHi'],
    ['a header after a blank line', '\nWEBVTT\n\n00:00.000 --> 00:01.000\nHi'],
  ])('refuses %s as not WebVTT', (_name, input) => {
    let thrown: unknown;
    try {
      parseWebVtt(input);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(CliError);
    expect((thrown as CliError).code).toBe('unknown');
    expect((thrown as CliError).message).toBe('The transcript Slack returned is not a WebVTT file');
  });

  it('accepts a tab right after WEBVTT', () => {
    expect(parseWebVtt('WEBVTT\tSlack\n\n00:00.000 --> 00:01.000\nHi')).toHaveLength(1);
  });
});

describe('transcriptText', () => {
  it('joins the cue texts with newlines', () => {
    expect(transcriptText([
      { start: '00:00.000', end: '00:01.000', text: 'one' },
      { start: '00:01.000', end: '00:02.000', text: 'two\nlines' },
    ])).toBe('one\ntwo\nlines');
  });

  it('is empty for no cues', () => {
    expect(transcriptText([])).toBe('');
  });
});

describe('transcriptUrl', () => {
  const clip: SlackFile = {
    id: 'F0123456789',
    mimetype: 'audio/webm',
    vtt: VTT_URL,
    transcription: { status: 'complete', locale: 'en-US' },
  };

  function thrownBy(file: SlackFile): CliError {
    try {
      transcriptUrl(file);
    } catch (err) {
      return err as CliError;
    }
    throw new Error('transcriptUrl did not throw');
  }

  it('returns the vtt URL of a complete transcript', () => {
    expect(transcriptUrl(clip)).toBe(VTT_URL);
  });

  it('refuses a complete transcript without a vtt URL', () => {
    const err = thrownBy({ ...clip, vtt: undefined });
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toBe('Slack reports this clip\'s transcript as complete but returned no transcript file');
    expect(thrownBy({ ...clip, vtt: '' })).toBeInstanceOf(NotFoundError);
  });

  it('refuses a clip that is still being transcribed, with a hint to retry', () => {
    const err = thrownBy({ ...clip, transcription: { status: 'processing' } });
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toBe('Slack is still transcribing this clip');
    expect(err.hint).toBe('Try again in a minute');
  });

  it('refuses a clip Slack could not transcribe, even when a vtt URL is present', () => {
    const err = thrownBy({ ...clip, transcription: { status: 'failed' } });
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toBe('Slack could not transcribe this clip');
  });

  it.each([
    ['status none', { transcription: { status: 'none' } }],
    ['no transcription object', { transcription: undefined }],
    ['a transcription object without status', { transcription: { locale: 'en-US' } }],
    ['a vtt URL but no transcription', { transcription: undefined, vtt: VTT_URL }],
    ['a video MIME type with parameters', { mimetype: 'Video/MP4; codecs="avc1"', transcription: undefined }],
  ])('refuses a clip with %s as having no transcript', (_name, override) => {
    const err = thrownBy({ ...clip, ...override });
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toBe('This clip has no transcript');
  });

  it.each([
    ['a PDF', { mimetype: 'application/pdf' }, 'application/pdf'],
    ['a text file', { mimetype: 'text/plain' }, 'text/plain'],
    ['no MIME type', { mimetype: undefined }, 'unknown MIME type'],
    ['an empty MIME type', { mimetype: '' }, 'unknown MIME type'],
  ])('refuses %s as not a clip', (_name, override, shown) => {
    const err = thrownBy({ ...clip, ...override, transcription: undefined });
    expect(err).toBeInstanceOf(InvalidInputError);
    expect(err.message).toBe(`This file is not an audio or video clip (${shown}). Only clips have transcripts.`);
  });

  it('names an unknown status', () => {
    const err = thrownBy({ ...clip, transcription: { status: 'queued' } });
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err.message).toBe('This clip has no readable transcript (transcription status: queued)');
  });
});

describe('parseTranscriptFormat', () => {
  it('accepts text and vtt', () => {
    expect(parseTranscriptFormat('text', false)).toBe('text');
    expect(parseTranscriptFormat('vtt', false)).toBe('vtt');
    expect(parseTranscriptFormat('text', true)).toBe('text');
  });

  it.each(['srt', 'VTT', 'Text', '', ' vtt'])('refuses %j', (value) => {
    expect(() => parseTranscriptFormat(value, false)).toThrow(new InvalidInputError('--format must be one of: text, vtt'));
  });

  it('refuses vtt with --json', () => {
    expect(() => parseTranscriptFormat('vtt', true)).toThrow(new InvalidInputError('--format vtt cannot be combined with --json'));
  });
});
