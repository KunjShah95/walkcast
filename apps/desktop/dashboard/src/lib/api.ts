import type { LabIndex, RecordingSummary, RunDetail } from "./types.ts";
import type { RecordingInsights } from "../../../../../packages/core/src/record/insights.ts";
import type { LaunchVideo } from "../../../../../packages/core/src/data.ts";

/** Data source: baked into an exported file, or fetched from `lab ui`. */
interface Baked {
  index: LabIndex;
  details: Record<string, RunDetail>;
  files: Record<string, string>;
}

declare global {
  interface Window {
    __LAB_DATA__?: Baked;
  }
}

const baked = typeof window !== "undefined" ? window.__LAB_DATA__ : undefined;

export const isSnapshot = Boolean(baked);

/**
 * A failed fetch that still knows its HTTP status. The session ending is not a generic error —
 * it is the one failure the app has to react to rather than retry or show "Try again" — so the
 * status travels with the error instead of only being readable out of the message text.
 */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/** True when a rejection means "this session is gone" rather than "try again". */
export function isAuthError(e: unknown): boolean {
  if (e instanceof HttpError) return e.status === 401;
  if (e instanceof SignInRequired) return true;
  // Anything thrown before HttpError existed, or by a path that has no status yet.
  return /(^|\D)401(\D|$)/.test(e instanceof Error ? e.message : String(e));
}

export async function loadIndex(): Promise<LabIndex> {
  if (baked) return baked.index;
  const res = await fetch("/api/index", { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new HttpError(res.status, `Could not load the lab index (${res.status}).`);
  return (await res.json()) as LabIndex;
}

export async function loadRun(dir: string): Promise<RunDetail> {
  if (baked) {
    const detail = baked.details[dir];
    if (!detail) throw new Error("This run is not included in the snapshot.");
    return detail;
  }
  const res = await fetch(`/api/run?dir=${encodeURIComponent(dir)}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Could not load run ${dir} (${res.status}).`);
  return (await res.json()) as RunDetail;
}

/** URL for a run artifact (screenshot); recorder stores absolute paths, keep the file name. */
export function fileUrl(runDir: string, absolutePath: string): string | undefined {
  const name = absolutePath.split(/[\\/]/).pop() ?? "";
  const rel = `${runDir}/${name}`;
  if (baked) return baked.files[rel];
  return `/files/${rel.split("/").map(encodeURIComponent).join("/")}`;
}

export type Voice = "slt" | "awb" | "kal" | "rms";

/** One selectable voice inside a cloud TTS provider (an ElevenLabs voice id, an OpenAI voice, ...). */
export interface CloudVoice {
  id: string;
  name: string;
  note?: string;
  /** BCP-47 tag this voice speaks, when the provider needs a matching language. */
  lang?: string;
}

/** One narration provider as the server reports it: which voices it has and whether it can speak. */
export interface TtsProviderInfo {
  id: string;
  label: string;
  /** False for the offline built-in voice and an uploaded sample. */
  cloud: boolean;
  /** False when the provider's voice ids aren't a public list: the picker takes a text box. */
  hasList: boolean;
  /** The server holds credentials for this provider. */
  configured: boolean;
  defaultVoice: string;
  /** The language the default voice speaks. Empty for providers that infer it from the text. */
  defaultLanguage: string;
  /** True where a language has to be typed because the provider's voice ids don't carry one. */
  needsLanguage: boolean;
  voices: CloudVoice[];
}

export interface DesktopTaskStatus {
  id: string;
  kind: "launch-video" | "kokoro-setup";
  recordingId?: string;
  status: "running" | "complete" | "failed";
  progress: number;
  message: string;
  startedAt: string;
  updatedAt: string;
  error?: string;
  video?: LaunchVideo;
}

export interface Capabilities {
  live: boolean;
  /** Sample-site recordings allowed (always on desktop; LAB_DEMO_SITE=1 on a shared server). */
  demoSite?: boolean;
  running?: string | null;
  queue?: number | null;
  stagehand?: boolean;
  /** Every runnable agent version; `kind` "scripted" needs no model key and no Chrome. */
  agents?: { id: string; kind: string; description: string; budget?: { tokens: number | null; usd: number | null } | null }[];
  providers?: string[];
  /** Speech-to-text providers with a key, for auto-captions. */
  sttProviders?: string[];
  liveModels?: boolean;
  limits?: { activeJobsPerUser: number; recordingsPerDay: number; runsPerDay: number };
  usage?: { recordingsToday: number };
  voices?: { available: boolean; list: Voice[]; editable: boolean };
  /** Cloud narration providers, their voices, and which of them are configured. */
  tts?: { providers: string[]; configured: string[] };
  /** Set when this deployment can't run recordings or lab runs at all. */
  jobsUnavailable?: string | null;
}

export async function loadCapabilities(): Promise<Capabilities> {
  if (baked) return { live: false };
  try {
    const res = await fetch("/api/capabilities", { signal: AbortSignal.timeout(10_000) });
    return res.ok ? ((await res.json()) as Capabilities) : { live: false };
  } catch {
    return { live: false };
  }
}

/** Starts a real run on the local server and resolves with its directory when it finishes. */
export interface JobStatus {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  progress: string | null;
  error: string | null;
  result: ({ dir?: string; id?: string } & Record<string, unknown>) | null;
  startedAt?: string | null;
  createdAt?: string;
  /** Present while queued: the job's place in line. */
  queue?: { ahead: number; oldestQueuedMs: number; waitingMs: number };
  /** True once a live preview manifest exists for this (running) job. */
  live?: boolean;
}

/**
 * Submit a job and wait for it: the server answers at once (202) and the work happens on a
 * queue worker, so a recording that takes minutes never depends on one long HTTP request.
 * Two clicks on the same form share one job; the idempotency key covers a retried POST.
 */
async function submitAndWait(path: string, input: unknown, onProgress?: (s: JobStatus) => void): Promise<string> {
  const result = await submitForResult(path, input, onProgress);
  if (typeof result.dir !== "string") throw new Error("The job finished without a result.");
  return result.dir;
}

type SubmitFlight = {
  promise: Promise<NonNullable<JobStatus["result"]>>;
  listeners: Set<(s: JobStatus) => void>;
};

/** The submissions currently running, keyed by what was asked. */
const inFlight = new Map<string, SubmitFlight>();

/** "The same submission", whatever order the object's keys were written in. */
function submissionKey(path: string, input: unknown): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
      return Object.fromEntries(entries.map(([k, v]) => [k, stable(v)]));
    }
    return value;
  };
  return `${path}\n${JSON.stringify(stable(input))}`;
}

