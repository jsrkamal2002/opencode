export * as FileSystemSearch from "./search.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { statSync } from "node:fs"
import path from "path"
import { Clock, Context, Deferred, Duration, Effect, Fiber, Layer, Scope, Stream } from "effect"
import { Fff } from "#fff"
import fuzzysort from "fuzzysort"
import { FileSystem } from "@opencode/schema/filesystem"
import { Environment } from "../environment/index.js"
import { Location } from "../location.js"
import { Ripgrep } from "../ripgrep.js"
import { RelativePath } from "../schema.js"
import { UnavailableError } from "./error.js"
import { Protected } from "./protected.js"
import { Watcher } from "./watcher.js"

export interface Interface {
  readonly find: (input: FileSystem.FindInput) => Effect.Effect<FileSystem.Entry[], UnavailableError>
}

export interface Options {
  readonly fff?: boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/FileSystem/Search") {}

const REFRESH_INTERVAL = Duration.toMillis("10 seconds")
type Prepared = ReturnType<typeof fuzzysort.prepare>
type Found = { path: string; type: "file" | "directory"; score: number }

function emptyIndex() {
  return { files: new Map<string, Prepared>(), directories: new Map<string, Prepared>() }
}

function search(index: ReturnType<typeof emptyIndex>, input: FileSystem.FindInput, sep: string) {
  const items =
    input.type === "file"
      ? Array.from(index.files.values())
      : input.type === "directory"
        ? Array.from(index.directories.values())
        : [...index.files.values(), ...index.directories.values()]
  const result = fuzzysort.go(input.query, items, { limit: input.limit ?? 50 })
  // Targets are owned by the current location index. The only global fuzzysort
  // state left is its query cache, which must not retain every query forever.
  fuzzysort.cleanup()
  return result.map((item) => {
    const relative = item.target
    const type = relative.endsWith(sep) ? ("directory" as const) : ("file" as const)
    return FileSystem.Entry.make({
      path: RelativePath.make(relative),
      type,
    })
  })
}

const ripgrepLayer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const environment = yield* Environment.Service
    const ripgrep = yield* Ripgrep.Service
    const scope = yield* Scope.Scope
    const clock = yield* Clock.Clock
    const sep = environment.path.sep
    const home = environment.local && Protected.isHome(location.directory)
    let index = emptyIndex()
    let initialized = false
    let settledAt = Number.NEGATIVE_INFINITY
    let refreshing: Deferred.Deferred<void> | undefined
    const scan = Effect.gen(function* () {
      const next = emptyIndex()
      const previous = index
      if (!initialized) index = next
      yield* ripgrep.find({
        environment,
        cwd: location.directory,
        pattern: "*",
        hidden: true,
        limit: location.vcs && !home ? Number.MAX_SAFE_INTEGER : 100_000,
        exclude: home ? [...Protected.names()].map((name) => `${name}/**`) : undefined,
        onEntry: (entry) =>
          Effect.sync(() => {
            next.files.set(entry.path, previous.files.get(entry.path) ?? fuzzysort.prepare(entry.path))
            const parts = entry.path.split("/")
            parts.slice(0, -1).forEach((_, offset) => {
              const directory = parts.slice(0, offset + 1).join("/") + sep
              if (!next.directories.has(directory))
                next.directories.set(directory, previous.directories.get(directory) ?? fuzzysort.prepare(directory))
            })
          }),
      })
      index = next
      initialized = true
    }).pipe(Effect.orDie)
    const refresh = Effect.suspend(() => {
      if (refreshing) return initialized ? Effect.void : Deferred.await(refreshing)
      if (initialized && clock.currentTimeMillisUnsafe() < settledAt + REFRESH_INTERVAL) return Effect.void

      const attempt = Deferred.makeUnsafe<void>()
      refreshing = attempt
      return scan.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            settledAt = clock.currentTimeMillisUnsafe()
            if (refreshing === attempt) refreshing = undefined
            Deferred.doneUnsafe(attempt, exit)
          }),
        ),
        Effect.forkIn(scope),
        Effect.flatMap(() => (initialized ? Effect.void : Deferred.await(attempt))),
      )
    })
    return Service.of({
      find: (input) =>
        environment.rg
          ? Effect.gen(function* () {
              yield* refresh
              return search(index, input, sep)
            })
          : Effect.fail(new UnavailableError({ message: "Search is not available in this environment" })),
    })
  }),
)

const FFF_SCAN_WAIT = Duration.seconds(3)

type CreatePicker = (options: Fff.Init) => Fff.Result<Fff.Picker>

function isDirectory(target: string) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function createPicker(
  create: CreatePicker,
  directory: string,
): { ok: true; value: Fff.Picker } | { ok: false; error: unknown } {
  try {
    return create({
      basePath: directory,
      aiMode: true,
      disableMmapCache: true,
      disableContentIndexing: true,
    })
  } catch (error) {
    return { ok: false, error }
  }
}

