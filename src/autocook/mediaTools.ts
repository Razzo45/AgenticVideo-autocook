/**
 * Media tools the brain can call during document cooks — mirrors gemini.google.com
 * (generate image / video / SVG, then reference or inline in the deliverable).
 * Platform executes tools with the brain's prompts only — no creative wrappers.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { asGeneratorPictures } from "../pipeline/mediaFormat";
import { GoogleGenAI, Type, type FunctionDeclaration } from "@google/genai";
import sharp from "sharp";
import { generateOmniVideo } from "../pipeline/geminiOmni";
import { currentGeminiOwnerId, withGeminiAdmission } from "../pipeline/geminiAdmission";
import {
  IMAGE_GEN_TIMEOUT_MS,
  PlatformFaultError,
  getRunSignal,
  withDeadline,
} from "../pipeline/runControl";
import type { HtmlMediaAsset } from "../pipeline/schemaDocs";
import type { BrainLabel } from "../pipeline/brainChoice";
import { probeFile, type Probe } from "../pipeline/stitch";
import { isStagedMarkupNote } from "../pipeline/stagedMarkup";
import { encodeBudgetMs, x264DeliveryArgs } from "../pipeline/videoEncode";
import { recordPlatformNote } from "../pipeline/platformNotes";

const execFileAsync = promisify(execFile);

/** Two ffmpeg or ffprobe processes at a time. A film of many cuts must not spawn one process per cut. */
const FF_SLOTS = 2;
let ffActive = 0;
const ffQueue: Array<() => void> = [];

function withFfSlot<T>(work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      ffActive += 1;
      work().then(resolve, reject).finally(() => {
        ffActive -= 1;
        const next = ffQueue.shift();
        if (next) next();
      });
    };
    if (ffActive < FF_SLOTS) start();
    else ffQueue.push(start);
  });
}

const IMAGE_MODEL = process.env.PRODUCT_IMAGE_MODEL?.trim() || "gemini-2.5-flash-image";

function requireGeminiKey(): string {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === "replace-me") {
    throw new Error("GEMINI_API_KEY is missing for brain media tools.");
  }
  return key;
}

export const MEDIA_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: "generate_image",
    description:
      "Generate a PNG. The prompt is sent unchanged. This model chooses the pixel size; width and height on this call are not applied. When the job needs exact pixels, call fit_image on the returned id.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING, description: "Stable asset id used as {{asset:id}} in HTML." },
        prompt: { type: Type.STRING, description: "Full image prompt — used verbatim." },
        filename: {
          type: Type.STRING,
          description: "Relative path in the bundle, e.g. assets/hero.png",
        },
        references: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: "Attached pictures to send with this prompt. PNG, JPEG and WebP are sent as they are; SVG and GIF are drawn to PNG first.",
        },
        width: { type: Type.NUMBER, description: "Ignored. Call fit_image for exact pixels." },
        height: { type: Type.NUMBER, description: "Ignored. Call fit_image for exact pixels." },
        embed: {
          type: Type.STRING,
          description: "path (default) or data_uri for <img src=data:...>",
        },
      },
      required: ["id", "prompt", "filename"],
    },
  },
  {
    name: "fit_image",
    description:
      "Set the exact pixel size of an image that already exists. Does not redraw it. contain pads to the box, cover crops to fill it, stretch scales to the exact width and height. Source is a staged id or a filename.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING, description: "Id for the fitted file. Use a new id to keep the source." },
        source: { type: Type.STRING, description: "Staged id or filename to resize." },
        filename: { type: Type.STRING, description: "Output path, e.g. assets/cover.png" },
        width: { type: Type.NUMBER, description: "Exact pixel width." },
        height: { type: Type.NUMBER, description: "Exact pixel height." },
        fit: { type: Type.STRING, description: "contain, cover, or stretch. Default contain." },
        pad_color: { type: Type.STRING, description: "Hex color for contain padding, default FFFFFF." },
      },
      required: ["id", "source", "filename", "width", "height"],
    },
  },
  {
    name: "generate_video",
    description:
      "Generate one MP4. The prompt is sent unchanged up to 6000 characters (a longer prompt is cut there). The generator only accepts 3–10 seconds and aspect 16:9 or 9:16. Call fit_video to resize, pad, crop, or trim that file, and join_videos to play clips in order.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        prompt: { type: Type.STRING, description: "Full motion prompt — used verbatim." },
        filename: {
          type: Type.STRING,
          description: "Relative path, e.g. assets/loop.mp4",
        },
        duration_sec: {
          type: Type.NUMBER,
          description: "Asked length. The generator clamps this to 3–10 seconds.",
        },
        aspect: { type: Type.STRING, description: "16:9 or 9:16. Other aspects are not applied." },
        references: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: "Attached pictures to send with this prompt. PNG, JPEG and WebP are sent as they are; SVG and GIF are drawn to PNG first.",
        },
      },
      required: ["id", "prompt", "filename"],
    },
  },
  {
    name: "cut_video",
    description:
      "Play one span of an existing MP4. start_sec defaults to 0. end_sec defaults to the end of the file. duration_sec is the length from start_sec. Does not choose a span, resize, or reorder.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        source: { type: Type.STRING, description: "Staged id or filename." },
        filename: { type: Type.STRING, description: "Output path, e.g. assets/cut.mp4" },
        start_sec: { type: Type.NUMBER, description: "Where the span starts in the source. Default 0." },
        end_sec: { type: Type.NUMBER, description: "Where the span stops in the source. Default the end of the file." },
        duration_sec: { type: Type.NUMBER, description: "Length of the span from start_sec." },
        audio: { type: Type.STRING, description: "keep (default) or mute." },
      },
      required: ["id", "source", "filename"],
    },
  },
  {
    name: "cut_audio",
    description:
      "Play one span of an existing audio file. start_sec defaults to 0. end_sec defaults to the end of the file. duration_sec is the length from start_sec. Does not choose a span or reorder.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        source: { type: Type.STRING, description: "Staged id or filename." },
        filename: { type: Type.STRING, description: "Output path, e.g. assets/cut.wav" },
        start_sec: { type: Type.NUMBER, description: "Where the span starts in the source. Default 0." },
        end_sec: { type: Type.NUMBER, description: "Where the span stops in the source. Default the end of the file." },
        duration_sec: { type: Type.NUMBER, description: "Length of the span from start_sec." },
      },
      required: ["id", "source", "filename"],
    },
  },
  {
    name: "fit_video",
    description:
      "Resize, pad, crop, or trim an existing MP4. Does not regenerate the picture. Width and height are rounded to even pixels. A shorter duration_sec keeps the start and stops. A longer one is not filled; the file stays the source. The platform does not repeat it. contain pads, cover crops, stretch scales. audio keep preserves source audio; mute strips it before encode.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        source: { type: Type.STRING, description: "Staged id or filename." },
        filename: { type: Type.STRING, description: "Output path, e.g. assets/spot.mp4" },
        width: { type: Type.NUMBER },
        height: { type: Type.NUMBER },
        aspect: { type: Type.STRING, description: "Used when width and height are omitted, e.g. 1:1 or 4:5." },
        duration_sec: { type: Type.NUMBER, description: "Output length. Shorter than the source keeps the start. Longer than the source is not filled." },
        fit: { type: Type.STRING, description: "contain, cover, or stretch. Default contain." },
        pad_color: { type: Type.STRING, description: "Hex color for contain padding, default 000000." },
        audio: {
          type: Type.STRING,
          description: "keep (default) preserves source audio when present; mute strips audio before encode.",
        },
      },
      required: ["id", "source", "filename"],
    },
  },
  {
    name: "join_videos",
    description:
      "Place existing MP4s one after another, in the order given. Each clip is padded to the first clip's frame size. Use this when the job is longer than one generate_video call. audio keep concatenates audio when every clip has it; mute strips audio.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        filename: { type: Type.STRING, description: "Output path, e.g. assets/full.mp4" },
        clips: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: "Staged ids or filenames, in play order.",
        },
        audio: {
          type: Type.STRING,
          description: "keep (default) or mute. Mixed audio across clips is rejected when keep.",
        },
      },
      required: ["id", "filename", "clips"],
    },
  },
  {
    name: "write_svg",
    description:
      "Register SVG markup you authored (no rasterization). Prefer for logos/icons that must stay crisp.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        svg: { type: Type.STRING, description: "Full SVG document." },
        filename: { type: Type.STRING, description: "e.g. assets/mark.svg" },
        embed: { type: Type.STRING, description: "path or data_uri" },
      },
      required: ["id", "svg", "filename"],
    },
  },
  {
    name: "write_html",
    description:
      "Register a full HTML document the brain authored (unchanged). Prefer when the page is large; then omit file contents in the JSON and match id/filename.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        id: { type: Type.STRING },
        html: { type: Type.STRING, description: "Full HTML document." },
        filename: { type: Type.STRING, description: "e.g. index.html or Site.html" },
        path: {
          type: Type.STRING,
          description: "Path inside the HTML package, default index.html",
        },
      },
      required: ["id", "html", "filename"],
    },
  },
];