/** submitAndWait, handing back the job's whole result rather than only its directory. */
async function submitForResult(path: string, input: unknown, onProgress?: (s: JobStatus) => void): Promise<NonNullable<JobStatus["result"]>> {
  // A double-click is two submits of the same thing. Sharing the in-flight call means the second
  // one joins the first job instead of starting a second one; the idempotency key below still
  // covers a retried POST within that one call. The entry is removed when the job settles, so a
  // deliberate re-run later starts fresh.
  const fingerprint = submissionKey(path, input);
  const running = inFlight.get(fingerprint);
  if (running) {
    if (onProgress) running.listeners.add(onProgress);
    return running.promise;
  }
  const listeners = new Set<(s: JobStatus) => void>();
  if (onProgress) listeners.add(onProgress);
  const emit = (s: JobStatus) => {
    for (const listener of listeners) listener(s);
  };
  const key = crypto.randomUUID();
  const promise = (async () => {
    const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(input), signal: AbortSignal.timeout(15_000) });
    // A proxy's HTML error page is not JSON: fall back to the status rather than "Unexpected token <".
    const body = (await res.json().catch(() => ({}))) as { job?: JobStatus; error?: string };
    if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
    if (!res.ok || !body.job) throw new Error(body.error ?? `Request failed (${res.status}).`);
    let job = body.job;
    emit(job);
    for (let delay = 1000; job.status === "queued" || job.status === "running"; delay = Math.min(delay * 1.3, 4000)) {
      await new Promise((r) => setTimeout(r, delay));
      // The job runs on the server whatever happens to this request: a dropped connection (the app
      // server restarting, Wi-Fi blinking) is a reason to ask again, not to report the job failed.
      let poll: Response;
      try {
        poll = await fetch(`/api/jobs/${encodeURIComponent(job.id)}`, { signal: AbortSignal.timeout(10_000) });
      } catch {
        continue;
      }
      if (poll.status === 401) throw new SignInRequired("Your session ended. Sign in again.");
      // 404/410 are permanent, not transient: the job belongs to a different account (the server
      // hides it as 404) or the queue has forgotten it. Only the 5xx/network cases are worth
      // retrying — treating 404 as transient spun the recorder forever with no error. Not a
      // sign-in problem, so not SignInRequired (that opens the create-account prompt).
      if (poll.status === 404 || poll.status === 410) {
        throw new Error("This job is no longer available. It belongs to a different account, or the server restarted.");
      }
      if (!poll.ok) continue; // transient (deploy, network); keep waiting
      const next = (await poll.json().catch(() => null)) as { job?: JobStatus } | null;
      if (!next?.job) continue;
      job = next.job;
      emit(job);
    }
    if (job.status === "cancelled") throw new JobCancelled("Cancelled.");
    if (job.status !== "succeeded" || !job.result) throw new Error(job.error ?? `The job ${job.status}.`);
    return job.result;
  })();
  const flight: SubmitFlight = { promise, listeners };
  inFlight.set(fingerprint, flight);
  try {
    return await promise;
  } finally {
    if (inFlight.get(fingerprint) === flight) inFlight.delete(fingerprint);
  }
}

