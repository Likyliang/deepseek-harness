/** Configuration shared by plugin mounting and direct registry construction. @module */
import z from '@deepseek-ai/schemastery'

/** Program execution limits and root SDK updates. */
export interface Config {
  /** Nested tool-call attempts per minute of resolved runtime timeout, including failed calls. */
  maxSubCallsPerMinute: number
  /** Maximum overlapping concurrency-safe program subcalls. */
  maxParallelSubCalls: number
  /** Groups for incremental root SDK updates, from 1 to 32. The default 0 keeps whole-section updates. */
  sdkUpdateGroups?: number
}

/** Validated timeout-based call allowance and concurrency; parallelism of one makes subcalls serial. */
export const Config: z<Partial<Config>, Config> = z.object({
  maxSubCallsPerMinute: z.natural().min(1).default(1024),
  maxParallelSubCalls: z.natural().min(1).default(10),
  sdkUpdateGroups: z.natural().max(32).default(0),
})
