// Asks the Arena Portal whether a username and password belong to one of its accounts (the Portal's apps API,
// with the app key this server got by pairing: deploy/use-portal.sh). Returns null when not configured.
export function createPortal(cfg, fetchImpl = globalThis.fetch) {
  if (!cfg?.key || !cfg?.url) return null
  const base = String(cfg.url).replace(/\/$/, '')
  return {
    /** The account (an object) when the Portal accepts the password, null when it refuses; throws when it can't say. */
    async check(username, password, ip) {
      const r = await fetchImpl(`${base}/portal/api/apps/check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-app-key': cfg.key },
        body: JSON.stringify({ username, password, ip }),
        signal: AbortSignal.timeout(8000),
      })
      const j = await r.json().catch(() => ({}))
      if (r.status === 429) throw Object.assign(new Error('too many attempts'), { tooMany: true })
      if (r.status === 200) return j
      if (r.status === 401 && !/app key/.test(j.error ?? '')) return null
      throw new Error(j.error ?? `Portal answered HTTP ${r.status}`)
    },
  }
}
