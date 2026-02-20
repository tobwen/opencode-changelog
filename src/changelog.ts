import fs from "fs/promises"
import { homedir, platform } from "os"
import path from "path"

const CHANGELOG_URL = "https://opencode.ai/changelog.json"
const CACHE_DIR_NAME = "changelog-plugin"
const CACHE_FILE_NAME = "changelog.json"
const CACHE_META_FILE_NAME = "changelog.meta.json"
const FETCH_TIMEOUT_MS = 5000
const FETCH_MAX_ATTEMPTS = 3
const FILE_ENCODING = "utf8" as const
const OPENCODE_DIR = "opencode"
const ISO_DATE_PREFIX_LENGTH = 10

type ChangelogSection = {
  title: string
  items: string[]
}

type ChangelogRelease = {
  tag: string
  date: string
  url?: string
  sections: ChangelogSection[]
}

type ChangelogPayload = {
  releases: ChangelogRelease[]
}

type ChangelogCacheMetadata = {
  etag?: string
  lastModified?: string
  updatedAt: string
}

type ChangelogCache = {
  payload?: ChangelogPayload
  metadata?: ChangelogCacheMetadata
}

/**
 * Safely casts a value to string or returns null.
 * Used for type-safe parsing of untrusted JSON data.
 */
function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

/**
 * Safely casts a value to a string array, filtering out non-string entries.
 * Used for type-safe parsing of untrusted JSON data.
 */
function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string")
}

type ParsePayloadOptions = {
  strict?: boolean
}

/**
 * Converts raw changelog JSON into the internal payload shape.
 * Skips malformed entries to remain resilient to upstream schema changes.
 * In strict mode we fail fast for invalid top-level payloads.
 */
function parsePayload(
  value: unknown,
  options: ParsePayloadOptions = {},
): ChangelogPayload {
  const strict = options.strict ?? true

  if (!value || typeof value !== "object") {
    if (strict) throw new Error(`Unexpected changelog payload: expected object, got ${typeof value}`)
    return { releases: [] }
  }

  const rawReleases = (value as { releases?: unknown }).releases
  if (!Array.isArray(rawReleases)) {
    if (strict) throw new Error("Unexpected changelog payload: 'releases' property is missing or not an array")
    return { releases: [] }
  }

  const releases: ChangelogRelease[] = []

  for (const release of rawReleases) {
    if (!release || typeof release !== "object") continue

    const raw = release as {
      tag?: unknown
      date?: unknown
      url?: unknown
      sections?: unknown
    }

    const tag = asString(raw.tag)
    const date = asString(raw.date)
    if (!tag || !date) continue

    const sections: ChangelogSection[] = []
    if (Array.isArray(raw.sections)) {
      for (const section of raw.sections) {
        if (!section || typeof section !== "object") continue
        const sectionTitle = asString((section as { title?: unknown }).title)
        // Keep rendering resilient to upstream schema drift.
        // We skip malformed sections instead of failing the whole command.
        if (!sectionTitle) continue
        sections.push({
          title: sectionTitle,
          items: asStringArray((section as { items?: unknown }).items),
        })
      }
    }

    releases.push({
      tag,
      date,
      url: asString(raw.url) ?? undefined,
      sections,
    })
  }

  return { releases }
}

/**
 * Resolves the OS-specific cache directory path.
 * Follows platform conventions: LOCALAPPDATA on Windows, Library/Caches on
 * macOS, XDG_CACHE_HOME or ~/.cache on Linux.
 */
function getCacheDir(): string {
  const home = homedir()
  const currentPlatform = platform()

  if (currentPlatform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
    return path.join(base, OPENCODE_DIR, CACHE_DIR_NAME)
  }

  if (currentPlatform === "darwin") {
    return path.join(home, "Library", "Caches", OPENCODE_DIR, CACHE_DIR_NAME)
  }

  const base = process.env.XDG_CACHE_HOME || path.join(home, ".cache")
  return path.join(base, OPENCODE_DIR, CACHE_DIR_NAME)
}

/**
 * Resolves the cache file path.
 */
function getCacheFilePath(): string {
  return path.join(getCacheDir(), CACHE_FILE_NAME)
}

/**
 * Resolves the cache metadata file path.
 */
function getCacheMetadataPath(): string {
  return path.join(getCacheDir(), CACHE_META_FILE_NAME)
}

/**
 * Reads and validates the cached changelog payload.
 * Returns undefined on any error to allow falling back to fetching from the
 * remote server.
 */
async function readCachePayload(): Promise<ChangelogPayload | undefined> {
  try {
    const text = await fs.readFile(getCacheFilePath(), FILE_ENCODING)
    return parsePayload(JSON.parse(text))
  } catch {
    return undefined
  }
}

/**
 * Reads cache metadata used for conditional HTTP requests.
 * Returns undefined if metadata is missing or malformed.
 */