export type StagedMedia = {
  id: string;
  format: HtmlMediaAsset["format"] | "html";
  filename: string;
  absPath: string;
  embed: "path" | "data_uri";
  mime: string;
  /** Set for png/svg when embed=data_uri or when caller needs inline. */
  dataUri?: string;
  /** Package-relative path for write_html (e.g. index.html). */
  htmlPath?: string;
};

function mimeFor(format: StagedMedia["format"]): string {
  if (format === "png") return "image/png";
  if (format === "svg") return "image/svg+xml";
  if (format === "mp4") return "video/mp4";
  if (format === "html") return "text/html; charset=utf-8";
  return "audio/wav";
}

function safeRel(rel: string): string {
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!norm || norm.includes("..")) throw new Error(`Unsafe media path: ${rel}`);
  return norm;
}

/** A second id must not replace another staged file that shares the same path. */
function claimRel(ctx: MediaToolContext, filename: string, id: string): string {
  let rel = safeRel(filename);
  const taken = (candidate: string) =>
    [...ctx.staged.values()].some((staged) => staged.id !== id && staged.absPath === path.join(ctx.stagingDir, candidate));
  if (!taken(rel)) return rel;
  const ext = path.extname(rel);
  const stem = ext ? rel.slice(0, -ext.length) : rel;
  const safeId = id.replace(/[^\w.-]+/g, "_").slice(0, 40) || "file";
  rel = `${stem}-${safeId}${ext}`;
  return taken(rel) ? `${stem}-${safeId}-${ctx.staged.size}${ext}` : rel;
}

async function generatePngBytes(
  prompt: string,
  references: Array<{ path: string; mime: string }> = [],
): Promise<Buffer> {
  const ai = new GoogleGenAI({ apiKey: requireGeminiKey() });
  const parts: Array<Record<string, unknown>> = [{ text: prompt.trim() }];
  for (const ref of references) {
    parts.push({ inlineData: { mimeType: ref.mime, data: fs.readFileSync(ref.path).toString("base64") } });
  }
  const owner = currentGeminiOwnerId();
  return withGeminiAdmission(
    "image",
    () =>
      withDeadline(
        (async () => {
          const result = await ai.models.generateContent({
            model: IMAGE_MODEL,
            contents: [{ role: "user", parts }],
            config: { responseModalities: ["IMAGE", "TEXT"] },
          });
          const finish = (result.candidates ?? [])
            .map((c) => (c as { finishReason?: string }).finishReason)
            .find((reason) => !!reason);
          for (const c of result.candidates ?? []) {
            for (const part of c.content?.parts ?? []) {
              const data = (part as { inlineData?: { data?: string } }).inlineData;
              if (data?.data) return Buffer.from(data.data, "base64");
            }
          }
          throw new Error(
            finish
              ? `generate_image: model returned no image bytes (${finish})`
              : "generate_image: model returned no image bytes",
          );
        })(),
        {
          timeoutMs: IMAGE_GEN_TIMEOUT_MS,
          label: "generate_image",
          signal: owner ? getRunSignal(owner) : undefined,
        },
      ),
  );
}

export type MediaToolContext = {
  stagingDir: string;
  staged: Map<string, StagedMedia>;
  referenceImagePaths?: string[];
  /** Basename → file path for references the brain names on a tool call. */
  filesByName?: Map<string, string>;
  /** When true, attach only the files the brain names. Do not add the rest. */
  namedReferencesOnly?: boolean;
  onStatus?: (msg: string) => void;
  /** Name used on the live status line. */
  brainLabel?: BrainLabel;
};

function toolStatus(ctx: MediaToolContext, detail: string): string {
  const who = ctx.brainLabel ?? "Brain";
  return `${who} tool ${detail}`;
}

function remember(ctx: MediaToolContext, staged: StagedMedia): void {
  ctx.staged.set(staged.id, staged);
  const base = path.basename(staged.filename).toLowerCase();
  if (base) ctx.filesByName?.set(base, staged.absPath);
}

function positiveInt(value: unknown, label: string, max: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > max) throw new Error(`${label} must be 1–${max}`);
  return n;
}

function fitMode(value: unknown): "contain" | "cover" | "stretch" {
  const mode = String(value ?? "contain").trim().toLowerCase();
  if (mode === "cover" || mode === "stretch") return mode;
  return "contain";
}

/** Brain/platform intent — never invent mute from probes alone. */
function audioMode(value: unknown): "keep" | "mute" {
  const mode = String(value ?? "keep").trim().toLowerCase();
  if (mode === "mute" || mode === "silent" || mode === "none" || mode === "strip") return "mute";
  return "keep";
}

