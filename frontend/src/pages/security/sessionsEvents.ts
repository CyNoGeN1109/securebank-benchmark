/** In-page signal that the server-side session list changed (e.g. recovery codes regenerated). */
const EVENT = 'securebank:sessions-changed';

export function notifySessionsChanged(): void {
  window.dispatchEvent(new Event(EVENT));
}

export function onSessionsChanged(fn: () => void): () => void {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}
