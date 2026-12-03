/**
 * Sanitized endpoint summaries and secret redaction for the settings panel.
 *
 * A panel row must never receive the expanded connection configuration. The
 * MCP loader resolves `${NAME}` references before the panel sees a server, so a
 * naive `command + args` or `url` display would print credentials into the
 * browser response. This module reduces a server to what the table actually
 * needs:
 *
 * - stdio: only the executable's basename;
 * - remote: `protocol//host[:port]` plus a path whose sensitive or high-entropy
 *   segments are cut off; userinfo, query and fragment never survive.
 *
 * Probe errors and warnings can still quote the original URL, headers or CLI
 * arguments. {@link collectSensitiveValues} gathers the expanded values and
 * {@link redactSensitive} removes them (and common URL/header/flag shapes) from
 * any text before it reaches the panel, the cache, or a log line.
 *
 * @module dsh-pms/endpoint-summary
 */

/** Transport fallback when a server declares neither command nor url. */
export const UNKNOWN_ENDPOINT = '?'
/** Placeholder for a loader expression, which cannot be displayed safely. */
export const RUNTIME_EXPRESSION = '（运行时表达式）'
/** Placeholder for a value that cannot be parsed without risking a leak. */
export const HIDDEN_ENDPOINT = '（已隐藏的连接地址）'
/** Replacement for a redacted value. */
export const REDACTED = '[已隐藏]'
/** Most path segments kept in a remote endpoint summary. */
const MAX_PATH_SEGMENTS = 4

/** Path segments that commonly carry credentials. */
const SENSITIVE_SEGMENT = /(?:token|api[-_]?key|apikey|secret|password|passwd|pwd|auth|credential|signature|session|bearer)/i
/** Configuration keys whose values are treated as secrets. */
const SENSITIVE_KEY = /(?:token|api[-_]?key|apikey|secret|password|passwd|pwd|authorization|auth|credential|signature|sig|jwt|session)/i
/** Path segments that name a credential slot rather than hold one. */
const SENSITIVE_KEYWORD = /^(?:tokens?|api[-_]?keys?|apikeys?|secrets?|passwords?|passwd|pwd|auth(?:orization)?|credentials?|sig(?:nature)?|jwt|session|bearer)$/i
/** A conservative static route segment: short, lower-case-ish, no separators. */
const SAFE_ROUTE_SEGMENT = /^[a-z0-9][a-z0-9_-]{0,23}$/i
/** JWT/base64url shape: three or more dot-separated token parts. */
const JWT_SEGMENT = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,}$/
/** `${NAME}` references left unevaluated in a profile row. */
const ENV_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/**
 * Whether a value is a plain mapping (not an array or `null`).
 * @param value - candidate.
 * @returns True for non-array objects.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Decode one URL path segment without failing on malformed escapes.
 * @param value - segment.
 * @returns The decoded segment, or the original.
 */
