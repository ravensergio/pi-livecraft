import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { Tooltip } from '../../components/Tooltip.tsx'
import type { RecentSession, SessionSummary } from '../../../shared/types.ts'
import { sessionIndicator } from './session-indicator.ts'
import { SessionStatusIndicator } from './SessionStatusIndicator.tsx'
import {
  otherWorkspacePinnedSessions,
  otherWorkspaceSessions,
  sidebarSessions,
  type PinnedSession,
  type SessionActionTarget,
} from './sidebar-sessions.ts'
import { copyText } from '../../lib/clipboard.ts'
import { openExplorer } from '../../api.ts'
import { SessionDeleteDialog } from './SessionDeleteDialog.tsx'
import { SessionMoveDialog } from './SessionMoveDialog.tsx'
import { SessionRenameDialog } from './SessionRenameDialog.tsx'
import {
  SessionPickerDialog,
  type SessionPickerGroup,
  type SessionPickerRow,
} from './SessionPickerDialog.tsx'
import { maxWorkspaceSidebarWidth, minWorkspaceSidebarWidth } from './workspace-sidebar.ts'

const OTHER_PINS_VISIBLE_KEY = 'pi-livecraft.other-workspace-pins-visible'
const NO_PINNED_PATHS: ReadonlySet<string> = new Set()

/** Pinned sessions from other workspaces are listed until the user hides them. */
function readOtherPinsVisible(): boolean {
  try {
    return window.localStorage.getItem(OTHER_PINS_VISIBLE_KEY) !== '0'
  } catch {
    return true
  }
}

interface ContextMenuState {
  target: SessionActionTarget
  x: number
  y: number
}

interface WorkspaceSidebarProps {
  collapsed: boolean
  compactingSessionIds: ReadonlySet<string>
  completedSessionIds: ReadonlySet<string>
  isRefreshing: boolean
  pinnedSessions: readonly PinnedSession[]
  recentSessions: RecentSession[]
  sentSessions: RecentSession[]
  sessions: SessionSummary[]
  selectedId: string
  width: number
  workspacePath: string
  onChooseWorkspace: () => void
  onCloseSession: (sessionId: string) => Promise<void>
  onCreate: (temporary: boolean) => Promise<void>
  onOpenSession: (session: RecentSession) => Promise<void>
  onOpenOtherWorkspaceSession: (session: PinnedSession) => Promise<void>
  onSelectOtherWorkspaceSession: (session: SessionSummary) => void
  onSelectSession: (sessionId: string) => void
  onOpenSettings: () => void
  onDeleteSession: (target: SessionActionTarget) => Promise<void>
  onDuplicateSession: (target: SessionActionTarget) => Promise<void>
  onMoveSession: (target: SessionActionTarget, targetCwd: string) => Promise<void>
  onRenameSession: (target: SessionActionTarget, name: string) => Promise<void>
  onUpgradeSession: (target: SessionActionTarget) => Promise<void>
  onTogglePinnedSession: (target: SessionActionTarget) => void
  onResize: (width: number) => void
  onToggleCollapsed: () => void
  onError: (cause: unknown) => void
  onNotice: (message: string) => void
}

