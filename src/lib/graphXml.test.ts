import { describe, expect, it } from 'vitest'
import { defaultGraphDocument, type GraphDocument } from './graphDocument'
import { parseGraphInput } from './graphInput'
import { assertSafeXml, escapeXml, exportGEXF, exportGraphML, parseGEXF, parseGraphML } from './graphXml'

function sampleAnalyticsDoc(directed = true): GraphDocument {
  return {
    ...defaultGraphDocument(),
    title: 'Research & <Network> "Test"',
    style: { ...defaultGraphDocument().style, directed },
    elements: [
      {
        group: 'nodes',
        data: {
          id: 'n1',
          label: 'Alpha & <Beta> "Node"',
          category: 'Hub',
          community: 'Cluster 1',
          pageRank: 0.625,
          betweenness: 0.5,
          verified: true,
          rankOrder: 1,
        },
        position: { x: 120.5, y: -45.25 },
      },
      {
        group: 'nodes',
        data: {
          id: 'n2',
          label: "O'Connor Lab",
          category: 'Lab',
          community: 'Cluster 2',
          pageRank: 0.375,
          betweenness: 0,
          verified: false,
          rankOrder: 2,
        },
        position: { x: 340, y: 80 },
      },
      {
        group: 'edges',
        data: {
          id: 'e1',
          source: 'n1',
          target: 'n2',
          label: 'cites <2026> & funds',
          weight: 2.5,
        },
      },
    ],
  }
}