function padColor(value: unknown, fallback: string): string {
  const hex = String(value ?? fallback).trim().replace(/^#/, "");
  if (/^[0-9A-Fa-f]{6}$/.test(hex)) return `0x${hex}`;
  return `0x${fallback}`;
}

function evenPixels(n: number): number {
  const even = n % 2 === 0 ? n : n + 1;
  return Math.min(7680, Math.max(2, even));
}

/**
 * The frame fit_video writes when the reply names a size, and the 16:9 frame it writes
 * when a fit runs without one. Both sides are even, which is what the encoder accepts.
 */
export function deliveryFrame(opts: {
  width?: number | null;
  height?: number | null;
  sourceWidth: number;
  sourceHeight: number;
  aspect?: string | null;
}): { width: number; height: number } {
  let width = Number(opts.width);
  let height = Number(opts.height);
  if (!(width > 0 && height > 0)) {
    const ratio = String(opts.aspect ?? "16:9").trim();
    const [aw, ah] = ratio.split(":").map((part) => Number(part));
    const longSide = Math.max(opts.sourceWidth || 1280, opts.sourceHeight || 720, 2);
    if (aw > 0 && ah > 0) {
      if (aw >= ah) {
        width = longSide;
        height = Math.round((longSide * ah) / aw);
      } else {
        height = longSide;
        width = Math.round((longSide * aw) / ah);
      }
    } else {
      width = opts.sourceWidth || 1280;
      height = opts.sourceHeight || 720;
    }
  }
  return { width: evenPixels(Math.round(width)), height: evenPixels(Math.round(height)) };
}

/**
 * Lengths to encode, in order. A finished duration shorter than the clips ends the
 * last one early and drops the rest. A longer duration does not add pictures.
 */
export function clipBudget(lengths: number[], durationSec: number | null | undefined): number[] {
  if (durationSec == null || !Number.isFinite(durationSec) || durationSec <= 0) return lengths;
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total <= durationSec + 0.05) return lengths;
  const out: number[] = [];
  let left = durationSec;
  for (const length of lengths) {
    if (left <= 0.01) break;
    const take = Math.min(length, left);
    out.push(take);
    left -= take;
  }
  return out;
}

/**
 * One clip, as the join would normalize it and as the fit would then frame it.
 * A single clip has no join. Returns null when nothing about the frame changes.
 */
export function finishedClipFilter(opts: {
  fps?: number | null;
  normalize?: { width: number; height: number } | null;
  fit?: { width: number; height: number; mode: "contain" | "cover" | "stretch"; pad: string } | null;
}): string | null {
  const parts: string[] = [];
  if (opts.fps != null && opts.fps > 0) parts.push(`fps=${opts.fps}`);
  if (opts.normalize && opts.normalize.width > 0 && opts.normalize.height > 0) {
    const { width, height } = opts.normalize;
    parts.push(
      `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x000000,setsar=1`,
    );
  }
  if (opts.fit) {
    parts.push(`${scaleFilter(opts.fit.width, opts.fit.height, opts.fit.mode, opts.fit.pad)},setsar=1`);
  }
  if (!parts.length) return null;
  parts.push("format=yuv420p", "setpts=PTS-STARTPTS");
  return parts.join(",");
}

function scaleFilter(width: number, height: number, fit: "contain" | "cover" | "stretch", color: string): string {
  if (fit === "stretch") return `scale=${width}:${height}`;
  if (fit === "cover") {
    return `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`;
  }
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=${color}`;
}

function sharpPadColor(value: string): { r: number; g: number; b: number; alpha: number } {
  const hex = String(value ?? "FFFFFF").trim().replace(/^#/, "").replace(/^0x/i, "");
  const body = /^[0-9A-Fa-f]{6}$/.test(hex) ? hex : "FFFFFF";
  const n = Number.parseInt(body, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, alpha: 1 };
}

/** ~100MP cap — refuse decompression bombs without cook-specific size heuristics. */
const SHARP_MAX_INPUT_PIXELS = 100_000_000;

/** Resize a still with sharp — avoids live ffmpeg hangs on cover fits. */
async function fitStillWithSharp(
  source: string,
  outPath: string,
  width: number,
  height: number,
  fit: "contain" | "cover" | "stretch",
  padColorHex: string,
): Promise<void> {
  const background = sharpPadColor(padColorHex);
  let pipeline = sharp(source, {
    failOn: "none",
    animated: false,
    limitInputPixels: SHARP_MAX_INPUT_PIXELS,
  }).rotate();
  if (fit === "cover") {
    pipeline = pipeline.resize(width, height, { fit: "cover", position: "centre" });
  } else if (fit === "stretch") {
    pipeline = pipeline.resize(width, height, { fit: "fill" });
  } else {
    pipeline = pipeline.resize(width, height, { fit: "contain", background });
  }
  const owner = currentGeminiOwnerId();
  await withDeadline(pipeline.png().toFile(outPath), {
    timeoutMs: FIT_IMAGE_TIMEOUT_MS,
    label: "fit_image",
    signal: owner ? getRunSignal(owner) : undefined,
  });
}

/** Keep the run ticker alive during long encodes without changing status. */
function withStatusHeartbeat<T>(
  ctx: MediaToolContext,
  label: string,
  work: Promise<T>,
  intervalMs = 15_000,
): Promise<T> {
  if (!ctx.onStatus) return work;
  const timer = setInterval(() => {
    ctx.onStatus?.(toolStatus(ctx, `${label} (still working)…`));
  }, intervalMs);
  return work.finally(() => clearInterval(timer));
}

/**
 * Build the join_videos filter_complex graph.
 * ffmpeg concat with audio expects interleaved pads per segment: [v0][a0][v1][a1]…
 * (not all videos then all audios — that yields "Media type mismatch" on live Omni joins).
 */
export function buildJoinVideosFilter(opts: {
  clipCount: number;
  width: number;
  height: number;
  fps: number;
  withAudio: boolean;
}): string {
  const { clipCount, width, height, fps, withAudio } = opts;
  const chains = Array.from({ length: clipCount }, (_, index) => {
    const video = `[${index}:v]fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0x000000,setsar=1,format=yuv420p[v${index}]`;
    const audio = withAudio
      ? `;[${index}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${index}]`
      : "";
    return video + audio;
  });
  const concatInputs = withAudio
    ? Array.from({ length: clipCount }, (_, index) => `[v${index}][a${index}]`).join("")
    : Array.from({ length: clipCount }, (_, index) => `[v${index}]`).join("");
  const concat = withAudio
    ? `${concatInputs}concat=n=${clipCount}:v=1:a=1[v][a]`
    : `${concatInputs}concat=n=${clipCount}:v=1:a=0[v]`;
  return `${chains.join(";")};${concat}`;
}

const FIT_IMAGE_TIMEOUT_MS = 60_000;
const FIT_VIDEO_TIMEOUT_MS = 3 * 60_000;
const JOIN_VIDEOS_TIMEOUT_MS = 10 * 60_000;
/** A finished file the reply names, up to an hour. The old 10-minute ceiling rejected a named 715s cut. */
const MAX_FIT_SEC = 60 * 60;

/** How much of a joined timeline to encode. Null means the whole timeline. */
export function joinEncodeSeconds(totalSec: number, asked: unknown): number | null {
  const duration = typeof asked === "number" ? asked : Number(asked);
  if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_FIT_SEC) return null;
  return totalSec > duration + 0.05 ? duration : null;
}

/**
 * The span of one clip the reply named. Null means the whole file: no start, and no
 * end or length. The platform does not pick a span.
 */
export function clipSpan(opts: {
  startSec?: number | null;
  endSec?: number | null;
  durationSec?: number | null;
  sourceDuration?: number | null;
}): { start: number; length: number | null } | null {
  const start = opts.startSec == null ? 0 : opts.startSec;
  const end = opts.endSec == null ? null : opts.endSec;
  const duration = opts.durationSec == null ? null : opts.durationSec;
  if (!Number.isFinite(start) || start < 0) throw new Error("start_sec must be 0 or greater");
  if (end != null && (!Number.isFinite(end) || end <= start)) throw new Error("end_sec must be after start_sec");
  if (duration != null && (!Number.isFinite(duration) || duration <= 0)) throw new Error("duration_sec must be greater than 0");
  if (end != null && duration != null && Math.abs(end - start - duration) > 0.05) {
    throw new Error("end_sec and duration_sec name different lengths");
  }
  let length = duration != null ? duration : end != null ? end - start : null;
  let startClamped = start;
  const source = opts.sourceDuration;
  if (source != null && Number.isFinite(source) && source > 0) {
    // Brain replies sometimes name a start past the probed duration (e.g. a
    // full-bleed end-card clip). Soft-clamp into the file instead of failing the cook.
    if (startClamped >= source - 0.01) {
      const want = length != null && length > 0 ? Math.min(length, source) : Math.min(1, source);
      const next = Math.max(0, source - want);
      recordPlatformNote(
        `start_sec ${startClamped} was past the ${source.toFixed(2)}s source; the cut starts at ${next.toFixed(2)}s instead.`,
      );
      startClamped = next;
    }
    if (length != null && startClamped + length > source + 0.05) {
      const nextLen = Math.max(0.05, source - startClamped);
      recordPlatformNote(
        `The cut ran past the ${source.toFixed(2)}s source; its length was shortened to ${nextLen.toFixed(2)}s.`,
      );
      length = nextLen;
    }
    if (startClamped <= 0.01 && (length == null || length >= source - 0.05)) return null;
    return { start: startClamped, length };
  } else if (startClamped <= 0 && length == null) {
    return null;
  }
  return { start: startClamped, length };
}
const PROBE_TIMEOUT_MS = 30_000;

/** Treat as motion when probe reports meaningful duration — not by file extension. */
function sourceNeedsFrameExtract(probe: { width: number; height: number; duration: number | null }): boolean {
  return (probe.duration ?? 0) > 0.2;
}

async function ffmpeg(args: string[], timeoutMs = FIT_VIDEO_TIMEOUT_MS): Promise<void> {
  const owner = currentGeminiOwnerId();
  const signal = owner ? getRunSignal(owner) : undefined;
  try {
    await withFfSlot(() => withDeadline(
      execFileAsync("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...args], {
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        signal,
      }),
      { timeoutMs: timeoutMs + 5_000, label: "ffmpeg", signal },
    ));
  } catch (err) {
    if (err instanceof PlatformFaultError) throw err;
    const execErr = err as { message?: string; stderr?: string | Buffer; killed?: boolean; code?: string | number };
    if (execErr.killed || execErr.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new PlatformFaultError(`ffmpeg timed out or overflowed after ${Math.round(timeoutMs / 1000)}s`);
    }
    const stderr = typeof execErr.stderr === "string" ? execErr.stderr : execErr.stderr?.toString?.() ?? "";
    const timedOut = /TIMEDOUT|timeout/i.test(execErr.message ?? "") || /SIGKILL|killed/i.test(stderr);
    if (timedOut) throw new PlatformFaultError(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`);
    const aborted = /AbortError|aborted/i.test(execErr.message ?? "");
    if (aborted) throw new PlatformFaultError("ffmpeg aborted");
    const tail = stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-8)
      .join(" | ");
    const msg = execErr.message ?? String(err);
    throw new Error(`ffmpeg failed: ${(tail || msg).slice(-800)}`);
  }
}

