import { expect, test } from "bun:test"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("api waits for a cold Location's first plugin activation before reading a catalog", async () => {
  await using root = await tmpdir()
  const reads: string[] = []
  let pluginReads = 0
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info")
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
      if (url.pathname === "/api/plugin") {
        pluginReads += 1
        reads.push(`plugin:${pluginReads}`)
        // A cold Location lists nothing until its first activation finishes.
        return Response.json({ data: pluginReads >= 3 ? [{ id: "opencode" }] : [] })
      }
      if (url.pathname === "/api/model") {
        reads.push("model")
        return Response.json({ data: [{ id: "demo", providerID: "example" }] })
      }
      return new Response("not found", { status: 404 })
    },
  })

  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        path.join(import.meta.dir, "../src/index.ts"),
        "--server",
        server.url.toString(),
        "api",
        "GET",
        "/api/model",
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: isolatedEnv(root.path),
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])

    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(JSON.parse(stdout).data).toEqual([{ id: "demo", providerID: "example" }])
    // The catalog read happens after activation, not while the Location is still cold.
    expect(reads.at(-1)).toBe("model")
    expect(pluginReads).toBeGreaterThanOrEqual(3)
  } finally {
    server.stop(true)
  }
})