/** Displays the current workspace and opens or selects its recent Pi sessions. */
export function WorkspaceSidebar({
  collapsed,
  compactingSessionIds,
  completedSessionIds,
  isRefreshing,
  pinnedSessions,
  recentSessions,
  sentSessions,
  sessions,
  selectedId,
  width,
  workspacePath,
  onChooseWorkspace,
  onCloseSession,
  onCreate,
  onOpenSession,
  onOpenOtherWorkspaceSession,
  onSelectOtherWorkspaceSession,
  onSelectSession,
  onOpenSettings,
  onDeleteSession,
  onDuplicateSession,
  onMoveSession,
  onRenameSession,
  onUpgradeSession,
  onTogglePinnedSession,
  onResize,
  onToggleCollapsed,
  onError,
  onNotice,
}: WorkspaceSidebarProps) {
  const [openingSessionPath, setOpeningSessionPath] = useState('')
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [contextMenuPosition, setContextMenuPosition] = useState({ left: 0, top: 0 })
  const [renameTarget, setRenameTarget] = useState<SessionActionTarget | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<SessionActionTarget | null>(null)
  const [moveTarget, setMoveTarget] = useState<SessionActionTarget | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [otherPinsVisible, setOtherPinsVisible] = useState(readOtherPinsVisible)
  useEffect(() => {
    try {
      window.localStorage.setItem(OTHER_PINS_VISIBLE_KEY, otherPinsVisible ? '1' : '0')
    } catch {
      // Storage unavailable (private mode) — the choice stays in memory for the session.
    }
  }, [otherPinsVisible])

  const selectedSessionRef = useRef<HTMLButtonElement>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const contextMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const pinnedSessionPaths = useMemo(
    () => new Set(pinnedSessions.map((session) => session.sessionPath)),
    [pinnedSessions],
  )
  const visibleSessions = useMemo(
    () =>
      sidebarSessions(recentSessions, workspacePath, sentSessions, pinnedSessionPaths, sessions),
    [pinnedSessionPaths, recentSessions, sessions, sentSessions, workspacePath],
  )
  const otherSessions = useMemo(
    () =>
      otherWorkspaceSessions(
        sessions,
        workspacePath,
        compactingSessionIds,
        completedSessionIds,
        otherPinsVisible ? pinnedSessionPaths : NO_PINNED_PATHS,
      ),
    [
      compactingSessionIds,
      completedSessionIds,
      otherPinsVisible,
      pinnedSessionPaths,
      sessions,
      workspacePath,
    ],
  )
  const otherPinnedSessions = useMemo(
    () => otherWorkspacePinnedSessions(pinnedSessions, sessions, workspacePath),
    [pinnedSessions, sessions, workspacePath],
  )

  /** Pins belonging to other workspaces, live and closed: what the hide toggle would remove. */
  const otherPinnedCount = useMemo(
    () =>
      otherPinnedSessions.length
      + sessions
        .filter((session) =>
          session.cwd !== workspacePath
          && session.status !== 'exited'
          && session.sessionPath !== undefined
          && pinnedSessionPaths.has(session.sessionPath)
        )
        .length,
    [otherPinnedSessions, pinnedSessionPaths, sessions, workspacePath],
  )

  // Full session list for the mobile "All" button: the strip only shows a
  // few sessions, the picker reaches every one of them.
  const pickerGroups = useMemo<SessionPickerGroup[]>(() => {
    const groups: SessionPickerGroup[] = []
    if (visibleSessions.length > 0) {
      groups.push({
        key: workspacePath,
        title: 'This workspace',
        rows: visibleSessions.map((recent) => {
          const active = sessions.find(
            (session) => session.sessionPath === recent.sessionPath && session.status !== 'exited',
          )
          return {
            key: recent.sessionPath,
            name: recent.name,
            selected: active?.id === selectedId,
            onPick: () => {
              if (active) {
                onSelectSession(active.id)
                return
              }
              void onOpenSession(recent).catch(onError)
            },
          }
        }),
      })
    }
    const byCwd = new Map<string, SessionPickerRow[]>()
    const pushRow = (cwd: string, row: SessionPickerRow): void => {
      const rows = byCwd.get(cwd)
      if (rows) rows.push(row)
      else byCwd.set(cwd, [row])
    }
    for (const session of otherSessions) {
      pushRow(session.cwd, {
        key: session.id,
        name: session.name,
        detail: session.cwd,
        selected: session.id === selectedId,
        onPick: () => onSelectOtherWorkspaceSession(session),
      })
    }
    for (const session of otherPinnedSessions) {
      if (otherSessions.some((active) => active.sessionPath === session.sessionPath)) continue
      pushRow(session.cwd, {
        key: session.sessionPath,
        name: session.name,
        detail: session.cwd,
        selected: false,
        onPick: () => openPinnedSession(session),
      })
    }
    for (const [cwd, rows] of byCwd) {
      groups.push({ key: `other-${cwd}`, title: cwd, rows })
    }
    return groups
  }, [
    otherPinnedSessions,
    otherSessions,
    onError,
    onOpenSession,
    onSelectOtherWorkspaceSession,
    onSelectSession,
    selectedId,
    sessions,
    visibleSessions,
    workspacePath,
  ])

  useEffect(() => {
    selectedSessionRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selectedId, visibleSessions])

  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return
    const { width: menuWidth, height: menuHeight } = contextMenuRef.current.getBoundingClientRect()
    const left = Math.min(
      Math.max(8, contextMenu.x),
      Math.max(8, window.innerWidth - menuWidth - 8),
    )
    const top = Math.min(
      Math.max(8, contextMenu.y),
      Math.max(8, window.innerHeight - menuHeight - 8),
    )
    setContextMenuPosition({ left, top })
  }, [contextMenu])

  useEffect(() => {
    if (!contextMenu) return
    const dismissOnPointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || !contextMenuRef.current?.contains(event.target)) {
        setContextMenu(null)
      }
    }
    const dismissOnKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setContextMenu(null)
      contextMenuTriggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', dismissOnPointerDown)
    document.addEventListener('keydown', dismissOnKeyDown)
    return () => {
      document.removeEventListener('pointerdown', dismissOnPointerDown)
      document.removeEventListener('keydown', dismissOnKeyDown)
    }
  }, [contextMenu])

  function dismissContextMenu(): void {
    setContextMenu(null)
    contextMenuTriggerRef.current?.focus()
  }

  function openContextMenu(
    target: SessionActionTarget,
    event: ReactMouseEvent<HTMLButtonElement>,
  ): void {
    event.preventDefault()
    contextMenuTriggerRef.current = event.currentTarget
    setContextMenu({ target, x: event.clientX, y: event.clientY })
  }

  function openContextMenuFromKeyboard(
    target: SessionActionTarget,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ): void {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
    event.preventDefault()
    contextMenuTriggerRef.current = event.currentTarget
    const rect = event.currentTarget.getBoundingClientRect()
    setContextMenu({ target, x: rect.left, y: rect.bottom })
  }

  function startRename(): void {
    if (!contextMenu) return
    const { target } = contextMenu
    dismissContextMenu()
    setRenameTarget(target)
  }

  function dismissRename(): void {
    setRenameTarget(null)
    contextMenuTriggerRef.current?.focus()
  }

  function togglePin(): void {
    const target = contextMenu?.target
    if (!target?.sessionPath) return
    dismissContextMenu()
    onTogglePinnedSession(target)
  }

  async function copySessionName(): Promise<void> {
    const name = contextMenu?.target.name
    dismissContextMenu()
    if (!name) return
    try {
      await copyText(name)
      onNotice(`Copied "${name}"`)
    } catch (cause) {
      onError(cause)
    }
  }

  async function copySessionPath(): Promise<void> {
    const sessionPath = contextMenu?.target.sessionPath
    dismissContextMenu()
    if (!sessionPath) return
    try {
      await copyText(sessionPath)
      onNotice(`Copied "${sessionPath}"`)
    } catch (cause) {
      onError(cause)
    }
  }
  function openWorkingFolder(): void {
    const cwd = contextMenu?.target.cwd
    dismissContextMenu()
    if (!cwd) return
    void openExplorer(cwd).catch(onError)
  }

  async function closeTarget(): Promise<void> {
    const sessionId = contextMenu?.target.sessionId
    dismissContextMenu()
    if (!sessionId) return
    try {
      await onCloseSession(sessionId)
    } catch (cause) {
      onError(cause)
    }
  }

  function openPinnedSession(session: PinnedSession): void {
    setOpeningSessionPath(session.sessionPath)
    void onOpenOtherWorkspaceSession(session).catch(onError).finally(() =>
      setOpeningSessionPath((current) => current === session.sessionPath ? '' : current)
    )
  }

  function startResize(event: ReactPointerEvent<HTMLDivElement>): void {
    const handle = event.currentTarget
    const initialX = event.clientX
    const initialWidth = width
    handle.setPointerCapture(event.pointerId)

    const resize = (moveEvent: PointerEvent): void =>
      onResize(initialWidth + moveEvent.clientX - initialX)
    const stop = (): void => {
      handle.removeEventListener('pointermove', resize)
      handle.removeEventListener('pointerup', stop)
      handle.removeEventListener('pointercancel', stop)
      handle.removeEventListener('lostpointercapture', stop)
    }

    handle.addEventListener('pointermove', resize)
    handle.addEventListener('pointerup', stop)
    handle.addEventListener('pointercancel', stop)
    handle.addEventListener('lostpointercapture', stop)
  }

  function resizeWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const adjustment = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0
    if (adjustment) {
      event.preventDefault()
      onResize(width + adjustment)
    }
    if (event.key === 'Home') {
      event.preventDefault()
      onResize(minWorkspaceSidebarWidth)
    }
    if (event.key === 'End') {
      event.preventDefault()
      onResize(maxWorkspaceSidebarWidth)
    }
  }

  const contextMenuSessionPath = contextMenu?.target.sessionPath
  const contextMenuIsPinned = contextMenuSessionPath !== undefined
    && pinnedSessionPaths.has(contextMenuSessionPath)

  return (
    <aside
      aria-label='Session sidebar'
      className={`sidebar${collapsed ? ' collapsed' : ''}`}
    >
      <div className='sidebar-rail'>
        <Tooltip label='Expand session sidebar'>
          <button
            aria-expanded={false}
            aria-label='Expand session sidebar'
            className='sidebar-toggle'
            onClick={onToggleCollapsed}
            type='button'
          >
            <SidebarToggleIcon collapsed />
          </button>
        </Tooltip>
      </div>
      <div
        aria-label='Resize session sidebar'
        aria-orientation='vertical'
        aria-valuemax={maxWorkspaceSidebarWidth}
        aria-valuemin={minWorkspaceSidebarWidth}
        aria-valuenow={width}
        className='sidebar-resize-handle'
        onKeyDown={resizeWithKeyboard}
        onPointerDown={startResize}
        role='separator'
        tabIndex={0}
      />
      <div className='brand'>
        <span className='brand-mark'>π</span>
        <div>
          <strong>Pi Livecraft</strong>
          <small>Local workspace</small>
        </div>
        <Tooltip label='Settings'>
          <button
            aria-label='Open settings'
            className='settings-button'
            onClick={onOpenSettings}
            type='button'
          >
            <SettingsIcon />
          </button>
        </Tooltip>
        <Tooltip label='Collapse session sidebar'>
          <button
            aria-expanded={true}
            aria-label='Collapse session sidebar'
            className='sidebar-toggle'
            onClick={onToggleCollapsed}
            type='button'
          >
            <SidebarToggleIcon collapsed={false} />
          </button>
        </Tooltip>
      </div>
      <div className='workspace-group'>
        <Tooltip label={workspacePath}>
          <button
            aria-label={`Choose workspace: ${workspacePath}`}
            className='workspace-path'
            onClick={onChooseWorkspace}
            type='button'
          >
            <WorkspaceIcon />
            <div className='workspace-path-copy'>
              <span>Current directory</span>
              <strong>{workspacePath}</strong>
            </div>
            <ChevronIcon />
          </button>
        </Tooltip>
      </div>
      <NewSessionButton
        onCreate={onCreate}
        onError={onError}
        onShowAll={() => setPickerOpen(true)}
      />
      <nav className='session-list' aria-label='Recent Pi sessions'>
        {isRefreshing && visibleSessions.length === 0 && (
          <p className='session-list-loading' role='status'>Loading sessions…</p>
        )}
        {visibleSessions.map((recentSession) => {
          const activeSession = sessions.find((session) =>
            session.sessionPath === recentSession.sessionPath && session.status !== 'exited'
          )
          const indicator = sessionIndicator(
            activeSession,
            selectedId,
            compactingSessionIds,
            completedSessionIds,
          )
          const isPinned = pinnedSessionPaths.has(recentSession.sessionPath)
          const sessionLabel = openingSessionPath === recentSession.sessionPath
            ? 'Opening…'
            : recentSession.name
          const actionTarget: SessionActionTarget = {
            cwd: recentSession.cwd,
            name: recentSession.name,
            sessionId: activeSession?.id,
            temporary: activeSession?.temporary,
            sessionPath: recentSession.sessionPath,
          }
          return (
            <Tooltip
              key={recentSession.sessionPath}
              hint='Right-click to pin, rename, or close the session'
              label={`${recentSession.name}\n${
                new Date(recentSession.updatedAt).toLocaleString('en-US')
              }`}
            >
              <button
                className={`session-item${activeSession?.id === selectedId ? ' selected' : ''}${
                  indicator ? ` ${indicator}` : ''
                }${isPinned ? ' pinned' : ''}`}
                aria-haspopup='menu'
                disabled={openingSessionPath === recentSession.sessionPath}
                onContextMenu={(event) => openContextMenu(actionTarget, event)}
                onKeyDown={(event) => openContextMenuFromKeyboard(actionTarget, event)}
                onClick={() => {
                  if (activeSession) {
                    onSelectSession(activeSession.id)
                    return
                  }
                  setOpeningSessionPath(recentSession.sessionPath)
                  void onOpenSession(recentSession).catch(onError).finally(() =>
                    setOpeningSessionPath('')
                  )
                }}
                ref={activeSession?.id === selectedId ? selectedSessionRef : undefined}
                type='button'
              >
                {indicator && <SessionStatusIndicator status={indicator} />}
                {isPinned && <PinIcon />}
                <span>
                  <strong>{sessionLabel}</strong>
                  {activeSession?.temporary && <span className='temp-badge'>temp</span>}
                </span>
              </button>
            </Tooltip>
          )
        })}
        {visibleSessions.length === 0 && !isRefreshing && (
          <p className='empty-sidebar'>No Pi sessions in this directory.</p>
        )}
      </nav>
      {(otherSessions.length > 0 || otherPinnedCount > 0) && (
        <section className='other-workspace-sessions'>
          <div className='other-workspace-header'>
            <h2>Other workspaces</h2>
            {otherPinnedCount > 0 && (
              <Tooltip
                label={otherPinsVisible
                  ? 'Hide pinned sessions from other workspaces'
                  : 'Show pinned sessions from other workspaces'}
              >
                <button
                  aria-expanded={otherPinsVisible}
                  className='other-pins-toggle'
                  onClick={() => setOtherPinsVisible((current) => !current)}
                  type='button'
                >
                  {otherPinsVisible ? 'Hide pinned' : `Show pinned (${otherPinnedCount})`}
                </button>
              </Tooltip>
            )}
          </div>
          <nav
            aria-label='Pinned, active and completed sessions in other workspaces'
            className='other-session-list'
          >
            {otherSessions.map((session) => {
              const indicator = sessionIndicator(
                session,
                selectedId,
                compactingSessionIds,
                completedSessionIds,
              )
              const isPinned = session.sessionPath !== undefined
                && pinnedSessionPaths.has(session.sessionPath)
              const actionTarget: SessionActionTarget = {
                cwd: session.cwd,
                name: session.name,
                sessionId: session.id,
                sessionPath: session.sessionPath,
              }
              return (
                <Tooltip
                  hint='Right-click to pin, rename, or close the session'
                  key={session.id}
                  label={`${session.name}\n${session.cwd}`}
                >
                  <button
                    aria-haspopup='menu'
                    aria-label={`${session.name} in workspace ${session.cwd}${
                      isPinned ? ', pinned' : ''
                    }`}
                    className={`session-item${indicator ? ` ${indicator}` : ''}${
                      isPinned ? ' pinned' : ''
                    }`}
                    onContextMenu={(event) => openContextMenu(actionTarget, event)}
                    onKeyDown={(event) => openContextMenuFromKeyboard(actionTarget, event)}
                    onClick={() => onSelectOtherWorkspaceSession(session)}
                    type='button'
                  >
                    {indicator && <SessionStatusIndicator status={indicator} />}
                    {isPinned && <PinIcon />}
                    <span>
                      <strong>{session.name}</strong>
                      <small>{session.cwd}</small>
                    </span>
                  </button>
                </Tooltip>
              )
            })}
            {otherPinsVisible && otherPinnedSessions.map((session) => {
              const actionTarget: SessionActionTarget = {
                cwd: session.cwd,
                name: session.name,
                sessionPath: session.sessionPath,
              }
              return (
                <Tooltip
                  hint='Right-click to unpin, rename, or close the session'
                  key={session.sessionPath}
                  label={`${session.name}\n${session.cwd}`}
                >
                  <button
                    aria-haspopup='menu'
                    aria-label={`${session.name} in workspace ${session.cwd}, pinned`}
                    className='session-item pinned'
                    disabled={openingSessionPath === session.sessionPath}
                    onContextMenu={(event) => openContextMenu(actionTarget, event)}
                    onKeyDown={(event) => openContextMenuFromKeyboard(actionTarget, event)}
                    onClick={() => openPinnedSession(session)}
                    type='button'
                  >
                    <PinIcon />
                    <span>
                      <strong>{session.name}</strong>
                      <small>{session.cwd}</small>
                    </span>
                  </button>
                </Tooltip>
              )
            })}
          </nav>
        </section>
      )}
      {contextMenu && (
        <div
          aria-label='Session actions'
          className='session-context-menu'
          ref={contextMenuRef}
          role='menu'
          style={{ left: contextMenuPosition.left, top: contextMenuPosition.top }}
        >
          {contextMenuSessionPath && (
            <button autoFocus onClick={togglePin} role='menuitem' type='button'>
              {contextMenuIsPinned ? 'Unpin session' : 'Pin session'}
            </button>
          )}
          <button
            autoFocus={!contextMenuSessionPath}
            onClick={startRename}
            role='menuitem'
            type='button'
          >
            Rename…
          </button>
          <button onClick={() => void copySessionName()} role='menuitem' type='button'>
            Copy session name
          </button>
          {contextMenu.target.sessionPath && (
            <button onClick={() => void copySessionPath()} role='menuitem' type='button'>
              Copy session path
            </button>
          )}
          <button onClick={openWorkingFolder} role='menuitem' type='button'>
            Open working folder
          </button>
          {contextMenu.target.sessionPath && (
            <button
              onClick={() => {
                void onDuplicateSession(contextMenu.target).catch(onError)
                dismissContextMenu()
              }}
              role='menuitem'
              type='button'
            >
              Duplicate session
            </button>
          )}
          {/* Temporary live sessions can be upgraded so their file survives close. */}
          {contextMenu.target.sessionId && contextMenu.target.temporary && (
            <button
              onClick={() => {
                void onUpgradeSession(contextMenu.target).catch(onError)
                dismissContextMenu()
              }}
              role='menuitem'
              type='button'
            >
              Upgrade to normal session
            </button>
          )}
          {contextMenu.target.sessionId && (
            <button
              className='danger'
              onClick={() => void closeTarget()}
              role='menuitem'
              type='button'
            >
              Close session
            </button>
          )}
          {/* Delete is only offered for closed (history-only) sessions. */}
          {contextMenuSessionPath && !contextMenu.target.sessionId && (
            <button
              className='danger'
              onClick={() => {
                dismissContextMenu()
                setDeleteTarget(contextMenu.target)
              }}
              role='menuitem'
              type='button'
            >
              Delete…
            </button>
          )}
          {/* Move is only offered for closed (history-only) sessions. */}
          {contextMenuSessionPath && !contextMenu.target.sessionId && (
            <button
              onClick={() => {
                dismissContextMenu()
                setMoveTarget(contextMenu.target)
              }}
              role='menuitem'
              type='button'
            >
              Move to workspace…
            </button>
          )}
        </div>
      )}
      {renameTarget && (
        <SessionRenameDialog
          initialName={renameTarget.name}
          key={renameTarget.sessionPath ?? renameTarget.sessionId ?? renameTarget.name}
          onClose={dismissRename}
          onConfirm={(name) => onRenameSession(renameTarget, name)}
        />
      )}
      {deleteTarget && (
        <SessionDeleteDialog
          cwd={deleteTarget.cwd}
          key={deleteTarget.sessionPath ?? deleteTarget.name}
          name={deleteTarget.name}
          onClose={() => setDeleteTarget(null)}
          onConfirm={() => onDeleteSession(deleteTarget)}
          sessionPath={deleteTarget.sessionPath}
        />
      )}
      {moveTarget && (
        <SessionMoveDialog
          cwd={moveTarget.cwd}
          key={moveTarget.sessionPath ?? moveTarget.name}
          name={moveTarget.name}
          onClose={() => setMoveTarget(null)}
          onConfirm={(targetCwd) => onMoveSession(moveTarget, targetCwd)}
        />
      )}
      {pickerOpen && (
        <SessionPickerDialog
          directory={workspacePath}
          groups={pickerGroups}
          onClose={() => setPickerOpen(false)}
          onChooseDirectory={() => {
            setPickerOpen(false)
            onChooseWorkspace()
          }}
        />
      )}
    </aside>
  )
}