async function readCacheMetadata(): Promise<ChangelogCacheMetadata | undefined> {
  try {
    const text = await fs.readFile(getCacheMetadataPath(), FILE_ENCODING)
    const parsed = JSON.parse(text) as { etag?: unknown; lastModified?: unknown; updatedAt?: unknown }
    if (typeof parsed.updatedAt !== "string") {
      return undefined
    }
    return {
      etag: typeof parsed.etag === "string" ? parsed.etag : undefined,
      lastModified: typeof parsed.lastModified === "string" ? parsed.lastModified : undefined,
      updatedAt: parsed.updatedAt,
    }
  } catch {
    return undefined
  }
}

/**
 * Reads both payload and metadata from the cache concurrently.
 * Uses Promise.all to avoid waiting for one read before starting the other.
 */
async function readCache(): Promise<ChangelogCache> {
  const [payload, metadata] = await Promise.all([readCachePayload(), readCacheMetadata()])
  return { payload, metadata }
}

/**
 * Persists both payload and validators (etag/last-modified) for conditional requests.
 * Preserves previous cache validators if the current response omits them,
 * ensuring continued conditional requests after upstream format changes.
 */
async function writeCache(options: {
  rawPayload: string
  responseHeaders: Headers
  previousMetadata?: ChangelogCacheMetadata
}): Promise<void> {
  const cacheDir = getCacheDir()
  await fs.mkdir(cacheDir, { recursive: true })

  await fs.writeFile(getCacheFilePath(), options.rawPayload, FILE_ENCODING)

  // Keep previous validators if the server omits them in a 200 response.
  // This avoids weakening conditional requests after intermediary/proxy hops.
  const metadata: ChangelogCacheMetadata = {
    etag: options.responseHeaders.get("etag") || options.previousMetadata?.etag,
    lastModified: options.responseHeaders.get("last-modified") || options.previousMetadata?.lastModified,
    updatedAt: new Date().toISOString(),
  }
  await fs.writeFile(getCacheMetadataPath(), JSON.stringify(metadata), FILE_ENCODING)
}

/**
 * Performs a single HTTP fetch attempt with timeout and caching headers.
 */
async function fetchWithTimeoutAndCache(
  requestHeaders: Record<string, string>,
): Promise<Response> {
  const abortController = new AbortController()
  const timeoutId = setTimeout(() => abortController.abort(), FETCH_TIMEOUT_MS)

  try {
    return await fetch(CHANGELOG_URL, {
      headers: requestHeaders,
      signal: abortController.signal,
    })
  } finally {
    clearTimeout(timeoutId)
  }
}

type FetchChangelogResult = {
  payload: ChangelogPayload
  warning?: string
}

/**
 * Fetches changelog JSON with conditional caching, bounded retries, and offline fallback.
 * Uses ETag and Last-Modified headers for conditional requests and performs at most
 * three attempts with a 5s timeout each before failing or falling back to cache.
 */
export async function fetchChangelogWithStatus(): Promise<FetchChangelogResult> {
  const cache = await readCache()

  const requestHeaders: Record<string, string> = {
    accept: "application/json",
  }
  if (cache.metadata?.etag) requestHeaders["if-none-match"] = cache.metadata.etag
  if (cache.metadata?.lastModified) requestHeaders["if-modified-since"] = cache.metadata.lastModified

  const retryErrors: Error[] = []

  for (let attempt = 1; attempt <= FETCH_MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetchWithTimeoutAndCache(requestHeaders)

      if (response.status === 304) {
        if (cache.payload) return { payload: cache.payload }
        throw new Error("Changelog server returned 304 but cache is missing")
      }

      if (!response.ok) {
        throw new Error(`Changelog request to ${CHANGELOG_URL} failed (${response.status})`)
      }

      const rawPayload = await response.text()
      const payload = parsePayload(JSON.parse(rawPayload))
      await writeCache({ rawPayload, responseHeaders: response.headers, previousMetadata: cache.metadata })
      return { payload }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      retryErrors.push(err)

      const isFatalError =
        err.message.includes("304 but cache is missing") ||
        err.message.includes("Unexpected changelog payload") ||
        err.message.includes("response is not valid JSON")

      if (isFatalError || attempt >= FETCH_MAX_ATTEMPTS) {
        break
      }
    }
  }

  if (cache.payload) {
    const errorSummary = retryErrors.map((e, i) => `Attempt ${i + 1}: ${e.message}`).join("; ")
    return {
      payload: cache.payload,
      warning: `Live changelog fetch failed after ${FETCH_MAX_ATTEMPTS} attempts. Showing cached data. ${errorSummary}`,
    }
  }

  const errorSummary = retryErrors.map((e, i) => `Attempt ${i + 1}: ${e.message}`).join("; ")
  throw new Error(`Changelog fetch failed after ${FETCH_MAX_ATTEMPTS} attempts. ${errorSummary}`)
}

/**
 * Backward-compatible wrapper that returns payload only.
 */
