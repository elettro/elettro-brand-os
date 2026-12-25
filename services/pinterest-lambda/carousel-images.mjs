// Pinterest refuses a carousel Pin unless every image has the same width/height ratio, while the planner may put a 4:5
// photo next to a square one. When the shapes differ, every slide is redrawn on one canvas (EOS-BUG-0011).

// The longest side of the redrawn canvas.
const LONG_EDGE = 1500;
// Up to this difference in shape the edges are trimmed; beyond it the whole picture stays visible on a blurred background.
const TRIM_WITHIN = 0.03;

const shapesDiffer = (a, b) => Math.abs(a / b - 1) > TRIM_WITHIN;

/** Width and height as shown, after the photo's EXIF rotation. */
export function shownSize({ width, height, orientation }) {
  return orientation >= 5 ? { width: height, height: width } : { width, height };
}

/** The shape most slides already have, so the fewest are padded; a tie goes to the earlier slide. */
export function commonShape(sizes) {
  const ratios = sizes.map((s) => s.width / s.height);
  const votes = ratios.map((r) => ratios.filter((other) => !shapesDiffer(other, r)).length);
  return sizes[votes.indexOf(Math.max(...votes))];
}

async function redraw(sharp, bytes, size, canvas) {
  // Upright and opaque first: a transparent PNG would otherwise turn black as a JPEG.
  const upright = await sharp(bytes).rotate().resize({ width: LONG_EDGE, height: LONG_EDGE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" }).toBuffer();
  const jpeg = { quality: 90 };
  if (!shapesDiffer(size.width / size.height, canvas.width / canvas.height)) {
    return sharp(upright).resize({ ...canvas, fit: "cover" }).jpeg(jpeg).toBuffer();
  }
  const picture = await sharp(upright).resize({ ...canvas, fit: "inside" }).toBuffer();
  return sharp(upright).resize({ ...canvas, fit: "cover" }).blur(40).composite([{ input: picture, gravity: "centre" }]).jpeg(jpeg).toBuffer();
}

/**
 * Null when all images already share one shape (Pinterest can fetch the originals), otherwise every image as a JPEG of
 * identical size, in the same order.
 */
export async function matchShapes(images, deps = {}) {
  const sharp = deps.sharp || (await import("sharp")).default;
  const metas = [];
  for (const bytes of images) metas.push(await sharp(bytes).metadata());
  const sizes = metas.map(shownSize);
  // Exact match only: Pinterest does not publish a tolerance. A rotated photo is redrawn because its stored shape differs.
  const [first] = sizes;
  if (metas.every((m) => !(m.orientation >= 5)) && sizes.every((s) => s.width * first.height === s.height * first.width)) return null;
  const shape = commonShape(sizes);
  const scale = LONG_EDGE / Math.max(shape.width, shape.height);
  const canvas = { width: Math.round(shape.width * scale), height: Math.round(shape.height * scale) };
  const out = [];
  for (const [i, bytes] of images.entries()) out.push(await redraw(sharp, bytes, sizes[i], canvas));
  return out;
}
