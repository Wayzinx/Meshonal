import { describe, expect, it } from 'vitest'
import { resolveLivePhase } from './live-phase'

describe('Steward 实时阶段判定（resolveLivePhase）', () => {
  it('过渡句之后执行完工具进入思考间隙时，保持单一进行态活动组在过渡句下方且不卡住光标', () => {
    const phase = resolveLivePhase({
      live: true,
      text: '我去查一下。',
      hasThinking: false,
      toolCount: 4,
      hasRunningTool: false,
      textGrowing: false,
      preambleText: '我去查一下。',
    })
    expect(phase).toEqual({
      activityActive: true,
      textBeforeActivity: true,
      showTextCaret: false,
      showLiveStatus: false,
    })
  })

  it('中途刷新进入同一思考间隙时，单行短过渡句同样不提前收拢为过去式也不显示双活态', () => {
    const phase = resolveLivePhase({
      live: true,
      text: '我去查一下。',
      hasThinking: false,
      toolCount: 4,
      hasRunningTool: false,
      textGrowing: false,
    })
    expect(phase).toEqual({
      activityActive: true,
      textBeforeActivity: true,
      showTextCaret: false,
      showLiveStatus: false,
    })
  })

  it('正式回答开始流式吐字后，活动组收拢至正文上方，仅正文显示打字光标且不重复展示底部状态', () => {
    const phase = resolveLivePhase({
      live: true,
      text: '查到了，Lead 已经收到这条消息。',
      hasThinking: true,
      toolCount: 4,
      hasRunningTool: false,
      textGrowing: true,
      seenTextAfterTools: true,
    })
    expect(phase).toEqual({
      activityActive: false,
      textBeforeActivity: false,
      showTextCaret: true,
      showLiveStatus: false,
    })
  })

  it('正式回答中途停顿时收起光标，仅由底部状态承接思考态', () => {
    const phase = resolveLivePhase({
      live: true,
      text: '查到了，正在整理细节。',
      hasThinking: true,
      toolCount: 4,
      hasRunningTool: false,
      textGrowing: false,
      seenTextAfterTools: true,
    })
    expect(phase).toEqual({
      activityActive: false,
      textBeforeActivity: false,
      showTextCaret: false,
      showLiveStatus: true,
    })
  })

  it('回复结束后所有进行态与光标全部收起', () => {
    const phase = resolveLivePhase({
      live: false,
      text: '已确认 Lead 收到。',
      hasThinking: true,
      toolCount: 4,
      hasRunningTool: false,
      textGrowing: false,
    })
    expect(phase).toEqual({
      activityActive: false,
      textBeforeActivity: false,
      showTextCaret: false,
      showLiveStatus: false,
    })
  })
})
