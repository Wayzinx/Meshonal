import type { DeviceAgentCapability, StewardRuntime } from '@meshonal/core'
import { EFFORT_LABEL, type Effort } from '../harness-picker/types'
import { useRuntimeCatalog } from '../harness-picker/use-catalog'
import { SelectMenu } from '../ui'
import { deviceModelEfforts, deviceModelIds, pickDeviceModel } from './talk'

type Props = { runtime: StewardRuntime; agent: DeviceAgentCapability; onChange: (next: StewardRuntime) => void }
const effortLabel = (value: Effort) => `${EFFORT_LABEL[value]}档`

function DeviceEffortPicker({ runtime, agent, onChange }: Props) {
  const catalog = useRuntimeCatalog()
  const efforts = deviceModelEfforts(agent, runtime.model, catalog.data)
  const fallback = catalog.loading ? '正在读取思考档位' : '未确认该模型的可选档位，沿用设备设置'
  const options = [
    { value: '' as const, label: '默认强度', description: efforts.length ? '沿用设备上该模型的设置' : fallback },
    ...efforts.map(value => ({ value, label: effortLabel(value) })),
    ...(runtime.effort && !efforts.includes(runtime.effort) ? [{ value: runtime.effort, label: effortLabel(runtime.effort), disabled: true }] : []),
  ]
  return <SelectMenu<Effort | ''> size="sm" className="btn-ghost talk-effort" ariaLabel="思考强度" value={runtime.effort ?? ''}
    options={options} onChange={effort => onChange({ ...runtime, effort: effort || undefined })} />
}

export function DeviceRuntimePicker({ runtime, agent, onChange }: Props) {
  const models = deviceModelIds(agent)
  const model = runtime.model ?? ''
  return (
    <>
      <SelectMenu size="sm" className="btn-ghost talk-model" ariaLabel="模型" value={model}
        options={[
          { value: '', label: '默认模型', description: models.length ? '沿用设备配置；选定模型后可查看思考强度' : '设备未上报可选模型，沿用 Agent 的默认配置' },
          ...models.map(id => ({ value: id, label: id })),
          ...(model && !models.includes(model) ? [{ value: model, label: model, disabled: true, description: '设备当前未上报该模型，请重新选择' }] : []),
        ]}
        onChange={id => onChange(pickDeviceModel(runtime, id || undefined))} />
      {model && models.includes(model) && <DeviceEffortPicker key={model} runtime={runtime} agent={agent} onChange={onChange} />}
    </>
  )
}
