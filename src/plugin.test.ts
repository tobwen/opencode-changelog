import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  buildChangelogMessage,
  fetchChangelog,
  fetchChangelogWithStatus,
  normalizeInputText,
  normalizeSectionFilter,
  parseSectionFilterInput,
  parsePayload,
  sectionMatches,
} from "./changelog.js"

/**
 * Test suite for changelog fetching with caching and offline fallback.
 * Verifies conditional HTTP requests, cache invalidation, and fallback behavior
 * when the remote server is unavailable.
 */
describe("fetchChangelog", () => {
  let cacheRoot = ""
  const originalFetch = globalThis.fetch
  const originalXdgCacheHome = process.env.XDG_CACHE_HOME

  beforeEach(async () => {
    cacheRoot = await mkdtemp(path.join(tmpdir(), "opencode-changelog-plugin-"))
    process.env.XDG_CACHE_HOME = cacheRoot
  })

  afterEach(async () => {
    globalThis.fetch = originalFetch
    if (originalXdgCacheHome === undefined) {
      delete process.env.XDG_CACHE_HOME
    } else {
      process.env.XDG_CACHE_HOME = originalXdgCacheHome
    }
    await rm(cacheRoot, { recursive: true, force: true })
  })

  it("returns cached payload on 304 responses", async () => {
    const cacheDir = path.join(cacheRoot, "opencode", "changelog-plugin")
    const cachedPayload = {
      releases: [{ tag: "v1.0.0", date: "2026-02-13T00:00:00Z", sections: [{ title: "Core", items: ["Item"] }] }],
    }

    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "changelog.json"), JSON.stringify(cachedPayload), "utf8")
    await writeFile(path.join(cacheDir, "changelog.meta.json"), JSON.stringify({ etag: "etag-1", updatedAt: "now" }), "utf8")

    globalThis.fetch = vi.fn(async () => new Response(null, { status: 304 })) as typeof fetch

    await expect(fetchChangelog()).resolves.toEqual(cachedPayload)
  })

  it("throws on 304 responses when cache payload is missing", async () => {
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 304 })) as typeof fetch

    await expect(fetchChangelog()).rejects.toThrowError("Changelog server returned 304 but cache is missing")
  })

  it("falls back to cached payload when remote payload is malformed", async () => {
    const cacheDir = path.join(cacheRoot, "opencode", "changelog-plugin")
    const cachedPayload = {
      releases: [{ tag: "v1.0.2", date: "2026-02-15T00:00:00Z", sections: [{ title: "Core", items: [] }] }],
    }

    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "changelog.json"), JSON.stringify(cachedPayload), "utf8")
    await writeFile(path.join(cacheDir, "changelog.meta.json"), JSON.stringify({ etag: "etag-2", updatedAt: "now" }), "utf8")

    globalThis.fetch = vi.fn(async () => new Response("{}", { status: 200 })) as typeof fetch

    await expect(fetchChangelog()).resolves.toEqual(cachedPayload)
  })

  it("sends conditional request headers from cached metadata", async () => {
    const cacheDir = path.join(cacheRoot, "opencode", "changelog-plugin")
    const payload = {
      releases: [{ tag: "v1.1.0", date: "2026-02-16T00:00:00Z", sections: [{ title: "Core", items: ["Item"] }] }],
    }

    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "changelog.meta.json"), JSON.stringify({
      etag: "etag-3",
      lastModified: "Mon, 16 Feb 2026 00:00:00 GMT",
      updatedAt: "now",
    }), "utf8")

    globalThis.fetch = vi.fn(async (_input, init) => {
      const headers = new Headers(init?.headers)

      expect(headers.get("accept")).toBe("application/json")
      expect(headers.get("if-none-match")).toBe("etag-3")
      expect(headers.get("if-modified-since")).toBe("Mon, 16 Feb 2026 00:00:00 GMT")
      return new Response(JSON.stringify(payload), { status: 200 })
    }) as typeof fetch

    await expect(fetchChangelog()).resolves.toEqual(payload)
  })

  it("preserves previous cache validators when response omits them", async () => {
    const cacheDir = path.join(cacheRoot, "opencode", "changelog-plugin")
    const payload = {
      releases: [{ tag: "v1.1.1", date: "2026-02-16T00:00:00Z", sections: [{ title: "Core", items: ["Item"] }] }],
    }

    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "changelog.meta.json"), JSON.stringify({
      etag: "etag-4",
      lastModified: "Tue, 17 Feb 2026 00:00:00 GMT",
      updatedAt: "old",
    }), "utf8")

    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 })) as typeof fetch

    await fetchChangelog()

    const metadataText = await readFile(path.join(cacheDir, "changelog.meta.json"), "utf8")
    const metadata = JSON.parse(metadataText) as { etag?: string; lastModified?: string; updatedAt?: string }

    expect(metadata.etag).toBe("etag-4")
    expect(metadata.lastModified).toBe("Tue, 17 Feb 2026 00:00:00 GMT")
    expect(typeof metadata.updatedAt).toBe("string")
    expect(metadata.updatedAt).not.toBe("old")
  })

  it("falls back to cached payload when fetch throws", async () => {
    const cacheDir = path.join(cacheRoot, "opencode", "changelog-plugin")
    const cachedPayload = {
      releases: [{ tag: "v1.0.1", date: "2026-02-15T00:00:00Z", sections: [{ title: "Core", items: ["Cached"] }] }],
    }

    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "changelog.json"), JSON.stringify(cachedPayload), "utf8")

    const fetchMock = vi.fn(async () => {
      throw new Error("Network down")
    }) as typeof fetch

    globalThis.fetch = fetchMock

    await expect(fetchChangelog()).resolves.toEqual(cachedPayload)

    expect(fetchMock).toHaveBeenCalledTimes(3)
  }, 15000)

  it("returns a warning when cached payload is used after fetch failures", async () => {
    const cacheDir = path.join(cacheRoot, "opencode", "changelog-plugin")
    const cachedPayload = {
      releases: [{ tag: "v1.0.7", date: "2026-02-15T00:00:00Z", sections: [{ title: "Core", items: ["Cached"] }] }],
    }

    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "changelog.json"), JSON.stringify(cachedPayload), "utf8")

    globalThis.fetch = vi.fn(async () => {
      throw new Error("Network down")
    }) as typeof fetch

    const result = await fetchChangelogWithStatus()

    expect(result.payload).toEqual(cachedPayload)
    expect(result.warning).toMatch(/Live changelog fetch failed after 3 attempts/)
  }, 15000)

  it("retries on network failures up to 3 attempts", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("Network down")
    }) as typeof fetch

    globalThis.fetch = fetchMock

    await expect(fetchChangelog()).rejects.toThrowError(/Changelog fetch failed after 3 attempts.*Network down/)

    expect(fetchMock).toHaveBeenCalledTimes(3)
  }, 15000)

  it("stops retrying on first successful fetch", async () => {
    const payload = {
      releases: [{ tag: "v1.0.4", date: "2026-02-15T00:00:00Z", sections: [{ title: "Core", items: ["Item"] }] }],
    }

    let attemptCount = 0
    const fetchMock = vi.fn(async () => {
      attemptCount += 1
      if (attemptCount < 2) {
        throw new Error("Network down")
      }
      return new Response(JSON.stringify(payload), { status: 200 })
    }) as typeof fetch

    globalThis.fetch = fetchMock

    await expect(fetchChangelog()).resolves.toEqual(payload)

    expect(fetchMock).toHaveBeenCalledTimes(2)
  }, 20000)

  it("retries on HTTP errors up to 3 attempts and falls back to cache", async () => {
    const cacheDir = path.join(cacheRoot, "opencode", "changelog-plugin")
    const cachedPayload = {
      releases: [{ tag: "v1.0.6", date: "2026-02-15T00:00:00Z", sections: [{ title: "Core", items: ["Cached"] }] }],
    }

    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "changelog.json"), JSON.stringify(cachedPayload), "utf8")

    const fetchMock = vi.fn(async () => new Response(null, { status: 500 })) as typeof fetch
    globalThis.fetch = fetchMock

    await expect(fetchChangelog()).resolves.toEqual(cachedPayload)

    expect(fetchMock).toHaveBeenCalledTimes(3)
  }, 15000)

  it("falls back to cache after retry attempts when cache exists", async () => {
    const cacheDir = path.join(cacheRoot, "opencode", "changelog-plugin")
    const cachedPayload = {
      releases: [{ tag: "v1.0.5", date: "2026-02-15T00:00:00Z", sections: [{ title: "Core", items: ["Cached"] }] }],
    }

    await mkdir(cacheDir, { recursive: true })
    await writeFile(path.join(cacheDir, "changelog.json"), JSON.stringify(cachedPayload), "utf8")

    const fetchMock = vi.fn(async () => new Response(null, { status: 500 })) as typeof fetch
    globalThis.fetch = fetchMock

    await expect(fetchChangelog()).resolves.toEqual(cachedPayload)

    expect(fetchMock).toHaveBeenCalledTimes(3)
  }, 15000)
})

