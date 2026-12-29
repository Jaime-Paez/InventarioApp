import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FilterMatchMode } from 'primereact/api'
import { getAppPortalRoot } from '../../../../utils/portalRoot'
import { DataTable } from 'primereact/datatable'
import { Column } from 'primereact/column'
import { ColumnGroup } from 'primereact/columngroup'
import Toast from '../../common/AppToast'
import { Tooltip } from 'primereact/tooltip'
import { OverlayPanel } from 'primereact/overlaypanel'
import { Checkbox } from 'primereact/checkbox'
import { Button } from 'primereact/button'
import { Row } from 'primereact/row'

import CreateProducto from '../../productos/CreateProducto/CreateProducto'
import CreateEntrada from '../../movimientos/CreateEntrada'
import ProductoDetails from '../../productos/ProductoDetails/ProductoDetails'
import '../../admin/UsersTable/UsersTable.css'
import './InventarioTableV2.css'

import useModalAnimation from '../../common/useModalAnimation'
import { API_URL, authFetch } from '../../../../utils/api'
import { onIvaUpdated } from '../../../../utils/configEvents'
import { buildFileName, exportToExcel, exportToPdf } from '../../../../utils/exportUtils'
import {
  buildPrimeColumnFiltersPayload,
  buildPrimeOrdering,
  getPrimeGlobalFilterValue,
} from '../../../../utils/primeTableQuery'
import { getModuleActions, moduleHasAnyAction } from '../../menuConfig'
import { tableLayoutStore } from '../../../../utils/tableLayoutStore'
import { attachAutoExpandColumns, makeWidthStateHandlers } from '../../../../utils/autoFitColumns'
import { memoryStore } from '../../../../utils/memoryStore'
import { isPhoneViewport } from '../../../../utils/viewport'
import MoneyInput from '../../common/MoneyInput'
import ConfirmDialog from '../../common/unsavedChanges/ConfirmDialog'
import UbicacionSearchFields from './UbicacionSearchFields'

const normId = (value) => (value == null ? null : String(value))
const BULK_SELECT_CONFIRM_THRESHOLD = 1000
const DEFAULT_IVA_RATE = 0.15
const INVENTARIO_TABLE_COLUMNS_STORAGE_KEY = 'inventario-v2-table-columns-v2'
const INVENTARIO_TABLE_BRANCH_COLUMNS_STORAGE_KEY = 'inventario-v2-table-columns-branch-v2'
const INVENTARIO_TABLE_LAYOUT_STATE_KEY = 'inventario-v2-table-state-v4'
const INVENTARIO_TABLE_FILTER_STATE_KEY = 'inventario-v2-table-state'
const LOCATION_HOVER_CARD_WIDTH = 420
const LOCATION_HOVER_CARD_MARGIN = 12
const OEM_HOVER_CARD_WIDTH = 240
const OEM_HOVER_CARD_MARGIN = 12

const parseApiList = (payload) => (Array.isArray(payload) ? payload : payload?.results || [])

const parseBranchMetadata = (payload) => {
  if (!Array.isArray(payload)) return []
  return payload
    .map((item) => ({
      id: Number(item?.id) || 0,
      nombre: String(item?.nombre || '').trim(),
      direccion: String(item?.direccion || '').trim(),
    }))
    .filter((branch) => branch.id > 0)
}

const normalizeNumber = (value) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

const formatLocationQuantity = (value) => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return '-'
  return Number.isInteger(parsed) ? String(parsed) : parsed.toFixed(2)
}

const INVENTARIO_V2_FILTER_FIELDS = [
  'codigo',
  'nombre',
  'referencia',
  'oem_codes',
  'casa_comercial_nombre',
  'costo_minimo',
  'precio',
  'precio_con_iva',
  'total_general',
]
const INVENTARIO_V2_FILTER_DEFAULT_MODES = {
  codigo: FilterMatchMode.STARTS_WITH,
  nombre: FilterMatchMode.STARTS_WITH,
  referencia: FilterMatchMode.STARTS_WITH,
  oem_codes: FilterMatchMode.STARTS_WITH,
  casa_comercial_nombre: FilterMatchMode.STARTS_WITH,
  costo_minimo: FilterMatchMode.EQUALS,
  precio: FilterMatchMode.EQUALS,
  precio_con_iva: FilterMatchMode.EQUALS,
  total_general: FilterMatchMode.EQUALS,
}

const INVENTARIO_V2_ORDERING_MAP = {
  codigo: 'codigo',
  nombre: 'nombre',
  referencia: 'referencia',
  costo_minimo: 'costo_minimo',
  precio: 'precio',
  precio_con_iva: 'precio_con_iva_backend',
  casa_comercial_nombre: 'casas_comerciales__nombre',
  total_general: 'total_general',
  oem_codes: 'oem_codes',
}
const createBulkCancelError = () => {
  const err = new Error('Seleccion global cancelada.')
  err.name = 'AbortError'
  return err
}
const isCheckboxSelection = (event) => {
  if (event?.type === 'checkbox') return true
  const target = event?.originalEvent?.target
  if (!target) return true
  if (target.type === 'checkbox') return true
  return Boolean(target.closest?.('.p-checkbox, .p-checkbox-box, .p-checkbox-icon, .p-checkbox-input'))
}

const BRANCH_STOP_WORDS = new Set(['de', 'del', 'la', 'el', 'las', 'los', 'y', 'e', 'a'])
const MONTH_ABBREVS = {
  enero: 'Ene', febrero: 'Feb', marzo: 'Mar', abril: 'Abr',
  mayo: 'May', junio: 'Jun', julio: 'Jul', agosto: 'Ago',
  septiembre: 'Sep', octubre: 'Oct', noviembre: 'Nov', diciembre: 'Dic',
}
const abbreviateBranchName = (name) => {
  if (!name) return name
  return name.trim()
    .replace(/\s*\(matriz\)\s*$/i, '')
    .split(/\s+/)
    .filter(w => !BRANCH_STOP_WORDS.has(w.toLowerCase()))
    .map(w => {
      if (/^\d+$/.test(w)) return w
      const monthAbbrev = MONTH_ABBREVS[w.toLowerCase()]
      if (monthAbbrev) return monthAbbrev + '.'
      if (w.length <= 4) return w
      return w.slice(0, 4) + '.'
    })
    .join(' ')
}

