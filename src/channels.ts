import type { Embed } from "./render.js";

export interface CardClient {
  post(embed: Embed): Promise<string>;
  patch(messageId: string, embed: Embed): Promise<void>;
  close(): Promise<void>;
}

interface Channel {
  // Position in the `webhook` input. Used in logs, where the URL is a secret.
  label: string;
  client: CardClient;
  messageId?: string;
  lastPayload?: string;
  error?: string;
}

// Mirrors one card to several webhooks. Each channel tracks its own message id
// and last delivered payload, so a channel that misses an update catches up on
// the next one without affecting the others.
export class CardChannels {
  private channels: Channel[];

  constructor(
    clients: CardClient[],
    private warn: (message: string) => void,
  ) {
    this.channels = clients.map((client, i) => ({
      label: `webhook #${i + 1}`,
      client,
    }));
  }

  // Bring every channel up to date with `embed`, skipping those that already
  // show it. Throws only when no channel is working.
  async update(embed: Embed): Promise<void> {
    const payload = JSON.stringify(embed);
    await Promise.all(this.channels.map((c) => this.deliver(c, embed, payload)));
    if (this.channels.every((c) => c.error !== undefined)) {
      throw new Error(this.failures().join("; "));
    }
  }

  // Channels whose most recent update didn't get through.
  failures(): string[] {
    return this.channels
      .filter((c) => c.error !== undefined)
      .map((c) => `${c.label}: ${c.error}`);
  }

  async close(): Promise<void> {
    await Promise.all(this.channels.map((c) => c.client.close()));
  }

  private async deliver(
    channel: Channel,
    embed: Embed,
    payload: string,
  ): Promise<void> {
    if (channel.lastPayload === payload) {
      channel.error = undefined;
      return;
    }
    try {
      if (channel.messageId === undefined) {
        channel.messageId = await channel.client.post(embed);
      } else {
        await channel.client.patch(channel.messageId, embed);
      }
      channel.lastPayload = payload;
      channel.error = undefined;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Warn once per outage, not on every poll.
      if (channel.error === undefined) {
        this.warn(`Discord update failed for ${channel.label}, will retry: ${msg}`);
      }
      channel.error = msg;
    }
  }
}
