import { describe, expect, it, vi } from 'vitest'
import { defaultGraphDocument } from './graphDocument'
import { acceptGraphProposal, createGraphProposal } from './graphProposal'
import {
  buildTextToGraphCommands,
  extractGraphFromText,
  extractGraphOffline,
} from './textToGraph'

describe('textToGraph offline extraction & proposal staging', () => {
  it('extracts entities, relationships, and source quotes from natural sentences and arrow syntax', () => {
    const notes = [
      'Alice leads Platform Team.',
      'Platform Team depends on Auth Service and Billing Gateway.',
      'Auth Service -> Keychain : verifies',
      'Billing Gateway --[emits]--> Audit Log',
    ].join('\n')

    const result = extractGraphOffline(notes)
    expect(result.engine).toBe('offline')

    const nodeIds = result.nodes.map(n => n.id)
    expect(nodeIds).toContain('alice')
    expect(nodeIds).toContain('platform-team')
    expect(nodeIds).toContain('auth-service')
    expect(nodeIds).toContain('billing-gateway')
    expect(nodeIds).toContain('keychain')
    expect(nodeIds).toContain('audit-log')

    const leadsEdge = result.edges.find(e => e.source === 'alice' && e.target === 'platform-team')
    expect(leadsEdge?.label).toBe('leads')
    expect(leadsEdge?.sourceQuote).toContain('Alice leads Platform Team')

    const verifiesEdge = result.edges.find(e => e.source === 'auth-service' && e.target === 'keychain')
    expect(verifiesEdge?.label).toBe('verifies')

    const emitsEdge = result.edges.find(e => e.source === 'billing-gateway' && e.target === 'audit-log')
    expect(emitsEdge?.label).toBe('emits')
  })

  it('extracts heading-to-bullet relationships from structured markdown notes', () => {
    const md = [
      '# Solar Research',
      '- Perovskite Cell',
      '- Tandem Module',
    ].join('\n')

    const result = extractGraphOffline(md)
    expect(result.nodes.map(n => n.id)).toEqual(['solar-research', 'perovskite-cell', 'tandem-module'])
    expect(result.edges).toHaveLength(2)
    expect(result.edges[0]?.label).toBe('includes')
  })

  it('falls back cleanly to offline extraction when loopback Ollama is unreachable', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED')) as typeof fetch
    try {
      const result = await extractGraphFromText('Climate Warming accelerates Glacier Melt.', { mode: 'auto' })
      expect(result.engine).toBe('offline-fallback')
      expect(result.nodes.map(n => n.id)).toEqual(['climate-warming', 'glacier-melt'])
      expect(result.edges[0]?.label).toBe('accelerates')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('stages extracted candidates via PureGraph proposals without mutating the live document until accepted', () => {
    const liveDoc = {
      ...defaultGraphDocument(),
      elements: [
        { group: 'nodes' as const, data: { id: 'alice', label: 'Alice' }, position: { x: 0, y: 0 } },
      ],
    }

    const extracted = extractGraphOffline('Alice leads Platform Team.\nPlatform Team owns Auth Service.')
    const { title, commands } = buildTextToGraphCommands(liveDoc, extracted.nodes, extracted.edges, 'merge')

    // Staging creates a proposal; liveDoc remains untouched.
    const proposal = createGraphProposal(liveDoc, title, commands)
    expect(liveDoc.elements).toHaveLength(1)
    expect(proposal.impact.added).toBeGreaterThanOrEqual(4) // 2 new nodes + 2 new edges

    // Applying the proposal merges cleanly with existing node "alice" preserved.
    const applied = acceptGraphProposal(liveDoc, proposal)
    expect(applied.elements.filter(e => e.data.source === undefined)).toHaveLength(3)
    expect(applied.elements.filter(e => e.data.source !== undefined)).toHaveLength(2)
    expect(applied.elements.find(e => e.data.id === 'alice')?.position).toEqual({ x: 0, y: 0 })
  })
})
