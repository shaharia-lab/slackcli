import { imageMessageSections, keptImageBlocks } from './broadcast-images.ts';
import type { SlackClient } from './slack-client.ts';
import type { SlackMessage } from '../types/index.ts';

/**
 * Slack's answer from messages.list when a workspace-level browser session
 * belongs to a workspace that was migrated into an Enterprise Grid org (#597).
 * conversations.history still accepts that session.
 */
const TEAM_IS_RESTRICTED = 'team_is_restricted';

/**
 * Fetch a single message by channel ID and timestamp.
 *
 * Browser auth uses messages.list which resolves both top-level messages
 * and thread replies in a single call. When messages.list answers
 * team_is_restricted, the lookup falls back to conversations.history; if that
 * cannot resolve the message either (a thread reply), the original
 * team_is_restricted error is rethrown so the caller can explain it.
 *
 * Standard auth can only resolve top-level messages via conversations.history.
 * Thread replies require the parent thread_ts for conversations.replies, which
 * is not available when you only have the reply's timestamp. There is no public
 * Slack API to look up an arbitrary reply by timestamp alone.
 */
export async function fetchMessage(
  client: SlackClient,
  channelId: string,
  timestamp: string,
): Promise<SlackMessage | undefined> {
  if (client.authType === 'browser') {
    let response;
    try {
      response = await client.listMessages([{ channel: channelId, timestamps: [timestamp] }]);
    } catch (error) {
      if ((error as { slackData?: { error?: unknown } })?.slackData?.error !== TEAM_IS_RESTRICTED) throw error;
      const message = await fetchTopLevelMessage(client, channelId, timestamp);
      if (message) return message;
      throw error;
    }
    const msgs = response.messages?.[channelId] || [];
    return msgs[0];
  }

  // Standard auth: can only resolve top-level messages.
  return fetchTopLevelMessage(client, channelId, timestamp);
}

// conversations.history narrowed to exactly one timestamp: finds a top-level
// message, never a thread reply.
async function fetchTopLevelMessage(
  client: SlackClient,
  channelId: string,
  timestamp: string,
): Promise<SlackMessage | undefined> {
  const history = await client.getConversationHistory(channelId, {
    latest: timestamp,
    oldest: timestamp,
    inclusive: true,
    limit: 1,
  });
  return history.messages?.[0];
}

export interface EditPlan {
  /** Text sections followed by the message's image blocks; undefined for a text-only edit. */
  blocks?: Array<Record<string, unknown>>;
  /** Set when the message could not be read, so the edit falls back to text only. */
  warning?: string;
}

const TEXT_ONLY_FALLBACK = 'its images, if any, may be dropped by this text-only edit.';

/**
 * Plan the blocks for editing a message so its image blocks survive.
 * chat.update rebuilds a message from what it is sent, so a text-only update
 * removes the images. When the message has image blocks, the new text is sent
 * as mrkdwn sections followed by those images. A message without images, or
 * one that cannot be read, gets a text-only edit. A text too long for the
 * block limits throws InvalidInputError before anything is written.
 */
export async function planMessageEdit(
  client: SlackClient,
  channelId: string,
  timestamp: string,
  text: string,
): Promise<EditPlan> {
  let message: SlackMessage | undefined;
  try {
    message = await fetchMessage(client, channelId, timestamp);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { warning: `Could not read the message (${reason}); ${TEXT_ONLY_FALLBACK}` };
  }
  if (!message) {
    return { warning: `Could not find the message to read its blocks; ${TEXT_ONLY_FALLBACK}` };
  }
  const images = keptImageBlocks(message.blocks);
  if (images.length === 0) return {};
  return { blocks: [...imageMessageSections(text, images.length), ...images] };
}

export interface DeletedMessageResult {
  channel_id: string;
  ts: string;
  deleted: boolean;
  already_deleted: boolean;
}

/**
 * Delete a message the caller posted. Idempotent: Slack's message_not_found is
 * a success with `deleted: false, already_deleted: true`, so a retry is safe.
 * Slack cannot tell an already-deleted message from a wrong timestamp, so
 * callers must not claim a delete happened. Every other failure is rethrown.
 */
export async function deleteMessage(
  client: Pick<SlackClient, 'deleteMessage'>,
  channelId: string,
  timestamp: string,
): Promise<DeletedMessageResult> {
  try {
    await client.deleteMessage(channelId, timestamp);
    return { channel_id: channelId, ts: timestamp, deleted: true, already_deleted: false };
  } catch (error) {
    if ((error as { slackData?: { error?: unknown } })?.slackData?.error !== 'message_not_found') throw error;
    return { channel_id: channelId, ts: timestamp, deleted: false, already_deleted: true };
  }
}

export interface RemovedReactionResult {
  channel_id: string;
  ts: string;
  emoji: string;
  removed: boolean;
  already_removed: boolean;
}

/**
 * Remove the caller's own reaction from a message. Idempotent: Slack's
 * no_reaction is a success with `removed: false, already_removed: true`, so a
 * retry is safe. Every other failure is rethrown.
 */
export async function removeReaction(
  client: Pick<SlackClient, 'removeReaction'>,
  channelId: string,
  timestamp: string,
  emoji: string,
): Promise<RemovedReactionResult> {
  try {
    await client.removeReaction(channelId, timestamp, emoji);
    return { channel_id: channelId, ts: timestamp, emoji, removed: true, already_removed: false };
  } catch (error) {
    if ((error as { slackData?: { error?: unknown } })?.slackData?.error !== 'no_reaction') throw error;
    return { channel_id: channelId, ts: timestamp, emoji, removed: false, already_removed: true };
  }
}
