import { useMemo, useRef, useState } from 'react'

import type { PaletteEntry, PalettePreviewBlock } from '../appTypes'
import { NOTE_COLORS } from '../lib/note'
import { ChevronDown } from './Icons'

type PaletteTreeNode = PaletteDirectoryNode | PaletteEntryNode

type PaletteEntryNode = {
  kind: 'entry'
  key: string
  entry: PaletteEntry
}

type PaletteDirectoryNode = {
  kind: 'directory'
  key: string
  label: string
  children: PaletteTreeNode[]
  defaultExpanded?: boolean
  emptyLabel?: string
  _directories?: Map<string, PaletteDirectoryNode>
}

export function BlockPalette({
  entries,
  groupTemplatesByProvider,
  searchActive,
  onCreate,
  onInspectEntry,
  onDragStart,
  onDragEnd,
}: {
  entries: PaletteEntry[]
  groupTemplatesByProvider: boolean
  searchActive: boolean
  onCreate: (entry: PaletteEntry) => Promise<void>
  onInspectEntry: (entry: PaletteEntry) => void
  onDragStart: (entry: PaletteEntry) => void
  onDragEnd: () => void
}) {
  const dragImageRef = useRef<HTMLSpanElement>(null)
  const [expandedDirectories, setExpandedDirectories] = useState<Record<string, boolean>>({})
  const sections = useMemo(
    () => buildPaletteSections(entries, groupTemplatesByProvider),
    [entries, groupTemplatesByProvider],
  )

  function isExpanded(node: PaletteDirectoryNode): boolean {
    if (searchActive) {
      return true
    }
    return expandedDirectories[node.key] ?? node.defaultExpanded ?? false
  }

  function toggleDirectory(node: PaletteDirectoryNode) {
    setExpandedDirectories((current) => ({
      ...current,
      [node.key]: !(current[node.key] ?? node.defaultExpanded ?? false),
    }))
  }

  function renderNode(node: PaletteTreeNode, depth: number): JSX.Element {
    if (node.kind === 'entry') {
      return renderEntryNode(node)
    }
    const expanded = isExpanded(node)
    return (
      <div key={node.key} className={`palette-directory depth-${depth} ${expanded ? 'is-expanded' : 'is-collapsed'}`}>
        <button
          type="button"
          className="palette-directory-toggle"
          onClick={() => toggleDirectory(node)}
          aria-expanded={expanded}
        >
          <ChevronDown />
          <span>{node.label}</span>
        </button>
        {expanded ? (
          <div className="palette-directory-children">
            {node.children.length
              ? node.children.map((child) => renderNode(child, depth + 1))
              : <p className="muted-copy palette-empty-message">{node.emptyLabel ?? 'No matching blocks.'}</p>}
          </div>
        ) : null}
      </div>
    )
  }

  function renderEntryNode(node: PaletteEntryNode): JSX.Element {
    const detail = node.entry.description?.trim() || node.entry.documentation?.split(/\r?\n/, 1)[0]?.trim() || ''
    const title = detail && detail !== node.entry.title ? `${node.entry.title}\n${detail}` : node.entry.title
    return (
      <div key={node.key} className="palette-entry-row">
        <button
          type="button"
          className="palette-entry-action draggable-block"
          title={title}
          onClick={() => void onCreate(node.entry)}
          draggable
          onDragStart={(event) => {
            event.dataTransfer.effectAllowed = 'copy'
            event.dataTransfer.setData('text/plain', node.entry.key)
            if (dragImageRef.current) event.dataTransfer.setDragImage(dragImageRef.current, 0, 0)
            onDragStart(node.entry)
          }}
          onDragEnd={onDragEnd}
        >
          <span className="palette-entry-label">{node.entry.title}</span>
        </button>
        <button
          type="button"
          className="secondary palette-entry-info"
          aria-label={`Show information for ${node.entry.title}`}
          title={`Show information for ${node.entry.title}`}
          onClick={(event) => {
            event.stopPropagation()
            onInspectEntry(node.entry)
          }}
        >
          <em>i</em>
        </button>
      </div>
    )
  }

  return (
    <div className="block-palette">
      <span className="palette-drag-image" ref={dragImageRef} aria-hidden="true" />
      {sections.map((section) => renderNode(section, 0))}
    </div>
  )
}

function buildPaletteSections(entries: PaletteEntry[], groupTemplatesByProvider: boolean): PaletteDirectoryNode[] {
  return [
    createSection(
      'palette:core',
      'Core blocks',
      entries.filter((entry) => entry.kind !== 'pipeline' && entry.kind !== 'template'),
    ),
    createTemplateSection(
      'palette:pipelines',
      'Pipeline templates',
      entries.filter((entry) => entry.kind === 'pipeline'),
      groupTemplatesByProvider,
    ),
    createTemplateSection(
      'palette:notebooks',
      'Notebook templates',
      entries.filter((entry) => entry.kind === 'template'),
      groupTemplatesByProvider,
    ),
  ].map(sortPaletteDirectory)
}

