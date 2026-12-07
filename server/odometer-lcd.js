import { PNG } from "pngjs";

// Top, upper-right, lower-right, bottom, lower-left, upper-left, middle.
const digitsByMask = new Map([63, 6, 91, 79, 102, 109, 125, 7, 127, 111]
  .map((mask, digit) => [mask, String(digit)]));
const segmentAreas = [
  [0.34, 0.04, 0.66, 0.16],
  [0.76, 0.20, 0.99, 0.36],
  [0.76, 0.64, 0.99, 0.80],
  [0.34, 0.84, 0.66, 0.96],
  [0.01, 0.64, 0.24, 0.80],
  [0.01, 0.20, 0.24, 0.36],
  [0.34, 0.44, 0.66, 0.56]
];

function grayscale({ width, height, data }) {
  const scale = Math.min(1, 640 / Math.max(width, height));
  const w = Math.floor(width * scale);
  const h = Math.floor(height * scale);
  if (w < 12 || h < 20) return null;
  const pixels = new Uint8Array(w * h);
  const histogram = new Uint32Array(256);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (Math.floor(y / scale) * width + Math.floor(x / scale)) * 4;
      if (data[i + 3] !== 255) return null;
      const light = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >> 8;
      pixels[y * w + x] = light;
      histogram[light]++;
    }
  }
  return { pixels, histogram, w, h };
}

function contrastThresholds({ pixels, histogram }) {
  const total = pixels.length;
  const sum = histogram.reduce((acc, count, intensity) => acc + count * intensity, 0);
  let lowerCount = 0;
  let lowerSum = 0;
  let bestVariance = 0;
  let levels;
  for (let i = 0; i < histogram.length - 1; i++) {
    lowerCount += histogram[i];
    lowerSum += histogram[i] * i;
    const upperCount = total - lowerCount;
    if (Math.min(lowerCount, upperCount) < 0.01 * total) continue;
    const low = lowerSum / lowerCount;
    const high = (sum - lowerSum) / upperCount;
    // Otsu separates foreground and background. Use their means to avoid a threshold at the edge of either group.
    const variance = lowerCount * upperCount * (high - low) ** 2;
    if (variance > bestVariance) {
      bestVariance = variance;
      levels = [low, high];
    }
  }
  if (!levels || levels[1] - levels[0] < 40) return [];
  const [low, high] = levels;
  return [0.42, 0.50, 0.58].map(fraction => low + fraction * (high - low));
}

function coverage(mask, stride, { left, top, width, height }, [x0, y0, x1, y1]) {
  const fromX = left + Math.floor(x0 * width);
  const toX = left + Math.ceil(x1 * width);
  const fromY = top + Math.floor(y0 * height);
  const toY = top + Math.ceil(y1 * height);
  let ink = 0;
  for (let y = fromY; y < toY; y++) {
    for (let x = fromX; x < toX; x++) ink += mask[y * stride + x];
  }
  return ink / ((toX - fromX) * (toY - fromY));
}

function recognizeDigit(mask, stride, box, maxAspect) {
  const aspect = box.width / box.height;
  if (aspect < 0.24) {
    const top = coverage(mask, stride, box, [0, 0.20, 1, 0.40]);
    const middle = coverage(mask, stride, box, [0, 0.47, 1, 0.53]);
    const bottom = coverage(mask, stride, box, [0, 0.60, 1, 0.80]);
    return aspect >= 0.06 && top > 0.6 && middle < 0.35 && bottom > 0.6 ? "1" : "";
  }
  if (aspect < 0.33 || aspect > maxAspect) return "";
  let pattern = 0;
  for (const [i, region] of segmentAreas.entries()) {
    const ink = coverage(mask, stride, box, region);
    if (ink > 0.18 && ink < 0.47) return "";
    if (ink >= 0.47) pattern |= 1 << i;
  }
  return digitsByMask.get(pattern) ?? "";
}

function touchesEdge(mask, w, h) {
  if (mask.subarray(0, w).some(Boolean) || mask.subarray((h - 1) * w).some(Boolean)) return true;
  for (let y = 1; y < h - 1; y++) {
    if (mask[y * w] || mask[(y + 1) * w - 1]) return true;
  }
  return false;
}

function readRow(mask, w, h, maxAspect = 0.85) {
  if (touchesEdge(mask, w, h)) return "";
  const occupied = new Uint8Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) occupied[x] |= mask[y * w + x];
  }
  const boxes = [];
  for (let left = 1; left < w - 1; left++) {
    if (!occupied[left]) continue;
    let right = left + 1;
    while (occupied[right]) right++;
    let top = h;
    let bottom = 0;
    for (let y = 1; y < h - 1; y++) {
      if (!mask.subarray(y * w + left, y * w + right).some(Boolean)) continue;
      top = Math.min(top, y);
      bottom = y + 1;
    }
    boxes.push({ left, top, width: right - left, height: bottom - top });
    left = right - 1;
    if (boxes.length > 8) return "";
  }
  if (!boxes.length) return "";
  const maxHeight = Math.max(...boxes.map(box => box.height));
  const top = Math.min(...boxes.map(box => box.top));
  if (maxHeight < Math.max(18, 0.42 * h) ||
      boxes.some(box => box.height < 0.72 * maxHeight || box.top - top > 0.17 * maxHeight)) return "";

  const digits = boxes.map(box => recognizeDigit(mask, w, box, maxAspect));
  return digits.every(Boolean) ? digits.join("") : "";
}

