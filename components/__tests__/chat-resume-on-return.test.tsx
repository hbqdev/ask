import { act, render, screen, waitFor } from '@testing-library/react'
import type { UIMessageChunk } from 'ai'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { UIMessage } from '@/lib/types/ai'

import { Chat } from '../chat'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() }
}))
vi.mock('@/lib/actions/chat', () => ({ deleteMessages: vi.fn() }))
vi.mock('@/lib/db/actions', () => ({ touchChat: vi.fn() }))
vi.mock('@/lib/analytics/posthog-client', () => ({
  captureClient: vi.fn(),
  getDistinctId: () => undefined
}))
vi.mock('@/lib/followups/after-finish', () => ({
  loadFollowupsAfterFinish: vi.fn()
}))
vi.mock('@/lib/contexts/chat-header-context', () => {
  const setInfo = vi.fn()
  return { useChatHeaderInfo: () => ({ setInfo }) }
})
vi.mock('../error-modal', () => ({
  ErrorModal: ({ open, error }: any) =>
    open ? <div data-testid="modal">{error.type}</div> : null
}))
vi.mock('../drag-overlay', () => ({ DragOverlay: () => null }))
vi.mock('../chat-messages', () => ({
  ChatMessages: ({ sections, scrollContainerRef, error }: any) => (
    <div ref={scrollContainerRef}>
      <div data-testid="thread">
        {sections
          .flatMap((s: any) => [s.userMessage, ...s.assistantMessages])
          .map((m: any) => m.parts.map((p: any) => p.text ?? '').join(''))
          .join('|')}
      </div>
      {error && <div data-testid="inline-error" />}
    </div>
  )
}))
vi.mock('../chat-panel', () => ({
  ChatPanel: ({ append, stop, status }: any) => (
    <>
      <output>{status}</output>
      <button
        onClick={() =>
          append({ role: 'user', parts: [{ type: 'text', text: 'Q' }] })
        }
      >
        send
      </button>
      <button onClick={stop}>stop</button>
    </>
  )
}))

const chunks = (text: string): UIMessageChunk[] => [
  { type: 'start', messageId: 'a1' },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: text }
]
const END: UIMessageChunk[] = [
  { type: 'text-end', id: 't' },
  { type: 'finish' }
]

/** An SSE response the test feeds, ends or breaks. */
function liveResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start: c => void (controller = c)
  })
  return {
    response: new Response(body, {
      headers: { 'content-type': 'text/event-stream' }
    }),
    write: (list: UIMessageChunk[]) =>
      list.forEach(chunk =>
        controller.enqueue(
          new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`)
        )
      ),
    close: () => controller.close(),
    drop: () => controller.error(new TypeError('network error'))
  }
}

let turn: ReturnType<typeof liveResponse>
let onResume: () => Response
let savedMessages: (question: UIMessage) => UIMessage[]
let resumes: number

function setVisibility(state: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
}

const thread = () => screen.getByTestId('thread').textContent
const click = (name: string) =>
  act(async () => screen.getByRole('button', { name }).click())

/** Ask, get a partial answer, leave the tab and come back mid-answer. */
async function leaveAndReturnMidAnswer(isGuest = false) {
  render(<Chat isGuest={isGuest} />)
  await click('send')
  await act(async () => turn.write(chunks('Hel')))
  await waitFor(() => expect(thread()).toBe('Q|Hel'))
  setVisibility('hidden')
  setVisibility('visible')
  expect(resumes).toBe(0)
}

beforeEach(() => {
  turn = liveResponse()
  resumes = 0
  onResume = () => new Response(null, { status: 204 })
  savedMessages = question => [question]
  let question: UIMessage
  // jsdom has no layout, so offsetParent is always null there.
  vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(
    document.body
  )
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/stop')) return new Response(null)
      if (url.endsWith('/messages')) {
        return Response.json({ messages: savedMessages(question) })
      }
      if (init?.method === 'POST') {
        question = JSON.parse(String(init.body)).message
        return turn.response
      }
      resumes++
      return onResume()
    })
  )
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.mocked(toast.error).mockClear()
})

describe('Chat: connection lost while the tab was hidden, reported after the return', () => {
  it('resumes the live turn once, without an error', async () => {
    const replay = liveResponse()
    onResume = () => replay.response
    await leaveAndReturnMidAnswer()

    await act(async () => turn.drop())
    await waitFor(() => expect(resumes).toBe(1))
    expect(screen.queryByTestId('inline-error')).toBeNull()
    await act(async () => {
      replay.write([...chunks('Hello'), ...END])
      replay.close()
    })
    await waitFor(() => expect(thread()).toBe('Q|Hello'))
    expect(toast.error).not.toHaveBeenCalled()
    expect(resumes).toBe(1)
  })

  it('loads the saved answer when the turn is no longer live', async () => {
    savedMessages = question => [
      question,
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Hello, saved' }]
      }
    ]
    await leaveAndReturnMidAnswer()

    await act(async () => turn.drop())
    await waitFor(() => expect(thread()).toBe('Q|Hello, saved'))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('reports the drop, and keeps the question, when nothing could be recovered', async () => {
    // The server never got the question: its copy ends in an older answer.
    savedMessages = () => [
      { id: 'u0', role: 'user', parts: [{ type: 'text', text: 'Old' }] },
      { id: 'a0', role: 'assistant', parts: [{ type: 'text', text: 'Older' }] }
    ]
    await leaveAndReturnMidAnswer()

    await act(async () => turn.drop())
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1), {
      timeout: 4000
    })
    expect(thread()).toBe('Q|Hel')
  })

  it('reports a second drop instead of resuming again', async () => {
    const replay = liveResponse()
    onResume = () => replay.response
    await leaveAndReturnMidAnswer()

    await act(async () => turn.drop())
    await waitFor(() => expect(resumes).toBe(1))
    await act(async () => replay.write(chunks('Hell')))
    await waitFor(() => expect(thread()).toBe('Q|Hell'))
    await act(async () => replay.drop())
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(resumes).toBe(1)
  })

  it('does not resume a turn that finished', async () => {
    await leaveAndReturnMidAnswer()
    await act(async () => {
      turn.write(END)
      turn.close()
    })
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('ready')
    )
    expect(resumes).toBe(0)
  })

  it('does not resume a turn the user stopped', async () => {
    await leaveAndReturnMidAnswer()
    await click('stop')
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('ready')
    )
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(resumes).toBe(0)
  })

  it('shows an error the server sent and does not resume', async () => {
    await leaveAndReturnMidAnswer()
    await act(async () =>
      turn.write([
        {
          type: 'error',
          errorText: JSON.stringify({
            error: 'Daily limit reached',
            code: 'rate_limit',
            type: 'rate-limit'
          })
        }
      ])
    )
    await waitFor(() =>
      expect(screen.getByTestId('modal')).toHaveTextContent('rate-limit')
    )
    expect(resumes).toBe(0)
  })

  it('shows a guest the error and does not resume', async () => {
    await leaveAndReturnMidAnswer(true)
    await act(async () => turn.drop())
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(resumes).toBe(0)
  })
})
