import * as yaml from "js-yaml";

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MIN_POLL_INTERVAL_MS = 1_000;

// Poll interval in seconds (e.g. `10`). Empty → the 5s default. Must be a
// finite number ≥ 1s — polling faster than that risks GitHub rate limits and
// buys little, since job state rarely changes sub-second.
export function parsePollInterval(raw: string): number {
  const v = raw.trim();
  if (v === "") return DEFAULT_POLL_INTERVAL_MS;
  const seconds = Number(v);
  if (!Number.isFinite(seconds)) {
    throw new Error(
      `Invalid \`poll_interval\`: '${raw}'. Expected a number of seconds.`,
    );
  }
  const ms = Math.round(seconds * 1_000);
  if (ms < MIN_POLL_INTERVAL_MS) {
    throw new Error(`\`poll_interval\` must be at least 1 second, got '${raw}'.`);
  }
  return ms;
}

// One webhook URL per line. Blank lines are skipped, so an unset optional secret
// is harmless. Errors name the position only: the value is a secret.
export function parseWebhooks(raw: string): string[] {
  const urls = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (urls.length === 0) {
    throw new Error("`webhook` input is empty");
  }
  urls.forEach((url, i) => {
    if (/\s/.test(url) || !/^https?:\/\//.test(url) || !URL.canParse(url)) {
      throw new Error(
        `\`webhook\` entry #${i + 1} is not a valid URL. Expected one URL per line.`,
      );
    }
  });
  return [...new Set(urls)];
}

export function parseJobsInput(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("`jobs` input is empty");
  }
  const parsed = yaml.load(trimmed);
  const list = normalize(parsed);
  if (list.length === 0) {
    throw new Error("`jobs` input parsed to an empty list");
  }
  return list;
}

function normalize(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      if (typeof item !== "string") {
        throw new Error(
          `\`jobs\` entry at index ${index} must be a string, got ${typeof item}`,
        );
      }
      return item;
    });
  }
  throw new Error(
    `\`jobs\` must be a string or list of strings, got ${typeof value}`,
  );
}
