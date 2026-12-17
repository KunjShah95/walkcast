import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toWebVtt, type Caption } from "./narration.ts";
import { chooseVoiceEngine, type VoiceEngine, engineFor, fliteEngine, kokoroEngine, sapiAvailable, sapiEngine } from "./voice.ts";
import { cachedClip, clipKey, storeClip } from "./voice-cache.ts";
import { transcribe } from "./stt.ts";
import { readFocus, writeFocus, zoomFilterFor } from "./zoom.ts";
import { type FinishFile, type Frame, type Look, type MusicSettings, MUSIC_DEFAULT, frameFilter, lookFilter, musicFile, musicMixFilter, readFinish, writeFinish } from "./finish.ts";
import { DISK_FULL_MESSAGE, isDiskFull } from "../ops/disk.ts";
import { forSpeech } from "./speech-text.ts";

export interface MediaResult {
  /** Raw browser video (WebM), relative to the recording directory. */
  video: string | null;
  /** Video with the spoken narration and an embedded caption track (MP4). */
  mp4: string | null;
  /** Same narration over the original VP8 video (WebM + Opus): plays in browsers without H.264. */
  webm: string | null;
  /** Narration audio on its own (WAV). */
  audio: string | null;
  captions: string;
  /** Who speaks: a synthetic voice ("flite" for any engine, kept for older recordings), the user's own recording, or nobody. */
  voice: "flite" | "own" | "none";
  note: string;
}

const FFMPEG = process.env.LAB_FFMPEG ?? "ffmpeg";
const FFPROBE = process.env.LAB_FFPROBE ?? "ffprobe";
/**
 * Hard cap on a single ffmpeg invocation. The job worker's stall guard is sized against this
 * value (see `STALL_MS_DEFAULT`): an encode is the one step that can legitimately make no
 * progress for minutes, so a stall budget shorter than one ffmpeg call would abort a healthy
 * recording mid-encode — the same class of bug as a deadline that is too short overall.
 */
export const FFMPEG_TIMEOUT_MS = 5 * 60_000;
/** The flite voices ffmpeg ships with. */
export const VOICES = ["slt", "awb", "kal", "rms"] as const;
export type Voice = (typeof VOICES)[number];
export function isVoice(v: unknown): v is Voice {
  return typeof v === "string" && (VOICES as readonly string[]).includes(v);
}
const VOICE: Voice = isVoice(process.env.LAB_VOICE) ? process.env.LAB_VOICE : "slt";

/**
 * Turn the browser video and captions into a narrated MP4. Each caption is spoken by `engine` (a
 * cloud voice, the free trial voice, or the offline voice where LAB_ROBOT_VOICE=1 asks for it), the
 * clips are laid out without overlapping (captions shift to match the speech), mixed into one
 * track, and muxed with the video plus a caption track. With no voice, or when the voice fails, the
 * recording is still a full MP4 of the visit with captions on, just silent.
 */
export async function buildMedia(dir: string, captions: Caption[], voice: Voice = VOICE, engine: VoiceEngine | null = pickEngine(voice), onProgress?: (p: string) => void, signal?: AbortSignal): Promise<MediaResult> {
  // Every ffmpeg call below picks the signal up from here, so a cancelled job kills the encode
  // instead of waiting out its five-minute cap.
  return mediaSignal.run(signal, () => buildMediaInner(dir, captions, voice, engine, onProgress, signal));
}

/** The cancel signal of the encode in progress, read by `run` so it needs no extra parameter. */
const mediaSignal = new AsyncLocalStorage<AbortSignal | undefined>();

