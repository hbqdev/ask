'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'

import { useChat } from '@ai-sdk/react'
import { toast } from 'sonner'

import { deleteMessages } from '@/lib/actions/chat'
import { summarizeGenui } from '@/lib/analytics/genui-summary'
import { captureClient, getDistinctId } from '@/lib/analytics/posthog-client'
import { ChatProvider } from '@/lib/contexts/chat-context'
import { useChatHeaderInfo } from '@/lib/contexts/chat-header-context'
import { touchChat } from '@/lib/db/actions'
import { generateId } from '@/lib/db/schema'
import {
  getPublicRateLimitDetails,
  toPublicErrorPayload
} from '@/lib/errors/public-error'
import { loadFollowupsAfterFinish } from '@/lib/followups/after-finish'
import { SHORTCUT_EVENTS } from '@/lib/keyboard-shortcuts'
import { stripSpecBlocks } from '@/lib/render/strip-spec-blocks'
import {
  ADAPTIVE_MODE_AUTH_REQUIRED_MESSAGE,
  isAdaptiveModeAuthBlocked
} from '@/lib/search-mode-availability'
import { markMessageStopped } from '@/lib/streaming/helpers/sanitize-stopped-message'
import { narrationCleanView } from '@/lib/streaming/helpers/strip-narration-from-message'
import {
  ResumableChatTransport,
  type ResumeHooks
} from '@/lib/streaming/resumable-chat-transport'
import { setStreamActive } from '@/lib/streaming/stream-activity'
import { UploadedFile } from '@/lib/types'
import type { UIMessage } from '@/lib/types/ai'
import {
  isDynamicToolPart,
  isToolCallPart,
  isToolTypePart
} from '@/lib/types/dynamic-tools'
import type { ModelSelectorData } from '@/lib/types/model-selector'
import { cn } from '@/lib/utils'
import { getCookie } from '@/lib/utils/cookies'
import { getTextFromParts } from '@/lib/utils/message-utils'

import { useClientSettingValue } from '@/hooks/use-client-setting'
import { useFileDropzone } from '@/hooks/use-file-dropzone'
import { useResumeOnReturn } from '@/hooks/use-resume-on-return'

import { ChatMessages } from './chat-messages'
import { ChatPanel } from './chat-panel'
import { DragOverlay } from './drag-overlay'
import { ErrorModal } from './error-modal'

// Edit and Retry stay clickable on earlier turns while an answer streams, but
// regenerating then would run a second request on the same chat: the first
// stream keeps writing into the truncated conversation (its answer reappears)
// and its settle flips status to ready while the new answer is still streaming.
const TURN_IN_FLIGHT_MESSAGE =
  'Wait for the current answer to finish, or stop it first.'

// Define section structure
interface ChatSection {
  id: string // User message ID
  userMessage: UIMessage
  assistantMessages: UIMessage[]
}

