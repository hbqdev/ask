import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useResumeOnReturn } from '../use-resume-on-return'

const DROP = new Error('network error', {
  cause: new TypeError('network error')
})

type Props = Parameters<typeof useResumeOnReturn>[0]

function setVisibility(state: DocumentVisibilityState) {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    // Browsers fire focus as well on return.
    if (state === 'visible') window.dispatchEvent(new Event('focus'))
  })
}

function setup(overrides: Partial<Props> = {}) {
  const resume = vi.fn()
  let props: Props = {
    enabled: true,
    chatId: 'c1',
    status: 'streaming',
    error: undefined,
    isOnScreen: () => true,
    resume,
    ...overrides
  }
  const view = renderHook((p: Props) => useResumeOnReturn(p), {
    initialProps: props
  })
  return {
    resume,
    result: view.result,
    update: (next: Partial<Props>) =>
      view.rerender((props = { ...props, ...next }))
  }
}

afterEach(() => vi.restoreAllMocks())

describe('useResumeOnReturn', () => {
  it('resumes on return when the turn settled while hidden', () => {
    const { resume, update } = setup()
    setVisibility('hidden')
    update({ status: 'error', error: DROP })
    expect(resume).not.toHaveBeenCalled()
    setVisibility('visible')
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it.each(['streaming', 'submitted'] as const)(
    'resumes once when a %s turn drops only after the return',
    status => {
      const { resume, update } = setup({ status })
      setVisibility('hidden')
      setVisibility('visible')
      expect(resume).not.toHaveBeenCalled()
      update({ status: 'error', error: DROP })
      expect(resume).toHaveBeenCalledTimes(1)
      // The resumed turn drops again: no second automatic resume.
      update({ status: 'streaming', error: undefined })
      update({ status: 'error', error: DROP })
      act(() => void window.dispatchEvent(new Event('focus')))
      expect(resume).toHaveBeenCalledTimes(1)
    }
  )

  it('does not resume a turn that finished normally after the return', () => {
    const { resume, update } = setup()
    setVisibility('hidden')
    setVisibility('visible')
    update({ status: 'ready' })
    act(() => void window.dispatchEvent(new Event('focus')))
    expect(resume).not.toHaveBeenCalled()
  })

  it('does not resume after an error the server sent', () => {
    const { resume, update } = setup()
    setVisibility('hidden')
    setVisibility('visible')
    update({ status: 'error', error: new Error('rate limit') })
    expect(resume).not.toHaveBeenCalled()
  })

  it('does not resume a drop when the tab was never hidden', () => {
    const { resume, update } = setup()
    update({ status: 'error', error: DROP })
    expect(resume).not.toHaveBeenCalled()
  })

  it('does not resume once cancelled (Stop, or a new turn)', () => {
    const { resume, result, update } = setup()
    setVisibility('hidden')
    setVisibility('visible')
    result.current.cancel()
    update({ status: 'error', error: DROP })
    expect(resume).not.toHaveBeenCalled()
  })

  it('does not resume in another chat', () => {
    const { resume, update } = setup()
    setVisibility('hidden')
    setVisibility('visible')
    update({ chatId: 'c2' })
    update({ status: 'error', error: DROP })
    expect(resume).not.toHaveBeenCalled()
  })

  it('does nothing for a guest', () => {
    const { resume, update } = setup({ enabled: false })
    setVisibility('hidden')
    setVisibility('visible')
    update({ status: 'error', error: DROP })
    expect(resume).not.toHaveBeenCalled()
  })

  it('does not resume an instance that is off screen when the turn drops', () => {
    let onScreen = true
    const { resume, update } = setup({ isOnScreen: () => onScreen })
    setVisibility('hidden')
    setVisibility('visible')
    onScreen = false
    update({ status: 'error', error: DROP })
    expect(resume).not.toHaveBeenCalled()
  })

  it('waits for the next return when the tab is hidden again', () => {
    const { resume, update } = setup()
    setVisibility('hidden')
    setVisibility('visible')
    setVisibility('hidden')
    update({ status: 'error', error: DROP })
    expect(resume).not.toHaveBeenCalled()
    setVisibility('visible')
    expect(resume).toHaveBeenCalledTimes(1)
  })

  it('willResume is true only for a drop it is waiting for', () => {
    const { result } = setup()
    expect(result.current.willResume(DROP)).toBe(false)
    setVisibility('hidden')
    setVisibility('visible')
    expect(result.current.willResume(DROP)).toBe(true)
    expect(result.current.willResume(new Error('rate limit'))).toBe(false)
    result.current.cancel()
    expect(result.current.willResume(DROP)).toBe(false)
  })
})
