import { describe, expect, it, vi } from 'vitest'
import { folderWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { structuredAgentSessionTabId } from '../../../../shared/agent-session/view/structured-agent-session-projection'
import {
  agentSessionLeaseFixture,
  agentSessionRecordFixture
} from '../../../../shared/agent-session/lifecycle/records/agent-session-record.test-fixture'
import { createStore } from '../../../persistence/persistence-test-harness'
import { initOrcaProfilePaths } from '../../../orca-profiles/profile-storage-paths'
import { seedTestAgentSessionRecordStore } from '../../agent-session/records/agent-session-record-store-persistence.test-fixture'
import { chatTabCommandsSettled } from '../../terminal/layout/session-layout-apply.test-fixture'
import {
  openAuthorityRuntime,
  root,
  savedIds
} from '../../agent-session/lifecycle/structured-agent-session-tab-authority.test-support'

const WORKSPACES = 8

// One visible chat per folder workspace, none of them saved in the host layout yet.
async function chatsAcrossWorkspaces() {
  // The store installs the profile's app paths; the record store opens under them.
  const profile = createStore()
  initOrcaProfilePaths()
  const group = profile.createProjectGroup({
    name: 'Chats',
    parentPath: root,
    connectionId: null,
    parentGroupId: null,
    createdFrom: 'manual'
  })
  const chats = Array.from({ length: WORKSPACES }, (_, index) => {
    const folder = profile.createFolderWorkspace({
      projectGroupId: group.id,
      folderPath: root,
      name: `Chat owner ${index}`
    })
    return {
      folder,
      workspace: folderWorkspaceKey(folder.id),
      sessionId: `chat-${index}-000${index}`
    }
  })
  await seedTestAgentSessionRecordStore(root, {
    records: chats.map(({ sessionId, workspace }) => {
      const record = agentSessionRecordFixture(
        agentSessionLeaseFixture({
          sessionId,
          ownerProcess: null,
          reservedSpawnToken: null,
          claimStatus: 'released'
        })
      )
      return { ...record, location: { ...record.location, workspaceId: workspace } }
    }),
    sessionTabs: chats.map(({ sessionId }) => ({
      tabId: structuredAgentSessionTabId(sessionId),
      sessionId
    }))
  })
  await profile.flushPendingOrThrowAsync()
  const [first] = chats
  return {
    rig: { profile, workspace: first!.workspace, groupId: group.id, folderId: first!.folder.id },
    sessionIds: chats.map(({ sessionId }) => sessionId)
  }
}

describe('startup chat tab restoration', () => {
  // Each host-session write is a load and save of every worktree's layout; one per worktree made
  // a desktop's first session.tabs call block the event loop for minutes on a large host.
  it('saves every workspace’s restored chat tabs in one host-session write', async () => {
    const { rig, sessionIds } = await chatsAcrossWorkspaces()
    const opened = await openAuthorityRuntime(rig)
    const writes = vi.spyOn(rig.profile, 'setWorkspaceSession')

    await opened.runtime.restoreStructuredAgentSessionTabs()
    await chatTabCommandsSettled()

    expect(new Set(savedIds(rig))).toEqual(new Set(sessionIds))
    expect(writes).toHaveBeenCalledTimes(1)
  })
})
