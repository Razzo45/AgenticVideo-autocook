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