/** Prevents duplicate session creation and reports errors to the container. */
function NewSessionButton(
  {
    onCreate,
    onError,
    onShowAll,
  }: {
    onCreate: (temporary: boolean) => Promise<void>
    onError: (cause: unknown) => void
    onShowAll?: () => void
  },
) {
  const [busy, setBusy] = useState(false)

  async function create(temporary: boolean): Promise<void> {
    setBusy(true)
    try {
      await onCreate(temporary)
    } catch (cause) {
      onError(cause)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className='new-session-row'>
      <Tooltip label='New session'>
        <button
          className='new-session'
          disabled={busy}
          onClick={() => void create(false)}
          type='button'
        >
          {busy ? 'Starting…' : '＋ New'}
        </button>
      </Tooltip>
      <Tooltip
        label='New temp session'
        hint='Deleted when you close it — right-click to upgrade to a normal session'
      >
        <button
          className='new-session'
          disabled={busy}
          onClick={() => void create(true)}
          type='button'
        >
          {busy ? 'Starting…' : '＋ New Temp'}
        </button>
      </Tooltip>
      {onShowAll && (
        <button
          aria-label='All sessions'
          className='all-sessions-button'
          onClick={onShowAll}
          title='All sessions'
          type='button'
        >
          All
        </button>
      )}
    </div>
  )
}

function SidebarToggleIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      aria-hidden='true'
      fill='none'
      height='16'
      stroke='currentColor'
      strokeLinecap='round'
      strokeLinejoin='round'
      strokeWidth='1.75'
      viewBox='0 0 24 24'
      width='16'
    >
      <path d='M3 3v18' />
      <path d={collapsed ? 'm9 6 6 6-6 6' : 'm15 6-6 6 6 6'} />
    </svg>
  )
}

