// How member-written names read on the [Orca: …] lines of a connector prompt.

const MAX_NAME_LENGTH = 64

// A name keeps letters, digits and a few separators, so it can't end the line or bracket a role.
export function shownName(name: string | undefined): string | null {
  const shown = name
    ?.normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N} .'_-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .trim()
  return shown ? shown : null
}

// The cloud's label for who someone is when they aren't a full member (a guest, someone from another
// organization, or one Slack couldn't confirm), kept as written: only these exact words, never a
// name's own brackets, which shownName still strips.
const STANDING = /\s*\((guest|external|deactivated|bot|unconfirmed|not a member)\)$/

// A person's name as shownName shows it, with the cloud's standing label kept, the name cut first
// so the label always shows.
export function shownPersonName(name: string | undefined): string | null {
  const standing = name ? STANDING.exec(name) : null
  if (!name || !standing) {
    return shownName(name)
  }
  const label = `(${standing[1]})`
  const base = shownName(name.slice(0, standing.index))
    ?.slice(0, MAX_NAME_LENGTH - label.length - 1)
    .trim()
  return base ? `${base} ${label}` : label
}

// A Zulip place is "#channel > topic", kept as written so the bot can act on it, less what could end
// the header's line, close its bracket, or pose as its next part or a role.
// Escapes only: the orcad server bundle refuses a non-ASCII character in a regex literal.
const ZULIP_PLACE_UNSAFE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Ps}\p{Pe}\u00B7\u0387\u2022\u2219\u22C5\u30FB]/gu
// Fits Zulip's 60-character channel and topic names together.
const MAX_ZULIP_PLACE_LENGTH = 128

export function shownZulipPlace(label: string): string {
  const shown = label.replace(ZULIP_PLACE_UNSAFE, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(shown).slice(0, MAX_ZULIP_PLACE_LENGTH).join('')
}
