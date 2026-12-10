/**
 * Burn what the reply names onto footage that already exists.
 * The picture underneath is the placed or generated video. This only composites.
 */
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { expandInlineFiles } from "./inlineFiles";
import { convertImage } from "./mediaFormat";
import { prepareFonts, substitutionNote } from "./fontFetch";
import { recordPlatformNote } from "./platformNotes";
import { probeFile } from "./stitch";
import { encodeBudgetMs, x264DeliveryArgs } from "./videoEncode";

const execFileAsync = promisify(execFile);

export type VideoBurn = {
  start?: number;
  end?: number;
  text?: string;
  svg?: string;
  file?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  size?: number;
  bold?: boolean;
  color?: string;
  align?: "left" | "center" | "right";
  font?: string;
};

export async function burnOntoFootage(opts: {
  footage: string;
  burns: VideoBurn[];
  dest: string;
  filename: string;
  filesByName?: Map<string, string>;
}): Promise<void> {
  const probe = await probeFile(opts.footage);
  const frameW = probe.width || 0;
  const frameH = probe.height || 0;
  const duration = probe.duration ?? 0;
  if (!(frameW > 0 && frameH > 0) || !(duration > 0)) {
    throw new Error(`${opts.filename}: the footage has no picture to burn onto`);
  }
  // Per-deliverable burn scratch — parallel builds must not share seg-*.png paths.
  const dir = path.join(path.dirname(opts.dest), "burns", path.basename(opts.dest, path.extname(opts.dest)) || "burn");
  fs.mkdirSync(dir, { recursive: true });
  const layers: Array<{ png: string; x: number; y: number; w: number; h: number; start: number; end: number }> = [];
  for (let index = 0; index < opts.burns.length; index++) {
    const burn = opts.burns[index]!;
    const where = `${opts.filename} burn ${index + 1}`;
    const start = burn.start ?? 0;
    const end = Math.min(burn.end ?? duration, duration);
    if (start >= duration) {
      recordPlatformNote("A burn starts after the footage ends, so it was not drawn.");
      continue;
    }
    if (start < 0) throw new Error(`${where}: start is outside the footage`);
    if (end <= start) throw new Error(`${where}: end is not after start`);
    const box = burnBox(frameW, frameH, burn);
    const png = path.join(dir, `burn-${index + 1}.png`);
    if (burn.text?.trim()) {
      await drawText(burn, box.w, box.h, png, where);
    } else if (burn.svg?.trim()) {
      const svg = expandInlineFiles(burn.svg, opts.filesByName);
      const raster = path.join(dir, `burn-${index + 1}-src.png`);
      await drawSvg(svg, raster, where);
      await fitInside(raster, box.w, box.h, png);
    } else if (burn.file?.trim()) {
      const found = lookup(opts.filesByName, burn.file);
      if (!found) throw new Error(`${where}: attached still not found: ${burn.file}`);
      await fitInside(found, box.w, box.h, png);
    } else {
      throw new Error(`${where}: name text, an SVG, or a still`);
    }
    layers.push({ png, ...box, start, end });
  }
  fs.mkdirSync(path.dirname(opts.dest), { recursive: true });
  if (!layers.length) {
    fs.copyFileSync(opts.footage, opts.dest);
    return;
  }
  // One ffmpeg graph dies once it has dozens of inputs. Paint the cards into one overlay, then burn that.
  const fps = probe.fps && probe.fps > 1 ? probe.fps : 24;
  const overlay = await stackBurns(dir, layers, frameW, frameH, duration, fps);
  await ffmpeg(
    [
      "-threads",
      "2",
      "-i",
      opts.footage,
      "-i",
      overlay,
      "-filter_complex",
      "[1:v]format=rgba[b];[0:v][b]overlay=format=auto:eof_action=pass[vout]",
      "-map",
      "[vout]",
      ...(probe.hasAudio ? ["-map", "0:a", "-c:a", "copy"] : ["-an"]),
      ...x264DeliveryArgs(),
      "-t",
      duration.toFixed(3),
      opts.dest,
    ],
    encodeBudgetMs(duration, 10 * 60_000, 50 * 60_000),
  );
}

type BurnLayer = { png: string; x: number; y: number; w: number; h: number; start: number; end: number };

/**
 * Paint every burn into one alpha movie. Later burns cover earlier ones where their spans overlap.
 * One still is held for each run of frames that shows the same cards. A frame file per tick of a
 * long 4K timeline does not finish on the worker, and one graph of dozens of inputs dies outright.
 */
