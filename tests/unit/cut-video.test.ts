import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { clipSpan, executeMediaTool, type MediaToolContext } from "../../src/autocook/mediaTools";
import { buildComposition, parseComposition } from "../../src/pipeline/composition";
import { probeFile } from "../../src/pipeline/stitch";

const execFileAsync = promisify(execFile);

describe("a clip span is only what the reply named", () => {
  it("plays the whole file when no span is named", () => {
    assert.equal(clipSpan({}), null);
    assert.equal(clipSpan({ startSec: 0, sourceDuration: 12 }), null);
    assert.equal(clipSpan({ durationSec: 12, sourceDuration: 12 }), null);
  });

  it("keeps a start and a length, and refuses a span the file does not hold", () => {
    assert.deepEqual(clipSpan({ startSec: 4, endSec: 9 }), { start: 4, length: 5 });
    assert.deepEqual(clipSpan({ startSec: 4, durationSec: 5 }), { start: 4, length: 5 });
    assert.throws(() => clipSpan({ startSec: 4, endSec: 9, durationSec: 2 }), /different lengths/);
    // Past-end starts clamp into the file (brain end-card spans often overshoot the probe).
    assert.deepEqual(clipSpan({ startSec: 20, sourceDuration: 12 }), { start: 11, length: null });
    assert.deepEqual(clipSpan({ startSec: 20, durationSec: 3, sourceDuration: 12 }), { start: 9, length: 3 });
    assert.deepEqual(clipSpan({ startSec: 10, durationSec: 5, sourceDuration: 12 }), { start: 10, length: 2 });
  });

  it("a reply can name the span, and the cut is that span", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "autocook-cut-"));
    const source = path.join(root, "wide.mp4");
    await execFileAsync(
      "ffmpeg",
      ["-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", source],
      { windowsHide: true, timeout: 30_000 },
    );
    const reply = JSON.stringify({
      deliverables: [
        {
          id: "episode",
          filename: "Episode.mp4",
          kind: "video",
          duration_sec: 715,
          clips: [{ file: "wide.mp4", start_sec: 0.5, end_sec: 0.9 }],
        },
      ],
    });
    const parsed = parseComposition(reply, { filesByName: new Map([["wide.mp4", source]]) });
    const clip = parsed.deliverables[0]!.clips?.[0];
    assert.equal(clip?.start_sec, 0.5);
    assert.equal(clip?.end_sec, 0.9);
    assert.equal(parsed.deliverables[0]!.duration_sec, 715);

    const stagingDir = path.join(root, "compose_media");
    fs.mkdirSync(stagingDir, { recursive: true });
    const ctx: MediaToolContext = {
      stagingDir,
      staged: new Map([
        ["wide", { id: "wide", format: "mp4", filename: "wide.mp4", absPath: source, embed: "path", mime: "video/mp4" }],
      ]),
      filesByName: new Map([["wide.mp4", source]]),
      namedReferencesOnly: true,
    };
    const cut = await executeMediaTool(
      "cut_video",
      { id: "piece", source: "wide", filename: "slots/piece.mp4", start_sec: 0.5, end_sec: 0.9 },
      ctx,
    );
    assert.equal(cut.ok, true);
    const probed = await probeFile(path.join(stagingDir, "slots/piece.mp4"));
    assert.ok(probed.duration != null && probed.duration > 0.3 && probed.duration < 0.55);
  });

  it("plays the named spans and does not repeat the picture when the finished length is longer", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "autocook-span-"));
    const source = path.join(root, "wide.mp4");
    await execFileAsync(
      "ffmpeg",
      ["-hide_banner", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", source],
      { windowsHide: true, timeout: 30_000 },
    );
    const built = await buildComposition({
      composition: parseComposition(JSON.stringify({
        deliverables: [{
          id: "episode",
          filename: "Episode.mp4",
          kind: "video",
          duration_sec: 9,
          audio: "mute",
          clips: [
            { file: "wide.mp4", start_sec: 0.2, end_sec: 0.6 },
            { file: "wide.mp4", start_sec: 1.1, end_sec: 1.5 },
          ],
        }],
      })),
      workDir: path.join(root, "work"),
      filesByName: new Map([["wide.mp4", source]]),
      ownerId: "run_span",
    });
    const probed = await probeFile(built[0]!.absPath);
    assert.ok(probed.duration != null && probed.duration > 0.6 && probed.duration < 1.2);
    assert.ok(built[0]!.notes?.some((note) => note.includes("does not repeat")));
  });
});