function decodeSegment(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Whether a path segment looks like a credential rather than a route name.
 * @param segment - decoded path segment.
 * @returns True when the segment should not be shown.
 */
function isSensitiveSegment(segment) {
  if (SENSITIVE_SEGMENT.test(segment)) return true
  if (/^(?:sig|jwt)$/i.test(segment)) return true
  if (/[@:]/.test(segment)) return true
  /* A JWT (or any dot-separated token family) must never be treated as a route
     name just because its header starts with ``eyJ...``. */
  if (segment.length >= 8 && JWT_SEGMENT.test(segment)) return true
  /* Base64-ish tokens with a character class that a route name would not use. */
  if (segment.length >= 8 && /^(?=.*[+/=~])[A-Za-z0-9+/=~]+$/.test(segment)) return true
  /* A long segment that mixes dots and other token punctuation. */
  if (segment.length >= 16 && /[.+=~]/.test(segment) && /^[A-Za-z0-9._+=~-]+$/.test(segment)) return true
  /* Credentials often look like route names at a glance. Cut the obvious
     shapes: an upper-case opaque token, or a mixed letter/digit token that is
     too long to be a normal version segment. */
  if (segment.length >= 8 && /^[A-Z0-9_-]+$/.test(segment)) return true
  if (segment.length >= 8 && /\d/.test(segment) && /[A-Za-z]/.test(segment) && /^[A-Za-z0-9_-]+$/.test(segment)) {
    return true
  }
  if (segment.length >= 16 && /^[A-Za-z0-9]+$/.test(segment)) return true
  /* A long hyphenated token; a route name such as "mcp-server-endpoint"
     stays readable because it is not long enough. */
  if (segment.length >= 32 && /^[A-Za-z0-9._~-]+$/.test(segment)) return true
  return false
}

/**
 * Whether one decoded path segment is a conservative static route name.
 * @param segment - decoded segment.
 * @returns True only for a short route-shaped, non-token segment.
 */
function isSafeRouteSegment(segment) {
  return SAFE_ROUTE_SEGMENT.test(segment) && !isSensitiveSegment(segment)
}

/**
 * Keep only the safe part of a remote path.
 * @param pathname - `URL.pathname`.
 * @returns `''` or a leading-slash path, elided with `…` when cut.
 */
function safePath(pathname) {
  const segments = String(pathname)
    .split('/')
    .filter((segment) => segment.length > 0)
  if (segments.length === 0) return ''
  const kept = []
  let cut = false
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (!isSafeRouteSegment(decodeSegment(segment))) {
      cut = true
      break
    }
    kept.push(segment)
    if (kept.length >= MAX_PATH_SEGMENTS) {
      if (index < segments.length - 1) cut = true
      break
    }
  }
  const path = kept.length > 0 ? `/${kept.join('/')}` : ''
  return cut ? `${path}/…` : path
}

/**
 * Read a url-like configuration value without evaluating it.
 * @param value - string, URL, or the loader's marker object.
 * @returns A string, a placeholder, or `undefined`.
 */
function remoteText(value) {
  if (typeof value === 'string') return value
  if (value instanceof URL) return value.href
  if (!isPlainObject(value)) return undefined
  if (typeof value.__jsExpr === 'string' || typeof value.expression === 'string' || typeof value.source === 'string') {
    return RUNTIME_EXPRESSION
  }
  for (const key of ['value', 'href']) {
    if (typeof value[key] === 'string') return remoteText(value[key])
  }
  return RUNTIME_EXPRESSION
}

/**
 * Summarize a remote MCP endpoint.
 * @param value - configured `url` / `href` value.
 * @returns `protocol//host[:port][/safe/path]`.
 */
export function summarizeRemote(value) {
  const text = remoteText(value)
  if (typeof text !== 'string' || text.trim().length === 0) return UNKNOWN_ENDPOINT
  if (text === RUNTIME_EXPRESSION) return text
  const raw = text.trim()
  if (raw.includes('${')) return RUNTIME_EXPRESSION
  let candidate = raw
  if (candidate.startsWith('//')) candidate = `https:${candidate}`
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) return HIDDEN_ENDPOINT
  let url
  try {
    url = new URL(candidate)
  } catch {
    return HIDDEN_ENDPOINT
  }
  if (url.host.length === 0) return HIDDEN_ENDPOINT
  return `${url.protocol}//${url.host}${safePath(url.pathname)}`
}

/**
 * Summarize a stdio server's command without its arguments or environment.
 * @param config - resolved server configuration.
 * @returns The executable basename, a marker, or `?`.
 */
