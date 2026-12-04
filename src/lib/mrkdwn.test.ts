import { describe, expect, it } from 'bun:test';
import { extractDraftText } from './drafts';
import { parseMrkdwn } from './mrkdwn';

function elements(text: string) {
  return parseMrkdwn(text)[0].elements[0].elements;
}

describe('parseMrkdwn', () => {
  it('returns plain text as-is', () => {
    expect(elements('hello world')).toEqual([
      { type: 'text', text: 'hello world' },
    ]);
  });

  it('parses *bold*', () => {
    expect(elements('hello *world*')).toEqual([
      { type: 'text', text: 'hello ' },
      { type: 'text', text: 'world', style: { bold: true } },
    ]);
  });

  it('parses _italic_', () => {
    expect(elements('hello _world_')).toEqual([
      { type: 'text', text: 'hello ' },
      { type: 'text', text: 'world', style: { italic: true } },
    ]);
  });

  it('parses ~strike~', () => {
    expect(elements('hello ~world~')).toEqual([
      { type: 'text', text: 'hello ' },
      { type: 'text', text: 'world', style: { strike: true } },
    ]);
  });

  it('parses `code`', () => {
    expect(elements('hello `world`')).toEqual([
      { type: 'text', text: 'hello ' },
      { type: 'text', text: 'world', style: { code: true } },
    ]);
  });

  it('parses multiple formats in one line', () => {
    expect(elements('*bold* and _italic_')).toEqual([
      { type: 'text', text: 'bold', style: { bold: true } },
      { type: 'text', text: ' and ' },
      { type: 'text', text: 'italic', style: { italic: true } },
    ]);
  });

  it('parses nested *_bold italic_*', () => {
    expect(elements('*_bold italic_*')).toEqual([
      { type: 'text', text: 'bold italic', style: { italic: true, bold: true } },
    ]);
  });

  it('does not match markers with spaces inside', () => {
    expect(elements('not * bold *')).toEqual([
      { type: 'text', text: 'not * bold *' },
    ]);
  });

  it('does not match empty markers', () => {
    expect(elements('nothing ** here')).toEqual([
      { type: 'text', text: 'nothing ** here' },
    ]);
  });

  it('does not parse formatting inside `code`', () => {
    expect(elements('`*not bold*`')).toEqual([
      { type: 'text', text: '*not bold*', style: { code: true } },
    ]);
  });

  it('handles unmatched markers as plain text', () => {
    expect(elements('hello *world')).toEqual([
      { type: 'text', text: 'hello *world' },
    ]);
  });

  it('handles text after formatted text', () => {
    expect(elements('*bold* then plain')).toEqual([
      { type: 'text', text: 'bold', style: { bold: true } },
      { type: 'text', text: ' then plain' },
    ]);
  });

  it('returns valid rich_text block structure', () => {
    const result = parseMrkdwn('*hello*');
    expect(result).toEqual([{
      type: 'rich_text',
      elements: [{
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: 'hello', style: { bold: true } },
        ],
      }],
    }]);
  });

  it('preserves newlines in text elements', () => {
    // Newlines must be embedded in text, not split into separate sections.
    // Slack's draft composer renders multiple sections inline (no breaks),
    // but correctly preserves \n within text elements.
    const result = parseMrkdwn('line one\nline two');
    expect(result).toEqual([{
      type: 'rich_text',
      elements: [{
        type: 'rich_text_section',
        elements: [{ type: 'text', text: 'line one\nline two' }],
      }],
    }]);
  });

  it('preserves newlines with formatting', () => {
    const result = parseMrkdwn('*bold*\nplain');
    expect(result).toEqual([{
      type: 'rich_text',
      elements: [{
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: 'bold', style: { bold: true } },
          { type: 'text', text: '\nplain' },
        ],
      }],
    }]);
  });

  it('preserves multiple newlines', () => {
    const result = parseMrkdwn('above\n\nbelow');
    expect(result).toEqual([{
      type: 'rich_text',
      elements: [{
        type: 'rich_text_section',
        elements: [{ type: 'text', text: 'above\n\nbelow' }],
      }],
    }]);
  });

  it('does not pair underscores across two unrelated URLs', () => {
    const text =
      'https://example.com/a/merge_requests/1 and https://example.com/b/merge_requests/2';
    expect(elements(text)).toEqual([{ type: 'text', text }]);
  });

  it('does not treat an underscore inside a single identifier as emphasis', () => {
    expect(elements('see file_name.txt for details')).toEqual([
      { type: 'text', text: 'see file_name.txt for details' },
    ]);
  });

  it('still parses _italic_ when a later word also contains an underscore', () => {
    expect(elements('_this_ is about file_name.txt')).toEqual([
      { type: 'text', text: 'this', style: { italic: true } },
      { type: 'text', text: ' is about file_name.txt' },
    ]);
  });

  it('does not open emphasis on a marker directly after a word character', () => {
    expect(elements('snake_case_name stays literal')).toEqual([
      { type: 'text', text: 'snake_case_name stays literal' },
    ]);
  });

  it('does not open emphasis on a marker directly after a non-ASCII word character', () => {
    // Both Unicode forms of the same word: precomposed U+00E9, then e + U+0301.
    for (const cafe of ['caf\u00e9', 'cafe\u0301']) {
      expect(elements(`${cafe}_italic_ stays literal`)).toEqual([
        { type: 'text', text: `${cafe}_italic_ stays literal` },
      ]);
    }
  });

  it('does not open emphasis after an astral-plane word character', () => {
    // U+1D400 is a letter but occupies two UTF-16 units.
    expect(elements('\u{1D400}_italic_ stays literal')).toEqual([
      { type: 'text', text: '\u{1D400}_italic_ stays literal' },
    ]);
  });

  it('leaves an identifier-spanning underscore pair literal', () => {
    expect(elements('_start with file_name inside_')).toEqual([
      { type: 'text', text: '_start with file_name inside_' },
    ]);
  });

  it('applies bold, strike and code mid-word', () => {
    // Slack scopes the word-boundary rule to _italic_ only.
    expect(elements('*a*b')).toEqual([
      { type: 'text', text: 'a', style: { bold: true } },
      { type: 'text', text: 'b' },
    ]);
    expect(elements('a`b`c')).toEqual([
      { type: 'text', text: 'a' },
      { type: 'text', text: 'b', style: { code: true } },
      { type: 'text', text: 'c' },
    ]);
    expect(elements('~a~b')).toEqual([
      { type: 'text', text: 'a', style: { strike: true } },
      { type: 'text', text: 'b' },
    ]);
  });

  it('does not let a doubled marker swallow the adjacent one', () => {
    expect(elements('**bold**')).toEqual([
      { type: 'text', text: '*' },
      { type: 'text', text: 'bold', style: { bold: true } },
      { type: 'text', text: '*' },
    ]);
    expect(elements('~~strike~~')).toEqual([
      { type: 'text', text: '~' },
      { type: 'text', text: 'strike', style: { strike: true } },
      { type: 'text', text: '~' },
    ]);
  });

  it('does not match a space-padded _italic_ span', () => {
    expect(elements('_ spaced _')).toEqual([
      { type: 'text', text: '_ spaced _' },
    ]);
  });

  it('does not match a span padded on only one side', () => {
    expect(elements('*bold *')).toEqual([{ type: 'text', text: '*bold *' }]);
    expect(elements('* bold*')).toEqual([{ type: 'text', text: '* bold*' }]);
  });

  it('does not match empty markers for any marker', () => {
    expect(elements('__')).toEqual([{ type: 'text', text: '__' }]);
    expect(elements('``')).toEqual([{ type: 'text', text: '``' }]);
    expect(elements('~~')).toEqual([{ type: 'text', text: '~~' }]);
  });

  it('leaves an unterminated _ literal', () => {
    expect(elements('_italic')).toEqual([{ type: 'text', text: '_italic' }]);
  });

  it('merges three nested styles onto one element', () => {
    expect(elements('*_~x~_*')).toEqual([
      { type: 'text', text: 'x', style: { strike: true, italic: true, bold: true } },
    ]);
  });

  it('applies an outer style on top of an inner `code` span', () => {
    // The code span itself does not nest, but the bold wrapping it still merges in.
    expect(elements('*`a`*')).toEqual([
      { type: 'text', text: 'a', style: { code: true, bold: true } },
    ]);
  });

  it('collects plain text between two spans into a single element', () => {
    expect(elements('*a* mid *b*')).toEqual([
      { type: 'text', text: 'a', style: { bold: true } },
      { type: 'text', text: ' mid ' },
      { type: 'text', text: 'b', style: { bold: true } },
    ]);
  });

  it('emits no plain element between two adjacent spans', () => {
    expect(elements('*a*_b_')).toEqual([
      { type: 'text', text: 'a', style: { bold: true } },
      { type: 'text', text: 'b', style: { italic: true } },
    ]);
  });

  it('does not let a tilde in a URL swallow a later strike span', () => {
    expect(elements('see https://host/~user and ~important~')).toEqual([
      { type: 'text', text: 'see https://host/~user and ' },
      { type: 'text', text: 'important', style: { strike: true } },
    ]);
  });

  describe('angle-bracket tokens', () => {
    const tokenCases: [string, unknown][] = [
      ['<@U123ABC>', { type: 'user', user_id: 'U123ABC' }],
      ['<@U123ABC|rafael>', { type: 'user', user_id: 'U123ABC' }],
      ['<!subteam^S123>', { type: 'usergroup', usergroup_id: 'S123' }],
      ['<!subteam^S123|@eng>', { type: 'usergroup', usergroup_id: 'S123' }],
      ['<#C123ABC>', { type: 'channel', channel_id: 'C123ABC' }],
      ['<#C123ABC|general>', { type: 'channel', channel_id: 'C123ABC' }],
      ['<!here>', { type: 'broadcast', range: 'here' }],
      ['<!channel>', { type: 'broadcast', range: 'channel' }],
      ['<!everyone>', { type: 'broadcast', range: 'everyone' }],
      ['<https://example.com/a>', { type: 'link', url: 'https://example.com/a' }],
      ['<https://example.com/a|the docs>', { type: 'link', url: 'https://example.com/a', text: 'the docs' }],
      ['<mailto:a@b.co>', { type: 'link', url: 'mailto:a@b.co' }],
    ];

    it.each(tokenCases)('parses %s', (input, expected) => {
      expect(elements(input)).toEqual([expected] as ReturnType<typeof elements>);
    });

    it('keeps text and punctuation around a mention', () => {
      expect(elements('<@U1>, hi')).toEqual([
        { type: 'user', user_id: 'U1' },
        { type: 'text', text: ', hi' },
      ]);
    });

    it('does not glue text after a mention onto it', () => {
      expect(elements('<@U1> hello\nworld <#C1> ok')).toEqual([
        { type: 'user', user_id: 'U1' },
        { type: 'text', text: ' hello\nworld ' },
        { type: 'channel', channel_id: 'C1' },
        { type: 'text', text: ' ok' },
      ]);
    });

    it('does not glue text before a mention onto the previous text', () => {
      expect(elements('ping <@U1>')).toEqual([
        { type: 'text', text: 'ping ' },
        { type: 'user', user_id: 'U1' },
      ]);
    });

    it('keeps a bold user mention a user element', () => {
      expect(elements('*<@U123>*')).toEqual([
        { type: 'user', user_id: 'U123', style: { bold: true } },
      ]);
    });

    it('styles a mention nested in a longer span', () => {
      expect(elements('_hi <!here>_')).toEqual([
        { type: 'text', text: 'hi ', style: { italic: true } },
        { type: 'broadcast', range: 'here', style: { italic: true } },
      ]);
    });

    it('does not let an underscore in a URL open an italic span', () => {
      expect(elements('<https://host/a_b_c|link> and _it_')).toEqual([
        { type: 'link', url: 'https://host/a_b_c', text: 'link' },
        { type: 'text', text: ' and ' },
        { type: 'text', text: 'it', style: { italic: true } },
      ]);
    });

    it.each(['a < b', 'a < b > c', '<foo>', '<@lowercase>', '<https://a b>', '<!unknown>', 'x <@U1'])(
      'leaves %j as literal text',
      input => {
        expect(elements(input)).toEqual([{ type: 'text', text: input }]);
      },
    );
  });
  describe('backtick runs and fenced code (#583)', () => {
    const fenced = 'Before the block\n```\necho one\necho two\n```\nAfter the block';

    it('keeps a fenced block literal', () => {
      expect(elements(fenced)).toEqual([{ type: 'text', text: fenced }]);
    });

    it('round-trips a fenced block through the draft text', () => {
      // Through JSON, as the blocks travel to Slack and come back from drafts.list.
      const blocks: Array<Record<string, unknown>> = JSON.parse(JSON.stringify(parseMrkdwn(fenced)));
      expect(extractDraftText(blocks)).toBe(fenced);
    });

    it.each(['``', '```', '````', 'a ``` b', '```a` b', '```js\nconst x = 1;\n```'])(
      'leaves %j as literal text',
      input => {
        expect(elements(input)).toEqual([{ type: 'text', text: input }]);
      },
    );

    it('still parses a one-line `code` span inside a fenced block', () => {
      const text = '```\nrun `make` now\n```';
      expect(elements(text)).toEqual([
        { type: 'text', text: '```\nrun ' },
        { type: 'text', text: 'make', style: { code: true } },
        { type: 'text', text: ' now\n```' },
      ]);
    });

    it('still parses a `code` span next to a fence on the same line', () => {
      expect(elements('```x``` and `y`')).toEqual([
        { type: 'text', text: '```x``` and ' },
        { type: 'text', text: 'y', style: { code: true } },
      ]);
    });

    it('does not let a `code` span cross a newline', () => {
      expect(elements('`one\ntwo`')).toEqual([{ type: 'text', text: '`one\ntwo`' }]);
    });

    it('pairs a later backtick once a multi-line candidate is rejected', () => {
      expect(elements('`a\n`b`')).toEqual([
        { type: 'text', text: '`a\n' },
        { type: 'text', text: 'b', style: { code: true } },
      ]);
    });

    it('does not close a `code` span on the start of a backtick run', () => {
      expect(elements('`a```')).toEqual([{ type: 'text', text: '`a```' }]);
      expect(elements('`a``` b`')).toEqual([{ type: 'text', text: '`a``` b`' }]);
    });

    it('keeps a fence literal inside a bold span', () => {
      expect(elements('*see ``` here*')).toEqual([
        { type: 'text', text: 'see ``` here', style: { bold: true } },
      ]);
    });
  });
});