/** One fixture replayed k times with one agent: the pass^k check. */
export interface ReplayResult {
  fixture: string;
  agent: string;
  passes: number;
  /** pass^k: the agent met the fixture's expectation in every trial. */
  passAll: boolean;
  /** Trials that failed with every cause the original run was diagnosed with. */
  reproduced: number;
  environmentDrift: string[];
  trials: { verdict: "pass" | "fail"; causes: string[]; durationMs: number; runDir: string }[];
}

/**
 * Replay a fixture on the server's worker and resolve with the pass^k summary.
 *
 * `modelMode` decides how the agent's model answers: the calls recorded with the fixture, the
 * deterministic stand-in, or a live model. It is what lets a browser agent be replayed on a
 * machine with no provider key.
 */
export async function startReplay(input: { fixture: string; agent: string; trials: number; modelMode?: string }, onProgress?: (s: JobStatus) => void): Promise<ReplayResult> {
  const result = await submitForResult("/api/run", { op: "replay", ...input }, onProgress);
  if (!result.replay) throw new Error("The replay finished without a result.");
  return result.replay as ReplayResult;
}

/** Run a baseline against candidate agents on every fault; resolves with the experiment's id. */
export async function startExperiment(input: { baseline: string; candidates: string[]; seeds: number; trials: number }, onProgress?: (s: JobStatus) => void): Promise<string> {
  const result = await submitForResult("/api/run", { op: "experiment", ...input }, onProgress);
  return String(result.experiment ?? "");
}

/** Starts a real run and resolves with its directory when it finishes. */
export function startRun(input: { agent: string; fault: string; seed: number; task?: string; modelMode?: string }, onProgress?: (s: JobStatus) => void): Promise<string> {
  return submitAndWait("/api/run", input, onProgress);
}

/** URL for a recording's media file (baked as a data URI in snapshots, served by `lab ui` otherwise). */
export function mediaUrl(dir: string, file: string): string | undefined {
  if (!file) return undefined;
  const rel = `${dir}/${file}`;
  if (baked) return baked.files[rel];
  return `/files/${rel.split("/").map(encodeURIComponent).join("/")}`;
}

/** Records a site; resolves with the recording's directory when it is done. */
export function startRecording(
  input: { url: string; demo?: boolean; username?: string; password?: string; maxPages: number; maxSeconds?: number; authorized: boolean; voice?: Voice; ttsProvider?: string; ttsVoice?: string; ttsLanguage?: string; journey?: string; zoom?: boolean; narration?: "presenter" | "plain"; scriptWriter?: "claude-code"; voiceStyle?: "warm" | "calm" | "upbeat" | "authoritative"; reviewScript?: boolean },
  onProgress?: (s: JobStatus) => void,
): Promise<string> {
  return submitAndWait("/api/record", input, onProgress);
}

