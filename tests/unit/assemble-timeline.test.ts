import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import sharp from "sharp";
import { clipBudget, deliveryFrame, finishedClipFilter } from "../../src/autocook/mediaTools";
import { buildComposition, parseComposition } from "../../src/pipeline/composition";
import { probeFile } from "../../src/pipeline/stitch";

const exec = promisify(execFile);

function ffmpeg(args: string[]): Promise<void> {
  return exec("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...args], { windowsHide: true, timeout: 30_000 }).then(
    () => undefined,
  );
}

function pixel(raw: Buffer, width: number, x: number, y: number): number[] {
  const at = (y * width + x) * 4;
  return [raw[at]!, raw[at + 1]!, raw[at + 2]!];
}

async function frame(video: string, at: number, dest: string): Promise<Buffer> {
  await ffmpeg(["-ss", at.toFixed(3), "-i", video, "-frames:v", "1", dest]);
  const { data, info } = await sharp(dest).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return Buffer.from(data.subarray(0, info.width * info.height * 4));
}

describe("a timeline is the reply's clips, encoded once", () => {
  it("keeps a short finished duration and does not invent extra picture", () => {
    const shortened = clipBudget([5.6, 4.8, 7], 12);
    assert.deepEqual(shortened.slice(0, 2), [5.6, 4.8]);
    assert.ok(Math.abs(shortened[2]! - 1.6) < 1e-9);
    assert.deepEqual(clipBudget([5.6, 4.8, 7], 20), [5.6, 4.8, 7]);
    assert.deepEqual(clipBudget([5.6, 4.8], null), [5.6, 4.8]);
  });

  it("frames a joined 16:9 camera at the size the reply named", () => {
    assert.deepEqual(deliveryFrame({ width: 4096, height: 1716, sourceWidth: 3840, sourceHeight: 2160 }), {
      width: 4096,
      height: 1716,
    });
    const filter = finishedClipFilter({
      fps: 50,
      normalize: { width: 3840, height: 2160 },
      fit: { width: 4096, height: 1716, mode: "contain", pad: "0x000000" },
    });
    assert.ok(filter);
    assert.match(filter, /fps=50/);
    assert.match(filter, /scale=3840:2160:force_original_aspect_ratio=decrease/);
    assert.match(filter, /scale=4096:1716:force_original_aspect_ratio=decrease/);
    assert.equal(
      finishedClipFilter({ normalize: { width: 320, height: 240 } })?.includes("scale=4096"),
      false,
    );
  });

  it("letterboxes a narrower clip and ends where the reply said", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assemble-timeline-"));
    const red = path.join(dir, "red.mp4");
    const blue = path.join(dir, "blue.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "color=c=0xcc3333:s=320x240:d=1:r=30", "-pix_fmt", "yuv420p", "-an", red]);
    await ffmpeg(["-f", "lavfi", "-i", "color=c=0x3333cc:s=160x120:d=1:r=30", "-pix_fmt", "yuv420p", "-an", blue]);
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "spot",
          filename: "Spot.mp4",
          kind: "video",
          width: 640,
          height: 360,
          duration_sec: 1.2,
          fit: "contain",
          audio: "mute",
          clips: [
            { file: "red.mp4" },
            { file: "blue.mp4", start_sec: 0.2, end_sec: 0.9 },
          ],
        }],
      })),
      workDir: path.join(dir, "work"),
      filesByName: new Map([["red.mp4", red], ["blue.mp4", blue]]),
      ownerId: "run_assemble",
    });
    const video = built[0]!.absPath;
    const probed = await probeFile(video);
    assert.equal(probed.width, 640);
    assert.equal(probed.height, 360);
    assert.equal(probed.hasAudio, false);
    assert.ok((probed.duration ?? 0) > 1.05 && (probed.duration ?? 0) < 1.4, `duration ${probed.duration}`);
    const early = await frame(video, 0.2, path.join(dir, "early.png"));
    const late = await frame(video, 1.05, path.join(dir, "late.png"));
    const bar = pixel(early, 640, 4, 180);
    const mid = pixel(early, 640, 320, 180);
    assert.ok(bar[0]! < 40 && bar[1]! < 40 && bar[2]! < 40, `bar ${bar.join(",")}`);
    assert.ok(mid[0]! > 140 && mid[2]! < 80, `red ${mid.join(",")}`);
    const bluePx = pixel(late, 640, 320, 180);
    assert.ok(bluePx[2]! > 140 && bluePx[0]! < 80, `blue ${bluePx.join(",")}`);
  });

  it("keeps audio when every clip has it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assemble-audio-"));
    const a = path.join(dir, "a.mp4");
    const b = path.join(dir, "b.mp4");
    const clip = (file: string, color: string) =>
      ffmpeg([
        "-f", "lavfi", "-i", `color=c=${color}:s=160x120:d=0.6:r=25`,
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.6",
        "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
      ]);
    await clip(a, "0xcc3333");
    await clip(b, "0x3333cc");
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "spot",
          filename: "Spot.mp4",
          kind: "video",
          audio: "keep",
          clips: [{ file: "a.mp4" }, { file: "b.mp4" }],
        }],
      })),
      workDir: path.join(dir, "work"),
      filesByName: new Map([["a.mp4", a], ["b.mp4", b]]),
      ownerId: "run_assemble_audio",
    });
    const probed = await probeFile(built[0]!.absPath);
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.width, 160);
    assert.equal(probed.height, 120);
    assert.ok((probed.duration ?? 0) > 1 && (probed.duration ?? 0) < 1.4, `duration ${probed.duration}`);
  });

  it("keeps the clip that has audio and leaves a silent clip silent", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "assemble-mixed-"));
    const loud = path.join(dir, "loud.mp4");
    const quiet = path.join(dir, "quiet.mp4");
    await ffmpeg([
      "-f", "lavfi", "-i", "color=c=0xcc3333:s=160x120:d=0.5:r=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.5",
      "-shortest", "-pix_fmt", "yuv420p", "-c:a", "aac", loud,
    ]);
    await ffmpeg(["-f", "lavfi", "-i", "color=c=0x3333cc:s=160x120:d=0.5:r=25", "-pix_fmt", "yuv420p", "-an", quiet]);
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "spot",
          filename: "Spot.mp4",
          kind: "video",
          audio: "keep",
          clips: [{ file: "loud.mp4" }, { file: "quiet.mp4" }],
        }],
      })),
      workDir: path.join(dir, "work"),
      filesByName: new Map([["loud.mp4", loud], ["quiet.mp4", quiet]]),
      ownerId: "run_assemble_mixed",
    });
    const probed = await probeFile(built[0]!.absPath);
    assert.equal(probed.hasAudio, true);
    assert.ok((probed.duration ?? 0) > 0.8 && (probed.duration ?? 0) < 1.2, `duration ${probed.duration}`);
    assert.ok(built[0]!.notes?.some((note) => note.includes("had no audio")));
  });
});
