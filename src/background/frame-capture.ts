/**
 * Fallback for cross-origin <video> whose frames would taint a page canvas:
 * grab the visible tab and crop the video's rect. captureVisibleTab is limited
 * to ~2 calls/second per window, so callers are throttled here.
 */
const lastCapture = new Map<number, number>();
const MIN_INTERVAL_MS = 600;

export interface CaptureRect {
  x: number;
  y: number;
  w: number;
  h: number;
  dpr: number;
}

function bytesToB64(bytes: Uint8Array): string {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(s);
}

export async function captureVideoFrame(windowId: number, rect: CaptureRect, size = 224): Promise<string | null> {
  const now = Date.now();
  if (now - (lastCapture.get(windowId) ?? 0) < MIN_INTERVAL_MS) return null;
  lastCapture.set(windowId, now);

  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 70 });
  const blob = await (await fetch(dataUrl)).blob();
  const sx = Math.max(0, Math.round(rect.x * rect.dpr));
  const sy = Math.max(0, Math.round(rect.y * rect.dpr));
  const sw = Math.max(1, Math.round(rect.w * rect.dpr));
  const sh = Math.max(1, Math.round(rect.h * rect.dpr));
  const bitmap = await createImageBitmap(blob, sx, sy, sw, sh, { resizeWidth: size, resizeHeight: size });
  try {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    return `data:image/jpeg;base64,${bytesToB64(new Uint8Array(await out.arrayBuffer()))}`;
  } finally {
    bitmap.close();
  }
}