export function Chat({
  id: providedId,
  savedMessages = [],
  query,
  title,
  isGuest = false,
  isCloudDeployment = false,
  libraryAvailable = true,
  modelSelectorData
}: {
  id?: string
  savedMessages?: UIMessage[]
  query?: string
  title?: string
  isGuest?: boolean
  isCloudDeployment?: boolean
  libraryAvailable?: boolean
  modelSelectorData?: ModelSelectorData
}) {
  const router = useRouter()
  const { setInfo: setChatHeaderInfo } = useChatHeaderInfo()

  // Generate a stable chatId on the client side
  // - If providedId exists (e.g., /search/[id]), use it for existing chats
  // - Otherwise, generate a new ID (e.g., / homepage for new chats)
  const [chatId, setChatId] = useState(() => providedId || generateId())

  // Callback to reset chat state when user clicks "New" button
  const handleNewChat = () => {
    const newId = generateId()
    setChatId(newId)
    // Clear other chat-related state that persists due to Next.js 16 component caching
    setInput('')
    setUploadedFiles([])
    setQuotedContexts([])
    setErrorModal({
      open: false,
      type: 'general',
      message: ''
    })
  }

  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const [isAtBottom, setIsAtBottom] = useState(true)
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([])
  const [quotedContexts, setQuotedContexts] = useState<string[]>([])
  const [input, setInput] = useState('')
  const [errorModal, setErrorModal] = useState<{
    open: boolean
    type: 'rate-limit' | 'auth' | 'forbidden' | 'general'
    message: string
    details?: string
  }>({
    open: false,
    type: 'general',
    message: ''
  })

  // Voice "read-aloud" (gated on the client flag). When off, voiceMode is
  // always false, the toggle never renders, and the UI is byte-identical to
  // today. The preference is a localStorage-backed client setting — SSR-safe
  // (defaults to off on the server) and re-read live via the shared
  // client-config-changed event, matching the other client toggles.
  const voiceEnabled = process.env.NEXT_PUBLIC_VOICE_ENABLED === 'true'
  const voiceModeSetting = useClientSettingValue('voiceMode', 'false')
  const voiceMode = voiceEnabled && voiceModeSetting === 'true'
  const handleVoiceModeChange = useCallback((next: boolean) => {
    try {
      localStorage.setItem('voiceMode', String(next))
    } catch {
      // Storage disabled (private mode): the setting won't persist.
    }
    window.dispatchEvent(
      new CustomEvent('client-config-changed', { detail: 'voiceMode' })
    )
  }, [])

  // Locally-maintained streaming flag exposed through ChatContext so
  // programmatic dispatch sites (e.g. Related-question buttons in
  // spec-block) can throttle clicks. Held in a ref so closures
  // captured by @json-render/react's ActionProvider (which freezes
  // its `handlers` prop via useState(initialHandlers)) can still see
  // the freshest value through `.current`. See lib/contexts/chat-context.tsx.
  const isStreamingRef = useRef(false)
  // Latest messages of the chat on screen, for callbacks that outlive a render
  // (the copy shortcut, onFinish's current-chat check). Synced below.
  const messagesRef = useRef<UIMessage[]>(savedMessages)
  const showAdaptiveModeAuthModal = useCallback(() => {
    setErrorModal({
      open: true,
      type: 'auth',
      message: ADAPTIVE_MODE_AUTH_REQUIRED_MESSAGE
    })
  }, [setErrorModal])

  const isCurrentAdaptiveModeAuthBlocked = useCallback(
    () =>
      isAdaptiveModeAuthBlocked({
        mode: (() => {
          const val = getCookie('searchMode')
          if (val === 'quick' || val === 'speed') return 'speed'
          if (val === 'quality') return 'quality'
          return 'balanced'
        })() as 'speed' | 'balanced' | 'quality',
        isGuest,
        isCloudDeployment
      }),
    [isGuest, isCloudDeployment]
  )

  // Resume bookkeeping for the transport's reconnect hooks (they're created
  // once per Chat, so they read live values through refs).
  const setMessagesRef = useRef<
    (update: (messages: UIMessage[]) => UIMessage[]) => void
  >(() => {})
  // Set by handleStop, consumed by onFinish: an abort that the USER asked for
  // (as opposed to leaving the chat mid-answer) flags the partial answer as
  // stopped on the client right away, mirroring the metadata.stopped the
  // server persists — so the "Stopped" badge shows live, not only on reload.
  const userStopRequestedRef = useRef(false)
  // True while resuming a turn that was in flight when the tab was hidden:
  // the partial on screen may be stale (finished while away) and must be
  // replaced from the server if there's nothing live to resume.
  const resumingInFlightRef = useRef(false)
  const reloadPersistedRef = useRef<() => void>(() => {})
  // A dropped connection not shown to the user because the turn is being
  // resumed; shown after all if neither a replay nor a saved answer is found.
  const heldErrorRef = useRef<Error | null>(null)
  const willResumeRef = useRef<(error: Error) => boolean>(() => false)
  // Transport reconnect hooks. They run only inside the transport's async
  // resume path (never during render), reading live values through the refs.
  const [resumeHooks] = useState<ResumeHooks>(() => ({
    // The resumable stream replays the WHOLE turn from its first chunk, and
    // the SDK builds a resumed turn on top of the last assistant message — so
    // drop our partial copy of that same message first, or every
    // text/reasoning part shows twice.
    onReplayStart: replayId => {
      heldErrorRef.current = null
      if (!replayId) return
      setMessagesRef.current(current => {
        const last = current[current.length - 1]
        return last?.role === 'assistant' && last.id === replayId
          ? current.slice(0, -1)
          : current
      })
    },
    // 204: nothing live. If the turn finished while we were away (or the page
    // rendered before its answer was saved), load the saved answer.
    onNothingToResume: () => {
      const last = messagesRef.current[messagesRef.current.length - 1]
      if (resumingInFlightRef.current || last?.role === 'user') {
        reloadPersistedRef.current()
      }
      resumingInFlightRef.current = false
    }
  }))

  const {
    messages,
    status,
    setMessages,
    stop,
    sendMessage,
    regenerate,
    addToolResult,
    resumeStream,
    clearError,
    error
  } = useChat({
    id: chatId, // use the client-generated or provided chatId
    // Reconnect to an in-progress stream on mount (e.g. navigating back to a
    // chat whose turn is still generating). Existing, persisted chats only —
    // new chats and guests have no server-side stream to resume.
    resume: !isGuest && Boolean(providedId),
    transport: new ResumableChatTransport<UIMessage>(
      {
        api: '/api/chat',
        prepareSendMessagesRequest: ({ messages, trigger, messageId }) => {
          // Simplify by passing AI SDK's default trigger values directly
          const lastMessage = messages[messages.length - 1]
          const messageToRegenerate =
            trigger === 'regenerate-message'
              ? messages.find(m => m.id === messageId)
              : undefined

          return {
            body: {
              trigger, // Use AI SDK's default trigger value directly
              chatId: chatId,
              messageId,
              analyticsId: getDistinctId(),
              systemInstructions:
                typeof localStorage !== 'undefined'
                  ? (localStorage.getItem('systemInstructions') ?? undefined)
                  : undefined,
              // Voice read-aloud turn: read the persisted toggle at send time
              // (mirrors systemInstructions) and gate on the client flag so this
              // is always false when voice is off — the server then behaves
              // exactly as before (see app/api/chat/route.ts: body.voice === true).
              voice:
                process.env.NEXT_PUBLIC_VOICE_ENABLED === 'true' &&
                typeof localStorage !== 'undefined' &&
                localStorage.getItem('voiceMode') === 'true',
              ...(isGuest ? { messages } : {}),
              message:
                trigger === 'regenerate-message' &&
                messageToRegenerate?.role === 'user'
                  ? messageToRegenerate
                  : trigger === 'submit-message'
                    ? lastMessage
                    : undefined,
              isNewChat:
                trigger === 'submit-message' &&
                messages.length === 1 &&
                savedMessages.length === 0
            }
          }
        }
      },
      resumeHooks
    ),
    messages: savedMessages,
    onFinish: ({ message, messages: finishedMessages, isAbort, isError }) => {
      // useChat routes EVERY Chat's callbacks through the latest render, so a
      // turn from a chat this instance has since left ("New chat" mid-answer)
      // finishes here too. Identify it by its conversation so it can't clear
      // the streaming flag of the chat now on screen or bump it.
      const isCurrentChat =
        finishedMessages[0]?.id === messagesRef.current[0]?.id
      if (isCurrentChat) isStreamingRef.current = false
      if (isAbort && isCurrentChat && userStopRequestedRef.current) {
        const stoppedId = message.id
        setMessagesRef.current(current =>
          markMessageStopped(current, stoppedId)
        )
      }
      if (isCurrentChat) userStopRequestedRef.current = false

      if (isCurrentChat && !providedId) {
        // A chat started from home: the URL is a pushState'd /search/<id> but
        // the route is still `/`. A router.refresh() would re-resolve that URL
        // and remount the whole chat on the real route — re-rendering the
        // conversation from the server (a read that can lag the just-persisted
        // turn), cutting off read-aloud playback, and throwing away a stopped
        // answer's partial text. Update the sidebar optimistically instead:
        // the bump carries the streamed title into the placeholder row.
        const titlePart = message.parts?.find(p => p.type === 'data-title') as
          | { data?: { title?: string } }
          | undefined
        window.dispatchEvent(
          new CustomEvent('chat-bump', {
            detail: { chatId, title: titlePart?.data?.title, isNew: true }
          })
        )
      } else if (!isAbort) {
        // Post-persist reconcile of the sidebar (titles, order, count). Skipped
        // on Stop: the stopped partial is saved asynchronously (after the stop
        // request lands), so a refresh now could race it; the send-time bump
        // already reordered the sidebar.
        window.dispatchEvent(new CustomEvent('chat-history-updated'))
      }

      const summary = summarizeGenui(getTextFromParts(message.parts))
      if (summary) {
        captureClient('genui_component_shown', { chatId, ...summary })
      }

      // Follow-up questions for a completed answer: written by the server
      // after the turn, stored on the message's metadata (and saved there
      // server-side, so a reload carries them). Never throws.
      void loadFollowupsAfterFinish({
        message,
        messages: finishedMessages,
        chatId,
        isCurrentChat,
        isAbort,
        isError,
        isGuest,
        setMessages: update => setMessagesRef.current(update)
      })
    },
    onError: error => {
      isStreamingRef.current = false
      if (willResumeRef.current(error)) {
        heldErrorRef.current = error
        return
      }
      heldErrorRef.current = null
      const publicError = toPublicErrorPayload(error)

      if (publicError.type === 'rate-limit') {
        setErrorModal({
          open: true,
          type: 'rate-limit',
          message: publicError.error,
          details: getPublicRateLimitDetails(publicError)
        })
      } else if (publicError.type === 'auth') {
        setErrorModal({
          open: true,
          type: 'auth',
          message: publicError.error
        })
      } else if (publicError.type === 'forbidden') {
        setErrorModal({
          open: true,
          type: 'forbidden',
          message: publicError.error
        })
      } else {
        toast.error(publicError.error)
      }
    },
    experimental_throttle: 100,
    generateId
  })

  const statusRef = useRef(status)

  // Swap the conversation on screen for the persisted one (used when a resume
  // finds no live stream). Retries briefly: the stream can report done a
  // moment before onFinish has saved the answer. Applied only if the user
  // hasn't started anything new meanwhile and the saved copy ends in an
  // answer to the question on screen — otherwise what's on screen is kept.
  // False when no such answer was found.
  const reloadPersisted = useCallback(async (): Promise<boolean> => {
    const targetChatId = chatId
    const before = messagesRef.current
    const beforeLastId = before[before.length - 1]?.id
    const questionId = before.findLast(m => m.role === 'user')?.id
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise(r => setTimeout(r, 1000))
      try {
        const res = await fetch(`/api/chat/${targetChatId}/messages`, {
          cache: 'no-store'
        })
        if (!res.ok) return false
        const { messages: saved } = (await res.json()) as {
          messages?: UIMessage[]
        }
        if (!Array.isArray(saved) || saved.length === 0) return false
        if (saved[saved.length - 1].role !== 'assistant') continue
        // The question never reached the server: its copy would drop it.
        if (questionId && !saved.some(m => m.id === questionId)) continue
        const now = messagesRef.current
        if (
          statusRef.current === 'streaming' ||
          statusRef.current === 'submitted' ||
          now[now.length - 1]?.id !== beforeLastId
        ) {
          return true
        }
        setMessages(saved)
        clearError()
        return true
      } catch {
        return false
      }
    }
    return false
  }, [chatId, setMessages, clearError])
  useEffect(() => {
    setMessagesRef.current = setMessages
    statusRef.current = status
    reloadPersistedRef.current = () =>
      void reloadPersisted().then(found => {
        const held = heldErrorRef.current
        heldErrorRef.current = null
        if (held && !found) toast.error(toPublicErrorPayload(held).error)
      })
  }, [setMessages, status, reloadPersisted])

  // Resume the stream when the tab returns to the foreground. On mobile,
  // backgrounding the tab drops the connection, but the server keeps generating
  // and mirrors the SSE to Redis (resumable streams), so on return we reconnect:
  // a still-live turn replays from its start (ResumableChatTransport drops the
  // stale partial first so nothing doubles), while one that finished while we
  // were away has no stream left to resume (204) and is reloaded from the
  // server instead. `resume:true` above covers navigation; this covers tab
  // refocus, which doesn't remount. Gated to a turn that was actually in flight
  // when we left, and to the visible Chat instance (Ask tolerates duplicate
  // mounts — mirrors the offsetParent guards elsewhere). Chats started from
  // home (no providedId) resume too: their row is created when the first turn
  // starts, and resume is keyed by chatId alone.
  const isOnScreen = useCallback(
    () => Boolean(scrollContainerRef.current?.offsetParent),
    []
  )
  const resumeInFlightTurn = useCallback(() => {
    resumingInFlightRef.current = true
    // The drop is being recovered from: don't show it under the answer.
    clearError()
    void resumeStream()
  }, [clearError, resumeStream])
  const { willResume, cancel: cancelResumeOnReturn } = useResumeOnReturn({
    enabled: !isGuest,
    chatId,
    status,
    error,
    isOnScreen,
    resume: resumeInFlightTurn
  })
  useEffect(() => {
    willResumeRef.current = willResume
  }, [willResume])
  // The user moved on from the turn: neither resume it nor report its drop.
  const abandonTurn = useCallback(() => {
    cancelResumeOnReturn()
    heldErrorRef.current = null
  }, [cancelResumeOnReturn])
  useEffect(() => abandonTurn, [chatId, abandonTurn])

  // Reset to a fresh home chat when the chat currently on screen is deleted.
  // The deleters (chat header menu, sidebar item) can't reach this component's
  // state, and for a chat started in-session from home the URL is a pushState
  // fake (`/search/<id>` while the real route stays `/`), so their router.push
  // is a no-op / their pathname-based isActive is false — the conversation
  // would otherwise linger until a manual refresh. They dispatch the deleted
  // id instead; the Chat that owns it clears itself in place (same setMessages
  // reset as onAuthClose) and returns the URL to home.
  useEffect(() => {
    const onCurrentChatDeleted = (event: Event) => {
      const deletedId = (event as CustomEvent<{ chatId?: string }>).detail
        ?.chatId
      if (deletedId && deletedId !== chatId) return
      setMessages([])
      setChatId(generateId())
      setInput('')
      setUploadedFiles([])
      setQuotedContexts([])
      if (typeof window !== 'undefined' && window.location.pathname !== '/') {
        window.history.replaceState({}, '', '/')
      }
    }
    window.addEventListener('current-chat-deleted', onCurrentChatDeleted)
    return () =>
      window.removeEventListener('current-chat-deleted', onCurrentChatDeleted)
  }, [chatId, setMessages])

  // Stop must abort the SERVER too: an authed generation now survives a dropped
  // connection (so a backgrounded tab keeps generating), which means the
  // client-side stop() no longer halts it. Hit the stop endpoint as well.
  // Not gated on providedId: a chat started from home has no providedId (its
  // URL is a pushState fake) but its turn runs server-side all the same, and
  // skipping the stop call there let the "stopped" first answer keep
  // generating and persist in full.
  const handleStop = useCallback(() => {
    userStopRequestedRef.current = true
    abandonTurn()
    stop()
    if (!isGuest) {
      void fetch(`/api/chat/${chatId}/stop`, { method: 'POST' }).catch(() => {})
    }
  }, [stop, isGuest, chatId, abandonTurn])

  // Report this instance's in-flight turn so the sidebar holds any refresh
  // until it settles (see lib/streaming/stream-activity.ts).
  const streamActivityKey = useId()
  const isTurnInFlight = status === 'submitted' || status === 'streaming'
  useEffect(() => {
    setStreamActive(streamActivityKey, isTurnInFlight)
    // Also re-sync the Related-question throttle to the chat on screen: after
    // "New chat" mid-answer (or a turn that errored before its first chunk)
    // no onFinish of THIS chat would ever clear it.
    isStreamingRef.current = isTurnInFlight
  }, [streamActivityKey, isTurnInFlight])
  useEffect(
    () => () => setStreamActive(streamActivityKey, false),
    [streamActivityKey]
  )

  // Keep all request entry points reflected in isStreamingRef so downstream
  // action handlers can reliably reject overlapping sends. Also fire-and-forget
  // a `touchChat` so the sidebar re-sorts this thread to the top — only on
  // actual message sends, not on plain visit. Suggested-prompt chips and the
  // textarea's Enter handler both go through here, so covering this funnel
  // covers every user-input entry point.
  const safeSendMessage = useCallback<typeof sendMessage>(
    (...args) => {
      if (isCurrentAdaptiveModeAuthBlocked()) {
        showAdaptiveModeAuthModal()
        return Promise.resolve()
      }

      isStreamingRef.current = true
      abandonTurn()
      // Read BEFORE sending: whether this chat already had a turn, i.e. its row
      // exists. A chat started from home has no providedId, but from its second
      // send on it is an existing chat like any other.
      const isFollowUp = messagesRef.current.length > 0
      try {
        const result = sendMessage(...args)
        // Bump lastViewedAt for existing chats: opened from /search/<id>
        // (providedId), or started from home and now sending a follow-up. Skip
        // the very first send of a new chat — createChat stamps it, and the row
        // may not exist yet. Without the home-started case, those chats kept
        // their first-turn lastViewedAt and sorted too low after a reload.
        const existingChatId = providedId ?? (isFollowUp ? chatId : undefined)
        if (existingChatId) {
          // Optimistic: instantly reorder the sidebar before the DB write.
          window.dispatchEvent(
            new CustomEvent('chat-bump', { detail: { chatId: existingChatId } })
          )
          // Background: persist lastViewedAt. Do NOT dispatch a refresh event
          // here — this runs mid-stream (the answer is still generating), and a
          // sidebar router.refresh() then re-fetches the chat route without the
          // in-flight assistant message, blanking the messages/footer until the
          // stream re-asserts. The optimistic chat-bump above already reorders;
          // onFinish's chat-history-updated reconciles the order post-stream.
          void touchChat(existingChatId)
        }
        return result
      } catch (error) {
        isStreamingRef.current = false
        throw error
      }
    },
    [
      sendMessage,
      isCurrentAdaptiveModeAuthBlocked,
      showAdaptiveModeAuthModal,
      providedId,
      chatId,
      abandonTurn
    ]
  )

  const safeRegenerate = useCallback(
    async (...args: Parameters<typeof regenerate>) => {
      if (isCurrentAdaptiveModeAuthBlocked()) {
        showAdaptiveModeAuthModal()
        return
      }

      isStreamingRef.current = true
      abandonTurn()
      try {
        return await regenerate(...args)
      } catch (error) {
        isStreamingRef.current = false
        throw error
      }
    },
    [
      regenerate,
      isCurrentAdaptiveModeAuthBlocked,
      showAdaptiveModeAuthModal,
      abandonTurn
    ]
  )

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value)
  }

  const handleQuoteContext = useCallback(
    (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return

      setQuotedContexts(prev => [...prev, trimmed])
    },
    [setQuotedContexts]
  )

  // Convert messages array to sections array.
  // Deduplicate by message.id — @ai-sdk/react useChat can occasionally
  // surface the same assistant message twice during stream finalization,
  // which would otherwise produce React 'duplicate key' warnings in
  // chat-messages.tsx (one warning per re-render).
  const sections = useMemo<ChatSection[]>(() => {
    const result: ChatSection[] = []
    const seenIds = new Set<string>()
    let currentSection: ChatSection | null = null

    for (const message of messages) {
      if (seenIds.has(message.id)) continue
      seenIds.add(message.id)

      if (message.role === 'user') {
        if (currentSection) {
          result.push(currentSection)
        }
        currentSection = {
          id: message.id,
          userMessage: message,
          assistantMessages: []
        }
      } else if (currentSection && message.role === 'assistant') {
        currentSection.assistantMessages.push(message)
      }
    }

    if (currentSection) {
      result.push(currentSection)
    }

    return result
  }, [messages])

  // Publish this chat's title/id up to the app-wide Header (rendered as a
  // sibling in layout.tsx) so the title + options menu render in that
  // always-on-top, full-width bar instead of a bar nested in the scrolling
  // message column. Only the chat instance actually visible at the current
  // URL should own the header — guards against stale/duplicate Chat
  // instances briefly kept mounted by Next.js router caching.
  // The title generated for a brand-new chat arrives mid-stream as a
  // `data-title` part (see create-chat-stream-response.ts). The `title` prop is
  // whatever the server rendered with — "Untitled" for a new chat — and it does
  // not update on its own, so prefer the streamed one once it shows up.
  const streamedTitle = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const part = messages[i].parts?.find(p => p.type === 'data-title')
      if (part) return (part as { data?: { title?: string } }).data?.title
    }
    return undefined
  }, [messages])

  const effectiveTitle = streamedTitle || title

  useEffect(() => {
    const isCurrentChat =
      window.location.pathname === `/search/${chatId}` ||
      (window.location.pathname === '/' && sections.length > 0)

    if (!isCurrentChat) return

    if (sections.length > 0) {
      setChatHeaderInfo({ chatId, title: effectiveTitle })
    } else {
      setChatHeaderInfo(prev => (prev?.chatId === chatId ? null : prev))
    }

    return () => {
      setChatHeaderInfo(prev => (prev?.chatId === chatId ? null : prev))
    }
  }, [chatId, effectiveTitle, sections.length, setChatHeaderInfo])

  // Listen for copy message shortcut
  // Uses ref to avoid re-registering listener on every messages change.
  // Uses defaultPrevented + visibility check to prevent duplicate handling
  // when multiple Chat instances are mounted (Next.js component caching).
  // (messagesRef itself is declared above useChat — onFinish reads it too.)
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])

  useEffect(() => {
    const handleCopyMessage = (e: Event) => {
      if (e.defaultPrevented) return
      // Only handle in the visible (active) Chat instance
      if (!scrollContainerRef.current?.offsetParent) return
      e.preventDefault()

      const assistantMessages = messagesRef.current.filter(
        m => m.role === 'assistant'
      )
      const lastAssistant = assistantMessages[assistantMessages.length - 1]
      if (!lastAssistant) {
        toast.info('No assistant message to copy')
        return
      }
      // Copy what the user sees: the narration-free view (D20), not raw
      // inter-step chatter or a preamble glued to the answer heading.
      const text =
        narrationCleanView(lastAssistant)
          .parts?.filter(
            (p): p is { type: 'text'; text: string } => p.type === 'text'
          )
          .map(p => p.text)
          .join('\n') ?? ''

      if (text) {
        navigator.clipboard.writeText(stripSpecBlocks(text)).then(
          () => toast.success('Message copied to clipboard'),
          () => toast.error('Failed to copy message')
        )
      }
    }

    window.addEventListener(SHORTCUT_EVENTS.copyMessage, handleCopyMessage)
    return () =>
      window.removeEventListener(SHORTCUT_EVENTS.copyMessage, handleCopyMessage)
  }, [])

  // Dispatch custom event when messages change
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('messages-changed', {
        detail: { hasMessages: messages.length > 0 }
      })
    )
  }, [messages.length])

  // Detect if scroll container is at the bottom
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return

    const updateIsAtBottom = () => {
      const { scrollTop, scrollHeight, clientHeight } = container
      const threshold = 50 // threshold in pixels
      setIsAtBottom(scrollHeight - scrollTop - clientHeight < threshold)
    }

    const handleScroll = () => {
      updateIsAtBottom()
    }

    container.addEventListener('scroll', handleScroll, { passive: true })
    const frame = requestAnimationFrame(updateIsAtBottom)

    return () => {
      cancelAnimationFrame(frame)
      container.removeEventListener('scroll', handleScroll)
    }
  }, [messages.length])

  // Check scroll position when messages change (during generation)
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return

    const frame = requestAnimationFrame(() => {
      const { scrollTop, scrollHeight, clientHeight } = container
      const threshold = 50
      setIsAtBottom(scrollHeight - scrollTop - clientHeight < threshold)
    })

    return () => cancelAnimationFrame(frame)
  }, [messages])

  // Scroll to the section when a new user message is sent
  useEffect(() => {
    // Only scroll if this chat is currently visible in the URL
    const isCurrentChat =
      window.location.pathname === `/search/${chatId}` ||
      (window.location.pathname === '/' && sections.length > 0)

    if (isCurrentChat && sections.length > 0) {
      const lastMessage = messages[messages.length - 1]
      if (lastMessage && lastMessage.role === 'user') {
        // If the last message is from user, find the corresponding section
        const sectionId = lastMessage.id
        requestAnimationFrame(() => {
          const sectionElement = document.getElementById(`section-${sectionId}`)
          sectionElement?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        })
      }
    }
  }, [sections, messages, chatId])

  const handleUpdateAndReloadMessage = async (
    editedMessageId: string,
    newContentText: string
  ) => {
    if (!chatId) {
      toast.error('Chat ID is missing.')
      console.error('handleUpdateAndReloadMessage: chatId is undefined.')
      return
    }
    if (isTurnInFlight) {
      toast.info(TURN_IN_FLIGHT_MESSAGE)
      return
    }

    try {
      // Update the message locally with the same ID
      setMessages(prevMessages => {
        const messageIndex = prevMessages.findIndex(
          m => m.id === editedMessageId
        )
        if (messageIndex === -1) return prevMessages

        const updatedMessages = [...prevMessages]
        const original = updatedMessages[messageIndex]
        // Only replace the text part — keep pasted-content / URL / file parts
        // so editing the instruction doesn't drop the structured context.
        const oldParts = (original.parts ?? []) as any[]
        const newParts = oldParts.some((p: any) => p.type === 'text')
          ? oldParts.map((p: any) =>
              p.type === 'text' ? { type: 'text', text: newContentText } : p
            )
          : [...oldParts, { type: 'text', text: newContentText }]
        updatedMessages[messageIndex] = {
          ...original,
          parts: newParts
        }

        return updatedMessages
      })

      // Regenerate from this message
      await safeRegenerate({ messageId: editedMessageId })
    } catch (error) {
      console.error('Error during message edit and reload process:', error)
      toast.error(toPublicErrorPayload(error).error)
    }
  }

  const handleReloadFrom = async (reloadFromFollowerMessageId: string) => {
    if (!chatId) {
      toast.error('Chat ID is missing for reload.')
      return
    }
    if (isTurnInFlight) {
      toast.info(TURN_IN_FLIGHT_MESSAGE)
      return
    }

    try {
      // Use the SDK's regenerate function with the specific messageId
      await safeRegenerate({ messageId: reloadFromFollowerMessageId })
    } catch (error) {
      console.error(
        `Error during reload from message ${reloadFromFollowerMessageId}:`,
        error
      )
      toast.error(toPublicErrorPayload(error).error)
    }
  }

  const handleDeleteSection = async (section: ChatSection) => {
    if (!chatId) {
      toast.error('Chat ID is missing for delete.')
      return
    }

    const idsToDelete = new Set([
      section.userMessage.id,
      ...section.assistantMessages.map(m => m.id)
    ])

    try {
      const result = await deleteMessages(chatId, Array.from(idsToDelete))
      if (!result.success) {
        toast.error(result.error ?? 'Failed to delete response')
        return
      }
      setMessages(prev => prev.filter(m => !idsToDelete.has(m.id)))
      toast.success('Response deleted')
    } catch (error) {
      console.error('Error deleting section:', error)
      toast.error(toPublicErrorPayload(error).error)
    }
  }

  const onSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()

    const uploaded = uploadedFiles.filter(f => f.status === 'uploaded')

    if (input.trim() || uploaded.length > 0) {
      const parts: any[] = []

      if (input.trim()) {
        parts.push({ type: 'text', text: input })
      }

      uploaded.forEach(f => {
        parts.push({
          type: 'file',
          url: f.url!,
          filename: f.name!,
          mediaType: f.mediaType ?? f.file?.type ?? 'application/octet-stream',
          key: f.key
        })
      })

      safeSendMessage({ role: 'user', parts })
      setInput('')
      setUploadedFiles([])

      // Push URL state immediately after sending message (for new chats)
      // Check if we're on the root path (new chat)
      if (!isGuest && window.location.pathname === '/') {
        window.history.pushState({}, '', `/search/${chatId}`)
        // Surface the brand-new chat in the sidebar Recent list instantly. New
        // chats take the providedId-less branch in safeSendMessage, so they fire
        // no `chat-bump` there; emit one here with the freshly-minted id. The id
        // isn't in the server list yet, so the sidebar inserts it at the top
        // with a placeholder title; onFinish's bump fills in the streamed
        // title. chat-bump only reorders optimistically — it never triggers a
        // router.refresh() (see app-sidebar REFRESH_EVENTS), so this can't
        // re-resolve the pushState'd /search/<id> route.
        window.dispatchEvent(
          new CustomEvent('chat-bump', { detail: { chatId, isNew: true } })
        )
      }
    }
  }

  const { isDragging, handleDragOver, handleDragLeave, handleDrop } =
    useFileDropzone({
      uploadedFiles,
      setUploadedFiles,
      chatId: chatId
    })
  const guestDragHandlers = {
    isDragging: false,
    handleDragOver: (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault()
    },
    handleDragLeave: (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault()
    },
    handleDrop: (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault()
    }
  }
  const dragHandlers = isGuest
    ? guestDragHandlers
    : { isDragging, handleDragOver, handleDragLeave, handleDrop }

  return (
    <ChatProvider sendMessage={safeSendMessage} isStreamingRef={isStreamingRef}>
      <div
        className={cn(
          'relative flex h-full min-w-0 flex-1 flex-col',
          // Empty state (hero + Discover feed). On phones the Discover feed is a
          // tall single column, so the hero+feed is taller than the screen —
          // `justify-center` then centres that overflow and pushes the composer
          // clean off the TOP edge (a non-scrolling centred flex container clips
          // both ends), leaving only the news visible with nowhere to type. So
          // on mobile: top-align + allow the column to scroll. Desktop keeps the
          // centred hero (the 4-col feed fits, no overflow).
          messages.length === 0
            ? 'items-center justify-start overflow-y-auto md:justify-center'
            : ''
        )}
        data-testid="full-chat"
        onDragOver={dragHandlers.handleDragOver}
        onDragLeave={dragHandlers.handleDragLeave}
        onDrop={dragHandlers.handleDrop}
      >
        <ChatMessages
          sections={sections}
          status={status}
          chatId={chatId}
          isGuest={isGuest}
          isCloudDeployment={isCloudDeployment}
          libraryAvailable={libraryAvailable}
          addToolResult={({
            toolCallId,
            result
          }: {
            toolCallId: string
            result: any
          }) => {
            // Find the tool name from the message parts
            let toolName = 'unknown'

            // Optimize by breaking early once found
            outerLoop: for (const message of messages) {
              if (!message.parts) continue

              for (const part of message.parts) {
                if (isToolCallPart(part) && part.toolCallId === toolCallId) {
                  toolName = part.toolName
                  break outerLoop
                } else if (
                  isToolTypePart(part) &&
                  part.toolCallId === toolCallId
                ) {
                  toolName = part.type.substring(5) // Remove 'tool-' prefix
                  break outerLoop
                } else if (
                  isDynamicToolPart(part) &&
                  part.toolCallId === toolCallId
                ) {
                  toolName = part.toolName
                  break outerLoop
                }
              }
            }

            addToolResult({ tool: toolName, toolCallId, output: result })
          }}
          scrollContainerRef={scrollContainerRef}
          onUpdateMessage={handleUpdateAndReloadMessage}
          reload={handleReloadFrom}
          onDeleteSection={handleDeleteSection}
          error={error}
          onQuoteContext={handleQuoteContext}
          voiceMode={voiceMode}
        />
        <ChatPanel
          chatId={chatId}
          input={input}
          handleInputChange={handleInputChange}
          handleSubmit={onSubmit}
          status={status}
          messages={messages}
          setMessages={setMessages}
          stop={handleStop}
          query={query}
          append={(message: any) => {
            safeSendMessage(message)
          }}
          showScrollToBottomButton={!isAtBottom}
          uploadedFiles={uploadedFiles}
          setUploadedFiles={setUploadedFiles}
          quotedContexts={quotedContexts}
          setQuotedContexts={setQuotedContexts}
          scrollContainerRef={scrollContainerRef}
          onNewChat={handleNewChat}
          isGuest={isGuest}
          isCloudDeployment={isCloudDeployment}
          onAdaptiveModeAuthRequired={showAdaptiveModeAuthModal}
          modelSelectorData={modelSelectorData}
          sections={sections}
          voiceMode={voiceMode}
          onVoiceModeChange={handleVoiceModeChange}
        />
        <DragOverlay visible={dragHandlers.isDragging} />
        <ErrorModal
          open={errorModal.open}
          onOpenChange={open => setErrorModal(prev => ({ ...prev, open }))}
          error={errorModal}
          onRetry={
            errorModal.type !== 'rate-limit'
              ? () => {
                  // Retry the last message if not rate limited
                  if (messages.length > 0) {
                    const lastUserMessage = messages
                      .filter(m => m.role === 'user')
                      .pop()
                    if (lastUserMessage) {
                      safeSendMessage(lastUserMessage)
                    }
                  }
                }
              : undefined
          }
          onAuthClose={() => {
            // Clear messages and navigate to root
            setMessages([])
            router.push('/')
          }}
        />
      </div>
    </ChatProvider>
  )
}
