export const OMP_BASH_STARTED = {
  sessionUpdate: 'tool_call',
  toolCallId: 'call-bash',
  title: 'bash',
  kind: 'execute',
  status: 'in_progress',
  rawInput: { command: 'pnpm test', async: true }
}

/** OMP's agent_end mark; it then holds the prompt while background jobs run. */
export const OMP_REPLY_END = { sessionUpdate: 'usage_update', size: 200_000, used: 61_000 }

/** Frames OMP 19.1.1 sent for the turn that held 25 mail cards on 2026-12-15. */
export const OMP_REPLY_ENDED_WITH_JOB_RUNNING = [
  OMP_BASH_STARTED,
  {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-bash',
    status: 'completed',
    content: [
      {
        type: 'content',
        content: {
          type: 'text',
          text: 'Backgrounded as job bg_31; its output is injected into the conversation as a follow-up the moment it finishes.'
        }
      }
    ]
  },
  {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'bg_31 is still running; I will report when it finishes.' }
  },
  OMP_REPLY_END
]
