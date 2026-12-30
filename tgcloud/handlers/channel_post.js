import { api, db } from 'sdk';
import { eq } from 'sdk/db';
import { channels, channelRoutes, channelSettings, templates, postAlertKeys, notificationTopics, filterConfigs, filterRejections, filterSeenContent, filterDeliveryEvents, routeForwardSettings } from '../schema.js';
import { defaultFilterConfig, mergeFilterConfigs, evaluateFilters, filterFingerprint, isRepeatedContent, localDateKey } from '../lib/message_filters.js';
import { normalizeForwardConfig, normalizeTextLineBreaks, sendWithFloodProtection } from '../lib/forwarding.js';
import { sendTopicNotification } from '../lib/notifications.js';
import { mirrorToCerebro } from '../lib/cerebro.js';
import { renderAutoFormat, autoIsRichMessage } from '../lib/format_auto.js';


async function readFilterConfig(scopeKey) {
  try {
    const row = await db.select().from(filterConfigs).where(eq(filterConfigs.scopeKey, scopeKey)).get();
    return row ? JSON.parse(row.configJson || '{}') : null;
  } catch (error) {
    console.log('No se pudo leer la configuración de filtros', scopeKey, String(error));
    return null;
  }
}

async function effectiveFilterConfig(sourceId, route) {
  const [globalConfig, channelConfig, routeConfig] = await Promise.all([
    readFilterConfig('global'),
    readFilterConfig('channel:' + sourceId),
    readFilterConfig('route:' + route.routeKey),
  ]);
  return mergeFilterConfigs(defaultFilterConfig(), globalConfig, channelConfig, routeConfig);
}

function compactRejectionKey(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 'fr_' + (hash >>> 0).toString(36);
}

async function recordFilterRejection(post, route, sourceId, result, scopeKey) {
  const rejectionKey = compactRejectionKey([scopeKey, sourceId, post.message_id, result.key].join(':'));
  const behavior = result.behavior === 'review' ? 'review' : 'discard';
  try {
    await db.insert(filterRejections).values({
      rejectionKey,
      sourceChatId: sourceId,
      destinationChatId: Number(route.destinationChatId),
      sourceMessageId: Number(post.message_id),
      routeKey: String(route.routeKey),
      filterKey: String(result.key),
      reason: String(result.reason).slice(0, 500),
      behavior,
      status: behavior === 'review' ? 'pending' : 'rejected',
      createdAt: Date.now(),
    }).onConflictDoNothing().run();
  } catch (error) {
    console.log('No se pudo registrar el rechazo del filtro', rejectionKey, String(error));
  }

  if (behavior !== 'review') {
    await sendTopicNotification('errors', [
      '🚫 PUBLICACIÓN RECHAZADA POR FILTROS',
      'Origen: ' + String(post.chat?.title || sourceId),
      'Destino: ' + Number(route.destinationChatId),
      'Filtro: ' + String(result.key),
      'Motivo: ' + String(result.reason),
      'Mensaje: ' + Number(post.message_id),
    ].join('\n'));
  }
  if (behavior === 'review') {
    try {
      const errorTopic = await db.select().from(notificationTopics)
        .where(eq(notificationTopics.topicKey, 'errors')).get();
      if (!errorTopic) throw new Error('No está configurado el tema ERRORES del grupo central');
      await api.sendMessage({
        chat_id: Number(errorTopic.chatId),
        message_thread_id: Number(errorTopic.messageThreadId),
        text: [
          '⏳ PUBLICACIÓN EN REVISIÓN',
          'Origen: ' + String(post.chat?.title || sourceId),
          'Destino: ' + Number(route.destinationChatId),
          'Motivo: ' + String(result.reason),
          'Mensaje: ' + Number(post.message_id),
        ].join('\n'),
        reply_markup: { inline_keyboard: [[
          { text: '✅ Aprobar y reenviar', callback_data: 'admin:filterreview:approve:' + rejectionKey },
          { text: '🗑️ Descartar', callback_data: 'admin:filterreview:discard:' + rejectionKey },
        ]] },
      });
    } catch (error) {
      console.log('No se pudo notificar revisión pendiente; quedó guardada en la base de datos', rejectionKey, String(error));
    }
  }
}