/** Write to a temp file so ffmpeg can read and replace the same path. */
async function ffmpegOut(outPath: string, args: string[], timeoutMs = FIT_VIDEO_TIMEOUT_MS): Promise<void> {
  const tmp = path.join(path.dirname(outPath), `.${process.pid}.${path.basename(outPath)}`);
  try {
    await ffmpeg([...args, tmp], timeoutMs);
    try {
      fs.renameSync(tmp, outPath);
    } catch (err) {
      // Docker/S3 scratch can be cross-device — rename fails with EXDEV.
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EXDEV") throw err;
      fs.copyFileSync(tmp, outPath);
      fs.rmSync(tmp, { force: true });
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

async function probeSource(abs: string): Promise<Awaited<ReturnType<typeof probeFile>>> {
  try {
    return await withFfSlot(() => Promise.race([
      probeFile(abs),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`ffprobe timed out after ${PROBE_TIMEOUT_MS / 1000}s`)), PROBE_TIMEOUT_MS);
      }),
    ]));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`cannot probe source: ${message.slice(0, 400)}`);
  }
}

function lookupNamed(ctx: MediaToolContext, name: string): string | undefined {
  const norm = name.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (!norm) return undefined;
  const direct = ctx.filesByName?.get(norm);
  if (direct && fs.existsSync(direct)) return direct;
  const base = norm.split("/").pop();
  if (!base) return undefined;
  const hit = ctx.filesByName?.get(base);
  if (hit && fs.existsSync(hit)) return hit;
  return undefined;
}

function resolveSource(ctx: MediaToolContext, token: string): string {
  const raw = token.trim();
  if (!raw) throw new Error("source required");
  const byId = ctx.staged.get(raw);
  if (byId && fs.existsSync(byId.absPath)) return byId.absPath;
  const named = lookupNamed(ctx, raw);
  if (named) return named;
  const base = raw.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
  if (base) {
    for (const staged of ctx.staged.values()) {
      const stagedBase = path.basename(staged.filename).toLowerCase();
      if (stagedBase === base && fs.existsSync(staged.absPath)) return staged.absPath;
    }
  }
  if (path.isAbsolute(raw) && fs.existsSync(raw)) return raw;
  throw new Error(`source not found: ${raw}`);
}

function namedRefs(args: Record<string, unknown>, ctx: MediaToolContext): string[] {
  const raw = args.references ?? args.reference_files;
  const wanted = Array.isArray(raw) ? raw.map((v) => String(v)) : [];
  if (!wanted.length) {
    return ctx.namedReferencesOnly ? [] : (ctx.referenceImagePaths ?? []);
  }
  const out: string[] = [];
  for (const name of wanted) {
    const hit = lookupNamed(ctx, name);
    if (hit) out.push(hit);
  }
  return out;
}

