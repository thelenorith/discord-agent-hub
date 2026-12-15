import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtCountdown, fmtAgo, groupSessions, orderThreads, stripIcons } from '../src/web/public/format.js';
import type { BoardSession } from '../src/service/types.ts';

const s = (id: string, state: BoardSession['state'], last: number | null): BoardSession => ({
  id,
  name: id,
  state,
  asking: false,
  model: 'sonnet',
  lastUserMessageAt: last,
  scheduleCount: 0,
  todoCount: 0,
  background: 0,
  folder: id,
  contextPercent: null,
});

test('fmtCountdown matches the mock', () => {
  assert.deepEqual(fmtCountdown(97445), ['1d', '3h']);
  assert.deepEqual(fmtCountdown(25272), ['7h', '1m']);
  assert.deepEqual(fmtCountdown(3542), ['59m', '2s']);
  assert.deepEqual(fmtCountdown(45), ['0m', '45s']);
  assert.deepEqual(fmtCountdown(3600), ['1h', '0m']);
  assert.deepEqual(fmtCountdown(-5), ['0m', '0s']);
  assert.deepEqual(fmtCountdown(59.9), ['0m', '59s']);
});

test('fmtAgo uses the largest single unit', () => {
  assert.equal(fmtAgo(45_000), '45s');
  assert.equal(fmtAgo(6 * 60_000 + 59_000), '6m');
  assert.equal(fmtAgo(3_700_000), '1h');
  assert.equal(fmtAgo(3 * 86_400_000 + 5), '3d');
  assert.equal(fmtAgo(-1), '0s');
});

test('groupSessions sorts by last user message, null last', () => {
  const g = groupSessions([
    s('a', 'running', 1),
    s('b', 'running', 5),
    s('c', 'running', null),
    s('d', 'stopped', 2),
    s('e', 'pending', 9),
  ]);
  assert.deepEqual(
    g.running.map((x) => x.id),
    ['b', 'a', 'c'],
  );
  assert.deepEqual(
    g.pending.map((x) => x.id),
    ['e'],
  );
  assert.deepEqual(
    g.stopped.map((x) => x.id),
    ['d'],
  );
});

test('orderThreads pins main then running, pending, stopped', () => {
  const o = orderThreads([s('x', 'stopped', 9), s('y', 'pending', 1), s('z', 'running', 2), s('w', 'running', 3)]);
  assert.deepEqual(o, ['main', 'w', 'z', 'y', 'x']);
});

test('stripIcons removes leading pictographs only', () => {
  assert.equal(stripIcons('⏳ rule: apply'), 'rule: apply');
  assert.equal(stripIcons('\u{1F528} ⏳  name'), 'name');
  assert.equal(stripIcons('plain ⏳ mid'), 'plain ⏳ mid');
  assert.equal(stripIcons('2026 plan'), '2026 plan');
});
