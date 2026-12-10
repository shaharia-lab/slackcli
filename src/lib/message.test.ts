import { describe, expect, it } from 'bun:test';
import { deleteMessage, fetchMessage, planMessageEdit, removeReaction } from './message.ts';
import type { SlackClient } from './slack-client.ts';

function createMockClient(
  authType: 'browser' | 'standard',
  overrides: {
    listMessages?: (ids: any) => Promise<any>;
    getConversationHistory?: (channel: string, opts: any) => Promise<any>;
  } = {},
): SlackClient {
  return {
    authType,
    listMessages: overrides.listMessages ?? (() => Promise.resolve({ messages: {} })),
    getConversationHistory: overrides.getConversationHistory ?? (() => Promise.resolve({ messages: [] })),
  } as unknown as SlackClient;
}

describe('fetchMessage', () => {
  describe('browser auth', () => {
    it('fetches a top-level message via messages.list', async () => {
      const client = createMockClient('browser', {
        listMessages: () => Promise.resolve({
          messages: {
            C123: [{ ts: '1.1', text: 'Hello', type: 'message', user: 'U1' }],
          },
        }),
      });

      const msg = await fetchMessage(client, 'C123', '1.1');
      expect(msg).toBeDefined();
      expect(msg!.text).toBe('Hello');
      expect(msg!.ts).toBe('1.1');
    });

    it('fetches a thread reply via messages.list', async () => {
      const client = createMockClient('browser', {
        listMessages: () => Promise.resolve({
          messages: {
            C123: [{ ts: '1.2', text: 'Reply', type: 'message', user: 'U1', thread_ts: '1.1' }],
          },
        }),
      });

      const msg = await fetchMessage(client, 'C123', '1.2');
      expect(msg).toBeDefined();
      expect(msg!.text).toBe('Reply');
      expect(msg!.thread_ts).toBe('1.1');
    });

    it('returns undefined when message not found', async () => {
      const client = createMockClient('browser', {
        listMessages: () => Promise.resolve({ messages: { C123: [] } }),
      });

      const msg = await fetchMessage(client, 'C123', '9.9');
      expect(msg).toBeUndefined();
    });

    it('returns undefined when channel not in response', async () => {
      const client = createMockClient('browser', {
        listMessages: () => Promise.resolve({ messages: {} }),
      });

      const msg = await fetchMessage(client, 'C_MISSING', '1.1');
      expect(msg).toBeUndefined();
    });
  });

  describe('browser auth refused with team_is_restricted (#597)', () => {
    const slackError = (code: string) => Object.assign(new Error(`Slack API error: ${code}`), { slackData: { ok: false, error: code } });

    it('falls back to conversations.history for a top-level message', async () => {
      let capturedOpts: any;
      const client = createMockClient('browser', {
        listMessages: () => Promise.reject(slackError('team_is_restricted')),
        getConversationHistory: (_channel: string, opts: any) => {
          capturedOpts = opts;
          return Promise.resolve({ messages: [{ ts: '1.1', text: 'Hello', type: 'message', user: 'U1' }] });
        },
      });

      const msg = await fetchMessage(client, 'C123', '1.1');
      expect(msg!.text).toBe('Hello');
      expect(capturedOpts).toEqual({ latest: '1.1', oldest: '1.1', inclusive: true, limit: 1 });
    });

    it('rethrows the original error when the fallback finds nothing (e.g. a thread reply)', async () => {
      const original = slackError('team_is_restricted');
      const client = createMockClient('browser', {
        listMessages: () => Promise.reject(original),
        getConversationHistory: () => Promise.resolve({ messages: [] }),
      });

      await expect(fetchMessage(client, 'C123', '1.2')).rejects.toBe(original);
    });

    it('does not fall back on any other Slack error', async () => {
      let historyCalled = false;
      const original = slackError('channel_not_found');
      const client = createMockClient('browser', {
        listMessages: () => Promise.reject(original),
        getConversationHistory: () => {
          historyCalled = true;
          return Promise.resolve({ messages: [] });
        },
      });

      await expect(fetchMessage(client, 'C123', '1.1')).rejects.toBe(original);
      expect(historyCalled).toBe(false);
    });

    it('does not fall back when the message only mentions the code', async () => {
      let historyCalled = false;
      const client = createMockClient('browser', {
        listMessages: () => Promise.reject(new Error('team_is_restricted')),
        getConversationHistory: () => {
          historyCalled = true;
          return Promise.resolve({ messages: [] });
        },
      });

      await expect(fetchMessage(client, 'C123', '1.1')).rejects.toThrow('team_is_restricted');
      expect(historyCalled).toBe(false);
    });
  });

  describe('standard auth', () => {
    it('fetches a top-level message via conversations.history', async () => {
      const client = createMockClient('standard', {
        getConversationHistory: () => Promise.resolve({
          messages: [{ ts: '1.1', text: 'Hello', type: 'message', user: 'U1' }],
        }),
      });

      const msg = await fetchMessage(client, 'C123', '1.1');
      expect(msg).toBeDefined();
      expect(msg!.text).toBe('Hello');
    });

    it('passes correct timestamp range to conversations.history', async () => {
      let capturedOpts: any;
      const client = createMockClient('standard', {
        getConversationHistory: (_channel: string, opts: any) => {
          capturedOpts = opts;
          return Promise.resolve({ messages: [] });
        },
      });

      await fetchMessage(client, 'C123', '1744346513.339549');
      expect(capturedOpts.latest).toBe('1744346513.339549');
      expect(capturedOpts.oldest).toBe('1744346513.339549');
      expect(capturedOpts.inclusive).toBe(true);
      expect(capturedOpts.limit).toBe(1);
    });

    it('returns undefined for thread replies (known limitation)', async () => {
      const client = createMockClient('standard', {
        getConversationHistory: () => Promise.resolve({ messages: [] }),
      });

      // Thread replies don't appear in conversations.history, and we can't
      // call conversations.replies without the parent thread_ts
      const msg = await fetchMessage(client, 'C123', '1.2');
      expect(msg).toBeUndefined();
    });

    it('returns undefined when no messages match', async () => {
      const client = createMockClient('standard', {
        getConversationHistory: () => Promise.resolve({ messages: [] }),
      });

      const msg = await fetchMessage(client, 'C123', '9.9');
      expect(msg).toBeUndefined();
    });
  });

  it('uses messages.list for browser auth, not conversations.history', async () => {
    let listMessagesCalled = false;
    let historyCalled = false;

    const client = createMockClient('browser', {
      listMessages: () => {
        listMessagesCalled = true;
        return Promise.resolve({ messages: {} });
      },
      getConversationHistory: () => {
        historyCalled = true;
        return Promise.resolve({ messages: [] });
      },
    });

    await fetchMessage(client, 'C123', '1.1');
    expect(listMessagesCalled).toBe(true);
    expect(historyCalled).toBe(false);
  });

  it('uses conversations.history for standard auth, not messages.list', async () => {
    let listMessagesCalled = false;
    let historyCalled = false;

    const client = createMockClient('standard', {
      listMessages: () => {
        listMessagesCalled = true;
        return Promise.resolve({ messages: {} });
      },
      getConversationHistory: () => {
        historyCalled = true;
        return Promise.resolve({ messages: [] });
      },
    });

    await fetchMessage(client, 'C123', '1.1');
    expect(listMessagesCalled).toBe(false);
    expect(historyCalled).toBe(true);
  });
});

