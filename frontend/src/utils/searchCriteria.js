// Cuenta los criterios de búsqueda avanzada con valor (texto, listas, booleanos en true).
export const countActiveSearchCriteria = (criteria) => {
  if (!criteria || typeof criteria !== 'object') return 0
  return Object.values(criteria).filter((v) => {
    if (v === null || v === undefined || v === false) return false
    if (typeof v === 'string') return v.trim() !== ''
    if (Array.isArray(v)) return v.length > 0
    return true
  }).length
}

export const buscarLabel = (n) => (n ? `Buscar (${n})` : 'Buscar')
export const buscarTitle = (n) =>
  n ? `${n} filtro${n === 1 ? '' : 's'} de búsqueda avanzada aplicado${n === 1 ? '' : 's'}` : undefined
