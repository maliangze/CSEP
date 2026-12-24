import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { modelPreferenceKey, readDefaultModel, saveDefaultModel, type ModelPreferenceScope } from '../../shared/model-preferences'

interface ModelPreference {
  defaultModelId: string
  selectedModelId: string
  systemDefaultModelId: string
  error: string | null
  save: (modelId: string) => void
}

const ModelPreferenceContext = createContext<ModelPreference>({ defaultModelId: '', selectedModelId: '', systemDefaultModelId: '', error: null, save: () => {} })

function preferenceStorage(): Storage | null {
  try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null }
}

export function ModelPreferenceProvider({ scope, children }: { scope: ModelPreferenceScope; children: ReactNode }) {
  return <ScopedModelPreference key={modelPreferenceKey(scope)} scope={scope}>{children}</ScopedModelPreference>
}

function ScopedModelPreference({ scope, children }: { scope: ModelPreferenceScope; children: ReactNode }) {
  const key = modelPreferenceKey(scope)
  const [selectedModelId, setSelectedModelId] = useState(() => readDefaultModel(preferenceStorage(), key))
  const [systemDefaultModelId, setSystemDefaultModelId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const followsSystem = selectedModelId === ''
  useEffect(() => {
    const getConfig = window.electronAPI?.getEnterpriseModelConfig
    if (!key || !followsSystem || !getConfig) return

    let request = 0
    const refresh = () => {
      const current = ++request
      void getConfig().then(result => {
        if (current === request && result.success && result.data) setSystemDefaultModelId(result.data.defaultChatModel)
      }).catch(() => {
        // Retain the last successful value. Before the first success, use the existing authorized fallback.
      })
    }
    refresh()
    window.addEventListener('focus', refresh)
    return () => {
      request++
      window.removeEventListener('focus', refresh)
    }
  }, [key, followsSystem])
  const save = (modelId: string): void => {
    if (!saveDefaultModel(preferenceStorage(), key, modelId)) {
      setError('默认模型保存失败，请重试。')
      return
    }
    setSelectedModelId(modelId)
    setError(null)
  }
  const defaultModelId = selectedModelId || systemDefaultModelId
  return <ModelPreferenceContext.Provider value={{ defaultModelId, selectedModelId, systemDefaultModelId, error, save }}>{children}</ModelPreferenceContext.Provider>
}

export function useModelPreference(): ModelPreference {
  return useContext(ModelPreferenceContext)
}
