/**
 * Column width utilities for PrimeReact DataTable.
 *
 * PrimeReact v10 manages column widths via CSS injection using:
 *   [data-pc-name="datatable"][pr_id_N] > ... > th:nth-child(N) { width: Xpx !important }
 *
 * Use makeWidthStateHandlers() to create customSaveState / customRestoreState handlers
 * that persist ONLY column widths (never filters or sort state).
 */

import { tableLayoutStore } from './tableLayoutStore'

// Una columna medida con menos de esto es una medicion invalida (tabla oculta
// o aun sin pintar): esos anchos no se guardan ni se restauran.
const MIN_VALID_COLUMN_WIDTH_PX = 20
const MAX_RESTORED_COLUMN_WIDTH_PX = 600

// PrimeReact guarda los anchos como "120.5,80,..." y al restaurar les agrega
// "px" el mismo. Devuelve el mismo texto (sin "px") o null si algun ancho no
// es valido (p. ej. "0,0,0" guardado con la tabla oculta).
function _validColumnWidths(columnWidths) {
  if (!columnWidths) return null
  const parts = String(columnWidths).split(',').map((w) => parseFloat(w))
  if (!parts.length || parts.some((px) => !Number.isFinite(px) || px < MIN_VALID_COLUMN_WIDTH_PX)) return null
  return parts.join(',')
}

function _validTableWidth(tableWidth) {
  const px = parseFloat(tableWidth)
  return Number.isFinite(px) && px >= MIN_VALID_COLUMN_WIDTH_PX ? tableWidth : null
}

/**
 * Creates { save, restore } handlers for DataTable stateStorage="custom".
 * Persists columnWidths, tableWidth, first, and rows — never filters, sort, or selection.
 * The storageKey must match /-table-state/i so it syncs to the DB via tableLayoutStore.
 *
 * NOTE: first and rows must be included in the restore result so PrimeReact does not call
 * setFirstState(undefined) / setRowsState(undefined) when the restored object is non-empty,
 * which would silently break pagination and show 0 rows.
 *
 * @param {string} storageKey - storage key (e.g. "productos-table-state")
 */
export const makeWidthStateHandlers = (storageKey) => {
  const save = (state) => {
    if (!storageKey) return
    try {
      const entry = {}
      const widths = _validColumnWidths(state?.columnWidths)
      if (widths) {
        entry.columnWidths = widths
        const tableWidth = _validTableWidth(state?.tableWidth)
        if (tableWidth) entry.tableWidth = tableWidth
      } else {
        // Medicion invalida (tabla oculta o sin pintar): se conservan los
        // anchos que ya estaban guardados en vez de borrarlos.
        try {
          const previous = JSON.parse(tableLayoutStore.getItem(storageKey) || 'null')
          const previousWidths = _validColumnWidths(previous?.columnWidths)
          if (previousWidths) {
            entry.columnWidths = previousWidths
            const previousTableWidth = _validTableWidth(previous?.tableWidth)
            if (previousTableWidth) entry.tableWidth = previousTableWidth
          }
        } catch {}
      }
      if (state?.first != null) entry.first = state.first
      if (state?.rows != null) entry.rows = state.rows
      if (Object.keys(entry).length > 0) {
        tableLayoutStore.setItem(storageKey, JSON.stringify(entry))
      } else {
        tableLayoutStore.removeItem(storageKey)
      }
    } catch {}
  }

  const restore = () => {
    if (!storageKey) return null
    try {
      const raw = tableLayoutStore.getItem(storageKey)
      if (!raw) return null
      const parsed = JSON.parse(raw)
      const entry = {}
      const widths = _validColumnWidths(parsed?.columnWidths)
      if (widths) {
        // Una columna guardada exageradamente ancha (p. ej. cuando el texto
        // largo la ensanchaba sola) se limita; el ancho de la tabla se ajusta.
        const parts = widths.split(',').map(Number)
        const capped = parts.map((px) => Math.min(px, MAX_RESTORED_COLUMN_WIDTH_PX))
        const wasCapped = capped.some((px, index) => px !== parts[index])
        entry.columnWidths = capped.join(',')
        const tableWidth = _validTableWidth(parsed?.tableWidth)
        if (wasCapped) {
          entry.tableWidth = `${Math.round(capped.reduce((total, px) => total + px, 0))}px`
        } else if (tableWidth) {
          entry.tableWidth = tableWidth
        }
      }
      if (parsed?.first != null) entry.first = parsed.first
      if (parsed?.rows != null) entry.rows = parsed.rows
      if (Object.keys(entry).length > 0) {
        return {
          ...entry,
          first: parsed?.first ?? 0,
          rows: parsed?.rows ?? 25,
        }
      }
      return null
    } catch {
      return null
    }
  }

  return { save, restore }
}

/**
 * Strips saved column widths from a DataTable's stored state entry.
 * Used by autoFitTableColumns to clear widths on auto-fit / reset.
 */
