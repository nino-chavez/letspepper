// https://developers.facebook.com/documentation/instagram-platform/content-publishing
export const IG_CAROUSEL_MAX = 20

export function carouselCount(value = IG_CAROUSEL_MAX) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 2) throw new Error('A carousel needs at least two slides. Use an integer --count of 2 or more.')
  return Math.min(n, IG_CAROUSEL_MAX)
}

export function checkCarousel(picks, limit) {
  if (picks.length < 2 || picks.length > limit) throw new Error(`Expected 2 to ${limit} usable carousel photos, got ${picks.length}.`)
}

// A cue for spreading picks, never a player ID or a source of public tags.
// Ignore ambiguous group captions and don't treat unknown players as one person.
export function jerseyCue(photo) {
  const m = photo.metadata || {}
  const caption = photo.caption || ''
  const numbers = [...caption.matchAll(/(?:#|\b(?:jersey(?:\s+(?:number|no\.?))?|number|player|no\.))\s*#?(\d{1,3})\b/gi)]
  const number = m.jersey_number ?? (numbers.length === 1 ? numbers[0][1] : null)
  if (!/^\d{1,3}$/.test(String(number))) return null
  const color = caption.match(/\b(red|blue|white|black|navy|green|orange|purple|yellow|gray|grey|pink|maroon|gold)\b/i)?.[1]
  const team = m.team_name || m.jersey_color || color || ''
  return [photo.album_key || m.album_key || '', String(team).toLowerCase(), number].join('/')
}

// Keep the original ranking (including the cover) within the selected set.
// Let a new jersey displace a repeat only within the next few ranked frames.
export function spreadPlayers(ranked, limit, photoOf = x => x) {
  const seen = new Set()
  const selected = new Set()
  const entries = ranked.map(row => ({ row, cue: jerseyCue(photoOf(row)) }))
  const pool = [...entries]
  while (selected.size < limit && pool.length) {
    const index = pool.slice(0, 5).findIndex(({ cue }) => !cue || !seen.has(cue))
    const [entry] = pool.splice(Math.max(0, index), 1)
    selected.add(entry)
    if (entry.cue) seen.add(entry.cue)
  }
  return entries.filter(entry => selected.has(entry)).map(entry => entry.row)
}
