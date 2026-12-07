export * as SessionRecentText from "./recent-text.js"

import { Option, Schema } from "effect"
import { Mime } from "../mime.js"
import type { SessionMessage } from "./message.js"
import type { SessionStored } from "./stored.js"

const TOOL_OUTPUT_MAX_CHARS = 1_250

/**
 * The text of the messages a summary compaction kept verbatim. History rebuilds it from `metadata.keepID`;
 * compactions written before that reference carry the text they stored.
 */
export const kept = (message: SessionMessage.CompactionCompleted) =>
  typeof message.metadata?.recent === "string" ? message.metadata.recent : ""

/** Media a summary keeps beside its recent text, restored by history from the tool results in it. */
export interface KeptMedia extends Schema.Schema.Type<typeof KeptMedia> {}
export const KeptMedia = Schema.Struct({
  mime: Schema.String,
  uri: Schema.String,
  name: Schema.String.pipe(Schema.optional),
})
const KeptMediaList = Schema.Array(KeptMedia)
const decodeKeptMedia = Schema.decodeUnknownOption(KeptMediaList)

/** The media kept beside the recent text of a summary, if any. */
export const keptMedia = (message: SessionMessage.CompactionCompleted): ReadonlyArray<KeptMedia> =>
  Option.getOrElse(decodeKeptMedia(message.metadata?.recentMedia), () => [])

/**
 * Media in completed tool results that no later assistant text has consumed, oldest first, each with the index of
 * the message holding it. The text form of a tool result only names its media, so this is what keeps the model
 * from reading an image it cannot see.
 */
export const unconsumedToolMedia = (messages: ReadonlyArray<SessionMessage.Info | SessionStored.User>) => {
  const kept: Array<{ readonly message: number; readonly media: KeptMedia }> = []
  let consumed = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.type !== "assistant") continue
    for (const part of message.content.toReversed()) {
      if (part.type === "text") {
        if (part.text.trim() !== "") consumed = true
        continue
      }
      if (consumed || part.type !== "tool" || part.state.status !== "completed") continue
      for (const item of part.state.content.toReversed()) {
        if (item.type !== "file" || !isMedia(item.mime)) continue
        kept.unshift({ message: index, media: { mime: item.mime, uri: item.uri, name: item.name } })
      }
    }
  }
  return kept
}

/** Media a model can receive as a part: images, audio, video and PDFs. */
const isMedia = (mime: string) => {
  const essence = Mime.essence(mime)
  return (
    essence.startsWith("image/") ||
    essence.startsWith("audio/") ||
    essence.startsWith("video/") ||
    essence === "application/pdf"
  )
}

/** One message as the recent, verbatim part of a summary shows it. Empty for messages that part leaves out. */
export const messageToText = (message: SessionMessage.Info | SessionStored.User): string => {
  switch (message.type) {
    // Earlier summaries and instruction updates are handled outside the recent part.
    case "compaction":
    case "system":
      return ""

    case "user": {
      const skills =
        message.skills?.flatMap((skill) =>
          skill.text === undefined ? [] : [`[Skill activated: ${skill.name}]\n${skill.text}`],
        ) ?? []
      const files =
        message.files?.map((file) => {
          const name = file.name ?? (file.source.type === "uri" ? file.source.uri : "inline attachment")
          return `[Attached ${file.mime}: ${name}]`
        }) ?? []
      return [...skills, `[User]: ${message.text}`, ...files].join("\n")
    }

    case "location-switched":
      return `[User]: The working directory has been changed to ${message.location.directory}.`

    case "assistant":
      return message.content
        .flatMap((part) => {
          if (part.type === "text") return [`[Assistant]: ${part.text}`]
          // Providers return summaries of the real reasoning, and written out as text it can read like an attempt to
          // extract the model's thinking.
          if (part.type === "reasoning") return []

          const input = typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
          const call = `[Assistant tool call]: ${part.name}(${input})`
          if (part.state.status === "completed") {
            return [call, `[Tool result]: ${truncateToolOutput(serializeToolContent(part.state.content))}`]
          }
          if (part.state.status === "error") return [call, `[Tool error]: ${part.state.error.message}`]
          return [call]
        })
        .join("\n")

    case "synthetic":
      return `[Synthetic context]: ${message.text}`

    case "skill":
      return `[Skill activated: ${message.name}]\n${message.text}`

    case "shell":
      if (message.metadata?.background === true) return ""
      return `[Shell]: ${message.command}\n${truncateToolOutput(message.output?.output ?? "")}`

    default:
      return ""
  }
}

export const truncateToolOutput = (value: string) => {
  if (value.length <= TOOL_OUTPUT_MAX_CHARS) return value

  // Count code points so a surrogate pair is never split.
  let end = 0
  let kept = 0
  for (const char of value) {
    if (kept === TOOL_OUTPUT_MAX_CHARS) break
    end += char.length
    kept++
  }
  if (end === value.length) return value
  return `${value.slice(0, end)}\n[truncated]`
}

export const serializeToolContent = (content: ReadonlyArray<SessionMessage.ToolStateCompleted["content"][number]>) =>
  content
    .map((item) => {
      if (item.type === "text") return item.text
      return `[Attached ${item.mime}${item.name === undefined ? "" : `: ${item.name}`}]`
    })
    .join("\n")