function trimFrame(image, threshold, darkInk) {
  const { pixels, w, h } = image;
  const ink = i => Number(darkInk ? pixels[i] < threshold : pixels[i] > threshold);
  function depth(length, span, transition, index) {
    const max = Math.floor(length * 0.20);
    let count = 0;
    for (; count < max; count++) {
      let filled = 0;
      for (let p = 0; p < span; p++) filled += ink(index(count, p));
      if (filled < 0.86 * span) break;
    }
    // Only remove a distinct band, with room for the transition between bezel and screen.
    return count >= 2 && count < max ? Math.min(count + transition, max) : 0;
  }
  const transition = Math.min(4, Math.max(2, Math.round(h * 0.10)));
  const sideTransition = Math.ceil(transition / 2);
  const left = depth(w, h, sideTransition, (d, y) => y * w + d);
  const right = w - depth(w, h, sideTransition, (d, y) => (y + 1) * w - 1 - d);
  const top = depth(h, w, transition, (d, x) => d * w + x);
  const bottom = h - depth(h, w, transition, (d, x) => (h - 1 - d) * w + x);
  const width = right - left;
  const height = bottom - top;
  if (width < 12 || height < 20) return null;
  const crop = new Uint8Array(width * height);
  for (let y = top; y < bottom; y++) {
    crop.set(pixels.subarray(y * w + left, y * w + right), (y - top) * width);
  }
  return { pixels: crop, w: width, h: height };
}

function contrastByColumn({ pixels, w, h }, darkInk) {
  const brightness = darkInk ? pixels : pixels.map(value => 255 - value);
  const histogram = new Int32Array(256);
  const radius = Math.min(14, Math.max(4, Math.round(h * 0.24)));
  const contrast = new Uint8Array(pixels.length);
  const addColumn = (column, change) => {
    for (let y = 0; y < h; y++) histogram[brightness[y * w + column]] += change;
  };
  for (let x = 0; x <= Math.min(radius, w - 1); x++) addColumn(x, 1);
  for (let x = 0; x < w; x++) {
    const size = (Math.min(w - 1, x + radius) - Math.max(0, x - radius) + 1) * h;
    let count = 0;
    let foreground;
    for (let value = 0; value < 256; value++) {
      count += histogram[value];
      if (foreground === undefined && count >= size * 0.09) foreground = value;
      if (count < size * 0.85) continue;
      // Keep small punctuation visible to the row checks even when a column contains few ink pixels.
      const span = value - foreground >= 38 ? value - foreground : 90;
      for (let y = 0; y < h; y++) {
        const i = y * w + x;
        contrast[i] = Math.min(255, Math.max(0, Math.round(255 * (value - brightness[i]) / span)));
      }
      break;
    }
    if (x >= radius) addColumn(x - radius, -1);
    if (x + radius + 1 < w) addColumn(x + radius + 1, 1);
  }
  return contrast;
}

function removeSpecks(mask, w, h) {
  return mask.map((pixel, i) => {
    if (!pixel) return 0;
    const x = i % w;
    const y = Math.floor(i / w);
    for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++) {
      for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
        const neighbor = ny * w + nx;
        if (neighbor !== i && mask[neighbor]) return 1;
      }
    }
    return 0;
  });
}

function correctSlant(mask, w, h, shear) {
  const margin = Math.ceil(Math.abs(shear) * h / 2);
  const width = w + 2 * margin;
  const straight = new Uint8Array(width * h);
  for (let y = 0; y < h; y++) {
    const shift = Math.round(shear * (y - (h - 1) / 2));
    straight.set(mask.subarray(y * w, (y + 1) * w), y * width + margin + shift);
  }
  return readRow(straight, width, h, 1.02);
}

function readTolerantRow(image, threshold) {
  const counts = new Map();
  for (const darkInk of [true, false]) {
    const screen = trimFrame(image, threshold, darkInk);
    if (!screen) continue;
    const { w, h } = screen;
    const contrast = contrastByColumn(screen, darkInk);
    for (const cut of [85, 95, 105, 125]) {
      const mask = removeSpecks(contrast.map(value => Number(value > cut)), w, h);
      if (touchesEdge(mask, w, h)) continue;
      for (const shear of [0, 0.12, -0.12, 0.24, -0.24]) {
        const reading = correctSlant(mask, w, h, shear);
        if (!reading) continue;
        if (!counts.has(reading)) counts.set(reading, new Set());
        counts.get(reading).add(cut);
      }
    }
  }
  // Requiring agreement across different contrast settings keeps speculative reads out of the review.
  if (counts.size !== 1) return "";
  const [[digits, cuts]] = counts;
  return cuts.size >= 2 ? digits : "";
}

export function readLcdDigits(png) {
  // Canvas produces a non-interlaced PNG. The decoder bounds inflation by the validated IHDR for this format.
  if (png[28] !== 0 || png.readUInt32BE(16) > 1600 || png.readUInt32BE(20) > 1600) return "";
  const image = grayscale(PNG.sync.read(png));
  if (!image) return "";
  const { pixels, w, h } = image;
  const thresholds = contrastThresholds(image);
  for (const darkInk of [true, false]) {
    const readings = thresholds.map(threshold =>
      readRow(pixels.map(value => Number(darkInk ? value < threshold : value > threshold)), w, h));
    if (readings[0] && readings.every(reading => reading === readings[0])) return readings[0];
  }
  return thresholds.length ? readTolerantRow(image, thresholds[1]) : "";
}
