import {
  DefaultChatTransport,
  type HttpChatTransportInitOptions,
  type UIMessage,
  type UIMessageChunk
} from 'ai'

export interface ResumeHooks {
  /**
   * A live stream was found. Called with the replayed turn's message id
   * BEFORE the SDK starts applying the replay, so the caller can drop the
   * partial copy of that message it is still showing (the replay starts from
   * the turn's first chunk and would otherwise be appended on top of it,
   * duplicating every text/reasoning part).
   */
  onReplayStart?: (messageId: string | undefined) => void
  /** The endpoint answered 204: no live stream (never started, or already finished). */
  onNothingToResume?: () => void
}

/**
 * DefaultChatTransport whose reconnect (resume) path reports its outcome.
 * `useChat` builds a resumed turn ON TOP of the last assistant message, and
 * the resumable stream replays the whole turn from the start — so without
 * dropping the partial first, a resume after a real disconnect shows every
 * part twice. And a 204 is a silent no-op in the SDK, which left a stale
 * partial on screen when the turn finished while the client was away.
 *
 * A dropped connection is reported as a plain Error (withPlainErrors): since
 * ai 6.0.352 the SDK keeps the partial of a turn that ended in a network
 * TypeError and resumes on top of THAT copy, whatever onReplayStart removed.
 * DefaultChatTransport's resumeStreamIsReplay would reset it, but useChat
 * (@ai-sdk/react 3.0.355) wraps the transport without passing it on.
 */
export class ResumableChatTransport<
  M extends UIMessage
> extends DefaultChatTransport<M> {
  constructor(
    options: HttpChatTransportInitOptions<M>,
    private readonly hooks: ResumeHooks
  ) {
    super(options)
  }

  async sendMessages(
    options: Parameters<DefaultChatTransport<M>['sendMessages']>[0]
  ): Promise<ReadableStream<UIMessageChunk>> {
    try {
      return withPlainErrors(await super.sendMessages(options))
    } catch (error) {
      throw toPlainError(error)
    }
  }

  async reconnectToStream(
    options: Parameters<DefaultChatTransport<M>['reconnectToStream']>[0]
  ): Promise<ReadableStream<UIMessageChunk> | null> {
    const stream = await super.reconnectToStream(options)
    if (!stream) {
      this.hooks.onNothingToResume?.()
      return null
    }
    return peekStartChunk(withPlainErrors(stream), id =>
      this.hooks.onReplayStart?.(id)
    )
  }
}

/**
 * A TypeError (how fetch reports a lost connection) as an Error with the same
 * message, which the SDK does not treat as a disconnect to continue from. Any
 * other error, an AbortError included, is returned as is.
 */
export function toPlainError(error: unknown): unknown {
  return error instanceof TypeError
    ? new Error(error.message, { cause: error })
    : error
}

/**
 * Whether an error from ResumableChatTransport is a lost connection (see
 * toPlainError), not something the server sent. The SDK's own `isDisconnect`
 * is never set for these, and it would miss Safari's and Firefox's wording.
 */
export function isConnectionDrop(error: unknown): boolean {
  return error instanceof Error && error.cause instanceof TypeError
}

/** The same stream, failing with toPlainError of its error. */
export function withPlainErrors<T>(
  stream: ReadableStream<T>
): ReadableStream<T> {
  const reader = stream.getReader()
  return new ReadableStream<T>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) controller.close()
        else controller.enqueue(value)
      } catch (error) {
        controller.error(toPlainError(error))
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    }
  })
}

/**
 * Read the stream's first chunk (the turn's `start`, which carries the message
 * id), report it, then hand back an equivalent stream that still yields that
 * chunk first.
 */
export async function peekStartChunk(
  stream: ReadableStream<UIMessageChunk>,
  onStart: (messageId: string | undefined) => void
): Promise<ReadableStream<UIMessageChunk>> {
  const reader = stream.getReader()
  const first = await reader.read()
  onStart(
    !first.done && first.value.type === 'start'
      ? first.value.messageId
      : undefined
  )
  let pendingFirst = first.done ? null : first.value
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      if (pendingFirst) {
        controller.enqueue(pendingFirst)
        pendingFirst = null
        return
      }
      const next = await reader.read()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    }
  })
}
