import { Fragment, forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeftRight, Check, GripVertical, X } from 'lucide-react'
import '../../admin/CreateUsuario/CreateUsuario.css'
import '../InventarioDetails/InventarioDetails.css'
import { API_URL, authFetch } from '../../../../utils/api'
import { emitRemindersSync } from '../../common/reminders/remindersStorage'
import BodegaLocationPreview from './BodegaLocationPreview'
import BlockerNotice from '../../common/BlockerNotice'
import useAjusteInventario from '../../common/ajusteInventario/useAjusteInventario'
import { getAppPortalRoot as getPortalHost } from '../../../../utils/portalRoot'
import { useCloseDropdownsOnTabSwitch } from '../../../../hooks/useCloseDropdownsOnTabSwitch'

const parseNumber = (value) => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return 0
  return Math.max(0, Math.floor(parsed))
}
const parseQuantity = (value) => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return null
  return Math.max(0, Math.floor(parsed))
}
const normalizeScopeBranchId = (value) => String(value ?? '').trim()
// TEMPORAL y POR UBICAR: sus filas en 0 se borran solas, no pueden quedar en 0.
const isSpecialDivisionName = (nombre) => {
  const value = String(nombre ?? '').trim().toUpperCase()
  return value === 'TEMPORAL' || value === 'POR UBICAR' || value === 'POR ENCONTRAR'
}
const isPorUbicarEntry = (entry) => {
  const upper = (value) => String(value ?? '').trim().toUpperCase()
  return upper(entry?.subdivision?.nombre) === 'POR UBICAR' && upper(entry?.subdivision?.division?.nombre) === 'POR UBICAR'
}
const ZERO_SPECIAL_LOCATION_ERROR =
  'TEMPORAL y POR UBICAR no pueden quedar en 0 (se borran solas). Ingresa una cantidad mayor a 0 o elige otra ubicación.'
const normalizeForSearch = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
const SCOPE_EDIT_LOCATION_ERROR =
  'No puedes modificar esta ubicacion porque pertenece a una sucursal sin permiso. Solo puedes editar o eliminar ubicaciones en las sucursales que tienes autorizadas en Productos.'
const SCOPE_DELETE_LOCATION_ERROR =
  'No puedes eliminar esta ubicacion porque pertenece a una sucursal sin permiso. Solo puedes eliminar ubicaciones en las sucursales que tienes autorizadas en Productos.'
const normalizeErrorText = (value) => String(value ?? '').trim().toLowerCase()
const LOCATION_PLAN_HINT = 'Agrégalas en el plano de la bodega (Sucursales › Bodegas › Plano).'
// Mensaje del desplegable vacio: distingue "no hay nada configurado" de
// "la busqueda no coincide", y dice donde configurarlo.
const getEmptyLevelMessage = (field, parentName) => {
  if (field === 'sucursal') return 'No hay sucursales configuradas. Créalas en Sucursales › Sucursales.'
  if (field === 'bodega') return `${parentName || 'Esta sucursal'} no tiene bodegas. Créalas en Sucursales › Bodegas.`
  if (field === 'division') return `${parentName ? `La bodega ${parentName}` : 'Esta bodega'} no tiene divisiones. ${LOCATION_PLAN_HINT}`
  return `${parentName ? `La división ${parentName}` : 'Esta división'} no tiene subdivisiones. ${LOCATION_PLAN_HINT}`
}
const renderEmptyResults = (hasOptions, query, emptyMessage) => (
  <small className="muted">
    {hasOptions || !emptyMessage
      ? (String(query ?? '').trim() ? `Ninguna opción coincide con "${String(query).trim()}".` : 'Sin resultados.')
      : emptyMessage}
  </small>
)

