import { createReadStream } from 'node:fs'
import { appendFile, readdir, readFile, rename, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { ManagerClient } from './manager-client.ts'
import { broadcastFrame } from './sse-broadcast.ts'
import { ManagerRuntimeMonitor } from './manager-runtime-monitor.ts'
import {
  listRecentPiSessions,
  listSessionWorkspaces,
  loadPiSession,
  piSessionDirectory,
} from './pi-session-store.ts'
import { SessionBackup } from './session-backup.ts'
import {
  commitChanges,
  discardChanges,
  discardFileChanges,
  getGitFileDiff,
  getGitSnapshot,
  pushCommits,
  resetGitCommit,
  revertGitCommit,
} from './features/git/git.ts'
import { QuotaService } from './features/quotas/quota-service.ts'
import { openTerminalApplication, TerminalTemplateError } from './features/terminal/launcher.ts'
import {
  loadWorkspaceTodos,
  parseTodoItems,
  saveWorkspaceTodos,
} from './features/todos/todo-store.ts'
import {
  readWorkspaceFile,
  resolveWorkspaceFilePath,
  WorkspaceFileError,
} from './workspace-file.ts'
import { activeSessionMessages, LiveSessionEvents } from './session-snapshot.ts'
import { loadPromptTemplates, savePromptTemplate } from './prompt-templates.ts'
import { dropSessionTail, readSessionTail } from './session-tail.ts'
import { externalWorkspacePath, openPath } from './system-integration.ts'
import { expandHomePath } from './home-path.ts'
import type {
  DirectoryListing,
  JsonObject,
  ManagerEvent,
  SessionSnapshot,
} from '../shared/types.ts'
import { isObject } from '../shared/is-object.ts'

// Crashes used to vanish into the dev terminal. Log them to a file so the
// next one is diagnosable; exit on uncaught exceptions (state may be
// inconsistent) so node --watch restarts clean. Unhandled rejections are
// often harmless (aborted client requests) — log, stay up.
const crashLogPath = fileURLToPath(new URL('../backend-crash.log', import.meta.url))
function logCrash(kind: string, error: unknown): void {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
  void appendFile(crashLogPath, `[${new Date().toISOString()}] ${kind}: ${detail}\n`).catch(() =>
    undefined
  )
}
process.on('uncaughtException', (error) => {
  logCrash('uncaughtException', error)
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  logCrash('unhandledRejection', reason)
})

const host = '127.0.0.1'
const port = readPort('PI_LIVECRAFT_BACKEND_PORT', 43_121)
const managerPort = readPort('PI_LIVECRAFT_MANAGER_PORT', 43_120)
// The Studio cost widget runs on the home PC: that machine's own localhost first,
// then the home LAN address, so a copy running elsewhere reaches it over the VPN.
const COST_WIDGET_URLS = ['http://127.0.0.1:8787/cost.json', 'http://192.168.0.9:8787/cost.json']

async function fetchCostSnapshot(): Promise<unknown> {
  for (const url of COST_WIDGET_URLS) {
    try {
      const widget = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(2000) })
      if (!widget.ok) throw new Error(`cost widget responded ${widget.status}`)
      return await widget.json()
    } catch {
      // No widget at this address; try the next one.
    }
  }
  throw new HttpError(502, 'Cost widget is unreachable')
}
const manager = new ManagerClient(host, managerPort)
const eventClients = new Set<ServerResponse>()
const liveSessionEvents = new Map<string, LiveSessionEvents>()
let piEventSequence = 0
const distDirectory = fileURLToPath(new URL('../dist/', import.meta.url))
const quotas = new QuotaService(manager)
const sessionBackup = new SessionBackup(searchConfigFile(), piSessionDirectory, async () => {
  // Temporary sessions are the manager's knowledge; ask it before each sync.
  try {
    const live = await manager.request({ action: 'list' })
    if (!Array.isArray(live)) return []
    return live
      .filter((session): session is JsonObject => isObject(session) && session.temporary === true)
      .map((session) => (typeof session.sessionPath === 'string' ? session.sessionPath : ''))
      .filter(Boolean)
  } catch {
    return []
  }
})
const managerRuntime = new ManagerRuntimeMonitor(manager, (status) => {
  broadcast({ kind: 'event', event: 'manager_status', sessionId: '', data: status })
})

