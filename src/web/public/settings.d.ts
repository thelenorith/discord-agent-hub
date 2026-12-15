export interface Settings {
  width: string;
  colors: Record<string, string>;
}
export const MODELS: string[];
export const DEFAULT_COLORS: Record<string, string>;
export const WIDTHS: Record<string, number>;
export const DEFAULT_WIDTH: string;
export function parseSettings(raw: string | null): Settings;
export function modelKey(model: string): string | null;
export function modelColor(settings: Settings, model: string): string | null;
