import type { Job, Run, Step } from "./github.js";

const STATE_EMOJI: Record<string, string> = {
  "queued|": "🅿️",
  "pending|": "🅿️",
  "waiting|": "⏳",
  "in_progress|": "⚙️",
  "completed|success": "✅",
  "completed|failure": "❌",
  "completed|cancelled": "🚫",
  "completed|skipped": "⏭️",
  "completed|timed_out": "⏱️",
  "completed|action_required": "⚠️",
  "completed|neutral": "⚪",
  "completed|stale": "🪦",
};
const UNKNOWN_EMOJI = "❓";

// Human-readable status word for a completed job's conclusion. Every conclusion
// gets a word — we decode the emoji into text for all of them, so a passing job
// reads `success` just as a skipped one reads `skipped`; the emoji shouldn't be
// the only thing distinguishing pass from fail. (Previously everything that
// lacked a duration fell back to `done`, which mislabelled skipped/cancelled.)
const CONCLUSION_TEXT: Record<string, string> = {
  success: "success",
  failure: "failed",
  cancelled: "cancelled",
  skipped: "skipped",
  timed_out: "timed out",
  action_required: "action required",
  neutral: "neutral",
  stale: "stale",
};

// The conclusion word plus the duration when there is one — e.g.
// `success · 4m 48s`, or just `skipped` for a job with no runtime. Unknown
// conclusions fall back to the raw value so we never silently swallow a new
// GitHub state; a null conclusion (shouldn't happen for completed) reads `done`.
function completedStatus(conclusion: string | null, duration: string | null): string {
  const word =
    conclusion === null ? "done" : CONCLUSION_TEXT[conclusion] ?? conclusion;
  return duration ? `${word} · ${duration}` : word;
}
// A watched job we don't yet see in the API. Almost always because it has
// `needs:` on a job that hasn't finished yet, so GitHub hasn't materialized
// the row. Semantically "waiting".
const MISSING_EMOJI = "⏳";

const TERMINAL_CONCLUSIONS = new Set([
  "success",
  "failure",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "neutral",
  "stale",
]);

const COLOR_RUNNING = 0xc69026;
const COLOR_SUCCESS = 0x57ab5a;
const COLOR_FAILURE = 0xe5534b;
const COLOR_CANCELLED = 0x9198a1;
const COLOR_ERROR = 0x8957e5;

export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface Embed {
  title: string;
  url?: string;
  color: number;
  fields: EmbedField[];
  description?: string;
  footer?: { text: string };
}

export interface WatchedJob {
  id: string;
  label: string;
  rows: Job[];
  multi: boolean;
}

export function pickEmoji(
  status: string | null | undefined,
  conclusion: string | null | undefined,
): string {
  if (!status) return MISSING_EMOJI;
  if (status === "completed") {
    return STATE_EMOJI[`completed|${conclusion ?? ""}`] ?? UNKNOWN_EMOJI;
  }
  return STATE_EMOJI[`${status}|`] ?? UNKNOWN_EMOJI;
}

export function isTerminal(job: Job): boolean {
  if (job.status !== "completed") return false;
  return job.conclusion !== null && TERMINAL_CONCLUSIONS.has(job.conclusion);
}

export function allRowsTerminal(w: WatchedJob): boolean {
  if (w.rows.length === 0) return false;
  return w.rows.every(isTerminal);
}

const FAILURE_CONCLUSIONS = new Set(["failure", "timed_out"]);

// When the run is cancelled and the process is about to be force-killed, any
// still-running rows are being torn down too. Relabel them `cancelled` so the
// final card reads truthfully instead of freezing with spinners. Rows that
// already reached a terminal state (a job that finished before the cancel) are
// left untouched, so a green job stays green. Returns fresh objects; inputs are
// not mutated.
export function forceCancelStragglers(watched: WatchedJob[]): WatchedJob[] {
  return watched.map((w) => ({
    ...w,
    rows: w.rows.map((r) =>
      isTerminal(r)
        ? r
        : { ...r, status: "completed", conclusion: "cancelled" },
    ),
  }));
}

export function failedWatched(watched: WatchedJob[]): WatchedJob[] {
  return watched.filter((w) =>
    w.rows.some(
      (r) =>
        r.status === "completed" &&
        r.conclusion !== null &&
        FAILURE_CONCLUSIONS.has(r.conclusion),
    ),
  );
}

function aggregateState(rows: Job[]): {
  status: string | null;
  conclusion: string | null;
} {
  if (rows.length === 0) return { status: null, conclusion: null };
  if (rows.some((r) => r.status === "completed" && r.conclusion === "failure")) {
    return { status: "completed", conclusion: "failure" };
  }
  if (rows.every((r) => r.status === "completed")) {
    if (rows.some((r) => r.conclusion === "cancelled")) {
      return { status: "completed", conclusion: "cancelled" };
    }
    return { status: "completed", conclusion: "success" };
  }
  return { status: "in_progress", conclusion: null };
}

