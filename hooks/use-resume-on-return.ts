'use client'

import { useCallback, useEffect, useRef } from 'react'

import type { ChatStatus } from 'ai'

import { isConnectionDrop } from '@/lib/streaming/resumable-chat-transport'

interface UseResumeOnReturnOptions {
  enabled: boolean
  chatId: string
  status: ChatStatus
  error: Error | undefined
  /** Whether this chat is the one displayed (duplicate mounts are tolerated). */
  isOnScreen: () => boolean
  resume: () => void
}

/**
 * Resume a turn that was in flight when the tab was hidden, at most once per
 * return. If it has settled by the time the tab is back, resume right away. If
 * it still looks in flight, wait: browsers often report a connection lost
 * while hidden only after the return, and no further event follows.
 *
 * A connection that stalls without ever failing is not detected.
 */
export function useResumeOnReturn({
  enabled,
  chatId,
  status,
  error,
  isOnScreen,
  resume
}: UseResumeOnReturnOptions) {
  const isBusy = status === 'streaming' || status === 'submitted'
  // In flight when the tab was hidden, and not dealt with since.
  const leftInFlightRef = useRef(false)
  // Back, with the turn still looking in flight: resume if it ends in a drop.
  const awaitingDropRef = useRef(false)

  /** The user stopped the turn or started another: don't bring it back. */
  const cancel = useCallback(() => {
    leftInFlightRef.current = false
    awaitingDropRef.current = false
  }, [])

  /** Whether the turn failing with `failure` is about to be resumed. */
  const willResume = useCallback(
    (failure: unknown) =>
      awaitingDropRef.current && isConnectionDrop(failure) && isOnScreen(),
    [isOnScreen]
  )

  useEffect(() => cancel, [chatId, cancel])

  useEffect(() => {
    if (!enabled) return
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        leftInFlightRef.current = isBusy
        awaitingDropRef.current = false
        return
      }
      if (document.visibilityState !== 'visible') return
      if (!isOnScreen()) return
      if (!leftInFlightRef.current) return
      leftInFlightRef.current = false
      if (isBusy) awaitingDropRef.current = true
      else resume()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', onVisibilityChange)
    }
  }, [enabled, isBusy, isOnScreen, resume])

  useEffect(() => {
    if (isBusy || !awaitingDropRef.current) return
    const dropped = willResume(error)
    awaitingDropRef.current = false
    if (dropped) resume()
  }, [isBusy, error, willResume, resume])

  return { willResume, cancel }
}