function InventarioTableV2({ token, onSelect, user, moduleActions, permissionIndex, onRequestTraslado, pedidoRapidoBranchIds = null, pedidoRapidoEnInventario = false, pendingRestockSearch = null, onPendingRestockSearchHandled }) {
  const toast = useRef(null)
  // Pedido rapido de quien no tiene Entradas: el pedido se abre aqui mismo.
  const [pedidoRapidoLocal, setPedidoRapidoLocal] = useState(null)
  // Doble clic en algo que ya se pidio: aviso + cantidad de lo que queda por pedir.
  const [yaPediste, setYaPediste] = useState(null)
  const yaPedidoCacheRef = useRef(new Map())
  const [yaPedisteCantidad, setYaPedisteCantidad] = useState('1')
  const opColumns = useRef(null)
  const tableWrapperRef = useRef(null)

  // Ajusta automaticamente el ancho de las columnas para llenar el espacio
  // disponible en pantallas grandes, sin comprimir en pantallas chicas.
  useEffect(() => attachAutoExpandColumns(tableWrapperRef.current), [])
  const locationHoverHideTimeoutRef = useRef(null)
  const oemHoverHideTimeoutRef = useRef(null)
  const referenciaHoverHideTimeoutRef = useRef(null)
  const fetchProductsSeqRef = useRef(0)
  const widthHandlers = useMemo(() => makeWidthStateHandlers(INVENTARIO_TABLE_LAYOUT_STATE_KEY), [])
  const [tableResetKey, setTableResetKey] = useState(0)
  const canCreate = moduleActions?.puede_crear ?? true
  const canEdit = moduleActions?.puede_actualizar ?? true
  const canDelete = moduleActions?.puede_eliminar ?? true
  const productosModuleActions = useMemo(
    () => getModuleActions('productos', permissionIndex, user?.sucursales_por_modulo),
    [permissionIndex, user?.sucursales_por_modulo]
  )
  const canEditProducto = productosModuleActions?.puede_actualizar ?? true
  const isAdminByRole = Boolean(
    user?.is_superuser ||
      user?.is_staff ||
      user?.es_administrador ||
      String(user?.rol || '').trim().toLowerCase() === 'administrador'
  )
  const canSeeCost = isAdminByRole

  const showErrorToast = useCallback(
    (detail, summary = 'Error') =>
      toast.current?.show({
        severity: 'error',
        summary,
        detail,
        life: 4000,
      }),
    []
  )

  const showSuccessToast = useCallback(
    (detail, summary = 'Listo') =>
      toast.current?.show({ severity: 'success', summary, detail, life: 3500 }),
    []
  )

  const [products, setProducts] = useState([])
  const [totalRecords, setTotalRecords] = useState(0)
  const [pageFirst, setPageFirst] = useState(0)
  const [pageSize, setPageSize] = useState(20)
  const [loading, setLoading] = useState(false)
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [error, setError] = useState(null)
  const [showBulkSelectConfirm, setShowBulkSelectConfirm] = useState(false)
  const [showBulkSelectProgress, setShowBulkSelectProgress] = useState(false)
  const [bulkSelectProgress, setBulkSelectProgress] = useState({
    loaded: 0,
    total: 0,
    percent: 0,
  })
  const [bulkModalPosition, setBulkModalPosition] = useState({ x: 0, y: 0 })
  const bulkModalRef = useRef(null)
  const bulkModalDrag = useRef({ active: false, offsetX: 0, offsetY: 0 })
  const bulkSelectAbortRef = useRef(null)
  const bulkSelectCancelledRef = useRef(false)
  const [ivaRate, setIvaRate] = useState(DEFAULT_IVA_RATE)
  const [ivaLoading, setIvaLoading] = useState(false)
  const [sortField, setSortField] = useState(null)
  const [sortOrder, setSortOrder] = useState(null)
  const [filters, setFilters] = useState(null)
  const [globalFilterValue, setGlobalFilterValue] = useState('')
  const [selectedId, setSelectedId] = useState(null)
  const [showDetailsModal, setShowDetailsModal] = useState(false)
  const [isCodigoColumnFrozen, setIsCodigoColumnFrozen] = useState(false)
  const [locationHoverCard, setLocationHoverCard] = useState(null)
  const [oemHoverCard, setOemHoverCard] = useState(null)
  const [referenciaHoverCard, setReferenciaHoverCard] = useState(null)

  // Branch state
  const [branches, setBranches] = useState([])
  const [bodegas, setBodegas] = useState([])
  const [subdivisions, setSubdivisions] = useState([])


  const normalizeList = useCallback(
    (list) =>
      list.map((product) => {
        const houses = Array.isArray(product?.casas_comerciales) ? product.casas_comerciales : []
        const oemCodes = Array.isArray(product?.oem_codes_list)
          ? product.oem_codes_list.filter(Boolean)
          : (product?.oem_codes ? String(product.oem_codes).split(',').map((s) => s.trim()).filter(Boolean) : [])
        const referenciasList = Array.isArray(product?.referencias_list)
          ? product.referencias_list.filter(Boolean)
          : (product?.referencia ? [String(product.referencia)] : [])
        const firstHouseName =
          houses.map((house) => house?.nombre).find(Boolean) ??
          product?.casa_comercial_nombre ??
          '-'
        const casasNombres =
          houses.length > 0
            ? houses.map((house) => house?.nombre).filter(Boolean).join(', ')
            : (product?.casas_comerciales_nombres ?? '')
        const normalized = {
          ...product,
          casa_comercial_nombre: firstHouseName,
          casas_comerciales_nombres: casasNombres,
          precio_con_iva: Number.isFinite(Number(product?.precio))
            ? Number(product.precio) * (1 + ivaRate)
            : null,
          oem_codes: oemCodes.join(', '),
          oem_codes_list: oemCodes,
          referencia: referenciasList.join(', '),
          referencias_list: referenciasList,
          total_general: normalizeNumber(product?.total_general),
        }
        branches.forEach((branch) => {
          const fieldName = `sucursal_${branch.id}`
          normalized[fieldName] = normalizeNumber(product?.[fieldName])
        })
        return normalized
      }),
    [ivaRate, branches]
  )

  const buildInventarioListUrl = useCallback((criteria, options = {}) => {
    const params = new URLSearchParams()
    const page = Number(options?.page) || 1
    const rows = Number(options?.rows) || 20
    const tableFilters = options?.tableFilters
    const tableSortField = options?.tableSortField
    const tableSortOrder = options?.tableSortOrder
    const branchFields = branches.map((branch) => `sucursal_${branch.id}`)

    params.set('page', String(page))
    params.set('page_size', String(rows))

    const addIfPresent = (key, value) => {
      const parsed = String(value ?? '').trim()
      if (parsed) params.set(key, parsed)
    }

    addIfPresent('codigo', criteria?.codigo)
    addIfPresent('nombre', criteria?.nombre)
    addIfPresent('oem', criteria?.oem)
    addIfPresent('referencia', criteria?.referencia)
    addIfPresent('descripcion', criteria?.descripcion)
    addIfPresent('casa_comercial', criteria?.casa_comercial)
    addIfPresent('precio_min', criteria?.precio_min)
    addIfPresent('precio_max', criteria?.precio_max)
    if (canSeeCost) {
      addIfPresent('costo_min', criteria?.costo_min)
      addIfPresent('costo_max', criteria?.costo_max)
      if (criteria?.sin_costo) params.set('sin_costo', '1')
    }
    addIfPresent('fecha_desde', criteria?.fecha_desde)
    addIfPresent('fecha_hasta', criteria?.fecha_hasta)
    addIfPresent('stock', criteria?.stock)
    addIfPresent('cantidad_min', criteria?.cantidad_min)
    addIfPresent('cantidad_max', criteria?.cantidad_max)
    if (criteria?.restock_bodega) {
      params.set('restock_bodega', '1')
      addIfPresent('restock_sucursal', criteria?.restock_sucursal)
    }
    addIfPresent('producto_ids', criteria?.producto_ids)
    if (criteria?.faltan_en_sucursal && criteria?.faltan_sucursal) params.set('faltan_sucursal', String(criteria.faltan_sucursal))
    if (criteria?.sin_precio) params.set('sin_precio', '1')
    if (criteria?.sin_casa) params.set('sin_casa', '1')
    if (criteria?.sin_oem) params.set('sin_oem', '1')
    addIfPresent('ubic_sucursal', criteria?.ubic_sucursal)
    addIfPresent('ubic_bodega', criteria?.ubic_bodega)
    addIfPresent('ubic_division', criteria?.ubic_division)
    addIfPresent('ubic_subdivision', criteria?.ubic_subdivision)

    const hasExplicitGlobalSearch = Object.prototype.hasOwnProperty.call(options || {}, 'globalSearchValue')
    const globalSearch = hasExplicitGlobalSearch
      ? String(options?.globalSearchValue ?? '').trim()
      : getPrimeGlobalFilterValue(tableFilters)
    if (globalSearch) params.set('search', globalSearch)

    const allowedFilterFields = [...INVENTARIO_V2_FILTER_FIELDS, ...branchFields]
    const filterDefaultModes = { ...INVENTARIO_V2_FILTER_DEFAULT_MODES }
    branchFields.forEach((field) => {
      filterDefaultModes[field] = FilterMatchMode.EQUALS
    })
    const columnFilters = buildPrimeColumnFiltersPayload(tableFilters, {
      allowedFields: allowedFilterFields,
      defaultMatchModes: filterDefaultModes,
    })

    // Rango de cantidad por sucursal (Búsqueda avanzada): a diferencia de
    // cantidad_min/cantidad_max (que filtran el total general), estos
    // constraints se aplican por sucursal y se combinan con AND entre si y
    // con cualquier otro column_filter, para poder pedir por ejemplo
    // "minimo en Tumbaco" Y "maximo en 9 de Octubre" al mismo tiempo.
    let mergedColumnFilters = columnFilters ? { ...columnFilters } : null
    branches.forEach((branch) => {
      const minValue = String(criteria?.[`sucursal_min_${branch.id}`] ?? '').trim()
      const maxValue = String(criteria?.[`sucursal_max_${branch.id}`] ?? '').trim()
      if (!minValue && !maxValue) return
      const constraints = []
      if (minValue) constraints.push({ value: minValue, matchMode: 'gte' })
      if (maxValue) constraints.push({ value: maxValue, matchMode: 'lte' })
      if (!constraints.length) return
      mergedColumnFilters = mergedColumnFilters || {}
      mergedColumnFilters[`sucursal_${branch.id}`] = { operator: 'AND', constraints }
    })

    if (mergedColumnFilters) params.set('column_filters', JSON.stringify(mergedColumnFilters))

    const orderingMap = { ...INVENTARIO_V2_ORDERING_MAP }
    branchFields.forEach((field) => {
      orderingMap[field] = field
    })
    branches.forEach((branch) => {
      orderingMap[`ubicacion_sucursal_${branch.id}`] = `ubicacion_sucursal_${branch.id}`
    })
    // Columnas "Ub. <sucursal>": se ordenan por la cantidad de la ubicacion
    // que se muestra en la celda (la principal).
    const ordering = buildPrimeOrdering(tableSortField, tableSortOrder, orderingMap)
    if (ordering) params.set('ordering', ordering)

    return `${API_URL}/inventario/inventario/tabla/?${params.toString()}`
  }, [canSeeCost, branches])

  const fetchLookupData = useCallback(async () => {
    if (!token) return
    try {
      const [bodegasRes, subdivisionsRes] = await Promise.all([
        authFetch(`${API_URL}/inventario/bodegas/?page_size=500&modulo=inventario`, {}, token),
        authFetch(`${API_URL}/inventario/subdivisiones/?page_size=500&modulo=inventario`, {}, token),
      ])
      if (!bodegasRes.ok) throw new Error('No se pudieron cargar las bodegas.')
      if (!subdivisionsRes.ok) throw new Error('No se pudieron cargar las subdivisiones.')
      const [bodegasData, subdivisionsData] = await Promise.all([bodegasRes.json(), subdivisionsRes.json()])
      setBodegas(parseApiList(bodegasData))
      setSubdivisions(parseApiList(subdivisionsData))
    } catch (err) {
      showErrorToast(err?.message || 'No se pudo cargar la configuración de ubicaciones.')
    }
  }, [showErrorToast, token])

  const fetchProducts = useCallback(
    async (criteria, page = 1, rows = pageSize, options = {}) => {
      const withOverlay = options?.withOverlay !== false
      if (withOverlay) {
        setLoading(true)
      }
      setError(null)
      const requestSeq = ++fetchProductsSeqRef.current
      const isStaleRequest = () => fetchProductsSeqRef.current !== requestSeq
      try {
        const hasExplicitSort = Object.prototype.hasOwnProperty.call(options || {}, 'tableSortField')
        const tableFilters = options?.tableFilters ?? filters
        const tableSortField = hasExplicitSort ? options.tableSortField : sortField
        const tableSortOrder = hasExplicitSort ? options.tableSortOrder : sortOrder
        const globalSearchValue = Object.prototype.hasOwnProperty.call(options || {}, 'globalSearchValue')
          ? options?.globalSearchValue
          : globalFilterValue
        const url = buildInventarioListUrl(criteria, {
          page,
          rows,
          tableFilters,
          tableSortField,
          tableSortOrder,
          globalSearchValue,
        })
        const res = await authFetch(url, {}, token)
        if (!res.ok) throw new Error('No se pudo obtener la lista de inventario.')

        const data = await res.json()

        if (isStaleRequest()) {
          // A newer request was issued after this one (e.g. rapid consecutive
          // sort clicks); discard this response so it can't overwrite fresher data.
          return normalizeList(Array.isArray(data) ? data : data?.results || [])
        }

        if (
          data &&
          typeof data === 'object' &&
          !Array.isArray(data) &&
          Object.prototype.hasOwnProperty.call(data, 'branches')
        ) {
          setBranches(parseBranchMetadata(data.branches))
          if (Object.prototype.hasOwnProperty.call(data, 'permitted_branch_ids')) {
            const pbi = data.permitted_branch_ids
            if (pbi === null || pbi === undefined) {
              setPermittedBranchIds(null)
            } else if (Array.isArray(pbi)) {
              setPermittedBranchIds(pbi.length > 0 ? new Set(pbi.map(String)) : new Set())
            }
          }
        }

        const count = Array.isArray(data) ? data.length : Number(data?.count ?? 0)
        const list = Array.isArray(data) ? data : data?.results || []
        const normalized = normalizeList(list)
        setProducts(normalized)
        setTotalRecords(count)
        setPageFirst(Math.max(0, (page - 1) * rows))
        setPageSize(rows)
        return normalized
      } catch (err) {
        if (isStaleRequest()) return
        const msg = err?.message || 'Ocurrió un error al cargar el inventario.'
        setError(msg)
        setProducts([])
        setTotalRecords(0)
        toast.current?.show({ severity: 'warn', summary: 'Aviso', detail: msg, life: 3500 })
      } finally {
        if (!isStaleRequest()) {
          if (withOverlay) {
            setLoading(false)
          }
          setIsRefreshing(false)
        }
      }
    },
    [token, normalizeList, pageSize, buildInventarioListUrl, filters, sortField, sortOrder, globalFilterValue]
  )

  const fetchAllProducts = useCallback(
    async (criteria, options = {}) => {
      const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null
      const signal = options?.signal
      const isCancelled = typeof options?.isCancelled === 'function' ? options.isCancelled : () => false
      const tableFilters = options?.tableFilters ?? filters
      const tableSortField = options?.tableSortField ?? sortField
      const tableSortOrder = options?.tableSortOrder ?? sortOrder
      const ensureNotCancelled = () => {
        if (signal?.aborted || isCancelled()) throw createBulkCancelError()
      }
      const all = []
      let url = buildInventarioListUrl(criteria, {
        page: 1,
        rows: 200,
        tableFilters,
        tableSortField,
        tableSortOrder,
      })
      let total = 0

      while (url) {
        ensureNotCancelled()
        const res = await authFetch(url, { signal }, token)
        if (!res.ok) throw new Error('No se pudo obtener la lista completa de inventario.')
        ensureNotCancelled()
        const data = await res.json()
        if (Array.isArray(data)) {
          all.push(...data)
          ensureNotCancelled()
          total = total || all.length
          onProgress?.({
            loaded: all.length,
            total,
            percent: total ? Math.min(100, Math.round((all.length / total) * 100)) : 100,
          })
          url = null
        } else {
          const count = Number(data?.count ?? 0)
          if (count > 0) total = count
          const list = Array.isArray(data?.results) ? data.results : []
          all.push(...list)
          ensureNotCancelled()
          const safeTotal = total || all.length
          onProgress?.({
            loaded: all.length,
            total: safeTotal,
            percent: safeTotal ? Math.min(100, Math.round((all.length / safeTotal) * 100)) : 0,
          })
          url = data?.next || null
        }
      }

      ensureNotCancelled()
      const finalTotal = Math.max(total, all.length)
      onProgress?.({
        loaded: all.length,
        total: finalTotal,
        percent: 100,
      })

      return normalizeList(all)
    },
    [token, normalizeList, buildInventarioListUrl, filters, sortField, sortOrder]
  )

  const refreshData = () => {
    if (!lastSearchRef.current) {
      setShowSearchModal(true)
      return
    }
    if (globalSearchDebounceRef.current) {
      clearTimeout(globalSearchDebounceRef.current)
    }
    setIsGlobalSearchPending(false)
    setIsRefreshing(true)
    const currentPage = Math.floor(pageFirst / pageSize) + 1
    fetchProducts(lastSearchRef.current, currentPage, pageSize)
  }

  const fetchIvaConfig = useCallback(async () => {
    if (!token) return
    setIvaLoading(true)
    try {
      const response = await authFetch(`${API_URL}/configuracion/sistema/`, {}, token)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error('No se pudo cargar el IVA.')
      const parsed = Number(data?.iva_rate)
      setIvaRate(Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_IVA_RATE)
    } catch {
      setIvaRate(DEFAULT_IVA_RATE)
    } finally {
      setIvaLoading(false)
    }
  }, [token])

  useEffect(() => {
    fetchIvaConfig()
  }, [fetchIvaConfig])

  useEffect(() => {
    fetchLookupData()
  }, [fetchLookupData])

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
    setProducts((prev) =>
      (Array.isArray(prev) ? prev : []).map((product) => {
        const precioConIva = Number.isFinite(Number(product?.precio))
          ? Number(product.precio) * (1 + ivaRate)
          : null
        if (product?.precio_con_iva === precioConIva) return product
        return { ...product, precio_con_iva: precioConIva }
      })
    )
  }, [ivaRate])


  // ---------------- Filters ----------------

  const initFilters = useCallback((preserveSearch = false) => {
    const nextFilters = {
      global: { value: null, matchMode: FilterMatchMode.CONTAINS },
    }
    if (!preserveSearch) setGlobalFilterValue('')
    setFilters(nextFilters)
    return nextFilters
  }, [])

  useEffect(() => {
    initFilters()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const clearFilter = async () => {
    if (globalSearchDebounceRef.current) {
      clearTimeout(globalSearchDebounceRef.current)
    }
    setIsGlobalSearchPending(false)
    const nextFilters = initFilters(true)
    setSortField(null)
    setSortOrder(null)
    if (!lastSearchRef.current) return
    setPageFirst(0)
    setIsRefreshing(true)
    await fetchProducts(lastSearchRef.current, 1, pageSize, {
      tableFilters: nextFilters,
      tableSortField: null,
      tableSortOrder: null,
      globalSearchValue: globalFilterValue,
    })
  }

  const handleResetTable = () => {
    tableLayoutStore.removeItem(INVENTARIO_TABLE_COLUMNS_STORAGE_KEY)
    tableLayoutStore.removeItem(INVENTARIO_TABLE_BRANCH_COLUMNS_STORAGE_KEY)
    tableLayoutStore.removeItem(INVENTARIO_TABLE_LAYOUT_STATE_KEY)
    setSelectedColumns(visibleColumnsData)
    setSelectedBranchColumns(branchColumnsData.map((column) => column.nombrevar))
    clearFilter()
    setTableResetKey((k) => k + 1)
    opColumns.current?.hide()
  }

  const initialSearchCriteria = {
    codigo: '',
    nombre: '',
    oem: '',
    referencia: '',
    descripcion: '',
    casa_comercial: '',
    precio_min: '',
    precio_max: '',
    costo_min: '',
    costo_max: '',
    fecha_desde: '',
    fecha_hasta: '',
    stock: '',
    cantidad_min: '',
    cantidad_max: '',
    restock_bodega: false,
    restock_sucursal: '',
    producto_ids: '',
    faltan_en_sucursal: false,
    faltan_sucursal: '',
    sin_precio: false,
    sin_costo: false,
    sin_casa: false,
    sin_oem: false,
    ubic_sucursal: '',
    ubic_bodega: '',
    ubic_division: '',
    ubic_subdivision: '',
  }

  const [searchCriteria, setSearchCriteria] = useState(initialSearchCriteria)
  const [searchCasaQuery, setSearchCasaQuery] = useState('')
  const [searchCasaOptions, setSearchCasaOptions] = useState([])
  const [searchCasaLoading, setSearchCasaLoading] = useState(false)
  const [showSearchCasaDropdown, setShowSearchCasaDropdown] = useState(false)
  const [showSearchModal, setShowSearchModal] = useState(false)
  const [isGlobalSearchPending, setIsGlobalSearchPending] = useState(false)
  const lastSearchRef = useRef({ ...initialSearchCriteria })
  const didInitialSearchRef = useRef(false)
  const globalSearchDebounceRef = useRef(null)
  const globalSearchSeqRef = useRef(0)
  const [isSearchMaximized, setIsSearchMaximized] = useState(false)
  const [searchPosition, setSearchPosition] = useState({ x: 0, y: 0 })
  const [searchSize, setSearchSize] = useState({ width: 720, height: 520 })
  const searchModalRef = useRef(null)
  const searchCasaDropdownRef = useRef(null)
  const searchDrag = useRef({ active: false, offsetX: 0, offsetY: 0 })
  const searchResize = useRef({ active: false, startX: 0, startY: 0, startWidth: 0, startHeight: 0 })
  const searchSizeRef = useRef(searchSize)
  const searchPosRef = useRef(searchPosition)
  const searchRestoreRef = useRef(null)
  const SEARCH_MIN_WIDTH = 640
  const SEARCH_MIN_HEIGHT = 480
  const SEARCH_PADDING = 12

  useEffect(
    () => () => {
      if (globalSearchDebounceRef.current) {
        clearTimeout(globalSearchDebounceRef.current)
      }
    },
    []
  )
  const BULK_MODAL_PADDING = 12
  const BULK_MODAL_WIDTH = 440
  const BULK_MODAL_HEIGHT = 200

  const handleSearchInputChange = (event) => {
    const { name, value } = event.target
    setSearchCriteria((prev) => ({
      ...prev,
      [name]: value,
    }))
  }

  const searchCasas = useCallback(
    async (query) => {
      const term = String(query ?? '').trim()
      if (!term || !token) {
        setSearchCasaOptions([])
        return
      }
      setSearchCasaLoading(true)
      try {
        const response = await authFetch(
          `${API_URL}/casa-comercial/casas/?search=${encodeURIComponent(term)}&page_size=5`,
          {},
          token
        )
        if (!response.ok) throw new Error('No se pudieron cargar las casas comerciales.')
        const data = await response.json()
        const list = Array.isArray(data) ? data : data?.results || []
        setSearchCasaOptions(list)
      } catch {
        setSearchCasaOptions([])
      } finally {
        setSearchCasaLoading(false)
      }
    },
    [token]
  )

  useEffect(() => {
    if (!showSearchModal) return
    const term = searchCasaQuery.trim()
    if (!term) {
      setSearchCasaOptions([])
      return
    }
    const handle = setTimeout(() => {
      searchCasas(term)
    }, 300)
    return () => clearTimeout(handle)
  }, [searchCasaQuery, searchCasas, showSearchModal])

  useEffect(() => {
    if (!showSearchModal) return
    setSearchCasaQuery(searchCriteria.casa_comercial || '')
  }, [showSearchModal, searchCriteria.casa_comercial])

  useEffect(() => {
    if (!showSearchModal) return
    const handleClick = (event) => {
      if (
        showSearchCasaDropdown &&
        searchCasaDropdownRef.current &&
        !searchCasaDropdownRef.current.contains(event.target)
      ) {
        setShowSearchCasaDropdown(false)
      }
    }
    window.addEventListener('mousedown', handleClick, true)
    return () => window.removeEventListener('mousedown', handleClick, true)
  }, [showSearchModal, showSearchCasaDropdown])

  const handleSearchSubmit = async (event) => {
    event.preventDefault()
    if (globalSearchDebounceRef.current) {
      clearTimeout(globalSearchDebounceRef.current)
    }
    setIsGlobalSearchPending(false)
    const nextCriteria = { ...searchCriteria }
    if (nextCriteria.restock_bodega) {
      nextCriteria.restock_sucursal = nextCriteria.restock_sucursal || defaultRestockBranchId
      // Que se vea la columna Ub. de esa sucursal: ahi esta el ojo rojo.
      const locationField = `ubicacion_sucursal_${nextCriteria.restock_sucursal}`
      if (nextCriteria.restock_sucursal && !selectedBranchColumns.includes(locationField)) {
        setSelectedBranchColumns((prev) => (prev.includes(locationField) ? prev : [...prev, locationField]))
      }
      setSearchCriteria(nextCriteria)
    }
    if (nextCriteria.faltan_en_sucursal) {
      nextCriteria.faltan_sucursal = nextCriteria.faltan_sucursal || defaultFaltanBranchId
      setSearchCriteria(nextCriteria)
    }
    lastSearchRef.current = nextCriteria
    setShowSearchModal(false)
    setIsRefreshing(true)
    await fetchProducts(lastSearchRef.current, 1, pageSize, {
      tableFilters: filters,
      tableSortField: sortField,
      tableSortOrder: sortOrder,
    })
  }

  useEffect(() => {
    if (didInitialSearchRef.current) return
    if (!filters) return
    didInitialSearchRef.current = true
    setIsRefreshing(true)
    fetchProducts(lastSearchRef.current, 1, pageSize, {
      tableFilters: filters,
      tableSortField: sortField,
      tableSortOrder: sortOrder,
      globalSearchValue: getPrimeGlobalFilterValue(filters),
    })
  }, [fetchProducts, filters, pageSize, sortField, sortOrder])

  // Desde Salidas: "estos productos quedaron en 0 en la principal" -> abre la
  // busqueda Restock bodega de esa sucursal, solo con esos productos.
  const handledRestockKeyRef = useRef('')
  useEffect(() => {
    const request = pendingRestockSearch
    if (!request?.requestKey || handledRestockKeyRef.current === request.requestKey) return
    handledRestockKeyRef.current = request.requestKey
    const sucursalId = String(request.sucursalId || '').trim()
    const nextCriteria = {
      ...initialSearchCriteria,
      restock_bodega: true,
      restock_sucursal: sucursalId,
      producto_ids: (request.productoIds || []).join(','),
    }
    const locationField = `ubicacion_sucursal_${sucursalId}`
    if (sucursalId && !selectedBranchColumns.includes(locationField)) {
      setSelectedBranchColumns((prev) => (prev.includes(locationField) ? prev : [...prev, locationField]))
    }
    setSearchCriteria(nextCriteria)
    lastSearchRef.current = nextCriteria
    onPendingRestockSearchHandled?.()
    if (didInitialSearchRef.current) {
      setIsRefreshing(true)
      fetchProducts(nextCriteria, 1, pageSize, {
        tableFilters: filters,
        tableSortField: sortField,
        tableSortOrder: sortOrder,
      })
    }
  }, [pendingRestockSearch]) // eslint-disable-line react-hooks/exhaustive-deps


  // ---------------- Row selection (Prime) ----------------
  const [selectedRows, setSelectedRows] = useState([])

  const selectedRowIds = useMemo(
    () => (selectedRows || []).map((row) => normId(row?.id)).filter(Boolean),
    [selectedRows]
  )

  const allRowIds = useMemo(() => products.map((row) => normId(row?.id)).filter(Boolean), [products])
  const allRowsSelected = allRowIds.length > 0 && allRowIds.every((id) => selectedRowIds.includes(id))

  useEffect(() => {
    const saved = memoryStore.getItem('inventario-v2-table-selected-rows')
    if (!saved) return
    try {
      const parsed = JSON.parse(saved)
      const ids = (parsed.selectedRowIds || []).map(normId).filter(Boolean)
      memoryStore.setItem('inventario-v2-table-selected-rows-pending', JSON.stringify({ ids }))
    } catch {
      memoryStore.removeItem('inventario-v2-table-selected-rows')
      memoryStore.removeItem('inventario-v2-table-selected-rows-pending')
    }
  }, [])

  useEffect(() => {
    const pending = memoryStore.getItem('inventario-v2-table-selected-rows-pending')
    if (!pending) return
    try {
      const parsed = JSON.parse(pending)
      const ids = (parsed.ids || []).map(normId).filter(Boolean)
      if (!ids.length) {
        setSelectedRows([])
        memoryStore.removeItem('inventario-v2-table-selected-rows-pending')
        return
      }
      const map = new Map(products.map((row) => [normId(row?.id), row]))
      const rows = ids.map((id) => map.get(id)).filter(Boolean)
      setSelectedRows(rows)
      memoryStore.removeItem('inventario-v2-table-selected-rows-pending')
    } catch {
      memoryStore.removeItem('inventario-v2-table-selected-rows-pending')
    }
  }, [products])

  useEffect(() => {
    try {
      memoryStore.setItem(
        'inventario-v2-table-selected-rows',
        JSON.stringify({
          selectedRowIds,
          allRowsSelected,
        })
      )
    } catch {
      // no-op
    }
  }, [selectedRowIds, allRowsSelected])

  const selectionColStyle = useMemo(
    () => ({
      width: '40px',
      minWidth: '40px',
      maxWidth: '40px',
      textAlign: 'center',
    }),
    []
  )

  const clearLocationHoverHideTimer = useCallback(() => {
    if (!locationHoverHideTimeoutRef.current) return
    clearTimeout(locationHoverHideTimeoutRef.current)
    locationHoverHideTimeoutRef.current = null
  }, [])

  const hideLocationHoverCard = useCallback(() => {
    clearLocationHoverHideTimer()
    setLocationHoverCard(null)
  }, [clearLocationHoverHideTimer])

  const scheduleHideLocationHoverCard = useCallback(() => {
    clearLocationHoverHideTimer()
    locationHoverHideTimeoutRef.current = setTimeout(() => {
      locationHoverHideTimeoutRef.current = null
      setLocationHoverCard(null)
    }, 120)
  }, [clearLocationHoverHideTimer])

  const showLocationHoverCard = useCallback(
    (event, locationPayload) => {
      const extraLocations = Array.isArray(locationPayload?.ubicaciones_adicionales)
        ? locationPayload.ubicaciones_adicionales
        : []
      if (!extraLocations.length) {
        hideLocationHoverCard()
        return
      }

      clearLocationHoverHideTimer()
      const rect = event?.currentTarget?.getBoundingClientRect?.()
      if (!rect) return

      let left = rect.right + 10
      if (left + LOCATION_HOVER_CARD_WIDTH > window.innerWidth - LOCATION_HOVER_CARD_MARGIN) {
        left = Math.max(
          LOCATION_HOVER_CARD_MARGIN,
          rect.left - LOCATION_HOVER_CARD_WIDTH - 10
        )
      }

      const maxTop = Math.max(window.innerHeight - 260, LOCATION_HOVER_CARD_MARGIN)
      const top = Math.min(
        Math.max(rect.top - 8, LOCATION_HOVER_CARD_MARGIN),
        maxTop
      )

      setLocationHoverCard({
        left,
        top,
        ubicaciones: extraLocations,
      })
    },
    [clearLocationHoverHideTimer, hideLocationHoverCard]
  )

  useEffect(
    () => () => {
      clearLocationHoverHideTimer()
    },
    [clearLocationHoverHideTimer]
  )

  useEffect(() => {
    const handleScroll = () => {
      hideLocationHoverCard()
    }

    window.addEventListener('scroll', handleScroll, true)
    return () => window.removeEventListener('scroll', handleScroll, true)
  }, [hideLocationHoverCard])

  const clearOemHoverHideTimer = useCallback(() => {
    if (!oemHoverHideTimeoutRef.current) return
    clearTimeout(oemHoverHideTimeoutRef.current)
    oemHoverHideTimeoutRef.current = null
  }, [])

  const hideOemHoverCard = useCallback(() => {
    clearOemHoverHideTimer()
    setOemHoverCard(null)
  }, [clearOemHoverHideTimer])

  const scheduleHideOemHoverCard = useCallback(() => {
    clearOemHoverHideTimer()
    oemHoverHideTimeoutRef.current = setTimeout(() => {
      oemHoverHideTimeoutRef.current = null
      setOemHoverCard(null)
    }, 120)
  }, [clearOemHoverHideTimer])

  const showOemHoverCard = useCallback(
    (event, codes) => {
      if (!codes.length) {
        hideOemHoverCard()
        return
      }
      clearOemHoverHideTimer()
      const rect = event?.currentTarget?.getBoundingClientRect?.()
      if (!rect) return

      let left = rect.right + 10
      if (left + OEM_HOVER_CARD_WIDTH > window.innerWidth - OEM_HOVER_CARD_MARGIN) {
        left = Math.max(OEM_HOVER_CARD_MARGIN, rect.left - OEM_HOVER_CARD_WIDTH - 10)
      }

      const estimatedHeight = Math.min(
        80 + codes.length * 29,
        window.innerHeight - 2 * OEM_HOVER_CARD_MARGIN
      )
      let top = rect.top - 8
      if (top + estimatedHeight > window.innerHeight - OEM_HOVER_CARD_MARGIN) {
        top = window.innerHeight - OEM_HOVER_CARD_MARGIN - estimatedHeight
      }
      top = Math.max(OEM_HOVER_CARD_MARGIN, top)

      setOemHoverCard({ left, top, codes })
    },
    [clearOemHoverHideTimer, hideOemHoverCard]
  )

  useEffect(
    () => () => {
      clearOemHoverHideTimer()
    },
    [clearOemHoverHideTimer]
  )

  useEffect(() => {
    const handleScroll = () => hideOemHoverCard()
    window.addEventListener('scroll', handleScroll, true)
    return () => window.removeEventListener('scroll', handleScroll, true)
  }, [hideOemHoverCard])

  // Hover con el resto de referencias de un producto -- igual que OEM: un
  // producto puede tener varias, la celda solo muestra las primeras.
  const clearReferenciaHoverHideTimer = useCallback(() => {
    if (!referenciaHoverHideTimeoutRef.current) return
    clearTimeout(referenciaHoverHideTimeoutRef.current)
    referenciaHoverHideTimeoutRef.current = null
  }, [])

  const hideReferenciaHoverCard = useCallback(() => {
    clearReferenciaHoverHideTimer()
    setReferenciaHoverCard(null)
  }, [clearReferenciaHoverHideTimer])

  const scheduleHideReferenciaHoverCard = useCallback(() => {
    clearReferenciaHoverHideTimer()
    referenciaHoverHideTimeoutRef.current = setTimeout(() => {
      referenciaHoverHideTimeoutRef.current = null
      setReferenciaHoverCard(null)
    }, 120)
  }, [clearReferenciaHoverHideTimer])

  const showReferenciaHoverCard = useCallback(
    (event, codes) => {
      if (!codes.length) {
        hideReferenciaHoverCard()
        return
      }
      clearReferenciaHoverHideTimer()
      const rect = event?.currentTarget?.getBoundingClientRect?.()
      if (!rect) return

      let left = rect.right + 10
      if (left + OEM_HOVER_CARD_WIDTH > window.innerWidth - OEM_HOVER_CARD_MARGIN) {
        left = Math.max(OEM_HOVER_CARD_MARGIN, rect.left - OEM_HOVER_CARD_WIDTH - 10)
      }

      const estimatedHeight = Math.min(
        80 + codes.length * 29,
        window.innerHeight - 2 * OEM_HOVER_CARD_MARGIN
      )
      let top = rect.top - 8
      if (top + estimatedHeight > window.innerHeight - OEM_HOVER_CARD_MARGIN) {
        top = window.innerHeight - OEM_HOVER_CARD_MARGIN - estimatedHeight
      }
      top = Math.max(OEM_HOVER_CARD_MARGIN, top)

      setReferenciaHoverCard({ left, top, codes })
    },
    [clearReferenciaHoverHideTimer, hideReferenciaHoverCard]
  )

  useEffect(
    () => () => {
      clearReferenciaHoverHideTimer()
    },
    [clearReferenciaHoverHideTimer]
  )

  useEffect(() => {
    const handleScroll = () => hideReferenciaHoverCard()
    window.addEventListener('scroll', handleScroll, true)
    return () => window.removeEventListener('scroll', handleScroll, true)
  }, [hideReferenciaHoverCard])

  // ---------------- quantityBody helper ----------------
  const [permittedBranchIds, setPermittedBranchIds] = useState(null)

  const quantityBody = useCallback((rowData, field, branchId = null) => {
    const qty = rowData?.[field]
    const n = Number(qty)
    const isEmpty = !Number.isFinite(n) || n === 0
    const isUserScoped = permittedBranchIds instanceof Set
    const isScoped = isUserScoped && (
      branchId != null
        ? permittedBranchIds.has(String(branchId))
        : true
    )
    // Dos parentesis por sucursal:
    // - Traslados en camino (azul): aun no estan en el stock.
    // - Importacion (naranja): lo que llego y falta contar/ubicar (ya esta en
    //   el stock y se puede vender, por eso sale del numero principal) mas lo
    //   que viene en camino de una importacion.
    // Al pasar el mouse, de que documentos vienen.
    const transit = branchId != null ? rowData?.[`en_camino_sucursal_${branchId}`] : null
    const transitDocs = Array.isArray(transit?.documentos) ? transit.documentos : []
    const sumDocs = (docs) => docs.reduce((sum, doc) => sum + Number(doc?.cantidad || 0), 0)
    const docLabel = (doc) => String(doc?.codigo || `#${doc?.id}`).trim()
    const trasladoDocs = transitDocs.filter((doc) => doc?.tipo !== 'importacion')
    const importDocs = transitDocs.filter((doc) => doc?.tipo === 'importacion')
    const trasladoTotal = sumDocs(trasladoDocs)
    const porContarTotal = sumDocs(importDocs.filter((doc) => doc?.llego))
    const importEnCaminoTotal = sumDocs(importDocs.filter((doc) => !doc?.llego))
    const importTotal = porContarTotal + importEnCaminoTotal
    const trasladoTooltip = trasladoTotal > 0
      ? [`Traslados en camino: ${trasladoTotal}`, ...trasladoDocs.map((doc) => `Traslado ${docLabel(doc)}: ${Number(doc?.cantidad || 0)}`)].join(' · ')
      : ''
    const importTooltip = importTotal > 0
      ? [
        [
          porContarTotal > 0 && `Importación por ubicar: ${porContarTotal} (ya se pueden vender, falta contarlas)`,
          importEnCaminoTotal > 0 && `Importación en camino: ${importEnCaminoTotal}`,
        ].filter(Boolean).join(' · '),
        ...importDocs.map((doc) => `Importación ${docLabel(doc)}: ${Number(doc?.cantidad || 0)}${doc?.llego ? ' por ubicar' : ' en camino'}`),
      ].join(' · ')
      : ''
    const shown = Number.isFinite(n) ? Math.max(0, n - porContarTotal) : 0
    // En taller (verde): despachado a ordenes de trabajo abiertas. Ya salio
    // del stock (no se puede vender ni sacar en otra salida).
    const taller = branchId != null ? rowData?.[`en_taller_sucursal_${branchId}`] : null
    const tallerTotal = Number(taller?.cantidad || 0)
    const tallerTooltip = tallerTotal > 0
      ? [
        `En taller: ${tallerTotal} (no se pueden vender)`,
        ...(Array.isArray(taller?.documentos) ? taller.documentos : []).map(
          (doc) => `Orden #${String(doc?.numero || '').padStart(5, '0')}${doc?.placa ? ` (${doc.placa})` : ''}: ${Number(doc?.cantidad || 0)}`
        ),
      ].join(' · ')
      : ''
    // Otra sucursal con stock: doble clic pide un traslado de este producto
    // (abre la solicitud llena en Entradas; nada se guarda hasta confirmar).
    // Pedidos rapidos: solo desde sucursales con ese permiso (null = todas).
    const sucursalesPedido = Array.isArray(pedidoRapidoBranchIds)
      ? pedidoRapidoBranchIds.map(String).filter((id) => id !== String(branchId) && (!isUserScoped || permittedBranchIds.has(id)))
      : null
    const puedePedir = (Boolean(onRequestTraslado) || pedidoRapidoEnInventario) && branchId != null && shown > 0 && !(isUserScoped && isScoped)
      && (sucursalesPedido === null || sucursalesPedido.length > 0)
    const branchNombre = puedePedir ? String(branches.find((b) => String(b.id) === String(branchId))?.nombre || '').trim() : ''
    const propiasIds = puedePedir
      ? (sucursalesPedido ?? (isUserScoped ? [...permittedBranchIds].filter((id) => String(id) !== String(branchId)) : []))
      : []
    // Consulta (con cache corto) lo ya pedido; se adelanta al pasar el mouse.
    const consultarYaPedido = () => {
      const productoId = rowData?.producto_id ?? rowData?.id
      const key = `${productoId}|${branchId}|${propiasIds.join(',')}`
      const cache = yaPedidoCacheRef.current
      const hit = cache.get(key)
      if (hit && Date.now() - hit.at < 20000) return hit.promise
      const params = new URLSearchParams({
        sucursal_proveedora_id: String(branchId),
        producto_id: String(productoId),
        sucursal_solicitante_ids: propiasIds.map(String).join(','),
      })
      const promise = authFetch(`${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/ya-pedido/?${params.toString()}`, {}, token)
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null)
      cache.set(key, { at: Date.now(), promise })
      return promise
    }
    const handlePedir = puedePedir
      ? (event) => {
        event.stopPropagation()
        const propias = sucursalesPedido
          ?? (isUserScoped ? [...permittedBranchIds].filter((id) => String(id) !== String(branchId)) : [])
        const pedido = {
          sucursalProveedoraId: String(branchId),
          sucursalSolicitanteId: propias.length ? String(propias[0]) : '',
          producto: { id: rowData?.producto_id ?? rowData?.id, codigo: rowData?.codigo || '', nombre: rowData?.nombre || '' },
        }
        const abrir = (extra = {}) => {
          if (pedidoRapidoEnInventario) {
            setPedidoRapidoLocal({ ...pedido, ...extra, sucursalId: pedido.sucursalSolicitanteId, requestKey: `${Date.now()}` })
            return
          }
          onRequestTraslado({ ...pedido, ...extra })
        }
        // Si ya hay un pedido guardado/pendiente de este producto a esa
        // sucursal, avisa y deja pedir solo lo que queda.
        consultarYaPedido()
          .then((data) => {
            yaPedidoCacheRef.current.clear()
            const total = Number(data?.total || 0)
            if (total <= 0) {
              abrir()
              return
            }
            const quedan = Math.max(0, shown - total)
            setYaPedisteCantidad('1')
            setYaPediste({
              total,
              quedan,
              codigo: rowData?.codigo || '',
              sucursal: branchNombre || 'esta sucursal',
              documentos: Array.isArray(data?.documentos) ? data.documentos : [],
              abrir,
            })
          })
      }
      : undefined
    return (
      <span
        className={`inventario-v2__quantity-wrap${puedePedir ? ' inventario-v2__quantity-wrap--pedir' : ''}`}
        onDoubleClick={handlePedir}
        onMouseEnter={puedePedir ? consultarYaPedido : undefined}
        data-title={puedePedir ? `Doble clic: pedir traslado de ${rowData?.codigo || 'este producto'} desde ${branchNombre || 'esta sucursal'}` : undefined}
      >
        <span
          className={`inventario-v2__quantity${
            isEmpty || shown === 0 ? ' inventario-v2__quantity--empty' : ' inventario-v2__quantity--has-value'
          }${isScoped ? ' inventario-v2__quantity--scoped' : ''}`}
        >
          {shown}
        </span>
        {trasladoTotal > 0 && (
          <span className="inventario-v2__in-transit" data-pr-tooltip={trasladoTooltip} aria-label={trasladoTooltip}>
            {`(${trasladoTotal})`}
          </span>
        )}
        {importTotal > 0 && (
          <span
            className="inventario-v2__in-transit inventario-v2__in-transit--importacion"
            data-pr-tooltip={importTooltip}
            aria-label={importTooltip}
          >
            {`(${importTotal})`}
          </span>
        )}
        {tallerTotal > 0 && (
          <span
            className="inventario-v2__in-transit inventario-v2__in-transit--taller"
            data-pr-tooltip={tallerTooltip}
            aria-label={tallerTooltip}
          >
            {`(${tallerTotal})`}
          </span>
        )}
      </span>
    )
  }, [permittedBranchIds, onRequestTraslado, branches, pedidoRapidoBranchIds, pedidoRapidoEnInventario, token])

  const locationBody = useCallback(
    (rowData, branch) => {
      const locationPayload = rowData?.[`ubicacion_sucursal_${branch.id}`]
      const principalLabel = String(
        locationPayload?.ubicacion_principal || locationPayload?.principal?.ubicacion || ''
      ).trim()
      const principalBodega = String(locationPayload?.principal?.bodega_nombre || '').trim()
      const extraLocations = Array.isArray(locationPayload?.ubicaciones_adicionales)
        ? locationPayload.ubicaciones_adicionales
        : []
      const normalizedLocations = [
        principalLabel
          ? {
            bodega_nombre: principalBodega,
            ubicacion: principalLabel,
            cantidad: normalizeNumber(locationPayload?.principal?.cantidad),
            stock_bajo: Boolean(locationPayload?.principal?.stock_bajo),
          }
          : null,
        ...extraLocations.map((location) => ({
          bodega_nombre: String(location?.bodega_nombre || '').trim(),
          ubicacion: String(location?.ubicacion || '').trim(),
          cantidad: normalizeNumber(location?.cantidad),
          stock_bajo: Boolean(location?.stock_bajo),
        })),
      ].filter((location) => location?.ubicacion)
      const hasLowStock = Boolean(locationPayload?.tiene_stock_bajo)
      const enPorEncontrar = normalizeNumber(locationPayload?.en_por_encontrar)

      if (!normalizedLocations.length) {
        return (
          <span className="cell-tooltip" style={{ color: '#9ca3af' }}>
            -
          </span>
        )
      }

      const mainLocation = normalizedLocations[0]
      const hasMoreDetail = normalizedLocations.length > 1
      const displayLabel = mainLocation.ubicacion
      const tooltip = [
        [mainLocation.bodega_nombre, mainLocation.ubicacion].filter(Boolean).join(' / ') || mainLocation.ubicacion,
        `Cantidad: ${formatLocationQuantity(mainLocation?.cantidad)}`,
      ]
        .filter(Boolean)
        .join(' | ')

      return (
        <div className="inventario-v2__location-cell">
          <div className="inventario-v2__location-lines">
            <span
              className="cell-tooltip inventario-v2__location-main"
              data-pr-tooltip={tooltip}
            >
              {displayLabel}
            </span>
            {/* Lo que esta en TEMPORAL (no lo encontraron en una revision) se
                ve en la celda: si no, parecia ya ubicado. */}
            {enPorEncontrar > 0 && !locationPayload?.principal_es_temporal && (
              <span
                className="inventario-v2__location-temporal"
                data-title={`${enPorEncontrar} por encontrar: no las encontraron en una revisión. Al ubicarlas, muévelas de POR ENCONTRAR a su ubicación.`}
              >
                {`POR ENCONTRAR ${enPorEncontrar}`}
              </span>
            )}
          </div>

          {hasMoreDetail ? (
            <button
              type="button"
              className={`inventario-v2__location-eye${hasLowStock ? ' inventario-v2__location-eye--low' : ''}`}
              aria-label={`Ver otras ubicaciones en ${branch.nombre}${hasLowStock ? ' (otra ubicacion tiene mas que la principal)' : ''}`}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
              }}
              onMouseDown={(event) => event.stopPropagation()}
              onMouseEnter={(event) =>
                showLocationHoverCard(event, { ubicaciones_adicionales: normalizedLocations })
              }
              onMouseLeave={scheduleHideLocationHoverCard}
              onFocus={(event) =>
                showLocationHoverCard(event, { ubicaciones_adicionales: normalizedLocations })
              }
              onBlur={scheduleHideLocationHoverCard}
            >
              <i className="pi pi-eye" />
            </button>
          ) : null}
        </div>
      )
    },
    [scheduleHideLocationHoverCard, showLocationHoverCard]
  )

  const oemBodyTemplate = useCallback(
    (rowData) => {
      const codes = Array.isArray(rowData?.oem_codes_list) ? rowData.oem_codes_list : []
      if (!codes.length) {
        return <span className="cell-tooltip" style={{ color: '#9ca3af' }}>-</span>
      }
      const allLabel = codes.join(', ')
      const displayLabel = codes.length > 2 ? codes.slice(0, 2).join(', ') + '...' : allLabel
      return (
        <div className="inventario-v2__location-cell">
          <span className="cell-tooltip inventario-v2__location-main" title={allLabel}>{displayLabel}</span>
          {codes.length > 2 ? (
            <button
              type="button"
              className="inventario-v2__location-eye"
              aria-label="Ver todos los OEM"
              onClick={(event) => { event.preventDefault(); event.stopPropagation() }}
              onMouseDown={(event) => event.stopPropagation()}
              onMouseEnter={(event) => showOemHoverCard(event, codes)}
              onMouseLeave={scheduleHideOemHoverCard}
              onFocus={(event) => showOemHoverCard(event, codes)}
              onBlur={scheduleHideOemHoverCard}
            >
              <i className="pi pi-eye" />
            </button>
          ) : null}
        </div>
      )
    },
    [scheduleHideOemHoverCard, showOemHoverCard]
  )

  const referenciaBodyTemplate = useCallback(
    (rowData) => {
      const codes = Array.isArray(rowData?.referencias_list) ? rowData.referencias_list : []
      if (!codes.length) {
        return <span className="cell-tooltip" style={{ color: '#9ca3af' }}>-</span>
      }
      const allLabel = codes.join(', ')
      const displayLabel = codes.length > 2 ? codes.slice(0, 2).join(', ') + '...' : allLabel
      return (
        <div className="inventario-v2__location-cell">
          <span className="cell-tooltip inventario-v2__location-main" title={allLabel}>{displayLabel}</span>
          {codes.length > 2 ? (
            <button
              type="button"
              className="inventario-v2__location-eye"
              aria-label="Ver todas las referencias"
              onClick={(event) => { event.preventDefault(); event.stopPropagation() }}
              onMouseDown={(event) => event.stopPropagation()}
              onMouseEnter={(event) => showReferenciaHoverCard(event, codes)}
              onMouseLeave={scheduleHideReferenciaHoverCard}
              onFocus={(event) => showReferenciaHoverCard(event, codes)}
              onBlur={scheduleHideReferenciaHoverCard}
            >
              <i className="pi pi-eye" />
            </button>
          ) : null}
        </div>
      )
    },
    [scheduleHideReferenciaHoverCard, showReferenciaHoverCard]
  )

  function resolveSelectedColumnConfig(column) {
      let bodyTemplate = (rowData) => cellWithTooltip(rowData, column.nombrevar)
      let className = 'column-max-min-width'
      const isCodigoColumn = column.nombrevar === 'codigo'
      let columnHeader = column.header

      switch (column.nombrevar) {
        case 'codigo':
          bodyTemplate = (rowData) => codigoBodyTemplate(rowData)
          columnHeader = (
            <div className="codigo-column-header">
              <span className="codigo-column-header__label">{column.header}</span>
              <button
                type="button"
                className={`codigo-column-header-btn${isCodigoColumnFrozen ? ' codigo-column-header-btn--active' : ''}`}
                onClick={(event) => {
                  event.stopPropagation()
                  toggleCodigoColumnFrozen()
                }}
                title={isCodigoColumnFrozen ? 'Desanclar columna de código' : 'Anclar columna de código'}
              >
                <i className="pi pi-thumbtack" />
              </button>
            </div>
          )
          break
        case 'nombre':
          bodyTemplate = (rowData) => cellWithTooltip(rowData, column.nombrevar)
          break
        case 'precio':
        case 'precio_con_iva':
        case 'costo_minimo':
          bodyTemplate = (rowData) => {
            if (column.nombrevar === 'precio_con_iva' && ivaLoading) {
              return (
                <span className="cell-tooltip" data-pr-tooltip="...">
                  ...
                </span>
              )
            }
            return numericBodyTemplate(rowData, column.nombrevar)
          }
          className = 'column-max-min-width--small'
          break
        default:
          bodyTemplate = (rowData) => cellWithTooltip(rowData, column.nombrevar)
          break
      }

      return {
        bodyTemplate,
        className,
        isCodigoColumn,
        columnHeader,
      }
  }

  function renderHeaderColumnGroup() {
    if (!branches.length) return null

    return (
      <ColumnGroup>
        <Row className="inventario-v2__header-row inventario-v2__header-row--top">
          <Column
            selectionMode="multiple"
            frozen
            rowSpan={2}
            headerClassName="row-selection-column inventario-v2__header-span"
            style={selectionColStyle}
            headerStyle={selectionColStyle}
            exportable={false}
            reorderable={false}
            resizable={false}
          />

          {selectedColumns.map((column) => {
            const { className, isCodigoColumn, columnHeader } = resolveSelectedColumnConfig(column)
            return (
              <Column
                key={`header_static_${column.nombrevar}`}
                field={column.nombrevar}
                header={columnHeader}
                sortable
                reorderable
                frozen={isCodigoColumn && isCodigoColumnFrozen}
                rowSpan={2}
                className={`${className} inventario-v2__header-span`}
                style={{ minWidth: '32px' }}
              />
            )
          })}

          {branches.map((branch) => (
            <Column
              key={`header_branch_group_${branch.id}`}
              header={abbreviateBranchName(branch.nombre)}
              colSpan={2}
              reorderable={false}
              resizable={false}
              className="inventario-v2__branch-group-header"
            />
          ))}

          <Column
            key="header_total_group"
            field="total_general"
            header="Total"
            sortable
            reorderable={false}
            rowSpan={2}
            className="column-max-min-width--small inventario-v2__header-span inventario-v2__total-col"
            style={{ minWidth: '32px' }}
          />
        </Row>

        <Row className="inventario-v2__header-row inventario-v2__header-row--sub">
          {branches.reduce((items, branch) => {
            items.push(
              <Column
                key={`header_branch_qty_${branch.id}`}
                field={`sucursal_${branch.id}`}
                header={abbreviateBranchName(branch.nombre)}
                sortable
                reorderable={false}
                className="column-max-min-width--small inventario-v2__qty-col inventario-v2__branch-subheader"
                style={{ minWidth: '32px' }}
              />
            )
            items.push(
              <Column
                key={`header_branch_location_${branch.id}`}
                field={`ubicacion_sucursal_${branch.id}`}
                header={`Ub. ${abbreviateBranchName(branch.nombre)}`}
                sortable
                reorderable={false}
                className="column-max-min-width inventario-v2__location-col inventario-v2__branch-subheader"
                style={{ width: '180px' }}
              />
            )
            return items
          }, [])}
        </Row>
      </ColumnGroup>
    )
  }

  // ---------------- Columns ----------------
  const columnsData = useMemo(
    () => [
      { nombrevar: 'codigo', header: 'Código', filterPlaceholder: 'Buscar por código' },
      { nombrevar: 'nombre', header: 'Descripción', filterPlaceholder: 'Buscar por descripción' },
      { nombrevar: 'precio', header: 'PVP', filterPlaceholder: 'Buscar por precio' },
      { nombrevar: 'precio_con_iva', header: 'PVP +IVA', filterPlaceholder: 'Buscar por precio + IVA' },
      { nombrevar: 'costo_minimo', header: 'Costo', filterPlaceholder: 'Buscar por costo' },
      { nombrevar: 'referencia', header: 'Referencia', filterPlaceholder: 'Buscar por referencia' },
      { nombrevar: 'oem_codes', header: 'OEM', filterPlaceholder: 'Buscar por OEM' },
      { nombrevar: 'casa_comercial_nombre', header: 'Casa comercial', filterPlaceholder: 'Buscar por casa comercial' },
    ],
    []
  )
  const visibleColumnsData = useMemo(
    () => (canSeeCost ? columnsData : columnsData.filter((column) => column.nombrevar !== 'costo_minimo')),
    [canSeeCost, columnsData]
  )
  const branchColumnsData = useMemo(
    () =>
      branches.flatMap((branch) => {
        const isLocationPermitted = !(permittedBranchIds instanceof Set) || permittedBranchIds.has(String(branch.id))
        const cols = [
          {
            nombrevar: `sucursal_${branch.id}`,
            header: `Cantidad ${branch.nombre}`,
            branchId: branch.id,
            columnType: 'quantity',
          },
        ]
        if (isLocationPermitted) {
          cols.push({
            nombrevar: `ubicacion_sucursal_${branch.id}`,
            header: `Ubicacion ${branch.nombre}`,
            branchId: branch.id,
            columnType: 'location',
          })
        }
        return cols
      }),
    [branches, permittedBranchIds]
  )
  const branchColumnsByField = useMemo(
    () => new Map(branchColumnsData.map((column) => [column.nombrevar, column])),
    [branchColumnsData]
  )

  const [selectedColumns, setSelectedColumns] = useState(() => visibleColumnsData)
  const [selectedBranchColumns, setSelectedBranchColumns] = useState([])
  const [processedRows, setProcessedRows] = useState(null)

  const hasRestoredBranchColumnsRef = useRef(false)

  useEffect(() => {
    if (!branchColumnsData.length) {
      setSelectedBranchColumns([])
      return
    }

    const defaultBranchColumns = branchColumnsData.map((column) => column.nombrevar)
    const availableFields = new Set(defaultBranchColumns)

    if (!hasRestoredBranchColumnsRef.current) {
      hasRestoredBranchColumnsRef.current = true
      const stored = tableLayoutStore.getItem(INVENTARIO_TABLE_BRANCH_COLUMNS_STORAGE_KEY)
      if (stored != null) {
        try {
          const parsed = JSON.parse(stored)
          if (Array.isArray(parsed)) {
            // Respect the saved selection exactly, even if the user hid every
            // branch column on purpose — only drop fields that no longer exist.
            setSelectedBranchColumns(parsed.filter((field) => availableFields.has(field)))
            return
          }
        } catch {
          // Ignore malformed stored value and fall back to defaults below.
        }
      }
      setSelectedBranchColumns(defaultBranchColumns)
      return
    }

    setSelectedBranchColumns((prev) =>
      (Array.isArray(prev) ? prev : []).filter((field) => availableFields.has(field))
    )
  }, [branchColumnsData])

  const hasRestoredColumnsRef = useRef(false)

  useEffect(() => {
    const availableFields = new Set(visibleColumnsData.map((column) => column.nombrevar))

    if (!hasRestoredColumnsRef.current) {
      hasRestoredColumnsRef.current = true
      const stored = tableLayoutStore.getItem(INVENTARIO_TABLE_COLUMNS_STORAGE_KEY)
      if (stored) {
        const parsed = JSON.parse(stored)
        const migrated = (Array.isArray(parsed) ? parsed : []).map((col) => {
          if (col?.nombrevar !== 'casas_comerciales_count') return col
          return { ...col, nombrevar: 'casa_comercial_nombre' }
        })
        const columnsByField = new Map(visibleColumnsData.map((column) => [column.nombrevar, column]))
        const visibleColumns = migrated
          .map((column) => columnsByField.get(column?.nombrevar))
          .filter(Boolean)
        setSelectedColumns(visibleColumns.length ? visibleColumns : visibleColumnsData)
        return
      }
      setSelectedColumns(visibleColumnsData)
      return
    }

    setSelectedColumns((prev) => {
      const filtered = (Array.isArray(prev) ? prev : []).filter((column) => availableFields.has(column?.nombrevar))
      if (!filtered.length) return visibleColumnsData
      if (filtered.length === prev.length) return prev
      return filtered
    })
  }, [visibleColumnsData])

  const handleCheckboxChangeColumn = (column) => {
    const next = selectedColumns.some((c) => c.nombrevar === column.nombrevar)
      ? selectedColumns.filter((c) => c.nombrevar !== column.nombrevar)
      : [...selectedColumns, column]
    setSelectedColumns(next)
    tableLayoutStore.setItemNow(INVENTARIO_TABLE_COLUMNS_STORAGE_KEY, JSON.stringify(next))
  }

  const handleCheckboxChangeBranchColumn = useCallback((column) => {
    const field = column?.nombrevar
    if (!field) return

    setSelectedBranchColumns((prev) => {
      const prevList = Array.isArray(prev) ? prev : []
      const next = prevList.includes(field)
        ? prevList.filter((item) => item !== field)
        : [...prevList, field]
      tableLayoutStore.setItemNow(INVENTARIO_TABLE_BRANCH_COLUMNS_STORAGE_KEY, JSON.stringify(next))
      return next
    })
  }, [])

  const toggleCodigoColumnFrozen = useCallback(() => {
    setIsCodigoColumnFrozen((prev) => !prev)
  }, [])

  const handleOrderChange = (e) => {
    const columnOrder = e.columns.map((col) => col.props.field).filter(Boolean)

    const sortedColumns = columnOrder.map((field) => selectedColumns.find((c) => c.nombrevar === field)).filter(Boolean)
    setSelectedColumns(sortedColumns)
    tableLayoutStore.setItemNow(INVENTARIO_TABLE_COLUMNS_STORAGE_KEY, JSON.stringify(sortedColumns))

    const branchFieldSet = new Set(selectedBranchColumns)
    const sortedBranchColumns = columnOrder.filter((field) => branchFieldSet.has(field))
    if (sortedBranchColumns.length) {
      setSelectedBranchColumns(sortedBranchColumns)
      tableLayoutStore.setItemNow(INVENTARIO_TABLE_BRANCH_COLUMNS_STORAGE_KEY, JSON.stringify(sortedBranchColumns))
    }
  }

  // El Excel/PDF sale tal cual la tabla en pantalla: las mismas columnas (las
  // generales, luego cantidad y ubicacion por sucursal, y el Total), en el mismo
  // orden y con los mismos nombres y valores que se ven.
  const exportColumns = useMemo(() => {
    const generalColumns = selectedColumns.map((col) => ({ key: col.nombrevar, header: col.header }))
    const branchColumns = selectedBranchColumns.reduce((list, field) => {
      const colInfo = branchColumnsByField.get(field)
      const branch = colInfo ? branches.find((b) => String(b.id) === String(colInfo.branchId)) : null
      if (!colInfo || !branch) return list
      const short = abbreviateBranchName(branch.nombre)
      list.push({
        key: field,
        header: colInfo.columnType === 'location' ? `Ub. ${short}` : short,
      })
      return list
    }, [])
    return [...generalColumns, ...branchColumns, { key: 'total_general', header: 'Total' }]
  }, [selectedColumns, selectedBranchColumns, branchColumnsByField, branches])

  const formatDecimal = (value) => {
    const num = Number(value)
    return Number.isFinite(num) ? num.toFixed(2) : ''
  }

  const getExportValue = useCallback(
    (row, field) => {
      switch (field) {
        case 'casa_comercial_nombre':
          return row?.casa_comercial_nombre ?? row?.casas_comerciales_nombres ?? ''
        case 'precio':
        case 'precio_con_iva':
        case 'costo_minimo':
          return formatDecimal(row?.[field])
        case 'oem_codes': {
          const codes = Array.isArray(row?.oem_codes_list) ? row.oem_codes_list : []
          return codes.length ? codes.join(', ') : (row?.oem_codes ?? '')
        }
        case 'referencia': {
          const codes = Array.isArray(row?.referencias_list) ? row.referencias_list : []
          return codes.length ? codes.join(', ') : (row?.referencia ?? '')
        }
        case 'total_general': {
          const total = Number(row?.[field])
          return Number.isFinite(total) ? total : ''
        }
        default: {
          if (field.startsWith('ubicacion_sucursal_')) {
            const payload = row?.[field]
            const principal = String(payload?.ubicacion_principal || payload?.principal?.ubicacion || '').trim()
            const extras = Array.isArray(payload?.ubicaciones_adicionales) ? payload.ubicaciones_adicionales : []
            const labels = [
              principal ? { ubicacion: principal, cantidad: payload?.principal?.cantidad } : null,
              ...extras.map((location) => ({ ubicacion: String(location?.ubicacion || '').trim(), cantidad: location?.cantidad })),
            ].filter((location) => location?.ubicacion)
            const text = labels.length === 1
              ? labels[0].ubicacion
              : labels.map((location) => `${location.ubicacion} (${formatLocationQuantity(location.cantidad)})`).join(' | ')
            const porEncontrar = normalizeNumber(payload?.en_por_encontrar)
            return porEncontrar > 0 && !payload?.principal_es_temporal
              ? [text, `POR ENCONTRAR ${porEncontrar}`].filter(Boolean).join(' · ')
              : text
          }
          if (field.startsWith('sucursal_')) {
            const qty = Number(row?.[field])
            if (!Number.isFinite(qty)) return ''
            // Igual que la pantalla: lo que llego de una importacion y falta
            // contar no cuenta en el numero principal.
            const docs = row?.[`en_camino_${field}`]?.documentos
            const porContar = (Array.isArray(docs) ? docs : [])
              .filter((doc) => doc?.tipo === 'importacion' && doc?.llego)
              .reduce((sum, doc) => sum + Number(doc?.cantidad || 0), 0)
            return Math.max(0, qty - porContar)
          }
          return row?.[field] ?? ''
        }
      }
    },
    []
  )

  const getRowsToExport = useCallback(() => {
    if (selectedRows?.length) return selectedRows
    return processedRows === null ? products : processedRows
  }, [processedRows, selectedRows, products])

  const notifyExportWarning = useCallback((detail) => {
    toast.current?.show({ severity: 'warn', summary: 'Sin datos', detail, life: 3000 })
  }, [])

  const handleExportExcel = useCallback(async () => {
    if (!exportColumns.length) {
      notifyExportWarning('Selecciona al menos una columna para exportar.')
      return
    }
    const rows = getRowsToExport()
    if (!rows.length) {
      notifyExportWarning('No hay registros para exportar.')
      return
    }
    await exportToExcel({
      rows,
      columns: exportColumns,
      valueGetter: getExportValue,
      fileName: buildFileName('inventario'),
    })
  }, [exportColumns, getExportValue, getRowsToExport, notifyExportWarning])

  const handleExportPdf = useCallback(async () => {
    if (!exportColumns.length) {
      notifyExportWarning('Selecciona al menos una columna para exportar.')
      return
    }
    const rows = getRowsToExport()
    if (!rows.length) {
      notifyExportWarning('No hay registros para exportar.')
      return
    }
    await exportToPdf({
      rows,
      columns: exportColumns,
      valueGetter: getExportValue,
      fileName: buildFileName('inventario'),
      title: 'Reporte de inventario',
    })
  }, [exportColumns, getExportValue, getRowsToExport, notifyExportWarning])

  // Sin selección se exporta lo filtrado (solo la página cargada); el botón solo se apaga si no hay filas
  const exportSelectedCount = selectedRows?.length || 0
  const exportFilteredCount = (processedRows === null ? products : processedRows)?.length || 0
  const exportCount = exportSelectedCount || exportFilteredCount
  const exportHint = exportSelectedCount
    ? (exportSelectedCount === 1 ? 'Exportar la fila seleccionada' : `Exportar las ${exportSelectedCount} filas seleccionadas`)
    : exportFilteredCount
      ? `Exportar las ${exportFilteredCount} filas cargadas en esta página (de ${Number(totalRecords) || 0} en total); para incluir otras, selecciónalas primero`
      : 'No hay registros para exportar'

  // ---------------- Body templates ----------------
  const cellWithTooltip = (rowData, field) => {
    const content = rowData?.[field] ?? '-'
    const textColor = content === '-' ? '#9ca3af' : undefined
    return (
      <span className="cell-tooltip" data-pr-tooltip={String(content)} style={{ color: textColor }}>
        {String(content)}
      </span>
    )
  }

  const codigoBodyTemplate = (rowData) => {
    const code = rowData?.codigo ?? '-'
    const inactivo = rowData?.activo === false
    return (
      <span className="cell-tooltip" data-pr-tooltip={inactivo ? `${code} · Inactivo: no se usa en ninguna parte` : code}>
        {code}
        {inactivo && <span className="inventario-row__inactivo-tag">Inactivo</span>}
      </span>
    )
  }

  const numericBodyTemplate = (rowData, field) => {
    const value = Number(rowData?.[field])
    if (!Number.isFinite(value)) return <span className="cell-tooltip">-</span>
    const text = value.toFixed(2)
    const displayText = field === 'precio' || field === 'precio_con_iva' ? `$ ${text}` : text
    return (
      <span className="cell-tooltip" data-pr-tooltip={displayText}>
        {displayText}
      </span>
    )
  }

  const casaComercialBodyTemplate = (rowData) => {
    const text = rowData?.casa_comercial_nombre ?? rowData?.casas_comerciales_nombres ?? '-'
    const tooltip = text === '-' ? 'Sin casa comercial asociada' : text
    return (
      <span className="cell-tooltip" data-pr-tooltip={tooltip}>
        {text}
      </span>
    )
  }

  // ---------------- Row click -> detalles ----------------
  const clickTimerRef = useRef(null)

  const handleRowClick = (event) => {
    const target = event?.originalEvent?.target
    if (target?.closest?.('.p-checkbox') || target?.closest?.('.row-selection-column')) return
    // En el telefono un toque abre el registro (el doble toque no es confiable)
    if (isPhoneViewport()) {
      handleRowDoubleClick(event)
      return
    }

    const rowData = event?.data
    if (!rowData) return
    const id = normId(rowData?.id)
    if (!id) return

    if (clickTimerRef.current) clearTimeout(clickTimerRef.current)
    clickTimerRef.current = setTimeout(() => {
      setSelectedRows((prev) => {
        const prevMap = new Map((prev || []).map((r) => [normId(r?.id), r]))
        if (prevMap.has(id)) {
          prevMap.delete(id)
        } else {
          prevMap.set(id, rowData)
        }
        return Array.from(prevMap.values())
      })
    }, 220)
  }

  const handleRowDoubleClick = (event) => {
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current)
      clickTimerRef.current = null
    }

    const target = event?.originalEvent?.target
    if (target?.closest?.('.p-checkbox') || target?.closest?.('.row-selection-column')) return

    // Doble clic en la celda de cantidad de otra sucursal (aunque no caiga justo
    // sobre el numero): abre el pedido de traslado, no el repuesto.
    const pedirWrap = target?.closest?.('td')?.querySelector?.('.inventario-v2__quantity-wrap--pedir')
    if (pedirWrap) {
      pedirWrap.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      return
    }

    const id = event?.data?.id
    if (id == null) return

    setSelectedId(id)
    setShowDetailsModal(true)

    if (typeof onSelect === 'function') onSelect(id)
  }

  const handleUpdated = () => {
    refreshData()
    toast.current?.show({ severity: 'success', summary: 'Actualizado', detail: 'Producto actualizado correctamente', life: 2500 })
  }

  const handleDeleted = () => {
    setShowDetailsModal(false)
    setSelectedId(null)
    refreshData()
    toast.current?.show({ severity: 'success', summary: 'Eliminado', detail: 'Producto eliminado', life: 2500 })
  }

  // ---------------- Header ----------------
  const dataLength = totalRecords ?? 0
  const emptyMessage = lastSearchRef.current
    ? 'No se encontraron productos'
    : 'Realice una búsqueda para ver la información. Si quiere ver toda la información, haga la búsqueda sin aplicar ningún filtro.'

  const header = (
    <div className="users-header">
      <div className="users-header__left">
        <div className="search-input-container">
          <input
            type="text"
            value={globalFilterValue}
            onChange={handleGlobalFilterChange}
            className="search-input"
            placeholder="Buscar en tabla"
          />
          <i className={`pi ${isGlobalSearchPending ? 'pi-spinner pi-spin' : 'pi-search'} search-input-icon`} />
        </div>

        <button className="rounded-icon-btn" type="button" onClick={refreshData} disabled={loading || isRefreshing} title="Recargar">
          <i className="pi pi-refresh" />
        </button>

        <button className="rounded-icon-btn" type="button" onClick={clearFilter} title="Limpiar filtros">
          <i className="pi pi-filter-slash" />
        </button>

        <button className="rounded-icon-btn" type="button" onClick={(e) => opColumns.current?.toggle(e)} title="Campos">
          <i className="pi pi-sliders-h" />
        </button>


      </div>

      <div className="users-header__right">
        <span className="users-header__count">Reg. {dataLength}</span>

        <button className="users-circle users-circle--excel" type="button" title={exportCount ? `Excel: ${exportHint}` : exportHint} disabled={!exportCount} onClick={handleExportExcel}>
          <i className="pi pi-file-excel" />
        </button>

        <button className="users-circle users-circle--pdf" type="button" title={exportCount ? `PDF: ${exportHint}` : exportHint} disabled={!exportCount} onClick={handleExportPdf}>
          <i className="pi pi-file-pdf" />
        </button>
      </div>
    </div>
  )

  // ---------------- Create modal ----------------
  const [showCreateModal, setShowCreateModal] = useState(false)
  const handleCreated = () => {
    setShowCreateModal(false)
    refreshData()
    toast.current?.show({ severity: 'success', summary: 'Éxito', detail: 'Producto creado correctamente', life: 2500 })
  }

  const focusSearch = () => setShowSearchModal(true)

  useEffect(() => {
    searchSizeRef.current = searchSize
  }, [searchSize])

  useEffect(() => {
    searchPosRef.current = searchPosition
  }, [searchPosition])

  useLayoutEffect(() => {
    if (!showSearchModal) return
    setIsSearchMaximized(false)
    searchRestoreRef.current = null
    const width = Math.min(720, window.innerWidth - SEARCH_PADDING * 2)
    const height = Math.min(520, window.innerHeight - SEARCH_PADDING * 2)
    setSearchSize({ width, height })
    setSearchPosition({
      x: Math.max((window.innerWidth - width) / 2, SEARCH_PADDING),
      y: Math.max((window.innerHeight - height) / 2, SEARCH_PADDING),
    })
  }, [showSearchModal])

  const handleSearchMouseDown = (event) => {
    if (isSearchMaximized) return
    if (!searchModalRef.current) return
    const rect = searchModalRef.current.getBoundingClientRect()
    searchDrag.current = {
      active: true,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    }
  }

  const handleSearchResizeMouseDown = (event) => {
    if (isSearchMaximized) return
    event.preventDefault()
    event.stopPropagation()
    searchResize.current = {
      active: true,
      startX: event.clientX,
      startY: event.clientY,
      startWidth: searchSizeRef.current.width,
      startHeight: searchSizeRef.current.height,
    }

    const handleResizeMove = (moveEvent) => {
      if (!searchResize.current.active) return
      const deltaX = moveEvent.clientX - searchResize.current.startX
      const deltaY = moveEvent.clientY - searchResize.current.startY
      const maxWidth = Math.max(SEARCH_MIN_WIDTH, window.innerWidth - searchPosRef.current.x - SEARCH_PADDING)
      const maxHeight = Math.max(SEARCH_MIN_HEIGHT, window.innerHeight - searchPosRef.current.y - SEARCH_PADDING)
      const width = Math.min(Math.max(searchResize.current.startWidth + deltaX, SEARCH_MIN_WIDTH), maxWidth)
      const height = Math.min(Math.max(searchResize.current.startHeight + deltaY, SEARCH_MIN_HEIGHT), maxHeight)
      setSearchSize({ width, height })
    }

    const handleResizeUp = () => {
      searchResize.current.active = false
      window.removeEventListener('mousemove', handleResizeMove)
      window.removeEventListener('mouseup', handleResizeUp)
    }

    window.addEventListener('mousemove', handleResizeMove)
    window.addEventListener('mouseup', handleResizeUp)
  }

  useEffect(() => {
    const handleMouseMove = (event) => {
      if (!searchDrag.current.active) return
      event.preventDefault()
      const newX = event.clientX - searchDrag.current.offsetX
      const newY = event.clientY - searchDrag.current.offsetY
      const maxX = window.innerWidth - searchSizeRef.current.width - SEARCH_PADDING
      const maxY = window.innerHeight - searchSizeRef.current.height - SEARCH_PADDING
      setSearchPosition({
        x: Math.min(Math.max(newX, SEARCH_PADDING), Math.max(maxX, SEARCH_PADDING)),
        y: Math.min(Math.max(newY, SEARCH_PADDING), Math.max(maxY, SEARCH_PADDING)),
      })
    }

    const handleMouseUp = () => {
      searchDrag.current.active = false
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [])


  const selectedBranchColumnFields = useMemo(
    () => new Set(selectedBranchColumns),
    [selectedBranchColumns]
  )

  useEffect(() => {
    const handleWindowResize = () => {
      if (!showSearchModal) return
      if (isSearchMaximized) {
        setSearchSize({
          width: Math.max(0, window.innerWidth - SEARCH_PADDING * 2),
          height: Math.max(0, window.innerHeight - SEARCH_PADDING * 2),
        })
        setSearchPosition({ x: SEARCH_PADDING, y: SEARCH_PADDING })
        return
      }
      setSearchSize((prev) => {
        const width = Math.min(Math.max(prev.width, SEARCH_MIN_WIDTH), window.innerWidth - SEARCH_PADDING * 2)
        const height = Math.min(Math.max(prev.height, SEARCH_MIN_HEIGHT), window.innerHeight - SEARCH_PADDING * 2)
        setSearchPosition((prevPos) => ({
          x: Math.min(Math.max(prevPos.x, SEARCH_PADDING), Math.max(window.innerWidth - width - SEARCH_PADDING, SEARCH_PADDING)),
          y: Math.min(Math.max(prevPos.y, SEARCH_PADDING), Math.max(window.innerHeight - height - SEARCH_PADDING, SEARCH_PADDING)),
        }))
        return { width, height }
      })
    }
    window.addEventListener('resize', handleWindowResize)
    return () => window.removeEventListener('resize', handleWindowResize)
  }, [isSearchMaximized, showSearchModal])

  const toggleSearchMaximize = () => {
    if (isSearchMaximized) {
      const restore = searchRestoreRef.current
      if (restore) {
        setSearchSize(restore.size)
        setSearchPosition(restore.position)
      }
      setIsSearchMaximized(false)
      return
    }
    searchRestoreRef.current = {
      size: searchSizeRef.current,
      position: searchPosRef.current,
    }
    setSearchSize({
      width: Math.max(0, window.innerWidth - SEARCH_PADDING * 2),
      height: Math.max(0, window.innerHeight - SEARCH_PADDING * 2),
    })
    setSearchPosition({ x: SEARCH_PADDING, y: SEARCH_PADDING })
    setIsSearchMaximized(true)
  }


  function handleGlobalFilterChange(event) {
    const value = event.target.value
    setGlobalFilterValue(value)
    setPageFirst(0)
    if (!lastSearchRef.current) return
    const nextFilters = {
      ...(filters || {}),
      global: { value: value || null, matchMode: FilterMatchMode.CONTAINS },
    }
    setFilters(nextFilters)
    if (globalSearchDebounceRef.current) {
      clearTimeout(globalSearchDebounceRef.current)
    }
    const seq = globalSearchSeqRef.current + 1
    globalSearchSeqRef.current = seq
    setIsGlobalSearchPending(true)
    globalSearchDebounceRef.current = setTimeout(() => {
      fetchProducts(lastSearchRef.current, 1, pageSize, {
        tableFilters: nextFilters,
        tableSortField: sortField,
        tableSortOrder: sortOrder,
        globalSearchValue: value,
        withOverlay: false,
      }).finally(() => {
        if (globalSearchSeqRef.current === seq) {
          setIsGlobalSearchPending(false)
        }
      })
    }, 500)
  }

  const handleSortChange = async (event) => {
    const rawSortOrder = Number(event?.sortOrder)
    const normalizedSortOrder = rawSortOrder === 1 || rawSortOrder === -1 ? rawSortOrder : null
    const nextSortField = normalizedSortOrder ? event?.sortField || null : null
    setSortField(nextSortField)
    setSortOrder(normalizedSortOrder)
    setPageFirst(0)
    if (!lastSearchRef.current) return
    setIsRefreshing(true)
    await fetchProducts(lastSearchRef.current, 1, pageSize, {
      tableFilters: filters,
      tableSortField: nextSortField,
      tableSortOrder: normalizedSortOrder,
    })
  }

  const handlePageChange = async (event) => {
    const nextRows = Number(event?.rows) || pageSize
    const nextFirst = Number(event?.first) || 0
    const nextPage = Math.floor(nextFirst / nextRows) + 1

    setPageFirst(nextFirst)
    setPageSize(nextRows)

    if (!lastSearchRef.current) return
    setIsRefreshing(true)
    await fetchProducts(lastSearchRef.current, nextPage, nextRows, {
      tableFilters: filters,
      tableSortField: sortField,
      tableSortOrder: sortOrder,
    })
  }

  const handleSelectAllRows = useCallback(async () => {
    if (!lastSearchRef.current) {
      setShowSearchModal(true)
      return
    }
    const controller = new AbortController()
    bulkSelectAbortRef.current = controller
    bulkSelectCancelledRef.current = false
    setShowBulkSelectConfirm(false)
    setShowBulkSelectProgress(true)
    setBulkSelectProgress({
      loaded: 0,
      total: Math.max(Number(totalRecords) || 0, 0),
      percent: 0,
    })
    setIsRefreshing(true)
    try {
      const all = await fetchAllProducts(lastSearchRef.current, {
        signal: controller.signal,
        isCancelled: () => bulkSelectCancelledRef.current,
        onProgress: ({ loaded, total, percent }) => {
          setBulkSelectProgress({
            loaded: Math.max(0, Number(loaded) || 0),
            total: Math.max(0, Number(total) || 0),
            percent: Math.max(0, Math.min(100, Number(percent) || 0)),
          })
        },
      })
      if (bulkSelectCancelledRef.current || controller.signal.aborted) return
      setSelectedRows(all)
      toast.current?.show({
        severity: 'info',
        summary: 'Seleccion global',
        detail: `Se seleccionaron ${all.length} productos.`,
        life: 2500,
      })
    } catch (err) {
      const cancelled = bulkSelectCancelledRef.current || err?.name === 'AbortError'
      if (cancelled) {
        toast.current?.show({
          severity: 'info',
          summary: 'Cancelado',
          detail: 'Se canceló la selección global.',
          life: 2500,
        })
        return
      }
      toast.current?.show({
        severity: 'warn',
        summary: 'Aviso',
        detail: err?.message || 'No se pudo seleccionar todos los productos.',
        life: 3500,
      })
    } finally {
      if (bulkSelectAbortRef.current === controller) {
        bulkSelectAbortRef.current = null
      }
      setShowBulkSelectProgress(false)
      setIsRefreshing(false)
    }
  }, [fetchAllProducts, totalRecords])

  const handleCancelBulkSelection = useCallback(() => {
    bulkSelectCancelledRef.current = true
    if (bulkSelectAbortRef.current) {
      try {
        bulkSelectAbortRef.current.abort()
      } catch {
        // no-op
      }
    }
    setShowBulkSelectConfirm(false)
    setShowBulkSelectProgress(false)
    setSelectedRows([])
    setIsRefreshing(false)
    setBulkSelectProgress({ loaded: 0, total: 0, percent: 0 })
  }, [])

  const handleUnselectAllRows = useCallback(() => {
    setShowBulkSelectConfirm(false)
    setShowBulkSelectProgress(false)
    setSelectedRows([])
  }, [])

  const handleSelectAllIntent = useCallback(() => {
    if (!lastSearchRef.current) {
      setShowSearchModal(true)
      return
    }
    if ((Number(totalRecords) || 0) > BULK_SELECT_CONFIRM_THRESHOLD) {
      setShowBulkSelectConfirm(true)
      return
    }
    handleSelectAllRows()
  }, [handleSelectAllRows, totalRecords])
  const hasSearched = Boolean(lastSearchRef.current)
  // Filtros de la Busqueda avanzada aplicados ahora (para el contador del
  // boton Buscar: al cerrar el modal no se ven y es facil olvidarlos).
  const activeSearchFilterCount = Object.entries(lastSearchRef.current || {}).filter(([key, value]) => {
    if (key === 'restock_sucursal' || key === 'faltan_sucursal') return false
    // La ubicacion cuenta como un solo filtro (la sucursal siempre va).
    if (key === 'ubic_bodega' || key === 'ubic_division' || key === 'ubic_subdivision') return false
    if (!canSeeCost && (key === 'costo_min' || key === 'costo_max' || key === 'sin_costo')) return false
    return typeof value === 'boolean' ? value : String(value ?? '').trim() !== ''
  }).length
  // Las sucursales llegan con la respuesta de la tabla: antes de la primera
  // busqueda no hay ninguna y en la Busqueda avanzada solo salia "Todas".
  // Mientras tanto se toman de las bodegas (se cargan al abrir, con los
  // permisos del usuario).
  const branchesFromBodegas = useMemo(() => {
    const byId = new Map()
    ;(bodegas || []).forEach((bodega) => {
      const id = Number(bodega?.sucursal?.id ?? bodega?.sucursal_id) || 0
      const nombre = String(bodega?.sucursal?.nombre || '').trim()
      if (id > 0 && nombre && !byId.has(id)) byId.set(id, { id, nombre, direccion: '' })
    })
    return [...byId.values()].sort((a, b) => a.nombre.localeCompare(b.nombre, 'es', { numeric: true }))
  }, [bodegas])
  const knownBranches = branches.length ? branches : branchesFromBodegas
  // Sucursales donde el usuario ve ubicaciones (el ojo rojo solo existe ahi).
  const restockBranches = permittedBranchIds
    ? knownBranches.filter((branch) => permittedBranchIds.has(String(branch.id)))
    : knownBranches
  // Restock es siempre de UNA sucursal (si no, salian filas cuyo ojo rojo
  // estaba en otra columna). Por defecto, la de la columna Ub. que se ve.
  const visibleLocationBranchId = selectedBranchColumns
    .map((field) => /^ubicacion_sucursal_(\d+)$/.exec(String(field))?.[1])
    .find((id) => id && restockBranches.some((branch) => String(branch.id) === id))
  const defaultRestockBranchId = visibleLocationBranchId || (restockBranches[0] ? String(restockBranches[0].id) : '')
  // "Faltan en una sucursal": por defecto 9 de Octubre.
  const normalizeBranchName = (value) => String(value || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  const defaultFaltanBranchId = String(
    (knownBranches.find((branch) => /9\s*de\s*oct/.test(normalizeBranchName(branch.nombre))) || knownBranches[0] || {}).id || ''
  )

  useLayoutEffect(() => {
    if (!showBulkSelectConfirm) return
    const width = Math.min(BULK_MODAL_WIDTH, Math.max(0, window.innerWidth - BULK_MODAL_PADDING * 2))
    const height = Math.min(BULK_MODAL_HEIGHT, Math.max(0, window.innerHeight - BULK_MODAL_PADDING * 2))
    setBulkModalPosition({
      x: Math.max((window.innerWidth - width) / 2, BULK_MODAL_PADDING),
      y: Math.max((window.innerHeight - height) / 2, BULK_MODAL_PADDING),
    })
  }, [showBulkSelectConfirm])

  const handleBulkModalMouseDown = (event) => {
    if (!bulkModalRef.current) return
    const rect = bulkModalRef.current.getBoundingClientRect()
    bulkModalDrag.current = {
      active: true,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
    }
  }

  useEffect(() => {
    if (!showBulkSelectConfirm) return undefined

    const handleMouseMove = (event) => {
      if (!bulkModalDrag.current.active) return
      event.preventDefault()
      const width = bulkModalRef.current?.offsetWidth || BULK_MODAL_WIDTH
      const height = bulkModalRef.current?.offsetHeight || BULK_MODAL_HEIGHT
      const maxX = Math.max(window.innerWidth - width - BULK_MODAL_PADDING, BULK_MODAL_PADDING)
      const maxY = Math.max(window.innerHeight - height - BULK_MODAL_PADDING, BULK_MODAL_PADDING)
      const x = event.clientX - bulkModalDrag.current.offsetX
      const y = event.clientY - bulkModalDrag.current.offsetY
      setBulkModalPosition({
        x: Math.min(Math.max(x, BULK_MODAL_PADDING), maxX),
        y: Math.min(Math.max(y, BULK_MODAL_PADDING), maxY),
      })
    }

    const handleMouseUp = () => {
      bulkModalDrag.current.active = false
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
    }
  }, [showBulkSelectConfirm])

  const {
    shouldRender: shouldRenderBulkSelectConfirmModal,
    isClosing: isClosingBulkSelectConfirmModal,
  } = useModalAnimation(showBulkSelectConfirm)
  const {
    shouldRender: shouldRenderBulkSelectProgressModal,
    isClosing: isClosingBulkSelectProgressModal,
  } = useModalAnimation(showBulkSelectProgress)
  const { shouldRender: shouldRenderSearchModal, isClosing: isClosingSearchModal } = useModalAnimation(showSearchModal)


  const globalFilterFields = useMemo(() => [
    'codigo',
    'nombre',
    'oem_codes',
    'descripcion',
    'precio',
    'precio_con_iva',
    ...(canSeeCost ? ['costo_minimo'] : []),
    'casa_comercial_nombre',
    'casas_comerciales_nombres',
    'total_general',
    ...branches.map((b) => `sucursal_${b.id}`),
  ], [canSeeCost, branches])

  return (
    <div className="users-page">
      <Tooltip position="top" showDelay={1800} target=".cell-tooltip" style={{ maxWidth: '340px' }} />
      <Tooltip position="top" showDelay={120} target=".inventario-v2__in-transit" style={{ maxWidth: '360px' }} />
      <Toast ref={toast} />
      {yaPediste && (() => {
        const max = yaPediste.quedan
        const cantidad = Math.min(max, Math.max(1, Math.floor(Number(yaPedisteCantidad) || 1)))
        const docs = yaPediste.documentos.map((doc) => `${doc.no_documento} (${doc.estado === 'guardado' ? 'guardado' : 'por decidir'})`).join(', ')
        return (
          <ConfirmDialog
            open
            title="Ya pediste este producto"
            message={`Ya pediste ${yaPediste.total} de ${yaPediste.codigo} a ${yaPediste.sucursal}${docs ? ` en ${docs}` : ''}.`}
            details={max > 0 ? (
              <div className="inventario-v2__ya-pediste">
                <span>Quedan {max} por pedir. ¿Cuántas más quieres pedir?</span>
                <input
                  type="number"
                  min={1}
                  max={max}
                  value={yaPedisteCantidad}
                  onChange={(event) => setYaPedisteCantidad(event.target.value)}
                  aria-label="Cantidad a pedir"
                />
                <small>Máximo {max}</small>
              </div>
            ) : <p>Ya pediste todo lo que hay en esa sucursal. No quedan más por pedir.</p>}
            confirmLabel={max > 0 ? `Pedir ${cantidad} más` : 'Entendido'}
            hideCancel={max <= 0}
            onConfirm={() => {
              const actual = yaPediste
              setYaPediste(null)
              if (max > 0) actual.abrir({ cantidad })
            }}
            onCancel={() => setYaPediste(null)}
          />
        )
      })()}
      {pedidoRapidoEnInventario && (
        <CreateEntrada
          open={Boolean(pedidoRapidoLocal)}
          onClose={() => setPedidoRapidoLocal(null)}
          onCreated={(data) => {
            const guardado = String(data?.estado || '').trim().toLowerCase() === 'guardado'
            toast.current?.show({
              severity: 'success',
              summary: 'Exito',
              detail: guardado
                ? `Pedido a sucursal guardado${data?.no_documento ? ` ${data.no_documento}` : ''} (${(data?.detalles || []).length} productos)`
                : 'Solicitud creada correctamente',
              life: 2500,
            })
            setPedidoRapidoLocal(null)
          }}
          token={token}
          prefilledSucursalId={pedidoRapidoLocal?.sucursalId || ''}
          prefilledNuevoTraslado={pedidoRapidoLocal}
          currentUser={user}
          soloPedidoRapido
        />
      )}

      <div className="users-page__top">
        <div className="users-page__actions">
          {canCreate && (
            <Button label="Crear" icon="pi pi-plus" className="users-topbtn users-topbtn--create" onClick={() => setShowCreateModal(true)} type="button" />
          )}
          <Button
            label={activeSearchFilterCount ? `Buscar (${activeSearchFilterCount} ${activeSearchFilterCount === 1 ? 'filtro' : 'filtros'})` : 'Buscar'}
            icon="pi pi-search"
            className="users-topbtn users-topbtn--search"
            onClick={focusSearch}
            type="button"
          />
        </div>
      </div>

      <div className="users-table users-table--card" ref={tableWrapperRef}>
        {!hasSearched ? (
          <div className="users-search-empty-state">
            <div className="users-search-empty-state__content">
              <h2 className="users-search-empty-state__title">Inventario</h2>
              <div className="users-search-empty-state__hint">
                <span className="users-search-empty-state__hint-text">Para iniciar, seleccione</span>
                <Button
                  label="Buscar"
                  icon="pi pi-search"
                  className="users-topbtn users-topbtn--search users-search-empty-state__btn"
                  onClick={focusSearch}
                  type="button"
                />
              </div>
            </div>
          </div>
        ) : (
          <>
        {(loading || isRefreshing) && !isGlobalSearchPending && (
          <div className="spinner-container spinner-container--table">
            <div className="spinner" />
          </div>
        )}

        {error && (
          <div className="stale-data-msg">
            <i className="pi pi-exclamation-circle" style={{ fontSize: '0.8rem', margin: 0, color: 'white' }} />
            <span>
              <strong>Los datos pueden estar desactualizados</strong> | intenta recargar la tabla
            </span>
          </div>
        )}

        <DataTable
          key={tableResetKey}
          value={products}
          dataKey="id"
          header={header}
          className={`users-datatable inventario-v2-datatable${(loading || isRefreshing) && !isGlobalSearchPending ? ' users-datatable--loading-content' : ''}${isGlobalSearchPending ? ' inventario-v2-datatable--pending' : ''}`}
          stateStorage="custom"
          customSaveState={widthHandlers.save}
          customRestoreState={widthHandlers.restore}
          tableStyle={{ width: '100%' }}
          emptyMessage={emptyMessage}
          showGridlines
          size="small"
          scrollable
          scrollHeight="flex"
          frozenWidth={isCodigoColumnFrozen ? '190px' : undefined}
          lazy
          paginator
          first={pageFirst}
          rows={pageSize}
          totalRecords={totalRecords}
          rowsPerPageOptions={[5, 10, 20, 25, 50]}
          onPage={handlePageChange}
          removableSort
          sortField={sortField || undefined}
          sortOrder={sortOrder || 0}
          onSort={handleSortChange}
          filters={filters}
          onValueChange={(value) => setProcessedRows(value ?? [])}
          globalFilterFields={globalFilterFields}
          reorderableColumns
          onColReorder={handleOrderChange}
          resizableColumns
          columnResizeMode="expand"
          onRowClick={handleRowClick}
          onRowDoubleClick={handleRowDoubleClick}
          rowClassName={(rowData) => [
            selectedRowIds.includes(normId(rowData?.id)) ? 'selected-row-shadow' : '',
            rowData?.activo === false ? 'inventario-row--inactivo' : '',
          ].filter(Boolean).join(' ')}
          selectionMode="multiple"
          selection={selectedRows}
          onAllRowsUnselect={handleUnselectAllRows}
          onSelectionChange={(e) => {
            if (!isCheckboxSelection(e)) return
            if (e?.type === 'all') {
              if (!e?.originalEvent) return
              const value = Array.isArray(e.value) ? e.value : []
              if (!value.length) {
                handleUnselectAllRows()
              } else {
                handleSelectAllIntent()
              }
              return
            }
            const value = e.value || []
            const currentPageIds = new Set(allRowIds)
            setSelectedRows((prev) => {
              const preserved = (prev || []).filter((row) => !currentPageIds.has(normId(row?.id)))
              const nextMap = new Map()
              preserved.forEach((row) => {
                const id = normId(row?.id)
                if (id) nextMap.set(id, row)
              })
              value.forEach((row) => {
                const id = normId(row?.id)
                if (id) nextMap.set(id, row)
              })
              return Array.from(nextMap.values())
            })
          }}
        >
          <Column
            selectionMode="multiple"
            frozen
            headerClassName="row-selection-column"
            bodyClassName="row-selection-column"
            style={selectionColStyle}
            headerStyle={selectionColStyle}
            bodyStyle={selectionColStyle}
            exportable={false}
            reorderable={false}
            resizable={false}
          />

          {selectedColumns.map((column, index) => {
            let { bodyTemplate, className, isCodigoColumn, columnHeader } = resolveSelectedColumnConfig(column)

            switch (column.nombrevar) {
              case 'codigo':
                bodyTemplate = (rowData) => codigoBodyTemplate(rowData)
                columnHeader = (
                  <div className="codigo-column-header">
                    <span className="codigo-column-header__label">{column.header}</span>
                    <button
                      type="button"
                      className={`codigo-column-header-btn${isCodigoColumnFrozen ? ' codigo-column-header-btn--active' : ''}`}
                      onClick={(event) => {
                        event.stopPropagation()
                        toggleCodigoColumnFrozen()
                      }}
                      title={isCodigoColumnFrozen ? 'Desanclar columna de código' : 'Anclar columna de código'}
                    >
                      <i className="pi pi-thumbtack" />
                    </button>
                  </div>
                )
                break
              case 'nombre':
                bodyTemplate = (rowData) => cellWithTooltip(rowData, column.nombrevar)
                break
              case 'precio':
              case 'precio_con_iva':
              case 'costo_minimo':
                bodyTemplate = (rowData) => {
                  if (column.nombrevar === 'precio_con_iva' && ivaLoading) {
                    return (
                      <span className="cell-tooltip" data-pr-tooltip="...">
                        ...
                      </span>
                    )
                  }
                  return numericBodyTemplate(rowData, column.nombrevar)
                }
                className = 'column-max-min-width--small'
                break
              case 'oem_codes':
                bodyTemplate = (rowData) => oemBodyTemplate(rowData)
                break
              case 'referencia':
                bodyTemplate = (rowData) => referenciaBodyTemplate(rowData)
                break
              default:
                bodyTemplate = (rowData) => cellWithTooltip(rowData, column.nombrevar)
                break
            }

            return (
              <Column
                key={index}
                field={column.nombrevar}
                header={columnHeader}
                body={bodyTemplate}
                sortable={column.nombrevar !== 'casa_comercial_nombre'}
                reorderable
                frozen={isCodigoColumn && isCodigoColumnFrozen}
                className={className}
                style={{ minWidth: '32px' }}
              />
            )
          })}

          {selectedBranchColumns.reduce((columns, field) => {
            const colInfo = branchColumnsByField.get(field)
            if (!colInfo) return columns
            const branch = branches.find((b) => String(b.id) === String(colInfo.branchId))
            if (!branch) return columns

            if (colInfo.columnType === 'quantity') {
              columns.push(
                <Column
                  key={`branch_${branch.id}`}
                  field={field}
                  header={abbreviateBranchName(branch.nombre)}
                  sortable
                  reorderable
                  className="column-max-min-width--small inventario-v2__qty-col"
                  style={{ minWidth: '32px' }}
                  body={(rowData) => quantityBody(rowData, field, branch.id)}
                />
              )
            } else if (colInfo.columnType === 'location') {
              columns.push(
                <Column
                  key={`branch_location_${branch.id}`}
                  field={field}
                  header={`Ub. ${abbreviateBranchName(branch.nombre)}`}
                  sortable
                  reorderable
                  className="column-max-min-width inventario-v2__location-col"
                  style={{ width: '180px' }}
                  body={(rowData) => locationBody(rowData, branch)}
                />
              )
            }
            return columns
          }, [])}

          <Column
            key="total_general"
            field="total_general"
            header="Total"
            sortable
            reorderable
            className="column-max-min-width--small inventario-v2__total-col"
            headerClassName="column-max-min-width--small inventario-v2__total-col"
            style={{ minWidth: '32px' }}
            body={(rowData) => quantityBody(rowData, 'total_general')}
          />
        </DataTable>

        {Array.isArray(locationHoverCard?.ubicaciones) && locationHoverCard.ubicaciones.length > 0 && (
          <div
            className="inventario-v2__location-hover-card"
            role="tooltip"
            style={{
              top: locationHoverCard.top,
              left: locationHoverCard.left,
            }}
            onMouseEnter={clearLocationHoverHideTimer}
            onMouseLeave={scheduleHideLocationHoverCard}
          >
            <div className="inventario-v2__location-hover-title">Ubicaciones</div>
            <table className="inventario-v2__location-hover-table">
              <thead>
                <tr>
                  <th>Bodega</th>
                  <th>Ubicacion</th>
                  <th className="inventario-v2__location-hover-qty">Cantidad</th>
                </tr>
              </thead>
              <tbody>
                {locationHoverCard.ubicaciones.map((location, index) => (
                  <tr
                    key={`location-hover-row-${index}`}
                    className={location?.stock_bajo ? 'inventario-v2__location-hover-row--low' : undefined}
                  >
                    <td title={String(location?.bodega_nombre || '-').trim()}>
                      {String(location?.bodega_nombre || '-').trim()}
                      {index === 0 && (
                        <span className="inventario-v2__location-hover-principal">Principal</span>
                      )}
                    </td>
                    <td title={String(location?.ubicacion || '-').trim()}>
                      {String(location?.ubicacion || '-').trim()}
                    </td>
                    <td
                      className="inventario-v2__location-hover-qty"
                      title={formatLocationQuantity(location?.cantidad)}
                    >
                      {formatLocationQuantity(location?.cantidad)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {Array.isArray(oemHoverCard?.codes) && oemHoverCard.codes.length > 0 && (
          <div
            className="movimientos-table__product-hover-card inventario-v2__oem-hover-card"
            role="tooltip"
            style={{ top: oemHoverCard.top, left: oemHoverCard.left }}
            onMouseEnter={clearOemHoverHideTimer}
            onMouseLeave={scheduleHideOemHoverCard}
          >
            <div className="movimientos-table__product-hover-title">OEM</div>
            <table className="movimientos-table__product-hover-table">
              <thead>
                <tr>
                  <th>Código</th>
                </tr>
              </thead>
              <tbody>
                {oemHoverCard.codes.map((code, index) => (
                  <tr key={`oem-hover-${index}`}>
                    <td title={code}>{code}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {Array.isArray(referenciaHoverCard?.codes) && referenciaHoverCard.codes.length > 0 && (
          <div
            className="movimientos-table__product-hover-card inventario-v2__oem-hover-card"
            role="tooltip"
            style={{ top: referenciaHoverCard.top, left: referenciaHoverCard.left }}
            onMouseEnter={clearReferenciaHoverHideTimer}
            onMouseLeave={scheduleHideReferenciaHoverCard}
          >
            <div className="movimientos-table__product-hover-title">Referencias</div>
            <table className="movimientos-table__product-hover-table">
              <thead>
                <tr>
                  <th>Referencia</th>
                </tr>
              </thead>
              <tbody>
                {referenciaHoverCard.codes.map((code, index) => (
                  <tr key={`referencia-hover-${index}`}>
                    <td title={code}>{code}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <OverlayPanel ref={opColumns} className="table-options-list">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 10 }}>
            <strong>Campos</strong>
            <button className="rounded-icon-btn" type="button" onClick={handleResetTable} title="Restablecer tabla" style={{ width: 28, height: 28 }}>
              <i className="pi pi-refresh" />
            </button>
          </div>

          {visibleColumnsData.map((col) => (
            <div key={col.nombrevar} className="p-field-checkbox" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' }}>
              <Checkbox
                inputId={col.nombrevar}
                name="category"
                value={col}
                onChange={() => handleCheckboxChangeColumn(col)}
                checked={selectedColumns.some((c) => c.nombrevar === col.nombrevar)}
              />
              <label htmlFor={col.nombrevar}>{col.header}</label>
            </div>
          ))}

          {branchColumnsData.length > 0 && (
            <>
              <div style={{ marginTop: 12, marginBottom: 4, fontSize: '0.82rem', fontWeight: 800, color: '#6b7280' }}>
                Inventario por sucursal
              </div>

              {branchColumnsData.map((col) => (
                <div key={col.nombrevar} className="p-field-checkbox" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' }}>
                  <Checkbox
                    inputId={col.nombrevar}
                    name="branch-column"
                    value={col.nombrevar}
                    onChange={() => handleCheckboxChangeBranchColumn(col)}
                    checked={selectedBranchColumnFields.has(col.nombrevar)}
                  />
                  <label htmlFor={col.nombrevar}>{col.header}</label>
                </div>
              ))}
            </>
          )}
        </OverlayPanel>
          </>
        )}
      </div>

      {shouldRenderBulkSelectConfirmModal && (
        <div
          className={`create-user__overlay${isClosingBulkSelectConfirmModal ? ' create-user__overlay--closing' : ''}`}
          role="dialog"
          aria-modal="true"
          style={{ pointerEvents: 'auto' }}
        >
          <div
            ref={bulkModalRef}
            className={`create-user__modal${isClosingBulkSelectConfirmModal ? ' create-user__modal--closing' : ''}`}
            style={{
              top: bulkModalPosition.y,
              left: bulkModalPosition.x,
              width: 'min(440px, calc(100vw - 32px))',
              height: 'auto',
              maxHeight: 'none',
              minWidth: 0,
              minHeight: 0,
            }}
          >
            <header className="create-user__header" onMouseDown={handleBulkModalMouseDown}>
              <div className="create-user__header-text">
                <h3>Confirmar selección global</h3>
              </div>
            </header>

            <div className="create-user__body">
              <p style={{ margin: 0, lineHeight: 1.5, textAlign: 'center' }}>
                Va a seleccionar{' '}
                <strong>{Number(totalRecords || 0).toLocaleString('es-EC')}</strong>{' '}
                productos. El proceso tomara varios minutos.
              </p>
            </div>

            <div className="create-user__footer">
              <div className="user-details__footer-left">
                <button
                  type="button"
                  className="create-user__action create-user__action--cancel"
                  onClick={() => setShowBulkSelectConfirm(false)}
                >
                  Cancelar
                </button>
              </div>
              <div className="user-details__footer-right">
                <button
                  type="button"
                  className="create-user__action create-user__action--primary"
                  onClick={handleSelectAllRows}
                >
                  Continuar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* En un portal y a pantalla completa: dentro de la tabla quedaba
          centrado respecto de la tarjeta (abajo a la derecha), no de la ventana. */}
      {shouldRenderBulkSelectProgressModal && createPortal(
        <div
          className={`create-user__overlay${isClosingBulkSelectProgressModal ? ' create-user__overlay--closing' : ''}`}
          role="dialog"
          aria-modal="true"
          style={{ position: 'fixed', inset: 0, zIndex: 2000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, pointerEvents: 'auto', background: 'rgba(2, 6, 23, 0.72)', backdropFilter: 'blur(1px)' }}
        >
          <div
            ref={bulkModalRef}
            className={`create-user__modal${isClosingBulkSelectProgressModal ? ' create-user__modal--closing' : ''}`}
            style={{
              position: 'relative',
              width: 'min(440px, calc(100vw - 32px))',
              height: 'auto',
              maxHeight: 'none',
              pointerEvents: 'auto',
              minWidth: 0,
              minHeight: 0,
            }}
          >
            <header className="create-user__header" style={{ cursor: 'default' }}>
              <div className="create-user__header-text" style={{ cursor: 'default' }}>
                <h3>Seleccionando productos</h3>
              </div>
            </header>

            <div className="create-user__body">
              <p style={{ margin: '0 0 12px', lineHeight: 1.5 }}>
                Procesando selección global. Por favor espera.
              </p>
              <div
                style={{
                  width: '100%',
                  height: 12,
                  borderRadius: 999,
                  background: 'rgba(15, 23, 42, 0.12)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${Math.max(0, Math.min(100, bulkSelectProgress.percent || 0))}%`,
                    height: '100%',
                    background: '#0b4f7d',
                    transition: 'width 180ms ease',
                  }}
                />
              </div>
              <div style={{ marginTop: 10, display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: '0.9rem' }}>
                <span>
                  {Number(bulkSelectProgress.loaded || 0).toLocaleString('es-EC')} / {Number(bulkSelectProgress.total || 0).toLocaleString('es-EC')}
                </span>
                <span>
                  Faltan {Math.max(0, (Number(bulkSelectProgress.total) || 0) - (Number(bulkSelectProgress.loaded) || 0)).toLocaleString('es-EC')}
                </span>
                <strong>{Math.max(0, Math.min(100, Number(bulkSelectProgress.percent) || 0))}%</strong>
              </div>
            </div>
            <div className="create-user__footer">
              <div className="user-details__footer-left" />
              <div className="user-details__footer-right">
                <button
                  type="button"
                  className="create-user__action create-user__action--cancel"
                  onClick={handleCancelBulkSelection}
                >
                  Cancelar
                </button>
              </div>
            </div>
          </div>
        </div>,
        getAppPortalRoot()
      )}

      <CreateProducto
        open={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        onCreated={handleCreated}
        token={token}
        onError={showErrorToast}
        currentUser={user}
        showCostField={canSeeCost}
      />

      <ProductoDetails
        open={showDetailsModal}
        productoId={selectedId}
        onClose={() => {
          setShowDetailsModal(false)
        }}
        token={token}
        onUpdated={handleUpdated}
        onDeleted={handleDeleted}
        onError={showErrorToast}
        onSuccess={showSuccessToast}
        currentUser={user}
        allowEdit={canEditProducto}
        allowDelete={canDelete}
        allowComment={Boolean(canEditProducto)}
        showCostField={canSeeCost}
      />

      {shouldRenderSearchModal && (
        <div className={`create-user__overlay${isClosingSearchModal ? ' create-user__overlay--closing' : ''}`} role="dialog" aria-modal="true" style={{ padding: `${SEARCH_PADDING}px` }}>
          <div
            className={`create-user__modal${isClosingSearchModal ? ' create-user__modal--closing' : ''}`}
            ref={searchModalRef}
            style={{
              top: searchPosition.y,
              left: searchPosition.x,
              width: searchSize.width,
              height: searchSize.height,
              maxWidth: `calc(100vw - ${SEARCH_PADDING * 2}px)`,
              maxHeight: `calc(100dvh - ${SEARCH_PADDING * 2}px)`,
            }}
          >
            <header className="create-user__header" onMouseDown={handleSearchMouseDown}>
              <div className="create-user__header-text">
                <h3>Buscar inventario</h3>
              </div>
              <div className="create-user__header-actions">
                <button
                  type="button"
                  className="create-user__icon-button create-user__icon-button--maximize"
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={toggleSearchMaximize}
                  aria-label={isSearchMaximized ? 'Restaurar' : 'Maximizar'}
                >
                  <i className={isSearchMaximized ? 'pi pi-window-minimize' : 'pi pi-window-maximize'} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="create-user__icon-button"
                  onClick={() => setShowSearchModal(false)}
                  aria-label="Cerrar"
                ><i className="pi pi-times" aria-hidden="true" /></button>
              </div>
            </header>

            <form className="create-user__form" onSubmit={handleSearchSubmit}>
              <div className="create-user__body inv-search">
                <section className="create-user__section">
                  <div className="inv-search__heading">
                    <h4>Producto</h4>
                  </div>

                  <div className="create-user__grid create-user__grid--two">
                    <label className="create-user__field">
                      <span>Código</span>
                      <input name="codigo" type="text" placeholder="Ej: PRD-001" value={searchCriteria.codigo} onChange={handleSearchInputChange} />
                    </label>

                    <label className="create-user__field">
                      <span>Descripción</span>
                      <input name="nombre" type="text" placeholder="Ej: Filtro de aire" value={searchCriteria.nombre} onChange={handleSearchInputChange} />
                    </label>

                    <label className="create-user__field">
                      <span>OEM</span>
                      <input name="oem" type="text" placeholder="Ej: 1234-ABC" value={searchCriteria.oem} onChange={handleSearchInputChange} />
                    </label>

                    <label className="create-user__field">
                      <span>Referencia</span>
                      <input name="referencia" type="text" placeholder="Ej: W712/75" value={searchCriteria.referencia} onChange={handleSearchInputChange} />
                    </label>

                    <label className="create-user__field">
                      <span>Casa comercial</span>
                      <div className="create-user__dropdown" ref={searchCasaDropdownRef}>
                        <button
                          type="button"
                          className="create-user__dropdown-trigger"
                          onClick={() => {
                            setShowSearchCasaDropdown((prev) => !prev)
                          }}
                        >
                          <span>{searchCasaQuery.trim() ? searchCasaQuery : 'Selecciona una casa comercial'}</span>
                          <i className={`pi pi-chevron-${showSearchCasaDropdown ? 'up' : 'down'}`} />
                        </button>

                        {showSearchCasaDropdown && (
                          <div className="create-user__dropdown-panel">
                            <div className="create-user__dropdown-search">
                              <i className="pi pi-search" />
                              <input
                                type="text"
                                placeholder="Buscar casas comerciales"
                                value={searchCasaQuery}
                                onChange={(event) => {
                                  const value = event.target.value
                                  setSearchCasaQuery(value)
                                  setSearchCriteria((prev) => ({ ...prev, casa_comercial: value }))
                                }}
                              />
                            </div>

                            <div className="create-user__dropdown-results">
                              {searchCasaLoading && <small className="muted">Buscando casas...</small>}
                              {!searchCasaLoading && !searchCasaQuery.trim() && (
                                <small className="muted">Escribe para buscar.</small>
                              )}
                              {!searchCasaLoading && searchCasaQuery.trim() && !searchCasaOptions.length && (
                                <small className="muted">Sin resultados.</small>
                              )}
                              {searchCasaOptions.map((casa) => (
                                <button
                                  key={casa.id}
                                  type="button"
                                  className="create-user__result-option"
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={(event) => {
                                    event.preventDefault()
                                    event.stopPropagation()
                                    setSearchCasaQuery(casa.nombre)
                                    setSearchCriteria((prev) => ({ ...prev, casa_comercial: casa.nombre }))
                                    setShowSearchCasaDropdown(false)
                                  }}
                                >
                                  <div className="create-user__result-info">
                                    <strong>{casa.nombre}</strong>
                                    <small>{casa.codigo ? `Código: ${casa.codigo}` : `ID: ${casa.id}`}</small>
                                  </div>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </label>

                    <label className="create-user__field">
                      <span>Nota</span>
                      <input name="descripcion" type="text" placeholder="Ej: Repuesto original" value={searchCriteria.descripcion} onChange={handleSearchInputChange} />
                    </label>
                  </div>
                </section>

                <section className="create-user__section">
                  <div className="inv-search__heading">
                    <h4>Stock</h4>
                  </div>

                  <div className="inv-search__segmented" role="radiogroup" aria-label="Stock">
                    {[
                      { value: '', label: 'Todos' },
                      { value: 'con', label: 'Con stock' },
                      { value: 'sin', label: 'Sin stock' },
                    ].map((option) => (
                      <button
                        key={`stock-${option.value || 'todos'}`}
                        type="button"
                        role="radio"
                        aria-checked={searchCriteria.stock === option.value}
                        className={`inv-search__segment${searchCriteria.stock === option.value ? ' is-active' : ''}`}
                        onClick={() => setSearchCriteria((prev) => ({ ...prev, stock: option.value }))}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>

                  <div className="create-user__grid create-user__grid--two">
                    <label className="create-user__field">
                      <span>Cantidad total desde</span>
                      <input name="cantidad_min" type="number" min="0" step="1" placeholder="Ej: 1" value={searchCriteria.cantidad_min} onChange={handleSearchInputChange} />
                    </label>
                    <label className="create-user__field">
                      <span>Cantidad total hasta</span>
                      <input name="cantidad_max" type="number" min="0" step="1" placeholder="Ej: 10" value={searchCriteria.cantidad_max} onChange={handleSearchInputChange} />
                    </label>
                  </div>

                  <div className={`inv-search__restock${searchCriteria.restock_bodega ? ' is-active' : ''}`}>
                    <label className="inv-search__restock-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(searchCriteria.restock_bodega)}
                        onChange={(event) => {
                          const checked = event.target.checked
                          setSearchCriteria((prev) => ({
                            ...prev,
                            restock_bodega: checked,
                            restock_sucursal: checked ? (prev.restock_sucursal || defaultRestockBranchId) : '',
                          }))
                        }}
                      />
                      <span className="inv-search__restock-eye" aria-hidden="true"><i className="pi pi-eye" /></span>
                      <span className="inv-search__restock-text">
                        <strong>Restock bodega</strong>
                        <small>Solo los productos con el ojo rojo en la sucursal elegida: alguna ubicación secundaria (por ejemplo la bodega) tiene más que la principal.</small>
                      </span>
                    </label>
                    {searchCriteria.restock_bodega && restockBranches.length > 0 && (
                      <label className="create-user__field inv-search__restock-branch">
                        <span>Sucursal</span>
                        <select name="restock_sucursal" value={searchCriteria.restock_sucursal || defaultRestockBranchId} onChange={handleSearchInputChange}>
                          {restockBranches.map((branch) => (
                            <option key={`restock-branch-${branch.id}`} value={String(branch.id)}>{branch.nombre}</option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>

                  <div className={`inv-search__restock${searchCriteria.faltan_en_sucursal ? ' is-active' : ''}`}>
                    <label className="inv-search__restock-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(searchCriteria.faltan_en_sucursal)}
                        onChange={(event) => {
                          const checked = event.target.checked
                          setSearchCriteria((prev) => ({
                            ...prev,
                            faltan_en_sucursal: checked,
                            faltan_sucursal: checked ? (prev.faltan_sucursal || defaultFaltanBranchId) : '',
                          }))
                        }}
                      />
                      <span className="inv-search__restock-eye" aria-hidden="true"><i className="pi pi-eye-slash" /></span>
                      <span className="inv-search__restock-text">
                        <strong>No están en {(knownBranches.find((b) => String(b.id) === String(searchCriteria.faltan_sucursal || defaultFaltanBranchId)) || {}).nombre || 'la sucursal'}</strong>
                        <small>Solo los productos que en esa sucursal tienen 0, pero en alguna otra sucursal hay al menos una unidad.</small>
                      </span>
                    </label>
                    {searchCriteria.faltan_en_sucursal && knownBranches.length > 0 && (
                      <label className="create-user__field inv-search__restock-branch">
                        <span>Sucursal</span>
                        <select name="faltan_sucursal" value={searchCriteria.faltan_sucursal || defaultFaltanBranchId} onChange={handleSearchInputChange}>
                          {knownBranches.map((branch) => (
                            <option key={`faltan-branch-${branch.id}`} value={String(branch.id)}>{branch.nombre}</option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                </section>

                <section className="create-user__section">
                  <div className="inv-search__heading">
                    <h4>Ubicación</h4>
                  </div>
                  <UbicacionSearchFields
                    token={token}
                    branches={restockBranches}
                    bodegas={bodegas}
                    value={searchCriteria}
                    onChange={(patch) => setSearchCriteria((prev) => ({ ...prev, ...patch }))}
                  />
                </section>

                <section className="create-user__section">
                  <div className="inv-search__heading">
                    <h4>{canSeeCost ? 'Precio y costo' : 'Precio'}</h4>
                  </div>
                  <div className="create-user__grid create-user__grid--two">
                    <label className="create-user__field">
                      <span>Precio desde</span>
                      <MoneyInput
                        name="precio_min"
                        placeholder="Ej: $10.00"
                        value={searchCriteria.precio_min === '' ? null : Number(searchCriteria.precio_min)}
                        onValueChange={(amount) => setSearchCriteria((prev) => ({ ...prev, precio_min: amount == null ? '' : amount.toFixed(2) }))}
                      />
                    </label>
                    <label className="create-user__field">
                      <span>Precio hasta</span>
                      <MoneyInput
                        name="precio_max"
                        placeholder="Ej: $60.00"
                        value={searchCriteria.precio_max === '' ? null : Number(searchCriteria.precio_max)}
                        onValueChange={(amount) => setSearchCriteria((prev) => ({ ...prev, precio_max: amount == null ? '' : amount.toFixed(2) }))}
                      />
                    </label>
                    {canSeeCost && (
                      <>
                        <label className="create-user__field">
                          <span>Costo desde</span>
                          <MoneyInput
                            name="costo_min"
                            placeholder="Ej: $5.00"
                            value={searchCriteria.costo_min === '' ? null : Number(searchCriteria.costo_min)}
                            onValueChange={(amount) => setSearchCriteria((prev) => ({ ...prev, costo_min: amount == null ? '' : amount.toFixed(2) }))}
                          />
                        </label>
                        <label className="create-user__field">
                          <span>Costo hasta</span>
                          <MoneyInput
                            name="costo_max"
                            placeholder="Ej: $30.00"
                            value={searchCriteria.costo_max === '' ? null : Number(searchCriteria.costo_max)}
                            onValueChange={(amount) => setSearchCriteria((prev) => ({ ...prev, costo_max: amount == null ? '' : amount.toFixed(2) }))}
                          />
                        </label>
                      </>
                    )}
                  </div>
                </section>

                <section className="create-user__section">
                  <div className="inv-search__heading">
                    <h4>Fecha de creación</h4>
                  </div>
                  <div className="create-user__grid create-user__grid--two">
                    <label className="create-user__field">
                      <span>Desde</span>
                      <input name="fecha_desde" type="date" value={searchCriteria.fecha_desde} max={searchCriteria.fecha_hasta || undefined} onChange={handleSearchInputChange} />
                    </label>
                    <label className="create-user__field">
                      <span>Hasta</span>
                      <input name="fecha_hasta" type="date" value={searchCriteria.fecha_hasta} min={searchCriteria.fecha_desde || undefined} onChange={handleSearchInputChange} />
                    </label>
                  </div>
                </section>

                <section className="create-user__section">
                  <div className="inv-search__heading">
                    <h4>Datos incompletos</h4>
                    <small>Para encontrar productos que falta completar en el catálogo.</small>
                  </div>
                  <div className="inv-search__chips">
                    {[
                      { name: 'sin_precio', label: 'Sin precio' },
                      ...(canSeeCost ? [{ name: 'sin_costo', label: 'Sin costo' }] : []),
                      { name: 'sin_casa', label: 'Sin casa comercial' },
                      { name: 'sin_oem', label: 'Sin OEM' },
                    ].map((chip) => (
                      <button
                        key={chip.name}
                        type="button"
                        aria-pressed={Boolean(searchCriteria[chip.name])}
                        className={`inv-search__chip${searchCriteria[chip.name] ? ' is-active' : ''}`}
                        onClick={() => setSearchCriteria((prev) => ({ ...prev, [chip.name]: !prev[chip.name] }))}
                      >
                        {searchCriteria[chip.name] && <i className="pi pi-check" aria-hidden="true" />}
                        {chip.label}
                      </button>
                    ))}
                  </div>
                </section>

                {branches.length > 0 && (
                  <section className="create-user__section">
                    <div className="inv-search__heading">
                      <h4>Cantidad por sucursal</h4>
                      <small>Se combinan: por ejemplo, mínimo en una y máximo en otra muestra solo los productos que cumplen ambas.</small>
                    </div>
                    <div className="inv-search__branches">
                      <div className="inv-search__branches-head" aria-hidden="true">
                        <span>Sucursal</span>
                        <span>Mínimo</span>
                        <span>Máximo</span>
                      </div>
                      {branches.map((branch) => (
                        <div key={`branch-qty-filter-${branch.id}`} className="inv-search__branch-row">
                          <strong>{branch.nombre}</strong>
                          <input
                            name={`sucursal_min_${branch.id}`}
                            type="number"
                            min="0"
                            step="1"
                            aria-label={`Mínimo en ${branch.nombre}`}
                            value={searchCriteria[`sucursal_min_${branch.id}`] || ''}
                            onChange={handleSearchInputChange}
                          />
                          <input
                            name={`sucursal_max_${branch.id}`}
                            type="number"
                            min="0"
                            step="1"
                            aria-label={`Máximo en ${branch.nombre}`}
                            value={searchCriteria[`sucursal_max_${branch.id}`] || ''}
                            onChange={handleSearchInputChange}
                          />
                        </div>
                      ))}
                    </div>
                  </section>
                )}
              </div>

              <div className="create-user__footer">
                <div className="user-details__footer-left">
                  <button
                    type="button"
                    className="create-user__action"
                    onClick={() => setSearchCriteria(initialSearchCriteria)}
                  >
                    Limpiar filtros
                  </button>
                  <button type="button" className="create-user__action create-user__action--cancel" onClick={() => setShowSearchModal(false)}>
                    Cancelar
                  </button>
                </div>
                <div className="user-details__footer-right">
                  <button type="submit" className="create-user__action create-user__action--primary">
                    Buscar
                  </button>
                </div>
              </div>
            </form>
            <button
              type="button"
              aria-label="Cambiar tamaño de ventana"
              className="create-user__resize-handle"
              onMouseDown={handleSearchResizeMouseDown}
            />
          </div>
        </div>
      )}
    </div>
  )
}

export default InventarioTableV2
