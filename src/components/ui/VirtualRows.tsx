import React, { createContext, useCallback, useContext, useEffect, useRef } from 'react'
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'

type Key = string | number

const PinContext = createContext<((pinned: boolean) => void) | null>(null)

/**
 * Keep the calling row mounted while `active`, even when it is scrolled away.
 * A row that owns an open menu, a dialog or unsaved input must call this, or
 * scrolling would silently close it.
 */
export function useRowPin(active: boolean): void {
  const pin = useContext(PinContext)
  useEffect(() => {
    if (!active || !pin) return
    pin(true)
    return () => pin(false)
  }, [active, pin])
}

function Row({ rowKey, index, count, top, setPinned, measure, children }: {
  rowKey: Key; index: number; count: number; top: number
  setPinned: (key: Key, pinned: boolean) => void
  measure?: (element: HTMLElement | null) => void
  children: React.ReactNode
}) {
  const pin = useCallback((pinned: boolean) => setPinned(rowKey, pinned), [setPinned, rowKey])
  return (
    // `top`, not a transform: a transformed ancestor would become the reference
    // frame of the position:fixed menus and dialogs that rows open.
    <div ref={measure} data-index={index} role="listitem" aria-posinset={index + 1} aria-setsize={count} style={{ position: 'absolute', top, left: 0, right: 0 }}>
      <PinContext.Provider value={pin}>{children}</PinContext.Provider>
    </div>
  )
}

interface VirtualRowsProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  count: number
  /** Stable, unique identity of a row. Must be a new function when the rows change. */
  getKey: (index: number) => Key
  /** Exact height of a row in pixels, or a first guess when `measure` is set. */
  size: number | ((index: number) => number)
  /** Measure rendered rows, for rows whose height depends on their content. */
  measure?: boolean
  gap?: number
  paddingStart?: number
  paddingEnd?: number
  /** Scroll just enough to show this row, whenever the value changes. */
  reveal?: number
  children: (index: number) => React.ReactNode
}

/**
 * A scrolling list that renders only the rows near the viewport. Selection and
 * everything else a hidden row must remember belongs to the caller. The element
 * itself scrolls, so it needs a bounded height from its style or its parent.
 */
export function VirtualRows({ count, getKey, size, measure = false, gap = 0, paddingStart = 0, paddingEnd = 0, reveal, children, style, ...rest }: VirtualRowsProps) {
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(new Set<Key>())
  const focused = useRef<Key | null>(null)
  const setPinned = useCallback((key: Key, value: boolean) => {
    if (value) pinned.current.add(key)
    else pinned.current.delete(key)
  }, [])
  const rangeExtractor = useCallback((range: Range) => {
    const visible = defaultRangeExtractor(range)
    // A focused element that is removed, such as a menu that closes, sends no
    // blur event, so ask the document instead of trusting the last focus event.
    const focusedKey = scroller.current?.contains(document.activeElement) ? focused.current : null
    if (pinned.current.size === 0 && focusedKey === null) return visible
    const extra: number[] = []
    for (let index = 0; index < range.count; index++) {
      const key = getKey(index)
      if (key === focusedKey || pinned.current.has(key)) extra.push(index)
    }
    return [...new Set([...visible, ...extra])].sort((a, b) => a - b)
  }, [getKey])
  const virtualizer = useVirtualizer({
    count, getItemKey: getKey, gap, paddingStart, paddingEnd, rangeExtractor, overscan: 12,
    getScrollElement: () => scroller.current,
    estimateSize: index => typeof size === 'number' ? size : size(index),
  })
  useEffect(() => { if (reveal !== undefined && reveal >= 0) virtualizer.scrollToIndex(reveal) }, [reveal, virtualizer])
  return (
    <div
      {...rest} ref={scroller} style={{ overflowY: 'auto', ...style }}
      onFocusCapture={event => {
        const row = (event.target as HTMLElement).closest<HTMLElement>('[data-index]')
        focused.current = row ? getKey(Number(row.dataset.index)) : null
      }}
      onBlurCapture={() => { focused.current = null }}
    >
      <div role="list" style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map(item => (
          <Row key={item.key} rowKey={item.key as Key} index={item.index} count={count} top={item.start}
            setPinned={setPinned} measure={measure ? virtualizer.measureElement : undefined}>
            {children(item.index)}
          </Row>
        ))}
      </div>
    </div>
  )
}