async function stackBurns(
  dir: string,
  layers: BurnLayer[],
  frameW: number,
  frameH: number,
  duration: number,
  fps: number,
): Promise<string> {
  const spans = frameSpans(layers, duration, fps);
  let blank: string | null = null;
  const blankPng = async (): Promise<string> => {
    if (!blank) {
      blank = path.join(dir, "blank.png");
      await sharp({
        create: { width: frameW, height: frameH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
      })
        .png()
        .toFile(blank);
    }
    return blank;
  };
  const pngs: string[] = [];
  for (const span of spans) pngs.push(await segmentPng(dir, pngs.length, span.layers, frameW, frameH, blankPng));
  const groups: string[] = [];
  const batch = 6;
  for (let start = 0; start < spans.length; start += batch) {
    const dest = path.join(dir, `overlay-${groups.length}.mov`);
    await holdSpans(
      pngs.slice(start, start + batch),
      spans.slice(start, start + batch).map((span) => span.frames),
      fps,
      dest,
    );
    groups.push(dest);
  }
  if (groups.length === 1) return groups[0]!;
  const quote = (file: string) => file.replace(/\\/g, "/").replace(/'/g, "'\\''");
  const list = path.join(dir, "overlay.txt");
  fs.writeFileSync(list, ["ffconcat version 1.0", ...groups.map((file) => `file '${quote(file)}'`)].join("\n"));
  const overlay = path.join(dir, "overlay.mov");
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", overlay], 5 * 60_000);
  return overlay;
}

/** Runs of footage frames whose burns do not change. The hold is an exact frame count. */
function frameSpans(layers: BurnLayer[], duration: number, fps: number): Array<{ layers: BurnLayer[]; frames: number }> {
  const frameCount = Math.max(1, Math.ceil((duration - 1e-6) * fps));
  const spans: Array<{ layers: BurnLayer[]; frames: number }> = [];
  let frame = 0;
  while (frame < frameCount) {
    const active = activeAt(layers, frame / fps);
    let next = frame + 1;
    while (next < frameCount && sameLayers(active, activeAt(layers, next / fps))) next += 1;
    spans.push({ layers: active, frames: next - frame });
    frame = next;
  }
  return spans;
}

async function holdSpans(pngs: string[], frames: number[], fps: number, dest: string): Promise<void> {
  const args: string[] = ["-threads", "2"];
  const chains: string[] = [];
  for (let index = 0; index < pngs.length; index += 1) {
    args.push("-loop", "1", "-framerate", String(fps), "-t", (frames[index]! / fps).toFixed(6), "-i", pngs[index]!);
    chains.push(`[${index}:v]format=rgba,setsar=1,setpts=PTS-STARTPTS[v${index}]`);
  }
  const labels = pngs.map((_, index) => `[v${index}]`).join("");
  const graph = pngs.length === 1 ? "[0:v]format=rgba,setsar=1[v]" : `${chains.join(";")};${labels}concat=n=${pngs.length}:v=1:a=0[v]`;
  args.push("-filter_complex", graph, "-map", "[v]", "-r", String(fps), "-c:v", "qtrle", "-pix_fmt", "argb", dest);
  await ffmpeg(args, 10 * 60_000);
}

function activeAt(layers: BurnLayer[], t: number): BurnLayer[] {
  return layers.filter((layer) => t >= layer.start - 1e-4 && t <= layer.end + 1e-4);
}

function sameLayers(a: BurnLayer[], b: BurnLayer[]): boolean {
  return a.length === b.length && a.every((layer, index) => layer === b[index]);
}

async function segmentPng(
  dir: string,
  index: number,
  active: BurnLayer[],
  frameW: number,
  frameH: number,
  blankPng: () => Promise<string>,
): Promise<string> {
  if (!active.length) return blankPng();
  const full = active.length === 1 && active[0]!.x === 0 && active[0]!.y === 0 && active[0]!.w === frameW && active[0]!.h === frameH;
  const dest = path.join(dir, `seg-${index}.png`);
  if (full) {
    fs.copyFileSync(active[0]!.png, dest);
    return dest;
  }
  const inputs: Array<{ input: Buffer; left: number; top: number }> = [];
  for (const layer of active) {
    const placed = await clipToFrame(layer, frameW, frameH);
    if (placed) inputs.push(placed);
  }
  if (!inputs.length) return blankPng();
  await sharp({
    create: { width: frameW, height: frameH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite(inputs)
    .png()
    .toFile(dest);
  return dest;
}

/** The part of a burn that sits inside the frame. A box past the edge is clipped, as overlay would clip it. */
async function clipToFrame(
  layer: BurnLayer,
  frameW: number,
  frameH: number,
): Promise<{ input: Buffer; left: number; top: number } | null> {
  const left = Math.max(0, layer.x);
  const top = Math.max(0, layer.y);
  const right = Math.min(frameW, layer.x + layer.w);
  const bottom = Math.min(frameH, layer.y + layer.h);
  if (right <= left || bottom <= top) return null;
  const cropLeft = left - layer.x;
  const cropTop = top - layer.y;
  const width = right - left;
  const height = bottom - top;
  const input =
    cropLeft === 0 && cropTop === 0 && width === layer.w && height === layer.h
      ? fs.readFileSync(layer.png)
      : await sharp(layer.png).extract({ left: cropLeft, top: cropTop, width, height }).png().toBuffer();
  return { input, left, top };
}

function burnBox(frameW: number, frameH: number, burn: VideoBurn): { x: number; y: number; w: number; h: number } {
  const x = Math.round((frameW * (burn.x ?? 0)) / 100);
  const y = Math.round((frameH * (burn.y ?? 0)) / 100);
  const w = burn.w == null ? frameW - x : Math.round((frameW * burn.w) / 100);
  const h = burn.h == null ? frameH - y : Math.round((frameH * burn.h) / 100);
  return { x, y, w: Math.max(1, w), h: Math.max(1, h) };
}

async function drawText(burn: VideoBurn, width: number, height: number, dest: string, where: string): Promise<void> {
  const face = fontFile(burn.font, burn.bold === true);
  if (burn.font?.trim() && face.substituted) {
    recordPlatformNote(
      `The burn did not have ${burn.font.trim()}: it is not installed on the worker and could not be fetched from the Google Fonts collection. That text was drawn in the worker's default face.`,
    );
  }
  if (!face.file) throw new Error(`${where}: no face is installed to draw the text`);
  const textFile = dest.replace(/\.png$/i, ".txt");
  fs.writeFileSync(textFile, burn.text ?? "", "utf8");
  const align = burn.align ?? "center";
  const x = align === "left" ? "0" : align === "right" ? "w-text_w" : "(w-text_w)/2";
  const draw = [
    `drawtext=textfile='${filterPath(textFile)}'`,
    `fontfile='${filterPath(face.file)}'`,
    `fontsize=${Math.round(burn.size ?? 0)}`,
    `fontcolor=0x${hex6(burn.color)}`,
    `x=${x}`,
    "y=(h-text_h)/2",
    "line_spacing=0",
  ].join(":");
  await ffmpeg([
    "-f", "lavfi", "-i", `color=c=black@0.0:s=${width}x${height}:d=0.1,format=rgba`,
    "-frames:v", "1",
    "-vf", draw,
    dest,
  ]);
  if (!fs.existsSync(dest)) throw new Error(`${where}: the text did not draw`);
}

function fontFile(family: string | undefined, bold: boolean): { file: string | null; substituted: boolean } {
  const named = family?.trim();
  if (named) {
    const found = familyFile(named, bold);
    if (found) return { file: found, substituted: false };
  }
  return { file: defaultFace(bold), substituted: Boolean(named) };
}

function familyFile(family: string, bold: boolean): string | null {
  try {
    const out = execFileSync("fc-list", [`${family}:weight=${bold ? "bold" : "regular"}`, "file"], { encoding: "utf8", timeout: 10_000 });
    for (const line of out.split(/\r?\n/)) {
      const file = line.split(":")[0]?.trim();
      if (file && fs.existsSync(file)) return file;
    }
  } catch {
    /* no fontconfig */
  }
  return null;
}

function defaultFace(bold: boolean): string | null {
  const names = bold
    ? ["arialbd.ttf", "LiberationSans-Bold.ttf", "DejaVuSans-Bold.ttf"]
    : ["arial.ttf", "LiberationSans-Regular.ttf", "DejaVuSans.ttf"];
  const dirs = [
    "C:\\Windows\\Fonts",
    "/usr/share/fonts/truetype/liberation2",
    "/usr/share/fonts/truetype/liberation",
    "/usr/share/fonts/truetype/dejavu",
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
}

function filterPath(file: string): string {
  return file.replace(/\\/g, "/").replace(/:/g, "\\:");
}

async function drawSvg(svg: string, dest: string, where: string): Promise<void> {
  const src = dest.replace(/\.png$/i, ".svg");
  fs.writeFileSync(src, svg, "utf8");
  const report = await prepareFonts([svg]);
  const note = substitutionNote(report, "The burn");
  if (note) recordPlatformNote(note);
  const written = await convertImage(src, dest, "png");
  if (!written || !fs.existsSync(dest)) throw new Error(`${where}: the overlay did not draw`);
}

async function fitInside(src: string, width: number, height: number, dest: string): Promise<void> {
  await sharp(src)
    .resize(width, height, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toFile(dest);
}

function lookup(files: Map<string, string> | undefined, name: string): string | undefined {
  const norm = name.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  const direct = files?.get(norm);
  if (direct && fs.existsSync(direct)) return direct;
  const base = norm.split("/").pop();
  const hit = base ? files?.get(base) : undefined;
  return hit && fs.existsSync(hit) ? hit : undefined;
}

function hex6(value: string | undefined): string {
  const raw = (value ?? "").trim().replace(/^#/, "");
  if (/^[0-9A-Fa-f]{6}$/.test(raw)) return raw.toUpperCase();
  if (/^[0-9A-Fa-f]{3}$/.test(raw)) return raw.split("").map((ch) => ch + ch).join("").toUpperCase();
  return "FFFFFF";
}

async function ffmpeg(args: string[], timeoutMs = 10 * 60_000): Promise<void> {
  try {
    await execFileAsync("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...args], {
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
  } catch (err) {
    const execErr = err as { message?: string; stderr?: Buffer | string; killed?: boolean; code?: string | number };
    if (execErr.killed || execErr.code === "ETIMEDOUT") {
      throw new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    const stderr = Buffer.isBuffer(execErr.stderr) ? execErr.stderr.toString("utf8") : String(execErr.stderr ?? "");
    const detail = stderr.trim() || (err instanceof Error ? err.message : String(err));
    throw new Error(`ffmpeg failed: ${detail.slice(-500)}`);
  }
}