/**
 * The caller's own queued or running job of this kind, if any. A page that left this job
 * mid-recording and came back - a route change, a reload - calls this to find it again instead
 * of showing a blank form as if nothing were running: the job itself never depended on that
 * page staying mounted, only the page's own memory of its id did.
 */
export async function findMyActiveJob(kind: "record" | "run"): Promise<JobStatus | null> {
  if (baked) return null;
  const res = await fetch(`/api/jobs/mine?kind=${kind}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return null;
  const body = (await res.json().catch(() => ({}))) as { job?: JobStatus | null };
  return body.job ?? null;
}

/** Picks back up polling a job already in flight, resolving with its result like submitForResult. */
export function waitForJob(id: string, onProgress?: (s: JobStatus) => void): Promise<NonNullable<JobStatus["result"]>> {
  return (async () => {
    let poll = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) });
    if (!poll.ok) throw new Error(`Could not reach this job (${poll.status}).`);
    let job = ((await poll.json()) as { job: JobStatus }).job;
    onProgress?.(job);
    for (let delay = 1000; job.status === "queued" || job.status === "running"; delay = Math.min(delay * 1.3, 4000)) {
      await new Promise((r) => setTimeout(r, delay));
      try {
        poll = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10_000) });
      } catch {
        continue;
      }
      if (poll.status === 401) throw new SignInRequired("Your session ended. Sign in again.");
      if (poll.status === 404 || poll.status === 410) throw new Error("This job is no longer available. It belongs to a different account, or the server restarted.");
      if (!poll.ok) continue;
      const next = (await poll.json().catch(() => null)) as { job?: JobStatus } | null;
      if (!next?.job) continue;
      job = next.job;
      onProgress?.(job);
    }
    if (job.status === "cancelled") throw new JobCancelled("Cancelled.");
    if (job.status !== "succeeded" || !job.result) throw new Error(job.error ?? `The job ${job.status}.`);
    return job.result;
  })();
}

/** Picks back up a recording already running on the server; resolves with its directory. */
export async function resumeRecording(id: string, onProgress?: (s: JobStatus) => void): Promise<string> {
  const result = await waitForJob(id, onProgress);
  if (typeof result.dir !== "string") throw new Error("The job finished without a result.");
  return result.dir;
}

export class SignInRequired extends Error {}
/** The person stopped the job themselves: not a failure to report. */
export class JobCancelled extends Error {}

/** Stop a queued or running job. */
export async function cancelJob(id: string): Promise<void> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST", signal: AbortSignal.timeout(10_000) });
  // 409: it ended on its own first, which the poll loop picks up.
  if (!res.ok && res.status !== 409) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Could not cancel (${res.status}).`);
  }
}

export interface Me {
  user: { email: string; name?: string; google?: boolean; openrouter?: boolean; chatgpt?: boolean } | null;
  google: boolean;
  openrouter?: boolean;
  chatgpt?: boolean;
  provider?: "local" | "supabase";
  authRequired: boolean;
}

/**
 * Who am I. `/api/me` answers anonymously by design: a signed-out visitor gets a 200 with
 * `user: null`, which is the honest "signed out" signal and must not be confused with a failure.
 * Anything else (network error, 5xx) is an unknown, so it throws rather than reporting
 * "signed out" — otherwise a transient blip shows the sign-in wall, and following the sign-in
 * link bounces straight back to /app because the session was never actually gone.
 */