/**
 * Test suite for parsing raw changelog JSON into the internal payload shape.
 * Verifies resilience to malformed data and strict/non-strict parsing modes.
 */
describe("parsePayload", () => {
  it("parses valid releases and sections", () => {
    const payload = parsePayload({
      releases: [
        {
          tag: "v1.0.0",
          date: "2026-02-13T00:00:00Z",
          sections: [{ title: "TUI", items: ["Update item"] }],
        },
      ],
    })

    expect(payload.releases).toHaveLength(1)
    expect(payload.releases[0]?.sections[0]?.title).toBe("TUI")
  })

  it("skips malformed releases instead of failing", () => {
    const payload = parsePayload({
      releases: [{ bad: true }, { tag: "v1.0.1", date: "2026-02-13T00:00:00Z", sections: [] }],
    })

    expect(payload.releases).toHaveLength(1)
    expect(payload.releases[0]?.tag).toBe("v1.0.1")
  })

  it("throws when payload does not have releases in strict mode", () => {
    expect(() => parsePayload({})).toThrowError("Unexpected changelog payload")
  })

  it("returns empty releases for malformed top-level payload in non-strict mode", () => {
    expect(parsePayload({}, { strict: false })).toEqual({ releases: [] })
    expect(parsePayload(null, { strict: false })).toEqual({ releases: [] })
    expect(parsePayload("oops", { strict: false })).toEqual({ releases: [] })
  })

  it("parses payload shape used by the current opencode changelog", () => {
    const payload = parsePayload({
      releases: [
        {
          tag: "v1.2.5",
          name: "v1.2.5",
          date: "2026-02-15T18:50:05Z",
          url: "https://github.com/anomalyco/opencode/releases/tag/v1.2.5",
          highlights: [],
          sections: [
            {
              title: "Core",
              items: ["Ensure SQLite migration logs to stderr instead of stdout"],
            },
            {
              title: "Desktop",
              items: ["Focus window after update and relaunch (@zerone0x)"],
            },
          ],
        },
      ],
    })

    expect(payload.releases.length).toBeGreaterThan(0)
    expect(payload.releases[0]?.tag).toMatch(/^v\d+\.\d+\.\d+$/)
    expect(payload.releases[0]?.sections.length).toBeGreaterThan(0)
  })
})

