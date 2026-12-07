import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { CliRenderEvents } from "@opentui/core"
import { createComputed, createRoot, createSignal } from "solid-js"
import { createPluginContext, type Registry, type usePluginHost } from "../src/plugin/api"

type Host = ReturnType<typeof usePluginHost>

function setup() {
  const renderer = new EventEmitter()
  const host = {
    renderer,
    app: { version: "test", channel: "test" },
    client: { api: {} },
    keymap: {},
    shortcuts: {},
    keymapState: {},
    sessionTabs: {},
  } as unknown as Host
  const registry: Registry = { has: () => false, set() {}, remove() {}, active: () => true }
  return {
    renderer,
    context: createPluginContext({ host, id: "test", options: undefined, owned: [], registry }),
  }
}

test("focused_editor listeners run untracked so a plugin signal cannot re-run the host", () => {
  const { context } = setup()
  const [focused, setFocused] = createSignal(0)
  let calls = 0
  createRoot((dispose) => {
    context.renderer.on(CliRenderEvents.FOCUSED_EDITOR, () => {
      calls++
      void focused()
    })
    context.renderer.on(CliRenderEvents.FOCUSED_EDITOR, () => {
      // Bounded so the runaway also terminates without the fix.
      if (calls > 100) return
      setFocused((value) => value + 1)
    })
    // Host focus logic emits the event from inside its own computation.
    createComputed(() => {
      context.renderer.emit(CliRenderEvents.FOCUSED_EDITOR)
    })
    dispose()
  })
  expect(calls).toBe(1)
})

test("the plugin renderer keeps the underlying renderer behavior", () => {
  const { renderer, context } = setup()
  const received: unknown[][] = []
  const listener = (...args: unknown[]) => received.push(args)
  expect(context.renderer.on(CliRenderEvents.RESIZE, listener)).toBe(context.renderer)
  renderer.emit(CliRenderEvents.RESIZE, 120, 40)
  context.renderer.off(CliRenderEvents.RESIZE, listener)
  renderer.emit(CliRenderEvents.RESIZE, 80, 24)
  expect(received).toEqual([[120, 40]])
})
