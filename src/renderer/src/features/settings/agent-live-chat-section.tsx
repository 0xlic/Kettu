// Per-agent Live Chat pool participation & voice settings inside Settings › Agents › [Agent].

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentStatus } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import {
  isLiveChatAgentEnabled,
  isLiveChatSupportedHarness,
  type LiveChatPoolStatus,
  type LiveChatVoiceOption,
} from '@shared/live-chat'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, Pill, SettingSelect, SettingSwitch } from './controls'
import { GroupLabel, RowFrame, RowGroup, RowText } from './rows'
import { useApply } from './use-apply'

export function AgentLiveChatSection({
  status,
  officialDisabled = false,
}: {
  status: AgentStatus
  officialDisabled?: boolean
}) {
  const { t } = useTranslation('settings')
  const { request, useSettingsStore, useAgentsStore } = useHostScope()
  const [apply, applyError] = useApply()

  const globalEnabled = useSettingsStore(
    (s) => s.settings.general.liveChat ?? DEFAULT_SETTINGS.general.liveChat,
  )
  const disabledAgents = useSettingsStore(
    (s) =>
      s.settings.general.liveChatDisabledAgents ?? DEFAULT_SETTINGS.general.liveChatDisabledAgents,
  )
  const voice = useSettingsStore(
    (s) => s.settings.general.liveChatVoice ?? DEFAULT_SETTINGS.general.liveChatVoice,
  )
  const allAgents = useAgentsStore((s) => s.byId)

  const [poolStatus, setPoolStatus] = useState<LiveChatPoolStatus | null>(null)
  const [voices, setVoices] = useState<LiveChatVoiceOption[]>([])
  const [voicesLoaded, setVoicesLoaded] = useState(false)

  const supported = isLiveChatSupportedHarness(harnessOf(status.id))
  const isSubscription = status.account?.kind === 'account'
  const isSignedIn = status.signIn !== 'required'
  const isExpired = status.credentialExpired === true
  const isAgentOff = status.disabled === true
  const eligible = !isAgentOff && !officialDisabled && isSubscription && isSignedIn && !isExpired
  const included = isLiveChatAgentEnabled(status.id, disabledAgents)

  useEffect(() => {
    if (!supported) return
    let cancelled = false
    void request('liveChat.status', undefined)
      .then((res) => {
        if (!cancelled) setPoolStatus(res)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [
    supported,
    request,
    status.id,
    globalEnabled,
    disabledAgents,
    status.signIn,
    status.account?.kind,
  ])

  useEffect(() => {
    if (!supported || !globalEnabled || !eligible || voicesLoaded) return
    let cancelled = false
    void request('liveChat.voices', { agentId: status.id })
      .then((res) => {
        if (!cancelled) {
          setVoices(res.voices)
          setVoicesLoaded(true)
        }
      })
      .catch(() => {
        if (!cancelled) setVoicesLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [supported, globalEnabled, eligible, voicesLoaded, request, status.id])

  const poolEligibleCount = useMemo(() => {
    if (poolStatus) {
      return poolStatus.accounts.filter((a) => a.eligible && a.enabled).length
    }
    return Object.values(allAgents).filter(
      (agent): agent is AgentStatus =>
        Boolean(agent) &&
        isLiveChatSupportedHarness(harnessOf(agent!.id)) &&
        !agent!.disabled &&
        agent!.account?.kind === 'account' &&
        agent!.signIn !== 'required' &&
        !agent!.credentialExpired &&
        isLiveChatAgentEnabled(agent!.id, disabledAgents),
    ).length
  }, [poolStatus, allAgents, disabledAgents])

  const voiceOptions = useMemo(() => {
    const base: { value: string; label: string; hint?: string }[] = [
      { value: '', label: t('agents.liveChat.voiceAuto') },
      ...voices.map((option) => ({
        value: option.id,
        label: option.name,
        hint: option.description,
      })),
    ]
    if (voice && !base.some((o) => o.value === voice)) {
      base.push({ value: voice, label: voice })
    }
    return base
  }, [voices, voice, t])

  if (!supported) return null

  const toggleIncluded = (next: boolean) => {
    const others = disabledAgents.filter((id) => id !== status.id)
    apply({
      general: {
        liveChatDisabledAgents: next ? others : [...others, status.id],
      },
    })
  }

  let statusDescription: string
  let pillLabel: string
  let pillTone: 'success' | 'warning' | 'neutral'

  if (!globalEnabled) {
    statusDescription = t('agents.liveChat.globalDisabledNote')
    pillLabel = t('agents.liveChat.status.globalOff')
    pillTone = 'neutral'
  } else if (isAgentOff) {
    statusDescription = t('agents.liveChat.agentTurnedOff')
    pillLabel = t('agents.liveChat.status.unavailable')
    pillTone = 'neutral'
  } else if (officialDisabled) {
    statusDescription = t('agents.liveChat.officialDisabled')
    pillLabel = t('agents.liveChat.status.unavailable')
    pillTone = 'neutral'
  } else if (isExpired) {
    statusDescription = t('agents.liveChat.credentialExpired')
    pillLabel = t('agents.liveChat.status.expired')
    pillTone = 'warning'
  } else if (!isSignedIn) {
    statusDescription = t('agents.liveChat.needsSignIn')
    pillLabel = t('agents.liveChat.status.signedOut')
    pillTone = 'warning'
  } else if (!isSubscription) {
    statusDescription = t('agents.liveChat.needsSubscription')
    pillLabel = t('agents.liveChat.status.noSubscription')
    pillTone = 'neutral'
  } else if (!included) {
    statusDescription = t('agents.liveChat.excludedNote', { count: poolEligibleCount })
    pillLabel = t('agents.liveChat.status.excluded')
    pillTone = 'neutral'
  } else {
    statusDescription = t('agents.liveChat.poolEligible', { count: poolEligibleCount })
    pillLabel = t('agents.liveChat.status.ready')
    pillTone = 'success'
  }

  return (
    <section className="k-group" aria-label={t('agents.liveChat.group')}>
      <GroupLabel group={{ id: 'live-chat', label: t('agents.liveChat.group') }} />
      <RowGroup>
        <RowFrame
          text={<RowText name={t('agents.liveChat.includeName')} description={statusDescription} />}
        >
          <ControlError error={applyError} />
          <Pill tone={pillTone}>{pillLabel}</Pill>
          <SettingSwitch
            label={t('agents.liveChat.includeName')}
            checked={included}
            disabled={!globalEnabled}
            onChange={toggleIncluded}
          />
        </RowFrame>

        {globalEnabled && eligible && (
          <RowFrame
            text={
              <RowText
                name={t('agents.liveChat.voiceName')}
                description={t('agents.liveChat.voiceDesc')}
              />
            }
          >
            <SettingSelect
              label={t('agents.liveChat.voiceName')}
              value={voice}
              options={voiceOptions}
              onChange={(nextVoice) => apply({ general: { liveChatVoice: nextVoice } })}
            />
          </RowFrame>
        )}
      </RowGroup>
    </section>
  )
}