manager.on('event', (event: ManagerEvent) => {
  quotas.receiveManagerEvent(event)
  if (event.event === 'session_exited' || event.event === 'session_reassigned')
    liveSessionEvents.delete(event.sessionId)
  if (event.event === 'session_exited' || event.event === 'session_reassigned') {
    snapshotCache.delete(event.sessionId)
    dropSessionTail(sessionFilePaths.get(event.sessionId) ?? null)
    sessionFilePaths.delete(event.sessionId)
  }
  if (event.event === 'pi' && isObject(event.data)) {
    const sequence = ++piEventSequence
    const live = liveSessionEvents.get(event.sessionId) ?? new LiveSessionEvents()
    liveSessionEvents.set(event.sessionId, live)
    live.receive(event.data, sequence)
    // Extension status-bar traffic (setStatus from tokenSpeed etc.) arrives as
    // pi events on idle sessions but changes neither the session file nor the
    // snapshot; busting on it made the cache miss on every poll.
    if (event.data.type !== 'extension_ui_request') snapshotCache.delete(event.sessionId)
    broadcast({ ...event, sequence })
    return
  }
  broadcast(event)
})
manager.on('connected', () => {
  managerRuntime.connected()
  broadcast({ kind: 'event', event: 'manager_connected', sessionId: '' })
  void quotas.restoreFromIdleSession()
  // A restarted manager owns brand-new session ids; drop every per-session cache.
  snapshotCache.clear()
  for (const path of sessionFilePaths.values()) dropSessionTail(path)
  sessionFilePaths.clear()
  snapshotListsCache.clear()
})
manager.on('disconnected', () => {
  managerRuntime.disconnected()
  broadcast({ kind: 'event', event: 'manager_disconnected', sessionId: '' })
})
managerRuntime.start()
manager.start()

const server = createServer((request, response) => {
  // A client that died mid-response (AFK, navigation, OS idle reset) makes
  // writes fail with EPIPE; without a listener the 'error' event crashes the
  // whole backend. Client-side disconnects are not server faults.
  response.on('error', () => undefined)
  // Catches the rare 502s: log any request the backend itself finds slow or
  // failed, so a proxy-side 502 can be correlated with backend behavior.
  const startedAt = Date.now()
  response.on('finish', () => {
    const durationMs = Date.now() - startedAt
    if (durationMs > 3000 || response.statusCode >= 500)
      console.log(
        `[slow] ${request.method} ${request.url} -> ${response.statusCode} in ${durationMs}ms`,
      )
  })
  void route(request, response).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500
    if (!response.headersSent) sendJson(response, status, { error: errorMessage(error) })
    else response.end()
  })
})

server.listen(port, host, () => {
  console.log(`Pi backend listening on http://${host}:${port}`)
})

