/**
 * How the worker writes a picture the reply already described.
 * The frames stay that reply. ultrafast is the preset that finishes a 4K timeline
 * on the worker; the default preset was still on the first camera frames when the encode died.
 */
export function x264DeliveryArgs(): string[] {
  return ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p", "-threads", "2"];
}

/** Wall-clock budget for one encode. It grows with the seconds of picture and stays inside a cap. */
export function encodeBudgetMs(seconds: number, floorMs: number, capMs: number): number {
  const sec = Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
  return Math.min(capMs, Math.max(floorMs, Math.ceil(sec * 60) * 1000));
}
