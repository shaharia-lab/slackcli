import { describe, expect, it, mock } from 'bun:test';
import { SECTION_SPLIT, broadcastImageSections, uploadBroadcastImages, waitForBroadcastImages } from './broadcast-images.ts';

describe('broadcast image sections', () => {
  it('keeps a fence together when paragraphs span multiple sections', () => {
    const first = 'a'.repeat(1_600);
    const fence = '```\r\n' + 'x'.repeat(750) + '\r\n\r\n' + 'y'.repeat(750) + '\r\n```';
    const last = 'b'.repeat(1_600);

    expect(broadcastImageSections([first, fence, last].join('\r\n\r\n'), ['chart.jpeg'])).toStrictEqual(
      [first, fence, last].map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } })),
    );
  });

  it.each(['', 'Output: '])('refuses an oversized fence before upload with prefix %j', (prefix) => {
    const text = prefix + '```\n' + 'x'.repeat(1_600) + '\n\n' + 'y'.repeat(1_600) + '\n```';
    expect(() => broadcastImageSections(text, ['chart.png'])).toThrow('3000-character limit');
  });

  it('keeps a fence opened mid-line together when text spans multiple sections', () => {
    const first = 'a'.repeat(1_600);
    const fence = 'Output: ```  \r\n' + 'x'.repeat(750) + '\r\n\r\n' + 'y'.repeat(750) + '\r\n```';

    expect(broadcastImageSections(`${first}\r\n\r\n${fence}`, ['chart.png'])).toStrictEqual(
      [first, fence].map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } })),
    );
  });

  it.each(['Use ``` like this', '``` with no closing fence'])(
    'can split after a lone delimiter in %s',
    (first) => {
      const long = 'a'.repeat(3_000);
      expect(broadcastImageSections(`${first}\n\n${long}`, ['chart.png'])).toStrictEqual(
        [first, long].map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } })),
      );
    },
  );

  it('preserves a paired fence after a literal delimiter in prose', () => {
    const first = 'Use ``` like this ' + 'a'.repeat(1_600);
    const fence = '```\n' + 'x'.repeat(750) + '\n\n' + 'y'.repeat(750) + '\n```';
    expect(broadcastImageSections(`${first}\n\n${fence}`, ['chart.png'])).toStrictEqual(
      [first, fence].map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } })),
    );
  });

  it('composes the section splitter into the original pattern', () => {
    // The single literal this was split from (#593); the parts must add up to it.
    const original = /(?:```(?=[\t ]*\r?\n)|^[\t ]*```)[\s\S]*?```|(\r?\n\r?\n)/gm;
    expect(SECTION_SPLIT.source).toBe(original.source);
    expect(SECTION_SPLIT.flags).toBe('gm');
  });

  const a = 'a'.repeat(1_600);
  const b = 'b'.repeat(1_600);
  const x = 'x'.repeat(750);
  const crlfFenceAfterText = 'Out: ```\r\n' + x + '\r\n\r\n' + x + '\r\n```';
  const indentedFence = '\t```\n' + x + '\n\n' + x + '\n```';
  const taggedFence = '```ts\n' + x + '\n\n' + x + '\n```';
  it.each([
    ['LF and CRLF blank lines', `${a}\n\n${b}\r\n\r\nshort`, [a, `${b}\r\n\r\nshort`]],
    ['a mixed LF/CRLF blank line', `${a}\n\r\n${b}`, [a, b]],
    ['a CRLF fence opened after text', `${a}\r\n\r\n${crlfFenceAfterText}\r\n\r\n${b}`, [a, crlfFenceAfterText, b]],
    ['an indented fence at line start', `${indentedFence}\n\n${a}`, [indentedFence, a]],
    ['two fences, each closed by its own delimiter', `${indentedFence}\n\n${indentedFence}`, [indentedFence, indentedFence]],
    ['a fence with a language tag after a paragraph', `${a}\n\n${taggedFence}`, [a, taggedFence]],
    ['an unclosed fence', `\`\`\` open\n\n${a}\n\n${b}`, [`\`\`\` open\n\n${a}`, b]],
  ])('splits %s exactly as before the refactor', (_label, message, expected) => {
    expect(broadcastImageSections(message, ['chart.png'])).toStrictEqual(
      expected.map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } })),
    );
  });

  it('counts both text and images toward the message block limit', () => {
    expect(() => broadcastImageSections('Results', Array(50).fill('chart.png'))).toThrow('at most 50');
  });
});

