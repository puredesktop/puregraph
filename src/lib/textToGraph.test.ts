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

  it('preserves single-char, digit-prefixed, Unicode endpoints, and avoids replace node/edge ID collisions', () => {
    const ab = extractGraphOffline('A -> B')
    expect(ab.nodes.map(n => n.label)).toEqual(['A', 'B'])
    expect(ab.edges).toHaveLength(1)

    const digits = extractGraphOffline('S3 -> 2FA')
    expect(digits.nodes.map(n => n.label)).toEqual(['S3', '2FA'])

    const unicode = extractGraphOffline('東京 -> 大阪')
    expect(unicode.nodes).toHaveLength(2)
    expect(unicode.nodes[0]!.id).not.toBe(unicode.nodes[1]!.id)
    expect(unicode.edges).toHaveLength(1)

    const collision = extractGraphOffline('Auth -> Billing\nAuth Billing -> Logs')
    const allIds = [...collision.nodes.map(n => n.id), ...collision.edges.map(e => e.id)]
    expect(new Set(allIds).size).toBe(allIds.length)
    const { title, commands } = buildTextToGraphCommands(defaultGraphDocument(), collision.nodes, collision.edges, 'replace')
    const proposal = createGraphProposal(defaultGraphDocument(), title, commands)
    expect(proposal.next.elements).toHaveLength(allIds.length)
  })

  it('rejects cloud-backed Ollama models and never fabricates unverified quotes from Ollama responses', async () => {
    const originalFetch = globalThis.fetch
    // 1. Cloud-backed Ollama model should NOT receive user notes; must fall back to offline rules.
    const cloudFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        models: [
          { name: 'gpt-oss:cloud', size: 0, remote_host: 'https://ollama.com' },
        ],
      }),
    })
    globalThis.fetch = cloudFetch as unknown as typeof fetch
    try {
      const result = await extractGraphFromText('Auth -> Billing : verifies', { mode: 'auto' })
      expect(result.engine).toBe('offline-fallback')
      expect(cloudFetch).toHaveBeenCalledTimes(1) // Only /api/tags, never /api/generate!
    } finally {
      globalThis.fetch = originalFetch
    }

    // 2. Local Ollama model response with fabricated/missing quote must be marked unverified (never substituted).
    const localFetch = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [{ name: 'gemma4:latest', size: 4_000_000_000 }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          response: JSON.stringify({
            nodes: [
              { id: 'auth', label: 'Auth', category: 'System', sourceQuote: 'Auth verifies Billing.' },
              { id: 'billing', label: 'Billing', category: 'System', sourceQuote: 'Hallucinated quote not in text' },
            ],
            edges: [
              { source: 'auth', target: 'billing', label: 'verifies' },
            ],
          }),
        }),
      })
    globalThis.fetch = localFetch as unknown as typeof fetch
    try {
      const result = await extractGraphFromText('Auth verifies Billing.', { mode: 'auto' })
      expect(result.engine).toBe('ollama')
      expect(result.nodes.find(n => n.id === 'auth')?.sourceQuote).toBe('Auth verifies Billing.')
      expect(result.nodes.find(n => n.id === 'billing')?.sourceQuote).toBe('')
      expect(result.nodes.find(n => n.id === 'billing')?.unverifiedQuote).toBe(true)
      expect(result.edges[0]?.sourceQuote).toBe('')
      expect(result.edges[0]?.unverifiedQuote).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('allocates a fresh ID instead of silently merging onto an existing node with a different label', () => {
    const liveDoc = {
      ...defaultGraphDocument(),
      elements: [
        { group: 'nodes' as const, data: { id: 'sales', label: 'Legacy Sales' }, position: { x: 0, y: 0 } },
      ],
    }
    const extracted = extractGraphOffline('Sales -> Billing : feeds')
    const { title, commands } = buildTextToGraphCommands(liveDoc, extracted.nodes, extracted.edges, 'merge')
    const proposal = createGraphProposal(liveDoc, title, commands)
    const applied = acceptGraphProposal(liveDoc, proposal)

    const nodes = applied.elements.filter(e => e.data.source === undefined)
    expect(nodes).toHaveLength(3)
    expect(nodes.find(n => n.data.id === 'sales')?.data.label).toBe('Legacy Sales')
    const newSales = nodes.find(n => n.data.label === 'Sales')!
    expect(newSales.data.id).not.toBe('sales')
    const edge = applied.elements.find(e => e.data.source !== undefined)!
    expect(edge.data.source).toBe(newSales.data.id)
  })
})
