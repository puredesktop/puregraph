import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import styled from 'styled-components'
import type { GraphCommand } from '../lib/graphCommands'
import type { GraphDocument } from '../lib/graphDocument'
import { isHexColor } from '../lib/graphColorMath'
import { generateGraphPalette, reviewGraphColors } from '../lib/graphPalette'
import type { GraphElement } from '../lib/graphParser'
import { connectedComponents, cycleSelectionIds, findCycle, graphMetrics } from '../lib/graphAnalysis'
import { computeGraphAnalyticsAsync, type GraphAnalyticsResult } from '../lib/graphAnalyticsAsync'
import { ControlRow, GraphPanel } from './GraphPanel'

const Review = styled(GraphPanel)`
  button { text-align: left; }
  /* Chrome corners stay square in this panel, whichever look the host applies. */
  && :is(button, input, textarea) { border-radius: var(--pure-chrome-radius, 3px); }
  /* A toggle keeps one weight, pressed or not, so pressing it never reflows its neighbours. */
  && button[aria-pressed] { font-weight: 600; }
`

const MetricGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  min-width: 0;
`

const MetricCard = styled.div`
  border: 1px solid var(--pure-chrome-line, var(--n-line));
  border-radius: var(--pure-chrome-radius, 3px);
  padding: 6px 8px;
  background: var(--pure-chrome-surface, var(--n-sheet));
  box-shadow: none;
  min-width: 0;
  strong {
    display: block;
    color: var(--n-ink, var(--platform-colors-text));
    font-size: 14px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* The caption may carry a score ('Top PageRank · 0.186'), so it wraps rather than truncating the number. */
  span {
    display: block;
    font-size: 11px;
    line-height: 1.35;
    color: var(--pure-chrome-muted, var(--n-faint));
    font-variant-numeric: tabular-nums;
    overflow-wrap: normal;
    white-space: normal;
  }
`

/**
 * The node-metrics sort toggles: four short labels that must sit on one line in a 300-320px sidebar.
 * Tighter than ControlRow (compact padding, no forced equal widths) and centred; on a narrow phone it
 * becomes an even 2x2 grid, and on touch every button stays 44px tall.
 */
const SortRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
  &&& > button {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 28px;
    padding: 5px 6px;
    font-size: 11.5px;
    line-height: 1.2;
    text-align: center;
    white-space: nowrap;
  }
  @media (max-width: 480px) {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  @media (pointer: coarse), (max-width: 768px) {
    &&& > button { min-height: 44px; }
  }
`

const AnalyticsBand = styled.div`
  display: grid;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--pure-chrome-line, var(--n-line));
  border-radius: var(--pure-chrome-radius, 3px);
  background: var(--n-panel, var(--pure-chrome-surface));
  box-shadow: none;
  min-width: 0;
`

/**
 * A flagged issue, the way the look draws notices: a full outline in its status colour on grey with a small square of it,
 * what is wrong in words, and the one action that fixes it. Amber needs you; red has failed.
 */
export const IssueNotice = styled.div<{ $tone?: 'needs-you' | 'failed' }>`
  display: grid;
  grid-template-columns: 8px minmax(0, 1fr);
  align-items: start;
  gap: 6px 8px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid ${props => (props.$tone === 'failed' ? 'var(--p-failed-text, var(--n-line))' : 'var(--b-amber, var(--n-line))')};
  border-radius: var(--pure-chrome-radius, 3px);
  background: var(--n-panel, var(--pure-chrome-well));
  box-shadow: none;
  color: var(--n-ink, var(--platform-colors-text));
  font-size: 12px;
  line-height: 1.45;
  &::before {
    content: '';
    width: 8px;
    height: 8px;
    margin-top: 4px;
    background: ${props => (props.$tone === 'failed' ? 'var(--p-failed-text, var(--n-strong))' : 'var(--b-amber, var(--n-strong))')};
  }
  && > span { min-width: 0; color: inherit; overflow-wrap: anywhere; }
  && > span strong { font-weight: 600; }
  && > button, && > div { grid-column: 2; justify-self: start; max-width: 100%; }
  && > div { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
`

const ClusterList = styled.div`
  display: grid;
  min-width: 0;
  border: 1px solid var(--pure-chrome-line, var(--n-line));
  border-radius: var(--pure-chrome-radius, 3px);
  background: var(--pure-chrome-surface, var(--n-sheet));
  overflow: hidden;
`

/** A cluster is a row: edge to edge and square on a hairline; a chosen cluster takes the shared selected look. */
const ClusterButton = styled.button`
  && {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    min-width: 0;
    margin: 0;
    padding: 6px 10px;
    border: 0;
    border-bottom: 1px solid var(--pure-chrome-fence, var(--n-fence));
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    color: var(--n-ink, var(--platform-colors-text));
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }
  &&:last-child { border-bottom: 0; }
  &&:hover:not(:disabled) { border-color: var(--pure-chrome-fence, var(--n-fence)); background: var(--n-hover, var(--pure-chrome-hover)); }
  &&:focus-visible { outline: 2px solid var(--p-text, currentColor); outline-offset: -2px; }
  &&[data-selected='true'],
  &&[data-selected='true']:hover:not(:disabled) {
    border-radius: 0;
    background: var(--p-chosen, var(--pure-chrome-selection));
    box-shadow: var(--p-chosen-edge, none);
  }
`

const ClusterLeft = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 7px;
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  > span:last-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`

const ClusterHub = styled.span`
  flex: 0 1 auto;
  max-width: 45%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--pure-chrome-muted, var(--n-faint));
  font-size: 11px;
