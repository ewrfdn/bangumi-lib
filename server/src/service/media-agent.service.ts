import type { AgentManager } from '../agent/AgentManager.ts'
import type { AgentRunResult } from '../agent/types.ts'
import type { BangumiAgentContext } from '../agent/agents/bangumi.agent.ts'
import type { DanmakuAgentContext } from '../agent/agents/danmaku.agent.ts'
import type { EpisodeAgentContext } from '../agent/agents/episode.agent.ts'
import type { AiConfig } from '../types.ts'

/**
 * 扫描器交给 Agent 的上下文：目录只带扫描器真正提供的字段，
 * 媒体库必须带根目录，工具要用它解析相对路径。
 */
export type MediaAgentContext = BangumiAgentContext & { signal?: AbortSignal }
export type EpisodeParseAgentContext = EpisodeAgentContext & { signal?: AbortSignal }
export type EpisodeParseAgentResult = AgentRunResult & { toolFailed?: boolean }
export type DanmakuScanAgentContext = DanmakuAgentContext & { signal?: AbortSignal }
export type DanmakuScanAgentResult = AgentRunResult & { toolFailed?: boolean }

/** AI 配置只读取是否启用；不依赖密钥相关方法。 */
interface AiSettingsLike {
  publicConfig(): Pick<AiConfig, 'enabled'>
}

export interface MediaAgentService {
  enabled(): boolean
  classify(context: MediaAgentContext): Promise<AgentRunResult>
  parseEpisodes(context: EpisodeParseAgentContext): Promise<EpisodeParseAgentResult>
  associateDanmaku(context: DanmakuScanAgentContext): Promise<DanmakuScanAgentResult>
}

export interface MediaAgentDependencies {
  aiSettings: AiSettingsLike
  agents: AgentManager
}

/**
 * 扫描服务与 AgentManager 之间的薄适配层：
 * 判断模型是否可用，并把目录上下文交给注册好的 agent。
 */
export function createMediaAgentService({ aiSettings, agents }: MediaAgentDependencies): MediaAgentService {
  return {
    enabled(): boolean {
      try { return aiSettings.publicConfig().enabled } catch { return false }
    },
    classify(context: MediaAgentContext): Promise<AgentRunResult> {
      return agents.run('bangumi', context, { signal: context.signal })
    },
    async parseEpisodes(context: EpisodeParseAgentContext): Promise<EpisodeParseAgentResult> {
      let toolFailed = false
      const result = await agents.run('episode', context, {
        signal: context.signal,
        onEvent(event) { if (event.type === 'tool_end' && event.isError) toolFailed = true },
      })
      return { ...result, toolFailed }
    },
    async associateDanmaku(context: DanmakuScanAgentContext): Promise<DanmakuScanAgentResult> {
      let toolFailed = false
      const result = await agents.run('danmaku', context, {
        signal: context.signal,
        onEvent(event) { if (event.type === 'tool_end' && event.isError) toolFailed = true },
      })
      return { ...result, toolFailed }
    },
  }
}
