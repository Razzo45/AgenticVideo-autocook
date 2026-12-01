import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import sharp from "sharp";
import { buildComposition, parseComposition } from "../../src/pipeline/composition";
import { probeFile } from "../../src/pipeline/stitch";

const exec = promisify(execFile);

function ffmpeg(args: string[]): Promise<void> {
  return exec("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...args], { windowsHide: true }).then(() => undefined);
}

async function frame(video: string, at: number, dest: string): Promise<Buffer> {
  await ffmpeg(["-ss", at.toFixed(3), "-i", video, "-frames:v", "1", dest]);
  const { data, info } = await sharp(dest).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return Buffer.from(data.subarray(0, info.width * info.height * 4));
}

function pixel(raw: Buffer, width: number, x: number, y: number): number[] {
  const at = (y * width + x) * 4;
  return [raw[at]!, raw[at + 1]!, raw[at + 2]!];
}

describe("burns on finished footage", () => {
  it("paints text, an SVG, and a still for the spans the reply names", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "burn-video-"));
    const plate = path.join(dir, "plate.mp4");
    const still = path.join(dir, "card.png");
    await ffmpeg([
      "-f", "lavfi", "-i", "color=c=0x0000cc:s=160x90:d=1:r=25",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1",
      "-shortest", "-pix_fmt", "yuv420p", plate,
    ]);
    await sharp({ create: { width: 40, height: 90, channels: 3, background: "#ffffff" } }).png().toFile(still);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="36" height="90" fill="#00cc00"/></svg>`;
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "credits",
          filename: "Credits.mp4",
          kind: "video",
          audio: "keep",
          clips: [{ file: "plate.mp4" }],
          burns: [
            { text: "W", start: 0, end: 0.3, size: 72, color: "FFFFFF" },
            { svg, start: 0.35, end: 0.65 },
            { file: "card.png", start: 0.7, end: 1, x: 75, w: 25, y: 0, h: 100 },
          ],
        }],
      })),
      workDir: path.join(dir, "work"),
      filesByName: new Map([["plate.mp4", plate], ["card.png", still]]),
      ownerId: "run_burn",
    });
    const video = built[0]!.absPath;
    const probed = await probeFile(video);
    assert.equal(probed.hasAudio, true);
    assert.equal(probed.width, 160);
    assert.equal(probed.height, 90);
    const duringText = await frame(video, 0.12, path.join(dir, "text.png"));
    const duringSvg = await frame(video, 0.48, path.join(dir, "svg.png"));
    const duringStill = await frame(video, 0.84, path.join(dir, "still.png"));
    let white = 0;
    for (let i = 0; i < duringText.length; i += 4) {
      if (duringText[i]! > 180 && duringText[i + 1]! > 180 && duringText[i + 2]! > 180) white++;
    }
    assert.ok(white > 200, `text pixels ${white}`);
    const left = pixel(duringSvg, 160, 8, 45);
    assert.ok(left[1]! > 140 && left[2]! < 80, `svg pixel ${left.join(",")}`);
    const right = pixel(duringStill, 160, 150, 45);
    assert.ok(right[0]! > 180 && right[1]! > 180 && right[2]! > 180, `still pixel ${right.join(",")}`);
    const plateLeft = pixel(duringText, 160, 8, 45);
    assert.ok(plateLeft[2]! > plateLeft[0]! && plateLeft[2]! > plateLeft[1]!, `plate stayed ${plateLeft.join(",")}`);
  });

  it("paints many cards, later over earlier where they share a span", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "burn-many-"));
    const plate = path.join(dir, "plate.mp4");
    await ffmpeg([
      "-f", "lavfi", "-i", "color=c=0x0000cc:s=80x48:d=1:r=25",
      "-pix_fmt", "yuv420p", plate,
    ]);
    const files = new Map<string, string>([["plate.mp4", plate]]);
    const burns = [];
    for (let i = 0; i < 16; i += 1) {
      const name = `c${i}.png`;
      const file = path.join(dir, name);
      await sharp({
        create: { width: 80, height: 48, channels: 3, background: { r: i * 15, g: 0, b: 0 } },
      }).png().toFile(file);
      files.set(name, file);
      burns.push({ file: name, start: i / 16, end: (i + 1) / 16 });
    }
    const over = path.join(dir, "over.png");
    await sharp({ create: { width: 80, height: 48, channels: 3, background: "#00cc00" } }).png().toFile(over);
    files.set("over.png", over);
    burns.push({ file: "over.png", start: 10 / 16, end: 11 / 16 });
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "credits",
          filename: "Credits.mp4",
          kind: "video",
          audio: "mute",
          clips: [{ file: "plate.mp4" }],
          burns,
        }],
      })),
      workDir: path.join(dir, "work"),
      filesByName: files,
      ownerId: "run_burn_many",
    });
    const at = await frame(built[0]!.absPath, 10.5 / 16, path.join(dir, "at.png"));
    const color = pixel(at, 80, 40, 24);
    assert.ok(color[1]! > 140 && color[0]! < 80, `later card ${color.join(",")}`);
    const earlier = await frame(built[0]!.absPath, 8.5 / 16, path.join(dir, "early.png"));
    const early = pixel(earlier, 80, 40, 24);
    assert.ok(early[0]! > 80 && early[1]! < 40, `card 8 ${early.join(",")}`);
  });

  it("draws the footage when a burn starts after it ends", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "burn-late-"));
    const plate = path.join(dir, "plate.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "color=c=0x0000cc:s=80x48:d=1:r=25", "-pix_fmt", "yuv420p", plate]);
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "episode",
          filename: "Episode.mp4",
          kind: "video",
          audio: "mute",
          clips: [{ file: "plate.mp4" }],
          burns: [{ svg: `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="48"><rect width="80" height="48" fill="#000000"/></svg>`, start: 5, end: 6 }],
        }],
      })),
      workDir: path.join(dir, "work"),
      filesByName: new Map([["plate.mp4", plate]]),
      ownerId: "run_late",
    });
    const probed = await probeFile(built[0]!.absPath);
    assert.ok(probed.duration != null && probed.duration > 0.8 && probed.duration < 1.3);
    assert.ok(built[0]!.notes?.some((note) => note.includes("after the footage ends")));
  });

  it("rejects a text burn with no size", () => {
    assert.throws(
      () => parseComposition(JSON.stringify({
        deliverables: [{
          id: "credits",
          filename: "Credits.mp4",
          kind: "video",
          clips: [{ file: "plate.mp4" }],
          burns: [{ text: "FEATURING" }],
        }],
      })),
      /text needs a size in pixels/,
    );
  });
});
