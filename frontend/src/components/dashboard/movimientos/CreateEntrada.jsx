import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import '../admin/CreateUsuario/CreateUsuario.css'
import '../admin/UsersDetails/UsersDetails.css'
import '../admin/UsersTable/UsersTable.css'
import './CreateSalida.css'
import { API_URL, authFetch } from '../../../utils/api'
import { formatDate } from '../../../utils/dateFormat'
import { isBulkProductPasteText, parseBulkProductPasteText, formatInvalidBulkPasteLines } from '../../../utils/bulkProductPaste'
import { getAppPortalRoot } from '../../../utils/portalRoot'
import CreateProducto from '../productos/CreateProducto/CreateProducto'
import { useCloseDropdownsOnTabSwitch } from '../../../hooks/useCloseDropdownsOnTabSwitch'
import useModalAnimation from '../common/useModalAnimation'
import useTableCellHover from '../common/useTableCellHover.jsx'
import SubTipoButtonSelector from './SubTipoButtonSelector'
import StaticFieldDisplay from './StaticFieldDisplay'
import MoneyInput from '../common/MoneyInput'
import BlockerNotice from '../common/BlockerNotice'
import ProductListSearch, { ProductSearchEmptyRow } from '../common/ProductListSearch'
import { matchesFirst, productDetailMatches } from '../common/productDetailMatches'
import {
  emitRemindersSync,
  extractUserId,
  formatCurrentUserName,
  normalizeId,
  sanitizeRecipient,
} from '../common/reminders/remindersStorage'
import useUnsavedChangesGuard, { useUnsavedChangesRegistration } from '../common/unsavedChanges/useUnsavedChangesGuard'
import { UnsavedChangesDialog } from '../common/unsavedChanges/unsavedChanges'
import ConfirmDialog from '../common/unsavedChanges/ConfirmDialog'
import useBorradorFormulario from '../common/useBorradorFormulario'
import { formatDateTime } from '../../../utils/dateFormat'
import { TIPO_ENVIO_OPTIONS } from './tipoEnvio'

const DEFAULT_IVA_RATE = 0.15
const MIN_WIDTH = 720
const MIN_HEIGHT = 520
const SELECTOR_WIDTH = 520
const COMPRA_LOCAL_WIDTH = 1100
const SELECTOR_HEIGHT = 360
const CASA_SELECTOR_HEIGHT_EMPTY = 210
const CASA_SELECTOR_HEIGHT_FULL = 500
const SELECTOR_MIN_WIDTH = 420
const SELECTOR_MIN_HEIGHT = 340
const VIEWPORT_PADDING = 12

const initialForm = {
  sucursalId: '',
  subTipoId: '',
  estadoId: '',
  fecha: '',
  no_documento: '',
  factura_referencia: '',
  descripcion: '',
  urgente: false,
  descripcion_urgencia: '',
  // Pedido a sucursal: tipo de salida que debe hacer la proveedora.
  tipo_envio: '',
  funcional: true,
  sucursalObjetivoId: '',
  cliente: '',
  descuento: '',
  iva_rate: String(DEFAULT_IVA_RATE),
}

const initialDetail = {
  productoId: '',
  cantidad: '',
  valor: '',
  costo: '',
  descuentoPorcentaje: '',
  productoReferencia: '',
}

const initialClienteForm = {
  nombres: '',
  apellidos: '',
  cedula_ruc: '',
  correo: '',
  telefono: '',
  direccion: '',
}

const parseApiList = (payload) => (Array.isArray(payload) ? payload : payload?.results || [])
const normalizeValue = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
const normalizeString = (value) => String(value ?? '').trim().toLowerCase()
const getNowDateParts = () => {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
  }
}
const hasUsersModuleAccess = (permissions) =>
  (Array.isArray(permissions) ? permissions : []).some((permission) => {
    if (normalizeString(permission?.modulo) !== 'usuarios') return false
    return Boolean(
      permission?.puede_crear ||
        permission?.puede_actualizar ||
        permission?.puede_eliminar
    )
  })

const normalizeModuleScopes = (rawScopes) => {
  const scopes = {}
  ;(Array.isArray(rawScopes) ? rawScopes : []).forEach((item) => {
    const moduleKey = normalizeString(item?.modulo)
    if (!moduleKey) return
    const ids = (Array.isArray(item?.sucursales_ids) ? item.sucursales_ids : [])
      .map((branchId) => normalizeId(branchId))
      .filter(Boolean)
    if (!ids.length) return
    scopes[moduleKey] = ids
  })
  return scopes
}

const normalizeModuleScopeActions = (rawScopes) => {
  const scopes = {}
  ;(Array.isArray(rawScopes) ? rawScopes : []).forEach((item) => {
    const moduleKey = normalizeString(item?.modulo)
    if (!moduleKey) return

    const branchActions = {}
    ;(Array.isArray(item?.acciones_por_sucursal) ? item.acciones_por_sucursal : []).forEach((entry) => {
      const branchId = normalizeId(entry?.sucursal_id)
      if (!branchId) return
      branchActions[branchId] = {
        puede_crear: Boolean(entry?.puede_crear),
        puede_actualizar: Boolean(entry?.puede_actualizar),
        puede_crear_compra_local: Boolean(entry?.puede_crear_compra_local),
        puede_crear_importacion: Boolean(entry?.puede_crear_importacion),
        puede_crear_traslado: Boolean(entry?.puede_crear_traslado),
        puede_crear_devolucion: Boolean(entry?.puede_crear_devolucion),
      }
    })

    if (Object.keys(branchActions).length) {
      scopes[moduleKey] = branchActions
    }
  })
  return scopes
}

const hasModuleBranchAccess = (userItem, moduleKey, branchId) => {
  const normalizedModule = normalizeString(moduleKey)
  const normalizedBranchId = normalizeId(branchId)
  if (!normalizedModule || !normalizedBranchId) return false
  const ids = userItem?.moduleScopes?.[normalizedModule]
  return Array.isArray(ids) && ids.includes(normalizedBranchId)
}

const hasModuleBranchCreateAndUpdateAccess = (userItem, moduleKey, branchId) => {
  if (!hasModuleBranchAccess(userItem, moduleKey, branchId)) return false
  const normalizedModule = normalizeString(moduleKey)
  const normalizedBranchId = normalizeId(branchId)
  const moduleActions = userItem?.moduleScopeActions?.[normalizedModule]
  const branchActions = moduleActions?.[normalizedBranchId]
  if (!branchActions) return false
  return Boolean(branchActions?.puede_crear && branchActions?.puede_actualizar)
}

const formatSubTipoLabel = (subTipo) => {
  const nombre = String(subTipo?.nombre || '').trim()
  if (!nombre) return ''
  return normalizeValue(nombre).includes('trasl') ? 'Solicitud de traslado' : nombre
}
const formatSubdivisionLocationLabel = (subdivision) => {
  const bodega = String(subdivision?.division?.bodega?.nombre || '').trim()
  const division = String(subdivision?.division?.nombre || '').trim()
  const sub = String(subdivision?.nombre || '').trim()
  return [bodega, division, sub].filter(Boolean).join(' / ')
}
const formatDivisionLocationLabel = (division) => {
  const bodega = String(division?.bodega?.nombre || '').trim()
  const divisionName = String(division?.nombre || '').trim()
  return [bodega, divisionName].filter(Boolean).join(' / ')
}
const formatBodegaLocationLabel = (bodega) => String(bodega?.nombre || '').trim()
const createEmptyLocationAssignment = () => ({
  bodegaId: '',
  divisionId: '',
  subdivisionId: '',
  especial: '',
})
// Alternativas a elegir bodega/division/subdivision al asignar ubicacion
// inicial. El backend las resuelve a "POR UBICAR" o "TEMPORAL" del almacen.
const SPECIAL_LOCATIONS = [
  {
    key: 'por_ubicar',
    label: 'Por ubicar',
    icon: 'pi pi-inbox',
    info:
      'El producto entra al stock en POR UBICAR y ya se puede vender. Queda una notificacion en ' +
      '"Por ubicar" que no desaparece hasta que lo guardes en su ubicacion definitiva.',
  },
  {
    key: 'temporal',
    label: 'Temporal',
    icon: 'pi pi-clock',
    info:
      'El producto entra al stock en la ubicacion TEMPORAL y se queda ahi. No genera ninguna ' +
      'notificacion: es para cuando aun no tiene un lugar fijo y no hace falta recordarlo.',
  },
]
const normalizeLocationAssignment = (value) => {
  if (typeof value === 'string') {
    return {
      bodegaId: '',
      divisionId: '',
      subdivisionId: String(value || '').trim(),
      especial: '',
    }
  }
  if (!value || typeof value !== 'object') {
    return createEmptyLocationAssignment()
  }
  return {
    bodegaId: String(value?.bodegaId || '').trim(),
    divisionId: String(value?.divisionId || '').trim(),
    subdivisionId: String(value?.subdivisionId || '').trim(),
    especial: String(value?.especial || '').trim(),
  }
}

const parseNumber = (value) => {
  const cleaned = String(value ?? '').replace(',', '.').trim()
  if (!cleaned) return null
  const parsed = Number(cleaned)
  return Number.isFinite(parsed) ? parsed : null
}

const parseIntValue = (value) => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return null
  return Math.max(0, Math.floor(parsed))
}

const parseApiErrorValue = (value) => {
  if (!value) return ''
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) {
    for (const entry of value) {
      const parsed = parseApiErrorValue(entry)
      if (parsed) return parsed
    }
    return ''
  }
  if (typeof value === 'object') {
    for (const entry of Object.values(value)) {
      const parsed = parseApiErrorValue(entry)
      if (parsed) return parsed
    }
  }
  return ''
}

const resolveApiErrorMessage = (payload, fallback) => {
  const detail = parseApiErrorValue(payload?.detail)
  if (detail) return detail
  const fallbackFromBody = parseApiErrorValue(payload)
  if (fallbackFromBody) return fallbackFromBody
  return fallback
}

const todayISO = () => {
  const today = new Date()
  const year = today.getFullYear()
  const month = String(today.getMonth() + 1).padStart(2, '0')
  const day = String(today.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

const formatCurrency = (value) => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return '$0.00'
  return `$${parsed.toFixed(2)}`
}

const calculateLineTotal = (cantidad, precio) => {
  const qty = parseIntValue(cantidad)
  const value = parseNumber(precio)
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(value) || value < 0) return null
  return qty * value
}

const calculateDescuentoValor = (costo, descuentoPorcentaje) => {
  const costoNum = parseNumber(costo)
  if (!Number.isFinite(costoNum) || costoNum < 0) return null
  const descuentoNum = parseNumber(descuentoPorcentaje)
  if (!Number.isFinite(descuentoNum) || descuentoNum <= 0) return 0
  return costoNum * (descuentoNum / 100)
}

const calculateCostoConIva = (costo, descuentoPorcentaje, ivaRate) => {
  const costoNum = parseNumber(costo)
  if (!Number.isFinite(costoNum) || costoNum < 0) return null
  const descuentoValor = calculateDescuentoValor(costo, descuentoPorcentaje) || 0
  return (costoNum - descuentoValor) * (1 + ivaRate)
}

// Igual que en Importaciones: los campos de dinero (Costo, PVP Nuevo) se
// guardan como string de centavos (solo digitos) y se formatean siempre como
// "0.00", para que escribir "5" de $0.00 pase a $0.05, "50" a $0.50, etc. —
// sin arrastrar un valor previo que haya que borrar primero. Desc. (%) no usa
// este formato porque no es dinero.
const centavosToNumber = (centsStr) => {
  const digits = String(centsStr || '').replace(/\D/g, '')
  if (!digits) return 0
  return parseInt(digits, 10) / 100
}

const decimalToCentavos = (value) => {
  const parsed = parseNumber(value)
  if (!Number.isFinite(parsed) || parsed < 0) return ''
  return String(Math.round(parsed * 100))
}

const calculatePrecioConIva = (precio, ivaRate) => {
  const precioNum = parseNumber(precio)
  if (!Number.isFinite(precioNum) || precioNum < 0) return null
  return precioNum * (1 + ivaRate)
}

const resolveProductPrice = (producto) => {
  const parsed = parseNumber(producto?.precio)
  if (parsed === null || parsed < 0) return ''
  const raw = String(producto?.precio ?? '').trim()
  return raw || parsed.toFixed(2)
}

const resolveProductCost = (producto) => {
  const parsed = parseNumber(producto?.costo_minimo)
  if (parsed === null || parsed < 0) return ''
  const raw = String(producto?.costo_minimo ?? '').trim()
  return raw || parsed.toFixed(2)
}