export async function executeMediaTool(
  name: string,
  args: Record<string, unknown>,
  ctx: MediaToolContext,
): Promise<Record<string, unknown>> {
  fs.mkdirSync(ctx.stagingDir, { recursive: true });
  const id = String(args.id ?? "").trim();
  if (!id) throw new Error(`${name}: id required`);

  if (name === "generate_image") {
    const filename = claimRel(ctx, String(args.filename ?? `assets/${id}.png`), id);
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) throw new Error("generate_image: prompt required");
    const embed = String(args.embed ?? "path") === "data_uri" ? "data_uri" : "path";
    ctx.onStatus?.(toolStatus(ctx, `generate_image (${id})…`));
    const buf = await generatePngBytes(prompt, await asGeneratorPictures(namedRefs(args, ctx), ctx.stagingDir));
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, buf);
    const dataUri = `data:image/png;base64,${buf.toString("base64")}`;
    const staged: StagedMedia = {
      id,
      format: "png",
      filename,
      absPath,
      embed,
      mime: "image/png",
      dataUri,
    };
    remember(ctx, staged);
    const probed = await probeFile(absPath).catch(() => null);
    const askedW = Number(args.width);
    const askedH = Number(args.height);
    const sized = Number.isFinite(askedW) && askedW > 0 && Number.isFinite(askedH) && askedH > 0;
    return {
      ok: true,
      id,
      filename,
      mime: "image/png",
      embed,
      bytes: buf.length,
      width: probed?.width || null,
      height: probed?.height || null,
      placeholder: `{{asset:${id}}}`,
      data_uri_available: true,
      limit: sized
        ? "generate_image did not apply width or height. Call fit_image with this id for the exact pixels."
        : "Pixel size was chosen by the image model. Call fit_image with this id when the job names a size.",
      hint:
        embed === "data_uri"
          ? `Use {{asset:${id}}} — platform will inline as data URI.`
          : `Use src="{{asset:${id}}}" or src="${filename}".`,
    };
  }

  if (name === "fit_image") {
    const filename = claimRel(ctx, String(args.filename ?? `assets/${id}.png`), id);
    const width = positiveInt(args.width, "width", 8000);
    const height = positiveInt(args.height, "height", 8000);
    const fit = fitMode(args.fit);
    const source = resolveSource(ctx, String(args.source ?? args.source_id ?? ""));
    const sourceStat = fs.statSync(source);
    if (sourceStat.size < 32) throw new Error(`fit_image: source is empty (${path.basename(source)})`);
    ctx.onStatus?.(toolStatus(ctx, `fit_image (${id}, ${width}x${height} ${fit})…`));
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    // Classify by probe (not extension): stills → sharp; motion → one frame then sharp.
    const sourceProbe = await probeSource(source);
    if (!(sourceProbe.width > 0 && sourceProbe.height > 0)) {
      throw new Error(`fit_image: source has no video/image frame (${path.basename(source)})`);
    }
    let stillPath = source;
    let tmpFrame: string | null = null;
    try {
      if (sourceNeedsFrameExtract(sourceProbe)) {
        tmpFrame = path.join(ctx.stagingDir, `.${process.pid}.${id}.frame.png`);
        await ffmpegOut(
          tmpFrame,
          ["-ss", "0", "-t", "1", "-i", source, "-frames:v", "1", "-an"],
          FIT_IMAGE_TIMEOUT_MS,
        );
        stillPath = tmpFrame;
      }
      await withStatusHeartbeat(
        ctx,
        `fit_image (${id})`,
        fitStillWithSharp(stillPath, absPath, width, height, fit, String(args.pad_color ?? "FFFFFF")),
      );
    } finally {
      if (tmpFrame) fs.rmSync(tmpFrame, { force: true });
    }
    const buf = fs.readFileSync(absPath);
    const meta = await sharp(absPath).metadata();
    remember(ctx, {
      id,
      format: "png",
      filename,
      absPath,
      embed: "path",
      mime: "image/png",
      dataUri: `data:image/png;base64,${buf.toString("base64")}`,
    });
    return {
      ok: true,
      id,
      filename,
      mime: "image/png",
      width: meta.width ?? width,
      height: meta.height ?? height,
      fit,
      bytes: buf.length,
    };
  }

  if (name === "write_svg") {
    const filename = claimRel(ctx, String(args.filename ?? `assets/${id}.svg`), id);
    const svg = String(args.svg ?? "").trim();
    if (!svg) throw new Error("write_svg: svg required");
    if (isStagedMarkupNote(svg)) {
      throw new Error("write_svg: svg is the staging note, not the document");
    }
    const embed = String(args.embed ?? "path") === "data_uri" ? "data_uri" : "path";
    ctx.onStatus?.(toolStatus(ctx, `write_svg (${id})…`));
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, svg, "utf8");
    const dataUri = `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
    remember(ctx, {
      id,
      format: "svg",
      filename,
      absPath,
      embed,
      mime: "image/svg+xml",
      dataUri,
    });
    return {
      ok: true,
      id,
      filename,
      mime: "image/svg+xml",
      embed,
      placeholder: `{{asset:${id}}}`,
      hint: `Use {{asset:${id}}} in HTML (path or data URI per embed).`,
    };
  }

  if (name === "write_html") {
    const filename = claimRel(ctx, String(args.filename ?? `${id}.html`), id);
    const html = String(args.html ?? "").trim();
    if (!html) throw new Error("write_html: html required");
    if (isStagedMarkupNote(html)) {
      throw new Error("write_html: html is the staging note, not the document");
    }
    const htmlPath = safeRel(String(args.path ?? "index.html").trim() || "index.html");
    ctx.onStatus?.(toolStatus(ctx, `write_html (${id})…`));
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, html, "utf8");
    remember(ctx, {
      id,
      format: "html",
      filename,
      absPath,
      embed: "path",
      mime: "text/html; charset=utf-8",
      htmlPath,
    });
    return {
      ok: true,
      id,
      filename,
      path: htmlPath,
      mime: "text/html; charset=utf-8",
      hint: `In the JSON use kind "html" with the same id and filename; omit files content (or leave files empty).`,
    };
  }

  if (name === "generate_video") {
    const filename = claimRel(ctx, String(args.filename ?? `assets/${id}.mp4`), id);
    const prompt = String(args.prompt ?? "").trim();
    if (!prompt) throw new Error("generate_video: prompt required");
    const askedDuration = Number(args.duration_sec);
    const duration = Math.min(10, Math.max(3, Number.isFinite(askedDuration) && askedDuration > 0 ? askedDuration : 5));
    const askedAspect = String(args.aspect ?? "16:9");
    const aspect = askedAspect === "9:16" ? "9:16" : "16:9";
    ctx.onStatus?.(toolStatus(ctx, `generate_video (${id}, ${duration}s)…`));
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    // Retry recovery: reuse a finished slot (local or bucket) instead of re-billing Omni.
    const usableExisting = async (): Promise<boolean> => {
      if (fs.existsSync(absPath) && fs.statSync(absPath).size > 50_000) return true;
      try {
        const { ensureAbsRunFile } = await import("../pipeline/storage");
        await ensureAbsRunFile(absPath);
      } catch {
        return false;
      }
      return fs.existsSync(absPath) && fs.statSync(absPath).size > 50_000;
    };
    if (!(await usableExisting())) {
      await generateOmniVideo({
        prompt,
        outPath: absPath,
        duration,
        aspectRatio: aspect,
        brainOwnedPrompt: true,
        referenceImagePaths: (await asGeneratorPictures(namedRefs(args, ctx), ctx.stagingDir)).map((pic) => pic.path),
        onStatus: ctx.onStatus,
      });
    } else {
      ctx.onStatus?.(toolStatus(ctx, `generate_video (${id}) reused existing clip…`));
    }
    remember(ctx, {
      id,
      format: "mp4",
      filename,
      absPath,
      embed: "path",
      mime: "video/mp4",
    });
    return {
      ok: true,
      id,
      filename,
      mime: "video/mp4",
      embed: "path",
      duration_sec: duration,
      aspect,
      requested_duration_sec: Number.isFinite(askedDuration) ? askedDuration : null,
      requested_aspect: askedAspect,
      limit:
        "generate_video only made a 3–10s clip at 16:9 or 9:16. Call fit_video to resize or trim this id. Call join_videos to put clips in order.",
      placeholder: `{{asset:${id}}}`,
      hint: `Use <video src="{{asset:${id}}}" controls autoplay muted loop></video>`,
    };
  }

  if (name === "cut_video") {
    const filename = claimRel(ctx, String(args.filename ?? `assets/${id}.mp4`), id);
    const source = resolveSource(ctx, String(args.source ?? args.source_id ?? ""));
    const probed = await probeSource(source);
    const span = clipSpan({
      startSec: args.start_sec == null || args.start_sec === "" ? null : Number(args.start_sec),
      endSec: args.end_sec == null || args.end_sec === "" ? null : Number(args.end_sec),
      durationSec: args.duration_sec == null || args.duration_sec === "" ? null : Number(args.duration_sec),
      sourceDuration: probed.duration,
    });
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    if (!span) {
      if (path.resolve(source) !== path.resolve(absPath)) fs.copyFileSync(source, absPath);
    } else {
      const length = span.length ?? Math.max(0.05, (probed.duration ?? span.start) - span.start);
      const audio = audioMode(args.audio);
      const keepAudio = audio === "keep" && probed.hasAudio;
      ctx.onStatus?.(toolStatus(ctx, `cut_video (${id}, ${span.start.toFixed(2)}s + ${length.toFixed(2)}s)…`));
      // -ss before -i seeks to the previous keyframe and, while re-encoding, discards up to the named start. The span stays the one named.
      const cutTimeoutMs = Math.min(MAX_FIT_SEC * 1000, encodeBudgetMs(length, FIT_VIDEO_TIMEOUT_MS, 30 * 60_000));
      await withStatusHeartbeat(
        ctx,
        `cut_video (${id})`,
        ffmpegOut(
          absPath,
          [
            "-threads",
            "2",
            "-ss",
            span.start.toFixed(3),
            "-i",
            source,
            "-t",
            length.toFixed(3),
            ...x264DeliveryArgs(),
            ...(keepAudio ? ["-c:a", "aac"] : ["-an"]),
          ],
          cutTimeoutMs,
        ),
      );
    }
    const out = await probeSource(absPath);
    remember(ctx, { id, format: "mp4", filename, absPath, embed: "path", mime: "video/mp4" });
    return {
      ok: true,
      id,
      filename,
      mime: "video/mp4",
      width: out.width,
      height: out.height,
      duration_sec: out.duration,
      has_audio: out.hasAudio,
      bytes: fs.statSync(absPath).size,
    };
  }

  if (name === "cut_audio") {
    const filename = claimRel(ctx, String(args.filename ?? `assets/${id}.wav`), id);
    const source = resolveSource(ctx, String(args.source ?? args.source_id ?? ""));
    const probed = await probeSource(source);
    if (!probed.hasAudio) throw new Error("the file has no audio");
    const span = clipSpan({
      startSec: args.start_sec == null || args.start_sec === "" ? null : Number(args.start_sec),
      endSec: args.end_sec == null || args.end_sec === "" ? null : Number(args.end_sec),
      durationSec: args.duration_sec == null || args.duration_sec === "" ? null : Number(args.duration_sec),
      sourceDuration: probed.duration,
    });
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    if (!span) {
      if (path.resolve(source) !== path.resolve(absPath)) fs.copyFileSync(source, absPath);
    } else {
      const length = span.length ?? Math.max(0.05, (probed.duration ?? span.start) - span.start);
      ctx.onStatus?.(toolStatus(ctx, `cut_audio (${id}, ${span.start.toFixed(2)}s + ${length.toFixed(2)}s)…`));
      const cutTimeoutMs = Math.min(MAX_FIT_SEC * 1000, Math.max(FIT_VIDEO_TIMEOUT_MS, Math.ceil(length * 8) * 1000));
      await withStatusHeartbeat(
        ctx,
        `cut_audio (${id})`,
        ffmpegOut(
          absPath,
          ["-ss", span.start.toFixed(3), "-i", source, "-t", length.toFixed(3), "-vn", "-c:a", "pcm_s16le"],
          cutTimeoutMs,
        ),
      );
    }
    const out = await probeSource(absPath);
    remember(ctx, { id, format: "wav", filename, absPath, embed: "path", mime: "audio/wav" });
    return {
      ok: true,
      id,
      filename,
      mime: "audio/wav",
      duration_sec: out.duration,
      has_audio: out.hasAudio,
      bytes: fs.statSync(absPath).size,
    };
  }

  if (name === "fit_video") {
    const filename = claimRel(ctx, String(args.filename ?? `assets/${id}.mp4`), id);
    const source = resolveSource(ctx, String(args.source ?? args.source_id ?? ""));
    const probedIn = await probeSource(source);
    const fit = fitMode(args.fit);
    const frame = deliveryFrame({
      width: Number(args.width),
      height: Number(args.height),
      sourceWidth: probedIn.width,
      sourceHeight: probedIn.height,
      aspect: args.aspect == null ? "16:9" : String(args.aspect),
    });
    const outW = frame.width;
    const outH = frame.height;
    const duration = args.duration_sec == null || args.duration_sec === "" ? null : Number(args.duration_sec);
    if (duration != null && (!Number.isFinite(duration) || duration <= 0 || duration > MAX_FIT_SEC)) {
      throw new Error(`duration_sec must be between 0 and ${MAX_FIT_SEC}`);
    }
    const audio = audioMode(args.audio);
    const keepAudio = audio === "keep" && probedIn.hasAudio;
    ctx.onStatus?.(toolStatus(ctx, `fit_video (${id}, ${outW}x${outH}, audio ${audio})…`));
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const sourceDur = probedIn.duration ?? 0;
    // A longer asked length would have to invent frames. The file stays the picture that exists.
    const longer = duration != null && sourceDur > 0 && duration > sourceDur + 0.05;
    const cap = longer ? null : duration;
    const resizeNeeded =
      outW !== evenPixels(probedIn.width || outW) ||
      outH !== evenPixels(probedIn.height || outH) ||
      cap != null;
    const argsFfmpeg = [
      "-i",
      source,
      ...(resizeNeeded
        ? ["-vf", `${scaleFilter(outW, outH, fit, padColor(args.pad_color, "000000"))},setsar=1`]
        : []),
      ...(cap != null ? ["-t", cap.toFixed(3)] : []),
      ...(resizeNeeded ? x264DeliveryArgs() : ["-c:v", "copy"]),
      ...(keepAudio ? ["-c:a", resizeNeeded ? "aac" : "copy"] : ["-an"]),
    ];
    const fitTimeoutMs = Math.min(MAX_FIT_SEC * 1000, encodeBudgetMs(cap ?? sourceDur, FIT_VIDEO_TIMEOUT_MS, 50 * 60_000));
    await withStatusHeartbeat(
      ctx,
      `fit_video (${id})`,
      ffmpegOut(absPath, argsFfmpeg, fitTimeoutMs),
    );
    const probed = await probeSource(absPath);
    remember(ctx, { id, format: "mp4", filename, absPath, embed: "path", mime: "video/mp4" });
    return {
      ok: true,
      id,
      filename,
      mime: "video/mp4",
      width: probed.width,
      height: probed.height,
      duration_sec: probed.duration,
      fit,
      audio,
      has_audio: probed.hasAudio,
      bytes: fs.statSync(absPath).size,
    };
  }

  if (name === "join_videos") {
    const clips = Array.isArray(args.clips) ? args.clips.map((clip) => String(clip)) : [];
    if (clips.length < 2) throw new Error("join_videos needs at least 2 clips");
    // One graph of a dozen 4K decoders is killed before it finishes. Four at a time is the same join.
    if (clips.length > 4) {
      const parts: string[] = [];
      const stem = id.replace(/[^\w.-]+/g, "_").slice(0, 40) || "join";
      for (let i = 0; i < clips.length; i += 4) {
        const batch = clips.slice(i, i + 4);
        if (batch.length === 1) {
          parts.push(batch[0]!);
          continue;
        }
        const partId = `${stem}-n${clips.length}-at${i}`;
        await executeMediaTool(
          "join_videos",
          { id: partId, clips: batch, filename: `slots/${partId}.mp4`, audio: args.audio },
          ctx,
        );
        parts.push(partId);
      }
      return executeMediaTool(
        "join_videos",
        { id, clips: parts, filename: args.filename, audio: args.audio, duration_sec: args.duration_sec },
        ctx,
      );
    }
    const filename = claimRel(ctx, String(args.filename ?? `assets/${id}.mp4`), id);
    const sources = clips.map((clip) => resolveSource(ctx, clip));
    const first = await probeSource(sources[0]!);
    const outW = evenPixels(first.width || 1280);
    const outH = evenPixels(first.height || 720);
    // Normalize fps — concat fails when Omni (often 24) meets plate footage (often 25).
    const fps = first.fps && first.fps > 0 ? Math.round(first.fps * 1000) / 1000 : 24;
    const probes = await Promise.all(sources.map((src) => probeSource(src)));
    const totalSec = probes.reduce((sum, probe) => sum + (probe.duration && probe.duration > 0 ? probe.duration : 10), 0);
    // The finished length is applied here. Encoding every full camera and trimming afterwards repeats the same footage for nothing.
    const stopAt = joinEncodeSeconds(totalSec, args.duration_sec);
    const joinTimeoutMs = Math.min(50 * 60_000, encodeBudgetMs(stopAt ?? totalSec, JOIN_VIDEOS_TIMEOUT_MS, 50 * 60_000));
    const audio = audioMode(args.audio);
    const audioCount = probes.filter((probe) => probe.hasAudio).length;
    let withAudio = false;
    if (audio === "mute") {
      withAudio = false;
    } else if (audioCount > 0 && audioCount < probes.length) {
      throw new Error(
        `join_videos: audio keep requires every clip to have audio, or none — got ${audioCount}/${probes.length}. Set audio to mute to strip, or give every clip audio.`,
      );
    } else {
      withAudio = audioCount === probes.length && audioCount > 0;
    }
    ctx.onStatus?.(toolStatus(ctx, `join_videos (${id}, ${clips.length} clips, audio ${audio})…`));
    const absPath = path.join(ctx.stagingDir, filename);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const filterComplex = buildJoinVideosFilter({
      clipCount: sources.length,
      width: outW,
      height: outH,
      fps,
      withAudio,
    });
    await withStatusHeartbeat(
      ctx,
      `join_videos (${id})`,
      ffmpegOut(
        absPath,
        [
          ...sources.flatMap((src) => ["-i", src]),
          "-filter_complex",
          filterComplex,
          "-map",
          "[v]",
          ...(withAudio ? ["-map", "[a]", "-c:a", "aac", "-ar", "48000", "-ac", "2"] : ["-an"]),
          ...x264DeliveryArgs(),
          "-r",
          String(fps),
          ...(stopAt != null ? ["-t", stopAt.toFixed(3)] : []),
        ],
        joinTimeoutMs,
      ),
    );
    const probed = await probeSource(absPath);
    remember(ctx, { id, format: "mp4", filename, absPath, embed: "path", mime: "video/mp4" });
    return {
      ok: true,
      id,
      filename,
      mime: "video/mp4",
      width: probed.width,
      height: probed.height,
      duration_sec: probed.duration,
      clips: clips.length,
      audio,
      has_audio: probed.hasAudio,
      bytes: fs.statSync(absPath).size,
    };
  }

  throw new Error(`Unknown media tool: ${name}`);
}

export type TimelineSpan = {
  startSec?: number | null;
  endSec?: number | null;
  durationSec?: number | null;
};

function concatScript(files: string[]): string {
  const quote = (file: string) => file.replace(/\\/g, "/").replace(/'/g, "'\\''");
  return ["ffconcat version 1.0", ...files.map((file) => `file '${quote(file)}'`)].join("\n");
}

/**
 * Build one video from the reply's clips.
 * Each clip is encoded once, at the frame the join and the fit would have reached,
 * and the pieces are copied together. Encoding the camera files at source size and
 * then again for the join does not finish on the worker.
 */
export async function assembleTimeline(
  ctx: MediaToolContext,
  opts: {
    id: string;
    sources: string[];
    spans: TimelineSpan[];
    width?: number | null;
    height?: number | null;
    durationSec?: number | null;
    fit?: unknown;
    padColor?: unknown;
    audio: "keep" | "mute";
    frame: "join" | "fit";
  },
): Promise<{ absPath: string; duration: number | null; note?: string }> {
  if (!opts.sources.length) throw new Error("a video needs clips");
  const probes: Probe[] = [];
  for (const source of opts.sources) probes.push(await probeSource(source));
  const audioCount = probes.filter((probe) => probe.hasAudio).length;
  // Keep means keep the audio a clip has. A clip with none stays silent. A reply that
  // is already written cannot answer the join tool's "make them match" error.
  const withAudio = opts.audio !== "mute" && audioCount > 0;
  const first = probes[0]!;
  const refW = evenPixels(first.width || 1280);
  const refH = evenPixels(first.height || 720);
  const fps = first.fps && first.fps > 0 ? Math.round(first.fps * 1000) / 1000 : 24;
  const many = opts.sources.length > 1;
  const fitted =
    opts.frame === "fit"
      ? deliveryFrame({ width: opts.width, height: opts.height, sourceWidth: refW, sourceHeight: refH })
      : { width: refW, height: refH };
  const mode = fitMode(opts.fit);
  const pad = padColor(opts.padColor, "000000");
  const resolved = opts.sources.map((source, index) => {
    const probe = probes[index]!;
    const asked = opts.spans[index] ?? {};
    const span = clipSpan({
      startSec: asked.startSec,
      endSec: asked.endSec,
      durationSec: asked.durationSec,
      sourceDuration: probe.duration,
    });
    const start = span?.start ?? 0;
    const length = span?.length ?? (probe.duration != null && probe.duration > start ? probe.duration - start : null);
    if (length == null || !(length > 0)) throw new Error("the clip has no duration");
    return { source, start, length, probe };
  });
  const budget = clipBudget(
    resolved.map((piece) => piece.length),
    opts.durationSec,
  );
  const pieces = budget.map((length, index) => ({ ...resolved[index]!, length }));
  const dir = path.join(ctx.stagingDir, "slots");
  fs.mkdirSync(dir, { recursive: true });
  const stem = opts.id.replace(/[^\w.-]+/g, "_").slice(0, 40) || "film";
  const encoded = new Array<string>(pieces.length);
  let cursor = 0;
  const encodeOne = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= pieces.length) return;
      const piece = pieces[index]!;
      const dest = path.join(dir, `${stem}-p${index + 1}.mp4`);
      const sourceW = evenPixels(piece.probe.width || fitted.width);
      const sourceH = evenPixels(piece.probe.height || fitted.height);
      const baseW = many ? refW : sourceW;
      const baseH = many ? refH : sourceH;
      const filter = finishedClipFilter({
        fps: many ? fps : null,
        normalize: many ? { width: refW, height: refH } : null,
        fit:
          fitted.width !== baseW || fitted.height !== baseH
            ? { width: fitted.width, height: fitted.height, mode, pad }
            : null,
      });
      const whole =
        piece.start <= 0.01 &&
        piece.probe.duration != null &&
        piece.length >= piece.probe.duration - 0.05;
      ctx.onStatus?.(toolStatus(ctx, `placing clip ${index + 1}/${pieces.length}…`));
      const timeoutMs = encodeBudgetMs(piece.length, FIT_VIDEO_TIMEOUT_MS, 20 * 60_000);
      const silence = withAudio && !piece.probe.hasAudio;
      if (!filter && whole && pieces.length === 1 && !silence && (withAudio || !piece.probe.hasAudio)) {
        encoded[index] = piece.source;
        continue;
      }
      await withStatusHeartbeat(
        ctx,
        `placing clip ${index + 1}/${pieces.length}`,
        ffmpegOut(
          dest,
          [
            "-threads",
            "2",
            "-filter_threads",
            "2",
            "-ss",
            piece.start.toFixed(3),
            "-i",
            piece.source,
            ...(silence ? ["-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000"] : []),
            "-t",
            piece.length.toFixed(3),
            ...(filter ? ["-vf", filter] : []),
            ...(silence ? ["-map", "0:v", "-map", "1:a"] : []),
            ...(withAudio && piece.probe.hasAudio ? ["-af", "apad"] : []),
            ...x264DeliveryArgs(),
            ...(many ? ["-r", String(fps), "-video_track_timescale", "90000"] : []),
            ...(withAudio ? ["-c:a", "aac", "-ar", "48000", "-ac", "2"] : ["-an"]),
          ],
          timeoutMs,
        ),
      );
      encoded[index] = dest;
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, pieces.length) }, () => encodeOne()));
  const absPath = path.join(dir, `${stem}.mp4`);
  if (encoded.length === 1) {
    const only = encoded[0]!;
    if (path.resolve(only) !== path.resolve(absPath)) {
      if (only.endsWith(`${stem}-p1.mp4`)) fs.renameSync(only, absPath);
      else fs.copyFileSync(only, absPath);
    }
  } else {
    const list = path.join(dir, `${stem}.txt`);
    fs.writeFileSync(list, concatScript(encoded));
    try {
      await ffmpegOut(
        absPath,
        ["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart"],
        encodeBudgetMs(budget.reduce((sum, length) => sum + length, 0), 60_000, 10 * 60_000),
      );
    } finally {
      fs.rmSync(list, { force: true });
      for (const file of encoded) fs.rmSync(file, { force: true });
    }
  }
  const probed = await probeSource(absPath);
  const silent = pieces.filter((piece) => !piece.probe.hasAudio).length;
  const heard = pieces.length - silent;
  const note =
    withAudio && silent > 0 && heard > 0
      ? `${silent} of ${pieces.length} clips had no audio. Those spans stay silent. The ${heard === 1 ? "clip that had audio is" : "clips that had audio are"} kept.`
      : undefined;
  return { absPath, duration: probed.duration, note };
}

/** Materialize declarative plan assets (when the brain listed them without calling tools). */
export async function materializePlanAssets(
  assets: HtmlMediaAsset[],
  ctx: MediaToolContext,
): Promise<StagedMedia[]> {
  const out: StagedMedia[] = [];
  for (const asset of assets) {
    if (ctx.staged.has(asset.id)) {
      out.push(ctx.staged.get(asset.id)!);
      continue;
    }
    if (asset.format === "png") {
      await executeMediaTool(
        "generate_image",
        {
          id: asset.id,
          prompt: asset.prompt,
          filename: asset.filename,
          width: asset.width,
          height: asset.height,
          embed: asset.embed,
        },
        ctx,
      );
    } else if (asset.format === "svg") {
      await executeMediaTool(
        "write_svg",
        { id: asset.id, svg: asset.svg, filename: asset.filename, embed: asset.embed },
        ctx,
      );
    } else if (asset.format === "mp4") {
      await executeMediaTool(
        "generate_video",
        {
          id: asset.id,
          prompt: asset.prompt,
          filename: asset.filename,
          duration_sec: asset.duration_sec,
        },
        ctx,
      );
    } else {
      // wav deferred — treat as missing
      throw new Error(`HTML asset format ${asset.format} not supported yet (use png/svg/mp4)`);
    }
    out.push(ctx.staged.get(asset.id)!);
  }
  return out;
}

/** Rewrite {{asset:id}} placeholders using staged media (path or data URI). */
export function rewriteAssetPlaceholders(content: string, staged: Iterable<StagedMedia>): string {
  let out = content;
  for (const m of staged) {
    const token = `{{asset:${m.id}}}`;
    const replacement =
      m.embed === "data_uri" && m.dataUri && (m.format === "png" || m.format === "svg")
        ? m.dataUri
        : m.filename.replace(/\\/g, "/");
    out = out.split(token).join(replacement);
  }
  return out;
}

export { mimeFor };
