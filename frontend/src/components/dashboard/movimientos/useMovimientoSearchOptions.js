import { useEffect, useState } from 'react'
import { API_URL, authFetch } from '../../../utils/api'

const parseList = (payload) => (Array.isArray(payload) ? payload : payload?.results || [])
const nombres = (list) => [...new Set(list.map((item) => String(item?.nombre || '').trim()).filter(Boolean))]
  .sort((a, b) => a.localeCompare(b, 'es'))

// Sugerencias para la busqueda avanzada de Entradas/Salidas (sucursales,
// subtipos del tipo y estados). Se piden una sola vez, cuando se abre la
// busqueda; los campos siguen aceptando texto libre.
export default function useMovimientoSearchOptions(token, tipo, enabled) {
  const [options, setOptions] = useState({ sucursales: [], subtipos: [], estados: [] })
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!enabled || loaded || !token) return undefined
    let cancelled = false
    const get = async (path) => {
      try {
        const response = await authFetch(`${API_URL}${path}`, {}, token)
        return response.ok ? parseList(await response.json()) : []
      } catch {
        return []
      }
    }
    ;(async () => {
      const [sucursales, tipos, subtipos, estados] = await Promise.all([
        get('/inventario/sucursales/'),
        get('/tipos/tipos-movimiento/'),
        get('/tipos/subtipos-movimiento/'),
        get('/tipos/estados-movimiento/'),
      ])
      if (cancelled) return
      const prefijo = tipo === 'salida' ? 'sal' : 'ent'
      const tipoIds = new Set(
        tipos.filter((t) => String(t?.nombre || '').trim().toLowerCase().startsWith(prefijo)).map((t) => String(t.id))
      )
      const subtiposDelTipo = subtipos.filter((s) => {
        const tipoId = s?.tipo_movimiento?.id ?? s?.tipo_movimiento_id ?? s?.tipo_movimiento
        return !tipoIds.size || tipoIds.has(String(tipoId))
      })
      setOptions({ sucursales: nombres(sucursales), subtipos: nombres(subtiposDelTipo), estados: nombres(estados) })
      setLoaded(true)
    })()
    return () => { cancelled = true }
  }, [enabled, loaded, token, tipo])

  return options
}
