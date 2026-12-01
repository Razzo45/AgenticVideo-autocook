import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { splitCarryAndBuild } from "../../src/pipeline/taskPipeline";

describe("a retry builds only the file whose reply is new", () => {
  it("carries a saved video and builds a new audio reply", () => {
    const split = splitCarryAndBuild(
      [
        { id: "video_podcast", filename: "Hot_Topics_Video_Podcast.mp4" },
        { id: "audio_podcast", filename: "Hot_Topics_Audio_Podcast.wav" },
      ],
      new Set(["video_podcast"]),
      [
        { id: "video_podcast", label: "Hot_Topics_Video_Podcast.mp4", path: "/app/runs/run_x/out/Hot_Topics_Video_Podcast.mp4" },
        { id: "audio_podcast", label: "Hot_Topics_Audio_Podcast.wav", path: "/app/runs/run_x/out/Hot_Topics_Audio_Podcast.wav" },
      ],
    );
    assert.deepEqual(split.carry.map((row) => row.label), ["Hot_Topics_Video_Podcast.mp4"]);
    assert.deepEqual(split.build.map((item) => item.filename), ["Hot_Topics_Audio_Podcast.wav"]);
  });
});