async function checkRouteFilters(post, route, sourceId) {
  const config = await effectiveFilterConfig(sourceId, route);
  const scopeKey = 'route:' + route.routeKey;
  const shouldTrack = Boolean(config.quota?.enabled || (config.specific?.enabled && config.specific?.blockRepeated));
  const eventKey = shouldTrack ? scopeKey + ':' + sourceId + ':' + String(post.message_id) : '';
  const publicationKey = shouldTrack ? scopeKey + ':' + sourceId + ':' + String(post.media_group_id || post.message_id) : '';

  if (eventKey) {
    const existingEvent = await db.select().from(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, eventKey)).get();
    if (existingEvent) return { accepted: false, alreadyDelivered: true, config, scopeKey };
  }

  let result = evaluateFilters(post, config);
  let fingerprint = '';
  if (result.accepted && !post.media_group_id && config.specific?.enabled && config.specific?.blockRepeated) {
    fingerprint = sourceId + ':' + route.routeKey + ':' + filterFingerprint(post);
    const seen = await db.select().from(filterSeenContent).where(eq(filterSeenContent.fingerprint, fingerprint)).get();
    if (isRepeatedContent(post, config, seen?.createdAt, Date.now())) {
      result = {
        accepted: false,
        key: 'specific',
        reason: 'Se detectó una publicación repetida dentro del periodo configurado.',
        behavior: config.rejection?.perFilter?.specific || config.rejection?.default || 'discard',
      };
    }
  }

  let reserved = false;
  if (result.accepted && eventKey) {
    await db.insert(filterDeliveryEvents).values({
      eventKey, scopeKey, publicationKey, createdAt: Date.now(),
    }).onConflictDoNothing().run();
    reserved = true;
  }

  if (result.accepted && config.quota?.enabled && Number(config.quota.maxMessages) > 0) {
    const minutes = Math.max(1, Math.min(10080, Number(config.quota.windowMinutes) || 25));
    const cutoff = Date.now() - minutes * 60 * 1000;
    const events = await db.select().from(filterDeliveryEvents).all();
    const publications = new Set(events
      .filter(row => row.scopeKey === scopeKey && Number(row.createdAt) >= cutoff)
      .map(row => row.publicationKey || row.eventKey));
    if (publications.size > Number(config.quota.maxMessages)) {
      if (eventKey) await db.delete(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, eventKey)).run();
      reserved = false;
      result = {
        accepted: false,
        key: 'quota',
        reason: 'Se alcanzó el límite de ' + Number(config.quota.maxMessages) + ' publicaciones cada ' + minutes + ' minutos.',
        behavior: config.rejection?.perFilter?.quota || config.rejection?.default || 'discard',
      };
    }
  }

  if (result.accepted && config.quota?.enabled && Number(config.quota.dailyMaxMessages) > 0) {
    const timezone = config.time?.timezone || 'America/Mexico_City';
    const today = localDateKey(new Date(), timezone);
    const events = await db.select().from(filterDeliveryEvents).all();
    const dailyPublications = new Set(events
      .filter(row => row.scopeKey === scopeKey && localDateKey(new Date(Number(row.createdAt)), timezone) === today)
      .map(row => row.publicationKey || row.eventKey));
    if (dailyPublications.size > Number(config.quota.dailyMaxMessages)) {
      if (eventKey) await db.delete(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, eventKey)).run();
      reserved = false;
      result = {
        accepted: false,
        key: 'quota',
        reason: 'Se alcanzó el límite diario de ' + Number(config.quota.dailyMaxMessages) + ' publicaciones.',
        behavior: config.rejection?.perFilter?.quota || config.rejection?.default || 'discard',
      };
    }
  }

  if (!result.accepted) {
    await recordFilterRejection(post, route, sourceId, result, scopeKey);
    return { accepted: false, config, scopeKey, result };
  }
  return { accepted: true, config, scopeKey, eventKey, publicationKey, fingerprint, reserved };
}

async function recordRouteDelivery(check) {
  if (check.fingerprint) {
    try {
      await db.insert(filterSeenContent).values({
        fingerprint: check.fingerprint,
        sourceChatId: Number(check.fingerprint.split(':')[0]),
        createdAt: Date.now(),
      }).onConflictDoUpdate({
        target: filterSeenContent.fingerprint,
        set: { createdAt: Date.now() },
      }).run();
    } catch (error) {
      console.log('No se pudo registrar la huella de contenido', check.fingerprint, String(error));
    }
  }
}

