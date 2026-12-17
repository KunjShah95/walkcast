import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";

/**
 * The finishing look of a recording: the colour grade applied while the MP4 is encoded, the frame
 * it is composed into (a reel-shaped one pads a wide page instead of cropping it), and the music
 * under the narration.
 *
 * Everything here is plain data plus pure string builders, the way zoom.ts is: the choice is
 * stored beside the recording (`finish.json`, and the music file itself), so re-narrating or
 * re-finishing rebuilds the MP4 with the same look without asking again. A filter this ffmpeg
 * rejects must cost the look, never the MP4: the caller encodes without it.
 */

/** Named colour grades. "none" is no filter at all. */
export const LOOKS = ["none", "cinematic", "vivid", "warm", "cool", "vintage", "noir", "film"] as const;
export type Look = (typeof LOOKS)[number];

export function isLook(v: unknown): v is Look {
  return typeof v === "string" && (LOOKS as readonly string[]).includes(v);
}

/** Where the recording is composed. "wide" is the page as recorded; the others are reel-shaped. */
export const FRAMES = ["wide", "vertical", "square"] as const;
export type Frame = (typeof FRAMES)[number];

export function isFrame(v: unknown): v is Frame {
  return typeof v === "string" && (FRAMES as readonly string[]).includes(v);
}

/** A short label for each look, for the dashboard's picker. */
export const LOOK_LABEL: Record<Look, string> = {
  none: "Original",
  cinematic: "Cinematic",
  vivid: "Vivid",
  warm: "Warm",
  cool: "Cool",
  vintage: "Vintage",
  noir: "Noir",
  film: "Film grain",
};

/**
 * The video filter for a look, or null for none. Only filters ffmpeg ships in a stock build:
 * eq, curves, colorbalance, hue, unsharp, noise and vignette.
 */
export function lookFilter(look: Look): string | null {
  switch (look) {
    case "none":
      return null;
    case "cinematic":
      return "eq=contrast=1.08:saturation=1.06,unsharp=5:5:0.5,curves=preset=medium_contrast,vignette=PI/5";
    case "vivid":
      return "eq=contrast=1.06:saturation=1.35,unsharp=5:5:0.7";
    case "warm":
      return "colorbalance=rm=0.08:gm=0.02:bm=-0.07,eq=saturation=1.08";
    case "cool":
      return "colorbalance=rm=-0.05:bm=0.08:gm=0.01,eq=saturation=1.04:contrast=1.03";
    case "vintage":
      return "curves=preset=vintage,eq=saturation=0.85:contrast=0.95,noise=alls=6:allf=t+u";
    case "noir":
      return "hue=s=0,eq=contrast=1.18:brightness=-0.02,vignette=PI/4";
    case "film":
      return "eq=contrast=1.04:saturation=0.92,noise=alls=8:allf=t+u,vignette=PI/6";
  }
}

/** Output size of a frame, or null for "wide" (the page's own size). */
export function frameSize(frame: Frame): { width: number; height: number } | null {
  if (frame === "vertical") return { width: 1080, height: 1920 };
  if (frame === "square") return { width: 1080, height: 1080 };
  return null;
}

/**
 * The filter that composes the page into a reel frame: the page fit inside, over a blurred,
 * cropped copy of itself filling the rest, so nothing is cut off. Returns a filter_complex
 * fragment that starts from the stream and ends in `[out]`, or null for "wide".
 */
export function frameFilter(frame: Frame): string | null {
  const size = frameSize(frame);
  if (!size) return null;
  const { width: w, height: h } = size;
  return (
    `split=2[bg][fg];` +
    `[bg]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=24:2[bgb];` +
    `[fg]scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2[fgs];` +
    `[bgb][fgs]overlay=(W-w)/2:(H-h)/2[out]`
  );
}

/** Music options kept beside the recording. */
export interface MusicSettings {
  /** 0-100, how loud the music sits under the voice. */
  volume: number;
  /** Fade the music in at the start and out at the end, in seconds. */
  fade: number;
  /** Lower the music further while the narration speaks. */
  duck: boolean;
}

export const MUSIC_DEFAULT: MusicSettings = { volume: 22, fade: 1.5, duck: true };

/** What `finish.json` holds. */
export interface FinishFile {
  look: Look;
  frame: Frame;
  music: MusicSettings | null;
}

