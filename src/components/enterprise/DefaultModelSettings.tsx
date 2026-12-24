import { useModelPreference } from '../workspace/model-preference-scope'

export function DefaultModelSettings({ models }: { models: readonly string[] }) {
  const { selectedModelId, systemDefaultModelId, error, save } = useModelPreference()
  const unavailable = Boolean(selectedModelId && !models.includes(selectedModelId))
  return <div className="ent-default-model-settings">
    <div className="ent-default-model-label"><label htmlFor="client-default-model">默认模型</label><small id="client-default-model-description">新建工作时优先使用的模型。跟随系统默认时读取企业的默认会话模型。</small></div>
    <select id="client-default-model" aria-describedby="client-default-model-description" value={selectedModelId} onChange={event => save(event.target.value)}>
      <option value="">{systemDefaultModelId ? `跟随系统默认（${systemDefaultModelId}）` : '跟随系统默认'}</option>
      {unavailable ? <option value={selectedModelId} disabled>{selectedModelId}（当前不可用）</option> : null}
      {models.map(model => <option key={model} value={model}>{model}</option>)}
    </select>
    {error ? <p className="ent-profile-error" role="alert">{error}</p> : null}
  </div>
}