export const clearSavedColumnWidths = (stateKey) => {
  if (!stateKey) return
  try {
    const raw = tableLayoutStore.getItem(stateKey)
    if (!raw) return
    const state = JSON.parse(raw)
    if (state.columnWidths !== undefined || state.tableWidth !== undefined) {
      delete state.columnWidths
      delete state.tableWidth
      if (Object.keys(state).length === 0) {
        tableLayoutStore.removeItem(stateKey)
      } else {
        tableLayoutStore.setItem(stateKey, JSON.stringify(state))
      }
    }
  } catch {}
}

/**
 * Clears PrimeReact's injected per-column width CSS and the table's own
 * inline width/min-width, so the browser recomputes natural (table-layout:
 * auto) widths on next paint. Pure DOM mutation -- never touches storage.
 * Shared by autoFitTableColumns (manual, persistent reset) and
 * attachAutoExpandColumns (automatic, visual-only fill-the-container check).
 *
 * @returns {boolean} true if a DataTable was found and cleared
 */
const _clearLiveColumnWidthStyles = (wrapperEl) => {
  const dtRoot = wrapperEl.querySelector('[data-pc-name="datatable"]')
  if (!dtRoot) return false

  // Find PrimeReact's unique attribute stamped on the root element (pr_id_N)
  const uniqueAttr = [...dtRoot.attributes]
    .map((a) => a.name)
    .find((name) => /^pr_id_\d+$/.test(name))
  if (!uniqueAttr) return false

  // Clear PrimeReact's injected column-width CSS rules
  ;[...document.querySelectorAll('style')].forEach((s) => {
    if (s.textContent.includes(`[${uniqueAttr}]`)) {
      s.innerHTML = ''
    }
  })

  // Reset the table element's explicit width so the browser fills the container
  const tableEl = dtRoot.querySelector('[data-pc-section="table"]')
  if (tableEl) {
    tableEl.style.width = ''
    tableEl.style.minWidth = ''
  }
  return true
}

/**
 * Resets a DataTable to natural (browser auto-layout) column widths.
 * Clears PrimeReact's injected width CSS and removes the saved widths from the store.
 *
 * @param {HTMLElement} wrapperEl - The div wrapping the DataTable (ref target)
 * @param {string|null} stateKey  - storage key used for column widths
 */
export const autoFitTableColumns = (wrapperEl, stateKey = null) => {
  if (!wrapperEl || typeof window === 'undefined') return
  if (!_clearLiveColumnWidthStyles(wrapperEl)) return

  // Clear saved widths so the next mount starts clean
  if (stateKey) clearSavedColumnWidths(stateKey)
}

/**
 * Keeps a DataTable filling its wrapper on wide screens instead of leaving
 * blank space to the right. PrimeReact persists resized columns as an
 * absolute pixel table width (see makeWidthStateHandlers) -- restoring that
 * on a wider viewport than it was saved on leaves the table narrower than
 * its container. This watches the wrapper and, only when the table is
 * currently narrower than the available space (never the other way --
 * narrow screens keep their horizontal scroll untouched), clears the live
 * width overrides so table-layout:auto naturally expands columns to fill
 * it. Purely visual: it never touches the saved column widths, so a
 * narrower screen (or a manual resize afterwards) still restores/persists
 * normally.
 *
 * @param {HTMLElement} wrapperEl - the div wrapping the DataTable (ref target)
 * @returns {() => void} cleanup function
 */
export const attachAutoExpandColumns = (wrapperEl) => {
  if (!wrapperEl || typeof window === 'undefined' || typeof ResizeObserver === 'undefined') {
    return () => {}
  }

  const EXPAND_TOLERANCE_PX = 2
  let frame = null

  const checkAndExpand = () => {
    const dtRoot = wrapperEl.querySelector('[data-pc-name="datatable"]')
    const tableEl = dtRoot?.querySelector('[data-pc-section="table"]')
    if (!tableEl) return

    // Si el usuario ya ajusto los anchos (PrimeReact fija el ancho de la tabla
    // al redimensionar o al restaurar lo guardado), se respetan tal cual.
    if (tableEl.style.width) return

    const wrapperWidth = wrapperEl.clientWidth
    const tableWidth = tableEl.getBoundingClientRect().width
    if (!wrapperWidth || !tableWidth) return
    if (tableWidth >= wrapperWidth - EXPAND_TOLERANCE_PX) return

    _clearLiveColumnWidthStyles(wrapperEl)
  }

  const scheduleCheck = () => {
    if (frame) cancelAnimationFrame(frame)
    frame = requestAnimationFrame(checkAndExpand)
  }

  scheduleCheck()
  const observer = new ResizeObserver(scheduleCheck)
  observer.observe(wrapperEl)

  return () => {
    observer.disconnect()
    if (frame) cancelAnimationFrame(frame)
  }
}
