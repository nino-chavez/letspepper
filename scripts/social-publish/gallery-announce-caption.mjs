/**
 * Caption for a gallery-announce carousel — facts only, from the album's own
 * display name and the count the selector reports.
 *
 * signal-dispatch-voice-guide.md v1.8, what was actually read for this module
 * (grep'd for "caption"/"hashtag"/"1b" first — there is no dedicated Captions
 * section): the table of contents; lines 1-137 (Purpose, the six-layer Writing
 * Decision Stack, the cross-register invariants, the Cardinal Rule); and lines
 * 330-454 in full, which is §1b "Relocated claims" (338-404) plus the "What to
 * Avoid" tonal list it sits beside. NOT read: Opening Patterns, Post Structure
 * Templates, Tonal Elements' full corpus data, or Sentence-Level Mechanics —
 * those govern long-form blog prose (openings, rhythm, section breaks) that a
 * one-paragraph factual caption has no analogue for, and this is a claim about
 * exactly what was read, not a summary of the whole guide.
 *
 * §1b's rule applies directly: a draft keeps the subject the source assigns a
 * claim, neither narrower (attributing a general fact to Nino specifically)
 * nor wider (attributing his system's behavior to everyone). That is the
 * literal rule "favorites" broke below — an unattended heuristic pick is not
 * Nino's personal judgment, and calling it that narrows a mechanical fact onto
 * a person who didn't make the choice. Layer 1 ("Truth and evidence": "a
 * polished hypothesis is still a hypothesis") and the cross-register invariant
 * "keep claims attached to their actual source and subject" say the same thing
 * from the other direction.
 *
 * Hard rules, because many subjects here are minors:
 *   - Never a player's name (nothing here is sourced anyway).
 *   - A result only for a COLLEGE album, only as `result.line` from
 *     rotation-result.mjs (The Rotation, built from official feeds), and never
 *     set scores. Nino, 2026-09-26: "this is college so not minors. and the data
 *     can be sourced from therotation.tv which itself sourced from official
 *     sources". Every other album states no result or score and must not imply
 *     one exists.
 *   - No "tag yourselves" or any other invitation to identify someone in the
 *     photos.
 *   - letspepper.com/gallery is only named when the album is actually in that
 *     series' scope. On Instagram every other album says "tap the profile link
 *     and open <album>" instead of the direct album URL — Instagram doesn't
 *     linkify a caption URL, so printing it is dead text; the profile link
 *     (ninochavez.co/photography/links) lists recent galleries, so a
 *     personal-brand or Flickday album still routes a follower to a live link,
 *     not to a page where this album isn't listed. The stock bio-link phrase is
 *     on the house blocked list (scripts/media-kit/lint-copy.mjs); Nino chose
 *     rewording over an exemption on 2026-10-29.
 *   - "#grassvolleyball" is only added for the letspepper (grass triples)
 *     series — Re7kho is an indoor high-school match (its own captions say
 *     "polished court"), and tagging it grass volleyball would be false, not
 *     just off-brand.
 *   - A school @-mention line (e.g. "@nccwomensvb · @mubigblue") is added on the
 *     Instagram caption ONLY, for a COLLEGE album, and ONLY for handles the caller
 *     already confirmed (school-tags.mjs's `tags`, never `pending`) — the same two gates
 *     (The Rotation's own `verified: 'graph'`, re-confirmed live) that gate the carousel's
 *     user_tags on the first slide. Facebook doesn't resolve an Instagram @handle, so the
 *     Facebook caption never carries one (channel === 'facebook' skips this line
 *     entirely, independent of what `schoolTags` the caller passes).
 *
 * Album metadata beyond the display name (venue, a real event date, team
 * names) has no public read path in the photography repo — album_settings
 * (which would carry gallery_scope) is read anon/server-side only, and no
 * structured venue/teams field exists in the schema at all (checked
 * 2026-09-25: only album_name and a photo date RANGE are queryable, no venue,
 * no opponent fields). parseAlbumName() below is a best-effort parse of the
 * three-part "<title> - <teams> - <MM-DD-YYYY>" shape this album (and
 * apparently others in this scope) uses; --venue/--teams/--event-date on the
 * builder override it when the parse is wrong or the shape differs.
 */

