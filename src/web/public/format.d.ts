import type { BoardSession } from '../../service/types.ts';

export function fmtCountdown(seconds: number): [string, string];
export function fmtAgo(ms: number): string;
export function groupSessions(sessions: BoardSession[]): {
  running: BoardSession[];
  pending: BoardSession[];
  stopped: BoardSession[];
};
export function orderThreads(sessions: BoardSession[]): string[];
export function stripIcons(name: string): string;
export function modelLine(model: string, percent: number | null): string;
export function newSessionId(before: Set<string>, sessions: BoardSession[]): string | undefined;
