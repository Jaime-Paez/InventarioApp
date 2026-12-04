import { cloneElement, useCallback, useMemo, useState } from 'react'
import { tableLayoutStore } from './tableLayoutStore'

// Orden y campos visibles de una tabla, guardados por usuario en el servidor.
// `tableKey` ('ordenes-taller') se guarda como '<tableKey>-table-columns'.
// `allKeys` son los campos de la tabla en su orden original.
export function useTableColumnPrefs(tableKey, allKeys) {
  const storageKey = `${tableKey}-table-columns`
  const [saved, setSaved] = useState(() => {
    try {
      const parsed = JSON.parse(tableLayoutStore.getItem(storageKey) || 'null')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return {
          order: Array.isArray(parsed.order) ? parsed.order.filter((k) => typeof k === 'string') : [],
          hidden: Array.isArray(parsed.hidden) ? parsed.hidden.filter((k) => typeof k === 'string') : [],
        }
      }
    } catch {
      // Valor danado: se usan los valores por defecto.
    }
    return { order: [], hidden: [] }
  })

  const persist = useCallback((next) => {
    setSaved(next)
    tableLayoutStore.setItemNow(storageKey, JSON.stringify(next))
  }, [storageKey])

  // Campos guardados que aun existen primero; los nuevos al final.
  const orderedKeys = useMemo(() => {
    const known = saved.order.filter((key) => allKeys.includes(key))
    return [...new Set([...known, ...allKeys])]
  }, [allKeys, saved.order])

  const visibleKeys = useMemo(
    () => orderedKeys.filter((key) => !saved.hidden.includes(key)),
    [orderedKeys, saved.hidden]
  )

  const toggle = useCallback((key) => {
    const hidden = saved.hidden.includes(key)
      ? saved.hidden.filter((k) => k !== key)
      : [...saved.hidden, key]
    persist({ ...saved, hidden })
  }, [persist, saved])

  // Orden nuevo de las columnas visibles (al arrastrar): las ocultas conservan su lugar relativo.
  const setVisibleOrder = useCallback((nextVisible) => {
    const keys = (Array.isArray(nextVisible) ? nextVisible : []).filter((key) => allKeys.includes(key))
    if (!keys.length) return
    const hiddenKeys = orderedKeys.filter((key) => !keys.includes(key))
    persist({ ...saved, order: [...keys, ...hiddenKeys] })
  }, [allKeys, orderedKeys, persist, saved])

  const reset = useCallback(() => {
    setSaved({ order: [], hidden: [] })
    tableLayoutStore.removeItem(storageKey)
  }, [storageKey])

  return { orderedKeys, visibleKeys, hidden: saved.hidden, toggle, setVisibleOrder, reset }
}

// Devuelve los <Column> visibles en el orden guardado. `elementsByKey`: { clave: <Column /> }.
// Cada columna lleva `columnKey` para poder reconocerla al reordenar.
export function pickColumns(prefs, elementsByKey) {
  return prefs.visibleKeys
    .filter((key) => elementsByKey[key])
    .map((key) => cloneElement(elementsByKey[key], { key, columnKey: key }))
}

// onColReorder de PrimeReact -> orden guardado.
export function handleColReorder(prefs) {
  return (event) => {
    prefs.setVisibleOrder((event?.columns || []).map((col) => col.props.columnKey || col.props.field))
  }
}
