import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAutoFormat } from '../tgcloud/lib/format_auto.js';

test('AUTO mezcla HTML y Markdown a la vez', () => {
  const result = renderAutoFormat('<b>HTML</b> *MDV2* _cursiva_ __sub__ ~~tachado~~ ||spoiler|| `code` [enlace](https://t.me/x)');
  assert.equal(result.text, 'HTML MDV2 cursiva sub tachado spoiler code enlace');
  assert.deepEqual(result.entities.map(e => e.type), [
    'bold', 'bold', 'italic', 'underline', 'strikethrough', 'spoiler', 'code', 'text_link',
  ]);
});

test('AUTO bloque contraído Markdown y HTML', () => {
  const md = renderAutoFormat('> cita **negrita**\n> segunda||\ndespués');
  assert.equal(md.text, 'cita negrita\nsegunda\ndespués');
  assert.ok(md.entities.some(e => e.type === 'expandable_blockquote' && e.offset === 0));
  assert.ok(md.entities.some(e => e.type === 'bold'));
  const html = renderAutoFormat('<blockquote expandable>contraído <i>html</i></blockquote>');
  assert.equal(html.text, 'contraído html');
  assert.deepEqual(html.entities.map(e => e.type), ['expandable_blockquote', 'italic']);
});

test('AUTO conserva emoji premium de plantilla y de la publicación', () => {
  const result = renderAutoFormat('<tg-emoji emoji-id="123">⭐</tg-emoji> {contenido}', {
    contenido: { text: '⭐ original', entities: [{ type: 'custom_emoji', offset: 0, length: 1, custom_emoji_id: '999' }] },
  });
  assert.equal(result.text, '⭐ ⭐ original');
  assert.deepEqual(result.entities.filter(e => e.type === 'custom_emoji').map(e => e.custom_emoji_id), ['123', '999']);
});

test('AUTO no rompe snake_case ni marcadores sin cierre', () => {
  const result = renderAutoFormat('hola_mundo y * suelto');
  assert.equal(result.text, 'hola_mundo y * suelto');
  assert.equal(result.entities.length, 0);
});

test('AUTO no truena con entidad numérica inválida ni come corchetes sueltos', () => {
  const bad = renderAutoFormat('a &#x110000; b &#99999999;');
  assert.equal(bad.text, 'a &#x110000; b &#99999999;');
  const brackets = renderAutoFormat('ver [1] y [nota] suelta, [enlace](https://t.me/x)');
  assert.equal(brackets.text, 'ver [1] y [nota] suelta, enlace');
  assert.deepEqual(brackets.entities.map(e => e.type), ['text_link']);
});
