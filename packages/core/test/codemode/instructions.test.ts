import { describe, expect } from "bun:test"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { Effect, Schema } from "effect"
import { it } from "../lib/effect"
import { readInitial, readUpdate } from "../lib/instructions"

const echo: CodeModeCatalog.Tool = {
  type: "tool",
  name: "notes.echo",
  description: "Echo text",
  signature: "tools.notes.echo({\n  text: string,\n}): Promise<string>",
}

const lookup: CodeModeCatalog.Tool = {
  type: "tool",
  name: "orders.lookup",
  description: "Look up an order",
  signature: "tools.orders.lookup({\n  id: string,\n}): Promise<unknown>",
}

describe("CodeModeInstructions", () => {
  it.effect("instructs the model not to call execute while the catalog is empty", () =>
    Effect.gen(function* () {
      const initialized = yield* readInitial(CodeModeInstructions.make({ tools: [] }))
      expect(initialized.text).toBe(
        "No Code Mode tools are currently available. Later Code Mode catalog updates may add or remove tools. Do not call `execute` unless there is at least one available Code Mode tool.",
      )

      // The empty notice never explained Code Mode, so the first tools restate the whole catalog.
      const added = yield* readUpdate(CodeModeInstructions.make({ tools: [echo] }), initialized)
      expect(added.text).toContain("This catalog supersedes the previous Code Mode tool catalog.")
      expect(added.text).toContain("- notes (1 tool, none shown)")

      expect(yield* readUpdate(CodeModeInstructions.make({ tools: [] }), { values: added.values })).toMatchObject({
        text:
          "The Code Mode tool catalog has changed. This catalog supersedes the previous Code Mode tool catalog.\n\n" +
          "No Code Mode tools are currently available. Later Code Mode catalog updates may add or remove tools. Do not call `execute` unless there is at least one available Code Mode tool.",
      })
    }),
  )

  it.effect("renders the initial catalog, semantic deltas, and removal", () =>
    Effect.gen(function* () {
      const initialized = yield* readInitial(CodeModeInstructions.make({ tools: [echo] }))
      expect(initialized.text).toContain(
        "The tools listed below, and `search`, cannot be called directly: they only work as JavaScript inside the `execute` tool.",
      )
      expect(initialized.text).toContain("The catalog is partial.")
      expect(initialized.text).toContain("## Code Mode tools (call only inside `execute`)")
      expect(initialized.text).toContain("- notes (1 tool, none shown)")
      expect(initialized.text).not.toContain(echo.signature)

      const added = yield* readUpdate(CodeModeInstructions.make({ tools: [echo, lookup] }), initialized)
      expect(added.text).toBe(
        "The Code Mode tool catalog has changed.\n\nNew tools are available:\n- orders (1 tool, none shown)",
      )

      const removed = yield* readUpdate(CodeModeInstructions.make({ tools: [echo] }), { values: added.values })
      expect(removed.text).toBe(
        "The Code Mode tool catalog has changed.\n\n" +
          "The following tool namespaces are no longer available and must not be used: `orders`.",
      )

      expect(yield* readUpdate(CodeModeInstructions.make(), initialized)).toMatchObject({
        text: "The `execute` tool is no longer available. Permitted tools are now available as direct tool calls.",
      })
    }),
  )

  it.effect("reports an existing tool's listing once it becomes pinned", () =>
    Effect.gen(function* () {
      const initialized = yield* readInitial(CodeModeInstructions.make({ tools: [echo] }))
      expect(initialized.text).toContain("- notes (1 tool, none shown)")

      const pinned = yield* readUpdate(CodeModeInstructions.make({ tools: [{ ...echo, pinned: true }] }), initialized)
      expect(pinned.text).toBe(
        "The Code Mode tool catalog has changed.\n\n" +
          "Changed tool listings supersede the previously listed ones:\n" +
          `  - ${echo.signature} // ${echo.description}`,
      )
    }),
  )

  it.effect("stores a canonical sorted snapshot so registration order does not churn history", () => {
    const alpha = {
      name: "alpha",
      description: "Alpha tool",
      input: Schema.Struct({}),
      output: Schema.String,
      execute: () => Effect.succeed({ output: "alpha" }),
    }
    const zeta = {
      name: "zeta",
      description: "Zeta tool",
      input: Schema.Struct({}),
      output: Schema.String,
      execute: () => Effect.succeed({ output: "zeta" }),
    }
    const layer = AppNodeBuilder.build(Tool.node, [
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ])

    return Effect.gen(function* () {
      const tools = yield* Tool.Service
      const initialized = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* tools.transform((editor) => {
            editor.namespace({ name: "tools", description: "Project utilities" })
            editor.add({ ...zeta, options: { namespace: "tools" } })
            editor.add({ ...alpha, options: { namespace: "tools" } })
          })
          const snapshot = yield* tools.snapshot()
          return yield* readInitial(CodeModeInstructions.make(snapshot.codeModeCatalog))
        }),
      )
      const reordered = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* tools.transform((editor) => {
            editor.namespace({ name: "tools", description: "Project utilities" })
            editor.add({ ...alpha, options: { namespace: "tools" } })
            editor.add({ ...zeta, options: { namespace: "tools" } })
          })
          const snapshot = yield* tools.snapshot()
          return yield* readUpdate(CodeModeInstructions.make(snapshot.codeModeCatalog), initialized)
        }),
      )

      expect(initialized.text).toContain("- tools (2 tools, none shown) // Project utilities")
      expect(reordered.changed).toBe(false)
      expect(reordered.text).toBe("")
    }).pipe(Effect.provide(layer))
  })

  it.effect("ignores JSON member order when deciding a tool listing changed", () => {
    const layer = AppNodeBuilder.build(Tool.node, [
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ])
    // An MCP-style tool: its input is a raw JSON Schema, as a server or proxy sent it.
    const info = (properties: Record<string, unknown>) => ({
      name: "info",
      description: "Return info",
      options: { codemode: { pinned: true } },
      input: { type: "object", properties },
      output: Schema.Unknown,
      execute: () => Effect.succeed({ output: null }),
    })

    return Effect.gen(function* () {
      const tools = yield* Tool.Service
      const read = (
        properties: Record<string, unknown>,
        previous?: { values: Readonly<Record<string, Schema.Json>> },
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* tools.transform((editor) => editor.add(info(properties)))
            const snapshot = yield* tools.snapshot()
            const instructions = CodeModeInstructions.make(snapshot.codeModeCatalog)
            if (previous === undefined) {
              const initialized = yield* readInitial(instructions)
              return { ...initialized, changed: true }
            }
            return yield* readUpdate(instructions, previous)
          }),
        )

      const fields = {
        category: { type: "string" },
        refresh: { type: "boolean" },
        includeEngines: { type: "boolean" },
        includeDisabled: { type: "boolean" },
      }
      const initialized = yield* read(fields)
      expect(initialized.text).toContain("category?: string")

      // The same schema with its members rotated: nothing changed semantically, so nothing is reported.
      const rotated = yield* read(
        {
          includeDisabled: fields.includeDisabled,
          category: fields.category,
          refresh: fields.refresh,
          includeEngines: fields.includeEngines,
        },
        initialized,
      )
      expect(rotated.changed).toBe(false)
      expect(rotated.text).toBe("")

      // A real change still updates the listing.
      const changed = yield* read({ ...fields, category: { type: "number" } }, rotated)
      expect(changed.changed).toBe(true)
      expect(changed.text).toContain("Changed tool listings supersede the previously listed ones:")
      expect(changed.text).toContain("category?: number")
    }).pipe(Effect.provide(layer))
  })
})