export async function loadMe(): Promise<Me> {
  if (baked) return { user: null, google: false, openrouter: false, chatgpt: false, authRequired: false };
  const res = await fetch("/api/me", { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new HttpError(res.status, `Could not reach the account service (${res.status}).`);
  return (await res.json()) as Me;
}

/** A short spoken sample of a narration voice. */
export function voicePreviewUrl(voice: Voice): string {
  return `/api/voices/${voice}.wav`;
}

/** A short sample of one cloud provider's voice, synthesized by the server. */
export function cloudVoicePreviewUrl(provider: string, voice: string, language?: string): string {
  const query = new URLSearchParams({ provider, voice });
  if (language) query.set("language", language);
  return `/api/voices/preview?${query.toString()}`;
}

/** The server's voice catalog: providers, their voices, and their defaults. */
export async function loadTtsProviders(): Promise<TtsProviderInfo[]> {
  if (baked) return [];
  try {
    const res = await fetch("/api/voices", { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const body = (await res.json()) as { providers?: TtsProviderInfo[] };
    return body.providers ?? [];
  } catch {
    return [];
  }
}

async function taskRequest(url: string, init?: RequestInit): Promise<DesktopTaskStatus> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  const body = (await res.json().catch(() => ({}))) as { task?: DesktopTaskStatus; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.task) throw new Error(body.error ?? `Video task failed (${res.status}).`);
  return body.task;
}

export type LaunchFilmOptions = {
  tone: "polished" | "cinematic" | "playful";
  format: "landscape" | "vertical" | "square";
  voiceProvider?: "kokoro" | "custom" | "none";
  narrationPace?: "relaxed" | "balanced" | "brisk";
  motionPace?: "calm" | "balanced" | "quick";
  chapterCueMs?: -750 | 0 | 750;
  pronunciation?: string;
};

export function startLaunchVideo(id: string, voice: string, options: LaunchFilmOptions): Promise<DesktopTaskStatus> {
  return taskRequest(`/api/recordings/${encodeURIComponent(id)}/launch-videos`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ voice, ...options }),
  });
}

/** Mix an owner's recorded take into a launch film's music-only master. */
export async function uploadLaunchVoiceover(id: string, videoId: string, audio: Blob): Promise<string> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/launch-videos/${encodeURIComponent(videoId)}/voiceover`, {
    method: "POST",
    headers: { "Content-Type": audio.type || "audio/webm" },
    body: audio,
    signal: AbortSignal.timeout(120_000),
  });
  const body = (await res.json().catch(() => ({}))) as { video?: string; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.video) throw new Error(body.error ?? `Could not mix your voice into the launch film (${res.status}).`);
  return body.video;
}

export function setupLaunchVoice(): Promise<DesktopTaskStatus> {
  return taskRequest("/api/launch-videos/setup", { method: "POST" });
}

export function loadDesktopTask(id: string): Promise<DesktopTaskStatus> {
  return taskRequest(`/api/launch-videos/jobs/${encodeURIComponent(id)}`, { cache: "no-store" });
}

export function recordingAssetUrl(id: string, file: string): string {
  return `/files/recordings/${encodeURIComponent(id)}/${encodeURIComponent(file)}`;
}

async function recordingCall(id: string, what: "narration" | "voiceover", init: RequestInit, timeoutMs = 15_000): Promise<RecordingSummary> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/${what}`, { method: "POST", ...init, signal: AbortSignal.timeout(timeoutMs) });
  const body = (await res.json().catch(() => ({}))) as { recording?: RecordingSummary; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.recording) throw new Error(body.error ?? `Request failed (${res.status}).`);
  return body.recording;
}

/** Re-speak an edited script with a chosen voice. */
export function renarrate(id: string, captions: { start: number; end: number; text: string }[], voice: Voice, chosen?: { ttsProvider?: string; ttsVoice?: string; ttsLanguage?: string; voiceStyle?: string }): Promise<RecordingSummary> {
  return recordingCall(id, "narration", { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ captions, voice, ...chosen }) }, chosen ? 180_000 : undefined);
}

/** Replace the narration with the user's own recording. */
export function uploadVoiceover(id: string, audio: Blob): Promise<RecordingSummary> {
  return recordingCall(id, "voiceover", { headers: { "Content-Type": audio.type || "audio/webm" }, body: audio }, 120_000);
}

/** The finishing look and music of a recording, as the server has them. */
export interface FinishState {
  finish: { look: string; frame: string; music: { volume: number; fade: number; duck: boolean } | null };
  /** Whether a music track is stored for this recording. */
  music: boolean;
  looks: string[];
  frames: string[];
  labels: Record<string, string>;
}

/** What changing the look may ask for: settings, or `music: null` to turn the track off. */
export interface FinishChanges {
  look?: string;
  frame?: string;
  musicVolume?: number;
  duck?: boolean;
  music?: null;
}

async function finishBody(res: Response): Promise<RecordingSummary> {
  const body = (await res.json().catch(() => ({}))) as { recording?: RecordingSummary; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.recording) throw new Error(body.error ?? `Request failed (${res.status}).`);
  return body.recording;
}

