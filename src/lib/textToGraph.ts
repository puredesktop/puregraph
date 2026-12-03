import type { GraphCommand } from './graphCommands'
import type { GraphDocument } from './graphDocument'
import type { GraphElement } from './graphParser'
import { isEdge } from './graphValidation'

export interface CandidateNode {
  id: string
  label: string
  category: string
  sourceQuote: string
  provenance: string
}

export interface CandidateEdge {
  id: string
  source: string
  target: string
  label: string
  sourceQuote: string
  provenance: string
}

export interface TextToGraphExtraction {
  engine: 'ollama' | 'offline' | 'offline-fallback'
  model?: string
  nodes: CandidateNode[]
  edges: CandidateEdge[]
  notes: string[]
}

export interface OllamaStatus {
  available: boolean
  models: string[]
  selectedModel?: string
}

const OLLAMA_BASE_URL = 'http://127.0.0.1:11434'

const RELATION_VERBS = [
  'collaborates with',
  'communicates with',
  'depends on',
  'relies on',
  'reports to',
  'works with',
  'connects to',
  'links to',
  'sends to',
  'feeds into',
  'delivers to',
  'routes to',
  'competes with',
  'partners with',
  'is part of',
  'part of',
  'belongs to',
  'integrates with',
  'accelerates',
  'activates',
  'affects',
  'approves',
  'blocks',
  'builds',
  'calls',
  'causes',
  'connects',
  'contains',
  'creates',
  'drives',
  'exports',
  'feeds',
  'funds',
  'hosts',
  'impacts',
  'imports',
  'includes',
  'influences',
  'inhibits',
  'leads',
  'links',
  'maintains',
  'manages',
  'monitors',
  'owns',
  'powers',
  'produces',
  'publishes',
  'queries',
  'reduces',
  'regulates',
  'requires',
  'reviews',
  'serves',
  'supplies',
  'supports',
  'triggers',
  'uses',
].sort((a, b) => b.length - a.length)

const VERB_PATTERN = RELATION_VERBS.map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')).join('|')
const RELATION_SENTENCE_RE = new RegExp(`^(.+?)\\s+(${VERB_PATTERN})\\s+(.+)$`, 'i')

const ARROW_LABELED_RE = /^(.+?)\s*--+\[\s*([^\]]+)\s*\]--*>\s*(.+)$/
const ARROW_COLON_RE = /^(.+?)\s*(?:->|=>|→)\s*([^:()]+?)(?:\s*(?::\s*(.+)|\(([^)]+)\)))?$/

const LEADING_STOPWORDS_RE = /^(?:the|a|an|our|this|that|these|those|each|every|all)\s+/i
const TRAILING_PUNCT_RE = /[.;,!?]+$/g

export function slugifyEntityId(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'entity'
}

function cleanEntityPhrase(raw: string): string {
  return raw
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(TRAILING_PUNCT_RE, '')
    .replace(LEADING_STOPWORDS_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function inferCategory(label: string): string {
  const lower = label.toLowerCase()
  if (/\b(team|group|lab|org|corp|inc|ltd|dept|department|committee|board|division|studio)\b/.test(lower)) {
    return 'Organization'
  }
  if (/\b(service|api|gateway|engine|db|database|server|worker|cache|queue|pipeline|platform|app|system|model|protocol|graphml|gexf|ollama)\b/.test(lower)) {
    return 'System'
  }
  if (/\b(policy|budget|grant|report|paper|plan|spec|roadmap|metric|index|score)\b/.test(lower)) {
    return 'Artifact'
  }
  if (/\b(warming|melt|growth|cycle|flow|sync|review|triage|export|import|analysis)\b/.test(lower)) {
    return 'Process'
  }
  return 'Entity'
}

function truncateQuote(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  return clean.length > 200 ? `${clean.slice(0, 197)}…` : clean
}

function splitCoordinatedObjects(phrase: string): string[] {
  // Split "Auth, Billing, and Search" or "Auth and Billing" into individual entity labels.
  const parts = phrase
    .split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)
    .map(cleanEntityPhrase)
    .filter(p => p.length >= 2 && p.length <= 64)
  return parts.length > 0 ? parts : [cleanEntityPhrase(phrase)].filter(Boolean)
}

function extractCapitalizedEntities(sentence: string): string[] {
  const matches = sentence.match(/\b[A-Z][a-zA-Z0-9-]*(?:\s+[A-Z][a-zA-Z0-9-]*){0,3}\b/g) ?? []
  const skip = new Set(['The', 'This', 'That', 'These', 'Those', 'When', 'Where', 'While', 'After', 'Before', 'However', 'Also', 'Then', 'Note', 'Summary'])
  const seen = new Set<string>()
  const result: string[] = []
  for (const m of matches) {
    const cleaned = cleanEntityPhrase(m)
    if (!cleaned || cleaned.length < 2 || skip.has(cleaned)) continue
    const key = cleaned.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      result.push(cleaned)
    }
  }
  return result
}

