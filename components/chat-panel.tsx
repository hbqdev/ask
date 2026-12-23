'use client'

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'

// Next.js 16 component caching can mount multiple ChatPanel instances
// simultaneously during navigation. This module-level set ensures only the
// first instance to fire submits a given query; clears after 2s so retries work.
const _pendingQuerySubmits = new Set<string>()
import Textarea from 'react-textarea-autosize'
import { useRouter } from 'next/navigation'

import { UseChatHelpers } from '@ai-sdk/react'
import {
  IconArrowsDiagonal as ArrowsDiagonal,
  IconArrowUp as ArrowUp,
  IconChevronDown as ChevronDown,
  IconFileText as FileText,
  IconMessageCirclePlus as MessageCirclePlus,
  IconSquare as Square,
  IconVolume as Volume,
  IconVolumeOff as VolumeOff,
  IconX as X
} from '@tabler/icons-react'
import { toast } from 'sonner'

import { captureClient } from '@/lib/analytics/posthog-client'
import { SHORTCUT_EVENTS } from '@/lib/keyboard-shortcuts'
import {
  isAdaptiveModeAuthBlocked,
  requiresAdaptiveModeAuth
} from '@/lib/search-mode-availability'
import { UploadedFile } from '@/lib/types'
import type { UIDataTypes, UIMessage, UITools } from '@/lib/types/ai'
import type { ModelSelectorData } from '@/lib/types/model-selector'
import type { SearchMode } from '@/lib/types/search'
import { cn } from '@/lib/utils'
import {
  getCookie,
  setCookie,
  subscribeToCookieChange
} from '@/lib/utils/cookies'
import { shouldStopOnRelease } from '@/lib/voice/gesture'
import { warmOnIntent } from '@/lib/warm/warm-trigger'

import { useClientSettingEnabled } from '@/hooks/use-client-setting'
import { useVoiceDictation } from '@/hooks/use-voice-dictation'

import { useArtifact } from './artifact/artifact-context'
import { AskHeadline } from './ui/ask-headline'
import { Button } from './ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from './ui/tooltip'
import { WildBreathField } from './ui/wild-breath-field'
import { ComposerVoiceMenu } from './voice/composer-voice-menu'
import { MicButton } from './voice/mic-button'
import { RecordingBar } from './voice/recording-bar'
import { VoiceSettingsPopover } from './voice/voice-settings-popover'
import { ActionButtons } from './action-buttons'
import { DiscoverBriefing } from './discover-briefing'
import { FileUploadButton } from './file-upload-button'
import { MessageNavigationDots } from './message-navigation-dots'
import { ModelSelectorClient } from './model-selector-client'
import { SearchModeSelector } from './search-mode-selector'
import { SourceSelector } from './source-selector'
import { UploadedFileList } from './uploaded-file-list'

// Constants for timing delays
const INPUT_UPDATE_DELAY_MS = 10 // Delay to ensure input value is updated before form submission
// Only paste events at/over this size become a content card, so short/normal
// pastes stay inline. Sized by chars, not lines — a line-count trigger carded
// short, many-line pastes that read fine inline and were mostly reverted.
const PASTE_CARD_MIN_CHARS = 400
// A paste that is a single bare URL becomes a lightweight favicon chip.
// L0 prototype: client-only, no fetch — the URL rides into the query at send
// time so the existing fetch tool picks it up.
const BARE_URL_RE = /^https?:\/\/\S+$/

function getSearchModeSnapshot(): SearchMode {
  const val = getCookie('searchMode')
  if (val === 'quick') return 'speed'
  if (val === 'adaptive') return 'balanced'
  if (val === 'speed' || val === 'balanced' || val === 'quality')
    return val as SearchMode
  return 'balanced'
}

interface ChatPanelProps {
  chatId: string
  input: string
  handleInputChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void
  handleSubmit: (e: React.FormEvent<HTMLFormElement>) => void
  status: UseChatHelpers<UIMessage<unknown, UIDataTypes, UITools>>['status']
  messages: UIMessage[]
  setMessages: (messages: UIMessage[]) => void
  query?: string
  stop: () => void
  append: (message: any) => void
  /** Whether to show the scroll to bottom button */
  showScrollToBottomButton: boolean
  /** Reference to the scroll container */
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
  uploadedFiles: UploadedFile[]
  setUploadedFiles: React.Dispatch<React.SetStateAction<UploadedFile[]>>
  quotedContexts: string[]
  setQuotedContexts: React.Dispatch<React.SetStateAction<string[]>>
  /** Callback to reset chatId when starting a new chat */
  onNewChat?: () => void
  /** Whether the current session is guest */
  isGuest?: boolean
  /** Whether the deployment is cloud mode */
  isCloudDeployment?: boolean
  onAdaptiveModeAuthRequired?: () => void
  modelSelectorData?: ModelSelectorData
  /** Chat sections for message navigation dots */
  sections?: { id: string; userMessage: UIMessage }[]
  /** Voice read-aloud toggle state + setter (rendered only when voice is on). */
  voiceMode?: boolean
  onVoiceModeChange?: (next: boolean) => void
}