import { isCollegeAlbum } from './rotation-result.mjs'

const MONTHS = ['Jan.', 'Feb.', 'March', 'April', 'May', 'June', 'July', 'Aug.', 'Sept.', 'Oct.', 'Nov.', 'Dec.']

/** "11-21-2026" -> { m: 10, d: 21, y: 2026 }, or null for a month outside 1-12. */
function readDate(mm, dd, yyyy) {
  const m = Number(mm) - 1
  return m >= 0 && m < 12 ? { m, d: Number(dd), y: Number(yyyy) } : null
}

/** One day -> "Nov. 21, 2026". A range -> "Nov. 21–23, 2026", "Nov. 30–Dec. 1, 2026", or
 * "Dec. 30, 2026–Jan. 1, 2027": the shared month and year are said once. */
function dateLabel(start, end) {
  if (!end || (end.y === start.y && end.m === start.m && end.d === start.d)) return `${MONTHS[start.m]} ${start.d}, ${start.y}`
  if (end.y !== start.y) return `${MONTHS[start.m]} ${start.d}, ${start.y}–${MONTHS[end.m]} ${end.d}, ${end.y}`
  if (end.m !== start.m) return `${MONTHS[start.m]} ${start.d}–${MONTHS[end.m]} ${end.d}, ${start.y}`
  return `${MONTHS[start.m]} ${start.d}–${end.d}, ${start.y}`
}

/** Best-effort parse of "<title> - <event or teams> - MM-DD-YYYY", where the date may be a
 * range ("11-21-2026 to 11-23-2026", the shape a multi-day tournament album uses). `event` is
 * the segment between the category prefix and the date ("JVA The Reckoning"): the name the
 * links page shows for the album, and the headline when no "<team> at <team>" segment exists.
 * Returns partial results; never throws. */
export function parseAlbumName(albumName = '') {
  const parts = albumName.split(' - ').map((s) => s.trim()).filter(Boolean)
  const dateRe = /(\d{2})-(\d{2})-(\d{4})(?:\s+to\s+(\d{2})-(\d{2})-(\d{4}))?\s*$/
  const dateMatch = albumName.match(dateRe)
  let eventDateLabel = null
  if (dateMatch) {
    const start = readDate(dateMatch[1], dateMatch[2], dateMatch[3])
    const end = dateMatch[4] ? readDate(dateMatch[4], dateMatch[5], dateMatch[6]) : null
    if (start && (end || !dateMatch[4])) eventDateLabel = dateLabel(start, end)
  }
  // "A at B" (high school, club) or "A vs B" / "A vs. B" (college names often read this way:
  // "Lewis vs Loyola, Final Fall Preview").
  const teamsPart = parts.find((p) => /\b(at|vs\.?|v\.)(?=\s)/i.test(p) && !/^\d/.test(p)) || null
  const title = parts[0] || albumName
  const middle = parts.length >= 3 && dateMatch && dateRe.test(parts[parts.length - 1]) ? parts.slice(1, -1).join(' - ') : null
  return { title, teams: teamsPart, event: middle, eventDateLabel }
}

/** The event/matchup segment of an album's standard name ("JCA at ACC" out of "HS Girls
 * VB - JCA at ACC - 09-22-2026") — the short label a phone notification uses (notify.mjs's
 * heldNotification/postedNotification/failedNotification/vetoedNotification), so a title
 * fits on one line instead of carrying the full three-part name. Falls back to `fallback`
 * (typically the album key or id) and then to the full name itself when no "<team> at
 * <team>" segment parses out — an album that doesn't use this shape still gets a usable
 * label instead of `undefined`. */
