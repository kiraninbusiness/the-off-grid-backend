// Typo-tolerant matching used when a plain search finds nothing.
const words = (text) => String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
// Levenshtein distance, giving up (returns max+1) once it can no longer be within `max`.
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
// Does one typed word match any word of the product text? Exact substring first, then (for words of
// 4+ letters) a close spelling: one slip for short words, two for long ones. Also compares against
// the start of longer words so "hodie" finds "hoodies".
function tokenMatches(haystackWords, token) {
  if (haystackWords.some((w) => w.includes(token))) return true;
  if (token.length < 4) return false;
  const max = token.length >= 8 ? 2 : 1;
  return haystackWords.some((w) =>
    editDistance(w, token, max) <= max ||
    (w.length > token.length && (editDistance(w.slice(0, token.length), token, max) <= max || editDistance(w.slice(0, token.length + 1), token, max) <= max))
  );
}
function fuzzyMatches(text, query) {
  const hw = words(text);
  const tokens = words(query);
  return tokens.length > 0 && tokens.every((t) => tokenMatches(hw, t));
}
export { editDistance, tokenMatches, fuzzyMatches };
