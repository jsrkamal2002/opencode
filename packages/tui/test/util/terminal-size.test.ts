import { expect, test } from "bun:test"
import { RendererControlState } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { pollTerminalSize, terminalSize, type TerminalSize } from "../../src/util/terminal-size"

function fakeRenderer(
  size: TerminalSize,
  state: { isDestroyed: boolean; controlState: RendererControlState } = {
    isDestroyed: false,
    controlState: RendererControlState.IDLE,
  },
) {
  const resizes: TerminalSize[] = []
  return {
    resizes,
    value: {
      ...state,
      terminalWidth: size.width,
      terminalHeight: size.height,
      resize(width: number, height: number) {
        resizes.push({ width, height })
      },
    },
  }
}

test("resizes the renderer when the terminal size changes", async () => {
  await using setup = await createTestRenderer({ width: 10, height: 2 })
  pollTerminalSize(setup.renderer, { isTTY: true, columns: 20, rows: 4 })
  expect(setup.renderer.terminalWidth).toBe(20)
  expect(setup.renderer.terminalHeight).toBe(4)
})

test("does not resize while the terminal size is unchanged", () => {
  const renderer = fakeRenderer({ width: 80, height: 24 })
  pollTerminalSize(renderer.value, { isTTY: true, columns: 80, rows: 24 })
  expect(renderer.resizes).toEqual([])
})

test("does not resize a destroyed or suspended renderer", () => {
  const destroyed = fakeRenderer(
    { width: 80, height: 24 },
    { isDestroyed: true, controlState: RendererControlState.IDLE },
  )
  pollTerminalSize(destroyed.value, { isTTY: true, columns: 100, rows: 30 })
  expect(destroyed.resizes).toEqual([])

  const suspended = fakeRenderer(
    { width: 80, height: 24 },
    { isDestroyed: false, controlState: RendererControlState.EXPLICIT_SUSPENDED },
  )
  pollTerminalSize(suspended.value, { isTTY: true, columns: 100, rows: 30 })
  expect(suspended.resizes).toEqual([])
})

test("prefers the kernel window size over cached columns", () => {
  expect(
    terminalSize({
      isTTY: true,
      columns: 80,
      rows: 24,
      getWindowSize: () => [120, 40],
    }),
  ).toEqual({ width: 120, height: 40 })
})

test("refreshes cached columns when getWindowSize is unavailable", () => {
  const stream = {
    isTTY: true,
    columns: 80,
    rows: 24,
    _refreshSize() {
      stream.columns = 100
      stream.rows = 30
    },
  }
  expect(terminalSize(stream)).toEqual({ width: 100, height: 30 })
})

test("ignores streams that are not a tty or report no size", () => {
  expect(terminalSize({ isTTY: false, columns: 80, rows: 24 })).toBeUndefined()
  expect(terminalSize({ isTTY: true, columns: 0, rows: 0 })).toBeUndefined()
})
