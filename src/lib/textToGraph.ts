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
  unverifiedQuote?: boolean
}

export interface CandidateEdge {
  id: string
  source: string
  target: string
  label: string
  sourceQuote: string
  provenance: string
  unverifiedQuote?: boolean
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

import { bridge } from '@purescience/platform-bridge/client'

function isLoopbackPageOrigin(): boolean {
  if (typeof window === 'undefined' || !window.location) return true
  const host = (window.location.hostname || '').toLowerCase()
  return host === '' || host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

function canUseHostLocalModelsBridge(): boolean {
  try {
    const meta = bridge.getMeta()
    return Boolean(meta && Array.isArray(meta.methods) && meta.methods.includes('localModels.list'))
  } catch {
    return false
  }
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
const LINE_LIST_PREFIX_RE = /^(?:[-*•]\s+|\d+[.)]\s+)/

export function slugifyEntityId(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'entity'
}

function normalizeEntityKey(label: string): string {
  return label.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

function cleanEntityPhrase(raw: string, options: { preserveLeadingDigits?: boolean } = {}): string {
  let cleaned = raw.trim()
  if (!options.preserveLeadingDigits) {
    cleaned = cleaned.replace(LINE_LIST_PREFIX_RE, '')
  } else {
    cleaned = cleaned.replace(/^[-*•]\s+/, '')
  }
  return cleaned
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

function normalizeForQuoteMatch(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

function verifyQuoteAgainstSource(quote: unknown, normalizedSource: string): string {
  if (typeof quote !== 'string') return ''
  const trimmed = quote.replace(/\s+/g, ' ').trim()
  if (!trimmed) return ''
  const normQuote = normalizeForQuoteMatch(trimmed)
  if (!normQuote || !normalizedSource.includes(normQuote)) return ''
  return truncateQuote(trimmed)
}

function splitCoordinatedObjects(phrase: string, options: { minLength?: number; preserveLeadingDigits?: boolean } = {}): string[] {
  const minLength = options.minLength ?? 2
  const parts = phrase
    .split(/\s*,\s*(?:and\s+)?|\s+and\s+/i)
    .map(part => cleanEntityPhrase(part, { preserveLeadingDigits: options.preserveLeadingDigits }))
    .filter(p => p.length >= minLength && p.length <= 64)
  if (parts.length > 0) return parts
  const fallback = cleanEntityPhrase(phrase, { preserveLeadingDigits: options.preserveLeadingDigits })
  return fallback.length >= minLength ? [fallback] : []
}

function extractCapitalizedEntities(sentence: string): string[] {
  const matches = sentence.match(/\b[A-Z][a-zA-Z0-9-]*(?:\s+[A-Z][a-zA-Z0-9-]*){0,3}\b/g) ?? []
  const skip = new Set(['The', 'This', 'That', 'These', 'Those', 'When', 'Where', 'While', 'After', 'Before', 'However', 'Also', 'Then', 'Note', 'Summary'])
  const seen = new Set<string>()
  const result: string[] = []
  for (const m of matches) {
    const cleaned = cleanEntityPhrase(m)
    if (!cleaned || cleaned.length < 2 || skip.has(cleaned)) continue
    const key = normalizeEntityKey(cleaned)
    if (!seen.has(key)) {
      seen.add(key)
      result.push(cleaned)
    }
  }
  return result
}

interface PendingEdgeDraft {
  source: string
  target: string
  label: string
  sourceQuote: string
  provenance: string
  unverifiedQuote?: boolean
}

function finalizeEdgeIds(nodes: CandidateNode[], rawEdges: PendingEdgeDraft[]): CandidateEdge[] {
  // Reserve EVERY node ID first so no edge ID can ever collide with a later node ID.
  const usedIds = new Set<string>(nodes.map(n => n.id))
  const edges: CandidateEdge[] = []
  for (const raw of rawEdges) {
    const base = `${raw.source}-${raw.target}`
    let id = base
    let suffix = 2
    while (usedIds.has(id)) {
      id = `${base}-${suffix++}`
    }
    usedIds.add(id)
    edges.push({
      id,
      source: raw.source,
      target: raw.target,
      label: raw.label,
      sourceQuote: raw.sourceQuote,
      provenance: raw.provenance,
      ...(raw.unverifiedQuote ? { unverifiedQuote: true } : {}),
    })
  }
  return edges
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

  // Deduplicate nodes by normalized full label so distinct Unicode/punctuated names never collapse.
  const nodeByLabelKey = new Map<string, CandidateNode>()
  const usedNodeIds = new Set<string>()
  const edgeDraftsByKey = new Map<string, PendingEdgeDraft>()
  const notes: string[] = []

  const allocateNodeId = (label: string): string => {
    const base = slugifyEntityId(label)
    let id = base
    let suffix = 2
    while (usedNodeIds.has(id)) id = `${base}-${suffix++}`
    usedNodeIds.add(id)
    return id
  }

  const ensureNode = (
    rawLabel: string,
    sourceQuote: string,
    options: { category?: string; minLength?: number; preserveLeadingDigits?: boolean } = {},
  ): CandidateNode | null => {
    const minLength = options.minLength ?? 2
    const label = cleanEntityPhrase(rawLabel, { preserveLeadingDigits: options.preserveLeadingDigits })
    if (!label || label.length < minLength || label.length > 80) return null
    const labelKey = normalizeEntityKey(label)
    const existing = nodeByLabelKey.get(labelKey)
    if (existing) return existing
    const id = allocateNodeId(label)
    const node: CandidateNode = {
      id,
      label,
      category: options.category || inferCategory(label),
      sourceQuote: truncateQuote(sourceQuote),
      provenance: 'Offline text extraction',
    }
    nodeByLabelKey.set(labelKey, node)
    return node
  }

  const addEdge = (
    sourceLabel: string,
    targetLabel: string,
    relLabel: string,
    sourceQuote: string,
    options: { minLength?: number; preserveLeadingDigits?: boolean } = {},
  ) => {
    const src = ensureNode(sourceLabel, sourceQuote, options)
    const tgt = ensureNode(targetLabel, sourceQuote, options)
    if (!src || !tgt || src.id === tgt.id) return
    const cleanRel = relLabel.replace(/\s+/g, ' ').trim().toLowerCase()
    const key = `${src.id}->${tgt.id}:${cleanRel}`
    if (edgeDraftsByKey.has(key)) return
    edgeDraftsByKey.set(key, {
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
      if (activeHeading) ensureNode(activeHeading, line, { category: 'Topic' })
      continue
    }

    const isBullet = /^[-*•]\s+/.test(line)
    const strippedLine = line.replace(LINE_LIST_PREFIX_RE, '').trim()

    // 1. Explicit labeled arrow syntax: A --[label]--> B
    const labeledArrow = strippedLine.match(ARROW_LABELED_RE)
    if (labeledArrow) {
      const arrowOpts = { minLength: 1, preserveLeadingDigits: true }
      const targets = splitCoordinatedObjects(labeledArrow[3]!, arrowOpts)
      for (const target of targets) {
        addEdge(labeledArrow[1]!, target, labeledArrow[2]!, line, arrowOpts)
      }
      continue
    }

    // 2. Explicit arrow syntax: A -> B : label or A -> B (label) or A -> B
    const simpleArrow = strippedLine.match(ARROW_COLON_RE)
    if (simpleArrow) {
      const arrowOpts = { minLength: 1, preserveLeadingDigits: true }
      const label = simpleArrow[3] || simpleArrow[4] || ''
      const targets = splitCoordinatedObjects(simpleArrow[2]!, arrowOpts)
      for (const target of targets) {
        addEdge(simpleArrow[1]!, target, label, line, arrowOpts)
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
        const subjectWords = cleanEntityPhrase(subjectRaw, { preserveLeadingDigits: true }).split(/\s+/).filter(Boolean)
        if (subjectWords.length >= 1 && subjectWords.length <= 6) {
          const targets = splitCoordinatedObjects(objectRaw, { preserveLeadingDigits: true })
          for (const target of targets) {
            if (target.split(/\s+/).length <= 7) {
              addEdge(subjectRaw, target, verb, sentence, { preserveLeadingDigits: true })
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
      const item = cleanEntityPhrase(strippedLine, { preserveLeadingDigits: true })
      if (item && item.split(/\s+/).length <= 6) {
        addEdge(activeHeading, item, 'includes', line, { preserveLeadingDigits: true })
      }
    }
  }

  const extractedNodes = [...nodeByLabelKey.values()]
  const extractedEdges = finalizeEdgeIds(extractedNodes, [...edgeDraftsByKey.values()])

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

interface OllamaTagEntry {
  name?: string
  size?: number
  remote_host?: string
  remote_model?: string
}

/**
 * Confirm an Ollama model from /api/tags is strictly on-device rather than a cloud-proxied model.
 * Cloud-backed models listed by Ollama carry remote_host/remote_model, zero local size, or a :cloud tag.
 */
function isConfirmedLocalOllamaModel(entry: OllamaTagEntry): boolean {
  const name = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (!name) return false
  if (entry.remote_host || entry.remote_model) return false
  if (/(?:^|[:\-])cloud$/i.test(name)) return false
  if (typeof entry.size !== 'number' || !Number.isFinite(entry.size) || entry.size <= 0) return false
  return true
}

/** Probe local Ollama availability via host bridge (or loopback when running locally) without blocking or throwing. */
export async function checkOllamaStatus(timeoutMs = 1500, externalSignal?: AbortSignal): Promise<OllamaStatus> {
  if (externalSignal?.aborted) return { available: false, models: [] }

  // Prefer the PureDesktop host bridge when available (works cleanly over LAN HTTP without CORS or phone-loopback calls).
  if (canUseHostLocalModelsBridge()) {
    try {
      const list = (await bridge.call('localModels.list', [])) as Array<{ name?: string; id?: string; isEmbedding?: boolean }>
      if (Array.isArray(list)) {
        const models = list
          .filter(m => m && !m.isEmbedding && typeof (m.name || m.id) === 'string')
          .map(m => String(m.name || m.id).replace(/^local:/i, '').trim())
          .filter(Boolean)
        return {
          available: models.length > 0,
          models,
          selectedModel: models[0],
        }
      }
    } catch {
      // Fall through only on loopback origins.
    }
  }

  // Never issue cross-origin fetches to 127.0.0.1:11434 from a non-loopback LAN/remote origin (fails CORS and targets the client device).
  if (!isLoopbackPageOrigin()) {
    return { available: false, models: [] }
  }

  if (typeof fetch !== 'function') return { available: false, models: [] }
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
    const body = (await response.json()) as { models?: OllamaTagEntry[] }
    const models = (body.models ?? [])
      .filter(isConfirmedLocalOllamaModel)
      .map(m => m.name!.trim())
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
  const normalizedSource = normalizeForQuoteMatch(sourceText)
  const nodeByLabelKey = new Map<string, CandidateNode>()
  const nodeIdByRawRef = new Map<string, string>()
  const usedNodeIds = new Set<string>()
  const edgeDraftsByKey = new Map<string, PendingEdgeDraft>()

  const allocateNodeId = (rawPreferred: string): string => {
    const base = slugifyEntityId(rawPreferred)
    let id = base
    let suffix = 2
    while (usedNodeIds.has(id)) id = `${base}-${suffix++}`
    usedNodeIds.add(id)
    return id
  }

  const ensureNode = (rawId: string, rawLabel: string, rawCategory: unknown, rawQuote: unknown): CandidateNode | null => {
    const label = cleanEntityPhrase(rawLabel || rawId, { preserveLeadingDigits: true })
    if (!label) return null
    const labelKey = normalizeEntityKey(label)
    const existing = nodeByLabelKey.get(labelKey)
    if (existing) {
      if (rawId) nodeIdByRawRef.set(normalizeEntityKey(rawId), existing.id)
      return existing
    }
    const id = allocateNodeId(rawId || label)
    const verifiedQuote = verifyQuoteAgainstSource(rawQuote, normalizedSource)
    const node: CandidateNode = {
      id,
      label,
      category: typeof rawCategory === 'string' && rawCategory.trim() ? rawCategory.trim() : inferCategory(label),
      sourceQuote: verifiedQuote,
      provenance,
      ...(verifiedQuote ? {} : { unverifiedQuote: true }),
    }
    nodeByLabelKey.set(labelKey, node)
    nodeIdByRawRef.set(labelKey, id)
    if (rawId) nodeIdByRawRef.set(normalizeEntityKey(rawId), id)
    return node
  }

  for (const item of obj.nodes ?? []) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    ensureNode(String(rec.id || '').trim(), String(rec.label || rec.id || '').trim(), rec.category, rec.sourceQuote)
  }

  for (const item of obj.edges ?? []) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawSource = String(rec.source || '').trim()
    const rawTarget = String(rec.target || '').trim()
    if (!rawSource || !rawTarget) continue

    const srcId =
      nodeIdByRawRef.get(normalizeEntityKey(rawSource)) ??
      ensureNode(rawSource, rawSource, undefined, rec.sourceQuote)?.id
    const tgtId =
      nodeIdByRawRef.get(normalizeEntityKey(rawTarget)) ??
      ensureNode(rawTarget, rawTarget, undefined, rec.sourceQuote)?.id
    if (!srcId || !tgtId || srcId === tgtId) continue

    const label = typeof rec.label === 'string' ? rec.label.trim() : ''
    const dedupeKey = `${srcId}->${tgtId}:${label.toLowerCase()}`
    if (edgeDraftsByKey.has(dedupeKey)) continue
    const verifiedQuote = verifyQuoteAgainstSource(rec.sourceQuote, normalizedSource)
    edgeDraftsByKey.set(dedupeKey, {
      source: srcId,
      target: tgtId,
      label,
      sourceQuote: verifiedQuote,
      provenance,
      ...(verifiedQuote ? {} : { unverifiedQuote: true }),
    })
  }

  const nodes = [...nodeByLabelKey.values()]
  if (nodes.length === 0) return null
  const edges = finalizeEdgeIds(nodes, [...edgeDraftsByKey.values()])
  const unverifiedCount = nodes.filter(n => n.unverifiedQuote).length + edges.filter(e => e.unverifiedQuote).length
  const notes = [
    `Extracted ${nodes.length} candidate nodes and ${edges.length} relationships via local Ollama (${model}).`,
  ]
  if (unverifiedCount > 0) {
    notes.push(`${unverifiedCount} candidate${unverifiedCount === 1 ? '' : 's'} had no verbatim quote match and ${unverifiedCount === 1 ? 'is' : 'are'} marked unverified.`)
  }
  return {
    engine: 'ollama',
    model,
    nodes,
    edges,
    notes,
  }
}

/**
 * Extract candidate entities and relationships using confirmed local on-device Ollama
 * when available, falling back seamlessly to the deterministic offline extractor.
 */
export async function extractGraphFromText(
  text: string,
  options: { mode?: 'auto' | 'offline'; model?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<TextToGraphExtraction> {
  const clean = text.replace(/^\uFEFF/, '').trim()
  if (!clean) {
    throw new Error('Paste notes, sentences, or A -> B relationships to extract a graph.')
  }

  if (options.mode === 'offline' || typeof fetch !== 'function') {
    return extractGraphOffline(clean)
  }

  if (options.signal?.aborted) {
    throw new Error('Extraction cancelled.')
  }

  // Always confirm against /api/tags that the target model is strictly local on-device.
  const status = await checkOllamaStatus(1500, options.signal)
  if (options.signal?.aborted) {
    throw new Error('Extraction cancelled.')
  }
  const requestedModel = options.model?.trim()
  const chosenModel = requestedModel
    ? (status.models.includes(requestedModel) ? requestedModel : undefined)
    : status.selectedModel

  if (!status.available || !chosenModel) {
    const fallback = extractGraphOffline(clean)
    return {
      ...fallback,
      engine: 'offline-fallback',
      notes: [
        'No confirmed on-device Ollama model was available on 127.0.0.1:11434 — used deterministic offline extractor instead.',
        ...fallback.notes,
      ],
    }
  }

  const MAX_OLLAMA_CHARS = 6000
  const truncatedForOllama = clean.length > MAX_OLLAMA_CHARS
  const ollamaInput = truncatedForOllama ? clean.slice(0, MAX_OLLAMA_CHARS) : clean

  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const onExternalAbort = () => controller?.abort()
  options.signal?.addEventListener('abort', onExternalAbort, { once: true })
  const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs ?? 20000) : null

  try {
    const prompt = [
      'Extract a grounded entity-relationship graph strictly from the text below.',
      'Return ONLY valid JSON matching: {"nodes":[{"id":"slug","label":"Name","category":"Type","sourceQuote":"exact verbatim substring from TEXT"}],"edges":[{"source":"slug","target":"slug","label":"relation","sourceQuote":"exact verbatim substring from TEXT"}]}.',
      'Do not invent entities or facts not present in the text. Every sourceQuote must be an exact substring copied from TEXT.',
      '',
      'TEXT:',
      ollamaInput,
    ].join('\n')

    let responseText = ''
    if (canUseHostLocalModelsBridge()) {
      const bridged = (await bridge.call('localModels.generate', [
        { model: chosenModel, prompt, format: 'json', jsonMode: true },
      ])) as { text?: string; response?: string } | string
      responseText = typeof bridged === 'string' ? bridged : String(bridged?.text ?? bridged?.response ?? '')
    } else if (isLoopbackPageOrigin()) {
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
      responseText = payload.response ?? ''
    } else {
      throw new Error('Local model bridge unavailable on non-loopback origin.')
    }
    const parsed = responseText ? JSON.parse(responseText) : null
    const normalized = normalizeOllamaResponse(parsed, chosenModel, ollamaInput)
    if (normalized) {
      if (truncatedForOllama) {
        normalized.notes.push(
          `Note: input was ${clean.length} characters; Ollama processed the first ${MAX_OLLAMA_CHARS} characters. Switch to Offline rules to process full-length notes without truncation.`,
        )
      }
      return normalized
    }
    throw new Error('Ollama response did not contain valid nodes or edges.')
  } catch (error) {
    if (options.signal?.aborted) {
      throw new Error('Extraction cancelled.')
    }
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
    options.signal?.removeEventListener('abort', onExternalAbort)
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
    const usedIds = new Set<string>()
    const nodeElements: GraphElement[] = []
    const edgeElements: GraphElement[] = []

    for (const node of nodes) {
      if (usedIds.has(node.id)) continue
      usedIds.add(node.id)
      nodeElements.push({
        group: 'nodes',
        data: {
          id: node.id,
          label: node.label,
          category: node.category,
          ...(node.sourceQuote ? { sourceQuote: node.sourceQuote } : {}),
          provenance: node.provenance,
        },
      })
    }

    for (const edge of validEdges) {
      let id = edge.id
      let suffix = 2
      while (usedIds.has(id)) id = `${edge.id}-${suffix++}`
      usedIds.add(id)
      edgeElements.push({
        group: 'edges',
        data: {
          id,
          source: edge.source,
          target: edge.target,
          label: edge.label,
          ...(edge.sourceQuote ? { sourceQuote: edge.sourceQuote } : {}),
          provenance: edge.provenance,
        },
      })
    }

    const elements = [...nodeElements, ...edgeElements]
    return {
      title: `Replace graph from text (${nodeElements.length} nodes, ${edgeElements.length} edges)`,
      commands: [
        { type: 'replace', elements },
        { type: 'layout', name: 'cose' },
      ],
    }
  }

  // Merge mode: preserve existing nodes & edges. Match an existing node ONLY when its
  // normalized label agrees (verified identity); otherwise allocate a fresh ID and remap edges.
  const existingIds = new Set(existingDocument.elements.map(el => el.data.id!))
  const existingNodes = existingDocument.elements.filter(el => !isEdge(el))
  const existingNodeById = new Map(existingNodes.map(el => [el.data.id!, el]))
  const existingNodeIdByLabel = new Map<string, string>()
  for (const existing of existingNodes) {
    const key = normalizeEntityKey(String(existing.data.label ?? existing.data.id ?? ''))
    if (key && !existingNodeIdByLabel.has(key)) {
      existingNodeIdByLabel.set(key, existing.data.id!)
    }
  }
  const existingEdgeSigs = new Set(
    existingDocument.elements
      .filter(isEdge)
      .map(el => `${el.data.source}->${el.data.target}:${String(el.data.label ?? '').toLowerCase()}`),
  )

  const resolvedNodeId = new Map<string, string>()
  const newElements: GraphElement[] = []
  const newNodeIds: string[] = []

  for (const node of nodes) {
    const candidateLabelKey = normalizeEntityKey(node.label)
    const sameIdExisting = existingNodeById.get(node.id)
    if (
      sameIdExisting &&
      normalizeEntityKey(String(sameIdExisting.data.label ?? sameIdExisting.data.id ?? '')) === candidateLabelKey
    ) {
      resolvedNodeId.set(node.id, sameIdExisting.data.id!)
      continue
    }
    const sameLabelExistingId = existingNodeIdByLabel.get(candidateLabelKey)
    if (sameLabelExistingId) {
      resolvedNodeId.set(node.id, sameLabelExistingId)
      continue
    }

    // Allocate a fresh collision-free ID so a different entity never silently merges onto an unrelated node or edge ID.
    let finalId = node.id
    let suffix = 2
    while (existingIds.has(finalId)) finalId = `${node.id}-${suffix++}`
    existingIds.add(finalId)
    existingNodeIdByLabel.set(candidateLabelKey, finalId)
    resolvedNodeId.set(node.id, finalId)
    newNodeIds.push(finalId)
    newElements.push({
      group: 'nodes',
      data: {
        id: finalId,
        label: node.label,
        category: node.category,
        ...(node.sourceQuote ? { sourceQuote: node.sourceQuote } : {}),
        provenance: node.provenance,
      },
    })
  }

  let addedEdges = 0
  for (const edge of validEdges) {
    const src = resolvedNodeId.get(edge.source)
    const tgt = resolvedNodeId.get(edge.target)
    if (!src || !tgt || src === tgt) continue
    const sig = `${src}->${tgt}:${edge.label.toLowerCase()}`
    if (existingEdgeSigs.has(sig)) continue
    existingEdgeSigs.add(sig)
    const baseEdgeId = `${src}-${tgt}`
    let id = baseEdgeId
    let suffix = 2
    while (existingIds.has(id)) id = `${baseEdgeId}-${suffix++}`
    existingIds.add(id)
    addedEdges++
    newElements.push({
      group: 'edges',
      data: {
        id,
        source: src,
        target: tgt,
        label: edge.label,
        ...(edge.sourceQuote ? { sourceQuote: edge.sourceQuote } : {}),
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
