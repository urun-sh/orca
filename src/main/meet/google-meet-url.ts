/** A meet.google.com meeting link, normalised to https://meet.google.com/<code>; null for anything
 *  else. Takes what people paste: no scheme, Slack's <...>, a /meet/ prefix, a query or a slash. */
export function googleMeetUrl(text: string): string | null {
  const bare = text.trim().replace(/^<([^|>]*)(?:\|[^>]*)?>$/, '$1')
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(bare) ? bare : `https://${bare}`)
  } catch {
    return null
  }
  if (!/^https?:$/.test(url.protocol) || url.hostname.toLowerCase() !== 'meet.google.com') {
    return null
  }
  const code = /^\/(?:meet\/)?([a-z]{3}-[a-z]{4}-[a-z]{3}|lookup\/[\w-]+)\/?$/i.exec(
    url.pathname
  )?.[1]
  return code ? `https://meet.google.com/${code.toLowerCase()}` : null
}