async function releaseRouteDelivery(check) {
  if (!check?.reserved || !check.eventKey) return;
  try { await db.delete(filterDeliveryEvents).where(eq(filterDeliveryEvents.eventKey, check.eventKey)).run(); }
  catch (error) { console.log('No se pudo liberar la reserva de cuota', check.eventKey, String(error)); }
}

function publicationKind(post) {
  // Los reenvíos tienen su propia plantilla aunque incluyan texto o multimedia.
  if (post.forward_origin || post.forward_from || post.forward_from_chat || post.forward_sender_name) return 'forward';
  if (post.media_group_id) return 'album';
  if (post.photo) return 'photo';
  if (post.animation) return 'gif';
  if (post.video_note) return 'video_note';
  if (post.video) return 'video';
  if (post.audio || post.voice) return 'audio';
  if (post.document) return 'document';
  // Los enlaces pueden llegar como texto o como descripción de una foto/vídeo.
  const visibleText = String(post.text ?? post.caption ?? '');
  if (/https?:\/\/|t\.me\//i.test(visibleText)) return 'link';
  return 'text';
}

function getPublicationLink(chat, messageId) {
  if (chat?.username) return 'https://t.me/' + chat.username + '/' + messageId;
  const id = String(chat?.id ?? '');
  return /^-100\d+$/.test(id) ? 'https://t.me/c/' + id.slice(4) + '/' + messageId : '';
}

async function getChannelInviteLinks(chat, channelId, needsOpen, needsClosed) {
  let openLink = '';
  let closedLink = '';
  const username = String(chat?.username ?? '').replace(/^@/, '').trim();

  // Los canales públicos tienen un enlace abierto estable; no hace falta crear otro.
  if (username) openLink = 'https://t.me/' + username;

  if (!needsOpen && !needsClosed) return { openLink, closedLink };

  try {
    const bot = await api.getMe();
    const membership = await api.getChatMember({ chat_id: Number(channelId), user_id: bot.id });
    const canInvite = membership?.status === 'creator' ||
      (membership?.status === 'administrator' && membership?.can_invite_users === true);
    if (!canInvite) {
      console.log('No se pueden generar enlaces del canal: el bot no tiene permiso para invitar miembros', Number(channelId));
      return { openLink, closedLink };
    }

    if (needsOpen && !openLink) {
      const invite = await api.createChatInviteLink({
        chat_id: Number(channelId),
        creates_join_request: false,
        name: 'CANALES-BOT enlace abierto',
      });
      openLink = String(invite?.invite_link ?? '');
    }
    if (needsClosed) {
      const invite = await api.createChatInviteLink({
        chat_id: Number(channelId),
        creates_join_request: true,
        name: 'CANALES-BOT aprobación admin',
      });
      closedLink = String(invite?.invite_link ?? '');
    }
  } catch (error) {
    console.log('No se pudieron generar enlaces de invitación del canal', Number(channelId), String(error));
  }
  return { openLink, closedLink };
}

function applyTemplate(template, values) {
  let result = normalizeTextLineBreaks(template);
  for (const [key, value] of Object.entries(values)) {
    result = result.replace(new RegExp('\\{' + key + '\\}', 'gi'), normalizeTextLineBreaks(value));
  }
  return normalizeTextLineBreaks(result).trim();
}

function escapeHtml(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\"', '&quot;');
}

function resolveFormat(format, body = '') {
  const selected = String(format ?? 'OFF').toUpperCase();
  if (selected !== 'AUTO') return selected;
  const source = String(body ?? '');
  try {
    const parsed = JSON.parse(source);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
        (typeof parsed.html === 'string' || typeof parsed.markdown === 'string' || Array.isArray(parsed.blocks))) {
      return 'RICH_MESSAGE';
    }
  } catch {}
  // AUTO ya no elige un solo formato: mezcla HTML + Markdown/MarkdownV2
  // y blockquote contraído en entities simultáneas (lib/format_auto.js).
  return 'AUTO';
}

function parseMode(format) {
  const value = String(format ?? 'HTML').toUpperCase();
  if (value === 'HTML') return 'HTML';
  if (value === 'MARKDOWN') return 'Markdown';
  if (value === 'MARKDOWNV2') return 'MarkdownV2';
  return undefined;
}

