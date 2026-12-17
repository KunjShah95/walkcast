import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FINISH_DEFAULT, LOOKS, LOOK_LABEL, MUSIC_DEFAULT, clampMusicVolume, frameFilter, frameSize, isFrame, isLook, lookFilter, musicExtension, musicFile, musicMixFilter, readFinish, removeMusic, storeMusic, writeFinish } from "../packages/core/src/record/finish.ts";

test("filters: every named look is a real ffmpeg chain, and 'none' is no filter", () => {
  assert.equal(lookFilter("none"), null);
  for (const look of LOOKS) {
    const filter = lookFilter(look);
    if (look === "none") continue;
    assert.ok(filter, `${look} has a filter`);
    // No filter label may contain a comma-less empty option or a stray comma at either end.
    assert.ok(!filter.startsWith(",") && !filter.endsWith(","), `${look} has no dangling comma`);
    assert.ok(!/,\s*,/.test(filter), `${look} has no empty filter between commas`);
  }
  for (const look of LOOKS) assert.ok(LOOK_LABEL[look], `${look} has a label`);
});

test("frames: wide is the page itself; a reel frame pads it over a blurred copy", () => {
  assert.equal(frameSize("wide"), null);
  assert.equal(frameFilter("wide"), null);
  assert.deepEqual(frameSize("vertical"), { width: 1080, height: 1920 });
  assert.deepEqual(frameSize("square"), { width: 1080, height: 1080 });
  const reel = frameFilter("vertical")!;
  // Nothing is cropped away: the page is fit inside (decrease), the background is cropped.
  assert.match(reel, /scale=1080:1920:force_original_aspect_ratio=decrease/);
  assert.match(reel, /force_original_aspect_ratio=increase,crop=1080:1920/);
  assert.match(reel, /boxblur=24:2/);
  assert.match(reel, /overlay=\(W-w\)\/2:\(H-h\)\/2\[out\]$/);
  assert.equal(isFrame("vertical"), true);
  assert.equal(isFrame("portrait"), false);
  assert.equal(isLook("cinematic"), true);
  assert.equal(isLook("sepia"), false);
});

test("music mix: level, fades and ducking are all in the graph", () => {
  const plain = musicMixFilter({ volume: 50, fade: 2, duck: false }, 60);
  assert.match(plain, /volume=0\.250/); // 50% of the 0.5 headroom
  assert.match(plain, /afade=t=in:st=0:d=2\.00/);
  assert.match(plain, /afade=t=out:st=58\.00:d=2\.00/);
  assert.match(plain, /amix=inputs=2:duration=first:normalize=0/);
  assert.doesNotMatch(plain, /sidechaincompress/);

  const ducked = musicMixFilter(MUSIC_DEFAULT, 60);
  // The voice feeds both the sidechain and the mix, so it must be split, not used twice.
  assert.match(ducked, /\[0:a\]asplit=2\[voice\]\[sc\]/);
  assert.match(ducked, /\[mune\]\[sc\]sidechaincompress/);
  assert.match(ducked, /\[voice\]\[mduck\]amix/);
  // Its labels must not collide with the video graph's, which shares the filter_complex.
  assert.doesNotMatch(ducked, /\[bg\]|\[out\]|\[duck\]/);
  // In a real encode the voice is input 1 and the music 2 (input 0 is the silent browser video).
  const shifted = musicMixFilter(MUSIC_DEFAULT, 60, 1, 2);
  assert.match(shifted, /\[1:a\]asplit=2\[voice\]\[sc\]/);
  assert.match(shifted, /^\[2:a\]volume=/);

  // A short clip must not fade in and out past each other.
  const short = musicMixFilter({ volume: 30, fade: 5, duck: false }, 2);
  assert.match(short, /afade=t=in:st=0:d=0\.50/);
  assert.match(short, /afade=t=out:st=1\.50:d=0\.50/);
});

test("music files: stored beside the recording, one at a time, and removed cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "lab-finish-"));
  try {
    assert.equal(musicFile(dir), null);
    assert.equal(removeMusic(dir), false);
    storeMusic(dir, Buffer.from("first"), ".mp3");
    assert.match(musicFile(dir)!, /music\.mp3$/);
    // A second track replaces the first: only one music file is ever kept.
    storeMusic(dir, Buffer.from("second"), ".wav");
    assert.match(musicFile(dir)!, /music\.wav$/);
    assert.equal(removeMusic(dir), true);
    assert.equal(musicFile(dir), null);
    // A name with no usable extension falls back to mp3 rather than writing a bare "music.".
    assert.match(storeMusic(dir, Buffer.from("x"), ""), /music\.mp3$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("finish.json: round-trips, clamps a bad volume, and ignores a bad look", () => {
  const dir = mkdtempSync(join(tmpdir(), "lab-finish-"));
  try {
    assert.deepEqual(readFinish(dir), FINISH_DEFAULT);
    writeFinish(dir, { look: "noir", frame: "square", music: { volume: 400, fade: 99, duck: false } });
    const read = readFinish(dir);
    assert.equal(read.look, "noir");
    assert.equal(read.frame, "square");
    assert.deepEqual(read.music, { volume: 100, fade: 10, duck: false });
    writeFileSync(join(dir, "finish.json"), JSON.stringify({ look: "nope", frame: "wide", music: { volume: "loud" } }));
    const bad = readFinish(dir);
    assert.equal(bad.look, "none");
    assert.equal(bad.music?.volume, MUSIC_DEFAULT.volume);
    assert.equal(clampMusicVolume(-3), 0);
    assert.equal(clampMusicVolume("x"), MUSIC_DEFAULT.volume);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("music extension: from the file name or the content type, always something ffmpeg reads", () => {
  assert.equal(musicExtension("song.MP3", undefined), ".mp3");
  assert.equal(musicExtension("track.wav", "audio/wav"), ".wav");
  assert.equal(musicExtension(undefined, "audio/mpeg"), ".mp3");
  assert.equal(musicExtension(undefined, "audio/ogg"), ".ogg");
  assert.equal(musicExtension(undefined, undefined), ".mp3");
});
