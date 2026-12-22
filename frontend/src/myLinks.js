// Links created in this browser, with their manage tokens. Until accounts exist, this is
// how a creator gets back to their stats. Storage can be unavailable (private mode), so
// every access is guarded and the app still works without it.
const KEY = 'myLinks'

export function loadLinks(fallback = []) {
  try {
    return JSON.parse(localStorage.getItem(KEY)) ?? fallback
  } catch {
    return fallback
  }
}

function saveLinks(links) {
  try {
    localStorage.setItem(KEY, JSON.stringify(links))
  } catch {
    // ignore: this tab still has the links, so stats and delete work until it is closed
  }
}

/**
 * Applies `change` to the stored list, not to this tab's copy: another tab may have saved links
 * since, and overwriting them would lose their manage tokens for good. `current` (this tab's
 * copy) is only used when storage is unavailable.
 */
export function updateLinks(change, current) {
  const next = change(loadLinks(current))
  saveLinks(next)
  return next
}
