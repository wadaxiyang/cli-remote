import { RequestError, type SessionUpdate } from "@agentclientprotocol/sdk";

const quota = /quota|(?:usage|rate|spend|request|hour|weekly)[ _-]?limit|too many requests|限额|额度|用量上限/i;

// An agent can stream a notice in pieces and then reject the prompt with
// the same message. Keep a bounded tail, flushing ordinary text promptly.
export class QuotaNotice {
  private chunks: { update: SessionUpdate; text: string }[] = [];
  private text = "";
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private send: (update: SessionUpdate) => void) {}

  update(update: SessionUpdate) {
    if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
      this.finish();
      return this.send(update);
    }
    const text = update.content.text;
    if (this.text.length + text.length > 4096 || this.chunks.length >= 64) this.finish();
    if (text.length > 4096) return this.send(update);
    this.chunks.push({ update, text });
    this.text += text;
    if (!this.timer) this.timer = setTimeout(() => {
      // Keep a recognizable notice until we know whether the turn failed.
      if (!quota.test(this.text)) this.finish();
    }, 30);
  }

  finish(error?: unknown) {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (error instanceof RequestError && (error.code === -32003 || quota.test(error.message))) {
      const message = error.message.trim();
      let suffix = "";
      for (let i = this.chunks.length - 1; i >= 0; i--) {
        suffix = this.chunks[i].text + suffix;
        if (suffix.trim() === message) {
          this.chunks.length = i;
          break;
        }
      }
    }
    for (const { update } of this.chunks) this.send(update);
    this.chunks = [];
    this.text = "";
  }
}
