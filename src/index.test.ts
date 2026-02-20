import { beforeEach, describe, expect, it, vi } from "vitest"

const { mockBuildChangelogMessage, mockFetchChangelogWithStatus, mockParseSectionFilterInput } = vi.hoisted(() => ({
  mockBuildChangelogMessage: vi.fn((() => "# OpenCode Changelog\n\nMocked") as (...args: unknown[]) => string),
  mockFetchChangelogWithStatus: vi.fn(
    (async () => ({ payload: { releases: [] } })) as (...args: unknown[]) => Promise<unknown>,
  ),
  mockParseSectionFilterInput: vi.fn(
    ((_: unknown) => ({ label: undefined, filter: undefined })) as (
      value: unknown,
    ) => { label: string | undefined; filter: string[] | undefined },
  ),
}))

vi.mock("./changelog.js", () => ({
  buildChangelogMessage: mockBuildChangelogMessage,
  fetchChangelogWithStatus: mockFetchChangelogWithStatus,
  parseSectionFilterInput: mockParseSectionFilterInput,
}))

import plugin from "./index.js"

/**
 * Test suite for plugin command registration and execution hooks.
 * Verifies command config registration, command interception, and delivery
 * mechanism fallbacks (projection bus, session prompt, toast).
 */
describe("plugin hooks", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("registers the changelog command in config", async () => {
    const hooks = await plugin({ client: {} } as never)
    const config = {}

    await hooks.config?.(config)

    expect(config).toEqual({
      command: {
        changelog: {
          template: "/changelog",
          description: "Show OpenCode changelog entries (optionally filtered by section)",
        },
      },
    })
  })

  it("warns and skips command registration for invalid config shape", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const hooks = await plugin({ client: {} } as never)

    await hooks.config?.(null as never)

    expect(warnSpy).toHaveBeenCalledWith("[changelog-plugin] Unexpected config format, skipping command registration")
    warnSpy.mockRestore()
  })

  it("ignores commands other than /changelog", async () => {
    const client = {
      session: {
        prompt: vi.fn(),
      },
    }
    const hooks = await plugin({ client } as never)

    await expect(
      hooks["command.execute.before"]?.({
        command: "help",
        arguments: "core",
        sessionID: "session-1",
      } as never, { parts: [] }),
    ).resolves.toBeUndefined()

    expect(mockFetchChangelogWithStatus).not.toHaveBeenCalled()
    expect(client.session.prompt).not.toHaveBeenCalled()
  })

  it("publishes projection and prompts the session, then aborts default command", async () => {
    const client = {
      bus: {
        publish: vi.fn(async () => undefined),
      },
      session: {
        prompt: vi.fn(async () => undefined),
      },
    }
    mockParseSectionFilterInput.mockReturnValueOnce({ label: "TUI", filter: ["tui"] })
    mockFetchChangelogWithStatus.mockResolvedValueOnce({
      payload: { releases: [{ tag: "v1.0.0", date: "2026-02-13", sections: [] }] },
    })
    mockBuildChangelogMessage.mockReturnValueOnce("# OpenCode Changelog\n\nFiltered")

    const hooks = await plugin({ client } as never)
    const commandPromise = hooks["command.execute.before"]?.({
      command: "changelog",
      arguments: "TUI",
      sessionID: "session-2",
    } as never, { parts: [] })

    await expect(commandPromise).rejects.toMatchObject({ name: "AbortError" })

    expect(mockParseSectionFilterInput).toHaveBeenCalledWith("TUI")
    expect(mockBuildChangelogMessage).toHaveBeenCalledWith(
      { releases: [{ tag: "v1.0.0", date: "2026-02-13", sections: [] }] },
      { sectionFilter: ["tui"], sectionFilterLabel: "TUI" },
    )
    expect(client.bus.publish).toHaveBeenCalledWith({
      topic: "companion.projection",
      body: { key: "changelog", kind: "markdown", content: "# OpenCode Changelog\n\nFiltered" },
    })
    expect(client.session.prompt).toHaveBeenCalledWith({
      path: { id: "session-2" },
      body: {
        noReply: true,
        parts: [{ type: "text", text: "# OpenCode Changelog\n\nFiltered", ignored: true }],
      },
    })
  })

  it("shows warning toast and prepends warning block when cached fallback is used", async () => {
    const client = {
      session: {
        prompt: vi.fn(async () => undefined),
      },
      tui: {
        showToast: vi.fn(async () => undefined),
      },
    }

    mockFetchChangelogWithStatus.mockResolvedValueOnce({
      payload: { releases: [{ tag: "v1.0.0", date: "2026-02-13", sections: [] }] },
      warning: "Live changelog fetch failed",
    })
    mockBuildChangelogMessage.mockReturnValueOnce("# OpenCode Changelog\n\nFiltered")

    const hooks = await plugin({ client } as never)

    await expect(
      hooks["command.execute.before"]?.({
        command: "changelog",
        sessionID: "session-warning",
      } as never, { parts: [] }),
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(client.tui.showToast).toHaveBeenCalledWith({
      body: {
        title: "OpenCode Changelog",
        message: "Live changelog unavailable. Showing cached data.",
        variant: "warning",
      },
    })
    expect(client.session.prompt).toHaveBeenCalledWith({
      path: { id: "session-warning" },
      body: {
        noReply: true,
        parts: [
          {
            type: "text",
            text: "# OpenCode Changelog\n\n> Warning: Live changelog unavailable. Showing cached data.\n\nFiltered",
            ignored: true,
          },
        ],
      },
    })
  })

  it("continues after projection publish failure and still sends session prompt", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const client = {
      bus: {
        publish: vi.fn(async () => {
          throw new Error("projection failed")
        }),
      },
      session: {
        prompt: vi.fn(async () => undefined),
      },
    }

    const hooks = await plugin({ client } as never)

    await expect(
      hooks["command.execute.before"]?.({
        command: "changelog",
        sessionID: "session-3",
      } as never, { parts: [] }),
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(client.session.prompt).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith("[changelog-plugin] projection publish failed: projection failed")
    warnSpy.mockRestore()
  })

  it("falls back to toast when session prompt fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const client = {
      session: {
        prompt: vi.fn(async () => {
          throw new Error("prompt failed")
        }),
      },
      tui: {
        showToast: vi.fn(async () => undefined),
      },
    }

    const hooks = await plugin({ client } as never)

    await expect(
      hooks["command.execute.before"]?.({
        command: "changelog",
        sessionID: "session-4",
      } as never, { parts: [] }),
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(client.tui.showToast).toHaveBeenCalledWith({
      body: { title: "OpenCode Changelog", message: "# OpenCode Changelog\n\nMocked", variant: "info" },
    })
    expect(warnSpy).toHaveBeenCalledWith("[changelog-plugin] session prompt failed: prompt failed")
    warnSpy.mockRestore()
  })

  it("uses failure message when changelog fetch fails", async () => {
    const client = {
      session: {
        prompt: vi.fn(async () => undefined),
      },
    }
    mockFetchChangelogWithStatus.mockRejectedValueOnce(new Error("network unavailable"))

    const hooks = await plugin({ client } as never)

    await expect(
      hooks["command.execute.before"]?.({
        command: "changelog",
        sessionID: "session-5",
      } as never, { parts: [] }),
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(client.session.prompt).toHaveBeenCalledWith({
      path: { id: "session-5" },
      body: {
        noReply: true,
        parts: [
          {
            type: "text",
            text: "# OpenCode Changelog\n\nFailed to fetch changelog: network unavailable",
            ignored: true,
          },
        ],
      },
    })
    expect(mockBuildChangelogMessage).not.toHaveBeenCalled()
  })

  it("shows warning toast when changelog fetch fails", async () => {
    const client = {
      session: {
        prompt: vi.fn(async () => undefined),
      },
      tui: {
        showToast: vi.fn(async () => undefined),
      },
    }

    mockFetchChangelogWithStatus.mockRejectedValueOnce(new Error("network unavailable"))

    const hooks = await plugin({ client } as never)

    await expect(
      hooks["command.execute.before"]?.({
        command: "changelog",
        sessionID: "session-6",
      } as never, { parts: [] }),
    ).rejects.toMatchObject({ name: "AbortError" })

    expect(client.tui.showToast).toHaveBeenCalledWith({
      body: {
        title: "OpenCode Changelog",
        message: "Failed to fetch changelog.",
        variant: "warning",
      },
    })
  })
})
