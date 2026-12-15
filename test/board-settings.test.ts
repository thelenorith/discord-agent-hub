import assert from 'node:assert/strict';
import test from 'node:test';
import { modelLine, newSessionId } from '../src/web/public/format.js';
import { DEFAULT_COLORS, DEFAULT_WIDTH, modelColor, modelKey, parseSettings } from '../src/web/public/settings.js';
import type { BoardSession } from '../src/service/types.ts';

test('settings: defaults for missing, corrupt or hostile storage', () => {
  for (const raw of [
    null,
    '',
    'nope',
    '[]',
    '123',
    '{"width":"huge","colors":5}',
    '{"colors":{"opus":"red","haiku":"#12"}}',
  ]) {
    const s = parseSettings(raw);
    assert.equal(s.width, DEFAULT_WIDTH, String(raw));
    assert.deepEqual(s.colors, DEFAULT_COLORS, String(raw));
  }
  assert.equal(parseSettings('{"width":"toString"}').width, DEFAULT_WIDTH);
});

test('settings: valid values are kept, colours lower-cased, unknown keys dropped', () => {
  const s = parseSettings('{"width":"full","colors":{"opus":"#ABCDEF","gpt":"#000000"}}');
  assert.equal(s.width, 'full');
  assert.equal(s.colors.opus, '#abcdef');
  assert.equal(s.colors.sonnet, DEFAULT_COLORS.sonnet);
  assert.equal('gpt' in s.colors, false);
});

test('default model colours: fable red, opus magenta, sonnet blue, haiku green', () => {
  assert.deepEqual(Object.keys(DEFAULT_COLORS), ['fable', 'opus', 'sonnet', 'haiku']);
  const s = parseSettings(null);
  assert.equal(modelColor(s, 'sonnet'), DEFAULT_COLORS.sonnet);
  assert.equal(modelColor(s, 'claude-opus-4-1'), DEFAULT_COLORS.opus);
  assert.equal(modelColor(s, 'mystery'), null);
  assert.equal(modelKey('HAIKU'), 'haiku');
});

test('modelLine shows context only when reported', () => {
  assert.equal(modelLine('sonnet', 41.6), 'sonnet · 42%');
  assert.equal(modelLine('sonnet', 0), 'sonnet · 0%');
  assert.equal(modelLine('sonnet', null), 'sonnet');
});

test('newSessionId finds the thread that was not there before', () => {
  const mk = (id: string) => ({ id }) as BoardSession;
  assert.equal(newSessionId(new Set(['a']), [mk('a')]), undefined);
  assert.equal(newSessionId(new Set(['a']), [mk('a'), mk('b')]), 'b');
});
