import { pool } from '../db.js';

let spinColumn = null;
export async function hasSpinColumn() {
  if (spinColumn === true) return true;
  try {
    const r = await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'products' AND column_name = 'spin_images' LIMIT 1`);
    spinColumn = r.rows.length > 0;
  } catch { spinColumn = false; }
  return spinColumn;
}

export const MIN_SPIN_FRAMES = 8;
export const MAX_SPIN_FRAMES = 72;

// A spin set is 8-72 https image URLs, in rotation order. Returns the cleaned array, null (to clear), or undefined (invalid).
export function cleanSpinImages(value) {
  if (value === null || value === '') return null;
  if (!Array.isArray(value)) return undefined;
  const urls = value.map((u) => String(u || '').trim()).filter(Boolean);
  if (urls.length === 0) return null;
  if (urls.length < MIN_SPIN_FRAMES || urls.length > MAX_SPIN_FRAMES) return undefined;
  for (const u of urls) {
    try { if (new URL(u).protocol !== 'https:') return undefined; } catch { return undefined; }
  }
  return urls;
}
