import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Eye, Info, Pencil } from 'lucide-react'
import '../../admin/CreateUsuario/CreateUsuario.css'
import '../../admin/UsersDetails/UsersDetails.css'
import '../../movimientos/CreateSalida.css'
import './ProductoDetails.css'
import StaticFieldDisplay from '../../movimientos/StaticFieldDisplay'
import { API_URL, authFetch } from '../../../../utils/api'
import { onIvaUpdated } from '../../../../utils/configEvents'
import { getAppPortalRoot } from '../../../../utils/portalRoot'
import { useCloseDropdownsOnTabSwitch } from '../../../../hooks/useCloseDropdownsOnTabSwitch'
import InventarioEditor from '../../inventario/InventarioEditor/InventarioEditor'
import useModalAnimation from '../../common/useModalAnimation'
import ProductoRatingTab from '../ProductoRatingTab/ProductoRatingTab'
import ReposicionProductPanel from '../../reposicion/ReposicionProductPanel'
import ProductoMovimientosTab from '../ProductoMovimientosTab/ProductoMovimientosTab'
import { formatMoneyFromValue, formatMoneyInput, parseMoneyInput } from '../../../../utils/moneyInput'
import MoneyInput from '../../common/MoneyInput'
import BlockerNotice from '../../common/BlockerNotice'
import { toUpperCode } from '../../../../utils/textInput'
import { toggleCasaSelection } from '../../../../utils/casasComerciales'
import useUnsavedChangesGuard from '../../common/unsavedChanges/useUnsavedChangesGuard'

const MIN_WIDTH = 720
const MIN_HEIGHT = 520
const VIEWPORT_PADDING = 12

const emptyForm = {
  codigo: '',
  nombre: '',
  descripcion: '',
  costo_minimo: '',
  precio: '',
  casasIds: [],
}

const parseNumber = (value) => parseMoneyInput(value)
const parseApiList = (payload) => (Array.isArray(payload) ? payload : payload?.results || [])
const parseApiErrorDetail = (payload, fallbackMessage) => {
  if (!payload || typeof payload !== 'object') return fallbackMessage

  const detail = payload?.detail
  if (typeof detail === 'string' && detail.trim()) return detail.trim()
  if (Array.isArray(detail)) {
    const joined = detail.map((item) => String(item || '').trim()).filter(Boolean).join(' ')
    if (joined) return joined
  }

  const nonField = payload?.non_field_errors
  if (Array.isArray(nonField)) {
    const joined = nonField.map((item) => String(item || '').trim()).filter(Boolean).join(' ')
    if (joined) return joined
  }

  const firstEntry = Object.entries(payload).find(([key, value]) => key !== 'detail' && value != null)
  if (firstEntry) {
    const [, value] = firstEntry
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (Array.isArray(value)) {
      const joined = value.map((item) => String(item || '').trim()).filter(Boolean).join(' ')
      if (joined) return joined
    }
    if (typeof value === 'object') {
      const nested = Object.values(value)
        .flatMap((item) => (Array.isArray(item) ? item : [item]))
        .map((item) => String(item || '').trim())
        .filter(Boolean)
        .join(' ')
      if (nested) return nested
    }
  }

  return fallbackMessage
}
const parseProductCode = (label) => {
  if (!label) return null
  const match = /\(([^)]+)\)\s*$/.exec(String(label))
  return match ? match[1].trim() : null
}
const normalizeScopeModuleKey = (value) => String(value ?? '').trim().toLowerCase()
const normalizeScopeBranchId = (value) => String(value ?? '').trim()
// Mover (o editar/eliminar) una ubicacion de inventario ya no exige el
// modulo Productos especificamente: si el usuario tiene CUALQUIER modulo
// asignado en una sucursal (entradas, salidas, bodegas, solicitudes...) ya
// puede ver el inventario de esa sucursal, asi que tambien deberia poder
// mover cosas entre sus propias ubicaciones ahi.
const getAnyModuleScopeBranchIdSet = (rawScopes) => {
  if (!Array.isArray(rawScopes) || !rawScopes.length) return null
  const ids = new Set()
  rawScopes.forEach((scope) => {
    const branchIds = Array.isArray(scope?.sucursales_ids) ? scope.sucursales_ids : []
    branchIds.forEach((branchId) => {
      const normalized = normalizeScopeBranchId(branchId)
      if (normalized) ids.add(normalized)
    })
  })
  return ids
}
const getFullPermissionBranchIdSet = (rawScopes, moduleKey) => {
  const normalizedModuleKey = normalizeScopeModuleKey(moduleKey)
  if (!normalizedModuleKey) return null
  const moduleScope = (Array.isArray(rawScopes) ? rawScopes : []).find(
    (scope) => normalizeScopeModuleKey(scope?.modulo) === normalizedModuleKey
  )
  if (!moduleScope) return null
  const ids = (Array.isArray(moduleScope?.acciones_por_sucursal) ? moduleScope.acciones_por_sucursal : [])
    .filter((entry) => entry?.puede_leer && entry?.puede_crear && entry?.puede_actualizar && entry?.puede_eliminar)
    .map((entry) => normalizeScopeBranchId(entry?.sucursal_id))
    .filter(Boolean)
  return new Set(ids)
}

const DEFAULT_IVA_RATE = 0.15

const formatCurrency = (value) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return '-'
  return `$ ${number.toFixed(2)}`
}

