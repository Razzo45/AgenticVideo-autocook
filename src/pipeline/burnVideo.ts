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
  const dir = path.join(path.dirname(opts.dest), "burns");
  fs.mkdirSync(dir, { recursive: true });
  const layers: Array<{ png: string; x: number; y: number; w: number; h: number; start: number; end: number }> = [];
  for (let index = 0; index < opts.burns.length; index++) {
    const burn = opts.burns[index]!;
    const where = `${opts.filename} burn ${index + 1}`;
    const start = burn.start ?? 0;
    const end = Math.min(burn.end ?? duration, duration);
    if (start < 0 || start >= duration) throw new Error(`${where}: start is outside the footage`);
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
  const filter = layers
    .map((layer, index) => {
      const over = `b${index}`;
      const out = index === layers.length - 1 ? "vout" : `v${index}`;
      const base = index === 0 ? "0:v" : `v${index - 1}`;
      const enable = `between(t,${layer.start.toFixed(3)},${layer.end.toFixed(3)})`;
      return `[${index + 1}:v]format=rgba,scale=${layer.w}:${layer.h}[${over}];[${base}][${over}]overlay=x=${layer.x}:y=${layer.y}:enable='${enable}':format=auto[${out}]`;
    })
    .join(";");
  fs.mkdirSync(path.dirname(opts.dest), { recursive: true });
  await ffmpeg([
    "-i",
    opts.footage,
    ...layers.flatMap((layer) => ["-loop", "1", "-i", layer.png]),
    "-filter_complex",
    filter,
    "-map",
    "[vout]",
    ...(probe.hasAudio ? ["-map", "0:a", "-c:a", "copy"] : ["-an"]),
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-t",
    duration.toFixed(3),
    opts.dest,
  ]);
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

async function ffmpeg(args: string[]): Promise<void> {
  try {
    await execFileAsync("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...args], {
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      timeout: 10 * 60_000,
      killSignal: "SIGKILL",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`ffmpeg failed: ${message.slice(0, 500)}`);
  }
}
