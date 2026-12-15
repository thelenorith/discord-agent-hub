import type { AuthNotifier, ChatPort, CommandResult, Question } from '../src/service/types.ts';

const err = (...a: unknown[]) => console.error(...a);

/** Stands in for Discord in the dev entry: one stderr line per call. */
export class NullChat implements ChatPort, AuthNotifier {
  private n = 0;
  async createThread(title: string): Promise<string> {
    const id = `dev-${++this.n}`;
    err(`[chat] createThread ${id} "${title}"`);
    return id;
  }
  async setThreadStatus(id: string, s: { name: string; asking: boolean; scheduled: boolean }): Promise<void> {
    err(`[chat] status ${id}${s.asking ? ' asking' : ''}${s.scheduled ? ' scheduled' : ''} "${s.name}"`);
  }
  async archiveThread(id: string): Promise<void> {
    err(`[chat] archive ${id}`);
  }
  async say(target: string, m: { text: string; files?: string[]; mention?: boolean }): Promise<void> {
    err(`[chat] say ${target}: ${m.text.slice(0, 200)}${m.files?.length ? ` (+${m.files.length} files)` : ''}`);
  }
  async ask(id: string, q: Question): Promise<void> {
    err(`[chat] ask ${id} ${q.requestId}`);
  }
  async cancelAsk(id: string): Promise<void> {
    err(`[chat] cancelAsk ${id}`);
  }
  typing(): void {}
  async sayResult(target: string, r: CommandResult): Promise<void> {
    err(`[chat] result ${target} ${r.kind}`);
  }
  async postRequest(r: { id: string }): Promise<string> {
    err(`[chat] sign-in request ${r.id}`); // the pairing code is shown in the browser only
    return r.id;
  }
  async deleteRequest(ref: string): Promise<void> {
    err(`[chat] sign-in request ${ref} removed`);
  }
  async notify(text: string): Promise<void> {
    err(`[chat] notify: ${text}`);
  }
}
