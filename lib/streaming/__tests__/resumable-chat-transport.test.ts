import type { UIMessageChunk } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import {
  isConnectionDrop,
  peekStartChunk,
  ResumableChatTransport,
  toPlainError,
  withPlainErrors
} from '../resumable-chat-transport'

function streamOf(chunks: UIMessageChunk[]) {
  return new ReadableStream<UIMessageChunk>({
    start(c) {
      chunks.forEach(ch => c.enqueue(ch))
      c.close()
    }
  })
}

async function drain(s: ReadableStream<UIMessageChunk>) {
  const out: UIMessageChunk[] = []
  const r = s.getReader()
  for (;;) {
    const { done, value } = await r.read()
    if (done) return out
    out.push(value)
  }
}

describe('peekStartChunk', () => {
  it('reports the replayed message id and preserves every chunk in order', async () => {
    const chunks: UIMessageChunk[] = [
      { type: 'start', messageId: 'a1' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'hi' },
      { type: 'text-end', id: 't' },
      { type: 'finish' }
    ]
    let seen: string | undefined = 'unset'
    const out = await peekStartChunk(streamOf(chunks), id => (seen = id))
    expect(seen).toBe('a1')
    expect(await drain(out)).toEqual(chunks)
  })

  it('reports undefined when the first chunk is not a start', async () => {
    let seen: string | undefined = 'unset'
    const out = await peekStartChunk(
      streamOf([{ type: 'text-start', id: 't' }]),
      id => (seen = id)
    )
    expect(seen).toBeUndefined()
    expect(await drain(out)).toHaveLength(1)
  })

  it('handles an empty stream', async () => {
    const out = await peekStartChunk(streamOf([]), () => {})
    expect(await drain(out)).toEqual([])
  })
})

describe('toPlainError', () => {
  it('turns a TypeError into an Error with its message and cause', () => {
    const lost = new TypeError('network error')
    const plain = toPlainError(lost) as Error
    expect(plain).not.toBeInstanceOf(TypeError)
    expect(plain.message).toBe('network error')
    expect(plain.cause).toBe(lost)
  })

  it('returns any other error as is', () => {
    const abort = new DOMException('aborted', 'AbortError')
    expect(toPlainError(abort)).toBe(abort)
    expect(toPlainError('x')).toBe('x')
  })
})

describe('withPlainErrors', () => {
  it('passes every value through, then closes', async () => {
    const chunks: UIMessageChunk[] = [{ type: 'start' }, { type: 'finish' }]
    expect(await drain(withPlainErrors(streamOf(chunks)))).toEqual(chunks)
  })

  it('fails with the plain form of the stream error', async () => {
    const lost = new TypeError('network error')
    const failing = new ReadableStream({ pull: c => c.error(lost) })
    const read = withPlainErrors(failing).getReader().read()
    await expect(read).rejects.toMatchObject({ name: 'Error', cause: lost })
  })

  it('cancels the source', async () => {
    const cancel = vi.fn()
    await withPlainErrors(new ReadableStream({ cancel })).cancel('left')
    expect(cancel).toHaveBeenCalledWith('left')
  })
})

describe('ResumableChatTransport', () => {
  const send = (fetch: () => Promise<Response>) =>
    new ResumableChatTransport({ fetch }, {}).sendMessages({
      chatId: 'c1',
      messages: [],
      trigger: 'submit-message',
      messageId: undefined,
      abortSignal: undefined
    })

  it('a request that never connects also fails with a plain Error', async () => {
    const lost = new TypeError('Failed to fetch')
    await expect(send(() => Promise.reject(lost))).rejects.toMatchObject({
      name: 'Error',
      message: 'Failed to fetch',
      cause: lost
    })
  })

  it('hands back the response stream', async () => {
    const stream = await send(
      async () => new Response('data: {"type":"start"}\n\n')
    )
    expect(await drain(stream)).toEqual([{ type: 'start' }])
  })
})

describe('isConnectionDrop', () => {
  // Chrome, Safari and Firefox word a lost connection differently.
  it.each(['network error', 'Load failed', 'Error in input stream'])(
    'is true for a lost connection as the transport reports it (%s)',
    message => {
      expect(isConnectionDrop(toPlainError(new TypeError(message)))).toBe(true)
    }
  )

  it('is false for a server error, a bug in a callback, an abort and nothing', () => {
    expect(isConnectionDrop(new Error('rate limit'))).toBe(false)
    expect(isConnectionDrop(new TypeError('x is undefined'))).toBe(false)
    expect(isConnectionDrop(new DOMException('gone', 'AbortError'))).toBe(false)
    expect(isConnectionDrop(undefined)).toBe(false)
  })
})