/**
 * Deterministic, offline, zero-network text-to-graph extractor.
 * Parses arrow notation, subject-verb-object sentences, markdown sections/bullets,
 * and entity co-occurrence into reviewable candidate nodes & edges with source quotes.
 */
export function extractGraphOffline(text: string): TextToGraphExtraction {
  const clean = text.replace(/^\uFEFF/, '').trim()
  if (!clean) {
    throw new Error('Paste notes, sentences, or A -> B relationships to extract a graph.')
  }

  const nodeMap = new Map<string, CandidateNode>()
  const edgeMap = new Map<string, CandidateEdge>()
  const notes: string[] = []

  const ensureNode = (rawLabel: string, sourceQuote: string, category?: string): CandidateNode | null => {
    const label = cleanEntityPhrase(rawLabel)
    if (!label || label.length < 2 || label.length > 80) return null
    const id = slugifyEntityId(label)
    const existing = nodeMap.get(id)
    if (existing) return existing
    const node: CandidateNode = {
      id,
      label,
      category: category || inferCategory(label),
      sourceQuote: truncateQuote(sourceQuote),
      provenance: 'Offline text extraction',
    }
    nodeMap.set(id, node)
    return node
  }

  const addEdge = (sourceLabel: string, targetLabel: string, relLabel: string, sourceQuote: string) => {
    const src = ensureNode(sourceLabel, sourceQuote)
    const tgt = ensureNode(targetLabel, sourceQuote)
    if (!src || !tgt || src.id === tgt.id) return
    const cleanRel = relLabel.replace(/\s+/g, ' ').trim().toLowerCase()
    const key = `${src.id}->${tgt.id}:${cleanRel}`
    if (edgeMap.has(key)) return
    let id = `${src.id}-${tgt.id}`
    let suffix = 2
    while ([...edgeMap.values()].some(e => e.id === id) || nodeMap.has(id)) {
      id = `${src.id}-${tgt.id}-${suffix++}`
    }
    edgeMap.set(key, {
      id,
      source: src.id,
      target: tgt.id,
      label: cleanRel,
      sourceQuote: truncateQuote(sourceQuote),
      provenance: 'Offline text extraction',
    })
  }

  const lines = clean.split(/\r?\n/)
  let activeHeading: string | null = null

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue

    // Markdown heading establishes context for subsequent bullet items.
    const headingMatch = line.match(/^#{1,6}\s+(.+)$/)
    if (headingMatch) {
      activeHeading = cleanEntityPhrase(headingMatch[1]!)
      if (activeHeading) ensureNode(activeHeading, line, 'Topic')
      continue
    }

    const isBullet = /^[-*•]\s+/.test(line)
    const strippedLine = line.replace(/^[-*•]\s+/, '').trim()

    // 1. Explicit labeled arrow syntax: A --[label]--> B
    const labeledArrow = strippedLine.match(ARROW_LABELED_RE)
    if (labeledArrow) {
      const targets = splitCoordinatedObjects(labeledArrow[3]!)
      for (const target of targets) {
        addEdge(labeledArrow[1]!, target, labeledArrow[2]!, line)
      }
      continue
    }

    // 2. Explicit arrow syntax: A -> B : label or A -> B (label) or A -> B
    const simpleArrow = strippedLine.match(ARROW_COLON_RE)
    if (simpleArrow) {
      const label = simpleArrow[3] || simpleArrow[4] || ''
      const targets = splitCoordinatedObjects(simpleArrow[2]!)
      for (const target of targets) {
        addEdge(simpleArrow[1]!, target, label, line)
      }
      continue
    }

    // Split line into sentences for natural-language extraction.
    const sentences = strippedLine
      .split(/(?<=[.!?])\s+/)
      .map(s => s.trim())
      .filter(Boolean)

    let matchedInLine = false
    for (const sentence of sentences) {
      const cleanedSentence = sentence.replace(TRAILING_PUNCT_RE, '').trim()
      const svMatch = cleanedSentence.match(RELATION_SENTENCE_RE)
      if (svMatch) {
        const subjectRaw = svMatch[1]!.trim()
        const verb = svMatch[2]!.trim().toLowerCase()
        const objectRaw = svMatch[3]!.trim()
        // Reject overly long clause fragments as subjects (> 6 words).
        const subjectWords = cleanEntityPhrase(subjectRaw).split(/\s+/).filter(Boolean)
        if (subjectWords.length >= 1 && subjectWords.length <= 6) {
          const targets = splitCoordinatedObjects(objectRaw)
          for (const target of targets) {
            if (target.split(/\s+/).length <= 7) {
              addEdge(subjectRaw, target, verb, sentence)
              matchedInLine = true
            }
          }
          continue
        }
      }

      // Fallback inside sentence: co-occurring capitalized entities.
      const caps = extractCapitalizedEntities(cleanedSentence)
      if (caps.length >= 2) {
        for (let i = 0; i < caps.length - 1; i++) {
          addEdge(caps[i]!, caps[i + 1]!, 'related to', sentence)
          matchedInLine = true
        }
      }
    }

    // 3. Markdown bullet under a heading if no explicit verb/arrow matched.
    if (!matchedInLine && isBullet && activeHeading) {
      const item = cleanEntityPhrase(strippedLine)
      if (item && item.split(/\s+/).length <= 6) {
        addEdge(activeHeading, item, 'includes', line)
      }
    }
  }

  const extractedNodes = [...nodeMap.values()]
  const extractedEdges = [...edgeMap.values()]

  if (!extractedNodes.length) {
    throw new Error(
      'No candidate entities or relationships found. Try sentences like "Alice leads Platform Team" or lines like "Auth -> Billing : verifies".',
    )
  }

  notes.push(
    `Extracted ${extractedNodes.length} candidate node${extractedNodes.length === 1 ? '' : 's'} and ${extractedEdges.length} relationship${extractedEdges.length === 1 ? '' : 's'} using the deterministic offline extractor.`,
  )

  return {
    engine: 'offline',
    nodes: extractedNodes,
    edges: extractedEdges,
    notes,
  }
}