/** Centralizes HTTP routing so validation and responses remain consistent across endpoints. */
async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const method = request.method ?? 'GET'
  const url = new URL(request.url ?? '/', `http://${host}`)

  if (method === 'GET' && url.pathname === '/api/health') {
    sendJson(response, manager.connected ? 200 : 503, {
      ok: true,
      managerConnected: manager.connected,
    })
    return
  }

  if (method === 'GET' && url.pathname === '/api/events') {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    response.write(
      `retry: 500\n\ndata: ${
        JSON.stringify({
          kind: 'event',
          event: manager.connected
            ? 'manager_connected'
            : 'manager_disconnected',
          sessionId: '',
        })
      }\n\n`,
    )
    response.write(
      `data: ${
        JSON.stringify({
          kind: 'event',
          event: 'manager_status',
          sessionId: '',
          data: managerRuntime.status,
        })
      }\n\n`,
    )
    response.on('error', () => eventClients.delete(response))
    eventClients.add(response)
    request.on('close', () => eventClients.delete(response))
    return
  }

  if (method === 'POST' && url.pathname === '/api/manager/restart') {
    await readJsonBody(request)
    try {
      await managerRuntime.restart()
    } catch (error) {
      throw new HttpError(manager.connected ? 409 : 503, errorMessage(error))
    }
    sendJson(response, 202, { accepted: true })
    return
  }

  if (method === 'GET' && url.pathname === '/api/sessions') {
    sendJson(response, 200, await manager.request({ action: 'list' }))
    return
  }

  if (method === 'GET' && url.pathname === '/api/quotas') {
    sendJson(response, 200, await quotas.snapshot())
    return
  }

  if (method === 'POST' && url.pathname === '/api/quotas/refresh') {
    const body = await readJsonBody(request)
    if (typeof body.sessionId !== 'string' || !body.sessionId)
      throw new HttpError(409, 'An open Pi session is required to refresh quotas.')
    sendJson(response, 200, await quotas.refresh(body.sessionId, body.automatic === true))
    return
  }

  if (method === 'GET' && url.pathname === '/api/sessions/recent') {
    const cwd = await resolveWorkingDirectory(url.searchParams.get('cwd') ?? '~/.pi')
    sendJson(response, 200, await listRecentPiSessions(cwd))
    return
  }

  if (method === 'GET' && url.pathname === '/api/directories') {
    sendJson(response, 200, await listDirectories(url.searchParams.get('path') ?? '~/.pi'))
    return
  }
  if (method === 'POST' && url.pathname === '/api/directories/resolve') {
    const body = await readJsonBody(request)
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.includes('\\') || name.includes('/'))
      throw new HttpError(400, 'Folder name is required')
    const cwd = typeof body.cwd === 'string' ? body.cwd : null
    sendJson(response, 200, { matches: await findDirectoriesByName(name, cwd) })
    return
  }
  if (method === 'GET' && url.pathname === '/api/workspaces') {
    sendJson(response, 200, await listSessionWorkspaces())
    return
  }

  if (url.pathname === '/api/search-config') {
    if (method === 'GET') {
      sendJson(response, 200, await readSearchConfig())
      return
    }
    if (method === 'POST') {
      sendJson(response, 200, await saveSearchConfig(await readJsonBody(request)))
      return
    }
  }

  if (url.pathname === '/api/session-backup') {
    if (method === 'GET') {
      sendJson(response, 200, await sessionBackup.status())
      return
    }
    if (method === 'POST') {
      const body = await readJsonBody(request)
      if (typeof body.destination !== 'string') {
        throw new HttpError(400, 'destination must be a string')
      }
      sendJson(response, 200, await sessionBackup.setDestination(body.destination.trim()))
      return
    }
  }
  if (method === 'POST' && url.pathname === '/api/session-backup/run') {
    sendJson(response, 200, await sessionBackup.syncNow())
    return
  }

  // Studio cost snapshot, proxied so every device reaches the widget through
  // Livecraft's own server instead of guessing its host from the address bar.
  if (method === 'GET' && url.pathname === '/api/cost') {
    sendJson(response, 200, await fetchCostSnapshot())
    return
  }

  if (method === 'POST' && url.pathname === '/api/explorer') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string') throw new HttpError(400, 'Working directory is required')
    await openPath(await resolveWorkingDirectory(body.cwd))
    sendJson(response, 200, {})
    return
  }

  if (method === 'GET' && url.pathname === '/api/git') {
    const cwd = await resolveWorkingDirectory(url.searchParams.get('cwd') ?? '~/.pi')
    sendJson(response, 200, await getGitSnapshot(cwd))
    return
  }

  if (method === 'GET' && url.pathname === '/api/git/diff') {
    const cwd = await resolveWorkingDirectory(url.searchParams.get('cwd') ?? '~/.pi')
    const path = url.searchParams.get('path')
    if (!path) throw new HttpError(400, 'File path is required')
    sendJson(
      response,
      200,
      await getGitFileDiff(cwd, path, url.searchParams.get('commit') ?? undefined),
    )
    return
  }

  if (method === 'GET' && (url.pathname === '/api/files' || url.pathname === '/api/files/path')) {
    const cwd = await resolveWorkingDirectory(url.searchParams.get('cwd') ?? '~/.pi')
    const path = url.searchParams.get('path')
    if (!path) throw new HttpError(400, 'File path is required')
    try {
      const file = await readWorkspaceFile(cwd, path)
      sendJson(
        response,
        200,
        url.pathname === '/api/files'
          ? file
          : { absolutePath: file.path, path: await externalWorkspacePath(file.path) },
      )
    } catch (error) {
      if (error instanceof WorkspaceFileError) throw new HttpError(error.status, error.message)
      throw error
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/files/open') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string') throw new HttpError(400, 'Working directory is required')
    if (typeof body.path !== 'string' || !body.path)
      throw new HttpError(400, 'File path is required')
    try {
      const cwd = await resolveWorkingDirectory(body.cwd)
      await openPath(await resolveWorkspaceFilePath(cwd, body.path, true))
      sendJson(response, 200, {})
    } catch (error) {
      if (error instanceof WorkspaceFileError) throw new HttpError(error.status, error.message)
      throw error
    }
    return
  }

  // Streams a file to the browser as a download, so a device on the LAN or VPN can
  // save a file that lives on this PC. Absolute paths outside the workspace are
  // accepted on purpose, like /api/files/open: model output points at files
  // anywhere here, and the server stays reachable from loopback and the VPN only.
  if (method === 'GET' && url.pathname === '/api/files/raw') {
    const requested = url.searchParams.get('path')
    if (!requested) throw new HttpError(400, 'File path is required')
    const cwd = await resolveWorkingDirectory(url.searchParams.get('cwd') ?? '~/.pi')
    let path: string
    try {
      path = await resolveWorkspaceFilePath(cwd, requested, true)
    } catch (error) {
      if (error instanceof WorkspaceFileError) throw new HttpError(error.status, error.message)
      throw error
    }
    response.writeHead(200, {
      'Content-Type': contentType(path),
      'Content-Length': String((await stat(path)).size),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(path))}`,
    })
    createReadStream(path).on('error', () => response.destroy()).pipe(response)
    return
  }

  if (method === 'GET' && url.pathname === '/api/todos') {
    const cwd = await resolveWorkingDirectory(url.searchParams.get('cwd') ?? '~/.pi')
    sendJson(response, 200, await loadWorkspaceTodos(cwd))
    return
  }

  if (method === 'PUT' && url.pathname === '/api/todos') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string') throw new HttpError(400, 'Working directory is required')
    const cwd = await resolveWorkingDirectory(body.cwd)
    let todos
    try {
      todos = parseTodoItems(body.todos)
    } catch (error) {
      throw new HttpError(400, errorMessage(error))
    }
    await saveWorkspaceTodos(cwd, todos)
    sendJson(response, 200, todos)
    return
  }

  if (method === 'POST' && url.pathname === '/api/terminal') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string') throw new HttpError(400, 'Working directory is required')
    const template = typeof body.template === 'string' && body.template.trim()
      ? body.template
      : undefined
    if (template !== undefined && template.length > 2000)
      throw new HttpError(400, 'Terminal command template is too long')
    try {
      await openTerminalApplication(await resolveWorkingDirectory(body.cwd), template)
      sendJson(response, 200, { ok: true })
    } catch (error) {
      if (error instanceof TerminalTemplateError) throw new HttpError(400, error.message)
      throw error
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/git/commit') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string') throw new HttpError(400, 'Working directory is required')
    const cwd = await resolveWorkingDirectory(body.cwd)
    const message = typeof body.message === 'string' ? body.message : ''
    await commitChanges(cwd, message)
    sendJson(response, 200, { ok: true })
    return
  }

  if (method === 'POST' && url.pathname === '/api/git/push') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string') throw new HttpError(400, 'Working directory is required')
    const cwd = await resolveWorkingDirectory(body.cwd)
    sendJson(response, 200, await pushCommits(cwd))
    return
  }

  if (method === 'POST' && url.pathname === '/api/git/discard') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string') throw new HttpError(400, 'Working directory is required')
    const cwd = await resolveWorkingDirectory(body.cwd)
    if (typeof body.path === 'string') await discardFileChanges(cwd, body.path)
    else await discardChanges(cwd)
    sendJson(response, 200, { ok: true })
    return
  }

  if (method === 'POST' && url.pathname === '/api/git/reset') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string' || typeof body.hash !== 'string')
      throw new HttpError(400, 'Working directory and commit hash are required')
    const cwd = await resolveWorkingDirectory(body.cwd)
    sendJson(response, 200, await resetGitCommit(cwd, body.hash))
    return
  }

  if (method === 'POST' && url.pathname === '/api/git/revert') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string' || typeof body.hash !== 'string')
      throw new HttpError(400, 'Working directory and commit hash are required')
    const cwd = await resolveWorkingDirectory(body.cwd)
    sendJson(response, 200, await revertGitCommit(cwd, body.hash))
    return
  }

  if (method === 'POST' && url.pathname === '/api/prompts') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string') throw new HttpError(400, 'Working directory is required')
    if (body.scope !== 'project' && body.scope !== 'global')
      throw new HttpError(400, 'Prompt scope must be project or global')
    if (typeof body.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(body.name))
      throw new HttpError(
        400,
        'Prompt name must use 1–80 letters, numbers, hyphens, or underscores',
      )
    if (typeof body.content !== 'string' || !body.content.trim() || body.content.length > 100_000)
      throw new HttpError(400, 'Prompt content must contain between 1 and 100,000 characters')
    try {
      const cwd = await resolveWorkingDirectory(body.cwd)
      sendJson(response, 201, await savePromptTemplate(cwd, body.scope, body.name, body.content))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new HttpError(409, `Prompt “${body.name}” already exists in this location`)
      throw error
    }
    return
  }

  if (method === 'POST' && url.pathname === '/api/sessions/rename') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string' || typeof body.sessionPath !== 'string') {
      throw new HttpError(400, 'Working directory and session path are required')
    }
    if (
      typeof body.name !== 'string' || !body.name.trim() || body.name.length > 120
      || /[\r\n]/.test(body.name)
    ) throw new HttpError(400, 'Session name must contain between 1 and 120 characters')
    const cwd = await resolveWorkingDirectory(body.cwd)
    const session = await loadPiSession(body.sessionPath)
    if (session.cwd !== cwd)
      throw new HttpError(400, 'Pi session does not belong to this working directory')
    await manager.request({
      action: 'rename',
      cwd,
      name: body.name.trim(),
      sessionPath: session.sessionPath,
    })
    sendJson(response, 200, { name: body.name.trim() })
    return
  }

  if (method === 'POST' && url.pathname === '/api/sessions/delete') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string' || typeof body.sessionPath !== 'string') {
      throw new HttpError(400, 'Working directory and session path are required')
    }
    const cwd = await resolveWorkingDirectory(body.cwd)
    const session = await loadPiSession(body.sessionPath)
    if (session.cwd !== cwd)
      throw new HttpError(400, 'Pi session does not belong to this working directory')
    await manager.request({
      action: 'delete',
      cwd,
      sessionPath: session.sessionPath,
    })
    sendJson(response, 200, { deleted: true })
    return
  }

  if (method === 'POST' && url.pathname === '/api/sessions/move') {
    const body = await readJsonBody(request)
    if (
      typeof body.cwd !== 'string' || typeof body.sessionPath !== 'string'
      || typeof body.targetCwd !== 'string' || !body.targetCwd.trim()
    ) {
      throw new HttpError(400, 'Working directory, session path and target workspace are required')
    }
    const cwd = await resolveWorkingDirectory(body.cwd)
    const session = await loadPiSession(body.sessionPath)
    if (session.cwd !== cwd)
      throw new HttpError(400, 'Pi session does not belong to this working directory')
    const moved = await manager.request({
      action: 'move',
      cwd,
      sessionPath: session.sessionPath,
      targetCwd: body.targetCwd.trim(),
    })
    sendJson(response, 200, { ok: true, ...(isObject(moved) ? moved : {}) })
    return
  }

  if (method === 'POST' && url.pathname === '/api/sessions/duplicate') {
    const body = await readJsonBody(request)
    if (typeof body.cwd !== 'string' || typeof body.sessionPath !== 'string') {
      throw new HttpError(400, 'Working directory and session path are required')
    }
    const cwd = await resolveWorkingDirectory(body.cwd)
    const session = await loadPiSession(body.sessionPath)
    if (session.cwd !== cwd)
      throw new HttpError(400, 'Pi session does not belong to this working directory')
    const duplicated = await manager.request({
      action: 'duplicate',
      cwd,
      sessionPath: session.sessionPath,
    })
    sendJson(response, 200, { ok: true, ...(isObject(duplicated) ? duplicated : {}) })
    return
  }

  if (method === 'POST' && url.pathname === '/api/sessions') {
    const body = await readJsonBody(request)
    const cwd = await resolveWorkingDirectory(typeof body.cwd === 'string' ? body.cwd : '~/.pi')
    if (typeof body.sessionPath === 'string') {
      const session = await loadPiSession(body.sessionPath)
      if (session.cwd !== cwd)
        throw new HttpError(400, 'Pi session does not belong to this working directory')
      sendJson(
        response,
        201,
        await manager.request({
          action: 'open',
          cwd,
          name: session.name,
          sessionPath: session.sessionPath,
        }),
      )
      return
    }
    const session = await manager.request({
      action: 'create',
      cwd,
      temporary: body.temporary === true,
    })
    sendJson(response, 201, session)
    return
  }

  const closeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/close$/)
  if (method === 'POST' && closeMatch) {
    await readJsonBody(request)
    await manager.request({
      action: 'close',
      sessionId: decodeURIComponent(closeMatch[1]),
    })
    sendJson(response, 200, { closed: true })
    return
  }

  const upgradeMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/upgrade$/)
  if (method === 'POST' && upgradeMatch) {
    await readJsonBody(request)
    await manager.request({
      action: 'upgrade',
      sessionId: decodeURIComponent(upgradeMatch[1]),
    })
    sendJson(response, 200, { upgraded: true })
    return
  }

  const snapshotMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/snapshot$/)
  if (method === 'GET' && snapshotMatch) {
    const sessionId = decodeURIComponent(snapshotMatch[1])
    sendJson(response, 200, await fetchSessionSnapshot(sessionId))
    return
  }

  const promptImprovementMatch = url.pathname.match(
    /^\/api\/sessions\/([^/]+)\/prompt-improvement$/,
  )
  if (method === 'POST' && promptImprovementMatch) {
    const body = await readJsonBody(request)
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 100_000) {
      throw new HttpError(400, 'A prompt between 1 and 100,000 characters is required')
    }
    if (body.direction !== undefined && typeof body.direction !== 'string') {
      throw new HttpError(400, 'Direction must be a string when provided')
    }
    const data = await manager.request({
      action: 'improve_prompt',
      sessionId: decodeURIComponent(promptImprovementMatch[1]),
      prompt: body.prompt,
      direction: body.direction,
    }, 3 * 60_000)
    sendJson(response, 200, data)
    return
  }

  const runPromptMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/run-prompt$/)
  if (method === 'POST' && runPromptMatch) {
    const body = await readJsonBody(request)
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 100_000) {
      throw new HttpError(400, 'A prompt between 1 and 100,000 characters is required')
    }
    const data = await manager.request({
      action: 'run_prompt',
      sessionId: decodeURIComponent(runPromptMatch[1]),
      prompt: body.prompt,
      systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : undefined,
      thinkingLevel: typeof body.thinkingLevel === 'string' ? body.thinkingLevel : undefined,
      model: isModelBody(body.model),
      extensions: Array.isArray(body.extensions)
        ? body.extensions.filter((e: unknown): e is string => typeof e === 'string')
        : undefined,
      tools: Array.isArray(body.tools)
        ? body.tools.filter((t: unknown): t is string => typeof t === 'string')
        : undefined,
      includeContextFiles: typeof body.includeContextFiles === 'boolean'
        ? body.includeContextFiles
        : undefined,
    }, 5 * 60_000)
    sendJson(response, 200, data)
    return
  }

  const commandMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/commands$/)
  if (method === 'POST' && commandMatch) {
    const command = await readJsonBody(request)
    if (typeof command.type !== 'string' || command.type.length > 100)
      throw new HttpError(400, 'A valid Pi command type is required')
    const data = await manager.request(
      { action: 'command', sessionId: decodeURIComponent(commandMatch[1]), command },
      10 * 60_000,
    )
    sendJson(response, 200, data)
    return
  }

  if (method === 'GET' || method === 'HEAD') {
    await serveStatic(url.pathname, method, response)
    return
  }

  sendJson(response, 404, { error: 'Not found' })
}

async function piCommand(sessionId: string, command: JsonObject): Promise<JsonObject> {
  const response = await manager.request({ action: 'command', sessionId, command })
  if (!isObject(response)) throw new Error('Invalid response from Pi manager')
  return response
}

function objectData(response: JsonObject): JsonObject | null {
  return isObject(response.data) ? response.data : null
}

function arrayData(response: JsonObject, key: string): JsonObject[] {
  if (!isObject(response.data) || !Array.isArray(response.data[key])) return []
  return response.data[key].filter(isObject)
}

// ── Snapshot load shedding ──
// One snapshot used to mean six RPCs into the pi process, three of which
// re-serialize the whole session file; concurrent requests (reconnect re-syncs,
// several clients) stacked that cost additively, so a 29 MB session took 10 s
// per request and starved the streaming loop. Concurrent fetches now share one
// in-flight burst, and the near-static lists (models, commands, prompt
// templates) are reused for 30 s instead of re-queried on every snapshot.
const LISTS_TTL_MS = 30_000
const snapshotInFlight = new Map<string, Promise<SessionSnapshot>>()
const snapshotListsCache = new Map<string, {
  at: number
  models: JsonObject[]
  commands: JsonObject[]
  promptTemplates: Awaited<ReturnType<typeof loadPromptTemplates>>
}>()

// Snapshot cache: the heavy build result per session, validated against the
// session file's mtime+size. Live pi events bust it instantly (they are the
// primary change signal); the file stamp is the backstop for any write we
// did not see an event for. Bytes are capped LRU so a few dozen big sessions
// cannot park hundreds of MB in the backend.
interface CachedSnapshot {
  stamp: { mtimeMs: number; size: number } | null
  snapshot: SessionSnapshot
  bytes: number
}
const SNAPSHOT_CACHE_BYTES = 96 * 1024 * 1024
const snapshotCache = new Map<string, CachedSnapshot>()
const sessionFilePaths = new Map<string, string>()

function fetchSessionSnapshot(sessionId: string): Promise<SessionSnapshot> {
  const running = snapshotInFlight.get(sessionId)
  if (running) return running
  const request = resolveSessionSnapshot(sessionId).finally(() => {
    if (snapshotInFlight.get(sessionId) === request) snapshotInFlight.delete(sessionId)
  })
  snapshotInFlight.set(sessionId, request)
  return request
}

async function resolveSessionSnapshot(sessionId: string): Promise<SessionSnapshot> {
  const filePath = await sessionFilePath(sessionId)
  const stampBefore = await fileStamp(filePath)
  const cached = snapshotCache.get(sessionId)
  if (
    cached && stampBefore && cached.stamp
    && cached.stamp.mtimeMs === stampBefore.mtimeMs && cached.stamp.size === stampBefore.size
  ) {
    snapshotCachePut(sessionId, cached) // LRU touch on a hit
    return {
      ...cached.snapshot,
      liveEvents: liveSessionEvents.get(sessionId)?.snapshot() ?? [],
    }
  }
  const snapshot = await buildSessionSnapshot(sessionId)
  // The validation stamp is taken after the read returns, so an entry pi
  // appended during the build busts the cache instead of freezing stale data.
  snapshotCachePut(sessionId, {
    stamp: await fileStamp(filePath),
    snapshot,
    bytes: JSON.stringify(snapshot).length,
  })
  return snapshot
}

/** The manager's session summaries own the file path; remembered per live session. */
async function sessionFilePath(sessionId: string): Promise<string | null> {
  if (sessionFilePaths.has(sessionId)) return sessionFilePaths.get(sessionId) ?? null
  try {
    const listed = await manager.request({ action: 'list' })
    if (Array.isArray(listed)) {
      for (const summary of listed) {
        if (
          isObject(summary) && typeof summary.id === 'string'
          && typeof summary.sessionPath === 'string'
        )
          sessionFilePaths.set(summary.id, summary.sessionPath)
      }
    }
  } catch {
    // Manager busy or restarting: no stamp this round, the next snapshot retries.
  }
  return sessionFilePaths.get(sessionId) ?? null
}

async function fileStamp(path: string | null): Promise<{ mtimeMs: number; size: number } | null> {
  if (!path) return null
  try {
    const info = await stat(path)
    return { mtimeMs: info.mtimeMs, size: info.size }
  } catch {
    return null
  }
}

function snapshotCachePut(sessionId: string, entry: CachedSnapshot): void {
  snapshotCache.delete(sessionId)
  snapshotCache.set(sessionId, entry)
  let total = 0
  for (const value of snapshotCache.values()) total += value.bytes
  for (const oldest of [...snapshotCache.keys()]) {
    if (total <= SNAPSHOT_CACHE_BYTES) break
    total -= snapshotCache.get(oldest)?.bytes ?? 0
    snapshotCache.delete(oldest)
    sessionFilePaths.delete(oldest)
  }
}

async function buildSessionSnapshot(sessionId: string): Promise<SessionSnapshot> {
  const cached = snapshotListsCache.get(sessionId)
  const filePath = await sessionFilePath(sessionId)
  const [state, stats, lists, tail] = await Promise.all([
    piCommand(sessionId, { type: 'get_state' }),
    piCommand(sessionId, { type: 'get_session_stats' }),
    cached && Date.now() - cached.at < LISTS_TTL_MS
      ? Promise.resolve(cached)
      : refreshSessionLists(sessionId),
    filePath === null ? Promise.resolve(null) : readSessionTail(filePath),
  ])
  // The conversation itself comes from the append-only session file: entries
  // parsed incrementally, active branch from its last entry (pi's own resume
  // rule), fork roots are its user messages. The heavy get_entries RPC burst
  // remains only as the fallback when no file path is known yet.
  let entries: JsonObject[]
  let leafId: unknown
  let forkEntryIds: Set<string>
  if (tail) {
    entries = tail.entries
    leafId = tail.leafId
    forkEntryIds = new Set(
      entries
        .filter((e) => e.type === 'message' && isObject(e.message) && e.message.role === 'user')
        .map((e) => String(e.id)),
    )
  } else {
    const [entriesResponse, forkMessages] = await Promise.all([
      piCommand(sessionId, { type: 'get_entries' }),
      piCommand(sessionId, { type: 'get_fork_messages' }),
    ])
    entries = arrayData(entriesResponse, 'entries')
    leafId = objectData(entriesResponse)?.leafId
    forkEntryIds = new Set(
      arrayData(forkMessages, 'messages').flatMap((message) =>
        typeof message.entryId === 'string' ? [message.entryId] : []
      ),
    )
  }
  return {
    state: objectData(state),
    messages: activeSessionMessages(entries, leafId, forkEntryIds),
    models: lists.models,
    commands: lists.commands,
    promptTemplates: lists.promptTemplates,
    stats: objectData(stats),
    liveEvents: liveSessionEvents.get(sessionId)?.snapshot() ?? [],
  }
}

async function refreshSessionLists(sessionId: string): Promise<{
  at: number
  models: JsonObject[]
  commands: JsonObject[]
  promptTemplates: Awaited<ReturnType<typeof loadPromptTemplates>>
}> {
  const [models, commands] = await Promise.all([
    piCommand(sessionId, { type: 'get_available_models' }),
    piCommand(sessionId, { type: 'get_commands' }),
  ])
  // pi's RPC get_commands ignores enableSkillCommands (TUI-only setting) —
  // hide per-skill commands here; /skills extension + hand-typed /skill:name still work
  const commandList = arrayData(commands, 'commands').filter(
    (command) => !(typeof command?.name === 'string' && command.name.startsWith('skill:')),
  )
  const lists = {
    at: Date.now(),
    models: arrayData(models, 'models'),
    commands: commandList,
    promptTemplates: await loadPromptTemplates(commandList),
  }
  snapshotListsCache.set(sessionId, lists)
  return lists
}

/** Canonicalizes a client-provided path and rejects missing paths or non-directories. */
async function resolveWorkingDirectory(input: string): Promise<string> {
  const trimmed = input.trim()
  if (!trimmed) throw new HttpError(400, 'Working directory is required')
  const expanded = expandHomePath(trimmed)
  let canonical: string
  try {
    canonical = await realpath(expanded)
  } catch {
    throw new HttpError(400, 'Working directory does not exist')
  }
  if (!(await stat(canonical)).isDirectory())
    throw new HttpError(400, 'Working directory must be a directory')
  return canonical
}

/** Returns only accessible subdirectories, with a navigable parent for the picker. */
async function listDirectories(path: string): Promise<DirectoryListing> {
  const canonicalPath = await resolveWorkingDirectory(path)
  const entries = await readdir(canonicalPath, { withFileTypes: true })
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: resolve(canonicalPath, entry.name) }))
    .sort((left, right) => left.name.localeCompare(right.name))
  const parent = dirname(canonicalPath)
  return { path: canonicalPath, parentPath: parent === canonicalPath ? null : parent, directories }
}
/**
 * Resolves a folder name to full paths: the native folder picker only reports
 * the name, so this finds folders with that name. The current workspace and
 * its siblings are checked first (the common case, instant); only a miss
 * falls back to a bounded scan of the drive roots.
 */
const RESOLVE_SKIP = new Set([
  'node_modules',
  '.git',
  'Windows',
  'Program Files',
  'Program Files (x86)',
  'Recovery',
  'System Volume Information',
  'PerfLogs',
  '$Recycle.Bin',
  'Config.Msi',
])
const RESOLVE_MAX_DEPTH = 4
const RESOLVE_MAX_MATCHES = 20

async function findDirectoriesByName(name: string, cwd: string | null): Promise<string[]> {
  if (cwd) {
    const candidate = join(cwd, name)
    try {
      if ((await stat(candidate)).isDirectory()) return [candidate]
    } catch {
      // not a sibling of the current workspace — fall through to the scan
    }
  }
  const roots: string[] = []
  for (const letter of 'CDEFGH') {
    const drive = `${letter}:\\`
    try {
      if ((await stat(drive)).isDirectory()) roots.push(drive)
    } catch {
      // drive does not exist
    }
  }
  const matches: string[] = []
  async function scan(directory: string, depth: number): Promise<void> {
    if (depth > RESOLVE_MAX_DEPTH || matches.length >= RESOLVE_MAX_MATCHES) return
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isDirectory() || RESOLVE_SKIP.has(entry.name)) return
        const path = join(directory, entry.name)
        if (entry.name === name) matches.push(path)
        if (matches.length < RESOLVE_MAX_MATCHES) await scan(path, depth + 1)
      }),
    )
  }
  await Promise.all(roots.map((root) => scan(root, 0)))
  return matches
}

/** Reads the JSON body with a size limit to protect the backend from oversized requests. */
async function readJsonBody(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > 50 * 1024 * 1024) throw new HttpError(413, 'Request body exceeds 50 MiB')
    chunks.push(buffer)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!isObject(value)) throw new Error('Expected an object')
    return value
  } catch {
    throw new HttpError(400, 'Invalid JSON body')
  }
}

/** Serves the frontend build while preventing an HTTP path from escaping the distribution directory. */
async function serveStatic(
  pathname: string,
  method: string,
  response: ServerResponse,
): Promise<void> {
  const requestedPath = pathname === '/' ? 'index.html' : pathname.slice(1)
  let filePath = resolve(distDirectory, requestedPath)
  if (!filePath.startsWith(`${resolve(distDirectory)}${sep}`)) throw new HttpError(404, 'Not found')

  try {
    if (!(await stat(filePath)).isFile()) throw new Error('Not a file')
  } catch {
    filePath = resolve(distDirectory, 'index.html')
    try {
      if (!(await stat(filePath)).isFile()) throw new Error('Missing build')
    } catch {
      throw new HttpError(404, 'Frontend build not found; run npm run build')
    }
  }

  response.writeHead(200, { 'Content-Type': contentType(filePath) })
  if (method === 'HEAD') response.end()
  else createReadStream(filePath).pipe(response)
}

function broadcast(event: unknown): void {
  broadcastFrame(eventClients, `data: ${JSON.stringify(event)}\n\n`)
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

/** Maps a file extension to the MIME type served in the HTTP response. */
function contentType(filePath: string): string {
  const types: Record<string, string> = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
  }
  return types[extname(filePath)] ?? 'application/octet-stream'
}
function isModelBody(value: unknown): { provider: string; modelId: string } | undefined {
  if (!isObject(value) || typeof value.provider !== 'string' || typeof value.modelId !== 'string')
    return undefined
  return { provider: value.provider, modelId: value.modelId }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Reads and validates a port from the environment, using the supplied default when unset. */
function readPort(primary: string, fallback: number): number {
  const value = Number(process.env[primary] ?? fallback)
  if (!Number.isInteger(value) || value < 1 || value > 65_535)
    throw new Error(`${primary} must be a valid port`)
  return value
}

class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// ── Web search settings (mirrors pi-unsloth-webtools /search-config) ──

const RENDER_ONLY_ENGINES = new Set(['brave', 'yahoo'])
const DEFAULT_SEARCH_ENGINES = ['duckduckgo', 'startpage']

function searchConfigFile(): string {
  const agentDir = (process.env.PI_CODING_AGENT_DIR ?? '').trim() || join(homedir(), '.pi', 'agent')
  return join(agentDir, 'settings.json')
}

async function readAgentSettings(): Promise<JsonObject | null> {
  let raw: string
  try {
    raw = await readFile(searchConfigFile(), 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new HttpError(500, 'Could not read agent settings')
  }
  const data: unknown = JSON.parse(raw)
  if (!isObject(data)) throw new HttpError(500, 'Agent settings is not a JSON object')
  return data
}

async function readSearchConfig(): Promise<{ engines: string[]; lightpandaFallback: boolean }> {
  const data = (await readAgentSettings()) ?? {}
  for (const section of ['unslothWebTools', 'webSearch']) {
    const value = data[section]
    if (isObject(value) && Array.isArray(value.engines)) {
      const listed = [...new Set(value.engines.filter((e): e is string => typeof e === 'string'))]
      const fallback = value.lightpandaFallback === true
      let engines = listed.length ? listed : [...DEFAULT_SEARCH_ENGINES]
      if (!fallback) engines = engines.filter((name) => !RENDER_ONLY_ENGINES.has(name))
      if (engines.length === 0) engines = [...DEFAULT_SEARCH_ENGINES]
      return { engines, lightpandaFallback: fallback }
    }
  }
  return { engines: [...DEFAULT_SEARCH_ENGINES], lightpandaFallback: false }
}

async function saveSearchConfig(
  body: JsonObject,
): Promise<{ engines: string[]; lightpandaFallback: boolean }> {
  let engines = Array.isArray(body.engines)
    ? [...new Set(body.engines.filter((e): e is string => typeof e === 'string' && e.length > 0))]
    : []
  const lightpandaFallback = body.lightpandaFallback === true
  if (engines.length === 0) throw new HttpError(400, 'At least one search engine must stay on')
  const data = (await readAgentSettings()) ?? {}
  let target: JsonObject | undefined
  for (const section of ['unslothWebTools', 'webSearch']) {
    const value = data[section]
    if (isObject(value) && ('engines' in value || 'lightpandaFallback' in value)) {
      target = value
      break
    }
  }
  if (!target) {
    target = {}
    data.webSearch = target
  }
  // The GET hides render-only engines when fallback is off; a save must never delete
  // engines the UI cannot show, so keep the names the file already lists.
  const previous = Array.isArray(target.engines) ? target.engines : []
  const kept = previous.filter(
    (name): name is string =>
      typeof name === 'string' && RENDER_ONLY_ENGINES.has(name) && !engines.includes(name),
  )
  if (kept.length > 0) engines = [...engines, ...kept]
  target.engines = engines
  target.lightpandaFallback = lightpandaFallback
  const file = searchConfigFile()
  const temporary = `${file}.tmp.${process.pid}`
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`)
  await rename(temporary, file)
  return { engines, lightpandaFallback }
}
