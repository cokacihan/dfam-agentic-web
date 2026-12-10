import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  buildSrtContent,
  findFfmpeg,
  formatSrtTimestamp,
  mergeVoiceover,
  parseDurationSeconds,
  parseVolumeDetect,
  selectH264Encoder,
} from "../scripts/merge_voice.mjs";

test("video pipeline helpers parse ffmpeg duration, volumedetect, and build valid SRT", () => {
  assert.equal(parseDurationSeconds("  Duration: 00:01:50.24, start: 0.000000"), 110.24);
  assert.equal(parseDurationSeconds("no duration here"), null);

  const vol = parseVolumeDetect(
    "[Parsed_volumedetect_0] mean_volume: -18.4 dB\n[Parsed_volumedetect_0] max_volume: -2.1 dB\n",
  );
  assert.equal(vol.meanDb, -18.4);
  assert.equal(vol.maxDb, -2.1);

  assert.equal(formatSrtTimestamp(0), "00:00:00,000");
  assert.equal(formatSrtTimestamp(110.25), "00:01:50,250");

  const srt = buildSrtContent([
    { id: "scene1", durationSec: 10, narration: "Hi! First sentence here. Second sentence follows." },
    { id: "scene2", durationSec: 8, narration: "Final sentence. Thank you." },
  ]);
  assert.match(srt, /^1\n00:00:00,060 --> /);
  assert.match(srt, /Hi! First sentence here\./);
  assert.match(srt, /Second sentence follows\./);
  assert.match(srt, /Final sentence\. Thank you\./);
  // Assert strictly monotonic non-overlapping SRT timestamps
  const times = [...srt.matchAll(/(\d\d:\d\d:\d\d,\d\d\d) --> (\d\d:\d\d:\d\d,\d\d\d)/g)];
  assert.equal(times.length, 3);
  for (let i = 1; i < times.length; i += 1) {
    assert.ok(times[i][1] > times[i - 1][2], `SRT overlap between cue ${i} and ${i + 1}`);
  }
});

async function makeSyntheticFixtures(tmpRoot, ffmpegBin, h264) {
  const videoDir = path.join(tmpRoot, "video");
  const voiceDir = path.join(videoDir, "voice");
  await mkdir(voiceDir, { recursive: true });

  // Create two tiny 2.0s silent MP4 scenes (640x360 @ 24fps)
  for (const [id, color] of [["scene1", "#1d1d1f"], ["scene2", "#0071e3"]]) {
    const out = path.join(videoDir, `${id}.mp4`);
    const res = spawnSync(
      ffmpegBin,
      [
        "-y", "-hide_banner",
        "-f", "lavfi", "-i", `color=c=${color}:s=640x360:r=24:d=2.0`,
        ...h264.args, "-pix_fmt", "yuv420p", "-an", out,
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, `failed creating ${id}.mp4: ${res.stderr}`);
  }

  // Create two synthetic non-speech tone clips:
  // scene1.m4a = 1.4s (fits cleanly inside 2.0s scene)
  // scene2.m4a = 2.8s (intentionally exceeds 2.0s scene by +0.8s to trigger overrun warning)
  for (const [id, dur, freq] of [["scene1", "1.4", "440"], ["scene2", "2.8", "520"]]) {
    const out = path.join(voiceDir, `${id}.m4a`);
    const res = spawnSync(
      ffmpegBin,
      [
        "-y", "-hide_banner",
        "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=${dur}`,
        "-af", "volume=-16dB",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000", out,
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, `failed creating ${id}.m4a: ${res.stderr}`);
  }

  await writeFile(
    path.join(videoDir, "scenes.json"),
    JSON.stringify({
      schemaVersion: 1,
      scenes: [
        { id: "scene1", title: "Scene One", durationSec: 2.0, narration: "Scene one fits cleanly." },
        { id: "scene2", title: "Scene Two", durationSec: 2.0, narration: "Scene two intentionally overruns." },
      ],
    }, null, 2),
    "utf8",
  );
  return { videoDir, voiceDir };
}

test("mergeVoiceover warns when a voice clip exceeds its scene duration and burns subtitles", async (t) => {
  let ffmpegBin;
  try {
    ffmpegBin = await findFfmpeg();
  } catch {
    t.skip("ffmpeg not available on this host");
    return;
  }
  const h264 = selectH264Encoder(ffmpegBin);
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "merge-voice-test-"));
  try {
    const { videoDir, voiceDir } = await makeSyntheticFixtures(tmpRoot, ffmpegBin, h264);
    const outFile = path.join(videoDir, "final-test.mp4");
    const report = await mergeVoiceover({
      videoDir,
      voiceDir,
      outFile,
      padVideo: false,
      burnSubtitles: true,
      ffmpegBin,
    });

    assert.equal(report.subtitlesBurned, true);
    assert.equal(report.underTwoMinutes, true);
    assert.equal(report.scenes.length, 2);
    assert.equal(report.scenes[0].overrun, false);
    assert.equal(report.scenes[1].overrun, true);
    assert.ok(report.scenes[1].overrunSec >= 0.6, `expected overrun >= 0.6s, got ${report.scenes[1].overrunSec}`);
    assert.ok(
      report.warnings.some((w) => w.includes("WARNING [scene2]") && w.includes("exceeds")),
      `expected scene2 overrun warning, got: ${JSON.stringify(report.warnings)}`,
    );
    assert.ok(typeof report.finalAudioLevel.meanDb === "number");
    assert.ok(typeof report.finalAudioLevel.maxDb === "number");
    const info = await stat(outFile);
    assert.ok(info.size > 5000, "merged MP4 should be non-empty");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("mergeVoiceover --pad-video freezes final frame to fit longer voiceover", async (t) => {
  let ffmpegBin;
  try {
    ffmpegBin = await findFfmpeg();
  } catch {
    t.skip("ffmpeg not available on this host");
    return;
  }
  const h264 = selectH264Encoder(ffmpegBin);
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "merge-voice-pad-"));
  try {
    const { videoDir, voiceDir } = await makeSyntheticFixtures(tmpRoot, ffmpegBin, h264);
    const outFile = path.join(videoDir, "final-padded.mp4");
    const report = await mergeVoiceover({
      videoDir,
      voiceDir,
      outFile,
      padVideo: true,
      burnSubtitles: false,
      ffmpegBin,
    });

    assert.equal(report.scenes[1].overrun, true);
    assert.ok(
      report.scenes[1].alignedSec >= 2.9,
      `expected padded scene2 >= 2.9s to fit 2.8s voice, got ${report.scenes[1].alignedSec}`,
    );
    assert.ok(
      report.totalSec >= 4.8,
      `expected total padded length >= 4.8s, got ${report.totalSec}`,
    );
    assert.ok(
      report.warnings.some((w) => w.includes("WARNING [scene2]") && w.includes("freezing final frame")),
      `expected pad-video warning, got: ${JSON.stringify(report.warnings)}`,
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
