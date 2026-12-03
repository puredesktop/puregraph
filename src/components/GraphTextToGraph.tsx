import { useEffect, useRef, useState } from 'react'
import styled from 'styled-components'
import type { GraphCommand } from '../lib/graphCommands'
import type { GraphDocument } from '../lib/graphDocument'
import type { GraphProposal } from '../lib/graphProposal'
import {
  buildTextToGraphCommands,
  checkOllamaStatus,
  EXAMPLE_TEXT_TO_GRAPH_NOTES,
  extractGraphFromText,
  type OllamaStatus,
  type TextToGraphExtraction,
} from '../lib/textToGraph'
import { ControlRow } from './GraphPanel'
import { IssueNotice } from './GraphReview'

const ExtractBlock = styled.section`
  display: grid;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--pure-chrome-fence, var(--n-fence));
  min-width: 0;
  code { font-size: 0.95em; overflow-wrap: anywhere; }
  && :is(button, textarea) { border-radius: var(--pure-chrome-radius, 3px); }
  /* A toggle keeps one weight, pressed or not, so pressing it never reflows its neighbours. */
  && button[aria-pressed] { font-weight: 600; }
`

const CandidateList = styled.div`
  display: grid;
  min-width: 0;
  max-height: 240px;
  overflow-x: hidden;
  overflow-y: auto;
  border: 1px solid var(--pure-chrome-line, var(--n-line));
  border-radius: var(--pure-chrome-radius, 3px);
  background: var(--pure-chrome-surface, var(--n-sheet));
  @media (max-width: 768px) { max-height: 320px; }
`

/** A candidate is a row: edge to edge and square on a hairline, with its checkbox and words 10px in. */
const CandidateItem = styled.label`
  && {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: start;
    gap: 8px;
    min-width: 0;
    margin: 0;
    padding: 6px 10px;
    border-bottom: 1px solid var(--pure-chrome-fence, var(--n-fence));
    border-radius: 0;
    font-weight: 400;
    cursor: pointer;
  }
  &&:last-child { border-bottom: 0; }
  &&:hover { background: var(--n-hover, var(--pure-chrome-hover)); }
  &&:has(input:disabled) { cursor: default; }
  && input[type='checkbox'] { margin-top: 2px; }
  /* Touch: the whole row is 44px to press and the box is big enough to hit. */
  @media (pointer: coarse), (max-width: 768px) {
    && { min-height: 44px; align-items: center; }
    && input[type='checkbox'] { width: 20px; height: 20px; margin-top: 0; }
  }
`

const CandidateMeta = styled.span`
  display: grid;
  gap: 2px;
  min-width: 0;
  strong { font-size: 12px; font-weight: 600; color: var(--n-ink, var(--platform-colors-text)); overflow-wrap: anywhere; }
  small { font-size: 11px; color: var(--pure-chrome-muted, var(--n-faint)); overflow-wrap: anywhere; }
`

const QuoteText = styled.span`
  font-size: 11px;
  font-style: italic;
  color: var(--pure-chrome-muted, var(--n-faint));
  overflow-wrap: anywhere;
`

const CountLine = styled.p`
  font-variant-numeric: tabular-nums;
`

interface GraphTextToGraphProps {
  document: GraphDocument
  proposal: GraphProposal | null
  onPrepareProposal: (title: string, commands: GraphCommand[]) => Promise<string>
  onDiscardProposal: (proposalId?: string) => void
}

