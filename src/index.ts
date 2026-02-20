import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { buildChangelogMessage, fetchChangelogWithStatus, parseSectionFilterInput } from "./changelog.js"

const COMMAND_NAME = "changelog"
const PROJECTION_KEY = "changelog"

type CommandConfig = {
  template: string
  description: string
}

type PluginConfig = {
  command?: Record<string, CommandConfig>
}

type PluginClient = PluginInput["client"]

type BusClient = {
  bus?: {
    publish?: (payload: unknown) => Promise<void>
  }
}

/**
 * Type guard to check if client has bus capabilities.
 */
function hasBus(client: PluginClient): client is PluginClient & BusClient {
  return (
    typeof client === "object" &&
    client !== null &&
    "bus" in client &&
    typeof (client as BusClient).bus === "object"
  )
}

/**
 * Type guard to validate PluginConfig shape.
 */
function isPluginConfig(input: unknown): input is PluginConfig {
  return (
    typeof input === "object" &&
    input !== null &&
    (!("command" in input) || typeof (input as PluginConfig).command === "object")
  )
}

/**
 * Attempts to publish changelog to the projection bus.
 * This is best-effort and logs warnings on failure.
 */
async function tryPublishToProjection(client: PluginClient, text: string): Promise<void> {
  const bus = hasBus(client) ? client.bus : undefined

  if (typeof bus?.publish === "function") {
    try {
      await bus.publish({
        topic: "companion.projection",
        body: { key: PROJECTION_KEY, kind: "markdown", content: text },
      })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      console.warn(`[changelog-plugin] projection publish failed: ${reason}`)
    }
  }
}

/**
 * Sends changelog to session as an ignored prompt message.
 * Throws if delivery fails.
 */
async function sendToSessionPrompt(client: PluginClient, sessionID: string, text: string): Promise<void> {
  if (typeof client.session?.prompt !== "function") {
    throw new Error("Client session prompt capability is missing")
  }

  await client.session.prompt({
    path: { id: sessionID },
    body: {
      noReply: true,
      parts: [{ type: "text", text, ignored: true }],
    },
  })
}

/**
 * Shows changelog in a toast notification as final fallback.
 */
async function showToastFallback(client: PluginClient, text: string): Promise<void> {
  if (typeof client.tui?.showToast !== "function") {
    // If we can't show a toast, just log and give up since this was the fallback.
    console.warn("[changelog-plugin] Toast capability missing, cannot show fallback message")
    return
  }

  await client.tui.showToast({
    body: { title: "OpenCode Changelog", message: text, variant: "info" },
  }).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`[changelog-plugin] toast fallback failed: ${reason}`)
  })
}

/**
 * Shows a best-effort warning toast for degraded changelog fetch results.
 */
async function showFetchWarningToast(client: PluginClient, message: string): Promise<void> {
  if (typeof client.tui?.showToast !== "function") return

  await client.tui.showToast({
    body: { title: "OpenCode Changelog", message, variant: "warning" },
  }).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`[changelog-plugin] warning toast failed: ${reason}`)
  })
}

/**
 * Delivers changelog content using multiple delivery mechanisms.
 * Tries projection bus (best-effort), then session prompt, then toast.
 * Continues to fallback on error to ensure user sees the changelog.
 */
async function sendChangelogMessage(options: {
  client: PluginClient
  sessionID: string
  text: string
}): Promise<void> {
  await tryPublishToProjection(options.client, options.text)

  try {
    await sendToSessionPrompt(options.client, options.sessionID, options.text)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`[changelog-plugin] session prompt failed: ${reason}`)
    await showToastFallback(options.client, options.text)
  }
}

/**
 * Builds an abort-style error used to stop default command execution.
 * We prefer AbortError semantics so host runtimes can treat it as cancellation.
 */
function buildCommandAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Changelog command handled by plugin", "AbortError")
  }
  const error = new Error("Changelog command handled by plugin")
  error.name = "AbortError"
  return error
}

/**
 * Builds plugin hooks for command registration and command interception.
 */
function buildHooks(client: PluginClient): Pick<Hooks, "config" | "command.execute.before"> {
  return {
    config: async (input) => {
      if (!isPluginConfig(input)) {
        console.warn("[changelog-plugin] Unexpected config format, skipping command registration")
        return
      }
      input.command ??= {}
      input.command[COMMAND_NAME] = {
        template: `/${COMMAND_NAME}`,
        description: "Show OpenCode changelog entries (optionally filtered by section)",
      }
    },

    "command.execute.before": async (input) => {
      if (input.command !== COMMAND_NAME) return

      const { label: sectionFilterLabel, filter: sectionFilter } = parseSectionFilterInput(input.arguments)

      let text = ""

      try {
        const result = await fetchChangelogWithStatus()
        text = buildChangelogMessage(result.payload, { sectionFilter, sectionFilterLabel })

        if (result.warning) {
          await showFetchWarningToast(client, "Live changelog unavailable. Showing cached data.")
          text = `# OpenCode Changelog\n\n> Warning: Live changelog unavailable. Showing cached data.\n\n${text.replace(/^# OpenCode Changelog\n\n?/, "")}`
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Unknown error"
        await showFetchWarningToast(client, "Failed to fetch changelog.")
        text = `# OpenCode Changelog\n\nFailed to fetch changelog: ${reason}`
      }

      await sendChangelogMessage({
        client,
        sessionID: input.sessionID,
        text,
      })

      // Stop the default /changelog command execution path after our custom handling.
      throw buildCommandAbortError()
    },
  }
}

/**
 * Initializes the OpenCode plugin hooks for the changelog command.
 */
export default async ({ client }: PluginInput): Promise<Hooks> => {
  return buildHooks(client)
}
