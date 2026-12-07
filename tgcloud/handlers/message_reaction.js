import { db } from 'sdk';
import { eq } from 'sdk/db';
import { notificationTopics, reactionReports } from '../schema.js';
import { sendTopicNotification } from '../lib/notifications.js';

function describeReaction(reaction) {
  if (!Array.isArray(reaction) || reaction.length === 0) return 'sin reacción';
  return reaction.map(item => {
    if (!item || typeof item !== 'object') return 'reacción desconocida';
    if (item.type === 'custom_emoji') return 'emoji personalizado (ID: ' + String(item.custom_emoji_id ?? 'no disponible') + ')';
    if (item.type === 'emoji') return item.emoji ?? 'emoji';
    return item.emoji ?? item.type ?? 'reacción';
  }).join(', ');
}

function getPostLink(chat, messageId) {
  if (chat?.username) return 'https://t.me/' + chat.username + '/' + messageId;
  const chatId = String(chat?.id ?? '');
  if (/^-100\d+$/.test(chatId)) return 'https://t.me/c/' + chatId.slice(4) + '/' + messageId;
  return 'enlace no disponible';
}

export default async function (update) {
  const chat = update?.chat;
  const chatId = Number(chat?.id);
  const messageId = Number(update?.message_id);
  const user = update?.user;
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || !Number.isSafeInteger(Number(user?.id))) return;

  const reactionTopic = await db.select().from(notificationTopics)
    .where(eq(notificationTopics.topicKey, 'reactions')).get();
  if (!reactionTopic || !Number.isSafeInteger(Number(reactionTopic.chatId)) ||
      !Number.isSafeInteger(Number(reactionTopic.messageThreadId)) ||
      Number(reactionTopic.messageThreadId) <= 0 || Number(reactionTopic.chatId) === chatId) return;

  const oldReaction = describeReaction(update.old_reaction);
  const newReaction = describeReaction(update.new_reaction);
  if (JSON.stringify(update.old_reaction ?? []) === JSON.stringify(update.new_reaction ?? [])) return;

  const timestamp = Date.now();
  const reportKey = [chatId, messageId, Number(user.id), timestamp, oldReaction, newReaction].join(':');
  await db.insert(reactionReports).values({
    reportKey,
    channelId: chatId,
    messageId,
    userId: Number(user.id),
    reaction: newReaction,
    createdAt: timestamp,
  }).run();

  const displayName = [user.first_name, user.last_name].filter(part => typeof part === 'string' && part.trim()).join(' ') || 'Usuario';
  const username = user.username ? '@' + user.username : 'sin username';
  await sendTopicNotification('reactions', [
    '🔔 REACCIÓN ACTUALIZADA',
    'Canal: ' + String(chat.title ?? chat.username ?? chatId),
    'Publicación: ' + getPostLink(chat, messageId),
    'Usuario: ' + displayName,
    'Username: ' + username,
    'ID: ' + user.id,
    'Antes: ' + oldReaction,
    'Ahora: ' + newReaction,
  ].join('\n'));
}
