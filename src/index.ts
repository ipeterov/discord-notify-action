import * as core from "@actions/core";
import { setTimeout as sleep } from "node:timers/promises";

import { CardChannels } from "./channels.js";
import { DiscordClient } from "./discord.js";
import { GitHubClient } from "./github.js";
import type { Job, Run } from "./github.js";
import { parseJobsInput, parsePollInterval, parseWebhooks } from "./inputs.js";
import { matchJobs } from "./match.js";
import {
  allRowsTerminal,
  failedWatched,
  forceCancelStragglers,
  renderEmbed,
} from "./render.js";
import type { WatchedJob } from "./render.js";
import { parseWorkflow } from "./workflow.js";
import type { JobMeta } from "./workflow.js";

const MAX_POLL_DURATION_MS = 6 * 60 * 60 * 1_000;

// When the run is cancelled the runner sends this process SIGINT, then SIGTERM
// ~7.5s later, then tree-kills it ~2.5s after that (~10s total, hardcoded in
// the runner). We use that window to poll once more and land a truthful
// "cancelled" card instead of freezing whatever the last poll showed. Other
// jobs may still read `in_progress` for a moment while their own runners tear
// down, so we keep polling until they settle — deliberately dipping a little
// past the 7.5s SIGTERM mark, but stopping with margin before the ~10s kill.
const CANCEL_DRAIN_BUDGET_MS = 8_500;
const CANCEL_POLL_INTERVAL_MS = 1_000;
// Cap each in-flight fetch during the drain so one slow API call can't eat the
// whole budget and leave us with nothing patched.
const CANCEL_FETCH_TIMEOUT_MS = 1_500;

async function main(): Promise<void> {
  const webhookInput = core.getInput("webhook", { required: true });
  // Mask each line on its own, before anything can fail and log it.
  for (const line of webhookInput.split(/\r?\n/)) {
    if (line.trim()) core.setSecret(line.trim());
  }
  const webhooks = parseWebhooks(webhookInput);
  const jobsInput = core.getInput("jobs", { required: true });
  const watchedIds = parseJobsInput(jobsInput);
  const pollIntervalMs = parsePollInterval(core.getInput("poll_interval"));
  const buildNumber = core.getInput("build_number").trim() || undefined;
  const token =
    core.getInput("github-token") || process.env.GITHUB_TOKEN || "";

  const repo = requireEnv("GITHUB_REPOSITORY");
  const runId = requireEnv("GITHUB_RUN_ID");

  const gh = new GitHubClient(token);
  const channels = new CardChannels(
    webhooks.map((url) => new DiscordClient(url)),
    core.warning,
  );

  try {
    const runPromise = gh.fetchRun(repo, runId);
    const jobsPromise = gh.fetchJobs(repo, runId);
    const workflowPromise = runPromise.then((run) =>
      gh.fetchWorkflowFile(repo, run.path, run.head_sha),
    );

    const [run, jobs, workflowYaml] = await Promise.all([
      runPromise,
      jobsPromise,
      workflowPromise,
    ]);

    const meta = parseWorkflow(workflowYaml);
    validateIds(watchedIds, meta);
    warnDynamicNames(watchedIds, meta);

    const watched = buildWatched(watchedIds, meta, jobs);
    const embed = renderEmbed(watched, run, repo, false, buildNumber);
    await channels.update(embed);

    let lastRun = run;

    // Channels skip renders they already show. Shared by the poll loop and the
    // cancel-drain so both dedupe against the same last payload.
    const patchIfChanged = async (
      nextWatched: WatchedJob[],
      nextRun: Run,
    ): Promise<void> => {
      await channels.update(
        renderEmbed(nextWatched, nextRun, repo, false, buildNumber),
      );
    };

    // Tripped by SIGINT/SIGTERM (run cancelled). We can't do the async
    // poll-and-patch inside the signal handler itself, so the handler just
    // aborts the sleep; the loop wakes, sees the flag, and drains.
    let cancelling = false;
    const cancelAbort = new AbortController();
    const onSignal = (): void => {
      cancelling = true;
      cancelAbort.abort();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    const deadline = Date.now() + MAX_POLL_DURATION_MS;

    while (Date.now() < deadline) {
      if (watched.every(allRowsTerminal)) {
        reportWatchedFailures(watched);
        reportDeliveryFailures(channels);
        return;
      }
      if (cancelling) break;

      try {
        await sleep(pollIntervalMs, undefined, { signal: cancelAbort.signal });
      } catch {
        // Sleep aborted by a cancel signal — fall through to the drain.
      }
      if (cancelling) break;

      let nextRun: Run;
      let nextJobs: Job[];
      try {
        [nextRun, nextJobs] = await Promise.all([
          gh.fetchRun(repo, runId),
          gh.fetchJobs(repo, runId),
        ]);
      } catch (err) {
        // Retries inside GitHubClient are already exhausted. Rather than letting
        // the card freeze at its last state, mark it as broken and stop.
        const msg = err instanceof Error ? err.message : String(err);
        core.error(`Notify Discord: GitHub polling failed: ${msg}`);
        const errEmbed = renderEmbed(watched, lastRun, repo, true, buildNumber);
        try {
          await channels.update(errEmbed);
        } catch {
          // The Discord patch is best-effort; the job failure below is what matters.
        }
        core.setFailed(`Notify Discord: GitHub polling failed: ${msg}`);
        return;
      }

      const nextWatched = buildWatched(watchedIds, meta, nextJobs);
      await patchIfChanged(nextWatched, nextRun);
      watched.splice(0, watched.length, ...nextWatched);
      lastRun = nextRun;
    }

    if (cancelling) {
      await drainOnCancel(
        gh,
        repo,
        runId,
        watchedIds,
        meta,
        watched,
        lastRun,
        patchIfChanged,
      );
      return;
    }

    core.setFailed("Notify Discord: poll deadline exceeded");
  } finally {
    await Promise.all([gh.close(), channels.close()]);
  }
}

// Called once the run is cancelled. Keeps polling briefly so jobs still mid
// teardown can settle into `cancelled`, patching along the way. Bounded by
// CANCEL_DRAIN_BUDGET_MS so we always finish before the runner force-kills us.
// If jobs never settle within budget, relabel the stragglers `cancelled` and
// patch that as the last word.
async function drainOnCancel(
  gh: GitHubClient,
  repo: string,
  runId: string,
  watchedIds: string[],
  meta: Map<string, JobMeta>,
  watched: WatchedJob[],
  lastRun: Run,
  patchIfChanged: (w: WatchedJob[], r: Run) => Promise<void>,
): Promise<void> {
  const budgetEnd = Date.now() + CANCEL_DRAIN_BUDGET_MS;
  let currentWatched = watched;
  let currentRun = lastRun;

  while (Date.now() < budgetEnd) {
    if (currentWatched.every(allRowsTerminal)) {
      await safePatch(patchIfChanged, currentWatched, currentRun);
      return;
    }

    // Patch what we have now — never worse than the frozen card — then poll
    // again to see if the stragglers have settled.
    await safePatch(patchIfChanged, currentWatched, currentRun);

    try {
      const [nextRun, nextJobs] = await withTimeout(
        Promise.all([gh.fetchRun(repo, runId), gh.fetchJobs(repo, runId)]),
        CANCEL_FETCH_TIMEOUT_MS,
      );
      currentRun = nextRun;
      currentWatched = buildWatched(watchedIds, meta, nextJobs);
    } catch {
      // Slow or failing fetch during teardown — keep the last snapshot and
      // let the budget carry us to the forced relabel below.
    }

    const remaining = budgetEnd - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(CANCEL_POLL_INTERVAL_MS, remaining));
  }

  // Budget exhausted with jobs still non-terminal: they're being killed too, so
  // relabel them `cancelled` and land that truthful final card.
  const forced = forceCancelStragglers(currentWatched);
  await safePatch(patchIfChanged, forced, currentRun);
}

