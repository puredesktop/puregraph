import type { GraphElement } from './graphParser'
import { isEdge } from './graphValidation'

export interface NodeAnalyticsMetric {
  id: string
  label: string
  community: number
  communityLabel: string
  pageRank: number
  betweenness: number
  degree: number
}

export interface CommunityClusterSummary {
  id: number
  label: string
  nodeIds: string[]
  size: number
  topNodeId: string
  topNodeLabel: string
  avgPageRank: number
}

export interface GraphAnalyticsOptions {
  directed?: boolean
  damping?: number
  maxPageRankIterations?: number
  pageRankTolerance?: number
}

export interface GraphAnalyticsResult {
  directed: boolean
  modularity: number
  communityCount: number
  communities: CommunityClusterSummary[]
  nodes: NodeAnalyticsMetric[]
  byNodeId: Record<string, NodeAnalyticsMetric>
  pageRankIterations: number
  computeMs: number
}

function edgeWeight(element: GraphElement): number {
  const raw = element.data.weight
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return 1
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

/**
 * Blondel et al. (2008) modularity-optimizing Louvain community detection.
 * Runs deterministically on the undirected weighted projection of the graph.
 */
export function computeLouvain(elements: GraphElement[]): {
  communityByNodeId: Map<string, number>
  modularity: number
} {
  const nodes = elements.filter(el => !isEdge(el))
  const edges = elements.filter(isEdge)
  const n = nodes.length
  const communityByNodeId = new Map<string, number>()
  if (n === 0) return { communityByNodeId, modularity: 0 }

  const nodeIds = nodes.map(el => String(el.data.id ?? ''))
  const idToIndex = new Map<string, number>()
  for (let i = 0; i < n; i++) idToIndex.set(nodeIds[i]!, i)

  // Build initial undirected weighted adjacency (maps neighbor index -> summed weight).
  // For an undirected edge u != v of weight w, w is stored in both adj[u].get(v) and adj[v].get(u).
  // For a self-loop u == v of weight w, standard Louvain stores 2*w on the diagonal (so totalWeight2m = sum_i deg(i)).
  const origAdj: Array<Map<number, number>> = Array.from({ length: n }, () => new Map())
  const origSelfLoop = new Float64Array(n)
  let totalWeight2m = 0

  for (const edge of edges) {
    const u = idToIndex.get(String(edge.data.source ?? ''))
    const v = idToIndex.get(String(edge.data.target ?? ''))
    if (u === undefined || v === undefined) continue
    const w = edgeWeight(edge)
    if (w <= 0) continue
    if (u === v) {
      origSelfLoop[u] = (origSelfLoop[u] ?? 0) + 2 * w
      totalWeight2m += 2 * w
    } else {
      origAdj[u]!.set(v, (origAdj[u]!.get(v) ?? 0) + w)
      origAdj[v]!.set(u, (origAdj[v]!.get(u) ?? 0) + w)
      totalWeight2m += 2 * w
    }
  }

  if (totalWeight2m <= 0) {
    for (let i = 0; i < n; i++) communityByNodeId.set(nodeIds[i]!, i)
    return { communityByNodeId, modularity: 0 }
  }

  // Track mapping from original node -> current super-node index.
  let origToSuper = Int32Array.from({ length: n }, (_, i) => i)
  let adj: Array<Map<number, number>> = origAdj
  let selfLoop = origSelfLoop
  let numSuper = n

  const MAX_LEVELS = 20
  const MAX_PASSES = 50
  const EPS = 1e-10

  for (let level = 0; level < MAX_LEVELS; level++) {
    const degree = new Float64Array(numSuper)
    for (let i = 0; i < numSuper; i++) {
      let deg = selfLoop[i] ?? 0
      for (const w of adj[i]!.values()) deg += w
      degree[i] = deg
    }

    const comm = Int32Array.from({ length: numSuper }, (_, i) => i)
    const sigmaTot = Float64Array.from(degree)

    let anyImprovedThisLevel = false

    for (let pass = 0; pass < MAX_PASSES; pass++) {
      let movedCount = 0
      const neighborCommWeights = new Map<number, number>()

      for (let i = 0; i < numSuper; i++) {
        const ki = degree[i] ?? 0
        if (ki === 0) continue
        const currentComm = comm[i]!

        // Sum edge weights from node i to each neighboring community (excluding self-loops).
        neighborCommWeights.clear()
        for (const [nbr, w] of adj[i]!) {
          const targetComm = comm[nbr]!
          neighborCommWeights.set(targetComm, (neighborCommWeights.get(targetComm) ?? 0) + w)
        }
        if (neighborCommWeights.size === 0) continue

        // Temporarily remove i from its current community.
        sigmaTot[currentComm] = (sigmaTot[currentComm] ?? 0) - ki
        const kiInCurrent = neighborCommWeights.get(currentComm) ?? 0
        const currentScore = kiInCurrent - ((sigmaTot[currentComm] ?? 0) * ki) / totalWeight2m

        let bestComm = currentComm
        let bestGain = 0

        // Evaluate candidate neighboring communities deterministically.
        const candidates = [...neighborCommWeights.keys()].sort((a, b) => a - b)
        for (const candidate of candidates) {
          if (candidate === currentComm) continue
          const kiInCandidate = neighborCommWeights.get(candidate) ?? 0
          const candidateScore = kiInCandidate - ((sigmaTot[candidate] ?? 0) * ki) / totalWeight2m
          const gain = (candidateScore - currentScore) / (totalWeight2m / 2)
          if (gain > bestGain + EPS) {
            bestGain = gain
            bestComm = candidate
          }
        }

        comm[i] = bestComm
        sigmaTot[bestComm] = (sigmaTot[bestComm] ?? 0) + ki
        if (bestComm !== currentComm) {
          movedCount++
          anyImprovedThisLevel = true
        }
      }

      if (movedCount === 0) break
    }

    if (!anyImprovedThisLevel) break

    // Compress community IDs to 0..nextNumSuper-1 deterministically.
    const remap = new Map<number, number>()
    let nextNumSuper = 0
    for (let i = 0; i < numSuper; i++) {
      const c = comm[i]!
      if (!remap.has(c)) remap.set(c, nextNumSuper++)
    }

    for (let orig = 0; orig < n; orig++) {
      origToSuper[orig] = remap.get(comm[origToSuper[orig]!]!)!
    }

    if (nextNumSuper === numSuper) break

    // Phase 2: aggregate super-nodes into the next level graph.
    const nextAdj: Array<Map<number, number>> = Array.from({ length: nextNumSuper }, () => new Map())
    const nextSelfLoop = new Float64Array(nextNumSuper)

    for (let i = 0; i < numSuper; i++) {
      const ci = remap.get(comm[i]!)!
      nextSelfLoop[ci] = (nextSelfLoop[ci] ?? 0) + (selfLoop[i] ?? 0)
      for (const [nbr, w] of adj[i]!) {
        const cj = remap.get(comm[nbr]!)!
        if (ci === cj) {
          // Each undirected edge (i, nbr) is visited twice (from i and from nbr), so adding w each time yields 2*w.
          nextSelfLoop[ci] = (nextSelfLoop[ci] ?? 0) + w
        } else {
          nextAdj[ci]!.set(cj, (nextAdj[ci]!.get(cj) ?? 0) + w)
        }
      }
    }

    adj = nextAdj
    selfLoop = nextSelfLoop
    numSuper = nextNumSuper
  }

  // Deterministic relabeling: largest communities first, tie-broken by smallest node ID.
  const membersByRaw = new Map<number, string[]>()
  for (let i = 0; i < n; i++) {
    const raw = origToSuper[i]!
    let list = membersByRaw.get(raw)
    if (!list) {
      list = []
      membersByRaw.set(raw, list)
    }
    list.push(nodeIds[i]!)
  }
  const orderedGroups = [...membersByRaw.values()]
    .map(ids => ids.sort())
    .sort((a, b) => b.length - a.length || (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0))

  const finalCommByIndex = new Int32Array(n)
  orderedGroups.forEach((group, communityIndex) => {
    for (const id of group) {
      communityByNodeId.set(id, communityIndex)
      finalCommByIndex[idToIndex.get(id)!] = communityIndex
    }
  })

  // Exact Newman-Girvan modularity Q on the original graph:
  // Q = (1 / 2m) * sum_c ( sum_in(c) - (sum_tot(c)^2 / 2m) )
  const communityCount = orderedGroups.length
  const sumIn = new Float64Array(communityCount)
  const sumTot = new Float64Array(communityCount)
  for (let i = 0; i < n; i++) {
    const ci = finalCommByIndex[i]!
    let ki = origSelfLoop[i] ?? 0
    sumIn[ci] = (sumIn[ci] ?? 0) + (origSelfLoop[i] ?? 0)
    for (const [nbr, w] of origAdj[i]!) {
      ki += w
      if (finalCommByIndex[nbr] === ci) {
        sumIn[ci] = (sumIn[ci] ?? 0) + w
      }
    }
    sumTot[ci] = (sumTot[ci] ?? 0) + ki
  }

  let q = 0
  for (let c = 0; c < communityCount; c++) {
    const tot = sumTot[c] ?? 0
    q += (sumIn[c] ?? 0) / totalWeight2m - (tot / totalWeight2m) * (tot / totalWeight2m)
  }
  const modularity = Math.max(-0.5, Math.min(1, Number.isFinite(q) ? q : 0))

  return { communityByNodeId, modularity }
}

/**
 * Power-iteration PageRank with configurable damping (default 0.85) and exact dangling-node redistribution.
 */
export function computePageRank(
  elements: GraphElement[],
  options: { directed?: boolean; damping?: number; maxIterations?: number; tolerance?: number } = {},
): { pageRankByNodeId: Map<string, number>; iterations: number } {
  const directed = options.directed ?? true
  const damping = options.damping ?? 0.85
  const maxIterations = options.maxIterations ?? 100
  const tolerance = options.tolerance ?? 1e-7

  const nodes = elements.filter(el => !isEdge(el))
  const edges = elements.filter(isEdge)
  const n = nodes.length
  const pageRankByNodeId = new Map<string, number>()
  if (n === 0) return { pageRankByNodeId, iterations: 0 }
  if (n === 1) {
    pageRankByNodeId.set(String(nodes[0]!.data.id ?? ''), 1)
    return { pageRankByNodeId, iterations: 1 }
  }

  const nodeIds = nodes.map(el => String(el.data.id ?? ''))
  const idToIndex = new Map<string, number>()
  for (let i = 0; i < n; i++) idToIndex.set(nodeIds[i]!, i)

  const outEdges: Array<Array<{ to: number; w: number }>> = Array.from({ length: n }, () => [])
  const outWeight = new Float64Array(n)

  for (const edge of edges) {
    const u = idToIndex.get(String(edge.data.source ?? ''))
    const v = idToIndex.get(String(edge.data.target ?? ''))
    if (u === undefined || v === undefined) continue
    const w = edgeWeight(edge)
    if (w <= 0) continue
    outEdges[u]!.push({ to: v, w })
    outWeight[u] = (outWeight[u] ?? 0) + w
    if (!directed && u !== v) {
      outEdges[v]!.push({ to: u, w })
      outWeight[v] = (outWeight[v] ?? 0) + w
    }
  }

  let rank = new Float64Array(n).fill(1 / n)
  let next = new Float64Array(n)
  const teleport = (1 - damping) / n
  let iterations = 0

  for (let iter = 0; iter < maxIterations; iter++) {
    iterations = iter + 1
    let danglingSum = 0
    for (let i = 0; i < n; i++) {
      if ((outWeight[i] ?? 0) <= 0) danglingSum += rank[i] ?? 0
    }
    const base = teleport + (damping * danglingSum) / n
    next.fill(base)

    for (let u = 0; u < n; u++) {
      const totalOut = outWeight[u] ?? 0
      if (totalOut <= 0) continue
      const share = (damping * (rank[u] ?? 0)) / totalOut
      for (const { to, w } of outEdges[u]!) {
        next[to] = (next[to] ?? 0) + share * w
      }
    }

    let diff = 0
    for (let i = 0; i < n; i++) diff += Math.abs((next[i] ?? 0) - (rank[i] ?? 0))

    const swap = rank
    rank = next
    next = swap

    if (diff < tolerance) break
  }

  // Normalize strictly so ranks sum to 1.
  let sum = 0
  for (let i = 0; i < n; i++) sum += rank[i] ?? 0
  const invSum = sum > 0 ? 1 / sum : 1 / n
  for (let i = 0; i < n; i++) {
    pageRankByNodeId.set(nodeIds[i]!, (rank[i] ?? 0) * invSum)
  }

  return { pageRankByNodeId, iterations }
}

/**
 * Exact Brandes (2001) unweighted betweenness centrality, normalized to [0, 1] when n > 2.
 */
export function computeBetweenness(
  elements: GraphElement[],
  options: { directed?: boolean; normalized?: boolean } = {},
): Map<string, number> {
  const directed = options.directed ?? true
  const normalized = options.normalized ?? true

  const nodes = elements.filter(el => !isEdge(el))
  const edges = elements.filter(isEdge)
  const n = nodes.length
  const betweennessByNodeId = new Map<string, number>()
  if (n === 0) return betweennessByNodeId

  const nodeIds = nodes.map(el => String(el.data.id ?? ''))
  const idToIndex = new Map<string, number>()
  for (let i = 0; i < n; i++) idToIndex.set(nodeIds[i]!, i)

  // Deduplicated adjacency for unweighted shortest paths.
  const adjSets: Array<Set<number>> = Array.from({ length: n }, () => new Set())
  for (const edge of edges) {
    const u = idToIndex.get(String(edge.data.source ?? ''))
    const v = idToIndex.get(String(edge.data.target ?? ''))
    if (u === undefined || v === undefined || u === v) continue
    adjSets[u]!.add(v)
    if (!directed) adjSets[v]!.add(u)
  }
  const adj: number[][] = adjSets.map(set => [...set])

  const cb = new Float64Array(n)
  const stack = new Int32Array(n)
  const queue = new Int32Array(n)
  const dist = new Int32Array(n).fill(-1)
  const sigma = new Float64Array(n)
  const delta = new Float64Array(n)
  const pred: number[][] = Array.from({ length: n }, () => [])

  for (let s = 0; s < n; s++) {
    // Isolated nodes cannot lie on or initiate any shortest paths.
    if (adj[s]!.length === 0) continue

    let stackTop = 0
    let qHead = 0
    let qTail = 0

    dist[s] = 0
    sigma[s] = 1
    queue[qTail++] = s

    while (qHead < qTail) {
      const v = queue[qHead++]!
      stack[stackTop++] = v
      const dv = dist[v]!
      const neighbors = adj[v]!
      for (let i = 0; i < neighbors.length; i++) {
        const w = neighbors[i]!
        if (dist[w] === -1) {
          dist[w] = dv + 1
          queue[qTail++] = w
        }
        if (dist[w] === dv + 1) {
          sigma[w] = (sigma[w] ?? 0) + (sigma[v] ?? 0)
          pred[w]!.push(v)
        }
      }
    }

    const visitedCount = stackTop
    while (stackTop > 0) {
      const w = stack[--stackTop]!
      const sigmaW = sigma[w] ?? 0
      if (sigmaW <= 0) continue
      const coeff = (1 + (delta[w] ?? 0)) / sigmaW
      const predecessors = pred[w]!
      for (let i = 0; i < predecessors.length; i++) {
        const v = predecessors[i]!
        delta[v] = (delta[v] ?? 0) + (sigma[v] ?? 0) * coeff
      }
      if (w !== s) {
        cb[w] = (cb[w] ?? 0) + (delta[w] ?? 0)
      }
    }

    // Reset only nodes touched by this BFS traversal (avoids O(N^2) reset on sparse/disconnected graphs).
    for (let k = 0; k < visitedCount; k++) {
      const v = stack[k]!
      dist[v] = -1
      sigma[v] = 0
      delta[v] = 0
      pred[v]!.length = 0
    }
  }

  let scale = directed ? 1 : 0.5
  if (normalized && n > 2) {
    scale = 1 / ((n - 1) * (n - 2))
    if (!directed) {
      // Undirected pairs already counted twice in cb, and normalization denominator is (n-1)(n-2)/2:
      // (cb / 2) / ((n-1)(n-2) / 2) === cb / ((n-1)(n-2)).
      scale = 1 / ((n - 1) * (n - 2))
    }
  } else if (normalized) {
    scale = 0
  }

  for (let i = 0; i < n; i++) {
    betweennessByNodeId.set(nodeIds[i]!, (cb[i] ?? 0) * scale)
  }
  return betweennessByNodeId
}

/** Combined network analytics suite: Louvain communities, PageRank, and Brandes betweenness centrality. */
export function computeGraphAnalytics(
  elements: GraphElement[],
  options: GraphAnalyticsOptions = {},
): GraphAnalyticsResult {
  const start = nowMs()
  const directed = options.directed ?? true
  const nodes = elements.filter(el => !isEdge(el))
  const edges = elements.filter(isEdge)

  const degreeMap = new Map<string, number>()
  for (const node of nodes) degreeMap.set(String(node.data.id ?? ''), 0)
  for (const edge of edges) {
    const src = String(edge.data.source ?? '')
    const tgt = String(edge.data.target ?? '')
    if (degreeMap.has(src)) degreeMap.set(src, degreeMap.get(src)! + 1)
    if (degreeMap.has(tgt)) degreeMap.set(tgt, degreeMap.get(tgt)! + 1)
  }

  const { communityByNodeId, modularity } = computeLouvain(elements)
  const { pageRankByNodeId, iterations: pageRankIterations } = computePageRank(elements, {
    directed,
    damping: options.damping,
    maxIterations: options.maxPageRankIterations,
    tolerance: options.pageRankTolerance,
  })
  const betweennessByNodeId = computeBetweenness(elements, { directed, normalized: true })

  const metrics: NodeAnalyticsMetric[] = nodes.map(node => {
    const id = String(node.data.id ?? '')
    const community = communityByNodeId.get(id) ?? 0
    return {
      id,
      label: String(node.data.label || id),
      community,
      communityLabel: `Cluster ${community + 1}`,
      pageRank: pageRankByNodeId.get(id) ?? 0,
      betweenness: betweennessByNodeId.get(id) ?? 0,
      degree: degreeMap.get(id) ?? 0,
    }
  })

  metrics.sort((a, b) => b.pageRank - a.pageRank || b.betweenness - a.betweenness || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const byNodeId: Record<string, NodeAnalyticsMetric> = {}
  const clusterMap = new Map<number, NodeAnalyticsMetric[]>()
  for (const item of metrics) {
    byNodeId[item.id] = item
    let members = clusterMap.get(item.community)
    if (!members) {
      members = []
      clusterMap.set(item.community, members)
    }
    members.push(item)
  }

  const communities: CommunityClusterSummary[] = [...clusterMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, members]) => {
      // Members are already sorted by pageRank desc.
      const top = members[0]!
      const avgPageRank = members.reduce((acc, m) => acc + m.pageRank, 0) / members.length
      return {
        id,
        label: `Cluster ${id + 1}`,
        nodeIds: members.map(m => m.id),
        size: members.length,
        topNodeId: top.id,
        topNodeLabel: top.label,
        avgPageRank,
      }
    })

  return {
    directed,
    modularity,
    communityCount: communities.length,
    communities,
    nodes: metrics,
    byNodeId,
    pageRankIterations,
    computeMs: Math.max(0, Math.round((nowMs() - start) * 100) / 100),
  }
}
