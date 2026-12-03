import { computeGraphAnalytics, type GraphAnalyticsOptions } from './graphAnalyticsCore'
import type { GraphElement } from './graphParser'

interface AnalyticsWorkerRequest {
  id: number
  elements: GraphElement[]
  options?: GraphAnalyticsOptions
}

self.onmessage = (event: MessageEvent<AnalyticsWorkerRequest>) => {
  const { id, elements, options } = event.data
  try {
    const result = computeGraphAnalytics(elements, options)
    self.postMessage({ id, result })
  } catch (error) {
    self.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
}
