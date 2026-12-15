// Pure board settings (no DOM) so node:test can import them. The board stores them in localStorage.
export const MODELS = ['fable', 'opus', 'sonnet', 'haiku'];
export const DEFAULT_COLORS = { fable: '#ff6b6b', opus: '#e879f9', sonnet: '#58a6ff', haiku: '#3fb950' };
/** Chat column width as a share of the chat pane; the rest is split between the two sides. */
export const WIDTHS = { narrow: 50, medium: 60, wide: 80, full: 100 };
export const DEFAULT_WIDTH = 'medium';

export function parseSettings(raw) {
  let o = null;
  try {
    o = JSON.parse(String(raw));
  } catch {
    /* missing or corrupt: defaults */
  }
  if (!o || typeof o !== 'object') o = {};
  const colors = { ...DEFAULT_COLORS };
  const c = o.colors && typeof o.colors === 'object' ? o.colors : {};
  for (const k of MODELS) if (typeof c[k] === 'string' && /^#[0-9a-f]{6}$/i.test(c[k])) colors[k] = c[k].toLowerCase();
  return { width: Object.hasOwn(WIDTHS, o.width) ? o.width : DEFAULT_WIDTH, colors };
}

/** 'claude-sonnet-5-5' -> 'sonnet'; null for an unknown model. */
export function modelKey(model) {
  const m = String(model ?? '').toLowerCase();
  return MODELS.find((k) => m.includes(k)) ?? null;
}

export function modelColor(settings, model) {
  const k = modelKey(model);
  return k ? settings.colors[k] : null;
}
