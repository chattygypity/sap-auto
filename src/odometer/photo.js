export const fullFrame = Object.freeze({ left: 0, top: 0, right: 1, bottom: 1 });

export function isCropped(frame) {
  return Object.keys(fullFrame).some(edge => frame[edge] !== fullFrame[edge]);
}

export function cropPixels(width, height, frame) {
  const x = Math.floor(frame.left * width);
  const y = Math.floor(frame.top * height);
  const right = Math.ceil(frame.right * width);
  const bottom = Math.ceil(frame.bottom * height);
  return { x, y, width: right - x, height: bottom - y };
}

export async function decodePhoto(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const image = await createImageBitmap(file);
      return { image, width: image.width, height: image.height, close: () => image.close() };
    } catch {
      // Some mobile browsers can display a photo format the bitmap API rejects.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { image, width: image.naturalWidth, height: image.naturalHeight, close() {} };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function encodePng(photo, frame, limit, sizes) {
  const crop = cropPixels(photo.width, photo.height, frame);
  const canvas = document.createElement('canvas');
  for (const size of sizes) {
    const scale = Math.min(size / Math.max(crop.width, crop.height), 1);
    canvas.width = Math.max(1, Math.round(crop.width * scale));
    canvas.height = Math.max(1, Math.round(crop.height * scale));
    canvas.getContext('2d', { alpha: false }).drawImage(photo.image, crop.x, crop.y, crop.width, crop.height,
      0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (blob && blob.size <= limit) return blob;
  }
  throw new Error('Ukuran foto terlalu besar. Ambil ulang dengan panel memenuhi bingkai.');
}

export async function preparePhoto(photo, frame) {
  const blob = await encodePng(photo, frame, 1_500_000, [1440, 1152, 900, 720]);
  if (!isCropped(frame)) return { blob };
  const contextBlob = await encodePng(photo, fullFrame, 300_000, [800, 640, 480, 360]);
  return { blob, contextBlob };
}