export function shortAlbumName(albumName = '', fallback) {
  const parsed = parseAlbumName(albumName)
  return parsed.teams || parsed.event || fallback || albumName || 'album'
}

const NUMBER_WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten']

/** "10 of 89" -> "Ten frames here, out of 89 in the full gallery." A shape it cannot read
 * falls back to the old "<selectedOf> from the gallery." rather than guessing a number. */
export function selectionSentence(selectedOf = '') {
  const m = String(selectedOf).match(/^\s*(\d+)\s+of\s+(\d+)\s*$/)
  if (!m) return `${selectedOf} from the gallery.`
  const picked = Number(m[1])
  const total = Number(m[2])
  const word = NUMBER_WORDS[picked] || String(picked)
  const noun = picked === 1 ? 'frame' : 'frames'
  if (picked >= total) return `${word} ${noun} from the gallery.`
  return `${word} ${noun} here, out of ${total} in the full gallery.`
}

/**
 * `series` is the routing decision already made upstream (build-gallery-announce.mjs's
 * --series/gallery_scope check) — passed in rather than re-derived here, so this module
 * has no account-routing logic of its own to get out of sync with the builder's.
 */
export function buildGalleryAnnounceCaption({
  albumName, venue, teams, eventDateLabel, galleryUrl, selectedOf, series, result, channel = 'instagram', schoolTags,
}) {
  const parsed = parseAlbumName(albumName)
  const teamsLine = teams || parsed.teams
  const dateLine = eventDateLabel || parsed.eventDateLabel
  const headline = [teamsLine || parsed.event, dateLine].filter(Boolean).join(' · ') || parsed.title

  const lines = [headline]
  if (venue) lines.push(venue)
  // College only: the caller passes a result solely from rotation-result.mjs, which
  // refuses non-college albums; this guard keeps the rule true if a caller forgets.
  if (result?.line && isCollegeAlbum(albumName)) lines.push(result.line)
  // College + Instagram + confirmed only — same guard shape as the result line above, for
  // the same reason: keep the rule true even if a caller passes school-tags.mjs's `pending`
  // list by mistake (an unconfirmed handle must never reach a caption either).
  if (channel === 'instagram' && isCollegeAlbum(albumName) && Array.isArray(schoolTags) && schoolTags.length) {
    lines.push(schoolTags.map((t) => `@${t.handle}`).join(' · '))
  }
  lines.push('')
  // Warmer invitation (Nino, 2026-11-16: "warmer and more engaging"), still facts only:
  // the count the selector reports, an invitation to swipe, and a question about the
  // photos themselves. "from the gallery", never "favorites" — the pick is an unattended
  // heuristic selection, not a claim about what Nino personally likes best. The question
  // asks which FRAME, never who is in it: no invitation to identify anyone (minors).
  lines.push(`${selectionSentence(selectedOf)} Swipe through, and tell us which frame is your pick.`)
  lines.push('')
  if (series === 'lpo') {
    lines.push(`Full gallery: letspepper.com/gallery`)
  } else if (galleryUrl && channel === 'facebook') {
    // Facebook makes caption URLs clickable, so the Facebook copy keeps the direct
    // link to this album.
    lines.push(`Full gallery: ${galleryUrl}`)
  } else if (galleryUrl) {
    // Instagram doesn't linkify a URL in a caption, so a bare link here is dead
    // text. The profile link points at ninochavez.co/photography/links, which lists
    // recent galleries; naming the album keeps this post's call to action pointing
    // at THIS gallery after newer ones are published.
    lines.push(`Full gallery: tap the profile link and open ${shortAlbumName(albumName, albumName)}.`)
  }
  lines.push('')
  lines.push('Motion. Emotion. Frame by Frame.')
  lines.push('')
  lines.push('Photos: Nino Chavez / Flickday Media.')
  lines.push('')
  const tags = ['#volleyball', ...(series === 'lpo' ? ['#grassvolleyball'] : []), '#volleyballphotography', '#sportsphotography']
  lines.push(tags.join(' '))

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}
