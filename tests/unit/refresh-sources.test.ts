import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { replaceInputSourceUrls, type RunInputAsset } from "../../src/pipeline/inputs";

const asset = (filename: string, sourceUrl?: string): RunInputAsset => ({
  id: filename,
  filename,
  path: `/app/runs/run_x/inputs/${filename}`,
  kind: "audio",
  ...(sourceUrl ? { sourceUrl } : {}),
});

describe("a resumed cook can be given fresh file links", () => {
  it("replaces the stored link for the same filename", () => {
    const next = replaceInputSourceUrls(
      [asset("Kasia Mic input.wav", "https://storage.example/old")],
      [{ name: "kasia mic input.wav", url: "https://storage.example/fresh" }],
    );
    assert.equal(next[0]?.sourceUrl, "https://storage.example/fresh");
  });

  it("refuses a file that has no fresh link", () => {
    assert.throws(
      () => replaceInputSourceUrls([asset("Kasia Mic input.wav", "https://storage.example/old")], []),
      /No fresh link for Kasia Mic input.wav/,
    );
  });

  it("refuses a link that is not a public https address", () => {
    assert.throws(
      () =>
        replaceInputSourceUrls(
          [asset("Kasia Mic input.wav", "https://storage.example/old")],
          [{ name: "Kasia Mic input.wav", url: "http://storage.example/fresh" }],
        ),
      /fetched only over https/,
    );
  });
});