export async function fetchChangelog(): Promise<ChangelogPayload> {
  const result = await fetchChangelogWithStatus()
  return result.payload
}

/**
 * Normalizes user-provided command arguments into safe printable text.
 * Removes control characters and normalizes Unicode to prevent bypassing
 * filters or causing rendering issues.
 */
function normalizeInputText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined

  const normalized = value
    // NFKC prevents visually similar Unicode forms from bypassing matching.
    .normalize("NFKC")
    // Drop control characters so command arguments stay single-line and printable.
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()

  return normalized.length > 0 ? normalized : undefined
}

/**
 * Produces a normalized lowercase section filter array from command input.
 * Supports comma-separated values like "core,tui".
 * Filters out empty strings and trims whitespace.
 */
function normalizeSectionFilter(value: unknown): string[] | undefined {
  const normalized = normalizeInputText(value)?.toLowerCase()
  if (!normalized) return undefined
  return normalized
    .split(",")
    .map((section) => section.trim())
    .filter((section) => section.length > 0)
}

/**
 * Produces normalized section filter and label from command input in one pass.
 * Returns both the original normalized label (for display) and the parsed filter
 * array (for matching), performing normalization only once.
 */
function parseSectionFilterInput(value: unknown): { label: string | undefined; filter: string[] | undefined } {
  const normalized = normalizeInputText(value)
  if (!normalized) return { label: undefined, filter: undefined }

  const filter = normalizeSectionFilter(normalized)

  return {
    label: normalized,
    filter: filter && filter.length > 0 ? filter : undefined,
  }
}

/**
 * Checks whether a section title matches the optional section filter array.
 * Supports both exact matches and partial substring matches (e.g., "desk"
 * matches "Desktop").
 */
function sectionMatches(title: string, sectionFilter?: string[]): boolean {
  if (!sectionFilter || sectionFilter.length === 0) return true
  const normalizedTitle = title.toLowerCase()
  return sectionFilter.some((filter) => normalizedTitle === filter || normalizedTitle.includes(filter))
}

/**
 * Formats a release date into ISO (YYYY-MM-DD) when possible.
 * Returns the original value if parsing fails, preserving upstream data
 * rather than dropping it.
 */
function formatDate(value: string): string {
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return parsed.toISOString().slice(0, ISO_DATE_PREFIX_LENGTH)
}

/**
 * Renders changelog payload with markdown for display.
 * Handles malformed payload entries gracefully by skipping them instead of
 * failing the entire message generation.
 */
function buildChangelogMessage(
  payload: ChangelogPayload | null | undefined,
  options?: { sectionFilter?: string[]; sectionFilterLabel?: string },
): string {
  const sectionFilter = options?.sectionFilter
  const sectionFilterLabel = options?.sectionFilterLabel

  const lines: string[] = ["# OpenCode Changelog"]
  const releases = Array.isArray(payload?.releases) ? payload.releases : []

  if (sectionFilterLabel) {
    lines.push(`Section filter: **${sectionFilterLabel}**`)
  }

  lines.push("")

  let releaseCount = 0
  for (const release of [...releases].reverse()) {
    if (
      !release ||
      typeof release.tag !== "string" ||
      typeof release.date !== "string" ||
      !Array.isArray(release.sections)
    ) {
      continue
    }
    const matchingSections = release.sections
      .filter((section): section is ChangelogSection => {
        if (!section || typeof section !== "object") return false
        const rawSection = section as { title?: unknown; items?: unknown }
        return (
          typeof rawSection.title === "string" &&
          Array.isArray(rawSection.items) &&
          rawSection.items.every((item) => typeof item === "string")
        )
      })
      .filter((section) => sectionMatches(section.title, sectionFilter))
      .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }))
    if (matchingSections.length === 0) continue

    releaseCount += 1
    const releaseUrl = sectionFilter ? undefined : release.url
    const dateStr = formatDate(release.date)
    const releaseTitle = releaseUrl
      ? `## ${release.tag} (${dateStr})\n${releaseUrl}`
      : `## ${release.tag} (${dateStr})`
    lines.push(releaseTitle)

    for (const section of matchingSections) {
      const hideSectionTitle = sectionFilter && sectionFilter.length === 1
      if (!hideSectionTitle) {
        lines.push(`### ${section.title}`)
      }
      if (section.items.length === 0) {
        lines.push("* No listed changes")
      } else {
        for (const item of section.items) {
          lines.push(`* ${item}`)
        }
      }
    }

    lines.push("")
  }

  if (releaseCount === 0) {
    return sectionFilterLabel
      ? `# OpenCode Changelog\n\nNo changelog entries found for section **${sectionFilterLabel}**`
      : "# OpenCode Changelog\n\nNo changelog entries found."
  }

  return lines.join("\n").trimEnd()
}

export {
  buildChangelogMessage,
  normalizeInputText,
  normalizeSectionFilter,
  parsePayload,
  parseSectionFilterInput,
  sectionMatches,
}