function WorkspaceIcon() {
  return (
    <svg
      aria-hidden='true'
      fill='none'
      height='16'
      stroke='currentColor'
      strokeLinecap='round'
      strokeLinejoin='round'
      strokeWidth='1.5'
      viewBox='0 0 24 24'
      width='16'
    >
      <path d='M3.5 6.5A1.5 1.5 0 0 1 5 5h4l2 2h8A1.5 1.5 0 0 1 20.5 8.5v9A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5v-11Z' />
    </svg>
  )
}

function ChevronIcon() {
  return (
    <svg
      aria-hidden='true'
      fill='none'
      height='14'
      stroke='currentColor'
      strokeLinecap='round'
      strokeLinejoin='round'
      strokeWidth='1.75'
      viewBox='0 0 24 24'
      width='14'
    >
      <path d='m9 6 6 6-6 6' />
    </svg>
  )
}

function PinIcon() {
  return (
    <svg
      aria-hidden='true'
      fill='currentColor'
      height='11'
      viewBox='4 1 20 19'
      width='11'
    >
      <path
        d='M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z'
        transform='rotate(45 12 12)'
      />
    </svg>
  )
}

function SettingsIcon() {
  return (
    <svg
      aria-hidden='true'
      fill='none'
      height='16'
      stroke='currentColor'
      strokeLinecap='round'
      strokeLinejoin='round'
      strokeWidth='1.5'
      viewBox='0 0 24 24'
      width='16'
    >
      <path d='M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z' />
      <path d='m19.4 15 .1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.9 1.9 0 0 0-3.2 1.3v.2a2 2 0 1 1-4 0v-.2a1.9 1.9 0 0 0-3.2-1.3l.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.9 1.9 0 0 0 2.2 12a1.9 1.9 0 0 0 1.2-3.2l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.9 1.9 0 0 0 3.2-1.3v-.2a2 2 0 1 1 4 0v.2a1.9 1.9 0 0 0 3.2 1.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.9 1.9 0 0 0 20.8 12a1.9 1.9 0 0 0-1.4 3Z' />
    </svg>
  )
}
