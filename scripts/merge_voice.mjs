/**
 * Merge contestant-recorded voiceover clips (video/voice/scene1.m4a ...) onto
 * silent per-scene MP4 recordings (video/scene1.mp4 ...), warn if any voice
 * clip exceeds its scene duration, burn English SRT subtitles into the final
 * 1920x1080 MP4, and report per-scene & final durations and audio loudness.
 *
 * Uses your own recorded audio ONLY — never generates synthetic/TTS speech.
 *
 * Usage:
 *   node scripts/merge_voice.mjs [--video-dir video] [--voice-dir video/voice]
 *                                [--out video/final-demo.mp4] [--pad-video]
 */

import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const MAX_DEMO_SECONDS = 120;

const KNOWN_WINDOWS_FFMPEG_PATHS = [
  "C:\\Program Files\\ANSYS Inc\\ANSYS Student\\v261\\tp\\ffmpeg\\8.0.0\\winx64\\ffmpeg.exe",
  "C:\\Program Files\\ANSYS Inc\\ANSYS Student\\v261\\rocky\\bin\\ffmpeg.exe",
  "C:\\Program Files\\SOLIDWORKS Corp\\SOLIDWORKS\\FloXpress\\bin\\ffmpeg.exe",
];

/**
 * Locate a working ffmpeg executable from FFMPEG_PATH, PATH, or known local installs.
 */
export async function findFfmpeg() {
  const candidates = [];
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
  candidates.push("ffmpeg");
  for (const p of KNOWN_WINDOWS_FFMPEG_PATHS) candidates.push(p);

  for (const bin of candidates) {
    if (bin !== "ffmpeg") {
      try {
        await access(bin, fsConstants.F_OK);
      } catch {
        continue;
      }
    }
    const probe = spawnSync(bin, ["-hide_banner", "-version"], { encoding: "utf8" });
    if (probe.status === 0) {
      return bin;
    }
  }
  throw new Error(
    "ffmpeg executable not found. Install ffmpeg on PATH or set FFMPEG_PATH to a valid ffmpeg binary.",
  );
}

/**
 * Choose an H.264 encoder supported by the detected ffmpeg binary (libx264 preferred, then libopenh264).
 */
export function selectH264Encoder(ffmpegBin) {
  const res = spawnSync(ffmpegBin, ["-hide_banner", "-encoders"], { encoding: "utf8" });
  const text = `${res.stdout || ""}\n${res.stderr || ""}`;
  if (/\blibx264\b/.test(text)) {
    return { codec: "libx264", args: ["-c:v", "libx264", "-preset", "medium", "-crf", "20"] };
  }
  if (/\blibopenh264\b/.test(text)) {
    return { codec: "libopenh264", args: ["-c:v", "libopenh264", "-b:v", "4500k"] };
  }
  throw new Error("Detected ffmpeg binary supports neither libx264 nor libopenh264.");
}

/**
 * Parse "Duration: HH:MM:SS.xx" from ffmpeg -i stderr output into seconds.
 */
export function parseDurationSeconds(ffmpegStderr) {
  const m = String(ffmpegStderr || "").match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return Number((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])).toFixed(3));
}

/**
 * Parse mean_volume and max_volume (dB) from ffmpeg volumedetect stderr output.
 */
export function parseVolumeDetect(ffmpegStderr) {
  const text = String(ffmpegStderr || "");
  const meanMatch = text.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  const maxMatch = text.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  return {
    meanDb: meanMatch ? Number(meanMatch[1]) : null,
    maxDb: maxMatch ? Number(maxMatch[1]) : null,
  };
}

/**
 * Probe exact media duration (seconds) using ffmpeg -i (no ffprobe required).
 */
export function probeMediaDuration(ffmpegBin, mediaPath) {
  const res = spawnSync(ffmpegBin, ["-hide_banner", "-i", mediaPath], { encoding: "utf8" });
  const duration = parseDurationSeconds(res.stderr);
  if (duration === null) {
    throw new Error(`Could not determine duration for ${mediaPath}:\n${res.stderr}`);
  }
  return duration;
}

/**
 * Measure mean and max volume (dB) of an audio/video file via ffmpeg volumedetect.
 */
