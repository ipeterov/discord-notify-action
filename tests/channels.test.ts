import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CardChannels } from "../src/channels.js";
import type { CardClient } from "../src/channels.js";
import type { Embed } from "../src/render.js";

const card = (title: string) => ({ title }) as Embed;

class FakeClient implements CardClient {
  calls: string[] = [];
  down = false;
  constructor(private id: string) {}
  async post(embed: Embed): Promise<string> {
    this.record(`post ${embed.title}`);
    return this.id;
  }
  async patch(messageId: string, embed: Embed): Promise<void> {
    this.record(`patch ${messageId} ${embed.title}`);
  }
  async close(): Promise<void> {}
  private record(call: string): void {
    if (this.down) throw new Error("boom");
    this.calls.push(call);
  }
}

function setup() {
  const a = new FakeClient("A");
  const b = new FakeClient("B");
  const warnings: string[] = [];
  const channels = new CardChannels([a, b], (m) => warnings.push(m));
  return { a, b, warnings, channels };
}

describe("CardChannels", () => {
  it("posts once per channel, then patches each channel's own message", async () => {
    const { a, b, channels } = setup();
    await channels.update(card("1"));
    await channels.update(card("1"));
    await channels.update(card("2"));
    assert.deepEqual(a.calls, ["post 1", "patch A 2"]);
    assert.deepEqual(b.calls, ["post 1", "patch B 2"]);
  });

  it("keeps updating healthy channels and lets a failed one catch up", async () => {
    const { a, b, warnings, channels } = setup();
    await channels.update(card("1"));
    b.down = true;
    await channels.update(card("2"));
    await channels.update(card("3"));
    assert.deepEqual(a.calls, ["post 1", "patch A 2", "patch A 3"]);
    assert.deepEqual(channels.failures(), ["webhook #2: boom"]);
    assert.equal(warnings.length, 1);

    // The card is unchanged, but the channel that missed it still gets it.
    b.down = false;
    await channels.update(card("3"));
    assert.equal(a.calls.length, 3);
    assert.deepEqual(b.calls, ["post 1", "patch B 3"]);
    assert.deepEqual(channels.failures(), []);
  });

  it("retries the initial post for a channel that missed it", async () => {
    const { b, channels } = setup();
    b.down = true;
    await channels.update(card("1"));
    b.down = false;
    await channels.update(card("1"));
    assert.deepEqual(b.calls, ["post 1"]);
  });

  it("throws when every channel is failing", async () => {
    const { a, b, channels } = setup();
    a.down = b.down = true;
    await assert.rejects(channels.update(card("1")), /#1: boom; webhook #2: boom/);
  });
});
