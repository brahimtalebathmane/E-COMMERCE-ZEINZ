import "server-only";

/**
 * Perceptual hash (64-bit difference hash) of an ad thumbnail, used to group
 * ads into creative concepts. Decoding needs `sharp`; when it cannot load in
 * the runtime the hash is null and the concept falls back to the creative's
 * own asset (video id or image hash), which is exact-duplicate grouping.
 */
type SharpFn = (input: Buffer) => {
  grayscale(): { resize(w: number, h: number, o: { fit: string }): { raw(): { toBuffer(): Promise<Buffer> } } };
};

let sharpPromise: Promise<SharpFn | null> | null = null;

async function loadSharp(): Promise<SharpFn | null> {
  if (!sharpPromise) {
    sharpPromise = (async () => {
      try {
        const mod = (await import("sharp")) as unknown as { default?: SharpFn };
        return (mod.default ?? (mod as unknown as SharpFn)) || null;
      } catch {
        return null;
      }
    })();
  }
  return sharpPromise;
}

export async function phashAvailable(): Promise<boolean> {
  return (await loadSharp()) !== null;
}

export async function thumbnailHash(url: string): Promise<string | null> {
  const sharp = await loadSharp();
  if (!sharp || !/^https:\/\//.test(url)) return null;
  try {
    const res = await fetch(url, { method: "GET", signal: AbortSignal.timeout(6_000) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 3_000_000) return null;
    const px = await sharp(buf).grayscale().resize(9, 8, { fit: "fill" }).raw().toBuffer();
    let hex = "";
    for (let y = 0; y < 8; y++) {
      for (let half = 0; half < 2; half++) {
        let nib = 0;
        for (let k = 0; k < 4; k++) {
          const x = half * 4 + k;
          nib = (nib << 1) | (px[y * 9 + x] > px[y * 9 + x + 1] ? 1 : 0);
        }
        hex += nib.toString(16);
      }
    }
    return hex;
  } catch {
    return null;
  }
}

export function hamming(a: string, b: string): number {
  let n = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) {
      n += x & 1;
      x >>= 1;
    }
  }
  return n;
}

/**
 * Concept groups: ads whose thumbnails are within 10 bits of each other (of
 * 64) are one concept; an ad without a hash is grouped by its asset key.
 * Returns ad_id → concept key.
 */
export function groupConcepts(ads: { ad_id: string; phash: string | null; asset: string | null }[]): Map<string, string> {
  const out = new Map<string, string>();
  const reps: { key: string; hash: string }[] = [];
  for (const ad of ads) {
    if (ad.phash) {
      const near = reps.find((r) => hamming(r.hash, ad.phash as string) <= 10);
      if (near) out.set(ad.ad_id, near.key);
      else {
        const key = `p:${ad.phash}`;
        reps.push({ key, hash: ad.phash });
        out.set(ad.ad_id, key);
      }
    } else out.set(ad.ad_id, ad.asset ? `a:${ad.asset}` : `ad:${ad.ad_id}`);
  }
  return out;
}