export function ChatPanel({
  chatId,
  input,
  handleInputChange,
  handleSubmit,
  status,
  messages,
  setMessages,
  query,
  stop,
  append,
  showScrollToBottomButton,
  uploadedFiles,
  setUploadedFiles,
  quotedContexts,
  setQuotedContexts,
  scrollContainerRef,
  onNewChat,
  isGuest = false,
  isCloudDeployment = false,
  onAdaptiveModeAuthRequired,
  modelSelectorData,
  sections = [],
  voiceMode = false,
  onVoiceModeChange
}: ChatPanelProps) {
  const router = useRouter()
  const voiceEnabled = process.env.NEXT_PUBLIC_VOICE_ENABLED === 'true'
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const isFirstRender = useRef(true)
  const [isComposing, setIsComposing] = useState(false) // Composition state
  const [enterDisabled, setEnterDisabled] = useState(false) // Disable Enter after composition ends
  // Focus glow is CSS-driven (focus-within on the composer shell). The value is
  // read by the empty-state hero: on phones it top-anchors the composer while
  // focused so the growing textarea + keyboard don't push the typed line away.
  const [isInputFocused, setIsInputFocused] = useState(false)
  // Large pastes become separate "content cards" (the target), keeping the
  // textarea for the instruction. See PASTE_CARD_MIN_CHARS.
  const [contentCards, setContentCards] = useState<string[]>([])
  // A single pasted URL becomes a lightweight favicon chip (see BARE_URL_RE).
  const [urlCards, setUrlCards] = useState<string[]>([])
  // The model picked in this panel. Held here, not in the selector: the first
  // message re-mounts the composer (home layout → thread layout), and a new
  // selector would show the page-load model while the chat uses this pick.
  const [pickedModelKey, setPickedModelKey] = useState<string | null>(null)
  const { close: closeArtifact } = useArtifact()
  const isLoading = status === 'submitted' || status === 'streaming'
  const hasPendingInput =
    input.trim().length > 0 ||
    contentCards.length > 0 ||
    quotedContexts.length > 0 ||
    urlCards.length > 0 ||
    uploadedFiles.some(file => file.status === 'uploaded')
  const hasAvailableModels =
    isCloudDeployment || modelSelectorData?.hasAvailableModels !== false
  const searchMode = useSyncExternalStore(
    subscribeToCookieChange,
    getSearchModeSnapshot,
    () => 'balanced' as SearchMode
  )
  const isAdaptiveAuthRequired = requiresAdaptiveModeAuth({
    isGuest,
    isCloudDeployment
  })
  const adaptiveModeSubmitBlocked = isAdaptiveModeAuthBlocked({
    mode: searchMode,
    isGuest,
    isCloudDeployment
  })
  const showNewsWidget = useClientSettingEnabled('showNewsWidget')

  const handleCompositionStart = () => setIsComposing(true)

  const handleCompositionEnd = () => {
    setIsComposing(false)
    // Brief debounce — the candidate-confirm Enter that fires
    // immediately after compositionend may otherwise be treated as a
    // submit. 50ms is enough to swallow that synchronous event but
    // short enough not to drop a real "finish typing, press Enter".
    setEnterDisabled(true)
    setTimeout(() => {
      setEnterDisabled(false)
    }, 50)
  }

  const handleNewChat = useCallback(() => {
    setMessages([])
    closeArtifact()
    // Reset focus state when clearing chat
    setIsInputFocused(false)
    inputRef.current?.blur()
    // Reset chatId in parent component
    onNewChat?.()
    router.push('/')
  }, [setMessages, closeArtifact, onNewChat, router])

  const handleTranscript = useCallback(
    (text: string) => {
      const next = input.trim() ? `${input.trim()} ${text}` : text
      handleInputChange({
        target: { value: next }
      } as React.ChangeEvent<HTMLTextAreaElement>)
      // Drop the transcript into the composer and focus it so the user can
      // review/edit and send manually (no auto-submit).
      setIsInputFocused(true)
      inputRef.current?.focus()
    },
    [input, handleInputChange]
  )

  // Tap-or-hold dictation: the mic button starts a recording on press; while
  // recording (or transcribing) the composer swaps in the RecordingBar (live
  // waveform + stop/cancel). stop() feeds the transcript to handleTranscript
  // (which drops it into the composer for review + manual send).
  const {
    state: micState,
    stream: micStream,
    start: micStart,
    stop: micStop,
    cancel: micCancel
  } = useVoiceDictation(handleTranscript)

  // Gesture detection lives here in the parent because MicButton unmounts the
  // moment recording starts (RecordingBar replaces it), so the pointer release
  // for a press-and-hold can't be caught on the button — we listen at the window.
  // A quick tap (< threshold) keeps click-to-toggle (stopped via the bar); a hold
  // (>= threshold) is push-to-talk and auto-stops on release.
  const micPressStartRef = useRef<number>(0)
  const micReleaseCleanupRef = useRef<(() => void) | null>(null)

  const handleMicPressStart = useCallback(() => {
    // Drop any listeners left over from a prior gesture before starting a new one.
    micReleaseCleanupRef.current?.()
    micPressStartRef.current = performance.now()
    void micStart()

    const onRelease = () => {
      micReleaseCleanupRef.current?.()
      const held = performance.now() - micPressStartRef.current
      // Hold → finalize + transcribe; tap → leave recording for the bar to stop.
      if (shouldStopOnRelease(held)) micStop()
    }
    const cleanup = () => {
      window.removeEventListener('pointerup', onRelease)
      window.removeEventListener('pointercancel', onRelease)
      micReleaseCleanupRef.current = null
    }
    micReleaseCleanupRef.current = cleanup
    window.addEventListener('pointerup', onRelease, { once: true })
    window.addEventListener('pointercancel', onRelease, { once: true })
  }, [micStart, micStop])

  // Safety net: if the panel unmounts mid-gesture, drop the window listeners.
  useEffect(() => () => micReleaseCleanupRef.current?.(), [])

  // Listen for keyboard shortcut events
  // Uses defaultPrevented to prevent duplicate handling
  // when multiple ChatPanel instances are mounted (Next.js component caching)
  const handleNewChatRef = useRef(handleNewChat)
  useEffect(() => {
    handleNewChatRef.current = handleNewChat
  }, [handleNewChat])

  useEffect(() => {
    const handleNewChatShortcut = (e: Event) => {
      if (e.defaultPrevented) return
      e.preventDefault()
      handleNewChatRef.current()
    }

    window.addEventListener(SHORTCUT_EVENTS.newChat, handleNewChatShortcut)
    return () => {
      window.removeEventListener(SHORTCUT_EVENTS.newChat, handleNewChatShortcut)
    }
  }, [])

  const isToolInvocationInProgress = () => {
    if (!messages.length) return false

    const lastMessage = messages[messages.length - 1]
    if (lastMessage.role !== 'assistant' || !lastMessage.parts) return false

    const parts = lastMessage.parts
    const lastPart = parts[parts.length - 1]

    return (
      (lastPart?.type === 'tool-search' ||
        lastPart?.type === 'tool-fetch' ||
        lastPart?.type === 'tool-askQuestion') &&
      ((lastPart as any)?.state === 'input-streaming' ||
        (lastPart as any)?.state === 'input-available')
    )
  }

  // if query is not empty, submit the query.
  // Use a module-level dedupe set to guard against Next.js 16 component caching
  // mounting multiple ChatPanel instances simultaneously — only the first one wins.
  // `append` is intentionally excluded from deps: it's an inline arrow function
  // that changes on every parent render, causing spurious extra effect runs.
  useEffect(() => {
    if (!isFirstRender.current || !query || !query.trim()) return
    if (_pendingQuerySubmits.has(query)) return
    if (adaptiveModeSubmitBlocked) {
      // Reset to speed mode — the one mode that doesn't require auth (see
      // isAdaptiveModeAuthBlocked) — not back to the same blocked mode.
      // Resetting to 'balanced' here would leave adaptiveModeSubmitBlocked
      // true forever: the effect re-runs, resets to 'balanced' again, and
      // the query is silently dropped on every render with no submission
      // and no auth prompt (this only runs for an auto-submitted initial
      // query, so there's no user click to show onAdaptiveModeAuthRequired
      // from).
      setCookie('searchMode', 'speed')
      return
    }
    isFirstRender.current = false
    _pendingQuerySubmits.add(query)
    setTimeout(() => _pendingQuerySubmits.delete(query), 2000)
    append({
      role: 'user',
      parts: [{ type: 'text', text: query }]
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adaptiveModeSubmitBlocked, query])

  const handleFileRemove = useCallback(
    (index: number) => {
      setUploadedFiles(prev => prev.filter((_, i) => i !== index))
    },
    [setUploadedFiles]
  )

  // Poll the ingest status of any uploaded file still being processed by
  // the background worker. Kept to a ref so the interval tick always reads
  // the latest attachment list without having to restart the timer on
  // every state update.
  const uploadedFilesRef = useRef(uploadedFiles)
  useEffect(() => {
    uploadedFilesRef.current = uploadedFiles
  }, [uploadedFiles])

  const hasPendingIngest = uploadedFiles.some(
    file =>
      file.ingestStatus === 'pending' || file.ingestStatus === 'processing'
  )

  useEffect(() => {
    if (!hasPendingIngest) return

    const poll = async () => {
      const keys = uploadedFilesRef.current
        .filter(
          file =>
            file.ingestStatus === 'pending' ||
            file.ingestStatus === 'processing'
        )
        .map(file => file.objectKey)
        .filter((key): key is string => Boolean(key))
      if (keys.length === 0) return

      try {
        const query = keys.map(key => encodeURIComponent(key)).join(',')
        const res = await fetch(`/api/files/status?keys=${query}`)
        if (!res.ok) return
        const { statuses } = await res.json()
        setUploadedFiles(prev =>
          prev.map(file => {
            const match =
              file.objectKey &&
              statuses.find((s: any) => s.objectKey === file.objectKey)
            return match
              ? {
                  ...file,
                  ingestStatus: match.status,
                  ingestStage: match.ingestStage,
                  ingestError: match.ingestError
                }
              : file
          })
        )
      } catch (e) {
        // A blip in the poll must not take down the composer or spam the
        // user — just try again on the next tick.
        console.warn('Failed to poll file ingest status:', e)
      }
    }

    const intervalId = setInterval(poll, 5000)
    return () => clearInterval(intervalId)
  }, [hasPendingIngest, setUploadedFiles])

  const handleFiles = useCallback(
    async (files: File[]) => {
      const newFiles: UploadedFile[] = files.map(file => ({
        file,
        status: 'uploading'
      }))
      setUploadedFiles(prev => [...prev, ...newFiles])
      await Promise.all(
        newFiles.map(async uf => {
          const file = uf.file!
          try {
            const res = await fetch('/api/upload', {
              method: 'POST',
              headers: {
                'content-type': file.type || 'application/octet-stream',
                'x-filename': encodeURIComponent(file.name),
                'x-chat-id': chatId ?? ''
              },
              body: file
            })

            if (!res.ok) {
              let reason = `HTTP ${res.status}`
              try {
                const body = await res.json()
                if (body?.error) reason = body.error
              } catch {
                // body wasn't JSON
              }
              throw new Error(reason)
            }

            const { file: uploaded } = await res.json()
            setUploadedFiles(prev =>
              prev.map(f =>
                f.file === uf.file
                  ? {
                      ...f,
                      status: 'uploaded',
                      url: uploaded.url,
                      name: uploaded.filename,
                      mediaType: uploaded.mediaType,
                      id: uploaded.id,
                      objectKey: uploaded.objectKey,
                      ingestStatus: uploaded.status
                    }
                  : f
              )
            )
          } catch (e) {
            const detail = e instanceof Error ? e.message : 'Unknown error'
            toast.error(
              `Failed to upload ${uf.file?.name ?? 'file'} — ${detail}`
            )
            setUploadedFiles(prev =>
              prev.map(f =>
                f.file === uf.file ? { ...f, status: 'error' } : f
              )
            )
          }
        })
      )
    },
    [chatId, setUploadedFiles]
  )

  // Scroll to the bottom of the container
  const handleScrollToBottom = () => {
    const scrollContainer = scrollContainerRef.current
    if (scrollContainer) {
      scrollContainer.scrollTo({
        top: scrollContainer.scrollHeight,
        behavior: 'smooth'
      })
    }
  }

  const composer = (
    <form
      onSubmit={e => {
        // Pasted attachments (content cards / URL chips) are sent as
        // structured data parts alongside the instruction text part — no
        // in-band markers. The server maps them to the model prompt.
        if (
          contentCards.length > 0 ||
          quotedContexts.length > 0 ||
          urlCards.length > 0
        ) {
          e.preventDefault()
          if (adaptiveModeSubmitBlocked) {
            onAdaptiveModeAuthRequired?.()
            return
          }
          if (!hasAvailableModels) {
            toast.error('No enabled model is available')
            return
          }
          const uploaded = uploadedFiles.filter(f => f.status === 'uploaded')
          const parts = [
            ...contentCards.map(text => ({
              type: 'data-pastedContent',
              data: { text }
            })),
            ...quotedContexts.map(text => ({
              type: 'data-quotedContext',
              data: { text }
            })),
            ...urlCards.map(url => ({
              type: 'data-sourceUrl',
              data: { url }
            })),
            ...uploaded.map(f => ({
              type: 'file',
              url: f.url!,
              filename: f.name!,
              mediaType:
                f.mediaType ?? f.file?.type ?? 'application/octet-stream',
              key: f.key
            })),
            ...(input.trim() ? [{ type: 'text', text: input }] : [])
          ]
          if (contentCards.length > 0) {
            captureClient('content_card_submitted', {
              cardCount: contentCards.length,
              chars: contentCards.reduce((sum, c) => sum + c.length, 0)
            })
          }
          if (urlCards.length > 0) {
            captureClient('url_card_submitted', {
              cardCount: urlCards.length
            })
          }
          setContentCards([])
          setQuotedContexts([])
          setUrlCards([])
          setUploadedFiles([])
          handleInputChange({
            target: { value: '' }
          } as React.ChangeEvent<HTMLTextAreaElement>)
          append({ role: 'user', parts })
          setIsInputFocused(false)
          inputRef.current?.blur()
          return
        }
        if (adaptiveModeSubmitBlocked) {
          e.preventDefault()
          onAdaptiveModeAuthRequired?.()
          return
        }

        if (!hasAvailableModels) {
          e.preventDefault()
          toast.error('No enabled model is available')
          return
        }
        handleSubmit(e)
        // Reset focus state after submission
        setIsInputFocused(false)
        inputRef.current?.blur()
      }}
      className={cn(
        'max-w-full w-full mx-auto relative',
        // Homepage empty state gets a wider composer; the docked (in-chat)
        // width is unchanged.
        messages.length === 0 ? 'md:max-w-[880px]' : 'md:max-w-3xl'
      )}
    >
      {/* Scroll to bottom button */}
      {messages.length > 0 && (
        <div
          className={cn(
            'transition-opacity duration-[120ms] ease-[var(--motion-ease-out)]',
            showScrollToBottomButton
              ? 'opacity-100'
              : 'pointer-events-none opacity-0'
          )}
        >
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="absolute -top-10 right-0 z-20 size-8 rounded-full shadow-md"
            onClick={handleScrollToBottom}
            title="Scroll to bottom"
          >
            <ChevronDown size={16} />
          </Button>
        </div>
      )}
      {/* Message navigation dots */}
      {sections.length > 0 && (
        <div
          className={cn(
            'transition-opacity duration-[120ms] ease-[var(--motion-ease-out)]',
            !showScrollToBottomButton && status === 'ready'
              ? 'opacity-100'
              : 'pointer-events-none opacity-0'
          )}
        >
          <MessageNavigationDots sections={sections} />
        </div>
      )}

      <div
        className={cn(
          // Glass composer shell (ported from the homepage mockup). Theme-aware:
          // fill/border use tokens (bg-card/60, border-border/70) so light mode
          // stays intact; the translucent fill + backdrop blur let the hero's
          // three-body field show through. Arbitrary values carry the glassy
          // float shadow + inner top highlight. Focus-within swaps in a soft
          // pink glow (reads on both themes) matching the mockup's accent.
          'relative flex w-full flex-col gap-2 rounded-3xl border border-border/70 bg-card/60 backdrop-blur-xl shadow-[0_18px_60px_-15px_rgba(0,0,0,0.55),inset_0_1px_0_rgba(255,255,255,0.06)] transition-[box-shadow,border-color] duration-[140ms] ease-[var(--motion-ease-out)] focus-within:border-[#ff96c8]/45 focus-within:shadow-[0_22px_70px_-10px_rgba(255,90,150,0.18),0_0_0_1px_rgba(255,150,200,0.30),inset_0_1px_0_rgba(255,255,255,0.06)]'
        )}
      >
        {voiceEnabled && micState !== 'idle' && (
          <div className="absolute inset-0 z-20 flex min-h-[64px] items-center rounded-3xl bg-muted">
            <RecordingBar
              stream={micStream}
              state={micState}
              onStop={micStop}
              onCancel={micCancel}
            />
          </div>
        )}
        {contentCards.length > 0 && (
          <div className="flex flex-col gap-1.5 px-3 pt-3">
            {contentCards.map((card, i) => (
              <div
                key={i}
                className="relative rounded-xl border border-input bg-background px-3 py-2"
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <FileText className="size-3.5 shrink-0" />
                    Pasted content · {card.length.toLocaleString()} chars
                  </span>
                  <TooltipProvider delayDuration={200}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          aria-label="Expand to text"
                          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                          onClick={() => {
                            captureClient('content_card_expanded', {
                              chars: card.length
                            })
                            setContentCards(prev =>
                              prev.filter((_, j) => j !== i)
                            )
                            handleInputChange({
                              target: {
                                value: input ? `${input}\n\n${card}` : card
                              }
                            } as React.ChangeEvent<HTMLTextAreaElement>)
                            inputRef.current?.focus()
                          }}
                        >
                          <ArrowsDiagonal className="size-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent className="text-xs">
                        Expand to text
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
                <p className="line-clamp-2 whitespace-pre-wrap break-words text-xs text-muted-foreground/80">
                  {card}
                </p>
              </div>
            ))}
          </div>
        )}
        {quotedContexts.length > 0 && (
          <div className="flex flex-col gap-1.5 px-3 pt-3">
            {quotedContexts.map((card, i) => (
              <div
                key={i}
                className="relative rounded-xl border border-input bg-background px-3 py-2"
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <FileText className="size-3.5 shrink-0" />
                    Quoted context · {card.length.toLocaleString()} chars
                  </span>
                  <button
                    type="button"
                    aria-label="Remove quoted context"
                    className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                    onClick={() => {
                      setQuotedContexts(prev => prev.filter((_, j) => j !== i))
                    }}
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
                <p className="line-clamp-2 whitespace-pre-wrap break-words text-xs text-muted-foreground/80">
                  {card}
                </p>
              </div>
            ))}
          </div>
        )}
        {urlCards.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {urlCards.map((url, i) => {
              let host = url
              try {
                host = new URL(url).host.replace(/^www\./, '')
              } catch {}
              return (
                <span
                  key={i}
                  className="inline-flex items-center gap-1.5 rounded-full border border-input bg-background py-1 pl-2 pr-1 text-xs text-muted-foreground"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`https://www.google.com/s2/favicons?domain=${host}&sz=32`}
                    alt=""
                    width={14}
                    height={14}
                    className="size-3.5 shrink-0 rounded-sm"
                  />
                  <span className="max-w-[180px] truncate">{host}</span>
                  <button
                    type="button"
                    aria-label="Remove URL"
                    className="shrink-0 rounded p-0.5 hover:bg-muted hover:text-foreground"
                    onClick={() => {
                      captureClient('url_card_removed')
                      setUrlCards(prev => prev.filter((_, j) => j !== i))
                    }}
                  >
                    <X className="size-3" />
                  </button>
                </span>
              )
            })}
          </div>
        )}
        <Textarea
          ref={inputRef}
          name="input"
          rows={2}
          maxRows={5}
          tabIndex={0}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onFocus={() => {
            setIsInputFocused(true)
            warmOnIntent()
          }}
          onBlur={() => setIsInputFocused(false)}
          placeholder={
            messages.length > 0 ? 'Reply...' : 'What would you like to know?'
          }
          spellCheck={false}
          value={input}
          disabled={isLoading || isToolInvocationInProgress()}
          className="resize-none w-full min-h-12 bg-transparent border-0 p-3 md:p-4 text-sm placeholder:text-muted-foreground focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50"
          onChange={e => {
            // Typing is the signal that survives a long compose: focus alone
            // decays (~45s) before a slow typist hits send. Throttled to one
            // ping per window, so this is not a request per keystroke.
            warmOnIntent()
            handleInputChange(e)
          }}
          onPaste={e => {
            // Image paste (e.g. screenshot → ⌘V). Must run before text
            // branches — getData('text') on an image paste is usually empty.
            if (e.clipboardData?.items) {
              const imageItem = Array.from(e.clipboardData.items).find(
                item =>
                  item.kind === 'file' &&
                  (item.type === 'image/png' || item.type === 'image/jpeg')
              )
              if (imageItem) {
                e.preventDefault()
                const blob = imageItem.getAsFile()
                if (blob) {
                  const ext = blob.type === 'image/png' ? 'png' : 'jpg'
                  const stamp = new Date()
                    .toISOString()
                    .replace(/[-:]/g, '')
                    .replace(/\..+/, '')
                    .replace('T', '-')
                  void handleFiles([
                    new File([blob], `pasted-image-${stamp}.${ext}`, {
                      type: blob.type
                    })
                  ])
                }
                return
              }
            }

            const text = e.clipboardData.getData('text')
            const trimmed = text.trim()
            // Only when the textarea is empty — a URL pasted mid-sentence
            // should stay inline, not get yanked into a chip.
            if (BARE_URL_RE.test(trimmed) && input.trim().length === 0) {
              e.preventDefault()
              setUrlCards(prev => [...prev, trimmed])
              captureClient('url_card_created')
              return
            }
            if (text.length >= PASTE_CARD_MIN_CHARS) {
              e.preventDefault()
              setContentCards(prev => [...prev, text])
              captureClient('content_card_created', {
                chars: text.length,
                lines: text.split('\n').length
              })
            }
          }}
          onKeyDown={e => {
            // e.nativeEvent.isComposing stays true on the keydown that
            // confirms an IME candidate, even after React-level
            // isComposing has flipped.
            if (
              e.key !== 'Enter' ||
              isComposing ||
              (e.nativeEvent as KeyboardEvent).isComposing ||
              enterDisabled
            ) {
              return
            }

            // Plain Enter (no modifiers) → submit
            if (!e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
              if (!hasPendingInput) {
                e.preventDefault()
                return
              }
              e.preventDefault()
              const textarea = e.target as HTMLTextAreaElement
              textarea.form?.requestSubmit()
              setIsInputFocused(false)
              textarea.blur()
              return
            }

            // Shift+Enter falls through to textarea default (inserts \n).
            // Alt/Option+Enter on macOS does NOT insert \n by default,
            // so insert it manually to match user expectation.
            if (e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
              e.preventDefault()
              const textarea = e.target as HTMLTextAreaElement
              const start = textarea.selectionStart ?? input.length
              const end = textarea.selectionEnd ?? input.length
              const next = input.slice(0, start) + '\n' + input.slice(end)
              handleInputChange({
                target: { value: next }
              } as React.ChangeEvent<HTMLTextAreaElement>)
              requestAnimationFrame(() => {
                textarea.selectionStart = textarea.selectionEnd = start + 1
              })
            }
          }}
        />

        {/* Bottom menu area */}
        {/* Left tools never shrink (their fixed-size buttons would overlap);
            the right group absorbs a narrow phone by truncating the model name. */}
        <div className="flex items-center justify-between gap-1 p-2 md:gap-2 md:p-3">
          <div className="flex shrink-0 items-center gap-0.5 md:gap-2">
            {!isGuest && <FileUploadButton onFileSelect={handleFiles} />}
            <SearchModeSelector
              isAdaptiveAuthRequired={isAdaptiveAuthRequired}
              onAdaptiveAuthRequired={onAdaptiveModeAuthRequired}
            />
            <SourceSelector />
            {voiceEnabled && (
              <div className="md:hidden">
                <ComposerVoiceMenu
                  voiceMode={voiceMode}
                  onVoiceModeChange={onVoiceModeChange}
                />
              </div>
            )}
            {voiceEnabled && (
              <div className="hidden items-center gap-0.5 md:flex">
                <TooltipProvider delayDuration={200}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label="Read answers aloud"
                        aria-pressed={voiceMode}
                        onClick={() => onVoiceModeChange?.(!voiceMode)}
                        className={cn(
                          'size-8 shrink-0 rounded-full',
                          voiceMode
                            ? 'text-foreground'
                            : 'text-muted-foreground'
                        )}
                      >
                        {voiceMode ? (
                          <Volume className="size-4" />
                        ) : (
                          <VolumeOff className="size-4" />
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent className="text-xs">
                      {voiceMode
                        ? 'Voice mode on — answers read aloud'
                        : 'Read answers aloud'}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
                <VoiceSettingsPopover />
              </div>
            )}
            {voiceEnabled && (
              <MicButton
                onPressStart={handleMicPressStart}
                disabled={isLoading || micState !== 'idle'}
              />
            )}
          </div>
          <div className="flex min-w-0 items-center justify-end gap-1 md:gap-2">
            {!isCloudDeployment && modelSelectorData && (
              <ModelSelectorClient
                data={modelSelectorData}
                crowded={messages.length > 0}
                selectedModelKey={
                  pickedModelKey ?? modelSelectorData.selectedModelKey
                }
                onSelectedModelKeyChange={setPickedModelKey}
              />
            )}
            {messages.length > 0 && (
              <Button
                variant="outline"
                size="icon"
                onClick={handleNewChat}
                className="shrink-0 size-8 md:size-10 rounded-full group"
                type="button"
                disabled={isLoading}
              >
                <MessageCirclePlus className="size-4 transition-transform duration-[140ms] ease-[var(--motion-ease-out)] group-hover:rotate-12" />
              </Button>
            )}
            <Button
              type={isLoading ? 'button' : 'submit'}
              size={'icon'}
              className={cn(
                isLoading && 'animate-pulse',
                'size-8 shrink-0 md:size-10 rounded-full'
              )}
              disabled={(!hasPendingInput && !isLoading) || !hasAvailableModels}
              onClick={isLoading ? stop : undefined}
              title={
                hasAvailableModels ? undefined : 'No enabled model is available'
              }
            >
              {isLoading ? (
                <Square className="size-4 md:size-5" />
              ) : (
                <ArrowUp className="size-4 md:size-5" />
              )}
            </Button>
          </div>
        </div>
      </div>

      {/* Action buttons for prompt suggestions */}
      {messages.length === 0 && (
        <ActionButtons
          onSelectPrompt={message => {
            // Set the input value and submit
            handleInputChange({
              target: { value: message }
            } as React.ChangeEvent<HTMLTextAreaElement>)
            // Submit the form after a small delay to ensure the input is updated
            setTimeout(() => {
              inputRef.current?.form?.requestSubmit()
              // Reset focus state after action button submission
              setIsInputFocused(false)
              inputRef.current?.blur()
            }, INPUT_UPDATE_DELAY_MS)
          }}
          onCategoryClick={category => {
            // Set the category in the input
            handleInputChange({
              target: { value: category }
            } as React.ChangeEvent<HTMLTextAreaElement>)
            // Focus the input
            inputRef.current?.focus()
          }}
          inputRef={inputRef}
          className="mt-4 hidden md:block"
        />
      )}
    </form>
  )

  return (
    <div
      className={cn(
        'w-full bg-background group/form-container shrink-0',
        messages.length > 0
          ? 'sticky bottom-0 px-2 pb-2 md:pb-4'
          : 'px-4 md:px-6'
      )}
    >
      {messages.length === 0 ? (
        <>
          {/* Full-bleed three-body field behind the hero; the field lifts the
              dance to ~32% height so the suns sit above the heading. Idle (and
              on desktop) the hero is vertically CENTRED — the "Ask" banner +
              field sit up top and the composer lands in the middle. But on a
              PHONE while the composer is FOCUSED, centring is harmful: the
              on-screen keyboard shrinks the viewport and the auto-growing
              textarea keeps re-centring, pushing the line you're typing out of
              view. So when focused on mobile, TOP-ALIGN the hero (composer
              anchored near the top, above the keyboard; the scrollable parent
              keeps the caret in view as it grows). Desktop stays centred. */}
          <section
            className={cn(
              'relative flex min-h-[68vh] w-full flex-col items-center',
              isInputFocused
                ? 'justify-start pt-6 md:justify-center md:pt-0'
                : 'justify-center'
            )}
          >
            <WildBreathField className="pointer-events-none absolute inset-0 z-0" />
            {/* Radial scrim for text legibility over the field. Dark mode
                darkens the centre; light mode lifts it with a soft white wash.
                Two stacked divs so the gradient follows the theme class. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-[1] dark:hidden"
              style={{
                background:
                  'radial-gradient(58% 52% at 50% 42%, rgba(255,255,255,0.55) 0%, rgba(255,255,255,0.22) 46%, transparent 74%)'
              }}
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-[1] hidden dark:block"
              style={{
                background:
                  'radial-gradient(58% 52% at 50% 42%, rgba(6,5,12,0.6) 0%, rgba(6,5,12,0.22) 46%, transparent 74%)'
              }}
            />
            <div className="relative z-10 flex w-full flex-col items-center">
              <div className="mb-6 flex flex-col items-center gap-2 md:mb-10 md:gap-4">
                <AskHeadline />
              </div>
              {uploadedFiles.length > 0 && (
                <UploadedFileList
                  files={uploadedFiles}
                  onRemove={handleFileRemove}
                />
              )}
              {composer}
            </div>
          </section>

          {/* Discover briefing below the hero. */}
          <div className="mx-auto w-full max-w-6xl px-4 pb-16 md:px-6">
            {showNewsWidget && <DiscoverBriefing />}
          </div>
        </>
      ) : (
        <>
          {uploadedFiles.length > 0 && (
            <UploadedFileList
              files={uploadedFiles}
              onRemove={handleFileRemove}
            />
          )}
          {composer}
        </>
      )}
    </div>
  )
}