describe('GraphML & GEXF interchange + XML security', () => {
  it('round-trips GraphML preserving IDs, labels, positions, weights, directedness, and analytics attributes', () => {
    const doc = sampleAnalyticsDoc(false)
    const xml = exportGraphML(doc)

    expect(xml).toContain('edgedefault="undirected"')
    expect(xml).toContain('&lt;Beta&gt;')
    expect(xml).not.toContain('<Beta>')

    const parsed = parseGraphML(xml)
    expect(parsed.directed).toBe(false)
    expect(parsed.elements).toHaveLength(3)

    const n1 = parsed.elements.find(el => el.data.id === 'n1')!
    expect(n1.data.label).toBe('Alpha & <Beta> "Node"')
    expect(n1.data.community).toBe('Cluster 1')
    expect(n1.data.pageRank).toBeCloseTo(0.625, 6)
    expect(n1.data.betweenness).toBeCloseTo(0.5, 6)
    expect(n1.data.verified).toBe(true)
    expect(n1.data.rankOrder).toBe(1)
    expect(n1.position).toEqual({ x: 120.5, y: -45.25 })

    const e1 = parsed.elements.find(el => el.data.id === 'e1')!
    expect(e1.data.source).toBe('n1')
    expect(e1.data.target).toBe('n2')
    expect(e1.data.label).toBe('cites <2026> & funds')
    expect(e1.data.weight).toBeCloseTo(2.5, 6)
  })

  it('round-trips GEXF 1.3 preserving labels, viz position/color, edge weights, and analytics attributes', () => {
    const doc = sampleAnalyticsDoc(true)
    const xml = exportGEXF(doc)

    expect(xml).toContain('defaultedgetype="directed"')
    expect(xml).toContain('xmlns:viz="http://gexf.net/1.3/viz"')
    expect(xml).toContain('&lt;Beta&gt;')
    expect(xml).not.toContain('<Beta>')

    const parsed = parseGEXF(xml)
    expect(parsed.directed).toBe(true)
    expect(parsed.elements).toHaveLength(3)

    const n1 = parsed.elements.find(el => el.data.id === 'n1')!
    expect(n1.data.label).toBe('Alpha & <Beta> "Node"')
    expect(n1.data.community).toBe('Cluster 1')
    expect(n1.data.pageRank).toBeCloseTo(0.625, 6)
    expect(n1.position).toEqual({ x: 120.5, y: -45.25 })

    const n2 = parsed.elements.find(el => el.data.id === 'n2')!
    expect(n2.data.label).toBe("O'Connor Lab")

    const e1 = parsed.elements.find(el => el.data.id === 'e1')!
    expect(e1.data.weight).toBeCloseTo(2.5, 6)
    expect(e1.data.label).toBe('cites <2026> & funds')
  })

  it('routes GraphML and GEXF seamlessly through parseGraphInput', () => {
    const doc = sampleAnalyticsDoc(true)
    const graphml = exportGraphML(doc)
    const gexf = exportGEXF(doc)

    const fromGraphML = parseGraphInput(graphml)
    expect(fromGraphML.elements).toHaveLength(3)
    expect(fromGraphML.directed).toBe(true)

    const fromGEXF = parseGraphInput(gexf)
    expect(fromGEXF.elements).toHaveLength(3)
    expect(fromGEXF.directed).toBe(true)
  })

  it('rejects XXE DOCTYPE and ENTITY expansion payloads strictly', () => {
    const xxeGraphML = `<?xml version="1.0"?>
<!DOCTYPE graphml [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
]>
<graphml xmlns="http://graphml.graphdrawing.org/xmlns">
  <graph id="g" edgedefault="directed">
    <node id="n1"><data key="label">&xxe;</data></node>
  </graph>
</graphml>`

    const billionLaughsGexf = `<?xml version="1.0"?>
<!DOCTYPE gexf [
  <!ENTITY lol "lol">
  <!ENTITY lol2 "&lol;&lol;&lol;">
]>
<gexf xmlns="http://gexf.net/1.3"><graph><nodes><node id="1" label="&lol2;"/></nodes></graph></gexf>`

    expect(() => assertSafeXml(xxeGraphML)).toThrow(/DOCTYPE|ENTITY/i)
    expect(() => parseGraphML(xxeGraphML)).toThrow(/DOCTYPE|ENTITY/i)
    expect(() => parseGEXF(billionLaughsGexf)).toThrow(/DOCTYPE|ENTITY/i)
    expect(() => parseGraphInput(xxeGraphML)).toThrow(/DOCTYPE|ENTITY/i)
  })

  it('escapes XML special characters and strips illegal control characters', () => {
    const escaped = escapeXml(`<script>alert("x&y'z")</script>\u0000\u0007`)
    expect(escaped).toBe('&lt;script&gt;alert(&quot;x&amp;y&apos;z&quot;)&lt;/script&gt;')
  })

  it('ignores prototype-pollution attribute names in imported GraphML', () => {
    const malicious = `<?xml version="1.0" encoding="UTF-8"?>
<graphml xmlns="http://graphml.graphdrawing.org/xmlns">
  <key id="k0" for="node" attr.name="__proto__" attr.type="string"/>
  <key id="k1" for="node" attr.name="constructor" attr.type="string"/>
  <key id="k2" for="node" attr.name="label" attr.type="string"/>
  <graph id="g" edgedefault="directed">
    <node id="a">
      <data key="k0">polluted</data>
      <data key="k1">polluted</data>
      <data key="k2">Safe Node</data>
    </node>
  </graph>
</graphml>`
    const parsed = parseGraphML(malicious)
    const node = parsed.elements[0]!
    expect(node.data.label).toBe('Safe Node')
    expect(Object.prototype.hasOwnProperty.call(node.data, '__proto__')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(node.data, 'constructor')).toBe(false)
  })

  it('exports schema-valid NMTOKEN GraphML graph id and rejects mixed-direction or multi-graph XML', () => {
    const doc = sampleAnalyticsDoc(true)
    const xml = exportGraphML(doc)
    const match = xml.match(/<graph id="([^"]+)"/)
    expect(match?.[1]).toMatch(/^[A-Za-z0-9._:-]+$/)

    const mixedGraphML = `<?xml version="1.0" encoding="UTF-8"?>
<graphml xmlns="http://graphml.graphdrawing.org/xmlns">
  <graph id="g" edgedefault="directed">
    <node id="a"/><node id="b"/>
    <edge id="e1" source="a" target="b" directed="false"/>
  </graph>
</graphml>`
    expect(() => parseGraphML(mixedGraphML)).toThrow(/Mixed-direction/i)

    const multiGraphML = `<?xml version="1.0" encoding="UTF-8"?>
<graphml xmlns="http://graphml.graphdrawing.org/xmlns">
  <graph id="g1" edgedefault="directed"><node id="a"/></graph>
  <graph id="g2" edgedefault="directed"><node id="b"/></graph>
</graphml>`
    expect(() => parseGraphML(multiGraphML)).toThrow(/single-graph/i)

    const mixedGexf = `<?xml version="1.0" encoding="UTF-8"?>
<gexf xmlns="http://gexf.net/1.3" version="1.3">
  <graph mode="static" defaultedgetype="directed">
    <nodes><node id="a" label="A"/><node id="b" label="B"/></nodes>
    <edges><edge id="e1" source="a" target="b" type="undirected"/></edges>
  </graph>
</gexf>`
    expect(() => parseGEXF(mixedGexf)).toThrow(/Mixed-direction/i)

    const numericMixedGraphML = `<?xml version="1.0" encoding="UTF-8"?>
<graphml xmlns="http://graphml.graphdrawing.org/xmlns">
  <graph id="g" edgedefault="directed">
    <node id="a"/><node id="b"/>
    <edge id="e1" source="a" target="b" directed="0"/>
  </graph>
</graphml>`
    expect(() => parseGraphML(numericMixedGraphML)).toThrow(/Mixed-direction/i)
  })

  it('preserves user x/y node attributes separately from canvas coordinates and remaps GEXF overlapping edge IDs', () => {
    const doc = sampleAnalyticsDoc(true)
    doc.elements[0]!.data.x = 'custom-x'
    doc.elements[0]!.data.y = 42
    const xml = exportGraphML(doc)
    const parsed = parseGraphML(xml)
    const n1 = parsed.elements.find(el => el.data.id === 'n1')!
    expect(n1.position).toEqual({ x: 120.5, y: -45.25 })
    expect(n1.data.x).toBe('custom-x')
    expect(n1.data.y).toBe(42)

    const overlappingGexf = `<?xml version="1.0" encoding="UTF-8"?>
<gexf xmlns="http://gexf.net/1.3" version="1.3">
  <graph mode="static" defaultedgetype="directed">
    <nodes><node id="0" label="Zero"/><node id="1" label="One"/></nodes>
    <edges><edge id="0" source="0" target="1" label="links"/></edges>
  </graph>
</gexf>`
    const parsedGexf = parseGEXF(overlappingGexf)
    expect(parsedGexf.elements).toHaveLength(3)
    const edge = parsedGexf.elements.find(el => el.data.source === '0')!
    expect(edge.data.id).not.toBe('0')
    expect(edge.data.target).toBe('1')
  })
})
