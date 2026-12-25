import { describe, expect, it } from 'vitest'

import { matchesShortcut, SHORTCUTS } from '../keyboard-shortcuts'

const press = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init)

describe('matchesShortcut', () => {
  it('matches its key and modifiers, whatever the case', () => {
    const { newChat, toggleSidebar, showShortcuts } = SHORTCUTS
    const newChatKeys = { key: 'O', ctrlKey: true, shiftKey: true }
    expect(matchesShortcut(press(newChatKeys), newChat)).toBe(true)
    expect(
      matchesShortcut(press({ key: 'b', metaKey: true }), toggleSidebar)
    ).toBe(true)
    expect(
      matchesShortcut(
        press({ key: '/', ctrlKey: true, shiftKey: true }),
        showShortcuts
      )
    ).toBe(true)
  })

  it.each([
    ['another key', { key: 'x', ctrlKey: true }],
    ['no modifier', { key: 'b' }],
    ['an extra Shift', { key: 'b', ctrlKey: true, shiftKey: true }],
    ['Alt', { key: 'b', ctrlKey: true, altKey: true }],
    ['auto-repeat', { key: 'b', ctrlKey: true, repeat: true }]
  ])('does not match %s', (_name, init) => {
    expect(matchesShortcut(press(init), SHORTCUTS.toggleSidebar)).toBe(false)
  })

  it('ignores a keydown with no key (Chrome autofill)', () => {
    const autofill = new Event('keydown') as KeyboardEvent
    expect(autofill.key).toBeUndefined()
    expect(matchesShortcut(autofill, SHORTCUTS.toggleSidebar)).toBe(false)
  })
})
