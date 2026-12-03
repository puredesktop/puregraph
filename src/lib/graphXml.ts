import type { GraphDocument } from './graphDocument'
import { encodedGraphDocument } from './graphEncoding'
import { isEdge, validateElements } from './graphValidation'
import type { GraphElement, GraphElementData } from './graphParser'
import { graphNodeColor } from '../canvas/graphStyle'

const UNSAFE_XML_DECL_RE = /<!\s*(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b/i
const ILLEGAL_XML_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_XML_BYTES = 20 * 1024 * 1024

export interface XmlGraphImportResult {
  elements: GraphElement[]
  directed?: boolean
  notes: string[]
  format: 'graphml' | 'gexf'
}

/** Escape text or attribute content for safe XML 1.0 serialization (prevents XML injection/XSS). */
export function escapeXml(value: unknown): string {
  const str = String(value ?? '').replace(ILLEGAL_XML_CHARS_RE, '')
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** Reject DTD / XXE / entity-expansion declarations before handing text to any XML parser. */
export function assertSafeXml(xmlText: string): string {
  const clean = xmlText.replace(/^\uFEFF/, '').trim()
  if (!clean) throw new Error('Empty XML input.')
  if (clean.length > MAX_XML_BYTES) {
    throw new Error('XML input exceeds the 20 MB safety limit.')
  }
  if (UNSAFE_XML_DECL_RE.test(clean)) {
    throw new Error('Unsafe XML rejected: DOCTYPE and ENTITY declarations are not allowed.')
  }
  return clean
}

/** Detect whether pasted/loaded text is GraphML or GEXF XML. */
export function detectXmlGraphFormat(text: string): 'graphml' | 'gexf' | null {
  const clean = text.replace(/^\uFEFF/, '').trimStart()
  if (!clean.startsWith('<')) return null
  // Strip optional XML declaration and leading comments solely for root-tag peeking.
  const withoutProlog = clean
    .replace(/^<\?xml[\s\S]*?\?>\s*/i, '')
    .replace(/^(?:<!--[\s\S]*?-->\s*)+/g, '')
  if (/^<(?:[a-z0-9_-]+:)?graphml\b/i.test(withoutProlog)) return 'graphml'
  if (/^<(?:[a-z0-9_-]+:)?gexf\b/i.test(withoutProlog)) return 'gexf'
  if (/<(?:[a-z0-9_-]+:)?graphml\b/i.test(clean.slice(0, 2048))) return 'graphml'
  if (/<(?:[a-z0-9_-]+:)?gexf\b/i.test(clean.slice(0, 2048))) return 'gexf'
  return null
}

interface XmlNode {
  tag: string
  localName: string
  attrs: Record<string, string>
  children: XmlNode[]
  text: string
}

function unescapeXmlEntities(raw: string): string {
  return raw.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g, (match, hex, dec, named) => {
    if (named === 'amp') return '&'
    if (named === 'lt') return '<'
    if (named === 'gt') return '>'
    if (named === 'quot') return '"'
    if (named === 'apos') return "'"
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10)
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return match
    try {
      return String.fromCodePoint(code)
    } catch {
      return match
    }
  })
}

function stripPrefix(name: string): string {
  const idx = name.indexOf(':')
  return (idx >= 0 ? name.slice(idx + 1) : name).toLowerCase()
}

/**
 * Pure, dependency-free XML 1.0 parser with zero DTD/XXE/entity-expansion capability.
 * Supports namespaces (e.g. viz:position), dotted attribute names (attr.name, attr.type),
 * comments, CDATA, processing instructions, and strict well-formedness checking.
 */