/** Probe loopback Ollama availability without blocking or throwing. */
export async function checkOllamaStatus(timeoutMs = 1500, externalSignal?: AbortSignal): Promise<OllamaStatus> {
  if (typeof fetch !== 'function' || externalSignal?.aborted) return { available: false, models: [] }
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const onExternalAbort = () => controller?.abort()
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
  try {
    const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`, {
      method: 'GET',
      signal: controller?.signal,
    })
    if (!response.ok) return { available: false, models: [] }
    const body = (await response.json()) as { models?: Array<{ name?: string }> }
    const models = (body.models ?? [])
      .map(m => (typeof m.name === 'string' ? m.name.trim() : ''))
      .filter(Boolean)
    return {
      available: models.length > 0,
      models,
      selectedModel: models[0],
    }
  } catch {
    return { available: false, models: [] }
  } finally {
    if (timer !== null) clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}

function normalizeOllamaResponse(rawJson: unknown, model: string, sourceText: string): TextToGraphExtraction | null {
  if (!rawJson || typeof rawJson !== 'object') return null
  const obj = rawJson as { nodes?: unknown[]; edges?: unknown[] }
  if (!Array.isArray(obj.nodes) && !Array.isArray(obj.edges)) return null

  const provenance = `Ollama local extraction (${model})`
  const nodeMap = new Map<string, CandidateNode>()
  const edgeMap = new Map<string, CandidateEdge>()

  for (const item of obj.nodes ?? []) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const label = cleanEntityPhrase(String(rec.label || rec.id || ''))
    if (!label) continue
    const id = slugifyEntityId(String(rec.id || label))
    if (nodeMap.has(id)) continue
    nodeMap.set(id, {
      id,
      label,
      category: typeof rec.category === 'string' && rec.category.trim() ? rec.category.trim() : inferCategory(label),
      sourceQuote: truncateQuote(String(rec.sourceQuote || sourceText.slice(0, 140))),
      provenance,
    })
  }

  for (const item of obj.edges ?? []) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawSource = String(rec.source || '').trim()
    const rawTarget = String(rec.target || '').trim()
    if (!rawSource || !rawTarget) continue
    const srcId = slugifyEntityId(rawSource)
    const tgtId = slugifyEntityId(rawTarget)
    if (srcId === tgtId) continue
    if (!nodeMap.has(srcId)) {
      nodeMap.set(srcId, {
        id: srcId,
        label: cleanEntityPhrase(rawSource) || srcId,
        category: inferCategory(rawSource),
        sourceQuote: truncateQuote(String(rec.sourceQuote || sourceText.slice(0, 140))),
        provenance,
      })
    }
    if (!nodeMap.has(tgtId)) {
      nodeMap.set(tgtId, {
        id: tgtId,
        label: cleanEntityPhrase(rawTarget) || tgtId,
        category: inferCategory(rawTarget),
        sourceQuote: truncateQuote(String(rec.sourceQuote || sourceText.slice(0, 140))),
        provenance,
      })
    }
    const label = typeof rec.label === 'string' ? rec.label.trim() : ''
    const dedupeKey = `${srcId}->${tgtId}:${label.toLowerCase()}`
    if (edgeMap.has(dedupeKey)) continue
    let id = `${srcId}-${tgtId}`
    let suffix = 2
    while ([...edgeMap.values()].some(e => e.id === id) || nodeMap.has(id)) {
      id = `${srcId}-${tgtId}-${suffix++}`
    }
    edgeMap.set(dedupeKey, {
      id,
      source: srcId,
      target: tgtId,
      label,
      sourceQuote: truncateQuote(String(rec.sourceQuote || sourceText.slice(0, 140))),
      provenance,
    })
  }

  if (nodeMap.size === 0) return null
  return {
    engine: 'ollama',
    model,
    nodes: [...nodeMap.values()],
    edges: [...edgeMap.values()],
    notes: [
      `Extracted ${nodeMap.size} candidate nodes and ${edgeMap.size} relationships via local Ollama (${model}).`,
    ],
  }
}

/**
 * Extract candidate entities and relationships using loopback Ollama when available,
 * falling back seamlessly to the deterministic offline extractor.
 */
export async function extractGraphFromText(
  text: string,
  options: { mode?: 'auto' | 'offline'; model?: string; timeoutMs?: number } = {},
): Promise<TextToGraphExtraction> {
  const clean = text.replace(/^\uFEFF/, '').trim()
  if (!clean) {
    throw new Error('Paste notes, sentences, or A -> B relationships to extract a graph.')
  }

  if (options.mode === 'offline' || typeof fetch !== 'function') {
    return extractGraphOffline(clean)
  }

  const status = await checkOllamaStatus(1500)
  const chosenModel = options.model || status.selectedModel
  if (!status.available || !chosenModel) {
    const fallback = extractGraphOffline(clean)
    return {
      ...fallback,
      engine: 'offline-fallback',
      notes: [
        'Local Ollama (127.0.0.1:11434) was unavailable — used deterministic offline extractor instead.',
        ...fallback.notes,
      ],
    }
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs ?? 20000) : null

  try {
    const prompt = [
      'Extract a grounded entity-relationship graph strictly from the text below.',
      'Return ONLY valid JSON matching: {"nodes":[{"id":"slug","label":"Name","category":"Type","sourceQuote":"exact quote"}],"edges":[{"source":"slug","target":"slug","label":"relation","sourceQuote":"exact quote"}]}.',
      'Do not invent entities or facts not present in the text.',
      '',
      'TEXT:',
      clean.slice(0, 6000),
    ].join('\n')

    const response = await fetch(`${OLLAMA_BASE_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: chosenModel,
        prompt,
        format: 'json',
        stream: false,
      }),
      signal: controller?.signal,
    })

    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}`)
    const payload = (await response.json()) as { response?: string }
    const parsed = payload.response ? JSON.parse(payload.response) : null
    const normalized = normalizeOllamaResponse(parsed, chosenModel, clean)
    if (normalized) return normalized
    throw new Error('Ollama response did not contain valid nodes or edges.')
  } catch {
    const fallback = extractGraphOffline(clean)
    return {
      ...fallback,
      engine: 'offline-fallback',
      notes: [
        `Ollama (${chosenModel}) could not complete extraction — fell back to deterministic offline extractor.`,
        ...fallback.notes,
      ],
    }
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * Convert approved candidate nodes & edges into PureGraph proposal commands.
 * Never mutates the live document; designed to feed directly into prepareProposal / GraphProposalReview.
 */
export function buildTextToGraphCommands(
  existingDocument: GraphDocument,
  nodes: CandidateNode[],
  edges: CandidateEdge[],
  mode: 'merge' | 'replace' = 'merge',
): { title: string; commands: GraphCommand[] } {
  if (!nodes.length) {
    throw new Error('Select at least one extracted node to stage a proposal.')
  }

  const selectedNodeIds = new Set(nodes.map(n => n.id))
  const validEdges = edges.filter(e => selectedNodeIds.has(e.source) && selectedNodeIds.has(e.target))

  if (mode === 'replace') {
    const elements: GraphElement[] = [
      ...nodes.map<GraphElement>(node => ({
        group: 'nodes',
        data: {
          id: node.id,
          label: node.label,
          category: node.category,
          sourceQuote: node.sourceQuote,
          provenance: node.provenance,
        },
      })),
      ...validEdges.map<GraphElement>(edge => ({
        group: 'edges',
        data: {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          label: edge.label,
          sourceQuote: edge.sourceQuote,
          provenance: edge.provenance,
        },
      })),
    ]
    return {
      title: `Replace graph from text (${nodes.length} nodes, ${validEdges.length} edges)`,
      commands: [
        { type: 'replace', elements },
        { type: 'layout', name: 'cose' },
      ],
    }
  }

  // Merge mode: preserve existing nodes & edges, only add truly new elements with collision-free edge IDs.
  const existingIds = new Set(existingDocument.elements.map(el => el.data.id!))
  const existingNodeIds = new Set(existingDocument.elements.filter(el => !isEdge(el)).map(el => el.data.id!))
  const existingEdgeSigs = new Set(
    existingDocument.elements
      .filter(isEdge)
      .map(el => `${el.data.source}->${el.data.target}:${String(el.data.label ?? '').toLowerCase()}`),
  )

  const newElements: GraphElement[] = []
  const newNodeIds: string[] = []

  for (const node of nodes) {
    if (existingNodeIds.has(node.id)) continue
    if (existingIds.has(node.id)) continue // Existing edge uses this ID; skip to avoid conflict.
    existingIds.add(node.id)
    existingNodeIds.add(node.id)
    newNodeIds.push(node.id)
    newElements.push({
      group: 'nodes',
      data: {
        id: node.id,
        label: node.label,
        category: node.category,
        sourceQuote: node.sourceQuote,
        provenance: node.provenance,
      },
    })
  }

  let addedEdges = 0
  for (const edge of validEdges) {
    if (!existingNodeIds.has(edge.source) || !existingNodeIds.has(edge.target)) continue
    const sig = `${edge.source}->${edge.target}:${edge.label.toLowerCase()}`
    if (existingEdgeSigs.has(sig)) continue
    existingEdgeSigs.add(sig)
    let id = edge.id
    let suffix = 2
    while (existingIds.has(id)) id = `${edge.id}-${suffix++}`
    existingIds.add(id)
    addedEdges++
    newElements.push({
      group: 'edges',
      data: {
        id,
        source: edge.source,
        target: edge.target,
        label: edge.label,
        sourceQuote: edge.sourceQuote,
        provenance: edge.provenance,
      },
    })
  }

  if (!newElements.length) {
    throw new Error('All selected entities and relationships already exist in this graph.')
  }

  const commands: GraphCommand[] = [{ type: 'add', elements: newElements }]
  if (newNodeIds.length > 0 && existingDocument.elements.length === 0) {
    commands.push({ type: 'layout', name: 'cose' })
  }

  return {
    title: `Add ${newNodeIds.length} node${newNodeIds.length === 1 ? '' : 's'} & ${addedEdges} edge${addedEdges === 1 ? '' : 's'} from text`,
    commands,
  }
}

export const EXAMPLE_TEXT_TO_GRAPH_NOTES = [
  'Climate Warming accelerates Glacier Melt and Sea Level Rise.',
  'Glacier Melt drives Sea Level Rise.',
  'Sea Level Rise impacts Coastal Infrastructure and Port Logistics.',
  'Renewable Grid reduces Carbon Emissions.',
  'Carbon Emissions causes Climate Warming.',
  'Battery Storage supports Renewable Grid.',
  'Policy Incentives funds Renewable Grid and Battery Storage.',
].join('\n')