const buildDetailRowFromProduct = (producto, cantidad, { estadoProductoId, estadoProductoNombre, isCompraEntrada }) => {
  const valor = parseNumber(resolveProductPrice(producto))
  const costo = parseNumber(resolveProductCost(producto))
  const valor_total = cantidad * (Number.isFinite(valor) ? valor : 0)
  return {
    uid: `det-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    productoId: String(producto.id),
    productoCodigo: producto?.codigo ?? '',
    productoNombre: producto?.nombre ?? '',
    productoReferencia: producto?.referencia ?? '',
    productoPrecioBD: resolveProductPrice(producto),
    estadoProductoId,
    estadoProductoNombre,
    cantidad,
    valor: isCompraEntrada ? decimalToCentavos(valor) : valor,
    valor_total,
    costo: isCompraEntrada ? decimalToCentavos(costo) : null,
    descuentoPorcentaje: isCompraEntrada ? 0 : null,
  }
}

const resolveClienteNombre = (cliente) => {
  const nombreCompleto = String(
    cliente?.nombre_completo || `${cliente?.nombres || ''} ${cliente?.apellidos || ''}`
  ).trim()
  return nombreCompleto
}

const formatClienteDropdownLabel = (cliente) => {
  if (!cliente) return ''
  const cedula = String(cliente?.cedula_ruc || '').trim()
  const nombre = resolveClienteNombre(cliente)
  if (cedula && nombre) return `${cedula}: ${nombre}`
  if (cedula) return cedula
  if (nombre) return nombre
  return ''
}

const formatClienteFieldValue = (cliente) => {
  if (!cliente) return ''
  const nombre = resolveClienteNombre(cliente)
  if (nombre) return nombre
  return String(cliente?.cedula_ruc || '').trim()
}

const normalizeClientePayload = (cliente) => ({
  nombres: String(cliente?.nombres || '').trim(),
  apellidos: String(cliente?.apellidos || '').trim(),
  cedula_ruc: String(cliente?.cedula_ruc || '').trim(),
  correo: String(cliente?.correo || '').trim(),
  telefono: String(cliente?.telefono || '').trim(),
  direccion: String(cliente?.direccion || '').trim(),
})

const clienteRequiredFields = ['nombres', 'apellidos', 'cedula_ruc']
const CLIENT_MODE_EXISTING = 'existing'
const CLIENT_MODE_NEW = 'new'
const DOCUMENT_STATUS = {
  idle: 'idle',
  invalid: 'invalid',
  checking: 'checking',
  available: 'available',
  duplicate: 'duplicate',
  error: 'error',
}

function CreateEntrada({
  open,
  onClose,
  onCreated,
  token,
  onError,
  onSuccess,
  preloadedTipoMovimientos = [],
  preloadedSubTipos = [],
  prefilledSucursalId = '',
  prefilledTransferRequest = null,
  // Compra local armada desde Reposicion: { requestKey, sucursalId, casa,
  // items: [{ producto_id, codigo, cantidad }] }. Solo llena el formulario;
  // nada se guarda hasta que el usuario lo confirme.
  prefilledCompraLocal = null,
  // Solicitud de traslado NUEVA pedida desde Inventario: { requestKey,
  // sucursalId (la que pide), sucursalProveedoraId, producto: {id, codigo,
  // nombre} }. Solo llena el formulario; se puede agregar mas y decidir si
  // se manda.
  prefilledNuevoTraslado = null,
  // Abierto desde Inventario por quien solo tiene el permiso de pedidos
  // rapidos (sin Entradas): las sucursales se leen por Inventario.
  soloPedidoRapido = false,
  currentUser = null,
}) {
  const [formData, setFormData] = useState(initialForm)
  // Borrador del formulario (se asigna mas abajo, ver useBorradorFormulario).
  const borradorRef = useRef(null)
  const [loading, setLoading] = useState(false)
  const [, setError] = useState('')

  const [branches, setBranches] = useState([])
  const [providerBranches, setProviderBranches] = useState([])
  const [catalogsLoading, setCatalogsLoading] = useState(false)
  const [catalogsLoaded, setCatalogsLoaded] = useState(false)
  const [tipoMovimientos, setTipoMovimientos] = useState(() => preloadedTipoMovimientos)
  const [subTipos, setSubTipos] = useState(() => preloadedSubTipos)
  const [estados, setEstados] = useState([])
  const [productos, setProductos] = useState([])
  const [estadosProducto, setEstadosProducto] = useState([])

  const [details, setDetails] = useState([])
  // Buscador rapido de productos dentro de este movimiento.
  const [productSearch, setProductSearch] = useState('')
  // Lo que coincide va primero; el resto sigue visible debajo.
  const productMatchCount = useMemo(
    () => (productSearch.trim() ? details.filter((detail) => productDetailMatches(detail, productSearch)).length : details.length),
    [details, productSearch]
  )
  const filteredDetails = useMemo(
    () => (productSearch.trim() ? matchesFirst(details, (detail) => productDetailMatches(detail, productSearch)) : details),
    [details, productSearch]
  )
  const [detailDraft, setDetailDraft] = useState(initialDetail)
  // Compra local: crear un producto nuevo sin salir de la entrada (el mismo
  // modal de Inventario, encima de este).
  const [showCreateProducto, setShowCreateProducto] = useState(false)
  const canSeeProductCost = Boolean(
    currentUser?.is_superuser ||
      currentUser?.is_staff ||
      currentUser?.es_administrador ||
      String(currentUser?.rol || '').trim().toLowerCase() === 'administrador'
  )
  const [detailError, setDetailError] = useState('')
  const { showHover, hideHover, portal: cellHoverPortal } = useTableCellHover()
  const [showProductDropdown, setShowProductDropdown] = useState(false)
  const [productDropdownMaxHeight, setProductDropdownMaxHeight] = useState(null)
  const [productDropdownStyle, setProductDropdownStyle] = useState({})
  const [productQuery, setProductQuery] = useState('')
  const [productOptions, setProductOptions] = useState([])
  const [productLoading, setProductLoading] = useState(false)
  const [activeTab, setActiveTab] = useState('general')
  const [clienteMode, setClienteMode] = useState(CLIENT_MODE_EXISTING)
  const [selectedCliente, setSelectedCliente] = useState(null)
  const [clienteForm, setClienteForm] = useState(initialClienteForm)
  const [showClienteDropdown, setShowClienteDropdown] = useState(false)
  const [clienteDropdownStyle, setClienteDropdownStyle] = useState({})
  const [clienteQuery, setClienteQuery] = useState('')
  const [clienteOptions, setClienteOptions] = useState([])
  const [clienteLoading, setClienteLoading] = useState(false)
  const [stockByProduct, setStockByProduct] = useState({})
  const [stockLoading, setStockLoading] = useState(false)
  const [stockLoadFailed, setStockLoadFailed] = useState(false)
  const [showLocationResolver, setShowLocationResolver] = useState(false)
  const [locationResolverLoading, setLocationResolverLoading] = useState(false)
  const [locationResolverSubmitting, setLocationResolverSubmitting] = useState(false)
  const [locationResolverError, setLocationResolverError] = useState('')
  // Sucursal (id) cuya entrada quedo bloqueada por no tener subdivisiones.
  const [noLocationsBranchId, setNoLocationsBranchId] = useState('')
  const [checkingLocationCoverage, setCheckingLocationCoverage] = useState(false)
  const [missingLocationProducts, setMissingLocationProducts] = useState([])
  const [locationResolverSubdivisions, setLocationResolverSubdivisions] = useState([])
  // "<productId>:<especial>" cuya explicacion (icono de informacion) esta abierta.
  // Tarjeta flotante con la explicacion de "Por ubicar" / "Temporal", igual
  // que los hover de informacion de Importaciones.
  const [locationInfoHover, setLocationInfoHover] = useState(null)
  const showLocationInfo = useCallback((event, text) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const width = 280
    const left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12))
    setLocationInfoHover({ text, top: rect.bottom + 8, left, width })
  }, [])
  const hideLocationInfo = useCallback(() => setLocationInfoHover(null), [])
  const [locationAssignmentsByProduct, setLocationAssignmentsByProduct] = useState({})
  const [locationDropdownProductId, setLocationDropdownProductId] = useState('')
  const [locationDropdownField, setLocationDropdownField] = useState('')
  const [locationDropdownMaxHeight, setLocationDropdownMaxHeight] = useState(null)
  const [locationDropdownStyle, setLocationDropdownStyle] = useState({})
  const [locationQuery, setLocationQuery] = useState('')
  const [locationDebouncedQuery, setLocationDebouncedQuery] = useState('')
  const [reminderUsers, setReminderUsers] = useState([])
  const [reminderUsersLoading, setReminderUsersLoading] = useState(false)
  const [reminderUsersError, setReminderUsersError] = useState('')
  const [selectedReminderUserIds, setSelectedReminderUserIds] = useState([])
  const [documentStatus, setDocumentStatus] = useState(DOCUMENT_STATUS.invalid)
  const [showUrgenteConfirm, setShowUrgenteConfirm] = useState(false)
  const [showCloseConfirm, setShowCloseConfirm] = useState(false)
  const [modalPosition, setModalPosition] = useState({ x: 0, y: 0 })
  const [modalSize, setModalSize] = useState({ width: MIN_WIDTH, height: MIN_HEIGHT })
  const [isMaximized, setIsMaximized] = useState(false)
  const [isResizingModal, setIsResizingModal] = useState(false)
  const [selectedCasaComercial, setSelectedCasaComercial] = useState(null)
  const [casaComercialDraft, setCasaComercialDraft] = useState(null)
  const [casaComercialQuery, setCasaComercialQuery] = useState('')
  const [casaComercialOptions, setCasaComercialOptions] = useState([])
  const [casaComercialLoading, setCasaComercialLoading] = useState(false)
  // Ultima busqueda de casas terminada: { query, failed } para explicar resultados vacios.
  const [casaComercialLastSearch, setCasaComercialLastSearch] = useState(null)
  const [showCasaComercialDropdown, setShowCasaComercialDropdown] = useState(false)
  const [casaComercialDropdownStyle, setCasaComercialDropdownStyle] = useState({})
  const [facturaError, setFacturaError] = useState(false)
  const [detailFieldErrors, setDetailFieldErrors] = useState({})
  const modalRef = useRef(null)
  const productDropdownRef = useRef(null)
  const productDropdownTriggerRef = useRef(null)
  const productDropdownPanelRef = useRef(null)
  const clienteDropdownRef = useRef(null)
  const clienteDropdownTriggerRef = useRef(null)
  const clienteDropdownPanelRef = useRef(null)
  const casaComercialDropdownRef = useRef(null)
  const casaComercialDropdownPanelRef = useRef(null)
  const locationDropdownRef = useRef(null)
  const locationDropdownPanelRef = useRef(null)
  // Un ref por campo (en vez de un unico ref compartido y reasignado segun
  // cual esta abierto): con un solo ref, al pasar de un campo abierto a otro
  // (p. ej. Division -> Subdivision) el lookup del trigger podia quedarse
  // apuntando al elemento equivocado y el ultimo dropdown de la fila no
  // llegaba a posicionarse (por eso parecia "no abrir").
  // Se indexa por "productoId:campo" (no solo por campo) para que, si hay
  // varios productos sin ubicacion en la lista, cada fila tenga su propio
  // trigger y no se pisen entre si.
  const locationTriggerRefs = useRef({})
  const clienteSearchTimerRef = useRef(null)
  const casaComercialTimerRef = useRef(null)
  const documentCheckTimerRef = useRef(null)
  const documentCheckSequenceRef = useRef(0)
  const modalDrag = useRef({ active: false, offsetX: 0, offsetY: 0 })
  const modalResize = useRef({ active: false, startX: 0, startY: 0, startWidth: 0, startHeight: 0 })
  const justTransitionedFromCasaRef = useRef(false)
  const modalSizeRef = useRef(modalSize)
  const modalPositionRef = useRef(modalPosition)
  const modalRestoreRef = useRef(null)
  const appliedPrefillTransferKeyRef = useRef('')
  const appliedPrefillCompraKeyRef = useRef('')
  const appliedPrefillTrasladoKeyRef = useRef('')
  // Pedido rapido (doble clic en Inventario): sin Uber solo se guarda, y si ya
  // hay un pedido guardado de esta sucursal a la proveedora se abre ese con
  // sus productos y se le agrega el nuevo.
  const [pedidoRapido, setPedidoRapido] = useState(false)
  const [pedidoGuardado, setPedidoGuardado] = useState(null)
  const [tipoEnvioError, setTipoEnvioError] = useState(false)
  const pedidoGuardadoKeyRef = useRef('')

  const clamp = (value, min, max) => Math.min(Math.max(value, min), max)

  const notifyError = useCallback(
    (message) => {
      if (!message) return
      if (onError) {
        onError(message)
        return
      }
      setError(message)
    },
    [onError]
  )

  const notifySuccess = useCallback(
    (message) => {
      if (!message) return
      if (onSuccess) {
        onSuccess(message)
        return
      }
      setError(message)
    },
    [onSuccess]
  )

  const [liveUserScopes, setLiveUserScopes] = useState(null)

  useEffect(() => {
    if (!open || !token) return
    let cancelled = false
    authFetch(`${API_URL}/auth/me/`, { headers: { Authorization: `Token ${token}` } }, token)
      .then((res) => res.json().catch(() => ({})))
      .then((data) => {
        if (cancelled) return
        setLiveUserScopes(data?.usuario?.sucursales_por_modulo ?? null)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [open, token])

  const effectiveScopes = liveUserScopes ?? currentUser?.sucursales_por_modulo

  const currentCreatorId = useMemo(() => normalizeId(extractUserId(currentUser)), [currentUser])
  const currentCreatorName = useMemo(() => formatCurrentUserName(currentUser), [currentUser])
  const currentCreatorEmail = String(currentUser?.correo || currentUser?.email || '').trim()
  const isCurrentUserAdmin = useMemo(
    () => hasUsersModuleAccess(currentUser?.permisos),
    [currentUser]
  )

  const currentUserEntradasSubtypeActions = useMemo(() => {
    const branchId = normalizeId(prefilledSucursalId || formData.sucursalId)
    if (!branchId) return null
    const actions = normalizeModuleScopeActions(effectiveScopes)
    return actions?.['movimientos_entradas']?.[branchId] ?? null
  }, [prefilledSucursalId, formData.sucursalId, effectiveScopes])

  useEffect(() => {
    if (!detailError) return
    notifyError(detailError)
  }, [detailError, notifyError])

  const entradaTipoId = useMemo(() => {
    const entrada = tipoMovimientos.find((tipo) => normalizeValue(tipo?.nombre).startsWith('ent'))
    return entrada?.id ?? ''
  }, [tipoMovimientos])

  const subTiposEntrada = useMemo(
    () =>
      subTipos.filter(
        (sub) => String(sub?.tipo_movimiento?.id || '') === String(entradaTipoId)
      ),
    [subTipos, entradaTipoId]
  )

  const selectedSubTipo = useMemo(
    () => subTiposEntrada.find((sub) => String(sub.id) === String(formData.subTipoId)),
    [subTiposEntrada, formData.subTipoId]
  )
  const selectedEntradaBranch = useMemo(() => {
    const branchId = normalizeId(prefilledSucursalId || formData.sucursalId)
    if (!branchId) return null
    return branches.find((branch) => normalizeId(branch?.id) === branchId) || null
  }, [branches, prefilledSucursalId, formData.sucursalId])
  const entradaSubTipoOptions = useMemo(
    () =>
      subTiposEntrada
        .filter((subTipo) => !normalizeValue(subTipo?.nombre).includes('import'))
        .map((subTipo, index) => {
          const normalizedName = normalizeValue(subTipo?.nombre)
          let label = formatSubTipoLabel(subTipo)
          let description = 'Selecciona este tipo de entrada.'
          let order = 90 + index

          if (normalizedName.includes('compra')) {
            label = 'Compra local'
            description = 'Proceso para recibir productos de compra local en el mismo país.'
            order = 1
          } else if (normalizedName.includes('trasl')) {
            label = 'Pedido a sucursal'
            description = 'Hacer una solicitud para pedir productos de otra sucursal.'
            order = 2
          } else if (normalizedName.includes('devol')) {
            label = 'Devolución'
            description = 'Cuando un cliente pide hacer una devolución de algo que no funciona o no se usó.'
            order = 3
          }

          const isCompra = normalizedName.includes('compra')
          let blocked = false
          let blockedReason = ''
          if (currentUserEntradasSubtypeActions) {
            if (isCompra) blocked = !currentUserEntradasSubtypeActions.puede_crear_compra_local
            else if (normalizedName.includes('trasl')) blocked = !currentUserEntradasSubtypeActions.puede_crear_traslado
            else if (normalizedName.includes('devol')) blocked = !currentUserEntradasSubtypeActions.puede_crear_devolucion
          }
          // Permiso de la sucursal (no del usuario): solo algunas sucursales hacen compras locales.
          if (isCompra && selectedEntradaBranch && !selectedEntradaBranch.puede_compra_local) {
            blocked = true
            blockedReason = `La sucursal ${selectedEntradaBranch.nombre} no tiene permiso para hacer compras locales. El administrador lo activa en Sucursales.`
          }

          return {
            value: String(subTipo?.id || ''),
            label,
            description,
            icon: isCompra
              ? 'purchase'
              : normalizedName.includes('trasl')
                ? 'branch'
                : normalizedName.includes('devol')
                  ? 'return'
                  : 'branch',
            order,
            index,
            blocked,
            blockedReason,
          }
        })
        .sort((first, second) => first.order - second.order || first.index - second.index),
    [subTiposEntrada, currentUserEntradasSubtypeActions, selectedEntradaBranch]
  )
  const selectedSubTipoLabel = useMemo(
    () =>
      entradaSubTipoOptions.find((option) => option.value === String(formData.subTipoId))?.label ||
      formatSubTipoLabel(selectedSubTipo),
    [entradaSubTipoOptions, formData.subTipoId, selectedSubTipo]
  )

  const selectedSubTipoName = normalizeValue(selectedSubTipo?.nombre)
  const isDevolucion = selectedSubTipoName.includes('devol')
  const isTraslado = selectedSubTipoName.includes('trasl')
  const isVenta = selectedSubTipoName.includes('vent')
  const isCompraEntrada = selectedSubTipoName.includes('compra')

  const getViewportMetrics = useCallback((compactMode = false) => {
    const availableWidth = Math.max(0, window.innerWidth - VIEWPORT_PADDING * 2)
    const availableHeight = Math.max(0, window.innerHeight - VIEWPORT_PADDING * 2)
    // La tabla de compra local necesita su ancho completo para mostrar el
    // codigo, la referencia y el resto de columnas sin truncarse -- no basta
    // con el MIN_WIDTH generico, o el usuario podia reducir el modal hasta
    // que esas columnas volvieran a cortarse.
    const targetMinWidth = compactMode ? SELECTOR_MIN_WIDTH : (isCompraEntrada ? COMPRA_LOCAL_WIDTH : MIN_WIDTH)
    const targetMinHeight = compactMode ? SELECTOR_MIN_HEIGHT : MIN_HEIGHT
    return {
      availableWidth,
      availableHeight,
      minWidth: Math.min(targetMinWidth, availableWidth),
      minHeight: Math.min(targetMinHeight, availableHeight),
    }
  }, [isCompraEntrada])

  const isEditableEntryDate = !isTraslado && !isDevolucion
  const useExistingCliente = clienteMode === CLIENT_MODE_EXISTING
  const useNewCliente = clienteMode === CLIENT_MODE_NEW
  const isSelectorStep = !formData.subTipoId
  const isCasaComercialStep = Boolean(formData.subTipoId) && isCompraEntrada && !selectedCasaComercial
  const isMaximizableStep = !isSelectorStep && !isCasaComercialStep
  const requiresSucursalObjetivo = isTraslado
  const normalizedPrefilledSucursalId = String(prefilledSucursalId || '').trim()
  const isSucursalPrincipalLocked = Boolean(normalizedPrefilledSucursalId)
  const selectedSucursalId = String(formData.sucursalId || '').trim()
  const hasSelectedSucursal = Boolean(selectedSucursalId)
  const selectedSucursalName = useMemo(() => {
    const branch = branches.find(
      (item) => String(item?.id || '').trim() === selectedSucursalId
    )
    return String(branch?.nombre || '').trim()
  }, [branches, selectedSucursalId])
  const selectedProveedorSucursalId = String(formData.sucursalObjetivoId || '').trim()
  const hasSelectedProveedorSucursal = Boolean(selectedProveedorSucursalId)
  const selectedReminderTargetBranchId = selectedProveedorSucursalId
  const hasSelectedReminderTargetBranch = Boolean(selectedReminderTargetBranchId)
  const hasProductSourceBranch = isTraslado ? hasSelectedProveedorSucursal : hasSelectedSucursal
  const providerBranchPool = providerBranches.length ? providerBranches : branches
  const destinationBranches = useMemo(() => {
    return providerBranchPool.filter((branch) => String(branch?.id || '').trim() !== selectedSucursalId)
  }, [providerBranchPool, selectedSucursalId])
  const formattedFecha = useMemo(() => formatDate(formData.fecha, ''), [formData.fecha])

  const devolucionEstadoOptions = useMemo(
    () =>
      estados.filter((estado) => normalizeValue(estado?.nombre) === 'recibido'),
    [estados]
  )

  const trasladoEstadoOptions = useMemo(() => {
    const allowed = new Set(['enviado', 'recibido', 'parcialmente recibido'])
    return estados.filter((estado) => allowed.has(normalizeValue(estado?.nombre)))
  }, [estados])

  const ventaEstadoOptions = useMemo(() => {
    const allowed = new Set(['vendido', 'proformado', 'facturado'])
    return estados.filter((estado) => allowed.has(normalizeValue(estado?.nombre)))
  }, [estados])

  const compraEstadoOptions = useMemo(() => {
    const recibidos = estados.filter((estado) => normalizeValue(estado?.nombre) === 'recibido')
    if (recibidos.length) return recibidos
    return estados.filter((estado) => normalizeValue(estado?.nombre).includes('recib'))
  }, [estados])

  const estadoOptions = useMemo(() => {
    if (isDevolucion) return devolucionEstadoOptions
    if (isTraslado) return trasladoEstadoOptions
    if (isVenta) return ventaEstadoOptions
    if (isCompraEntrada) return compraEstadoOptions
    return []
  }, [
    compraEstadoOptions,
    devolucionEstadoOptions,
    isCompraEntrada,
    isDevolucion,
    isTraslado,
    isVenta,
    trasladoEstadoOptions,
    ventaEstadoOptions,
  ])
  const defaultEstadoMovimientoId = useMemo(() => {
    if (!estadoOptions.length) return ''

    if (isTraslado) {
      const enviado = estadoOptions.find((estado) => normalizeValue(estado?.nombre) === 'enviado')
      return String(enviado?.id ?? estadoOptions[0].id)
    }

    if (isDevolucion) {
      return String(estadoOptions[0].id)
    }

    if (isVenta) {
      const preferredOrder = ['proformado', 'facturado', 'vendido']
      for (const key of preferredOrder) {
        const matched = estadoOptions.find((estado) => normalizeValue(estado?.nombre) === key)
        if (matched?.id) return String(matched.id)
      }
      return String(estadoOptions[0].id)
    }

    if (isCompraEntrada) {
      return String(estadoOptions[0].id)
    }

    return String(estadoOptions[0].id)
  }, [estadoOptions, isCompraEntrada, isDevolucion, isTraslado, isVenta])

  // Sin estos catalogos la entrada no se puede registrar: se avisa de
  // entrada (no solo con un error al agregar o al guardar).
  const missingEstadoMovimiento = Boolean(
    formData.subTipoId && catalogsLoaded && !catalogsLoading && !defaultEstadoMovimientoId
  )

  const defaultEstadoProductoId = useMemo(() => {
    if (!estadosProducto.length) return ''
    const preferred = estadosProducto.find((estado) =>
      normalizeValue(estado?.nombre).includes('enviad')
    )
    return String(preferred?.id ?? estadosProducto[0].id)
  }, [estadosProducto])

  const ivaRateValue = useMemo(() => {
    const parsed = parseNumber(formData.iva_rate)
    if (parsed === null || parsed < 0) return DEFAULT_IVA_RATE
    return parsed
  }, [formData.iva_rate])

  const draftCostoDecimal = useMemo(() => centavosToNumber(detailDraft.costo), [detailDraft.costo])
  const draftDescuentoPorcentajeDecimal = useMemo(
    () => parseNumber(detailDraft.descuentoPorcentaje),
    [detailDraft.descuentoPorcentaje]
  )
  const draftValorDecimal = useMemo(
    () => (isCompraEntrada ? centavosToNumber(detailDraft.valor) : parseNumber(detailDraft.valor)),
    [isCompraEntrada, detailDraft.valor]
  )

  const draftLineTotal = useMemo(
    () => calculateLineTotal(detailDraft.cantidad, draftValorDecimal),
    [detailDraft.cantidad, draftValorDecimal]
  )

  const draftDescuentoValor = useMemo(
    () => calculateDescuentoValor(draftCostoDecimal, draftDescuentoPorcentajeDecimal),
    [draftCostoDecimal, draftDescuentoPorcentajeDecimal]
  )

  const draftCostoConIva = useMemo(
    () => calculateCostoConIva(draftCostoDecimal, draftDescuentoPorcentajeDecimal, ivaRateValue),
    [draftCostoDecimal, draftDescuentoPorcentajeDecimal, ivaRateValue]
  )

  const draftValorConIva = useMemo(
    () => calculatePrecioConIva(draftValorDecimal, ivaRateValue),
    [draftValorDecimal, ivaRateValue]
  )

  const subtotal = useMemo(
    () =>
      details.reduce((acc, detail) => {
        const total = parseNumber(detail.valor_total)
        return acc + (Number.isFinite(total) ? total : 0)
      }, 0),
    [details]
  )

  const subtotalConBorrador = useMemo(() => {
    const draftTotal = Number.isFinite(draftLineTotal) ? draftLineTotal : 0
    return subtotal + draftTotal
  }, [draftLineTotal, subtotal])

  const descuentoPercent = useMemo(() => {
    if (!isVenta) return 0
    const parsed = parseNumber(formData.descuento)
    if (!Number.isFinite(parsed) || parsed <= 0) return 0
    return Math.min(parsed, 100)
  }, [formData.descuento, isVenta])

  const descuentoAplicado = useMemo(
    () => subtotalConBorrador * (descuentoPercent / 100),
    [descuentoPercent, subtotalConBorrador]
  )

  const subtotalNeto = Math.max(subtotalConBorrador - descuentoAplicado, 0)
  const totalConIva = subtotalNeto * (1 + ivaRateValue)
  const ivaPercent = (ivaRateValue * 100).toFixed(2).replace(/\.00$/, '')
  const descuentoPercentLabel = descuentoPercent.toFixed(2).replace(/\.00$/, '')
  const selectedDraftProduct = useMemo(
    () => productos.find((producto) => String(producto.id) === String(detailDraft.productoId)) || null,
    [detailDraft.productoId, productos]
  )
  const selectedDraftProductName = useMemo(
    () => String(selectedDraftProduct?.nombre || '').trim(),
    [selectedDraftProduct]
  )
  const detailProductIdSet = useMemo(
    () =>
      new Set(
        details
          .map((detail) => String(detail?.productoId || '').trim())
          .filter(Boolean)
      ),
    [details]
  )
  const showProveedorStockInfo = isTraslado && Boolean(String(formData.sucursalObjetivoId || '').trim())
  const selectedDraftProductId = String(detailDraft.productoId || '').trim()
  const selectedDraftCantidad = parseIntValue(detailDraft.cantidad)
  const selectedDraftStockDisponible = useMemo(() => {
    if (!showProveedorStockInfo || !selectedDraftProductId) return 0
    const raw = Number(stockByProduct[selectedDraftProductId] ?? 0)
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0
  }, [selectedDraftProductId, showProveedorStockInfo, stockByProduct])
  const selectedDraftCantidadYaSolicitada = useMemo(() => {
    if (!selectedDraftProductId) return 0
    return details.reduce((acc, detail) => {
      if (String(detail.productoId || '') !== selectedDraftProductId) return acc
      const qty = parseIntValue(detail.cantidad)
      return acc + (Number.isFinite(qty) ? qty : 0)
    }, 0)
  }, [details, selectedDraftProductId])
  const selectedDraftStockRestante = Math.max(
    selectedDraftStockDisponible - selectedDraftCantidadYaSolicitada,
    0
  )
  const draftCantidadExceedsProveedorStock = Boolean(
    showProveedorStockInfo &&
    selectedDraftProductId &&
    Number.isFinite(selectedDraftCantidad) &&
    selectedDraftCantidad > selectedDraftStockRestante
  )
  const disableAddByProveedorStock = Boolean(
    showProveedorStockInfo &&
    selectedDraftProductId &&
    (
      selectedDraftStockRestante <= 0 ||
      draftCantidadExceedsProveedorStock
    )
  )
  const proveedorStockDisabledMessage = 'No hay suficientes en la sucursal proveedora.'
  const proveedorStockDisabledMessageWithAvailable = (
    `${proveedorStockDisabledMessage} Disponible: ${selectedDraftStockRestante}.`
  )
  const reminderBranchUsers = useMemo(() => {
    if (!isTraslado || !selectedReminderTargetBranchId) return []
    return reminderUsers.filter((userItem) =>
      hasModuleBranchCreateAndUpdateAccess(
        userItem,
        'movimientos_salidas',
        selectedReminderTargetBranchId
      )
    )
  }, [isTraslado, reminderUsers, selectedReminderTargetBranchId])

  const adminReminderRecipients = useMemo(() => {
    if (!isTraslado) return []
    return reminderUsers
      .filter((userItem) => userItem.isAdmin)
      .map((userItem) => sanitizeRecipient({ id: userItem.id, name: userItem.name }))
      .filter(Boolean)
      .filter(
        (recipient, index, list) =>
          list.findIndex((item) => normalizeId(item?.id) === normalizeId(recipient?.id)) === index
      )
  }, [isTraslado, reminderUsers])

  const adminReminderRecipientIds = useMemo(
    () => new Set(adminReminderRecipients.map((recipient) => normalizeId(recipient?.id)).filter(Boolean)),
    [adminReminderRecipients]
  )

  const reminderUsersById = useMemo(
    () => new Map(reminderUsers.map((userItem) => [normalizeId(userItem?.id), userItem])),
    [reminderUsers]
  )

  const reminderBranchUsersById = useMemo(
    () =>
      new Map(reminderBranchUsers.map((userItem) => [normalizeId(userItem?.id), userItem])),
    [reminderBranchUsers]
  )

  const adminReminderRows = useMemo(
    () =>
      adminReminderRecipients
        .map((recipient) => {
          const recipientId = normalizeId(recipient?.id)
          if (!recipientId) return null
          const matchedUser = reminderUsersById.get(recipientId)
          const fallbackEmail = recipientId === currentCreatorId ? currentCreatorEmail : ''
          return {
            id: recipientId,
            name: String(recipient?.name || 'Administrador').trim() || 'Administrador',
            email: String(matchedUser?.email || fallbackEmail || '').trim(),
          }
        })
        .filter(Boolean),
    [adminReminderRecipients, currentCreatorEmail, currentCreatorId, reminderUsersById]
  )

  const selectableReminderUsers = useMemo(
    () => reminderBranchUsers.filter((userItem) => !adminReminderRecipientIds.has(normalizeId(userItem.id))),
    [adminReminderRecipientIds, reminderBranchUsers]
  )

  const selectedReminderRecipients = useMemo(() => {
    if (!selectedReminderUserIds.length) return []
    const usersMap = new Map(reminderBranchUsers.map((userItem) => [normalizeId(userItem.id), userItem]))
    return selectedReminderUserIds
      .map((recipientId) => usersMap.get(normalizeId(recipientId)))
      .filter(Boolean)
      .map((userItem) => sanitizeRecipient({ id: userItem.id, name: userItem.name }))
      .filter(Boolean)
      .filter(
        (recipient, index, list) =>
          list.findIndex((item) => normalizeId(item?.id) === normalizeId(recipient?.id)) === index
      )
  }, [reminderBranchUsers, selectedReminderUserIds])

  const hasAdminReminderRecipients = adminReminderRecipients.length > 0
  const hasAdditionalReminderRecipients = selectedReminderRecipients.length > 0
  const locationResolverBodegas = useMemo(() => {
    const map = new Map()
    locationResolverSubdivisions.forEach((subdivision) => {
      const bodega = subdivision?.division?.bodega
      const bodegaId = String(bodega?.id || '').trim()
      if (!bodegaId || map.has(bodegaId)) return
      map.set(bodegaId, { ...bodega, id: bodegaId })
    })
    return Array.from(map.values()).sort((a, b) =>
      String(a?.nombre || '').localeCompare(String(b?.nombre || ''), 'es', { sensitivity: 'base' })
    )
  }, [locationResolverSubdivisions])

  const locationResolverDivisionsByBodega = useMemo(() => {
    const map = new Map()
    locationResolverSubdivisions.forEach((subdivision) => {
      const division = subdivision?.division
      const divisionId = String(division?.id || '').trim()
      const bodega = division?.bodega
      const bodegaId = String(bodega?.id || '').trim()
      if (!divisionId || !bodegaId) return
      if (!map.has(bodegaId)) map.set(bodegaId, new Map())
      const divisionsMap = map.get(bodegaId)
      if (divisionsMap.has(divisionId)) return
      divisionsMap.set(divisionId, {
        ...division,
        id: divisionId,
        bodega: { ...bodega, id: bodegaId },
      })
    })

    const grouped = new Map()
    map.forEach((divisionsMap, bodegaId) => {
      grouped.set(
        bodegaId,
        Array.from(divisionsMap.values()).sort((a, b) =>
          String(a?.nombre || '').localeCompare(String(b?.nombre || ''), 'es', { sensitivity: 'base' })
        )
      )
    })
    return grouped
  }, [locationResolverSubdivisions])

  const locationResolverSubdivisionsByDivision = useMemo(() => {
    const map = new Map()
    locationResolverSubdivisions.forEach((subdivision) => {
      const divisionId = String(subdivision?.division?.id || '').trim()
      const subdivisionId = String(subdivision?.id || '').trim()
      if (!divisionId || !subdivisionId) return
      if (!map.has(divisionId)) map.set(divisionId, new Map())
      const subdivisionsMap = map.get(divisionId)
      if (subdivisionsMap.has(subdivisionId)) return
      subdivisionsMap.set(subdivisionId, {
        ...subdivision,
        id: subdivisionId,
      })
    })

    const grouped = new Map()
    map.forEach((subdivisionsMap, divisionId) => {
      grouped.set(
        divisionId,
        Array.from(subdivisionsMap.values()).sort((a, b) =>
          String(a?.nombre || '').localeCompare(String(b?.nombre || ''), 'es', { sensitivity: 'base' })
        )
      )
    })
    return grouped
  }, [locationResolverSubdivisions])

  useEffect(() => {
    if (!preloadedTipoMovimientos.length) return
    setTipoMovimientos((prev) => (prev.length ? prev : preloadedTipoMovimientos))
  }, [preloadedTipoMovimientos])

  useEffect(() => {
    if (!preloadedSubTipos.length) return
    setSubTipos((prev) => (prev.length ? prev : preloadedSubTipos))
  }, [preloadedSubTipos])

  const formatProductoOptionLabel = useCallback(
    (producto) => {
      if (!producto) return ''
      const codigo = String(producto?.codigo || '').trim()
      return codigo || `ID ${producto?.id ?? ''}`
    },
    []
  )

  const searchProducts = useCallback(
    async (query) => {
      const term = String(query ?? '').trim()
      if (!term || !token || !hasProductSourceBranch) {
        setProductOptions([])
        return
      }

      setProductLoading(true)
      try {
        const response = await authFetch(
          `${API_URL}/productos/listado/?search=${encodeURIComponent(term)}&page_size=25`,
          {},
          token
        )
        if (!response.ok) throw new Error('No se pudieron cargar los productos.')

        const payload = await response.json()
        const list = parseApiList(payload)
        list.sort((a, b) => {
          const qa = Number(stockByProduct[String(a.id)] ?? 0)
          const qb = Number(stockByProduct[String(b.id)] ?? 0)
          return (qb > 0 ? 1 : 0) - (qa > 0 ? 1 : 0)
        })
        setProductOptions(list)
      } catch {
        setProductOptions([])
      } finally {
        setProductLoading(false)
      }
    },
    [hasProductSourceBranch, stockByProduct, token]
  )

  const searchClientes = useCallback(
    async (query) => {
      const term = String(query ?? '').trim()
      if (!term || term.length < 2 || !token) {
        setClienteOptions([])
        setClienteLoading(false)
        return
      }

      setClienteLoading(true)
      try {
        const response = await authFetch(
          `${API_URL}/movimientos/movimiento_inventario/buscar-cliente/?q=${encodeURIComponent(term)}&page_size=10`,
          {},
          token
        )
        if (!response.ok) throw new Error('No se pudieron cargar los clientes.')
        const payload = await response.json().catch(() => ({}))
        setClienteOptions(parseApiList(payload))
      } catch {
        setClienteOptions([])
      } finally {
        setClienteLoading(false)
      }
    },
    [token]
  )

  const searchCasasComerciales = useCallback(
    async (query, tipo) => {
      if (!token) return
      setCasaComercialLoading(true)
      try {
        const params = new URLSearchParams()
        params.set('page_size', '10')
        params.set('tipo', tipo)
        if (query) params.set('search', query)
        const response = await authFetch(`${API_URL}/casa-comercial/casas/?${params.toString()}`, {}, token)
        if (!response.ok) throw new Error('No se pudieron cargar las casas comerciales.')
        const payload = await response.json().catch(() => ({}))
        setCasaComercialOptions(parseApiList(payload))
        setCasaComercialLastSearch({ query: query || '', failed: false })
      } catch {
        setCasaComercialOptions([])
        setCasaComercialLastSearch({ query: query || '', failed: true })
      } finally {
        setCasaComercialLoading(false)
      }
    },
    [token]
  )

  const fetchSuggestedDocumentNumber = useCallback(
    async ({ subTipoId, sucursalId, sucursalObjetivoId }) => {
      if (!token) {
        setDocumentStatus(DOCUMENT_STATUS.error)
        return false
      }

      const requestSequence = documentCheckSequenceRef.current + 1
      documentCheckSequenceRef.current = requestSequence
      setDocumentStatus(DOCUMENT_STATUS.checking)

      const params = new URLSearchParams({
        sub_tipo_movimiento_id: String(subTipoId || '').trim(),
        sucursal_id: String(sucursalId || '').trim(),
      })
      const objectiveId = String(sucursalObjetivoId || '').trim()
      if (objectiveId) params.set('sucursal_objetivo_id', objectiveId)

      try {
        const response = await authFetch(
          `${API_URL}/movimientos/movimiento_inventario/siguiente-documento-entrada/?${params.toString()}`,
          {},
          token
        )
        const payload = await response.json().catch(() => ({}))
        if (requestSequence !== documentCheckSequenceRef.current) return false
        if (!response.ok) {
          setDocumentStatus(DOCUMENT_STATUS.error)
          return false
        }

        const generated = String(payload?.no_documento || '').trim()
        if (!generated) {
          setDocumentStatus(DOCUMENT_STATUS.error)
          return false
        }

        setFormData((prev) => (
          prev.no_documento === generated
            ? prev
            : { ...prev, no_documento: generated }
        ))
        setDocumentStatus(DOCUMENT_STATUS.available)
        return true
      } catch {
        if (requestSequence === documentCheckSequenceRef.current) {
          setDocumentStatus(DOCUMENT_STATUS.error)
        }
        return false
      }
    },
    [token]
  )

  useEffect(() => {
    if (!open || !formData.subTipoId || !defaultEstadoMovimientoId) return
    setFormData((prev) =>
      prev.estadoId === defaultEstadoMovimientoId ? prev : { ...prev, estadoId: defaultEstadoMovimientoId }
    )
  }, [defaultEstadoMovimientoId, formData.subTipoId, open])

  useEffect(() => {
    if (!formData.subTipoId) return
    setFormData((prev) => {
      let changed = false
      const next = { ...prev }

      if (!isTraslado && next.sucursalObjetivoId) {
        next.sucursalObjetivoId = ''
        changed = true
      }
      if (!isVenta && next.cliente) {
        next.cliente = ''
        changed = true
      }
      if (!isVenta && next.descuento) {
        next.descuento = ''
        changed = true
      }
      if (!isDevolucion && !next.funcional) {
        next.funcional = true
        changed = true
      }
      if (!isDevolucion && !isCompraEntrada && next.factura_referencia) {
        next.factura_referencia = ''
        changed = true
      }

      return changed ? next : prev
    })
  }, [formData.subTipoId, isCompraEntrada, isDevolucion, isTraslado, isVenta])

  useEffect(() => {
    if (!isCompraEntrada) setFacturaError(false)
  }, [isCompraEntrada])

  useEffect(() => {
    if (!formData.subTipoId) {
      setClienteMode(CLIENT_MODE_EXISTING)
      setActiveTab('general')
    }
  }, [formData.subTipoId])

  useEffect(() => {
    if (isVenta) return
    if (clienteSearchTimerRef.current) {
      clearTimeout(clienteSearchTimerRef.current)
      clienteSearchTimerRef.current = null
    }
    setClienteMode(CLIENT_MODE_EXISTING)
    setActiveTab('general')
    setSelectedCliente(null)
    setClienteForm(initialClienteForm)
    setShowClienteDropdown(false)
    setClienteQuery('')
    setClienteOptions([])
    setClienteLoading(false)
  }, [isVenta])

  useEffect(() => {
    if (!isTraslado && activeTab === 'recordatorio') {
      setActiveTab('general')
    }
  }, [activeTab, isTraslado])

  useEffect(() => {
    if (!reminderUsersError) return
    notifyError(reminderUsersError)
  }, [notifyError, reminderUsersError])

  useEffect(() => {
    setSelectedReminderUserIds((prev) => {
      if (!prev.length) return prev
      const validIds = new Set(selectableReminderUsers.map((userItem) => normalizeId(userItem.id)).filter(Boolean))
      const filtered = prev.filter((id) => validIds.has(normalizeId(id)))
      return filtered.length === prev.length ? prev : filtered
    })
  }, [selectableReminderUsers])

  const fetchCatalogs = useCallback(async () => {
    if (!token) return
    setCatalogsLoading(true)
    try {
      const [
        branchesRes,
        providerBranchesRes,
        tiposRes,
        subTiposRes,
        estadosRes,
        productosRes,
        estadosProductoRes,
      ] = await Promise.all([
        authFetch(`${API_URL}/inventario/sucursales/?modulo=${soloPedidoRapido ? 'inventario' : 'movimientos_entradas'}&page_size=500`, {}, token),
        authFetch(`${API_URL}/movimientos/movimiento_inventario/sucursales-traslado-proveedoras/`, {}, token),
        authFetch(`${API_URL}/tipos/tipos-movimiento/`, {}, token),
        authFetch(`${API_URL}/tipos/subtipos-movimiento/`, {}, token),
        authFetch(`${API_URL}/tipos/estados-movimiento/`, {}, token),
        authFetch(`${API_URL}/productos/listado/`, {}, token),
        authFetch(`${API_URL}/tipos/estados-producto/`, {}, token),
      ])

      if (!branchesRes.ok) throw new Error('No se pudieron cargar las sucursales.')
      if (!tiposRes.ok) throw new Error('No se pudieron cargar los tipos de movimiento.')
      if (!subTiposRes.ok) throw new Error('No se pudieron cargar los tipos de entrada.')
      if (!estadosRes.ok) throw new Error('No se pudieron cargar los estados de movimiento.')
      if (!productosRes.ok) throw new Error('No se pudieron cargar los productos.')
      if (!estadosProductoRes.ok) throw new Error('No se pudieron cargar los estados de producto.')

      const [
        branchesData,
        providerBranchesData,
        tiposData,
        subTiposData,
        estadosData,
        productosData,
        estadosProductoData,
      ] = await Promise.all([
        branchesRes.json(),
        providerBranchesRes.ok ? providerBranchesRes.json().catch(() => null) : Promise.resolve(null),
        tiposRes.json(),
        subTiposRes.json(),
        estadosRes.json(),
        productosRes.json(),
        estadosProductoRes.json(),
      ])

      const entradasBranches = parseApiList(branchesData)
      const trasladoProviderBranches = parseApiList(providerBranchesData)

      setBranches(entradasBranches)
      setProviderBranches(trasladoProviderBranches.length ? trasladoProviderBranches : entradasBranches)
      setTipoMovimientos(parseApiList(tiposData))
      setSubTipos(parseApiList(subTiposData))
      setEstados(parseApiList(estadosData))
      setProductos(parseApiList(productosData))
      setEstadosProducto(parseApiList(estadosProductoData))
      setCatalogsLoaded(true)

      const configRes = await authFetch(`${API_URL}/configuracion/sistema/`, {}, token)
      if (configRes.ok) {
        const configData = await configRes.json().catch(() => ({}))
        const parsedIva = parseNumber(configData?.iva_rate)
        if (parsedIva !== null && parsedIva >= 0) {
          setFormData((prev) => ({ ...prev, iva_rate: String(parsedIva) }))
        }
      }
    } catch (err) {
      notifyError(err?.message || 'Ocurrió un error al cargar los catálogos.')
    } finally {
      setCatalogsLoading(false)
    }
  }, [notifyError, token])

  const fetchReminderUsers = useCallback(async () => {
    if (!token) {
      setReminderUsers([])
      setReminderUsersLoading(false)
      setReminderUsersError('')
      return
    }

    setReminderUsersLoading(true)
    setReminderUsersError('')

    const ensureCurrentCreator = (list) => {
      if (!currentCreatorId) return list
      if (list.some((userItem) => normalizeId(userItem.id) === currentCreatorId)) return list

      return [
        {
          id: currentCreatorId,
          name: currentCreatorName || 'Usuario',
          email: currentCreatorEmail,
          isAdmin: isCurrentUserAdmin,
          moduleScopes: normalizeModuleScopes(currentUser?.sucursales_por_modulo),
          moduleScopeActions: normalizeModuleScopeActions(currentUser?.sucursales_por_modulo),
        },
        ...list,
      ]
    }

    try {
      const rows = []
      let url = `${API_URL}/usuarios/listado/destinatarios/?page_size=200`

      while (url) {
        const response = await authFetch(url, {}, token)
        if (!response.ok) {
          throw new Error('No se pudo cargar la lista de usuarios para recordatorios.')
        }

        const payload = await response.json().catch(() => ({}))
        if (Array.isArray(payload)) {
          rows.push(...payload)
          url = null
        } else {
          const pageResults = Array.isArray(payload?.results) ? payload.results : []
          rows.push(...pageResults)
          url = payload?.next || null
        }
      }

      const seenIds = new Set()
      const normalizedUsers = []
      rows.forEach((item) => {
        const userId = normalizeId(extractUserId(item))
        if (!userId || seenIds.has(userId)) return
        seenIds.add(userId)

        normalizedUsers.push({
          id: userId,
          name: formatCurrentUserName(item),
          email: String(item?.correo || item?.email || '').trim(),
          isAdmin: Boolean(item?.es_administrador),
          moduleScopes: normalizeModuleScopes(item?.sucursales_por_modulo),
          moduleScopeActions: normalizeModuleScopeActions(item?.sucursales_por_modulo),
        })
      })

      const withCreator = ensureCurrentCreator(normalizedUsers).sort((a, b) =>
        String(a?.name || '').localeCompare(String(b?.name || ''), 'es', { sensitivity: 'base' })
      )
      setReminderUsers(withCreator)
    } catch (err) {
      setReminderUsersError(err?.message || 'No se pudieron cargar los usuarios para recordatorios.')
      setReminderUsers(ensureCurrentCreator([]))
    } finally {
      setReminderUsersLoading(false)
    }
  }, [
    currentCreatorEmail,
    currentCreatorId,
    currentCreatorName,
    currentUser,
    isCurrentUserAdmin,
    token,
  ])

  const fetchStockByBranch = useCallback(
    async (sucursalId) => {
      if (!token || !sucursalId) {
        setStockByProduct({})
        setStockLoadFailed(false)
        return
      }
      setStockLoading(true)
      setStockLoadFailed(false)
      try {
        const response = await authFetch(
          `${API_URL}/movimientos/movimiento_inventario/stock-sucursal-global/?sucursal_id=${encodeURIComponent(sucursalId)}`,
          {},
          token
        )
        if (!response.ok) {
          setStockByProduct({})
          setStockLoadFailed(true)
          return
        }
        const payload = await response.json().catch(() => [])
        const map = {}
        const rows = parseApiList(payload)
        rows.forEach((row) => {
          const productId = String(row?.producto_id || '').trim()
          if (!productId) return
          const qty = Number(row?.cantidad_disponible)
          map[productId] = Number.isFinite(qty) && qty > 0 ? qty : 0
        })
        setStockByProduct(map)
      } catch {
        setStockByProduct({})
        setStockLoadFailed(true)
      } finally {
        setStockLoading(false)
      }
    },
    [token]
  )

  const fetchSubdivisionsForLocationResolver = useCallback(
    async (sucursalId) => {
      if (!token || !sucursalId) return []
      // 500 se quedaba corto en sucursales grandes (hasta 775 subdivisiones
      // hoy); 2000 deja margen holgado. La busqueda en servidor de mas
      // abajo (searchSubdivisionsForLocationResolver) sigue como respaldo
      // para cuando el catalogo crezca mas alla de esto.
      const response = await authFetch(
        `${API_URL}/inventario/subdivisiones/?page_size=2000&sucursal_id=${encodeURIComponent(
          sucursalId
        )}&modulo=movimientos_entradas`,
        {},
        token
      )
      if (!response.ok) {
        throw new Error('No se pudieron cargar las ubicaciones de la sucursal.')
      }
      const data = await response.json().catch(() => ({}))
      return parseApiList(data)
    },
    [token]
  )

  // El fetch de arriba trae solo las primeras 500 subdivisiones de la
  // sucursal (para que abrir el modal sea rapido). Si lo que el usuario
  // busca no esta en ese lote (sucursales con miles de ubicaciones), el
  // filtro local nunca lo iba a encontrar por mas que el texto fuera
  // identico. Esto busca en el servidor y mezcla lo que encuentra al
  // set local, asi el filtro de siempre despues si lo ve.
  const searchSubdivisionsForLocationResolver = useCallback(
    async (sucursalId, query, { bodegaId, divisionId } = {}) => {
      const normalizedSucursalId = String(sucursalId || '').trim()
      const term = String(query || '').trim()
      if (!token || !normalizedSucursalId || term.length < 2) return []
      try {
        const params = new URLSearchParams({
          page_size: '50',
          sucursal_id: normalizedSucursalId,
          modulo: 'movimientos_entradas',
          search: term,
        })
        // Acota la busqueda a lo ya elegido en los pasos anteriores (bodega
        // y/o division), asi no trae coincidencias de otra bodega que por
        // casualidad tenga un nombre parecido.
        if (bodegaId) params.set('bodega_id', bodegaId)
        if (divisionId) params.set('division_id', divisionId)
        const response = await authFetch(
          `${API_URL}/inventario/subdivisiones/?${params.toString()}`,
          {},
          token
        )
        if (!response.ok) return []
        const data = await response.json().catch(() => ({}))
        return parseApiList(data)
      } catch {
        return []
      }
    },
    [token]
  )

  const checkMissingLocationsByProduct = useCallback(
    async (sucursalId, detailRows) => {
      const uniqueProductRows = []
      const seenProductIds = new Set()

      ;(Array.isArray(detailRows) ? detailRows : []).forEach((detail) => {
        const productId = String(detail?.productoId || '').trim()
        if (!productId || seenProductIds.has(productId)) return
        seenProductIds.add(productId)
        uniqueProductRows.push({
          productoId: productId,
          productoCodigo: String(detail?.productoCodigo || '').trim(),
          productoNombre: String(detail?.productoNombre || '').trim(),
        })
      })

      if (!uniqueProductRows.length) return []

      const productIdsParam = uniqueProductRows.map((item) => item.productoId).join(',')
      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/ubicaciones-productos-sucursal/?sucursal_id=${encodeURIComponent(
          sucursalId
        )}&producto_ids=${encodeURIComponent(productIdsParam)}`,
        {},
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(
          resolveApiErrorMessage(
            payload,
            'No se pudo validar si los productos tienen ubicaciones en la sucursal.'
          )
        )
      }

      const productsWithLocation = new Set(
        (Array.isArray(payload?.producto_ids_con_ubicacion) ? payload.producto_ids_con_ubicacion : [])
          .map((productId) => String(productId || '').trim())
          .filter(Boolean)
      )

      return uniqueProductRows.filter(
        (item) => !productsWithLocation.has(String(item.productoId || '').trim())
      )
    },
    [token]
  )

  const openLocationResolverForProducts = useCallback(
    async (missingProducts, sucursalId) => {
      const normalizedBranchId = String(sucursalId || '').trim()
      if (!normalizedBranchId || !missingProducts.length) return

      setLocationResolverLoading(true)
      setLocationResolverError('')
      setLocationDropdownProductId('')
      setLocationDropdownField('')
      setLocationQuery('')
      setLocationDebouncedQuery('')

      try {
        const subdivisions = await fetchSubdivisionsForLocationResolver(normalizedBranchId)
        if (!subdivisions.length) {
          // Aviso persistente junto al pie del formulario (ver noLocationsBlocker).
          setNoLocationsBranchId(normalizedBranchId)
          return
        }
        setNoLocationsBranchId('')

        const missingIds = new Set(
          missingProducts.map((item) => String(item?.productoId || '').trim()).filter(Boolean)
        )
        const subdivisionPathById = new Map()
        const divisionIdsByBodega = new Map()
        const subdivisionIdsByDivision = new Map()
        subdivisions.forEach((subdivision) => {
          const subdivisionId = String(subdivision?.id || '').trim()
          const division = subdivision?.division
          const divisionId = String(division?.id || '').trim()
          const bodega = division?.bodega
          const bodegaId = String(bodega?.id || '').trim()
          if (!subdivisionId || !divisionId || !bodegaId) return

          subdivisionPathById.set(subdivisionId, {
            subdivisionId,
            divisionId,
            bodegaId,
          })

          if (!divisionIdsByBodega.has(bodegaId)) divisionIdsByBodega.set(bodegaId, new Set())
          divisionIdsByBodega.get(bodegaId).add(divisionId)

          if (!subdivisionIdsByDivision.has(divisionId)) subdivisionIdsByDivision.set(divisionId, new Set())
          subdivisionIdsByDivision.get(divisionId).add(subdivisionId)
        })

        setLocationResolverSubdivisions(subdivisions)
        setMissingLocationProducts(missingProducts)
        setLocationAssignmentsByProduct((prev) => {
          const next = {}
          missingIds.forEach((productId) => {
            const normalizedCurrent = normalizeLocationAssignment(prev?.[productId])
            if (normalizedCurrent.especial) {
              next[productId] = { ...createEmptyLocationAssignment(), especial: normalizedCurrent.especial }
              return
            }
            const subdivisionPath = normalizedCurrent.subdivisionId
              ? subdivisionPathById.get(normalizedCurrent.subdivisionId) || null
              : null

            let bodegaId = normalizedCurrent.bodegaId
            let divisionId = normalizedCurrent.divisionId
            let subdivisionId = normalizedCurrent.subdivisionId

            if (subdivisionPath) {
              bodegaId = subdivisionPath.bodegaId
              divisionId = subdivisionPath.divisionId
              subdivisionId = subdivisionPath.subdivisionId
            }

            const validDivisionIds = bodegaId ? divisionIdsByBodega.get(bodegaId) : null
            if (!bodegaId || !validDivisionIds) {
              next[productId] = createEmptyLocationAssignment()
              return
            }

            if (!divisionId || !validDivisionIds.has(divisionId)) {
              next[productId] = {
                bodegaId,
                divisionId: '',
                subdivisionId: '',
              }
              return
            }

            const validSubdivisionIds = subdivisionIdsByDivision.get(divisionId)
            if (!subdivisionId || !validSubdivisionIds?.has(subdivisionId)) {
              next[productId] = {
                bodegaId,
                divisionId,
                subdivisionId: '',
              }
              return
            }

            next[productId] = {
              bodegaId,
              divisionId,
              subdivisionId,
            }
          })
          return next
        })
        setShowLocationResolver(true)
      } catch (err) {
        notifyError(
          err?.message ||
            'No se pudieron cargar las ubicaciones de la sucursal para completar la entrada.'
        )
      } finally {
        setLocationResolverLoading(false)
      }
    },
    [fetchSubdivisionsForLocationResolver, notifyError]
  )

  const closeLocationResolver = useCallback(() => {
    if (locationResolverSubmitting) return
    setShowLocationResolver(false)
    setLocationResolverError('')
    setLocationInfoHover(null)
    setLocationDropdownProductId('')
    setLocationDropdownField('')
    setLocationDropdownMaxHeight(null)
    setLocationQuery('')
    setLocationDebouncedQuery('')
  }, [locationResolverSubmitting])

  useEffect(() => {
    if (!open) return
    if (clienteSearchTimerRef.current) {
      clearTimeout(clienteSearchTimerRef.current)
      clienteSearchTimerRef.current = null
    }
    if (documentCheckTimerRef.current) {
      clearTimeout(documentCheckTimerRef.current)
      documentCheckTimerRef.current = null
    }
    documentCheckSequenceRef.current = 0
    setFormData({
      ...initialForm,
      fecha: todayISO(),
      sucursalId: normalizedPrefilledSucursalId,
    })
    setDetails([])
    setDetailDraft(initialDetail)
    setDetailError('')
    setDetailFieldErrors({})
    setShowProductDropdown(false)
    setProductDropdownMaxHeight(null)
    setProductQuery('')
    setProductOptions([])
    setProductLoading(false)
    setClienteMode(CLIENT_MODE_EXISTING)
    setActiveTab('general')
    setSelectedCliente(null)
    setClienteForm(initialClienteForm)
    setShowClienteDropdown(false)
    setClienteQuery('')
    setClienteOptions([])
    setClienteLoading(false)
    setStockByProduct({})
    setStockLoadFailed(false)
    setShowLocationResolver(false)
    setLocationResolverLoading(false)
    setLocationResolverSubmitting(false)
    setLocationResolverError('')
    setNoLocationsBranchId('')
    setCheckingLocationCoverage(false)
    setMissingLocationProducts([])
    setLocationResolverSubdivisions([])
    setLocationAssignmentsByProduct({})
    setLocationDropdownProductId('')
    setLocationDropdownField('')
    setLocationDropdownMaxHeight(null)
    setLocationQuery('')
    setLocationDebouncedQuery('')
    setReminderUsers([])
    setReminderUsersLoading(false)
    setReminderUsersError('')
    setSelectedReminderUserIds([])
    setDocumentStatus(DOCUMENT_STATUS.invalid)
    setIsMaximized(false)
    setIsResizingModal(false)
    modalRestoreRef.current = null
    setError('')
    setSelectedCasaComercial(null)
    setCasaComercialDraft(null)
    setCasaComercialQuery('')
    setCasaComercialOptions([])
    setCasaComercialLastSearch(null)
    setCasaComercialLoading(false)
    setShowCasaComercialDropdown(false)
    fetchCatalogs()
    fetchReminderUsers()
  }, [fetchCatalogs, fetchReminderUsers, normalizedPrefilledSucursalId, open])

  useEffect(() => {
    if (!open) {
      setCatalogsLoading(false)
      setLiveUserScopes(null)
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      appliedPrefillTransferKeyRef.current = ''
      return
    }

    const request = prefilledTransferRequest
    const requestKey = String(request?.requestKey || '').trim()
    if (!requestKey) return
    if (appliedPrefillTransferKeyRef.current === requestKey) return

    const preview = request?.previewData
    if (!preview || typeof preview !== 'object') return

    const trasladoSubTipo = (subTiposEntrada.length ? subTiposEntrada : subTipos).find(
      (item) => normalizeValue(item?.nombre).includes('trasl')
    )
    if (!trasladoSubTipo?.id) return

    const solicitanteId = String(
      preview?.sucursal_solicitante_id || preview?.sucursalId || normalizedPrefilledSucursalId || ''
    ).trim()
    const proveedoraId = String(
      preview?.sucursal_proveedora_id || preview?.sucursalObjetivoId || ''
    ).trim()

    const prefilledDetalles = (Array.isArray(preview?.detalles) ? preview.detalles : [])
      .map((detalle, index) => {
        const productoId = String(detalle?.producto_id || detalle?.productoId || '').trim()
        if (!productoId) return null

        const cantidad = parseIntValue(detalle?.cantidad)
        const valor = parseNumber(detalle?.valor)
        const safeCantidad = Number.isFinite(cantidad) && cantidad > 0 ? cantidad : 0
        const safeValor = Number.isFinite(valor) && valor >= 0 ? valor : 0
        const valorTotalRaw = parseNumber(detalle?.valor_total)
        const valorTotal = Number.isFinite(valorTotalRaw) ? valorTotalRaw : safeCantidad * safeValor

        return {
          uid: `prefill-${requestKey}-${index}`,
          productoId,
          productoCodigo: String(detalle?.producto_codigo || detalle?.productoCodigo || '').trim(),
          productoNombre: String(detalle?.producto_nombre || detalle?.productoNombre || '').trim(),
          estadoProductoId: '',
          estadoProductoNombre: '',
          cantidad: safeCantidad,
          valor: safeValor,
          valor_total: valorTotal,
          importante: Boolean(detalle?.importante),
        }
      })
      .filter(Boolean)

    setFormData((prev) => ({
      ...prev,
      sucursalId: solicitanteId || prev.sucursalId,
      subTipoId: String(trasladoSubTipo.id),
      estadoId: '',
      fecha: todayISO(),
      no_documento: '',
      descripcion: String(preview?.descripcion || '').trim(),
      funcional: true,
      sucursalObjetivoId: proveedoraId,
      cliente: '',
      descuento: '',
      factura_referencia: '',
    }))
    setDetails(prefilledDetalles)
    setDetailDraft(initialDetail)
    setDetailError('')
    setActiveTab('general')
    setShowProductDropdown(false)
    setProductQuery('')
    setProductOptions([])
    setDocumentStatus(DOCUMENT_STATUS.invalid)
    appliedPrefillTransferKeyRef.current = requestKey
  }, [
    normalizedPrefilledSucursalId,
    open,
    prefilledTransferRequest,
    subTipos,
    subTiposEntrada,
  ])

  // Compra local desde Reposicion: sucursal, tipo, proveedor y productos con
  // su cantidad, costo y PVP ya puestos. El usuario revisa, edita y decide si
  // Traslado nuevo desde Inventario: tipo traslado, la sucursal que envia y
  // el producto ya agregado (cantidad 1, se cambia aqui).
  useEffect(() => {
    if (!open) {
      appliedPrefillTrasladoKeyRef.current = ''
      return
    }
    const request = prefilledNuevoTraslado
    const requestKey = String(request?.requestKey || '').trim()
    if (!requestKey || appliedPrefillTrasladoKeyRef.current === requestKey) return
    const trasladoSubTipo = (subTiposEntrada.length ? subTiposEntrada : subTipos).find(
      (item) => normalizeValue(item?.nombre).includes('trasl')
    )
    if (!trasladoSubTipo?.id || !branches.length) return
    appliedPrefillTrasladoKeyRef.current = requestKey

    const sucursalId = String(request?.sucursalId || normalizedPrefilledSucursalId || '').trim()
    const proveedoraId = String(request?.sucursalProveedoraId || '').trim()
    // Solo llega aqui quien tiene el permiso de pedidos rapidos: eso ya
    // autoriza el pedido (no hace falta el tipo "Traslados" de Entradas).
    setPedidoRapido(true)
    setFormData((prev) => ({
      ...prev,
      sucursalId: sucursalId || prev.sucursalId,
      subTipoId: String(trasladoSubTipo.id),
      sucursalObjetivoId: proveedoraId && proveedoraId !== sucursalId ? proveedoraId : '',
      fecha: todayISO(),
    }))
    setActiveTab('general')

    const productoId = String(request?.producto?.id || '').trim()
    if (!productoId) return
    ;(async () => {
      try {
        const response = await authFetch(`${API_URL}/productos/listado/${encodeURIComponent(productoId)}/?include_inventory_context=0`, {}, token)
        if (!response.ok) throw new Error('No se pudo cargar el producto para el traslado.')
        const producto = await response.json().catch(() => null)
        if (!producto?.id || appliedPrefillTrasladoKeyRef.current !== requestKey) return
        setProductos((prev) => (prev.some((item) => String(item.id) === String(producto.id)) ? prev : [...prev, producto]))
        const cantidadPedida = Math.max(1, Math.floor(Number(request?.cantidad) || 1))
        setDetails((prev) => (prev.some((item) => String(item.productoId) === String(producto.id))
          ? prev.map((item) => (request?.cantidad && String(item.productoId) === String(producto.id)
            ? { ...item, cantidad: Number(item.cantidad || 0) + cantidadPedida, valor_total: (Number(item.cantidad || 0) + cantidadPedida) * (Number(item.valor) || 0) }
            : item))
          : [...prev, buildDetailRowFromProduct(producto, cantidadPedida, { estadoProductoId: '', estadoProductoNombre: '', isCompraEntrada: false })]))
      } catch (err) {
        notifyError(err?.message || 'No se pudo cargar el producto para el traslado.')
      }
    })()
  }, [
    branches.length,
    entradaSubTipoOptions,
    normalizedPrefilledSucursalId,
    notifyError,
    open,
    prefilledNuevoTraslado,
    subTipos,
    subTiposEntrada,
    token,
  ])

  useEffect(() => {
    if (open) return
    setPedidoRapido(false)
    setPedidoGuardado(null)
    pedidoGuardadoKeyRef.current = ''
  }, [open])

  // Pedido rapido: al tener la sucursal que pide y la proveedora, si ya hay un
  // pedido guardado entre ellas se abre ese (sus productos + el nuevo).
  useEffect(() => {
    if (!open || !pedidoRapido) return
    const solicitanteId = String(formData.sucursalId || '').trim()
    const proveedoraId = String(formData.sucursalObjetivoId || '').trim()
    const key = solicitanteId && proveedoraId && solicitanteId !== proveedoraId ? `${solicitanteId}-${proveedoraId}` : ''
    if (pedidoGuardadoKeyRef.current === key) return
    pedidoGuardadoKeyRef.current = key
    if (!key) {
      setPedidoGuardado(null)
      setDetails((prev) => prev.filter((detail) => !detail.deGuardado))
      return
    }
    ;(async () => {
      let pedido = null
      try {
        const response = await authFetch(
          `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/pedido-guardado/?sucursal_solicitante_id=${encodeURIComponent(solicitanteId)}&sucursal_proveedora_id=${encodeURIComponent(proveedoraId)}`,
          {},
          token
        )
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(resolveApiErrorMessage(data, 'No se pudo revisar si ya hay un pedido guardado.'))
        pedido = data?.pedido || null
      } catch (err) {
        notifyError(err?.message || 'No se pudo revisar si ya hay un pedido guardado.')
      }
      if (pedidoGuardadoKeyRef.current !== key) return
      setPedidoGuardado(pedido ? { id: pedido.id, noDocumento: String(pedido.no_documento || '').trim() } : null)
      if (pedido?.tipo_envio) {
        setFormData((prev) => (prev.tipo_envio ? prev : { ...prev, tipo_envio: pedido.tipo_envio }))
      }
      setDetails((prev) => {
        const nuevos = prev.filter((detail) => !detail.deGuardado)
        if (!pedido) return nuevos
        const anteriores = (Array.isArray(pedido.detalles) ? pedido.detalles : [])
          .map((detalle, index) => {
            const productoId = String(detalle?.producto_id ?? '').trim()
            if (!productoId) return null
            const cantidad = parseIntValue(detalle?.cantidad)
            const valor = parseNumber(detalle?.valor)
            const safeCantidad = Number.isFinite(cantidad) && cantidad > 0 ? cantidad : 0
            const safeValor = Number.isFinite(valor) && valor >= 0 ? valor : 0
            return {
              uid: `guardado-${pedido.id}-${detalle?.id ?? index}`,
              deGuardado: true,
              productoId,
              productoCodigo: String(detalle?.producto_codigo || '').trim(),
              productoNombre: String(detalle?.producto_nombre || '').trim(),
              estadoProductoId: '',
              estadoProductoNombre: '',
              cantidad: safeCantidad,
              valor: safeValor,
              valor_total: safeCantidad * safeValor,
              importante: Boolean(detalle?.importante),
            }
          })
          .filter(Boolean)
        const idsAnteriores = new Set(anteriores.map((detail) => detail.productoId))
        // Si el producto ya estaba en el pedido, queda su fila (con su cantidad).
        return [...anteriores, ...nuevos.filter((detail) => !idsAnteriores.has(String(detail.productoId)))]
      })
      if (pedido?.descripcion) {
        setFormData((prev) => (String(prev.descripcion || '').trim() ? prev : { ...prev, descripcion: String(pedido.descripcion) }))
      }
    })()
  }, [formData.sucursalId, formData.sucursalObjetivoId, notifyError, open, pedidoRapido, token])

  // la guarda (no se crea nada aqui).
  useEffect(() => {
    if (!open) {
      appliedPrefillCompraKeyRef.current = ''
      return
    }
    const request = prefilledCompraLocal
    const requestKey = String(request?.requestKey || '').trim()
    if (!requestKey || appliedPrefillCompraKeyRef.current === requestKey) return
    const compraSubTipo = (subTiposEntrada.length ? subTiposEntrada : subTipos).find(
      (item) => normalizeValue(item?.nombre).includes('compra')
    )
    if (!compraSubTipo?.id || !defaultEstadoProductoId || !branches.length) return
    appliedPrefillCompraKeyRef.current = requestKey

    const sucursalId = String(request?.sucursalId || normalizedPrefilledSucursalId || '').trim()
    const compraOption = entradaSubTipoOptions.find((option) => option.value === String(compraSubTipo.id))
    setFormData((prev) => ({
      ...prev,
      sucursalId: sucursalId || prev.sucursalId,
      subTipoId: compraOption?.blocked ? '' : String(compraSubTipo.id),
      fecha: todayISO(),
    }))
    if (compraOption?.blocked) {
      notifyError(compraOption.blockedReason || 'No tienes permiso para crear compras locales en esta sucursal.')
      return
    }
    const casa = request?.casa
    if (casa?.id) {
      const casaValue = { id: casa.id, nombre: casa.nombre || '', codigo: casa.codigo || '' }
      setCasaComercialDraft(casaValue)
      setSelectedCasaComercial(casaValue)
    }
    setActiveTab('general')

    const items = (Array.isArray(request?.items) ? request.items : []).filter((item) => item?.codigo)
    if (!items.length) return
    const estadoProducto = estadosProducto.find((item) => String(item.id) === String(defaultEstadoProductoId))
    ;(async () => {
      try {
        const found = new Map()
        for (let start = 0; start < items.length; start += 300) {
          const chunk = items.slice(start, start + 300)
          const params = new URLSearchParams({ page_size: '300', codigos: chunk.map((item) => item.codigo).join(',') })
          const response = await authFetch(`${API_URL}/productos/listado/?${params.toString()}`, {}, token)
          if (!response.ok) throw new Error('No se pudieron cargar los productos de la compra local.')
          parseApiList(await response.json().catch(() => ({}))).forEach((producto) => {
            found.set(String(producto.id), producto)
          })
        }
        if (appliedPrefillCompraKeyRef.current !== requestKey) return
        const rows = items
          .map((item) => {
            const producto = found.get(String(item.producto_id))
            if (!producto) return null
            return buildDetailRowFromProduct(producto, Math.max(1, Number(item.cantidad) || 1), {
              estadoProductoId: String(defaultEstadoProductoId),
              estadoProductoNombre: estadoProducto?.nombre ?? '',
              isCompraEntrada: true,
            })
          })
          .filter(Boolean)
        setProductos((prev) => {
          const known = new Set(prev.map((item) => String(item.id)))
          return [...prev, ...[...found.values()].filter((item) => !known.has(String(item.id)))]
        })
        setDetails(rows)
        const missing = items.length - rows.length
        if (missing > 0) notifyError(`${missing} producto(s) de la sugerencia ya no existen y no se agregaron.`)
      } catch (err) {
        notifyError(err?.message || 'No se pudieron cargar los productos de la compra local.')
      }
    })()
  }, [
    branches.length,
    defaultEstadoProductoId,
    entradaSubTipoOptions,
    estadosProducto,
    normalizedPrefilledSucursalId,
    notifyError,
    open,
    prefilledCompraLocal,
    subTipos,
    subTiposEntrada,
    token,
  ])

  useEffect(() => {
    if (!open) return
    if (!normalizedPrefilledSucursalId) return
    setFormData((prev) => {
      if (String(prev.sucursalId || '').trim()) return prev
      return { ...prev, sucursalId: normalizedPrefilledSucursalId }
    })
  }, [normalizedPrefilledSucursalId, open])

  useEffect(() => {
    if (!open) return
    if (!isSucursalPrincipalLocked) return
    setFormData((prev) => {
      if (String(prev.sucursalId || '').trim() === normalizedPrefilledSucursalId) return prev
      const next = { ...prev, sucursalId: normalizedPrefilledSucursalId }
      if (String(next.sucursalObjetivoId || '').trim() === normalizedPrefilledSucursalId) {
        next.sucursalObjetivoId = ''
      }
      return next
    })
  }, [isSucursalPrincipalLocked, normalizedPrefilledSucursalId, open])

  useEffect(
    () => () => {
      if (clienteSearchTimerRef.current) {
        clearTimeout(clienteSearchTimerRef.current)
      }
      if (documentCheckTimerRef.current) {
        clearTimeout(documentCheckTimerRef.current)
      }
    },
    []
  )

  const updateProductDropdownPlacement = useCallback(() => {
    if (!showProductDropdown || !productDropdownTriggerRef.current) return
    const triggerRect = productDropdownTriggerRef.current.getBoundingClientRect()
    const spacing = 10
    const availableAbove = Math.max(
      Math.floor(triggerRect.top - VIEWPORT_PADDING - spacing),
      0
    )
    const nextMaxHeight = Math.max(140, Math.min(320, availableAbove))
    setProductDropdownMaxHeight((prev) => (prev === nextMaxHeight ? prev : nextMaxHeight))
    setProductDropdownStyle({
      left: triggerRect.left,
      bottom: Math.max(window.innerHeight - triggerRect.top + spacing, VIEWPORT_PADDING),
      maxHeight: nextMaxHeight,
    })
  }, [showProductDropdown])

  const updateClienteDropdownPosition = useCallback(() => {
    if (!clienteDropdownTriggerRef.current) return
    const rect = clienteDropdownTriggerRef.current.getBoundingClientRect()
    setClienteDropdownStyle({
      position: 'fixed',
      top: rect.bottom + 4,
      left: rect.left,
      width: rect.width,
      zIndex: 9999,
    })
  }, [])

  const updateCasaComercialDropdownPosition = useCallback(() => {
    if (!casaComercialDropdownRef.current) return
    const rect = casaComercialDropdownRef.current.getBoundingClientRect()
    setCasaComercialDropdownStyle({
      position: 'fixed',
      top: rect.bottom + 4,
      left: rect.left,
      width: rect.width,
      zIndex: 9999,
    })
  }, [])

  useEffect(() => {
    if (!open || !showCasaComercialDropdown) return undefined
    updateCasaComercialDropdownPosition()
    const handleReposition = () => updateCasaComercialDropdownPosition()
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)
    return () => {
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [open, showCasaComercialDropdown, updateCasaComercialDropdownPosition])

  useEffect(() => {
    if (!open || !showClienteDropdown) return undefined
    updateClienteDropdownPosition()
    const handleReposition = () => updateClienteDropdownPosition()
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)
    return () => {
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [open, showClienteDropdown, updateClienteDropdownPosition])

  const updateLocationDropdownPlacement = useCallback(() => {
    if (!showLocationResolver || !locationDropdownProductId || !locationDropdownField) {
      return
    }
    const trigger = locationTriggerRefs.current[`${locationDropdownProductId}:${locationDropdownField}`]
    if (!trigger) return
    const triggerRect = trigger.getBoundingClientRect()
    const spacing = 6
    const availableAbove = Math.max(Math.floor(triggerRect.top - VIEWPORT_PADDING - spacing), 0)
    const availableBelow = Math.max(
      Math.floor(window.innerHeight - triggerRect.bottom - VIEWPORT_PADDING - spacing),
      0
    )
    // Abre hacia abajo si cabe (antes siempre abria hacia arriba y tapaba el
    // titulo y el texto de la ventana); hacia arriba solo si abajo no hay
    // espacio y arriba hay mas. Se renderiza con un portal a document.body
    // para que no quede detras de las filas siguientes.
    const desired = 260
    const openDown = availableBelow >= Math.min(desired, 180) || availableBelow >= availableAbove
    const nextMaxHeight = Math.max(1, Math.min(320, openDown ? availableBelow : availableAbove))
    setLocationDropdownMaxHeight((prev) => (prev === nextMaxHeight ? prev : nextMaxHeight))
    setLocationDropdownStyle({
      position: 'fixed',
      right: 'auto',
      left: triggerRect.left,
      width: Math.max(triggerRect.width, 220),
      maxHeight: `${nextMaxHeight}px`,
      zIndex: 9999,
      ...(openDown
        ? { top: triggerRect.bottom + spacing, bottom: 'auto' }
        : { top: 'auto', bottom: Math.max(window.innerHeight - triggerRect.top + spacing, VIEWPORT_PADDING) }),
    })
  }, [locationDropdownField, locationDropdownProductId, showLocationResolver])

  useEffect(() => {
    modalSizeRef.current = modalSize
  }, [modalSize])

  useEffect(() => {
    modalPositionRef.current = modalPosition
  }, [modalPosition])

  useEffect(() => {
    if (!open || !showProductDropdown) return
    const term = productQuery.trim()
    if (!term) {
      setProductOptions([])
      return
    }
    const handle = setTimeout(() => {
      searchProducts(term)
    }, 550)
    return () => clearTimeout(handle)
  }, [open, productQuery, searchProducts, showProductDropdown])

  useEffect(() => {
    if (!open || !showLocationResolver || !locationDropdownProductId || !locationDropdownField) {
      setLocationDebouncedQuery('')
      return
    }
    const handle = setTimeout(() => {
      setLocationDebouncedQuery(normalizeValue(locationQuery))
    }, 260)
    return () => clearTimeout(handle)
  }, [locationDropdownField, locationDropdownProductId, locationQuery, open, showLocationResolver])

  useEffect(() => {
    if (!open || !showLocationResolver || !locationDropdownProductId || !locationDropdownField) return undefined
    const term = locationQuery.trim()
    if (term.length < 2 || !formData.sucursalId) return undefined

    const assignment = normalizeLocationAssignment(locationAssignmentsByProduct?.[locationDropdownProductId])
    const scope = {}
    if (locationDropdownField === 'division' && assignment.bodegaId) scope.bodegaId = assignment.bodegaId
    if (locationDropdownField === 'subdivision' && assignment.divisionId) scope.divisionId = assignment.divisionId

    let cancelled = false
    const handle = setTimeout(async () => {
      const results = await searchSubdivisionsForLocationResolver(formData.sucursalId, term, scope)
      if (cancelled || !results.length) return
      setLocationResolverSubdivisions((prev) => {
        const byId = new Map(prev.map((item) => [String(item?.id || '').trim(), item]))
        let changed = false
        results.forEach((item) => {
          const id = String(item?.id || '').trim()
          if (!id || byId.has(id)) return
          byId.set(id, item)
          changed = true
        })
        return changed ? Array.from(byId.values()) : prev
      })
    }, 320)

    return () => {
      cancelled = true
      clearTimeout(handle)
    }
  }, [
    formData.sucursalId,
    locationAssignmentsByProduct,
    locationDropdownField,
    locationDropdownProductId,
    locationQuery,
    open,
    searchSubdivisionsForLocationResolver,
    showLocationResolver,
  ])

  useEffect(() => {
    if (!open || !isVenta || !showClienteDropdown) return
    const term = clienteQuery.trim()
    if (!term || term.length < 2) {
      if (clienteSearchTimerRef.current) {
        clearTimeout(clienteSearchTimerRef.current)
        clienteSearchTimerRef.current = null
      }
      setClienteOptions([])
      setClienteLoading(false)
      return
    }

    if (clienteSearchTimerRef.current) {
      clearTimeout(clienteSearchTimerRef.current)
      clienteSearchTimerRef.current = null
    }

    clienteSearchTimerRef.current = setTimeout(() => {
      searchClientes(term)
    }, 320)

    return () => {
      if (clienteSearchTimerRef.current) {
        clearTimeout(clienteSearchTimerRef.current)
        clienteSearchTimerRef.current = null
      }
    }
  }, [clienteQuery, isVenta, open, searchClientes, showClienteDropdown])

  useEffect(() => {
    if (!open || !isCasaComercialStep) return
    if (casaComercialTimerRef.current) {
      clearTimeout(casaComercialTimerRef.current)
      casaComercialTimerRef.current = null
    }
    casaComercialTimerRef.current = setTimeout(() => {
      searchCasasComerciales(casaComercialQuery.trim(), 'local')
    }, 320)
    return () => {
      if (casaComercialTimerRef.current) {
        clearTimeout(casaComercialTimerRef.current)
        casaComercialTimerRef.current = null
      }
    }
  }, [casaComercialQuery, isCasaComercialStep, open, searchCasasComerciales])

  useEffect(() => {
    if (!open) return

    const subTipoId = String(formData.subTipoId || '').trim()
    const sucursalId = String(formData.sucursalId || '').trim()
    const sucursalObjetivoId = String(formData.sucursalObjetivoId || '').trim()
    const requiresObjective = isTraslado
    const hasRequiredInput = Boolean(
      subTipoId && sucursalId && (!requiresObjective || sucursalObjetivoId)
    )

    if (!hasRequiredInput) {
      setDocumentStatus(DOCUMENT_STATUS.invalid)
      setFormData((prev) => (
        prev.no_documento
          ? { ...prev, no_documento: '' }
          : prev
      ))
      return
    }

    if (documentCheckTimerRef.current) {
      clearTimeout(documentCheckTimerRef.current)
      documentCheckTimerRef.current = null
    }
    setFormData((prev) => (
      prev.no_documento
        ? { ...prev, no_documento: '' }
        : prev
    ))

    documentCheckTimerRef.current = setTimeout(() => {
      fetchSuggestedDocumentNumber({
        subTipoId,
        sucursalId,
        sucursalObjetivoId,
      })
    }, 220)

    return () => {
      if (documentCheckTimerRef.current) {
        clearTimeout(documentCheckTimerRef.current)
        documentCheckTimerRef.current = null
      }
    }
  }, [
    fetchSuggestedDocumentNumber,
    formData.subTipoId,
    formData.sucursalId,
    formData.sucursalObjetivoId,
    isTraslado,
    open,
  ])

  useEffect(() => {
    if (
      !open ||
      (!showProductDropdown && !showClienteDropdown && !showCasaComercialDropdown && !locationDropdownProductId && !locationDropdownField)
    ) {
      return undefined
    }
    const handleClick = (event) => {
      const productTouched =
        (productDropdownRef.current && productDropdownRef.current.contains(event.target)) ||
        (productDropdownPanelRef.current && productDropdownPanelRef.current.contains(event.target))
      if (!productTouched) {
        setShowProductDropdown(false)
      }
      const clienteTouched =
        (clienteDropdownRef.current && clienteDropdownRef.current.contains(event.target)) ||
        (clienteDropdownPanelRef.current && clienteDropdownPanelRef.current.contains(event.target))
      if (!clienteTouched) {
        setShowClienteDropdown(false)
      }
      const casaComercialTouched =
        (casaComercialDropdownRef.current && casaComercialDropdownRef.current.contains(event.target)) ||
        (casaComercialDropdownPanelRef.current && casaComercialDropdownPanelRef.current.contains(event.target))
      if (!casaComercialTouched) {
        setShowCasaComercialDropdown(false)
      }
      const locationTouched =
        (locationDropdownRef.current && locationDropdownRef.current.contains(event.target)) ||
        (locationDropdownPanelRef.current && locationDropdownPanelRef.current.contains(event.target))
      if (!locationTouched) {
        setLocationDropdownProductId('')
        setLocationDropdownField('')
        setLocationDropdownMaxHeight(null)
        setLocationQuery('')
        setLocationDebouncedQuery('')
      }
    }
    window.addEventListener('mousedown', handleClick, true)
    return () => window.removeEventListener('mousedown', handleClick, true)
  }, [locationDropdownField, locationDropdownProductId, open, showCasaComercialDropdown, showClienteDropdown, showProductDropdown])

  useCloseDropdownsOnTabSwitch(
    useCallback(() => {
      setShowProductDropdown(false)
      setShowClienteDropdown(false)
      setShowCasaComercialDropdown(false)
      setLocationDropdownProductId('')
      setLocationDropdownField('')
      setLocationDropdownMaxHeight(null)
      setLocationQuery('')
      setLocationDebouncedQuery('')
    }, [])
  )

  useEffect(() => {
    if (activeTab !== 'cliente' && showClienteDropdown) {
      setShowClienteDropdown(false)
    }
    if (activeTab !== 'general' && showProductDropdown) {
      setShowProductDropdown(false)
    }
  }, [activeTab, showClienteDropdown, showProductDropdown])

  useEffect(() => {
    if (!open || !showProductDropdown) return undefined
    updateProductDropdownPlacement()
    const handleReposition = () => {
      updateProductDropdownPlacement()
    }
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)
    return () => {
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [open, showProductDropdown, updateProductDropdownPlacement])

  useEffect(() => {
    if (!open || !showLocationResolver || !locationDropdownProductId || !locationDropdownField) {
      return undefined
    }
    updateLocationDropdownPlacement()
    const handleReposition = () => {
      updateLocationDropdownPlacement()
    }
    window.addEventListener('resize', handleReposition)
    window.addEventListener('scroll', handleReposition, true)
    return () => {
      window.removeEventListener('resize', handleReposition)
      window.removeEventListener('scroll', handleReposition, true)
    }
  }, [
    locationDropdownField,
    locationDropdownProductId,
    open,
    showLocationResolver,
    updateLocationDropdownPlacement,
  ])

  useEffect(() => {
    if (!open || !isTraslado || !formData.sucursalObjetivoId) {
      setStockByProduct({})
      setStockLoadFailed(false)
      return
    }
    fetchStockByBranch(formData.sucursalObjetivoId)
  }, [fetchStockByBranch, formData.sucursalObjetivoId, isTraslado, open])

  useLayoutEffect(() => {
    if (!open || isMaximized) return
    const compactMode = isSelectorStep || isCasaComercialStep
    const { availableWidth, availableHeight, minWidth, minHeight } = getViewportMetrics(compactMode)
    const preferredWidth = compactMode
      ? SELECTOR_WIDTH
      : (isCompraEntrada ? COMPRA_LOCAL_WIDTH : MIN_WIDTH)
    const width = Math.min(Math.max(preferredWidth, minWidth), availableWidth)

    if (isCasaComercialStep) {
      const estimatedHeight = casaComercialDraft
        ? 390 +
          (casaComercialDraft.telefono ? 48 : 0) +
          (casaComercialDraft.correo ? 48 : 0) +
          (casaComercialDraft.descripcion ? 48 : 0)
        : CASA_SELECTOR_HEIGHT_EMPTY
      const boundsHeight = Math.min(modalRef.current?.offsetHeight || estimatedHeight, availableHeight)
      setModalSize({ width, height: 'auto' })
      setModalPosition({
        x: Math.max((window.innerWidth - width) / 2, VIEWPORT_PADDING),
        y: Math.max((window.innerHeight - boundsHeight) / 2, VIEWPORT_PADDING),
      })
      return
    }

    const preferredHeight = compactMode ? SELECTOR_HEIGHT : MIN_HEIGHT
    const height = Math.min(Math.max(preferredHeight, minHeight), availableHeight)
    setModalSize({ width, height })
    setModalPosition({
      x: Math.max((window.innerWidth - width) / 2, VIEWPORT_PADDING),
      y: Math.max((window.innerHeight - height) / 2, VIEWPORT_PADDING),
    })
  }, [getViewportMetrics, isMaximized, isSelectorStep, isCasaComercialStep, isCompraEntrada, casaComercialDraft, open])

  const handleModalMouseDown = (event) => {
    const target = event?.target
    if (target?.closest?.('.create-user__icon-button')) return

    if (isMaximized) {
      const restore = modalRestoreRef.current
      const fallbackSize = modalSizeRef.current
      const restoredSize = restore?.size || fallbackSize
      const restoredPosition = restore?.position || {
        x: Math.max((window.innerWidth - restoredSize.width) / 2, VIEWPORT_PADDING),
        y: Math.max((window.innerHeight - restoredSize.height) / 2, VIEWPORT_PADDING),
      }

      modalSizeRef.current = restoredSize
      modalPositionRef.current = restoredPosition
      setModalSize(restoredSize)
      setModalPosition(restoredPosition)
      setIsMaximized(false)

      const offsetX = Math.min(
        Math.max(event.clientX - restoredPosition.x, 24),
        Math.max(restoredSize.width - 24, 24)
      )
      const offsetY = Math.min(
        Math.max(event.clientY - restoredPosition.y, 12),
        56
      )
      modalDrag.current = {
        active: true,
        offsetX,
        offsetY,
      }
      return
    }

    if (!modalRef.current) return
    const rect = modalRef.current.getBoundingClientRect()
    modalDrag.current = {
      active: true,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    }
  }

  const handleResizeMouseDown = (event) => {
    if (isMaximized) return
    event.preventDefault()
    event.stopPropagation()
    const { minWidth, minHeight } = getViewportMetrics(isSelectorStep || isCasaComercialStep)
    setIsResizingModal(true)
    modalResize.current = {
      active: true,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: modalSizeRef.current.width,
      startHeight: modalSizeRef.current.height,
    }

    const handleResizeMove = (moveEvent) => {
      if (!modalResize.current.active) return
      const deltaX = moveEvent.clientX - modalResize.current.startX
      const deltaY = moveEvent.clientY - modalResize.current.startY
      const maxWidth = Math.max(minWidth, window.innerWidth - modalPositionRef.current.x - VIEWPORT_PADDING)
      const maxHeight = Math.max(minHeight, window.innerHeight - modalPositionRef.current.y - VIEWPORT_PADDING)
      const width = clamp(modalResize.current.startWidth + deltaX, minWidth, maxWidth)
      const height = clamp(modalResize.current.startHeight + deltaY, minHeight, maxHeight)
      setModalSize({ width, height })
    }

    const handleResizeUp = () => {
      modalResize.current.active = false
      setIsResizingModal(false)
      window.removeEventListener('mousemove', handleResizeMove)
      window.removeEventListener('mouseup', handleResizeUp)
    }

    window.addEventListener('mousemove', handleResizeMove)
    window.addEventListener('mouseup', handleResizeUp)
  }

  useEffect(() => {
    if (!open) return undefined
    const handleMouseMove = (event) => {
      if (isMaximized || !modalDrag.current.active) return
      event.preventDefault()
      const currentHeight =
        modalSizeRef.current.height === 'auto'
          ? modalRef.current?.offsetHeight || 0
          : modalSizeRef.current.height
      const maxX = Math.max(window.innerWidth - modalSizeRef.current.width - VIEWPORT_PADDING, VIEWPORT_PADDING)
      const maxY = Math.max(window.innerHeight - currentHeight - VIEWPORT_PADDING, VIEWPORT_PADDING)
      const x = event.clientX - modalDrag.current.offsetX
      const y = event.clientY - modalDrag.current.offsetY
      setModalPosition({
        x: Math.min(Math.max(x, VIEWPORT_PADDING), maxX),
        y: Math.min(Math.max(y, VIEWPORT_PADDING), maxY),
      })
    }

    const handleMouseUp = () => {
      modalDrag.current.active = false
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [open, isMaximized])

  useEffect(() => {
    if (!open) return undefined
    const handleWindowResize = () => {
      const { minWidth, minHeight, availableWidth, availableHeight } = getViewportMetrics(isSelectorStep || isCasaComercialStep)

      if (isMaximized) {
        setModalSize({ width: availableWidth, height: availableHeight })
        setModalPosition({ x: VIEWPORT_PADDING, y: VIEWPORT_PADDING })
        return
      }

      setModalSize((prev) => {
        const width = clamp(prev.width, minWidth, availableWidth)
        const height = prev.height === 'auto' ? 'auto' : clamp(prev.height, minHeight, availableHeight)
        const boundsHeight = height === 'auto' ? (modalRef.current?.offsetHeight || minHeight) : height

        setModalPosition((prevPosition) => ({
          x: Math.min(
            Math.max(prevPosition.x, VIEWPORT_PADDING),
            Math.max(window.innerWidth - width - VIEWPORT_PADDING, VIEWPORT_PADDING)
          ),
          y: Math.min(
            Math.max(prevPosition.y, VIEWPORT_PADDING),
            Math.max(window.innerHeight - boundsHeight - VIEWPORT_PADDING, VIEWPORT_PADDING)
          ),
        }))

        return { width, height }
      })
    }

    window.addEventListener('resize', handleWindowResize)
    return () => window.removeEventListener('resize', handleWindowResize)
  }, [getViewportMetrics, isMaximized, isSelectorStep, isCasaComercialStep, open])

  const toggleMaximize = () => {
    modalDrag.current.active = false
    modalResize.current.active = false
    setIsResizingModal(false)

    if (isMaximized) {
      const restore = modalRestoreRef.current
      if (restore) {
        setModalSize(restore.size)
        setModalPosition(restore.position)
      }
      setIsMaximized(false)
      return
    }

    modalRestoreRef.current = {
      size: { ...modalSizeRef.current },
      position: { ...modalPositionRef.current },
    }
    const { availableWidth, availableHeight } = getViewportMetrics()
    setModalSize({ width: availableWidth, height: availableHeight })
    setModalPosition({ x: VIEWPORT_PADDING, y: VIEWPORT_PADDING })
    setIsMaximized(true)
  }

  const handleChange = (event) => {
    const { name, value, type, checked } = event.target
    const nextValue = type === 'checkbox' ? checked : value
    setFormData((prev) => {
      if (name === 'no_documento') {
        return prev
      }
      if (name === 'sucursalId' && isSucursalPrincipalLocked) {
        return prev
      }
      const next = {
        ...prev,
        [name]: nextValue,
      }

      if (name === 'sucursalId') {
        if (String(next.sucursalObjetivoId || '').trim() === String(nextValue || '').trim()) {
          next.sucursalObjetivoId = ''
        }
      }

      if (name === 'sucursalObjetivoId' && String(prev.sucursalId || '').trim() === String(nextValue || '').trim()) {
        next.sucursalObjetivoId = ''
      }

      return next
    })
  }

  const handleSubTipoSelect = (subTipoId) => {
    setSelectedCasaComercial(null)
    setCasaComercialDraft(null)
    setCasaComercialQuery('')
    setCasaComercialOptions([])
    setCasaComercialLastSearch(null)
    setShowCasaComercialDropdown(false)
    handleChange({
      target: {
        name: 'subTipoId',
        value: String(subTipoId || ''),
        type: 'button',
      },
    })
  }

  const handleUseExistingCliente = () => {
    setError('')
    setClienteMode(CLIENT_MODE_EXISTING)
  }

  const handleCreateNewCliente = () => {
    setError('')
    setClienteMode(CLIENT_MODE_NEW)
    setSelectedCliente(null)
    setFormData((prev) => ({ ...prev, cliente: '' }))
    setClienteQuery('')
    setShowClienteDropdown(false)
    setClienteOptions([])
    setClienteLoading(false)
    setClienteForm(initialClienteForm)
  }

  const handleClienteQueryChange = (event) => {
    const value = event.target.value
    setError('')
    setClienteQuery(value)
    setShowClienteDropdown(Boolean(value))
    if (!value.trim()) {
      if (selectedCliente) {
        setSelectedCliente(null)
        setFormData((prev) => ({ ...prev, cliente: '' }))
      }
      setClienteOptions([])
      setClienteLoading(false)
      return
    }

    const currentLabel = formatClienteFieldValue(selectedCliente)
    if (selectedCliente && normalizeValue(value) !== normalizeValue(currentLabel)) {
      setSelectedCliente(null)
      setFormData((prev) => ({ ...prev, cliente: '' }))
    }
  }

  const handleClienteFieldChange = (event) => {
    const { name, value } = event.target
    setError('')
    setClienteForm((prev) => ({ ...prev, [name]: value }))
    if (selectedCliente) {
      setSelectedCliente(null)
      setFormData((prev) => ({ ...prev, cliente: '' }))
    }
  }

  const handleClienteSelect = (cliente) => {
    const label = formatClienteFieldValue(cliente)
    if (!label) return
    setClienteMode(CLIENT_MODE_EXISTING)
    setSelectedCliente(cliente || null)
    setFormData((prev) => ({ ...prev, cliente: label }))
    setClienteQuery(label)
    setClienteForm(normalizeClientePayload(cliente))
    setShowClienteDropdown(false)
    setClienteOptions([])
    setClienteLoading(false)
  }

  const handleDetailChange = (event) => {
    const { name, value } = event.target
    setDetailDraft((prev) => ({
      ...prev,
      [name]: value,
    }))
  }

  // Permite moverse de input en input dentro de una fila con las flechas
  // izquierda/derecha, saltando las celdas de solo lectura (Desc. ($),
  // Costo + IVA, etc.) igual que en una hoja de calculo.
  const focusAdjacentRowInput = (currentEl, direction) => {
    const row = currentEl?.closest('.create-user__locations-row')
    if (!row) return
    const focusables = Array.from(row.querySelectorAll('input:not(:disabled)'))
    const index = focusables.indexOf(currentEl)
    if (index === -1) return
    const nextEl = focusables[index + direction]
    if (nextEl) nextEl.focus()
  }

  const handleRowArrowKeyDown = (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      focusAdjacentRowInput(event.currentTarget, -1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      focusAdjacentRowInput(event.currentTarget, 1)
    }
  }

  const handleProductSelect = (producto) => {
    if (!producto?.id) return
    const normalizedProductId = String(producto.id || '').trim()
    if (detailProductIdSet.has(normalizedProductId)) {
      setDetailError('Este producto ya fue agregado al detalle.')
      return
    }
    const productPrice = resolveProductPrice(producto)
    setDetailError('')
    setDetailDraft((prev) => ({
      ...prev,
      productoId: String(producto.id),
      valor: isCompraEntrada ? '' : productPrice,
      costo: '',
      descuentoPorcentaje: '',
      cantidad: '',
      productoReferencia: producto?.referencia ?? '',
    }))
    setProductos((prev) => {
      if (prev.some((item) => String(item.id) === String(producto.id))) return prev
      return [producto, ...prev]
    })
    setShowProductDropdown(false)
    setProductQuery('')
    setProductOptions([])
  }

  const handleAddDetail = () => {
    setDetailError('')
    const productoId = String(detailDraft.productoId || '').trim()
    const cantidad = parseIntValue(detailDraft.cantidad)
    const estadoProductoId = String(defaultEstadoProductoId || '').trim()
    const producto = productos.find((item) => String(item.id) === productoId)
    const valorDigits = String(detailDraft.valor ?? '').trim()
    const valor = isCompraEntrada
      ? (valorDigits ? centavosToNumber(valorDigits) : parseNumber(resolveProductPrice(producto)))
      : parseNumber(valorDigits || resolveProductPrice(producto))
    const costoDigits = String(detailDraft.costo ?? '').trim()
    const costo = costoDigits ? centavosToNumber(costoDigits) : parseNumber(resolveProductCost(producto))
    const descuentoPorcentaje = Math.min(100, Math.max(0, parseNumber(detailDraft.descuentoPorcentaje) || 0))

    if (!productoId) {
      setDetailError('Selecciona un producto.')
      return
    }
    if (detailProductIdSet.has(productoId)) {
      setDetailError('Este producto ya fue agregado al detalle.')
      return
    }
    if (!Number.isFinite(cantidad) || cantidad <= 0) {
      setDetailError('Ingresa una cantidad valida.')
      return
    }
    if (!Number.isFinite(valor) || valor < 0) {
      setDetailError('Ingresa un precio valido.')
      return
    }
    if (isCompraEntrada && (!Number.isFinite(costo) || costo < 0)) {
      setDetailError('Ingresa un costo valido.')
      return
    }
    if (isTraslado) {
      if (!formData.sucursalObjetivoId) {
        notifyError('Selecciona la sucursal proveedora para validar disponibilidad.')
        return
      }
      if (stockLoading) {
        notifyError('Espera a que se actualice el stock de la sucursal proveedora.')
        return
      }
      const remaining = (
        productoId === selectedDraftProductId
          ? selectedDraftStockRestante
          : Math.max(
              Number(stockByProduct[productoId] ?? 0) -
                details.reduce((acc, detail) => {
                  if (String(detail.productoId) !== productoId) return acc
                  const qty = parseIntValue(detail.cantidad)
                  return acc + (Number.isFinite(qty) ? qty : 0)
                }, 0),
              0
            )
      )
      if (remaining <= 0) {
        notifyError(`${proveedorStockDisabledMessage} Disponible: 0.`)
        return
      }
      if (cantidad > remaining) {
        notifyError(`${proveedorStockDisabledMessage} Disponible: ${remaining}.`)
        return
      }
    }
    if (!estadoProductoId) {
      setDetailError('No hay estado de producto configurado.')
      return
    }

    const valor_total = cantidad * valor
    const estadoProducto = estadosProducto.find((item) => String(item.id) === estadoProductoId)

    setDetails((prev) => [
      ...prev,
      {
        uid: `det-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        productoId,
        productoCodigo: producto?.codigo ?? '',
        productoNombre: producto?.nombre ?? '',
        productoReferencia: String(detailDraft.productoReferencia ?? producto?.referencia ?? '').trim(),
        productoPrecioBD: resolveProductPrice(producto),
        estadoProductoId,
        estadoProductoNombre: estadoProducto?.nombre ?? '',
        cantidad,
        valor: isCompraEntrada ? decimalToCentavos(valor) : valor,
        valor_total,
        costo: isCompraEntrada ? decimalToCentavos(costo) : null,
        descuentoPorcentaje: isCompraEntrada ? descuentoPorcentaje : null,
      },
    ])

    setDetailDraft(initialDetail)
    setShowProductDropdown(false)
    setProductQuery('')
    setProductOptions([])
  }

  const handleBulkAddProducts = useCallback(
    async (text) => {
      const { entries, invalidLines } = parseBulkProductPasteText(text)
      if (!entries.length) {
        const detalle = invalidLines.length ? ` No se pudo leer: ${formatInvalidBulkPasteLines(invalidLines)}.` : ''
        setDetailError(`No se encontraron filas validas para pegar. Se espera codigo y cantidad separados por tabulaciones.${detalle}`)
        return
      }
      if (!hasProductSourceBranch) {
        setDetailError(
          isTraslado ? 'Selecciona una sucursal proveedora primero.' : 'Selecciona una sucursal primero.'
        )
        return
      }
      const estadoProductoId = String(defaultEstadoProductoId || '').trim()
      if (!estadoProductoId) {
        setDetailError('No hay estado de producto configurado.')
        return
      }

      const mergedByCodigo = new Map()
      entries.forEach(({ codigo, cantidad }) => {
        const key = codigo.toUpperCase()
        const prev = mergedByCodigo.get(key)
        mergedByCodigo.set(key, { codigo, cantidad: (prev?.cantidad || 0) + cantidad })
      })

      setDetailError('')
      setProductLoading(true)
      try {
        const codigosParam = Array.from(mergedByCodigo.values()).map((item) => item.codigo)
        const response = await authFetch(
          `${API_URL}/productos/listado/?codigos=${encodeURIComponent(codigosParam.join(','))}&page_size=${codigosParam.length}`,
          {},
          token
        )
        if (!response.ok) throw new Error('No se pudieron buscar los productos.')
        const payload = await response.json()
        const found = parseApiList(payload)
        const foundByCodigo = new Map(
          found.map((producto) => [String(producto?.codigo || '').trim().toUpperCase(), producto])
        )

        const estadoProducto = estadosProducto.find((item) => String(item.id) === estadoProductoId)
        const addedIds = new Set(detailProductIdSet)
        const newRows = []
        const notFound = []
        const skipped = []

        mergedByCodigo.forEach(({ codigo, cantidad }) => {
          const producto = foundByCodigo.get(codigo.toUpperCase())
          if (!producto) {
            notFound.push(codigo)
            return
          }
          const productoId = String(producto.id)
          if (addedIds.has(productoId)) {
            skipped.push(`${codigo} (ya agregado)`)
            return
          }

          let finalCantidad = cantidad
          if (isTraslado) {
            const remaining = Math.max(Number(stockByProduct[productoId] ?? 0), 0)
            if (remaining <= 0) {
              skipped.push(`${codigo} (sin stock en sucursal proveedora)`)
              return
            }
            if (finalCantidad > remaining) finalCantidad = remaining
          }

          addedIds.add(productoId)
          newRows.push(
            buildDetailRowFromProduct(producto, finalCantidad, {
              estadoProductoId,
              estadoProductoNombre: estadoProducto?.nombre ?? '',
              isCompraEntrada,
            })
          )
        })

        if (newRows.length) {
          setDetails((prev) => [...prev, ...newRows])
          setProductos((prev) => {
            const existingIds = new Set(prev.map((item) => String(item.id)))
            const additions = newRows
              .map((row) => foundByCodigo.get(String(row.productoCodigo || '').toUpperCase()))
              .filter((producto) => producto && !existingIds.has(String(producto.id)))
            return additions.length ? [...additions, ...prev] : prev
          })
        }

        const issues = []
        if (notFound.length) issues.push(`No encontrados: ${notFound.join(', ')}.`)
        if (skipped.length) issues.push(`Omitidos: ${skipped.join(', ')}.`)
        if (invalidLines.length) issues.push(`No se pudo leer: ${formatInvalidBulkPasteLines(invalidLines)}.`)

        if (newRows.length && !issues.length) {
          notifySuccess(`Se agregaron ${newRows.length} producto(s).`)
        } else if (newRows.length) {
          notifyError(`Se agregaron ${newRows.length} producto(s). ${issues.join(' ')}`)
        } else {
          setDetailError(issues.join(' ') || 'No se agrego ningun producto.')
        }

        setShowProductDropdown(false)
        setProductQuery('')
        setProductOptions([])
      } catch {
        setDetailError('No se pudieron buscar los productos pegados.')
      } finally {
        setProductLoading(false)
      }
    },
    [
      hasProductSourceBranch,
      isTraslado,
      defaultEstadoProductoId,
      estadosProducto,
      detailProductIdSet,
      stockByProduct,
      isCompraEntrada,
      token,
      notifySuccess,
      notifyError,
    ]
  )

  const handleBlockedAddByProveedorStock = useCallback(
    (event) => {
      if (!disableAddByProveedorStock) return
      event?.preventDefault?.()
      event?.stopPropagation?.()
      notifyError(proveedorStockDisabledMessageWithAvailable)
    },
    [disableAddByProveedorStock, notifyError, proveedorStockDisabledMessageWithAvailable]
  )

  const toggleReminderUser = (userId) => {
    const normalizedId = normalizeId(userId)
    if (!normalizedId || adminReminderRecipientIds.has(normalizedId)) return

    setSelectedReminderUserIds((prev) =>
      prev.includes(normalizedId)
        ? prev.filter((id) => id !== normalizedId)
        : [...prev, normalizedId]
    )
  }

  const handleRemoveDetail = (uid) => {
    setDetails((prev) => prev.filter((detail) => detail.uid !== uid))
    setDetailFieldErrors((prev) => {
      if (!(uid in prev)) return prev
      const next = { ...prev }
      delete next[uid]
      return next
    })
  }

  const clearDetailFieldError = (uid, field) => {
    setDetailFieldErrors((prev) => {
      if (!prev[uid]?.[field]) return prev
      const nextRow = { ...prev[uid] }
      delete nextRow[field]
      const next = { ...prev }
      if (Object.keys(nextRow).length) next[uid] = nextRow
      else delete next[uid]
      return next
    })
  }

  const handleDetailFieldChange = (uid, field, rawValue) => {
    clearDetailFieldError(uid, field)
    setDetails((prev) =>
      prev.map((detail) => {
        if (detail.uid !== uid) return detail
        if (field === 'valor') {
          const valor = parseNumber(rawValue)
          const safeValor = Number.isFinite(valor) && valor >= 0 ? valor : 0
          return { ...detail, valor: rawValue, valor_total: detail.cantidad * safeValor }
        }
        if (field === 'descuentoPorcentaje') {
          return { ...detail, descuentoPorcentaje: rawValue }
        }
        if (field === 'cantidad') {
          const cantidad = parseIntValue(rawValue)
          const safeCantidad = Number.isFinite(cantidad) && cantidad > 0 ? cantidad : 0
          const valor = parseNumber(detail.valor)
          return { ...detail, cantidad: rawValue, valor_total: safeCantidad * (Number.isFinite(valor) ? valor : 0) }
        }
        return detail
      })
    )
  }

  // Costo y PVP Nuevo (compra local): se escriben con MoneyInput (1, 5, "."
  // -> $15.00) y se guardan como centavos ('1500').
  const applyDetailCentavos = (uid, field, nextDigits) => {
    clearDetailFieldError(uid, field)
    setDetails((prev) =>
      prev.map((detail) => {
        if (detail.uid !== uid) return detail
        if (field === 'valor') {
          const nextValorDecimal = centavosToNumber(nextDigits)
          return { ...detail, valor: nextDigits, valor_total: detail.cantidad * nextValorDecimal }
        }
        return { ...detail, [field]: nextDigits }
      })
    )
  }

  const handleResetDetailPrecio = (uid) => {
    setDetails((prev) =>
      prev.map((detail) => {
        if (detail.uid !== uid) return detail
        const valor = parseNumber(detail.productoPrecioBD)
        const currentValorDecimal = isCompraEntrada ? centavosToNumber(detail.valor) : detail.valor
        const nextValorDecimal = Number.isFinite(valor) && valor >= 0 ? valor : currentValorDecimal
        const nextValorStored = isCompraEntrada ? decimalToCentavos(nextValorDecimal) : nextValorDecimal
        return { ...detail, valor: nextValorStored, valor_total: detail.cantidad * nextValorDecimal }
      })
    )
  }

  const buildDescripcion = (clienteLabel = '') => {
    const descripcionBase = String(formData.descripcion || '').trim()
    if (!isVenta) return descripcionBase
    const cliente = String(clienteLabel || '').trim()
    if (!cliente) return descripcionBase
    if (!descripcionBase) return `Cliente: ${cliente}`
    return `Cliente: ${cliente}\n${descripcionBase}`
  }

  const createEntradaMovimiento = useCallback(
    async (ubicacionesIniciales = []) => {
      const descuentoIngresado = isVenta ? parseNumber(formData.descuento) : 0
      if (
        isVenta &&
        descuentoIngresado !== null &&
        (!Number.isFinite(descuentoIngresado) || descuentoIngresado < 0 || descuentoIngresado > 100)
      ) {
        notifyError('El descuento debe ser un porcentaje entre 0 y 100.')
        return false
      }

      setLoading(true)
      try {
        let ventaCliente = selectedCliente
        let ventaClienteLabel = String(formData.cliente || '').trim()

        if (isVenta) {
          if (useExistingCliente) {
            if (!ventaCliente?.id) {
              setActiveTab('cliente')
              throw new Error('Selecciona un cliente existente o usa "Crear nuevo cliente".')
            }
            ventaClienteLabel = formatClienteFieldValue(ventaCliente)
          }

          if (useNewCliente) {
            const clientePayload = normalizeClientePayload(clienteForm)
            const missingRequiredField = clienteRequiredFields.find((field) => !clientePayload[field])
            if (missingRequiredField) {
              setActiveTab('cliente')
              throw new Error('Completa todos los datos del nuevo cliente para continuar.')
            }

            const createClienteResponse = await authFetch(
              `${API_URL}/solicitudes/clientes/`,
              {
                method: 'POST',
                body: JSON.stringify(clientePayload),
              },
              token
            )
            const createClienteData = await createClienteResponse.json().catch(() => ({}))
            if (!createClienteResponse.ok) {
              const detail = resolveApiErrorMessage(createClienteData, 'No se pudo crear el cliente.')
              setActiveTab('cliente')
              throw new Error(detail)
            }

            ventaCliente = createClienteData
            ventaClienteLabel =
              formatClienteFieldValue(createClienteData) ||
              formatClienteDropdownLabel(createClienteData) ||
              formatClienteFieldValue(clientePayload)

            setSelectedCliente(createClienteData)
            setClienteForm(normalizeClientePayload(createClienteData))
            setClienteQuery(ventaClienteLabel)
            setClienteMode(CLIENT_MODE_EXISTING)
          }

          if (!useExistingCliente && !useNewCliente) {
            setActiveTab('cliente')
            throw new Error('Selecciona como deseas asociar el cliente.')
          }

          if (!ventaClienteLabel) {
            setActiveTab('cliente')
            throw new Error('No se pudo resolver la información del cliente para la venta.')
          }
        }

        const descuento = isVenta ? Math.max(descuentoIngresado ?? 0, 0) : 0
        const ivaRate = parseNumber(formData.iva_rate)
        const payload = {
          sucursal_id: Number(formData.sucursalId),
          tipo_movimiento_id: Number(entradaTipoId),
          sub_tipo_movimiento_id: Number(formData.subTipoId),
          descripcion: buildDescripcion(ventaClienteLabel),
          funcional: isDevolucion ? Boolean(formData.funcional) : true,
          sucursal_objetivo_id: requiresSucursalObjetivo ? Number(formData.sucursalObjetivoId) : null,
          casa_comercial_id: isCompraEntrada && selectedCasaComercial?.id ? Number(selectedCasaComercial.id) : null,
          estado_movimiento_id: Number(formData.estadoId),
          descuento,
          fecha: formData.fecha,
          no_documento: formData.no_documento.trim(),
          factura_referencia: String(formData.factura_referencia || '').trim(),
          detalles: details.map((detail) => ({
            producto_id: Number(detail.productoId),
            cantidad: detail.cantidad,
            estado_producto_id: Number(detail.estadoProductoId),
            valor: isCompraEntrada
              ? Math.max(0, centavosToNumber(detail.valor))
              : Math.max(0, parseNumber(detail.valor) ?? 0),
            valor_total: detail.valor_total,
            costo: isCompraEntrada ? Math.max(0, centavosToNumber(detail.costo)) : null,
            descuento_porcentaje: isCompraEntrada
              ? Math.min(100, Math.max(0, parseNumber(detail.descuentoPorcentaje) ?? 0))
              : null,
            precio_anterior: isCompraEntrada && Number.isFinite(parseNumber(detail.productoPrecioBD))
              ? parseNumber(detail.productoPrecioBD)
              : null,
            ...(isCompraEntrada ? { producto_referencia: String(detail.productoReferencia || '').trim() } : {}),
          })),
          // Cada item lleva subdivision_id o ubicacion_especial ("por_ubicar" /
          // "temporal"); el backend resuelve la especial a su subdivision.
          ubicaciones_iniciales: (Array.isArray(ubicacionesIniciales) ? ubicacionesIniciales : [])
            .map((item) => {
              const productoId = Number(item?.producto_id)
              if (!Number.isFinite(productoId)) return null
              if (item?.ubicacion_especial) {
                return { producto_id: productoId, ubicacion_especial: item.ubicacion_especial }
              }
              const subdivisionId = Number(item?.subdivision_id)
              if (!Number.isFinite(subdivisionId)) return null
              return { producto_id: productoId, subdivision_id: subdivisionId }
            })
            .filter(Boolean),
        }

        if (ivaRate !== null) {
          payload.iva_rate = ivaRate
        }

        if (isVenta) {
          setFormData((prev) => ({ ...prev, cliente: ventaClienteLabel }))
        }

      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
        token
      )

      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const detail = resolveApiErrorMessage(data, 'No se pudo crear la entrada.')
        throw new Error(detail)
      }

      if (data?.reminders_sync_required) {
        emitRemindersSync()
      }

      void borradorRef.current?.clear()
      onCreated?.(data, { isCompraLocal: isCompraEntrada })
      return true
      } catch (err) {
        notifyError(err.message || 'Ocurrió un error al crear la entrada.')
        return false
      } finally {
        setLoading(false)
      }
    },
    [
      buildDescripcion,
      clienteForm,
      details,
      entradaTipoId,
      formData.cliente,
      formData.descuento,
      formData.estadoId,
      formData.factura_referencia,
      formData.fecha,
      formData.funcional,
      formData.iva_rate,
      formData.no_documento,
      formData.sucursalId,
      formData.sucursalObjetivoId,
      formData.subTipoId,
      isCompraEntrada,
      isDevolucion,
      isVenta,
      notifyError,
      onCreated,
      requiresSucursalObjetivo,
      selectedCliente,
      token,
      useExistingCliente,
      useNewCliente,
    ]
  )

  const closeLocationDropdown = useCallback(() => {
    setLocationDropdownProductId('')
    setLocationDropdownField('')
    setLocationDropdownMaxHeight(null)
    setLocationQuery('')
    setLocationDebouncedQuery('')
  }, [])

  const toggleLocationDropdown = useCallback(
    (productId, field) => {
      // Igual que el dropdown de casa comercial/cliente: clickear el trigger
      // siempre ABRE (nunca cierra por segundo click sobre si mismo). Cerrar
      // es responsabilidad exclusiva del click afuera o de elegir una
      // opcion. Esto evita que un click en el propio trigger se interprete
      // como "abrir" y "cerrar" a la vez segun el orden mousedown/click.
      const normalizedProductId = String(productId || '').trim()
      const normalizedField = String(field || '').trim()
      if (!normalizedProductId || !normalizedField) return
      setLocationDropdownProductId(normalizedProductId)
      setLocationDropdownField(normalizedField)
      setLocationDropdownMaxHeight(null)
      setLocationQuery('')
      setLocationDebouncedQuery('')
      // No se reposiciona aqui con requestAnimationFrame: ese callback capturaba
      // updateLocationDropdownPlacement del render anterior (aun con el campo
      // previo, p. ej. "division"). Al cambiar de un campo abierto a otro sin
      // pasar por cerrado, ese rAF corria DESPUES del efecto de abajo y
      // sobrescribia la posicion/alto con los del trigger equivocado, haciendo
      // que el dropdown recien abierto (p. ej. Subdivision) pareciera
      // "aparecer y desaparecer". El useEffect que observa locationDropdownField
      // ya reposiciona con el closure correcto en cada cambio.
    },
    []
  )

  const filterLocationResolverOptions = useCallback(
    (options, getSearchLabel) => {
      const term = String(locationDebouncedQuery || '').trim()
      if (!term) return options
      return (Array.isArray(options) ? options : []).filter((option) =>
        normalizeValue(String(getSearchLabel?.(option) || '')).includes(term)
      )
    },
    [locationDebouncedQuery]
  )

  const handleLocationAssignmentPick = useCallback(
    (productId, field, optionId) => {
      const normalizedProductId = String(productId || '').trim()
      const normalizedField = String(field || '').trim().toLowerCase()
      const normalizedOptionId = String(optionId || '').trim()
      if (!normalizedProductId || !normalizedField || !normalizedOptionId) return

      setLocationAssignmentsByProduct((prev) => {
        const current = normalizeLocationAssignment(prev?.[normalizedProductId])
        if (normalizedField === 'bodega') {
          return {
            ...prev,
            [normalizedProductId]: {
              bodegaId: normalizedOptionId,
              divisionId: '',
              subdivisionId: '',
            },
          }
        }

        if (normalizedField === 'division') {
          if (!current.bodegaId) return prev
          const availableDivisions = locationResolverDivisionsByBodega.get(current.bodegaId) || []
          const isValidDivision = availableDivisions.some(
            (division) => String(division?.id || '') === normalizedOptionId
          )
          if (!isValidDivision) return prev
          return {
            ...prev,
            [normalizedProductId]: {
              bodegaId: current.bodegaId,
              divisionId: normalizedOptionId,
              subdivisionId: '',
            },
          }
        }

        if (normalizedField === 'subdivision') {
          if (!current.divisionId) return prev
          const availableSubdivisions =
            locationResolverSubdivisionsByDivision.get(current.divisionId) || []
          const isValidSubdivision = availableSubdivisions.some(
            (subdivision) => String(subdivision?.id || '') === normalizedOptionId
          )
          if (!isValidSubdivision) return prev
          return {
            ...prev,
            [normalizedProductId]: {
              bodegaId: current.bodegaId,
              divisionId: current.divisionId,
              subdivisionId: normalizedOptionId,
            },
          }
        }

        return prev
      })

      setLocationResolverError('')
      closeLocationDropdown()
    },
    [
      closeLocationDropdown,
      locationResolverDivisionsByBodega,
      locationResolverSubdivisionsByDivision,
    ]
  )

  const handleLocationEspecialToggle = useCallback((productId, especial) => {
    const normalizedProductId = String(productId || '').trim()
    if (!normalizedProductId) return
    setLocationAssignmentsByProduct((prev) => {
      const current = normalizeLocationAssignment(prev?.[normalizedProductId])
      return {
        ...prev,
        [normalizedProductId]:
          current.especial === especial
            ? createEmptyLocationAssignment()
            : { ...createEmptyLocationAssignment(), especial },
      }
    })
    setLocationResolverError('')
    closeLocationDropdown()
  }, [closeLocationDropdown])

  const handleConfirmLocationResolver = async () => {
    if (locationResolverSubmitting) return
    const missingAssignments = missingLocationProducts.filter((item) => {
      const productId = String(item?.productoId || '').trim()
      const assignment = normalizeLocationAssignment(locationAssignmentsByProduct?.[productId])
      if (productId && assignment.especial) return false
      return (
        !productId ||
        !assignment.bodegaId ||
        !assignment.divisionId ||
        !assignment.subdivisionId
      )
    })

    if (missingAssignments.length > 0) {
      setLocationResolverError(
        'Para cada producto sin ubicación en la sucursal selecciona bodega, división y subdivisión, o elige guardarlo en "Por ubicar" o "Temporal".'
      )
      return
    }

    const ubicacionesIniciales = missingLocationProducts
      .map((item) => {
        const productId = Number(item?.productoId)
        const assignment = normalizeLocationAssignment(
          locationAssignmentsByProduct?.[String(item?.productoId || '').trim()]
        )
        if (assignment.especial) {
          if (!Number.isFinite(productId)) return null
          return { producto_id: productId, ubicacion_especial: assignment.especial }
        }
        const subdivisionId = Number(assignment.subdivisionId)
        if (!Number.isFinite(productId) || !Number.isFinite(subdivisionId)) return null
        return {
          producto_id: productId,
          subdivision_id: subdivisionId,
        }
      })
      .filter(Boolean)

    setLocationResolverSubmitting(true)
    const created = await createEntradaMovimiento(ubicacionesIniciales)
    setLocationResolverSubmitting(false)

    if (created) {
      setShowLocationResolver(false)
      setLocationResolverError('')
      closeLocationDropdown()
    }
  }

  const handleSubmit = async (event, options = {}) => {
    event.preventDefault()
    if (isCasaComercialStep || justTransitionedFromCasaRef.current) return
    // Pedido rapido que no es por Uber: solo se guarda; la solicitud se crea
    // despues, al abrirla de nuevo. El pedido normal se guarda o se envia.
    const guardarBorrador = isTraslado && (Boolean(options?.guardarBorrador) || (pedidoRapido && !formData.urgente))
    setError('')

    if (!entradaTipoId) {
      notifyError('No se encontró el tipo de movimiento de entrada.')
      return
    }

    if (!formData.subTipoId) {
      notifyError('Selecciona el tipo de entrada.')
      return
    }

    if (!formData.sucursalId) {
      notifyError('Selecciona la sucursal.')
      return
    }

    if (requiresSucursalObjetivo && !formData.sucursalObjetivoId) {
      notifyError(isTraslado ? 'Selecciona la sucursal proveedora.' : 'Selecciona la sucursal destino.')
      return
    }

    if (!isTraslado && !formData.estadoId) {
      notifyError('No se pudo resolver el estado del movimiento.')
      return
    }

    if (!formData.fecha) {
      notifyError('No se pudo resolver la fecha del movimiento.')
      return
    }

    if (!String(formData.no_documento || '').trim()) {
      notifyError('Espera a que se genere el código del documento.')
      return
    }

    if (documentStatus === DOCUMENT_STATUS.checking) {
      notifyError('Espera a que se genere el código del documento.')
      return
    }
    if (documentStatus === DOCUMENT_STATUS.error) {
      notifyError('No se pudo generar el código del documento. Intenta de nuevo.')
      return
    }

    if (isDevolucion && !String(formData.factura_referencia || '').trim()) {
      notifyError('Ingresa la factura de venta para la devolucion.')
      return
    }

    if (isCompraEntrada && !String(formData.factura_referencia || '').trim()) {
      setFacturaError(true)
      notifyError('Ingresa el numero de factura.')
      return
    }

    if (!guardarBorrador && !details.length) {
      notifyError('Agrega al menos un producto.')
      return
    }

    if (isTraslado && !guardarBorrador && !String(formData.tipo_envio || '').trim()) {
      setTipoEnvioError(true)
      notifyError('Selecciona el tipo de salida: traslado normal, envío cliente o envío provincia.')
      return
    }

    const nextDetailFieldErrors = {}
    details.forEach((detail) => {
      const productoId = String(detail?.productoId || '').trim()
      const cantidad = parseIntValue(detail?.cantidad)
      const valorDecimal = isCompraEntrada ? centavosToNumber(detail?.valor) : parseNumber(detail?.valor)
      const estadoProductoId = String(detail?.estadoProductoId || '').trim()
      const rowErrors = {}

      if (!Number.isFinite(cantidad) || cantidad <= 0) rowErrors.cantidad = true
      if (!Number.isFinite(valorDecimal) || valorDecimal < 0) rowErrors.valor = true
      if (isCompraEntrada && !String(detail?.costo ?? '').trim()) rowErrors.costo = true
      if (!productoId || (!isTraslado && !estadoProductoId)) rowErrors.producto = true

      if (Object.keys(rowErrors).length) nextDetailFieldErrors[detail.uid] = rowErrors
    })

    const hasIncompleteDetail = Object.keys(nextDetailFieldErrors).length > 0

    if (hasIncompleteDetail) {
      setDetailFieldErrors(nextDetailFieldErrors)
      notifyError('Hay productos con datos incompletos.')
      return
    }

    if (isTraslado) {
      if (String(formData.sucursalId) === String(formData.sucursalObjetivoId)) {
        notifyError('La sucursal proveedora debe ser diferente a la sucursal solicitante.')
        return
      }

      if (!guardarBorrador) {
        if (reminderUsersLoading) {
          setActiveTab('recordatorio')
          notifyError('Espera a que se carguen los usuarios para recordatorios.')
          return
        }

        if (!hasAdminReminderRecipients) {
          setActiveTab('recordatorio')
          notifyError('No se puede crear la solicitud de traslado: no hay administradores activos para el recordatorio. Revisa el aviso en la pestaña Recordatorio.')
          return
        }

        if (!hasAdditionalReminderRecipients) {
          setActiveTab('recordatorio')
          notifyError(
            selectableReminderUsers.length
              ? 'Debes seleccionar al menos un usuario adicional para el recordatorio.'
              : 'No se puede crear la solicitud de traslado: la sucursal proveedora no tiene usuarios que puedan recibirla. Revisa el aviso en la pestaña Recordatorio.'
          )
          return
        }
      }

      setLoading(true)
      try {
        const reminderRecipientIds = selectedReminderRecipients
          .map((recipient) => Number.parseInt(normalizeId(recipient?.id), 10))
          .filter((recipientId) => Number.isFinite(recipientId) && recipientId > 0)
        const payload = {
          fecha: formData.fecha,
          descripcion: String(formData.descripcion || '').trim(),
          urgente: Boolean(formData.urgente),
          descripcion_urgencia: formData.urgente ? String(formData.descripcion_urgencia || '').trim() : '',
          tipo_envio: String(formData.tipo_envio || '').trim(),
          sucursal_solicitante_id: Number(formData.sucursalId),
          sucursal_proveedora_id: Number(formData.sucursalObjetivoId),
          recordatorio_destinatario_ids: reminderRecipientIds,
          detalles: details.map((detail) => ({
            producto_id: Number(detail.productoId),
            cantidad: Number(detail.cantidad),
            valor: Math.max(0, parseNumber(detail.valor) ?? 0),
            importante: Boolean(detail.importante),
          })),
          guardar_borrador: guardarBorrador,
          ...(pedidoGuardado?.id ? { pedido_guardado_id: pedidoGuardado.id } : {}),
        }

        const response = await authFetch(
          `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/`,
          {
            method: 'POST',
            body: JSON.stringify(payload),
          },
          token
        )

        const data = await response.json().catch(() => ({}))
        if (!response.ok) {
          const detail = resolveApiErrorMessage(data, 'No se pudo crear la solicitud de traslado.')
          throw new Error(detail)
        }

        emitRemindersSync()
        onCreated?.(data)
        entradaSavedRef.current = true
      } catch (err) {
        notifyError(err.message || 'Ocurrió un error al crear la solicitud de traslado.')
      } finally {
        setLoading(false)
      }
      return
    }

    if (showLocationResolver || locationResolverLoading || locationResolverSubmitting) return

    if (!isDevolucion || formData.funcional) {
      try {
        setCheckingLocationCoverage(true)
        const missingProducts = await checkMissingLocationsByProduct(formData.sucursalId, details)
        if (missingProducts.length > 0) {
          await openLocationResolverForProducts(missingProducts, formData.sucursalId)
          return
        }
      } catch (err) {
        notifyError(
          err?.message ||
            'No se pudo validar si los productos tienen ubicación en la sucursal seleccionada.'
        )
        return
      } finally {
        setCheckingLocationCoverage(false)
      }
    }

    await createEntradaMovimiento([])
  }

  const { shouldRender, isClosing } = useModalAnimation(open)

  // Pedido a sucursal: tiene borrador ("Guardar solicitud y cerrar"); cerrar la
  // pestana tambien lo ofrece. Resto de entradas: no hay borrador, solo se
  // pregunta antes de perder lo ingresado.
  const entradaSavedRef = useRef(false)
  const trasladoHasUnsavedProgress = isTraslado && Boolean(formData.subTipoId) && (
    details.length > 0 ||
    Boolean(String(formData.sucursalObjetivoId || '').trim()) ||
    Boolean(String(formData.descripcion || '').trim()) ||
    Boolean(formData.urgente) ||
    Boolean(String(formData.factura_referencia || '').trim()) ||
    Boolean(String(formData.cliente || '').trim()) ||
    selectedReminderUserIds.length > 0
  )
  useUnsavedChangesRegistration({
    dirty: Boolean(open) && trasladoHasUnsavedProgress,
    onSave: async () => {
      entradaSavedRef.current = false
      await handleSubmit({ preventDefault: () => {} }, { guardarBorrador: true })
      return entradaSavedRef.current
    },
    label: 'Nuevo pedido a sucursal',
  })
  // Borrador (todas las entradas menos los pedidos a sucursal, que ya tienen
  // el suyo): se guarda solo en la base de datos y con "Guardar"; NO registra
  // la entrada ni mueve inventario. Al volver a abrir "Nueva entrada" se recupera.
  const isPrefilledEntrada = Boolean(prefilledTransferRequest || prefilledCompraLocal)
  const borradorActivo = Boolean(open) && !isTraslado
  const entradaHasContent = Boolean(formData.subTipoId) && (
    details.length > 0 ||
    Boolean(String(formData.no_documento || '').trim()) ||
    Boolean(String(formData.factura_referencia || '').trim()) ||
    Boolean(String(formData.descripcion || '').trim()) ||
    Boolean(String(formData.cliente || '').trim()) ||
    Boolean(selectedCliente) ||
    selectedReminderUserIds.length > 0
  )
  const borradorSnapshot = useMemo(
    () => ({
      formData,
      details,
      selectedCasaComercial,
      selectedCliente,
      clienteMode,
      clienteForm,
      selectedReminderUserIds,
      locationAssignmentsByProduct,
    }),
    [formData, details, selectedCasaComercial, selectedCliente, clienteMode, clienteForm, selectedReminderUserIds, locationAssignmentsByProduct]
  )
  const borrador = useBorradorFormulario({
    formulario: 'nueva-entrada',
    open: Boolean(open),
    token,
    enabled: borradorActivo,
    restoreEnabled: !isPrefilledEntrada,
    snapshot: borradorSnapshot,
    hasContent: entradaHasContent,
    onRestore: (datos) => {
      if (datos.selectedCasaComercial) {
        setSelectedCasaComercial(datos.selectedCasaComercial)
        setCasaComercialDraft(datos.selectedCasaComercial)
      }
      if (datos.formData && typeof datos.formData === 'object') {
        setFormData((prev) => ({ ...prev, ...datos.formData, fecha: datos.formData.fecha || prev.fecha }))
      }
      if (Array.isArray(datos.details)) setDetails(datos.details)
      if (datos.selectedCliente) setSelectedCliente(datos.selectedCliente)
      if (datos.clienteMode) setClienteMode(datos.clienteMode)
      if (datos.clienteForm && typeof datos.clienteForm === 'object') setClienteForm((prev) => ({ ...prev, ...datos.clienteForm }))
      if (Array.isArray(datos.selectedReminderUserIds)) setSelectedReminderUserIds(datos.selectedReminderUserIds)
      if (datos.locationAssignmentsByProduct && typeof datos.locationAssignmentsByProduct === 'object') {
        setLocationAssignmentsByProduct(datos.locationAssignmentsByProduct)
      }
    },
  })

  borradorRef.current = borrador

  const handleGuardarBorrador = async () => {
    const ok = await borrador.save()
    if (ok) notifySuccess('Progreso guardado. Aún no se registra la entrada ni se mueve inventario.')
    else notifyError(borrador.error || 'No se pudo guardar el progreso.')
  }

  // Atras: vuelve a elegir el tipo de entrada y borra todo lo ingresado.
  const [showBackConfirm, setShowBackConfirm] = useState(false)
  const resetToTypeSelector = () => {
    setShowBackConfirm(false)
    void borrador.clear()
    setFormData((prev) => ({ ...initialForm, fecha: todayISO(), sucursalId: prev.sucursalId }))
    setDetails([])
    setDetailDraft(initialDetail)
    setDetailError('')
    setProductSearch('')
    setClienteMode(CLIENT_MODE_EXISTING)
    setSelectedCliente(null)
    setClienteForm(initialClienteForm)
    setSelectedReminderUserIds([])
    setLocationAssignmentsByProduct({})
    setSelectedCasaComercial(null)
    setCasaComercialDraft(null)
    setCasaComercialQuery('')
    setCasaComercialOptions([])
    setActiveTab('general')
  }

  const unsavedGuard = useUnsavedChangesGuard({
    watch: { formData, details },
    // Con borrador el progreso ya queda guardado: cerrar no pregunta.
    enabled: Boolean(open) && !isTraslado && !borradorActivo,
    onClose,
    label: 'Nueva entrada',
  })

  if (!shouldRender) return null

  const overlayStyle = { padding: `${VIEWPORT_PADDING}px` }
  const modalStyle = {
    top: modalPosition.y,
    left: modalPosition.x,
    width: modalSize.width,
    height: modalSize.height,
    maxWidth: `calc(100vw - ${VIEWPORT_PADDING * 2}px)`,
    maxHeight: `calc(100dvh - ${VIEWPORT_PADDING * 2}px)`,
  }
  const modalClassName = [
    'create-user__modal',
    'create-salida__modal',
    isClosing ? 'create-user__modal--closing' : '',
    isResizingModal ? 'create-salida__modal--resizing' : '',
    showLocationResolver ? 'create-salida__modal--resolver-open' : '',
  ]
    .filter(Boolean)
    .join(' ')
  const showTabs = isVenta || isTraslado
  const showGeneralTab = !showTabs || activeTab === 'general'
  const findBranchName = (branchId) => {
    const normalized = String(branchId || '').trim()
    if (!normalized) return ''
    const branch = [...providerBranchPool, ...branches].find(
      (item) => String(item?.id || '').trim() === normalized
    )
    return String(branch?.nombre || '').trim()
  }
  const proveedorSucursalLabel = findBranchName(selectedProveedorSucursalId) || 'la sucursal proveedora'
  const isFormStep = Boolean(formData.subTipoId) && !isCasaComercialStep
  // Avisos persistentes: que no se puede hacer, por que y como resolverlo.
  let reminderBlocker = null
  if (isTraslado && isFormStep && hasSelectedReminderTargetBranch && !reminderUsersLoading) {
    if (reminderUsersError) {
      reminderBlocker = {
        title: 'No se puede crear la solicitud de traslado: no se cargaron los usuarios del recordatorio',
        reason: `${reminderUsersError} Sin esa lista no se puede elegir a quién avisar en ${proveedorSucursalLabel}. Vuelve a intentarlo.`,
        actionLabel: 'Reintentar',
        onAction: fetchReminderUsers,
      }
    } else if (!hasAdminReminderRecipients) {
      reminderBlocker = {
        title: 'No se puede crear la solicitud de traslado: no hay administradores para el recordatorio',
        reason: 'Toda solicitud de traslado avisa obligatoriamente a los administradores y no se encontró ningún usuario administrador activo. Pide que se marque al menos un usuario activo como administrador en Administración › Usuarios. Mientras tanto puedes usar "Guardar" para no perder la solicitud.',
        goTo: 'Usuarios',
      }
    } else if (!selectableReminderUsers.length) {
      reminderBlocker = {
        title: `No se puede crear la solicitud de traslado: ${proveedorSucursalLabel} no tiene usuarios que puedan recibirla`,
        reason: `Se necesita al menos un usuario (además de los administradores) con permiso de crear y editar Salidas en ${proveedorSucursalLabel}. Asígnalo en Administración › Usuarios › permisos de Movimientos - Salidas para ${proveedorSucursalLabel}. Mientras tanto puedes usar "Guardar" para no perder la solicitud.`,
        goTo: 'Usuarios',
      }
    }
  }
  const noProviderBranchBlocker =
    isTraslado && isFormStep && !catalogsLoading && providerBranchPool.length > 0 && hasSelectedSucursal && !destinationBranches.length
      ? {
          title: 'No se puede solicitar un traslado: no hay otra sucursal disponible como proveedora',
          reason: `La sucursal proveedora debe ser distinta de ${selectedSucursalName || 'la sucursal destino'} y no hay ninguna otra sucursal a la que puedas pedir. Registra otra sucursal en Sucursales o pide a un administrador acceso a otra sucursal en Administración › Usuarios.`,
          goTo: 'Sucursales',
        }
      : null
  const noLocationsBranchName = selectedSucursalName || 'la sucursal'
  const noLocationsBlocker =
    !isTraslado && isFormStep && noLocationsBranchId && noLocationsBranchId === selectedSucursalId
      ? {
          title: `No se puede crear la entrada: ${noLocationsBranchName} no tiene ubicaciones`,
          reason: `Los productos que entran por primera vez a ${noLocationsBranchName} necesitan una ubicación (bodega › división › subdivisión) y esta sucursal no tiene bodegas con divisiones y subdivisiones. Configúralas en Sucursales › Bodegas de ${noLocationsBranchName} y vuelve a pulsar "Crear entrada".`,
          goTo: 'Bodegas',
        }
      : null
  const defaultHeaderTitle = 'Nueva entrada'
  const rawHeaderDocumentTitle = String(formData.no_documento || '').trim()
  const headerDocumentTitle =
    rawHeaderDocumentTitle && selectedSubTipoLabel
      ? `${selectedSubTipoLabel}: ${rawHeaderDocumentTitle}`
      : rawHeaderDocumentTitle
  const headerTitle =
    !isSelectorStep && !isCasaComercialStep
      ? headerDocumentTitle || (isTraslado && selectedSubTipoLabel ? `${selectedSubTipoLabel}: -` : defaultHeaderTitle)
      : defaultHeaderTitle
  // El "¿Guardar cambios?" al cerrar solo tiene sentido para Pedido a
  // sucursal, que es el unico subtipo con un estado real de borrador
  // guardado en el backend. Los demas (compra local, devolucion, etc.) no
  // soportan guardar incompleto, asi que cerrar ahi no debe ofrecer esa
  // opcion: solo se crean completas o no se crean.
  const hasUnsavedProgress = isTraslado && Boolean(formData.subTipoId) && (
    details.length > 0 ||
    Boolean(String(formData.sucursalObjetivoId || '').trim()) ||
    Boolean(String(formData.descripcion || '').trim()) ||
    Boolean(formData.urgente) ||
    Boolean(String(formData.factura_referencia || '').trim()) ||
    Boolean(String(formData.cliente || '').trim()) ||
    selectedReminderUserIds.length > 0
  )
  const closeAllDropdowns = () => {
    setShowProductDropdown(false)
    setShowClienteDropdown(false)
    setShowCasaComercialDropdown(false)
    setLocationDropdownProductId('')
    setLocationDropdownField('')
  }

  const canGoBack = Boolean(formData.subTipoId) && !isPrefilledEntrada
  const handleBack = () => {
    if (loading) return
    if (entradaHasContent || hasUnsavedProgress) {
      closeAllDropdowns()
      setShowBackConfirm(true)
      return
    }
    resetToTypeSelector()
  }

  const attemptClose = () => {
    if (loading) return
    if (hasUnsavedProgress) {
      closeAllDropdowns()
      setShowCloseConfirm(true)
      return
    }
    // Cerrar con la X/"Cancelar" es un cancelar de verdad: no debe dejar un
    // borrador que la proxima vez que se le de "Crear" salte directo al tipo
    // ya elegido en vez de mostrar el selector.
    void borrador.clear()
    unsavedGuard.requestClose()
  }

  return (
    <div
      className={`create-user__overlay${isClosing ? ' create-user__overlay--closing' : ''}`}
      role="dialog"
      aria-modal="true"
      style={overlayStyle}
    >
      {unsavedGuard.dialog}
      <div ref={modalRef} {...unsavedGuard.interactionProps} className={modalClassName} style={modalStyle}>
        {catalogsLoading && (
          <div className="create-user__modal-loading">
            <div className="spinner" />
            <small className="muted">Cargando opciones...</small>
          </div>
        )}
        <header className="create-user__header" onMouseDown={handleModalMouseDown}>
          <div className="create-user__header-text">
            <div className="create-salida__header-title-group">
              <h3>{headerTitle}</h3>
            </div>
          </div>
          <div className="create-user__header-actions">
            {isMaximizableStep && (
              <button
                type="button"
                className="create-user__icon-button create-user__icon-button--maximize"
                onMouseDown={(event) => event.stopPropagation()}
                onClick={toggleMaximize}
                aria-label={isMaximized ? 'Restaurar' : 'Maximizar'}
              >
                <i className={isMaximized ? 'pi pi-window-minimize' : 'pi pi-window-maximize'} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="create-user__icon-button"
              onMouseDown={(event) => event.stopPropagation()}
              onClick={attemptClose}
              aria-label="Cerrar"
            >
              <i className="pi pi-times" aria-hidden="true" />
            </button>
          </div>
        </header>

        <form className="create-user__form create-user__form--create" noValidate onSubmitCapture={(event) => event.currentTarget.classList.add('create-user__form--submitted')} onSubmit={handleSubmit}>
          {!formData.subTipoId ? (
            <div className="create-salida__selector-shell">
              <section className="create-user__section create-salida__selector-card">
                <div className="create-user__section-header">
                  <div>
                    <h4>Selecciona tipo de entrada</h4>
                  </div>
                </div>
                <div className="create-salida__selector-inner">
                  <div className="create-user__field create-user__field--required create-salida__selector-field">
                    <SubTipoButtonSelector
                      ariaLabel="Tipo de entrada"
                      options={entradaSubTipoOptions}
                      value={formData.subTipoId}
                      onChange={handleSubTipoSelect}
                      disabled={loading}
                    />
                  </div>
                </div>
              </section>
            </div>
          ) : isCasaComercialStep ? (
            <div className="create-salida__selector-shell" style={{ flex: 'none', overflow: 'visible' }}>
              <section className="create-user__section create-salida__selector-card">
                <div className="create-user__section-header">
                  <div>
                    <h4>Selecciona proveedor</h4>
                  </div>
                </div>
                <div className="create-salida__selector-inner">
                  <div className="create-user__field create-salida__selector-field">
                    <div
                      className="create-user__dropdown"
                      ref={casaComercialDropdownRef}
                      style={{ width: '100%' }}
                    >
                      <div
                        className="create-user__dropdown-trigger"
                        style={{ cursor: 'text', display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 12px' }}
                        onClick={() => {
                          setShowCasaComercialDropdown(true)
                          requestAnimationFrame(() => updateCasaComercialDropdownPosition())
                        }}
                      >
                        <i className="pi pi-search" style={{ color: 'var(--color-muted, #888)', flexShrink: 0 }} />
                        <input
                          type="text"
                          placeholder="Busca por nombre, código o país..."
                          value={casaComercialQuery}
                          onChange={(event) => {
                            setCasaComercialQuery(event.target.value)
                            setCasaComercialDraft(null)
                            setShowCasaComercialDropdown(true)
                            requestAnimationFrame(() => updateCasaComercialDropdownPosition())
                          }}
                          onFocus={() => {
                            setShowCasaComercialDropdown(true)
                            requestAnimationFrame(() => updateCasaComercialDropdownPosition())
                          }}
                          onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault() }}
                          style={{ border: 'none', outline: 'none', flex: 1, background: 'transparent', fontSize: 'inherit', color: 'inherit' }}
                          autoComplete="off"
                        />
                        {casaComercialLoading && <i className="pi pi-spin pi-spinner" style={{ flexShrink: 0 }} />}
                      </div>

                      {showCasaComercialDropdown && createPortal(
                        <div
                          ref={casaComercialDropdownPanelRef}
                          className="create-user__dropdown-panel"
                          style={casaComercialDropdownStyle}
                        >
                          <div className="create-user__dropdown-results">
                            {casaComercialLoading && <small className="muted">Buscando...</small>}
                            {!casaComercialLoading && !casaComercialOptions.length && (
                              casaComercialLastSearch?.query === casaComercialQuery.trim() &&
                              !casaComercialLastSearch.failed &&
                              !casaComercialQuery.trim() ? (
                                <BlockerNotice
                                  compact
                                  title="No hay proveedores locales para elegir"
                                  reason="La compra local necesita una casa comercial de tipo Local. Créala en Proveedores y aparecerá aquí."
                                  goTo="Proveedores"
                                />
                              ) : (
                                <small className="muted">
                                  {casaComercialLastSearch?.query !== casaComercialQuery.trim()
                                    ? 'Escribe para buscar.'
                                    : casaComercialLastSearch.failed
                                      ? 'No se pudieron cargar las casas comerciales. Vuelve a escribir para reintentar.'
                                      : `No hay casas comerciales de tipo Local que coincidan con "${casaComercialQuery.trim()}". Si el proveedor existe como Importación, cámbiale el tipo en Proveedores.`}
                                </small>
                              )
                            )}
                            {casaComercialOptions.map((casa) => (
                              <button
                                key={`casa-option-${casa.id}`}
                                type="button"
                                className="create-user__result-option"
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => {
                                  setCasaComercialDraft(casa)
                                  setCasaComercialQuery('')
                                  setShowCasaComercialDropdown(false)
                                  setCasaComercialOptions([])
                                  setCasaComercialLastSearch(null)
                                }}
                              >
                                <div className="create-user__result-info">
                                  <strong>{String(casa?.nombre || '').trim()}</strong>
                                  <small>
                                    {[
                                      String(casa?.codigo || '').trim(),
                                      String(casa?.pais?.nombre || '').trim(),
                                    ].filter(Boolean).join(' · ')}
                                  </small>
                                </div>
                              </button>
                            ))}
                          </div>
                        </div>,
                        getAppPortalRoot()
                      )}
                    </div>
                  </div>

                  {casaComercialDraft ? (
                    <div className="create-salida__field-group create-salida__field-group--defined" style={{ marginTop: '14px' }}>
                      <div className="create-user__grid create-user__grid--two">
                        <StaticFieldDisplay label="Descripción" value={casaComercialDraft.nombre} fullWidth />
                        <StaticFieldDisplay label="Código" value={casaComercialDraft.codigo} />
                        <StaticFieldDisplay label="País" value={casaComercialDraft.pais?.nombre} />
                        <StaticFieldDisplay
                          label="Días de entrega"
                          value={casaComercialDraft.dias_entrega != null ? `${casaComercialDraft.dias_entrega} días` : ''}
                        />
                        {casaComercialDraft.telefono && (
                          <StaticFieldDisplay label="Teléfono" value={casaComercialDraft.telefono} />
                        )}
                        {casaComercialDraft.correo && (
                          <StaticFieldDisplay label="Correo" value={casaComercialDraft.correo} />
                        )}
                        {casaComercialDraft.descripcion && (
                          <StaticFieldDisplay label="Nota" value={casaComercialDraft.descripcion} fullWidth />
                        )}
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>
            </div>
          ) : (
            <>
              {showTabs && (
                <div
                  className="create-user__tabs create-salida__tabs"
                  role="tablist"
                  aria-label={isTraslado ? 'Secciones de solicitud de traslado' : 'Secciones de entrada'}
                >
                  <button
                    type="button"
                    className={`create-user__tab ${activeTab === 'general' ? 'create-user__tab--active' : ''}`}
                    onClick={() => setActiveTab('general')}
                  >
                    {isTraslado ? 'Datos de solicitud' : 'Datos de entrada'}
                  </button>
                  {isTraslado && (
                    <button
                      type="button"
                      className={`create-user__tab ${activeTab === 'recordatorio' ? 'create-user__tab--active' : ''}`}
                      onClick={() => setActiveTab('recordatorio')}
                    >
                      Recordatorio
                    </button>
                  )}
                  {isVenta && (
                    <button
                      type="button"
                      className={`create-user__tab ${activeTab === 'cliente' ? 'create-user__tab--active' : ''}`}
                      onClick={() => setActiveTab('cliente')}
                    >
                      Datos del cliente
                    </button>
                  )}
                </div>
              )}

              <div className={`create-user__content create-salida__content${isCompraEntrada ? ' create-salida__content--compra-local' : ''}`}>
              <div className="create-user__body">
                {showGeneralTab && (
                  <>
                    <section className="create-user__section">
                  <div className="create-user__section-header">
                    <div>
                      <p className="create-user__eyebrow">Datos</p>
                      <h4>Informacion general</h4>
                    </div>
                    {!isEditableEntryDate && (
                      <span className="create-salida__static-value">{formattedFecha || '-'}</span>
                    )}
                  </div>

                  <div className="create-salida__field-groups">
                    {(isSucursalPrincipalLocked || isTraslado) && (
                      <div className="create-salida__field-group create-salida__field-group--defined create-salida__field-group--paired">
                        <div className={`create-user__grid ${isDevolucion || isCompraEntrada ? 'create-user__grid--three' : 'create-user__grid--two'}`}>
                          {/* Traslado pedido desde Inventario sin sucursal fija (p. ej.
                              administrador): mismo recuadro, pero la destino se escoge. */}
                          {isSucursalPrincipalLocked ? (
                            <StaticFieldDisplay
                              label={isTraslado ? 'Sucursal destino' : 'Sucursal'}
                              value={selectedSucursalName}
                            />
                          ) : (
                            <label className="create-user__field">
                              <span>Sucursal destino</span>
                              <select
                                name="sucursalId"
                                value={formData.sucursalId}
                                onChange={handleChange}
                                disabled={loading}
                                required
                              >
                                <option value="">Selecciona una sucursal</option>
                                {branches.map((branch) => (
                                  <option key={branch.id} value={branch.id}>
                                    {branch.nombre || `Sucursal ${branch.id}`}
                                  </option>
                                ))}
                              </select>
                            </label>
                          )}
                          {isCompraEntrada && (
                            <label className="create-user__field create-user__field--required">
                              <span>No. de Factura</span>
                              <input
                                name="factura_referencia"
                                type="text"
                                value={formData.factura_referencia}
                                onChange={(event) => {
                                  handleChange(event)
                                  setFacturaError(false)
                                }}
                                disabled={loading}
                                className={facturaError ? 'create-salida__input--error' : ''}
                                placeholder="Factura del proveedor"
                              />
                            </label>
                          )}
                          {!isTraslado && isEditableEntryDate && (
                            <label className="create-user__field">
                              <span>Fecha</span>
                              <input
                                name="fecha"
                                type="date"
                                value={formData.fecha}
                                onChange={handleChange}
                                disabled={loading}
                                required
                              />
                            </label>
                          )}
                          {isTraslado && (
                            <label className="create-user__field">
                              <span>Sucursal proveedora</span>
                              <select
                                name="sucursalObjetivoId"
                                value={formData.sucursalObjetivoId}
                                onChange={handleChange}
                                disabled={loading}
                                required={requiresSucursalObjetivo}
                              >
                                <option value="">Selecciona una sucursal</option>
                                {destinationBranches.map((branch) => (
                                  <option key={branch.id} value={branch.id}>
                                    {branch.nombre || `Sucursal ${branch.id}`}
                                  </option>
                                ))}
                              </select>
                            </label>
                          )}
                          {isTraslado && (
                            <label className="create-user__field">
                              <span>Tipo de salida</span>
                              <select
                                name="tipo_envio"
                                value={formData.tipo_envio || ''}
                                onChange={(event) => {
                                  handleChange(event)
                                  setTipoEnvioError(false)
                                }}
                                disabled={loading}
                                className={tipoEnvioError ? 'create-salida__input--error' : ''}
                              >
                                <option value="">Selecciona el tipo de salida</option>
                                {TIPO_ENVIO_OPTIONS.map((option) => (
                                  <option key={option.value} value={option.value}>
                                    {option.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                          )}
                          {isDevolucion && (
                            <>
                              <label className="create-user__field">
                                <span>No. de Factura</span>
                                <input
                                  name="factura_referencia"
                                  type="text"
                                  value={formData.factura_referencia}
                                  onChange={handleChange}
                                  disabled={loading}
                                  required={isDevolucion}
                                  placeholder="Factura emitida en la venta"
                                />
                              </label>

                              <label className="create-user__field">
                                <span>Funcional</span>
                                <select
                                  name="funcional"
                                  value={formData.funcional ? 'true' : 'false'}
                                  onChange={(event) =>
                                    setFormData((prev) => ({ ...prev, funcional: event.target.value === 'true' }))
                                  }
                                  disabled={loading}
                                >
                                  <option value="true">Sí</option>
                                  <option value="false">No</option>
                                </select>
                              </label>
                            </>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="create-user__grid create-user__grid--two">
                      {isTraslado ? (
                        null
                      ) : !isEditableEntryDate ? (
                        <>
                          {!isSucursalPrincipalLocked && (
                            <label className="create-user__field create-user__field--full">
                              <span>Sucursal</span>
                              <select
                                name="sucursalId"
                                value={formData.sucursalId}
                                onChange={handleChange}
                                disabled={loading || isSucursalPrincipalLocked}
                                required
                              >
                                <option value="">Selecciona una sucursal</option>
                                {branches.map((branch) => (
                                  <option key={branch.id} value={branch.id}>
                                    {branch.nombre || `Sucursal ${branch.id}`}
                                  </option>
                                ))}
                              </select>
                            </label>
                          )}

                          {!isSucursalPrincipalLocked && (
                            <label className="create-user__field">
                              <span>No. de Factura</span>
                              <input
                                name="factura_referencia"
                                type="text"
                                value={formData.factura_referencia}
                                onChange={handleChange}
                                disabled={loading}
                                required={isDevolucion}
                                placeholder="Factura emitida en la venta"
                              />
                            </label>
                          )}

                          {!isSucursalPrincipalLocked && (
                            <label className="create-user__field">
                              <span>Funcional</span>
                              <select
                                name="funcional"
                                value={formData.funcional ? 'true' : 'false'}
                                onChange={(event) =>
                                  setFormData((prev) => ({ ...prev, funcional: event.target.value === 'true' }))
                                }
                                disabled={loading}
                              >
                                <option value="true">Sí</option>
                                <option value="false">No</option>
                              </select>
                            </label>
                          )}
                        </>
                      ) : (
                        <>
                          {!isSucursalPrincipalLocked && (
                            <label className="create-user__field">
                              <span>Sucursal</span>
                              <select
                                name="sucursalId"
                                value={formData.sucursalId}
                                onChange={handleChange}
                                disabled={loading || isSucursalPrincipalLocked}
                                required
                              >
                                <option value="">Selecciona una sucursal</option>
                                {branches.map((branch) => (
                                  <option key={branch.id} value={branch.id}>
                                    {branch.nombre || `Sucursal ${branch.id}`}
                                  </option>
                                ))}
                              </select>
                            </label>
                          )}

                          {!isSucursalPrincipalLocked && isCompraEntrada && (
                            <label className="create-user__field create-user__field--required">
                              <span>No. de Factura</span>
                              <input
                                name="factura_referencia"
                                type="text"
                                value={formData.factura_referencia}
                                onChange={(event) => {
                                  handleChange(event)
                                  setFacturaError(false)
                                }}
                                disabled={loading}
                                className={facturaError ? 'create-salida__input--error' : ''}
                                placeholder="Factura del proveedor"
                              />
                            </label>
                          )}

                          {!isSucursalPrincipalLocked && (
                            <label className="create-user__field">
                              <span>Fecha</span>
                              <input
                                name="fecha"
                                type="date"
                                value={formData.fecha}
                                onChange={handleChange}
                                disabled={loading}
                                required
                              />
                            </label>
                          )}
                        </>
                      )}

                    </div>
                  </div>
                </section>

                <section className="create-user__section">
                  <div className="create-user__section-header">
                    <div>
                      <p className="create-user__eyebrow">Detalle</p>
                      <h4>Listado de productos</h4>
                    </div>
                    {isCompraEntrada && (
                      <button
                        type="button"
                        className="create-user__ghost create-entrada__crear-producto"
                        onClick={() => setShowCreateProducto(true)}
                        style={{ whiteSpace: 'nowrap' }}
                      >
                        + Crear producto
                      </button>
                    )}
                  </div>

                  {catalogsLoaded && !catalogsLoading && !estadosProducto.length && (
                    <BlockerNotice
                      title="No se pueden agregar productos: no hay estado de producto configurado"
                      reason="El catálogo de estados de producto está vacío y cada producto de la entrada necesita uno. Pide al administrador que cree al menos un estado de producto (por ejemplo, «Disponible»)."
                    />
                  )}
                  {pedidoRapido && pedidoGuardado && (
                    <div className="create-entrada__pedido-guardado" role="status">
                      <strong>{`Pedido guardado${pedidoGuardado.noDocumento ? ` ${pedidoGuardado.noDocumento}` : ''}`}</strong>
                      <span>Ya había un pedido guardado a esta sucursal: aquí están sus productos y el nuevo. Lo que guardes queda en ese mismo pedido.</span>
                    </div>
                  )}
                  {noProviderBranchBlocker ? (
                    <BlockerNotice title={noProviderBranchBlocker.title} reason={noProviderBranchBlocker.reason} goTo={noProviderBranchBlocker.goTo} />
                  ) : isTraslado && !hasSelectedProveedorSucursal ? (
                    <small className="muted">Selecciona una sucursal proveedora para poder agregar productos.</small>
                  ) : null}
                  {isTraslado && hasSelectedProveedorSucursal && stockLoadFailed && !stockLoading && (
                    <BlockerNotice
                      title={`No se pudo cargar el stock de ${proveedorSucursalLabel}`}
                      reason="Sin el stock no se sabe cuántas unidades se pueden pedir, así que los productos aparecerían sin disponibilidad. Vuelve a intentarlo."
                      actionLabel="Reintentar"
                      onAction={() => fetchStockByBranch(selectedProveedorSucursalId)}
                    />
                  )}

                  {details.length > 0 && (
                    <ProductListSearch
                      value={productSearch}
                      onChange={setProductSearch}
                      shown={productMatchCount}
                      total={details.length}
                    />
                  )}

                  <div
                    className={`create-user__locations-table create-salida__products-table create-salida__products-table--with-actions${isCompraEntrada ? ' create-salida__products-table--compra-local' : ''}`}
                  >
                    <div className="create-user__locations-row create-user__locations-row--head">
                      <span>Código</span>
                      {isCompraEntrada && <span>Referencia</span>}
                      <span>Descripción</span>
                      {isCompraEntrada && (
                        <>
                          <span>Costo</span>
                          <span>Desc. (%)</span>
                          <span>Desc. ($)</span>
                          <span>Costo + IVA</span>
                          <span>PVP Act.</span>
                        </>
                      )}
                      <span>{isCompraEntrada ? 'PVP Nue.' : isTraslado ? 'PVP U.' : 'Precio'}</span>
                      {isCompraEntrada && <span>PVP + IVA</span>}
                      <span>Cantidad</span>
                      <span>{isCompraEntrada ? 'PVP Total' : isTraslado ? 'PVP T.' : 'Precio total'}</span>
                      <span className="create-user__locations-cell--action">Acciones</span>
                    </div>

                    <div className="create-user__locations-row create-user__locations-row--form">
                      <span className="create-salida__product-picker create-salida__product-code-cell">
                        <div className="create-user__dropdown create-salida__product-dropdown" ref={productDropdownRef}>
                          <button
                            type="button"
                            className="create-user__dropdown-trigger"
                            ref={productDropdownTriggerRef}
                            disabled={loading || !hasProductSourceBranch}
                            title={
                              !hasProductSourceBranch
                                ? (isTraslado
                                    ? 'Selecciona una sucursal proveedora primero.'
                                    : 'Selecciona una sucursal primero.')
                                : undefined
                            }
                            onClick={() => {
                              if (!hasProductSourceBranch) return
                              const isOpening = !showProductDropdown
                              if (isOpening) {
                                setProductDropdownMaxHeight(null)
                                setProductQuery('')
                                setProductOptions([])
                                requestAnimationFrame(() => {
                                  updateProductDropdownPlacement()
                                })
                              }
                              setShowProductDropdown((prev) => !prev)
                            }}
                          >
                            <span
                              onMouseEnter={(e) =>
                                selectedDraftProduct &&
                                showHover(e, [formatProductoOptionLabel(selectedDraftProduct)].filter(Boolean), 'Código')
                              }
                              onMouseLeave={hideHover}
                            >
                              {selectedDraftProduct
                                ? formatProductoOptionLabel(selectedDraftProduct)
                                : 'Selecciona un código'}
                            </span>
                            {selectedDraftProduct && showProveedorStockInfo && (
                              <span className="create-salida__trigger-stock">
                                {Math.max(0, Math.trunc(Number(stockByProduct[String(selectedDraftProduct.id)] ?? 0)))}
                              </span>
                            )}
                            <i className={`pi pi-chevron-${showProductDropdown ? 'up' : 'down'}`} />
                          </button>

                          {showProductDropdown && createPortal(
                            <div
                              ref={productDropdownPanelRef}
                              className="create-user__dropdown-panel create-salida__product-panel"
                              style={productDropdownStyle}
                            >
                              <div className="create-user__dropdown-search">
                                <i className="pi pi-search" />
                                <input
                                  type="text"
                                  placeholder={
                                    hasProductSourceBranch
                                      ? 'Buscar código o nombre'
                                      : (isTraslado
                                          ? 'Selecciona una sucursal proveedora primero'
                                          : 'Selecciona una sucursal primero')
                                  }
                                  value={productQuery}
                                  onChange={(event) => setProductQuery(event.target.value)}
                                  onPaste={(event) => {
                                    const text = event.clipboardData?.getData('text') || ''
                                    if (!isBulkProductPasteText(text)) return
                                    event.preventDefault()
                                    handleBulkAddProducts(text)
                                  }}
                                  autoFocus
                                  disabled={!hasProductSourceBranch}
                                />
                              </div>

                              <div
                                className="create-user__dropdown-results"
                                style={
                                  productDropdownMaxHeight
                                    ? { maxHeight: `${Math.max(productDropdownMaxHeight - 72, 84)}px` }
                                    : undefined
                                }
                              >
                                {productLoading && <small className="muted">Buscando productos...</small>}
                                {showProveedorStockInfo && stockLoading && !productLoading && (
                                  <small className="muted">Actualizando stock de la sucursal proveedora...</small>
                                )}
                                {!hasProductSourceBranch && !productLoading && (
                                  <small className="muted">
                                    {isTraslado
                                      ? 'Selecciona una sucursal proveedora para buscar productos.'
                                      : 'Selecciona una sucursal para buscar productos.'}
                                  </small>
                                )}
                                {!productLoading && hasProductSourceBranch && !productQuery.trim() && (
                                  <small className="muted">Escribe para buscar.</small>
                                )}
                                {!productLoading && productQuery.trim() && !productOptions.length && (
                                  <small className="muted">Sin resultados.</small>
                                )}
                                {showProveedorStockInfo && !stockLoading && stockLoadFailed && productOptions.length > 0 && (
                                  <BlockerNotice
                                    compact
                                    title={`No se pudo cargar el stock de ${proveedorSucursalLabel}`}
                                    reason="Las cantidades no son reales hasta que se cargue el stock."
                                    actionLabel="Reintentar"
                                    onAction={() => fetchStockByBranch(selectedProveedorSucursalId)}
                                  />
                                )}
                                {showProveedorStockInfo && !stockLoading && !stockLoadFailed && !productLoading && productOptions.length > 0 &&
                                  productOptions.every((producto) => Number(stockByProduct[String(producto.id)] ?? 0) <= 0) && (
                                  <BlockerNotice
                                    compact
                                    title={`Ningún resultado tiene stock en ${proveedorSucursalLabel}.`}
                                    reason="Solo se pueden pedir productos con unidades disponibles en la sucursal proveedora. Busca otro producto o elige otra sucursal proveedora."
                                  />
                                )}
                                {productOptions.length > 0 && (
                                  <div className="create-salida__results-header">
                                    <span>Código</span>
                                    <span>Descripción</span>
                                    <span>Cantidad</span>
                                  </div>
                                )}
                                {productOptions.map((producto) => {
                                  const normalizedProductId = String(producto.id || '').trim()
                                  const isSelected =
                                    normalizedProductId === String(detailDraft.productoId || '').trim()
                                  const isAlreadyAdded = detailProductIdSet.has(normalizedProductId)
                                  const stockEnSucursalProveedora = Number(
                                    stockByProduct[String(producto.id)] ?? 0
                                  )
                                  const isZeroStock = showProveedorStockInfo && stockEnSucursalProveedora === 0
                                  const codigo = String(producto?.codigo || '').trim() || `ID ${producto.id}`
                                  const nombre = String(producto?.nombre || '').trim()
                                  const dispLabel = showProveedorStockInfo
                                    ? (stockLoadFailed ? '?' : String(Math.max(0, Math.trunc(stockEnSucursalProveedora))))
                                    : String(Number(producto?.total_stock ?? 0))
                                  return (
                                    <button
                                      key={producto.id}
                                      type="button"
                                      className={`create-salida__result-row${isSelected ? ' is-selected' : ''}${isAlreadyAdded ? ' is-added' : ''}${isZeroStock ? ' is-zero-stock' : ''}`}
                                      onMouseDown={(event) => event.preventDefault()}
                                      onClick={(event) => {
                                        event.preventDefault()
                                        event.stopPropagation()
                                        if (isAlreadyAdded || isZeroStock) return
                                        handleProductSelect(producto)
                                      }}
                                      disabled={isAlreadyAdded || isZeroStock}
                                      title={
                                        isZeroStock
                                          ? (stockLoadFailed
                                              ? `No se pudo cargar el stock de ${proveedorSucursalLabel}: pulsa Reintentar.`
                                              : `Sin stock disponible en ${proveedorSucursalLabel}`)
                                          : isAlreadyAdded ? 'Ya agregado' : undefined
                                      }
                                    >
                                      <span className="result-codigo">{codigo}</span>
                                      <span className="result-nombre">{nombre || '-'}</span>
                                      <span className="result-stock">{dispLabel}</span>
                                    </button>
                                  )
                                })}
                              </div>
                            </div>,
                            getAppPortalRoot()
                          )}
                        </div>
                      </span>
                      {isCompraEntrada && (
                        <span>
                          <input
                            name="productoReferencia"
                            type="text"
                            className="create-salida__numeric-input"
                            value={detailDraft.productoReferencia}
                            onChange={handleDetailChange}
                            onKeyDown={handleRowArrowKeyDown}
                            disabled={loading || !selectedDraftProductId}
                            placeholder="Referencia"
                          />
                        </span>
                      )}
                      <span
                        className="create-salida__product-name-cell"
                        onMouseEnter={(e) => showHover(e, [selectedDraftProductName].filter(Boolean), 'Descripción')}
                        onMouseLeave={hideHover}
                      >
                        <span className="create-salida__table-static-value create-salida__table-static-value--name">
                          <span className="create-salida__product-name-text">{selectedDraftProductName || '-'}</span>
                        </span>
                      </span>
                      {isCompraEntrada && (
                        <>
                          <span>
                            <MoneyInput
                              className="create-salida__numeric-input"
                              value={String(detailDraft.costo ?? '').trim() === '' ? null : centavosToNumber(detailDraft.costo)}
                              onValueChange={(amount) => setDetailDraft((prev) => ({ ...prev, costo: amount == null ? '' : String(Math.round(amount * 100)) }))}
                              onKeyDown={handleRowArrowKeyDown}
                              disabled={loading || !selectedDraftProductId}
                            />
                          </span>
                          <span>
                            <input
                              name="descuentoPorcentaje"
                              type="number"
                              min="0"
                              max="100"
                              step="0.01"
                              className="create-salida__numeric-input"
                              value={detailDraft.descuentoPorcentaje}
                              onChange={handleDetailChange}
                              onKeyDown={handleRowArrowKeyDown}
                              disabled={loading || !selectedDraftProductId}
                            />
                          </span>
                          <span>
                            <span className="create-salida__table-static-value">
                              {formatCurrency(draftDescuentoValor)}
                            </span>
                          </span>
                          <span>
                            <span className="create-salida__table-static-value">
                              {formatCurrency(draftCostoConIva)}
                            </span>
                          </span>
                          <span>
                            <span className="create-salida__table-static-value">
                              {selectedDraftProduct ? formatCurrency(resolveProductPrice(selectedDraftProduct)) : '-'}
                            </span>
                          </span>
                        </>
                      )}
                      <span>
                        {isCompraEntrada ? (
                          <MoneyInput
                            className="create-salida__numeric-input"
                            value={String(detailDraft.valor ?? '').trim() === '' ? null : centavosToNumber(detailDraft.valor)}
                            onValueChange={(amount) => setDetailDraft((prev) => ({ ...prev, valor: amount == null ? '' : String(Math.round(amount * 100)) }))}
                            onKeyDown={handleRowArrowKeyDown}
                            disabled={loading || !selectedDraftProductId}
                          />
                        ) : (
                          <span className="create-salida__table-static-value">
                            {formatCurrency(detailDraft.valor)}
                          </span>
                        )}
                      </span>
                      {isCompraEntrada && (
                        <span>
                          <span className="create-salida__table-static-value">
                            {formatCurrency(draftValorConIva)}
                          </span>
                        </span>
                      )}
                      <span>
                        <input
                          className={draftCantidadExceedsProveedorStock ? 'create-salida__input--invalid' : ''}
                          name="cantidad"
                          type="number"
                          min="1"
                          step="1"
                          value={detailDraft.cantidad}
                          onChange={handleDetailChange}
                          onKeyDown={handleRowArrowKeyDown}
                          disabled={loading || !selectedDraftProductId}
                          aria-invalid={draftCantidadExceedsProveedorStock ? 'true' : 'false'}
                        />
                      </span>
                      <span>
                        <span className="create-salida__table-static-value">
                          {draftLineTotal !== null ? draftLineTotal.toFixed(2) : '-'}
                        </span>
                      </span>
                      <span className="create-user__locations-cell create-user__locations-cell--action">
                        <button
                          type="button"
                          className={`create-user__ghost create-user__ghost--primary${disableAddByProveedorStock ? ' create-salida__ghost-disabled' : ''}`}
                          title={disableAddByProveedorStock ? proveedorStockDisabledMessageWithAvailable : ''}
                          aria-disabled={disableAddByProveedorStock ? 'true' : 'false'}
                          onClick={(event) => {
                            if (disableAddByProveedorStock) {
                              handleBlockedAddByProveedorStock(event)
                              return
                            }
                            handleAddDetail()
                          }}
                          disabled={loading}
                        >
                          Agregar
                        </button>
                      </span>
                    </div>

                    {!details.length && (
                      <div className="create-user__locations-row create-user__locations-row--empty">
                        <span>Sin productos agregados.</span>
                      </div>
                    )}

                    {details.length > 0 && !productMatchCount && <ProductSearchEmptyRow query={productSearch} />}

                    {filteredDetails.map((detail) => {
                      const stockAvailable = Number(
                        stockByProduct[String(detail.productoId || detail.producto_id || '')] ?? 0
                      )
                      const stockLabel = showProveedorStockInfo
                        ? Math.max(0, Math.trunc(stockAvailable))
                        : null

                      const detailCostoDecimal = centavosToNumber(detail.costo)
                      const detailDescuentoPorcentajeDecimal = parseNumber(detail.descuentoPorcentaje)
                      const detailValorDecimal = isCompraEntrada
                        ? centavosToNumber(detail.valor)
                        : parseNumber(detail.valor)
                      const descuentoValor = isCompraEntrada
                        ? calculateDescuentoValor(detailCostoDecimal, detailDescuentoPorcentajeDecimal)
                        : null
                      const costoConIva = isCompraEntrada
                        ? calculateCostoConIva(detailCostoDecimal, detailDescuentoPorcentajeDecimal, ivaRateValue)
                        : null
                      const valorConIva = isCompraEntrada
                        ? calculatePrecioConIva(detailValorDecimal, ivaRateValue)
                        : null

                      return (
                        <div key={detail.uid} className={`create-user__locations-row${isTraslado && detail.importante ? ' create-entrada__row--importante' : ''}`}>
                          <span>
                            {isTraslado && (
                              <button
                                type="button"
                                className={`create-entrada__star${detail.importante ? ' is-on' : ''}`}
                                aria-pressed={Boolean(detail.importante)}
                                aria-label={detail.importante ? 'Quitar estrella' : 'Marcar como importante'}
                                data-title={detail.importante
                                  ? 'Importante: si lo rechazan (o no hay la cantidad completa), se rechaza toda la solicitud. Clic para quitar.'
                                  : 'Marcar como importante: si lo rechazan, se rechaza toda la solicitud y se debe volver a hacer la solicitud.'}
                                onClick={() => setDetails((prev) => prev.map((row) => (
                                  row.uid === detail.uid ? { ...row, importante: !row.importante } : row
                                )))}
                                disabled={loading}
                              >
                                <i className={`pi ${detail.importante ? 'pi-star-fill' : 'pi-star'}`} aria-hidden="true" />
                              </button>
                            )}
                            {detail.productoCodigo || '-'}
                            {stockLabel !== null && (
                              <small className="create-salida__row-stock">
                                {String(stockLabel)}
                              </small>
                            )}
                          </span>
                          {isCompraEntrada && (
                            <span
                              onMouseEnter={(e) => showHover(e, [detail.productoReferencia].filter(Boolean), 'Referencia')}
                              onMouseLeave={hideHover}
                            >
                              {detail.productoReferencia || '-'}
                            </span>
                          )}
                          <span
                            onMouseEnter={(e) => showHover(e, [detail.productoNombre].filter(Boolean), 'Descripción')}
                            onMouseLeave={hideHover}
                          >
                            <span className="create-salida__product-name-text">{detail.productoNombre || '-'}</span>
                          </span>
                          {isCompraEntrada && (
                            <>
                              <span>
                                <MoneyInput
                                  className={`create-salida__numeric-input${detailFieldErrors[detail.uid]?.costo ? ' create-salida__input--error' : ''}`}
                                  value={String(detail.costo ?? '').trim() === '' ? null : centavosToNumber(detail.costo)}
                                  onValueChange={(amount) => applyDetailCentavos(detail.uid, 'costo', amount == null ? '' : String(Math.round(amount * 100)))}
                                  onKeyDown={handleRowArrowKeyDown}
                                  disabled={loading}
                                />
                              </span>
                              <span>
                                <input
                                  type="number"
                                  min="0"
                                  max="100"
                                  step="0.01"
                                  className="create-salida__numeric-input"
                                  value={detail.descuentoPorcentaje ?? ''}
                                  onChange={(event) => handleDetailFieldChange(detail.uid, 'descuentoPorcentaje', event.target.value)}
                                  onKeyDown={handleRowArrowKeyDown}
                                  disabled={loading}
                                />
                              </span>
                              <span className="create-salida__numeric">{formatCurrency(descuentoValor)}</span>
                              <span className="create-salida__numeric">{formatCurrency(costoConIva)}</span>
                              <span className="create-salida__numeric">{formatCurrency(detail.productoPrecioBD)}</span>
                            </>
                          )}
                          <span>
                            {isCompraEntrada ? (
                              <MoneyInput
                                  className={`create-salida__numeric-input${detailFieldErrors[detail.uid]?.valor ? ' create-salida__input--error' : ''}`}
                                  value={String(detail.valor ?? '').trim() === '' ? null : centavosToNumber(detail.valor)}
                                  onValueChange={(amount) => applyDetailCentavos(detail.uid, 'valor', amount == null ? '' : String(Math.round(amount * 100)))}
                                  onKeyDown={handleRowArrowKeyDown}
                                  onDoubleClick={() => handleResetDetailPrecio(detail.uid)}
                                  data-title="Doble clic para restaurar el precio guardado en la base de datos"
                                  disabled={loading}
                                />
                            ) : (
                              <span className="create-salida__table-static-value">
                                {formatCurrency(detail.valor)}
                              </span>
                            )}
                          </span>
                          {isCompraEntrada && (
                            <span className="create-salida__numeric">{formatCurrency(valorConIva)}</span>
                          )}
                          <span>
                            {isTraslado ? (
                              <input
                                type="number"
                                min="1"
                                step="1"
                                className={`create-salida__numeric-input${detailFieldErrors[detail.uid]?.cantidad ? ' create-salida__input--error' : ''}`}
                                value={detail.cantidad}
                                onChange={(event) => handleDetailFieldChange(detail.uid, 'cantidad', event.target.value)}
                                onKeyDown={handleRowArrowKeyDown}
                                disabled={loading}
                              />
                            ) : detail.cantidad}
                          </span>
                          <span className="create-salida__numeric">{formatCurrency(detail.valor_total)}</span>
                          <span className="create-user__locations-cell create-user__locations-cell--action">
                            <button type="button" className="create-user__locations-remove" onClick={() => handleRemoveDetail(detail.uid)} disabled={loading}>
                              x
                            </button>
                          </span>
                        </div>
                      )
                    })}

                    <div className="create-user__locations-row create-salida__totals-row">
                      <span className="create-salida__totals-label">{isTraslado ? 'Total' : 'Subtotal'}</span>
                      <span className="create-salida__totals-value">{formatCurrency(subtotalConBorrador)}</span>
                    </div>

                    {isVenta && (
                      <div className="create-user__locations-row create-salida__totals-row">
                        <span className="create-salida__totals-label">Descuento ({descuentoPercentLabel}%)</span>
                        <span className="create-salida__totals-value">-{formatCurrency(descuentoAplicado)}</span>
                      </div>
                    )}

                    {!isTraslado && (
                      <div className="create-user__locations-row create-salida__totals-row create-salida__totals-row--strong">
                        <span className="create-salida__totals-label">Total con IVA ({ivaPercent}%)</span>
                        <span className="create-salida__totals-value">
                          <strong>{formatCurrency(totalConIva)}</strong>
                        </span>
                      </div>
                    )}
                  </div>

                  {isTraslado && details.length > 0 && (
                    <p className="create-entrada__star-hint">
                      <i className="pi pi-star-fill" aria-hidden="true" />
                      {details.some((detail) => detail.importante)
                        ? (() => {
                          const importantes = details.filter((detail) => detail.importante).map((detail) => detail.productoCodigo)
                          return importantes.length > 1
                            ? `Importantes: ${importantes.join(', ')}. Si rechazan alguno, se rechaza toda la solicitud y se debe volver a hacer la solicitud.`
                            : `Importante: ${importantes[0]}. Si lo rechazan, se rechaza toda la solicitud y se debe volver a hacer la solicitud.`
                        })()
                        : 'Marca con la estrella el o los productos importantes: si rechazan alguno, se rechaza toda la solicitud y se debe volver a hacer la solicitud.'}
                    </p>
                  )}

                </section>

                <section className="create-user__section">
                  <label className="create-user__field create-user__field--full">
                    <span>Nota</span>
                    <input
                      name="descripcion"
                      type="text"
                      value={formData.descripcion}
                      onChange={handleChange}
                      disabled={loading}
                    />
                  </label>
                </section>

                {isTraslado && (
                  <section className="create-entrada__urgente-zone">
                    <div className="create-entrada__urgente-zone-header">
                      <span className="create-entrada__urgente-zone-title">Pedido por Uber</span>
                    </div>
                    <div className="create-entrada__urgente-zone-body">
                      <label className="create-entrada__urgente-check-row">
                        <input
                          type="checkbox"
                          className="create-entrada__urgente-checkbox"
                          checked={formData.urgente}
                          onChange={(event) => {
                            if (event.target.checked) {
                              setShowUrgenteConfirm(true)
                            } else {
                              setFormData((prev) => ({ ...prev, urgente: false }))
                            }
                          }}
                          disabled={loading}
                        />
                        <span>Este traslado se pide por Uber</span>
                      </label>
                    </div>
                  </section>
                )}

                  </>
                )}

                {isVenta && activeTab === 'cliente' && (
                  <section className="create-user__section">
                    <div className="create-user__section-header">
                      <div>
                        <p className="create-user__eyebrow">Cliente</p>
                        <h4>Datos del cliente</h4>
                      </div>
                    </div>

                    <div className="create-user__grid create-user__grid--two">
                      <div className="create-user__field create-user__field--full">
                        <span>Modo de cliente</span>
                        <div className="create-salida__cliente-mode">
                          <button
                            type="button"
                            className={`create-user__ghost create-salida__cliente-mode-btn ${
                              useExistingCliente ? 'is-active' : ''
                            }`}
                            onClick={handleUseExistingCliente}
                            disabled={loading}
                          >
                            Seleccionar existente
                          </button>
                          <button
                            type="button"
                            className={`create-user__ghost create-salida__cliente-mode-btn ${
                              useNewCliente ? 'is-active' : ''
                            }`}
                            onClick={handleCreateNewCliente}
                            disabled={loading}
                          >
                            Crear nuevo cliente
                          </button>
                        </div>
                      </div>

                      {useExistingCliente && (
                        <label className="create-user__field create-user__field--full">
                          <span>Cliente</span>
                          <div className="create-user__dropdown" ref={clienteDropdownRef}>
                            <input
                              ref={clienteDropdownTriggerRef}
                              type="text"
                              placeholder="Buscar por cedula o nombre"
                              value={clienteQuery}
                              onChange={handleClienteQueryChange}
                              onFocus={() => {
                                setShowClienteDropdown(Boolean(clienteQuery))
                                requestAnimationFrame(() => updateClienteDropdownPosition())
                              }}
                              disabled={loading}
                              autoComplete="off"
                            />
                            {showClienteDropdown && createPortal(
                              <div
                                ref={clienteDropdownPanelRef}
                                className="create-user__dropdown-panel create-salida__cliente-panel"
                                style={clienteDropdownStyle}
                              >
                                <div className="create-user__dropdown-results">
                                  {clienteLoading && <small className="muted">Buscando cliente...</small>}
                                  {!clienteLoading && !clienteQuery.trim() && (
                                    <small className="muted">Escribe para buscar.</small>
                                  )}
                                  {!clienteLoading && clienteQuery.trim() && clienteQuery.trim().length < 2 && (
                                    <small className="muted">Escribe al menos 2 caracteres.</small>
                                  )}
                                  {!clienteLoading && clienteQuery.trim().length >= 2 && !clienteOptions.length && (
                                    <small className="muted">Sin resultados.</small>
                                  )}
                                  {clienteOptions.map((cliente) => {
                                    const optionLabel = resolveClienteNombre(cliente)
                                    const selected = String(selectedCliente?.id || '') === String(cliente?.id || '')
                                    return (
                                      <button
                                        key={cliente.id}
                                        type="button"
                                        className="create-user__result-option"
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => handleClienteSelect(cliente)}
                                      >
                                        <div className="create-user__result-info">
                                          <strong>{optionLabel || `Cliente ${cliente.id}`}</strong>
                                          <small>Cédula: {cliente.cedula_ruc || '-'}</small>
                                        </div>
                                        {selected && <span className="create-user__result-tag is-selected">Seleccionado</span>}
                                      </button>
                                    )
                                  })}
                                </div>
                              </div>,
                              getAppPortalRoot()
                            )}
                          </div>
                        </label>
                      )}

                      {useNewCliente && (
                        <>
                          <label className="create-user__field">
                            <span>Cedula/RUC</span>
                            <input
                              name="cedula_ruc"
                              type="text"
                              value={clienteForm.cedula_ruc}
                              onChange={handleClienteFieldChange}
                              disabled={loading}
                              required
                            />
                          </label>

                          <label className="create-user__field">
                            <span>Nombres</span>
                            <input
                              name="nombres"
                              type="text"
                              value={clienteForm.nombres}
                              onChange={handleClienteFieldChange}
                              disabled={loading}
                              required
                            />
                          </label>

                          <label className="create-user__field">
                            <span>Apellidos</span>
                            <input
                              name="apellidos"
                              type="text"
                              value={clienteForm.apellidos}
                              onChange={handleClienteFieldChange}
                              disabled={loading}
                              required
                            />
                          </label>

                          <label className="create-user__field">
                            <span>Correo</span>
                            <input
                              name="correo"
                              type="email"
                              value={clienteForm.correo}
                              onChange={handleClienteFieldChange}
                              disabled={loading}
                            />
                          </label>

                          <label className="create-user__field">
                            <span>Telefono</span>
                            <input
                              name="telefono"
                              type="text"
                              value={clienteForm.telefono}
                              onChange={handleClienteFieldChange}
                              disabled={loading}
                              required
                            />
                          </label>

                          <label className="create-user__field create-user__field--full">
                            <span>Direccion</span>
                            <input
                              name="direccion"
                              type="text"
                              value={clienteForm.direccion}
                              onChange={handleClienteFieldChange}
                              disabled={loading}
                              required
                            />
                          </label>
                        </>
                      )}
                    </div>

                    {useExistingCliente && selectedCliente?.id && (
                      <small className="muted">Cliente existente detectado. Se usara el registro actual al guardar.</small>
                    )}
                  </section>
                )}

                {isTraslado && activeTab === 'recordatorio' && (
                  <section className="create-user__section">
                    <div className="create-user__section-header">
                      <div>
                        <p className="create-user__eyebrow">Recordatorio</p>
                        <h4>Usuarios a quienes recordar</h4>
                      </div>
                    </div>

                    <p className="create-salida__reminder-helper">
                      Al crear la solicitud se genera automáticamente un recordatorio para administradores y usuarios seleccionados.
                    </p>
                    <div className="create-salida__reminder-rule" role="note">
                      Solo se listan usuarios con permisos de <strong>crear y editar</strong> en{' '}
                      <strong>Movimientos - Salidas</strong> de la <strong>sucursal proveedora</strong>.
                    </div>

                    {!hasSelectedReminderTargetBranch && (
                      <small className="muted">Selecciona primero una sucursal proveedora para cargar usuarios.</small>
                    )}

                    {reminderBlocker && (
                      <BlockerNotice
                        title={reminderBlocker.title}
                        reason={reminderBlocker.reason}
                        goTo={reminderBlocker.goTo}
                        actionLabel={reminderBlocker.actionLabel}
                        onAction={reminderBlocker.onAction}
                      />
                    )}

                    <div className={`create-salida__reminder-block create-salida__reminder-block--matrix${hasSelectedReminderTargetBranch && !reminderUsersLoading && !hasAdminReminderRecipients ? ' create-salida__reminder-block--invalid' : ''}`}>
                      <div className="create-salida__reminder-head">
                        <h5>Administradores incluidos</h5>
                        <span className="create-salida__reminder-count">{adminReminderRows.length}</span>
                      </div>
                      {reminderUsersLoading ? (
                        <p className="muted">Cargando administradores...</p>
                      ) : (
                        <div className="create-salida__reminder-table-wrap">
                          <div className="permissions-matrix__table create-salida__reminder-table" role="grid">
                            <div className="permissions-matrix__row permissions-matrix__row--head">
                              <div className="permissions-matrix__cell permissions-matrix__cell--label">Usuario</div>
                              <div className="permissions-matrix__cell permissions-matrix__cell--label">Correo</div>
                              <div className="permissions-matrix__cell permissions-matrix__cell--action">Estado</div>
                            </div>

                            {adminReminderRows.map((recipient) => (
                              <div key={`entrada-admin-recipient-${recipient.id}`} className="permissions-matrix__row">
                                <div className="permissions-matrix__cell permissions-matrix__cell--label">
                                  {recipient.name}
                                </div>
                                <div className="permissions-matrix__cell create-salida__reminder-email">
                                  {recipient.email || '-'}
                                </div>
                                <div className="permissions-matrix__cell permissions-matrix__cell--action">
                                  <span className="create-salida__reminder-badge">Incluido</span>
                                </div>
                              </div>
                            ))}

                            {!adminReminderRows.length && (
                              <div className="permissions-matrix__row create-salida__reminder-row--empty">
                                <div className="permissions-matrix__cell permissions-matrix__cell--label">
                                  No hay usuarios administradores activos.
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className={`create-salida__reminder-block create-salida__reminder-block--matrix${hasSelectedReminderTargetBranch && !reminderUsersLoading && !hasAdditionalReminderRecipients ? ' create-salida__reminder-block--invalid' : ''}`}>
                      <div className="create-salida__reminder-head">
                        <h5>Usuarios adicionales</h5>
                        <span className="create-salida__reminder-count">{selectedReminderUserIds.length}</span>
                      </div>
                      {hasSelectedReminderTargetBranch && !reminderUsersLoading && selectableReminderUsers.length > 0 && !hasAdditionalReminderRecipients && (
                        <small className="create-user__field-error">Debes seleccionar al menos un usuario adicional.</small>
                      )}
                      <div className="create-salida__reminder-table-wrap">
                        <div className="permissions-matrix__table create-salida__reminder-table" role="grid">
                          <div className="permissions-matrix__row permissions-matrix__row--head">
                            <div className="permissions-matrix__cell permissions-matrix__cell--label">Usuario</div>
                            <div className="permissions-matrix__cell permissions-matrix__cell--label">Correo</div>
                            <div className="permissions-matrix__cell permissions-matrix__cell--action">Incluir</div>
                          </div>

                          {!hasSelectedReminderTargetBranch && (
                            <div className="permissions-matrix__row create-salida__reminder-row--empty">
                              <div className="permissions-matrix__cell permissions-matrix__cell--label">
                                Debes seleccionar una sucursal proveedora.
                              </div>
                            </div>
                          )}

                          {hasSelectedReminderTargetBranch && !reminderUsersLoading && !selectableReminderUsers.length && (
                            <div className="permissions-matrix__row create-salida__reminder-row--empty">
                              <div className="permissions-matrix__cell permissions-matrix__cell--label">
                                Ningún usuario de {proveedorSucursalLabel} tiene permiso de crear y editar Salidas.
                              </div>
                            </div>
                          )}

                          {selectableReminderUsers.map((userItem) => {
                            const userId = normalizeId(userItem?.id)
                            const checked = selectedReminderUserIds.includes(userId)
                            return (
                              <div key={`entrada-reminder-user-${userId}`} className="permissions-matrix__row">
                                <div className="permissions-matrix__cell permissions-matrix__cell--label">
                                  {userItem.name || 'Usuario'}
                                </div>
                                <div className="permissions-matrix__cell create-salida__reminder-email">
                                  {userItem.email || '-'}
                                </div>
                                <label className="permissions-matrix__cell permissions-matrix__cell--action">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => toggleReminderUser(userId)}
                                    disabled={loading || reminderUsersLoading || !hasSelectedReminderTargetBranch}
                                  />
                                </label>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    </div>
                  </section>
                )}
              </div>
            </div>
            </>
          )}

          {isFormStep && missingEstadoMovimiento && (
            <div style={{ padding: '8px 15px 0' }}>
              <BlockerNotice
                compact
                title="No se puede registrar la entrada: no hay estado de movimiento configurado"
                reason="El catálogo de estados de movimiento está vacío para este tipo de entrada y sin él no se puede guardar. Pide al administrador que lo configure."
              />
            </div>
          )}

          {isFormStep && (noLocationsBlocker || (reminderBlocker && activeTab !== 'recordatorio')) && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '8px 15px 0' }}>
              {noLocationsBlocker && (
                <BlockerNotice compact title={noLocationsBlocker.title} reason={noLocationsBlocker.reason} goTo={noLocationsBlocker.goTo} />
              )}
              {reminderBlocker && activeTab !== 'recordatorio' && (
                <BlockerNotice
                  compact
                  title={reminderBlocker.title}
                  reason={reminderBlocker.reason}
                  goTo={reminderBlocker.goTo}
                  actionLabel={reminderBlocker.actionLabel || 'Ver recordatorio'}
                  onAction={reminderBlocker.onAction || (() => setActiveTab('recordatorio'))}
                />
              )}
            </div>
          )}

          <div className="create-user__footer">
            <button
              type="button"
              className="create-user__action create-user__action--cancel"
              onClick={isCasaComercialStep
                ? () => {
                    setFormData((prev) => ({ ...prev, subTipoId: '' }))
                    setSelectedCasaComercial(null)
                    setCasaComercialDraft(null)
                    setCasaComercialQuery('')
                    setCasaComercialOptions([])
                    setCasaComercialLastSearch(null)
                    setShowCasaComercialDropdown(false)
                  }
                : canGoBack ? handleBack : attemptClose}
              disabled={loading || checkingLocationCoverage}
            >
              {isCasaComercialStep || canGoBack ? 'Atrás' : 'Cancelar'}
            </button>
            {isCasaComercialStep ? (
              <button
                type="button"
                className="create-user__action create-user__action--primary"
                disabled={!casaComercialDraft}
                onClick={() => {
                  justTransitionedFromCasaRef.current = true
                  setTimeout(() => { justTransitionedFromCasaRef.current = false }, 500)
                  setSelectedCasaComercial(casaComercialDraft)
                }}
              >
                Siguiente
              </button>
            ) : formData.subTipoId && (
              <div className="create-user__footer-group">
                {borradorActivo && (borrador.savedAt || borrador.error) && (
                  <small className="create-salida__draft-status" data-title={borrador.error ? borrador.error : 'Se guarda solo mientras trabajas. No registra la entrada ni mueve inventario.'}>
                    {borrador.error ? 'No se pudo guardar' : `Guardado ${formatDateTime(borrador.savedAt)}`}
                  </small>
                )}
                {borradorActivo && (
                  <button
                    type="button"
                    className="create-user__action create-user__action--info"
                    disabled={loading || borrador.saving || !entradaHasContent}
                    onClick={handleGuardarBorrador}
                  >
                    {borrador.saving ? 'Guardando...' : 'Guardar'}
                  </button>
                )}
                {isTraslado && (
                  <button
                    type="button"
                    className="create-user__action create-user__action--info"
                    disabled={loading || checkingLocationCoverage || !hasUnsavedProgress}
                    onClick={(event) => handleSubmit(event, { guardarBorrador: true })}
                  >
                    {loading ? 'Guardando...' : 'Guardar'}
                  </button>
                )}
                {/* Pedido rapido: "Crear solicitud" solo si es por Uber; si no,
                    solo se guarda. El pedido normal tiene los dos botones. */}
                {(!isTraslado || !pedidoRapido || formData.urgente) && (
                <button
                  type="submit"
                  className="create-user__action create-user__action--primary"
                  disabled={loading || checkingLocationCoverage}
                >
                  {loading
                    ? 'Guardando...'
                    : checkingLocationCoverage
                      ? 'Verificando ubicaciones...'
                      : (isTraslado ? 'Crear solicitud de traslado' : 'Crear entrada')}
                </button>
                )}
              </div>
            )}
          </div>
        </form>

        <ConfirmDialog
          open={showBackConfirm}
          title="¿Volver atrás?"
          message="Se borrará todo lo que ingresaste en esta entrada (productos y datos) y volverás a elegir el tipo de entrada."
          confirmLabel="Sí, borrar todo"
          cancelLabel="Seguir aquí"
          onCancel={() => setShowBackConfirm(false)}
          onConfirm={resetToTypeSelector}
        />

        {showUrgenteConfirm && (
          <div
            className="create-salida__confirm-overlay"
            onMouseDown={() => setShowUrgenteConfirm(false)}
          >
            <div
              className="create-salida__confirm-card create-salida__confirm-card--urgente"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <h4>Pedido por Uber</h4>
              <p>¿Está seguro de que este traslado se pide por Uber?</p>
              <div className="create-salida__confirm-actions">
                <button
                  type="button"
                  className="create-user__action create-user__action--secondary"
                  onClick={() => setShowUrgenteConfirm(false)}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className="create-user__action create-salida__confirm-danger"
                  onClick={() => {
                    setFormData((prev) => ({ ...prev, urgente: true }))
                    setShowUrgenteConfirm(false)
                  }}
                >
                  Sí, por Uber
                </button>
              </div>
            </div>
          </div>
        )}

        <UnsavedChangesDialog
          open={showCloseConfirm}
          saving={loading}
          onCancel={() => setShowCloseConfirm(false)}
          onDiscard={() => {
            setShowCloseConfirm(false)
            void borrador.clear()
            onClose?.()
          }}
          onSave={() => {
            setShowCloseConfirm(false)
            handleSubmit({ preventDefault: () => {} }, { guardarBorrador: true })
          }}
        />

        {showLocationResolver && (
          <div
            className="create-salida__confirm-overlay"
            onMouseDown={() => {
              if (locationResolverSubmitting || locationResolverLoading) return
              closeLocationResolver()
            }}
          >
            <div
              className="create-salida__confirm-card create-salida__confirm-card--cancel"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <h4>Asignar ubicaciones faltantes</h4>
              <p>
                Algunos productos no tienen ubicación en{' '}
                <strong>{selectedSucursalName || 'la sucursal seleccionada'}</strong>. Selecciona
                bodega, division y subdivision para cada producto, o guardalo en Por ubicar o
                Temporal, y luego confirma la creacion.
              </p>

              <div className="create-salida__confirm-scroll">
              {locationResolverLoading ? (
                <p className="muted">Cargando ubicaciones disponibles...</p>
              ) : (
                <div className="permissions-matrix__table create-entrada__location-resolver" role="grid">
                  <div className="permissions-matrix__row permissions-matrix__row--head">
                    <div className="permissions-matrix__cell permissions-matrix__cell--label">Producto</div>
                    <div className="permissions-matrix__cell permissions-matrix__cell--label">Ubicacion inicial</div>
                  </div>

                  {missingLocationProducts.map((item) => {
                    const productId = String(item?.productoId || '').trim()
                    const isOpen = locationDropdownProductId === productId
                    const assignment = normalizeLocationAssignment(
                      locationAssignmentsByProduct?.[productId]
                    )
                    const selectedBodegaId = assignment.bodegaId
                    const selectedDivisionId = assignment.divisionId
                    const selectedSubdivisionId = assignment.subdivisionId
                    const bodegaOptions = locationResolverBodegas
                    const divisionOptions =
                      locationResolverDivisionsByBodega.get(selectedBodegaId) || []
                    const subdivisionOptions =
                      locationResolverSubdivisionsByDivision.get(selectedDivisionId) || []
                    const selectedBodega =
                      bodegaOptions.find((bodega) => String(bodega?.id || '') === selectedBodegaId) ||
                      null
                    const selectedDivision =
                      divisionOptions.find((division) => String(division?.id || '') === selectedDivisionId) ||
                      null
                    const selectedSubdivision =
                      subdivisionOptions.find(
                        (subdivision) => String(subdivision?.id || '') === selectedSubdivisionId
                      ) || null
                    const isBodegaOpen = isOpen && locationDropdownField === 'bodega'
                    const isDivisionOpen = isOpen && locationDropdownField === 'division'
                    const isSubdivisionOpen = isOpen && locationDropdownField === 'subdivision'
                    const filteredBodegas = isBodegaOpen
                      ? filterLocationResolverOptions(
                          bodegaOptions,
                          (bodega) =>
                            `${formatBodegaLocationLabel(bodega)} ${String(bodega?.sucursal?.nombre || '').trim()}`
                        )
                      : bodegaOptions
                    const filteredDivisions = isDivisionOpen
                      ? filterLocationResolverOptions(
                          divisionOptions,
                          (division) =>
                            `${formatDivisionLocationLabel(division)} ${String(
                              division?.bodega?.sucursal?.nombre || ''
                            ).trim()}`
                        )
                      : divisionOptions
                    const filteredSubdivisions = isSubdivisionOpen
                      ? filterLocationResolverOptions(
                          subdivisionOptions,
                          (subdivision) =>
                            `${formatSubdivisionLocationLabel(subdivision)} ${String(
                              subdivision?.division?.bodega?.sucursal?.nombre || ''
                            ).trim()}`
                        )
                      : subdivisionOptions

                    return (
                      <div key={`entry-location-product-${productId}`} className="permissions-matrix__row">
                        <div className="permissions-matrix__cell permissions-matrix__cell--label">
                          {[
                            String(item?.productoCodigo || '').trim(),
                            String(item?.productoNombre || '').trim(),
                          ]
                            .filter(Boolean)
                            .join(' - ') || `Producto #${productId}`}
                        </div>
                        <div className="permissions-matrix__cell permissions-matrix__cell--action">
                          <div className="create-entrada__location-cell">
                          {assignment.especial ? (
                            <small className="create-entrada__location-special-note">
                              {assignment.especial === 'por_ubicar'
                                ? 'Se guardara en POR UBICAR y quedara pendiente en "Por ubicar".'
                                : 'Se guardara en la ubicacion TEMPORAL.'}{' '}
                              Vuelve a pulsar el boton para elegir bodega, division y subdivision.
                            </small>
                          ) : (
                          <div className="create-entrada__location-picker-grid">
                            <div className="create-entrada__location-picker-item">
                              <small>Bodega</small>
                              <div
                                className="create-user__dropdown create-salida__product-dropdown"
                                ref={isBodegaOpen ? locationDropdownRef : null}
                              >
                                <button
                                  type="button"
                                  ref={(el) => { locationTriggerRefs.current[`${productId}:bodega`] = el }}
                                  className="create-user__dropdown-trigger"
                                  onMouseDown={(event) => event.stopPropagation()}
                                  onClick={() => toggleLocationDropdown(productId, 'bodega')}
                                  disabled={locationResolverSubmitting}
                                >
                                  <span>
                                    {selectedBodega
                                      ? formatBodegaLocationLabel(selectedBodega)
                                      : 'Selecciona una bodega'}
                                  </span>
                                  <i className={`pi pi-chevron-${isBodegaOpen ? 'up' : 'down'}`} />
                                </button>

                                {isBodegaOpen && createPortal(
                                  <div
                                    ref={locationDropdownPanelRef}
                                    className="create-user__dropdown-panel"
                                    style={locationDropdownStyle}
                                  >
                                    <div className="create-user__dropdown-search">
                                      <i className="pi pi-search" />
                                      <input
                                        type="text"
                                        placeholder="Buscar bodega"
                                        value={locationQuery}
                                        onChange={(event) => setLocationQuery(event.target.value)}
                                        disabled={locationResolverSubmitting}
                                      />
                                    </div>
                                    <div
                                      className="create-user__dropdown-results"
                                      style={
                                        locationDropdownMaxHeight
                                          ? {
                                              maxHeight: `${Math.max(locationDropdownMaxHeight - 72, 84)}px`,
                                            }
                                          : undefined
                                      }
                                    >
                                      {!filteredBodegas.length && (
                                        <small className="muted">
                                          {bodegaOptions.length ? 'Sin resultados.' : 'Esta sucursal no tiene bodegas con subdivisiones.'}
                                        </small>
                                      )}
                                      {filteredBodegas.map((bodega) => (
                                        <button
                                          key={`entry-location-bodega-option-${productId}-${bodega.id}`}
                                          type="button"
                                          className="create-user__result-option"
                                          onMouseDown={(event) => event.preventDefault()}
                                          onClick={(event) => {
                                            event.preventDefault()
                                            event.stopPropagation()
                                            handleLocationAssignmentPick(productId, 'bodega', bodega.id)
                                          }}
                                          disabled={locationResolverSubmitting}
                                        >
                                          <div className="create-user__result-info">
                                            <strong>
                                              {String(bodega?.nombre || `Bodega ${bodega.id}`).trim()}
                                            </strong>
                                          </div>
                                        </button>
                                      ))}
                                    </div>
                                  </div>,
                                  getAppPortalRoot()
                                )}
                              </div>
                            </div>

                            <div className="create-entrada__location-picker-item">
                              <small>Division</small>
                              <div
                                className="create-user__dropdown create-salida__product-dropdown"
                                ref={isDivisionOpen ? locationDropdownRef : null}
                              >
                                <button
                                  type="button"
                                  ref={(el) => { locationTriggerRefs.current[`${productId}:division`] = el }}
                                  className="create-user__dropdown-trigger"
                                  onMouseDown={(event) => event.stopPropagation()}
                                  onClick={() => toggleLocationDropdown(productId, 'division')}
                                  disabled={locationResolverSubmitting || !selectedBodegaId}
                                >
                                  <span>
                                    {selectedDivision
                                      ? String(selectedDivision?.nombre || '').trim()
                                      : 'Selecciona una division'}
                                  </span>
                                  <i className={`pi pi-chevron-${isDivisionOpen ? 'up' : 'down'}`} />
                                </button>

                                {isDivisionOpen && createPortal(
                                  <div
                                    ref={locationDropdownPanelRef}
                                    className="create-user__dropdown-panel"
                                    style={locationDropdownStyle}
                                  >
                                    <div className="create-user__dropdown-search">
                                      <i className="pi pi-search" />
                                      <input
                                        type="text"
                                        placeholder="Buscar division"
                                        value={locationQuery}
                                        onChange={(event) => setLocationQuery(event.target.value)}
                                        disabled={locationResolverSubmitting}
                                      />
                                    </div>
                                    <div
                                      className="create-user__dropdown-results"
                                      style={
                                        locationDropdownMaxHeight
                                          ? {
                                              maxHeight: `${Math.max(locationDropdownMaxHeight - 72, 84)}px`,
                                            }
                                          : undefined
                                      }
                                    >
                                      {!filteredDivisions.length && (
                                        <small className="muted">
                                          {divisionOptions.length ? 'Sin resultados.' : 'Esta bodega no tiene divisiones.'}
                                        </small>
                                      )}
                                      {filteredDivisions.map((division) => (
                                        <button
                                          key={`entry-location-division-option-${productId}-${division.id}`}
                                          type="button"
                                          className="create-user__result-option"
                                          onMouseDown={(event) => event.preventDefault()}
                                          onClick={(event) => {
                                            event.preventDefault()
                                            event.stopPropagation()
                                            handleLocationAssignmentPick(productId, 'division', division.id)
                                          }}
                                          disabled={locationResolverSubmitting}
                                        >
                                          <div className="create-user__result-info">
                                            <strong>
                                              {String(division?.nombre || `Division ${division.id}`).trim()}
                                            </strong>
                                            <small>{formatDivisionLocationLabel(division)}</small>
                                          </div>
                                        </button>
                                      ))}
                                    </div>
                                  </div>,
                                  getAppPortalRoot()
                                )}
                              </div>
                            </div>

                            <div className="create-entrada__location-picker-item">
                              <small>Subdivision</small>
                              <div
                                className="create-user__dropdown create-salida__product-dropdown"
                                ref={isSubdivisionOpen ? locationDropdownRef : null}
                              >
                                <button
                                  type="button"
                                  ref={(el) => { locationTriggerRefs.current[`${productId}:subdivision`] = el }}
                                  className="create-user__dropdown-trigger"
                                  onMouseDown={(event) => event.stopPropagation()}
                                  onClick={() => toggleLocationDropdown(productId, 'subdivision')}
                                  disabled={locationResolverSubmitting || !selectedDivisionId}
                                >
                                  <span>
                                    {selectedSubdivision
                                      ? String(selectedSubdivision?.nombre || '').trim()
                                      : 'Selecciona una subdivision'}
                                  </span>
                                  <i className={`pi pi-chevron-${isSubdivisionOpen ? 'up' : 'down'}`} />
                                </button>

                                {isSubdivisionOpen && createPortal(
                                  <div
                                    ref={locationDropdownPanelRef}
                                    className="create-user__dropdown-panel"
                                    style={locationDropdownStyle}
                                  >
                                    <div className="create-user__dropdown-search">
                                      <i className="pi pi-search" />
                                      <input
                                        type="text"
                                        placeholder="Buscar subdivision"
                                        value={locationQuery}
                                        onChange={(event) => setLocationQuery(event.target.value)}
                                        disabled={locationResolverSubmitting}
                                      />
                                    </div>
                                    <div
                                      className="create-user__dropdown-results"
                                      style={
                                        locationDropdownMaxHeight
                                          ? {
                                              maxHeight: `${Math.max(locationDropdownMaxHeight - 72, 84)}px`,
                                            }
                                          : undefined
                                      }
                                    >
                                      {!filteredSubdivisions.length && (
                                        <small className="muted">
                                          {subdivisionOptions.length ? 'Sin resultados.' : 'Esta división no tiene subdivisiones.'}
                                        </small>
                                      )}
                                      {filteredSubdivisions.map((subdivision) => (
                                        <button
                                          key={`entry-location-subdivision-option-${productId}-${subdivision.id}`}
                                          type="button"
                                          className="create-user__result-option"
                                          onMouseDown={(event) => event.preventDefault()}
                                          onClick={(event) => {
                                            event.preventDefault()
                                            event.stopPropagation()
                                            handleLocationAssignmentPick(productId, 'subdivision', subdivision.id)
                                          }}
                                          disabled={locationResolverSubmitting}
                                        >
                                          <div className="create-user__result-info">
                                            <strong>
                                              {String(
                                                subdivision?.nombre || `Subdivision ${subdivision.id}`
                                              ).trim()}
                                            </strong>
                                            <small>{formatSubdivisionLocationLabel(subdivision)}</small>
                                          </div>
                                        </button>
                                      ))}
                                    </div>
                                  </div>,
                                  getAppPortalRoot()
                                )}
                              </div>
                            </div>
                          </div>
                          )}

                          <div className="create-entrada__location-divider" aria-hidden="true">
                            <span>o</span>
                          </div>

                          <small className="create-entrada__location-special-title">Guardar en:</small>
                          <div className="create-entrada__location-special">
                            {SPECIAL_LOCATIONS.map((option) => {
                              const isActive = assignment.especial === option.key
                              return (
                                <button
                                  key={option.key}
                                  type="button"
                                  className={`create-entrada__location-special-btn${
                                    isActive ? ' create-entrada__location-special-btn--active' : ''
                                  }`}
                                  aria-pressed={isActive}
                                  onClick={() => handleLocationEspecialToggle(productId, option.key)}
                                  disabled={locationResolverSubmitting}
                                >
                                  <i className={isActive ? 'pi pi-check' : option.icon} />
                                  {option.label}
                                  <span
                                    className="create-entrada__location-special-info"
                                    aria-label={`Que es ${option.label}`}
                                    onMouseEnter={(event) => showLocationInfo(event, option.info)}
                                    onMouseLeave={hideLocationInfo}
                                  >
                                    <i className="pi pi-info-circle" />
                                  </span>
                                </button>
                              )
                            })}
                          </div>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {locationResolverError && (
                <p className="create-salida__confirm-error">{locationResolverError}</p>
              )}

              {locationInfoHover && createPortal(
                <div
                  className="movimientos-table__product-hover-card"
                  role="tooltip"
                  style={{
                    top: locationInfoHover.top,
                    left: locationInfoHover.left,
                    width: locationInfoHover.width,
                    zIndex: 20000,
                  }}
                >
                  <p className="create-entrada__location-info-text">{locationInfoHover.text}</p>
                </div>,
                getAppPortalRoot()
              )}
              </div>

              <div className="create-salida__confirm-actions">
                <button
                  type="button"
                  className="create-user__action create-user__action--secondary"
                  onClick={closeLocationResolver}
                  disabled={locationResolverSubmitting || locationResolverLoading}
                >
                  Volver
                </button>
                <button
                  type="button"
                  className="create-user__action create-user__action--primary"
                  onClick={handleConfirmLocationResolver}
                  disabled={locationResolverSubmitting || locationResolverLoading}
                >
                  {locationResolverSubmitting ? 'Creando entrada...' : 'Confirmar y crear entrada'}
                </button>
              </div>
            </div>
          </div>
        )}

        {isMaximizableStep && (
          <button
            type="button"
            aria-label="Cambiar tamano de ventana"
            className="create-user__resize-handle"
            onMouseDown={handleResizeMouseDown}
          />
        )}
      </div>
      {cellHoverPortal}
      {/* En un portal: el modal de la entrada conserva el transform de su
          animación y recortaría un hijo fijo. */}
      {showCreateProducto && createPortal(
        <CreateProducto
          open={showCreateProducto}
          onClose={() => setShowCreateProducto(false)}
          onCreated={(producto) => {
            setShowCreateProducto(false)
            // El producto recién creado queda elegido en la fila para agregar.
            if (producto?.id) handleProductSelect(producto)
          }}
          token={token}
          onError={onError}
          currentUser={currentUser}
          showCostField={canSeeProductCost}
          stacked
        />,
        getAppPortalRoot()
      )}
    </div>
  )
}

export default CreateEntrada