export async function loadFinish(id: string): Promise<FinishState> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/finish`, { signal: AbortSignal.timeout(15_000) });
  const body = (await res.json().catch(() => ({}))) as FinishState & { error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.finish) throw new Error(body.error ?? `Couldn't read the look (${res.status}).`);
  return body;
}

/** Change the colour grade, the frame or the music level; the MP4 is re-encoded on the server. */
export async function setFinish(id: string, changes: FinishChanges): Promise<RecordingSummary> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/finish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(changes),
    signal: AbortSignal.timeout(300_000),
  });
  return finishBody(res);
}

/** Add (or replace) the music under the narration, then re-encode. */
export async function uploadMusic(id: string, audio: Blob): Promise<RecordingSummary> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/music`, {
    method: "POST",
    headers: { "Content-Type": audio.type || "audio/mpeg" },
    body: audio,
    signal: AbortSignal.timeout(300_000),
  });
  return finishBody(res);
}

/** Remove the music track and re-encode without it. */
export async function removeMusic(id: string): Promise<RecordingSummary> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/music`, { method: "DELETE", signal: AbortSignal.timeout(300_000) });
  return finishBody(res);
}

/** Re-frame the walkthrough for a feed: 9:16 or 1:1, with the captions burned in. */
export async function exportShape(id: string, shape: "vertical" | "square"): Promise<RecordingSummary> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/export?shape=${shape}`, { method: "POST", signal: AbortSignal.timeout(15_000) });
  const body = (await res.json().catch(() => ({}))) as { recording?: RecordingSummary; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.recording) throw new Error(body.error ?? `Export failed (${res.status}).`);
  return body.recording;
}

/** What a finished batch-render job's result looks like: one line per recording asked for. */
export interface BatchRenderResult {
  total: number;
  succeeded: number;
  failed: number;
  items: { recordingId: string; status: "ok" | "error"; error?: string }[];
}

/**
 * Re-export several recordings in one background job (the same re-framing as `exportShape`, run
 * sequentially server-side). Answers at once with the job's id — bare, unlike the `{ job }` shape
 * most other endpoints return — so the caller polls it with `waitForJob`.
 */
export async function startBatchRender(recordingIds: string[], shape: "vertical" | "square"): Promise<string> {
  const res = await fetch("/api/recordings/batch-render", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ recordingIds, shape }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as { jobId?: string; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.jobId) throw new Error(body.error ?? `Request failed (${res.status}).`);
  return body.jobId;
}

/** Watches a batch-render job to completion and resolves with its per-item result. */
export async function watchBatchRender(jobId: string, onProgress?: (s: JobStatus) => void): Promise<BatchRenderResult> {
  const result = await waitForJob(jobId, onProgress);
  return result as unknown as BatchRenderResult;
}

/** Build (or reuse) a no-narration copy of the recording, for downloading without the voiceover. */
export async function buildSilentCopy(id: string): Promise<RecordingSummary> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/no-voice`, { method: "POST", signal: AbortSignal.timeout(15_000) });
  const body = (await res.json().catch(() => ({}))) as { recording?: RecordingSummary; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.recording) throw new Error(body.error ?? `Couldn't build a no-voice copy (${res.status}).`);
  return body.recording;
}

/** Delete a recording and its files. */
export async function deleteRecording(id: string): Promise<void> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not delete the recording (${res.status}).`);
}

/** URL for a recording's step-by-step guide: an HTML page with a picture per step, or Markdown. */
export function guideUrl(id: string, format: "html" | "md" = "html"): string {
  return `/api/recordings/${encodeURIComponent(id)}/guide?format=${format}`;
}

/** URL for a recording's transcript export in the requested format. */
export function transcriptUrl(id: string, format: "srt" | "vtt" | "json" | "md"): string {
  return `/api/recordings/${encodeURIComponent(id)}/transcript?format=${format}`;
}

/**
 * What the recorder found on the site while it walked it.
 * A walkthrough made now carries its insights in its summary; an older one is read from its
 * trace by the server, which runs the same analysis. `null` means the walkthrough has no
 * trace to read (a recording kept in object storage, or a snapshot with no server behind it).
 */
export async function loadInsights(id: string): Promise<RecordingInsights | null> {
  if (isSnapshot) return null;
  try {
    const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/insights`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { insights?: RecordingInsights };
    return body.insights ?? null;
  } catch {
    return null;
  }
}



