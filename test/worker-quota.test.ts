import { expect, test } from "bun:test";
import { RequestError, type SessionUpdate } from "@agentclientprotocol/sdk";
import { QuotaNotice } from "../src/worker-acp/quota";

const text = (text: string): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

test("quota rejection drops only the matching tail of the current answer", async () => {
  const updates: SessionUpdate[] = [];
  const notice = new QuotaNotice(update => updates.push(update));
  notice.update(text("answer"));
  notice.update(text("Usage "));
  notice.update(text("limit reached"));
  await Bun.sleep(60);
  notice.finish(new RequestError(-32603, "Usage limit reached"));
  expect(updates).toEqual([text("answer")]);
  notice.update(text("余额不足"));
  notice.finish(new RequestError(-32003, "余额不足"));
  expect(updates).toEqual([text("answer")]);
});

test("successful text, unrelated failures and streaming updates survive quota detection", async () => {
  const updates: SessionUpdate[] = [];
  const notice = new QuotaNotice(update => updates.push(update));
  notice.update(text("normal"));
  await Bun.sleep(60);
  expect(updates).toEqual([text("normal")]);
  notice.update(text("quota"));
  notice.finish();
  notice.update(text("rate limit"));
  notice.finish(new RequestError(-32003, "different quota"));
  notice.update(text("other"));
  notice.finish(new RequestError(-32603, "other"));
  expect(updates).toEqual(["normal", "quota", "rate limit", "other"].map(text));
});