async function safePatch(
  patchIfChanged: (w: WatchedJob[], r: Run) => Promise<void>,
  watched: WatchedJob[],
  run: Run,
): Promise<void> {
  try {
    await patchIfChanged(watched, run);
  } catch {
    // Best-effort during teardown; nothing left to fall back to.
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), ms),
    ),
  ]);
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name}`);
  return v;
}

function validateIds(ids: string[], meta: Map<string, JobMeta>): void {
  const missing = ids.filter((id) => !meta.has(id));
  if (missing.length > 0) {
    const known = [...meta.keys()].join(", ");
    throw new Error(
      `Unknown job id(s): ${missing.join(", ")}. Known ids in this workflow: ${known}`,
    );
  }
}

function warnDynamicNames(ids: string[], meta: Map<string, JobMeta>): void {
  for (const id of ids) {
    const m = meta.get(id);
    if (m?.dynamicName) {
      core.warning(
        `Job '${id}' uses expression syntax in its name (\`${m.label} …\`). ` +
          `Matching will use the static prefix '${m.label}'; verify the card looks right.`,
      );
    }
  }
}

function reportWatchedFailures(watched: WatchedJob[]): void {
  const failed = failedWatched(watched);
  if (failed.length === 0) return;
  const ids = failed.map((w) => w.id).join(", ");
  core.setFailed(`Watched job(s) failed: ${ids}`);
}

function reportDeliveryFailures(channels: CardChannels): void {
  const failures = channels.failures();
  if (failures.length === 0) return;
  core.setFailed(`Discord card not up to date: ${failures.join("; ")}`);
}

function buildWatched(
  ids: string[],
  meta: Map<string, JobMeta>,
  jobs: Job[],
): WatchedJob[] {
  return ids.map((id) => {
    const m = meta.get(id)!;
    const rows = matchJobs(m, jobs);
    return { id, label: m.label, rows, multi: m.multi };
  });
}

main().catch((err) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