async function buildMediaInner(dir: string, captions: Caption[], voice: Voice, engine: VoiceEngine | null, onProgress?: (p: string) => void, signal?: AbortSignal): Promise<MediaResult> {
  signal?.throwIfAborted();
  const video = existsSync(join(dir, "video.webm")) ? "video.webm" : null;
  const result: MediaResult = { video, mp4: null, webm: null, audio: null, captions: "captions.vtt", voice: "none", note: "" };
  const finish = (note: string) => {
    writeFileSync(join(dir, "captions.vtt"), toWebVtt(captions));
    result.note = note;
    return result;
  };
  if (!video) return finish("The browser produced no video.");
  if (!canEncode()) return finish("ffmpeg (with libx264) is not installed; the recording has video and captions only.");
  // Shorten any long static stretch (a page sitting still while the recorder waited for it to
  // settle) before anything else sees the video, so the dead air never reaches a viewer. A
  // failed or inconclusive trim must not cost the recording: it just ships at its full length.
  await trimDeadAir(dir, video, captions, onProgress);
  // Keep the whole visit either way: a silent MP4 with the caption track still plays anywhere.
  const silent = async (note: string) => {
    writeFileSync(join(dir, "captions.vtt"), toWebVtt(captions));
    // A narrated MP4 already on disk is the better recording. A failure in one of the last
    // steps must not replace a video that speaks with a silent one.
    const existing = join(dir, "recording.mp4");
    if (existsSync(existing) && statSync(existing).size > 0) {
      // Report the MP4 that is there; leaving `mp4: null` hid a playable file from the Library.
      result.mp4 ??= "recording.mp4";
      return finish(note);
    }
    try {
      Object.assign(result, await muxSilent(dir, video, onProgress));
    } catch { /* the WebM and captions are still there */ }
    return finish(note);
  };
  if (!engine) return silent("No voice: the video has captions and a transcript. Add a voice key in Settings to narrate.");

  try {
    return await narrate(dir, video, captions, result, engine, onProgress);
  } catch (e) {
    // A cancel is not a narration failure: do not fall back to a silent encode nobody wants.
    if (signal?.aborted) throw signal.reason ?? e;
    return silent(`Narration failed (${failureReason(e)}); the video has captions and a transcript.`);
  } finally {
    for (const [i] of captions.entries()) {
      // maxRetries: on Windows an ffmpeg or voice process that just exited can still hold the
      // file for a moment (EBUSY), and a cleanup failure must not fail a finished recording.
      rmSync(join(dir, `.tts-${i}.wav`), { force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(join(dir, `.tts-${i}.txt`), { force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

async function narrate(dir: string, video: string, captions: Caption[], result: MediaResult, engine: VoiceEngine, onProgress?: (p: string) => void): Promise<MediaResult> {
  // 1. Speak each caption to its own clip, in as few voice processes as the engine allows and
  // without speaking a line this machine has already spoken. One beat per line: this loop is one
  // of only two long stretches of a recording that would otherwise report nothing at all, and a
  // job the worker hears nothing from is a job its stall guard aborts.
  const clips = await speakLines(dir, captions.map((c) => forSpeech(c.text)), engine, onProgress);

  // 2. Lay them out: each line starts at its event time, or after the previous line finishes.
  let cursor = 0;
  for (const [i, caption] of captions.entries()) {
    const start = Math.max(caption.start, cursor);
    caption.start = round(start);
    caption.end = round(start + clips[i]!.seconds + 0.15);
    cursor = start + clips[i]!.seconds + 0.25;
  }

  // 3. Mix into one narration track.
  onProgress?.("Mixing the narration track");
  const audio = join(dir, "narration.wav");
  const inputs = clips.flatMap((c) => ["-i", c.file]);
  // A 20 ms fade in and a 50 ms fade out on every clip: butted speech clips click at their seams.
  const delays = captions.map((c, i) => `[${i}:a]afade=t=in:d=0.02,afade=t=out:st=${Math.max(0, clips[i]!.seconds - 0.05).toFixed(3)}:d=0.05,adelay=${Math.round(c.start * 1000)}:all=1[a${i}]`);
  // One finish over the whole track: a high-pass under the voice, a gentle compressor so a loud
  // word and a quiet one sit together, then loudness to the level streaming platforms expect.
  const mix = `${captions.map((_, i) => `[a${i}]`).join("")}amix=inputs=${captions.length}:normalize=0:dropout_transition=0,highpass=f=70,acompressor=threshold=-20dB:ratio=2.5:attack=8:release=120:makeup=2,loudnorm=I=-16:TP=-1.5:LRA=9[out]`;
  await run([...inputs, "-filter_complex", [...delays, mix].join(";"), "-map", "[out]", "-ar", "44100", "-ac", "1", audio]);
  writeFileSync(join(dir, "captions.vtt"), toWebVtt(captions));

  // 4. Mux: hold the last frame if the narration runs past the end of the video.
  Object.assign(result, await mux(dir, video, audio, cursor, onProgress));
  result.voice = "flite";
  result.note = `Narrated with the "${engine.id}" voice (${captions.length} lines).`;
  return result;
}

/**
 * Speak `texts` into `.tts-<i>.wav` files in `dir`, reusing clips this machine has already spoken.
 *
 * Two costs are removed here, and neither is the voice's own: the fixed start-up per call (Kokoro
 * loads a model, Windows speech starts PowerShell) and speaking a line that has been spoken
 * before. A line's audio depends only on the words and the voice, so a clip cached under both is
 * a copy — and the same site recorded twice says most of the same words.
 *
 * Exported because it is the whole narration contract in one function: which lines are spoken,
 * which are copied, and what happens when a batch fails halfway.
 */
export async function speakLines(dir: string, texts: string[], engine: VoiceEngine, onProgress?: (p: string) => void): Promise<{ file: string; seconds: number }[]> {
  const files = texts.map((_, i) => join(dir, `.tts-${i}.wav`));
  const keys = texts.map((t) => clipKey(engine, t));
  const misses: number[] = [];
  let reused = 0;
  for (const [i, key] of keys.entries()) {
    const hit = cachedClip(key);
    // A hit is a copy, and a copy is only a hit if it is the clip it claims to be: a truncated or
    // foreign file would be mixed as silence or as somebody else's voice.
    if (hit && copyClip(hit, files[i]!) && wavSeconds(files[i]!) > 0) {
      reused++;
      continue;
    }
    misses.push(i);
  }
  if (misses.length) {
    const lines = misses.map((i) => ({ text: texts[i]!, file: files[i]! }));
    const say = (done: number) => onProgress?.(reused > 0 ? `Narrating line ${done} of ${texts.length} (${reused} already spoken)` : `Narrating line ${done} of ${texts.length}`);
    say(reused + 1);
    // One process for the lot where the engine can: the fixed start-up is paid once, not per line.
    let done = false;
    if (engine.speakMany) {
      try {
        await engine.speakMany(lines, dir, (n) => say(reused + n));
        done = true;
      } catch {
        // A batch that failed halfway must not cost the recording. Fall through and let the lines
        // be tried one at a time: a single bad line then fails alone, as it did before.
      }
    }
    if (!done) {
      for (const [i, line] of lines.entries()) {
        say(reused + i + 1);
        await engine.speak(line.text, line.file, dir);
      }
    }
    for (const i of misses) {
      const file = files[i]!;
      // Keyed on the voice as it is now, not as it was when the line was queued: an engine can
      // change voice mid-batch (ElevenLabs falls back to a premade voice on a 402), and a clip
      // stored under the voice that was asked for would later play as that voice when it isn't.
      if (wavSeconds(file) > 0) storeClip(clipKey(engine, texts[i]!), file);
    }
  }
  return files.map((file) => ({ file, seconds: wavSeconds(file) }));
}

/** A cache hit, copied into place. False when the cache entry cannot be read as audio. */
function copyClip(from: string, to: string): boolean {
  try {
    copyFileSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/** Video + narration track (+ captions) into the MP4 and the narrated WebM. */
async function mux(dir: string, video: string, audio: string, audioSeconds: number, onProgress?: (p: string) => void, finish: FinishFile = readFinish(dir)): Promise<Pick<MediaResult, "mp4" | "webm" | "audio">> {
  const videoSeconds = await probeSeconds(join(dir, video));
  const extra = Math.max(0, audioSeconds - videoSeconds + 0.5);
  const mp4 = join(dir, "recording.mp4");
  const music = finish.music ? musicFile(dir) : null;
  // The zoom on each click and fill, when the recording has its moments and zoom is on. Only
  // the MP4 zooms: the WebM below is a stream copy of the browser's own video.
  onProgress?.("Encoding the MP4");
  const encode = (zoom: string | null, look: Look, frame: Frame, musicSettings: MusicSettings | null) => {
    const args = ["-i", join(dir, video), "-i", audio];
    const withMusic = musicSettings !== null && music !== null;
    if (withMusic) args.push("-stream_loop", "-1", "-i", music!);
    args.push("-i", join(dir, "captions.vtt"));
    const captionInput = withMusic ? 3 : 2;
    const before = [zoom, lookFilter(look)].filter(Boolean).join(",");
    const framed = frameFilter(frame);
    const tail = `tpad=stop_mode=clone:stop_duration=${extra.toFixed(2)},format=yuv420p[v]`;
    const videoGraph = framed
      ? `[0:v]${before ? `${before},` : ""}${framed};[out]${tail}`
      : `[0:v]${before ? `${before},` : ""}${tail}`;
    const audioGraph = withMusic ? musicMixFilter(musicSettings!, audioSeconds, 1, 2) : null;
    args.push(
      "-filter_complex", [videoGraph, ...(audioGraph ? [audioGraph] : [])].join(";"),
      "-map", "[v]", "-map", audioGraph ? "[aout]" : "1:a", "-map", `${captionInput}:s`,
      "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-profile:v", "high", "-level", "4.2",
      "-c:a", "aac", "-b:a", "160k",
      "-c:s", "mov_text", "-metadata:s:s:0", "language=eng",
      "-movflags", "+faststart",
      mp4,
    );
    return run(args);
  };
  // Each finish is a garnish on an encode that must succeed anyway: a filter, frame or music file
  // this ffmpeg rejects costs that garnish, never the MP4. Tried richest first, deduplicated.
  const zoom = zoomFilterFor(dir, videoSeconds);
  const attempts: { zoom: string | null; look: Look; frame: Frame; music: MusicSettings | null }[] = [
    { zoom, look: finish.look, frame: finish.frame, music: music ? finish.music : null },
    { zoom, look: "none", frame: "wide", music: music ? finish.music : null },
    { zoom, look: "none", frame: "wide", music: null },
    { zoom: null, look: "none", frame: "wide", music: null },
  ];
  const seen = new Set<string>();
  let failure: unknown;
  for (const a of attempts) {
    const key = JSON.stringify(a);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await encode(a.zoom, a.look, a.frame, a.music);
      failure = undefined;
      break;
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure) throw failure;

  const webm = join(dir, "narrated.webm");
  onProgress?.("Packaging the WebM");
  // The MP4 is the recording; the WebM is a second copy for browsers without H.264. A build of
  // ffmpeg without the Opus encoder must not cost the person the recording they already have,
  // so this step fails alone: the MP4 above stands.
  let webmOk = false;
  try {
    await run(["-i", join(dir, video), "-i", audio, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "libopus", "-b:a", "64k", webm]);
    webmOk = true;
  } catch {
    webmOk = false;
  }
  return {
    webm: webmOk && existsSync(webm) && statSync(webm).size > 0 ? "narrated.webm" : null,
    audio: "narration.wav",
    mp4: existsSync(mp4) && statSync(mp4).size > 0 ? "recording.mp4" : null,
  };
}

/** The visit with no narration: H.264 video plus the caption track, for when nothing speaks. */
async function muxSilent(dir: string, video: string, onProgress?: (p: string) => void, outName = "recording.mp4", finish: Pick<FinishFile, "look" | "frame"> = readFinish(dir)): Promise<Pick<MediaResult, "mp4">> {
  const mp4 = join(dir, outName);
  onProgress?.("Encoding the MP4");
  const encode = (zoom: string | null, look: Look, frame: Frame) => {
    const before = [zoom, lookFilter(look)].filter(Boolean).join(",");
    const framed = frameFilter(frame);
    const graph = framed
      ? `[0:v]${before ? `${before},` : ""}${framed};[out]format=yuv420p[v]`
      : `[0:v]${before ? `${before},` : ""}format=yuv420p[v]`;
    return run([
      "-i", join(dir, video),
      "-i", join(dir, "captions.vtt"),
      "-filter_complex", graph,
      "-map", "[v]", "-map", "1:s",
      "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-profile:v", "high", "-level", "4.2",
      "-c:s", "mov_text", "-metadata:s:s:0", "language=eng",
      "-movflags", "+faststart",
      mp4,
    ]);
  };
  const zoom = zoomFilterFor(dir, await probeSeconds(join(dir, video)));
  const attempts: [string | null, Look, Frame][] = [[zoom, finish.look, finish.frame], [zoom, "none", "wide"], [null, "none", "wide"]];
  const seen = new Set<string>();
  let failure: unknown;
  for (const a of attempts) {
    const key = JSON.stringify(a);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await encode(...a);
      failure = undefined;
      break;
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure) throw failure;
  return { mp4: existsSync(mp4) && statSync(mp4).size > 0 ? outName : null };
}

/**
 * Rebuild a recording's MP4 with a new look (colour grade), frame (reel shape) or music track.
 * The raw browser video and the narration are kept beside it, so this is a re-encode, not a
 * re-record; a recording whose raw video was cleaned away refuses with a clear message.
 */
export async function applyFinish(dir: string, changes: { look?: Look; frame?: Frame; music?: MusicSettings | null }, onProgress?: (p: string) => void): Promise<{ finish: FinishFile; media: Pick<MediaResult, "mp4" | "webm" | "audio"> }> {
  const before = readFinish(dir);
  const hasMusic = musicFile(dir) !== null;
  const next: FinishFile = {
    look: changes.look ?? before.look,
    frame: changes.frame ?? before.frame,
    music: changes.music === undefined ? (hasMusic ? (before.music ?? MUSIC_DEFAULT) : null) : changes.music && hasMusic ? changes.music : null,
  };
  writeFinish(dir, next);
  const video = existsSync(join(dir, "video.webm")) ? "video.webm" : null;
  if (!video) throw new Error("The original browser video isn't kept for this recording, so its look can't be changed.");
  if (!canEncode()) throw new Error("ffmpeg (with libx264) is not installed.");
  const audio = existsSync(join(dir, "narration.wav")) ? "narration.wav" : null;
  if (!audio) {
    const { mp4 } = await muxSilent(dir, video, onProgress, "recording.mp4", next);
    return { finish: next, media: { mp4, webm: null, audio: null } };
  }
  return { finish: next, media: await mux(dir, video, join(dir, "narration.wav"), wavSeconds(join(dir, "narration.wav")), onProgress, next) };
}

/**
 * Build (or reuse) a no-narration copy of an already-narrated recording, for "Download (no
 * voice)" in the Library. Reuses the raw browser capture and caption track `muxSilent` already
 * builds for the voice-less fallback path, just under a filename that won't collide with the
 * narrated `recording.mp4` sitting next to it.
 */
export async function buildSilentCopy(dir: string, onProgress?: (p: string) => void): Promise<string> {
  const outName = "no-voice.mp4";
  const existing = join(dir, outName);
  if (existsSync(existing) && statSync(existing).size > 0) return outName;
  const video = existsSync(join(dir, "video.webm")) ? "video.webm" : null;
  if (!video) throw new Error("The original browser video isn't kept for this recording, so a no-voice copy can't be made.");
  if (!canEncode()) throw new Error("ffmpeg (with libx264) is not installed.");
  const { mp4 } = await muxSilent(dir, video, onProgress, outName);
  if (!mp4) throw new Error("Encoding the no-voice copy failed.");
  return mp4;
}

/**
 * Re-speak an edited script over an existing recording. Needs the raw browser video, which only
 * a recording kept on local disk still has.
 */
export async function renarrate(dir: string, captions: Caption[], voice: Voice, cloud: VoiceEngine | null = null): Promise<MediaResult> {
  if (!existsSync(join(dir, "video.webm"))) throw new Error("The original browser video isn't kept for this recording, so it can't be re-narrated.");
  // The voice the recording was made with (an ElevenLabs voice stays ElevenLabs after an edit);
  // the offline voice when it was offline, or when that cloud voice can't speak any more.
  const local = localVoice(voice);
  if (!canEncode() || (!cloud && !local)) throw new Error("This machine has no narration voice (ffmpeg with flite, or Windows speech).");
  const fresh = (): MediaResult => ({ video: "video.webm", mp4: null, webm: null, audio: null, captions: "captions.vtt", voice: "none", note: "" });
  try {
    if (cloud) {
      try {
        // narrate() retimes the captions it speaks; work on a copy so a failed attempt leaves
        // the caller's untouched for the offline retry.
        const attempt = captions.map((c) => ({ ...c }));
        const r = await narrate(dir, "video.webm", attempt, fresh(), cloud);
        captions.splice(0, captions.length, ...attempt);
        return r;
      } catch (e) {
        if (!local) throw e;
        const r = await narrate(dir, "video.webm", captions, fresh(), local);
        r.note = `${r.note} The recording's own voice failed (${failureReason(e)}), so the offline voice spoke.`;
        return r;
      }
    }
    return await narrate(dir, "video.webm", captions, fresh(), local!);
  } finally {
    for (const [i] of captions.entries()) {
      // maxRetries: on Windows an ffmpeg or voice process that just exited can still hold the
      // file for a moment (EBUSY), and a cleanup failure must not fail a finished recording.
      rmSync(join(dir, `.tts-${i}.wav`), { force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(join(dir, `.tts-${i}.txt`), { force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

/** Replace the narration with the user's own recorded voice (any audio ffmpeg reads). */
export async function voiceover(dir: string, audioPath: string, captions: Caption[]): Promise<MediaResult> {
  if (!existsSync(join(dir, "video.webm"))) throw new Error("The original browser video isn't kept for this recording, so the voice can't be replaced.");
  const audio = join(dir, "narration.wav");
  // The upload arrived as a temp file on disk so a 40MB voice doesn't take per-instance RAM
  // before ffmpeg even sees it. `audioPath` is owned by the caller (it provides cleanup).
  await run(["-i", audioPath, "-ar", "22050", "-ac", "1", audio]);
  writeFileSync(join(dir, "captions.vtt"), toWebVtt(captions));
  const media = await mux(dir, "video.webm", audio, wavSeconds(audio));
  return { video: "video.webm", ...media, captions: "captions.vtt", voice: "own", note: "Narrated in your own voice." };
}

const previews = new Map<Voice, Buffer>();
/** A short sample of a voice, for choosing one before recording. */
export async function voicePreview(voice: Voice): Promise<Buffer> {
  const hit = previews.get(voice);
  if (hit) return hit;
  const engine = localVoice(voice);
  if (!engine) throw new Error("This machine has no narration voice (ffmpeg with flite, or Windows speech).");
  const dir = mkdtempSync(join(tmpdir(), "lab-voice-"));
  try {
    await engine.speak("Opening the dashboard. Scrolling through the pricing page, then signing in.", join(dir, "p.wav"), dir);
    const buf = readFileSync(join(dir, "p.wav"));
    previews.set(voice, buf);
    return buf;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const cloudPreviews = new Map<string, Buffer>();
/** Forget cached samples: after a key changes, a sample must come from the new key, not the old one. */
export function clearVoicePreviews(): void {
  cloudPreviews.clear();
}
/**
 * A short sample synthesized through a cloud TTS provider, for choosing one before recording.
 * `voice` is that provider's own voice id (see `voices.ts`); for the local provider it is a flite
 * name. `language` is that provider's language tag, needed only where its voices are free-text ids.
 */
export async function cloudVoicePreview(provider: string, voice: string = "", language?: string): Promise<Buffer> {
  const cacheKey = `${provider}:${voice}:${language ?? ""}`;
  const hit = cloudPreviews.get(cacheKey);
  if (hit) return hit;
  const p = provider.trim().toLowerCase();
  const engine: VoiceEngine | null =
    p === "flite" || p === "local" || p === ""
      ? localVoice(isVoice(voice) ? voice : "slt")
      : engineFor(p, "slt", voice.trim() || undefined, language?.trim() || undefined);
  if (!engine) throw new Error(`No TTS engine available for provider "${provider}".`);
  const dir = mkdtempSync(join(tmpdir(), "lab-voice-"));
  try {
    const file = join(dir, "preview.wav");
    await engine.speak("Opening the dashboard. Scrolling through the pricing page, then signing in.", file, dir);
    const buf = readFileSync(file);
    // A handful of recent samples, not one per voice ever asked for: the oldest goes first.
    cloudPreviews.set(cacheKey, buf);
    if (cloudPreviews.size > 32) cloudPreviews.delete(cloudPreviews.keys().next().value!);
    return buf;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const spoken = new Map<string, number>();

/** Words in a line, the way the pacing estimate counts them. */
function words(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/**
 * How long the narration voice takes to say `texts`, in ms, in total.
 *
 * The recording holds each action on screen for as long as its lines take, so the answer has to
 * come from the voice that will actually speak them. With a local voice the lines are synthesized
 * once — in one process, all together, because they are all known before the first one is needed
 * — so the measurement is exact. A cloud voice is measured by its own pace, because a line timed
 * by the offline voice's speed arrives after the action it describes has already moved on.
 *
 * The clips measured here are kept in the narration cache, so the same lines are not spoken twice
 * in one recording: the walk measures them to pace the screen, and the mux then finds them ready.
 */
export async function speechMsMany(texts: string[], engine?: VoiceEngine | null): Promise<number> {
  if (texts.length === 0) return 0;
  if (engine && engine.kind !== "local") {
    const rate = engine.wordsPerSecond ?? 2.8;
    return texts.reduce((sum, t) => sum + Math.round((words(t) / rate) * 1000) + 250, 0);
  }
  const local = engine ?? localVoice(VOICE);
  if (!local) return texts.reduce((sum, t) => sum + words(t) * 380 + 400, 0);
  // The in-process memo is per voice: the same line measured by flite and by Windows speech is two
  // different lengths, and a recording paced by the wrong one drifts.
  const cold: string[] = [];
  let total = 0;
  for (const text of texts) {
    const cached = spoken.get(`${local.id}|${text}`);
    if (cached === undefined) cold.push(text);
    else total += cached;
  }
  if (cold.length === 0) return total;
  // A folder of this call's own, removed below: a shared one let two recordings measuring at once
  // overwrite each other's `.tts-<i>.wav`, and was never cleaned up.
  const scratch = mkdtempSync(join(tmpdir(), "lab-tts-"));
  // The clips `speakLines` writes are the ones to measure: it names them itself, and it has
  // already put them in the narration cache, so the mux will copy rather than speak them again.
  try {
    const clips = await speakLines(scratch, cold, local);
    for (const [i, text] of cold.entries()) {
      const ms = Math.round((clips[i]?.seconds ?? 0) * 1000);
      spoken.set(`${local.id}|${text}`, ms);
      total += ms;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return total;
}

/** How long the narration voice takes to say `text`, in ms. */
export async function speechMs(text: string, engine?: VoiceEngine | null): Promise<number> {
  return speechMsMany([text], engine);
}

const execFileAsync = promisify(execFile);

/** ffmpeg runs asynchronously so a server stays responsive while a recording is encoded. */
async function run(args: string[], opts: { cwd?: string } = {}): Promise<void> {
  await execFileAsync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...args], { cwd: opts.cwd, maxBuffer: 4 * 1024 * 1024, timeout: FFMPEG_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true, ...abortOption() });
}

function abortOption(): { signal?: AbortSignal } {
  const signal = mediaSignal.getStore();
  return signal ? { signal } : {};
}

let encoder: boolean | undefined;
/** ffmpeg runs and can write H.264: enough to build the MP4 whoever speaks. */
export function canEncode(): boolean {
  if (encoder === undefined) {
    const out = spawnSync(FFMPEG, ["-hide_banner", "-encoders"], { encoding: "utf8", windowsHide: true });
    encoder = out.status === 0 && /libx264/.test(out.stdout ?? "");
  }
  return encoder;
}

let fliteAvailable: boolean | undefined;
/** ffmpeg has its built-in flite voice (and H.264). Most Linux and Homebrew builds; not Windows ones. */
export function hasFlite(): boolean {
  if (fliteAvailable === undefined) {
    const out = spawnSync(FFMPEG, ["-hide_banner", "-filters"], { encoding: "utf8", windowsHide: true });
    fliteAvailable = out.status === 0 && /\bflite\b/.test(out.stdout) && canEncode();
  }
  return fliteAvailable;
}

/** The voice that speaks locally for `voice`: flite where ffmpeg has it, else Windows speech. */
export function localVoice(voice: Voice): VoiceEngine | null {
  if (hasFlite()) return fliteEngine(voice);
  if (canEncode() && sapiAvailable()) return sapiEngine(voice);
  return null;
}

/** Whether recordings here get a spoken narration track. */
export function canNarrate(): boolean {
  return canEncode() && localVoice(VOICE) !== null;
}

/**
 * The offline voice (flite / Windows speech) sounds robotic enough to hurt every recording it
 * speaks on, so a recording only uses it when LAB_ROBOT_VOICE=1 asks for it. Studio's re-narrate
 * and the voice previews, where someone picks it on purpose, still can.
 */
export function robotVoiceAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.LAB_ROBOT_VOICE === "1";
}

/**
 * A configured cloud voice (LAB_TTS_PROVIDER) wins; then Kokoro's natural offline voice when
 * nothing was asked for and it's installed; then the robotic offline one if asked for; else
 * silent. Explicit LAB_TTS_PROVIDER=flite skips Kokoro and keeps the old behaviour on purpose.
 */
export function pickEngine(voice: Voice = VOICE, style?: string): VoiceEngine | null {
  const provider = process.env.LAB_TTS_PROVIDER?.trim().toLowerCase();
  if (provider && provider !== "flite") {
    const engine = chooseVoiceEngine(style);
    // Kokoro is a local engine, not the robotic fallback this cloud-only gate exists to keep
    // opt-in, so an explicit choice of it must not be rejected here.
    if (engine.kind === "cloud" || provider === "kokoro") return engine;
  }
  if (!provider) {
    const kokoro = kokoroEngine(undefined, style);
    if (kokoro) return kokoro;
  }
  return robotVoiceAllowed() ? localVoice(voice) : null;
}

/**
 * Duration of a PCM WAV from its header (avoids a probe per clip).
 *
 * A clip that is not a WAV, or is a truncated one, has no duration to read: it returns 0 rather
 * than throwing. Throwing here used to take the whole narration down with it — one provider
 * answering in its own format, and the recording shipped with no voice at all.
 */
export function wavSeconds(file: string): number {
  let buf: Buffer;
  try {
    buf = readFileSync(file);
  } catch {
    return 0;
  }
  if (buf.length < 44) return 0;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return 0;
  const byteRate = buf.readUInt32LE(28);
  if (!byteRate) return 0;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === "data") return Math.min(size, buf.length - offset - 8) / byteRate;
    offset += 8 + size + (size % 2);
  }
  return 0;
}

/**
 * The useful part of a failure, for the note the recording carries.
 *
 * An ffmpeg failure arrives as "Command failed: <the whole command line>\n<what ffmpeg said>".
 * The first line is the command nobody needs to read; the last line is the reason. Showing the
 * first one hid every real cause behind a wall of flags.
 */
export function failureReason(error: unknown): string {
  // A full disk reads as "Conversion failed!" or a raw ENOSPC from ffmpeg: say what it is.
  if (isDiskFull(error)) return DISK_FULL_MESSAGE;
  const message = error instanceof Error ? error.message : String(error);
  const lines = message
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines.at(-1) ?? message;
  // A message that is only the command line has nothing better to offer.
  if (/^Command failed:/i.test(last)) return lines.at(-2) ?? last;
  return last.slice(0, 300);
}

export async function probeSeconds(file: string): Promise<number> {
  const probe = (args: string[]) => execFileAsync(FFPROBE, ["-v", "error", ...args, file], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }).then((r) => r.stdout, () => "");
  const n = Number.parseFloat(await probe(["-show_entries", "format=duration", "-of", "csv=p=0"]));
  if (Number.isFinite(n)) return n;
  // Playwright WebM files sometimes lack a duration header; use the last frame's timestamp instead.
  const times = (await probe(["-select_streams", "v", "-show_entries", "packet=pts_time", "-of", "csv=p=0"])).split("\n").map(Number.parseFloat).filter(Number.isFinite);
  if (times.length) return Math.max(...times);
  // No ffprobe (the desktop installer ships ffmpeg alone): stream-copy to nowhere and read the
  // last progress time ffmpeg prints.
  const err = await execFileAsync(FFMPEG, ["-hide_banner", "-i", file, "-map", "0:v:0", "-c", "copy", "-f", "null", "-"], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }).then(
    (r) => r.stderr,
    (e: { stderr?: string }) => e.stderr ?? "",
  );
  const stamps = [...err.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].map(([, h, m, sec]) => Number(h) * 3600 + Number(m) * 60 + Number(sec));
  return stamps.length ? Math.max(...stamps) : 0;
}


function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Cut long static stretches (a loading spinner, a page sitting still while the recorder waited
 * for it to settle) down to a short hold, so a walkthrough doesn't carry real idle seconds into
 * the finished video. The wait that produces the dead air stays untouched in `site.ts` — it
 * exists for capture reliability — this only shortens what shipped once the wait was over, and
 * shifts `captions` (mutated in place) to match the shortened timeline. Run before anything else
 * reads the video, so narration, the mux and a future "no voice" download all see the trimmed cut.
 */
async function trimDeadAir(dir: string, video: string, captions: Caption[], onProgress?: (p: string) => void): Promise<void> {
  // buildMedia() can run twice for the same recording (site.ts retries with the offline voice
  // when a cloud one fails), and the second call's video is already trimmed. A marker, not a
  // "did it change" check, skips the decode-only freezedetect pass on that retry too.
  const marker = join(dir, ".dead-air-checked");
  if (existsSync(marker)) return;
  writeFileSync(marker, "");
  const freezeSeconds = 1.5;
  const holdSeconds = 0.6;
  const input = join(dir, video);
  let log = "";
  try {
    log = await execFileAsync(FFMPEG, ["-hide_banner", "-i", input, "-vf", `freezedetect=n=-60dB:d=${freezeSeconds}`, "-map", "0:v", "-f", "null", "-"], {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    }).then((r) => r.stderr, (e: { stderr?: string }) => e.stderr ?? "");
  } catch {
    return;
  }
  const starts = [...log.matchAll(/freeze_start:\s*([\d.]+)/g)].map((m) => Number.parseFloat(m[1]!));
  const ends = [...log.matchAll(/freeze_end:\s*([\d.]+)/g)].map((m) => Number.parseFloat(m[1]!));
  const pairs = Math.min(starts.length, ends.length);
  if (pairs === 0) return;
  // Each freeze keeps its first `holdSeconds` and loses the rest: a static screen still reads as
  // "arrived and settled", it just doesn't sit there in real time.
  const cuts = Array.from({ length: pairs }, (_, i) => ({ from: starts[i]! + holdSeconds, to: ends[i]! })).filter((c) => c.to > c.from);
  // Too fragmented to be worth a re-encode (an unusually twitchy page, or a false-positive run):
  // ship the untouched video rather than build a filter graph with dozens of segments.
  if (cuts.length === 0 || cuts.length > 40) return;
  const duration = await probeSeconds(input);
  if (!duration) return;
  const keep: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const c of cuts) {
    if (c.from > cursor) keep.push({ start: cursor, end: c.from });
    cursor = c.to;
  }
  if (cursor < duration) keep.push({ start: cursor, end: duration });
  if (keep.length === 0) return;

  onProgress?.("Trimming dead air between screens");
  const out = join(dir, ".video-trimmed.webm");
  rmSync(out, { force: true });
  try {
    const parts = keep.map((k, i) => `[0:v]trim=start=${k.start}:end=${k.end},setpts=PTS-STARTPTS[v${i}]`);
    const concat = `${keep.map((_, i) => `[v${i}]`).join("")}concat=n=${keep.length}:v=1:a=0[outv]`;
    await run(["-i", input, "-filter_complex", [...parts, concat].join(";"), "-map", "[outv]", "-c:v", "libvpx", "-crf", "24", "-b:v", "0", out]);
    if (!existsSync(out) || statSync(out).size === 0) {
      rmSync(out, { force: true });
      return;
    }
  } catch {
    rmSync(out, { force: true });
    return;
  }
  renameSync(out, input);

  // Shift every timestamp onto the shortened timeline: unaffected before a cut, collapsed to the
  // cut point if it fell inside one, shifted back by everything already removed after it.
  const remap = (t: number): number => {
    let removed = 0;
    for (const c of cuts) {
      if (t <= c.from) break;
      if (t >= c.to) removed += c.to - c.from;
      else {
        removed += t - c.from;
        break;
      }
    }
    return round(t - removed);
  };
  for (const c of captions) {
    c.start = remap(c.start);
    c.end = remap(c.end);
  }
  // The zoom plan is seconds against this same video, written before the trim ran: left alone,
  // every moment after a cut would zoom on whatever is on screen at its old (now too-late) time.
  const focus = readFocus(dir);
  if (focus) {
    writeFocus(dir, { ...focus, moments: focus.moments.map((m) => ({ ...m, start: remap(m.start), end: remap(m.end) })) });
  }
}

/**
 * Auto-captions from recorded audio (record/stt.ts picks the provider). Providers with timestamps
 * give timed cues directly; text-only transcripts are spread over the audio's duration.
 */
export async function generateCaptionsFromAudio(audioPath: string, language = "unknown", provider?: string | null): Promise<{ start: number; end: number; text: string }[]> {
  const result = await transcribe(audioPath, { language, provider: provider ?? null });
  if (result.segments?.length) return result.segments.map((s) => ({ start: round(s.start), end: round(Math.max(s.end, s.start + 0.3)), text: s.text }));
  const transcript = result.text.trim();
  if (!transcript) return [];
  let duration = 0;
  try { duration = await probeSeconds(audioPath); } catch { duration = 0; }
  if (!Number.isFinite(duration) || duration <= 0) {
    const words = transcript.split(/\s+/).filter(Boolean).length;
    duration = Math.max(2, words * 0.35);
  }
  const sentences = transcript.match(/[^.!?]+[.!?]*/g)?.map((s) => s.trim()).filter(Boolean) ?? [transcript];
  const chunks: string[] = [];
  for (const s of sentences) {
    const words = s.split(/\s+/).filter(Boolean);
    if (words.length <= 16) { chunks.push(s); continue; }
    for (let i = 0; i < words.length; i += 16) chunks.push(words.slice(i, i + 16).join(" "));
  }
  const counts = chunks.map((c) => Math.max(1, c.split(/\s+/).filter(Boolean).length));
  const total = counts.reduce((a, b) => a + b, 0) || 1;
  let cursor = 0;
  return chunks.map((c, i) => {
    const frac = counts[i]! / total;
    const dur = Math.max(0.8, duration * frac);
    const start = round(cursor);
    const end = round(Math.min(duration, cursor + dur));
    cursor = end > start ? end : start + 0.8;
    if (cursor > duration) cursor = duration;
    return { start, end: end > start ? end : round(start + 0.8), text: c };
  });
}