export const FINISH_DEFAULT: FinishFile = { look: "none", frame: "wide", music: null };

/** The music file in `dir`, if one was added. */
export function musicFile(dir: string): string | null {
  try {
    const name = readdirSync(dir).find((f) => /^music\.(mp3|wav|m4a|aac|ogg|opus|flac|webm)$/i.test(f));
    return name ? join(dir, name) : null;
  } catch {
    return null;
  }
}

/** Save music bytes beside the recording, replacing any earlier track. */
export function storeMusic(dir: string, bytes: Buffer, ext: string): string {
  removeMusic(dir);
  const clean = /^\.?(mp3|wav|m4a|aac|ogg|opus|flac|webm)$/i.exec(ext)?.[1]?.toLowerCase() ?? "mp3";
  const path = join(dir, `music.${clean}`);
  writeFileSync(path, bytes);
  return path;
}

export function removeMusic(dir: string): boolean {
  const file = musicFile(dir);
  if (!file) return false;
  rmSync(file, { force: true });
  return true;
}

/** Read `finish.json`, falling back to the defaults for anything missing or invalid. */
export function readFinish(dir: string): FinishFile {
  const path = join(dir, "finish.json");
  if (!existsSync(path)) return { ...FINISH_DEFAULT };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<FinishFile>;
    const music = parsed.music && typeof parsed.music === "object" ? parsed.music : null;
    return {
      look: isLook(parsed.look) ? parsed.look : "none",
      frame: isFrame(parsed.frame) ? parsed.frame : "wide",
      music: music
        ? {
            volume: clampMusicVolume(music.volume),
            fade: Number.isFinite(music.fade) ? Math.max(0, Math.min(10, Number(music.fade))) : MUSIC_DEFAULT.fade,
            duck: music.duck !== false,
          }
        : null,
    };
  } catch {
    return { ...FINISH_DEFAULT };
  }
}

export function writeFinish(dir: string, file: FinishFile): void {
  writeFileSync(join(dir, "finish.json"), JSON.stringify(file, null, 2));
}

export function clampMusicVolume(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : MUSIC_DEFAULT.volume;
}

/**
 * The audio filter that lays music under the narration: input `voiceInput` is the narration,
 * input `musicInput` the (looped) music. The music is faded in and out over `seconds`, optionally
 * ducked under the voice with a sidechain compressor, then mixed without normalisation so the
 * voice keeps its level.
 */
export function musicMixFilter(music: MusicSettings, seconds: number, voiceInput = 0, musicInput = 1): string {
  const volume = Math.max(0, Math.min(1, music.volume / 100)) * 0.5;
  const fadeIn = Math.min(music.fade, Math.max(0, seconds / 4));
  const fadeOut = Math.min(music.fade, Math.max(0, seconds / 4));
  const outStart = Math.max(0, seconds - fadeOut);
  const fades = `volume=${volume.toFixed(3)}${fadeIn > 0 ? `,afade=t=in:st=0:d=${fadeIn.toFixed(2)}` : ""}${fadeOut > 0 ? `,afade=t=out:st=${outStart.toFixed(2)}:d=${fadeOut.toFixed(2)}` : ""}`;
  const voice = `[${voiceInput}:a]`;
  const musicIn = `[${musicInput}:a]`;
  if (!music.duck) {
    return `${musicIn}${fades}[mune];${voice}[mune]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.97[aout]`;
  }
  // The voice feeds two places (the compressor's sidechain and the mix), so it is split first.
  // Labels are namespaced (mune/mduck/aout): this graph shares a filter_complex with the video one.
  return `${musicIn}${fades}[mune];${voice}asplit=2[voice][sc];[mune][sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=350[mduck];[voice][mduck]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.97[aout]`;
}

/** The file extension of an uploaded track, from its name or content type. */
export function musicExtension(name: string | undefined, type: string | undefined): string {
  const fromName = name ? extname(name) : "";
  if (/^\.(mp3|wav|m4a|aac|ogg|opus|flac|webm)$/i.test(fromName)) return fromName.toLowerCase();
  const fromType = /audio\/(mpeg|mp3|wav|x-wav|mp4|aac|ogg|opus|flac|webm)/i.exec(type ?? "")?.[1]?.toLowerCase();
  return fromType ? `.${fromType === "mpeg" || fromType === "mp3" ? "mp3" : fromType}` : ".mp3";
}
