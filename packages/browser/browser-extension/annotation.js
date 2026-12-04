import { requireValue } from "./errors.js";

/** Compose labels in the extension worker, outside the inspected document. */
export async function annotateScreenshot(bytes, annotations, viewport, signal) {
  signal?.throwIfAborted();
  requireValue(typeof OffscreenCanvas === "function" && typeof createImageBitmap === "function", "CAPABILITY_NOT_ALLOWED", "This browser cannot compose an annotated screenshot outside the page.");
  requireValue(bytes instanceof Uint8Array && viewport.width > 0 && viewport.height > 0, "PROTOCOL_MISMATCH", "The native screenshot has no valid viewport geometry.");
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
  try {
    signal?.throwIfAborted();
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    requireValue(context, "CAPABILITY_NOT_ALLOWED", "The extension screenshot compositor is unavailable.");
    context.drawImage(bitmap, 0, 0);
    context.scale(bitmap.width / viewport.width, bitmap.height / viewport.height);
    context.lineWidth = 2;
    context.font = "bold 12px sans-serif";
    context.textBaseline = "top";
    for (const annotation of annotations) {
      signal?.throwIfAborted();
      const { x, y, width, height } = annotation.bounds;
      context.strokeStyle = "#2563eb";
      context.strokeRect(x, y, width, height);
      const labelWidth = context.measureText(annotation.label).width + 10;
      const left = Math.max(0, Math.min(x, viewport.width - labelWidth));
      const top = y >= 18 ? y - 18 : y;
      context.fillStyle = "#2563eb";
      context.fillRect(left, top, labelWidth, 18);
      context.fillStyle = "#ffffff";
      context.fillText(annotation.label, left + 5, top + 2);
    }
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
    signal?.throwIfAborted();
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}
