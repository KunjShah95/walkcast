# Changelog

All notable changes to Walkcast are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/). The GitHub release body for each version lives in
`.github/release-notes/v<version>.md`.

## [0.12.0] - 2026-12-17

### Added

- Finishing looks for a recording, in the Studio's new **Look** tab: eight colour grades (Cinematic, Vivid, Warm, Cool, Vintage, Noir, Film grain, or the original), applied while the MP4 is encoded.
- Reel framing: 16:9 as recorded, 9:16 for a reel or short, or 1:1 for a square post. The page is padded over a blurred copy of itself instead of being cropped, so nothing is cut off.
- Music under the narration: upload a track, set its level, fade it in and out, and optionally duck it under the voice. The choice is kept beside the recording and survives re-narration.
- Every look and music step is best-effort: a filter or track this ffmpeg rejects costs that extra, never the MP4.

### Fixed

- The browser-setup card no longer tells people to "check the connection" when the real problem was a missing browser file; it now points at the antivirus and the retry.
- Sign-in failures say what really happened: an unreachable sign-in service or a misconfigured shipped Supabase key is reported as such instead of "Email or password is incorrect", and the real Supabase status, code and message are written to the log.
- A temp-file cleanup that races a just-exited voice or ffmpeg process no longer fails a finished recording (Windows `EBUSY`).

## [0.11.0] - 2026-11-21

### Added

- Optional Claude Code script writer: rewrites each narration line the way a presenter would, using the Claude Code already signed in on the computer. Lines are batched, retried and checked against the recorded facts; a failed check keeps the recorded wording.
- Named chapters with short titles written by Claude Code, kept when the opening line is reworded or edited.
- Review the script before the voice: record, write the script, keep the video silent, edit lines in the Studio, then add the voice.
- Voice delivery styles (warm, calm, upbeat, authoritative) for Kokoro, ElevenLabs and OpenAI voices.
- ElevenLabs voice clone from an uploaded sample of the owner's own voice.
- Personal pronunciation dictionary (WALKCAST_PRONUNCIATIONS, WALKCAST_PRONUNCIATIONS_FILE).
- High-quality browser capture through Chromium's screencast at a much higher bitrate, with the standard video as the fallback (WALKCAST_HQ_CAPTURE=0 turns it off).

### Changed

- Narration audio is faded per clip, compressed and set to -16 LUFS; the MP4 encodes at CRF 18 with 160 kbit/s AAC.
- Text is rewritten for speech (hostnames, symbols, abbreviations) before it reaches a voice; captions are unchanged.

### Fixed

- Kokoro no longer drops a narration line when a word is missing from its dictionary.

## [0.10.10] - 2026-11-07

### Added

- Launch Studio can record the owner's voice directly against a generated film, mix it over the music-only master, preview it, and download it as a separate MP4.
- Launch film narration accepts custom pronunciation pairs, relaxed/balanced/brisk delivery, calm/balanced/quick motion, and early/aligned/late chapter cues.
- Deleting a recording now also removes its launch-film variants, including the owner-voice mix.

## [0.10.9] - 2026-11-07

### Fixed

- Launch narration now normalizes unsupported website title characters and retries with a safe line when Kokoro/Misaki returns a missing phoneme.
- Voice recording explains browser and Windows microphone permission steps, handles denied devices clearly, and reports video playback failures instead of silently recording against a paused player.
- Own voice uploads have a longer request window for media conversion.

### Added

- Launch Studio can render a narrated film and a matching music-only MP4 in one job, or render music only without setting up a speech model.
- The download page now points to the published 0.10.8 installers and retains 0.10.7 and older downloads.

## [0.10.8] - 2026-11-06

### Added

- Launch Studio's natural walkthrough films follow the real capture chronologically, with page-aware chapter timing, editorial motion, an original full-length score, and automatic narration.
- Connected voice pipeline support for an owner-approved voice profile through the custom TTS endpoint.

### Changed

- Launch films export only the finished MP4 and poster; scripts, transcripts, caption files, and storyboard downloads are not generated.
- Launch Studio supports continuous films up to 58 seconds and adapts score accents to recorded page changes.
- Release metadata and the installed app version are advanced to 0.10.8.

## [0.10.7] - 2026-11-05

### Fixed

