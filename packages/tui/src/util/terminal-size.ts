import { RendererControlState, type CliRenderer } from "@opentui/core"

type TerminalStream = {
  isTTY?: boolean
  columns: number
  rows: number
  getWindowSize?: () => number[]
  // Bun's cached-size refresh; Node has no equivalent and updates the cache from its own SIGWINCH handler.
  _refreshSize?: () => void
}

type TerminalRenderer = Pick<
  CliRenderer,
  "isDestroyed" | "controlState" | "terminalWidth" | "terminalHeight" | "resize"
>

export type TerminalSize = { width: number; height: number }

export function terminalSize(stream: TerminalStream): TerminalSize | undefined {
  if (!stream.isTTY) return
  // columns/rows are cached until the runtime's SIGWINCH handler refreshes them, so ask the kernel instead.
  stream._refreshSize?.()
  const size = stream.getWindowSize?.()
  const width = size?.[0] || stream.columns
  const height = size?.[1] || stream.rows
  if (!width || !height) return
  return { width, height }
}

export function pollTerminalSize(renderer: TerminalRenderer, stream: TerminalStream = process.stdout) {
  if (renderer.isDestroyed || renderer.controlState === RendererControlState.EXPLICIT_SUSPENDED) return
  const size = terminalSize(stream)
  if (!size) return
  // terminalWidth/Height is the terminal; width/height is the drawn surface (in split-footer mode, the footer).
  if (size.width === renderer.terminalWidth && size.height === renderer.terminalHeight) return
  renderer.resize(size.width, size.height)
}

/**
 * Re-apply the terminal size when it changes behind SIGWINCH's back.
 *
 * The kernel sends SIGWINCH to the foreground process group of the controlling
 * terminal, so a process started in its own session (setsid, a supervisor or a
 * container wrapper) never receives it even though the pty is still on fd 0/1/2.
 * On Android/Termux, hiding the soft keyboard grows the pty from 48 to 78 rows
 * and the frame stays at 48 until the TUI restarts. Windows has no SIGWINCH at
 * all. A couple of ioctls per interval, no forks, no extra fds; resize() is only
 * called when the kernel size differs from the geometry already laid out.
 */
export function watchTerminalSize(
  renderer: TerminalRenderer,
  stream: TerminalStream = process.stdout,
  intervalMs = 1000,
) {
  const timer = setInterval(() => pollTerminalSize(renderer, stream), intervalMs)
  return () => clearInterval(timer)
}