function sortPaletteDirectory(directory: PaletteDirectoryNode): PaletteDirectoryNode {
  directory.children.sort((left, right) => {
    if (left.kind !== right.kind) {
      return left.kind === 'directory' ? -1 : 1
    }
    const leftLabel = left.kind === 'directory' ? left.label : left.entry.title
    const rightLabel = right.kind === 'directory' ? right.label : right.entry.title
    return leftLabel.localeCompare(rightLabel)
  })
  for (const child of directory.children) {
    if (child.kind === 'directory') {
      sortPaletteDirectory(child)
    }
  }
  return directory
}

function createSection(key: string, label: string, entries: PaletteEntry[]): PaletteDirectoryNode {
  return {
    kind: 'directory',
    key,
    label,
    children: entries.map((entry) => ({ kind: 'entry', key: entry.key, entry })),
    defaultExpanded: true,
    emptyLabel: 'No matching blocks.',
  }
}

function createTemplateSection(
  key: string,
  label: string,
  entries: PaletteEntry[],
  groupTemplatesByProvider: boolean,
): PaletteDirectoryNode {
  const root = createDirectoryNode(key, label, true)
  if (groupTemplatesByProvider) {
    const providerEntries = new Map<string, PaletteEntry[]>()
    for (const entry of entries) {
      const provider = entry.templateProvider ?? 'unknown'
      const current = providerEntries.get(provider)
      if (current) {
        current.push(entry)
      } else {
        providerEntries.set(provider, [entry])
      }
    }
    for (const [provider, providerGroup] of providerEntries) {
      root.children.push(buildTemplateDirectoryTree(`${key}/${provider}`, provider, providerGroup))
    }
    return root
  }
  appendTemplateEntries(root, entries)
  return root
}

function buildTemplateDirectoryTree(key: string, label: string, entries: PaletteEntry[]): PaletteDirectoryNode {
  const root = createDirectoryNode(key, label, false)
  appendTemplateEntries(root, entries)
  return root
}

function appendTemplateEntries(root: PaletteDirectoryNode, entries: PaletteEntry[]) {
  for (const entry of entries) {
    const pathSegments = (entry.templateName ?? '')
      .split('/')
      .map((segment) => segment.trim())
      .filter(Boolean)
    let current = root
    for (const segment of pathSegments.slice(0, -1)) {
      current = ensureChildDirectory(current, segment)
    }
    current.children.push({ kind: 'entry', key: entry.key, entry })
  }
}

function createDirectoryNode(key: string, label: string, defaultExpanded: boolean): PaletteDirectoryNode {
  return {
    kind: 'directory',
    key,
    label,
    children: [],
    defaultExpanded,
    emptyLabel: 'No matching blocks.',
    _directories: new Map(),
  }
}

function ensureChildDirectory(parent: PaletteDirectoryNode, label: string): PaletteDirectoryNode {
  const directories = parent._directories ?? new Map<string, PaletteDirectoryNode>()
  parent._directories = directories
  const existing = directories.get(label)
  if (existing) {
    return existing
  }
  const directory = createDirectoryNode(`${parent.key}/${label}`, label, false)
  directories.set(label, directory)
  parent.children.push(directory)
  return directory
}

export function PaletteDragPreview({ entry, transform }: { entry: PaletteEntry; transform: string }) {
  return (
    <div className={`palette-drag-preview kind-${entry.kind}`} style={{ transform, '--note-color': NOTE_COLORS.yellow } as React.CSSProperties} aria-hidden="true">
      {entry.previewBlocks?.map((block) => <PalettePreviewNode key={block.key} block={block} />)}
    </div>
  )
}

function PalettePreviewNode({ block }: { block: PalettePreviewBlock }) {
  return (
    <div className={`palette-drag-preview-node kind-${block.kind}`} style={{ left: block.x, top: block.y, width: block.width, height: block.height }}>
      {block.kind === 'constant' || block.kind === 'organizer' ? (
        <span>{block.kind === 'constant' ? 'Constant' : block.title}</span>
      ) : block.kind === 'notebook' || block.kind === 'dashboard' ? (
        <>
          <div className="palette-drag-preview-node-header">
            <span className="palette-drag-preview-badge">{block.kind === 'notebook' ? 'N' : 'D'}</span>
            <strong>{block.title}</strong>
          </div>
          <div className="palette-drag-preview-node-body" />
          <div className="palette-drag-preview-node-footer" />
        </>
      ) : null}
    </div>
  )
}
