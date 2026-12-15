export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'b' | 'i'; c: Inline[] }
  | { t: 'a'; href: string; c: Inline[] };
export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; n: number; c: Inline[] }
  | { t: 'code'; lang: string; text: string }
  | { t: 'ul' | 'ol'; items: { c: Inline[]; sub: Block[] }[] }
  | { t: 'quote'; c: Block[] }
  | { t: 'hr' }
  | { t: 'table'; align: string[]; head: Inline[][]; rows: Inline[][][] };
export function safeHref(u: string): string | null;
export function parseInline(src: string): Inline[];
export function parseBlocks(src: string): Block[];