export function measureAudioLevel(ffmpegBin, mediaPath) {
  const res = spawnSync(
    ffmpegBin,
    ["-hide_banner", "-i", mediaPath, "-vn", "-af", "volumedetect", "-f", "null", "-"],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`ffmpeg volumedetect failed for ${mediaPath}:\n${res.stderr}`);
  }
  return parseVolumeDetect(res.stderr);
}

/**
 * Format seconds as SRT timestamp HH:MM:SS,mmm.
 */
export function formatSrtTimestamp(totalSeconds) {
  const msTotal = Math.max(0, Math.round(totalSeconds * 1000));
  const ms = msTotal % 1000;
  const sTotal = Math.floor(msTotal / 1000);
  const s = sTotal % 60;
  const mTotal = Math.floor(sTotal / 60);
  const m = mTotal % 60;
  const h = Math.floor(mTotal / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
}

/**
 * Split a scene narration into clean 1-2 line subtitle cues proportional to character length.
 */
export function buildSrtContent(scenesWithDurations) {
  const blocks = [];
  let cursor = 0;
  let seq = 1;
  let prevCueEnd = 0;

  for (const scene of scenesWithDurations) {
    const dur = Number(scene.durationSec || scene.targetSeconds || 0);
    const rawSentences = String(scene.narration || "")
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    // Merge very short interjections (e.g. "Hi!") into the adjacent cue to avoid rapid flashes or overlap
    const sentences = [];
    for (const s of rawSentences) {
      if (sentences.length > 0 && sentences[sentences.length - 1].length <= 12) {
        sentences[sentences.length - 1] = `${sentences[sentences.length - 1]} ${s}`;
      } else if (sentences.length > 0 && s.length <= 12) {
        sentences[sentences.length - 1] = `${sentences[sentences.length - 1]} ${s}`;
      } else {
        sentences.push(s);
      }
    }
    if (!sentences.length || dur <= 0) {
      cursor += dur;
      continue;
    }

    const totalChars = sentences.reduce((acc, s) => acc + s.length, 0) || 1;
    let localStart = cursor;
    for (let i = 0; i < sentences.length; i += 1) {
      const sentence = sentences[i];
      const frac = sentence.length / totalChars;
      const localEnd = i === sentences.length - 1
        ? cursor + dur - 0.1
        : localStart + dur * frac;
      const cueStart = Math.max(localStart + 0.06, prevCueEnd + 0.04);
      const cueEnd = Math.max(cueStart + 0.4, localEnd - 0.05);
      blocks.push(
        `${seq}\n${formatSrtTimestamp(cueStart)} --> ${formatSrtTimestamp(cueEnd)}\n${sentence}\n`,
      );
      prevCueEnd = cueEnd;
      seq += 1;
      localStart = localEnd;
    }
    cursor += dur;
  }

  return blocks.join("\n") + "\n";
}

function escapeSubtitlesFilterPath(absPath) {
  // ffmpeg libass filter expects forward slashes and escaped drive colon on Windows
  return absPath
    .replace(/\\/g, "/")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'");
}

async function resolveVoiceFile(voiceDir, sceneId) {
  for (const ext of [".m4a", ".wav", ".mp3", ".aac", ".flac"]) {
    const candidate = path.join(voiceDir, `${sceneId}${ext}`);
    try {
      await access(candidate, fsConstants.F_OK);
      return candidate;
    } catch {
      // try next extension
    }
  }
  return null;
}

function runFfmpegChecked(ffmpegBin, args, label) {
  const res = spawnSync(ffmpegBin, args, { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed (${label}):\n${res.stderr || res.stdout}`);
  }
  return res;
}

/**
 * Align per-scene voice clips to silent scene MP4s, warn on overruns, concatenate,
 * burn subtitles, and report exact durations and audio levels.
 */
export async function mergeVoiceover({
  videoDir = path.join(REPO_ROOT, "video"),
  voiceDir = path.join(REPO_ROOT, "video/voice"),
  outFile = path.join(REPO_ROOT, "video/final-demo.mp4"),
  padVideo = false,
  burnSubtitles = true,
  ffmpegBin = null,
} = {}) {
  const bin = ffmpegBin || await findFfmpeg();
  const h264 = selectH264Encoder(bin);
  const absVideoDir = path.resolve(videoDir);
  const absVoiceDir = path.resolve(voiceDir);
  const absOutFile = path.resolve(outFile);
  const scenesJsonPath = path.join(absVideoDir, "scenes.json");
  const scenesDoc = JSON.parse(await readFile(scenesJsonPath, "utf8"));
  const scenes = scenesDoc.scenes || [];
  if (!scenes.length) {
    throw new Error(`No scenes found in ${scenesJsonPath}`);
  }

  const workDir = path.join(absVideoDir, ".merge-tmp");
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(path.dirname(absOutFile), { recursive: true });

  const warnings = [];
  const sceneReports = [];
  const alignedClips = [];
  const alignedForSrt = [];

  try {
    for (const scene of scenes) {
      const videoPath = path.join(absVideoDir, `${scene.id}.mp4`);
      try {
        await access(videoPath, fsConstants.F_OK);
      } catch {
        throw new Error(`Missing silent scene video: ${videoPath}`);
      }
      const voicePath = await resolveVoiceFile(absVoiceDir, scene.id);
      if (!voicePath) {
        throw new Error(
          `Missing voice recording for ${scene.id} in ${absVoiceDir} (expected ${scene.id}.m4a). Record your own voice clip before running merge_voice.`,
        );
      }

      const videoSec = probeMediaDuration(bin, videoPath);
      const voiceSec = probeMediaDuration(bin, voicePath);
      const voiceLevel = measureAudioLevel(bin, voicePath);
      const overrunSec = Number((voiceSec - videoSec).toFixed(3));
      const isOverrun = overrunSec > 0.15;

      if (isOverrun) {
        const msg = padVideo
          ? `WARNING [${scene.id}]: Voice (${voiceSec.toFixed(2)}s) exceeds silent scene video (${videoSec.toFixed(2)}s) by +${overrunSec.toFixed(2)}s — freezing final frame to fit voice (--pad-video).`
          : `WARNING [${scene.id}]: Voice (${voiceSec.toFixed(2)}s) exceeds silent scene video (${videoSec.toFixed(2)}s) by +${overrunSec.toFixed(2)}s! Trim your narration, re-record faster, or re-run with --pad-video.`;
        warnings.push(msg);
      }
      if (voiceLevel.maxDb !== null && voiceLevel.maxDb > -0.5) {
        warnings.push(`WARNING [${scene.id}]: Voice peak level (${voiceLevel.maxDb} dB) is close to clipping (> -0.5 dB).`);
      }
      if (voiceLevel.meanDb !== null && voiceLevel.meanDb < -32) {
        warnings.push(`WARNING [${scene.id}]: Voice mean level (${voiceLevel.meanDb} dB) is very quiet (< -32 dB).`);
      }

      const targetSec = isOverrun && padVideo ? voiceSec + 0.25 : videoSec;
      const alignedPath = path.join(workDir, `${scene.id}-aligned.mp4`);

      const vfParts = [];
      if (isOverrun && padVideo) {
        const padDur = Math.max(0.25, targetSec - videoSec).toFixed(3);
        vfParts.push(`tpad=stop_mode=clone:stop_duration=${padDur}`);
      }
      vfParts.push("fps=24", "format=yuv420p");

      const afFilter = `apad=whole_dur=${targetSec.toFixed(3)},atrim=0:${targetSec.toFixed(3)}`;
      runFfmpegChecked(
        bin,
        [
          "-y",
          "-hide_banner",
          "-i", videoPath,
          "-i", voicePath,
          "-map", "0:v:0",
          "-map", "1:a:0",
          "-vf", vfParts.join(","),
          "-af", afFilter,
          ...h264.args,
          "-c:a", "aac",
          "-b:a", "192k",
          "-ar", "48000",
          "-ac", "2",
          "-t", targetSec.toFixed(3),
          "-movflags", "+faststart",
          alignedPath,
        ],
        `align ${scene.id}`,
      );

      const finalSceneSec = probeMediaDuration(bin, alignedPath);
      alignedClips.push(alignedPath);
      alignedForSrt.push({ ...scene, durationSec: finalSceneSec });
      sceneReports.push({
        id: scene.id,
        videoSec,
        voiceSec,
        alignedSec: finalSceneSec,
        overrunSec: isOverrun ? overrunSec : 0,
        overrun: isOverrun,
        meanDb: voiceLevel.meanDb,
        maxDb: voiceLevel.maxDb,
        voiceFile: path.basename(voicePath),
      });
    }

    // Write voice-aligned SRT and concat list
    const mergedSrtPath = path.join(workDir, "final-subtitles.srt");
    await writeFile(mergedSrtPath, buildSrtContent(alignedForSrt), "utf8");
    const concatListPath = path.join(workDir, "concat.txt");
    await writeFile(
      concatListPath,
      alignedClips.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n") + "\n",
      "utf8",
    );

    const concatMp4 = path.join(workDir, "concat-no-subs.mp4");
    runFfmpegChecked(
      bin,
      [
        "-y",
        "-hide_banner",
        "-f", "concat",
        "-safe", "0",
        "-i", concatListPath,
        "-c", "copy",
        concatMp4,
      ],
      "concat aligned scenes",
    );

    if (burnSubtitles) {
      const escapedSrt = escapeSubtitlesFilterPath(mergedSrtPath);
      const style = "FontName=Segoe UI,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H001D1D1F,BackColour=&H99000000,BorderStyle=3,Outline=1.5,Shadow=0,MarginV=34";
      runFfmpegChecked(
        bin,
        [
          "-y",
          "-hide_banner",
          "-i", concatMp4,
          "-vf", `subtitles='${escapedSrt}':force_style='${style}',format=yuv420p`,
          ...h264.args,
          "-c:a", "copy",
          "-movflags", "+faststart",
          absOutFile,
        ],
        "burn subtitles",
      );
    } else {
      runFfmpegChecked(
        bin,
        ["-y", "-hide_banner", "-i", concatMp4, "-c", "copy", "-movflags", "+faststart", absOutFile],
        "copy final without subtitles",
      );
    }

    const totalSec = probeMediaDuration(bin, absOutFile);
    const finalLevel = measureAudioLevel(bin, absOutFile);
    if (totalSec > MAX_DEMO_SECONDS) {
      warnings.push(
        `WARNING [TOTAL]: Final video duration (${totalSec.toFixed(2)}s) exceeds the 120.00s (2:00) challenge limit by +${(totalSec - MAX_DEMO_SECONDS).toFixed(2)}s!`,
      );
    }

    return {
      outFile: absOutFile,
      encoder: h264.codec,
      subtitlesBurned: burnSubtitles,
      totalSec,
      underTwoMinutes: totalSec <= MAX_DEMO_SECONDS,
      finalAudioLevel: finalLevel,
      scenes: sceneReports,
      warnings,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  let videoDir = path.join(REPO_ROOT, "video");
  let voiceDir = null;
  let outFile = null;
  let padVideo = false;
  let burnSubtitles = true;

  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === "--video-dir") videoDir = path.resolve(process.argv[++i]);
    else if (a === "--voice-dir") voiceDir = path.resolve(process.argv[++i]);
    else if (a === "--out") outFile = path.resolve(process.argv[++i]);
    else if (a === "--pad-video") padVideo = true;
    else if (a === "--no-subtitles") burnSubtitles = false;
    else throw new Error(`Unknown flag: ${a}`);
  }
  voiceDir = voiceDir || path.join(videoDir, "voice");
  outFile = outFile || path.join(videoDir, "final-demo.mp4");

  const report = await mergeVoiceover({ videoDir, voiceDir, outFile, padVideo, burnSubtitles });
  console.log("=== Voiceover Merge Report ===");
  console.log(`Output      : ${report.outFile}`);
  console.log(`Encoder     : ${report.encoder} (subtitles burned: ${report.subtitlesBurned})`);
  console.log(`Total length: ${report.totalSec.toFixed(2)} s (${report.underTwoMinutes ? "OK <= 120s" : "EXCEEDS 120s LIMIT"})`);
  console.log(`Audio level : mean=${report.finalAudioLevel.meanDb ?? "n/a"} dB, max=${report.finalAudioLevel.maxDb ?? "n/a"} dB`);
  for (const s of report.scenes) {
    console.log(
      `  ${s.id}: video=${s.videoSec.toFixed(2)}s, voice=${s.voiceSec.toFixed(2)}s, aligned=${s.alignedSec.toFixed(2)}s, mean=${s.meanDb ?? "n/a"} dB, max=${s.maxDb ?? "n/a"} dB${s.overrun ? ` [OVERRUN +${s.overrunSec.toFixed(2)}s]` : ""}`,
    );
  }
  for (const w of report.warnings) {
    console.error(w);
  }
}