function unixSeconds(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m < 60) return s === 0 ? `${m}m` : `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm === 0 ? `${h}h` : `${h}h ${rm}m`;
}

function durationBetween(startIso: string | null, endIso: string | null): string | null {
  const s = unixSeconds(startIso);
  const e = unixSeconds(endIso);
  if (s === null || e === null || e < s) return null;
  return formatDuration(e - s);
}

// Live elapsed time from a start timestamp to now. Returns null if there's no
// parseable start. Advances each poll, so a running job's timer ticks.
function elapsedSince(startIso: string | null): string | null {
  const s = unixSeconds(startIso);
  if (s === null) return null;
  const now = Math.floor(Date.now() / 1000);
  if (now < s) return null;
  return formatDuration(now - s);
}

/** Earliest non-null start timestamp across rows, as unix seconds. */
function earliestStart(rows: Job[]): number | null {
  let earliest: number | null = null;
  for (const r of rows) {
    const t = unixSeconds(r.started_at);
    if (t !== null && (earliest === null || t < earliest)) earliest = t;
  }
  return earliest;
}

/** Latest non-null completion timestamp across rows, as unix seconds. */
function latestCompletion(rows: Job[]): number | null {
  let latest: number | null = null;
  for (const r of rows) {
    const t = unixSeconds(r.completed_at);
    if (t !== null && (latest === null || t > latest)) latest = t;
  }
  return latest;
}

// Wall-clock runtime across a set of job rows:
//   start = earliest row start (immune to our own scheduling delay)
//   end   = latest row completion once every row is terminal (frozen),
//           otherwise `now` — which advances each poll, so the value ticks live
//           while rows are still running, then freezes at the final value.
// Used both for the whole card (the title) and for a single collapsed matrix
// (so a matrix reads exactly like any other job: ticks, then freezes).
function rowsRuntime(rows: Job[]): string | null {
  const start = earliestStart(rows);
  if (start === null) return null;
  const allTerminal = rows.length > 0 && rows.every(isTerminal);
  const end = allTerminal
    ? latestCompletion(rows)
    : Math.floor(Date.now() / 1000);
  if (end === null || end < start) return null;
  return formatDuration(end - start);
}

// Wall-clock runtime of all *watched* jobs, for the card title. We can't use
// GitHub's run duration: our notify job is itself part of the run, so the run
// is never "finished" while we're polling. We measure across watched rows.
function workflowRuntime(watched: WatchedJob[]): string | null {
  return rowsRuntime(watched.flatMap((w) => w.rows));
}

// Discord wraps long field text, so unlike Slack we don't need a tight no-wrap
// budget — just a sane cap so a pathological step name can't dominate the card.
const STEP_CHAR_BUDGET = 60;

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

// Render a surfaced step as `<counter> \`<name>\``. Backticks in the name are
// stripped so they can't terminate the code span; the name is truncated to a
// sane length.
function stepCell(s: { counter: string | null; name: string }): string {
  const name = truncate(s.name, STEP_CHAR_BUDGET).replace(/`/g, "");
  const mono = `\`${name}\``;
  return s.counter ? `${s.counter} ${mono}` : mono;
}

// The step worth surfacing for a single-row job, with a position counter:
//   - failed job   → the step that failed (what broke)
//   - running job  → the step currently executing (what's happening now)
// Returns null when there's no steps array, no matching step, or the job is in
// any other state (done/queued — a step line would just be noise there).
// The counter `x/y` uses GitHub's own `step.number` (x = the surfaced step's
// number, y = the highest step number on the job). GitHub's auto-injected
// teardown steps get high numbers, so the counter stays monotonic — a running
// teardown reads `13/15`, never "past the end".
//
// While a job is still spinning up, GitHub reports just one step ("Set up job"),
// so a `1/1` counter is misleading — it'll jump to `2/37` the moment the rest
// materialize. Hence the counter is null when there's only one step.
function currentStep(job: Job): { counter: string | null; name: string } | null {
  const steps = job.steps;
  if (!steps || steps.length === 0) return null;

  let step: Step | undefined;
  if (job.status === "completed" && job.conclusion === "failure") {
    step = steps.find((s) => s.conclusion === "failure");
  } else if (job.status === "in_progress") {
    step = steps.find((s) => s.status === "in_progress");
  }
  if (!step) return null;

  const total = Math.max(...steps.map((s) => s.number));
  const counter = total <= 1 ? null : `${step.number}/${total}`;
  return { counter, name: step.name };
}

function renderField(w: WatchedJob, runUrl: string): EmbedField {
  if (w.rows.length === 0) {
    return {
      name: `${MISSING_EMOJI} ${w.label}`,
      value: "waiting",
    };
  }

  if (w.rows.length === 1 && !w.multi) {
    const r = w.rows[0]!;
    const emoji = pickEmoji(r.status, r.conclusion);
    const url = r.html_url ?? runUrl;
    return {
      name: `${emoji} ${w.label}`,
      value: rowDetail(r, url),
    };
  }

  // Collapsed multi-row (matrix or reusable workflow).
  const agg = aggregateState(w.rows);
  const emoji = pickEmoji(agg.status, agg.conclusion);
  const done = w.rows.filter((r) => r.status === "completed").length;
  const failed = w.rows.filter(
    (r) => r.status === "completed" && r.conclusion === "failure",
  ).length;
  const total = w.rows.length;
  let summary: string;
  if (failed > 0) {
    summary = `${done}/${total} done, ${failed} failed`;
  } else if (done < total) {
    summary = `${done}/${total} done`;
  } else {
    summary = `${total} jobs done`;
  }
  return {
    name: `${emoji} ${w.label}`,
    value: matrixDetail(w.rows, summary, runUrl),
  };
}

function rowDetail(job: Job, url: string): string {
  const bits: string[] = [];
  if (job.status === "completed") {
    const d = durationBetween(job.started_at, job.completed_at);
    bits.push(completedStatus(job.conclusion, d));
  } else if (job.status === "in_progress") {
    // Live per-job timer: now − started_at, ticking each poll. Falls back to
    // `running` before a start timestamp exists.
    bits.push(elapsedSince(job.started_at) ?? "running");
  } else {
    bits.push(humanStatus(job.status));
  }
  // For a running or failed job, surface the step in flight / the step that
  // broke, so the card says *what* is happening, not just that something is.
  const step = currentStep(job);
  if (step) bits.push(stepCell(step));
  bits.push(`[logs ↗](${url})`);
  return bits.join("  ·  ");
}

function matrixDetail(rows: Job[], summary: string, runUrl: string): string {
  const bits: string[] = [summary];
  // Ticks live (earliest start → now) while combos run, then freezes at the
  // earliest-start → latest-finish wall clock once they're all terminal.
  const runtime = rowsRuntime(rows);
  if (runtime) bits.push(runtime);
  bits.push(`[logs ↗](${runUrl})`);
  return bits.join("  ·  ");
}

function humanStatus(status: string | null): string {
  if (!status) return "pending";
  if (status === "queued") return "queued";
  if (status === "waiting") return "waiting";
  if (status === "pending") return "pending";
  return status;
}

function overallColor(watched: WatchedJob[]): number {
  const aggs = watched.map((w) => aggregateState(w.rows));
  if (aggs.some((a) => a.status === "completed" && a.conclusion === "failure")) {
    return COLOR_FAILURE;
  }
  if (watched.every((w) => allRowsTerminal(w))) {
    if (aggs.some((a) => a.conclusion === "cancelled")) return COLOR_CANCELLED;
    return COLOR_SUCCESS;
  }
  return COLOR_RUNNING;
}

export function renderEmbed(
  watched: WatchedJob[],
  run: Run,
  repo: string,
  monitoringError?: boolean,
  buildNumber?: string,
): Embed {
  const sha = (run.head_sha ?? "").slice(0, 7);
  const branch = run.head_branch ?? "?";
  const repoShort = repo.split("/").pop() ?? repo;
  const subject = run.head_commit?.message?.split("\n")[0] ?? "";
  const author =
    run.head_commit?.author?.name ??
    run.triggering_actor?.login ??
    null;

  const attemptSuffix = run.run_attempt > 1 ? ` (attempt ${run.run_attempt})` : "";
  // A caller-supplied `build_number` overrides GitHub's run number (labelled
  // `build #` rather than `run #`); otherwise we fall back to the run number.
  const numberPart = buildNumber
    ? `build #${buildNumber}`
    : `run #${run.run_number}`;
  const title = `[${repoShort}:${branch}] CI · ${numberPart}${attemptSuffix}`.slice(0, 256);

  // While anything is still running we lean on Discord's native relative
  // timestamp (`started <t:…:R>`), which the client ticks on its own. Once every
  // watched job is terminal we swap in the frozen total wall-clock runtime —
  // GitHub's run duration is unusable here since our own notify job keeps the
  // run "in progress" for as long as we poll.
  const allDone = watched.length > 0 && watched.every((w) => allRowsTerminal(w));
  const runtime = workflowRuntime(watched);
  const earliest = earliestStart(watched.flatMap((w) => w.rows));
  const description =
    allDone && runtime
      ? `ran for ${runtime}`
      : earliest !== null
        ? `started <t:${earliest}:R>`
        : undefined;

  const footerBits = [sha, author, subject].filter(
    (b): b is string => !!b && b.length > 0,
  );
  const footer = footerBits.length > 0
    ? { text: footerBits.join(" · ") }
    : undefined;

  // The monitoring-failure notice gets its own field so Discord renders it as a
  // separated block instead of crowding the `started …` line in the description.
  const errorField: EmbedField | null = monitoringError
    ? {
        name: "⚠️ Monitoring stopped",
        value:
          "The GitHub API kept failing, so this card may be out of date. Check the run directly.",
      }
    : null;

  const fields = [
    ...(errorField ? [errorField] : []),
    ...watched.map((w) => renderField(w, run.html_url)),
  ];

  return {
    title,
    url: run.html_url,
    color: monitoringError ? COLOR_ERROR : overallColor(watched),
    description,
    fields,
    footer,
  };
}