function parseSafeXmlTree(xmlText: string): XmlNode {
  const input = assertSafeXml(xmlText)
  const len = input.length
  let pos = 0

  const skipWs = () => {
    while (pos < len && /\s/.test(input[pos]!)) pos++
  }

  const readName = (): string => {
    const start = pos
    while (pos < len && /[A-Za-z0-9_.:-]/.test(input[pos]!)) pos++
    return input.slice(start, pos)
  }

  const stack: XmlNode[] = []
  let root: XmlNode | null = null

  while (pos < len) {
    const lt = input.indexOf('<', pos)
    if (lt === -1) {
      const trailing = input.slice(pos)
      if (stack.length) {
        stack[stack.length - 1]!.text += unescapeXmlEntities(trailing)
      } else if (trailing.trim()) {
        throw new Error('Invalid XML document: unexpected trailing text outside root element.')
      }
      break
    }

    if (lt > pos) {
      const chunk = input.slice(pos, lt)
      if (stack.length) {
        stack[stack.length - 1]!.text += unescapeXmlEntities(chunk)
      } else if (chunk.trim()) {
        throw new Error('Invalid XML document: unexpected text before root element.')
      }
    }
    pos = lt

    // Comment <!-- ... -->
    if (input.startsWith('<!--', pos)) {
      const end = input.indexOf('-->', pos + 4)
      if (end === -1) throw new Error('Invalid XML document: unclosed comment.')
      pos = end + 3
      continue
    }

    // CDATA <![CDATA[ ... ]]>
    if (input.startsWith('<![CDATA[', pos)) {
      const end = input.indexOf(']]>', pos + 9)
      if (end === -1) throw new Error('Invalid XML document: unclosed CDATA section.')
      if (stack.length) {
        stack[stack.length - 1]!.text += input.slice(pos + 9, end)
      }
      pos = end + 3
      continue
    }

    // Processing instruction <? ... ?>
    if (input.startsWith('<?', pos)) {
      const end = input.indexOf('?>', pos + 2)
      if (end === -1) throw new Error('Invalid XML document: unclosed processing instruction.')
      pos = end + 2
      continue
    }

    // Closing tag </name>
    if (input.startsWith('</', pos)) {
      pos += 2
      const tagName = readName()
      skipWs()
      if (input[pos] !== '>') {
        throw new Error(`Invalid XML document: malformed closing tag </${tagName}>.`)
      }
      pos++
      const open = stack.pop()
      if (!open || open.tag !== tagName) {
        throw new Error(`Invalid XML document: mismatched closing tag </${tagName}>.`)
      }
      continue
    }

    // Opening or self-closing tag <name attr="val" ...>
    pos += 1
    const tagName = readName()
    if (!tagName) {
      throw new Error('Invalid XML document: expected element tag name.')
    }

    const attrs: Record<string, string> = Object.create(null)
    let selfClosing = false

    while (pos < len) {
      skipWs()
      if (input.startsWith('/>', pos)) {
        selfClosing = true
        pos += 2
        break
      }
      if (input[pos] === '>') {
        pos += 1
        break
      }
      const attrName = readName()
      if (!attrName) {
        throw new Error(`Invalid XML document: malformed attribute in <${tagName}>.`)
      }
      skipWs()
      if (input[pos] !== '=') {
        throw new Error(`Invalid XML document: expected "=" after attribute "${attrName}" in <${tagName}>.`)
      }
      pos += 1
      skipWs()
      const quote = input[pos]
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Invalid XML document: expected quoted value for attribute "${attrName}" in <${tagName}>.`)
      }
      pos += 1
      const valEnd = input.indexOf(quote, pos)
      if (valEnd === -1) {
        throw new Error(`Invalid XML document: unclosed attribute value for "${attrName}".`)
      }
      const rawVal = input.slice(pos, valEnd)
      pos = valEnd + 1
      if (!FORBIDDEN_KEYS.has(attrName)) {
        attrs[attrName] = unescapeXmlEntities(rawVal)
      }
    }

    const node: XmlNode = {
      tag: tagName,
      localName: stripPrefix(tagName),
      attrs,
      children: [],
      text: '',
    }

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node)
    } else {
      if (root !== null) {
        throw new Error('Invalid XML document: multiple root elements.')
      }
      root = node
    }

    if (!selfClosing) {
      stack.push(node)
    }
  }

  if (stack.length > 0) {
    throw new Error(`Invalid XML document: unclosed tag <${stack[stack.length - 1]!.tag}>.`)
  }
  if (!root) {
    throw new Error('Invalid XML document: no root element found.')
  }
  return root
}

function childElements(parent: XmlNode, name?: string): XmlNode[] {
  if (!name) return parent.children
  const target = name.toLowerCase()
  return parent.children.filter(child => child.localName === target)
}

function findDescendants(parent: XmlNode, name: string): XmlNode[] {
  const result: XmlNode[] = []
  const target = name.toLowerCase()
  const stack: XmlNode[] = [parent]
  while (stack.length) {
    const current = stack.pop()!
    for (let i = current.children.length - 1; i >= 0; i--) {
      const child = current.children[i]!
      if (child.localName === target) result.push(child)
      stack.push(child)
    }
  }
  return result
}

function getAttr(node: XmlNode, name: string): string | null {
  return Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name]! : null
}

function safeAttrKey(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return null
  return trimmed
}

function coerceTypedValue(raw: string, type: string | undefined): unknown {
  const t = (type || 'string').toLowerCase()
  const trimmed = raw.trim()
  if (t === 'boolean' || t === 'bool') {
    if (trimmed.toLowerCase() === 'true' || trimmed === '1') return true
    if (trimmed.toLowerCase() === 'false' || trimmed === '0') return false
    return trimmed
  }
  if (t === 'int' || t === 'integer' || t === 'long' || t === 'float' || t === 'double') {
    if (trimmed === '') return ''
    const num = Number(trimmed)
    return Number.isFinite(num) ? num : trimmed
  }
  return raw
}

function inferXmlType(values: unknown[]): 'boolean' | 'int' | 'double' | 'string' {
  let sawBool = false
  let sawInt = false
  let sawFloat = false
  let sawOther = false
  for (const val of values) {
    if (val === undefined || val === null || val === '') continue
    if (typeof val === 'boolean') {
      sawBool = true
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      if (Number.isInteger(val)) sawInt = true
      else sawFloat = true
    } else {
      sawOther = true
    }
  }
  if (sawOther) return 'string'
  if (sawBool && !sawInt && !sawFloat) return 'boolean'
  if (sawFloat && !sawBool) return 'double'
  if (sawInt && !sawBool) return 'int'
  return 'string'
}

function parseHexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const trimmed = hex.trim()
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    return {
      r: parseInt(trimmed.slice(1, 3), 16),
      g: parseInt(trimmed.slice(3, 5), 16),
      b: parseInt(trimmed.slice(5, 7), 16),
    }
  }
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    return {
      r: parseInt(trimmed[1]! + trimmed[1]!, 16),
      g: parseInt(trimmed[2]! + trimmed[2]!, 16),
      b: parseInt(trimmed[3]! + trimmed[3]!, 16),
    }
  }
  return null
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)))
  return `#${[clamp(r), clamp(g), clamp(b)].map(c => c.toString(16).padStart(2, '0')).join('')}`
}

/** Parse a spec-compliant GraphML 1.0 XML string into validated PureGraph elements. */
export function parseGraphML(xmlText: string): XmlGraphImportResult {
  const root = parseSafeXmlTree(xmlText)
  if (root.localName !== 'graphml') {
    throw new Error(`Expected <graphml> root element, found <${root.tag}>.`)
  }

  const notes: string[] = []
  interface KeyDef {
    id: string
    name: string
    scope: 'node' | 'edge' | 'all' | 'graph'
    type: string
    defaultValue?: string
  }

  const keys = new Map<string, KeyDef>()
  for (const keyEl of childElements(root, 'key')) {
    const id = getAttr(keyEl, 'id')?.trim()
    if (!id) continue
    const rawName = getAttr(keyEl, 'attr.name')?.trim() || id
    const scopeRaw = (getAttr(keyEl, 'for') || 'all').toLowerCase()
    const scope = (['node', 'edge', 'all', 'graph'].includes(scopeRaw) ? scopeRaw : 'all') as KeyDef['scope']
    const type = (getAttr(keyEl, 'attr.type') || 'string').toLowerCase()
    const defaultEl = childElements(keyEl, 'default')[0]
    keys.set(id, {
      id,
      name: rawName,
      scope,
      type,
      defaultValue: defaultEl ? defaultEl.text : undefined,
    })
  }

  const graphs = childElements(root, 'graph')
  if (!graphs.length) {
    throw new Error('GraphML file contains no <graph> element.')
  }
  if (graphs.length > 1) {
    throw new Error(`GraphML file contains ${graphs.length} <graph> elements; only single-graph GraphML files are supported.`)
  }
  const graphEl = graphs[0]!
  const edgeDefault = (getAttr(graphEl, 'edgedefault') || 'directed').toLowerCase()
  const directed = edgeDefault !== 'undirected'

  const usedIds = new Set<string>()
  const nodes: GraphElement[] = []
  const edges: GraphElement[] = []
  const automaticEdges: GraphElement[] = []

  for (const nodeEl of findDescendants(graphEl, 'node')) {
    const id = getAttr(nodeEl, 'id')?.trim()
    if (!id) throw new Error('Every GraphML <node> must have a nonempty id.')
    if (usedIds.has(id)) throw new Error(`Duplicate ID "${id}" in GraphML.`)
    usedIds.add(id)

    const data: GraphElementData = { id }
    let posX: number | undefined
    let posY: number | undefined
    let legacyX: number | undefined
    let legacyY: number | undefined

    // Apply key defaults for nodes first.
    for (const def of keys.values()) {
      if ((def.scope === 'node' || def.scope === 'all') && def.defaultValue !== undefined) {
        const attrKey = safeAttrKey(def.name)
        if (!attrKey || attrKey === 'id') continue
        const val = coerceTypedValue(def.defaultValue, def.type)
        if (attrKey === 'puregraph:pos_x' && typeof val === 'number' && Number.isFinite(val)) posX = val
        else if (attrKey === 'puregraph:pos_y' && typeof val === 'number' && Number.isFinite(val)) posY = val
        else {
          data[attrKey] = val
          if (attrKey === 'x' && typeof val === 'number' && Number.isFinite(val)) legacyX = val
          if (attrKey === 'y' && typeof val === 'number' && Number.isFinite(val)) legacyY = val
        }
      }
    }

    for (const dataEl of childElements(nodeEl, 'data')) {
      const keyId = getAttr(dataEl, 'key')?.trim() || ''
      const def = keys.get(keyId)
      const attrName = safeAttrKey(def?.name || keyId)
      if (!attrName || attrName === 'id' || attrName === 'source' || attrName === 'target') continue
      const coerced = coerceTypedValue(dataEl.text, def?.type)
      if (attrName === 'puregraph:pos_x' && typeof coerced === 'number' && Number.isFinite(coerced)) {
        posX = coerced
      } else if (attrName === 'puregraph:pos_y' && typeof coerced === 'number' && Number.isFinite(coerced)) {
        posY = coerced
      } else {
        data[attrName] = coerced
        if (attrName === 'x' && typeof coerced === 'number' && Number.isFinite(coerced)) legacyX = coerced
        if (attrName === 'y' && typeof coerced === 'number' && Number.isFinite(coerced)) legacyY = coerced
      }
    }

    const hasDedicatedPos = posX !== undefined && posY !== undefined
    const x = hasDedicatedPos ? posX : legacyX
    const y = hasDedicatedPos ? posY : legacyY
    if (!hasDedicatedPos && legacyX !== undefined && legacyY !== undefined) {
      delete data.x
      delete data.y
    }

    if (data.label === undefined || data.label === '') {
      const explicitLabel = getAttr(nodeEl, 'label')?.trim()
      data.label = explicitLabel || id
    } else {
      data.label = String(data.label)
    }

    const element: GraphElement = {
      group: 'nodes',
      data,
      ...(x !== undefined && y !== undefined ? { position: { x, y } } : {}),
    }
    nodes.push(element)
  }

  for (const edgeEl of findDescendants(graphEl, 'edge')) {
    const source = getAttr(edgeEl, 'source')?.trim()
    const target = getAttr(edgeEl, 'target')?.trim()
    if (!source || !target) throw new Error('Every GraphML <edge> must have source and target attributes.')

    const rawId = getAttr(edgeEl, 'id')?.trim()
    const data: GraphElementData = { source, target }

    const edgeDirectedAttr = getAttr(edgeEl, 'directed')?.trim().toLowerCase()
    if (edgeDirectedAttr === 'true' || edgeDirectedAttr === 'false' || edgeDirectedAttr === '1' || edgeDirectedAttr === '0') {
      const isEdgeDir = edgeDirectedAttr === 'true' || edgeDirectedAttr === '1'
      if (isEdgeDir !== directed) {
        throw new Error(
          `Mixed-direction GraphML graphs are not supported: edge "${rawId || `${source}->${target}`}" has directed="${edgeDirectedAttr}" inside an "${edgeDefault}" graph.`,
        )
      }
    }

    for (const def of keys.values()) {
      if ((def.scope === 'edge' || def.scope === 'all') && def.defaultValue !== undefined) {
        const attrKey = safeAttrKey(def.name)
        if (!attrKey || attrKey === 'id' || attrKey === 'source' || attrKey === 'target') continue
        data[attrKey] = coerceTypedValue(def.defaultValue, def.type)
      }
    }

    for (const dataEl of childElements(edgeEl, 'data')) {
      const keyId = getAttr(dataEl, 'key')?.trim() || ''
      const def = keys.get(keyId)
      const attrName = safeAttrKey(def?.name || keyId)
      if (!attrName || attrName === 'id' || attrName === 'source' || attrName === 'target') continue
      const coerced = coerceTypedValue(dataEl.text, def?.type)
      data[attrName] = coerced
    }

    data.label = data.label !== undefined ? String(data.label) : ''

    const element: GraphElement = { group: 'edges', data }
    if (rawId) {
      if (usedIds.has(rawId)) throw new Error(`Duplicate ID "${rawId}" in GraphML.`)
      usedIds.add(rawId)
      data.id = rawId
    } else {
      automaticEdges.push(element)
    }
    edges.push(element)
  }

  for (const edge of automaticEdges) {
    const base = `${edge.data.source}-${edge.data.target}`
    let candidate = base
    let suffix = 1
    while (usedIds.has(candidate)) candidate = `${base}-${suffix++}`
    edge.data.id = candidate
    usedIds.add(candidate)
  }
  if (automaticEdges.length) {
    notes.push(`Assigned stable IDs to ${automaticEdges.length} GraphML edge${automaticEdges.length === 1 ? '' : 's'} without IDs.`)
  }

  const nodeIdSet = new Set(nodes.map(n => n.data.id!))
  const missingEndpoints = new Set<string>()
  for (const edge of edges) {
    for (const ep of [edge.data.source!, edge.data.target!]) {
      if (!nodeIdSet.has(ep)) missingEndpoints.add(ep)
    }
  }
  for (const id of missingEndpoints) {
    if (usedIds.has(id)) throw new Error(`Endpoint "${id}" conflicts with an edge ID.`)
    usedIds.add(id)
    nodes.push({ group: 'nodes', data: { id, label: id } })
  }
  if (missingEndpoints.size) {
    notes.push(`Created ${missingEndpoints.size} undeclared endpoint node${missingEndpoints.size === 1 ? '' : 's'}.`)
  }

  const elements = [...nodes, ...edges]
  validateElements(elements)
  notes.unshift(`Parsed GraphML (${directed ? 'directed' : 'undirected'}): ${nodes.length} nodes, ${edges.length} edges.`)
  return { elements, directed, notes, format: 'graphml' }
}

/** Export a PureGraph document to spec-compliant GraphML 1.0 XML. */
export function exportGraphML(rawDocument: GraphDocument): string {
  const document = encodedGraphDocument(rawDocument)
  const nodes = document.elements.filter(el => !isEdge(el))
  const edges = document.elements.filter(isEdge)

  // Discover all node and edge attributes (including computed analytics like community, pageRank, betweenness).
  const nodeAttrValues = new Map<string, unknown[]>()
  const edgeAttrValues = new Map<string, unknown[]>()

  const pushAttr = (map: Map<string, unknown[]>, key: string, val: unknown) => {
    if (FORBIDDEN_KEYS.has(key)) return
    let arr = map.get(key)
    if (!arr) {
      arr = []
      map.set(key, arr)
    }
    arr.push(val)
  }

  let hasPositions = false
  for (const node of nodes) {
    if (node.position && Number.isFinite(node.position.x) && Number.isFinite(node.position.y)) {
      hasPositions = true
    }
    for (const [key, val] of Object.entries(node.data)) {
      if (key === 'id' || val === undefined || val === null || typeof val === 'object') continue
      pushAttr(nodeAttrValues, key, val)
    }
  }
  if (hasPositions) {
    pushAttr(nodeAttrValues, 'puregraph:pos_x', 0.5)
    pushAttr(nodeAttrValues, 'puregraph:pos_y', 0.5)
  }

  for (const edge of edges) {
    for (const [key, val] of Object.entries(edge.data)) {
      if (key === 'id' || key === 'source' || key === 'target' || val === undefined || val === null || typeof val === 'object') continue
      pushAttr(edgeAttrValues, key, val)
    }
  }

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<graphml xmlns="http://graphml.graphdrawing.org/xmlns"',
    '         xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"',
    '         xsi:schemaLocation="http://graphml.graphdrawing.org/xmlns http://graphml.graphdrawing.org/xmlns/1.0/graphml.xsd">',
  ]

  const nodeKeyIds = new Map<string, string>()
  let keyCounter = 0
  for (const attr of [...nodeAttrValues.keys()].sort()) {
    const keyId = `n_${keyCounter++}`
    nodeKeyIds.set(attr, keyId)
    const xmlType = attr === 'puregraph:pos_x' || attr === 'puregraph:pos_y' ? 'double' : inferXmlType(nodeAttrValues.get(attr)!)
    lines.push(`  <key id="${escapeXml(keyId)}" for="node" attr.name="${escapeXml(attr)}" attr.type="${xmlType}"/>`)
  }

  const edgeKeyIds = new Map<string, string>()
  for (const attr of [...edgeAttrValues.keys()].sort()) {
    const keyId = `e_${keyCounter++}`
    edgeKeyIds.set(attr, keyId)
    const xmlType = inferXmlType(edgeAttrValues.get(attr)!)
    lines.push(`  <key id="${escapeXml(keyId)}" for="edge" attr.name="${escapeXml(attr)}" attr.type="${xmlType}"/>`)
  }

  const edgeDefault = document.style.directed ? 'directed' : 'undirected'
  // GraphML <graph id> must be a valid XML NMTOKEN ([A-Za-z0-9._:-]+, no spaces).
  const graphId = (document.title || 'graph')
    .trim()
    .replace(/[^A-Za-z0-9._:-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'graph'
  lines.push(`  <graph id="${escapeXml(graphId)}" edgedefault="${edgeDefault}">`)

  for (const node of nodes) {
    const id = String(node.data.id ?? '')
    lines.push(`    <node id="${escapeXml(id)}">`)
    for (const [attr, keyId] of nodeKeyIds) {
      if (attr === 'puregraph:pos_x' && node.position && Number.isFinite(node.position.x)) {
        lines.push(`      <data key="${escapeXml(keyId)}">${escapeXml(node.position.x)}</data>`)
        continue
      }
      if (attr === 'puregraph:pos_y' && node.position && Number.isFinite(node.position.y)) {
        lines.push(`      <data key="${escapeXml(keyId)}">${escapeXml(node.position.y)}</data>`)
        continue
      }
      const val = node.data[attr]
      if (val === undefined || val === null || typeof val === 'object') continue
      lines.push(`      <data key="${escapeXml(keyId)}">${escapeXml(val)}</data>`)
    }
    lines.push('    </node>')
  }

  for (const edge of edges) {
    const id = String(edge.data.id ?? '')
    const source = String(edge.data.source ?? '')
    const target = String(edge.data.target ?? '')
    lines.push(`    <edge id="${escapeXml(id)}" source="${escapeXml(source)}" target="${escapeXml(target)}">`)
    for (const [attr, keyId] of edgeKeyIds) {
      const val = edge.data[attr]
      if (val === undefined || val === null || typeof val === 'object') continue
      lines.push(`      <data key="${escapeXml(keyId)}">${escapeXml(val)}</data>`)
    }
    lines.push('    </edge>')
  }

  lines.push('  </graph>')
  lines.push('</graphml>')
  return `${lines.join('\n')}\n`
}

/** Parse a spec-compliant GEXF 1.2 / 1.3 XML string into validated PureGraph elements. */
export function parseGEXF(xmlText: string): XmlGraphImportResult {
  const root = parseSafeXmlTree(xmlText)
  if (root.localName !== 'gexf') {
    throw new Error(`Expected <gexf> root element, found <${root.tag}>.`)
  }

  const graphEl = childElements(root, 'graph')[0]
  if (!graphEl) throw new Error('GEXF file contains no <graph> element.')

  const defaultEdgeType = (getAttr(graphEl, 'defaultedgetype') || 'directed').toLowerCase()
  if (defaultEdgeType === 'mutual') {
    throw new Error('GEXF defaultedgetype="mutual" is not supported yet; use "directed" or "undirected".')
  }
  const directed = defaultEdgeType !== 'undirected'
  const notes: string[] = []

  interface GexfAttrDef {
    id: string
    title: string
    type: string
    defaultValue?: string
  }

  const nodeAttrs = new Map<string, GexfAttrDef>()
  const edgeAttrs = new Map<string, GexfAttrDef>()

  for (const attrsEl of childElements(graphEl, 'attributes')) {
    const cls = (getAttr(attrsEl, 'class') || 'node').toLowerCase()
    const targetMap = cls === 'edge' ? edgeAttrs : nodeAttrs
    for (const attrEl of childElements(attrsEl, 'attribute')) {
      const id = getAttr(attrEl, 'id')?.trim()
      if (!id) continue
      const title = getAttr(attrEl, 'title')?.trim() || id
      const type = (getAttr(attrEl, 'type') || 'string').toLowerCase()
      const defaultEl = childElements(attrEl, 'default')[0]
      targetMap.set(id, {
        id,
        title,
        type,
        defaultValue: defaultEl ? defaultEl.text : undefined,
      })
    }
  }

  const usedIds = new Set<string>()
  const seenEdgeIds = new Set<string>()
  const nodes: GraphElement[] = []
  const edges: GraphElement[] = []
  const automaticEdges: GraphElement[] = []
  let remappedCollidingEdges = 0

  const nodesContainer = childElements(graphEl, 'nodes')[0]
  const nodeEls = nodesContainer ? findDescendants(nodesContainer, 'node') : []
  for (const nodeEl of nodeEls) {
    const id = getAttr(nodeEl, 'id')?.trim()
    if (!id) throw new Error('Every GEXF <node> must have a nonempty id.')
    if (usedIds.has(id)) throw new Error(`Duplicate ID "${id}" in GEXF.`)
    usedIds.add(id)

    const label = getAttr(nodeEl, 'label') ?? id
    const data: GraphElementData = { id, label }
    let position: { x: number; y: number } | undefined

    for (const def of nodeAttrs.values()) {
      if (def.defaultValue !== undefined) {
        const key = safeAttrKey(def.title)
        if (key && key !== 'id' && key !== 'source' && key !== 'target') {
          data[key] = coerceTypedValue(def.defaultValue, def.type)
        }
      }
    }

    const attvaluesEl = childElements(nodeEl, 'attvalues')[0]
    if (attvaluesEl) {
      for (const av of childElements(attvaluesEl, 'attvalue')) {
        const ref = getAttr(av, 'for')?.trim() || getAttr(av, 'id')?.trim() || ''
        const def = nodeAttrs.get(ref)
        const key = safeAttrKey(def?.title || ref)
        if (!key || key === 'id' || key === 'source' || key === 'target') continue
        const raw = getAttr(av, 'value') ?? ''
        data[key] = coerceTypedValue(raw, def?.type)
      }
    }

    // Parse optional GEXF viz:* visual attributes (position, color, size).
    for (const child of childElements(nodeEl)) {
      const name = child.localName
      if (name === 'position') {
        const x = Number(getAttr(child, 'x'))
        const y = Number(getAttr(child, 'y'))
        if (Number.isFinite(x) && Number.isFinite(y)) position = { x, y }
      } else if (name === 'color') {
        const r = Number(getAttr(child, 'r'))
        const g = Number(getAttr(child, 'g'))
        const b = Number(getAttr(child, 'b'))
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && !data.color) {
          data.color = rgbToHex(r, g, b)
        }
      } else if (name === 'size') {
        const val = Number(getAttr(child, 'value'))
        if (Number.isFinite(val) && val > 0 && data.size === undefined) {
          data.size = val
        }
      }
    }

    nodes.push({ group: 'nodes', data, ...(position ? { position } : {}) })
  }

  const edgesContainer = childElements(graphEl, 'edges')[0]
  const edgeEls = edgesContainer ? findDescendants(edgesContainer, 'edge') : []
  for (const edgeEl of edgeEls) {
    const source = getAttr(edgeEl, 'source')?.trim()
    const target = getAttr(edgeEl, 'target')?.trim()
    if (!source || !target) throw new Error('Every GEXF <edge> must have source and target attributes.')

    const rawId = getAttr(edgeEl, 'id')?.trim()
    const label = getAttr(edgeEl, 'label') ?? ''
    const data: GraphElementData = { source, target, label }

    const weightAttr = getAttr(edgeEl, 'weight')
    if (weightAttr !== null && weightAttr.trim() !== '') {
      const w = Number(weightAttr)
      if (Number.isFinite(w)) data.weight = w
    }

    const edgeTypeAttr = getAttr(edgeEl, 'type')?.trim().toLowerCase()
    if (edgeTypeAttr === 'directed' || edgeTypeAttr === 'undirected' || edgeTypeAttr === 'mutual') {
      if (edgeTypeAttr === 'mutual' || (edgeTypeAttr === 'directed') !== directed) {
        throw new Error(
          `Mixed-direction GEXF graphs are not supported: edge "${rawId || `${source}->${target}`}" has type="${edgeTypeAttr}" inside a "${defaultEdgeType}" graph.`,
        )
      }
    }

    for (const def of edgeAttrs.values()) {
      if (def.defaultValue !== undefined) {
        const key = safeAttrKey(def.title)
        if (key && key !== 'id' && key !== 'source' && key !== 'target') {
          data[key] = coerceTypedValue(def.defaultValue, def.type)
        }
      }
    }

    const attvaluesEl = childElements(edgeEl, 'attvalues')[0]
    if (attvaluesEl) {
      for (const av of childElements(attvaluesEl, 'attvalue')) {
        const ref = getAttr(av, 'for')?.trim() || getAttr(av, 'id')?.trim() || ''
        const def = edgeAttrs.get(ref)
        const key = safeAttrKey(def?.title || ref)
        if (!key || key === 'id' || key === 'source' || key === 'target') continue
        const raw = getAttr(av, 'value') ?? ''
        data[key] = coerceTypedValue(raw, def?.type)
      }
    }

    const element: GraphElement = { group: 'edges', data }
    if (rawId) {
      if (seenEdgeIds.has(rawId)) throw new Error(`Duplicate edge ID "${rawId}" in GEXF.`)
      seenEdgeIds.add(rawId)
      // GEXF scopes node and edge IDs separately; remap colliding edge IDs to satisfy PureGraph's shared namespace.
      let finalId = rawId
      if (usedIds.has(finalId)) {
        const base = `edge-${rawId}`
        finalId = base
        let suffix = 2
        while (usedIds.has(finalId) || seenEdgeIds.has(finalId)) finalId = `${base}-${suffix++}`
        remappedCollidingEdges++
      }
      usedIds.add(finalId)
      data.id = finalId
    } else {
      automaticEdges.push(element)
    }
    edges.push(element)
  }

  for (const edge of automaticEdges) {
    const base = `${edge.data.source}-${edge.data.target}`
    let candidate = base
    let suffix = 1
    while (usedIds.has(candidate)) candidate = `${base}-${suffix++}`
    edge.data.id = candidate
    usedIds.add(candidate)
  }
  if (remappedCollidingEdges > 0) {
    notes.push(`Remapped ${remappedCollidingEdges} GEXF edge ID${remappedCollidingEdges === 1 ? '' : 's'} that overlapped with node IDs.`)
  }
  if (automaticEdges.length) {
    notes.push(`Assigned stable IDs to ${automaticEdges.length} GEXF edge${automaticEdges.length === 1 ? '' : 's'} without IDs.`)
  }

  const nodeIdSet = new Set(nodes.map(n => n.data.id!))
  const missingEndpoints = new Set<string>()
  for (const edge of edges) {
    for (const ep of [edge.data.source!, edge.data.target!]) {
      if (!nodeIdSet.has(ep)) missingEndpoints.add(ep)
    }
  }
  for (const id of missingEndpoints) {
    if (usedIds.has(id)) throw new Error(`Endpoint "${id}" conflicts with an edge ID.`)
    usedIds.add(id)
    nodes.push({ group: 'nodes', data: { id, label: id } })
  }
  if (missingEndpoints.size) {
    notes.push(`Created ${missingEndpoints.size} undeclared endpoint node${missingEndpoints.size === 1 ? '' : 's'}.`)
  }

  const elements = [...nodes, ...edges]
  validateElements(elements)
  notes.unshift(`Parsed GEXF (${directed ? 'directed' : 'undirected'}): ${nodes.length} nodes, ${edges.length} edges.`)
  return { elements, directed, notes, format: 'gexf' }
}

function gexfTypeName(xmlType: 'boolean' | 'int' | 'double' | 'string'): string {
  return xmlType === 'int' ? 'integer' : xmlType
}

/** Export a PureGraph document to spec-compliant GEXF 1.3 XML with viz extensions. */
export function exportGEXF(rawDocument: GraphDocument): string {
  const document = encodedGraphDocument(rawDocument)
  const nodes = document.elements.filter(el => !isEdge(el))
  const edges = document.elements.filter(isEdge)

  const nodeAttrValues = new Map<string, unknown[]>()
  const edgeAttrValues = new Map<string, unknown[]>()

  const pushAttr = (map: Map<string, unknown[]>, key: string, val: unknown) => {
    if (FORBIDDEN_KEYS.has(key)) return
    let arr = map.get(key)
    if (!arr) {
      arr = []
      map.set(key, arr)
    }
    arr.push(val)
  }

  for (const node of nodes) {
    for (const [key, val] of Object.entries(node.data)) {
      if (key === 'id' || key === 'label' || val === undefined || val === null || typeof val === 'object') continue
      pushAttr(nodeAttrValues, key, val)
    }
  }
  for (const edge of edges) {
    for (const [key, val] of Object.entries(edge.data)) {
      if (key === 'id' || key === 'source' || key === 'target' || key === 'label' || key === 'weight' || val === undefined || val === null || typeof val === 'object') continue
      pushAttr(edgeAttrValues, key, val)
    }
  }

  const today = new Date().toISOString().slice(0, 10)
  const edgeDefault = document.style.directed ? 'directed' : 'undirected'

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gexf xmlns="http://gexf.net/1.3" xmlns:viz="http://gexf.net/1.3/viz" version="1.3">',
    `  <meta lastmodifieddate="${escapeXml(today)}">`,
    '    <creator>PureGraph</creator>',
    `    <description>${escapeXml(document.title || 'Untitled graph')}</description>`,
    '  </meta>',
    `  <graph mode="static" defaultedgetype="${edgeDefault}">`,
  ]

  const nodeAttrIds = new Map<string, string>()
  if (nodeAttrValues.size > 0) {
    lines.push('    <attributes class="node">')
    let idx = 0
    for (const attr of [...nodeAttrValues.keys()].sort()) {
      const id = String(idx++)
      nodeAttrIds.set(attr, id)
      const gType = gexfTypeName(inferXmlType(nodeAttrValues.get(attr)!))
      lines.push(`      <attribute id="${id}" title="${escapeXml(attr)}" type="${gType}"/>`)
    }
    lines.push('    </attributes>')
  }

  const edgeAttrIds = new Map<string, string>()
  if (edgeAttrValues.size > 0) {
    lines.push('    <attributes class="edge">')
    let idx = 0
    for (const attr of [...edgeAttrValues.keys()].sort()) {
      const id = String(idx++)
      edgeAttrIds.set(attr, id)
      const gType = gexfTypeName(inferXmlType(edgeAttrValues.get(attr)!))
      lines.push(`      <attribute id="${id}" title="${escapeXml(attr)}" type="${gType}"/>`)
    }
    lines.push('    </attributes>')
  }

  lines.push('    <nodes>')
  for (const node of nodes) {
    const id = String(node.data.id ?? '')
    const label = String(node.data.label ?? id)
    lines.push(`      <node id="${escapeXml(id)}" label="${escapeXml(label)}">`)
    const attEntries: string[] = []
    for (const [attr, attrId] of nodeAttrIds) {
      const val = node.data[attr]
      if (val === undefined || val === null || typeof val === 'object') continue
      attEntries.push(`          <attvalue for="${attrId}" value="${escapeXml(val)}"/>`)
    }
    if (attEntries.length) {
      lines.push('        <attvalues>')
      lines.push(...attEntries)
      lines.push('        </attvalues>')
    }
    if (node.position && Number.isFinite(node.position.x) && Number.isFinite(node.position.y)) {
      lines.push(`        <viz:position x="${escapeXml(node.position.x)}" y="${escapeXml(node.position.y)}" z="0"/>`)
    }
    const resolvedColor = graphNodeColor(node.data, document.style)
    const rgb = parseHexToRgb(resolvedColor)
    if (rgb) {
      lines.push(`        <viz:color r="${rgb.r}" g="${rgb.g}" b="${rgb.b}"/>`)
    }
    if (typeof node.data.size === 'number' && Number.isFinite(node.data.size) && node.data.size > 0) {
      lines.push(`        <viz:size value="${escapeXml(node.data.size)}"/>`)
    }
    lines.push('      </node>')
  }
  lines.push('    </nodes>')

  lines.push('    <edges>')
  for (const edge of edges) {
    const id = String(edge.data.id ?? '')
    const source = String(edge.data.source ?? '')
    const target = String(edge.data.target ?? '')
    const labelAttr = edge.data.label ? ` label="${escapeXml(edge.data.label)}"` : ''
    const weightVal = typeof edge.data.weight === 'number' && Number.isFinite(edge.data.weight)
      ? edge.data.weight
      : typeof edge.data.weight === 'string' && edge.data.weight.trim() !== '' && Number.isFinite(Number(edge.data.weight))
        ? Number(edge.data.weight)
        : null
    const weightAttr = weightVal !== null ? ` weight="${escapeXml(weightVal)}"` : ''

    const attEntries: string[] = []
    for (const [attr, attrId] of edgeAttrIds) {
      const val = edge.data[attr]
      if (val === undefined || val === null || typeof val === 'object') continue
      attEntries.push(`          <attvalue for="${attrId}" value="${escapeXml(val)}"/>`)
    }

    if (attEntries.length) {
      lines.push(`      <edge id="${escapeXml(id)}" source="${escapeXml(source)}" target="${escapeXml(target)}"${labelAttr}${weightAttr}>`)
      lines.push('        <attvalues>')
      lines.push(...attEntries)
      lines.push('        </attvalues>')
      lines.push('      </edge>')
    } else {
      lines.push(`      <edge id="${escapeXml(id)}" source="${escapeXml(source)}" target="${escapeXml(target)}"${labelAttr}${weightAttr}/>`)
    }
  }
  lines.push('    </edges>')
  lines.push('  </graph>')
  lines.push('</gexf>')
  return `${lines.join('\n')}\n`
}