function slackRefusal(code: string): Error {
  return Object.assign(new Error(`Slack API error: ${code}`), { slackData: { ok: false, error: code } });
}

describe('deleteMessage', () => {
  it('deletes the message and reports it was not already gone', async () => {
    const calls: Array<[string, string]> = [];
    const client = {
      deleteMessage: (channel: string, ts: string) => {
        calls.push([channel, ts]);
        return Promise.resolve({ ok: true, channel, ts });
      },
    };

    const result = await deleteMessage(client, 'C123', '1.1');

    expect(calls).toEqual([['C123', '1.1']]);
    expect(result).toEqual({ channel_id: 'C123', ts: '1.1', deleted: true, already_deleted: false });
  });

  it('treats message_not_found as already deleted, so a retry succeeds', async () => {
    const client = { deleteMessage: () => Promise.reject(slackRefusal('message_not_found')) };

    const result = await deleteMessage(client, 'C123', '1.1');

    expect(result).toEqual({ channel_id: 'C123', ts: '1.1', deleted: false, already_deleted: true });
  });

  it.each(['cant_delete_message', 'channel_not_found', 'not_in_channel', 'missing_scope'])(
    'rethrows %s unchanged',
    async (code) => {
      const refusal = slackRefusal(code);
      const client = { deleteMessage: () => Promise.reject(refusal) };

      await expect(deleteMessage(client, 'C123', '1.1')).rejects.toBe(refusal);
    },
  );

  it('rethrows a failure that carries no Slack answer', async () => {
    const network = new Error('socket hang up');
    const client = { deleteMessage: () => Promise.reject(network) };

    await expect(deleteMessage(client, 'C123', '1.1')).rejects.toBe(network);
  });

  it('does not mistake message_not_found in the text alone for the Slack code', async () => {
    const lookalike = new Error('Slack API error: message_not_found');
    const client = { deleteMessage: () => Promise.reject(lookalike) };

    await expect(deleteMessage(client, 'C123', '1.1')).rejects.toBe(lookalike);
  });
});

