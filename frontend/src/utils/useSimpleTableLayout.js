import { useCallback, useEffect, useRef, useState } from 'react'
import { tableLayoutStore } from './tableLayoutStore'
import { useTableColumnPrefs } from './useTableColumnPrefs'

const MIN_WIDTH_PX = 60

function readWidths(stateKey) {
  try {
    const parsed = JSON.parse(tableLayoutStore.getItem(stateKey) || 'null')
    const widths = parsed?.widths
    if (!widths || typeof widths !== 'object') return {}
    const clean = {}
    Object.entries(widths).forEach(([key, value]) => {
      const px = Number(value)
      if (Number.isFinite(px) && px >= MIN_WIDTH_PX) clean[key] = px
    })
    return clean
  } catch {
    return {}
  }
}

// Orden y ancho de columnas (guardados por usuario en el servidor) para una
// tabla HTML normal, igual que en las tablas DataTable del resto del sistema.
// `allKeys`: todas las columnas posibles (constante); `activeKeys`: las que
// se muestran ahora. `tableKey` se guarda como '<tableKey>-table-columns' y
// '<tableKey>-table-state'.
export function useSimpleTableLayout(tableKey, allKeys, activeKeys) {
  const prefs = useTableColumnPrefs(tableKey, allKeys)
  const stateKey = `${tableKey}-table-state`
  const [widths, setWidths] = useState(() => readWidths(stateKey))
  const widthsRef = useRef(widths)
  const tableRef = useRef(null)
  const dragKeyRef = useRef(null)
  const [dragOverKey, setDragOverKey] = useState(null)

  useEffect(() => { widthsRef.current = widths }, [widths])

  const orderedKeys = prefs.orderedKeys.filter((key) => activeKeys.includes(key))
  const isFixed = orderedKeys.length > 0 && orderedKeys.every((key) => widths[key])
  const tableWidth = isFixed ? orderedKeys.reduce((total, key) => total + widths[key], 0) : null

  const startResize = useCallback((key, event) => {
    event.preventDefault()
    event.stopPropagation()
    const table = tableRef.current
    if (!table) return
    // Mide todas las columnas visibles: asi todas quedan con ancho propio.
    const base = {}
    table.querySelectorAll('thead th[data-col]').forEach((th) => {
      base[th.getAttribute('data-col')] = Math.round(th.getBoundingClientRect().width)
    })
    const startX = event.clientX
    const startWidth = base[key] || MIN_WIDTH_PX
    const onMove = (moveEvent) => {
      const next = { ...base, [key]: Math.max(MIN_WIDTH_PX, Math.round(startWidth + moveEvent.clientX - startX)) }
      widthsRef.current = next
      setWidths(next)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      tableLayoutStore.setItem(stateKey, JSON.stringify({ widths: widthsRef.current }))
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [stateKey])

  const moveColumn = useCallback((fromKey, toKey) => {
    if (!fromKey || !toKey || fromKey === toKey) return
    const full = prefs.orderedKeys.filter((key) => key !== fromKey)
    const toIndex = full.indexOf(toKey)
    const fromIndex = prefs.orderedKeys.indexOf(fromKey)
    const originalToIndex = prefs.orderedKeys.indexOf(toKey)
    // Hacia la derecha cae despues de la columna destino; hacia la izquierda, antes.
    full.splice(fromIndex < originalToIndex ? toIndex + 1 : toIndex, 0, fromKey)
    prefs.setVisibleOrder(full)
  }, [prefs])

  const headerProps = useCallback((key) => ({
    'data-col': key,
    draggable: true,
    style: widths[key] && isFixed ? { width: widths[key], minWidth: widths[key], maxWidth: widths[key] } : undefined,
    className: dragOverKey === key ? 'is-drag-over' : undefined,
    onDragStart: (event) => {
      dragKeyRef.current = key
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', key)
    },
    onDragOver: (event) => {
      if (!dragKeyRef.current) return
      event.preventDefault()
      setDragOverKey(key)
    },
    onDragLeave: () => setDragOverKey((current) => (current === key ? null : current)),
    onDrop: (event) => {
      event.preventDefault()
      const from = dragKeyRef.current
      dragKeyRef.current = null
      setDragOverKey(null)
      moveColumn(from, key)
    },
    onDragEnd: () => { dragKeyRef.current = null; setDragOverKey(null) },
  }), [dragOverKey, isFixed, moveColumn, widths])

  return {
    orderedKeys,
    tableRef,
    headerProps,
    startResize,
    tableStyle: isFixed ? { tableLayout: 'fixed', width: tableWidth, minWidth: tableWidth } : undefined,
    isFixed,
  }
}