export function GraphTextToGraph({
  document,
  proposal,
  onPrepareProposal,
  onDiscardProposal,
}: GraphTextToGraphProps): React.ReactElement {
  const [sourceText, setSourceText] = useState('')
  const [engineMode, setEngineMode] = useState<'auto' | 'offline'>('auto')
  const [mergeMode, setMergeMode] = useState<'merge' | 'replace'>('merge')
  const [ollama, setOllama] = useState<OllamaStatus | null>(null)
  const [extracting, setExtracting] = useState(false)
  const [staging, setStaging] = useState(false)
  const [extraction, setExtraction] = useState<TextToGraphExtraction | null>(null)
  const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set())
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<Set<string>>(new Set())
  const [statusMessage, setStatusMessage] = useState('')
  const [errorMessage, setErrorMessage] = useState('')
  const extractionGenRef = useRef(0)
  const extractAbortRef = useRef<AbortController | null>(null)

  const updateSourceText = (next: string) => {
    extractionGenRef.current++
    extractAbortRef.current?.abort()
    extractAbortRef.current = null
    setExtracting(false)
    setSourceText(next)
    setExtraction(null)
    setSelectedNodeIds(new Set())
    setSelectedEdgeIds(new Set())
    setStatusMessage('')
    setErrorMessage('')
  }

  useEffect(() => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    void checkOllamaStatus(1000, controller?.signal).then(status => {
      if (!controller?.signal.aborted) setOllama(status)
    })
    return () => {
      controller?.abort()
      extractAbortRef.current?.abort()
    }
  }, [])

  async function runExtraction(mode: 'auto' | 'offline' = engineMode) {
    const ticket = ++extractionGenRef.current
    extractAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    extractAbortRef.current = controller
    const snapshotText = sourceText
    setExtracting(true)
    setExtraction(null)
    setErrorMessage('')
    setStatusMessage('')
    try {
      const result = await extractGraphFromText(snapshotText, {
        mode,
        model: ollama?.selectedModel,
        signal: controller?.signal,
      })
      if (ticket !== extractionGenRef.current) return
      setExtraction(result)
      setSelectedNodeIds(new Set(result.nodes.map(n => n.id)))
      setSelectedEdgeIds(new Set(result.edges.map(e => e.id)))
      setStatusMessage(result.notes.join(' '))
    } catch (error) {
      if (ticket !== extractionGenRef.current) return
      setExtraction(null)
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      if (ticket === extractionGenRef.current) {
        if (extractAbortRef.current === controller) extractAbortRef.current = null
        setExtracting(false)
      }
    }
  }

  async function stageProposal() {
    if (!extraction) return
    setStaging(true)
    setErrorMessage('')
    try {
      const approvedNodes = extraction.nodes.filter(n => selectedNodeIds.has(n.id))
      const approvedEdges = extraction.edges.filter(
        e => selectedEdgeIds.has(e.id) && selectedNodeIds.has(e.source) && selectedNodeIds.has(e.target),
      )
      const { title, commands } = buildTextToGraphCommands(document, approvedNodes, approvedEdges, mergeMode)
      await onPrepareProposal(title, commands)
      setStatusMessage('Proposal staged for review — open "Review proposal" above to inspect before/after and apply.')
      setExtraction(null)
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setStaging(false)
    }
  }

  const toggleNode = (id: string) => {
    setSelectedNodeIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleEdge = (id: string) => {
    setSelectedEdgeIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const activeEdgeCount = extraction
    ? extraction.edges.filter(
        e => selectedEdgeIds.has(e.id) && selectedNodeIds.has(e.source) && selectedNodeIds.has(e.target),
      ).length
    : 0

  return (
    <ExtractBlock aria-label="Text to graph extraction">
      <h3>Build graph from notes</h3>
      <p>
        Paste notes or relationships (e.g. <code>Alice leads Platform Team</code> or <code>Auth -&gt; Billing : verifies</code>).
        Extracted entities always stage as a reviewable proposal before changing the graph.
      </p>
      <p>
        Engine:{' '}
        {ollama?.available
          ? `Local Ollama ready (${ollama.selectedModel})`
          : 'Offline deterministic extractor (Ollama not running on 127.0.0.1:11434)'}
      </p>
      <ControlRow>
        <button
          type="button"
          aria-pressed={engineMode === 'auto'}
          onClick={() => setEngineMode('auto')}
        >
          Auto (Ollama / Offline)
        </button>
        <button
          type="button"
          aria-pressed={engineMode === 'offline'}
          onClick={() => setEngineMode('offline')}
        >
          Offline rules
        </button>
      </ControlRow>
      <label>
        Notes or text to extract
        <textarea
          aria-label="Text to graph notes"
          value={sourceText}
          onChange={event => updateSourceText(event.target.value)}
          placeholder={'Climate Warming accelerates Glacier Melt.\nGlacier Melt -> Sea Level Rise : drives'}
        />
      </label>
      <ControlRow>
        <button
          type="button"
          disabled={extracting || !sourceText.trim()}
          onClick={() => void runExtraction()}
        >
          {extracting ? 'Extracting…' : 'Extract candidates'}
        </button>
        <button
          type="button"
          disabled={extracting}
          onClick={() => updateSourceText(EXAMPLE_TEXT_TO_GRAPH_NOTES)}
        >
          Insert example notes
        </button>
      </ControlRow>

      {proposal && (
        <IssueNotice>
          <span role="status">
            <strong>Another proposal is waiting.</strong> “{proposal.title}” is pending review, so new candidates can’t be
            staged yet. Apply it from Review proposal, or discard it here to continue.
          </span>
          <button type="button" onClick={() => onDiscardProposal(proposal.id)}>
            Discard pending proposal
          </button>
        </IssueNotice>
      )}

      {extraction && extraction.nodes.length === 0 && (
        <IssueNotice>
          <span role="status">
            <strong>No candidates found.</strong> Write one relationship per sentence or line, such as{' '}
            <code>Auth -&gt; Billing : verifies</code>, then extract again.
          </span>
          <button
            type="button"
            disabled={extracting}
            onClick={() => updateSourceText(EXAMPLE_TEXT_TO_GRAPH_NOTES)}
          >
            Try the example notes
          </button>
        </IssueNotice>
      )}

      {extraction && extraction.nodes.length > 0 && (
        <>
          <CountLine>
            Review candidates ({selectedNodeIds.size}/{extraction.nodes.length} nodes · {activeEdgeCount}/{extraction.edges.length} edges selected):
          </CountLine>
          <ControlRow>
            <button
              type="button"
              aria-pressed={mergeMode === 'merge'}
              onClick={() => setMergeMode('merge')}
            >
              Merge into graph
            </button>
            <button
              type="button"
              aria-pressed={mergeMode === 'replace'}
              onClick={() => setMergeMode('replace')}
            >
              Replace graph
            </button>
          </ControlRow>
          <CandidateList aria-label="Extracted candidate entities">
            {extraction.nodes.map(node => (
              <CandidateItem key={`node-${node.id}`}>
                <input
                  type="checkbox"
                  checked={selectedNodeIds.has(node.id)}
                  onChange={() => toggleNode(node.id)}
                />
                <CandidateMeta>
                  <strong>{node.label}</strong>
                  <small>Node · {node.category} · id: {node.id}</small>
                  <QuoteText>{node.sourceQuote ? `“${node.sourceQuote}”` : 'Unverified quote (not found verbatim in source text)'}</QuoteText>
                </CandidateMeta>
              </CandidateItem>
            ))}
            {extraction.edges.map(edge => {
              const endpointsSelected = selectedNodeIds.has(edge.source) && selectedNodeIds.has(edge.target)
              return (
                <CandidateItem key={`edge-${edge.id}`}>
                  <input
                    type="checkbox"
                    disabled={!endpointsSelected}
                    checked={endpointsSelected && selectedEdgeIds.has(edge.id)}
                    onChange={() => toggleEdge(edge.id)}
                  />
                  <CandidateMeta>
                    <strong>
                      {edge.source} → {edge.target}
                      {edge.label ? ` (${edge.label})` : ''}
                    </strong>
                    <small>
                      Relationship{endpointsSelected ? '' : ' · select both endpoint nodes to include it'}
                    </small>
                    <QuoteText>{edge.sourceQuote ? `“${edge.sourceQuote}”` : 'Unverified quote (not found verbatim in source text)'}</QuoteText>
                  </CandidateMeta>
                </CandidateItem>
              )
            })}
          </CandidateList>
          <ControlRow>
            <button
              type="button"
              disabled={extracting || staging || !!proposal || selectedNodeIds.size === 0}
              onClick={() => void stageProposal()}
            >
              {staging ? 'Staging…' : 'Stage proposal for review'}
            </button>
            <button
              type="button"
              disabled={staging}
              onClick={() => {
                setExtraction(null)
                setStatusMessage('')
              }}
            >
              Clear candidates
            </button>
          </ControlRow>
        </>
      )}

      {statusMessage && <p role="status">{statusMessage}</p>}
      {errorMessage && (
        <IssueNotice $tone="failed">
          <span role="alert">
            <strong>Extraction failed.</strong> {errorMessage}
          </span>
          <div>
            <button
              type="button"
              disabled={
                extracting ||
                staging ||
                !sourceText.trim() ||
                (!!extraction && (!!proposal || selectedNodeIds.size === 0))
              }
              onClick={() => void (extraction ? stageProposal() : runExtraction())}
            >
              {extraction ? 'Retry staging' : 'Retry extraction'}
            </button>
            {!extraction && engineMode === 'auto' && (
              <button
                type="button"
                disabled={extracting || !sourceText.trim()}
                onClick={() => {
                  setEngineMode('offline')
                  void runExtraction('offline')
                }}
              >
                Use offline rules
              </button>
            )}
          </div>
        </IssueNotice>
      )}
    </ExtractBlock>
  )
}
