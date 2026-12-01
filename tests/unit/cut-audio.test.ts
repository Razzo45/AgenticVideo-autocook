import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { buildComposition, parseComposition } from "../../src/pipeline/composition";
import { probeFile } from "../../src/pipeline/stitch";

const execFileAsync = promisify(execFile);

async function sine(outPath: string): Promise<void> {
  await execFileAsync(
    "ffmpeg",
    ["-hide_banner", "-y", "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:a", "pcm_s16le", outPath],
    { windowsHide: true, timeout: 30_000 },
  );
}

describe("an audio place is the span the reply named", () => {
  it("keeps a string place as the whole file and a span on an object", () => {
    const parsed = parseComposition(JSON.stringify({
      deliverables: [{
        id: "podcast",
        filename: "Podcast.wav",
        kind: "audio",
        places: ["jingle.wav", { file: "mic.wav", start_sec: 18.25, end_sec: 31.25 }],
      }],
    }));
    const places = parsed.deliverables[0]!.places ?? [];
    assert.equal(places[0], "jingle.wav");
    assert.deepEqual(places[1], { file: "mic.wav", start_sec: 18.25, end_sec: 31.25 });
  });

  it("assembles the named spans and does not repeat them when the finished length is longer", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "autocook-acut-"));
    const source = path.join(root, "mic.wav");
    await sine(source);
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "podcast",
          filename: "Podcast.wav",
          kind: "audio",
          duration_sec: 9,
          places: [
            { file: "mic.wav", start_sec: 0.2, end_sec: 0.6 },
            { file: "mic.wav", start_sec: 1.1, end_sec: 1.5 },
          ],
        }],
      })),
      workDir: path.join(root, "work"),
      filesByName: new Map([["mic.wav", source]]),
      ownerId: "run_acut",
    });
    const probed = await probeFile(built[0]!.absPath);
    assert.ok(probed.duration != null && probed.duration > 0.6 && probed.duration < 1.2);
    assert.ok(built[0]!.notes?.some((note) => note.includes("does not repeat")));
  });

  it("keeps the start when the finished length is shorter, and cuts a placed music file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "autocook-acut-short-"));
    const source = path.join(root, "bed.wav");
    await sine(source);
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "bed",
          filename: "Bed.wav",
          kind: "audio",
          duration_sec: 0.35,
          music: { file: "bed.wav", start_sec: 0.4, end_sec: 1.4 },
        }],
      })),
      workDir: path.join(root, "work"),
      filesByName: new Map([["bed.wav", source]]),
      ownerId: "run_bed",
    });
    const probed = await probeFile(built[0]!.absPath);
    assert.ok(probed.duration != null && probed.duration > 0.25 && probed.duration < 0.5);
  });
});