/** A share link: the token is the permission, and the link expires. */
export interface ShareLink {
  token: string;
  createdAt: string;
  expiresAt: string;
  /** Whether this link carries the owner's notes. */
  includeNotes?: boolean;
  /** Whether this link plays the recording with no narration track. */
  silent?: boolean;
}

/**
 * Make a link that plays this walkthrough for whoever has it.
 *
 * No account, no sign-in on the other side. The link works until the day it names, and it can
 * be switched off before then.
 */
export async function createShare(id: string, days = 7, includeNotes = false, silent = false): Promise<{ url: string; share: ShareLink; shares: ShareLink[] }> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/share`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ days, includeNotes, silent }),
  });
  const body = (await res.json().catch(() => ({}))) as { url?: string; share?: ShareLink; shares?: ShareLink[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.url || !body.share) throw new Error(body.error ?? `Could not create the link (${res.status}).`);
  return { url: body.url, share: body.share, shares: body.shares ?? [] };
}

/** Stop a link working. Without a token, every link for this walkthrough is stopped. */
export async function revokeShare(id: string, token?: string): Promise<ShareLink[]> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/share${token ? `?token=${encodeURIComponent(token)}` : ""}`, { method: "DELETE" });
  const body = (await res.json().catch(() => ({}))) as { shares?: ShareLink[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not stop the link (${res.status}).`);
  return body.shares ?? [];
}

/** Generate captions from the recording's audio via STT. */
export async function sttCaptions(id: string, language = "unknown"): Promise<RecordingSummary> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/captions/stt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => ({}))) as { recording?: RecordingSummary; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.recording) throw new Error(body.error ?? `Request failed (${res.status}).`);
  return body.recording;
}

/**
 * A note pinned to a moment in a walkthrough.
 *
 * The walkthrough is the evidence; the note is the owner's reading of it. They belong to the
 * walkthrough's owner and stay theirs until they put them on a share link.
 */
export interface Annotation {
  id: string;
  recordingId: string;
  at: number;
  text: string;
  createdAt: string;
}

/** The notes on a walkthrough, earliest moment first. */
export async function loadAnnotations(id: string): Promise<Annotation[]> {
  if (isSnapshot) return [];
  try {
    const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/annotations`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return [];
    const body = (await res.json().catch(() => ({}))) as { annotations?: Annotation[] };
    return body.annotations ?? [];
  } catch {
    return [];
  }
}

/** Pin a note to a moment in the video. */
export async function createAnnotation(id: string, at: number, text: string): Promise<Annotation> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/annotations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ at, text }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { annotation?: Annotation; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok || !body.annotation) throw new Error(body.error ?? `Could not save the note (${res.status}).`);
  return body.annotation;
}

/** Take a note back. */
export async function deleteAnnotation(id: string, noteId: string): Promise<void> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/annotations/${encodeURIComponent(noteId)}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not delete the note (${res.status}).`);
}

/**
 * A recurring recording. The server keeps the interval as it was written ("6h",
 * "0 9 * * 1") and the shortest gap in milliseconds, which is what the shared-server
 * minimum is checked against.
 */
export interface Schedule {
  id: string;
  url: string;
  interval: string;
  intervalMs: number;
  authorized: boolean;
  createdAt: string;
  lastRunAt: string | null;
}

export async function loadSchedules(): Promise<Schedule[]> {
  const res = await fetch("/api/schedules", { signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => ({}))) as { schedules?: Schedule[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not load schedules (${res.status}).`);
  return body.schedules ?? [];
}