`

const Swatch = styled.span<{ $color: string }>`
  width: 10px;
  height: 10px;
  flex: none;
  border-radius: 2px;
  background: ${props => props.$color};
  border: 1px solid var(--n-strong, rgb(0 0 0 / 0.18));
`

const MetricsTableWrap = styled.div`
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  border: 1px solid var(--pure-chrome-line, var(--n-line));
  border-radius: var(--pure-chrome-radius, 3px);
  background: var(--pure-chrome-surface, var(--n-sheet));
`

const MetricsTable = styled.table`
  width: 100%;
  border-collapse: collapse;
  color: var(--n-ink, var(--platform-colors-text));
  font-family: inherit;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  th, td {
    padding: 5px 8px;
    text-align: left;
    border-bottom: 1px solid var(--pure-chrome-fence, var(--n-fence));
    white-space: nowrap;
  }
  th:nth-child(n + 3), td:nth-child(n + 3) { text-align: right; }
  th {
    color: var(--pure-chrome-muted, var(--n-faint));
    font-weight: 600;
    font-size: 11px;
    background: var(--n-panel, var(--pure-chrome-well));
  }
  tbody tr:last-child td { border-bottom: 0; }
  tbody tr {
    cursor: pointer;
  }
  tbody tr:hover {
    background: var(--n-hover, var(--pure-chrome-hover));
  }
  tbody tr:focus-visible {
    outline: 2px solid var(--p-text, currentColor);
    outline-offset: -2px;
  }
  tbody tr[data-selected='true'],
  tbody tr[data-selected='true']:hover {
    border-radius: 0;
    background: var(--p-chosen, var(--pure-chrome-selection));
    box-shadow: var(--p-chosen-edge, none);
  }
  td:first-child {
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* Touch: every row is 44px to press. */
  @media (pointer: coarse), (max-width: 768px) {
    tbody td { height: 44px; padding-block: 0; }
    td:first-child { max-width: 96px; }
  }
`

type MetricSortKey = 'pageRank' | 'betweenness' | 'community' | 'degree'

function elementsSignature(elements: GraphElement[], directed: boolean): string {
  const parts = elements.map(el =>
    el.data.source !== undefined
      ? `e:${el.data.id}:${el.data.source}->${el.data.target}:${el.data.weight ?? ''}`
      : `n:${el.data.id}:${el.data.label ?? ''}`,
  )
  return `${directed ? '1' : '0'}|${parts.join('|')}`
}

export interface CachedGraphAnalytics {
  sig: string
  result: GraphAnalyticsResult
}

export function GraphReview({
  document,
  elements,
  directed,
  selectedIds = [],
  onSelect,
  onFocus,
  onCommand,
  cachedAnalytics,
  onCacheAnalytics,
}: {
  document: GraphDocument
  elements: GraphElement[]
  directed: boolean
  selectedIds?: string[]
  onSelect: (ids: string[]) => void
  onFocus?: (ids: string[]) => void
  onCommand?: (commands: GraphCommand[]) => void
  cachedAnalytics?: CachedGraphAnalytics | null
  onCacheAnalytics?: (next: CachedGraphAnalytics | null) => void
}) {
  const focusIds = onFocus ?? onSelect
  const analysis = useMemo(
    () => ({
      components: connectedComponents(elements),
      cycle: findCycle(elements, directed),
      metrics: graphMetrics(elements, directed),
    }),
    [elements, directed],
  )
  const colorWarnings = useMemo(() => reviewGraphColors(document), [document])
  const { metrics } = analysis

  const currentSig = useMemo(() => elementsSignature(elements, directed), [elements, directed])
  const [localAnalytics, setLocalAnalytics] = useState<CachedGraphAnalytics | null>(null)
  const analytics = cachedAnalytics !== undefined ? cachedAnalytics : localAnalytics
  const setAnalytics = onCacheAnalytics ?? setLocalAnalytics
  const [analyticsBusy, setAnalyticsBusy] = useState(false)
  const [analyticsError, setAnalyticsError] = useState('')
  const [analyticsNote, setAnalyticsNote] = useState('')
  const [sortBy, setSortBy] = useState<MetricSortKey>('pageRank')
  const [showAllNodes, setShowAllNodes] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const currentSigRef = useRef(currentSig)
  currentSigRef.current = currentSig
  const documentRef = useRef(document)
  documentRef.current = document

  useEffect(() => () => abortRef.current?.abort(), [])

  const runAnalytics = useCallback(async (): Promise<{ sig: string; result: GraphAnalyticsResult } | null> => {
    if (metrics.nodeCount === 0) return null
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const startSig = currentSig
    setAnalyticsBusy(true)
    setAnalyticsError('')
    setAnalyticsNote('')
    try {
      const result = await computeGraphAnalyticsAsync(elements, { directed }, controller.signal)
      if (controller.signal.aborted) return null
      setAnalytics({ sig: startSig, result })
      setAnalyticsNote(
        `Detected ${result.communityCount} communit${result.communityCount === 1 ? 'y' : 'ies'} (Q = ${result.modularity.toFixed(3)}) in ${result.computeMs} ms.`,
      )
      return { sig: startSig, result }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (!msg.includes('cancelled')) setAnalyticsError(msg)
      return null
    } finally {
      if (abortRef.current === controller) setAnalyticsBusy(false)
    }
  }, [currentSig, directed, elements, metrics.nodeCount, setAnalytics])

  const activeResult = analytics?.result ?? null
  const isStale = Boolean(analytics && analytics.sig !== currentSig)

  const clusterPalette = useMemo(() => {
    if (!activeResult || activeResult.communityCount === 0) return new Map<string, string>()
    const bg = isHexColor(document.style.backgroundColor) ? document.style.backgroundColor : '#ffffff'
    const pal = generateGraphPalette(activeResult.communityCount, bg)
    const map = new Map<string, string>()
    activeResult.communities.forEach((cluster, index) => {
      map.set(cluster.label, pal.colors[index] ?? pal.neutral)
    })
    return map
  }, [activeResult, document.style.backgroundColor])

  /** Apply node analytics attributes + visual encoding in one O(N) pass without deleting manual color/size overrides. */
  const applyAnalyticsDocument = useCallback((
    baseDoc: GraphDocument,
    result: GraphAnalyticsResult,
    nextEncoding: NonNullable<GraphDocument['encodings']>[number],
  ) => {
    if (!onCommand) return
    const nextElements = baseDoc.elements.map(element => {
      if (element.data.source !== undefined) return element
      const metric = result.byNodeId[String(element.data.id ?? '')]
      if (!metric) return element
      return {
        ...element,
        data: {
          ...element.data,
          community: metric.communityLabel,
          communityId: metric.community,
          pageRank: Number(metric.pageRank.toFixed(6)),
          betweenness: Number(metric.betweenness.toFixed(6)),
        },
      }
    })
    const nextEncodings = [
      ...(baseDoc.encodings ?? []).filter(enc => enc.channel !== nextEncoding.channel),
      nextEncoding,
    ]
    const nextDoc: GraphDocument = {
      ...baseDoc,
      elements: nextElements,
      encodings: nextEncodings,
      style: { ...baseDoc.style, showLegend: true },
    }
    onCommand([{ type: 'document', document: nextDoc }])
  }, [onCommand])

  const applyColorByCommunity = useCallback(async () => {
    if (!onCommand) return
    const computed = !activeResult || isStale
      ? await runAnalytics()
      : { sig: analytics!.sig, result: activeResult }
    if (!computed || computed.result.communityCount === 0) return
    if (currentSigRef.current !== computed.sig) {
      setAnalyticsError('The graph changed while analytics were running. Run analytics again before applying community colors.')
      return
    }
    try {
      const liveDoc = documentRef.current
      const bg = isHexColor(liveDoc.style.backgroundColor) ? liveDoc.style.backgroundColor : '#ffffff'
      const palette = generateGraphPalette(computed.result.communityCount, bg)
      const values = Object.fromEntries(
        computed.result.communities.map((cluster, index) => [cluster.label, palette.colors[index] ?? palette.neutral]),
      )
      applyAnalyticsDocument(liveDoc, computed.result, {
        channel: 'nodeColor',
        field: 'community',
        values,
        override: true,
      })
      setAnalyticsError('')
      setAnalyticsNote(`Colored ${computed.result.nodes.length} nodes across ${computed.result.communityCount} Louvain communities.`)
    } catch (error) {
      setAnalyticsError(error instanceof Error ? error.message : String(error))
    }
  }, [activeResult, analytics, applyAnalyticsDocument, isStale, onCommand, runAnalytics])

  const applySizeByMetric = useCallback(async (field: 'pageRank' | 'betweenness') => {
    if (!onCommand) return
    const computed = !activeResult || isStale
      ? await runAnalytics()
      : { sig: analytics!.sig, result: activeResult }
    if (!computed || computed.result.nodes.length === 0) return
    if (currentSigRef.current !== computed.sig) {
      setAnalyticsError('The graph changed while analytics were running. Run analytics again before applying node sizing.')
      return
    }
    try {
      const liveDoc = documentRef.current
      applyAnalyticsDocument(liveDoc, computed.result, {
        channel: 'nodeSize',
        field,
        override: true,
      })
      setAnalyticsError('')
      setAnalyticsNote(
        field === 'pageRank'
          ? `Sized ${computed.result.nodes.length} nodes by PageRank centrality.`
          : `Sized ${computed.result.nodes.length} nodes by Brandes betweenness centrality.`,
      )
    } catch (error) {
      setAnalyticsError(error instanceof Error ? error.message : String(error))
    }
  }, [activeResult, analytics, applyAnalyticsDocument, isStale, onCommand, runAnalytics])

  const isReviewEncoding = useCallback(
    (enc: NonNullable<GraphDocument['encodings']>[number]) =>
      enc.override === true && (
        (enc.channel === 'nodeColor' && enc.field === 'community') ||
        (enc.channel === 'nodeSize' && (enc.field === 'pageRank' || enc.field === 'betweenness'))
      ),
    [],
  )

  const resetAnalyticsEncodings = useCallback(() => {
    if (!onCommand) return
    const remaining = (document.encodings ?? []).filter(enc => !isReviewEncoding(enc))
    onCommand([{ type: 'encodings', encodings: remaining }])
    setAnalyticsNote('Cleared analytics visual mappings.')
  }, [document.encodings, isReviewEncoding, onCommand])

  const colorEncodingActive = document.encodings?.some(e => isReviewEncoding(e) && e.channel === 'nodeColor' && e.field === 'community') ?? false
  const pageRankSizeActive = document.encodings?.some(e => isReviewEncoding(e) && e.channel === 'nodeSize' && e.field === 'pageRank') ?? false
  const betweennessSizeActive = document.encodings?.some(e => isReviewEncoding(e) && e.channel === 'nodeSize' && e.field === 'betweenness') ?? false

  const sortedNodes = useMemo(() => {
    if (!activeResult) return []
    const list = [...activeResult.nodes]
    list.sort((a, b) => {
      if (sortBy === 'betweenness') return b.betweenness - a.betweenness || b.pageRank - a.pageRank
      if (sortBy === 'community') return a.community - b.community || b.pageRank - a.pageRank
      if (sortBy === 'degree') return b.degree - a.degree || b.pageRank - a.pageRank
      return b.pageRank - a.pageRank || b.betweenness - a.betweenness
    })
    return list
  }, [activeResult, sortBy])

  const topBridge = useMemo(() => {
    if (!activeResult || !activeResult.nodes.length) return null
    return [...activeResult.nodes].sort((a, b) => b.betweenness - a.betweenness || b.pageRank - a.pageRank)[0] ?? null
  }, [activeResult])

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const displayedNodes = showAllNodes ? sortedNodes : sortedNodes.slice(0, 12)

  return (
    <Review aria-label="Graph analysis">
      <h2>Review</h2>
      <p>
        {metrics.nodeCount} nodes · {metrics.edgeCount} edges · {analysis.components.length} weakly connected components
      </p>

      <AnalyticsBand aria-label="Communities and centrality analytics">
        <h3>Communities &amp; centrality</h3>
        <p>
          Runs Louvain modularity clustering, PageRank (d = 0.85), and Brandes betweenness centrality in a background worker.
        </p>
        <ControlRow>
          <button
            type="button"
            disabled={analyticsBusy || metrics.nodeCount === 0}
            onClick={() => void runAnalytics()}
          >
            {analyticsBusy ? 'Computing…' : activeResult ? 'Re-run analytics' : 'Run Louvain & centrality'}
          </button>
          {analyticsBusy && (
            <button type="button" onClick={() => abortRef.current?.abort()}>
              Cancel
            </button>
          )}
        </ControlRow>

        {metrics.nodeCount === 0 && (
          <IssueNotice>
            <span role="status">
              <strong>No nodes to analyze.</strong> Add nodes and connections in Data, or import a table, then run analytics.
            </span>
          </IssueNotice>
        )}

        {isStale && (
          <IssueNotice>
            <span role="status">
              <strong>Metrics are out of date.</strong> The graph changed since analytics ran, so the clusters, centrality
              scores and mappings below describe the earlier graph.
            </span>
            <button type="button" disabled={analyticsBusy} onClick={() => void runAnalytics()}>
              Refresh metrics now
            </button>
          </IssueNotice>
        )}

        {analyticsError && (
          <IssueNotice $tone="failed">
            <span role="alert">
              <strong>Analytics could not finish.</strong> {analyticsError}
            </span>
            <button type="button" disabled={analyticsBusy || metrics.nodeCount === 0} onClick={() => void runAnalytics()}>
              Retry analytics
            </button>
          </IssueNotice>
        )}
        {analyticsNote && <p role="status">{analyticsNote}</p>}

        {activeResult && (
          <>
            <MetricGrid aria-label="Analytics summary">
              <MetricCard>
                <strong>{activeResult.communityCount}</strong>
                <span>Louvain clusters</span>
              </MetricCard>
              <MetricCard>
                <strong>{activeResult.modularity.toFixed(3)}</strong>
                <span>Modularity (Q)</span>
              </MetricCard>
              <MetricCard>
                <strong title={activeResult.nodes[0]?.label}>{activeResult.nodes[0]?.label ?? '—'}</strong>
                <span>
                  Top PageRank{activeResult.nodes[0] ? ` · ${activeResult.nodes[0].pageRank.toFixed(3)}` : ''}
                </span>
              </MetricCard>
              <MetricCard>
                <strong title={topBridge?.label}>{topBridge?.label ?? '—'}</strong>
                <span>Top Bridge{topBridge ? ` · ${topBridge.betweenness.toFixed(3)}` : ''}</span>
              </MetricCard>
            </MetricGrid>

            {onCommand && (
              <>
                <ControlRow>
                  <button
                    type="button"
                    aria-pressed={colorEncodingActive}
                    disabled={analyticsBusy}
                    onClick={() => void applyColorByCommunity()}
                  >
                    Color by community
                  </button>
                  <button
                    type="button"
                    aria-pressed={pageRankSizeActive}
                    disabled={analyticsBusy}
                    onClick={() => void applySizeByMetric('pageRank')}
                  >
                    Size by PageRank
                  </button>
                </ControlRow>
                <ControlRow>
                  <button
                    type="button"
                    aria-pressed={betweennessSizeActive}
                    disabled={analyticsBusy}
                    onClick={() => void applySizeByMetric('betweenness')}
                  >
                    Size by betweenness
                  </button>
                  {(colorEncodingActive || pageRankSizeActive || betweennessSizeActive) && (
                    <button type="button" onClick={resetAnalyticsEncodings}>
                      Reset mapping
                    </button>
                  )}
                </ControlRow>
              </>
            )}

            <h3>Clusters ({activeResult.communityCount})</h3>
            <ClusterList>
              {activeResult.communities.slice(0, 20).map(cluster => (
                <ClusterButton
                  key={cluster.label}
                  type="button"
                  data-selected={
                    cluster.nodeIds.length > 0 && cluster.nodeIds.every(id => selectedSet.has(id)) ? 'true' : undefined
                  }
                  onClick={() => focusIds(cluster.nodeIds)}
                >
                  <ClusterLeft>
                    <Swatch $color={clusterPalette.get(cluster.label) ?? document.style.nodeColor} />
                    <span>{cluster.label} · {cluster.size} node{cluster.size === 1 ? '' : 's'}</span>
                  </ClusterLeft>
                  <ClusterHub title={cluster.topNodeLabel}>Hub: {cluster.topNodeLabel}</ClusterHub>
                </ClusterButton>
              ))}
            </ClusterList>
            {activeResult.communityCount > 20 && (
              <p>Showing the 20 largest of {activeResult.communityCount} clusters.</p>
            )}

            <h3>Node metrics</h3>
            <SortRow>
              {(['pageRank', 'betweenness', 'community', 'degree'] as const).map(key => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={sortBy === key}
                  onClick={() => setSortBy(key)}
                >
                  {key === 'pageRank' ? 'PageRank' : key === 'betweenness' ? 'Bridge' : key === 'community' ? 'Cluster' : 'Degree'}
                </button>
              ))}
            </SortRow>
            <MetricsTableWrap>
              <MetricsTable aria-label="Node centrality and community metrics">
                <thead>
                  <tr>
                    <th scope="col">Node</th>
                    <th scope="col" aria-sort={sortBy === 'community' ? 'ascending' : undefined}>Cluster</th>
                    <th scope="col" aria-sort={sortBy === 'pageRank' ? 'descending' : undefined}>PR</th>
                    <th scope="col" aria-sort={sortBy === 'betweenness' ? 'descending' : undefined}>Betw.</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedNodes.map(node => (
                    <tr
                      key={node.id}
                      data-selected={selectedSet.has(node.id) ? 'true' : undefined}
                      onClick={() => focusIds([node.id])}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault()
                          focusIds([node.id])
                        }
                      }}
                      tabIndex={0}
                    >
                      <td title={node.label}>{node.label}</td>
                      <td>C{node.community + 1}</td>
                      <td>{node.pageRank.toFixed(3)}</td>
                      <td>{node.betweenness.toFixed(3)}</td>
                    </tr>
                  ))}
                </tbody>
              </MetricsTable>
            </MetricsTableWrap>
            {sortedNodes.length > 12 && (
              <button type="button" onClick={() => setShowAllNodes(v => !v)}>
                {showAllNodes ? 'Show top 12 nodes' : `Show all ${sortedNodes.length} nodes`}
              </button>
            )}
          </>
        )}
      </AnalyticsBand>

      <MetricGrid aria-label="Network metrics">
        <MetricCard>
          <strong>{metrics.density.toFixed(3)}</strong>
          <span>Density</span>
        </MetricCard>
        <MetricCard>
          <strong>{metrics.averageDegree.toFixed(2)}</strong>
          <span>Average degree</span>
        </MetricCard>
        <MetricCard>
          <strong>{metrics.selfLoopCount}</strong>
          <span>Self-loops</span>
        </MetricCard>
        <MetricCard>
          <strong>{metrics.isolatedNodeIds.length}</strong>
          <span>Isolated nodes</span>
        </MetricCard>
      </MetricGrid>
      {metrics.isolatedNodeIds.length > 0 && (
        <button type="button" onClick={() => focusIds(metrics.isolatedNodeIds)}>
          Select isolated nodes ({metrics.isolatedNodeIds.length})
        </button>
      )}
      {metrics.topHubs.length > 0 && (
        <>
          <h3>Top hubs by degree</h3>
          {metrics.topHubs.map(hub => (
            <button key={hub.id} type="button" onClick={() => focusIds([hub.id])}>
              {hub.label} · degree {hub.degree}
              {directed ? ` (${hub.inDegree} in / ${hub.outDegree} out)` : ''}
            </button>
          ))}
        </>
      )}
      <h3>Structure</h3>
      <p>
        Components ignore arrow direction. Paths count edges equally and {directed ? 'follow arrows' : 'can travel either way'}.
      </p>
      {analysis.components.slice(0, 30).map((component, index) => (
        <button key={component[0]} type="button" onClick={() => focusIds(component)}>
          Component {index + 1} · {component.length} nodes
        </button>
      ))}
      <p>
        {analysis.cycle
          ? `Cycle found: ${analysis.cycle.join(' → ')}`
          : `No ${directed ? 'directed' : 'undirected'} cycles found.`}
      </p>
      {analysis.cycle && (
        <button
          type="button"
          onClick={() => focusIds(cycleSelectionIds(elements, analysis.cycle!, directed))}
        >
          Select cycle
        </button>
      )}
      <h3>Color accessibility</h3>
      {colorWarnings.length ? (
        colorWarnings.map(warning => <p key={warning}>{warning}</p>)
      ) : (
        <p>Measured colors pass the current contrast and separation checks.</p>
      )}
      <p>
        Checks simulate protanopia, deuteranopia and tritanopia. They are guidance, not an accessibility certification; keep labels and shapes as additional cues.
      </p>
      <p>Use Explore for neighborhoods, paths, filters, and saved views.</p>
    </Review>
  )
}