- Linux desktop release validation now selects Tauri v2's signed `.AppImage` payload, with a legacy `.AppImage.tar.gz` fallback.
- Settings makes the signed, in-place desktop update flow easier to find.

### Changed

- Added a ranked search-query map with evidence limits, current citation sources and crawl-measurement steps.
- Removed unsupported AI-search citation multipliers from the SEO notes and clarified that crawl eligibility does not guarantee indexing or citation.

## [0.10.2] - 2026-11-04

First release of the 0.10 line. Tags `v0.10.0` and `v0.10.1` exist, but their builds stopped
before publishing, so this release includes everything planned for 0.10.0.

### Added

- Batch render: select up to 10 recordings in the Library and re-frame them to 9:16 or 1:1 in
  one background job, with progress, per-recording results with download and show-in-folder,
  cancel, and re-attach after reload.
- `POST /api/recordings/batch-render` endpoint and `batch-render` job kind; all ids are checked
  for existence and ownership before anything is enqueued; a batch counts as one active job.
- Running-job chip in the header (replaces the always-on LIVE badge) and pre-checks of the
  one-active-job limit on every start button.
- Desktop notifications when a job finishes; `walkcast://record?url=` deep links and URL drop.
- Share button plus a grouped Export menu in place of ten export buttons.
- System / Light / Dark theme setting; reworked dark tokens with distinct signal, record and pass.
- Lab: "Connect your agent" empty states, configurable Experiments that resume, Compare from Runs.
- `GET /api/diagnostics` scrubbed JSON bundle and a Settings action to download it.
- `POST /api/recordings/:id/reveal` (desktop) and `POST /api/shutdown` (desktop, token-gated).
- Env vars `LAB_MAX_BATCH_RENDER_ITEMS`, `LAB_MIN_FREE_DISK_MB`, `LAB_LAUNCH_RENDER_TIMEOUT_MS`,
  `LAB_ALLOWED_HOSTS`.
- Postgres migration `20261104000000_batch_render_jobs.sql`.
- Website: hero links to the product demo video guide and the Loom comparison.

### Changed

- Server routes split from one handler into `apps/desktop/server/routes/*` with a route table
  and per-route auth labels; behavior locked by `test/route-inventory.test.ts`.
- Desktop sidecar is pre-bundled with esbuild (about 6x faster start) and uses ports 4317-4326.
- Releases publish as drafts, pass an installed-build smoke test on Windows, then are promoted;
  optional Windows code signing when certificate secrets are configured.
- Desktop logs rotate at 5 MB, keeping five; dashboard polling is logged at debug.

### Fixed

- Quitting during a recording no longer kills the local server mid-job; the quit guard and tray
  status read the real worker state, and shutdown drains the running job.
- Closing the window hides to the tray instead of quitting.
- Batch-render deadline now covers a full ffmpeg encode per item; cancelling stops ffmpeg; the
  recording summary is written atomically.
- Checkmarks on accent backgrounds were unreadable in dark mode.
- Launch Studio renders get a timeout, are killed on quit, and their temp folders are swept.
- The file-store queued-recording end-to-end test runs in CI again; the Postgres variant stays
  quarantined in CI until an intermittent job stall is root-caused (issue #6).
- Jobs check free disk space before starting; ENOSPC is reported clearly.

### Security

- Provider keys and the job sealing key are encrypted with a master key held in the OS keychain;
  plaintext credentials are migrated and removed.
- Host-header check against DNS rebinding on the local server; Content Security Policy on `/app`.
- Recording authorization confirmations are stored with user, URL and time.

### Known limitations

- The batch endpoint has no idempotency key.

## [0.9.1] - 2026-11-03

### Added

- Launch Studio accepts a website URL: record the site, then generate a launch film from its
  captured pages and titles.
- Site-specific 1080p launch films with local Kokoro narration, music, and captions, saved with
  the source recording.

Earlier releases: see [GitHub Releases](https://github.com/KunjShah95/walkcast/releases).

[0.10.2]: https://github.com/KunjShah95/walkcast/compare/v0.9.1...v0.10.2
[0.10.7]: https://github.com/KunjShah95/walkcast/compare/v0.10.6...v0.10.7
[0.10.8]: https://github.com/KunjShah95/walkcast/compare/v0.10.7...v0.10.8
[0.9.1]: https://github.com/KunjShah95/walkcast/releases/tag/v0.9.1