function ProductoDetails({
  open,
  productoId,
  token,
  onClose,
  onUpdated,
  onDeleted,
  onError,
  onSuccess,
  inventoryContext,
  currentUser,
  allowEdit = true,
  allowDelete = true,
  allowComment = false,
  showCostField = true,
  contextNotice = '',
  contextComment = '',
  onlyGeneralTab = false,
}) {
  const [formData, setFormData] = useState(emptyForm)
  const [originalData, setOriginalData] = useState(emptyForm)
  // Inactivo: ya no sale en busquedas, coincidencias, entradas ni salidas.
  const [productoActivo, setProductoActivo] = useState(true)
  const [activoDialog, setActivoDialog] = useState(false)
  const [activoSaving, setActivoSaving] = useState(false)
  const [suppliers, setSuppliers] = useState([])
  const [selectedCasas, setSelectedCasas] = useState([])
  const [originalCasas, setOriginalCasas] = useState([])
  const [casaSearch, setCasaSearch] = useState('')
  const [activeTab, setActiveTab] = useState('general')
  const [showCasaDropdown, setShowCasaDropdown] = useState(false)
  const [alternativas, setAlternativas] = useState([])
  const [originalAlternativas, setOriginalAlternativas] = useState([])
  const [oemItems, setOemItems] = useState([])
  const [originalOemItems, setOriginalOemItems] = useState([])
  const [oemDraft, setOemDraft] = useState({ codigo: '' })
  const [oemError, setOemError] = useState('')
  const [referenciaItems, setReferenciaItems] = useState([])
  const [originalReferenciaItems, setOriginalReferenciaItems] = useState([])
  const [referenciaDraft, setReferenciaDraft] = useState({ valor: '' })
  const [referenciaError, setReferenciaError] = useState('')
  const [alternoQuery, setAlternoQuery] = useState('')
  const [alternoOptions, setAlternoOptions] = useState([])
  const [alternoLoading, setAlternoLoading] = useState(false)
  const [showAlternoDropdown, setShowAlternoDropdown] = useState(false)
  const [alternoDraft, setAlternoDraft] = useState(null)
  const [alternoError, setAlternoError] = useState('')
  const [ivaRate, setIvaRate] = useState(DEFAULT_IVA_RATE)
  const [ivaLoading, setIvaLoading] = useState(false)
  const [loadingData, setLoadingData] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleteLoading, setDeleteLoading] = useState(false)
  const [isEditing, setIsEditing] = useState(false)
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const [pendingAlternoSync, setPendingAlternoSync] = useState(null)
  const [grupoSugerido, setGrupoSugerido] = useState({ base: '', productos: [] })
  const [grupoLoading, setGrupoLoading] = useState(false)
  const [grupoSeleccion, setGrupoSeleccion] = useState(() => new Set())
  // Alterno que se quiere sacar del grupo: preview del backend + OEM marcados.
  const [pendingAlternoRemoval, setPendingAlternoRemoval] = useState(null)
  // Salidas confirmadas que se aplican al guardar: { [codigo]: { id, oemIds } }
  const [alternoRemovals, setAlternoRemovals] = useState({})
  const [localInventoryContext, setLocalInventoryContext] = useState(null)
  const [inventoryLoading, setInventoryLoading] = useState(false)
  const [isMaximized, setIsMaximized] = useState(false)
  const [position, setPosition] = useState({ x: 0, y: 0 })
  const [size, setSize] = useState({ width: MIN_WIDTH, height: MIN_HEIGHT })
  const [navHistory, setNavHistory] = useState([])

  const resolvedProductoId = navHistory.length > 0 ? navHistory[navHistory.length - 1] : productoId
  const resolvedInventoryContext = inventoryContext ?? localInventoryContext
  const hasExternalInventoryContext = Boolean(inventoryContext)

  const modalRef = useRef(null)
  const casaDropdownRef = useRef(null)
  const alternoDropdownRef = useRef(null)
  const alternoDropdownTriggerRef = useRef(null)
  const alternoDropdownPanelRef = useRef(null)
  const inventarioEditorRef = useRef(null)
  const dragData = useRef({ active: false, offsetX: 0, offsetY: 0 })
  const resizeData = useRef({ active: false, startX: 0, startY: 0, startWidth: 0, startHeight: 0 })
  const sizeRef = useRef(size)
  const positionRef = useRef(position)
  const restoreRef = useRef(null)
  const lastNotifiedErrorRef = useRef({ message: '', at: 0 })
  const [alternoDropdownStyle, setAlternoDropdownStyle] = useState(null)

  const clamp = (value, min, max) => Math.min(Math.max(value, min), max)
  const getViewportMetrics = () => {
    const availableWidth = Math.max(0, window.innerWidth - VIEWPORT_PADDING * 2)
    const availableHeight = Math.max(0, window.innerHeight - VIEWPORT_PADDING * 2)
    return {
      availableWidth,
      availableHeight,
      minWidth: Math.min(MIN_WIDTH, availableWidth),
      minHeight: Math.min(MIN_HEIGHT, availableHeight),
    }
  }

  const updateAlternoDropdownPosition = useCallback(() => {
    const trigger = alternoDropdownTriggerRef.current
    if (!trigger) return

    const rect = trigger.getBoundingClientRect()
    const margin = 8
    const width = Math.min(Math.max(rect.width, 280), window.innerWidth - margin * 2)
    const left = Math.min(Math.max(rect.left, margin), window.innerWidth - width - margin)
    const spaceBelow = window.innerHeight - rect.bottom - margin
    const spaceAbove = rect.top - margin
    const openUp = spaceBelow < 220 && spaceAbove > spaceBelow
    const availableHeight = openUp ? spaceAbove : spaceBelow
    const maxHeight = Math.max(160, Math.min(360, availableHeight - 6))

    setAlternoDropdownStyle({
      position: 'fixed',
      top: openUp ? Math.max(margin, rect.top - maxHeight - 6) : rect.bottom + 6,
      left,
      right: 'auto',
      width,
      maxHeight,
      zIndex: 3200,
    })
  }, [])

  const notifyError = useCallback(
    (message) => {
      const normalizedMessage = String(message || '').trim()
      if (!normalizedMessage) return
      const now = Date.now()
      const lastNotified = lastNotifiedErrorRef.current
      if (lastNotified.message === normalizedMessage && now - lastNotified.at < 900) return
      lastNotifiedErrorRef.current = { message: normalizedMessage, at: now }
      if (onError) {
        onError(normalizedMessage)
        return
      }
      console.error(normalizedMessage)
    },
    [onError]
  )

  useEffect(() => {
    if (!oemError) return
    notifyError(oemError)
  }, [notifyError, oemError])

  const handleCambiarActivo = async () => {
    if (!resolvedProductoId || activoSaving) return
    setActivoSaving(true)
    try {
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/cambiar-activo/`,
        { method: 'PATCH', body: JSON.stringify({ activo: !productoActivo }) },
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data?.detail || 'No se pudo cambiar el estado del producto.')
      setProductoActivo(data?.activo !== false)
      setActivoDialog(false)
      onUpdated?.({ id: resolvedProductoId, activo: data?.activo !== false })
    } catch (e) {
      notifyError(e.message)
    } finally {
      setActivoSaving(false)
    }
  }

  // "Unificar nombre" (solo administrador): pone un nombre a este producto y a todos sus
  // alternos (todo el grupo) de una vez.
  const esAdmin = Boolean(
    currentUser?.is_superuser || currentUser?.is_staff || currentUser?.es_administrador
    || String(currentUser?.rol || '').trim().toLowerCase() === 'administrador'
  )
  const [nombreGrupoDialog, setNombreGrupoDialog] = useState(null)
  const [nombreGrupoSaving, setNombreGrupoSaving] = useState(false)
  const handleAplicarNombreGrupo = async () => {
    const nombre = String(nombreGrupoDialog?.nombre || '').trim()
    if (!nombre || !resolvedProductoId) return
    setNombreGrupoSaving(true)
    try {
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/nombre-grupo/`,
        { method: 'POST', body: JSON.stringify({ nombre }) },
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data?.detail || data?.nombre?.[0] || data?.nombre || 'No se pudo cambiar el nombre.')
      setFormData((prev) => ({ ...prev, nombre }))
      setOriginalData((prev) => ({ ...prev, nombre }))
      setAlternativas((prev) => prev.map((item) => ({ ...item, nombre })))
      setOriginalAlternativas((prev) => prev.map((item) => ({ ...item, nombre })))
      setNombreGrupoDialog(null)
      onUpdated?.({ id: resolvedProductoId, nombre })
    } catch (e) {
      notifyError(e?.message || 'No se pudo cambiar el nombre.')
    } finally {
      setNombreGrupoSaving(false)
    }
  }

  // "Unificar ubicaciones" (solo administrador), por sucursal: se escoge UNA
  // ubicacion y todo el grupo (este producto y sus alternos) pasa a ella: el
  // stock de las otras ubicaciones de esa sucursal se mueve ahi y esas se
  // quitan; quien no tenga stock queda con la ubicacion en 0.
  const [ubicGrupoDialog, setUbicGrupoDialog] = useState(null)
  const [ubicGrupoSaving, setUbicGrupoSaving] = useState(false)
  // La que mas productos del grupo ya tienen (y despues la de mas stock).
  const ubicacionSugerida = (ubicaciones, sucursalId) => {
    const delaSucursal = ubicaciones.filter((u) => String(u.sucursal_id ?? '') === String(sucursalId))
    const stock = (u) => u.productos.reduce((sum, p) => sum + (Number(p.cantidad) || 0), 0)
    const mejor = [...delaSucursal].sort((a, b) => (b.productos.length - a.productos.length) || (stock(b) - stock(a)))[0]
    return mejor ? mejor.subdivision_id : null
  }
  const abrirUbicacionesGrupo = async () => {
    if (!resolvedProductoId) return
    setUbicGrupoDialog({ loading: true, ubicaciones: [], elegida: null, totalProductos: 0 })
    try {
      const response = await authFetch(`${API_URL}/productos/listado/${resolvedProductoId}/ubicaciones-grupo/`, {}, token)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data?.detail || 'No se pudieron cargar las ubicaciones del grupo.')
      const ubicaciones = Array.isArray(data?.ubicaciones) ? data.ubicaciones : []
      const totalProductos = Number(data?.total_productos) || 0
      // Empieza en la primera sucursal donde el grupo no esta todo en una sola ubicacion.
      const sucursalIds = [...new Set(ubicaciones.map((u) => String(u.sucursal_id ?? '')))]
      const desordenada = sucursalIds.find((id) => {
        const lista = ubicaciones.filter((u) => String(u.sucursal_id ?? '') === id)
        return lista.length > 1 || lista.some((u) => u.productos.length < totalProductos)
      })
      const sucursalId = desordenada ?? sucursalIds[0] ?? ''
      setUbicGrupoDialog({
        loading: false,
        ubicaciones,
        totalProductos,
        sucursalId,
        elegida: ubicacionSugerida(ubicaciones, sucursalId),
      })
    } catch (e) {
      setUbicGrupoDialog(null)
      notifyError(e?.message || 'No se pudieron cargar las ubicaciones del grupo.')
    }
  }
  const escogerSucursalUbicGrupo = (sucursalId) => {
    setUbicGrupoDialog((prev) => (prev ? {
      ...prev,
      sucursalId: String(sucursalId),
      elegida: ubicacionSugerida(prev.ubicaciones, sucursalId),
    } : prev))
  }
  const escogerUbicacionGrupo = (subdivisionId) => {
    setUbicGrupoDialog((prev) => (prev ? { ...prev, elegida: subdivisionId } : prev))
  }
  const handleAplicarUbicacionesGrupo = async () => {
    const elegida = ubicGrupoDialog?.elegida
    if (elegida == null || !resolvedProductoId) return
    setUbicGrupoSaving(true)
    try {
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/ubicaciones-grupo/`,
        { method: 'POST', body: JSON.stringify({ subdivision_id: elegida }) },
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data?.detail || data?.subdivision_id?.[0] || data?.subdivision_id || 'No se pudieron unificar las ubicaciones.')
      setUbicGrupoDialog(null)
      refreshInventoryContext()
      onUpdated?.({ id: resolvedProductoId })
    } catch (e) {
      notifyError(e?.message || 'No se pudieron unificar las ubicaciones.')
    } finally {
      setUbicGrupoSaving(false)
    }
  }

  useEffect(() => {
    if (!referenciaError) return
    notifyError(referenciaError)
  }, [notifyError, referenciaError])

  useEffect(() => {
    if (!alternoError) return
    notifyError(alternoError)
  }, [alternoError, notifyError])

  const normalizeValue = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()

  const filteredSuppliers = useMemo(() => {
    const needle = normalizeValue(casaSearch)
    if (!needle) return []
    return suppliers
  }, [suppliers, casaSearch])
  const editableProductBranchIds = useMemo(
    () => getAnyModuleScopeBranchIdSet(currentUser?.sucursales_por_modulo),
    [currentUser]
  )
  const fullyEditableProductBranchIds = useMemo(
    () => getFullPermissionBranchIdSet(currentUser?.sucursales_por_modulo, 'productos'),
    [currentUser]
  )
  const isAdminByRole = Boolean(
    currentUser?.is_superuser ||
      currentUser?.is_staff ||
      currentUser?.es_administrador ||
      String(currentUser?.rol || '').trim().toLowerCase() === 'administrador'
  )

  const normalizeProducto = (data) => ({
    codigo: data?.codigo ?? '',
    nombre: data?.nombre ?? '',
    descripcion: data?.descripcion ?? '',
    costo_minimo: formatMoneyFromValue(data?.costo_minimo),
    precio: formatMoneyFromValue(data?.precio),
    casasIds: Array.isArray(data?.casas_comerciales) ? data.casas_comerciales.map((casa) => String(casa.id)) : [],
  })

  const buildInventoryContextFromProducto = useCallback((data) => {
    const payload = data?.inventario_context ?? data?.inventory_context
    if (!payload || typeof payload !== 'object') return null

    const branches = Array.isArray(payload?.branches) ? payload.branches : []
    const bodegas = Array.isArray(payload?.bodegas) ? payload.bodegas : []
    const subdivisions = Array.isArray(payload?.subdivisions) ? payload.subdivisions : []
    const rawEntries = Array.isArray(payload?.inventario_entries)
      ? payload.inventario_entries
      : Array.isArray(payload?.inventarioEntries)
        ? payload.inventarioEntries
        : []

    const inventarioEntries = rawEntries
      .map((entry) => ({
        ...entry,
        producto_id: entry?.producto_id ?? entry?.productoId ?? data?.id ?? null,
        subdivisionId: entry?.subdivisionId ?? entry?.subdivision_id ?? entry?.subdivision?.id ?? null,
      }))
      .filter((entry) => Boolean(entry?.subdivisionId))

    const ordenUbicaciones = payload?.orden_ubicaciones && typeof payload.orden_ubicaciones === 'object'
      ? payload.orden_ubicaciones
      : {}

    return {
      branches,
      bodegas,
      subdivisions,
      inventarioEntries,
      ordenUbicaciones,
    }
  }, [])

  const refreshInventoryContext = useCallback(async () => {
    if (hasExternalInventoryContext || !resolvedProductoId) return
    try {
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/?include_inventory_context=1`,
        {},
        token
      )
      const data = await response.json().catch(() => ({}))
      if (response.ok) setLocalInventoryContext(buildInventoryContextFromProducto(data))
    } catch {
      // La tabla de ubicaciones seguira mostrando el ultimo estado local conocido.
    }
  }, [hasExternalInventoryContext, resolvedProductoId, token, buildInventoryContextFromProducto])

  const enrichAlternativas = useCallback(
    async (alternos) => {
      if (!token || !Array.isArray(alternos) || alternos.length === 0) return
      const idsToFetch = alternos
        .filter((item) => item?.id && (item.descripcion == null || item.descripcion === ''))
        .map((item) => item.id)
      if (!idsToFetch.length) return

      try {
        const responses = await Promise.all(
          idsToFetch.map((id) =>
            authFetch(`${API_URL}/productos/listado/${id}/?include_inventory_context=0`, {}, token)
          )
        )
        const details = await Promise.all(
          responses.map((res) => (res.ok ? res.json().catch(() => null) : null))
        )
        const descById = new Map()
        details.forEach((detail) => {
          if (!detail?.id) return
          descById.set(String(detail.id), detail.descripcion ?? '')
        })
        if (!descById.size) return
        setAlternativas((prev) =>
          prev.map((item) => {
            const desc = descById.get(String(item?.id))
            if (desc === undefined) return item
            return { ...item, descripcion: desc }
          })
        )
      } catch {
        // Descripción es opcional: evita bloquear la edición si falla.
      }
    },
    [token]
  )

  const fetchProducto = useCallback(async () => {
    if (!resolvedProductoId) return
    if (!hasExternalInventoryContext) {
      setInventoryLoading(true)
      setLocalInventoryContext(null)
    }
    setLoadingData(true)
    try {
      const includeInventoryContext = hasExternalInventoryContext ? '0' : '1'
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/?include_inventory_context=${includeInventoryContext}`,
        {},
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const detail = data?.detail || 'No se pudo cargar la información del producto.'
        throw new Error(detail)
      }
      const normalized = normalizeProducto(data)
      setFormData(normalized)
      setOriginalData(normalized)
      setProductoActivo(data?.activo !== false)
      const casas = Array.isArray(data?.casas_comerciales) ? data.casas_comerciales : []
      setSelectedCasas(casas)
      setOriginalCasas(casas)
      const alternos = Array.isArray(data?.alternativas) ? data.alternativas : []
      setAlternativas(alternos)
      setOriginalAlternativas(alternos)
      setAlternoRemovals({})
      enrichAlternativas(alternos)
      const oemsRaw = Array.isArray(data?.oem_productos) ? data.oem_productos : []
      const normalizedOems = oemsRaw
        .map((relation) => {
          const oem = relation?.oem
          return {
            relationId: relation?.id ?? null,
            oemId: oem?.id ?? relation?.oem_id ?? null,
            codigo: oem?.codigo ?? relation?.codigo ?? '',
          }
        })
        .filter((item) => item.codigo)
      setOemItems(normalizedOems)
      setOriginalOemItems(normalizedOems)
      setOemDraft({ codigo: '' })
      setOemError('')
      const referenciasRaw = Array.isArray(data?.referencias) ? data.referencias : []
      const normalizedReferencias = referenciasRaw
        .map((item) => ({ relationId: item?.id ?? null, valor: item?.valor ?? '' }))
        .filter((item) => item.valor)
      setReferenciaItems(normalizedReferencias)
      setOriginalReferenciaItems(normalizedReferencias)
      setReferenciaDraft({ valor: '' })
      setReferenciaError('')
      setAlternoQuery('')
      setAlternoOptions([])
      setAlternoLoading(false)
      setShowAlternoDropdown(false)
      setAlternoDraft(null)
      setAlternoError('')
      setPendingAlternoSync(null)
      setIsEditing(false)
      if (!hasExternalInventoryContext) {
        setLocalInventoryContext(buildInventoryContextFromProducto(data))
      }
    } catch (err) {
      if (!hasExternalInventoryContext) {
        setLocalInventoryContext(null)
      }
      notifyError(err.message || 'Ocurrió un error al obtener la información del producto.')
    } finally {
      if (!hasExternalInventoryContext) {
        setInventoryLoading(false)
      }
      setLoadingData(false)
    }
  }, [buildInventoryContextFromProducto, enrichAlternativas, hasExternalInventoryContext, notifyError, token, resolvedProductoId])

  const searchSuppliers = useCallback(
    async (query) => {
      const term = String(query ?? '').trim()
      if (!term || !token) {
        setSuppliers([])
        return
      }
      try {
        const response = await authFetch(
          `${API_URL}/casa-comercial/casas/?search=${encodeURIComponent(term)}&page_size=5`,
          {},
          token
        )
        if (!response.ok) throw new Error('No se pudieron cargar las casas comerciales.')
        const data = await response.json()
        const list = Array.isArray(data) ? data : data?.results || []
        setSuppliers(list)
      } catch (err) {
        notifyError(err.message || 'Ocurrió un error al cargar las casas comerciales.')
      }
    },
    [notifyError, token]
  )

  const searchAlternos = useCallback(
    async (query) => {
      const term = String(query ?? '').trim()
      if (!term || !token) {
        setAlternoOptions([])
        return
      }
      setAlternoLoading(true)
      try {
        const response = await authFetch(
          `${API_URL}/productos/listado/?search=${encodeURIComponent(term)}&page_size=25`,
          {},
          token
        )
        if (!response.ok) throw new Error('No se pudieron cargar los productos.')
        const data = await response.json()
        let list = parseApiList(data)
        if (resolvedProductoId) {
          list = list.filter((item) => String(item?.id) !== String(resolvedProductoId))
        }
        setAlternoOptions(list)
      } catch (err) {
        notifyError(err.message || 'Ocurrió un error al buscar productos.')
      } finally {
        setAlternoLoading(false)
      }
    },
    [notifyError, resolvedProductoId, token]
  )

  const fetchIvaConfig = useCallback(async () => {
    if (!token) return
    setIvaLoading(true)
    try {
      const response = await authFetch(`${API_URL}/configuracion/sistema/`, {}, token)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error('No se pudo cargar la configuración del IVA.')
      const parsed = Number(data?.iva_rate)
      setIvaRate(Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IVA_RATE)
    } catch {
      setIvaRate(DEFAULT_IVA_RATE)
    } finally {
      setIvaLoading(false)
    }
  }, [token])


  useEffect(() => {
    const unsubscribe = onIvaUpdated((rate) => {
      const parsed = Number(rate)
      if (Number.isFinite(parsed)) {
        setIvaRate(parsed)
        setIvaLoading(false)
        return
      }
      fetchIvaConfig()
    })

    return unsubscribe
  }, [fetchIvaConfig])

  useEffect(() => {
    if (!open) return
    setIsEditing(false)
    setSubmitAttempted(false)
    setActiveTab('general')
    setFormData(emptyForm)
    setOriginalData(emptyForm)
    setCasaSearch('')
    setSelectedCasas([])
    setOriginalCasas([])
    setAlternativas([])
    setOriginalAlternativas([])
    setAlternoRemovals({})
    setOemItems([])
    setOriginalOemItems([])
    setOemDraft({ codigo: '' })
    setOemError('')
    setAlternoQuery('')
    setAlternoOptions([])
    setAlternoLoading(false)
    setShowAlternoDropdown(false)
    setAlternoDraft(null)
    setAlternoError('')
    setPendingAlternoSync(null)
    setShowCasaDropdown(false)
    setIsMaximized(false)
    restoreRef.current = null
    fetchProducto()
    fetchIvaConfig()
  }, [open, fetchProducto, fetchIvaConfig])

  useEffect(() => {
    if (!open) {
      setLocalInventoryContext(null)
      setInventoryLoading(false)
      setNavHistory([])
      return
    }
    if (inventoryContext) {
      setLocalInventoryContext(null)
      setInventoryLoading(false)
    }
  }, [inventoryContext, open])

  useEffect(() => {
    if (allowEdit || !isEditing) return
    setIsEditing(false)
  }, [allowEdit, isEditing])

  useEffect(() => {
    if (allowDelete || !showDeleteDialog) return
    setShowDeleteDialog(false)
  }, [allowDelete, showDeleteDialog])

  useEffect(() => {
    const term = casaSearch.trim()
    if (!term) {
      setSuppliers([])
      return
    }
    const handle = setTimeout(() => {
      searchSuppliers(term)
    }, 300)
    return () => clearTimeout(handle)
  }, [casaSearch, searchSuppliers])

  useEffect(() => {
    const term = alternoQuery.trim()
    if (!term) {
      setAlternoOptions([])
      return
    }
    const handle = setTimeout(() => {
      searchAlternos(term)
    }, 300)
    return () => clearTimeout(handle)
  }, [alternoQuery, searchAlternos])

  useEffect(() => {
    const handleClick = (event) => {
      if (showCasaDropdown && casaDropdownRef.current && !casaDropdownRef.current.contains(event.target)) {
        setShowCasaDropdown(false)
      }
      if (
        showAlternoDropdown &&
        alternoDropdownRef.current &&
        !alternoDropdownRef.current.contains(event.target) &&
        !alternoDropdownPanelRef.current?.contains(event.target)
      ) {
        setShowAlternoDropdown(false)
      }
    }
    window.addEventListener('mousedown', handleClick, true)
    return () => window.removeEventListener('mousedown', handleClick, true)
  }, [showCasaDropdown, showAlternoDropdown])

  useCloseDropdownsOnTabSwitch(
    useCallback(() => {
      setShowCasaDropdown(false)
      setShowAlternoDropdown(false)
    }, [])
  )

  useLayoutEffect(() => {
    if (!showAlternoDropdown) {
      setAlternoDropdownStyle(null)
      return undefined
    }

    updateAlternoDropdownPosition()
    window.addEventListener('resize', updateAlternoDropdownPosition)
    window.addEventListener('scroll', updateAlternoDropdownPosition, true)
    return () => {
      window.removeEventListener('resize', updateAlternoDropdownPosition)
      window.removeEventListener('scroll', updateAlternoDropdownPosition, true)
    }
  }, [showAlternoDropdown, updateAlternoDropdownPosition])

  useLayoutEffect(() => {
    if (!open) return
    const { availableWidth, availableHeight } = getViewportMetrics()
    const nextWidth = Math.min(MIN_WIDTH, availableWidth)
    const nextHeight = Math.min(MIN_HEIGHT, availableHeight)
    setSize({ width: nextWidth, height: nextHeight })

    const centeredX = (window.innerWidth - nextWidth) / 2
    const centeredY = (window.innerHeight - nextHeight) / 2
    setPosition({ x: Math.max(centeredX, VIEWPORT_PADDING), y: Math.max(centeredY, VIEWPORT_PADDING) })
  }, [open])

  useEffect(() => {
    sizeRef.current = size
  }, [size])

  useEffect(() => {
    positionRef.current = position
  }, [position])

  const handleChange = (event) => {
    if (!isEditing) return
    const { name, value } = event.target
    if (name === 'precio' || name === 'costo_minimo') {
      setFormData((prev) => ({
        ...prev,
        [name]: formatMoneyInput(value),
      }))
      return
    }
    if (name === 'codigo') {
      setFormData((prev) => ({
        ...prev,
        codigo: toUpperCode(value),
      }))
      return
    }
    setFormData((prev) => ({
      ...prev,
      [name]: value,
    }))
  }

  const handleCasaSelect = (supplier) => {
    if (!isEditing || !supplier) return
    const id = String(supplier.id)
    if (!id) return
    const next = toggleCasaSelection(selectedCasas, supplier)
    setSelectedCasas(next)
    setFormData((prev) => ({
      ...prev,
      casasIds: next.map((casa) => String(casa.id)),
    }))
  }

  const alternoIdSet = useMemo(
    () => new Set(alternativas.map((item) => String(item?.id)).filter(Boolean)),
    [alternativas]
  )

  const normalizeOemCode = (value) => String(value ?? '').trim().toLowerCase()

  const normalizeOemItems = (items) => {
    const byCode = new Map()
    ;(Array.isArray(items) ? items : []).forEach((item) => {
      const oem = item?.oem || item
      const codigo = String(oem?.codigo ?? item?.codigo ?? '').trim()
      const key = normalizeOemCode(codigo)
      if (!key || byCode.has(key)) return
      byCode.set(key, {
        relationId: item?.relationId ?? item?.id ?? null,
        oemId: oem?.id ?? item?.oemId ?? item?.oem_id ?? null,
        codigo,
      })
    })
    return Array.from(byCode.values())
  }

  const mergeOemItems = (itemsToMerge) => {
    const incoming = normalizeOemItems(itemsToMerge)
    if (!incoming.length) return
    setOemItems((prev) => {
      const byCode = new Map()
      normalizeOemItems(prev).forEach((item) => {
        byCode.set(normalizeOemCode(item.codigo), item)
      })
      incoming.forEach((item) => {
        const key = normalizeOemCode(item.codigo)
        if (!byCode.has(key)) byCode.set(key, item)
      })
      return Array.from(byCode.values())
    })
  }

  const buildAlternoOemPreview = (product) => {
    const currentOems = normalizeOemItems(oemItems)
    const alternoOems = normalizeOemItems(product?.oem_productos || product?.oems || product?.oemItems)
    const currentKeys = new Set(currentOems.map((item) => normalizeOemCode(item.codigo)))
    const alternoKeys = new Set(alternoOems.map((item) => normalizeOemCode(item.codigo)))
    const currentOnly = currentOems.filter((item) => !alternoKeys.has(normalizeOemCode(item.codigo)))
    const alternoOnly = alternoOems.filter((item) => !currentKeys.has(normalizeOemCode(item.codigo)))

    return {
      currentOems,
      alternoOems,
      currentOnly,
      alternoOnly,
      union: normalizeOemItems([...currentOems, ...alternoOems]),
      hasMismatch: currentOnly.length > 0 || alternoOnly.length > 0,
    }
  }

  const handleAlternoSelect = (product) => {
    if (!isEditing || !product) return
    setAlternoDraft({
      id: product.id,
      codigo: product.codigo,
      nombre: product.nombre,
      descripcion: product.descripcion,
      oem_productos: product.oem_productos,
    })
    setAlternoError('')
    setShowAlternoDropdown(false)
  }

  const handleAddAlterno = (product, options = {}) => {
    if (!isEditing || !product) return false
    const id = String(product.id)
    if (!id) return false
    if (alternoIdSet.has(id)) {
      setAlternoError('Ese producto ya está en la tabla.')
      return false
    }
    setAlternativas((prev) => [
      ...prev,
      {
        id: product.id,
        codigo: product.codigo,
        nombre: product.nombre,
        descripcion: product.descripcion,
        oem_productos: product.oem_productos,
      },
    ])
    if (options.mergeOems) {
      mergeOemItems(options.mergeOems)
    }
    setAlternoError('')
    return true
  }

  const handleAddAlternoDraft = () => {
    if (!isEditing) return
    if (!alternoDraft?.id) {
      setAlternoError('Selecciona un producto alterno.')
      return
    }
    const preview = buildAlternoOemPreview(alternoDraft)
    if (preview.hasMismatch) {
      setPendingAlternoSync({
        product: alternoDraft,
        ...preview,
      })
      return
    }

    const added = handleAddAlterno(alternoDraft, { mergeOems: preview.union })
    if (!added) return
    setAlternoDraft(null)
    setAlternoQuery('')
    setAlternoOptions([])
    setShowAlternoDropdown(false)
  }

  const handleConfirmAlternoSync = () => {
    if (!pendingAlternoSync?.product) return
    const added = handleAddAlterno(pendingAlternoSync.product, { mergeOems: pendingAlternoSync.union })
    if (!added) return
    setPendingAlternoSync(null)
    setAlternoDraft(null)
    setAlternoQuery('')
    setAlternoOptions([])
    setShowAlternoDropdown(false)
  }

  // Productos con el mismo codigo base que todavia no estan en la tabla de alternos.
  const grupoPendiente = useMemo(
    () => grupoSugerido.productos.filter((item) => !alternoIdSet.has(String(item.id))),
    [grupoSugerido, alternoIdSet]
  )

  const toggleGrupoSeleccion = (id) => {
    setGrupoSeleccion((prev) => {
      const next = new Set(prev)
      const key = String(id)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const handleAgregarGrupo = () => {
    if (!isEditing) return
    const elegidos = grupoPendiente.filter((item) => grupoSeleccion.has(String(item.id)))
    if (!elegidos.length) return
    setAlternativas((prev) => [
      ...prev,
      ...elegidos.map((item) => ({
        id: item.id,
        codigo: item.codigo,
        nombre: item.nombre,
        descripcion: item.descripcion,
        oem_productos: item.oem_productos,
      })),
    ])
    mergeOemItems(elegidos.flatMap((item) => item.oem_productos || []))
    setGrupoSeleccion(new Set())
    setAlternoError('')
  }

  const dropAlternoFromTable = (id) => {
    const key = String(id)
    setAlternativas((prev) => prev.filter((item) => String(item?.id) !== key))
    setAlternoError('')
  }

  // Un alterno ya guardado no se quita en silencio: se confirma de quienes deja
  // de ser alterno y que OEM compartidos se le quitan (marcados por defecto).
  const handleRemoveAlterno = async (id) => {
    if (!isEditing) return
    const key = String(id)
    if (!key) return
    const yaGuardado = originalAlternativas.some((item) => String(item?.id) === key)
    if (!yaGuardado || !resolvedProductoId) {
      dropAlternoFromTable(id)
      return
    }
    const alterno = alternativas.find((item) => String(item?.id) === key)
    setPendingAlternoRemoval({ alterno, loading: true, grupo: [], oems: [], selected: new Set(), error: '' })
    try {
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/quitar-alterno-preview/?alterno_id=${encodeURIComponent(key)}`,
        {},
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const detail = data?.alterno_id || data?.detail
        throw new Error(Array.isArray(detail) ? detail[0] : detail || 'No se pudo revisar el grupo.')
      }
      const oems = Array.isArray(data?.oems) ? data.oems : []
      setPendingAlternoRemoval({
        alterno: { ...alterno, ...(data?.alterno || {}) },
        loading: false,
        grupo: Array.isArray(data?.grupo) ? data.grupo : [],
        oems,
        selected: new Set(oems.map((oem) => String(oem.id))),
        error: '',
      })
    } catch (err) {
      setPendingAlternoRemoval((prev) =>
        prev ? { ...prev, loading: false, error: err?.message || 'No se pudo revisar el grupo.' } : prev
      )
    }
  }

  const togglePendingRemovalOem = (oemId) => {
    setPendingAlternoRemoval((prev) => {
      if (!prev) return prev
      const selected = new Set(prev.selected)
      const key = String(oemId)
      if (selected.has(key)) selected.delete(key)
      else selected.add(key)
      return { ...prev, selected }
    })
  }

  const handleConfirmAlternoRemoval = () => {
    const pending = pendingAlternoRemoval
    if (!pending?.alterno?.id || pending.loading || pending.error) return
    const codigo = String(pending.alterno.codigo || '')
    const oemIds = Array.from(pending.selected).map(Number)
    setAlternoRemovals((prev) => ({ ...prev, [codigo]: { id: pending.alterno.id, oemIds } }))
    // Los OEM que se le quitan al alterno no se tocan en este producto.
    dropAlternoFromTable(pending.alterno.id)
    setPendingAlternoRemoval(null)
  }

  const oemCodeSet = useMemo(
    () => new Set(oemItems.map((item) => normalizeOemCode(item?.codigo)).filter(Boolean)),
    [oemItems]
  )

  const handleOemDraftChange = (field, value) => {
    if (!isEditing) return
    setOemDraft((prev) => ({
      ...prev,
      [field]: value,
    }))
    setOemError('')
  }

  const handleAddOem = () => {
    if (!isEditing) return
    const codigo = String(oemDraft.codigo ?? '').trim()
    if (!codigo) {
      setOemError('Ingresa un código OEM.')
      return
    }
    const key = normalizeOemCode(codigo)
    if (oemCodeSet.has(key)) {
      setOemError('Ese código OEM ya está en la tabla.')
      return
    }
    setOemItems((prev) => [...prev, { codigo }])
    setOemDraft({ codigo: '' })
    setOemError('')
  }

  const handleRemoveOem = (codigo) => {
    if (!isEditing) return
    const key = normalizeOemCode(codigo)
    if (!key) return
    setOemItems((prev) => prev.filter((item) => normalizeOemCode(item?.codigo) !== key))
    setOemError('')
  }

  // Un producto puede tener varias referencias (a diferencia del OEM, no se
  // comparten entre productos).
  const normalizeReferenciaValue = (value) => String(value ?? '').trim().toLowerCase()
  const referenciaValueSet = useMemo(
    () => new Set(referenciaItems.map((item) => normalizeReferenciaValue(item?.valor)).filter(Boolean)),
    [referenciaItems]
  )

  const handleReferenciaDraftChange = (value) => {
    if (!isEditing) return
    setReferenciaDraft({ valor: value })
    setReferenciaError('')
  }

  const handleAddReferencia = () => {
    if (!isEditing) return
    const valor = String(referenciaDraft.valor ?? '').trim()
    if (!valor) {
      setReferenciaError('Ingresa una referencia.')
      return
    }
    const key = normalizeReferenciaValue(valor)
    if (referenciaValueSet.has(key)) {
      setReferenciaError('Esa referencia ya está en la tabla.')
      return
    }
    setReferenciaItems((prev) => [...prev, { valor }])
    setReferenciaDraft({ valor: '' })
    setReferenciaError('')
  }

  const handleRemoveReferencia = (valor) => {
    if (!isEditing) return
    const key = normalizeReferenciaValue(valor)
    if (!key) return
    setReferenciaItems((prev) => prev.filter((item) => normalizeReferenciaValue(item?.valor) !== key))
    setReferenciaError('')
  }

  const ensureOemId = useCallback(
    async (item) => {
      const codigo = String(item?.codigo ?? '').trim()
      if (!codigo) return null
      const payload = {
        codigo,
      }

      const searchResponse = await authFetch(
        `${API_URL}/productos/oem/?search=${encodeURIComponent(codigo)}&page_size=5`,
        {},
        token
      )
      if (searchResponse.ok) {
        const searchData = await searchResponse.json().catch(() => ({}))
        const list = parseApiList(searchData)
        const match = list.find(
          (oem) => String(oem?.codigo ?? '').trim().toLowerCase() === codigo.toLowerCase()
        )
        if (match?.id) return match.id
      }

      const createResponse = await authFetch(
        `${API_URL}/productos/oem/`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
        token
      )

      if (createResponse.ok) {
        const created = await createResponse.json().catch(() => ({}))
        return created?.id ?? null
      }

      // Fallback por carrera: si otro proceso lo creó entre el search y este POST.
      const retrySearchResponse = await authFetch(
        `${API_URL}/productos/oem/?search=${encodeURIComponent(codigo)}&page_size=5`,
        {},
        token
      )
      if (!retrySearchResponse.ok) return null
      const retryData = await retrySearchResponse.json().catch(() => ({}))
      const retryList = parseApiList(retryData)
      const retryMatch = retryList.find(
        (oem) => String(oem?.codigo ?? '').trim().toLowerCase() === codigo.toLowerCase()
      )
      return retryMatch?.id ?? null
    },
    [token]
  )

  const fetchGrupoSugerido = useCallback(async () => {
    if (!token || !resolvedProductoId) return
    setGrupoLoading(true)
    try {
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/grupo-sugerido/`,
        {},
        token
      )
      const data = await response.json().catch(() => ({}))
      setGrupoSugerido({
        base: response.ok ? data?.base || '' : '',
        productos: response.ok && Array.isArray(data?.productos) ? data.productos : [],
      })
    } catch {
      setGrupoSugerido({ base: '', productos: [] })
    } finally {
      setGrupoLoading(false)
    }
  }, [token, resolvedProductoId])

  useEffect(() => {
    setGrupoSeleccion(new Set())
    if (activeTab !== 'alternos') return
    fetchGrupoSugerido()
  }, [activeTab, fetchGrupoSugerido, isEditing])

  const syncAlternos = useCallback(
    async (productoIdValue, codigoProducto) => {
      if (!productoIdValue || !token) return
      const codigo = String(codigoProducto || '').trim()
      if (!codigo) return

      const desiredCodes = new Set(
        alternativas.map((item) => String(item?.codigo)).filter((value) => value)
      )
      const desiredByCode = new Map(
        alternativas
          .map((item) => [String(item?.codigo || ''), item])
          .filter(([key]) => key)
      )

      const response = await authFetch(
        `${API_URL}/productos/alternos/?search=${encodeURIComponent(codigo)}&page_size=200`,
        {},
        token
      )
      if (!response.ok) {
        throw new Error('No se pudieron cargar los alternos actuales.')
      }
      const data = await response.json()
      const relations = parseApiList(data)
      const current = relations
        .map((relation) => ({
          ...relation,
          productoCodigo: parseProductCode(relation?.producto),
          alternoCodigo: parseProductCode(relation?.alterno),
        }))
        .filter((relation) => relation.productoCodigo === codigo && relation.alternoCodigo)

      const currentCodes = new Set(current.map((relation) => relation.alternoCodigo))
      const toRemove = current.filter((relation) => !desiredCodes.has(relation.alternoCodigo))
      const toAdd = Array.from(desiredByCode.values()).filter(
        (alterno) => alterno?.id && alterno?.codigo && !currentCodes.has(String(alterno.codigo))
      )

      if (!toRemove.length && !toAdd.length) return

      const requests = [
        ...toRemove.map((relation) => {
          const removal = alternoRemovals[relation.alternoCodigo]
          if (removal?.id) {
            // Sale de todo el grupo y pierde solo los OEM confirmados.
            return authFetch(
              `${API_URL}/productos/listado/${productoIdValue}/quitar-alterno/`,
              { method: 'POST', body: JSON.stringify({ alterno_id: removal.id, oem_ids: removal.oemIds }) },
              token
            )
          }
          return authFetch(`${API_URL}/productos/alternos/${relation.id}/`, { method: 'DELETE' }, token)
        }),
        ...toAdd.map((alterno) =>
          authFetch(
            `${API_URL}/productos/alternos/`,
            {
              method: 'POST',
              body: JSON.stringify({
                producto_id: productoIdValue,
                alterno_id: alterno.id,
              }),
            },
            token
          )
        ),
      ]

      const responses = await Promise.all(requests)
      const failed = responses.find((res) => !res.ok && res.status !== 204)
      if (failed) {
        const detail = await failed.json().catch(() => ({}))
        throw new Error(detail?.detail || 'No se pudieron actualizar los alternos.')
      }

      // Con alternos nuevos, todos los de la tabla quedan vinculados entre si
      // (no solo con este producto), asi cada uno muestra a los demas.
      const allIds = alternativas.map((item) => item?.id).filter(Boolean)
      if (toAdd.length && allIds.length > 1) {
        const meshResponse = await authFetch(
          `${API_URL}/productos/listado/${productoIdValue}/vincular-grupo/`,
          { method: 'POST', body: JSON.stringify({ ids: allIds }) },
          token
        )
        if (!meshResponse.ok) {
          const detail = await meshResponse.json().catch(() => ({}))
          throw new Error(detail?.detail || 'No se pudieron vincular los alternos entre si.')
        }
      }
    },
    [alternativas, alternoRemovals, token]
  )

  const syncOems = useCallback(
    async (productoIdValue, codigoProducto) => {
      if (!productoIdValue || !token) return
      const codigo = String(codigoProducto || '').trim()
      if (!codigo) return

      const desiredCodes = new Set(
        oemItems.map((item) => normalizeOemCode(item?.codigo)).filter(Boolean)
      )
      const desiredItems = oemItems.filter((item) => normalizeOemCode(item?.codigo))

      const response = await authFetch(
        `${API_URL}/productos/oem-producto/?search=${encodeURIComponent(codigo)}&page_size=200`,
        {},
        token
      )
      if (!response.ok) {
        throw new Error('No se pudieron cargar los OEMs actuales.')
      }
      const data = await response.json()
      const relations = parseApiList(data)
      const current = relations
        .map((relation) => ({
          ...relation,
          productoCodigo: parseProductCode(relation?.producto),
          oemCodigo: relation?.oem?.codigo ?? relation?.oem_codigo ?? '',
        }))
        .filter((relation) => relation.productoCodigo === codigo && relation.oemCodigo)

      const currentCodes = new Set(current.map((relation) => normalizeOemCode(relation.oemCodigo)))
      const toRemove = current.filter((relation) => !desiredCodes.has(normalizeOemCode(relation.oemCodigo)))
      const toAdd = desiredItems.filter((item) => !currentCodes.has(normalizeOemCode(item?.codigo)))

      const removeRequests = toRemove.map((relation) =>
        authFetch(`${API_URL}/productos/oem-producto/${relation.id}/`, { method: 'DELETE' }, token)
      )

      const addRequests = []
      for (const item of toAdd) {
        const oemId = await ensureOemId(item)
        if (!oemId) {
          throw new Error('No se pudo registrar un OEM.')
        }
        addRequests.push(
          authFetch(
            `${API_URL}/productos/oem-producto/`,
            {
              method: 'POST',
              body: JSON.stringify({
                producto_id: productoIdValue,
                oem_id: oemId,
              }),
            },
            token
          )
        )
      }

      if (!removeRequests.length && !addRequests.length) return

      const responses = await Promise.all([...removeRequests, ...addRequests])
      const failed = responses.find((res) => !res.ok && res.status !== 204)
      if (failed) {
        const detail = await failed.json().catch(() => ({}))
        throw new Error(detail?.detail || 'No se pudieron actualizar los OEMs.')
      }
    },
    [ensureOemId, oemItems, token]
  )

  const syncReferencias = useCallback(
    async (productoIdValue, codigoProducto) => {
      if (!productoIdValue || !token) return
      const codigo = String(codigoProducto || '').trim()
      if (!codigo) return

      const desiredValues = new Set(
        referenciaItems.map((item) => normalizeReferenciaValue(item?.valor)).filter(Boolean)
      )
      const desiredItems = referenciaItems.filter((item) => normalizeReferenciaValue(item?.valor))

      const response = await authFetch(
        `${API_URL}/productos/referencia-producto/?search=${encodeURIComponent(codigo)}&page_size=200`,
        {},
        token
      )
      if (!response.ok) {
        throw new Error('No se pudieron cargar las referencias actuales.')
      }
      const data = await response.json()
      const relations = parseApiList(data)
      const current = relations
        .map((relation) => ({
          ...relation,
          productoCodigo: parseProductCode(relation?.producto),
        }))
        .filter((relation) => relation.productoCodigo === codigo && relation.valor)

      const currentValues = new Set(current.map((relation) => normalizeReferenciaValue(relation.valor)))
      const toRemove = current.filter((relation) => !desiredValues.has(normalizeReferenciaValue(relation.valor)))
      const toAdd = desiredItems.filter((item) => !currentValues.has(normalizeReferenciaValue(item?.valor)))

      const removeRequests = toRemove.map((relation) =>
        authFetch(`${API_URL}/productos/referencia-producto/${relation.id}/`, { method: 'DELETE' }, token)
      )
      const addRequests = toAdd.map((item) =>
        authFetch(
          `${API_URL}/productos/referencia-producto/`,
          {
            method: 'POST',
            body: JSON.stringify({ producto_id: productoIdValue, valor: item.valor }),
          },
          token
        )
      )

      if (!removeRequests.length && !addRequests.length) return

      const responses = await Promise.all([...removeRequests, ...addRequests])
      const failed = responses.find((res) => !res.ok && res.status !== 204)
      if (failed) {
        const detail = await failed.json().catch(() => ({}))
        throw new Error(detail?.detail || 'No se pudieron actualizar las referencias.')
      }
    },
    [referenciaItems, token]
  )

  const handleSave = async () => {
    if (!allowEdit) return
    if (!isEditing || saving || !resolvedProductoId) return
    setSubmitAttempted(true)
    setSaving(true)

    const payload = {
      codigo: formData.codigo.trim(),
      nombre: formData.nombre.trim(),
      descripcion: formData.descripcion.trim(),
      // referencia ya no se manda: es de solo lectura (copia de la primera
      // de "referencias"), se administra con syncReferencias() más abajo.
      costo_minimo: parseNumber(formData.costo_minimo),
      precio: parseNumber(formData.precio),
      casas_comerciales_ids: (formData.casasIds || []).map((id) => Number(id)),
    }

    if (!payload.codigo) {
      setSaving(false)
      notifyError('Define un código para el producto.')
      return
    }

    if (!payload.nombre) {
      setSaving(false)
      notifyError('Define un nombre para el producto.')
      return
    }

    if (!payload.casas_comerciales_ids.length) {
      setSaving(false)
      notifyError('Selecciona una casa comercial para el producto.')
      return
    }

    if (payload.precio === null) {
      setSaving(false)
      notifyError('Define un precio para el producto.')
      return
    }

    try {
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/`,
        {
          method: 'PUT',
          body: JSON.stringify(payload),
        },
        token
      )

      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const detail =
          data?.detail ||
          data?.codigo?.[0] ||
          data?.nombre?.[0] ||
          data?.descripcion?.[0] ||
          data?.precio?.[0] ||
          data?.casas_comerciales_ids?.[0] ||
          'No se pudo actualizar el producto.'
        throw new Error(detail)
      }

      const normalized = normalizeProducto(data)
      setFormData(normalized)
      setOriginalData(normalized)
      const casas = Array.isArray(data?.casas_comerciales) ? data.casas_comerciales : []
      setSelectedCasas(casas)
      setOriginalCasas(casas)
      const nextAlternativas = Array.isArray(alternativas) ? alternativas : []
      setAlternativas(nextAlternativas)
      setOriginalAlternativas(nextAlternativas)
      const nextOems = Array.isArray(oemItems) ? oemItems : []
      setOemItems(nextOems)
      setOriginalOemItems(nextOems)
      setOemDraft({ codigo: '' })
      setOemError('')
      const nextReferencias = Array.isArray(referenciaItems) ? referenciaItems : []
      setReferenciaItems(nextReferencias)
      setOriginalReferenciaItems(nextReferencias)
      setReferenciaDraft({ valor: '' })
      setReferenciaError('')
      setShowCasaDropdown(false)
      setAlternoQuery('')
      setAlternoOptions([])
      setAlternoLoading(false)
      setShowAlternoDropdown(false)
      setAlternoDraft(null)
      setAlternoError('')
      if (inventarioEditorRef.current?.save) {
        await inventarioEditorRef.current.save()
      }
      try {
        await syncAlternos(resolvedProductoId, data?.codigo || payload.codigo)
        setAlternoRemovals({})
      } catch (alternosError) {
        notifyError(alternosError?.message || 'No se pudieron actualizar los alternos.')
      }
      try {
        await syncOems(resolvedProductoId, data?.codigo || payload.codigo)
      } catch (oemsError) {
        notifyError(oemsError?.message || 'No se pudieron actualizar los OEMs.')
      }
      try {
        await syncReferencias(resolvedProductoId, data?.codigo || payload.codigo)
      } catch (referenciasError) {
        notifyError(referenciasError?.message || 'No se pudieron actualizar las referencias.')
      }
      setSubmitAttempted(false)
      setIsEditing(false)
      onUpdated?.(data)
      submitSucceededRef.current = true
    } catch (err) {
      notifyError(err.message || 'Ocurrió un error al actualizar el producto.')
    } finally {
      setSaving(false)
    }
  }

  // Al confirmar el motivo de un ajuste de cantidad se guarda directo, igual
  // que Guardar cambios (sin tener que pulsar guardar dos veces).
  const handleSaveRef = useRef(handleSave)
  handleSaveRef.current = handleSave

  const handleDelete = async () => {
    if (!allowDelete) return
    if (!isEditing || deleteLoading || !resolvedProductoId) return
    setDeleteLoading(true)
    try {
      const response = await authFetch(
        `${API_URL}/productos/listado/${resolvedProductoId}/`,
        { method: 'DELETE' },
        token
      )

      if (!response.ok && response.status !== 204) {
        const responseClone = response.clone()
        const data = await response.json().catch(() => null)
        const rawText = data == null ? await responseClone.text().catch(() => '') : ''
        const safeRawText = rawText && !/<[a-z][\s\S]*>/i.test(rawText) ? rawText.trim() : ''
        const detail = parseApiErrorDetail(
          data || { detail: safeRawText },
          'No se pudo eliminar el producto.'
        )
        throw new Error(detail)
      }

      onDeleted?.(productoId)
      setShowDeleteDialog(false)
    } catch (err) {
      notifyError(err.message || 'Ocurrió un error al eliminar el producto.')
    } finally {
      setDeleteLoading(false)
    }
  }

  const handleCancelEdit = () => {
    setFormData(originalData)
    setSelectedCasas(originalCasas)
    setAlternativas(originalAlternativas)
    setAlternoRemovals({})
    setPendingAlternoRemoval(null)
    setOemItems(originalOemItems)
    setOemDraft({ codigo: '' })
    setOemError('')
    setReferenciaItems(originalReferenciaItems)
    setReferenciaDraft({ valor: '' })
    setReferenciaError('')
    setAlternoQuery('')
    setAlternoOptions([])
    setShowAlternoDropdown(false)
    setAlternoDraft(null)
    setAlternoError('')
    setShowCasaDropdown(false)
    setSubmitAttempted(false)
    inventarioEditorRef.current?.reset?.()
    setIsEditing(false)
  }

  const handleToggleEdit = () => {
    if (!allowEdit) return
    if (loadingData || saving || deleteLoading) return
    if (isEditing) {
      handleCancelEdit()
      return
    }
    setSubmitAttempted(false)
    setIsEditing(true)
  }

  const handleMouseDown = (event) => {
    if (isMaximized) {
      const restore = restoreRef.current
      const fallbackSize = sizeRef.current
      const restoredSize = restore?.size || fallbackSize
      const restoredPosition = restore?.position || {
        x: Math.max((window.innerWidth - restoredSize.width) / 2, VIEWPORT_PADDING),
        y: Math.max((window.innerHeight - restoredSize.height) / 2, VIEWPORT_PADDING),
      }

      sizeRef.current = restoredSize
      positionRef.current = restoredPosition
      setSize(restoredSize)
      setPosition(restoredPosition)
      setIsMaximized(false)

      const offsetX = Math.min(
        Math.max(event.clientX - restoredPosition.x, 24),
        Math.max(restoredSize.width - 24, 24)
      )
      const offsetY = Math.min(
        Math.max(event.clientY - restoredPosition.y, 12),
        56
      )
      dragData.current = {
        active: true,
        offsetX,
        offsetY,
      }
      return
    }

    if (!modalRef.current) return
    const rect = modalRef.current.getBoundingClientRect()
    dragData.current = {
      active: true,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    }
  }

  const handleResizeMouseDown = (event) => {
    if (isMaximized) return
    event.preventDefault()
    event.stopPropagation()
    const { minWidth, minHeight } = getViewportMetrics()
    resizeData.current = {
      active: true,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: sizeRef.current.width,
      startHeight: sizeRef.current.height,
    }

    const handleResizeMove = (moveEvent) => {
      if (!resizeData.current.active) return
      const deltaX = moveEvent.clientX - resizeData.current.startX
      const deltaY = moveEvent.clientY - resizeData.current.startY
      const maxWidth = Math.max(minWidth, window.innerWidth - positionRef.current.x - VIEWPORT_PADDING)
      const maxHeight = Math.max(minHeight, window.innerHeight - positionRef.current.y - VIEWPORT_PADDING)
      const width = clamp(resizeData.current.startWidth + deltaX, minWidth, maxWidth)
      const height = clamp(resizeData.current.startHeight + deltaY, minHeight, maxHeight)
      setSize({ width, height })
    }

    const handleResizeUp = () => {
      resizeData.current.active = false
      window.removeEventListener('mousemove', handleResizeMove)
      window.removeEventListener('mouseup', handleResizeUp)
    }

    window.addEventListener('mousemove', handleResizeMove)
    window.addEventListener('mouseup', handleResizeUp)
  }

  useEffect(() => {
    const handleMouseMove = (event) => {
      if (!dragData.current.active) return
      event.preventDefault()
      const newX = event.clientX - dragData.current.offsetX
      const newY = event.clientY - dragData.current.offsetY
      const maxX = window.innerWidth - sizeRef.current.width - VIEWPORT_PADDING
      const maxY = window.innerHeight - sizeRef.current.height - VIEWPORT_PADDING
      setPosition({
        x: Math.min(Math.max(newX, VIEWPORT_PADDING), Math.max(maxX, VIEWPORT_PADDING)),
        y: Math.min(Math.max(newY, VIEWPORT_PADDING), Math.max(maxY, VIEWPORT_PADDING)),
      })
    }

    const handleMouseUp = () => {
      dragData.current.active = false
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])

  useEffect(() => {
    const handleWindowResize = () => {
      const { minWidth, minHeight, availableWidth, availableHeight } = getViewportMetrics()

      if (isMaximized) {
        setSize({ width: availableWidth, height: availableHeight })
        setPosition({ x: VIEWPORT_PADDING, y: VIEWPORT_PADDING })
        return
      }

      setSize((prev) => {
        const width = clamp(prev.width, minWidth, availableWidth)
        const height = clamp(prev.height, minHeight, availableHeight)

        setPosition((prevPosition) => ({
          x: Math.min(Math.max(prevPosition.x, VIEWPORT_PADDING), Math.max(window.innerWidth - width - VIEWPORT_PADDING, VIEWPORT_PADDING)),
          y: Math.min(Math.max(prevPosition.y, VIEWPORT_PADDING), Math.max(window.innerHeight - height - VIEWPORT_PADDING, VIEWPORT_PADDING)),
        }))

        return { width, height }
      })
    }

    window.addEventListener('resize', handleWindowResize)
    return () => window.removeEventListener('resize', handleWindowResize)
  }, [isMaximized])

  const toggleMaximize = () => {
    if (isMaximized) {
      const restore = restoreRef.current
      if (restore) {
        setSize(restore.size)
        setPosition(restore.position)
      }
      setIsMaximized(false)
      return
    }

    restoreRef.current = {
      size: sizeRef.current,
      position: positionRef.current,
    }
    const { availableWidth, availableHeight } = getViewportMetrics()
    setSize({ width: availableWidth, height: availableHeight })
    setPosition({ x: VIEWPORT_PADDING, y: VIEWPORT_PADDING })
    setIsMaximized(true)
  }


  const { shouldRender, isClosing } = useModalAnimation(open)

  // "¿Guardar cambios?" al cerrar con cambios en modo edicion (tambien al
  // cerrar la pestana). Guardar = el mismo boton de guardar.
  const submitSucceededRef = useRef(false)
  const unsavedGuard = useUnsavedChangesGuard({
    watch: { formData, selectedCasas, alternativas, oemItems, referenciaItems },
    enabled: Boolean(isEditing),
    onSave: async () => {
      submitSucceededRef.current = false
      await handleSave()
      return submitSucceededRef.current
    },
    onClose: onClose,
    label: 'Producto',
  })

  if (!shouldRender) return null

  const overlayStyle = { padding: `${VIEWPORT_PADDING}px` }
  const modalStyle = {
    top: position.y,
    left: position.x,
    width: size.width,
    height: size.height,
    maxWidth: `calc(100vw - ${VIEWPORT_PADDING * 2}px)`,
    maxHeight: `calc(100dvh - ${VIEWPORT_PADDING * 2}px)`,
  }

  const precioBase = parseNumber(formData.precio)
  const precioConIva = precioBase != null ? precioBase * (1 + ivaRate) : null
  const precioPromedio = null

  const editorDisabled = saving || loadingData || !isEditing
  const precioInvalid = submitAttempted && isEditing && parseNumber(formData.precio) === null
  const casaInvalid = submitAttempted && isEditing && !(Array.isArray(formData.casasIds) && formData.casasIds.length)
  const alternoDropdownPanel = showAlternoDropdown && alternoDropdownStyle
    ? createPortal(
        <div
          className="create-user__dropdown-panel create-user__dropdown-panel--portal"
          ref={alternoDropdownPanelRef}
          style={alternoDropdownStyle}
        >
          <div className="create-user__dropdown-search">
            <i className="pi pi-search" />
            <input
              type="text"
              placeholder="Buscar productos"
              value={alternoQuery}
              onChange={(event) => setAlternoQuery(event.target.value)}
              disabled={editorDisabled}
              autoFocus
            />
          </div>

          <div className="create-user__dropdown-results">
            {alternoLoading && <small className="muted">Buscando productos...</small>}
            {!alternoLoading && !alternoQuery.trim() && (
              <small className="muted">Escribe para buscar productos.</small>
            )}
            {!alternoLoading && alternoQuery.trim() && !alternoOptions.length && (
              <small className="muted">Sin resultados.</small>
            )}
            {alternoOptions.map((product) => {
              const isSelected = alternoIdSet.has(String(product?.id))
              return (
                <button
                  key={product.id}
                  type="button"
                  className="create-user__result-option"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    handleAlternoSelect(product)
                  }}
                  disabled={isSelected || editorDisabled}
                >
                  <div className="create-user__result-info">
                    <strong>{product.nombre || 'Sin descripción'}</strong>
                    <small>{product.codigo ? `Código: ${product.codigo}` : `ID: ${product.id}`}</small>
                  </div>
                  <span className={`create-user__result-tag ${isSelected ? 'is-selected' : ''}`}>
                    {isSelected ? 'Agregado' : 'Seleccionar'}
                  </span>
                </button>
              )
            })}
          </div>
        </div>,
        getAppPortalRoot()
      )
    : null

  return (
    <div
      className={`create-user__overlay${isClosing ? ' create-user__overlay--closing' : ''}`}
      role="dialog"
      aria-modal="true"
      style={overlayStyle}
    >
      {unsavedGuard.dialog}
      <div
        className={`create-user__modal${submitAttempted && isEditing ? ' create-user__modal--submitted' : ''}${isClosing ? ' create-user__modal--closing' : ''}`}
        ref={modalRef} {...unsavedGuard.interactionProps}
        style={modalStyle}
      >
        <header className="create-user__header" onMouseDown={handleMouseDown}>
          <div className="create-user__header-text">
            <h3>
              {formData.codigo && formData.nombre
                ? `${formData.codigo}: ${formData.nombre}`
                : (formData.codigo || formData.nombre || (resolvedProductoId ? `Producto #${resolvedProductoId}` : 'Producto'))}
            </h3>
          </div>
          <div className="create-user__header-actions">
            {navHistory.length > 0 && (
              <button
                type="button"
                className="create-user__icon-button"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => setNavHistory((prev) => prev.slice(0, -1))}
                aria-label="Volver al producto anterior"
                title="Volver al producto anterior"
              >
                <i className="pi pi-arrow-left" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="create-user__icon-button create-user__icon-button--maximize"
              onMouseDown={(event) => event.stopPropagation()}
              onClick={toggleMaximize}
              aria-label={isMaximized ? 'Restaurar' : 'Maximizar'}
            >
              <i className={isMaximized ? 'pi pi-window-minimize' : 'pi pi-window-maximize'} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="create-user__icon-button"
              onMouseDown={(event) => event.stopPropagation()}
              onClick={unsavedGuard.requestClose}
              aria-label="Cerrar"
            >
              <i className="pi pi-times" aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="create-user__content">
          {!productoActivo && !loadingData && (
            <BlockerNotice
              title="Producto inactivo"
              reason="No sale en búsquedas ni en coincidencias de importaciones, y no se puede usar en entradas, salidas ni solicitudes. Su historial se conserva."
              actionLabel={allowEdit ? 'Reactivar' : undefined}
              onAction={allowEdit ? () => setActivoDialog(true) : undefined}
            />
          )}
          {loadingData && (
            <div className="create-user__loading-overlay" role="status" aria-live="polite">
              <i className="pi pi-spin pi-spinner" aria-hidden="true" />
              <span>Cargando datos...</span>
            </div>
          )}
          {(contextNotice || contextComment) && (
            <div
              style={{
                margin: '14px 18px 0',
                padding: '12px 14px',
                borderRadius: '12px',
                border: '1px solid color-mix(in srgb, var(--color-primary-dark) 28%, var(--color-border))',
                background: 'color-mix(in srgb, var(--color-primary-dark) 8%, var(--modal-color))',
                color: 'var(--color-text-primary)',
                display: 'flex',
                alignItems: 'flex-start',
                gap: '10px',
              }}
            >
              <Info size={18} style={{ flexShrink: 0, marginTop: '1px', color: 'var(--color-primary-dark)' }} />
              <div style={{ minWidth: 0 }}>
                {contextNotice && (
                  <p style={{ margin: 0, fontWeight: 700, lineHeight: 1.3 }}>{contextNotice}</p>
                )}
                {contextComment && (
                  <p style={{ margin: contextNotice ? '4px 0 0' : 0, lineHeight: 1.35 }}>
                    Comentario en la solicitud: {contextComment}
                  </p>
                )}
              </div>
            </div>
          )}
          <div className="create-user__tabs producto-details__tabs" role="tablist" aria-label="Secciones del producto">
            <button
              type="button"
              className={`create-user__tab ${activeTab === 'general' ? 'create-user__tab--active' : ''}`}
              onClick={() => setActiveTab('general')}
              aria-selected={activeTab === 'general'}
            >
              General
            </button>
            {!onlyGeneralTab && <button
              type="button"
              className={`create-user__tab ${activeTab === 'ubicaciones' ? 'create-user__tab--active' : ''}`}
              onClick={() => setActiveTab('ubicaciones')}
              aria-selected={activeTab === 'ubicaciones'}
            >
              Ubicaciones
            </button>}
            {!onlyGeneralTab && <button
              type="button"
              className={`create-user__tab ${activeTab === 'alternos' ? 'create-user__tab--active' : ''}`}
              onClick={() => setActiveTab('alternos')}
              aria-selected={activeTab === 'alternos'}
            >
              Alternos
            </button>}
            {!onlyGeneralTab && <button
              type="button"
              className={`create-user__tab ${activeTab === 'calificaciones' ? 'create-user__tab--active' : ''}`}
              onClick={() => setActiveTab('calificaciones')}
              aria-selected={activeTab === 'calificaciones'}
            >
              Calificaciones
            </button>}
            {!onlyGeneralTab && isAdminByRole && <button
              type="button"
              className={`create-user__tab ${activeTab === 'reposicion' ? 'create-user__tab--active' : ''}`}
              onClick={() => setActiveTab('reposicion')}
              aria-selected={activeTab === 'reposicion'}
            >
              Reposición
            </button>}
            {!onlyGeneralTab && <button
              type="button"
              className={`create-user__tab ${activeTab === 'movimientos' ? 'create-user__tab--active' : ''}`}
              onClick={() => setActiveTab('movimientos')}
              aria-selected={activeTab === 'movimientos'}
            >
              Historial
            </button>}
          </div>

          <div className="create-user__body">
            {activeTab === 'general' && onlyGeneralTab && (
              <>
                <section className="create-user__section">
                  <div className="create-user__section-header">
                    <div><h4>Datos del producto</h4></div>
                  </div>
                  <div className="create-salida__field-group create-salida__field-group--defined">
                    <div className="create-user__grid create-user__grid--two">
                      <StaticFieldDisplay label="Código" value={formData.codigo} />
                      <StaticFieldDisplay label="Descripción" value={formData.nombre} />
                      <StaticFieldDisplay label="Casa comercial" value={selectedCasas.map((casa) => casa.nombre).join(', ')} />
                    </div>
                  </div>
                </section>

                <div className="producto-details__pair">
                {referenciaItems.length > 0 && (
                  <section className="create-user__section">
                    <div className="create-user__section-header"><h4>Referencias</h4></div>
                    <div className="create-salida__field-group create-salida__field-group--defined">
                      <div className="create-user__grid create-user__grid--two">
                        <StaticFieldDisplay label="Referencias" value={referenciaItems.map((r) => r.valor).filter(Boolean).join(', ')} fullWidth />
                      </div>
                    </div>
                  </section>
                )}

                {oemItems.length > 0 && (
                  <section className="create-user__section">
                    <div className="create-user__section-header"><h4>OEMs</h4></div>
                    <div className="create-salida__field-group create-salida__field-group--defined">
                      <div className="create-user__grid create-user__grid--two">
                        <StaticFieldDisplay label="Códigos OEM" value={oemItems.map((o) => o.codigo).filter(Boolean).join(', ')} fullWidth />
                      </div>
                    </div>
                  </section>
                )}
                </div>

                <section className="create-user__section">
                  <div className="create-user__section-header">
                    <h4>Datos comerciales del producto</h4>
                  </div>
                  <div className="create-salida__field-group create-salida__field-group--defined">
                    <div className={`create-user__grid ${showCostField ? 'create-user__grid--three' : 'create-user__grid--two'}`}>
                      {showCostField && <StaticFieldDisplay label="Costo" value={formData.costo_minimo ? `$ ${formData.costo_minimo}` : ''} />}
                      <StaticFieldDisplay label="Precio" value={formData.precio ? `$ ${formData.precio}` : ''} />
                      <StaticFieldDisplay label="Precio con IVA" value={formatCurrency(precioConIva)} />
                    </div>
                  </div>
                </section>

                {formData.descripcion ? (
                  <section className="create-user__section">
                    <div className="create-user__section-header"><h4>Nota</h4></div>
                    <div className="create-salida__field-group create-salida__field-group--defined">
                      <div className="create-user__grid create-user__grid--two">
                        <StaticFieldDisplay label="" value={formData.descripcion} fullWidth />
                      </div>
                    </div>
                  </section>
                ) : null}
              </>
            )}

            {activeTab === 'general' && !onlyGeneralTab && (
              <>
                <section className="create-user__section">
                  <div className="create-user__section-header">
                    <div>
                      <h4>Datos del producto</h4>
                    </div>
                  </div>

                  <div className="create-user__grid create-user__grid--two">
                    <label className="create-user__field">
                      <span>Código</span>
                      <input
                        name="codigo"
                        type="text"
                        value={formData.codigo}
                        onChange={handleChange}
                        required
                        disabled={editorDisabled}
                      />
                    </label>

                    <label className="create-user__field create-user__field--required">
                      <span>Descripción</span>
                      <input
                        name="nombre"
                        type="text"
                        value={formData.nombre}
                        onChange={handleChange}
                        required
                        disabled={editorDisabled}
                      />
                    </label>

                    <label className="create-user__field create-user__field--required">
                      <span>Casa comercial</span>
                      <div
                        className={`create-user__dropdown${casaInvalid ? ' create-user__dropdown--invalid' : ''}`}
                        ref={casaDropdownRef}
                      >
                        <button
                          type="button"
                          className="create-user__dropdown-trigger"
                          onClick={() => {
                            if (editorDisabled) return
                            setShowCasaDropdown((prev) => !prev)
                          }}
                          disabled={editorDisabled}
                        >
                          <span>{selectedCasas.length ? selectedCasas.map((casa) => casa.nombre).join(', ') : 'Selecciona una casa comercial'}</span>
                          <i className={`pi pi-chevron-${showCasaDropdown ? 'up' : 'down'}`} />
                        </button>

                        {showCasaDropdown && (
                          <div className="create-user__dropdown-panel">
                            <div className="create-user__dropdown-search">
                              <i className="pi pi-search" />
                              <input
                                type="text"
                                placeholder="Buscar casas comerciales"
                                value={casaSearch}
                                onChange={(event) => setCasaSearch(event.target.value)}
                                disabled={editorDisabled}
                              />
                            </div>

                            <div className="create-user__dropdown-results">
                              {!casaSearch.trim() && <small className="muted">Escribe para buscar.</small>}
                              {casaSearch.trim() && !filteredSuppliers.length && (
                                <small className="muted">Sin resultados.</small>
                              )}
                              {filteredSuppliers.map((supplier) => {
                                const isSelected = selectedCasas.some((casa) => String(casa.id) === String(supplier.id))
                                return (
                                <button
                                  key={supplier.id}
                                  type="button"
                                  className="create-user__result-option"
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={(event) => {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    handleCasaSelect(supplier)
                                  }}
                                  disabled={editorDisabled}
                                >
                                  <div className="create-user__result-info">
                                    <strong>{supplier.nombre}</strong>
                                    <small>{supplier.codigo ? `Código: ${supplier.codigo}` : `ID: ${supplier.id}`}</small>
                                  </div>
                                  <span className={`create-user__result-tag ${isSelected ? 'is-selected' : ''}`}>
                                    {isSelected ? 'Quitar' : 'Seleccionar'}
                                  </span>
                                </button>
                                )
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    </label>

                  </div>
                </section>

                <div className="producto-details__pair">
                <section className="create-user__section">
                  <div className="create-user__section-header">
                    <h4>Referencias</h4>
                  </div>

                  <div className="create-user__locations-table create-user__locations-table--oem">
                    <div className="create-user__locations-row create-user__locations-row--head">
                      <span>Referencia</span>
                      <span>Acciones</span>
                    </div>

                    {isEditing && (
                      <div className="create-user__locations-row create-user__locations-row--form">
                        <span>
                          <input
                            type="text"
                            placeholder="Referencia (ej: REF-001)"
                            value={referenciaDraft.valor}
                            onChange={(event) => handleReferenciaDraftChange(event.target.value)}
                            disabled={editorDisabled}
                          />
                        </span>
                        <span className="create-user__locations-cell create-user__locations-cell--action">
                          <button
                            type="button"
                            className="create-user__ghost"
                            onClick={handleAddReferencia}
                            disabled={editorDisabled}
                          >
                            Agregar
                          </button>
                        </span>
                      </div>
                    )}

                    {!referenciaItems.length && (
                      <div className="create-user__locations-row create-user__locations-row--empty">
                        <span>No hay referencias registradas.</span>
                      </div>
                    )}

                    {referenciaItems.map((item, index) => (
                      <div key={`${item.valor}-${index}`} className="create-user__locations-row">
                        <span>{item.valor || '-'}</span>
                        <span className="create-user__locations-cell create-user__locations-cell--action">
                          <button
                            type="button"
                            className="create-user__locations-remove"
                            onClick={() => handleRemoveReferencia(item.valor)}
                            disabled={editorDisabled}
                            aria-label="Eliminar referencia"
                          >
                            x
                          </button>
                        </span>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="create-user__section">
                  <div className="create-user__section-header">
                    <h4>OEMs</h4>
                  </div>

                  <div className="create-user__locations-table create-user__locations-table--oem">
                    <div className="create-user__locations-row create-user__locations-row--head">
                      <span>Código</span>
                      <span>Acciones</span>
                    </div>

                    {isEditing && (
                      <div className="create-user__locations-row create-user__locations-row--form">
                        <span>
                          <input
                            type="text"
                            placeholder="Código OEM"
                            value={oemDraft.codigo}
                            onChange={(event) => handleOemDraftChange('codigo', event.target.value)}
                            disabled={editorDisabled}
                          />
                        </span>
                        <span className="create-user__locations-cell create-user__locations-cell--action">
                          <button
                            type="button"
                            className="create-user__ghost"
                            onClick={handleAddOem}
                            disabled={editorDisabled}
                          >
                            Agregar
                          </button>
                        </span>
                      </div>
                    )}

                    {!oemItems.length && (
                      <div className="create-user__locations-row create-user__locations-row--empty">
                        <span>No hay OEMs registrados.</span>
                      </div>
                    )}

                    {oemItems.map((item, index) => (
                      <div key={`${item.codigo}-${index}`} className="create-user__locations-row">
                        <span>{item.codigo || '-'}</span>
                        <span className="create-user__locations-cell create-user__locations-cell--action">
                          <button
                            type="button"
                            className="create-user__locations-remove"
                            onClick={() => handleRemoveOem(item.codigo)}
                            disabled={editorDisabled}
                            aria-label="Eliminar OEM"
                          >
                            x
                          </button>
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
                </div>

                <section className="create-user__section">
                  <div className="create-user__section-header">
                    <h4>Datos comerciales del producto</h4>
                  </div>

                  <div className="create-user__grid create-user__grid--two">
                    {showCostField && (
                      <label className="create-user__field">
                        <span>Costo</span>
                        <div className="create-user__money">
                          <span>$</span>
                          <MoneyInput
                            name="costo_minimo"
                            symbol={false}
                            value={parseMoneyInput(formData.costo_minimo)}
                            onValueChange={(amount) => setFormData((prev) => ({ ...prev, costo_minimo: amount == null ? '' : formatMoneyFromValue(amount) }))}
                            disabled={editorDisabled}
                          />
                        </div>
                      </label>
                    )}

                    <label className="create-user__field">
                      <span>Precio</span>
                      <div className={`create-user__money${precioInvalid ? ' create-user__money--invalid' : ''}`}>
                        <span>$</span>
                        <MoneyInput
                            name="precio"
                            symbol={false}
                            required
                            value={parseMoneyInput(formData.precio)}
                            onValueChange={(amount) => setFormData((prev) => ({ ...prev, precio: amount == null ? '' : formatMoneyFromValue(amount) }))}
                            disabled={editorDisabled}
                          />
                      </div>
                    </label>
                  </div>

                  <div className="producto-details__price-metrics">
                    <div className="producto-details__metric-card">
                      <span className="producto-details__metric-label">Precio promedio</span>
                      <strong className="producto-details__metric-value">{formatCurrency(precioPromedio)}</strong>
                    </div>
                    <div className="producto-details__metric-card">
                      <span className="producto-details__metric-label">Precio con IVA</span>
                      <strong className="producto-details__metric-value">{formatCurrency(precioConIva)}</strong>
                    </div>
                    <div className="producto-details__metric-note">
                      <p>*Precio promedio: se calcula automáticamente con la información de salidas por ventas.</p>
                      <p>
                        IVA configurado: {ivaLoading ? '...' : `${Math.round(ivaRate * 100)}%`} (ajustable en Configuración).
                      </p>
                    </div>
                  </div>
                </section>

                <section className="create-user__section">
                  <div className="create-user__section-header">
                    <div>
                      <h4>Nota</h4>
                    </div>
                  </div>
                  <div className="create-user__grid create-user__grid--two">
                    <label className="create-user__field create-user__field--full">
                      <textarea
                        name="descripcion"
                        value={formData.descripcion}
                        onChange={handleChange}
                        required
                        disabled={editorDisabled}
                      />
                    </label>
                  </div>
                </section>

              </>
            )}

            {activeTab === 'alternos' && (
              <section className="create-user__section">
                <div className="create-user__section-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                  <h4>Alternos</h4>
                  {esAdmin && allowEdit && !isEditing && originalAlternativas.length > 0 && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="create-user__action create-user__action--secondary"
                        onClick={() => setNombreGrupoDialog({ nombre: formData.nombre || '' })}
                        data-title="Pone el mismo nombre a este producto y a todos sus alternos"
                      >
                        Unificar nombre
                      </button>
                      <button
                        type="button"
                        className="create-user__action create-user__action--secondary"
                        onClick={abrirUbicacionesGrupo}
                        data-title="Copia las ubicaciones que escojas a este producto y a todos sus alternos"
                      >
                        Unificar ubicaciones
                      </button>
                    </div>
                  )}
                </div>

                <div className="create-user__locations-table create-user__locations-table--alternos">
                  <div className="create-user__locations-row create-user__locations-row--head">
                    <span>Código</span>
                    <span>Producto</span>
                    <span>Ver</span>
                    <span>Eliminar</span>
                  </div>

                  {isEditing && (
                    <div className="create-user__locations-row create-user__locations-row--form">
                      <span>{alternoDraft?.codigo || '-'}</span>
                      <span>
                        <div className="create-user__dropdown" ref={alternoDropdownRef}>
                          <button
                            type="button"
                            ref={alternoDropdownTriggerRef}
                            className="create-user__dropdown-trigger"
                            onClick={() => {
                              if (editorDisabled) return
                              setShowAlternoDropdown((prev) => !prev)
                              setShowCasaDropdown(false)
                            }}
                            disabled={editorDisabled}
                          >
                            <span>{alternoDraft?.nombre || 'Selecciona un producto alterno'}</span>
                            <i className={`pi pi-chevron-${showAlternoDropdown ? 'up' : 'down'}`} />
                          </button>
                        </div>
                      </span>
                      <span className="create-user__locations-cell create-user__locations-cell--action alternos-add-cell">
                        <button
                          type="button"
                          className="create-user__ghost"
                          onClick={handleAddAlternoDraft}
                          disabled={editorDisabled}
                        >
                          Agregar
                        </button>
                      </span>
                    </div>
                  )}

                  {!alternativas.length && (
                    <div className="create-user__locations-row create-user__locations-row--empty">
                      <span>No hay alternos registrados.</span>
                    </div>
                  )}

                  {alternativas.map((alterno, index) => (
                    <div key={`${alterno.id}-${index}`} className="create-user__locations-row">
                      <span>{alterno.codigo || '-'}</span>
                      <span>{alterno.nombre || 'Sin descripción'}</span>
                      <span className="create-user__locations-cell create-user__locations-cell--action">
                        <button
                          type="button"
                          className="create-user__icon-button"
                          onClick={() => setNavHistory((prev) => [...prev, alterno.id])}
                          aria-label={`Ver ${alterno.codigo}`}
                          data-title={`Ver ${alterno.codigo}`}
                        >
                          <i className="pi pi-arrow-right" aria-hidden="true" />
                        </button>
                      </span>
                      <span className="create-user__locations-cell create-user__locations-cell--action">
                        <button
                          type="button"
                          className="create-user__locations-remove"
                          onClick={() => handleRemoveAlterno(alterno.id)}
                          disabled={editorDisabled}
                          aria-label="Eliminar alterno"
                        >
                          ×
                        </button>
                      </span>
                    </div>
                  ))}
                </div>

                {!isEditing && !grupoLoading && grupoPendiente.length > 0 && (
                  <BlockerNotice
                    className="alternos-grupo__notice"
                    title={`${grupoPendiente.length} producto${grupoPendiente.length === 1 ? '' : 's'} con el código base ${grupoSugerido.base} sin vincular`}
                    reason={`${grupoPendiente.map((item) => item.codigo).join(', ')}. Si son la misma pieza, vincúlalos para que se recomienden entre sí y compartan OEM.`}
                    actionLabel={allowEdit ? 'Editar para vincularlos' : undefined}
                    onAction={allowEdit ? handleToggleEdit : undefined}
                  />
                )}

                {isEditing && grupoPendiente.length > 0 && (
                  <div className="alternos-grupo">
                    <div className="alternos-grupo__header">
                      <div>
                        <strong>{`Mismo código base (${grupoSugerido.base})`}</strong>
                        <small>Marca los que son la misma pieza. Al guardar quedan vinculados todos entre sí y comparten OEM.</small>
                      </div>
                      <div className="alternos-grupo__actions">
                        <button
                          type="button"
                          className="create-user__ghost"
                          disabled={editorDisabled}
                          onClick={() =>
                            setGrupoSeleccion((prev) =>
                              prev.size === grupoPendiente.length
                                ? new Set()
                                : new Set(grupoPendiente.map((item) => String(item.id)))
                            )
                          }
                        >
                          {grupoSeleccion.size === grupoPendiente.length ? 'Quitar selección' : 'Seleccionar todos'}
                        </button>
                        <button
                          type="button"
                          className="create-user__ghost"
                          disabled={editorDisabled || !grupoSeleccion.size}
                          onClick={handleAgregarGrupo}
                        >
                          {`Agregar seleccionados${grupoSeleccion.size ? ` (${grupoSeleccion.size})` : ''}`}
                        </button>
                      </div>
                    </div>
                    <ul className="alternos-grupo__list">
                      {grupoPendiente.map((item) => {
                        const key = String(item.id)
                        const oems = (item.oem_productos || []).map((rel) => rel?.oem?.codigo).filter(Boolean)
                        return (
                          <li key={key}>
                            <label className="alternos-grupo__item">
                              <input
                                type="checkbox"
                                checked={grupoSeleccion.has(key)}
                                onChange={() => toggleGrupoSeleccion(key)}
                                disabled={editorDisabled}
                              />
                              <span className="alternos-grupo__codigo">{item.codigo}</span>
                              <span className="alternos-grupo__nombre">{item.nombre || 'Sin descripción'}</span>
                              <span className="alternos-grupo__oem">{oems.length ? `OEM: ${oems.join(', ')}` : 'Sin OEM'}</span>
                            </label>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}

              </section>
            )}

            {activeTab === 'ubicaciones' && (
              <>
                {inventoryLoading && (
                  <div className="inventario-details__empty">
                    <Info size={18} />
                    <span>Cargando ubicaciones...</span>
                  </div>
                )}
                {!inventoryLoading && resolvedInventoryContext && (
                  <InventarioEditor
                    ref={inventarioEditorRef}
                    productId={productoId}
                    token={token}
                    branches={resolvedInventoryContext?.branches || []}
                    bodegas={resolvedInventoryContext?.bodegas || []}
                    subdivisions={resolvedInventoryContext?.subdivisions || []}
                    inventarioEntries={resolvedInventoryContext?.inventarioEntries || []}
                    ordenUbicaciones={resolvedInventoryContext?.ordenUbicaciones || {}}
                    editableBranchIds={editableProductBranchIds ? Array.from(editableProductBranchIds) : null}
                    fullyEditableBranchIds={
                      !isAdminByRole
                        ? []
                        : (editableProductBranchIds == null
                          ? null
                          : (fullyEditableProductBranchIds ? Array.from(fullyEditableProductBranchIds) : []))
                    }
                    disabled={editorDisabled}
                    onSaved={() => { resolvedInventoryContext?.onSaved?.(); refreshInventoryContext() }}
                    onError={notifyError}
                    onSuccess={onSuccess}
                    onAjusteConfirmado={() => handleSaveRef.current?.()}
                  />
                )}
                {!inventoryLoading && !resolvedInventoryContext && (
                  <div className="inventario-details__empty">
                    <Info size={18} />
                    <span>No se pudieron cargar las ubicaciones.</span>
                  </div>
                )}
              </>
            )}

            {activeTab === 'reposicion' && isAdminByRole && (
              <div className="producto-details__reposicion">
                <ReposicionProductPanel token={token} productoId={resolvedProductoId || productoId} />
              </div>
            )}

            {activeTab === 'movimientos' && !onlyGeneralTab && (
              <ProductoMovimientosTab
                productoId={resolvedProductoId || productoId}
                token={token}
                currentUser={currentUser}
                onError={notifyError}
              />
            )}

            {activeTab === 'calificaciones' && (
              <ProductoRatingTab
                productoId={productoId}
                token={token}
                onError={notifyError}
                canComment={allowComment && isEditing}
                commentLockedByEdit={allowComment && !isEditing}
              />
            )}

          </div>
        </div>

        <div className="create-user__footer">
          <div className="user-details__footer-left">
            <button
              type="button"
              className="create-user__action create-user__action--cancel"
              onClick={isEditing ? handleCancelEdit : onClose}
              disabled={saving}
            >
              Cancelar
            </button>
            {allowEdit && (
              <button
                type="button"
                className={`create-user__action create-user__action--edit user-details__edit-toggle${isEditing ? ' user-details__edit-toggle--active' : ''}`}
                onClick={handleToggleEdit}
                disabled={loadingData || saving || deleteLoading}
              >
                <span className="user-details__toggle-icon" aria-hidden="true">
                  {isEditing ? <Eye size={14} /> : <Pencil size={14} />}
                </span>
                <span>{isEditing ? 'Solo lectura' : 'Editar'}</span>
              </button>
            )}
            {allowEdit && resolvedProductoId && !loadingData && (
              <button
                type="button"
                className={`create-user__action ${productoActivo ? 'user-details__delete' : 'create-user__action--primary'}`}
                onClick={() => setActivoDialog(true)}
                disabled={saving || activoSaving}
              >
                {productoActivo ? 'Inactivar' : 'Reactivar'}
              </button>
            )}
          </div>

          <div className="user-details__footer-right">
            {isEditing && (
              <>
                {allowDelete && (
                  <button
                    type="button"
                    className="create-user__action user-details__delete"
                    onClick={() => setShowDeleteDialog(true)}
                    disabled={saving}
                  >
                    Eliminar
                  </button>
                )}
                {allowEdit && (
                  <button
                    type="button"
                    className="create-user__action create-user__action--primary"
                    onClick={handleSave}
                    disabled={saving}
                  >
                    {saving ? 'Guardando...' : 'Guardar cambios'}
                  </button>
                )}
              </>
            )}
          </div>
        </div>

        <button
          type="button"
          aria-label="Cambiar tamano de ventana"
          className="create-user__resize-handle"
          onMouseDown={handleResizeMouseDown}
        />
      </div>

      {alternoDropdownPanel}

      {activoDialog && (
        <div className="user-details__confirm-overlay">
          <div className="user-details__confirm-dialog">
            <div className="user-details__confirm-icon">
              <Info size={18} />
            </div>
            <div className="user-details__confirm-content">
              <h4>{productoActivo ? `¿Inactivar ${formData.codigo || 'este producto'}?` : `¿Reactivar ${formData.codigo || 'este producto'}?`}</h4>
              <p>
                {productoActivo
                  ? 'Ya no saldrá en búsquedas ni en coincidencias de importaciones, y no se podrá usar en entradas, salidas ni solicitudes. Su historial y su stock se conservan; se puede reactivar cuando quieras.'
                  : 'Vuelve a salir en búsquedas e importaciones y se puede usar otra vez en entradas, salidas y solicitudes.'}
              </p>
            </div>
            <div className="user-details__confirm-actions">
              <button type="button" className="create-user__action create-user__action--cancel" onClick={() => setActivoDialog(false)} disabled={activoSaving}>
                Cancelar
              </button>
              <button
                type="button"
                className={`create-user__action ${productoActivo ? 'user-details__delete' : 'create-user__action--primary'}`}
                onClick={handleCambiarActivo}
                disabled={activoSaving}
              >
                {activoSaving ? 'Guardando...' : productoActivo ? 'Inactivar' : 'Reactivar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {nombreGrupoDialog && (
        <div className="user-details__confirm-overlay">
          <div className="user-details__confirm-dialog" style={{ width: 'min(560px, 92vw)', alignItems: 'flex-start' }}>
            <div className="user-details__confirm-icon">
              <Pencil size={18} />
            </div>
            <div className="user-details__confirm-content" style={{ width: '100%' }}>
              <h4>Unificar nombre</h4>
              <p>Este nombre quedará en {formData.codigo || 'este producto'} y en sus {originalAlternativas.length} alterno{originalAlternativas.length === 1 ? '' : 's'}.</p>
              <label className="create-user__field" style={{ width: '100%', marginTop: 10 }}>
              <input
                type="text"
                value={nombreGrupoDialog.nombre}
                onChange={(e) => setNombreGrupoDialog((prev) => ({ ...prev, nombre: e.target.value }))}
                onKeyDown={(e) => { if (e.key === 'Enter' && String(nombreGrupoDialog.nombre).trim() && !nombreGrupoSaving) handleAplicarNombreGrupo() }}
                placeholder="Nombre del producto"
                aria-label="Nombre para todos los alternos"
                autoFocus
              />
              </label>
              <small className="muted" style={{ display: 'block', marginTop: 12 }}>Escribe el nombre o haz clic en uno de abajo para usarlo.</small>
              <div style={{ border: '1px solid var(--color-border)', borderRadius: 8, padding: 6, marginTop: 6, maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 2 }}>
                {/* Clic en un producto: su nombre pasa tal cual al campo de arriba. */}
                {[{ id: resolvedProductoId, codigo: formData.codigo, nombre: originalData?.nombre }, ...originalAlternativas].map((item) => {
                  const elegido = Boolean(item.nombre) && String(item.nombre) === String(nombreGrupoDialog.nombre)
                  return (
                    <button
                      type="button"
                      key={`nombre-grupo-${item.id}`}
                      className={`nombre-grupo__opcion${elegido ? ' is-elegido' : ''}`}
                      onClick={() => item.nombre && setNombreGrupoDialog((prev) => ({ ...prev, nombre: item.nombre }))}
                      disabled={!item.nombre || nombreGrupoSaving}
                      data-title={item.nombre ? 'Clic para usar este nombre' : undefined}
                    >
                      <strong>{item.codigo || '-'}</strong>
                      <span>{item.nombre || 'Sin nombre'}</span>
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="user-details__confirm-actions" style={{ width: '100%' }}>
              <button
                type="button"
                className="create-user__action create-user__action--cancel"
                onClick={() => setNombreGrupoDialog(null)}
                disabled={nombreGrupoSaving}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="create-user__action create-user__action--primary"
                onClick={handleAplicarNombreGrupo}
                disabled={nombreGrupoSaving || !String(nombreGrupoDialog.nombre).trim()}
              >
                {nombreGrupoSaving ? 'Guardando...' : 'Unificar nombre'}
              </button>
            </div>
          </div>
        </div>
      )}

      {ubicGrupoDialog && (() => {
        const sucursalesUbic = []
        ubicGrupoDialog.ubicaciones.forEach((u) => {
          const id = String(u.sucursal_id ?? '')
          if (!sucursalesUbic.some((x) => x.id === id)) sucursalesUbic.push({ id, nombre: u.sucursal || 'Sin sucursal' })
        })
        const ubicSucursal = ubicGrupoDialog.ubicaciones.filter((u) => String(u.sucursal_id ?? '') === ubicGrupoDialog.sucursalId)
        return (
        <div className="user-details__confirm-overlay">
          <div className="user-details__confirm-dialog" style={{ width: 'min(620px, 92vw)', alignItems: 'flex-start' }}>
            <div className="user-details__confirm-icon">
              <Pencil size={18} />
            </div>
            <div className="user-details__confirm-content" style={{ width: '100%' }}>
              <h4>Unificar ubicaciones</h4>
              <p>
                Escoge la sucursal y la ubicación: {formData.codigo || 'este producto'} y sus {originalAlternativas.length} alterno{originalAlternativas.length === 1 ? '' : 's'}
                {' '}pasan a esa ubicación. Su stock en las otras ubicaciones de esa sucursal se mueve ahí y esas ubicaciones se quitan.
              </p>
              {ubicGrupoDialog.loading ? (
                <p className="muted" style={{ marginTop: 10 }}>Cargando...</p>
              ) : ubicGrupoDialog.ubicaciones.length === 0 ? (
                <BlockerNotice
                  title="Sin ubicaciones para copiar"
                  reason="Ningún producto del grupo tiene ubicaciones (POR UBICAR, TEMPORAL y SIN UBICACION no se copian). Asigna una ubicación en la pestaña Ubicaciones."
                />
              ) : (
                <>
                  <div className="ubic-grupo__sucursales" role="tablist">
                    {sucursalesUbic.map((suc) => (
                      <button
                        type="button"
                        role="tab"
                        key={`ubic-suc-${suc.id}`}
                        className={`ubic-grupo__sucursal-tab${suc.id === ubicGrupoDialog.sucursalId ? ' is-activa' : ''}`}
                        aria-selected={suc.id === ubicGrupoDialog.sucursalId}
                        onClick={() => escogerSucursalUbicGrupo(suc.id)}
                        disabled={ubicGrupoSaving}
                      >
                        {suc.nombre}
                      </button>
                    ))}
                  </div>
                  <div className="ubic-grupo__lista" role="radiogroup" aria-label="Ubicación a la que pasa el grupo">
                    {ubicSucursal.map((ubic) => {
                      const marcada = ubicGrupoDialog.elegida === ubic.subdivision_id
                      const faltan = Math.max(0, ubicGrupoDialog.totalProductos - ubic.productos.length)
                      return (
                        <label key={`ubic-grupo-${ubic.subdivision_id}`} className={`ubic-grupo__fila${marcada ? ' is-elegido' : ''}`}>
                          <input
                            type="radio"
                            name="ubic-grupo-elegida"
                            className="ubic-grupo__check"
                            checked={marcada}
                            onChange={() => escogerUbicacionGrupo(ubic.subdivision_id)}
                            disabled={ubicGrupoSaving}
                          />
                          <span className="ubic-grupo__ubicacion">
                            <strong>{ubic.nombre}</strong>
                            <small>{ubic.bodega}</small>
                          </span>
                          <span className="ubic-grupo__productos" data-title={ubic.productos.map((p) => `${p.codigo} (${p.cantidad})`).join(', ')}>
                            {ubic.productos.map((p) => `${p.codigo} (${p.cantidad})`).join(', ')}
                          </span>
                          <span className="ubic-grupo__estado">
                            {faltan > 0 ? `${ubic.productos.length} de ${ubicGrupoDialog.totalProductos}` : 'Todos'}
                          </span>
                        </label>
                      )
                    })}
                  </div>
                  {(() => {
                    const elegida = ubicSucursal.find((u) => u.subdivision_id === ubicGrupoDialog.elegida)
                    if (!elegida) return null
                    const otras = ubicSucursal.filter((u) => u.subdivision_id !== elegida.subdivision_id)
                    const unidades = otras.reduce((sum, u) => sum + u.productos.reduce((s2, p) => s2 + (Number(p.cantidad) || 0), 0), 0)
                    return (
                      <p className="ubic-grupo__resumen">
                        Todo el grupo queda en <strong>{elegida.nombre}</strong>.
                        {otras.length > 0
                          ? ` Se mueven ${unidades} unidad${unidades === 1 ? '' : 'es'} y se quitan ${otras.length} ubicaci${otras.length === 1 ? 'ón' : 'ones'} de esta sucursal.`
                          : ' No hay otras ubicaciones del grupo en esta sucursal.'}
                      </p>
                    )
                  })()}
                </>
              )}
            </div>
            <div className="user-details__confirm-actions" style={{ width: '100%' }}>
              <button
                type="button"
                className="create-user__action create-user__action--cancel"
                onClick={() => setUbicGrupoDialog(null)}
                disabled={ubicGrupoSaving}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="create-user__action create-user__action--primary"
                onClick={handleAplicarUbicacionesGrupo}
                disabled={ubicGrupoSaving || ubicGrupoDialog.loading || ubicGrupoDialog.elegida == null}
              >
                {ubicGrupoSaving ? 'Guardando...' : 'Unificar ubicaciones'}
              </button>
            </div>
          </div>
        </div>
        )
      })()}

      {pendingAlternoSync && (
        <div className="user-details__confirm-overlay">
          <div className="user-details__confirm-dialog" style={{ width: 'min(560px, 92vw)', alignItems: 'flex-start' }}>
            <div className="user-details__confirm-icon">
              <Info size={18} />
            </div>
            <div className="user-details__confirm-content" style={{ width: '100%' }}>
              <h4>Sincronizar OEMs del alterno</h4>
              <p>
                Los alternos deben compartir los mismos OEMs. Al agregar {pendingAlternoSync.product?.codigo || 'este producto'},
                se completarán los códigos faltantes entre ambos productos.
              </p>
              <div style={{ display: 'grid', gap: 10, marginTop: 14 }}>
                <div style={{ border: '1px solid var(--color-border)', borderRadius: 8, padding: '10px 12px' }}>
                  <strong style={{ display: 'block', fontSize: '0.84rem', marginBottom: 6 }}>
                    {formData.codigo || 'Producto actual'} recibirá
                  </strong>
                  {pendingAlternoSync.alternoOnly.length > 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {pendingAlternoSync.alternoOnly.map((item) => (
                        <span key={`current-receives-${item.codigo}`} className="create-user__result-tag">
                          {item.codigo}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <small className="muted">No recibirá OEMs nuevos.</small>
                  )}
                </div>

                <div style={{ border: '1px solid var(--color-border)', borderRadius: 8, padding: '10px 12px' }}>
                  <strong style={{ display: 'block', fontSize: '0.84rem', marginBottom: 6 }}>
                    {pendingAlternoSync.product?.codigo || 'Alterno'} recibirá
                  </strong>
                  {pendingAlternoSync.currentOnly.length > 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {pendingAlternoSync.currentOnly.map((item) => (
                        <span key={`alterno-receives-${item.codigo}`} className="create-user__result-tag">
                          {item.codigo}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <small className="muted">No recibirá OEMs nuevos.</small>
                  )}
                </div>
              </div>
            </div>
            <div className="user-details__confirm-actions" style={{ width: '100%' }}>
              <button
                type="button"
                className="create-user__action create-user__action--cancel"
                onClick={() => setPendingAlternoSync(null)}
                disabled={saving}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="create-user__action create-user__action--primary"
                onClick={handleConfirmAlternoSync}
                disabled={saving}
              >
                Agregar y sincronizar
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingAlternoRemoval && (
        <div className="user-details__confirm-overlay">
          <div className="user-details__confirm-dialog" style={{ width: 'min(560px, 92vw)', alignItems: 'flex-start' }}>
            <div className="user-details__confirm-icon">
              <Info size={18} />
            </div>
            <div className="user-details__confirm-content" style={{ width: '100%' }}>
              <h4>{`Quitar ${pendingAlternoRemoval.alterno?.codigo || 'alterno'} del grupo`}</h4>
              {pendingAlternoRemoval.loading && <p>Cargando...</p>}
              {!pendingAlternoRemoval.loading && pendingAlternoRemoval.error && (
                <BlockerNotice
                  title="No se pudo revisar el grupo"
                  reason={pendingAlternoRemoval.error}
                />
              )}
              {!pendingAlternoRemoval.loading && !pendingAlternoRemoval.error && (
                <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
                  <div style={{ border: '1px solid var(--color-border)', borderRadius: 8, padding: '10px 12px' }}>
                    <strong style={{ display: 'block', fontSize: '0.84rem', marginBottom: 6 }}>
                      Dejará de ser alterno de
                    </strong>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {pendingAlternoRemoval.grupo.map((codigo) => (
                        <span key={`grupo-${codigo}`} className="create-user__result-tag">
                          {codigo}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div style={{ border: '1px solid var(--color-border)', borderRadius: 8, padding: '10px 12px' }}>
                    <strong style={{ display: 'block', fontSize: '0.84rem', marginBottom: 6 }}>
                      {`Quitar estos OEM de ${pendingAlternoRemoval.alterno?.codigo || 'este alterno'}`}
                    </strong>
                    {pendingAlternoRemoval.oems.length ? (
                      <div style={{ display: 'grid', gap: 6 }}>
                        {pendingAlternoRemoval.oems.map((oem) => (
                          <label key={`quitar-oem-${oem.id}`} style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={pendingAlternoRemoval.selected.has(String(oem.id))}
                              onChange={() => togglePendingRemovalOem(oem.id)}
                            />
                            <span>{oem.codigo}</span>
                          </label>
                        ))}
                        <small className="muted">
                          Desmarca los que sí le pertenecen a esta pieza. El resto del grupo conserva todos sus OEM.
                        </small>
                      </div>
                    ) : (
                      <small className="muted">No comparte OEM con el grupo.</small>
                    )}
                  </div>
                  <small className="muted">Se aplica al pulsar Guardar cambios.</small>
                </div>
              )}
            </div>
            <div className="user-details__confirm-actions" style={{ width: '100%' }}>
              <button
                type="button"
                className="create-user__action create-user__action--cancel"
                onClick={() => setPendingAlternoRemoval(null)}
                disabled={saving}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="create-user__action create-user__action--primary"
                onClick={handleConfirmAlternoRemoval}
                disabled={saving || pendingAlternoRemoval.loading || Boolean(pendingAlternoRemoval.error)}
              >
                Quitar del grupo
              </button>
            </div>
          </div>
        </div>
      )}

      {allowDelete && showDeleteDialog && (
        <div className="user-details__confirm-overlay">
          <div className="user-details__confirm-dialog">
            <div className="user-details__confirm-icon">
              <Info size={18} />
            </div>
            <div className="user-details__confirm-content">
              <h4>Eliminar producto</h4>
              <p>Deseas eliminar este producto? Esta accion no se puede deshacer.</p>
            </div>
            <div className="user-details__confirm-actions">
              <button
                type="button"
                className="create-user__action create-user__action--cancel"
                onClick={() => setShowDeleteDialog(false)}
                disabled={deleteLoading}
              >
                Cancelar
              </button>
              <button
                type="button"
                className="create-user__action user-details__confirm-danger"
                onClick={handleDelete}
                disabled={deleteLoading}
              >
                {deleteLoading ? 'Eliminando...' : 'Eliminar'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default ProductoDetails