export function summarizeStdio(config) {
  const command = config?.command
  if (typeof command === 'string') {
    const trimmed = command.trim()
    if (trimmed.length === 0) return UNKNOWN_ENDPOINT
    /* Arguments belong in `args`; taking the first token also keeps a command
       line that was pasted into the field from exposing a trailing secret. A
       quoted executable path is read up to its closing quote. */
    const quoted = /^(["'])(.*?)\1/.exec(trimmed)
    const first = (quoted === null ? trimmed.split(/\s+/)[0] : quoted[2]).replace(/^["']|["']$/g, '')
    /* A command field is executable text, not a display label. A URL, a user
       handle, a quoted/space-bearing path, or a stray quote must not be shown
       as if it were a command name. */
    if (first.includes('://') || first.includes('@') || /\s/.test(first) || /["'`]/.test(first)) {
      return HIDDEN_ENDPOINT
    }
    const base = first.split(/[\\/]/).filter((part) => part.length > 0).at(-1)
    if (base === undefined || base.length === 0 || base.includes('://') || base.includes('@') || /["'`]/.test(base)) {
      return HIDDEN_ENDPOINT
    }
    return base.length > 48 ? `${base.slice(0, 47)}…` : base
  }
  if (isPlainObject(command)) return RUNTIME_EXPRESSION
  return UNKNOWN_ENDPOINT
}

/**
 * Build the safe panel fields for one server.
 * @param config - resolved server configuration.
 * @returns `{ transport, endpoint }`.
 */
export function summarizeServer(config) {
  const transport = config?.transport === 'stdio' ? 'stdio' : 'streamable-http'
  return {
    transport,
    endpoint: transport === 'stdio' ? summarizeStdio(config) : summarizeRemote(config?.url)
  }
}

/**
 * Collect every expanded secret-looking value reachable from a server config.
 *
 * The result is intentionally a little broad: redacting a harmless argument
 * from an error message is preferable to leaking an API key. Values shorter
 * than three characters are ignored so replacing a one-letter environment
 * variable does not destroy the rest of the message.
 *
 * @param config - one server configuration or an array of them.
 * @param env - environment used to resolve `${NAME}` references that are still
 *   unevaluated in a profile row.
 * @returns Unique values, longest first.
 */
export function collectSensitiveValues(config, env = process.env) {
  const values = new Set()

  function add(value) {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (trimmed.length < 3) return
    values.add(trimmed)
    try {
      const decoded = decodeURIComponent(trimmed)
      if (decoded !== trimmed && decoded.length >= 3) values.add(decoded)
    } catch {
      /* not percent-encoded */
    }
  }

  function addEnvReferences(text) {
    if (typeof text !== 'string' || env === undefined || env === null) return
    ENV_REFERENCE.lastIndex = 0
    let match
    while ((match = ENV_REFERENCE.exec(text)) !== null) {
      const value = env[match[1]]
      if (value !== undefined) add(String(value))
    }
  }

  function addHeader(value) {
    add(value)
    if (typeof value !== 'string') return
    const match = /^(?:bearer|basic|token)\s+(.+)$/i.exec(value.trim())
    if (match !== null) add(match[1])
  }

  function addArg(value) {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    /* A bare flag (`--api-key`) names a secret slot; the following argument is
       the value and is collected on its own. */
    if (!/^--?[^=\s]+$/.test(trimmed)) add(trimmed)
    const match = /^--?[^=\s]+=(.+)$/.exec(trimmed)
    if (match !== null) add(match[1])
    const bearer = /\bBearer\s+(.+)$/i.exec(trimmed)
    if (bearer !== null) add(bearer[1])
  }

  function addCommand(value) {
    if (value instanceof URL) {
      addUrl(value)
      return
    }
    if (typeof value !== 'string') return
    let recognized = false
    for (const match of value.matchAll(/(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s"'<>]+/g)) {
      addUrl(match[0].replace(/[),.;]+$/, ''))
      recognized = true
    }
    const flags = /(?:^|\s)--?[A-Za-z0-9_-]*(?:token|key|secret|password|passwd)[A-Za-z0-9_-]*(?:\s+|=)(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gi
    for (const match of value.matchAll(flags)) {
      add(match[1] ?? match[2] ?? match[3])
      recognized = true
    }
    const assignments = /\b(?:token|api[-_]?key|apikey|secret|password|passwd|pwd)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/gi
    for (const match of value.matchAll(assignments)) {
      add(match[1] ?? match[2] ?? match[3])
      recognized = true
    }
    for (const match of value.matchAll(/\bBearer\s+([^\s"']+)/gi)) {
      add(match[1])
      recognized = true
    }
    if (recognized || value.includes('@')) add(value)
  }

  function addUrl(value) {
    if (value instanceof URL) {
      addUrl(value.href)
      return
    }
    add(value)
    if (typeof value !== 'string') return
    const raw = value.trim()
    if (raw.length === 0) return
    addEnvReferences(raw)
    try {
      const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
      add(url.password)
      try {
        add(decodeURIComponent(url.password))
      } catch {
        /* keep the encoded form only */
      }
      for (const parameter of url.searchParams.values()) add(parameter)
      const fragment = url.hash.startsWith('#') ? url.hash.slice(1) : url.hash
      add(fragment)
      if (fragment.length > 0) {
        for (const parameter of new URLSearchParams(fragment).values()) add(parameter)
      }
      const segments = url.pathname.split('/').filter((segment) => segment.length > 0)
      for (let index = 0; index < segments.length; index += 1) {
        const segment = segments[index]
        const decoded = decodeSegment(segment)
        if (!isSensitiveSegment(decoded)) continue
        /* The keyword itself is not a secret; the following segment is. A
           value-like segment (an opaque token) is collected directly. `add`
           records both the encoded and decoded spellings. */
        if (SENSITIVE_KEYWORD.test(decoded)) {
          if (index + 1 < segments.length) add(segments[index + 1])
        } else {
          add(segment)
        }
      }
    } catch {
      /* an unparseable URL is still collected in full above */
    }
  }

  function addAny(value, key, depth) {
    if (depth > 8) return
    if (value instanceof URL) {
      addUrl(value)
      return
    }
    if (typeof value === 'string') {
      addEnvReferences(value)
      if (key === 'url' || key === 'href') addUrl(value)
      else if (key === 'args') addArg(value)
      else if (key === 'command') addCommand(value)
      else if (typeof key === 'string' && SENSITIVE_KEY.test(key)) add(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (key === 'args' && typeof item === 'string') addArg(item)
        else addAny(item, key, depth + 1)
      }
      return
    }
    if (!isPlainObject(value)) return
    for (const [childKey, child] of Object.entries(value)) {
      if (childKey === 'env' && isPlainObject(child)) {
        for (const [name, item] of Object.entries(child)) {
          /* Every value in an `env` map can be a credential, including a
             literal one whose variable name does not look sensitive. */
          if (typeof item === 'string') add(item)
          else addAny(item, name, depth + 1)
          if (env !== undefined && env !== null && typeof env[name] === 'string') add(env[name])
        }
        continue
      }
      if (childKey === 'headers' && isPlainObject(child)) {
        for (const item of Object.values(child)) {
          if (typeof item === 'string') addHeader(item)
          else if (Array.isArray(item)) {
            for (const entry of item) {
              if (typeof entry === 'string') addHeader(entry)
            }
          } else addAny(item, childKey, depth + 1)
        }
        continue
      }
      if (childKey === 'args') {
        addAny(child, 'args', depth + 1)
        continue
      }
      if (childKey === 'command') {
        addCommand(child)
        continue
      }
      if (childKey === 'url' || childKey === 'href') {
        addUrl(child)
        continue
      }
      if (childKey === 'value' || childKey === 'expression' || childKey === 'source') {
        add(child)
        continue
      }
      if (SENSITIVE_KEY.test(childKey)) {
        addAny(child, childKey, depth + 1)
        continue
      }
      addAny(child, childKey, depth + 1)
    }
  }

  addAny(config, undefined, 0)
  return [...values].sort((left, right) => right.length - left.length)
}

/**
 * Replace URLs in arbitrary text with their sanitized summary.
 * @param text - input.
 * @returns Text whose URL-shaped substrings are safe to display.
 */
function redactUrls(text) {
  return text.replace(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>)\]}]+/g, (match) => {
    const summary = summarizeRemote(match)
    return summary === UNKNOWN_ENDPOINT ? HIDDEN_ENDPOINT : summary
  })
}

/**
 * Remove known secrets and common credential shapes from a string.
 * @param value - text or thrown value.
 * @param secrets - values from {@link collectSensitiveValues}.
 * @returns A displayable string.
 */
export function redactSensitive(value, secrets = []) {
  let text = String(value)
  /* Sanitize URL-shaped text first: once a secret has been replaced with a
     bracketed marker inside a URL, the URL matcher would stop at the marker and
     leave the host/query suffix visible. */
  text = redactUrls(text)
  const known = Array.isArray(secrets)
    ? secrets.filter((secret) => typeof secret === 'string' && secret.length >= 3).sort((left, right) => right.length - left.length)
    : []
  for (const secret of known) text = text.split(secret).join(REDACTED)
  text = text.replace(/([?&][^=\s&#]+=)[^&#\s"']+/g, `$1${REDACTED}`)
  /* A parser snippet may elide the scheme (`….example/token/SECRET`), so the
     URL matcher cannot see it. Redact a credential-looking path segment even
     when only the suffix of the URL survives in the message. */
  text = text.replace(
    /(\/(?:token|api[-_]?key|apikey|secret|password|passwd|pwd|auth|credential|signature|sig|jwt|session|bearer)\/)([^/\s"'?#<>]+)/gi,
    `$1${REDACTED}`
  )
  /* The same elided snippet may hide the credential behind a neutral segment
     (`…/api/FAKE_TOKEN`). Redact opaque-looking path segments as well. */
  text = text.replace(/(\/)([A-Z0-9_-]{8,})(?=[/?#\s"'\]}),;]|$)/g, `$1${REDACTED}`)
  text = text.replace(/(\/)([A-Za-z0-9]{16,})(?=[/?#\s"'\]}),;]|$)/g, `$1${REDACTED}`)
  /* Single segment only: a slash inside the class would swallow several path
     components (``/tmp/foo/.dsh/mcp.yml``) and corrupt a normal local path. */
  text = text.replace(
    /(\/)([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,})(?=[/?#\s"'\]}),;]|$)/g,
    (match, slash, token) => {
      const parts = token.split('.')
      const jwtLike = parts.length === 3 && parts.every((part) => part.length >= 8) && token.length >= 24
      return token.startsWith('eyJ') || jwtLike || token.length >= 32 ? `${slash}${REDACTED}` : match
    }
  )
  text = text.replace(/(\/)((?=[A-Za-z0-9+=~]*[+=~])[A-Za-z0-9+=~]{8,})(?=[/?#\s"'\]}),;]|$)/g, `$1${REDACTED}`)
  text = text.replace(/(\/)([^\s"'/?#]*@[^\s"'/?#]*)(?=[/?#\s"']|$|[),;])/g, `$1${REDACTED}`)
  text = text.replace(
    /(\b(?:authorization|proxy-authorization)\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;"'}]+/gi,
    `$1${REDACTED}`
  )
  text = text.replace(
    /(\b(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|passwd|pwd|secret|token|sig(?:nature)?)\b\s*[:=]\s*)(["']?)[^"'\s,;}]+/gi,
    `$1$2${REDACTED}`
  )
  text = text.replace(
    /(--?[A-Za-z0-9_-]*(?:token|key|secret|password|passwd)[A-Za-z0-9_-]*\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi,
    `$1${REDACTED}`
  )
  text = text.replace(
    /(--?[A-Za-z0-9_-]*(?:token|key|secret|password|passwd)[A-Za-z0-9_-]*=)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi,
    `$1${REDACTED}`
  )
  return text.replace(/(\bBearer\s+)[A-Za-z0-9._~+/-]+=*/g, `$1${REDACTED}`)
}

/**
 * Deep-copy a value, redacting every string.
 * @param value - probe outcome fragment.
 * @param secrets - values from {@link collectSensitiveValues}.
 * @param depth - recursion guard.
 * @returns A displayable copy.
 */
export function sanitizeValue(value, secrets = [], depth = 0) {
  if (typeof value === 'string') return redactSensitive(value, secrets)
  if (value instanceof Error) return redactSensitive(value.message, secrets)
  if (value instanceof URL) return redactSensitive(value.href, secrets)
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, secrets, depth + 1))
  if (isPlainObject(value) && depth < 8) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeValue(item, secrets, depth + 1)]))
  }
  return value
}
