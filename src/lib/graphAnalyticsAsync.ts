import type { GraphElement } from './graphParser'
import {
  computeGraphAnalytics,
  type GraphAnalyticsOptions,
  type GraphAnalyticsResult,
} from './graphAnalyticsCore'

export type {
  CommunityClusterSummary,
  GraphAnalyticsOptions,
  GraphAnalyticsResult,
  NodeAnalyticsMetric,
} from './graphAnalyticsCore'

let requestSequence = 0

/**
 * Runs Louvain community detection, PageRank, and Brandes betweenness centrality
 * inside a dedicated Web Worker so medium/large graphs never block the UI thread.
 * Falls back cleanly to synchronous execution in test/non-Worker environments.
 */
export function computeGraphAnalyticsAsync(
  elements: GraphElement[],
  options: GraphAnalyticsOptions = {},
  signal?: AbortSignal,
): Promise<GraphAnalyticsResult> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Analytics cancelled.'))
  }

  if (typeof Worker !== 'function') {
    return Promise.resolve(computeGraphAnalytics(elements, options))
  }

  let worker: Worker
  try {
    worker = new Worker(new URL('./graphAnalytics.worker.ts', import.meta.url), {
      type: 'module',
    })
  } catch {
    // Non-browser or mocked environment where module workers cannot construct.
    return Promise.resolve(computeGraphAnalytics(elements, options))
  }

  const requestId = ++requestSequence

  return new Promise<GraphAnalyticsResult>((resolve, reject) => {
    const cleanup = () => {
      worker.terminate()
      clearTimeout(timeout)
      signal?.removeEventListener('abort', cancel)
    }

    const cancel = () => {
      cleanup()
      reject(new Error('Analytics cancelled.'))
    }

    const timeout = setTimeout(() => {
      cleanup()
      reject(new Error('Network analytics exceeded 30 seconds.'))
    }, 30000)

    signal?.addEventListener('abort', cancel, { once: true })

    worker.onmessage = (event: MessageEvent<{ id?: number; result?: GraphAnalyticsResult; error?: string }>) => {
      if (event.data.id !== undefined && event.data.id !== requestId) return
      cleanup()
      if (event.data.error) reject(new Error(event.data.error))
      else if (event.data.result) resolve(event.data.result)
      else reject(new Error('Analytics worker returned an empty response.'))
    }

    worker.onerror = (event: ErrorEvent) => {
      cleanup()
      // If a browser/test runtime fails to load the worker module itself, fall back gracefully.
      if (!event.message) {
        try {
          resolve(computeGraphAnalytics(elements, options))
          return
        } catch (fallbackError) {
          reject(fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError)))
          return
        }
      }
      reject(new Error(event.message || 'Analytics worker failed.'))
    }

    worker.postMessage({ id: requestId, elements, options })
  })
}
