import type { MuteInterval, TimelineEvent } from '../shared/types';

const ACTIONS = new Set<TimelineEvent['action']>(['mute', 'blackout', 'blackout_and_mute', 'skip_or_blackout']);

/** Validates untrusted timeline JSON (Part 2 DRM index format). Invalid entries are dropped. */
export function parseTimelineEvents(raw: unknown): TimelineEvent[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as { events?: unknown })?.events) ? (raw as { events: unknown[] }).events : [];
  const out: TimelineEvent[] = [];
  for (const e of list) {
    if (typeof e !== 'object' || e === null) continue;
    const { startMs, endMs, type, category, action } = e as Record<string, unknown>;
    if (typeof startMs !== 'number' || typeof endMs !== 'number' || !(endMs > startMs) || startMs < 0) continue;
    if (type !== 'audio' && type !== 'visual') continue;
    if (typeof action !== 'string' || !ACTIONS.has(action as TimelineEvent['action'])) continue;
    out.push({ startMs, endMs, type, category: typeof category === 'string' ? category : 'unknown', action: action as TimelineEvent['action'] });
  }
  return out;
}

/** Audio events (and visual events that also mute) become plain mute intervals. */
export function timelineMuteIntervals(events: TimelineEvent[]): MuteInterval[] {
  return events
    .filter((e) => e.type === 'audio' || e.action === 'blackout_and_mute')
    .map((e) => ({
      startMs: e.startMs,
      endMs: e.endMs,
      category: e.category.startsWith('blasphemy') ? 'blasphemy' : 'profanity',
      matchedText: `[index:${e.category}]`,
    }));
}