/**
 * Test suite for section filtering input normalization and matching.
 * Verifies safe handling of user input with Unicode and control characters.
 */
describe("section filtering", () => {
  it("normalizes user input text with unicode and control characters", () => {
    expect(normalizeInputText("  ＴＵＩ\u0000\nCore  ")).toBe("TUI Core")
    expect(normalizeInputText("\t\t")).toBeUndefined()
  })

  it("normalizes command arguments", () => {
    expect(normalizeSectionFilter("  TUI ")).toEqual(["tui"])
    expect(normalizeSectionFilter("Core, TUI")).toEqual(["core", "tui"])
    expect(normalizeSectionFilter("   ")).toBeUndefined()
  })

  it("ignores non-string command arguments", () => {
    expect(normalizeSectionFilter(undefined)).toBeUndefined()
    expect(normalizeSectionFilter(null)).toBeUndefined()
    expect(normalizeSectionFilter({ section: "TUI" })).toBeUndefined()
    expect(normalizeSectionFilter(["TUI"])).toBeUndefined()
    expect(normalizeSectionFilter(123)).toBeUndefined()
  })

  it("matches by exact or partial title", () => {
    expect(sectionMatches("TUI", ["tui"])).toBe(true)
    expect(sectionMatches("Desktop", ["desk"])).toBe(true)
    expect(sectionMatches("Core", ["tui"])).toBe(false)
  })

  it("parses section filter label and deduplicates empty entries", () => {
    expect(parseSectionFilterInput(" Core, , TUI ")).toEqual({
      label: "Core, , TUI",
      filter: ["core", "tui"],
    })
    expect(parseSectionFilterInput(undefined)).toEqual({ label: undefined, filter: undefined })
  })
})

