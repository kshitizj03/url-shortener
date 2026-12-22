// Links created in this browser, with their manage tokens. Until accounts exist, this is
// how a creator gets back to their stats. Storage can be unavailable (private mode) or full, so
// every access is guarded and the app still works without it.
const KEY = 'myLinks'

// Changes that could not be written yet. They are applied again on every later update, so this tab
// keeps showing them, and they are saved as soon as a write works.
let unsaved = []

export const allSaved = () => unsaved.length === 0

export function loadLinks() {
  try {
    const links = JSON.parse(localStorage.getItem(KEY))
    return Array.isArray(links) ? links : []
  } catch {
    return []
  }
}

/**
 * Applies `change` to the stored list, not to this tab's copy: another tab may have saved links
 * since, and overwriting them would lose their manage tokens for good.
 */
export function updateLinks(change) {
  const changes = [...unsaved, change]
  const next = changes.reduce((links, apply) => apply(links), loadLinks())
  try {
    localStorage.setItem(KEY, JSON.stringify(next))
    unsaved = []
  } catch {
    unsaved = changes
  }
  return next
}
