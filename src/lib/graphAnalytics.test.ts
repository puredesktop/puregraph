import { describe, expect, it } from 'vitest'
import {
  computeBetweenness,
  computeGraphAnalytics,
  computeLouvain,
  computePageRank,
} from './graphAnalyticsCore'
import { computeGraphAnalyticsAsync } from './graphAnalyticsAsync'
import type { GraphElement } from './graphParser'

function makeGraph(nodeIds: string[], edges: Array<[string, string, number?]>): GraphElement[] {
  return [
    ...nodeIds.map<GraphElement>(id => ({ group: 'nodes', data: { id, label: id } })),
    ...edges.map<GraphElement>(([source, target, weight], idx) => ({
      group: 'edges',
      data: {
        id: `e${idx}`,
        source,
        target,
        ...(weight !== undefined ? { weight } : {}),
      },
    })),
  ]
}

describe('graphAnalyticsCore', () => {
  it('detects two communities on a barbell graph with high Louvain modularity', () => {
    const cliqueA = ['a1', 'a2', 'a3', 'a4']
    const cliqueB = ['b1', 'b2', 'b3', 'b4']
    const edges: Array<[string, string]> = []
    for (let i = 0; i < cliqueA.length; i++) {
      for (let j = i + 1; j < cliqueA.length; j++) edges.push([cliqueA[i]!, cliqueA[j]!])
    }
    for (let i = 0; i < cliqueB.length; i++) {
      for (let j = i + 1; j < cliqueB.length; j++) edges.push([cliqueB[i]!, cliqueB[j]!])
    }
    // Single bridge edge joining the two cliques
    edges.push(['a4', 'b1'])

    const elements = makeGraph([...cliqueA, ...cliqueB], edges)
    const { communityByNodeId, modularity } = computeLouvain(elements)

    expect(modularity).toBeGreaterThan(0.35)
    const commA = communityByNodeId.get('a1')
    const commB = communityByNodeId.get('b1')
    expect(commA).not.toBe(commB)
    for (const id of cliqueA) expect(communityByNodeId.get(id)).toBe(commA)
    for (const id of cliqueB) expect(communityByNodeId.get(id)).toBe(commB)
  })

  it('computes PageRank summing to 1 with hub dominance and dangling-node redistribution', () => {
    // Directed star into hub + dangling sink node + isolated leaf
    const elements = makeGraph(
      ['hub', 's1', 's2', 's3', 's4', 'sink'],
      [
        ['s1', 'hub'],
        ['s2', 'hub'],
        ['s3', 'hub'],
        ['s4', 'hub'],
        ['hub', 'sink'], // sink is a dangling node (0 outgoing edges)
      ],
    )
    const { pageRankByNodeId, iterations } = computePageRank(elements, { directed: true, damping: 0.85 })
    expect(iterations).toBeGreaterThan(0)

    const total = [...pageRankByNodeId.values()].reduce((acc, v) => acc + v, 0)
    expect(total).toBeCloseTo(1, 6)

    const hubRank = pageRankByNodeId.get('hub')!
    const sinkRank = pageRankByNodeId.get('sink')!
    const leafRank = pageRankByNodeId.get('s1')!
    // Both hub and sink accumulate mass from s1..s4, far above the source leaves.
    expect(hubRank).toBeGreaterThan(leafRank * 2)
    expect(sinkRank).toBeGreaterThan(leafRank * 2)
  })

  it('identifies the bridge node peak with Brandes betweenness centrality', () => {
    // Barbell with explicit bridge node "bridge" connecting two triangles
    const elements = makeGraph(
      ['a1', 'a2', 'a3', 'bridge', 'b1', 'b2', 'b3'],
      [
        ['a1', 'a2'], ['a2', 'a3'], ['a3', 'a1'],
        ['a3', 'bridge'],
        ['bridge', 'b1'],
        ['b1', 'b2'], ['b2', 'b3'], ['b3', 'b1'],
      ],
    )
    const betw = computeBetweenness(elements, { directed: false, normalized: true })
    const bridgeScore = betw.get('bridge')!
    expect(bridgeScore).toBeGreaterThan(0.5)
    for (const id of ['a1', 'a2', 'a3', 'b1', 'b2', 'b3']) {
      expect(bridgeScore).toBeGreaterThan(betw.get(id)!)
    }
    expect(betw.get('a1')).toBeCloseTo(0, 6)
    expect(betw.get('b3')).toBeCloseTo(0, 6)
  })

  it('gives normalized betweenness = 1.0 to the center of an undirected star graph', () => {
    const elements = makeGraph(
      ['center', 'p1', 'p2', 'p3', 'p4'],
      [
        ['center', 'p1'],
        ['center', 'p2'],
        ['center', 'p3'],
        ['center', 'p4'],
      ],
    )
    const betw = computeBetweenness(elements, { directed: false, normalized: true })
    expect(betw.get('center')).toBeCloseTo(1, 6)
    expect(betw.get('p1')).toBeCloseTo(0, 6)
  })

  it('handles empty and single-node graphs safely', () => {
    const empty = computeGraphAnalytics([])
    expect(empty.communityCount).toBe(0)
    expect(empty.nodes).toEqual([])
    expect(empty.modularity).toBe(0)

    const single = computeGraphAnalytics([{ group: 'nodes', data: { id: 'solo', label: 'Solo' } }])
    expect(single.communityCount).toBe(1)
    expect(single.byNodeId.solo?.pageRank).toBeCloseTo(1, 6)
    expect(single.byNodeId.solo?.betweenness).toBe(0)
  })

  it('runs computeGraphAnalyticsAsync with synchronous fallback in non-Worker test environments and respects AbortSignal', async () => {
    const elements = makeGraph(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']])
    const result = await computeGraphAnalyticsAsync(elements, { directed: false })
    expect(result.nodes).toHaveLength(3)
    expect(result.byNodeId.b?.betweenness).toBeCloseTo(1, 6)

    const controller = new AbortController()
    controller.abort()
    await expect(computeGraphAnalyticsAsync(elements, {}, controller.signal)).rejects.toThrow(/cancelled/i)
  })

  it('skips isolated nodes in Brandes betweenness without quadratic blowup', () => {
    const isolated: GraphElement[] = Array.from({ length: 2000 }, (_, i) => ({
      group: 'nodes',
      data: { id: `iso_${i}`, label: `Node ${i}` },
    }))
    const start = performance.now()
    const betw = computeBetweenness(isolated, { directed: false, normalized: true })
    const elapsed = performance.now() - start
    expect(betw.size).toBe(2000)
    expect(betw.get('iso_0')).toBe(0)
    expect(elapsed).toBeLessThan(500)
  })

  it('preserves explicit zero weights instead of defaulting them to 1', () => {
    const elements = makeGraph(['a', 'b', 'c'], [['a', 'b', 0], ['a', 'c', 1]])
    const { pageRankByNodeId } = computePageRank(elements, { directed: true, damping: 0.85 })
    // Edge a->b has weight 0, so c receives all of a's outgoing mass while b receives only teleportation/dangling share.
    expect(pageRankByNodeId.get('c')!).toBeGreaterThan(pageRankByNodeId.get('b')! * 1.4)
  })
})