describe('removeReaction', () => {
  it('removes the reaction and reports it was not already gone', async () => {
    const calls: Array<[string, string, string]> = [];
    const client = {
      removeReaction: (channel: string, ts: string, name: string) => {
        calls.push([channel, ts, name]);
        return Promise.resolve({ ok: true });
      },
    };

    const result = await removeReaction(client, 'C123', '1.1', 'eyes');

    expect(calls).toEqual([['C123', '1.1', 'eyes']]);
    expect(result).toEqual({ channel_id: 'C123', ts: '1.1', emoji: 'eyes', removed: true, already_removed: false });
  });

  it('treats no_reaction as already removed, so a retry succeeds', async () => {
    const client = { removeReaction: () => Promise.reject(slackRefusal('no_reaction')) };

    const result = await removeReaction(client, 'C123', '1.1', 'eyes');

    expect(result).toEqual({ channel_id: 'C123', ts: '1.1', emoji: 'eyes', removed: false, already_removed: true });
  });

  it.each(['message_not_found', 'channel_not_found', 'invalid_name', 'not_in_channel', 'missing_scope'])(
    'rethrows %s unchanged',
    async (code) => {
      const refusal = slackRefusal(code);
      const client = { removeReaction: () => Promise.reject(refusal) };

      await expect(removeReaction(client, 'C123', '1.1', 'eyes')).rejects.toBe(refusal);
    },
  );

  it('rethrows a failure that carries no Slack answer', async () => {
    const network = new Error('socket hang up');
    const client = { removeReaction: () => Promise.reject(network) };

    await expect(removeReaction(client, 'C123', '1.1', 'eyes')).rejects.toBe(network);
  });

  it('does not mistake no_reaction in the text alone for the Slack code', async () => {
    const lookalike = new Error('Slack API error: no_reaction');
    const client = { removeReaction: () => Promise.reject(lookalike) };

    await expect(removeReaction(client, 'C123', '1.1', 'eyes')).rejects.toBe(lookalike);
  });
});

describe('planMessageEdit (#591)', () => {
  const IMAGE = { type: 'image', slack_file: { id: 'F0123456789' }, alt_text: 'chart.png', image_width: 800 };

  it('sends the new text as sections followed by the kept images (browser)', async () => {
    const client = createMockClient('browser', {
      listMessages: () => Promise.resolve({
        messages: { C123: [{ ts: '1.1', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'old' } }, IMAGE] }] },
      }),
    });

    expect(await planMessageEdit(client, 'C123', '1.1', 'new\n\ntext')).toEqual({
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: 'new\n\ntext' } },
        { type: 'image', slack_file: { id: 'F0123456789' }, alt_text: 'chart.png' },
      ],
    });
  });

  it('reads through conversations.history on an app token', async () => {
    let read: unknown;
    const client = createMockClient('standard', {
      getConversationHistory: (channel, opts) => {
        read = { channel, opts };
        return Promise.resolve({ messages: [{ ts: '1.1', blocks: [IMAGE] }] });
      },
    });

    const plan = await planMessageEdit(client, 'C123', '1.1', 'new');
    expect(read).toEqual({ channel: 'C123', opts: { latest: '1.1', oldest: '1.1', inclusive: true, limit: 1 } });
    expect(plan.blocks).toHaveLength(2);
    expect(plan.warning).toBeUndefined();
  });

  it('plans a text-only edit for a message without images', async () => {
    const client = createMockClient('browser', {
      listMessages: () => Promise.resolve({
        messages: { C123: [{ ts: '1.1', blocks: [{ type: 'rich_text', elements: [] }] }] },
      }),
    });

    expect(await planMessageEdit(client, 'C123', '1.1', 'new')).toEqual({});
  });

  it('warns and falls back to text only when the read fails', async () => {
    const client = createMockClient('browser', {
      listMessages: () => Promise.reject(new Error('channel_not_found')),
    });

    const plan = await planMessageEdit(client, 'C123', '1.1', 'new');
    expect(plan.blocks).toBeUndefined();
    expect(plan.warning).toContain('Could not read the message (channel_not_found)');
    expect(plan.warning).toContain('text-only edit');
  });

  it('warns and falls back to text only when the message is not found', async () => {
    const client = createMockClient('standard');

    const plan = await planMessageEdit(client, 'C123', '1.1', 'new');
    expect(plan.blocks).toBeUndefined();
    expect(plan.warning).toContain('Could not find the message');
  });

  it('throws before any write when the new text breaks the block limits', async () => {
    const client = createMockClient('browser', {
      listMessages: () => Promise.resolve({ messages: { C123: [{ ts: '1.1', blocks: [IMAGE] }] } }),
    });

    await expect(planMessageEdit(client, 'C123', '1.1', 'x'.repeat(3_001))).rejects.toThrow('3000-character limit');
  });
});
