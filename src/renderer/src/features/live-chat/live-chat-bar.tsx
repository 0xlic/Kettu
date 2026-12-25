// Restrained inline Live Chat bar rendered above the Composer ONLY while active for the session.

import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  CallEnd01Icon,
  Cancel01Icon,
  MailSend01Icon,
  Mic01Icon,
  MicOff01Icon,
  RefreshIcon,
  Settings01Icon,
  SparklesIcon,
  UserSwitchIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { LiveChatState, LiveChatTranscriptEntry } from '@shared/live-chat'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { toast } from '@renderer/components/ui/toast'
import { cn } from '@renderer/lib/utils'
import { useLiveChatStore } from '@renderer/stores/live-chat'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { openSettings, openSettingsRow } from '@renderer/stores/view'

const METER_WEIGHTS = [0.55, 0.9, 1, 0.65] as const

function statusDotClass(state: LiveChatState, muted: boolean): string {
  switch (state) {
    case 'speaking':
      return 'bg-(--send)'
    case 'listening':
      return muted ? 'bg-(--text-tertiary)' : 'bg-(--success)'
    case 'connecting':
    case 'switching':
      return 'bg-(--warning) animate-pulse motion-reduce:animate-none'
    case 'error':
      return 'bg-(--danger)'
    default:
      return 'bg-(--text-tertiary)'
  }
}

function VoiceLevelMeter({
  level,
  speaking,
  muted,
}: {
  level: number
  speaking: boolean
  muted: boolean
}) {
  const clamped = muted && !speaking ? 0 : Math.min(1, Math.max(0, level))
  const barTone = speaking ? 'bg-(--send)' : muted ? 'bg-(--border-strong)' : 'bg-(--success)'
  return (
    <span aria-hidden="true" className="inline-flex h-3.5 items-center gap-0.5 px-0.5">
      {METER_WEIGHTS.map((weight, idx) => {
        const scale = Math.max(0.22, Math.min(1, 0.22 + clamped * weight * 0.95))
        return (
          <span
            key={idx}
            className={cn(
              'h-3 w-0.5 origin-center rounded-full transition-transform duration-75 motion-reduce:transition-none',
              barTone,
            )}
            style={{ transform: `scaleY(${scale.toFixed(2)})` }}
          />
        )
      })}
    </span>
  )
}

function buildDispatchCandidate(transcripts: readonly LiveChatTranscriptEntry[]): string {
  for (let i = transcripts.length - 1; i >= 0; i--) {
    const entry = transcripts[i]
    if (entry && entry.role === 'assistant' && entry.text.trim()) {
      return entry.text.trim()
    }
  }
  const recent = transcripts
    .filter((entry) => entry.role !== 'system' && entry.text.trim())
    .slice(-4)
    .map((entry) => `${entry.role === 'user' ? 'User' : 'Assistant'}: ${entry.text.trim()}`)
  return recent.join('\n')
}

export function LiveChatBar({ sessionId }: { sessionId: string }) {
  const active = useLiveChatStore((s) => s.sessionId === sessionId && s.state !== 'idle')
  return (
    <AnimatePresence initial={false}>
      {active ? <LiveChatBarInner key="live-chat-bar" sessionId={sessionId} /> : null}
    </AnimatePresence>
  )
}