export async function createSchedule(input: { url: string; interval: string; authorized: boolean }): Promise<Schedule[]> {
  const res = await fetch("/api/schedules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { schedules?: Schedule[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not add the schedule (${res.status}).`);
  return body.schedules ?? [];
}

export async function deleteSchedule(id: string): Promise<Schedule[]> {
  const res = await fetch(`/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => ({}))) as { schedules?: Schedule[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not remove the schedule (${res.status}).`);
  return body.schedules ?? [];
}

/** An endpoint that receives a `job.completed` POST when a walkthrough or lab run ends. */
export interface Webhook {
  id: string;
  owner: string | null;
  url: string;
  createdAt: string;
}

/** One attempt at one event: the outbox row the dispatcher leases and retries. */
export interface WebhookDelivery {
  id: string;
  webhookId: string | null;
  owner: string | null;
  url: string;
  event: string;
  payload: Record<string, unknown>;
  status: "pending" | "done" | "failed";
  attempts: number;
  nextAt: string;
  lastError: string | null;
  createdAt: string;
}

export async function loadWebhooks(): Promise<Webhook[]> {
  const res = await fetch("/api/webhooks", { signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => ({}))) as { items?: Webhook[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not load webhooks (${res.status}).`);
  return body.items ?? [];
}

export async function createWebhook(url: string): Promise<Webhook[]> {
  const res = await fetch("/api/webhooks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { items?: Webhook[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not add the endpoint (${res.status}).`);
  return body.items ?? [];
}

export async function deleteWebhook(id: string): Promise<Webhook[]> {
  const res = await fetch(`/api/webhooks/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => ({}))) as { items?: Webhook[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not remove the endpoint (${res.status}).`);
  return body.items ?? [];
}

export async function loadWebhookDeliveries(limit = 50): Promise<WebhookDelivery[]> {
  const res = await fetch(`/api/webhooks/deliveries?limit=${encodeURIComponent(String(limit))}`, { signal: AbortSignal.timeout(10_000) });
  const body = (await res.json().catch(() => ({}))) as { deliveries?: WebhookDelivery[]; error?: string };
  if (res.status === 401) throw new SignInRequired(body.error ?? "Sign in first.");
  if (!res.ok) throw new Error(body.error ?? `Could not load deliveries (${res.status}).`);
  return body.deliveries ?? [];
}

// --- views ---

/** One line of a batch-render result, with the exported file once the server names it. */
export type BatchRenderItem = BatchRenderResult["items"][number] & { file?: string };

/**
 * Fallback for the most recordings one batch render takes, used only when the server's
 * capabilities don't say (`limits.maxBatchRenderItems`, server default 10).
 */
export const FALLBACK_MAX_BATCH_RENDER_ITEMS = 10;

/** The server's batch-render ceiling, read from capabilities when it publishes one. */
export function maxBatchRenderItems(caps: Capabilities | null | undefined): number {
  const n = Number((caps?.limits as { maxBatchRenderItems?: unknown } | undefined)?.maxBatchRenderItems);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : FALLBACK_MAX_BATCH_RENDER_ITEMS;
}

/** False once the server said it can't reveal files (web deployment, older server). */
let revealSupported = true;

/**
 * Whether "Show in folder" can be offered: only the desktop app (or a loopback server) can open
 * the system file manager, and only until the server has answered 404 once.
 */
export function canRevealFiles(): boolean {
  if (baked || !revealSupported || typeof window === "undefined") return false;
  const w = window as unknown as { __TAURI__?: unknown; __TAURI_INTERNALS__?: unknown };
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  return Boolean(w.__TAURI__ || w.__TAURI_INTERNALS__) || loopback;
}

/**
 * Open the system file manager at a recording's folder, selecting `file` when given. Resolves
 * false when this server can't (404): the caller hides the button from then on.
 */
export async function revealRecordingFile(id: string, file?: string): Promise<boolean> {
  const res = await fetch(`/api/recordings/${encodeURIComponent(id)}/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(file ? { file } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 404 || res.status === 405 || res.status === 501) {
    revealSupported = false;
    return false;
  }
  if (res.status === 401) throw new SignInRequired("Sign in first.");
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Could not open the folder (${res.status}).`);
  }
  return true;
}

/** An experiment with every arm the server accepts from the app: the task too. */
export async function startExperimentOn(input: { baseline: string; candidates: string[]; seeds: number; trials: number; task: string }, onProgress?: (s: JobStatus) => void): Promise<string> {
  const result = await submitForResult("/api/run", { op: "experiment", ...input }, onProgress);
  return String(result.experiment ?? "");
}