const InventarioEditor = forwardRef(function InventarioEditor(
  {
    productId,
    token,
    branches = [],
    bodegas = [],
    subdivisions = [],
    inventarioEntries: allInventarioEntries = [],
    ordenUbicaciones = {},
    editableBranchIds = null,
    fullyEditableBranchIds = null,
    disabled = false,
    onSaved,
    onError,
    onSuccess,
    onAjusteConfirmado,
  },
  ref
) {
  // Lo que esta en POR UBICAR no se ve ni se edita aqui (en el Inventario va
  // entre parentesis): se cuenta y se guarda desde "Por ubicar". Un ajuste de
  // cantidades solo toca las ubicaciones normales.
  const inventarioEntries = useMemo(
    () => allInventarioEntries.filter((entry) => !isPorUbicarEntry(entry)),
    [allInventarioEntries]
  )
  const [saving, setSaving] = useState(false)
  const [transferSaving, setTransferSaving] = useState(false)
  const [error, setError] = useState(null)
  const [locations, setLocations] = useState([])
  // Orden de ubicaciones elegido por el usuario: {subdivisionId: orden}. En
  // cada sucursal la primera es la principal (la que pone el ojo en rojo en
  // la tabla cuando le queda poco). Se guarda en el servidor al soltar.
  const [locationOrder, setLocationOrder] = useState(() => ({ ...(ordenUbicaciones || {}) }))
  const [orderSaving, setOrderSaving] = useState(false)
  const [dragState, setDragState] = useState(null) // fila levantada: posicion y destino
  const [locationDraft, setLocationDraft] = useState({
    sucursalId: '',
    bodegaId: '',
    divisionId: '',
    subdivisionId: '',
    cantidad: '1',
  })
  const [showLocationForm, setShowLocationForm] = useState(false)
  const [locationError, setLocationError] = useState('')
  const [showLocationBranchDropdown, setShowLocationBranchDropdown] = useState(false)
  const [showLocationBodegaDropdown, setShowLocationBodegaDropdown] = useState(false)
  const [showLocationDivisionDropdown, setShowLocationDivisionDropdown] = useState(false)
  const [showLocationSubdivisionDropdown, setShowLocationSubdivisionDropdown] = useState(false)
  const [locationBranchQuery, setLocationBranchQuery] = useState('')
  const [locationBodegaQuery, setLocationBodegaQuery] = useState('')
  const [locationDivisionQuery, setLocationDivisionQuery] = useState('')
  const [locationSubdivisionQuery, setLocationSubdivisionQuery] = useState('')
  const [locationBranchDebouncedQuery, setLocationBranchDebouncedQuery] = useState('')
  const [locationBodegaDebouncedQuery, setLocationBodegaDebouncedQuery] = useState('')
  const [locationDivisionDebouncedQuery, setLocationDivisionDebouncedQuery] = useState('')
  const [locationSubdivisionDebouncedQuery, setLocationSubdivisionDebouncedQuery] = useState('')
  const [openRowDropdown, setOpenRowDropdown] = useState(null) // { uid, field }
  const [rowDropdownQuery, setRowDropdownQuery] = useState('')
  const [rowDropdownDebouncedQuery, setRowDropdownDebouncedQuery] = useState('')

  const [transferUid, setTransferUid] = useState(null)
  const [transferDraft, setTransferDraft] = useState({ bodegaId: '', divisionId: '', subdivisionId: '', cantidad: '1' })
  const [openTransferDropdown, setOpenTransferDropdown] = useState(null) // 'bodega' | 'division' | 'subdivision'
  const [transferDropdownRect, setTransferDropdownRect] = useState(null)
  const [transferDropdownQuery, setTransferDropdownQuery] = useState('')
  const [transferDropdownDebouncedQuery, setTransferDropdownDebouncedQuery] = useState('')

  const locationBranchDropdownRef = useRef(null)
  const locationBodegaDropdownRef = useRef(null)
  const locationDivisionDropdownRef = useRef(null)
  const locationSubdivisionDropdownRef = useRef(null)
  const rowDropdownRef = useRef(null)
  const transferDropdownRef = useRef(null)
  const transferPanelRef = useRef(null)
  const lastNotifiedErrorRef = useRef({ message: '', at: 0 })

  const notifyErrorOnce = useCallback(
    (message) => {
      const normalizedMessage = String(message || '').trim()
      if (!normalizedMessage) return
      const now = Date.now()
      const last = lastNotifiedErrorRef.current
      if (last.message === normalizedMessage && now - last.at < 700) return
      lastNotifiedErrorRef.current = { message: normalizedMessage, at: now }
      onError?.(normalizedMessage)
    },
    [onError]
  )

  useEffect(() => {
    if (!locationError) return
    notifyErrorOnce(locationError)
  }, [locationError, notifyErrorOnce])

  useEffect(() => {
    if (!error) return
    notifyErrorOnce(error)
  }, [error, notifyErrorOnce])

  const entryBySubdivision = useMemo(() => {
    const map = new Map()
    inventarioEntries.forEach((entry) => {
      const subdivisionId = entry?.subdivisionId ?? entry?.subdivision?.id
      if (!subdivisionId) return
      const key = String(subdivisionId)
      if (!map.has(key)) {
        map.set(key, entry)
      }
    })
    return map
  }, [inventarioEntries])

  const branchById = useMemo(
    () => new Map(branches.map((branch) => [String(branch.id), branch])),
    [branches]
  )
  const bodegaById = useMemo(
    () => new Map(bodegas.map((bodega) => [String(bodega.id), bodega])),
    [bodegas]
  )
  const subdivisionById = useMemo(
    () => new Map(subdivisions.map((subdivision) => [String(subdivision.id), subdivision])),
    [subdivisions]
  )
  const divisions = useMemo(() => {
    const map = new Map()
    subdivisions.forEach((subdivision) => {
      const division = subdivision?.division
      if (!division?.id) return
      if (!map.has(division.id)) map.set(division.id, division)
    })
    return Array.from(map.values())
  }, [subdivisions])
  const divisionById = useMemo(
    () => new Map(divisions.map((division) => [String(division.id), division])),
    [divisions]
  )

  const bodegasBySucursal = useMemo(() => {
    const map = new Map()
    bodegas.forEach((bodega) => {
      const sucursalId = bodega?.sucursal?.id ?? bodega?.sucursal_id
      if (!sucursalId) return
      const key = String(sucursalId)
      const list = map.get(key) || []
      list.push(bodega)
      map.set(key, list)
    })
    return map
  }, [bodegas])
  const divisionsByBodega = useMemo(() => {
    const map = new Map()
    divisions.forEach((division) => {
      const bodegaId = division?.bodega?.id ?? division?.bodega_id
      if (!bodegaId) return
      const key = String(bodegaId)
      const list = map.get(key) || []
      list.push(division)
      map.set(key, list)
    })
    return map
  }, [divisions])

  const subdivisionsByDivision = useMemo(() => {
    const map = new Map()
    subdivisions.forEach((subdivision) => {
      const divisionId = subdivision?.division?.id
      if (!divisionId) return
      const key = String(divisionId)
      const list = map.get(key) || []
      list.push(subdivision)
      map.set(key, list)
    })
    return map
  }, [subdivisions])

  // Al elegir una division la subdivision nunca queda vacia: sale la primera
  // libre (en el mismo orden del desplegable) y luego se puede cambiar.
  const firstSubdivisionOf = useCallback((divisionId, excludedIds = new Set()) => {
    const subs = subdivisionsByDivision.get(String(divisionId)) || []
    return subs.find((sub) => !excludedIds.has(String(sub.id))) || null
  }, [subdivisionsByDivision])

  const availableBodegas = useMemo(
    () => (locationDraft.sucursalId ? bodegasBySucursal.get(locationDraft.sucursalId) || [] : []),
    [bodegasBySucursal, locationDraft.sucursalId]
  )
  const availableDivisions = useMemo(
    () => (locationDraft.bodegaId ? divisionsByBodega.get(locationDraft.bodegaId) || [] : []),
    [divisionsByBodega, locationDraft.bodegaId]
  )
  const availableSubdivisions = useMemo(
    () => (locationDraft.divisionId ? subdivisionsByDivision.get(locationDraft.divisionId) || [] : []),
    [subdivisionsByDivision, locationDraft.divisionId]
  )

  useEffect(() => {
    const timer = window.setTimeout(
      () => setLocationBranchDebouncedQuery(normalizeForSearch(locationBranchQuery)),
      260
    )
    return () => window.clearTimeout(timer)
  }, [locationBranchQuery])

  useEffect(() => {
    const timer = window.setTimeout(
      () => setLocationBodegaDebouncedQuery(normalizeForSearch(locationBodegaQuery)),
      260
    )
    return () => window.clearTimeout(timer)
  }, [locationBodegaQuery])

  useEffect(() => {
    const timer = window.setTimeout(
      () => setLocationDivisionDebouncedQuery(normalizeForSearch(locationDivisionQuery)),
      260
    )
    return () => window.clearTimeout(timer)
  }, [locationDivisionQuery])

  useEffect(() => {
    const timer = window.setTimeout(
      () => setLocationSubdivisionDebouncedQuery(normalizeForSearch(locationSubdivisionQuery)),
      260
    )
    return () => window.clearTimeout(timer)
  }, [locationSubdivisionQuery])

  useEffect(() => {
    if (
      !showLocationBranchDropdown &&
      !showLocationBodegaDropdown &&
      !showLocationDivisionDropdown &&
      !showLocationSubdivisionDropdown
    ) {
      return undefined
    }

    const handleOutsideClick = (event) => {
      const target = event.target
      if (
        showLocationBranchDropdown &&
        locationBranchDropdownRef.current &&
        !locationBranchDropdownRef.current.contains(target)
      ) {
        setShowLocationBranchDropdown(false)
      }
      if (
        showLocationBodegaDropdown &&
        locationBodegaDropdownRef.current &&
        !locationBodegaDropdownRef.current.contains(target)
      ) {
        setShowLocationBodegaDropdown(false)
      }
      if (
        showLocationDivisionDropdown &&
        locationDivisionDropdownRef.current &&
        !locationDivisionDropdownRef.current.contains(target)
      ) {
        setShowLocationDivisionDropdown(false)
      }
      if (
        showLocationSubdivisionDropdown &&
        locationSubdivisionDropdownRef.current &&
        !locationSubdivisionDropdownRef.current.contains(target)
      ) {
        setShowLocationSubdivisionDropdown(false)
      }
    }

    document.addEventListener('mousedown', handleOutsideClick, true)
    return () => document.removeEventListener('mousedown', handleOutsideClick, true)
  }, [
    showLocationBranchDropdown,
    showLocationBodegaDropdown,
    showLocationDivisionDropdown,
    showLocationSubdivisionDropdown,
  ])

  useEffect(() => {
    const timer = window.setTimeout(
      () => setRowDropdownDebouncedQuery(normalizeForSearch(rowDropdownQuery)),
      260
    )
    return () => window.clearTimeout(timer)
  }, [rowDropdownQuery])

  useEffect(() => {
    if (!openRowDropdown) return undefined
    const handleOutsideClick = (event) => {
      if (rowDropdownRef.current && !rowDropdownRef.current.contains(event.target)) {
        setOpenRowDropdown(null)
        setRowDropdownQuery('')
      }
    }
    document.addEventListener('mousedown', handleOutsideClick, true)
    return () => document.removeEventListener('mousedown', handleOutsideClick, true)
  }, [openRowDropdown])

  useEffect(() => {
    if (!openTransferDropdown) return undefined
    const handleOutsideClick = (event) => {
      const inTrigger = transferDropdownRef.current?.contains(event.target)
      const inPanel = transferPanelRef.current?.contains(event.target)
      if (!inTrigger && !inPanel) {
        setOpenTransferDropdown(null)
        setTransferDropdownQuery('')
      }
    }
    document.addEventListener('mousedown', handleOutsideClick, true)
    return () => document.removeEventListener('mousedown', handleOutsideClick, true)
  }, [openTransferDropdown])

  useCloseDropdownsOnTabSwitch(
    useCallback(() => {
      setOpenTransferDropdown(null)
      setTransferDropdownRect(null)
      setTransferDropdownQuery('')
    }, [])
  )

  useEffect(() => {
    const timer = window.setTimeout(
      () => setTransferDropdownDebouncedQuery(normalizeForSearch(transferDropdownQuery)),
      260
    )
    return () => window.clearTimeout(timer)
  }, [transferDropdownQuery])

  const filteredLocationBranches = useMemo(() => {
    if (!locationBranchDebouncedQuery) return branches
    return branches.filter((branch) => {
      const branchName = normalizeForSearch(branch?.nombre)
      const branchAddress = normalizeForSearch(branch?.direccion)
      return (
        branchName.includes(locationBranchDebouncedQuery) ||
        branchAddress.includes(locationBranchDebouncedQuery)
      )
    })
  }, [branches, locationBranchDebouncedQuery])

  const filteredLocationBodegas = useMemo(() => {
    if (!locationBodegaDebouncedQuery) return availableBodegas
    return availableBodegas.filter((bodega) =>
      normalizeForSearch(bodega?.nombre).includes(locationBodegaDebouncedQuery)
    )
  }, [availableBodegas, locationBodegaDebouncedQuery])

  const filteredLocationDivisions = useMemo(() => {
    if (!locationDivisionDebouncedQuery) return availableDivisions
    return availableDivisions.filter((division) =>
      normalizeForSearch(division?.nombre).includes(locationDivisionDebouncedQuery)
    )
  }, [availableDivisions, locationDivisionDebouncedQuery])

  const filteredLocationSubdivisions = useMemo(() => {
    if (!locationSubdivisionDebouncedQuery) return availableSubdivisions
    return availableSubdivisions.filter((subdivision) =>
      normalizeForSearch(subdivision?.nombre).includes(locationSubdivisionDebouncedQuery)
    )
  }, [availableSubdivisions, locationSubdivisionDebouncedQuery])

  const usedSubdivisionIds = useMemo(
    () => new Set(locations.map((loc) => String(loc.subdivisionId)).filter(Boolean)),
    [locations]
  )

  const selectedLocationBranch = useMemo(
    () => branchById.get(String(locationDraft.sucursalId || '')) || null,
    [branchById, locationDraft.sucursalId]
  )
  const selectedLocationBodega = useMemo(
    () => bodegaById.get(String(locationDraft.bodegaId || '')) || null,
    [bodegaById, locationDraft.bodegaId]
  )
  const selectedLocationDivision = useMemo(
    () => divisionById.get(String(locationDraft.divisionId || '')) || null,
    [divisionById, locationDraft.divisionId]
  )
  const selectedLocationSubdivision = useMemo(
    () => subdivisionById.get(String(locationDraft.subdivisionId || '')) || null,
    [subdivisionById, locationDraft.subdivisionId]
  )
  const editableBranchIdSet = useMemo(() => {
    if (editableBranchIds == null) return null
    const branchIds = editableBranchIds instanceof Set
      ? Array.from(editableBranchIds)
      : (Array.isArray(editableBranchIds) ? editableBranchIds : [])
    return new Set(branchIds.map((branchId) => normalizeScopeBranchId(branchId)).filter(Boolean))
  }, [editableBranchIds])
  const canManageBranchLocation = useCallback(
    (branchId) => {
      if (!(editableBranchIdSet instanceof Set)) return true
      const normalizedBranchId = normalizeScopeBranchId(branchId)
      if (!normalizedBranchId) return false
      return editableBranchIdSet.has(normalizedBranchId)
    },
    [editableBranchIdSet]
  )
  const canManageLocationDraft = useMemo(
    () => (!locationDraft.sucursalId ? true : canManageBranchLocation(locationDraft.sucursalId)),
    [locationDraft.sucursalId, canManageBranchLocation]
  )

  const editorDisabled = disabled || saving
  const transferBusy = saving || transferSaving
  const createLocationUid = useCallback(
    () => `loc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    []
  )

  const savedTotalsRef = useRef(new Map())
  const motivoAjusteRef = useRef('')
  const onAjusteConfirmadoRef = useRef(onAjusteConfirmado)
  onAjusteConfirmadoRef.current = onAjusteConfirmado
  const cantidadAntesRef = useRef({})

  const resetEditorState = useCallback(() => {
    const nextLocations = inventarioEntries
      .map((entry) => {
        const subdivisionId = entry?.subdivisionId ?? entry?.subdivision?.id
        if (!subdivisionId) return null
        const subdivision = subdivisionById.get(String(subdivisionId)) || entry?.subdivision
        const division = subdivision?.division || divisionById.get(String(subdivision?.division?.id))
        const bodega = division?.bodega || bodegaById.get(String(division?.bodega?.id))
        const sucursal = bodega?.sucursal || branchById.get(String(bodega?.sucursal?.id ?? bodega?.sucursal_id))

        return {
          uid: entry?.id ? `entry-${entry.id}` : createLocationUid(),
          sucursalId: sucursal?.id ? String(sucursal.id) : '',
          sucursalNombre: sucursal?.nombre || '-',
          bodegaId: bodega?.id ? String(bodega.id) : '',
          bodegaNombre: bodega?.nombre || '-',
          divisionId: division?.id ? String(division.id) : '',
          divisionNombre: division?.nombre || '-',
          subdivisionId: String(subdivisionId),
          subdivisionNombre: subdivision?.nombre || '-',
          cantidad: entry?.cantidad ?? 0,
        }
      })
      .filter(Boolean)

    // Total guardado por sucursal: contra esto se ve si un cambio de cantidad
    // es un ajuste (sube o baja la sucursal) o solo un reparto interno.
    const totals = new Map()
    nextLocations.forEach((location) => {
      const prev = totals.get(location.sucursalId) || { total: 0, nombre: location.sucursalNombre }
      totals.set(location.sucursalId, { ...prev, total: prev.total + (Number(location.cantidad) || 0) })
    })
    savedTotalsRef.current = totals
    motivoAjusteRef.current = ''

    setLocations(nextLocations)
    setShowLocationForm(false)
    setLocationDraft({
      sucursalId: '',
      bodegaId: '',
      divisionId: '',
      subdivisionId: '',
      cantidad: '1',
    })
    setLocationError('')
    setShowLocationBranchDropdown(false)
    setShowLocationBodegaDropdown(false)
    setShowLocationDivisionDropdown(false)
    setShowLocationSubdivisionDropdown(false)
    setLocationBranchQuery('')
    setLocationBodegaQuery('')
    setLocationDivisionQuery('')
    setLocationSubdivisionQuery('')
    setLocationBranchDebouncedQuery('')
    setLocationBodegaDebouncedQuery('')
    setLocationDivisionDebouncedQuery('')
    setLocationSubdivisionDebouncedQuery('')
  }, [
    inventarioEntries,
    subdivisionById,
    bodegaById,
    branchById,
    divisionById,
    createLocationUid,
    productId,
  ])

  useEffect(() => {
    resetEditorState()
  }, [resetEditorState])

  const handleLocationSelect = (field, value) => {
    setLocationError('')
    setLocationDraft((prev) => {
      if (field === 'sucursalId') {
        return {
          ...prev,
          sucursalId: value,
          bodegaId: '',
          divisionId: '',
          subdivisionId: '',
        }
      }
      if (field === 'bodegaId') {
        return {
          ...prev,
          bodegaId: value,
          divisionId: '',
          subdivisionId: '',
        }
      }
      if (field === 'divisionId') {
        const used = new Set(locations.map((loc) => String(loc.subdivisionId)))
        const first = firstSubdivisionOf(value, used)
        return {
          ...prev,
          divisionId: value,
          subdivisionId: first ? String(first.id) : '',
        }
      }
      return {
        ...prev,
        [field]: value,
      }
    })
  }

  const closeAllLocationDropdowns = () => {
    setShowLocationBranchDropdown(false)
    setShowLocationBodegaDropdown(false)
    setShowLocationDivisionDropdown(false)
    setShowLocationSubdivisionDropdown(false)
  }

  const handleLocationBranchPick = (branch) => {
    if (!canManageBranchLocation(branch?.id)) {
      setLocationError(SCOPE_EDIT_LOCATION_ERROR)
      return
    }
    handleLocationSelect('sucursalId', String(branch?.id || ''))
    closeAllLocationDropdowns()
    setLocationBodegaQuery('')
    setLocationDivisionQuery('')
    setLocationSubdivisionQuery('')
  }

  const handleLocationBodegaPick = (bodega) => {
    handleLocationSelect('bodegaId', String(bodega?.id || ''))
    closeAllLocationDropdowns()
    setLocationDivisionQuery('')
    setLocationSubdivisionQuery('')
  }

  const handleLocationDivisionPick = (division) => {
    handleLocationSelect('divisionId', String(division?.id || ''))
    closeAllLocationDropdowns()
    setLocationSubdivisionQuery('')
  }

  const handleLocationSubdivisionPick = (subdivision) => {
    handleLocationSelect('subdivisionId', String(subdivision?.id || ''))
    closeAllLocationDropdowns()
  }

  // Ubicacion nueva en 0 para un producto sin unidades en la sucursal (no crea
  // stock). La crea el servidor para quien no puede editar cantidades.
  const handleAddEmptyLocation = async () => {
    if (transferSaving || !productId) return
    const subdivision = subdivisionById.get(String(locationDraft.subdivisionId))
    const division = divisionById.get(String(locationDraft.divisionId))
    const bodega = bodegaById.get(String(locationDraft.bodegaId))
    const sucursal = branchById.get(String(locationDraft.sucursalId))
    if (locations.some((item) => item.subdivisionId === String(locationDraft.subdivisionId))) {
      setLocationError('Esa subdivision ya esta en la tabla.')
      return
    }
    setTransferSaving(true)
    setLocationError('')
    try {
      const response = await authFetch(
        `${API_URL}/inventario/inventario/mover/`,
        {
          method: 'POST',
          body: JSON.stringify({
            producto_id: productId,
            destino_subdivision_id: Number(locationDraft.subdivisionId),
            cantidad: 0,
          }),
        },
        token
      )
      if (!response.ok) {
        const detailPayload = await response.json().catch(() => ({}))
        throw new Error(String(detailPayload?.detail || '').trim() || 'No se pudo agregar la ubicacion.')
      }
      setLocations((prev) => [
        ...prev,
        {
          uid: createLocationUid(),
          sucursalId: String(locationDraft.sucursalId),
          sucursalNombre: sucursal?.nombre || '-',
          bodegaId: String(locationDraft.bodegaId),
          bodegaNombre: bodega?.nombre || '-',
          divisionId: String(locationDraft.divisionId),
          divisionNombre: division?.nombre || '-',
          subdivisionId: String(locationDraft.subdivisionId),
          subdivisionNombre: subdivision?.nombre || '-',
          cantidad: 0,
        },
      ])
      setLocationDraft((prev) => ({ ...prev, divisionId: '', subdivisionId: '', cantidad: '0', origenUid: '' }))
      setLocationDivisionQuery('')
      setLocationSubdivisionQuery('')
      closeAllLocationDropdowns()
      setShowLocationForm(false)
      onSaved?.()
      onSuccess?.(
        `La ubicación ${[bodega?.nombre, division?.nombre, subdivision?.nombre].filter(Boolean).join(' / ')} quedó agregada con 0 unidades.`,
        'Ubicación agregada'
      )
    } catch (err) {
      setLocationError(err?.message || 'No se pudo agregar la ubicacion.')
    } finally {
      setTransferSaving(false)
    }
  }

  const handleAddLocation = () => {
    if (soloUbicacion) {
      if (!locationDraft.sucursalId) {
        setLocationError('Selecciona una sucursal.')
        return
      }
      if (!locationDraft.bodegaId || !locationDraft.divisionId || !locationDraft.subdivisionId) {
        setLocationError('Selecciona bodega, división y subdivisión de la ubicación nueva.')
        return
      }
      if (!origenSoloUbicacion) {
        // Sin unidades en la sucursal: solo se puede dejar la ubicacion en 0.
        if (parseQuantity(locationDraft.cantidad) !== 0 || String(locationDraft.cantidad ?? '').trim() === '') {
          setLocationError('Este producto no tiene unidades en esta sucursal: la ubicación se agrega con cantidad 0.')
          return
        }
        void handleAddEmptyLocation()
        return
      }
      void handleConfirmTransfer(origenSoloUbicacion, {
        bodegaId: locationDraft.bodegaId,
        divisionId: locationDraft.divisionId,
        subdivisionId: locationDraft.subdivisionId,
        cantidad: locationDraft.cantidad,
      })
      return
    }
    const sucursalId = locationDraft.sucursalId
    const bodegaId = locationDraft.bodegaId
    const divisionId = locationDraft.divisionId
    const subdivisionId = locationDraft.subdivisionId
    const quantity = parseQuantity(locationDraft.cantidad)

    if (!sucursalId) {
      setLocationError('Selecciona una sucursal.')
      return
    }
    if (!canManageBranchLocation(sucursalId)) {
      setLocationError(SCOPE_EDIT_LOCATION_ERROR)
      return
    }
    if (!bodegaId) {
      setLocationError('Selecciona una bodega.')
      return
    }
    if (!divisionId) {
      setLocationError('Selecciona una division.')
      return
    }
    if (!subdivisionId) {
      setLocationError('Selecciona una subdivision.')
      return
    }
    if (quantity == null || String(locationDraft.cantidad ?? '').trim() === '') {
      setLocationError('Ingresa una cantidad valida.')
      return
    }
    // En 0 se puede (administrador: este formulario solo lo usa quien puede
    // cambiar cantidades), menos en TEMPORAL / POR UBICAR, que se borran solas en 0.
    const pickedDivision = divisionById.get(String(divisionId))
    if (quantity === 0 && isSpecialDivisionName(pickedDivision?.nombre)) {
      setLocationError(ZERO_SPECIAL_LOCATION_ERROR)
      return
    }
    const allowedSubs = subdivisionsByDivision.get(String(divisionId)) || []
    if (!allowedSubs.some((sub) => String(sub.id) === String(subdivisionId))) {
      setLocationError('La subdivision no pertenece a la division seleccionada.')
      return
    }
    if (locations.some((item) => item.subdivisionId === String(subdivisionId))) {
      setLocationError('Esa subdivision ya esta en la tabla.')
      return
    }

    const subdivision = subdivisionById.get(String(subdivisionId))
    const division = divisionById.get(String(divisionId))
    const bodega = bodegaById.get(String(bodegaId))
    const sucursal = branchById.get(String(sucursalId))

    const nextEntry = {
      uid: createLocationUid(),
      sucursalId: String(sucursalId),
      sucursalNombre: sucursal?.nombre || '-',
      bodegaId: String(bodegaId),
      bodegaNombre: bodega?.nombre || '-',
      divisionId: String(divisionId),
      divisionNombre: division?.nombre || subdivision?.division?.nombre || '-',
      subdivisionId: String(subdivisionId),
      subdivisionNombre: subdivision?.nombre || '-',
      cantidad: quantity,
    }

    setLocations((prev) => [...prev, nextEntry])
    setLocationDraft((prev) => ({
      ...prev,
      divisionId: '',
      subdivisionId: '',
      cantidad: '1',
    }))
    setLocationDivisionQuery('')
    setLocationSubdivisionQuery('')
    closeAllLocationDropdowns()
    setLocationError('')
  }

  const fullyEditableBranchIdSet = useMemo(() => {
    if (fullyEditableBranchIds == null) return null
    const branchIds = Array.isArray(fullyEditableBranchIds) ? fullyEditableBranchIds : []
    return new Set(branchIds.map((id) => normalizeScopeBranchId(id)).filter(Boolean))
  }, [fullyEditableBranchIds])

  const canInlineEditBranchLocation = useCallback(
    (branchId) => {
      if (!(fullyEditableBranchIdSet instanceof Set)) return true
      const normalizedBranchId = normalizeScopeBranchId(branchId)
      if (!normalizedBranchId) return false
      return fullyEditableBranchIdSet.has(normalizedBranchId)
    },
    [fullyEditableBranchIdSet]
  )

  const handleRowFieldChange = (uid, field, id, nombre) => {
    setLocations((prev) => prev.map((loc) => {
      if (loc.uid !== uid) return loc
      switch (field) {
        case 'sucursal':
          return { ...loc, sucursalId: String(id), sucursalNombre: nombre, bodegaId: '', bodegaNombre: '-', divisionId: '', divisionNombre: '-', subdivisionId: '', subdivisionNombre: '-' }
        case 'bodega':
          return { ...loc, bodegaId: String(id), bodegaNombre: nombre, divisionId: '', divisionNombre: '-', subdivisionId: '', subdivisionNombre: '-' }
        case 'division': {
          // Sale la primera subdivision libre (no usada por otra fila).
          const used = new Set(prev.filter((other) => other.uid !== uid).map((other) => String(other.subdivisionId)))
          const first = firstSubdivisionOf(id, used)
          return {
            ...loc,
            divisionId: String(id),
            divisionNombre: nombre,
            subdivisionId: first ? String(first.id) : '',
            subdivisionNombre: first ? String(first.nombre || `Subdivision ${first.id}`) : '-',
          }
        }
        case 'subdivision':
          return { ...loc, subdivisionId: String(id), subdivisionNombre: nombre }
        default:
          return loc
      }
    }))
    setOpenRowDropdown(null)
    setRowDropdownQuery('')
  }

  const handleRowCantidadChange = (uid, value) => {
    setLocations((prev) => prev.map((loc) =>
      loc.uid !== uid ? loc : { ...loc, cantidad: value }
    ))
  }

  const handleRemoveLocation = (location) => {
    if (editorDisabled) return
    if (!canManageBranchLocation(location?.sucursalId)) {
      setLocationError(SCOPE_DELETE_LOCATION_ERROR)
      return
    }
    setLocations((prev) => prev.filter((item) => item.uid !== location.uid))
    setLocationError('')
  }

  const handleStartTransfer = (location) => {
    if (transferBusy) return
    // Mover cantidad entre ubicaciones de la MISMA sucursal no exige el
    // alcance de sucursal de canManageBranchLocation -- eso solo aplica a
    // agregar/eliminar ubicaciones (que si cambian el total), no a mover.
    setTransferUid(location.uid)
    // Si el producto ya tiene otra ubicacion en la misma sucursal, el destino
    // viene elegido con ella (la primera del orden: la principal, o la
    // siguiente si se mueve desde la principal). Si no, queda la misma
    // bodega/division para elegir la subdivision.
    const otherInBranch = orderLocations(locations, locationOrder).find((item) => (
      item.uid !== location.uid &&
      String(item.sucursalId || '') === String(location.sucursalId || '') &&
      item.subdivisionId &&
      String(item.subdivisionId) !== String(location.subdivisionId)
    ))
    setTransferDraft(otherInBranch
      ? {
        bodegaId: String(otherInBranch.bodegaId || ''),
        divisionId: String(otherInBranch.divisionId || ''),
        subdivisionId: String(otherInBranch.subdivisionId || ''),
        cantidad: String(Math.max(0, Number(location.cantidad) || 0)),
      }
      : {
        bodegaId: location.bodegaId,
        divisionId: location.divisionId,
        subdivisionId: '',
        cantidad: String(Math.max(0, Number(location.cantidad) || 0)),
      })
    setLocationError('')
    setOpenTransferDropdown(null)
  }

  const handleCancelTransfer = () => {
    setTransferUid(null)
    setTransferDraft({ bodegaId: '', divisionId: '', subdivisionId: '', cantidad: '1' })
    setLocationError('')
    setOpenTransferDropdown(null)
  }

  const handleTransferSelect = (field, id) => {
    setTransferDraft((prev) => {
      if (field === 'bodega') return { ...prev, bodegaId: String(id), divisionId: '', subdivisionId: '' }
      if (field === 'division') {
        const origen = locations.find((loc) => loc.uid === transferUid)
        const first = firstSubdivisionOf(id, new Set([String(origen?.subdivisionId || '')]))
        return { ...prev, divisionId: String(id), subdivisionId: first ? String(first.id) : '' }
      }
      return { ...prev, subdivisionId: String(id) }
    })
    setOpenTransferDropdown(null)
  }

  const handleConfirmTransfer = async (sourceLocation, destinoExterno = null) => {
    if (transferSaving) return false
    const destino = destinoExterno || transferDraft
    const destBodegaId = destino.bodegaId
    const destDivisionId = destino.divisionId
    const destSubdivisionId = destino.subdivisionId
    const moveQty = parseQuantity(destino.cantidad)
    const sourceQty = Number(sourceLocation.cantidad) || 0

    if (!destBodegaId || !destDivisionId || !destSubdivisionId) {
      setLocationError('Selecciona bodega, division y subdivision de destino.')
      return false
    }
    if (String(destSubdivisionId) === String(sourceLocation.subdivisionId)) {
      setLocationError('Elige una ubicacion distinta a la actual.')
      return false
    }
    // Con cantidad 0 solo se agrega/cambia la ubicacion (sin mover unidades).
    if (moveQty == null || String(destino.cantidad ?? '').trim() === '') {
      setLocationError('Ingresa una cantidad valida.')
      return false
    }
    if (moveQty > sourceQty) {
      setLocationError(`No puedes mover mas de ${sourceQty} unidades.`)
      return false
    }
    if (!productId) return false

    const subdivision = subdivisionById.get(String(destSubdivisionId))
    const division = divisionById.get(String(destDivisionId))
    const bodega = bodegaById.get(String(destBodegaId))
    const remaining = sourceQty - moveQty

    const sourceEntry = entryBySubdivision.get(String(sourceLocation.subdivisionId))

    setTransferSaving(true)
    setLocationError('')
    try {
      // Un solo endpoint dedicado (en vez de PUT/POST/DELETE crudos contra
      // /inventario/inventario/) porque reposicionar cantidad ya existente
      // entre ubicaciones de la MISMA sucursal no requiere permiso de
      // escritura completo -- solo mover cantidades (nunca crearlas ni
      // destruirlas), asi que el backend lo permite a cualquier usuario con
      // algun modulo asignado en esa sucursal, no solo a quien puede editar
      // productos/inventario directamente.
      const response = await authFetch(
        `${API_URL}/inventario/inventario/mover/`,
        {
          method: 'POST',
          body: JSON.stringify({
            producto_id: productId,
            origen_subdivision_id: Number(sourceLocation.subdivisionId),
            destino_subdivision_id: Number(destSubdivisionId),
            referencia: sourceEntry?.referencia ?? '',
            cantidad: moveQty,
          }),
        },
        token
      )

      if (!response.ok) {
        const detailPayload = await response.json().catch(() => ({}))
        const detailText = String(detailPayload?.detail || '').trim()
        if (response.status === 403 || normalizeErrorText(detailText).includes('no tienes acceso a la sucursal seleccionada')) {
          throw new Error(SCOPE_EDIT_LOCATION_ERROR)
        }
        throw new Error(detailText || 'No se pudo completar el traslado.')
      }

      const movePayload = await response.json().catch(() => ({}))
      if (movePayload?.reminders_sync_required) {
        emitRemindersSync()
      }

      setLocations((prev) => {
        const next = remaining > 0
          ? prev.map((loc) => (loc.uid === sourceLocation.uid ? { ...loc, cantidad: remaining } : loc))
          : prev.filter((loc) => loc.uid !== sourceLocation.uid)

        const existingDestIndex = next.findIndex((loc) => String(loc.subdivisionId) === String(destSubdivisionId))
        if (existingDestIndex !== -1) {
          return next.map((loc, i) =>
            i === existingDestIndex ? { ...loc, cantidad: (Number(loc.cantidad) || 0) + moveQty } : loc
          )
        }
        return [
          ...next,
          {
            uid: createLocationUid(),
            sucursalId: sourceLocation.sucursalId,
            sucursalNombre: sourceLocation.sucursalNombre,
            bodegaId: String(destBodegaId),
            bodegaNombre: bodega?.nombre || '-',
            divisionId: String(destDivisionId),
            divisionNombre: division?.nombre || '-',
            subdivisionId: String(destSubdivisionId),
            subdivisionNombre: subdivision?.nombre || '-',
            cantidad: moveQty,
          },
        ]
      })

      if (destinoExterno) {
        setLocationDraft((prev) => ({ ...prev, divisionId: '', subdivisionId: '', cantidad: '1', origenUid: '' }))
        setLocationDivisionQuery('')
        setLocationSubdivisionQuery('')
        closeAllLocationDropdowns()
        setShowLocationForm(false)
      } else {
        handleCancelTransfer()
      }
      onSaved?.()
      const nombreDestino = [bodega?.nombre, division?.nombre, subdivision?.nombre].filter(Boolean).join(' / ')
      onSuccess?.(
        moveQty > 0
          ? `Se movieron ${moveQty} unidades a ${nombreDestino}.`
          : `La ubicación ahora es ${nombreDestino}.`,
        'Ubicación cambiada'
      )
      return true
    } catch (err) {
      setLocationError(err?.message || 'No se pudo completar el traslado.')
      return false
    } finally {
      setTransferSaving(false)
    }
  }

  const { guardarAjuste, pedirMotivo, preguntarCeros, ajusteDialog } = useAjusteInventario(token)

  // Al terminar de escribir una cantidad (salir del campo o Enter): si el
  // total de la sucursal queda distinto al guardado, se pide el motivo en ese
  // momento. Cancelar devuelve la cantidad que tenia la fila; la nueva solo
  // queda si se confirma el motivo (y se manda al guardar el producto).
  const handleRowCantidadFocus = (location) => {
    cantidadAntesRef.current[location.uid] = location.cantidad
  }

  const handleRowCantidadCommit = async (location) => {
    const antes = cantidadAntesRef.current[location.uid]
    delete cantidadAntesRef.current[location.uid]
    if (antes === undefined || Number(antes) === Number(location.cantidad)) return
    const nueva = Number(location.cantidad)
    if (!Number.isFinite(nueva) || nueva < 0) return
    // El motivo solo se pide con todas las ubicaciones completas; si falta una
    // subdivision, primero hay que elegirla (al guardar se avisa).
    if (locations.some((loc) => !Number(loc.subdivisionId))) return
    const saved = savedTotalsRef.current.get(location.sucursalId) || { total: 0, nombre: location.sucursalNombre }
    const totalNuevo = locations
      .filter((loc) => loc.sucursalId === location.sucursalId)
      .reduce((sum, loc) => sum + (Number(loc.uid === location.uid ? nueva : loc.cantidad) || 0), 0)
    if (totalNuevo === saved.total) return
    const motivo = await pedirMotivo([{
      sucursal_id: location.sucursalId,
      sucursal: saved.nombre || location.sucursalNombre,
      cantidad_anterior: saved.total,
      cantidad_nueva: totalNuevo,
      diferencia: totalNuevo - saved.total,
    }])
    if (motivo) {
      motivoAjusteRef.current = motivo
      // Guardar ajuste ya guarda el producto (no hay que pulsar Guardar cambios).
      onAjusteConfirmadoRef.current?.()
      return
    }
    setLocations((prev) => prev.map((loc) => (loc.uid === location.uid ? { ...loc, cantidad: antes } : loc)))
  }

  const saveChanges = async () => {
    if (!productId || saving) return
    setSaving(true)
    setError(null)

    try {
      // Todo en una sola llamada: si cambia el total de una sucursal es un
      // ajuste de inventario y se pide el motivo (useAjusteInventario).
      // Una fila a medio elegir (sin subdivision) no se puede saltar: si no,
      // se borraba la ubicacion vieja y la nueva nunca se creaba (quedaba -1).
      const incompleta = locations.find((location) => !Number(location.subdivisionId))
      if (incompleta) {
        const donde = [incompleta.bodegaNombre, incompleta.divisionNombre]
          .map((part) => String(part || '').trim())
          .filter((part) => part && part !== '-')
          .join(' / ')
        throw new Error(`Elige la subdivisión de la ubicación${donde ? ` ${donde}` : ''} antes de guardar (o quita esa fila).`)
      }
      const cambios = []
      // Ubicaciones que se escribieron en 0 (siguen en la lista): se pregunta
      // si se eliminan o se quedan en 0. Las quitadas con la papelera si se
      // eliminan sin preguntar.
      const escritasEnCero = []
      locations.forEach((location) => {
        const quantity = parseNumber(location.cantidad)
        const subdivisionId = Number(location.subdivisionId)
        if (!subdivisionId || quantity < 0) return
        const existing = entryBySubdivision.get(String(location.subdivisionId))
        if (existing) {
          if (Number(existing.cantidad) === quantity) return
          const cambio = { id: existing.id, subdivision_id: subdivisionId, cantidad: quantity }
          if (quantity === 0) {
            escritasEnCero.push({
              cambio,
              key: String(existing.id),
              antes: Number(existing.cantidad) || 0,
              label: [location.sucursalNombre, location.bodegaNombre, location.divisionNombre, location.subdivisionNombre]
                .map((part) => String(part || '').trim())
                .filter((part) => part && part !== '-')
                .join(' / ') || 'Ubicación',
            })
          }
          cambios.push(cambio)
          return
        }
        if (quantity > 0) {
          cambios.push({ subdivision_id: subdivisionId, cantidad: quantity })
        } else if (!isSpecialDivisionName(location.divisionNombre)) {
          // Ubicacion nueva en 0 a proposito: se crea vacia (no se descarta).
          cambios.push({ subdivision_id: subdivisionId, cantidad: 0, eliminar: false })
        }
      })
      const locationSubIds = new Set(locations.map((location) => String(location.subdivisionId)))
      entryBySubdivision.forEach((entry, subdivisionId) => {
        if (!locationSubIds.has(String(subdivisionId)) && entry?.id) {
          cambios.push({ id: entry.id, subdivision_id: Number(subdivisionId), cantidad: 0, eliminar: true })
        }
      })

      if (escritasEnCero.length) {
        const decision = await preguntarCeros(escritasEnCero)
        escritasEnCero.forEach(({ cambio }) => { cambio.eliminar = decision === 'eliminar' })
      }

      if (!cambios.length) {
        setSaving(false)
        return true
      }

      const { response, payload } = await guardarAjuste(productId, cambios, motivoAjusteRef.current)
      if (!response.ok) {
        const detailText = String(payload?.detail || '').trim()
        if (response.status === 403) {
          throw new Error(cambios.some((cambio) => cambio.cantidad === 0 && cambio.eliminar !== false) ? SCOPE_DELETE_LOCATION_ERROR : SCOPE_EDIT_LOCATION_ERROR)
        }
        throw new Error(detailText || 'No se pudieron guardar los cambios.')
      }
      if (payload?.reminders_sync_required) {
        emitRemindersSync()
      }

      onSaved?.()
      return true
    } catch (err) {
      const message = err?.message || 'No se pudieron guardar los cambios.'
      setError(message)
      throw err
    } finally {
      setSaving(false)
    }
  }

  useImperativeHandle(ref, () => ({
    save: saveChanges,
    reset: resetEditorState,
  }))

  useEffect(() => {
    setLocationOrder({ ...(ordenUbicaciones || {}) })
  }, [ordenUbicaciones])

  const compareByName = useCallback((a, b) => {
    const bodegaCompare = (a.bodegaNombre || '').localeCompare(b.bodegaNombre || '', 'es', { sensitivity: 'base' })
    if (bodegaCompare !== 0) return bodegaCompare
    const divisionCompare = (a.divisionNombre || '').localeCompare(b.divisionNombre || '', 'es', { sensitivity: 'base' })
    if (divisionCompare !== 0) return divisionCompare
    return (a.subdivisionNombre || '').localeCompare(b.subdivisionNombre || '', 'es', { sensitivity: 'base' })
  }, [])

  // Por sucursal (por nombre) y dentro de cada una: el orden elegido; las sin
  // orden van al final por nombre. Sin orden elegido en la sucursal se usa la
  // misma regla que la tabla: por nombre y la principal es la primera con stock.
  const orderLocations = useCallback((items, order) => {
    const bySucursal = new Map()
    items.forEach((location) => {
      const key = String(location.sucursalId || '')
      if (!bySucursal.has(key)) bySucursal.set(key, [])
      bySucursal.get(key).push(location)
    })
    const groups = Array.from(bySucursal.values()).sort((a, b) => (
      (a[0]?.sucursalNombre || '').localeCompare(b[0]?.sucursalNombre || '', 'es', { sensitivity: 'base' })
    ))
    return groups.flatMap((group) => {
      const orderOf = (location) => {
        const value = order?.[String(location.subdivisionId)]
        return value === undefined || value === null ? null : Number(value)
      }
      const hasOrder = group.some((location) => orderOf(location) !== null)
      if (hasOrder) {
        return [...group].sort((a, b) => {
          const oa = orderOf(a)
          const ob = orderOf(b)
          if (oa !== null && ob !== null && oa !== ob) return oa - ob
          if (oa !== null && ob === null) return -1
          if (oa === null && ob !== null) return 1
          return compareByName(a, b)
        })
      }
      const byName = [...group].sort(compareByName)
      const principal = byName.find((location) => Number(location.cantidad || 0) > 0) || byName[0]
      return [principal, ...byName.filter((location) => location !== principal)]
    })
  }, [compareByName])

  // Sin permiso de cambiar cantidades (o sin entrar a "Editar") se puede
  // agregar una ubicacion, pero recibe unidades de otra ubicacion de la misma
  // sucursal: el total no cambia (es el mismo traslado del boton de flechas).
  const soloUbicacion = Boolean(
    disabled || (locationDraft.sucursalId && !canInlineEditBranchLocation(locationDraft.sucursalId))
  )
  const origenesSoloUbicacion = locationDraft.sucursalId
    ? orderLocations(locations, locationOrder).filter((loc) => (
      String(loc.sucursalId || '') === String(locationDraft.sucursalId) &&
      String(loc.uid || '').startsWith('entry-')
    ))
    : []
  const origenSoloUbicacion = origenesSoloUbicacion.find((loc) => loc.uid === locationDraft.origenUid)
    || origenesSoloUbicacion[0]
    || null
  const addFormDisabled = saving || transferSaving
  // Origen sin unidades: la ubicacion nueva queda en 0 por defecto.
  const origenSoloUid = origenSoloUbicacion?.uid || ''
  const origenSoloSinUnidades = origenSoloUbicacion != null && !(Number(origenSoloUbicacion.cantidad) > 0)
  useEffect(() => {
    if (!soloUbicacion) return
    if (!origenSoloUid || origenSoloSinUnidades) setLocationDraft((prev) => (prev.cantidad === '0' ? prev : { ...prev, cantidad: '0' }))
  }, [soloUbicacion, origenSoloUid, origenSoloSinUnidades])

  const sortedLocations = useMemo(
    () => orderLocations(locations, locationOrder),
    [locations, locationOrder, orderLocations]
  )

  // Posicion de cada fila dentro de su sucursal (0 = principal) y cuantas
  // ubicaciones tiene cada sucursal (con una sola no hay nada que ordenar).
  const { positionByUid, countBySucursal } = useMemo(() => {
    const counters = new Map()
    const positions = new Map()
    sortedLocations.forEach((location) => {
      const key = String(location.sucursalId || '')
      const index = counters.get(key) || 0
      positions.set(location.uid, index)
      counters.set(key, index + 1)
    })
    return { positionByUid: positions, countBySucursal: counters }
  }, [sortedLocations])

  // Solo las ya guardadas se ordenan (una nueva sin guardar aun puede cambiar
  // de subdivision).
  const isSavedLocation = (location) => String(location?.uid || '').startsWith('entry-')

  const saveBranchOrder = useCallback(async (sucursalId, subdivisionIds, previousOrder) => {
    if (!token || !productId || !subdivisionIds.length) return
    setOrderSaving(true)
    try {
      const response = await authFetch(
        `${API_URL}/inventario/inventario/orden-ubicaciones/`,
        {
          method: 'POST',
          body: JSON.stringify({
            producto_id: Number(productId),
            sucursal_id: Number(sucursalId),
            subdivision_ids: subdivisionIds.map((id) => Number(id)),
          }),
        },
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(String(payload?.detail || '').trim() || 'No se pudo guardar el orden de las ubicaciones.')
      }
    } catch (err) {
      setLocationOrder(previousOrder)
      setLocationError(err?.message || 'No se pudo guardar el orden de las ubicaciones.')
    } finally {
      setOrderSaving(false)
    }
  }, [productId, token])

  // Al soltar, las filas se deslizan desde donde estaban hasta su nuevo lugar
  // (en vez de saltar): se guarda donde estaba cada una y se anima la diferencia.
  const flipFromRef = useRef(null)
  useLayoutEffect(() => {
    const from = flipFromRef.current
    if (!from) return
    flipFromRef.current = null
    document.querySelectorAll('[data-location-row]').forEach((element) => {
      const previousTop = from.get(element.getAttribute('data-location-row'))
      if (previousTop === undefined) return
      const delta = previousTop - element.getBoundingClientRect().top
      if (!delta) return
      element.style.transition = 'none'
      element.style.transform = `translateY(${delta}px)`
      // Fuerza el layout antes de animar de vuelta a su lugar.
      void element.offsetHeight
      element.style.transition = 'transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)'
      element.style.transform = ''
      const clear = () => {
        element.style.transition = ''
        element.removeEventListener('transitionend', clear)
      }
      element.addEventListener('transitionend', clear)
    })
  }, [sortedLocations])

  // Arrastre con el agarre (mouse y pantalla tactil): la fila se levanta y
  // sigue al puntero, una linea marca donde va a caer y al soltar se reacomoda
  // y se guarda el orden de esa sucursal.
  const handleDragHandlePointerDown = useCallback((event, location) => {
    if (orderSaving || !isSavedLocation(location) || !canManageBranchLocation(location.sucursalId)) return
    const rowElement = event.currentTarget.closest('[data-location-row]')
    if (!rowElement) return
    event.preventDefault()
    const sucursalKey = String(location.sucursalId || '')
    const rows = Array.from(
      document.querySelectorAll(`[data-location-row][data-location-branch="${sucursalKey}"][data-location-saved="1"]`)
    ).map((element) => ({
      uid: element.getAttribute('data-location-row'),
      subdivisionId: element.getAttribute('data-location-sub'),
      rect: element.getBoundingClientRect(),
    }))
    if (rows.length < 2) return
    const fromIndex = rows.findIndex((row) => row.uid === location.uid)
    if (fromIndex < 0) return
    const rect = rows[fromIndex].rect
    const others = rows.filter((row) => row.uid !== location.uid)
    const offsetY = event.clientY - rect.top
    // Mismas columnas que la tabla, para que la fila levantada calce con ella.
    const gridTemplateColumns = window.getComputedStyle(rowElement).gridTemplateColumns
    const minTop = rows[0].rect.top - rect.height / 2
    const maxTop = rows[rows.length - 1].rect.bottom - rect.height / 2

    const computeState = (clientY) => {
      const insertIndex = others.filter((row) => row.rect.top + row.rect.height / 2 < clientY).length
      const indicatorTop = insertIndex === 0 ? others[0].rect.top : others[insertIndex - 1].rect.bottom
      return {
        uid: location.uid,
        label: location,
        left: rect.left,
        width: rect.width,
        height: rect.height,
        gridTemplateColumns,
        top: Math.min(maxTop, Math.max(minTop, clientY - offsetY)),
        insertIndex,
        // Sin linea si la fila quedaria donde ya esta.
        indicatorTop: insertIndex === fromIndex ? null : indicatorTop,
      }
    }
    let current = computeState(event.clientY)
    setDragState(current)
    document.body.classList.add('inventario-editor--dragging')

    const handleMove = (moveEvent) => {
      current = computeState(moveEvent.clientY)
      setDragState(current)
    }
    const handleUp = () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      window.removeEventListener('pointercancel', handleUp)
      document.body.classList.remove('inventario-editor--dragging')
      setDragState(null)
      if (current.insertIndex === fromIndex) return
      const nextIds = others.map((row) => row.subdivisionId)
      nextIds.splice(current.insertIndex, 0, rows[fromIndex].subdivisionId)
      const previousOrder = locationOrder
      const nextOrder = { ...locationOrder }
      nextIds.forEach((id, index) => { nextOrder[id] = index })
      flipFromRef.current = new Map(rows.map((row) => [row.uid, row.rect.top]))
      setLocationOrder(nextOrder)
      void saveBranchOrder(sucursalKey, nextIds, previousOrder)
    }
    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
    window.addEventListener('pointercancel', handleUp)
  }, [canManageBranchLocation, locationOrder, orderSaving, saveBranchOrder])

  if (!branches.length) {
    return (
      <div className="inventario-details__body">
        <BlockerNotice
          title="No se pueden registrar ubicaciones: no hay sucursales configuradas"
          reason="Cada ubicación pertenece a una sucursal, una bodega, una división y una subdivisión. Crea una sucursal en Sucursales › Sucursales y luego sus bodegas en Sucursales › Bodegas."
          goTo="Sucursales"
        />
      </div>
    )
  }

  const hasEditableBranch = branches.some((branch) => canManageBranchLocation(branch?.id))

  return (
    <div className="inventario-details__body">
      <section className="create-user__section inventario-details__section">
        <div className="create-user__section-header">
          <h4>Ubicaciones del producto</h4>
          <button
            type="button"
            className="create-user__ghost create-user__location-action"
            onClick={() => {
              setLocationError('')
              closeAllLocationDropdowns()
              setShowLocationForm((prev) => {
                const next = !prev
                if (next) {
                  setLocationDraft((current) => ({
                    ...current,
                    cantidad: current.cantidad || '1',
                  }))
                }
                return next
              })
            }}
            disabled={addFormDisabled}
          >
            {showLocationForm ? 'Cancelar' : 'Agregar ubicacion'}
          </button>
        </div>

        {sortedLocations.length > 0 && (
          <p className="inventario-editor__order-help">
            <GripVertical size={14} aria-hidden="true" />
            <span>
              Arrastra las filas para elegir la ubicacion <strong>principal</strong> de cada sucursal (la primera).
              Es la que se muestra en la tabla; el ojo se pone en rojo cuando otra ubicacion tiene mas que ella. Las de bodega siempre quedan como secundarias.
            </span>
          </p>
        )}

        {showLocationForm && !hasEditableBranch && (
          <BlockerNotice
            title="No puedes agregar ubicaciones: no tienes permiso en ninguna sucursal"
            reason="Solo puedes agregar ubicaciones en las sucursales asignadas a tu usuario. Pide al administrador que te las asigne en Administración › Usuarios."
            goTo="Usuarios"
          />
        )}
        {locationError && (
          <BlockerNotice compact title={locationError} />
        )}

        <div className="create-user__locations-table create-user__locations-table--with-actions create-user__locations-table--locations-selectors">
          <div className="create-user__locations-row create-user__locations-row--head">
            <span>Sucursal</span>
            <span>Bodega</span>
            <span>Division</span>
            <span>Subdivision</span>
            <span>Cantidad</span>
            <span>Acciones</span>
          </div>

          {showLocationForm && (
            <div className="create-user__locations-row create-user__locations-row--form">
              <span data-label="Sucursal">
                <div className="create-user__dropdown" ref={locationBranchDropdownRef}>
                  <button
                    type="button"
                    className="create-user__dropdown-trigger"
                    onClick={() => {
                      if (addFormDisabled) return
                      setShowLocationBranchDropdown((prev) => !prev)
                      setShowLocationBodegaDropdown(false)
                      setShowLocationDivisionDropdown(false)
                      setShowLocationSubdivisionDropdown(false)
                    }}
                    disabled={addFormDisabled}
                  >
                    <span>{selectedLocationBranch?.nombre || 'Selecciona una sucursal'}</span>
                    <i className={`pi pi-chevron-${showLocationBranchDropdown ? 'up' : 'down'}`} />
                  </button>

                  {showLocationBranchDropdown && (
                    <div className="create-user__dropdown-panel">
                      <div className="create-user__dropdown-search">
                        <i className="pi pi-search" />
                        <input
                          type="text"
                          placeholder="Buscar sucursal"
                          value={locationBranchQuery}
                          onChange={(event) => setLocationBranchQuery(event.target.value)}
                        />
                      </div>
                      <div className="create-user__dropdown-results">
                        {!filteredLocationBranches.length &&
                          renderEmptyResults(branches.length > 0, locationBranchQuery, getEmptyLevelMessage('sucursal'))}
                        {filteredLocationBranches.map((branch) => {
                          const branchEditable = canManageBranchLocation(branch?.id)
                          return (
                            <button
                              key={branch.id}
                              type="button"
                              className="create-user__result-option"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={(event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                handleLocationBranchPick(branch)
                              }}
                              disabled={addFormDisabled || !branchEditable}
                              title={branchEditable ? undefined : 'Sin permiso para editar ubicaciones en esta sucursal'}
                            >
                              <div className="create-user__result-info">
                                <strong>{branch.nombre || `Sucursal ${branch.id}`}</strong>
                                {!branchEditable && <small style={{ opacity: 0.7 }}>Sin permiso en esta sucursal</small>}
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </span>
              <span data-label="Bodega">
                <div className="create-user__dropdown" ref={locationBodegaDropdownRef}>
                  <button
                    type="button"
                    className="create-user__dropdown-trigger"
                    onClick={() => {
                      if (addFormDisabled || !locationDraft.sucursalId) return
                      setShowLocationBodegaDropdown((prev) => !prev)
                      setShowLocationBranchDropdown(false)
                      setShowLocationDivisionDropdown(false)
                      setShowLocationSubdivisionDropdown(false)
                    }}
                    disabled={addFormDisabled || !locationDraft.sucursalId || !canManageLocationDraft}
                  >
                    <span>{selectedLocationBodega?.nombre || 'Selecciona una bodega'}</span>
                    <i className={`pi pi-chevron-${showLocationBodegaDropdown ? 'up' : 'down'}`} />
                  </button>

                  {showLocationBodegaDropdown && (
                    <div className="create-user__dropdown-panel">
                      <div className="create-user__dropdown-search">
                        <i className="pi pi-search" />
                        <input
                          type="text"
                          placeholder="Buscar bodega"
                          value={locationBodegaQuery}
                          onChange={(event) => setLocationBodegaQuery(event.target.value)}
                        />
                      </div>
                      <div className="create-user__dropdown-results">
                        {!filteredLocationBodegas.length &&
                          renderEmptyResults(
                            availableBodegas.length > 0,
                            locationBodegaQuery,
                            getEmptyLevelMessage('bodega', selectedLocationBranch?.nombre)
                          )}
                        {filteredLocationBodegas.map((bodega) => (
                          <button
                            key={bodega.id}
                            type="button"
                            className="create-user__result-option"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={(event) => {
                              event.preventDefault()
                              event.stopPropagation()
                              handleLocationBodegaPick(bodega)
                            }}
                            disabled={addFormDisabled || !canManageLocationDraft}
                          >
                            <div className="create-user__result-info">
                              <strong>{bodega.nombre || `Bodega ${bodega.id}`}</strong>
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </span>
              <span data-label="Division">
                <div className="create-user__dropdown" ref={locationDivisionDropdownRef}>
                  <button
                    type="button"
                    className="create-user__dropdown-trigger"
                    onClick={() => {
                      if (addFormDisabled || !locationDraft.bodegaId) return
                      setShowLocationDivisionDropdown((prev) => !prev)
                      setShowLocationBranchDropdown(false)
                      setShowLocationBodegaDropdown(false)
                      setShowLocationSubdivisionDropdown(false)
                    }}
                    disabled={addFormDisabled || !locationDraft.bodegaId || !canManageLocationDraft}
                  >
                    <span>{selectedLocationDivision?.nombre || 'Selecciona una division'}</span>
                    <i className={`pi pi-chevron-${showLocationDivisionDropdown ? 'up' : 'down'}`} />
                  </button>

                  {showLocationDivisionDropdown && (
                    <div className="create-user__dropdown-panel">
                      <div className="create-user__dropdown-search">
                        <i className="pi pi-search" />
                        <input
                          type="text"
                          placeholder="Buscar division"
                          value={locationDivisionQuery}
                          onChange={(event) => setLocationDivisionQuery(event.target.value)}
                        />
                      </div>
                      <div className="create-user__dropdown-results">
                        {!filteredLocationDivisions.length &&
                          renderEmptyResults(
                            availableDivisions.length > 0,
                            locationDivisionQuery,
                            getEmptyLevelMessage('division', selectedLocationBodega?.nombre)
                          )}
                        {filteredLocationDivisions.map((division) => (
                          <button
                            key={division.id}
                            type="button"
                            className="create-user__result-option"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={(event) => {
                              event.preventDefault()
                              event.stopPropagation()
                              handleLocationDivisionPick(division)
                            }}
                            disabled={addFormDisabled || !canManageLocationDraft}
                          >
                            <div className="create-user__result-info">
                              <strong>{division.nombre || `Division ${division.id}`}</strong>
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </span>
              <span data-label="Subdivision">
                <div className="create-user__dropdown" ref={locationSubdivisionDropdownRef}>
                  <button
                    type="button"
                    className="create-user__dropdown-trigger"
                    onClick={() => {
                      if (addFormDisabled || !locationDraft.divisionId) return
                      setShowLocationSubdivisionDropdown((prev) => !prev)
                      setShowLocationBranchDropdown(false)
                      setShowLocationBodegaDropdown(false)
                      setShowLocationDivisionDropdown(false)
                    }}
                    disabled={addFormDisabled || !locationDraft.divisionId || !canManageLocationDraft}
                  >
                    <span>{selectedLocationSubdivision?.nombre || 'Selecciona una subdivision'}</span>
                    <i className={`pi pi-chevron-${showLocationSubdivisionDropdown ? 'up' : 'down'}`} />
                  </button>

                  {showLocationSubdivisionDropdown && (
                    <div className="create-user__dropdown-panel">
                      <div className="create-user__dropdown-search">
                        <i className="pi pi-search" />
                        <input
                          type="text"
                          placeholder="Buscar subdivision"
                          value={locationSubdivisionQuery}
                          onChange={(event) => setLocationSubdivisionQuery(event.target.value)}
                        />
                      </div>
                      <div className="create-user__dropdown-results">
                        {!filteredLocationSubdivisions.length &&
                          renderEmptyResults(
                            availableSubdivisions.length > 0,
                            locationSubdivisionQuery,
                            getEmptyLevelMessage('subdivision', selectedLocationDivision?.nombre)
                          )}
                        {filteredLocationSubdivisions.map((subdivision) => {
                          const alreadyUsed = usedSubdivisionIds.has(String(subdivision.id))
                          return (
                            <button
                              key={subdivision.id}
                              type="button"
                              className="create-user__result-option"
                              onMouseDown={(event) => event.preventDefault()}
                              onClick={(event) => {
                                event.preventDefault()
                                event.stopPropagation()
                                if (!alreadyUsed) handleLocationSubdivisionPick(subdivision)
                              }}
                              disabled={addFormDisabled || !canManageLocationDraft || alreadyUsed}
                              title={alreadyUsed ? 'Esta subdivision ya está en la tabla' : undefined}
                            >
                              <div className="create-user__result-info">
                                <strong>{subdivision.nombre || `Subdivision ${subdivision.id}`}</strong>
                                {alreadyUsed && <small style={{ opacity: 0.6 }}>Ya agregada</small>}
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </span>
              <span data-label="Cantidad">
                <input
                  type="number"
                  min="0"
                  step="1"
                  max={soloUbicacion && origenSoloUbicacion ? Number(origenSoloUbicacion.cantidad) || undefined : undefined}
                  placeholder="Cantidad"
                  value={locationDraft.cantidad}
                  onChange={(event) => handleLocationSelect('cantidad', event.target.value)}
                  disabled={addFormDisabled || !canManageLocationDraft}
                />
              </span>
              <span data-label="Acciones" className="create-user__locations-cell create-user__locations-cell--action">
                <button
                  type="button"
                  className="create-user__ghost"
                  onClick={handleAddLocation}
                  disabled={addFormDisabled || !canManageLocationDraft}
                >
                  {transferSaving ? 'Guardando...' : 'Agregar'}
                </button>
              </span>
            </div>
          )}
          {showLocationForm && soloUbicacion && locationDraft.sucursalId && (
            <div className="inventario-editor__solo-ubicacion">
              {origenesSoloUbicacion.length ? (
                <>
                  <span>No puedes cambiar cantidades: la ubicación nueva recibe las unidades desde</span>
                  <div className="inventario-editor__solo-ubicacion-origenes" role="radiogroup" aria-label="Ubicación de origen">
                    {origenesSoloUbicacion.map((loc) => (
                      <button
                        key={loc.uid}
                        type="button"
                        role="radio"
                        aria-checked={origenSoloUbicacion?.uid === loc.uid}
                        className={`inventario-editor__solo-ubicacion-origen${origenSoloUbicacion?.uid === loc.uid ? ' is-active' : ''}`}
                        onClick={() => handleLocationSelect('origenUid', loc.uid)}
                        disabled={addFormDisabled}
                      >
                        {`${loc.bodegaNombre} / ${loc.divisionNombre} / ${loc.subdivisionNombre} (${loc.cantidad})`}
                      </button>
                    ))}
                  </div>
                  <span>El total no cambia.</span>
                </>
              ) : (
                <span>Este producto no tiene unidades en esta sucursal: la ubicación se agrega con cantidad 0.</span>
              )}
            </div>
          )}

          {locations.length === 0 && !showLocationForm && (
            <div className="create-user__locations-row create-user__locations-row--empty">
              <span>Sin ubicaciones registradas.</span>
            </div>
          )}

          {dragState && createPortal(
            <>
              {dragState.indicatorTop !== null && (
                <div
                  className="inventario-editor__drop-line"
                  style={{ top: dragState.indicatorTop - 2, left: dragState.left, width: dragState.width }}
                />
              )}
              <div
                className="inventario-editor__drag-ghost"
                style={{
                  top: dragState.top,
                  left: dragState.left,
                  width: dragState.width,
                  height: dragState.height,
                  gridTemplateColumns: dragState.gridTemplateColumns,
                }}
              >
                <span className="inventario-editor__drag-ghost-branch">
                  <GripVertical size={18} />
                  {dragState.label?.sucursalNombre}
                </span>
                <span>{dragState.label?.bodegaNombre}</span>
                <span>{dragState.label?.divisionNombre}</span>
                <span>{dragState.label?.subdivisionNombre}</span>
                <span className="inventario-editor__drag-ghost-qty">{dragState.label?.cantidad}</span>
                <span />
              </div>
            </>,
            getPortalHost()
          )}

          {sortedLocations.map((location) => {
            const canManageRow = canManageBranchLocation(location.sucursalId)
            const canInlineEdit = !editorDisabled && canInlineEditBranchLocation(location.sucursalId)
            const currentBodega = bodegaById.get(String(location.bodegaId))

            const rowBodegas = bodegasBySucursal.get(location.sucursalId) || []
            const rowDivisions = divisionsByBodega.get(location.bodegaId) || []
            const rowSubdivisions = subdivisionsByDivision.get(location.divisionId) || []

            const isOpen = (field) => openRowDropdown?.uid === location.uid && openRowDropdown?.field === field

            const toggleDropdown = (field) => {
              if (isOpen(field)) {
                setOpenRowDropdown(null)
                setRowDropdownQuery('')
              } else {
                setOpenRowDropdown({ uid: location.uid, field })
                setRowDropdownQuery('')
              }
            }

            const filterByQuery = (items, getName) => {
              if (!rowDropdownDebouncedQuery) return items
              return items.filter((item) => normalizeForSearch(getName(item)).includes(rowDropdownDebouncedQuery))
            }

            const rowParentNames = {
              bodega: location.sucursalNombre,
              division: location.bodegaNombre,
              subdivision: location.divisionNombre,
            }
            const makeDropdown = (field, label, items, getName, getId, triggerDisabled, isItemDisabled) => {
              const open = isOpen(field)
              const filtered = filterByQuery(items, getName)
              return (
                <div
                  className="create-user__dropdown"
                  ref={open ? rowDropdownRef : null}
                >
                  <button
                    type="button"
                    className="create-user__dropdown-trigger"
                    onClick={() => { if (!triggerDisabled) toggleDropdown(field) }}
                    disabled={triggerDisabled}
                  >
                    <span>{label}</span>
                    <i className={`pi pi-chevron-${open ? 'up' : 'down'}`} />
                  </button>
                  {open && (
                    <div className="create-user__dropdown-panel">
                      <div className="create-user__dropdown-search">
                        <i className="pi pi-search" />
                        <input
                          type="text"
                          placeholder={`Buscar ${field}`}
                          value={rowDropdownQuery}
                          onChange={(e) => setRowDropdownQuery(e.target.value)}
                        />
                      </div>
                      <div className="create-user__dropdown-results">
                        {!filtered.length &&
                          renderEmptyResults(items.length > 0, rowDropdownQuery, getEmptyLevelMessage(field, rowParentNames[field]))}
                        {filtered.map((item) => {
                          const itemDisabled = isItemDisabled ? isItemDisabled(item) : false
                          return (
                            <button
                              key={getId(item)}
                              type="button"
                              className="create-user__result-option"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => { if (!itemDisabled) handleRowFieldChange(location.uid, field, getId(item), getName(item)) }}
                              disabled={itemDisabled}
                              title={itemDisabled ? 'Ya está en uso' : undefined}
                            >
                              <div className="create-user__result-info">
                                <strong>{getName(item)}</strong>
                                {itemDisabled && <small style={{ opacity: 0.6 }}>Ya agregada</small>}
                              </div>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}
                </div>
              )
            }

            // subdivisionIds used by other rows (not this one)
            const otherUsedSubIds = new Set(
              locations
                .filter((loc) => loc.uid !== location.uid)
                .map((loc) => String(loc.subdivisionId))
                .filter(Boolean)
            )
            const isDivisionFullyUsed = (d) => {
              const subs = subdivisionsByDivision.get(String(d.id)) || []
              return subs.length > 0 && subs.every((s) => otherUsedSubIds.has(String(s.id)))
            }
            const isBodegaFullyUsed = (b) => {
              const divs = divisionsByBodega.get(String(b.id)) || []
              return divs.length > 0 && divs.every(isDivisionFullyUsed)
            }

            const isTransferring = transferUid === location.uid
            // A diferencia de canManageRow (agregar/eliminar, que cambia el
            // total), mover cantidad entre ubicaciones de la misma sucursal
            // no exige el alcance de sucursal -- lo puede hacer cualquiera.
            const canTransferRow = true
            const transferBodegas = bodegasBySucursal.get(location.sucursalId) || []
            const transferDivisions = divisionsByBodega.get(transferDraft.bodegaId) || []
            const transferSubdivisions = (subdivisionsByDivision.get(transferDraft.divisionId) || [])
              .filter((s) => String(s.id) !== String(location.subdivisionId))
            const transferBodega = bodegaById.get(String(transferDraft.bodegaId))
            const transferDivision = divisionById.get(String(transferDraft.divisionId))
            const transferSubdivision = subdivisionById.get(String(transferDraft.subdivisionId))

            const makeTransferDropdown = (field, label, items, getName, getId, triggerDisabled) => {
              const open = isTransferring && openTransferDropdown === field
              const filteredItems = transferDropdownDebouncedQuery
                ? items.filter((item) => normalizeForSearch(getName(item)).includes(transferDropdownDebouncedQuery))
                : items
              return (
                <div className="create-user__dropdown">
                  <button
                    type="button"
                    ref={open ? transferDropdownRef : null}
                    className="create-user__dropdown-trigger"
                    onClick={(event) => {
                      if (triggerDisabled) return
                      if (open) {
                        setOpenTransferDropdown(null)
                        setTransferDropdownQuery('')
                        return
                      }
                      const rect = event.currentTarget.getBoundingClientRect()
                      setTransferDropdownRect({ top: rect.bottom + 4, left: rect.left, width: rect.width })
                      setTransferDropdownQuery('')
                      setOpenTransferDropdown(field)
                    }}
                    disabled={triggerDisabled}
                  >
                    <span>{label}</span>
                    <i className={`pi pi-chevron-${open ? 'up' : 'down'}`} />
                  </button>
                  {open && transferDropdownRect && createPortal(
                    <div
                      ref={transferPanelRef}
                      className="create-user__dropdown-panel create-user__dropdown-panel--floating"
                      style={{ top: transferDropdownRect.top, left: transferDropdownRect.left, width: transferDropdownRect.width }}
                    >
                      <div className="create-user__dropdown-search">
                        <i className="pi pi-search" />
                        <input
                          type="text"
                          placeholder={`Buscar ${field}`}
                          value={transferDropdownQuery}
                          onChange={(event) => setTransferDropdownQuery(event.target.value)}
                          autoFocus
                        />
                      </div>
                      <div className="create-user__dropdown-results">
                        {!filteredItems.length &&
                          renderEmptyResults(
                            items.length > 0,
                            transferDropdownQuery,
                            field === 'subdivision' && (subdivisionsByDivision.get(transferDraft.divisionId) || []).length
                              ? `Esta división no tiene otras subdivisiones además de la actual. ${LOCATION_PLAN_HINT}`
                              : getEmptyLevelMessage(field, field === 'bodega' ? location.sucursalNombre : (field === 'division' ? transferBodega?.nombre : transferDivision?.nombre))
                          )}
                        {filteredItems.map((item) => (
                          <button
                            key={getId(item)}
                            type="button"
                            className="create-user__result-option"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={(event) => {
                              event.preventDefault()
                              event.stopPropagation()
                              handleTransferSelect(field, getId(item), getName(item))
                              setTransferDropdownQuery('')
                            }}
                          >
                            <div className="create-user__result-info">
                              <strong>{getName(item)}</strong>
                            </div>
                          </button>
                        ))}
                      </div>
                    </div>,
                    getPortalHost()
                  )}
                </div>
              )
            }

            return (
              <Fragment key={location.uid}>
                <div
                  className={`create-user__locations-row inventario-editor__row${dragState?.uid === location.uid ? ' inventario-editor__row--placeholder' : ''}`}
                  data-location-row={location.uid}
                  data-location-sub={String(location.subdivisionId || '')}
                  data-location-branch={String(location.sucursalId || '')}
                  data-location-saved={isSavedLocation(location) ? '1' : '0'}
                >
                  <span data-label="Sucursal" className="inventario-editor__branch-cell">
                    {(() => {
                      const onlyOne = (countBySucursal.get(String(location.sucursalId || '')) || 0) < 2
                      const canDrag = !onlyOne && isSavedLocation(location) && canManageRow && !orderSaving
                      const hint = onlyOne
                        ? 'Unica ubicacion en esta sucursal: ya es la principal'
                        : (canDrag
                          ? 'Arrastra para ordenar: la primera de la sucursal es la principal'
                          : 'No tienes permiso para ordenar las ubicaciones de esta sucursal')
                      return (
                        <button
                          type="button"
                          className="inventario-editor__drag-handle"
                          onPointerDown={(event) => { if (canDrag) handleDragHandlePointerDown(event, location) }}
                          aria-disabled={!canDrag}
                          data-disabled={canDrag ? undefined : 'true'}
                          aria-label={hint}
                          title={hint}
                        >
                          <GripVertical size={18} />
                        </button>
                      )
                    })()}
                    <span className="inventario-editor__branch-name">
                      {/* Una ubicacion ya guardada no puede cambiar de sucursal; solo las nuevas la eligen. */}
                      {canInlineEdit && !isSavedLocation(location)
                        ? makeDropdown('sucursal', location.sucursalNombre || 'Sucursal', branches, (b) => b.nombre || `Sucursal ${b.id}`, (b) => b.id, false)
                        : location.sucursalNombre}
                    </span>
                    {!canInlineEdit && (positionByUid.get(location.uid) ?? 0) === 0 && (
                      <span className="inventario-editor__principal-tag inventario-editor__principal-tag--inline">Principal</span>
                    )}
                  </span>
                  <span data-label="Bodega" className="inventario-editor__bodega-cell">
                    {canInlineEdit
                      ? makeDropdown('bodega', location.bodegaNombre || 'Bodega', rowBodegas, (b) => b.nombre || `Bodega ${b.id}`, (b) => b.id, !location.sucursalId, isBodegaFullyUsed)
                      : <span>{location.bodegaNombre}</span>}
                    {!canInlineEdit && (positionByUid.get(location.uid) ?? 0) === 0 && (
                      <span className="inventario-editor__principal-tag">Principal</span>
                    )}
                  </span>
                  <span data-label="Division">
                    {canInlineEdit
                      ? makeDropdown('division', location.divisionNombre || 'Division', rowDivisions, (d) => d.nombre || `Division ${d.id}`, (d) => d.id, !location.bodegaId, isDivisionFullyUsed)
                      : location.divisionNombre}
                  </span>
                  <span data-label="Subdivision">
                    {canInlineEdit
                      ? makeDropdown('subdivision', location.subdivisionNombre || 'Subdivision', rowSubdivisions, (s) => s.nombre || `Subdivision ${s.id}`, (s) => s.id, !location.divisionId, (s) => otherUsedSubIds.has(String(s.id)))
                      : location.subdivisionNombre}
                  </span>
                  <span data-label="Cantidad">
                    {canInlineEdit ? (
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={String(location.cantidad ?? '')}
                        onChange={(event) => handleRowCantidadChange(location.uid, event.target.value)}
                        onFocus={() => handleRowCantidadFocus(location)}
                        onBlur={() => { void handleRowCantidadCommit(location) }}
                        onKeyDown={(event) => {
                          if (event.key !== 'Enter') return
                          event.preventDefault()
                          event.currentTarget.blur()
                        }}
                      />
                    ) : (
                      <strong className="create-user__locations-total">{location.cantidad}</strong>
                    )}
                  </span>
                  <span data-label="Acciones" className="create-user__locations-cell create-user__locations-cell--action">
                    <BodegaLocationPreview
                      bodega={currentBodega}
                      divisionName={location.divisionNombre}
                      subdivisionName={location.subdivisionNombre}
                    />
                    <button
                      type="button"
                      className={`create-user__locations-transfer${isTransferring ? ' create-user__locations-transfer--active' : ''}`}
                      onClick={() => (isTransferring ? handleCancelTransfer() : handleStartTransfer(location))}
                      disabled={transferBusy || !canTransferRow}
                      aria-label="Trasladar ubicacion"
                      title="Trasladar a otra ubicacion de la misma sucursal"
                    >
                      <ArrowLeftRight size={14} />
                    </button>
                    <button
                      type="button"
                      className="create-user__locations-remove"
                      onClick={() => handleRemoveLocation(location)}
                      disabled={editorDisabled || !canManageRow}
                      aria-label="Eliminar ubicacion"
                    >
                      ×
                    </button>
                  </span>
                </div>

                {isTransferring && (
                  <div className="create-user__locations-row create-user__locations-row--form create-user__locations-row--transfer">
                    <span data-label="Sucursal">
                      <em>{location.sucursalNombre}</em>
                    </span>
                    <span data-label="Bodega">
                      {makeTransferDropdown('bodega', transferBodega?.nombre || 'Bodega', transferBodegas, (b) => b.nombre || `Bodega ${b.id}`, (b) => b.id, transferBusy)}
                    </span>
                    <span data-label="Division">
                      {makeTransferDropdown('division', transferDivision?.nombre || 'Division', transferDivisions, (d) => d.nombre || `Division ${d.id}`, (d) => d.id, transferBusy || !transferDraft.bodegaId)}
                    </span>
                    <span data-label="Subdivision">
                      {makeTransferDropdown('subdivision', transferSubdivision?.nombre || 'Subdivision', transferSubdivisions, (s) => s.nombre || `Subdivision ${s.id}`, (s) => s.id, transferBusy || !transferDraft.divisionId)}
                    </span>
                    <span data-label="Cantidad">
                      <input
                        type="number"
                        min={Number(location.cantidad) > 0 ? '1' : '0'}
                        max={location.cantidad}
                        step="1"
                        placeholder={`Max ${location.cantidad}`}
                        value={transferDraft.cantidad}
                        onChange={(event) => setTransferDraft((prev) => ({ ...prev, cantidad: event.target.value }))}
                        disabled={transferBusy}
                      />
                    </span>
                    <span data-label="Acciones" className="create-user__locations-cell create-user__locations-cell--action">
                      <button
                        type="button"
                        className="create-user__locations-transfer create-user__locations-transfer--confirm"
                        onClick={() => handleConfirmTransfer(location)}
                        disabled={transferBusy}
                        aria-label="Confirmar traslado"
                        title="Mover cantidad"
                      >
                        <Check size={14} />
                      </button>
                      <button
                        type="button"
                        className="create-user__locations-remove"
                        onClick={handleCancelTransfer}
                        disabled={transferSaving}
                        aria-label="Cancelar traslado"
                        title="Cancelar"
                      >
                        <X size={14} />
                      </button>
                    </span>
                  </div>
                )}
              </Fragment>
            )
          })}
        </div>

      </section>

      {ajusteDialog}
    </div>
  )
  }
)

export default InventarioEditor