// Each fff picker owns its own scanner, watcher and git threads, so it starts on the first search
// instead of when the Location boots.
export const makeFffLayer = (create: CreatePicker) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const location = yield* Location.Service
      const watcher = yield* Watcher.Service
      const scope = yield* Effect.scope
      // fff's live index only registers the immediate parent of a new file and skips new
      // directories that contain no files, so track the directories it misses and merge them
      // into directory results. A restart is not required once they are tracked here.
      const tracked = new Map<string, Prepared>()
      const track = (relative: string) => {
        if (relative === ".") return
        const parts = relative.split("/")
        parts.forEach((_, index) => {
          const directory = parts.slice(0, index + 1).join("/")
          if (!tracked.has(directory)) tracked.set(directory, fuzzysort.prepare(directory))
        })
      }
      const untrack = (relative: string) => {
        const nested = `${relative}/`
        for (const directory of tracked.keys())
          if (directory === relative || directory.startsWith(nested)) tracked.delete(directory)
      }
      const trackUpdate = (update: Watcher.Update) => {
        const relative = path.relative(location.directory, update.path)
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return
        const normalized = relative.split(path.sep).join("/")
        if (update.type === "delete") return untrack(normalized)
        // A created file implies its ancestors; a created directory is itself missing from fff's index.
        track(isDirectory(update.path) ? normalized : path.posix.dirname(normalized))
      }
      const watchDirectories = Effect.gen(function* () {
        // Wait for the native subscription before the search returns so a directory
        // created right after it is still delivered.
        const ready = yield* Deferred.make<void>()
        const updates = yield* watcher.subscribe(
          { path: location.directory, type: "directory", ignore: FSUtil.ignoreGlobs },
          Deferred.succeed(ready, undefined),
        )
        const running = yield* Stream.runForEach(updates, (update) => Effect.sync(() => trackUpdate(update))).pipe(
          Effect.forkIn(scope),
        )
        yield* Effect.raceFirst(Deferred.await(ready), Fiber.await(running))
      })
      let state: { readonly result: ReturnType<typeof createPicker>; scanned: boolean } | "closed" | undefined
      // The layer owns the picker before it exists: creating and publishing it is one synchronous,
      // uninterruptible step, so an interrupted search can't leave a native picker without this finalizer.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (typeof state === "object" && state.result.ok) state.result.value.destroy()
          state = "closed"
        }),
      )
      const acquire = Effect.uninterruptible(
        Effect.sync(() => {
          if (state !== undefined) return { current: state, created: false }
          state = { result: createPicker(create, location.directory), scanned: false }
          return { current: state, created: true }
        }),
      )
      const picker = Effect.gen(function* () {
        const { current, created } = yield* acquire
        if (current === "closed") return undefined
        if (!current.result.ok) {
          if (created) yield* Effect.logWarning("failed to initialize fff", { error: current.result.error })
          return undefined
        }
        if (created) yield* watchDirectories
        if (!current.scanned) {
          const value = current.result.value
          yield* Effect.gen(function* () {
            while (value.isScanning()) yield* Effect.sleep("20 millis")
          }).pipe(Effect.timeoutOption(FFF_SCAN_WAIT))
          current.scanned = true
        }
        return current.result.value
      })
      const withTracked = (items: Found[], query: string, limit: number) => {
        const seen = new Set(items.map((item) => item.path.replace(/\/$/, "")))
        const matches = query
          ? fuzzysort.go(query, [...tracked.values()], { limit })
          : [...tracked.keys()].slice(0, limit).map((target) => ({ target }))
        if (query) fuzzysort.cleanup()
        return [
          ...items,
          ...matches
            .map((match) => match.target)
            .filter((directory) => !seen.has(directory))
            .map((directory) => ({ path: `${directory}/`, type: "directory" as const, score: 0 })),
        ]
      }
      return Service.of({
        find: (input) =>
          Effect.gen(function* () {
            const finder = yield* picker
            if (!finder) return []
            const query = input.query.trim()
            const options = { pageIndex: 0, pageSize: input.limit ?? 50 }
            const items: Found[] = (() => {
              if (input.type === "file") {
                const found = finder.fileSearch(query, options)
                if (!found.ok) throw found.error
                return found.value.items.map((item, index) => ({
                  path: item.relativePath,
                  type: "file" as const,
                  score: found.value.scores[index]?.total ?? 0,
                }))
              }
              if (input.type === "directory") {
                const found = finder.directorySearch(query, options)
                if (!found.ok) throw found.error
                return found.value.items.map((item, index) => ({
                  path: item.relativePath,
                  type: "directory" as const,
                  score: found.value.scores[index]?.total ?? 0,
                }))
              }
              const found = finder.mixedSearch(query, options)
              if (!found.ok) throw found.error
              return found.value.items.map((item, index) => ({
                path: item.item.relativePath,
                type: item.type,
                score: found.value.scores[index]?.total ?? 0,
              }))
            })()
            return (input.type === "file" ? items : withTracked(items, query, options.pageSize))
              .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
              .map((item) => {
                const relative = item.path.replaceAll("\\", "/").replace(/\/$/, "")
                return FileSystem.Entry.make({
                  path: RelativePath.make(relative + (item.type === "directory" ? path.sep : "")),
                  type: item.type,
                })
              })
          }),
      })
    }),
  )

export const fffLayer = makeFffLayer(Fff.create)

const layer = (options?: Options) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const location = yield* Location.Service
      const environment = yield* Environment.Service
      // fff indexes a directory on the server's own disk in-process, so only the server's own environment can use it.
      // Ripgrep routes through the Location environment spawner.
      if (!environment.local) return ripgrepLayer
      if (options?.fff === false || (options?.fff === undefined && process.platform === "win32") || !Fff.available())
        return ripgrepLayer
      // Non-VCS locations can contain many repositories, so avoid eagerly content-indexing the entire aggregate tree.
      if (!location.vcs || Protected.isHome(location.directory)) return ripgrepLayer
      // The location watcher is built from this node's dependencies; hand the instance to fff
      // so both selection branches keep the same layer requirements.
      const watcher = yield* Watcher.Service
      return fffLayer.pipe(Layer.provide(Layer.succeed(Watcher.Service, watcher)))
    }),
  )

export function configured(options?: Options) {
  return makeLocationNode({
    service: Service,
    layer: layer(options),
    deps: [Location.node, Environment.node, Ripgrep.node, Watcher.node],
  })
}

export const node = configured()
