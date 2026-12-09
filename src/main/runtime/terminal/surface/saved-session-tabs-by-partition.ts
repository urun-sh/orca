import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { LoadedWorkspaceLayoutRead } from '../../../../shared/workspace-layout/persistence/workspace-layout-load-types'
import {
  projectSessionTabs,
  type ProjectedSessionTabs
} from '../../../../shared/workspace-layout/old-client/old-client-session-tabs-projection'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import { loadChatTabLayout } from '../../session-tabs/chat/agent-session-tab-layout'

/** Saved rows of each worktree from its owning partition. A partition holds every worktree, so
 *  it is loaded once for all the ids routed to it, not once per id. */
export function projectSavedSessionTabs(
  worktreeIds: Iterable<string>,
  homeOf: (worktreeId: string) => ExecutionHostId | null,
  savedSession: (hostId: ExecutionHostId) => WorkspaceSessionState | null | undefined
): Map<string, ProjectedSessionTabs | null> {
  const loadedByHost = new Map<ExecutionHostId, LoadedWorkspaceLayoutRead | null>()
  const projected = new Map<string, ProjectedSessionTabs | null>()
  for (const worktreeId of worktreeIds) {
    const hostId = homeOf(worktreeId)
    if (hostId && !loadedByHost.has(hostId)) {
      const session = savedSession(hostId)
      loadedByHost.set(
        hostId,
        session ? loadChatTabLayout(hostId, session, worktreeId).loaded : null
      )
    }
    const loaded = hostId ? loadedByHost.get(hostId) : null
    const workspace = loaded?.layout.workspaces[worktreeId]
    projected.set(
      worktreeId,
      workspace
        ? projectSessionTabs(worktreeId, workspace, loaded.desktopView, loaded.facts, false)
        : null
    )
  }
  return projected
}
