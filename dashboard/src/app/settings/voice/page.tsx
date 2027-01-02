'use client'

import { useState, useEffect } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { getVoiceConfig, updateVoiceConfig } from '@/lib/api'
import type { VoiceConfig } from '@/lib/api'

/**
 * Voice settings — which locally installed agent CLI speaks AS the brain on
 * the Ask page, and with which models. OFF by default; turning it on is a
 * deliberate choice made here. Backends the machine does not have are shown
 * but disabled.
 */
export default function VoiceSettingsPage() {
  const queryClient = useQueryClient()

  const configQuery = useQuery({
    queryKey: ['voice-config'],
    queryFn: () => getVoiceConfig(),
  })

  const [backend, setBackend] = useState<VoiceConfig['backend']>('off')
  const [askModel, setAskModel] = useState('')
  const [reflectionModel, setReflectionModel] = useState('')
  const [saveMessage, setSaveMessage] = useState<{
    type: 'success' | 'error'
    text: string
  } | null>(null)

  useEffect(() => {
    if (configQuery.data) {
      setBackend(configQuery.data.config.backend)
      setAskModel(configQuery.data.config.askModel)
      setReflectionModel(configQuery.data.config.reflectionModel)
    }
  }, [configQuery.data])

  const mutation = useMutation({
    mutationFn: (config: VoiceConfig) => updateVoiceConfig(config),
    onSuccess: () => {
      setSaveMessage({ type: 'success', text: 'Voice settings saved.' })
      queryClient.invalidateQueries({ queryKey: ['voice-config'] })
    },
    onError: () => {
      setSaveMessage({ type: 'error', text: 'Could not save voice settings.' })
    },
  })

  const available = configQuery.data?.available ?? { claude: false, copilot: false }
  const defaults = configQuery.data?.defaults

  return (
    <div style={{ maxWidth: '640px' }}>
      <h1>Voice</h1>
      <p style={{ opacity: 0.75 }}>
        When the voice is on, the brain answers Ask questions in its own words, synthesized by a
        locally installed agent under your existing subscription — retrieved memories stay visible
        underneath as receipts. Off means answers stay retrieval-only.
      </p>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', marginTop: '1.5rem' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
          <span>Backend</span>
          <select
            value={backend}
            onChange={(e) => setBackend(e.target.value as VoiceConfig['backend'])}
          >
            <option value="off">off — retrieval only</option>
            <option value="claude" disabled={!available.claude}>
              Claude Code{available.claude ? '' : ' (not installed here)'}
            </option>
            <option value="copilot" disabled={!available.copilot}>
              Copilot CLI{available.copilot ? '' : ' (not installed here)'}
            </option>
          </select>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
          <span>Ask model</span>
          <input
            type="text"
            list="voice-model-options"
            value={askModel}
            onChange={(e) => setAskModel(e.target.value)}
            placeholder={
              backend === 'claude' && defaults
                ? `${defaults.claude.askModel} (default)`
                : 'backend default'
            }
          />
          <span style={{ fontSize: '0.75rem', opacity: 0.6 }}>
            Defaults favor speed. Pick a stronger model (sonnet, opus) when you want deeper
            reasoning per answer — it costs a few more seconds per ask.
          </span>
        </label>

        <label style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
          <span>Reflection model (nightly)</span>
          <input
            type="text"
            list="voice-model-options"
            value={reflectionModel}
            onChange={(e) => setReflectionModel(e.target.value)}
            placeholder={
              backend === 'claude' && defaults
                ? `${defaults.claude.reflectionModel} (default)`
                : 'backend default'
            }
          />
          <span style={{ fontSize: '0.75rem', opacity: 0.6 }}>
            Runs once a night — a stronger model here costs almost nothing.
          </span>
        </label>

        {backend === 'claude' && (
          <datalist id="voice-model-options">
            <option value="claude-haiku-4-5">fast, light</option>
            <option value="claude-sonnet-5">stronger reasoning</option>
            <option value="claude-opus-5">deep reasoning</option>
          </datalist>
        )}
        {backend === 'copilot' && (
          <datalist id="voice-model-options">
            <option value="claude-sonnet-4.5" />
            <option value="gpt-5" />
          </datalist>
        )}

        <div>
          <button
            onClick={() => {
              setSaveMessage(null)
              mutation.mutate({ backend, askModel, reflectionModel })
            }}
            disabled={mutation.isPending || configQuery.isLoading}
          >
            Save
          </button>
        </div>

        {saveMessage && (
          <p role="status" style={{ color: saveMessage.type === 'error' ? 'crimson' : 'inherit' }}>
            {saveMessage.text}
          </p>
        )}
      </div>
    </div>
  )
}