function appendHashtags(text, configured) {
  const tags = String(configured ?? '').match(/#[\p{L}\p{N}_]+/gu) ?? [];
  if (!tags.length) return String(text ?? '');
  let result = String(text ?? '').trim();
  const existing = new Set((result.match(/#[\p{L}\p{N}_]+/gu) ?? []).map(tag => tag.toLocaleLowerCase('es-MX')));
  const missing = tags.filter((tag, index) =>
    !existing.has(tag.toLocaleLowerCase('es-MX')) &&
    tags.findIndex(other => other.toLocaleLowerCase('es-MX') === tag.toLocaleLowerCase('es-MX')) === index
  );
  if (missing.length) result = [result, missing.join(' ')].filter(Boolean).join('\n\n');
  return result;
}

async function completeManualPublication(post, channelId) {
  const settings = await db.select().from(channelSettings)
    .where(eq(channelSettings.channelId, channelId)).get();
  const kind = publicationKind(post);
  const templateRows = await db.select().from(templates)
    .where(eq(templates.channelId, channelId)).all();
  // La plantilla específica prevalece; si no existe, la predeterminada es global
  // y completa automáticamente cualquier tipo de publicación del canal.
  const specificTemplate = templateRows.find(row => row.kind === kind) ?? null;
  const defaultTemplate = templateRows.find(row => row.kind === 'default') ?? null;
  // Una fila específica sin texto (p. ej. creada solo para guardar botones)
  // no debe tapar la plantilla predeterminada del canal.
  const template = (String(specificTemplate?.body ?? '').trim() ? specificTemplate : null)
    ?? (String(defaultTemplate?.body ?? '').trim() ? defaultTemplate : null)
    ?? specificTemplate
    ?? defaultTemplate;

  // {vacio} is the highest-priority opt-out: no template, correction, hashtags, signature or buttons.
  if (/\{vacio\}/i.test(String(template?.body ?? ''))) return;

  const rawOriginal = normalizeTextLineBreaks(post.text ?? post.caption ?? '');
  const format = resolveFormat(template?.format ?? 'OFF', template?.body);
  const corrected = Number(settings?.textCorrectionEnabled) ? rawOriginal
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/([,;!?])([^\s])/g, '$1 $2')
    .trim()
    .replace(/^([a-záéíóúñ])/u, char => char.toLocaleUpperCase('es-MX'))
    : rawOriginal;
  const detectedLink = corrected.match(/https?:\/\/\S+|t\.me\/\S+/i)?.[0] ?? '';
  const permalink = getPublicationLink(post.chat, post.message_id);
  const templateText = [template?.body, settings?.descriptionTemplate, settings?.missingDataText].map(normalizeTextLineBreaks).join('\n');
  const needsOpenInvite = /\{enlace\}/i.test(templateText);
  const needsClosedInvite = /\{enlace_cerrado\}/i.test(templateText);
  const { openLink, closedLink } = await getChannelInviteLinks(post.chat, channelId, needsOpenInvite, needsClosedInvite);
  const date = new Intl.DateTimeFormat('es-MX', {
    timeZone: 'America/Mexico_City', dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date());
  const channelName = String(post.chat.title ?? post.chat.username ?? channelId);
  const descriptionSource = String(settings?.descriptionTemplate ?? '');
  const values = {
    contenido: rawOriginal,
    texto: corrected,
    titulo: rawOriginal.split('\n')[0] ?? '',
    descripcion: rawOriginal,
    enlace: openLink,
    enlace_cerrado: closedLink,
    hashtags: String(settings?.hashtags ?? '').trim(),
    firma: Number(settings?.signatureEnabled) ? String(settings?.signatureText ?? '').trim() : '',
    fecha: date,
    canal: channelName,
  };
  if (descriptionSource) values.descripcion = applyTemplate(descriptionSource, { ...values, contenido: rawOriginal, texto: corrected, descripcion: rawOriginal });
  if (format === 'MARKDOWN' || format === 'MARKDOWNV2') {
    const escapeMarkdown = format === 'MARKDOWNV2'
      ? value => String(value ?? '').replace(/([_*\[\]()~`>#+=|{}.!\-])/g, '\\$1')
      : value => String(value ?? '').replace(/([_*`\[])/g, '\\$1');
    values.contenido = escapeMarkdown(values.contenido);
    values.texto = escapeMarkdown(values.texto);
    values.titulo = escapeMarkdown(values.titulo);
    values.descripcion = escapeMarkdown(values.descripcion);
    values.hashtags = escapeMarkdown(values.hashtags);
    values.firma = escapeMarkdown(values.firma);
    values.canal = escapeMarkdown(values.canal);
    values.fecha = escapeMarkdown(values.fecha);
  }
  if (format === 'HTML') {
    values.enlace = escapeHtml(values.enlace);
    values.contenido = escapeHtml(values.contenido);
    values.texto = escapeHtml(values.texto);
    values.titulo = escapeHtml(values.titulo);
    values.descripcion = escapeHtml(values.descripcion);
    values.hashtags = escapeHtml(values.hashtags);
    values.firma = escapeHtml(values.firma);
    values.canal = escapeHtml(values.canal);
  }

  const originalEntities = (Array.isArray(post.caption_entities) ? post.caption_entities : post.entities) ?? [];
  const clippedEntities = limit => originalEntities.filter(entity => entity.offset + entity.length <= limit);
  let rendered;
  if (format === 'AUTO' && template?.body) {
    const autoValues = {
      ...values,
      firma: renderAutoFormat(values.firma),
      contenido: { text: rawOriginal, entities: originalEntities },
      texto: { text: corrected, entities: corrected === rawOriginal ? originalEntities : [] },
      titulo: { text: values.titulo, entities: clippedEntities(values.titulo.length) },
      descripcion: descriptionSource
        ? renderAutoFormat(descriptionSource, {
            ...values,
            contenido: { text: rawOriginal, entities: originalEntities },
            texto: { text: corrected, entities: corrected === rawOriginal ? originalEntities : [] },
            descripcion: { text: rawOriginal, entities: originalEntities },
          })
        : { text: rawOriginal, entities: originalEntities },
    };
    rendered = renderAutoFormat(template.body, autoValues);
  } else if (format === 'AUTO' && !template?.body) {
    rendered = { text: corrected, entities: corrected === rawOriginal ? originalEntities : [] };
  } else {
    rendered = { text: template?.body ? applyTemplate(template.body, values) : corrected, entities: [] };
  }
  if (!rendered.text && settings?.missingDataText) {
    rendered = format === 'AUTO'
      ? renderAutoFormat(settings.missingDataText, values)
      : { text: applyTemplate(settings.missingDataText, values), entities: [] };
  }
  const appendRendered = (current, addition) => {
    const extra = typeof addition === 'string' ? { text: addition, entities: [] } : addition;
    if (!extra.text) return current;
    const base = current.text ? current.text.length + 2 : 0;
    return {
      text: [current.text, extra.text].filter(Boolean).join('\n\n'),
      entities: [...current.entities, ...extra.entities.map(entity => ({ ...entity, offset: base + entity.offset }))],
    };
  };
  if (settings?.hashtags && !String(template?.body ?? '').includes('{hashtags}')) {
    const withTags = appendHashtags(rendered.text, settings.hashtags);
    if (withTags !== rendered.text) rendered = appendRendered(rendered, withTags.slice(rendered.text.length).trim());
  }
  const signature = Number(settings?.signatureEnabled) ? String(settings?.signatureText ?? '').trim() : '';
  if (signature && !/\{firma\}/i.test(String(template?.body ?? ''))) {
    rendered = appendRendered(rendered, format === 'AUTO' ? renderAutoFormat(signature) : (format === 'HTML' ? escapeHtml(signature) : signature));
  }
  const output = rendered.text;
  const outputEntities = rendered.entities;

  let buttons = [];
  for (const source of [specificTemplate, template]) {
    try {
      const parsed = JSON.parse(source?.buttonsJson || '[]');
      if (Array.isArray(parsed) && parsed.length) { buttons = parsed; break; }
    } catch (error) {
      console.log('Botones inválidos en plantilla del canal', channelId, kind, String(error));
    }
  }

  const isMedia = Boolean(post.photo || post.video || post.animation || post.document || post.audio || post.voice || post.video_note);
  // Telegram entrega cada elemento de un álbum como un mensaje independiente.
  // La llamada solo se realiza para un elemento elegido del grupo; por eso puede
  // añadir caption y botones aunque el elemento original no tuviera caption.
  const canEditContent = !post.video_note;
  const replyMarkup = buttons.length ? { inline_keyboard: buttons } : undefined;

  if (format === 'RICH_MESSAGE' && template?.body && canEditContent) {
    try {
      const richMessage = JSON.parse(template.body);
      const replaceRich = value => {
        if (typeof value === 'string') return applyTemplate(value, values);
        if (Array.isArray(value)) return value.map(replaceRich);
        if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceRich(item)]));
        return value;
      };
      const rich = replaceRich(richMessage);
      // Apply automatic channel extras to RichMessage text fields too, unless the template places them explicitly.
      if (rich && typeof rich === 'object') {
        const richKey = typeof rich.html === 'string' ? 'html' : typeof rich.markdown === 'string' ? 'markdown' : '';
        if (richKey) {
          let richText = rich[richKey];
          if (settings?.hashtags && !/\{hashtags\}/i.test(String(template?.body ?? ''))) richText = appendHashtags(richText, settings.hashtags);
          if (signature && !/\{firma\}/i.test(String(template?.body ?? ''))) richText = [String(richText).trim(), richKey === 'html' ? escapeHtml(signature) : signature].filter(Boolean).join('\n\n');
          rich[richKey] = richText;
        }
      }
      if (!isMedia && rich && typeof rich === 'object' &&
          (typeof rich.html === 'string' || typeof rich.markdown === 'string' || Array.isArray(rich.blocks))) {
        await api.editMessageText({
          chat_id: channelId, message_id: post.message_id,
          rich_message: rich,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        return;
      }
      // Captions do not accept a full RichMessage block tree; use a supported text field only.
      const richText = typeof rich?.html === 'string' ? rich.html : typeof rich?.markdown === 'string' ? rich.markdown : '';
      if (isMedia && richText) {
        await api.editMessageCaption({
          chat_id: channelId, message_id: post.message_id, caption: richText,
          ...(typeof rich?.html === 'string' ? { parse_mode: 'HTML' } : {}),
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        return;
      }
      console.log('RICH_MESSAGE necesita html, markdown o blocks; en captions solo se admiten html/markdown', channelId, post.message_id);
    } catch (error) {
      console.log('No se pudo aplicar RICH_MESSAGE a la publicación manual', channelId, post.message_id, String(error));
    }
  }
  if (format === 'RICH_MESSAGE') {
    // Never fall through and replace the post with the raw JSON if rich editing fails.
    if (replyMarkup) {
      try { await api.editMessageReplyMarkup({ chat_id: channelId, message_id: post.message_id, reply_markup: replyMarkup }); }
      catch (error) { console.log('No se pudieron añadir botones tras un fallo de RICH_MESSAGE', channelId, post.message_id, String(error)); }
    }
    return;
  }

  const mode = parseMode(format);
  const contentChanged = canEditContent && output !== rawOriginal && Boolean(output);
  if (contentChanged) {
    const args = {
      chat_id: channelId,
      message_id: post.message_id,
      [isMedia ? 'caption' : 'text']: output,
      ...(mode ? { parse_mode: mode } : {}),
      ...(format === 'AUTO' && outputEntities.length
        ? (isMedia ? { caption_entities: outputEntities } : { entities: outputEntities })
        : {}),
      ...(!mode && format !== 'AUTO' && rawOriginal && output.startsWith(rawOriginal)
        ? (isMedia
          ? (Array.isArray(post.caption_entities) ? { caption_entities: post.caption_entities } : {})
          : (Array.isArray(post.entities) ? { entities: post.entities } : {}))
        : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };
    const limit = isMedia ? 1024 : 4096;
    try {
      if (output.length > limit) throw new Error('La plantilla supera el límite de Telegram (' + output.length + '/' + limit + ')');
      if (isMedia) await api.editMessageCaption(args);
      else await api.editMessageText(args);
      return;
    } catch (error) {
      console.log('No se pudo aplicar la plantilla con formato; se reintenta en texto plano', channelId, post.message_id, String(error));
      // Respaldo: texto plano recortado al límite, para que la plantilla
      // se aplique aunque el formato o la longitud hagan fallar la edición.
      let plain = output;
      if (format === 'HTML') {
        plain = plain.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
          .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
      }
      if (plain.length > limit) plain = plain.slice(0, limit - 1).trimEnd() + '…';
      try {
        const plainArgs = {
          chat_id: channelId,
          message_id: post.message_id,
          [isMedia ? 'caption' : 'text']: plain,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        };
        if (isMedia) await api.editMessageCaption(plainArgs);
        else await api.editMessageText(plainArgs);
        return;
      } catch (plainError) {
        console.log('No se pudo aplicar la plantilla al mensaje manual', channelId, post.message_id, String(plainError));
      }
    }
  }

  if (replyMarkup) {
    try {
      await api.editMessageReplyMarkup({
        chat_id: channelId,
        message_id: post.message_id,
        reply_markup: replyMarkup,
      });
    } catch (error) {
      console.log('No se pudieron añadir los botones a la publicación manual', channelId, post.message_id, String(error));
    }
  }
}

export default async function (post) {
  if (!post?.chat?.id || !post?.message_id) return;
  const sourceId = Number(post.chat.id);
  const connected = await db.select().from(channels).where(eq(channels.chatId, sourceId)).get();

  // En un entorno serverless no asumimos estado en memoria ni ejecutamos rutas
  // de canales que no estén registrados y activos en la base de datos.
  if (!connected || !Number(connected.active)) return;
  // Espejo a Control Bots no bloqueante, solo canales conectados y activos:
  // la plantilla, el aviso a temas y la distribución siguen igual.
  try { mirrorToCerebro(post, 'channel_post'); } catch { /* espejo caído: el bot sigue */ }

  // Telegram dispara un update por cada archivo del álbum. Reclama una sola
  // clave persistente por grupo para que la plantilla, el caption y los botones
  // no se apliquen repetidamente a cada foto/vídeo/GIF.
  let shouldComplete = true;
  if (post.media_group_id) {
    const albumKey = `album-template:${sourceId}:${post.media_group_id}`;
    try {
      const existingAlbum = await db.select().from(postAlertKeys)
        .where(eq(postAlertKeys.alertKey, albumKey)).get();
      if (existingAlbum) {
        shouldComplete = false;
      } else {
        await db.insert(postAlertKeys).values({ alertKey: albumKey, createdAt: Date.now() }).run();
      }
    } catch (error) {
      // Ante incertidumbre no procesamos todos los elementos: evitamos duplicar
      // plantilla/botones y dejamos constancia para poder diagnosticarlo.
      shouldComplete = false;
      console.log('No se pudo reclamar el procesamiento único del álbum', sourceId, post.media_group_id, String(error));
    }
  }

  if (shouldComplete) {
    try {
      await completeManualPublication(post, sourceId);
    } catch (error) {
      console.log('No se pudo completar automáticamente la publicación', sourceId, post.message_id, String(error));
      await sendTopicNotification('errors', '⚠️ ERROR AL COMPLETAR PUBLICACIÓN\nCanal: ' + sourceId + '\nMensaje: ' + post.message_id + '\n' + String(error));
    }
  }

  // Los avisos de publicaciones se envían exclusivamente al tema PUBLICACIONES
  // del grupo central configurado mediante /setnotifications.
  const publicationTopic = await db.select().from(notificationTopics)
    .where(eq(notificationTopics.topicKey, 'publications')).get();
  if (publicationTopic && Number(publicationTopic.chatId) !== sourceId) {
    const alertKey = post.media_group_id
      ? `album:${sourceId}:${post.media_group_id}`
      : `post:${sourceId}:${post.message_id}`;
    let shouldAlert = false;
    try {
      const existingAlert = await db.select().from(postAlertKeys)
        .where(eq(postAlertKeys.alertKey, alertKey)).get();
      if (!existingAlert) {
        await db.insert(postAlertKeys).values({ alertKey, createdAt: Date.now() }).run();
        shouldAlert = true;
      }
    } catch (error) {
      console.log('No se pudo registrar la clave del aviso; se omite', String(error));
    }

    if (shouldAlert) {
      const postLink = post.chat.username
        ? `https://t.me/${post.chat.username}/${post.message_id}`
        : String(sourceId).startsWith('-100')
          ? `https://t.me/c/${String(sourceId).slice(4)}/${post.message_id}`
          : 'enlace no disponible';
      const type = post.media_group_id ? 'álbum' : post.photo ? 'foto' : post.video ? 'vídeo' : post.document ? 'documento' : post.text ? 'texto/enlace' : 'publicación';
      try {
        const notified = await sendTopicNotification('publications', [
          '📣 NUEVA PUBLICACIÓN EN CANAL CONECTADO',
          'Canal: ' + String(post.chat.title ?? post.chat.username ?? sourceId),
          'Tipo: ' + type,
          'Publicación: ' + postLink,
        ].join('\n'), { link_preview_options: { is_disabled: true } });
        if (!notified) {
          // Liberar la clave para que un reintento pueda avisar; si se
          // conserva, este aviso se pierde para siempre.
          await db.delete(postAlertKeys).where(eq(postAlertKeys.alertKey, alertKey)).run();
        }
      } catch (error) {
        console.log('No se pudo enviar el aviso al tema PUBLICACIONES', String(error));
        try { await db.delete(postAlertKeys).where(eq(postAlertKeys.alertKey, alertKey)).run(); } catch {}
      }
    }
  }

  const routes = await db.select().from(channelRoutes).where(eq(channelRoutes.sourceChatId, sourceId)).all();
  if (!routes?.length) return;

  // La configuración es la fuente de verdad: una ruta solo se ejecuta cuando
  // origen y destino siguen registrados y activos. Cada destino falla aislado.
  const registeredChannels = await db.select().from(channels).all();
  const channelById = new Map(registeredChannels.map(channel => [Number(channel.chatId), channel]));

  let deliveredRoutes = 0;
  let lastRouteSendAt = 0;
  for (const route of routes) {
    const destination = channelById.get(Number(route.destinationChatId));
    if (Number(route.destinationChatId) === sourceId) continue;
    if (!destination || !Number(destination.active)) continue;
    if (route.mode === 'manual') continue;
    let filterCheck = null;
    try {
      filterCheck = await checkRouteFilters(post, route, sourceId);
      if (!filterCheck.accepted) {
        if (!filterCheck.alreadyDelivered) {
          console.log('Publicación detenida por filtros', route.routeKey, filterCheck.result?.key, filterCheck.result?.reason);
        }
        continue;
      }
      const routeSettingsRow = await db.select().from(routeForwardSettings)
        .where(eq(routeForwardSettings.routeKey, route.routeKey)).get();
      let routeSettings = {};
      try { routeSettings = normalizeForwardConfig(JSON.parse(routeSettingsRow?.configJson || '{}')); } catch { routeSettings = normalizeForwardConfig(); }
      const delaySeconds = Math.min(30, Math.max(0, Number(routeSettings.initialDelaySeconds || 0)));
      const intervalSeconds = Math.min(30, Math.max(0, Number(routeSettings.intervalSeconds || 0)));
      if (deliveredRoutes > 0 && intervalSeconds > 0) await new Promise(resolve => setTimeout(resolve, intervalSeconds * 1000));
      if (delaySeconds > 0) await new Promise(resolve => setTimeout(resolve, delaySeconds * 1000));
      const mode = ['copy', 'forward'].includes(route.mode) ? route.mode : 'auto';
      const shouldForward = mode === 'forward' ||
        (mode === 'auto' && Boolean(post.forward_origin || post.forward_from || post.forward_from_chat || post.forward_sender_name));
      const delivery = await sendWithFloodProtection(
        () => shouldForward
          ? api.forwardMessage({ chat_id: route.destinationChatId, from_chat_id: post.chat.id, message_id: post.message_id })
          : api.copyMessage({ chat_id: route.destinationChatId, from_chat_id: post.chat.id, message_id: post.message_id }),
        { lastSentAt: lastRouteSendAt, minIntervalMs: 1000, maxRetries: 2 },
      );
      const sentMessage = delivery.result;
      lastRouteSendAt = delivery.lastSentAt;
      deliveredRoutes++;
      if (routeSettings.pinPost && sentMessage?.message_id) {
        try {
          await api.pinChatMessage({ chat_id: route.destinationChatId, message_id: sentMessage.message_id, disable_notification: true });
        } catch (pinError) {
          console.log('No se pudo fijar la publicación reenviada', route.routeKey, String(pinError));
        }
      }
      await sendTopicNotification('distribution', [
        '📨 PUBLICACIÓN DISTRIBUIDA',
        'Origen: ' + String(post.chat?.title || sourceId) + ' (' + sourceId + ')',
        'Destino: ' + String(destination.title || route.destinationChatId) + ' (' + route.destinationChatId + ')',
        'Mensaje de origen: ' + post.message_id,
        'Mensaje enviado: ' + (sentMessage?.message_id || 'enviado'),
        'Modo: ' + (shouldForward ? 'Reenviado' : 'Copiado'),
      ].join('\n'));
      await recordRouteDelivery(filterCheck);
    } catch (error) {
      await releaseRouteDelivery(filterCheck);
      // No bloquear otras rutas si un destino rechaza la copia.
      console.log('No se pudo copiar la publicación a la ruta', route.routeKey, String(error));
      await sendTopicNotification('errors', '⚠️ ERROR DE DISTRIBUCIÓN\nRuta: ' + route.routeKey + '\n' + String(error));
    }
  }
}
