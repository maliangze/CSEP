type TransportFailure = 'network' | 'timeout' | 'dns' | 'dns-temporary' | 'refused' | 'interrupted' | 'unreachable' | 'certificate-expired' | 'certificate-invalid'

/** Recognize transport failures without treating arbitrary TypeErrors or cancellation as networking. */
export function transportFailure(error: unknown): TransportFailure | null { return classifyTransport(error, 0, true) }

function classifyTransport(error: unknown, depth: number, includeCertificates: boolean): TransportFailure | null {
  if (!error || typeof error !== 'object' || depth > 4) return null
  const value = error as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown; errors?: unknown }
  if (value.name === 'AbortError') return null
  const code = typeof value.code === 'string' ? value.code : ''
  if (value.name === 'TimeoutError' || value.name === 'APIConnectionTimeoutError' || value.message === 'Request timed out.' ||
    ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) return 'timeout'
  const nested = classifyTransport(value.cause, depth + 1, includeCertificates)
  if (nested) return nested
  if (Array.isArray(value.errors)) {
    const kinds = value.errors.slice(0, 20).map(item => classifyTransport(item, depth + 1, includeCertificates)).filter(kind => kind !== null)
    if (kinds.includes('timeout')) return 'timeout'
    if (kinds.length) return new Set(kinds).size === 1 ? kinds[0] ?? null : 'network'
  }
  switch (code) {
    case 'ENOTFOUND': return 'dns'
    case 'EAI_AGAIN': return 'dns-temporary'
    case 'ECONNREFUSED': return 'refused'
    case 'ECONNRESET': case 'EPIPE': case 'UND_ERR_SOCKET': return 'interrupted'
    case 'ENETUNREACH': case 'EHOSTUNREACH': return 'unreachable'
    case 'CERT_HAS_EXPIRED': if (includeCertificates) return 'certificate-expired'; break
    case 'ERR_TLS_CERT_ALTNAME_INVALID': case 'DEPTH_ZERO_SELF_SIGNED_CERT': case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY': if (includeCertificates) return 'certificate-invalid'; break
  }
  return error instanceof TypeError && /^(?:fetch failed|failed to fetch|network request failed|load failed)$/i.test(error.message)
    ? 'network' : null
}

export function transportKind(error: unknown): 'network' | 'timeout' | null {
  // Keep the legacy categories used by retry and fallback policies unchanged.
  const failure = classifyTransport(error, 0, false)
  return failure === 'timeout' ? 'timeout' : failure ? 'network' : null
}