describe('broadcast image uploads', () => {
  const notFound = Object.assign(new Error('Upload is not visible yet'), { slackData: { error: 'file_not_found' } });
  const ready = { file: { mimetype: 'image/png', thumb_64: 'https://files.slack.test/chart' } };

  it('uses one backoff schedule for pending files and stops polling ready files', async () => {
    const files = ['figures/chart.png', 'graph.gif'];
    const client = {
      uploadFilesExternal: mock(async (_channel: string | undefined, _paths: string[]) => ({
        files: [{ id: 'F1' }, { id: 'F2' }],
      })),
      getFileInfo: mock(async (_id: string): Promise<unknown> => ready)
        .mockRejectedValueOnce(notFound)
        .mockResolvedValueOnce({ file: { mimetype: 'image/gif' } })
        .mockResolvedValueOnce(ready)
        .mockResolvedValueOnce({ file: { mimetype: 'image/gif' } }),
    };
    const sleep = mock(async (_ms: number) => {});

    const fileIds = await uploadBroadcastImages(client, files);
    expect(fileIds).toStrictEqual(['F1', 'F2']);
    expect(await waitForBroadcastImages(client, files, fileIds, sleep)).toStrictEqual([
      { type: 'image', slack_file: { id: 'F1' }, alt_text: 'chart.png' },
      { type: 'image', slack_file: { id: 'F2' }, alt_text: 'graph.gif' },
    ]);
    expect(client.uploadFilesExternal.mock.calls).toStrictEqual([[undefined, files]]);
    expect(client.getFileInfo.mock.calls).toStrictEqual([['F1'], ['F2'], ['F1'], ['F2'], ['F2']]);
    expect(sleep.mock.calls).toStrictEqual([[2_000], [4_000]]);
  });

  it('times out multiple pending files after one shared budget', async () => {
    const client = { getFileInfo: mock(async (_id: string) => ({ file: {} })) };
    const sleep = mock(async (_ms: number) => {});

    await expect(waitForBroadcastImages(client, ['chart.png', 'graph.png'], ['F1', 'F2'], sleep))
      .rejects.toMatchObject({ code: 'network', message: expect.stringContaining('chart.png (F1), graph.png (F2)') });
    expect(client.getFileInfo.mock.calls.map(([id]) => id))
      .toStrictEqual(Array.from({ length: 6 }, () => ['F1', 'F2']).flat());
    expect(sleep.mock.calls).toStrictEqual([[2_000], [4_000], [6_000], [8_000], [10_000]]);
  });

  it.each([
    ['a generic binary MIME type', { mimetype: 'application/octet-stream' }],
    ['no MIME type', {}],
  ] as const)('polls again when Slack reports %s', async (_label, file) => {
    const client = {
      getFileInfo: mock(async (_id: string): Promise<unknown> => ready)
        .mockResolvedValueOnce({ file: { ...file, original_w: '4', original_h: '4' } }),
    };
    const sleep = mock(async (_ms: number) => {});

    expect(await waitForBroadcastImages(client, ['chart.png'], ['F1'], sleep)).toStrictEqual([
      { type: 'image', slack_file: { id: 'F1' }, alt_text: 'chart.png' },
    ]);
    expect(client.getFileInfo.mock.calls).toStrictEqual([['F1'], ['F1']]);
    expect(sleep.mock.calls).toStrictEqual([[2_000]]);
  });

  it('does not retry a permanent files.info error', async () => {
    const missingScope = Object.assign(new Error('Missing files:read'), { slackData: { error: 'missing_scope' } });
    const client = {
      getFileInfo: mock(async () => { throw missingScope; }),
    };
    const sleep = mock(async (_ms: number) => {});

    await expect(waitForBroadcastImages(client, ['chart.png'], ['F1'], sleep)).rejects.toBe(missingScope);
    expect(client.getFileInfo).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([[['F1']], [['F1', 'F1']]])('refuses invalid upload IDs %j before polling', async (fileIds) => {
    const client = { getFileInfo: mock(async () => ready) };

    await expect(waitForBroadcastImages(client, ['one.png', 'two.png'], fileIds))
      .rejects.toMatchObject({ code: 'network', message: expect.stringContaining('distinct file ID') });
    expect(client.getFileInfo).not.toHaveBeenCalled();
  });
});