function LiveChatBarInner({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation('session')
  const state = useLiveChatStore((s) => s.state)
  const accountLabel = useLiveChatStore((s) => s.accountLabel)
  const muted = useLiveChatStore((s) => s.muted)
  const expanded = useLiveChatStore((s) => s.expanded)
  const inputLevel = useLiveChatStore((s) => s.inputLevel)
  const outputLevel = useLiveChatStore((s) => s.outputLevel)
  const transcripts = useLiveChatStore((s) => s.transcripts)
  const error = useLiveChatStore((s) => s.error)
  const errorKind = useLiveChatStore((s) => s.errorKind)
  const switchedFrom = useLiveChatStore((s) => s.switchedFrom)
  const poolStatus = useLiveChatStore((s) => s.poolStatus)
  const start = useLiveChatStore((s) => s.start)
  const stop = useLiveChatStore((s) => s.stop)
  const dismissError = useLiveChatStore((s) => s.dismissError)
  const toggleMute = useLiveChatStore((s) => s.toggleMute)
  const toggleExpanded = useLiveChatStore((s) => s.toggleExpanded)
  const sendText = useLiveChatStore((s) => s.sendText)
  const dispatchToAgent = useLiveChatStore((s) => s.dispatchToAgent)
  const switchAccount = useLiveChatStore((s) => s.switchAccount)

  const [note, setNote] = useState('')
  const [sendingNote, setSendingNote] = useState(false)
  const [dispatching, setDispatching] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)

  const eligiblePoolCount = useMemo(
    () =>
      (poolStatus?.accounts ?? []).filter((account) => account.eligible && account.enabled).length,
    [poolStatus],
  )
  const canSwitchAccount =
    eligiblePoolCount > 1 && state !== 'connecting' && state !== 'switching' && state !== 'error'
  const showMeter = state === 'listening' || state === 'speaking'
  const activeLevel = state === 'speaking' ? outputLevel : inputLevel
  const reduced = prefersReducedMotion()

  useEffect(() => {
    if (!expanded) return
    const list = listRef.current
    if (!list) return
    list.scrollTop = list.scrollHeight
  }, [expanded, transcripts])

  const stateLabel =
    state === 'connecting'
      ? t('liveChat.state.connecting')
      : state === 'listening'
        ? muted
          ? t('liveChat.state.muted')
          : t('liveChat.state.listening')
        : state === 'speaking'
          ? t('liveChat.state.speaking')
          : state === 'switching'
            ? t('liveChat.state.switching')
            : t('liveChat.state.error')

  const handleSendNote = async () => {
    const trimmed = note.trim()
    if (!trimmed || sendingNote) return
    setSendingNote(true)
    setNote('')
    try {
      await sendText(trimmed)
    } catch {
      setNote(trimmed)
    } finally {
      setSendingNote(false)
    }
  }

  const dispatchSource = note.trim() || buildDispatchCandidate(transcripts)
  const canDispatch =
    Boolean(dispatchSource) && !dispatching && state !== 'connecting' && state !== 'error'

  const handleDispatch = async () => {
    const prompt = note.trim() || buildDispatchCandidate(transcripts)
    if (!prompt || dispatching) return
    setDispatching(true)
    try {
      const ok = await dispatchToAgent(prompt)
      if (ok) {
        if (note.trim()) setNote('')
        toast(t('liveChat.dispatch.sentToast'), undefined, { tone: 'info' })
      }
    } finally {
      setDispatching(false)
    }
  }

  const errorMessageText =
    errorKind === 'disabled'
      ? t('liveChat.error.disabled')
      : errorKind === 'no-account'
        ? t('liveChat.error.noAccount')
        : errorKind === 'mic-denied'
          ? t('liveChat.error.micDenied')
          : error || t('liveChat.error.generic')

  return (
    <motion.div
      role="region"
      aria-label={t('liveChat.regionLabel')}
      initial={reduced ? { opacity: 1 } : { opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
      transition={{ duration: reduced ? 0 : 0.16 }}
      className={cn(
        'overflow-hidden rounded-xl border bg-(--bg-surface) text-(--text-primary)',
        state === 'error' ? 'border-(--danger-border)' : 'border-(--border-default)',
      )}
    >
      {/* Compact always-visible header while active */}
      <div className="flex min-h-10 items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            aria-hidden="true"
            className={cn('size-2 shrink-0 rounded-full', statusDotClass(state, muted))}
          />
          {showMeter && (
            <VoiceLevelMeter level={activeLevel} speaking={state === 'speaking'} muted={muted} />
          )}
          <span className="shrink-0 text-xs font-medium text-(--text-primary)">{stateLabel}</span>

          {accountLabel &&
            state !== 'error' &&
            (canSwitchAccount ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      onClick={() => void switchAccount()}
                      className="inline-flex max-w-44 items-center gap-1 rounded-full bg-(--bg-subtle) px-2 py-0.5 text-[11px] text-(--text-secondary) transition-colors hover:bg-(--bg-hover) hover:text-(--text-primary)"
                    >
                      <span className="truncate">{accountLabel}</span>
                      <HugeiconsIcon
                        icon={UserSwitchIcon}
                        strokeWidth={1.9}
                        aria-hidden
                        className="size-3 shrink-0"
                      />
                    </button>
                  }
                />
                <TooltipContent>{t('liveChat.actions.switchAccount')}</TooltipContent>
              </Tooltip>
            ) : (
              <span className="max-w-44 truncate rounded-full bg-(--bg-subtle) px-2 py-0.5 text-[11px] text-(--text-secondary)">
                {accountLabel}
              </span>
            ))}

          {switchedFrom && state !== 'error' && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="hidden max-w-36 truncate rounded-full bg-(--bg-subtle) px-2 py-0.5 text-[11px] text-(--text-tertiary) sm:inline-block">
                    {t('liveChat.switchedNotice')}
                  </span>
                }
              />
              <TooltipContent>
                {t('liveChat.switchedReason', { reason: switchedFrom.reason })}
              </TooltipContent>
            </Tooltip>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {state !== 'error' ? (
            <>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={muted ? t('liveChat.actions.unmute') : t('liveChat.actions.mute')}
                      aria-pressed={muted}
                      onClick={toggleMute}
                      className={cn(
                        muted && 'bg-(--danger-tint) text-(--danger) hover:bg-(--danger-tint)',
                      )}
                    >
                      <HugeiconsIcon
                        icon={muted ? MicOff01Icon : Mic01Icon}
                        strokeWidth={1.9}
                        aria-hidden
                        className="size-3.5"
                      />
                    </Button>
                  }
                />
                <TooltipContent>
                  {muted ? t('liveChat.actions.unmute') : t('liveChat.actions.mute')}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="xs"
                      aria-label={
                        expanded ? t('liveChat.actions.collapse') : t('liveChat.actions.expand')
                      }
                      aria-expanded={expanded}
                      onClick={toggleExpanded}
                      className="gap-1 px-1.5 text-(--text-secondary)"
                    >
                      {transcripts.length > 0 && (
                        <span className="text-[11px] tabular-nums text-(--text-tertiary)">
                          {transcripts.length}
                        </span>
                      )}
                      <HugeiconsIcon
                        icon={expanded ? ArrowDown01Icon : ArrowUp01Icon}
                        strokeWidth={1.9}
                        aria-hidden
                        className="size-3.5"
                      />
                    </Button>
                  }
                />
                <TooltipContent>
                  {expanded ? t('liveChat.actions.collapse') : t('liveChat.actions.expand')}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="destructive-tint"
                      size="icon-xs"
                      aria-label={t('liveChat.actions.hangUp')}
                      onClick={() => void stop()}
                    >
                      <HugeiconsIcon
                        icon={CallEnd01Icon}
                        strokeWidth={1.9}
                        aria-hidden
                        className="size-3.5"
                      />
                    </Button>
                  }
                />
                <TooltipContent>{t('liveChat.actions.hangUp')}</TooltipContent>
              </Tooltip>
            </>
          ) : (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('liveChat.actions.dismiss')}
                    onClick={dismissError}
                  >
                    <HugeiconsIcon
                      icon={Cancel01Icon}
                      strokeWidth={1.9}
                      aria-hidden
                      className="size-3.5"
                    />
                  </Button>
                }
              />
              <TooltipContent>{t('liveChat.actions.dismiss')}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Inline error body */}
      {state === 'error' && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-(--danger-border) bg-(--danger-tint) px-3 py-2 text-xs">
          <p className="min-w-0 flex-1 text-(--danger)">{errorMessageText}</p>
          <div className="flex shrink-0 items-center gap-1.5">
            {errorKind === 'disabled' && (
              <Button
                variant="outline"
                size="xs"
                onClick={() => openSettingsRow('conversation', null, 'live-chat')}
              >
                <HugeiconsIcon
                  icon={Settings01Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3"
                />
                {t('liveChat.actions.openSettings')}
              </Button>
            )}
            {errorKind === 'no-account' && (
              <Button variant="outline" size="xs" onClick={() => openSettings('agents')}>
                <HugeiconsIcon
                  icon={Settings01Icon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3"
                />
                {t('liveChat.actions.openAgentsSettings')}
              </Button>
            )}
            {(errorKind === 'mic-denied' || errorKind === 'runtime') && (
              <Button variant="outline" size="xs" onClick={() => void start(sessionId)}>
                <HugeiconsIcon
                  icon={RefreshIcon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3"
                />
                {t('liveChat.actions.retry')}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Expandable live transcript + quick note / dispatch panel */}
      <AnimatePresence initial={false}>
        {expanded && state !== 'error' && (
          <motion.div
            key="live-chat-drawer"
            initial={reduced ? { opacity: 1 } : { height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.18 }}
            className="overflow-hidden border-t border-(--border-subtle)"
          >
            <div
              ref={listRef}
              className="flex max-h-60 flex-col gap-1.5 overflow-y-auto px-3 py-2.5 text-xs"
            >
              {transcripts.length === 0 ? (
                <p className="py-4 text-center text-(--text-tertiary)">
                  {t('liveChat.transcript.empty')}
                </p>
              ) : (
                transcripts.map((entry) => (
                  <div
                    key={entry.id}
                    className={cn(
                      'flex flex-col gap-0.5 rounded-lg px-2.5 py-1.5 leading-relaxed',
                      entry.role === 'user' && 'ml-8 bg-(--bg-subtle) text-(--text-primary)',
                      entry.role === 'assistant' &&
                        'mr-8 border border-(--border-subtle) bg-(--bg-surface) text-(--text-primary)',
                      entry.role === 'system' &&
                        'border border-(--border-subtle) bg-(--success-tint) text-(--success)',
                    )}
                  >
                    <span className="text-[10px] font-medium tracking-wide text-(--text-tertiary)">
                      {entry.role === 'user'
                        ? t('liveChat.transcript.you')
                        : entry.role === 'assistant'
                          ? t('liveChat.transcript.assistant')
                          : t('liveChat.transcript.dispatched')}
                    </span>
                    <span className="whitespace-pre-wrap break-words">{entry.text}</span>
                  </div>
                ))
              )}
            </div>

            <div className="flex items-center gap-1.5 border-t border-(--border-subtle) bg-(--bg-subtle) px-3 py-2">
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229
                  ) {
                    e.preventDefault()
                    void handleSendNote()
                  }
                }}
                placeholder={t('liveChat.notePlaceholder')}
                aria-label={t('liveChat.notePlaceholder')}
                disabled={sendingNote}
                className="h-7 min-w-0 flex-1 rounded-lg border border-(--border-default) bg-(--bg-surface) px-2.5 text-xs text-(--text-primary) placeholder:text-(--text-placeholder) outline-none focus:border-(--focus)"
              />
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('liveChat.actions.sendNote')}
                      disabled={!note.trim() || sendingNote}
                      onClick={() => void handleSendNote()}
                    >
                      <HugeiconsIcon
                        icon={MailSend01Icon}
                        strokeWidth={1.9}
                        aria-hidden
                        className="size-3.5"
                      />
                    </Button>
                  }
                />
                <TooltipContent>{t('liveChat.actions.sendNote')}</TooltipContent>
              </Tooltip>
              <Button
                variant="outline"
                size="xs"
                disabled={!canDispatch}
                onClick={() => void handleDispatch()}
              >
                <HugeiconsIcon
                  icon={SparklesIcon}
                  strokeWidth={1.9}
                  aria-hidden
                  className="size-3"
                />
                {t('liveChat.dispatch.sendToAgent')}
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
