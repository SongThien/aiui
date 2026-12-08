/* VISION SIZING — the image side of the media pipeline, shared by the store
   (media-store.js) and the attachment path (attachments.js).

   The model decodes every image part it receives, and a big bitmap costs it
   real time: a vision encoder tiles a 12 MP photo into far more patches than
   the answer needs, while the megabytes of base64 ride along on every replayed
   turn. So everything headed for the model as an image part goes through
   fitImage first — once, when it enters the app or the tool result. */

/* The longest edge the model gets (≈ the tile budget of common vision encoders). */
export const VISION_MAX_EDGE = 1568;
const VISION_JPEG_Q = 0.85;   // re-encode quality once a resize is needed
export const STORE_JPEG_Q = 0.8;     // …and the cheaper one dynamic sizing falls back to
export const STORE_MIN_EDGE = 224;   // an image the store shrinks is never smaller than this on its long edge

/* SVG and GIF keep their own bytes in every path here: a canvas pass would
   flatten a vector or drop the animation for a file that was never huge. */
function canRaster(dataUrl) {
  const head = String(dataUrl || '').slice(0, 40).toLowerCase();
  return head.startsWith('data:image/') && !head.startsWith('data:image/svg') && !head.startsWith('data:image/gif');
}

const decode = (dataUrl) => new Promise((res, rej) => {
  const im = new Image();
  im.onload = () => res(im);
  im.onerror = () => rej(new Error('decode failed'));
  im.src = dataUrl;
});

/* One raster pass: `img` drawn so its longest edge is `edge` (never upscaled),
   composited onto white — JPEG has no alpha — and encoded at `quality`. */
function raster(img, edge, quality) {
  const w = img.naturalWidth, h = img.naturalHeight;
  const s = Math.min(1, edge / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * s));
  canvas.height = Math.max(1, Math.round(h * s));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', quality);
}

/* Downscale a data-URL image so its longest edge fits `maxEdge`, re-encoded as
   JPEG. Images already within the cap come back unchanged (no recompression)
   unless `force` asks for the pass anyway — a small PNG can still be megabytes,
   and only a re-encode makes it small. SVG, GIF and anything that fails to
   decode come back as they were. */
export async function fitImage(dataUrl, maxEdge = VISION_MAX_EDGE, quality = VISION_JPEG_Q, force = false) {
  if (!canRaster(dataUrl)) return dataUrl;
  try {
    const img = await decode(dataUrl);
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!w || !h) return dataUrl;
    if (!force && Math.max(w, h) <= maxEdge) return dataUrl;
    return raster(img, maxEdge, quality);
  } catch {
    return dataUrl;
  }
}

/* What may ride inline to the model as an image part: a raster this browser
   actually decoded. Providers decode what they are sent with their own toolkit
   (PIL on the server), which refuses SVG and anything corrupt — a part it
   cannot read is silently dropped, the server's prompt then differs from the
   one we built, and that divergence rides every replayed turn, so the prefix
   cache misses and the model pre-fills the whole conversation again each time.
   A GIF decodes here and in PIL, so it stays inline; SVG and undecodable bytes
   stay a stored reference instead of an image part. */
export async function inlinable(dataUrl) {
  const head = String(dataUrl || '').slice(0, 40).toLowerCase();
  if (!head.startsWith('data:image/') || head.startsWith('data:image/svg')) return false;
  try { await decode(dataUrl); return true; } catch { return false; }
}

/* The same pass, but shrinking only as far as a byte target demands: the first
   attempt keeps the picture's own size with a cheaper encoding, then the long
   edge steps down until the bytes fit or STORE_MIN_EDGE is reached. Resolves to
   null when the image cannot be re-encoded at all (SVG, GIF, a decode the
   browser refuses) — the caller then keeps what it had. */
export async function shrinkTo(dataUrl, targetBytes, maxEdge, quality = STORE_JPEG_Q) {
  if (!canRaster(dataUrl)) return null;
  try {
    const img = await decode(dataUrl);
    if (!img.naturalWidth || !img.naturalHeight) return null;
    let edge = Math.min(maxEdge, Math.max(img.naturalWidth, img.naturalHeight));
    for (;;) {
      const out = raster(img, edge, quality);
      const bytes = dataBytes(out);
      if (bytes <= targetBytes || edge <= STORE_MIN_EDGE) return { dataUrl: out, bytes };
      edge = Math.max(STORE_MIN_EDGE, Math.round(edge * 0.72));
    }
  } catch { return null; }
}

/* base64 → a data URL; something already a data URL stays as it is. */
export function toDataUrl(p) {
  const raw = String(p.data || '').replace(/\s/g, '');
  if (!raw) return '';
  return /^data:/i.test(raw) ? raw : `data:${p.mime};base64,${raw}`;
}

export const dataBytes = (dataUrl) => {
  const b64 = String(dataUrl || '').slice(String(dataUrl || '').indexOf(',') + 1);
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(b64.length * 3 / 4) - pad);
};

/* What a data URL actually holds — a re-encode turns a PNG into a JPEG, and the
   record's mime has to follow the bytes, not the part it came from. */
export const mimeOfUrl = (dataUrl) => {
  const m = /^data:([^;,]+)/i.exec(String(dataUrl || ''));
  return m ? m[1].toLowerCase() : 'application/octet-stream';
};