/**
 * Test suite for markdown message generation from changelog payload.
 * Verifies rendering logic, section filtering, and handling of malformed data.
 */
describe("buildChangelogMessage", () => {
  it("handles malformed payload input without throwing", () => {
    const message = buildChangelogMessage(undefined)

    expect(message).toBe("# OpenCode Changelog\n\nNo changelog entries found.")
  })

  it("skips malformed release entries safely", () => {
    const malformedPayload = {
      releases: [
        null,
        {},
        { sections: [] },
        { tag: "v1.0.0", date: "2026-02-13T00:00:00Z", sections: [{ title: "Core", items: ["Core update"] }] },
      ],
    }
    const message = buildChangelogMessage(malformedPayload as never)

    expect(message).toContain("## v1.0.0 (2026-02-13)")
    expect(message).toContain("### Core")
  })

  it("handles omitted options", () => {
    const message = buildChangelogMessage({
      releases: [
        {
          tag: "v1.0.0",
          date: "2026-02-13T00:00:00Z",
          sections: [{ title: "Core", items: ["Core update"] }],
        },
      ],
    })

    expect(message).toContain("OpenCode Changelog")
    expect(message).toContain("### Core")
  })

  it("handles malformed options input without throwing", () => {
    const message = buildChangelogMessage(
      {
        releases: [
          {
            tag: "v1.0.0",
            date: "2026-02-13T00:00:00Z",
            sections: [{ title: "Core", items: ["Core update"] }],
          },
        ],
      },
      null as never,
    )

    expect(message).toContain("OpenCode Changelog")
    expect(message).toContain("### Core")
  })

  it("renders filtered section only", () => {
    const message = buildChangelogMessage(
      {
        releases: [
          {
            tag: "v1.0.0",
            date: "2026-02-13T00:00:00Z",
            url: "https://example.com/v1.0.0",
            sections: [
              { title: "Core", items: ["Core update"] },
              { title: "TUI", items: ["TUI update"] },
            ],
          },
        ],
      },
      { sectionFilter: ["tui"], sectionFilterLabel: "TUI" },
    )

    expect(message).toContain("# OpenCode Changelog")
    expect(message).toContain("Section filter: **TUI**")
    expect(message).not.toContain("### TUI")
    expect(message).not.toContain("### Core")
    expect(message).not.toContain("https://example.com/v1.0.0")
  })

  it("returns empty-state message for unmatched filter", () => {
    const message = buildChangelogMessage(
      {
        releases: [{ tag: "v1.0.0", date: "2026-02-13T00:00:00Z", sections: [{ title: "Core", items: [] }] }],
      },
      { sectionFilter: ["tui"], sectionFilterLabel: "TUI" },
    )

    expect(message).toContain("No changelog entries found for section **TUI**")
  })

  it("sorts matching sections and renders empty sections", () => {
    const message = buildChangelogMessage({
      releases: [
        {
          tag: "v1.0.1",
          date: "2026-02-14T00:00:00Z",
          sections: [
            { title: "zeta", items: ["Last section"] },
            { title: "Alpha", items: [] },
          ],
        },
      ],
    })

    const alphaIndex = message.indexOf("### Alpha")
    const zetaIndex = message.indexOf("### zeta")

    expect(alphaIndex).toBeGreaterThanOrEqual(0)
    expect(zetaIndex).toBeGreaterThanOrEqual(0)
    expect(alphaIndex).toBeLessThan(zetaIndex)
    expect(message).toContain("* No listed changes")
  })

  it("shows section titles when multiple section filters are provided", () => {
    const message = buildChangelogMessage(
      {
        releases: [
          {
            tag: "v1.0.0",
            date: "2026-02-13T00:00:00Z",
            sections: [
              { title: "Core", items: ["Core update"] },
              { title: "TUI", items: ["TUI update"] },
            ],
          },
        ],
      },
      { sectionFilter: ["core", "tui"], sectionFilterLabel: "Core, TUI" },
    )

    expect(message).toContain("### Core")
    expect(message).toContain("### TUI")
  })
})
