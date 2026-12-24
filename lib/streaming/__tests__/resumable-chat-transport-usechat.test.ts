// @vitest-environment jsdom
import { useChat } from '@ai-sdk/react'
import { act, renderHook } from '@testing-library/react'
import type { UIMessage, UIMessageChunk } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { ResumableChatTransport } from '../resumable-chat-transport'

const HEADERS = { 'content-type': 'text/event-stream' }
const frame = (chunk: UIMessageChunk) =>
  new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`)

/** An SSE response of `chunks`, ending in `error` if given. */
function sse(chunks: UIMessageChunk[], error?: Error) {
  const left = [...chunks]
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      const next = left.shift()
      if (next) c.enqueue(frame(next))
      else if (error) c.error(error)
      else c.close()
    }
  })
  return new Response(body, { headers: HEADERS })
}

const TURN: UIMessageChunk[] = [
  { type: 'start', messageId: 'a1' },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'Hel' },
  { type: 'text-delta', id: 't', delta: 'lo' },
  { type: 'text-end', id: 't' },
  { type: 'finish' }
]

describe('ResumableChatTransport with useChat', () => {
  // Chrome's wording; the SDK matches "fetch" and "network" as a disconnect.
  it('a resume after a dropped connection shows the answer once', async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === 'POST'
        ? sse(TURN.slice(0, 3), new TypeError('network error'))
        : sse(TURN)
    )
    const setMessages: {
      current?: (update: (m: UIMessage[]) => UIMessage[]) => void
    } = {}
    const transport = new ResumableChatTransport<UIMessage>(
      { fetch: fetch as unknown as typeof globalThis.fetch },
      {
        onReplayStart: id =>
          setMessages.current?.(m => (m.at(-1)?.id === id ? m.slice(0, -1) : m))
      }
    )
    const { result } = renderHook(() => useChat({ id: 'c1', transport }))
    setMessages.current = result.current.setMessages

    await act(() => result.current.sendMessage({ text: 'Q' }))
    expect(result.current.status).toBe('error')
    expect(result.current.error?.message).toBe('network error')
    expect(result.current.messages[1].parts).toMatchObject([{ text: 'Hel' }])

    await act(() => result.current.resumeStream())
    expect(result.current.status).toBe('ready')
    expect(result.current.messages).toHaveLength(2)
    expect(result.current.messages[1].parts).toMatchObject([{ text: 'Hello' }])
  })
})
