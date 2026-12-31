import UberIcon from '../common/UberIcon'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpDown, Bell, Check, ChevronDown, ClipboardCheck, Loader2, Moon, PackageCheck, Search, SunMedium, Truck, X } from 'lucide-react'
import { Checkbox } from 'primereact/checkbox'
import Toast from '../common/AppToast'
import './QuickActions.css'
import RecordatoriosPopup from './RecordatoriosPopup'
import ReceiveCompleteDialog from './ReceiveCompleteDialog'
import PorGuardar from './PorGuardar'
import CajaReposicion from './CajaReposicion'
import LlegadaDialog from './LlegadaDialog'
import useDockEntrance from './useDockEntrance'
import usePillExit from './usePillExit'
import { requestPorGuardarRefresh } from './porGuardarEvents'
import BlockerNotice from '../common/BlockerNotice'
import ConfirmDialog from '../common/unsavedChanges/ConfirmDialog'
import TrasladoRechazados from '../common/TrasladoRechazados'
import { matchesFirst } from '../common/productDetailMatches'
import notificationAudioSrc from '../common/reminders/notifications.mp3'
import urgentNotificationAudioSrc from '../common/reminders/urgentnotifications.mp3'
import { API_URL, authFetch } from '../../../utils/api'
import { getAppPortalRoot } from '../../../utils/portalRoot'
import { formatDate } from '../../../utils/dateFormat'
import {
  requestSystemNotificationPermission,
  showSystemNotification,
  subscribeToNotificationClicks,
} from '../../../utils/systemNotifications'
import {
  REMINDERS_STORAGE_KEY,
  REMINDERS_SYNC_EVENT,
  RANDOM_INSPECTION_VERIFY_KIND,
  RANDOM_INSPECTION_ADMIN_SUMMARY_KIND,
  TRANSFER_RECEIPT_NOTIFICATION_KIND,
  buildTransferHistoryEntry,
  buildUserIdSet,
  createReminderId,
  emitTransferReminderNotification,
  emitRemindersSync,
  fetchRemindersFromBackend,
  formatCurrentUserName,
  getReminderActionSeverity,
  getReminderDecisionStatus,
  getReminderDeadlineTimestamp,
  getReminderTimestamp,
  getLatestTransferHistoryEntry,
  getResolvedTransferIssuesBySolicitudId,
  getTransferLatestProgressBySolicitudId,
  getTransferReminderHistory,
  getTransferReminderPendingSnapshotKey,
  isReminderCreatedByCurrentUser,
  isReminderForCurrentUser,
  isReminderPendingForCurrentUser,
  isReminderSeenByCurrentUser,
  isRandomInspectionReminder,
  isSpecialTransferDecisionReminder,
  isTransferDecisionAllowedForUser,
  normalizeId,
  readRemindersFromStorage,
  reminderCompletedByIds,
  sanitizeRecipient,
  sortRemindersForCurrentUser,
  syncSolicitudWebReminders,
  upsertTransferReminder,
  writeRemindersToStorage,
} from '../common/reminders/remindersStorage'

const URGENT_SHIELD_NEAR_FULL_MS = 5 * 60 * 60 * 1000
const URGENT_URGENTE_NEAR_FULL_MS = 5 * 60 * 1000
const URGENT_DECISION_MESSAGE = 'Tienes una solicitud de traslado pendiente.'
const URGENT_URGENTE_DECISION_MESSAGE = 'Pedido por Uber: tienes una solicitud de traslado pendiente.'
const URGENT_SHIPMENT_MESSAGE = 'Tienes un envío pendiente por despachar.'
const URGENT_REJECTED_TRANSFER_MESSAGE = 'Corrige tu solicitud de traslado rechazada.'
const URGENT_URGENTE_REJECTED_TRANSFER_MESSAGE = 'Pedido por Uber: corrige tu solicitud de traslado rechazada.'
const URGENT_MESSAGE_REVEAL_PROGRESS = 0.48
const URGENT_SHIELD_TICK_MS = 1000
const REMINDERS_POLL_MS = 4000
// Envios pendientes/en camino cambian poco: no hace falta pedirlos cada 4s
// (al volver a la pestana o enfocarla se piden al instante igual).
const SHIPMENTS_POLL_MS = 15000
// Las pestanas ocultas no consultan al servidor: cada pestana abierta sumaba
// varias consultas por segundo aunque nadie la estuviera mirando.
const isDocumentHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'
const URGENT_DECISION_SHIELD_COLOR = '#FF7900'
const URGENT_URGENTE_SHIELD_COLOR = '#FFD700'
const URGENT_SHIPMENT_SHIELD_COLOR = '#15803d'
const URGENT_REJECTED_TRANSFER_SHIELD_COLOR = '#f94a15'
const URGENT_SHIELD_STACK_OFFSET_DESKTOP = 22
const URGENT_SHIELD_STACK_OFFSET_MOBILE = 14
const URGENT_SHIELD_STACK_SHADE_STEP = 0.3
const URGENT_SHIELD_STACK_SHADE_MAX = 0.6
const TRANSFER_SALIDA_MODAL_STATE_EVENT = 'inventario-transfer-salida-modal-state'
const REJECTED_TRANSFER_EDITING_EVENT = 'inventario-rejected-transfer-editing'
const RANDOM_INSPECTION_DETAIL_ENDPOINT = `${API_URL}/recordatorios/inspeccion-aleatoria`
const RANDOM_INSPECTION_VERIFY_ITEM_ENDPOINT = `${API_URL}/recordatorios/inspeccion-aleatoria/items`
const SOLICITUD_WEB_POLL_MS = 30000

const parseApiList = (payload) => (Array.isArray(payload) ? payload : payload?.results || [])
const clamp01 = (value) => Math.max(0, Math.min(1, Number(value) || 0))
const toPositiveInt = (value, fallback = 0) => {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(0, parsed)
}
// Desplegable con casillas: se pueden marcar varias ubicaciones.
// options: [{ id, label }]; selected: [id].
const OriginMultiPicker = ({ options, selected, onChange, disabled, placeholder = 'Elige la ubicación' }) => {
  const [open, setOpen] = useState(false)
  const chosen = new Set((selected || []).map(String))
  const summary = options.filter((option) => chosen.has(String(option.id))).map((option) => option.label).join(', ')
  return (
    <div className="quick-actions__origin-picker">
      <button
        type="button"
        className="quick-actions__origin-picker-btn"
        onClick={() => setOpen((value) => !value)}
        disabled={disabled}
        aria-expanded={open}
      >
        <span>{summary || placeholder}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="quick-actions__origin-picker-list">
          {options.map((option) => (
            <label key={option.id}>
              <input
                type="checkbox"
                checked={chosen.has(String(option.id))}
                onChange={(event) => {
                  const next = new Set(chosen)
                  if (event.target.checked) next.add(String(option.id))
                  else next.delete(String(option.id))
                  onChange([...next])
                }}
                disabled={disabled}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}
const normalizeQuantityInputString = (value) => String(value ?? '').replace(/\D+/g, '').slice(0, 4)
// La division "SIN UBICACION" (de la migracion) no es un lugar fisico.
const isSinUbicacionLocation = (location) =>
  /^sin ubicaci[oó]n$/i.test(String(location?.division_nombre || '').trim())
// La BODEGA (almacenamiento) no es el piso de venta: lo que esta en bodega se
// mantiene en bodega, nunca se trae solo.
const isBodegaLocation = (location) => /^bodega\b/i.test(String(location?.bodega_nombre || '').trim())
// "Pasar a esta fila": por defecto solo se trae lo que NO esta en bodega (ni SIN
// UBICACION). Sus otras ubicaciones se siguen contando donde estan. El revisor
// puede marcar de donde traerlo; si todo lo demas es bodega, debe elegir.
const inspectionMovedFromIds = (inspection, locations, hereId) => {
  const others = (Array.isArray(locations) ? locations : [])
    .filter((location) => location?.subdivision_id && String(location.subdivision_id) !== String(hereId))
  const real = others.filter((location) => !isSinUbicacionLocation(location) && !isBodegaLocation(location))
  let picked = real
  if (inspection?.es_por_subdivision) {
    picked = real.filter((location) => String(location.subdivision_id) === String(inspection?.subdivision_id || ''))
  } else if (inspection?.es_por_division) {
    const divisionId = String(inspection?.division_id || '')
    picked = real.filter((location) => !divisionId || !location?.division_id || String(location.division_id) === divisionId)
  }
  // Una sola ubicacion de origen.
  return picked.slice(0, 1).map((location) => String(location.subdivision_id))
}
const normalizeIntegerInputString = (value) => {
  const text = normalizeQuantityInputString(value)
  if (!text) return ''
  const parsed = Number.parseInt(text, 10)
  if (!Number.isFinite(parsed)) return ''
  return String(Math.max(0, parsed))
}
const readProductInventoryEntries = (payload) => {
  const inventoryContext = payload?.inventario_context ?? payload?.inventory_context
  if (!inventoryContext || typeof inventoryContext !== 'object') return []
  if (Array.isArray(inventoryContext?.inventario_entries)) return inventoryContext.inventario_entries
  if (Array.isArray(inventoryContext?.inventarioEntries)) return inventoryContext.inventarioEntries
  return []
}
const buildInspectionLocationsFromProductPayload = (payload, branchId) => {
  const normalizedBranchId = normalizeId(branchId)
  const entries = readProductInventoryEntries(payload)
  if (!entries.length || !normalizedBranchId) return []

  return entries.reduce((acc, entry) => {
    const subdivision = entry?.subdivision
    const division = subdivision?.division
    const bodega = division?.bodega
    const sucursalId = normalizeId(bodega?.sucursal?.id ?? bodega?.sucursal_id)
    if (!sucursalId || sucursalId !== normalizedBranchId) return acc

    const bodegaNombre = String(bodega?.nombre || '').trim()
    const divisionNombre = String(division?.nombre || '').trim()
    const subdivisionNombre = String(subdivision?.nombre || '').trim()
    const cantidad = toPositiveInt(entry?.cantidad, 0)
    const key = [bodegaNombre, divisionNombre, subdivisionNombre].join('::')
    const existingIndex = acc.findIndex((location) => location.key === key)

    if (existingIndex >= 0) {
      acc[existingIndex] = {
        ...acc[existingIndex],
        cantidad: toPositiveInt(acc[existingIndex]?.cantidad, 0) + cantidad,
      }
      return acc
    }

    acc.push({
      key,
      sucursal_id: toPositiveInt(sucursalId, 0),
      subdivision_id: toPositiveInt(subdivision?.id, 0) || null,
      sucursal_nombre: String(bodega?.sucursal?.nombre || '').trim(),
      bodega_nombre: bodegaNombre,
      division_nombre: divisionNombre,
      subdivision_nombre: subdivisionNombre,
      cantidad,
      label: [bodegaNombre, divisionNombre, subdivisionNombre].filter(Boolean).join(' / '),
    })
    return acc
  }, [])
}
const buildInspectionLocationKey = (location) => [
  normalizeId(location?.sucursal_id),
  normalizeString(location?.bodega_nombre),
  normalizeString(location?.division_nombre),
  normalizeString(location?.subdivision_nombre),
].join('::')
// Codigo base de un producto: sin el sufijo de marca (P1847AFP y P1847LHP ->
// P1847). Al traer uno de otra fila se ofrecen tambien los del mismo codigo
// base que estaban ahi.
const inspectionBaseCode = (codigo) => (
  String(codigo || '').trim().toUpperCase().match(/^[A-Z]*\d+/) || ['']
)[0]
// Que ubicaciones manda el servidor para cada producto de la revision. Si
// desde Inventario le agregan (o quitan) una ubicacion a un producto, cambia
// aunque no suba la version del borrador y la pantalla abierta la trae.
const buildInspectionLocationsSignature = (inspection) => (
  (Array.isArray(inspection?.items) ? inspection.items : [])
    .map((item) => {
      const ids = (Array.isArray(item?.ubicaciones_bodega) ? item.ubicaciones_bodega : [])
        .map((location) => normalizeId(location?.subdivision_id) || buildInspectionLocationKey(location))
        .sort()
        .join(',')
      return `${normalizeId(item?.id)}:${ids}`
    })
    .sort()
    .join('|')
)
// Tiempo real: cada 2 s se pregunta solo la version (liviano); la revision
// completa se trae cuando cambio, o cada RANDOM_INSPECTION_FULL_SYNC_MS por si
// solo cambiaron ubicaciones desde Inventario.
const RANDOM_INSPECTION_SYNC_MS = 2000
const RANDOM_INSPECTION_FULL_SYNC_MS = 15000
const RANDOM_INSPECTION_DRAFT_SAVE_DEBOUNCE_MS = 400
const RANDOM_INSPECTION_CONFLICT_MESSAGE =
  'Esta inspección se actualizó desde otro dispositivo. Se cargaron los datos más recientes: revísalos y vuelve a intentarlo.'
// Lo que se guarda de un producto en el borrador del servidor, incluido el
// conteo por ubicacion (antes vivia solo en el navegador y se perdia al
// abrir la inspeccion en otro dispositivo).
const buildRandomInspectionItemDraftPayload = (row) => {
  const payload = {
    id: Number(normalizeId(row?.row_id || row?.id)),
    cantidad_reportada: row?.cantidad_reportada ?? null,
    observacion: String(row?.observacion || '').trim(),
    no_encontrado: Boolean(row?.no_encontrado),
  }
  if (row?.requiere_conteo_por_ubicacion) {
    payload.cantidad_por_ubicacion = (Array.isArray(row?.ubicaciones_bodega) ? row.ubicaciones_bodega : [])
      .filter((location) => Boolean(location?.key))
      .map((location) => ({
        key: location.key,
        subdivision_id: toPositiveInt(location?.subdivision_id, 0) || null,
        cantidad: String(location?.cantidad_contada_input ?? '').trim() === ''
          ? null
          : toPositiveInt(location?.cantidad_contada_input, 0),
        no_encontrado: Boolean(location?.no_encontrado),
      }))
  }
  return payload
}
// Trae del servidor los valores (cantidades, esperado, estado) sin perder
// las ubicaciones que este dispositivo ya tenia armadas.
const mergeRandomInspectionFromServer = (localInspection, serverInspection) => {
  if (!serverInspection || typeof serverInspection !== 'object') return localInspection
  if (!localInspection || typeof localInspection !== 'object') return serverInspection
  const localItems = Array.isArray(localInspection?.items) ? localInspection.items : []
  const serverItems = Array.isArray(serverInspection?.items) ? serverInspection.items : []
  const localIds = localItems.map((item) => normalizeId(item?.id)).sort().join(',')
  const serverIds = serverItems.map((item) => normalizeId(item?.id)).sort().join(',')
  if (localIds !== serverIds) return serverInspection

  const serverById = new Map(serverItems.map((item) => [normalizeId(item?.id), item]))
  return {
    ...localInspection,
    ...serverInspection,
    items: localItems.map((item) => {
      const serverItem = serverById.get(normalizeId(item?.id))
      if (!serverItem) return item
      const serverLocationsByKey = new Map(
        (Array.isArray(serverItem?.ubicaciones_bodega) ? serverItem.ubicaciones_bodega : [])
          .map((location) => [buildInspectionLocationKey(location), location])
      )
      const localLocations = Array.isArray(item?.ubicaciones_bodega) ? item.ubicaciones_bodega : []
      // Se movio de fila (o se deshizo): cambian sus ubicaciones; las de
      // este dispositivo ya no sirven.
      if (
        Boolean(item?.movido_por_revisor) !== Boolean(serverItem?.movido_por_revisor) ||
        normalizeId(item?.encontrado_en?.subdivision_id) !== normalizeId(serverItem?.encontrado_en?.subdivision_id)
      ) {
        return serverItem
      }
      // Todavia sin contar y desde Inventario le cambiaron las ubicaciones:
      // se toman las del servidor para que salga en la fila donde esta ahora.
      const sinConteo = serverItem?.cantidad_reportada == null &&
        !(Array.isArray(serverItem?.conteo_ubicaciones) &&
          serverItem.conteo_ubicaciones.some((entry) => entry?.cantidad_contada != null))
      const localKeys = localLocations.map((location) => buildInspectionLocationKey(location)).sort().join('|')
      const serverKeys = [...serverLocationsByKey.keys()].sort().join('|')
      if (sinConteo && localKeys !== serverKeys) {
        return { ...item, ...serverItem }
      }
      // Ya contado y desde Inventario le agregaron una ubicacion: se suma a
      // las que ya tenia (sin perder lo contado) para que tambien se cuente.
      const localKeySet = new Set(localLocations.map((location) => buildInspectionLocationKey(location)))
      // Las que ya no son del producto (alguien lo cambio en Inventario) salen.
      const keptLocations = serverLocationsByKey.size
        ? localLocations.filter((location) => serverLocationsByKey.has(buildInspectionLocationKey(location)))
        : localLocations
      const removedLocations = keptLocations.length !== localLocations.length
      const addedLocations = localLocations.length
        ? [...serverLocationsByKey.entries()]
          .filter(([key]) => !localKeySet.has(key))
          .map(([, location]) => location)
        : []
      return {
        ...item,
        cantidad_esperada: serverItem.cantidad_esperada,
        cantidad_reportada: serverItem.cantidad_reportada,
        cantidad_primer_conteo: serverItem.cantidad_primer_conteo,
        conteo_ubicaciones: serverItem.conteo_ubicaciones,
        observacion: serverItem.observacion,
        no_encontrado: serverItem.no_encontrado,
        estado_revision: serverItem.estado_revision,
        verificacion_estado: serverItem.verificacion_estado,
        ubicaciones_bodega: localLocations.length
          ? [
            ...keptLocations.map((location) => {
              const serverLocation = serverLocationsByKey.get(buildInspectionLocationKey(location))
              return serverLocation
                ? {
                  ...location,
                  cantidad: serverLocation.cantidad,
                  subdivision_id: location?.subdivision_id || serverLocation.subdivision_id,
                }
                : location
            }),
            ...addedLocations,
          ]
          : serverItem.ubicaciones_bodega,
        ...(addedLocations.length || removedLocations ? { ubicacion_bodega: serverItem.ubicacion_bodega } : {}),
      }
    }),
  }
}
const nowReminderDateTime = () => {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return {
    date: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
    time: `${pad(now.getHours())}:${pad(now.getMinutes())}`,
    iso: now.toISOString(),
  }
}
const normalizeReminderContextType = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')

const parseEntityTimestamp = (...values) => {
  for (const value of values) {
    const raw = String(value || '').trim()
    if (!raw) continue
    const timestamp = Date.parse(raw)
    if (Number.isFinite(timestamp)) return timestamp
  }
  return Number.NaN
}

const normalizeTransferHistoryStage = (value) => {
  const normalized = String(value || '').trim().toLowerCase()
  if (!normalized) return ''
  if (normalized === 'aceptada' || normalized === 'aprobada' || normalized === 'approved') {
    return 'aceptada'
  }
  if (
    normalized === 'enviado' ||
    normalized === 'enviada' ||
    normalized === 'en_transito' ||
    normalized === 'en_traslado' ||
    normalized === 'en traslado' ||
    normalized === 'shipped' ||
    normalized === 'sent'
  ) {
    return 'enviado'
  }
  if (normalized === 'rechazada' || normalized === 'rechazar' || normalized === 'rejected') {
    return 'rechazada'
  }
  if (normalized === 'pendiente' || normalized === 'creada' || normalized === 'solicitud') {
    return 'pendiente'
  }
  if (normalized === 'completo' || normalized === 'recibido_completo' || normalized === 'llego_completo') {
    return 'completo'
  }
  if (normalized === 'incompleto' || normalized === 'recibido_incompleto' || normalized === 'llego_incompleto') {
    return 'incompleto'
  }
  if (normalized === 'cancelado' || normalized === 'cancelada') {
    return 'cancelado'
  }
  return ''
}

const getEntityTransferHistoryEntries = (entity) => {
  const rawHistory = Array.isArray(entity?.historial_transfer)
    ? entity.historial_transfer
    : Array.isArray(entity?.transferHistory)
      ? entity.transferHistory
      : Array.isArray(entity?.history)
        ? entity.history
        : []

  return rawHistory
    .map((entry) => {
      const stage = normalizeTransferHistoryStage(entry?.stage || entry?.status || entry?.key)
      const at = String(entry?.at || entry?.fecha || '').trim()
      if (!stage) return null
      return { stage, at }
    })
    .filter(Boolean)
    .sort((a, b) => String(a?.at || '').localeCompare(String(b?.at || '')))
}

const getLatestEntityTransferHistoryEntry = (entity, allowedStages = []) => {
  const normalizedAllowedStages = (Array.isArray(allowedStages) ? allowedStages : [])
    .map(normalizeTransferHistoryStage)
    .filter(Boolean)
  const entries = getEntityTransferHistoryEntries(entity)

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (!normalizedAllowedStages.length || normalizedAllowedStages.includes(entry.stage)) {
      return entry
    }
  }

  return null
}

const getReminderUrgentSnapshotKey = (reminder, prefix = '') => {
  const snapshotKey = getTransferReminderPendingSnapshotKey(reminder)
  const reminderId = normalizeId(reminder?.id)
  const baseKey = snapshotKey || reminderId
  if (!baseKey) return ''
  return prefix ? `${prefix}-${baseKey}` : baseKey
}

const resolvePendingShipmentStateTimestamp = (shipment) => {
  const latestRelevantEntry = getLatestEntityTransferHistoryEntry(shipment, ['aceptada', 'enviado'])
  return parseEntityTimestamp(
    latestRelevantEntry?.at,
    shipment?.updated_at,
    shipment?.created_at,
    shipment?.createdAt,
    shipment?.fecha
  )
}

const getPendingShipmentUrgentSnapshotKey = (shipment) => {
  const solicitudId = normalizeId(shipment?.id)
  if (!solicitudId) return ''

  const latestRelevantEntry = getLatestEntityTransferHistoryEntry(shipment, ['aceptada', 'enviado'])
  const snapshotStage = latestRelevantEntry?.stage || 'aprobada'
  const snapshotAt = String(
    latestRelevantEntry?.at ||
      shipment?.updated_at ||
      shipment?.created_at ||
      shipment?.createdAt ||
      shipment?.fecha ||
      ''
  ).trim()

  return ['pending-shipment', solicitudId, snapshotStage, snapshotAt].join(':')
}

const normalizeSearchText = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()

const normalizeString = (value) => String(value ?? '').trim().toLowerCase()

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

const hasModuleBranchAccess = (userItem, moduleKey, branchId) => {
  const normalizedModule = normalizeString(moduleKey)
  const normalizedBranchId = normalizeId(branchId)
  if (!normalizedModule || !normalizedBranchId) return false
  const ids = userItem?.moduleScopes?.[normalizedModule]
  return Array.isArray(ids) && ids.includes(normalizedBranchId)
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
        puede_leer: Boolean(entry?.puede_leer),
      }
    })
    if (Object.keys(branchActions).length) scopes[moduleKey] = branchActions
  })
  return scopes
}

const hasAnyModuleScopeAccess = (moduleScopeActions, moduleKey, actionKeys = ['puede_crear', 'puede_actualizar']) => {
  const normalizedModule = normalizeString(moduleKey)
  if (!normalizedModule) return false
  const branchActions = moduleScopeActions?.[normalizedModule]
  if (!branchActions || typeof branchActions !== 'object') return false
  return Object.values(branchActions).some((actions) =>
    actionKeys.some((key) => Boolean(actions?.[key]))
  )
}

const extractTransferDocumentNumber = (value) => {
  const match = String(value || '').match(/#([A-Za-z0-9._-]+)/)
  return match ? String(match[1] || '').trim() : ''
}

const isImportacionEnviadoReminder = (reminder) =>
  normalizeReminderContextType(reminder?.context?.type) === 'importacion' &&
  getReminderDecisionStatus(reminder) === 'enviado'

const isResolvedTransferResponseReminder = (reminder) => {
  const contextType = normalizeReminderContextType(reminder?.context?.type)
  if (contextType !== 'solicitud_traslado') return false
  if (isSpecialTransferDecisionReminder(reminder)) return false

  const reminderKind = normalizeId(reminder?.kind)
  if (reminderKind === TRANSFER_RECEIPT_NOTIFICATION_KIND) return true

  const normalizedDescription = normalizeSearchText(reminder?.description)
  if (
    normalizedDescription.includes('llego completo') ||
    normalizedDescription.includes('llego incompleto')
  ) {
    return true
  }

  const decisionStatus = getReminderDecisionStatus(reminder)
  return decisionStatus === 'aceptada' || decisionStatus === 'rechazada' || decisionStatus === 'enviado'
}

const resolveUrgentDecisionProgress = (reminder, nowValue, windowMs = URGENT_SHIELD_NEAR_FULL_MS) => {
  const deadline = getReminderDeadlineTimestamp(reminder)
  const stateStartedAt = resolveReminderStateTimestamp(reminder)
  const now = Number(nowValue || Date.now())

  if (!Number.isFinite(stateStartedAt)) {
    if (!Number.isFinite(deadline)) return 0
    return now >= deadline ? 1 : 0
  }

  const elapsed = Math.max(0, now - stateStartedAt)
  const deadlineWindow = Number.isFinite(deadline)
    ? Math.max(1, deadline - stateStartedAt)
    : Number.POSITIVE_INFINITY
  const growthWindow = Math.min(windowMs, deadlineWindow)
  const ratio = elapsed / growthWindow
  return clamp01(ratio)
}

const resolveReminderStateTimestamp = (reminder) => {
  const latestHistoryAt = getLatestTransferHistoryEntry(reminder)?.at
  const decisionAt = String(reminder?.decision?.at || '').trim()
  const date = String(reminder?.date || '').trim()
  const time = String(reminder?.time || '').trim()
  const dateTimeCandidate = date ? `${date}T${time || '00:00'}:00` : ''

  return parseEntityTimestamp(
    latestHistoryAt,
    decisionAt,
    dateTimeCandidate,
    reminder?.createdAt
  )
}

const resolveUrgentShipmentProgress = (shipment, nowValue) => {
  const createdAt = resolvePendingShipmentStateTimestamp(shipment)
  const now = Number(nowValue || Date.now())

  if (!Number.isFinite(createdAt)) return 0
  const elapsed = Math.max(0, now - createdAt)
  return clamp01(elapsed / URGENT_SHIELD_NEAR_FULL_MS)
}

// Por que no se puede completar la ubicacion de un producto al recibir.
const getReceiveLocationGapMessage = (bodegaId, divisions, divisionId, subdivisions) => {
  if (bodegaId && !divisions.length) {
    return 'Esta bodega no tiene divisiones: elige otra bodega o configúrala en Sucursales > Bodegas.'
  }
  if (divisionId && !subdivisions.length) {
    return 'Esta división no tiene subdivisiones: elige otra división o configúrala en Sucursales > Bodegas.'
  }
  return ''
}

function QuickActions({
  darkMode,
  onToggleTheme,
  token,
  user,
  onTransferDecisionAccepted,
  onOpenTransferRequestInEntradas,
  onOpenTransferRequestInSalidas,
  onOpenInventoryReviewSection,
  onOpenTransferIssuesSection,
  onOpenSolicitudCliente,
  onOpenSolicitudWeb,
  onOpenCajaChica,
  allowUrgentShield = true,
}) {
  const wrapRef = useRef(null)
  const btnRefs = useRef([])
  const reminderButtonRef = useRef(null)
  const pendingShipmentsRef = useRef(null)
  const dockRef = useRef(null)
  useDockEntrance(dockRef)
  const pendingShipmentsTriggerRef = useRef(null)
  const inTransitShipmentsRef = useRef(null)
  const inTransitShipmentsTriggerRef = useRef(null)
  const moveTimerRef = useRef(null)
  const remindersPollInFlightRef = useRef(false)
  const pendingShipmentsPollInFlightRef = useRef(false)
  const inTransitShipmentsPollInFlightRef = useRef(false)
  const inTransitShipmentsRequestSeqRef = useRef(0)
  const receiveShipmentLoadRequestRef = useRef(0)
  const receiveShipmentDraftSaveDebounceRef = useRef(null)
  // Guardado del borrador de recepcion que aun esta esperando el debounce:
  // si la pagina se cierra o se oculta antes, se manda de inmediato.
  const receiveShipmentPendingDraftSaveRef = useRef(null)
  const receiveLocationSearchDebounceRef = useRef({})
  const receiveLocationDropdownRefs = useRef({})
  const audioContextRef = useRef(null)
  const notificationAudioRef = useRef(null)
  const urgentNotificationAudioRef = useRef(null)
  const didPlayLoginToneRef = useRef(false)
  const didInitUrgentSnapshotRef = useRef(false)
  const seenUrgentReminderIdsRef = useRef(new Set())
  const didInitGeneralPendingSnapshotRef = useRef(false)
  const seenGeneralPendingReminderIdsRef = useRef(new Set())
  const didInitPendingShipmentUrgentSnapshotRef = useRef(false)
  const seenPendingShipmentUrgentIdsRef = useRef(new Set())
  const didInitTransferResponseSnapshotRef = useRef(false)
  const seenTransferResponseReminderIdsRef = useRef(new Set())
  const didInitRandomInspectionSnapshotRef = useRef(false)
  const seenRandomInspectionReminderIdsRef = useRef(new Set())
  const didInitSolicitudWebSnapshotRef = useRef(false)
  const seenSolicitudWebIdsRef = useRef(new Set())
  const lastSyncedSolicitudWebSignatureRef = useRef('')
  const solicitudWebPollInFlightRef = useRef(false)
  const unreadSolicitudesWebRef = useRef([])
  const didPlayInitialPendingToneRef = useRef(false)
  const didRequestSystemNotificationPermissionRef = useRef(false)
  const toast = useRef(null)

  const [blob, setBlob] = useState({ x: 0, y: 0, w: 0, h: 0, visible: false })
  const [isMoving, setIsMoving] = useState(false)
  const [isReminderModalOpen, setIsReminderModalOpen] = useState(false)
  const [isPendingShipmentsOpen, setIsPendingShipmentsOpen] = useState(false)
  const [isInTransitShipmentsOpen, setIsInTransitShipmentsOpen] = useState(false)
  const [inTransitGroupsToggled, setInTransitGroupsToggled] = useState({})
  // Envio de importacion abierto para "Confirmar llegada" (paso 1).
  const [llegadaShipment, setLlegadaShipment] = useState(null)
  const [isTransferSendModalOpen, setIsTransferSendModalOpen] = useState(false)
  const [isReceiveShipmentModalOpen, setIsReceiveShipmentModalOpen] = useState(false)
  const [isRandomInspectionModalOpen, setIsRandomInspectionModalOpen] = useState(false)
  const [reminders, setReminders] = useState(() => readRemindersFromStorage())
  const [pendingShipments, setPendingShipments] = useState([])
  const [inTransitShipments, setInTransitShipments] = useState([])
  // La lista del servidor ya cargo: es la que manda y no se completa con
  // recordatorios (un recordatorio "enviado" de un traslado ya recibido lo
  // haria reaparecer en "Envios en camino").
  const [inTransitShipmentsFromServer, setInTransitShipmentsFromServer] = useState(false)
  const [pendingShipmentsLoading, setPendingShipmentsLoading] = useState(false)
  const [inTransitShipmentsLoading, setInTransitShipmentsLoading] = useState(false)
  const [unreadSolicitudesWeb, setUnreadSolicitudesWeb] = useState([])
  const [openingPendingShipmentId, setOpeningPendingShipmentId] = useState('')
  const [openingInTransitShipmentId, setOpeningInTransitShipmentId] = useState('')
  const [activeInTransitShipment, setActiveInTransitShipment] = useState(null)
  const [inTransitBodegas, setInTransitBodegas] = useState([])
  const [inTransitDivisions, setInTransitDivisions] = useState([])
  const [inTransitSubdivisions, setInTransitSubdivisions] = useState([])
  const [inTransitSubdivisionsLoading, setInTransitSubdivisionsLoading] = useState(false)
  // Error al cargar las ubicaciones de la sucursal que recibe (aviso fijo con Reintentar).
  const [receiveLocationsError, setReceiveLocationsError] = useState('')
  // Envios en camino que no se pueden abrir por datos faltantes: { [id]: motivo }.
  const [inTransitShipmentBlockers, setInTransitShipmentBlockers] = useState({})
  const [receiveShipmentDraftByProductId, setReceiveShipmentDraftByProductId] = useState({})
  const [receiveShipmentSubmitting, setReceiveShipmentSubmitting] = useState(false)
  const [receiveShipmentError, setReceiveShipmentError] = useState('')
  const [receiveShipmentShowErrors, setReceiveShipmentShowErrors] = useState(false)
  const [receiveShipmentShowSummary, setReceiveShipmentShowSummary] = useState(false)
  const [receiveShipmentHasGeneralIssue, setReceiveShipmentHasGeneralIssue] = useState(false)
  const [receiveShipmentGeneralNote, setReceiveShipmentGeneralNote] = useState('')
  const [receiveShipmentFilter, setReceiveShipmentFilter] = useState('')
  const [receiveShipmentSort, setReceiveShipmentSort] = useState('default')
  const [receiveShipmentSortOpen, setReceiveShipmentSortOpen] = useState(false)
  const receiveSortDropdownRef = useRef(null)
  const [activeRandomInspection, setActiveRandomInspection] = useState(null)
  const [randomInspectionDraftByItemId, setRandomInspectionDraftByItemId] = useState({})
  const [randomInspectionMode, setRandomInspectionMode] = useState('review')
  const [randomInspectionStepIndex, setRandomInspectionStepIndex] = useState(0)
  const [randomInspectionShowSummary, setRandomInspectionShowSummary] = useState(false)
  // Diferencia grande en un producto recien contado: se avisa apenas se pasa
  // a otro (sin decirle cuanto ni hacia donde). Es solo un aviso: no bloquea.
  const [randomInspectionDiffAlerts, setRandomInspectionDiffAlerts] = useState({})
  const randomInspectionDiffAckRef = useRef({})
  const randomInspectionDiffCheckedRef = useRef({})
  const [randomInspectionLoading, setRandomInspectionLoading] = useState(false)
  // Sin internet (o con la conexion caida) la revision no se puede continuar.
  const [isInspectionOffline, setIsInspectionOffline] = useState(
    () => typeof navigator !== 'undefined' && navigator.onLine === false
  )
  useEffect(() => {
    const goOffline = () => setIsInspectionOffline(true)
    const goOnline = () => setIsInspectionOffline(false)
    window.addEventListener('offline', goOffline)
    window.addEventListener('online', goOnline)
    return () => {
      window.removeEventListener('offline', goOffline)
      window.removeEventListener('online', goOnline)
    }
  }, [])
  const [randomInspectionSubmitting, setRandomInspectionSubmitting] = useState(false)
  const [randomInspectionError, setRandomInspectionError] = useState('')
  const [randomInspectionHasGeneralIssue, setRandomInspectionHasGeneralIssue] = useState(false)
  const [randomInspectionGeneralNote, setRandomInspectionGeneralNote] = useState('')
  const [randomInspectionSearch, setRandomInspectionSearch] = useState('')
  // Sincronizacion del borrador entre dispositivos (misma cuenta en la compu
  // y en la tablet): version del servidor que tiene este dispositivo, que
  // productos cambiaron aca y todavia no se guardaron, y una cola para que
  // los guardados de este mismo dispositivo no se pisen entre si.
  const randomInspectionVersionRef = useRef(null)
  const randomInspectionLocationsSignatureRef = useRef('')
  const randomInspectionDirtyItemsRef = useRef(new Map())
  const randomInspectionMetaDirtyRef = useRef(false)
  const randomInspectionSaveQueueRef = useRef(Promise.resolve())
  const randomInspectionSaveTimerRef = useRef(null)
  const randomInspectionRowsRef = useRef([])
  const randomInspectionMetaRef = useRef({})
  const randomInspectionLastSentMetaRef = useRef('')
  const randomInspectionActiveIdRef = useRef('')
  const randomInspectionSubmittingRef = useRef(false)
  const randomInspectionEditSeqRef = useRef(0)
  const [activeReceiveLocationDropdown, setActiveReceiveLocationDropdown] = useState({
    productId: '',
    field: '',
  })
  const [receiveLocationPanelRect, setReceiveLocationPanelRect] = useState(null)
  const receiveLocationPortalPanelRef = useRef(null)
  const [editingRejectedTransferSolicitudIds, setEditingRejectedTransferSolicitudIds] = useState(
    () => new Set()
  )
  const [clockTick, setClockTick] = useState(() => Date.now())
  const [focusReminderId, setFocusReminderId] = useState('')
  const [urgentVisualProgressById, setUrgentVisualProgressById] = useState({})
  const urgentVisualReminderIdsRef = useRef(new Set())
  const hasUrgenteActiveRef = useRef(false)
  const wasTransferSendModalOpenRef = useRef(false)

  const currentUserIds = useMemo(() => buildUserIdSet(user), [user])
  const currentUserIdValues = useMemo(() => Array.from(currentUserIds), [currentUserIds])
  const currentPrimaryUserId = currentUserIdValues[0] || ''
  const currentUserName = useMemo(() => formatCurrentUserName(user), [user])
  const isAdministrator = useMemo(
    () => Boolean(
      user?.is_superuser ||
        user?.is_staff ||
        user?.es_administrador ||
        normalizeString(user?.rol) === 'administrador'
    ),
    [user]
  )
  const suppressAdminAlerts = isAdministrator
  const allowVisualUrgentShield = allowUrgentShield && !suppressAdminAlerts
  const hasPendingShipments = pendingShipments.length > 0
  const currentUserModuleScopes = useMemo(
    () => normalizeModuleScopes(user?.sucursales_por_modulo),
    [user?.sucursales_por_modulo]
  )
  const currentUserModuleScopeActions = useMemo(
    () => normalizeModuleScopeActions(user?.sucursales_por_modulo),
    [user?.sucursales_por_modulo]
  )
  const canDecideTransferRequest = useMemo(() => {
    if (user?.is_staff || user?.is_superuser) return true
    const permissions = Array.isArray(user?.permisos) ? user.permisos : []
    const salidasPermission = permissions.find(
      (permission) => String(permission?.modulo || '').trim().toLowerCase() === 'movimientos_salidas'
    )
    if (salidasPermission?.puede_crear || salidasPermission?.puede_actualizar) return true
    return hasAnyModuleScopeAccess(currentUserModuleScopeActions, 'movimientos_salidas')
  }, [currentUserModuleScopeActions, user])
  const canReceiveTransferRequest = useMemo(() => {
    if (user?.is_staff || user?.is_superuser) return true
    const permissions = Array.isArray(user?.permisos) ? user.permisos : []
    const entradasPermission = permissions.find(
      (permission) => String(permission?.modulo || '').trim().toLowerCase() === 'movimientos_entradas'
    )
    if (entradasPermission?.puede_crear || entradasPermission?.puede_actualizar) return true
    return hasAnyModuleScopeAccess(currentUserModuleScopeActions, 'movimientos_entradas')
  }, [currentUserModuleScopeActions, user])
  const canViewInTransitShipments = canReceiveTransferRequest
  const currentReceiveBranchIds = useMemo(() => {
    if (user?.is_staff || user?.is_superuser) return []

    const branchIds = new Set()
    const branchActions = currentUserModuleScopeActions?.movimientos_entradas
    if (branchActions && typeof branchActions === 'object') {
      Object.entries(branchActions).forEach(([branchId, actions]) => {
        if (actions?.puede_crear || actions?.puede_actualizar || actions?.puede_leer) {
          const normalizedBranchId = normalizeId(branchId)
          if (normalizedBranchId) branchIds.add(normalizedBranchId)
        }
      })
    }

    const scopedBranchIds = currentUserModuleScopes?.movimientos_entradas
    if (Array.isArray(scopedBranchIds)) {
      scopedBranchIds.forEach((branchId) => {
        const normalizedBranchId = normalizeId(branchId)
        if (normalizedBranchId) branchIds.add(normalizedBranchId)
      })
    }

    if (!branchIds.size) {
      ;(Array.isArray(user?.sucursales) ? user.sucursales : []).forEach((branch) => {
        const normalizedBranchId = normalizeId(branch?.id)
        if (normalizedBranchId) branchIds.add(normalizedBranchId)
      })
    }

    return Array.from(branchIds)
  }, [currentUserModuleScopeActions, currentUserModuleScopes, user])
  const currentReceiveBranchIdSet = useMemo(
    () => new Set(currentReceiveBranchIds),
    [currentReceiveBranchIds]
  )
  const shouldIncludeInTransitShipment = useCallback((shipment) => {
    if (user?.is_staff || user?.is_superuser) return true
    if (!currentReceiveBranchIdSet.size) return true

    const destinationBranchId = normalizeId(shipment?.sucursal_solicitante_id)
    if (!destinationBranchId) return false
    return currentReceiveBranchIdSet.has(destinationBranchId)
  }, [currentReceiveBranchIdSet, user])

  const showErrorToast = useCallback((message) => {
    if (!message) return
    toast.current?.show({
      severity: 'error',
      summary: 'Error',
      detail: message,
      life: 3400,
    })
  }, [])

  const fetchTransferSolicitudDetail = useCallback(
    async (solicitudId) => {
      const normalizedId = normalizeId(solicitudId)
      if (!token || !normalizedId) return null

      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(normalizedId)}/`,
        {},
        token
      )
      if (!response.ok) return null

      const payload = await response.json().catch(() => ({}))
      return payload && typeof payload === 'object' ? payload : null
    },
    [token]
  )

  const fetchPendingTransferShipments = useCallback(async ({ silent = false } = {}) => {
    if (!token || !canDecideTransferRequest) {
      setPendingShipments([])
      return []
    }

    if (pendingShipmentsPollInFlightRef.current) return []
    pendingShipmentsPollInFlightRef.current = true
    if (!silent) setPendingShipmentsLoading(true)
    try {
      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/?estado=aprobada&page_size=200`,
        {},
        token
      )
      if (!response.ok) {
        throw new Error('No se pudieron cargar los envíos pendientes.')
      }

      const payload = await response.json().catch(() => ({}))
      const rows = parseApiList(payload)
        .filter(
          (solicitud) => !solicitud?.movimiento_salida_id && !solicitud?.movimiento_entrada_id
        )
        .sort((a, b) => {
          const dateA = Date.parse(String(a?.fecha || ''))
          const dateB = Date.parse(String(b?.fecha || ''))
          if (Number.isFinite(dateA) && Number.isFinite(dateB) && dateA !== dateB) {
            return dateB - dateA
          }
          return Number(b?.id || 0) - Number(a?.id || 0)
        })

      setPendingShipments(rows)
      return rows
    } catch (error) {
      if (!silent) {
        setPendingShipments([])
      }
      if (!silent) {
        showErrorToast(error?.message || 'No se pudieron cargar los envíos pendientes.')
      }
      return []
    } finally {
      pendingShipmentsPollInFlightRef.current = false
      if (!silent) setPendingShipmentsLoading(false)
    }
  }, [canDecideTransferRequest, showErrorToast, token])

  const fetchInTransitTransferShipments = useCallback(async ({ silent = false, force = false } = {}) => {
    if (!token || !canViewInTransitShipments) {
      setInTransitShipments([])
      return []
    }

    // `force` (tras cerrar una recepcion): no se salta aunque haya otra
    // consulta en curso; esa otra empezo antes del cierre y su respuesta
    // vieja se descarta para que el envio no reaparezca en la lista.
    if (inTransitShipmentsPollInFlightRef.current && !force) return []
    inTransitShipmentsPollInFlightRef.current = true
    const requestSeq = ++inTransitShipmentsRequestSeqRef.current
    const isStale = () => requestSeq !== inTransitShipmentsRequestSeqRef.current
    if (!silent) setInTransitShipmentsLoading(true)

    try {
      const [trasladoResponse, importacionResponse] = await Promise.all([
        authFetch(`${API_URL}/movimientos/movimiento_inventario/envios-en-camino/?page_size=200`, {}, token),
        authFetch(`${API_URL}/importaciones/importaciones/envios-pendientes/?page_size=200`, {}, token),
      ])

      if (!trasladoResponse.ok) {
        throw new Error('No se pudieron cargar los envíos en camino.')
      }

      const trasladoPayload = await trasladoResponse.json().catch(() => ({}))
      const trasladoRows = parseApiList(trasladoPayload).filter((s) => shouldIncludeInTransitShipment(s))

      const importacionRows = importacionResponse.ok
        ? parseApiList(await importacionResponse.json().catch(() => ({}))).filter(
            (s) => shouldIncludeInTransitShipment(s)
          )
        : []

      const rows = [...trasladoRows, ...importacionRows].sort((a, b) => {
        const dateA = parseEntityTimestamp(a?.fecha, a?.created_at, a?.updated_at)
        const dateB = parseEntityTimestamp(b?.fecha, b?.created_at, b?.updated_at)
        if (Number.isFinite(dateA) && Number.isFinite(dateB) && dateA !== dateB) {
          return dateB - dateA
        }
        return Number(b?.id || 0) - Number(a?.id || 0)
      })
      if (isStale()) return rows
      setInTransitShipments(rows)
      setInTransitShipmentsFromServer(true)
      return rows
    } catch (error) {
      if (isStale()) return []
      if (!silent) setInTransitShipments([])
      if (!silent) {
        showErrorToast(error?.message || 'No se pudieron cargar los envíos en camino.')
      }
      return []
    } finally {
      if (!isStale()) inTransitShipmentsPollInFlightRef.current = false
      if (!silent) setInTransitShipmentsLoading(false)
    }
  }, [canViewInTransitShipments, showErrorToast, shouldIncludeInTransitShipment, token])

  const fetchUnreadSolicitudesWeb = useCallback(async ({ silent = false } = {}) => {
    if (!token || !isAdministrator) {
      setUnreadSolicitudesWeb([])
      return []
    }

    if (solicitudWebPollInFlightRef.current) return []
    solicitudWebPollInFlightRef.current = true
    try {
      const response = await authFetch(
        `${API_URL}/contacto-web/solicitudes/?leido=false&page_size=200`,
        {},
        token
      )
      if (!response.ok) throw new Error('No se pudieron cargar las solicitudes web.')
      const payload = await response.json().catch(() => ({}))
      const rows = parseApiList(payload)
      setUnreadSolicitudesWeb(rows)
      return rows
    } catch {
      if (!silent) setUnreadSolicitudesWeb([])
      return []
    } finally {
      solicitudWebPollInFlightRef.current = false
    }
  }, [isAdministrator, token])

  const fetchPreferredReceiveSubdivisions = useCallback(
    async ({ sucursalSolicitanteId, productIds }) => {
      const targetBranchId = normalizeId(sucursalSolicitanteId)
      const normalizedProductIds = Array.from(
        new Set(
          (Array.isArray(productIds) ? productIds : [])
            .map((productId) => normalizeId(productId))
            .filter(Boolean)
        )
      )
      if (!token || !targetBranchId || !normalizedProductIds.length) {
        return new Map()
      }

      const baseUrl = `${API_URL}/inventario/inventario/?producto_ids=${encodeURIComponent(
        normalizedProductIds.join(',')
      )}&page_size=500`
      const allowedProductIds = new Set(normalizedProductIds)
      const totalsByProduct = new Map()

      try {
        let nextUrl = baseUrl
        let safety = 0
        while (nextUrl && safety < 10) {
          safety += 1
          const response = await authFetch(nextUrl, {}, token)
          if (!response.ok) {
            return new Map()
          }

          const payload = await response.json().catch(() => ({}))
          const rows = Array.isArray(payload) ? payload : parseApiList(payload)
          rows.forEach((row) => {
            const productId = normalizeId(row?.producto_id || row?.producto?.id || '')
            if (!productId || !allowedProductIds.has(productId)) return

            const subdivisionId = normalizeId(row?.subdivision_id || row?.subdivision?.id || '')
            if (!subdivisionId) return

            const branchId = normalizeId(
              row?.subdivision?.division?.bodega?.sucursal?.id ||
                row?.subdivision?.division?.bodega?.sucursal_id ||
                ''
            )
            if (branchId !== targetBranchId) return

            const qty = toPositiveInt(row?.cantidad, 0)

            const productTotals = totalsByProduct.get(productId) || new Map()
            productTotals.set(subdivisionId, toPositiveInt(productTotals.get(subdivisionId), 0) + qty)
            totalsByProduct.set(productId, productTotals)
          })

          if (Array.isArray(payload)) break
          nextUrl = payload?.next || null
        }

        const preferredByProduct = new Map()
        totalsByProduct.forEach((subdivisionTotals, productId) => {
          let bestSubdivisionId = ''
          let bestQty = -1
          subdivisionTotals.forEach((qty, subdivisionId) => {
            const numericSubdivisionId = Number.parseInt(String(subdivisionId), 10)
            const numericBestSubdivisionId = Number.parseInt(String(bestSubdivisionId), 10)
            const shouldReplace =
              qty > bestQty ||
              (qty === bestQty &&
                Number.isFinite(numericSubdivisionId) &&
                Number.isFinite(numericBestSubdivisionId) &&
                numericSubdivisionId < numericBestSubdivisionId)
            if (shouldReplace) {
              bestSubdivisionId = subdivisionId
              bestQty = qty
            }
          })
          if (bestSubdivisionId) {
            preferredByProduct.set(productId, bestSubdivisionId)
          }
        })

        return preferredByProduct
      } catch {
        return new Map()
      }
    },
    [token]
  )

  const ensureAudioContext = useCallback(() => {
    if (typeof window === 'undefined') return null
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext
    if (!AudioContextCtor) return null
    if (!audioContextRef.current) {
      audioContextRef.current = new AudioContextCtor()
    }
    return audioContextRef.current
  }, [])

  const playNotificationTone = useCallback((options = {}) => {
    const forceForAdmin = Boolean(options?.forceForAdmin)
    if (suppressAdminAlerts && !forceForAdmin) return
    const useUrgentTone = Boolean(options?.urgent)
    const audio = useUrgentTone
      ? (urgentNotificationAudioRef.current || notificationAudioRef.current)
      : notificationAudioRef.current
    if (audio) {
      try {
        audio.currentTime = 0
        const playPromise = audio.play()
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(() => {})
        }
        return
      } catch {
        // Fallback below if audio playback fails.
      }
    }

    const context = ensureAudioContext()
    if (!context) return

    const play = () => {
      try {
        const now = context.currentTime
        const gain = context.createGain()
        const oscillator = context.createOscillator()
        oscillator.type = 'sine'
        oscillator.frequency.setValueAtTime(932, now)

        gain.gain.setValueAtTime(0.0001, now)
        gain.gain.exponentialRampToValueAtTime(0.035, now + 0.02)
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24)

        oscillator.connect(gain)
        gain.connect(context.destination)
        oscillator.start(now)
        oscillator.stop(now + 0.25)
      } catch {
        // Ignore audio errors (browser policies/devices).
      }
    }

    if (context.state === 'suspended') {
      void context.resume().then(play).catch(() => {})
      return
    }
    play()
  }, [ensureAudioContext, suppressAdminAlerts])

  const pushSystemTransferNotification = useCallback((notificationDetail) => {
    if (suppressAdminAlerts) return
    const notificationType = normalizeReminderContextType(notificationDetail?.type)
    if (!notificationType) return

    const reminderIds = Array.isArray(notificationDetail?.reminderIds)
      ? notificationDetail.reminderIds.filter(Boolean)
      : []
    const count = Math.max(1, reminderIds.length || Number(notificationDetail?.count) || 0)

    let title = ''
    let body = ''
    if (notificationType === 'solicitud_traslado_pendiente') {
      title = count > 1 ? `Tienes ${count} solicitudes de traslado pendientes.` : 'Tienes una solicitud de traslado pendiente.'
      body = 'Revisa Recordatorios para aceptar o rechazar.'
    } else if (notificationType === 'solicitud_traslado_envio_pendiente') {
      title = count > 1 ? `Tienes ${count} envíos pendientes por despachar.` : 'Tienes un envío pendiente por despachar.'
      body = 'Abre Envíos pendientes para continuar.'
    } else if (notificationType === 'solicitud_traslado_resuelta') {
      title = count > 1 ? `Tienes ${count} novedades de traslados.` : 'Tienes una novedad de traslado.'
      body = 'Revisa Recordatorios para ver el último avance.'
    } else {
      return
    }

    void showSystemNotification({
      title,
      body,
      tag: `inventario-${notificationType}`,
      target: notificationType === 'solicitud_traslado_envio_pendiente'
        ? { kind: 'envios' }
        : { kind: 'recordatorio', id: reminderIds[0] || '' },
      requireInteraction: true,
    })
  }, [suppressAdminAlerts])

  const playInitialPendingToneIfNeeded = useCallback(
    (ids, notificationDetail, options = {}) => {
      const allowAdminTone = Boolean(options?.allowAdminTone)
      if (suppressAdminAlerts && !allowAdminTone) return
      if (didPlayInitialPendingToneRef.current) return
      const normalizedIds = Array.from(ids || []).map((id) => normalizeId(id)).filter(Boolean)
      if (!normalizedIds.length) return

      didPlayInitialPendingToneRef.current = true
      playNotificationTone({ forceForAdmin: allowAdminTone })
      if (notificationDetail?.type) {
        const nextDetail = {
          ...notificationDetail,
          reminderIds: normalizedIds,
        }
        emitTransferReminderNotification({
          ...nextDetail,
        })
        pushSystemTransferNotification(nextDetail)
      }
    },
    [playNotificationTone, pushSystemTransferNotification, suppressAdminAlerts]
  )

  const pendingRemindersForCurrentUser = useMemo(
    () => reminders.filter((reminder) => {
      if (!isReminderPendingForCurrentUser(reminder, currentUserIds)) return false
      if (isSpecialTransferDecisionReminder(reminder) && isReminderCreatedByCurrentUser(reminder, currentUserIds, currentUserName)) return false
      return true
    }),
    [reminders, currentUserIds, currentUserName]
  )

  const fallbackInTransitShipments = useMemo(() => {
    if (inTransitShipmentsFromServer) return []
    const existingShipmentIds = new Set(
      (Array.isArray(inTransitShipments) ? inTransitShipments : [])
        .map((shipment) => normalizeId(shipment?.id))
        .filter(Boolean)
    )

    return reminders
      .filter((reminder) => isReminderForCurrentUser(reminder, currentUserIds))
      .filter((reminder) => normalizeReminderContextType(reminder?.context?.type) === 'solicitud_traslado')
      .filter((reminder) => !isSpecialTransferDecisionReminder(reminder))
      .filter((reminder) => getReminderDecisionStatus(reminder) === 'enviado')
      .filter(() => canViewInTransitShipments)
      .filter((reminder) => {
        const solicitudId = normalizeId(reminder?.context?.id)
        return Boolean(solicitudId) && !existingShipmentIds.has(solicitudId)
      })
      .filter((reminder) => {
        const sucursalSolicitanteId = normalizeId(reminder?.context?.sucursal_solicitante_id)
        if (!sucursalSolicitanteId) return false
        return currentReceiveBranchIdSet.has(sucursalSolicitanteId)
      })
      .map((reminder) => {
        const solicitudId = normalizeId(reminder?.context?.id)
        const contextLabel = String(reminder?.context?.label || '').trim()
        const documentNumber = extractTransferDocumentNumber(contextLabel || reminder?.description || '')
        return {
          id: solicitudId,
          no_documento: documentNumber,
          fecha: String(reminder?.date || '').trim(),
          sucursal_solicitante: '',
          sucursal_proveedora: '',
          reminder,
          isReminderFallback: true,
          description: String(reminder?.description || '').trim(),
        }
      })
      .sort((a, b) => getReminderTimestamp(b?.reminder) - getReminderTimestamp(a?.reminder))
  }, [canViewInTransitShipments, currentReceiveBranchIdSet, currentUserIds, inTransitShipments, inTransitShipmentsFromServer, reminders, user])

  const visibleInTransitShipments = useMemo(
    () => [
      ...(Array.isArray(inTransitShipments) ? inTransitShipments : []),
      ...fallbackInTransitShipments,
    ],
    [fallbackInTransitShipments, inTransitShipments]
  )

  const hasInTransitShipments = visibleInTransitShipments.length > 0
  const canOpenInTransitShipments = canViewInTransitShipments || fallbackInTransitShipments.length > 0

  const remindersTransferIssueResolutionBySolicitudId = useMemo(
    () => getResolvedTransferIssuesBySolicitudId(reminders),
    [reminders]
  )

  const remindersTransferLatestProgressBySolicitudId = useMemo(
    () => getTransferLatestProgressBySolicitudId(reminders),
    [reminders]
  )

  // A reminder only lights up the bell when it represents an unresolved action —
  // identical rule set to what colors a day red/yellow in the reminders timeline.
  const actionRequiredRemindersForCurrentUser = useMemo(
    () =>
      reminders.filter((reminder) => {
        if (!isReminderForCurrentUser(reminder, currentUserIds)) return false
        const severity = getReminderActionSeverity(reminder, {
          currentUserIdSet: currentUserIds,
          currentUserName,
          resolvedTransferIssuesBySolicitudId: remindersTransferIssueResolutionBySolicitudId,
          transferLatestProgressBySolicitudId: remindersTransferLatestProgressBySolicitudId,
        })
        return severity !== 'default'
      }),
    [
      reminders,
      currentUserIds,
      currentUserName,
      remindersTransferIssueResolutionBySolicitudId,
      remindersTransferLatestProgressBySolicitudId,
    ]
  )

  const hasPendingReminder = actionRequiredRemindersForCurrentUser.length > 0

  const generalPendingRemindersForCurrentUser = useMemo(
    () =>
      pendingRemindersForCurrentUser.filter((reminder) => {
        if (isRandomInspectionReminder(reminder)) return false
        if (isResolvedTransferResponseReminder(reminder)) return false
        if (isSpecialTransferDecisionReminder(reminder)) return false
        if (isImportacionEnviadoReminder(reminder)) return false
        return true
      }),
    [pendingRemindersForCurrentUser]
  )

  const pendingSpecialDecisionReminders = useMemo(
    () =>
      reminders
        .filter(
          (reminder) =>
            isSpecialTransferDecisionReminder(reminder) &&
            isReminderPendingForCurrentUser(reminder, currentUserIds)
        )
        .sort((a, b) => {
          const createdAtA = resolveReminderStateTimestamp(a)
          const createdAtB = resolveReminderStateTimestamp(b)
          if (Number.isFinite(createdAtA) && Number.isFinite(createdAtB) && createdAtA !== createdAtB) {
            return createdAtA - createdAtB
          }
          if (Number.isFinite(createdAtA) && !Number.isFinite(createdAtB)) return -1
          if (!Number.isFinite(createdAtA) && Number.isFinite(createdAtB)) return 1

          const deadlineA = getReminderDeadlineTimestamp(a)
          const deadlineB = getReminderDeadlineTimestamp(b)
          if (Number.isFinite(deadlineA) && Number.isFinite(deadlineB) && deadlineA !== deadlineB) {
            return deadlineA - deadlineB
          }
          if (Number.isFinite(deadlineA) && !Number.isFinite(deadlineB)) return -1
          if (!Number.isFinite(deadlineA) && Number.isFinite(deadlineB)) return 1

          return String(a?.id || '').localeCompare(String(b?.id || ''))
        }),
    [currentUserIds, reminders]
  )

	  useEffect(() => {
    if (typeof window === 'undefined') return undefined

    const unlockAudioAndNotifications = () => {
      const context = ensureAudioContext()
      if (context && context.state === 'suspended') {
        void context.resume().catch(() => {})
      }

      if (didRequestSystemNotificationPermissionRef.current) return
      didRequestSystemNotificationPermissionRef.current = true
      void requestSystemNotificationPermission({ prompt: true })
    }

    window.addEventListener('pointerdown', unlockAudioAndNotifications, { once: true })
    window.addEventListener('keydown', unlockAudioAndNotifications, { once: true })

    return () => {
      window.removeEventListener('pointerdown', unlockAudioAndNotifications)
      window.removeEventListener('keydown', unlockAudioAndNotifications)
    }
  }, [ensureAudioContext])

  useEffect(
    () => () => {
      const notificationAudio = notificationAudioRef.current
      notificationAudioRef.current = null
      if (notificationAudio) {
        try {
          notificationAudio.pause()
          notificationAudio.src = ''
        } catch {
          // Ignore cleanup errors.
        }
      }

      const urgentNotificationAudio = urgentNotificationAudioRef.current
      urgentNotificationAudioRef.current = null
      if (urgentNotificationAudio) {
        try {
          urgentNotificationAudio.pause()
          urgentNotificationAudio.src = ''
        } catch {
          // Ignore cleanup errors.
        }
      }

      const context = audioContextRef.current
      audioContextRef.current = null
      if (context && typeof context.close === 'function') {
        void context.close().catch(() => {})
      }
    },
    []
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const audio = new Audio(notificationAudioSrc)
    audio.preload = 'auto'
    audio.volume = 0.9
    notificationAudioRef.current = audio

    const urgentAudio = new Audio(urgentNotificationAudioSrc)
    urgentAudio.preload = 'auto'
    urgentAudio.volume = 0.9
    urgentNotificationAudioRef.current = urgentAudio
  }, [])

  useEffect(() => {
    urgentVisualReminderIdsRef.current = new Set()
    seenUrgentReminderIdsRef.current = new Set()
    didInitUrgentSnapshotRef.current = false
    seenGeneralPendingReminderIdsRef.current = new Set()
    didInitGeneralPendingSnapshotRef.current = false
    seenPendingShipmentUrgentIdsRef.current = new Set()
    didInitPendingShipmentUrgentSnapshotRef.current = false
    seenTransferResponseReminderIdsRef.current = new Set()
    didInitTransferResponseSnapshotRef.current = false
    seenSolicitudWebIdsRef.current = new Set()
    didInitSolicitudWebSnapshotRef.current = false
    lastSyncedSolicitudWebSignatureRef.current = ''
    didPlayInitialPendingToneRef.current = false
    setUrgentVisualProgressById({})
  }, [canDecideTransferRequest, token, currentPrimaryUserId, suppressAdminAlerts])

  useEffect(() => {
    if (!canDecideTransferRequest || !token) {
      setPendingShipments([])
      setPendingShipmentsLoading(false)
      setIsPendingShipmentsOpen(false)
      setOpeningPendingShipmentId('')
      return
    }
    void fetchPendingTransferShipments()
  }, [canDecideTransferRequest, fetchPendingTransferShipments, token])

  useEffect(() => {
    if (!token || !canOpenInTransitShipments) {
      setInTransitShipments([])
      setInTransitShipmentsLoading(false)
      setIsInTransitShipmentsOpen(false)
      setOpeningInTransitShipmentId('')
      return
    }
    if (!canViewInTransitShipments) {
      setInTransitShipments([])
      setInTransitShipmentsLoading(false)
      setOpeningInTransitShipmentId('')
      return
    }
    void fetchInTransitTransferShipments()
  }, [canOpenInTransitShipments, canViewInTransitShipments, fetchInTransitTransferShipments, token])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined

    const handleTransferSalidaModalState = (event) => {
      const isOpen = Boolean(event?.detail?.open)
      setIsTransferSendModalOpen(isOpen)
    }

    window.addEventListener(TRANSFER_SALIDA_MODAL_STATE_EVENT, handleTransferSalidaModalState)
    return () => {
      window.removeEventListener(TRANSFER_SALIDA_MODAL_STATE_EVENT, handleTransferSalidaModalState)
    }
  }, [])

  useEffect(() => {
    const wasOpen = wasTransferSendModalOpenRef.current
    wasTransferSendModalOpenRef.current = isTransferSendModalOpen
    if (!wasOpen || isTransferSendModalOpen) return
    if (!canDecideTransferRequest || !token) return
    void fetchPendingTransferShipments({ silent: true })
  }, [canDecideTransferRequest, fetchPendingTransferShipments, isTransferSendModalOpen, token])

  useEffect(() => {
    if (!token || !canViewInTransitShipments) return
    if (isReceiveShipmentModalOpen) return
    void fetchInTransitTransferShipments({ silent: true })
  }, [canViewInTransitShipments, fetchInTransitTransferShipments, isReceiveShipmentModalOpen, token])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    if (!token || !canDecideTransferRequest) return undefined

    let cancelled = false

    const syncPendingShipments = async () => {
      if (cancelled || isDocumentHidden()) return
      await fetchPendingTransferShipments({ silent: true })
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void syncPendingShipments()
    }

    const handleFocus = () => {
      void syncPendingShipments()
    }

    void syncPendingShipments()
    const intervalId = window.setInterval(syncPendingShipments, SHIPMENTS_POLL_MS)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', handleFocus)

    return () => {
      cancelled = true
      window.clearInterval(intervalId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleFocus)
    }
  }, [canDecideTransferRequest, fetchPendingTransferShipments, token])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    if (!token || !canViewInTransitShipments) return undefined

    let cancelled = false

    const syncInTransitShipments = async () => {
      if (cancelled || isDocumentHidden()) return
      await fetchInTransitTransferShipments({ silent: true })
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void syncInTransitShipments()
    }

    const handleFocus = () => {
      void syncInTransitShipments()
    }

    void syncInTransitShipments()
    const intervalId = window.setInterval(syncInTransitShipments, SHIPMENTS_POLL_MS)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', handleFocus)

    return () => {
      cancelled = true
      window.clearInterval(intervalId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleFocus)
    }
  }, [canViewInTransitShipments, fetchInTransitTransferShipments, token])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    if (!token || !isAdministrator) {
      setUnreadSolicitudesWeb([])
      return undefined
    }

    let cancelled = false

    const syncSolicitudesWeb = async () => {
      if (cancelled) return
      await fetchUnreadSolicitudesWeb({ silent: true })
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void syncSolicitudesWeb()
    }

    const handleFocus = () => {
      void syncSolicitudesWeb()
    }

    void fetchUnreadSolicitudesWeb()
    const intervalId = window.setInterval(syncSolicitudesWeb, SOLICITUD_WEB_POLL_MS)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', handleFocus)

    return () => {
      cancelled = true
      window.clearInterval(intervalId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleFocus)
    }
  }, [fetchUnreadSolicitudesWeb, isAdministrator, token])

  useEffect(() => {
    if (hasPendingShipments) return
    setIsPendingShipmentsOpen(false)
  }, [hasPendingShipments])

  useEffect(() => {
    if (hasInTransitShipments) return
    setIsInTransitShipmentsOpen(false)
  }, [hasInTransitShipments])

  useEffect(() => {
    if (!isPendingShipmentsOpen) return undefined

    const handleClickOutside = (event) => {
      if (pendingShipmentsRef.current?.contains(event.target)) return
      setIsPendingShipmentsOpen(false)
    }

    const handleEscape = (event) => {
      if (event.key !== 'Escape') return
      setIsPendingShipmentsOpen(false)
    }

    document.addEventListener('mousedown', handleClickOutside, true)
    document.addEventListener('touchstart', handleClickOutside, { passive: true })
    window.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside, true)
      document.removeEventListener('touchstart', handleClickOutside)
      window.removeEventListener('keydown', handleEscape)
    }
  }, [isPendingShipmentsOpen])

  useEffect(() => {
    if (!isInTransitShipmentsOpen) return undefined

    const handleClickOutside = (event) => {
      if (inTransitShipmentsRef.current?.contains(event.target)) return
      setIsInTransitShipmentsOpen(false)
    }

    const handleEscape = (event) => {
      if (event.key !== 'Escape') return
      setIsInTransitShipmentsOpen(false)
    }

    document.addEventListener('mousedown', handleClickOutside, true)
    document.addEventListener('touchstart', handleClickOutside, { passive: true })
    window.addEventListener('keydown', handleEscape)

    return () => {
      document.removeEventListener('mousedown', handleClickOutside, true)
      document.removeEventListener('touchstart', handleClickOutside)
      window.removeEventListener('keydown', handleEscape)
    }
  }, [isInTransitShipmentsOpen])

  const eligibleUrgentDecisionReminders = useMemo(() => {
    if (!allowVisualUrgentShield || !canDecideTransferRequest) return []
    return pendingSpecialDecisionReminders.filter((reminder) => {
      const contextType = normalizeReminderContextType(reminder?.context?.type)
      if (contextType !== 'solicitud_traslado') return false
      if (isReminderCreatedByCurrentUser(reminder, currentUserIds, currentUserName)) return false
      const latestStage = String(getLatestTransferHistoryEntry(reminder)?.stage || '').toLowerCase()
      if (latestStage === 'completo' || latestStage === 'incompleto' || latestStage === 'recibido') return false
      return isTransferDecisionAllowedForUser(reminder, currentUserIds)
    })
  }, [
    allowVisualUrgentShield,
    canDecideTransferRequest,
    currentUserIds,
    currentUserName,
    pendingSpecialDecisionReminders,
  ])

  const pendingShipmentUrgentTargets = useMemo(() => {
    if (!allowVisualUrgentShield || !canDecideTransferRequest || !hasPendingShipments || isTransferSendModalOpen) return []

    return (Array.isArray(pendingShipments) ? pendingShipments : [])
      .map((solicitud) => {
        const solicitudId = normalizeId(solicitud?.id)
        if (!solicitudId) return null
        const snapshotKey = getPendingShipmentUrgentSnapshotKey(solicitud)

        return {
          id: snapshotKey || `pending-shipment-${solicitudId}`,
          kind: 'pending_shipment',
          anchor: 'pending_shipments',
          message: URGENT_SHIPMENT_MESSAGE,
          priorityTimestamp: resolvePendingShipmentStateTimestamp(solicitud),
          solicitudId,
          solicitud,
        }
      })
      .filter(Boolean)
      .sort((a, b) => {
        const timeA = Number(a?.priorityTimestamp)
        const timeB = Number(b?.priorityTimestamp)
        if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
          return timeA - timeB
        }
        if (Number.isFinite(timeA) && !Number.isFinite(timeB)) return -1
        if (!Number.isFinite(timeA) && Number.isFinite(timeB)) return 1
        return String(a?.solicitudId || '').localeCompare(String(b?.solicitudId || ''))
      })
  }, [allowVisualUrgentShield, canDecideTransferRequest, hasPendingShipments, isTransferSendModalOpen, pendingShipments])

  const urgentDecisionTargets = useMemo(
    () =>
      eligibleUrgentDecisionReminders
        .map((reminder) => {
          const reminderId = normalizeId(reminder?.id)
          if (!reminderId) return null

          const date = String(reminder?.date || '').trim()
          const time = String(reminder?.time || '').trim()
          const dateTimeCandidate = date ? `${date}T${time || '00:00'}:00` : ''
          const targetId = getReminderUrgentSnapshotKey(reminder, 'decision')

          return {
            id: targetId || reminderId,
            reminderId,
            kind: 'decision',
            anchor: 'top_right',
            message: Boolean(reminder?.context?.urgente) ? URGENT_URGENTE_DECISION_MESSAGE : URGENT_DECISION_MESSAGE,
            priorityTimestamp: resolveReminderStateTimestamp(reminder) || parseEntityTimestamp(dateTimeCandidate),
            isUrgente: Boolean(reminder?.context?.urgente),
            reminder,
          }
        })
        .filter(Boolean),
    [eligibleUrgentDecisionReminders]
  )

  useEffect(() => {
    const nextIds = new Set(
      generalPendingRemindersForCurrentUser
        .map((reminder) => normalizeId(reminder?.id))
        .filter(Boolean)
    )

    if (!didInitGeneralPendingSnapshotRef.current) {
      seenGeneralPendingReminderIdsRef.current = nextIds
      didInitGeneralPendingSnapshotRef.current = true
      return
    }

    const seenIds = seenGeneralPendingReminderIdsRef.current
    const hasNewReminder = Array.from(nextIds).some((id) => !seenIds.has(id))
    seenGeneralPendingReminderIdsRef.current = nextIds

    if (hasNewReminder) {
      playNotificationTone({ forceForAdmin: true })
    }
  }, [generalPendingRemindersForCurrentUser, playNotificationTone])

  useEffect(() => {
    const nextPendingReminderIds = eligibleUrgentDecisionReminders
      .map((reminder) => normalizeId(reminder?.id))
      .filter(Boolean)
    const nextSnapshotKeys = new Set(
      eligibleUrgentDecisionReminders
        .map((reminder) => getTransferReminderPendingSnapshotKey(reminder))
        .filter(Boolean)
    )

    if (!didInitUrgentSnapshotRef.current) {
      seenUrgentReminderIdsRef.current = nextSnapshotKeys
      didInitUrgentSnapshotRef.current = true
      playInitialPendingToneIfNeeded(nextPendingReminderIds, {
        type: 'solicitud_traslado_pendiente',
      }, { allowAdminTone: true })
      return
    }

    const seenIds = seenUrgentReminderIdsRef.current
    const newReminderIds = []
    let hasNewUrgente = false
    nextSnapshotKeys.forEach((snapshotKey) => {
      if (seenIds.has(snapshotKey)) return
      const reminderId = normalizeId(String(snapshotKey).split(':')[0])
      if (reminderId) newReminderIds.push(reminderId)
      const matchingReminder = eligibleUrgentDecisionReminders.find(
        (reminder) => getTransferReminderPendingSnapshotKey(reminder) === snapshotKey
      )
      if (matchingReminder?.context?.urgente) hasNewUrgente = true
    })
    seenUrgentReminderIdsRef.current = nextSnapshotKeys

    if (newReminderIds.length) {
      playNotificationTone({ forceForAdmin: true, urgent: hasNewUrgente })
      const notificationDetail = {
        type: 'solicitud_traslado_pendiente',
        reminderIds: newReminderIds,
      }
      emitTransferReminderNotification(notificationDetail)
      pushSystemTransferNotification(notificationDetail)
    }
  }, [
    eligibleUrgentDecisionReminders,
    playInitialPendingToneIfNeeded,
    playNotificationTone,
    pushSystemTransferNotification,
  ])

  const randomInspectionReminders = useMemo(
    () =>
      reminders.filter(
        (reminder) =>
          isRandomInspectionReminder(reminder) &&
          isReminderPendingForCurrentUser(reminder, currentUserIds)
      ),
    [currentUserIds, reminders]
  )

  useEffect(() => {
    const nextIds = new Set(
      randomInspectionReminders
        .map((reminder) => normalizeId(reminder?.id))
        .filter(Boolean)
    )

    if (!didInitRandomInspectionSnapshotRef.current) {
      seenRandomInspectionReminderIdsRef.current = nextIds
      didInitRandomInspectionSnapshotRef.current = true
      playInitialPendingToneIfNeeded(nextIds, {
        type: 'inspeccion_aleatoria_diaria',
      }, { allowAdminTone: true })
      return
    }

    const seenIds = seenRandomInspectionReminderIdsRef.current
    const newReminderIds = []
    nextIds.forEach((id) => {
      if (!seenIds.has(id)) newReminderIds.push(id)
    })
    seenRandomInspectionReminderIdsRef.current = nextIds

    if (newReminderIds.length) {
      playNotificationTone({ forceForAdmin: true })
      void showSystemNotification({
        title: 'Tienes una inspección aleatoria pendiente',
        body: `Revisa ${newReminderIds.length} recordatorio(s) de inspección.`,
        tag: 'inventario-inspeccion-aleatoria',
        target: { kind: 'inspeccion', id: newReminderIds[0] },
        requireInteraction: true,
      })
    }
  }, [randomInspectionReminders, playInitialPendingToneIfNeeded, playNotificationTone])

  useEffect(() => {
    const nextIds = new Set(
      pendingShipmentUrgentTargets
        .map((target) => normalizeId(target?.id))
        .filter(Boolean)
    )

    if (!didInitPendingShipmentUrgentSnapshotRef.current) {
      seenPendingShipmentUrgentIdsRef.current = nextIds
      didInitPendingShipmentUrgentSnapshotRef.current = true
      playInitialPendingToneIfNeeded(nextIds, {
        type: 'solicitud_traslado_envio_pendiente',
      })
      return
    }

    const seenIds = seenPendingShipmentUrgentIdsRef.current
    const newPendingShipmentIds = []
    nextIds.forEach((id) => {
      if (!seenIds.has(id)) newPendingShipmentIds.push(id)
    })
    seenPendingShipmentUrgentIdsRef.current = nextIds

    if (newPendingShipmentIds.length) {
      playNotificationTone()
      const notificationDetail = {
        type: 'solicitud_traslado_envio_pendiente',
        reminderIds: newPendingShipmentIds,
      }
      emitTransferReminderNotification(notificationDetail)
      pushSystemTransferNotification(notificationDetail)
    }
  }, [
    pendingShipmentUrgentTargets,
    playInitialPendingToneIfNeeded,
    playNotificationTone,
    pushSystemTransferNotification,
  ])

  useEffect(() => {
    unreadSolicitudesWebRef.current = unreadSolicitudesWeb
  }, [unreadSolicitudesWeb])

  useEffect(() => {
    const nextIds = new Set(
      unreadSolicitudesWeb.map((row) => normalizeId(row?.id)).filter(Boolean)
    )

    if (!didInitSolicitudWebSnapshotRef.current) {
      seenSolicitudWebIdsRef.current = nextIds
      didInitSolicitudWebSnapshotRef.current = true
      playInitialPendingToneIfNeeded(nextIds, {
        type: 'solicitud_web_no_leida',
      }, { allowAdminTone: true })
    } else {
      const seenIds = seenSolicitudWebIdsRef.current
      const newIds = []
      nextIds.forEach((id) => {
        if (!seenIds.has(id)) newIds.push(id)
      })
      seenSolicitudWebIdsRef.current = nextIds

      if (newIds.length) {
        playNotificationTone({ forceForAdmin: true })
        void showSystemNotification({
          title: newIds.length > 1
            ? `Tienes ${newIds.length} solicitudes nuevas del sitio web.`
            : 'Tienes una solicitud nueva del sitio web.',
          body: 'Revisa el formulario de contacto en Configuración.',
          tag: 'inventario-solicitud-web',
          target: { kind: 'solicitud_web', id: newIds[0] },
          requireInteraction: true,
        })
      }
    }

    // Ademas del sonido/badge, refleja estas solicitudes como tarjetas reales
    // dentro del popup de Recordatorios — solo cuando el conjunto de ids
    // realmente cambio, para no forzar un PUT al backend en cada poll.
    const signature = Array.from(nextIds).sort().join(',')
    if (signature !== lastSyncedSolicitudWebSignatureRef.current) {
      lastSyncedSolicitudWebSignatureRef.current = signature
      setReminders((prev) => {
        const source = Array.isArray(prev) ? prev : []
        const next = syncSolicitudWebReminders(source, unreadSolicitudesWeb, user)
        const normalized = writeRemindersToStorage(next)
        emitRemindersSync()
        return normalized
      })
    }
  }, [unreadSolicitudesWeb, playInitialPendingToneIfNeeded, playNotificationTone, user])

  const pendingTransferResponseReminders = useMemo(
    () =>
      reminders.filter((reminder) => {
        if (!isResolvedTransferResponseReminder(reminder)) return false
        if (!isReminderForCurrentUser(reminder, currentUserIds)) return false
        return !reminderCompletedByIds(reminder).some((id) => currentUserIds.has(id))
      }),
    [currentUserIds, reminders]
  )

  const pendingRejectedTransferCorrectionReminders = useMemo(
    () =>
      pendingTransferResponseReminders.filter(
        (reminder) =>
          getReminderDecisionStatus(reminder) === 'rechazada' &&
          isReminderCreatedByCurrentUser(reminder, currentUserIds, currentUserName) &&
          !editingRejectedTransferSolicitudIds.has(normalizeId(reminder?.context?.id))
      ),
    [currentUserIds, currentUserName, editingRejectedTransferSolicitudIds, pendingTransferResponseReminders]
  )

  useEffect(() => {
    if (typeof window === 'undefined') return undefined

    const handleRejectedTransferEditing = (event) => {
      const solicitudId = normalizeId(event?.detail?.solicitudId)
      if (!solicitudId) return

      setEditingRejectedTransferSolicitudIds((prev) => {
        const next = new Set(prev)
        if (event?.detail?.active) next.add(solicitudId)
        else next.delete(solicitudId)
        return next
      })
    }

    window.addEventListener(REJECTED_TRANSFER_EDITING_EVENT, handleRejectedTransferEditing)
    return () => {
      window.removeEventListener(REJECTED_TRANSFER_EDITING_EVENT, handleRejectedTransferEditing)
    }
  }, [])

  useEffect(() => {
    const responseSnapshots = pendingTransferResponseReminders
      .map((reminder) => ({
        reminderId: normalizeId(reminder?.id),
        snapshotKey: getTransferReminderPendingSnapshotKey(reminder) || normalizeId(reminder?.id),
        reminder,
      }))
      .filter((item) => item.reminderId && item.snapshotKey)
    const nextReminderIds = responseSnapshots.map((item) => item.reminderId)
    const nextIds = new Set(responseSnapshots.map((item) => item.snapshotKey))

	    if (!didInitTransferResponseSnapshotRef.current) {
	      seenTransferResponseReminderIdsRef.current = nextIds
	      didInitTransferResponseSnapshotRef.current = true
	      playInitialPendingToneIfNeeded(nextReminderIds, {
	        type: 'solicitud_traslado_resuelta',
	      }, { allowAdminTone: true })
	      return
	    }

    const seenIds = seenTransferResponseReminderIdsRef.current
    const nextReminderIdsSet = new Set()
    let hasNewUrgente = false
    responseSnapshots.forEach(({ reminderId, snapshotKey, reminder }) => {
      if (seenIds.has(snapshotKey)) return
      nextReminderIdsSet.add(reminderId)
      if (reminder?.context?.urgente && getReminderDecisionStatus(reminder) === 'rechazada') {
        hasNewUrgente = true
      }
    })
    seenTransferResponseReminderIdsRef.current = nextIds
    const newReminderIds = Array.from(nextReminderIdsSet)

	    if (newReminderIds.length) {
	      playNotificationTone({ forceForAdmin: true, urgent: hasNewUrgente })
	      const notificationDetail = {
	        type: 'solicitud_traslado_resuelta',
	        reminderIds: newReminderIds,
      }
      emitTransferReminderNotification(notificationDetail)
      pushSystemTransferNotification(notificationDetail)
    }
  }, [
    pendingTransferResponseReminders,
    playInitialPendingToneIfNeeded,
    playNotificationTone,
    pushSystemTransferNotification,
  ])

  const urgentRejectedTransferTargets = useMemo(
    () =>
      !allowUrgentShield
        ? []
        : pendingRejectedTransferCorrectionReminders
            .map((reminder) => {
              const reminderId = normalizeId(reminder?.id)
              if (!reminderId) return null

              const date = String(reminder?.date || '').trim()
              const time = String(reminder?.time || '').trim()
              const dateTimeCandidate = date ? `${date}T${time || '00:00'}:00` : ''
              const targetId = getReminderUrgentSnapshotKey(reminder, 'rejected-transfer')
              const isUrgente = Boolean(reminder?.context?.urgente)

              return {
                id: targetId || `rejected-transfer-${reminderId}`,
                reminderId,
                kind: 'rejected_transfer',
                anchor: 'top_right',
                message: isUrgente ? URGENT_URGENTE_REJECTED_TRANSFER_MESSAGE : URGENT_REJECTED_TRANSFER_MESSAGE,
                priorityTimestamp: resolveReminderStateTimestamp(reminder) || parseEntityTimestamp(dateTimeCandidate),
                isUrgente,
                reminder,
              }
            })
            .filter(Boolean),
    [allowUrgentShield, pendingRejectedTransferCorrectionReminders]
  )

  const urgentShieldTargets = useMemo(() => {
    const merged = [...urgentRejectedTransferTargets, ...urgentDecisionTargets]
    return merged.sort((a, b) => {
      const timeA = Number(a?.priorityTimestamp)
      const timeB = Number(b?.priorityTimestamp)
      if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
        return timeA - timeB
      }
      if (Number.isFinite(timeA) && !Number.isFinite(timeB)) return -1
      if (!Number.isFinite(timeA) && Number.isFinite(timeB)) return 1
      return String(a?.id || '').localeCompare(String(b?.id || ''))
    })
  }, [urgentDecisionTargets, urgentRejectedTransferTargets])

  const urgentProgressById = useMemo(() => {
    const map = {}
    const now = Number(clockTick || Date.now())
    urgentShieldTargets.forEach((target) => {
      const targetId = normalizeId(target?.id)
      if (!targetId) return

      if (target?.kind === 'pending_shipment') {
        map[targetId] = resolveUrgentShipmentProgress(target?.solicitud, now)
        return
      }

      const windowMs = target?.isUrgente ? URGENT_URGENTE_NEAR_FULL_MS : URGENT_SHIELD_NEAR_FULL_MS
      map[targetId] = resolveUrgentDecisionProgress(target?.reminder, now, windowMs)
    })
    return map
  }, [clockTick, urgentShieldTargets])

  useEffect(() => {
    const nextIds = Object.keys(urgentProgressById)
    if (!nextIds.length) {
      urgentVisualReminderIdsRef.current = new Set()
      setUrgentVisualProgressById({})
      return undefined
    }

    const nextIdSet = new Set(nextIds)
    const previousIds = urgentVisualReminderIdsRef.current
    const newIds = nextIds.filter((id) => !previousIds.has(id))
    urgentVisualReminderIdsRef.current = nextIdSet

    setUrgentVisualProgressById((prev) => {
      const next = {}
      nextIds.forEach((id) => {
        if (newIds.includes(id)) {
          next[id] = 0
          return
        }
        const previous = Number(prev?.[id])
        next[id] = Number.isFinite(previous) ? previous : Number(urgentProgressById[id] || 0)
      })
      return next
    })

    if (newIds.length && typeof window !== 'undefined') {
      const frameId = window.requestAnimationFrame(() => {
        setUrgentVisualProgressById({ ...urgentProgressById })
      })
      return () => window.cancelAnimationFrame(frameId)
    }

    setUrgentVisualProgressById({ ...urgentProgressById })
    return undefined
  }, [urgentProgressById])

  const urgentShieldStyles = useMemo(() => {
    if (
      !urgentShieldTargets.length ||
      isReminderModalOpen ||
      isTransferSendModalOpen ||
      isReceiveShipmentModalOpen ||
      isRandomInspectionModalOpen ||
      typeof window === 'undefined'
    ) {
      return []
    }
    void clockTick
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const maxCanvasBase = Math.max(viewportWidth, viewportHeight) * 1.35
    const viewportLimit = Math.max(viewportWidth * 1.3, viewportHeight * 1.1)
    const maxCanvas = Math.min(maxCanvasBase, viewportLimit)
    const isMobileViewport = window.innerWidth <= 900
    const stackOffset = isMobileViewport
      ? URGENT_SHIELD_STACK_OFFSET_MOBILE
      : URGENT_SHIELD_STACK_OFFSET_DESKTOP
    const stackByAnchor = new Map()
    const urgenteStackByAnchor = new Map()
    const resolveAnchorCenter = (anchor) => {
      if (anchor === 'pending_shipments') {
        const rect = pendingShipmentsTriggerRef.current?.getBoundingClientRect()
        if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
          return {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          }
        }
      }
      if (anchor === 'top_left') {
        return { x: 0, y: 0 }
      }
      return {
        x: viewportWidth,
        y: 0,
      }
    }

    return urgentShieldTargets
      .map((target, index) => {
        const targetId = normalizeId(target?.id)
        if (!targetId) return null

        const anchor = String(target?.anchor || 'top_right')
        const isUrgente = Boolean(target?.isUrgente)
        const shadeMap = isUrgente ? urgenteStackByAnchor : stackByAnchor
        const anchorStackIndex = Number(shadeMap.get(anchor) || 0)
        shadeMap.set(anchor, anchorStackIndex + 1)
        const progress = clamp01(
          urgentVisualProgressById[targetId] ?? urgentProgressById[targetId]
        )
        const size = Math.max(44, Math.round(44 + maxCanvas * progress))
        const stackShade = Math.min(
          anchorStackIndex * URGENT_SHIELD_STACK_SHADE_STEP,
          URGENT_SHIELD_STACK_SHADE_MAX
        )
        const anchorCenter = resolveAnchorCenter(anchor)
        const centerX = anchorCenter.x
        const centerY = anchorCenter.y
        const urgentColor = isUrgente
          ? URGENT_URGENTE_SHIELD_COLOR
          : target?.kind === 'pending_shipment'
            ? URGENT_SHIPMENT_SHIELD_COLOR
            : target?.kind === 'rejected_transfer'
              ? URGENT_REJECTED_TRANSFER_SHIELD_COLOR
              : URGENT_DECISION_SHIELD_COLOR
        const zIndex = isUrgente
          ? String(1400 + Math.round(99 * (1 - progress)))
          : String(Math.round(1200 + 99 * (1 - progress)))

        return {
          id: targetId,
          reminderId: normalizeId(target?.reminderId),
          kind: target?.kind || 'decision',
          solicitudId: normalizeId(target?.solicitudId),
          message: String(target?.message || '').trim() || URGENT_DECISION_MESSAGE,
          target,
          progress,
          style: {
            width: `${size}px`,
            height: `${size}px`,
            left: `${centerX - size / 2}px`,
            top: `${centerY - size / 2}px`,
            '--urgency': String(progress.toFixed(3)),
            '--urgent-stack-shade': String(stackShade.toFixed(3)),
            '--urgent-color': urgentColor,
            zIndex,
          },
        }
      })
      .filter(Boolean)
  }, [
    clockTick,
    isReminderModalOpen,
    isRandomInspectionModalOpen,
    isReceiveShipmentModalOpen,
    isTransferSendModalOpen,
    urgentProgressById,
    urgentShieldTargets,
    urgentVisualProgressById,
  ])

  const activeUrgentShield = useMemo(() => {
    if (!urgentShieldStyles.length) return null
    return urgentShieldStyles[0]
  }, [urgentShieldStyles])

  const urgentMessageStyle = useMemo(() => {
    if (!activeUrgentShield?.style) return null
    const progress = clamp01(activeUrgentShield.progress)
    if (progress < URGENT_MESSAGE_REVEAL_PROGRESS) return null
    const activeUrgentMessage = String(activeUrgentShield?.message || URGENT_DECISION_MESSAGE).trim()
    if (!activeUrgentMessage) return null

    const shieldSize = Number.parseFloat(activeUrgentShield.style.width)
    const shieldLeft = Number.parseFloat(activeUrgentShield.style.left)
    const shieldTop = Number.parseFloat(activeUrgentShield.style.top)
    if (!Number.isFinite(shieldSize) || !Number.isFinite(shieldLeft) || !Number.isFinite(shieldTop)) {
      return null
    }

    const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth
    const viewportHeight = typeof window === 'undefined' ? 720 : window.innerHeight
    const isMobileViewport = viewportWidth <= 900
    const isCompactDesktop = !isMobileViewport && viewportWidth <= 1400
    const mobileScale = isMobileViewport
      ? Math.max(0.7, Math.min(1, viewportWidth / 420))
      : 1
    const compactDesktopScale = isCompactDesktop ? Math.min(1, viewportWidth / 1440) : 1

    const shieldCenterX = shieldLeft + shieldSize / 2
    const shieldCenterY = shieldTop + shieldSize / 2
    const viewportCenterX = viewportWidth / 2
    const viewportCenterY = viewportHeight / 2
    const vectorX = viewportCenterX - shieldCenterX
    const vectorY = viewportCenterY - shieldCenterY

    const edgePadding = isMobileViewport ? 8 : 12
    const radius = shieldSize / 2
    const usableRadius = Math.max(1, radius - edgePadding)

    const minFont = isMobileViewport ? 8 : isCompactDesktop ? 9 : 11
    const desktopMaxFont = 52
    const maxFont = isMobileViewport
      ? Math.round(28 * mobileScale * compactDesktopScale)
      : Math.round(desktopMaxFont * compactDesktopScale)
    let fontSize = Math.round(minFont + (maxFont - minFont) * progress)

    const minWidth = isMobileViewport
      ? Math.max(100, Math.round(viewportWidth * 0.28))
      : Math.max(180, Math.round(viewportWidth * 0.2))
    const maxWidth = isMobileViewport
      ? Math.min(360, Math.round(viewportWidth * 0.7))
      : Math.min(840, viewportWidth - edgePadding * 2)
    const absoluteMinWidth = isMobileViewport ? 100 : 150
    const shieldInset = isMobileViewport ? 24 : 14
    let width = Math.round(minWidth + (maxWidth - minWidth) * progress)
    width = Math.max(
      absoluteMinWidth,
      Math.min(width, maxWidth, Math.max(absoluteMinWidth, shieldSize - shieldInset))
    )

    const estimateHeight = (boxWidth, size) => {
      const charsPerLine = Math.max(10, Math.floor(boxWidth / Math.max(1, size * 0.55)))
      const lines = Math.max(1, Math.ceil(activeUrgentMessage.length / charsPerLine))
      return Math.max(size * 1.25, lines * size * 1.22)
    }

    let height = estimateHeight(width, fontSize)
    let halfDiagonal = Math.hypot(width / 2, height / 2)

    while (halfDiagonal > usableRadius && fontSize > 9) {
      fontSize -= 1
      height = estimateHeight(width, fontSize)
      halfDiagonal = Math.hypot(width / 2, height / 2)
    }

    if (halfDiagonal > usableRadius) {
      width = Math.max(130, Math.min(width, Math.max(130, usableRadius * 1.35)))
      height = estimateHeight(width, fontSize)
      halfDiagonal = Math.hypot(width / 2, height / 2)
    }

    while (halfDiagonal > usableRadius && fontSize > (isMobileViewport ? 5 : 6)) {
      fontSize -= 1
      height = estimateHeight(width, fontSize)
      halfDiagonal = Math.hypot(width / 2, height / 2)
    }

    const minCenterX = edgePadding + width / 2
    const maxCenterX = viewportWidth - edgePadding - width / 2
    const minCenterY = edgePadding + height / 2
    const maxCenterY = viewportHeight - edgePadding - height / 2

    let maxTViewport = 1
    if (Math.abs(vectorX) > 0.001) {
      const tX = vectorX > 0 ? (maxCenterX - shieldCenterX) / vectorX : (minCenterX - shieldCenterX) / vectorX
      maxTViewport = Math.min(maxTViewport, tX)
    }
    if (Math.abs(vectorY) > 0.001) {
      const tY = vectorY > 0 ? (maxCenterY - shieldCenterY) / vectorY : (minCenterY - shieldCenterY) / vectorY
      maxTViewport = Math.min(maxTViewport, tY)
    }
    maxTViewport = clamp01(maxTViewport)

    let maxTCircle = 1
    const absVx = Math.abs(vectorX)
    const absVy = Math.abs(vectorY)
    const A = absVx * absVx + absVy * absVy
    const B = absVx * width + absVy * height
    const C = (width / 2) ** 2 + (height / 2) ** 2 - usableRadius ** 2

    if (A <= 1e-8) {
      maxTCircle = C <= 0 ? 1 : 0
    } else {
      const discriminant = B * B - 4 * A * C
      if (discriminant < 0) {
        maxTCircle = 0
      } else {
        maxTCircle = (-B + Math.sqrt(discriminant)) / (2 * A)
      }
    }
    maxTCircle = clamp01(maxTCircle)

    const travel = clamp01(Math.min(progress, maxTViewport, maxTCircle))
    const verticalBias = isMobileViewport
      ? Math.round(shieldSize * 0.12)
      : isCompactDesktop
        ? Math.round(shieldSize * 0.08)
        : Math.round(shieldSize * 0.04)
    let centerX = shieldCenterX + vectorX * travel
    let centerY = shieldCenterY + vectorY * travel + verticalBias

    // El circulo nace en una esquina: en tablet/telefono, a medio crecer, el
    // texto quedaba pegado a la esquina y se salia por el borde derecho
    // ("Tienes una solicitud de traslado pendiente" cortado). El texto va
    // siempre dentro de la pantalla, debajo de la campana (que se pinta
    // encima del circulo) y dentro de lo naranja: primero se lo acerca a la
    // esquina y solo si en ningun punto cabe, letra mas chica.
    const toolbarBottom = Number(wrapRef.current?.getBoundingClientRect?.().bottom) || 0
    const minTop = Math.max(edgePadding, toolbarBottom + 8)
    const fitsAt = (x, y) => {
      const cx = Math.min(Math.max(x, edgePadding + width / 2), viewportWidth - edgePadding - width / 2)
      const cy = Math.min(Math.max(y, minTop + height / 2), viewportHeight - edgePadding - height / 2)
      const farCorner = Math.hypot(
        Math.max(Math.abs(cx - width / 2 - shieldCenterX), Math.abs(cx + width / 2 - shieldCenterX)),
        Math.max(Math.abs(cy - height / 2 - shieldCenterY), Math.abs(cy + height / 2 - shieldCenterY))
      )
      return farCorner <= usableRadius ? { x: cx, y: cy } : null
    }
    const findPlacement = () => {
      const preferred = fitsAt(centerX, centerY)
      if (preferred) return preferred
      for (let step = 20; step >= 0; step -= 1) {
        const t = travel * (step / 20)
        const candidate = fitsAt(shieldCenterX + vectorX * t, shieldCenterY + vectorY * t)
        if (candidate) return candidate
      }
      return null
    }
    const isInsideViewport = (
      centerX - width / 2 >= edgePadding &&
      centerX + width / 2 <= viewportWidth - edgePadding &&
      centerY - height / 2 >= minTop &&
      centerY + height / 2 <= viewportHeight - edgePadding
    )
    if (isMobileViewport && !isInsideViewport) {
      let placement = findPlacement()
      let shrinkGuard = 0
      while (!placement && fontSize > (isMobileViewport ? 9 : 10) && shrinkGuard < 40) {
        fontSize -= 1
        width = Math.max(absoluteMinWidth, Math.round(width * 0.97))
        height = estimateHeight(width, fontSize)
        placement = findPlacement()
        shrinkGuard += 1
      }
      if (placement) {
        centerX = placement.x
        centerY = placement.y
      } else {
        centerX = Math.min(Math.max(centerX, edgePadding + width / 2), viewportWidth - edgePadding - width / 2)
        centerY = Math.min(Math.max(centerY, minTop + height / 2), viewportHeight - edgePadding - height / 2)
      }
    }

    const localLeft = centerX - shieldLeft
    const localTop = centerY - shieldTop

    return {
      left: `${localLeft}px`,
      top: `${localTop}px`,
      width: `${width}px`,
      fontSize: `${fontSize}px`,
      transform: 'translate(-50%, -50%)',
      lineHeight: isMobileViewport ? '1.1' : '1.2',
    }
  }, [activeUrgentShield])

  const personalReminders = useMemo(() => {
    const now = Date.now()
    const related = reminders.filter((reminder) => {
      if (!isReminderForCurrentUser(reminder, currentUserIds)) return false

      // Inspections only appear in the list once their scheduled time has arrived
      if (isRandomInspectionReminder(reminder) && !isReminderSeenByCurrentUser(reminder, currentUserIds)) {
        const timestamp = getReminderTimestamp(reminder)
        if (Number.isFinite(timestamp) && timestamp > now) return false
      }

      return true
    })
    return sortRemindersForCurrentUser(related, currentUserIds)
  }, [reminders, currentUserIds])

  const receiveLocationBodegas = useMemo(() => {
    const map = new Map()
    ;(Array.isArray(inTransitBodegas) ? inTransitBodegas : []).forEach((bodega) => {
      const bodegaId = normalizeId(bodega?.id)
      if (!bodegaId || map.has(bodegaId)) return
      map.set(bodegaId, bodega)
    })
    ;(Array.isArray(inTransitDivisions) ? inTransitDivisions : []).forEach((division) => {
      const bodega = division?.bodega
      const bodegaId = normalizeId(bodega?.id || division?.bodega_id || '')
      if (!bodegaId || map.has(bodegaId)) return
      map.set(bodegaId, bodega)
    })
    ;(Array.isArray(inTransitSubdivisions) ? inTransitSubdivisions : []).forEach((subdivision) => {
      const bodega = subdivision?.division?.bodega
      const bodegaId = normalizeId(bodega?.id || subdivision?.division?.bodega_id || '')
      if (!bodegaId || map.has(bodegaId)) return
      map.set(bodegaId, bodega)
    })
    return Array.from(map.values()).sort((a, b) =>
      String(a?.nombre || '').localeCompare(String(b?.nombre || ''), 'es')
    )
  }, [inTransitBodegas, inTransitDivisions, inTransitSubdivisions])

  const receiveLocationDivisions = useMemo(() => {
    const map = new Map()
    ;(Array.isArray(inTransitDivisions) ? inTransitDivisions : []).forEach((division) => {
      const divisionId = normalizeId(division?.id)
      if (!divisionId || map.has(divisionId)) return
      map.set(divisionId, division)
    })
    ;(Array.isArray(inTransitSubdivisions) ? inTransitSubdivisions : []).forEach((subdivision) => {
      const division = subdivision?.division
      const divisionId = normalizeId(division?.id || subdivision?.division_id || '')
      if (!divisionId || map.has(divisionId)) return
      map.set(divisionId, division)
    })
    return Array.from(map.values()).sort((a, b) =>
      String(a?.nombre || '').localeCompare(String(b?.nombre || ''), 'es')
    )
  }, [inTransitDivisions, inTransitSubdivisions])

  const inTransitSubdivisionById = useMemo(
    () =>
      new Map(
        (Array.isArray(inTransitSubdivisions) ? inTransitSubdivisions : []).map((subdivision) => [
          normalizeId(subdivision?.id),
          subdivision,
        ])
      ),
    [inTransitSubdivisions]
  )

  const inTransitBodegaById = useMemo(
    () =>
      new Map(
        receiveLocationBodegas.map((bodega) => [
          normalizeId(bodega?.id),
          bodega,
        ])
      ),
    [receiveLocationBodegas]
  )

  const inTransitDivisionById = useMemo(
    () =>
      new Map(
        receiveLocationDivisions.map((division) => [
          normalizeId(division?.id),
          division,
        ])
      ),
    [receiveLocationDivisions]
  )

  const inTransitDivisionsByBodegaId = useMemo(() => {
    const map = new Map()
    receiveLocationDivisions.forEach((division) => {
      const bodegaId = normalizeId(division?.bodega?.id || division?.bodega_id || '')
      if (!bodegaId) return
      const current = map.get(bodegaId) || []
      map.set(bodegaId, [...current, division])
    })
    return map
  }, [receiveLocationDivisions])

  const inTransitSubdivisionsByDivisionId = useMemo(() => {
    const map = new Map()
    ;(Array.isArray(inTransitSubdivisions) ? inTransitSubdivisions : []).forEach((subdivision) => {
      const divisionId = normalizeId(subdivision?.division?.id || subdivision?.division_id || '')
      if (!divisionId) return
      const current = map.get(divisionId) || []
      map.set(divisionId, [...current, subdivision])
    })
    return map
  }, [inTransitSubdivisions])

  // Avance de la recepcion por partes, guardado en el servidor:
  // { producto_id: { recibido, por_ubicar, pendiente_guardar } }.
  const receiveShipmentProgress = useMemo(
    () => (activeInTransitShipment?.recepcion_progreso && typeof activeInTransitShipment.recepcion_progreso === 'object'
      ? activeInTransitShipment.recepcion_progreso
      : {}),
    [activeInTransitShipment]
  )

  const receiveShipmentRows = useMemo(() => {
    const rows = Object.values(receiveShipmentDraftByProductId || {}).sort(
      (first, second) => Number(first?.orden || 0) - Number(second?.orden || 0)
    )

    return rows.map((row) => {
        const sentQty = toPositiveInt(row?.cantidad_enviada, 0)
        const progress = receiveShipmentProgress?.[normalizeId(row?.producto_id)] || null
        const alreadyReceived = toPositiveInt(progress?.recibido, 0)
        const pendingToStore = toPositiveInt(progress?.pendiente_guardar, 0)
        // Ya recibido por partes: su cantidad queda fija (ya esta en el stock)
        // y al cerrar no se vuelve a sumar (sin ubicaciones nuevas).
        const isRegistered = alreadyReceived > 0
        const receivedQty = isRegistered ? alreadyReceived : toPositiveInt(row?.cantidad_recibida, 0)
        const receivedQtyInput = isRegistered
          ? String(alreadyReceived)
          : Object.prototype.hasOwnProperty.call(row, 'cantidad_recibida_input')
            ? String(row?.cantidad_recibida_input ?? '')
            : String(receivedQty)
        const missingQty = Math.max(0, sentQty - receivedQty)
        const surplusQty = Math.max(0, receivedQty - sentQty)
        const selectedSubdivisionId = normalizeId(row?.location_draft_subdivision_id)
        const locations = !isRegistered && selectedSubdivisionId && receivedQty > 0
          ? [{ subdivision_id: selectedSubdivisionId, cantidad: receivedQty }]
          : []
        const assignedQty = locations.reduce(
          (total, location) => total + toPositiveInt(location?.cantidad, 0),
          0
        )
        return {
          ...row,
          cantidad_enviada: sentQty,
          cantidad_recibida: receivedQty,
          cantidad_recibida_input: receivedQtyInput,
          cantidad_faltante: missingQty,
          cantidad_sobrante: surplusQty,
          ubicaciones: locations,
          cantidad_asignada: isRegistered ? receivedQty : assignedQty,
          recepcion_registrada: isRegistered,
          ya_recibido: alreadyReceived,
          pendiente_guardar: pendingToStore,
          ...(isRegistered ? { recepcion_revisada: true } : {}),
        }
      })
  }, [receiveShipmentDraftByProductId, receiveShipmentProgress])

  // Codigo, descripcion, referencia(s) u OEM.
  const receiveShipmentRowMatches = useCallback((row, term) =>
    `${row?.producto_codigo || ''} ${row?.producto_nombre || ''} ${row?.producto_busqueda || ''}`.toLowerCase().includes(term), [])
  const receiveShipmentMatchCount = useMemo(() => {
    const term = receiveShipmentFilter.trim().toLowerCase()
    return term ? receiveShipmentRows.filter((row) => receiveShipmentRowMatches(row, term)).length : receiveShipmentRows.length
  }, [receiveShipmentRows, receiveShipmentFilter, receiveShipmentRowMatches])
  // Al buscar no se oculta nada: lo que coincide va primero (en el orden elegido).
  const filteredReceiveShipmentRows = useMemo(() => {
    const term = receiveShipmentFilter.trim().toLowerCase()
    const filtered = [...receiveShipmentRows]

    if (receiveShipmentSort === 'bodega_first') {
      filtered.sort((a, b) => {
        const aHas = Boolean(a?.location_draft_bodega_id)
        const bHas = Boolean(b?.location_draft_bodega_id)
        if (aHas === bHas) return 0
        return aHas ? -1 : 1
      })
    } else if (receiveShipmentSort === 'codigo') {
      filtered.sort((a, b) =>
        String(a?.producto_codigo || '').localeCompare(String(b?.producto_codigo || ''))
      )
    } else if (receiveShipmentSort === 'nombre') {
      filtered.sort((a, b) =>
        String(a?.producto_nombre || '').localeCompare(String(b?.producto_nombre || ''))
      )
    }

    return term ? matchesFirst(filtered, (row) => receiveShipmentRowMatches(row, term)) : filtered
  }, [receiveShipmentRows, receiveShipmentFilter, receiveShipmentSort, receiveShipmentRowMatches])

  const receiveShipmentTransferCode = useMemo(
    () => String(activeInTransitShipment?.no_documento || activeInTransitShipment?.id || '').trim(),
    [activeInTransitShipment]
  )

  const receiveShipmentFacturaReferencia = useMemo(
    () => String(activeInTransitShipment?.factura_referencia || '').trim(),
    [activeInTransitShipment]
  )

  const receiveShipmentDestinationBranchName = useMemo(
    () => String(activeInTransitShipment?.sucursal_solicitante || 'Sucursal destino').trim(),
    [activeInTransitShipment]
  )

  const getReceiveShipmentRowLabel = useCallback((row) => {
    const fallbackId = normalizeId(row?.producto_id)
    return (
      String(row?.producto_nombre || row?.producto_codigo || '').trim() ||
      `producto ${fallbackId || '-'}`
    )
  }, [])

  const getReceiveShipmentRowValidationMessage = useCallback(
    (row, { requireReviewed = false } = {}) => {
      const productLabel = getReceiveShipmentRowLabel(row)
      const receivedQty = toPositiveInt(row?.cantidad_recibida, 0)
      const assignedQty = toPositiveInt(row?.cantidad_asignada, 0)

      if (row?.recepcion_registrada) {
        // Ya esta en el stock; para cerrar solo falta guardar lo de POR UBICAR.
        return requireReviewed && toPositiveInt(row?.pendiente_guardar, 0) > 0
          ? `Guarda en su ubicacion ${productLabel} (esta en POR UBICAR).`
          : ''
      }
      if (requireReviewed && !row?.recepcion_revisada) {
        return `Debes marcar como revisado ${productLabel}.`
      }
      if (receivedQty === 0 && !row?.recepcion_revisada) {
        return `Ingresa la cantidad recibida de ${productLabel}.`
      }
      // "Por ubicar" elegido a proposito: se recibe sin ubicacion.
      if (!row?.location_por_ubicar && assignedQty !== receivedQty) {
        return `Selecciona una ubicacion valida para ${productLabel}.`
      }
      return ''
    },
    [getReceiveShipmentRowLabel]
  )

  const receiveShipmentReviewedCount = useMemo(
    () => receiveShipmentRows.filter((row) => Boolean(row?.recepcion_revisada)).length,
    [receiveShipmentRows]
  )

  const receiveShipmentAllReviewed = (
    receiveShipmentRows.length > 0 &&
    receiveShipmentReviewedCount === receiveShipmentRows.length
  )
  const receiveShipmentSomeReviewed = (
    receiveShipmentReviewedCount > 0 &&
    receiveShipmentReviewedCount < receiveShipmentRows.length
  )

  const receiveShipmentReadyCount = useMemo(
    () =>
      receiveShipmentRows.filter((row) => !getReceiveShipmentRowValidationMessage(row)).length,
    [getReceiveShipmentRowValidationMessage, receiveShipmentRows]
  )

  const activeReceiveShipmentStepIndex = 0
  const activeReceiveShipmentRow = receiveShipmentRows[activeReceiveShipmentStepIndex] || null

  const randomInspectionRows = useMemo(
    () =>
      (Array.isArray(activeRandomInspection?.items) ? activeRandomInspection.items : []).map((item) => {
        const itemId = normalizeId(item?.id)
        const draft = randomInspectionDraftByItemId?.[itemId] || {}
        const expectedQty = toPositiveInt(item?.cantidad_esperada, 0)
        const locations = (Array.isArray(item?.ubicaciones_bodega) ? item.ubicaciones_bodega : [])
          .map((location) => ({
            ...location,
            key: buildInspectionLocationKey(location),
          }))
          .filter((location) => Boolean(location.key))
        const useLocationInputs = locations.length > 1
        // "No lo encontre" cuenta como 0 (en todas las ubicaciones).
        const notFound = Object.prototype.hasOwnProperty.call(draft, 'no_encontrado')
          ? Boolean(draft.no_encontrado)
          : Boolean(item?.no_encontrado)
        const baseReportInput = item?.cantidad_reportada == null
          ? ''
          : String(toPositiveInt(item?.cantidad_reportada, expectedQty))
        const locationCountDraft = (
          draft?.cantidad_reportada_por_ubicacion &&
          typeof draft.cantidad_reportada_por_ubicacion === 'object'
        )
          ? draft.cantidad_reportada_por_ubicacion
          : {}
        // "No lo encontre" en una sola ubicacion: esa queda en 0 y marcada.
        const locationNotFoundDraft = (
          draft?.ubicaciones_no_encontradas &&
          typeof draft.ubicaciones_no_encontradas === 'object'
        )
          ? draft.ubicaciones_no_encontradas
          : {}
        const locationInputs = useLocationInputs
          ? locations.map((location) => {
            const notFoundHere = notFound || Boolean(locationNotFoundDraft?.[location.key])
            const rawInput = notFoundHere
              ? '0'
              : Object.prototype.hasOwnProperty.call(locationCountDraft, location.key)
                ? String(locationCountDraft?.[location.key] || '')
                : ''
            return {
              ...location,
              no_encontrado: notFoundHere,
              cantidad_contada_input: rawInput,
              cantidad_contada: rawInput ? toPositiveInt(rawInput, 0) : null,
            }
          })
          : []
        const allLocationInputsAnswered = useLocationInputs
          ? locationInputs.every((location) => String(location?.cantidad_contada_input || '').trim() !== '')
          : false
        const reportInput = useLocationInputs
          ? (allLocationInputsAnswered
            ? String(locationInputs.reduce((total, location) => total + toPositiveInt(location?.cantidad_contada, 0), 0))
            : '')
          : notFound
            ? '0'
            : (
              Object.prototype.hasOwnProperty.call(draft, 'cantidad_reportada_input')
                ? String(draft?.cantidad_reportada_input || '')
                : baseReportInput
            )
        const normalizedItemState = String(item?.estado_revision || '').trim().toLowerCase()
        const isAnswered = useLocationInputs
          ? allLocationInputsAnswered
          : String(reportInput).trim() !== ''
        const reportedQty = isAnswered ? toPositiveInt(reportInput, expectedQty) : null
        let estadoRevision = 'pendiente'
        if (normalizedItemState === 'coincide' || normalizedItemState === 'no_coincide') {
          estadoRevision = normalizedItemState
        } else if (reportedQty != null) {
          estadoRevision = reportedQty === expectedQty ? 'coincide' : 'no_coincide'
        }
        return {
          ...item,
          row_id: itemId,
          estado_revision: estadoRevision,
          cantidad_esperada: expectedQty,
          cantidad_reportada: reportedQty,
          cantidad_reportada_input: reportInput,
          cantidad_reportada_por_ubicacion: locationCountDraft,
          ubicaciones_bodega: useLocationInputs ? locationInputs : locations,
          requiere_conteo_por_ubicacion: useLocationInputs,
          no_encontrado: notFound,
          respondido: isAnswered,
          observacion: String(draft?.observacion || item?.observacion || '').trim(),
        }
      }),
    [activeRandomInspection, randomInspectionDraftByItemId]
  )

  const isRandomInspectionVerifyMode = randomInspectionMode === 'verify'
  const isRandomInspectionAlreadyCompleted = (
    !isRandomInspectionVerifyMode &&
    String(activeRandomInspection?.estado || '').trim().toLowerCase() === 'completada'
  )

  const randomInspectionRowsToVerify = useMemo(
    () =>
      randomInspectionRows.filter(
        (row) => String(row?.estado_revision || '').trim().toLowerCase() === 'no_coincide'
      ),
    [randomInspectionRows]
  )

  const randomInspectionPendingVerificationCount = useMemo(
    () =>
      randomInspectionRowsToVerify.filter((row) => {
        const verificationState = String(row?.verificacion_estado || '').trim().toLowerCase()
        return verificationState === 'pendiente'
      }).length,
    [randomInspectionRowsToVerify]
  )

  const randomInspectionAnsweredCount = useMemo(
    () =>
      randomInspectionRows.filter((row) => row?.cantidad_reportada != null).length,
    [randomInspectionRows]
  )

  // Revision por division: se cuenta fila por fila (cada subdivision es un
  // paso con todos sus codigos en una tabla). Un producto que esta en varias
  // filas aparece en cada una con su cantidad por ubicacion.
  // Todas las revisiones (division, aleatoria y lista) se cuentan igual:
  // solo cambia que productos trae cada una.
  const isRandomInspectionTableMode = !isRandomInspectionVerifyMode
  const randomInspectionGroups = useMemo(() => {
    if (!isRandomInspectionTableMode) return []
    const groups = []
    const byKey = new Map()
    const addEntry = (location, entry) => {
      const key = String(location?.subdivision_id || location?.label || 'sin-ubicacion')
      let group = byKey.get(key)
      if (!group) {
        group = {
          key,
          // La ubicacion de la fila (para agregar ahi un producto encontrado).
          place: location || null,
          divisionId: String(location?.division_id || ''),
          label: [location?.bodega_nombre, location?.division_nombre, location?.subdivision_nombre]
            .map((part) => String(part || '').trim())
            .filter(Boolean)
            .join(' / ') || 'Sin ubicación',
          entries: [],
        }
        byKey.set(key, group)
        groups.push(group)
      }
      group.entries.push(entry)
    }
    // Por division: las ubicaciones del producto fuera de la division enviada
    // no son un paso aparte; se cuentan ahi mismo, debajo del producto, en su
    // fila de la division (obligatorias igual que las demas).
    const chosenDivisionId = activeRandomInspection?.es_por_subdivision ? '' : String(activeRandomInspection?.division_id || '')
    // Aleatoria / lista (sin division): el producto va en su primera
    // ubicacion y las demas se cuentan ahi mismo, debajo, como en la division.
    const sinDivision = !activeRandomInspection?.es_por_division
    // Lista mandada desde el mapa con columnas: se cuenta TODA la columna
    // primero y lo que el producto tenga fuera de ella (bodega, otra
    // columna, sin ubicacion) va al final, en las ultimas filas.
    const originColumns = new Set(
      (Array.isArray(activeRandomInspection?.columnas_origen) ? activeRandomInspection.columnas_origen : []).map(String)
    )
    const isOutside = (location, index) => {
      if (sinDivision && originColumns.size) {
        return !originColumns.has(String(location?.division_id || ''))
      }
      return sinDivision
        ? index > 0
        : Boolean(chosenDivisionId) && Boolean(location?.division_id) && String(location.division_id) !== chosenDivisionId
    }
    randomInspectionRows.forEach((row, rowIndex) => {
      const locations = Array.isArray(row?.ubicaciones_bodega) ? row.ubicaciones_bodega : []
      if (row?.movido_por_revisor && !row?.agregado_por_revisor && row?.encontrado_en) {
        // Lo paso a otra fila: se cuenta en la nueva y en la(s) de donde lo
        // paso queda "Movido -> fila nueva" (ya resuelto, en 0). Sus otras
        // ubicaciones (bodega, otra division) no se movieron: se siguen
        // contando (lo de SIN UBICACION, debajo de la fila nueva). Los movidos
        // de antes (sin `movido_desde`) quedan como estaban: todas movidas.
        const foundId = String(row.encontrado_en?.subdivision_id || '')
        const here = locations.find((location) => String(location?.subdivision_id || '') === foundId)
        const movedFrom = new Set((Array.isArray(row?.movido_desde) ? row.movido_desde : []).map(String))
        const rest = locations.filter((location) => location !== here)
        const isMovedFrom = (location) => !movedFrom.size || movedFrom.has(String(location?.subdivision_id || ''))
        // Sus otras ubicaciones (sin ubicacion incluida) van al final como
        // filas propias, no debajo del producto.
        const sinUbicacionHere = []
        addEntry({ ...row.encontrado_en, sucursal_id: row?.sucursal_id }, here
          ? { row, rowIndex, location: here, outsideLocations: sinUbicacionHere, movedHere: true }
          : { row, rowIndex, location: null, movedHere: true })
        rest.forEach((location) => {
          if (isMovedFrom(location)) {
            addEntry(location, {
              row,
              rowIndex,
              location,
              movedAwayTo: String(row.encontrado_en?.label || '').trim() || 'otra fila',
            })
          } else if (!sinUbicacionHere.includes(location)) {
            addEntry(location, { row, rowIndex, location, otraUbicacion: true })
          }
        })
        return
      }
      if (row?.agregado_por_revisor && row?.encontrado_en) {
        // Agregado por el revisor: va en la fila donde lo encontro; si tiene
        // otras ubicaciones, se cuentan ahi mismo debajo (todas obligatorias).
        const foundId = String(row.encontrado_en?.subdivision_id || '')
        const here = row?.requiere_conteo_por_ubicacion
          ? locations.find((location) => String(location?.subdivision_id || '') === foundId)
          : null
        addEntry({ ...row.encontrado_en, sucursal_id: row?.sucursal_id }, here
          ? { row, rowIndex, location: here, addedElsewhere: true }
          : { row, rowIndex, location: null })
        // Sus otras ubicaciones se cuentan al final, cada una en su propia fila.
        if (here) {
          locations
            .filter((location) => location !== here)
            .forEach((location) => addEntry(location, { row, rowIndex, location, otraUbicacion: true }))
        }
      } else if (row?.requiere_conteo_por_ubicacion) {
        // Lo que esta "SIN UBICACION" (y la bodega) se cuenta al FINAL, como
        // fila propia: primero se cuentan las ubicaciones reales del producto
        // y, cuando se termina todo eso, se pasa a lo sin ubicacion.
        const sinUbicacion = []
        const countable = [
          ...locations.filter((location) => !isSinUbicacionLocation(location)),
          ...locations.filter(isSinUbicacionLocation),
        ]
        const inside = countable.filter((location, index) => !isOutside(location, index))
        const outside = countable.filter((location, index) => isOutside(location, index))
        const withSinUbicacion = (location, index) => ({
          row,
          rowIndex,
          location,
          outsideLocations: index === 0 ? sinUbicacion : [],
        })
        if (!inside.length) {
          countable.forEach((location, index) => addEntry(location, withSinUbicacion(location, index)))
          return
        }
        // Las otras ubicaciones no se cuentan en ese momento: van al final,
        // cada una como su propia fila (arriba sale la ubicacion y se cuenta ahi).
        inside.forEach((location, index) => addEntry(location, withSinUbicacion(location, index)))
        outside.forEach((location) => addEntry(location, { row, rowIndex, location, otraUbicacion: true }))
      } else {
        addEntry(locations[0] || null, { row, rowIndex, location: null })
      }
    })
    // Por subdivision: primero la fila enviada; despues las otras ubicaciones
    // donde tambien estan esos productos.
    const chosenKey = activeRandomInspection?.es_por_subdivision ? String(activeRandomInspection?.subdivision_id || '') : ''
    if (chosenKey) {
      groups.sort((left, right) => Number(right.key === chosenKey) - Number(left.key === chosenKey))
    }
    // Las filas que solo tienen "otras ubicaciones" (o que estan fuera de la
    // division enviada) van al final.
    groups.forEach((group) => {
      group.outside = group.entries.every((entry) => entry.otraUbicacion) ||
        (Boolean(chosenDivisionId) && Boolean(group.divisionId) && group.divisionId !== chosenDivisionId)
    })
    // Las filas "SIN UBICACION" siempre al final de todo.
    groups.forEach((group) => {
      group.sinUbicacion = isSinUbicacionLocation({ division_nombre: group.place?.division_nombre })
    })
    if (chosenDivisionId) {
      groups.sort((left, right) => (Number(left.sinUbicacion) - Number(right.sinUbicacion)) ||
        (Number(left.outside) - Number(right.outside)))
    }
    if (sinDivision) {
      // Aleatoria de varias sucursales: cada fila dice de que sucursal es.
      const sucursales = new Set(randomInspectionRows.map((row) => String(row?.sucursal_id || '')))
      if (sucursales.size > 1) {
        groups.forEach((group) => {
          const nombre = String(group.place?.sucursal_nombre || group.entries[0]?.row?.sucursal_nombre || '').trim()
          if (nombre) group.label = `${nombre} · ${group.label}`
        })
      }
      // Las filas en el orden de la bodega (por nombre de ubicacion).
      groups.sort((left, right) => (Number(left.sinUbicacion) - Number(right.sinUbicacion)) ||
        (Number(left.outside) - Number(right.outside)) ||
        left.label.localeCompare(right.label, 'es', { numeric: true }))
    }
    return groups
  }, [activeRandomInspection?.es_por_division, activeRandomInspection?.columnas_origen, activeRandomInspection?.es_por_subdivision, activeRandomInspection?.subdivision_id, activeRandomInspection?.division_id, isRandomInspectionTableMode, randomInspectionRows])
  const randomInspectionStepCount = isRandomInspectionTableMode
    ? randomInspectionGroups.length
    : randomInspectionRows.length

  const activeRandomInspectionStepIndex = useMemo(() => {
    if (!randomInspectionStepCount) return 0
    return Math.min(randomInspectionStepIndex, randomInspectionStepCount - 1)
  }, [randomInspectionStepCount, randomInspectionStepIndex])

  const activeRandomInspectionGroup = isRandomInspectionTableMode
    ? randomInspectionGroups[activeRandomInspectionStepIndex] || null
    : null
  const activeRandomInspectionRow = useMemo(
    () => (
      activeRandomInspectionGroup
        ? activeRandomInspectionGroup.entries[0]?.row || null
        : randomInspectionRows[activeRandomInspectionStepIndex] || null
    ),
    [activeRandomInspectionGroup, activeRandomInspectionStepIndex, randomInspectionRows]
  )
  // Filas con alguna casilla sin contar. Se puede seguir de largo; al final
  // se vuelve a estas (ver handleAdvanceRandomInspectionStep).
  const randomInspectionMissingStepIndexes = useMemo(() => {
    const isEmptyLocation = (location) => String(location?.cantidad_contada_input ?? '').trim() === ''
    const indexes = []
    randomInspectionGroups.forEach((group, index) => {
      const missing = group.entries.some((entry) => !entry.movedAwayTo && (
        (entry.location ? isEmptyLocation(entry.location) : entry.row?.cantidad_reportada == null) ||
        (Array.isArray(entry.outsideLocations) && entry.outsideLocations.some(isEmptyLocation))
      ))
      if (missing) indexes.push(index)
    })
    return indexes
  }, [randomInspectionGroups])
  const isRandomInspectionSummaryVisible = !isRandomInspectionVerifyMode && randomInspectionShowSummary
  const randomInspectionAllAnswersReady = (
    randomInspectionRows.length > 0 &&
    randomInspectionAnsweredCount === randomInspectionRows.length
  )

  useEffect(() => {
    randomInspectionRowsRef.current = randomInspectionRows
  }, [randomInspectionRows])

  useEffect(() => {
    randomInspectionActiveIdRef.current = normalizeId(activeRandomInspection?.id)
  }, [activeRandomInspection?.id])

  useEffect(() => {
    randomInspectionMetaRef.current = {
      paso_actual: randomInspectionStepIndex,
      fase: randomInspectionShowSummary ? 'resumen' : 'conteo',
      tiene_novedad: randomInspectionHasGeneralIssue,
      nota_general: randomInspectionHasGeneralIssue ? randomInspectionGeneralNote : '',
    }
  }, [
    randomInspectionGeneralNote,
    randomInspectionHasGeneralIssue,
    randomInspectionShowSummary,
    randomInspectionStepIndex,
  ])

  const receiveShipmentTotalMissing = useMemo(
    () => receiveShipmentRows.reduce((total, row) => total + toPositiveInt(row?.cantidad_faltante, 0), 0),
    [receiveShipmentRows]
  )

  const receiveShipmentAutoResult = useMemo(
    () => (receiveShipmentTotalMissing > 0 ? 'incompleto' : 'completo'),
    [receiveShipmentTotalMissing]
  )

  const setBtnRef = (index) => (element) => {
    btnRefs.current[index] = element
  }

  const handleReminderButtonRef = useCallback((element) => {
    btnRefs.current[1] = element
    const hadButton = Boolean(reminderButtonRef.current)
    reminderButtonRef.current = element
    if (!hadButton && element) {
      setClockTick(Date.now())
    }
  }, [])

  const handlePendingShipmentsTriggerRef = useCallback((element) => {
    const hadButton = Boolean(pendingShipmentsTriggerRef.current)
    pendingShipmentsTriggerRef.current = element
    if (!hadButton && element) {
      setClockTick(Date.now())
    }
  }, [])

  const handleInTransitShipmentsTriggerRef = useCallback((element) => {
    const hadButton = Boolean(inTransitShipmentsTriggerRef.current)
    inTransitShipmentsTriggerRef.current = element
    if (!hadButton && element) {
      setClockTick(Date.now())
    }
  }, [])

  const buildReceiveLocationDropdownKey = useCallback(
    (productId, field) => `${normalizeId(productId)}::${String(field || '').trim().toLowerCase()}`,
    []
  )

  const setReceiveLocationDropdownRef = useCallback(
    (productId, field) => (element) => {
      const key = buildReceiveLocationDropdownKey(productId, field)
      if (!key) return
      if (element) {
        receiveLocationDropdownRefs.current[key] = element
      } else {
        delete receiveLocationDropdownRefs.current[key]
      }
    },
    [buildReceiveLocationDropdownKey]
  )

  const isReceiveLocationDropdownOpen = useCallback(
    (productId, field) =>
      normalizeId(activeReceiveLocationDropdown?.productId) === normalizeId(productId) &&
      String(activeReceiveLocationDropdown?.field || '').trim().toLowerCase() ===
        String(field || '').trim().toLowerCase(),
    [activeReceiveLocationDropdown]
  )

  const toggleReceiveLocationDropdown = useCallback((productId, field, usePortal = false) => {
    const normalizedProductId = normalizeId(productId)
    const normalizedField = String(field || '').trim().toLowerCase()
    if (!normalizedProductId || !normalizedField) return
    setActiveReceiveLocationDropdown((prev) => {
      const prevProductId = normalizeId(prev?.productId)
      const prevField = String(prev?.field || '').trim().toLowerCase()
      if (prevProductId === normalizedProductId && prevField === normalizedField) {
        setReceiveLocationPanelRect(null)
        return { productId: '', field: '' }
      }
      if (usePortal) {
        const key = buildReceiveLocationDropdownKey(normalizedProductId, normalizedField)
        const wrapper = receiveLocationDropdownRefs.current?.[key]
        if (wrapper) {
          const trigger = wrapper.querySelector('.quick-actions__receive-dropdown-trigger')
          if (trigger) {
            const rect = trigger.getBoundingClientRect()
            setReceiveLocationPanelRect({ top: rect.bottom + 6, left: rect.left, width: rect.width })
          }
        }
      } else {
        setReceiveLocationPanelRect(null)
      }
      return {
        productId: normalizedProductId,
        field: normalizedField,
      }
    })
  }, [buildReceiveLocationDropdownKey])

  const measure = (index) => {
    const wrap = wrapRef.current
    const button = btnRefs.current[index]
    if (!wrap || !button) return null

    const wrapRect = wrap.getBoundingClientRect()
    const buttonRect = button.getBoundingClientRect()

    return {
      x: buttonRect.left - wrapRect.left,
      y: buttonRect.top - wrapRect.top,
      w: buttonRect.width,
      h: buttonRect.height,
    }
  }

  const startMoveFx = () => {
    if (moveTimerRef.current) clearTimeout(moveTimerRef.current)
    setIsMoving(true)
    moveTimerRef.current = setTimeout(() => setIsMoving(false), 420)
  }

  const showAndMove = (index) => {
    const measured = measure(index)
    if (!measured) return

    setBlob((prev) => ({
      ...prev,
      ...measured,
      visible: true,
    }))

    startMoveFx()
  }

  const hideBlob = () => {
    setBlob((prev) => ({ ...prev, visible: false }))
    setIsMoving(false)
  }

  useEffect(() => {
    const handleResize = () => {
      hideBlob()
    }

    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  useEffect(() => {
    return () => {
      if (moveTimerRef.current) clearTimeout(moveTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || !urgentShieldStyles.length || isReminderModalOpen) return undefined
    const timer = window.setInterval(() => setClockTick(Date.now()), URGENT_SHIELD_TICK_MS)
    return () => window.clearInterval(timer)
  }, [isReminderModalOpen, urgentShieldStyles.length])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    if (!token) {
      setReminders([])
      return undefined
    }

    let cancelled = false

    const syncRemindersFromServer = async () => {
      if (remindersPollInFlightRef.current) return
      remindersPollInFlightRef.current = true
      try {
        // Si el servidor dice que no cambio nada, no se redibuja.
        const remote = await fetchRemindersFromBackend(token, { onlyIfChanged: true })
        if (cancelled || remote === null) return
        // `remote` es un snapshot compartido (guardado por cualquier sesion
        // que haya escrito antes) -- puede traer tarjetas de "solicitud web"
        // que ya se resolvieron desde entonces (la solicitud ya se marco
        // leida, o se elimino) pero que nadie volvio a re-subir sin ellas
        // todavia. Se reconcilian aqui mismo, contra lo que esta sesion sabe
        // ahora mismo de /contacto-web/solicitudes/?leido=false, para que
        // este poll de cada 4s nunca reviva una tarjeta zombie encima del
        // pruning que hace el otro efecto (el de unreadSolicitudesWeb, que
        // solo corre cada 30s).
        const reconciled = syncSolicitudWebReminders(remote, unreadSolicitudesWebRef.current, user)
        setReminders(reconciled)
      } finally {
        remindersPollInFlightRef.current = false
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void syncRemindersFromServer()
    }

    const handleFocus = () => {
      void syncRemindersFromServer()
    }

    void syncRemindersFromServer()
    const intervalId = window.setInterval(() => {
      if (!isDocumentHidden()) void syncRemindersFromServer()
    }, REMINDERS_POLL_MS)

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', handleFocus)

    return () => {
      cancelled = true
      window.clearInterval(intervalId)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', handleFocus)
    }
  }, [token, user])

  useEffect(() => {
    didPlayLoginToneRef.current = false
  }, [token, currentPrimaryUserId])

  useEffect(() => {
    if (!token) return
    if (!pendingRemindersForCurrentUser.length) return
    if (didPlayLoginToneRef.current) return
    didPlayLoginToneRef.current = true
    playNotificationTone({ forceForAdmin: true })
  }, [token, currentPrimaryUserId, pendingRemindersForCurrentUser.length, playNotificationTone])

  // Suena cada 10 s (hasta que alguien lo solucione) mientras haya un pedido
  // urgente a la vista: decision pendiente, envio por despachar o envio en camino.
  // Cuenta tambien para el administrador, que no ve la bola pero si el pedido.
  const hasUrgentSoundActive = useMemo(() => {
    if (urgentShieldTargets.some((t) => t?.isUrgente)) return true
    if (canDecideTransferRequest) {
      const hasUrgentDecision = pendingSpecialDecisionReminders.some((reminder) => {
        if (!reminder?.context?.urgente) return false
        if (normalizeReminderContextType(reminder?.context?.type) !== 'solicitud_traslado') return false
        if (isReminderCreatedByCurrentUser(reminder, currentUserIds, currentUserName)) return false
        const latestStage = String(getLatestTransferHistoryEntry(reminder)?.stage || '').toLowerCase()
        if (latestStage === 'completo' || latestStage === 'incompleto' || latestStage === 'recibido') return false
        return isTransferDecisionAllowedForUser(reminder, currentUserIds)
      })
      if (hasUrgentDecision) return true
      if (pendingShipments.some((shipment) => shipment?.urgente)) return true
    }
    return visibleInTransitShipments.some((shipment) => shipment?.urgente || shipment?.reminder?.context?.urgente)
  }, [
    canDecideTransferRequest,
    currentUserIds,
    currentUserName,
    pendingShipments,
    pendingSpecialDecisionReminders,
    urgentShieldTargets,
    visibleInTransitShipments,
  ])

  useEffect(() => {
    hasUrgenteActiveRef.current = hasUrgentSoundActive
  }, [hasUrgentSoundActive])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const timer = window.setInterval(() => {
      if (hasUrgenteActiveRef.current) {
        playNotificationTone({ forceForAdmin: true, urgent: true })
      }
    }, 10 * 1000)
    return () => window.clearInterval(timer)
  }, [playNotificationTone])

  useEffect(() => {
    if (typeof window === 'undefined' || !urgentShieldStyles.length || isReminderModalOpen) return undefined
    const syncLayout = () => setClockTick(Date.now())

    window.addEventListener('resize', syncLayout)
    window.addEventListener('scroll', syncLayout, true)

    return () => {
      window.removeEventListener('resize', syncLayout)
      window.removeEventListener('scroll', syncLayout, true)
    }
  }, [isReminderModalOpen, urgentShieldStyles.length])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined

    const syncReminders = (event) => {
      if (event?.type === 'storage' && event.key && event.key !== REMINDERS_STORAGE_KEY) return
      setReminders(readRemindersFromStorage())
    }

    window.addEventListener('storage', syncReminders)
    window.addEventListener(REMINDERS_SYNC_EVENT, syncReminders)

    return () => {
      window.removeEventListener('storage', syncReminders)
      window.removeEventListener(REMINDERS_SYNC_EVENT, syncReminders)
    }
  }, [])

  const applyReminderUpdate = useCallback((updater) => {
    setReminders((prev) => {
      const source = Array.isArray(prev) ? prev : []
      const next = typeof updater === 'function' ? updater(source) : updater
      const normalized = writeRemindersToStorage(next)
      emitRemindersSync()
      return normalized
    })
  }, [])

  const handleMarkReminderSeen = (reminderId) => {
    const normalizedReminderId = normalizeId(reminderId)
    if (!normalizedReminderId || !currentUserIdValues.length) return

    applyReminderUpdate((prev) =>
      prev.map((reminder) => {
        if (normalizeId(reminder?.id) !== normalizedReminderId) return reminder

        const completedBySet = new Set(reminderCompletedByIds(reminder))
        currentUserIdValues.forEach((id) => completedBySet.add(id))

        return {
          ...reminder,
          completedBy: Array.from(completedBySet),
        }
      })
    )
  }

  const openReminderModal = useCallback(
    (reminderId = '') => {
      const normalizedReminderId = normalizeId(reminderId)
      if (normalizedReminderId) {
        setFocusReminderId(normalizedReminderId)
      }

      if (currentUserIdValues.length) {
        applyReminderUpdate((prev) => {
          let changed = false
          const next = (Array.isArray(prev) ? prev : []).map((reminder) => {
            if (!isResolvedTransferResponseReminder(reminder)) return reminder
            if (!isReminderForCurrentUser(reminder, currentUserIds)) return reminder

            const completedBySet = new Set(reminderCompletedByIds(reminder))
            let reminderChanged = false
            currentUserIdValues.forEach((id) => {
              if (!completedBySet.has(id)) {
                completedBySet.add(id)
                changed = true
                reminderChanged = true
              }
            })

            if (!reminderChanged) return reminder
            return {
              ...reminder,
              completedBy: Array.from(completedBySet),
            }
          })
          return changed ? next : prev
        })
      }

      setIsPendingShipmentsOpen(false)
      setIsInTransitShipmentsOpen(false)
      setIsReminderModalOpen(true)
    },
    [applyReminderUpdate, currentUserIdValues, currentUserIds, currentUserName]
  )

  const closeReminderModal = useCallback(() => {
    setIsReminderModalOpen(false)
    setFocusReminderId('')
  }, [])

  const closeReceiveShipmentModal = useCallback(() => {
    receiveShipmentLoadRequestRef.current += 1
    Object.values(receiveLocationSearchDebounceRef.current || {}).forEach((timerId) => {
      clearTimeout(timerId)
    })
    receiveLocationSearchDebounceRef.current = {}
    receiveLocationDropdownRefs.current = {}
    setActiveReceiveLocationDropdown({ productId: '', field: '' })
    setIsReceiveShipmentModalOpen(false)
    setOpeningInTransitShipmentId('')
    setActiveInTransitShipment(null)
    setInTransitBodegas([])
    setInTransitDivisions([])
    setInTransitSubdivisions([])
    setInTransitSubdivisionsLoading(false)
    setReceiveLocationsError('')
    setReceiveShipmentDraftByProductId({})
    setReceiveShipmentError('')
    setReceiveShipmentShowErrors(false)
    setReceiveShipmentSubmitting(false)
    setReceiveShipmentShowSummary(false)
    setReceiveShipmentHasGeneralIssue(false)
    setReceiveShipmentGeneralNote('')
    setReceiveShipmentFilter('')
    setReceiveShipmentSort('default')
    setReceiveShipmentSortOpen(false)
  }, [])

  useEffect(() => {
    if (!receiveShipmentSortOpen) return undefined
    const handleClick = (event) => {
      if (receiveSortDropdownRef.current && !receiveSortDropdownRef.current.contains(event.target)) {
        setReceiveShipmentSortOpen(false)
      }
    }
    window.addEventListener('mousedown', handleClick, true)
    return () => window.removeEventListener('mousedown', handleClick, true)
  }, [receiveShipmentSortOpen])

  useEffect(() => {
    const shipmentId = normalizeId(activeInTransitShipment?.id)
    if (!shipmentId || !isReceiveShipmentModalOpen) return

    clearTimeout(receiveShipmentDraftSaveDebounceRef.current)
    const saveDraft = ({ keepalive = false } = {}) => {
      receiveShipmentPendingDraftSaveRef.current = null
      if (!token || !shipmentId) return
      const items = {}
      Object.values(receiveShipmentDraftByProductId).forEach((row) => {
        const pid = normalizeId(row?.producto_id)
        if (!pid) return
        // La ubicacion que cuenta es la del selector de la fila (igual que al
        // confirmar, ver receiveShipmentRows). Antes se guardaba `ubicaciones`
        // del borrador, que solo traia la sugerencia inicial: lo que el
        // usuario elegia nunca llegaba al servidor y al reabrir se perdia.
        // Mientras el selector aun no se hidrata (catalogos cargando) se
        // conserva lo ya guardado para no borrarlo.
        const selectedSubdivisionId = normalizeId(row?.location_draft_subdivision_id)
        const receivedQty = toPositiveInt(row?.cantidad_recibida, 0)
        const ubicaciones = selectedSubdivisionId
          ? (receivedQty > 0 ? [{ subdivision_id: selectedSubdivisionId, cantidad: receivedQty }] : [])
          : (Array.isArray(row?.ubicaciones) ? row.ubicaciones : [])
        items[pid] = {
          cantidad_recibida: row?.cantidad_recibida ?? null,
          recepcion_revisada: Boolean(row?.recepcion_revisada),
          novedad: String(row?.novedad || '').trim(),
          ubicaciones: row?.location_por_ubicar ? [] : ubicaciones,
          por_ubicar: Boolean(row?.location_por_ubicar),
        }
      })
      // Los envios de importacion tienen su propio borrador: antes se mandaban
      // al endpoint de traslados, respondia 404 y el avance se perdia.
      const isImportacionEnvio = activeInTransitShipment?._source === 'importacion'
      const draftUrl = isImportacionEnvio
        ? `${API_URL}/importaciones/importaciones/envios/${encodeURIComponent(normalizeId(activeInTransitShipment?.envio_id) || shipmentId)}/borrador-recepcion/`
        : `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(shipmentId)}/borrador-recepcion/`
      const meta = {
        tiene_novedad_general: Boolean(receiveShipmentHasGeneralIssue),
        nota_general: String(receiveShipmentGeneralNote || ''),
      }
      void authFetch(
        draftUrl,
        { method: 'PATCH', body: JSON.stringify({ items, ...meta }), keepalive },
        token
      )
        .then((response) => {
          if (!response?.ok) return
          // Ya esta en el servidor: el avance que se rescato del navegador
          // (version vieja de la app) ya no hace falta alli.
          // (No mientras quede alguna ubicacion del respaldo sin aplicar.)
          const legacyPending = Object.values(receiveShipmentDraftByProductId || {}).some(
            (row) => normalizeId(row?.legacy_location_subdivision_id)
          )
          if (!legacyPending) {
            try { localStorage.removeItem(`rs_draft_${shipmentId}`) } catch { /* noop */ }
          }
          // Mantener la lista en memoria al dia para que al reabrir el envio
          // sin recargar se vea el ultimo avance guardado.
          setInTransitShipments((prev) => (Array.isArray(prev)
            ? prev.map((row) => (
              normalizeId(row?.id) === shipmentId && row?._source === activeInTransitShipment?._source
                ? { ...row, borrador_recepcion: { ...items, __meta__: meta } }
                : row
            ))
            : prev))
        })
        .catch(() => {})
    }
    receiveShipmentPendingDraftSaveRef.current = saveDraft
    receiveShipmentDraftSaveDebounceRef.current = setTimeout(saveDraft, 1500)
  }, [
    receiveShipmentDraftByProductId,
    receiveShipmentHasGeneralIssue,
    receiveShipmentGeneralNote,
    activeInTransitShipment,
    isReceiveShipmentModalOpen,
    token,
  ])

  // Cerrar la pestana, recargar o mandar la app al fondo (telefono) dentro de
  // la espera del debounce ya no pierde los ultimos cambios.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const flushPendingDraft = () => {
      const pending = receiveShipmentPendingDraftSaveRef.current
      if (!pending) return
      clearTimeout(receiveShipmentDraftSaveDebounceRef.current)
      pending({ keepalive: true })
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushPendingDraft()
    }
    window.addEventListener('pagehide', flushPendingDraft)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('pagehide', flushPendingDraft)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])

  const openReceiveShipmentModalShell = useCallback(({ shipmentId, shipment, draftByProductId = {} }) => {
    const nextLoadRequestId = receiveShipmentLoadRequestRef.current + 1
    receiveShipmentLoadRequestRef.current = nextLoadRequestId

    setOpeningInTransitShipmentId(shipmentId)
    setReceiveShipmentError('')
    setInTransitBodegas([])
    setInTransitDivisions([])
    setInTransitSubdivisions([])
    setInTransitSubdivisionsLoading(true)
    setReceiveLocationsError('')
    setReceiveShipmentDraftByProductId(draftByProductId)
    setActiveInTransitShipment(shipment)
    setReceiveShipmentShowSummary(false)
    setReceiveShipmentHasGeneralIssue(false)
    setReceiveShipmentGeneralNote('')
    setIsInTransitShipmentsOpen(false)
    setIsReceiveShipmentModalOpen(true)

    return nextLoadRequestId
  }, [])

  const randomInspectionApplyServerRef = useRef(null)
  const randomInspectionCompletedElsewhereRef = useRef(null)

  // Guarda en el servidor solo lo que cambio en ESTE dispositivo (productos
  // editados y, si cambio, en que paso/fase va) junto con la version que
  // tiene. Si otro dispositivo guardo algo antes, el servidor responde 409
  // con su estado: se adopta para lo que aca no se toco y se reintenta.
  const flushRandomInspectionDraft = useCallback((options = {}) => {
    const {
      includeAllItems = false,
      meta = null,
      reveal = false,
      includeInspection = false,
      keepalive = false,
    } = options
    if (randomInspectionSaveTimerRef.current) {
      clearTimeout(randomInspectionSaveTimerRef.current)
      randomInspectionSaveTimerRef.current = null
    }
    const inspectionId = normalizeId(randomInspectionActiveIdRef.current)
    if (!token || !inspectionId) return Promise.resolve(null)

    const dirtyItems = randomInspectionDirtyItemsRef.current
    const sentSeqById = new Map()
    const items = (randomInspectionRowsRef.current || [])
      .filter((row) => includeAllItems || dirtyItems.has(normalizeId(row?.row_id || row?.id)))
      .map((row) => {
        const rowId = normalizeId(row?.row_id || row?.id)
        if (dirtyItems.has(rowId)) sentSeqById.set(rowId, dirtyItems.get(rowId))
        return buildRandomInspectionItemDraftPayload(row)
      })

    const metaPayload = { ...randomInspectionMetaRef.current, ...(meta || {}) }
    const metaSignature = JSON.stringify(metaPayload)
    const sendMeta = Boolean(meta) || (
      randomInspectionMetaDirtyRef.current &&
      metaSignature !== randomInspectionLastSentMetaRef.current
    )
    randomInspectionMetaDirtyRef.current = false
    if (!items.length && !sendMeta && !reveal && !includeInspection) return Promise.resolve(null)
    if (sendMeta) randomInspectionLastSentMetaRef.current = metaSignature

    const body = {
      items,
      ...(sendMeta ? metaPayload : {}),
      ...(reveal ? { revelar: true } : {}),
      ...(includeInspection ? { incluir_inspeccion: true } : {}),
    }

    const isStillActive = () => normalizeId(randomInspectionActiveIdRef.current) === inspectionId

    const run = async () => {
      let version = isStillActive() ? randomInspectionVersionRef.current : null
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await authFetch(
          `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/borrador/`,
          {
            method: 'PATCH',
            body: JSON.stringify({ ...body, version }),
            keepalive,
          },
          token
        )
        const payload = await response.json().catch(() => ({}))
        if (response.ok) {
          const nextVersion = Number(payload?.version)
          if (Number.isFinite(nextVersion) && isStillActive()) {
            randomInspectionVersionRef.current = nextVersion
          }
          sentSeqById.forEach((seq, rowId) => {
            if (dirtyItems.get(rowId) === seq) dirtyItems.delete(rowId)
          })
          return { ok: true, payload }
        }
        if (response.status === 409 && payload?.completed) {
          if (isStillActive()) randomInspectionCompletedElsewhereRef.current?.()
          return { ok: false, completed: true }
        }
        if (response.status === 409 && payload?.conflict && payload?.inspection) {
          version = Number(payload.inspection?.borrador_version)
          if (isStillActive()) randomInspectionApplyServerRef.current?.(payload.inspection)
          // Con todos los productos no se reintenta: se mandarian los
          // valores viejos de este dispositivo encima de los del otro.
          if (includeAllItems) return { ok: false, conflict: true }
          continue
        }
        if (sendMeta) randomInspectionMetaDirtyRef.current = true
        return { ok: false, payload }
      }
      return { ok: false, conflict: true }
    }

    const next = randomInspectionSaveQueueRef.current
      .then(run, run)
      .catch(() => {
        // El envio fallo (sin conexion): lo pendiente se queda marcado para
        // mandarse solo cuando vuelva el internet.
        if (sendMeta) randomInspectionMetaDirtyRef.current = true
        setIsInspectionOffline(true)
        return { ok: false }
      })
    randomInspectionSaveQueueRef.current = next
    return next
  }, [token])

  // Cerrar la pestana, recargar o mandar la app al fondo con cambios aun en
  // espera del debounce: se guardan de inmediato.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const flushPending = () => {
      if (!randomInspectionSaveTimerRef.current && randomInspectionDirtyItemsRef.current.size === 0) return
      void flushRandomInspectionDraft({ keepalive: true })
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushPending()
    }
    window.addEventListener('pagehide', flushPending)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      window.removeEventListener('pagehide', flushPending)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [flushRandomInspectionDraft])

  const scheduleRandomInspectionDraftSave = useCallback(() => {
    if (randomInspectionSaveTimerRef.current) clearTimeout(randomInspectionSaveTimerRef.current)
    randomInspectionSaveTimerRef.current = setTimeout(() => {
      randomInspectionSaveTimerRef.current = null
      void flushRandomInspectionDraft()
    }, RANDOM_INSPECTION_DRAFT_SAVE_DEBOUNCE_MS)
  }, [flushRandomInspectionDraft])

  // Volvio el internet: se guarda solo lo que quedo pendiente mientras no habia.
  useEffect(() => {
    if (isInspectionOffline) return
    if (
      randomInspectionDirtyItemsRef.current.size > 0 ||
      randomInspectionMetaDirtyRef.current
    ) {
      void flushRandomInspectionDraft()
    }
  }, [isInspectionOffline, flushRandomInspectionDraft])

  const markRandomInspectionItemDirty = useCallback((itemId) => {
    const normalizedItemId = normalizeId(itemId)
    if (!normalizedItemId) return
    randomInspectionEditSeqRef.current += 1
    randomInspectionDirtyItemsRef.current.set(normalizedItemId, randomInspectionEditSeqRef.current)
    scheduleRandomInspectionDraftSave()
  }, [scheduleRandomInspectionDraftSave])

  // Paso, fase (conteo/resumen) y nota general tambien viven en el
  // servidor, para retomar en otro dispositivo donde se quedo.
  const activeRandomInspectionId = normalizeId(activeRandomInspection?.id)
  const activeRandomInspectionStatus = String(activeRandomInspection?.estado || '').trim().toLowerCase()
  useEffect(() => {
    if (!isRandomInspectionModalOpen || randomInspectionMode !== 'review') return
    if (!activeRandomInspectionId || activeRandomInspectionStatus === 'completada') return
    const signature = JSON.stringify({
      paso_actual: randomInspectionStepIndex,
      fase: randomInspectionShowSummary ? 'resumen' : 'conteo',
      tiene_novedad: randomInspectionHasGeneralIssue,
      nota_general: randomInspectionHasGeneralIssue ? randomInspectionGeneralNote : '',
    })
    if (signature === randomInspectionLastSentMetaRef.current) return
    randomInspectionMetaDirtyRef.current = true
    scheduleRandomInspectionDraftSave()
  }, [
    activeRandomInspectionId,
    activeRandomInspectionStatus,
    isRandomInspectionModalOpen,
    randomInspectionGeneralNote,
    randomInspectionHasGeneralIssue,
    randomInspectionMode,
    randomInspectionShowSummary,
    randomInspectionStepIndex,
    scheduleRandomInspectionDraftSave,
  ])

  const closeRandomInspectionModal = useCallback(() => {
    // Lo que se conto aca y aun no se guardo se manda antes de cerrar.
    if (
      randomInspectionDirtyItemsRef.current.size > 0 ||
      randomInspectionMetaDirtyRef.current ||
      randomInspectionSaveTimerRef.current
    ) {
      void flushRandomInspectionDraft()
    }
    if (randomInspectionSaveTimerRef.current) {
      clearTimeout(randomInspectionSaveTimerRef.current)
      randomInspectionSaveTimerRef.current = null
    }
    randomInspectionDirtyItemsRef.current = new Map()
    randomInspectionMetaDirtyRef.current = false
    randomInspectionLastSentMetaRef.current = ''
    randomInspectionVersionRef.current = null
    randomInspectionLocationsSignatureRef.current = ''
    randomInspectionActiveIdRef.current = ''
    randomInspectionSubmittingRef.current = false
    setIsRandomInspectionModalOpen(false)
    setActiveRandomInspection(null)
    setRandomInspectionDraftByItemId({})
    setRandomInspectionMode('review')
    setRandomInspectionStepIndex(0)
    setRandomInspectionShowSummary(false)
    setRandomInspectionSearch('')
    setRandomInspectionAdd(null)
    setRandomInspectionError('')
    setRandomInspectionSubmitting(false)
    setRandomInspectionLoading(false)
    setRandomInspectionHasGeneralIssue(false)
    setRandomInspectionGeneralNote('')
  }, [flushRandomInspectionDraft])

  const buildRandomInspectionDraft = useCallback((inspection) => {
    const rows = Array.isArray(inspection?.items) ? inspection.items : []
    return rows.reduce((acc, item) => {
      const itemId = normalizeId(item?.id)
      if (!itemId) return acc
      const savedLocations = Array.isArray(item?.conteo_ubicaciones) ? item.conteo_ubicaciones : []
      const locationCounts = savedLocations
        .reduce((counts, entry) => {
          const key = String(entry?.key || '').trim()
          if (!key || entry?.cantidad_contada == null) return counts
          counts[key] = String(toPositiveInt(entry.cantidad_contada, 0))
          return counts
        }, {})
      const locationsNotFound = savedLocations.reduce((marks, entry) => {
        const key = String(entry?.key || '').trim()
        if (key && entry?.no_encontrado) marks[key] = true
        return marks
      }, {})
      acc[itemId] = {
        id: itemId,
        cantidad_reportada_input: item?.cantidad_reportada == null
          ? ''
          : String(toPositiveInt(item?.cantidad_reportada, 0)),
        cantidad_reportada_por_ubicacion: locationCounts,
        ubicaciones_no_encontradas: locationsNotFound,
        observacion: String(item?.observacion || '').trim(),
      }
      return acc
    }, {})
  }, [])

  const buildRandomInspectionVerificationDraft = useCallback((inspection) => {
    const rows = Array.isArray(inspection?.items) ? inspection.items : []
    return rows.reduce((acc, item) => {
      const itemId = normalizeId(item?.id)
      if (!itemId) return acc
      const reviewState = String(item?.estado_revision || '').trim().toLowerCase()
      if (reviewState !== 'no_coincide') return acc
      const verificationState = String(item?.verificacion_estado || '').trim().toLowerCase()
      acc[itemId] = {
        id: itemId,
        accion: verificationState === 'rechazada' ? 'rechazar' : 'aprobar',
        cantidad_confirmada: toPositiveInt(
          item?.cantidad_confirmada,
          item?.cantidad_reportada == null
            ? toPositiveInt(item?.cantidad_esperada, 0)
            : toPositiveInt(item?.cantidad_reportada, 0)
        ),
        nota_verificacion: String(item?.nota_verificacion || '').trim(),
      }
      return acc
    }, {})
  }, [])

  // Adopta lo que dice el servidor para todo lo que no se edito en ESTE
  // dispositivo (lo editado aca todavia no llego al servidor y es mas nuevo).
  const applyServerRandomInspection = useCallback((serverInspection) => {
    if (!serverInspection || typeof serverInspection !== 'object') return
    const serverVersion = Number(serverInspection?.borrador_version)
    if (Number.isFinite(serverVersion)) randomInspectionVersionRef.current = serverVersion
    randomInspectionLocationsSignatureRef.current = buildInspectionLocationsSignature(serverInspection)
    const dirtyItems = randomInspectionDirtyItemsRef.current
    const serverDraft = buildRandomInspectionDraft(serverInspection)
    setActiveRandomInspection((prev) => mergeRandomInspectionFromServer(prev, serverInspection))
    setRandomInspectionDraftByItemId((prev) => {
      const next = { ...(prev || {}) }
      Object.entries(serverDraft).forEach(([itemId, draft]) => {
        if (dirtyItems.has(itemId)) return
        next[itemId] = { ...(prev?.[itemId] || {}), ...draft }
      })
      return next
    })
  }, [buildRandomInspectionDraft])

  const handleRandomInspectionCompletedElsewhere = useCallback(() => {
    randomInspectionDirtyItemsRef.current = new Map()
    randomInspectionMetaDirtyRef.current = false
    closeRandomInspectionModal()
    toast.current?.show({
      severity: 'info',
      summary: 'Inspección aleatoria',
      detail: 'Esta inspección ya se envió desde otro dispositivo.',
      life: 4200,
    })
    if (token) {
      void fetchRemindersFromBackend(token, { fresh: true })
        .then((remoteReminders) => setReminders(remoteReminders))
        .catch(() => {})
    }
  }, [closeRandomInspectionModal, token])

  useEffect(() => {
    randomInspectionApplyServerRef.current = applyServerRandomInspection
    randomInspectionCompletedElsewhereRef.current = handleRandomInspectionCompletedElsewhere
  }, [applyServerRandomInspection, handleRandomInspectionCompletedElsewhere])

  // Mientras la inspeccion esta abierta se trae lo que se haya guardado desde
  // otro dispositivo (antes el modal nunca se refrescaba y se podia enviar
  // con cantidades viejas). No mueve al usuario de paso: solo actualiza valores.
  useEffect(() => {
    if (!isRandomInspectionModalOpen || randomInspectionMode !== 'review' || !token) return undefined
    if (!activeRandomInspectionId || activeRandomInspectionStatus === 'completada') return undefined

    let cancelled = false
    let inFlight = false
    let lastFullSyncAt = Date.now()
    const syncFromServer = async ({ forceFull = false } = {}) => {
      if (cancelled || inFlight || randomInspectionSubmittingRef.current) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      inFlight = true
      try {
        // Primero lo liviano: si nadie cambio nada no se trae la revision.
        if (!forceFull && Date.now() - lastFullSyncAt < RANDOM_INSPECTION_FULL_SYNC_MS) {
          const versionResponse = await authFetch(
            `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(activeRandomInspectionId)}/version/`,
            {},
            token
          )
          if (navigator.onLine !== false) setIsInspectionOffline(false)
          if (versionResponse.ok) {
            const versionPayload = await versionResponse.json().catch(() => ({}))
            const estado = String(versionPayload?.estado || '').trim().toLowerCase()
            const remoteVersion = Number(versionPayload?.version)
            const localVersion = Number(randomInspectionVersionRef.current)
            if (
              estado !== 'completada' &&
              Number.isFinite(remoteVersion) &&
              Number.isFinite(localVersion) &&
              remoteVersion <= localVersion
            ) return
          }
        }
        lastFullSyncAt = Date.now()
        const response = await authFetch(
          `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(activeRandomInspectionId)}/`,
          {},
          token
        )
        if (navigator.onLine !== false) setIsInspectionOffline(false)
        if (!response.ok) return
        const payload = await response.json().catch(() => ({}))
        const serverInspection = payload?.inspection
        if (cancelled || !serverInspection || randomInspectionSubmittingRef.current) return
        if (normalizeId(randomInspectionActiveIdRef.current) !== activeRandomInspectionId) return
        if (String(serverInspection?.estado || '').trim().toLowerCase() === 'completada') {
          handleRandomInspectionCompletedElsewhere()
          return
        }
        const serverVersion = Number(serverInspection?.borrador_version)
        const localVersion = Number(randomInspectionVersionRef.current)
        if (!Number.isFinite(serverVersion)) return
        // Tambien se trae si solo cambiaron las ubicaciones de algun producto
        // (desde Inventario le agregaron una), aunque la version sea la misma.
        const locationsChanged =
          buildInspectionLocationsSignature(serverInspection) !== randomInspectionLocationsSignatureRef.current
        if (Number.isFinite(localVersion) && serverVersion <= localVersion && !locationsChanged) return
        // Se adopta lo de los demas aunque aca haya cambios sin guardar: lo
        // editado en ESTE dispositivo no se pisa (applyServerRandomInspection
        // lo salta) y al guardarlo se suma producto por producto.
        applyServerRandomInspection(serverInspection)
      } catch {
        // Sin conexion: se avisa y se reintenta en el siguiente ciclo.
        if (!cancelled) setIsInspectionOffline(true)
      } finally {
        inFlight = false
      }
    }

    const intervalId = window.setInterval(() => { void syncFromServer() }, RANDOM_INSPECTION_SYNC_MS)
    const handleFocus = () => { void syncFromServer({ forceFull: true }) }
    window.addEventListener('focus', handleFocus)
    document.addEventListener('visibilitychange', handleFocus)
    return () => {
      cancelled = true
      window.clearInterval(intervalId)
      window.removeEventListener('focus', handleFocus)
      document.removeEventListener('visibilitychange', handleFocus)
    }
  }, [
    activeRandomInspectionId,
    activeRandomInspectionStatus,
    applyServerRandomInspection,
    handleRandomInspectionCompletedElsewhere,
    isRandomInspectionModalOpen,
    randomInspectionMode,
    token,
  ])

  const enrichRandomInspectionWithProductLocations = useCallback(
    async (inspection) => {
      const rows = Array.isArray(inspection?.items) ? inspection.items : []
      if (!token || !rows.length) return inspection

      const rowsMissingLocations = rows.filter((item) => {
        const locations = Array.isArray(item?.ubicaciones_bodega) ? item.ubicaciones_bodega : []
        return locations.length <= 0
      })
      if (!rowsMissingLocations.length) return inspection

      const uniqueProductIds = Array.from(
        new Set(
          rowsMissingLocations
            .map((item) => normalizeId(item?.producto_id))
            .filter(Boolean)
        )
      )
      if (!uniqueProductIds.length) return inspection

      const productLocationMap = new Map()
      await Promise.all(uniqueProductIds.map(async (productId) => {
        const response = await authFetch(
          `${API_URL}/productos/listado/${encodeURIComponent(productId)}/?include_inventory_context=1`,
          {},
          token
        )
        if (!response.ok) return
        const payload = await response.json().catch(() => ({}))
        productLocationMap.set(String(productId), payload)
      }))

      const nextItems = rows.map((item) => {
        const currentLocations = Array.isArray(item?.ubicaciones_bodega) ? item.ubicaciones_bodega : []
        if (currentLocations.length > 0) return item

        const productPayload = productLocationMap.get(normalizeId(item?.producto_id))
        const locations = buildInspectionLocationsFromProductPayload(productPayload, item?.sucursal_id)
        if (!locations.length) return item

        return {
          ...item,
          ubicaciones_bodega: locations.map((location) => ({
            sucursal_id: location.sucursal_id,
            subdivision_id: location.subdivision_id,
            sucursal_nombre: location.sucursal_nombre,
            bodega_nombre: location.bodega_nombre,
            division_nombre: location.division_nombre,
            subdivision_nombre: location.subdivision_nombre,
            cantidad: location.cantidad,
            label: location.label,
          })),
          ubicacion_bodega: locations.map((location) => `${location.label} (${toPositiveInt(location?.cantidad, 0)} uds)`).join('\n'),
        }
      })

      return {
        ...inspection,
        items: nextItems,
      }
    },
    [token]
  )

  const fetchRandomInspectionDetail = useCallback(
    async (inspectionId) => {
      const normalizedInspectionId = normalizeId(inspectionId)
      if (!token || !normalizedInspectionId) return null
      const response = await authFetch(
        `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(normalizedInspectionId)}/`,
        {},
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(
          String(payload?.detail || '').trim() || 'No se pudo cargar la inspecci\u00f3n aleatoria.'
        )
      }
      const inspection = payload?.inspection
      if (!inspection || typeof inspection !== 'object') {
        throw new Error('La inspecci\u00f3n aleatoria no tiene datos v\u00e1lidos.')
      }
      return enrichRandomInspectionWithProductLocations(inspection)
    },
    [enrichRandomInspectionWithProductLocations, token]
  )

  const handleOpenRandomInspectionFromReminder = useCallback(
    async (reminder) => {
      if (!token) return false
      const inspectionId = normalizeId(reminder?.context?.id)
      if (!inspectionId) {
        showErrorToast('No se encontr\u00f3 la inspecci\u00f3n asociada a este recordatorio.')
        return false
      }

      const reminderKind = normalizeId(reminder?.kind)
      const isVerifyReminder = reminderKind === RANDOM_INSPECTION_VERIFY_KIND
      const isAdminSummaryReminder = reminderKind === RANDOM_INSPECTION_ADMIN_SUMMARY_KIND
      if ((isVerifyReminder || isAdminSummaryReminder) && typeof onOpenInventoryReviewSection === 'function') {
        const opened = onOpenInventoryReviewSection(isVerifyReminder ? inspectionId : undefined)
        return opened !== false
      }

      setRandomInspectionError('')
      setRandomInspectionLoading(true)
      setRandomInspectionMode(isVerifyReminder ? 'verify' : 'review')
      setRandomInspectionStepIndex(0)
      setRandomInspectionShowSummary(false)
      setRandomInspectionHasGeneralIssue(false)
      setRandomInspectionGeneralNote('')
      setIsRandomInspectionModalOpen(true)
      try {
        const inspection = await fetchRandomInspectionDetail(inspectionId)
        const inspectionStatus = String(inspection?.estado || '').trim().toLowerCase()
        if (!isVerifyReminder && inspectionStatus === 'completada') {
          closeRandomInspectionModal()
          showErrorToast('Esta inspección ya fue enviada y no puede volver a realizarse.')
          return false
        }
        randomInspectionDirtyItemsRef.current = new Map()
        randomInspectionMetaDirtyRef.current = false
        randomInspectionActiveIdRef.current = normalizeId(inspection?.id)
        const serverVersion = Number(inspection?.borrador_version)
        randomInspectionVersionRef.current = Number.isFinite(serverVersion) ? serverVersion : null
        randomInspectionLocationsSignatureRef.current = buildInspectionLocationsSignature(inspection)
        setActiveRandomInspection(inspection)
        if (isVerifyReminder) {
          setRandomInspectionDraftByItemId(buildRandomInspectionVerificationDraft(inspection))
        } else {
          // El servidor es siempre la fuente de verdad (incluido el conteo por
          // ubicacion y en que paso/fase se iba): asi se continua exactamente
          // donde se quedo, aunque haya sido en otro dispositivo.
          setRandomInspectionDraftByItemId(buildRandomInspectionDraft(inspection))
          const serverStep = toPositiveInt(inspection?.borrador_paso_actual, 0)
          if (serverStep > 0) setRandomInspectionStepIndex(serverStep)
          const serverPhase = String(inspection?.borrador_fase || '').trim().toLowerCase()
          // conteo_revelado solo puede venir en true de una inspeccion que haya
          // quedado a medias con el flujo anterior (ya no lo activamos nosotros):
          // en ese caso se retoma directo en el resumen, sin fase de correccion.
          const resumesInSummary = Boolean(inspection?.conteo_revelado) && serverPhase !== 'conteo'
          if (resumesInSummary) setRandomInspectionShowSummary(true)
          if (inspection?.borrador_tiene_novedad) {
            setRandomInspectionHasGeneralIssue(true)
            setRandomInspectionGeneralNote(String(inspection?.borrador_nota_general || ''))
          }
          randomInspectionLastSentMetaRef.current = JSON.stringify({
            paso_actual: serverStep,
            fase: resumesInSummary ? 'resumen' : 'conteo',
            tiene_novedad: Boolean(inspection?.borrador_tiene_novedad),
            nota_general: inspection?.borrador_tiene_novedad ? String(inspection?.borrador_nota_general || '') : '',
          })
        }
        return true
      } catch (error) {
        closeRandomInspectionModal()
        showErrorToast(error?.message || 'No se pudo abrir la inspecci\u00f3n aleatoria.')
        return false
      } finally {
        setRandomInspectionLoading(false)
      }
    },
    [
      buildRandomInspectionDraft,
      buildRandomInspectionVerificationDraft,
      closeRandomInspectionModal,
      fetchRandomInspectionDetail,
      onOpenInventoryReviewSection,
      showErrorToast,
      token,
    ]
  )

  // Pildora "Revision pendiente": inspecciones aleatorias (por hacer o por
  // verificar) que ya llegaron a su hora y siguen pendientes para el usuario.
  // El resumen administrativo es solo informativo y no cuenta.
  const pendingReviewReminders = useMemo(
    () => randomInspectionReminders.filter(
      (reminder) => normalizeId(reminder?.kind) !== RANDOM_INSPECTION_ADMIN_SUMMARY_KIND
    ),
    [randomInspectionReminders]
  )
  // El administrador ve todas las revisiones en curso (de cualquier usuario o
  // sucursal) y escoge cual abrir; los demas ven solo las suyas.
  const [adminReviewsInProgress, setAdminReviewsInProgress] = useState([])
  const [isPendingReviewsOpen, setIsPendingReviewsOpen] = useState(false)
  const loadAdminReviewsInProgress = useCallback(async () => {
    if (!token || !isAdministrator) {
      setAdminReviewsInProgress([])
      return
    }
    try {
      const response = await authFetch(
        `${API_URL}/recordatorios/inspeccion-aleatoria/admin/en-curso/`,
        {},
        token
      )
      if (!response.ok) return
      const payload = await response.json().catch(() => ({}))
      setAdminReviewsInProgress(parseApiList(payload))
    } catch {
      // Se conserva la lista anterior; se reintenta en el siguiente ciclo.
    }
  }, [isAdministrator, token])

  useEffect(() => {
    if (!token || !isAdministrator) {
      setAdminReviewsInProgress([])
      return undefined
    }
    void loadAdminReviewsInProgress()
    const timerId = window.setInterval(() => void loadAdminReviewsInProgress(), 20000)
    return () => window.clearInterval(timerId)
  }, [isAdministrator, loadAdminReviewsInProgress, token])

  useEffect(() => {
    if (isPendingReviewsOpen) void loadAdminReviewsInProgress()
  }, [isPendingReviewsOpen, loadAdminReviewsInProgress])

  const pendingReviewItems = useMemo(() => {
    if (isAdministrator) {
      return adminReviewsInProgress.map((row) => ({
        key: `admin-review-${normalizeId(row?.id)}`,
        title: `Revisión de ${String(row?.usuario_nombre || '').trim() || 'usuario'}`,
        metas: [
          String(row?.descripcion || '').trim(),
          Array.isArray(row?.sucursales) && row.sucursales.length
            ? `Sucursal: ${row.sucursales.join(', ')}`
            : '',
          row?.fecha_programada ? `Fecha: ${formatDate(row.fecha_programada)}` : '',
        ].filter(Boolean),
        badge: (() => {
          const base = {
            completada: { label: 'Completada', tone: 'done' },
            en_revision: { label: 'En curso', tone: 'active' },
            sin_iniciar: { label: 'Sin iniciar', tone: 'idle' },
          }[String(row?.avance || '')]
          if (!base) return null
          const total = Number(row?.conteo_max) || 0
          const numero = Number(row?.conteo_numero) || 0
          if (!total || !numero) return base
          const detalle = `${numero}/${total}`
          return { ...base, label: `${base.label} (${detalle})` }
        })(),
        onOpen: () => {
          if (typeof onOpenInventoryReviewSection === 'function') {
            onOpenInventoryReviewSection(normalizeId(row?.id))
          }
        },
      }))
    }
    return pendingReviewReminders.map((reminder) => {
      const isVerify = normalizeId(reminder?.kind) === RANDOM_INSPECTION_VERIFY_KIND
      const description = String(reminder?.description || '').trim()
      const timestamp = getReminderTimestamp(reminder)
      return {
        key: `pending-review-${normalizeId(reminder?.id)}`,
        title: isVerify ? 'Verificar inspección' : 'Inspección aleatoria',
        metas: [
          description,
          Number.isFinite(timestamp) ? `Fecha: ${formatDate(new Date(timestamp).toISOString())}` : '',
        ].filter(Boolean),
        onOpen: () => void handleOpenRandomInspectionFromReminder(reminder),
      }
    })
  }, [
    adminReviewsInProgress,
    handleOpenRandomInspectionFromReminder,
    isAdministrator,
    onOpenInventoryReviewSection,
    pendingReviewReminders,
  ])
  const hasPendingReviews = pendingReviewItems.length > 0
  const pendingReviewsRef = useRef(null)
  const inTransitPill = usePillExit(canOpenInTransitShipments && hasInTransitShipments)
  const pendingShipmentsPill = usePillExit(canDecideTransferRequest && hasPendingShipments)
  const pendingReviewsPill = usePillExit(hasPendingReviews)

  useEffect(() => {
    if (hasPendingReviews) return
    setIsPendingReviewsOpen(false)
  }, [hasPendingReviews])

  useEffect(() => {
    if (!isPendingReviewsOpen) return undefined
    const handleClickOutside = (event) => {
      if (pendingReviewsRef.current?.contains(event.target)) return
      setIsPendingReviewsOpen(false)
    }
    const handleEscape = (event) => {
      if (event.key === 'Escape') setIsPendingReviewsOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside, true)
    document.addEventListener('touchstart', handleClickOutside, { passive: true })
    window.addEventListener('keydown', handleEscape)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside, true)
      document.removeEventListener('touchstart', handleClickOutside)
      window.removeEventListener('keydown', handleEscape)
    }
  }, [isPendingReviewsOpen])

  const handlePendingReviewsClick = useCallback(() => {
    // Siempre se abre la lista para escoger cual revision abrir.
    setIsInTransitShipmentsOpen(false)
    setIsPendingShipmentsOpen(false)
    setIsPendingReviewsOpen((open) => !open)
  }, [])

  // Los avisos del dock van siempre como icono + numero; el nombre sale al
  // pasar el mouse (data-title).

  useEffect(
    () => () => {
      Object.values(receiveLocationSearchDebounceRef.current || {}).forEach((timerId) => {
        clearTimeout(timerId)
      })
      receiveLocationSearchDebounceRef.current = {}
      receiveLocationDropdownRefs.current = {}
    },
    []
  )

  useEffect(() => {
    const activeProductId = normalizeId(activeReceiveLocationDropdown?.productId)
    const activeField = String(activeReceiveLocationDropdown?.field || '').trim().toLowerCase()
    if (!activeProductId || !activeField || !isReceiveShipmentModalOpen) return undefined

    const key = buildReceiveLocationDropdownKey(activeProductId, activeField)
    const handleMouseDown = (event) => {
      const node = receiveLocationDropdownRefs.current?.[key]
      if (!node || node.contains(event.target)) return
      if (receiveLocationPortalPanelRef.current?.contains(event.target)) return
      setReceiveLocationPanelRect(null)
      setActiveReceiveLocationDropdown({ productId: '', field: '' })
    }

    document.addEventListener('mousedown', handleMouseDown, true)
    return () => document.removeEventListener('mousedown', handleMouseDown, true)
  }, [
    activeReceiveLocationDropdown,
    buildReceiveLocationDropdownKey,
    isReceiveShipmentModalOpen,
  ])

  const resolveProviderReminderRecipients = useCallback(
    async (providerBranchId) => {
      const normalizedProviderBranchId = normalizeId(providerBranchId)
      if (!token || !normalizedProviderBranchId) return []

      try {
        const rows = []
        let url = `${API_URL}/usuarios/listado/destinatarios/?page_size=200`
        while (url) {
          const response = await authFetch(url, {}, token)
          if (!response.ok) return []

          const payload = await response.json().catch(() => ({}))
          if (Array.isArray(payload)) {
            rows.push(...payload)
            url = null
          } else {
            rows.push(...parseApiList(payload))
            url = payload?.next || null
          }
        }

        const seenUserIds = new Set()
        const recipients = []
        rows.forEach((item) => {
          const hasSalidaPermission = (Array.isArray(item?.permisos_resumen) ? item.permisos_resumen : []).some(
            (permission) => {
              if (normalizeString(permission?.modulo) !== 'movimientos_salidas') return false
              return Boolean(
                permission?.puede_crear ||
                permission?.puede_actualizar ||
                permission?.puede_leer
              )
            }
          )
          if (!hasSalidaPermission) return

          const recipient = sanitizeRecipient({
            id:
              item?.id ||
              item?.usuario_id ||
              item?.user_id ||
              item?.usuarioInternoId ||
              item?.usuario_interno_id,
            name: formatCurrentUserName(item),
          })
          if (!recipient?.id) return

          const normalizedRecipientId = normalizeId(recipient.id)
          if (!normalizedRecipientId || seenUserIds.has(normalizedRecipientId)) return

          const moduleScopes = normalizeModuleScopes(item?.sucursales_por_modulo)
          const hasScopedAccess = hasModuleBranchAccess(
            {
              moduleScopes,
            },
            'movimientos_salidas',
            normalizedProviderBranchId
          )
          const hasAssignedBranch = (Array.isArray(item?.sucursales) ? item.sucursales : []).some(
            (branch) => normalizeId(branch?.id) === normalizedProviderBranchId
          )
          const hasAccess = hasScopedAccess || hasAssignedBranch
          if (!hasAccess) return

          seenUserIds.add(normalizedRecipientId)
          recipients.push(recipient)
        })

        return recipients
      } catch {
        return []
      }
    },
    [token]
  )

  const appendShipmentReceptionReminder = useCallback(
    async ({ shipment, result, totalMissing, items }) => {
      const solicitudId = normalizeId(shipment?.id)
      if (!solicitudId) return

      const existingReminders = readRemindersFromStorage()
      const currentTransferReminder = existingReminders.find(
        (reminder) =>
          normalizeReminderContextType(reminder?.context?.type) === 'solicitud_traslado' &&
          normalizeId(reminder?.context?.id) === solicitudId
      ) || null
      const appendUniqueRecipient = (list, candidate) => {
        const normalized = sanitizeRecipient(candidate)
        if (!normalized?.id) return
        const alreadyExists = list.some(
          (recipient) => normalizeId(recipient?.id) === normalizeId(normalized.id)
        )
        if (!alreadyExists) list.push(normalized)
      }

      const currentActorRecipient = (
        sanitizeRecipient({
          id:
            user?.usuarioInternoId ||
            user?.usuario_interno_id ||
            user?.usuario_id ||
            user?.user_id ||
            user?.id ||
            'system',
          name: currentUserName,
        }) || {
          id: 'system',
          name: currentUserName || 'Usuario',
        }
      )

      const reminderRecipients = []
      appendUniqueRecipient(reminderRecipients, currentActorRecipient)

      const providerRecipients = await resolveProviderReminderRecipients(
        shipment?.sucursal_proveedora_id
      )
      providerRecipients.forEach((recipient) => {
        appendUniqueRecipient(reminderRecipients, recipient)
      })

      if (!reminderRecipients.length) return

      const now = nowReminderDateTime()
      const requesterName = String(shipment?.sucursal_solicitante || '').trim() || 'Sucursal solicitante'
      const contextLabel = `Solicitud de traslado #${String(shipment?.no_documento || solicitudId).trim()}`
      const shortReference = contextLabel.replace(/^solicitud de traslado\s*/i, '').trim()
      const missingLines = (Array.isArray(items) ? items : [])
        .filter((item) => toPositiveInt(item?.cantidad_faltante, 0) > 0)
        .map((item) => {
          const productName = String(item?.producto_nombre || item?.producto_codigo || 'Producto').trim()
          const missingQty = toPositiveInt(item?.cantidad_faltante, 0)
          const notes = String(item?.novedad || '').trim()
          return notes ? `${productName}: faltan ${missingQty} (${notes})` : `${productName}: faltan ${missingQty}`
        })

      const description = result === 'incompleto'
        ? `${shortReference} llego incompleto en ${requesterName}. Faltantes: ${missingLines.join('; ') || totalMissing}.`
        : `${shortReference} llego completo en ${requesterName}.`

      const reminder = {
        id: normalizeId(currentTransferReminder?.id) || createReminderId(),
        date: now.date,
        time: now.time,
        description,
        creator: currentTransferReminder?.creator || currentActorRecipient,
        recipients: reminderRecipients,
        context: {
          type: 'solicitud_traslado',
          id: solicitudId,
          label: contextLabel,
        },
        kind: 'recordatorio_general',
        createdAt: currentTransferReminder?.createdAt || now.iso,
        decision: {
          ...(currentTransferReminder?.decision || {}),
          assignedRecipients: currentTransferReminder?.decision?.assignedRecipients || [],
        },
        transferHistory: [
          ...getTransferReminderHistory(currentTransferReminder),
          buildTransferHistoryEntry({
            stage: result === 'incompleto' ? 'incompleto' : 'completo',
            description,
            at: now.iso,
            actor: currentActorRecipient,
          }),
        ],
        completedBy: [],
      }

      writeRemindersToStorage(upsertTransferReminder(existingReminders, reminder))
      emitRemindersSync()
    },
    [currentUserName, resolveProviderReminderRecipients, user]
  )

  const togglePendingShipmentsPanel = async () => {
    if (!canDecideTransferRequest) return
    if (isPendingShipmentsOpen) {
      setIsPendingShipmentsOpen(false)
      return
    }
    setIsInTransitShipmentsOpen(false)
    setIsPendingShipmentsOpen(true)
    await fetchPendingTransferShipments()
  }

  const toggleInTransitShipmentsPanel = () => {
    if (!canOpenInTransitShipments) return
    if (isInTransitShipmentsOpen) {
      setIsInTransitShipmentsOpen(false)
      return
    }
    setIsPendingShipmentsOpen(false)
    setIsInTransitShipmentsOpen(true)
    if (canViewInTransitShipments) {
      void fetchInTransitTransferShipments()
    }
  }

  const handleOpenPendingShipment = useCallback(
    async (solicitud) => {
      if (typeof onTransferDecisionAccepted !== 'function') return
      const solicitudId = normalizeId(solicitud?.id)
      if (!solicitudId) {
        showErrorToast('No se pudo abrir la solicitud seleccionada.')
        return
      }

      setOpeningPendingShipmentId(solicitudId)
      try {
        let payloadSolicitud = solicitud
        const needsDetail =
          !payloadSolicitud ||
          !Array.isArray(payloadSolicitud?.detalles) ||
          !payloadSolicitud.detalles.length
        if (needsDetail) {
          const detail = await fetchTransferSolicitudDetail(solicitudId)
          if (!detail) throw new Error('No se pudo obtener el detalle de la solicitud.')
          payloadSolicitud = detail
        }

        setIsTransferSendModalOpen(true)
        onTransferDecisionAccepted({
          solicitudId,
          solicitud: payloadSolicitud,
          nextAction: {
            sucursal_proveedora_id: String(payloadSolicitud?.sucursal_proveedora_id || '').trim(),
          },
        })
        setIsPendingShipmentsOpen(false)
        setIsInTransitShipmentsOpen(false)
      } catch (error) {
        setIsTransferSendModalOpen(false)
        showErrorToast(error?.message || 'No se pudo abrir la salida pendiente.')
      } finally {
        setOpeningPendingShipmentId('')
      }
    },
    [fetchTransferSolicitudDetail, onTransferDecisionAccepted, showErrorToast]
  )

  // Carga bodegas/divisiones/subdivisiones de la sucursal que recibe y completa
  // el selector de cada producto. Tambien la usa "Reintentar" si la carga falla.
  const hydrateReceiveShipmentLocations = useCallback(
    async ({ loadRequestId, sucursalSolicitanteId, details }) => {
      setReceiveLocationsError('')
      setInTransitSubdivisionsLoading(true)
      try {
        // page_size=500 se quedaba corto: sucursales grandes (9 de Octubre
        // llega a 775 subdivisiones) superaban el limite y esas ubicaciones
        // nunca aparecian al recibir un envio. 2000 deja margen holgado
        // sobre la sucursal mas grande que existe hoy (775).
        const [bodegasResponse, divisionsResponse, subdivisionsResponse] = await Promise.all([
        authFetch(
          `${API_URL}/inventario/bodegas/?page_size=2000&sucursal_id=${encodeURIComponent(
            sucursalSolicitanteId
          )}`,
          {},
          token
        ),
        authFetch(
          `${API_URL}/inventario/divisiones/?page_size=2000&sucursal_id=${encodeURIComponent(
            sucursalSolicitanteId
          )}`,
          {},
          token
        ),
        authFetch(
          `${API_URL}/inventario/subdivisiones/?page_size=2000&sucursal_id=${encodeURIComponent(
            sucursalSolicitanteId
          )}`,
          {},
          token
        ),
      ])
      if (!bodegasResponse.ok) {
        throw new Error('No se pudieron cargar las bodegas de la sucursal solicitante.')
      }
      if (!divisionsResponse.ok) {
        throw new Error('No se pudieron cargar las divisiones de la sucursal solicitante.')
      }
      if (!subdivisionsResponse.ok) {
        throw new Error('No se pudieron cargar las subdivisiones para ubicar los productos.')
      }
      const bodegasPayload = await bodegasResponse.json().catch(() => ({}))
      const divisionsPayload = await divisionsResponse.json().catch(() => ({}))
      const subdivisionsPayload = await subdivisionsResponse.json().catch(() => ({}))
      if (receiveShipmentLoadRequestRef.current !== loadRequestId) return
      const bodegas = parseApiList(bodegasPayload)
      // POR UBICAR es la ubicacion temporal de la recepcion por partes: no se
      // ofrece como destino ni como sugerencia (sin ubicacion ya va ahi).
      const isPorUbicar = (name) => normalizeSearchText(name) === 'por ubicar'
      const divisions = parseApiList(divisionsPayload).filter((division) => !isPorUbicar(division?.nombre))
      const porUbicarDivisionIds = new Set(
        parseApiList(divisionsPayload)
          .filter((division) => isPorUbicar(division?.nombre))
          .map((division) => normalizeId(division?.id))
      )
      const subdivisions = parseApiList(subdivisionsPayload).filter((subdivision) => (
        !porUbicarDivisionIds.has(normalizeId(subdivision?.division?.id || subdivision?.division_id || '')) &&
        !isPorUbicar(subdivision?.division?.nombre)
      ))

      const preferredSubdivisionByProductId = await fetchPreferredReceiveSubdivisions({
        sucursalSolicitanteId,
        productIds: details.map((detail) => detail?.producto_id),
      })
      if (receiveShipmentLoadRequestRef.current !== loadRequestId) return

      const localSubdivisionsById = new Map()
      subdivisions.forEach((subdivision) => {
        const subdivisionId = normalizeId(subdivision?.id)
        if (!subdivisionId) return
        localSubdivisionsById.set(subdivisionId, subdivision)
      })

      setInTransitBodegas(bodegas)
      setInTransitDivisions(divisions)
      setInTransitSubdivisions(subdivisions)

      // Patch the draft with preferred locations now that subdivision data is available
      setReceiveShipmentDraftByProductId((prev) => {
        if (receiveShipmentLoadRequestRef.current !== loadRequestId) return prev
        const updated = { ...prev }
        details.forEach((detail) => {
          const productId = normalizeId(detail?.producto_id)
          if (!productId || !updated[productId]) return
          // Eligio "Por ubicar": no se le pone la ubicacion principal.
          if (updated[productId].location_por_ubicar) return
          const preferredSubdivisionId = normalizeId(
            preferredSubdivisionByProductId.get(productId) || ''
          )
          const suggestedSubdivision = localSubdivisionsById.get(preferredSubdivisionId) || null
          const suggestedSubdivisionId = normalizeId(suggestedSubdivision?.id || '')
          const suggestedDivisionId = normalizeId(
            suggestedSubdivision?.division?.id || suggestedSubdivision?.division_id || ''
          )
          const suggestedBodegaId = normalizeId(
            suggestedSubdivision?.division?.bodega?.id ||
              suggestedSubdivision?.division?.bodega_id ||
              ''
          )
          const alreadyHasUbicaciones = Array.isArray(updated[productId]?.ubicaciones) && updated[productId].ubicaciones.length > 0
          // Rescate del respaldo viejo: solo si lo guardado en el servidor
          // esta vacio o es la ubicacion sugerida (lo unico que se guardaba
          // antes). Si el servidor ya tiene otra, la eligio el usuario
          // despues del arreglo y esa manda.
          const legacySubdivisionId = normalizeId(updated[productId]?.legacy_location_subdivision_id)
          const legacySubdivision = legacySubdivisionId ? localSubdivisionsById.get(legacySubdivisionId) : null
          const savedSubdivisionId = normalizeId(updated[productId]?.ubicaciones?.[0]?.subdivision_id)
          if (legacySubdivision && (!savedSubdivisionId || savedSubdivisionId === suggestedSubdivisionId)) {
            updated[productId] = {
              ...updated[productId],
              legacy_location_subdivision_id: '',
              location_draft_bodega_id: normalizeId(
                legacySubdivision?.division?.bodega?.id || legacySubdivision?.division?.bodega_id || ''
              ),
              location_draft_division_id: normalizeId(
                legacySubdivision?.division?.id || legacySubdivision?.division_id || ''
              ),
              location_draft_subdivision_id: legacySubdivisionId,
            }
            return
          }
          if (legacySubdivisionId) {
            // No aplica (el usuario ya eligio otra o la ubicacion ya no existe).
            updated[productId] = { ...updated[productId], legacy_location_subdivision_id: '' }
          }
          if (suggestedSubdivisionId && suggestedDivisionId && suggestedBodegaId && !alreadyHasUbicaciones) {
            const cantidadEnviada = toPositiveInt(detail?.cantidad_enviada, 0)
            updated[productId] = {
              ...updated[productId],
              ubicaciones: [{ subdivision_id: suggestedSubdivisionId, cantidad: cantidadEnviada }],
              location_draft_bodega_id: suggestedBodegaId,
              location_draft_division_id: suggestedDivisionId,
              location_draft_subdivision_id: suggestedSubdivisionId,
            }
          } else if (alreadyHasUbicaciones && !updated[productId].location_draft_subdivision_id) {
            // Restaurar el selector desde la ubicacion guardada. Antes solo
            // pasaba si el producto tenia ubicacion sugerida, asi que los
            // productos nuevos en la sucursal reabrian sin ubicacion.
            const savedSubId = normalizeId(updated[productId]?.ubicaciones?.[0]?.subdivision_id)
            const savedSub = localSubdivisionsById.get(savedSubId) || null
            if (savedSub) {
              updated[productId] = {
                ...updated[productId],
                location_draft_bodega_id: normalizeId(savedSub?.division?.bodega?.id || savedSub?.division?.bodega_id || ''),
                location_draft_division_id: normalizeId(savedSub?.division?.id || savedSub?.division_id || ''),
                location_draft_subdivision_id: savedSubId,
              }
            }
          }
        })
        return updated
      })
    } catch (error) {
      if (receiveShipmentLoadRequestRef.current !== loadRequestId) return
      setReceiveLocationsError(error?.message || 'No se pudieron cargar las ubicaciones del envío.')
      } finally {
        if (receiveShipmentLoadRequestRef.current === loadRequestId) {
          setOpeningInTransitShipmentId('')
          setInTransitSubdivisionsLoading(false)
        }
      }
    },
    [fetchPreferredReceiveSubdivisions, token]
  )

  const handleOpenInTransitShipment = useCallback(
    (shipment) => {
      if (!token) return
      const shipmentId = normalizeId(shipment?.id)
      if (!shipmentId) {
        showErrorToast('No se pudo abrir el envío en camino.')
        return
      }
      if (shipment?._source === 'importacion') {
        // Envio de importacion: solo se confirma que llego. Todo entra al
        // inventario entre parentesis (ya se puede vender) y despues se
        // cuenta y guarda en "Por ubicar".
        setIsInTransitShipmentsOpen(false)
        setLlegadaShipment(shipment)
        return
      }
      const markBlocked = (reason) => {
        setInTransitShipmentBlockers((prev) => ({ ...prev, [shipmentId]: reason }))
        showErrorToast(`No se puede recibir: ${reason}`)
      }
      const sucursalSolicitanteId = normalizeId(shipment?.sucursal_solicitante_id)
      if (!sucursalSolicitanteId) {
        markBlocked('el envío no indica qué sucursal lo recibe. Pide a un administrador que corrija el traslado.')
        return
      }
      const details = Array.isArray(shipment?.detalles) ? shipment.detalles : []
      if (!details.length) {
        markBlocked('el envío no tiene productos. Pide a quien lo envió que lo revise y lo corrija.')
        return
      }
      setInTransitShipmentBlockers((prev) => {
        if (!(shipmentId in prev)) return prev
        const next = { ...prev }
        delete next[shipmentId]
        return next
      })

      // Phase 1: open the modal immediately with an empty-location draft
      const initialDraft = {}
      details.forEach((detail, index) => {
        const productId = normalizeId(detail?.producto_id)
        if (!productId) return
        const cantidadEnviada = toPositiveInt(detail?.cantidad_enviada, 0)
        initialDraft[productId] = {
          orden: index,
          producto_id: toPositiveInt(detail?.producto_id, 0),
          producto_codigo: String(detail?.producto_codigo || '').trim(),
          producto_nombre: String(detail?.producto_nombre || '').trim(),
          producto_busqueda: String(detail?.producto_busqueda || '').trim(),
          cantidad_enviada: cantidadEnviada,
          cantidad_recibida: cantidadEnviada,
          cantidad_recibida_input: String(cantidadEnviada),
          recepcion_revisada: false,
          novedad: '',
          ubicaciones: [],
          location_draft_bodega_id: '',
          location_draft_bodega_query_input: '',
          location_draft_bodega_query: '',
          location_draft_division_id: '',
          location_draft_division_query_input: '',
          location_draft_division_query: '',
          location_draft_subdivision_id: '',
          location_draft_subdivision_query_input: '',
          location_draft_subdivision_query: '',
        }
      })

      // El servidor es siempre la fuente de verdad (ver borrador de inspeccion
      // aleatoria mas abajo, mismo motivo): un borrador guardado solo en este
      // navegador puede quedar desactualizado si la misma cuenta recibe el
      // mismo envio desde otro dispositivo a la vez, y usarlo pisaria
      // cantidades ya guardadas con datos viejos.
      let serverDraft = (shipment?.borrador_recepcion && typeof shipment.borrador_recepcion === 'object')
        ? shipment.borrador_recepcion
        : null

      // Envios de importacion: hasta que tuvieron borrador en el servidor, el
      // avance solo quedaba en este navegador (rs_draft_<id>). Si el servidor
      // aun no tiene nada, se rescata ese avance y el guardado automatico lo
      // sube al servidor.
      // Un borrador del servidor "sin avance" (lo que guarda el autoguardado al
      // solo abrir el envio en otro dispositivo) no debe tapar el rescatado.
      const serverDraftHasProgress = Boolean(serverDraft) && Object.keys(initialDraft).some((productId) => {
        const saved = serverDraft[productId]
        if (!saved || typeof saved !== 'object') return false
        if (saved.recepcion_revisada) return true
        if (String(saved.novedad || '').trim()) return true
        if (Array.isArray(saved.ubicaciones) && saved.ubicaciones.length) return true
        return saved.cantidad_recibida != null
          && Number(saved.cantidad_recibida) !== Number(initialDraft[productId].cantidad_enviada)
      })
      let legacyDraft = null
      try {
        const legacyRaw = localStorage.getItem(`rs_draft_${shipmentId}`)
        const parsedLegacy = legacyRaw ? JSON.parse(legacyRaw) : null
        if (parsedLegacy && typeof parsedLegacy === 'object') legacyDraft = parsedLegacy
      } catch {
        // sin acceso a localStorage: se sigue sin borrador local
      }
      const getLegacyRow = (productId) => {
        const row = legacyDraft?.[productId]
        if (!row || typeof row !== 'object') return null
        if (normalizeId(row.producto_id) && normalizeId(row.producto_id) !== productId) return null
        return row
      }

      if (shipment?._source === 'importacion' && !serverDraftHasProgress) {
        try {
          if (legacyDraft) {
            const recovered = {}
            Object.keys(initialDraft).forEach((productId) => {
              const row = getLegacyRow(productId)
              if (!row) return
              recovered[productId] = {
                cantidad_recibida: row.cantidad_recibida ?? null,
                recepcion_revisada: Boolean(row.recepcion_revisada),
                novedad: String(row.novedad || '').trim(),
                ubicaciones: Array.isArray(row.ubicaciones) ? row.ubicaciones : [],
              }
            })
            if (Object.keys(recovered).length) serverDraft = recovered
          }
        } catch {
          // sin acceso a localStorage: se sigue sin borrador local
        }
      }

      if (serverDraft) {
        Object.keys(initialDraft).forEach((productId) => {
          const saved = serverDraft[productId]
          if (!saved || typeof saved !== 'object') return
          const cantidadEnviada = initialDraft[productId].cantidad_enviada
          const cantRecibida = saved.cantidad_recibida != null ? toPositiveInt(saved.cantidad_recibida, cantidadEnviada) : cantidadEnviada
          initialDraft[productId] = {
            ...initialDraft[productId],
            ...saved,
            cantidad_recibida: cantRecibida,
            cantidad_recibida_input: String(cantRecibida),
            recepcion_revisada: Boolean(saved.recepcion_revisada),
            novedad: String(saved.novedad || '').trim(),
            ubicaciones: Array.isArray(saved.ubicaciones) ? saved.ubicaciones : [],
            location_por_ubicar: Boolean(saved.por_ubicar),
          }
        })
      }

      // Ubicaciones elegidas en el selector que nunca llegaron al servidor
      // (antes solo se guardaba la sugerida) pero si quedaron en el respaldo
      // del navegador de la version anterior de la app. Se aplican al hidratar
      // el selector (ahi se conoce la sugerencia) y el guardado automatico las
      // sube; el respaldo se borra al guardar, asi que solo pasa una vez.
      if (legacyDraft) {
        Object.keys(initialDraft).forEach((productId) => {
          const legacySubdivisionId = normalizeId(getLegacyRow(productId)?.location_draft_subdivision_id)
          if (!legacySubdivisionId) return
          initialDraft[productId] = {
            ...initialDraft[productId],
            legacy_location_subdivision_id: legacySubdivisionId,
          }
        })
      }

      const loadRequestId = openReceiveShipmentModalShell({
        shipmentId,
        shipment,
        draftByProductId: initialDraft,
      })
      const savedMeta = shipment?.borrador_recepcion?.__meta__
      if (savedMeta && typeof savedMeta === 'object') {
        setReceiveShipmentHasGeneralIssue(Boolean(savedMeta.tiene_novedad_general))
        setReceiveShipmentGeneralNote(String(savedMeta.nota_general || ''))
      }

      // Open first and hydrate catalogs afterwards so the modal feels instant.
      void hydrateReceiveShipmentLocations({ loadRequestId, sucursalSolicitanteId, details })
    },
    [hydrateReceiveShipmentLocations, openReceiveShipmentModalShell, showErrorToast, token]
  )

  const retryReceiveShipmentLocations = useCallback(() => {
    const sucursalSolicitanteId = normalizeId(activeInTransitShipment?.sucursal_solicitante_id)
    if (!sucursalSolicitanteId) return
    const details = Array.isArray(activeInTransitShipment?.detalles) ? activeInTransitShipment.detalles : []
    void hydrateReceiveShipmentLocations({
      loadRequestId: receiveShipmentLoadRequestRef.current,
      sucursalSolicitanteId,
      details,
    })
  }, [activeInTransitShipment, hydrateReceiveShipmentLocations])

  const handleOpenInTransitShipmentFromReminder = useCallback(
    async (reminder) => {
      if (!token) return false

      const solicitudId = normalizeId(reminder?.context?.id)
      if (!solicitudId) {
        showErrorToast('No se pudo identificar el envío en camino del recordatorio.')
        return false
      }

      let availableShipments = Array.isArray(inTransitShipments) ? inTransitShipments : []
      let targetShipment = availableShipments.find(
        (shipment) => normalizeId(shipment?.id) === solicitudId
      ) || null

      if (!targetShipment) {
        availableShipments = await fetchInTransitTransferShipments({ silent: true })
        targetShipment = (Array.isArray(availableShipments) ? availableShipments : []).find(
          (shipment) => normalizeId(shipment?.id) === solicitudId
        ) || null
      }

      if (!targetShipment) {
        openReceiveShipmentModalShell({
          shipmentId: solicitudId,
          shipment: {
            id: Number(solicitudId) || solicitudId,
            no_documento: extractTransferDocumentNumber(
              String(reminder?.context?.label || '').trim() || reminder?.description || ''
            ),
            fecha: String(reminder?.date || '').trim(),
            sucursal_solicitante: '',
            sucursal_proveedora: '',
            reminder,
          },
          draftByProductId: {},
        })

        const detail = await fetchTransferSolicitudDetail(solicitudId)
        if (detail?.movimiento_entrada_id && Array.isArray(detail?.detalles) && detail.detalles.length) {
          targetShipment = {
            id: Number(solicitudId) || solicitudId,
            no_documento: String(detail?.no_documento || '').trim(),
            fecha: detail?.fecha || '',
            sucursal_solicitante_id: toPositiveInt(detail?.sucursal_solicitante_id, 0),
            sucursal_solicitante: String(detail?.sucursal_solicitante_nombre || '').trim(),
            sucursal_proveedora_id: toPositiveInt(detail?.sucursal_proveedora_id, 0),
            sucursal_proveedora: String(detail?.sucursal_proveedora_nombre || '').trim(),
            movimiento_salida_id: toPositiveInt(detail?.movimiento_salida_id, 0),
            movimiento_entrada_id: toPositiveInt(detail?.movimiento_entrada_id, 0),
            factura_referencia: String(detail?.factura_referencia || '').trim(),
            descripcion: String(detail?.descripcion || '').trim(),
            borrador_recepcion: detail?.borrador_recepcion || {},
            recepcion_progreso: detail?.recepcion_progreso || {},
            nota_envio: String(detail?.nota_envio || '').trim(),
            detalles: detail.detalles.map((row) => ({
              producto_id: toPositiveInt(row?.producto_id, 0),
              producto_codigo: String(row?.producto_codigo || '').trim(),
              producto_nombre: String(row?.producto_nombre || '').trim(),
              cantidad_enviada: toPositiveInt(row?.cantidad, 0),
            })),
          }
        }
      }

      if (!targetShipment) {
        closeReceiveShipmentModal()
        showErrorToast('No se encontró el envío en camino asociado a este recordatorio.')
        return false
      }

      handleOpenInTransitShipment(targetShipment)
      return true
    },
    [
      closeReceiveShipmentModal,
      fetchInTransitTransferShipments,
      fetchTransferSolicitudDetail,
      handleOpenInTransitShipment,
      inTransitShipments,
      openReceiveShipmentModalShell,
      showErrorToast,
      token,
    ]
  )

  const handleReceiveShipmentDraftFieldChange = useCallback((productId, field, value) => {
    const normalizedProductId = normalizeId(productId)
    if (!normalizedProductId) return
    const sentForRow = toPositiveInt(receiveShipmentDraftByProductId?.[normalizedProductId]?.cantidad_enviada, 0)
    const typedQty = field === 'cantidad_recibida' ? toPositiveInt(normalizeIntegerInputString(value), 0) : 0
    setReceiveShipmentError(
      field === 'cantidad_recibida' && typedQty > sentForRow
        ? `No puedes recibir mas de lo enviado (${sentForRow}).`
        : ''
    )

    setReceiveShipmentDraftByProductId((prev) => {
      const current = prev?.[normalizedProductId]
      if (!current) return prev

      const nextRow = { ...current }
      if (field === 'cantidad_recibida') {
        let normalizedInput = normalizeIntegerInputString(value)
        let parsed = normalizedInput === '' ? 0 : toPositiveInt(normalizedInput, 0)
        // Nunca mas de lo enviado: un envio llega con lo que salio.
        const sentQty = toPositiveInt(current?.cantidad_enviada, 0)
        if (parsed > sentQty) {
          parsed = sentQty
          normalizedInput = String(sentQty)
        }
        nextRow.cantidad_recibida_input = normalizedInput
        nextRow.cantidad_recibida = parsed
        const assigned = (Array.isArray(nextRow.ubicaciones) ? nextRow.ubicaciones : []).reduce(
          (total, row) => total + toPositiveInt(row?.cantidad, 0),
          0
        )
        if (assigned > parsed) {
          nextRow.ubicaciones = []
        }
      } else if (field === 'recepcion_revisada') {
        nextRow.recepcion_revisada = Boolean(value)
      } else if (field === 'novedad') {
        nextRow.novedad = String(value || '')
      } else if (field === 'location_por_ubicar') {
        // Se recibe sin ubicacion: queda en POR UBICAR (ya se puede vender) y
        // despues se guarda producto por producto en "Por ubicar".
        nextRow.location_por_ubicar = true
        nextRow.ubicaciones = []
        ;['bodega', 'division', 'subdivision'].forEach((level) => {
          nextRow[`location_draft_${level}_id`] = ''
          nextRow[`location_draft_${level}_query_input`] = ''
          nextRow[`location_draft_${level}_query`] = ''
        })
      } else if (field === 'location_draft_bodega_id') {
        const selectedBodegaId = normalizeId(value)
        nextRow.location_por_ubicar = false
        nextRow.location_draft_bodega_id = selectedBodegaId
        nextRow.location_draft_bodega_query_input = ''
        nextRow.location_draft_bodega_query = ''
        const bodegaDivisions = selectedBodegaId
          ? inTransitDivisionsByBodegaId.get(selectedBodegaId) || []
          : receiveLocationDivisions
        const firstDivisionId = normalizeId(bodegaDivisions?.[0]?.id)
        nextRow.location_draft_division_id = firstDivisionId
        nextRow.location_draft_division_query_input = ''
        nextRow.location_draft_division_query = ''
        const divisionSubdivisions = firstDivisionId
          ? inTransitSubdivisionsByDivisionId.get(firstDivisionId) || []
          : []
        nextRow.location_draft_subdivision_id = normalizeId(divisionSubdivisions?.[0]?.id)
        nextRow.location_draft_subdivision_query_input = ''
        nextRow.location_draft_subdivision_query = ''
      } else if (field === 'location_draft_division_id') {
        const selectedDivisionId = normalizeId(value)
        nextRow.location_draft_division_id = selectedDivisionId
        nextRow.location_draft_division_query_input = ''
        nextRow.location_draft_division_query = ''
        const divisionSubdivisions = selectedDivisionId
          ? inTransitSubdivisionsByDivisionId.get(selectedDivisionId) || []
          : []
        nextRow.location_draft_subdivision_id = normalizeId(divisionSubdivisions?.[0]?.id)
        nextRow.location_draft_subdivision_query_input = ''
        nextRow.location_draft_subdivision_query = ''
      } else if (field === 'location_draft_subdivision_id') {
        nextRow.location_draft_subdivision_id = normalizeId(value)
        nextRow.location_draft_subdivision_query_input = ''
        nextRow.location_draft_subdivision_query = ''
      }

      return {
        ...prev,
        [normalizedProductId]: nextRow,
      }
    })
  }, [
    receiveShipmentDraftByProductId,
    inTransitDivisionsByBodegaId,
    inTransitSubdivisionsByDivisionId,
    receiveLocationDivisions,
  ])

  const handleReceiveShipmentReviewToggle = useCallback(
    (productId, reviewed) => {
      handleReceiveShipmentDraftFieldChange(productId, 'recepcion_revisada', reviewed)
    },
    [handleReceiveShipmentDraftFieldChange]
  )

  const handleReceiveShipmentToggleAllReviewed = useCallback((reviewed) => {
    const nextReviewed = Boolean(reviewed)
    setReceiveShipmentError('')
    setReceiveShipmentDraftByProductId((prev) => {
      const entries = Object.entries(prev || {})
      if (!entries.length) return prev

      let changed = false
      const next = {}
      entries.forEach(([productId, row]) => {
        if (Boolean(row?.recepcion_revisada) !== nextReviewed) {
          changed = true
        }
        next[productId] = {
          ...row,
          recepcion_revisada: nextReviewed,
        }
      })

      return changed ? next : prev
    })
  }, [])

  const handleReceiveShipmentLocationSearchInput = useCallback((productId, field, value) => {
    const normalizedProductId = normalizeId(productId)
    const normalizedField = String(field || '').trim().toLowerCase()
    if (!normalizedProductId || !normalizedField) return
    const inputKey = `location_draft_${normalizedField}_query_input`
    const queryKey = `location_draft_${normalizedField}_query`
    const rawValue = String(value || '')

    setReceiveShipmentDraftByProductId((prev) => {
      const current = prev?.[normalizedProductId]
      if (!current) return prev
      return {
        ...prev,
        [normalizedProductId]: {
          ...current,
          [inputKey]: rawValue,
        },
      }
    })

    const timerKey = buildReceiveLocationDropdownKey(normalizedProductId, normalizedField)
    const timers = receiveLocationSearchDebounceRef.current || {}
    if (timers[timerKey]) {
      clearTimeout(timers[timerKey])
    }

    timers[timerKey] = setTimeout(() => {
      setReceiveShipmentDraftByProductId((prev) => {
        const current = prev?.[normalizedProductId]
        if (!current) return prev
        return {
          ...prev,
          [normalizedProductId]: {
            ...current,
            [queryKey]: normalizeSearchText(rawValue),
          },
        }
      })
      delete timers[timerKey]
    }, 260)

    receiveLocationSearchDebounceRef.current = timers
  }, [buildReceiveLocationDropdownKey])

  const handleRandomInspectionDraftFieldChange = useCallback((itemId, field, value) => {
    const normalizedItemId = normalizeId(itemId)
    if (!normalizedItemId) return

    setRandomInspectionDraftByItemId((prev) => {
      const current = prev?.[normalizedItemId] || {}
      const next = {
        ...current,
        id: normalizedItemId,
      }

      if (field === 'estado_revision') {
        next.estado_revision = String(value || '').trim().toLowerCase() === 'no_coincide'
          ? 'no_coincide'
          : 'coincide'
      } else if (field === 'cantidad_reportada') {
        next.cantidad_reportada_input = normalizeIntegerInputString(value)
        next.no_encontrado = false
      } else if (field === 'observacion') {
        next.observacion = String(value || '')
      } else if (field === 'accion') {
        next.accion = String(value || '').trim().toLowerCase() === 'rechazar'
          ? 'rechazar'
          : 'aprobar'
      } else if (field === 'cantidad_confirmada') {
        next.cantidad_confirmada = toPositiveInt(value, 0)
      } else if (field === 'nota_verificacion') {
        next.nota_verificacion = String(value || '')
      }

      return {
        ...prev,
        [normalizedItemId]: next,
      }
    })
    if (field === 'cantidad_reportada' || field === 'observacion') {
      markRandomInspectionItemDirty(normalizedItemId)
    }
  }, [markRandomInspectionItemDirty])

  // Antes mandaba TODOS los productos en cada paso: un dispositivo con datos
  // viejos borraba lo contado en el otro. Ahora solo va lo que cambio aca.
  const saveInspectionDraftToBackend = useCallback(
    (stepIndex) => flushRandomInspectionDraft({ meta: { paso_actual: stepIndex, fase: 'conteo' } }),
    [flushRandomInspectionDraft]
  )

  // Conteo a ciegas de principio a fin: nunca se le revela al empleado el
  // inventario esperado ni si coincidio (eso queda solo para administracion
  // al revisar "Diferencias reportadas"). Por eso, al llegar al ultimo
  // producto, se pasa directo a un resumen neutral de lo contado -- sin
  // pedirle nada al servidor ni marcar la inspeccion como "revelada".
  // "Siguiente fila" con casillas vacias: se marcan en rojo (en vez de un aviso abajo).
  const [randomInspectionShowMissing, setRandomInspectionShowMissing] = useState(false)
  // true desde que se llego al final con filas sin contar: "Siguiente" ya no
  // va a la fila de al lado sino a la proxima que falta.
  const [randomInspectionFixingMissing, setRandomInspectionFixingMissing] = useState(false)
  useEffect(() => {
    setRandomInspectionShowMissing(false)
    setRandomInspectionFixingMissing(false)
  }, [activeRandomInspection?.id])
  const handleAdvanceRandomInspectionStep = useCallback(() => {
    if (randomInspectionSubmitting) return
    if (!randomInspectionRows.length) {
      setRandomInspectionError('No hay productos para revisar en esta inspección.')
      return
    }

    if (activeRandomInspectionGroup) {
      // Se puede seguir aunque la fila tenga casillas vacias. Al llegar al
      // final (o mientras se corrigen las que faltan) se va a la proxima fila
      // sin contar, con las casillas vacias en rojo; el resumen solo se abre
      // cuando ya no falta nada.
      const isLastStep = activeRandomInspectionStepIndex >= randomInspectionStepCount - 1
      if (!isLastStep && !randomInspectionFixingMissing) {
        setRandomInspectionError('')
        setRandomInspectionShowMissing(false)
        const nextStep = activeRandomInspectionStepIndex + 1
        setRandomInspectionStepIndex(nextStep)
        void saveInspectionDraftToBackend(nextStep)
        return
      }
      const missingSteps = randomInspectionMissingStepIndexes
      if (missingSteps.length) {
        const target = missingSteps.find((index) => index > activeRandomInspectionStepIndex) ?? missingSteps[0]
        setRandomInspectionError('')
        setRandomInspectionFixingMissing(true)
        setRandomInspectionShowMissing(true)
        if (target !== activeRandomInspectionStepIndex) {
          setRandomInspectionStepIndex(target)
          void saveInspectionDraftToBackend(target)
        }
        window.setTimeout(() => {
          const first = document.querySelector('.quick-actions__inspection-row-table input.is-missing')
          first?.scrollIntoView({ block: 'center', behavior: 'smooth' })
          first?.focus({ preventScroll: true })
        }, 60)
        return
      }
      setRandomInspectionError('')
      setRandomInspectionShowMissing(false)
      setRandomInspectionFixingMissing(false)
      setRandomInspectionShowSummary(true)
      void saveInspectionDraftToBackend(activeRandomInspectionStepIndex)
      return
    } else if (activeRandomInspectionRow?.cantidad_reportada == null) {
      setRandomInspectionError(
        activeRandomInspectionRow?.requiere_conteo_por_ubicacion
          ? 'Completa la cantidad contada en cada ubicación antes de continuar.'
          : 'Ingresa la cantidad contada antes de continuar.'
      )
      return
    }

    setRandomInspectionError('')
    setRandomInspectionShowMissing(false)

    if (activeRandomInspectionStepIndex >= randomInspectionStepCount - 1) {
      setRandomInspectionShowSummary(true)
      void saveInspectionDraftToBackend(activeRandomInspectionStepIndex)
      return
    }
    const nextStep = activeRandomInspectionStepIndex + 1
    setRandomInspectionStepIndex(nextStep)
    void saveInspectionDraftToBackend(nextStep)
  }, [
    activeRandomInspectionGroup,
    activeRandomInspectionRow,
    activeRandomInspectionStepIndex,
    randomInspectionFixingMissing,
    randomInspectionMissingStepIndexes,
    randomInspectionRows,
    randomInspectionStepCount,
    randomInspectionSubmitting,
    saveInspectionDraftToBackend,
  ])

  const handleGoBackRandomInspectionStep = useCallback(() => {
    setRandomInspectionError('')
    setRandomInspectionShowMissing(false)
    if (isRandomInspectionSummaryVisible) {
      // Desde el resumen se vuelve a la ultima fila (donde se estaba).
      const lastStep = Math.max(0, randomInspectionStepCount - 1)
      setRandomInspectionShowSummary(false)
      setRandomInspectionStepIndex(lastStep)
      void saveInspectionDraftToBackend(lastStep)
      return
    }
    const prevStep = Math.max(0, activeRandomInspectionStepIndex - 1)
    setRandomInspectionStepIndex(prevStep)
    void saveInspectionDraftToBackend(prevStep)
  }, [
    activeRandomInspectionStepIndex,
    isRandomInspectionSummaryVisible,
    randomInspectionStepCount,
    saveInspectionDraftToBackend,
  ])

  // Buscador del revisor: encuentra un producto (contado o no) y salta a el.
  const randomInspectionSearchMatches = useMemo(() => {
    const term = String(randomInspectionSearch || '').trim().toLowerCase()
    if (!term) return []
    return randomInspectionRows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => (
        `${row?.producto_codigo || ''} ${row?.producto_nombre || ''} ${row?.producto_busqueda || ''}`.toLowerCase().includes(term)
      ))
      .slice(0, 8)
  }, [randomInspectionRows, randomInspectionSearch])

  const [randomInspectionHighlightRowId, setRandomInspectionHighlightRowId] = useState('')

  // "Agregar producto encontrado": un producto que no esta en la lista pero
  // el revisor lo encontro en esta fila. Queda en la base y administracion
  // decide si acepta que ahora esta aqui.
  const [randomInspectionAdd, setRandomInspectionAdd] = useState(null)
  const randomInspectionAddSearchSeqRef = useRef(0)
  const searchRandomInspectionAddProducts = useCallback(async (query) => {
    const inspectionId = normalizeId(activeRandomInspection?.id)
    const term = String(query || '').trim()
    setRandomInspectionAdd((prev) => (prev ? { ...prev, query, selected: null, error: '', open: true } : prev))
    if (!token || !inspectionId) return
    const seq = randomInspectionAddSearchSeqRef.current + 1
    randomInspectionAddSearchSeqRef.current = seq
    setRandomInspectionAdd((prev) => (prev ? { ...prev, searching: true } : prev))
    try {
      const response = await authFetch(
        `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/buscar-producto/?q=${encodeURIComponent(term)}`,
        {},
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (seq !== randomInspectionAddSearchSeqRef.current) return
      setRandomInspectionAdd((prev) => (prev ? {
        ...prev,
        searching: false,
        results: response.ok && Array.isArray(payload?.results) ? payload.results : [],
        total: response.ok ? Number(payload?.total) || 0 : 0,
        error: response.ok ? '' : String(payload?.detail || 'No se pudo buscar.'),
      } : prev))
    } catch {
      if (seq !== randomInspectionAddSearchSeqRef.current) return
      setRandomInspectionAdd((prev) => (prev ? { ...prev, searching: false, error: 'No se pudo buscar.' } : prev))
    }
  }, [activeRandomInspection?.id, token])

  const randomInspectionAddTriggerRef = useRef(null)
  const randomInspectionAddPanelRef = useRef(null)
  const randomInspectionAddLocationTriggerRef = useRef(null)
  const [randomInspectionAddPanelStyle, setRandomInspectionAddPanelStyle] = useState(null)
  // Que desplegable esta abierto: el de producto o el de ubicacion.
  const randomInspectionAddPanelKind = randomInspectionAdd?.saving
    ? ''
    : randomInspectionAdd?.open ? 'producto' : randomInspectionAdd?.locationOpen ? 'ubicacion' : ''
  useEffect(() => {
    if (!randomInspectionAddPanelKind) {
      setRandomInspectionAddPanelStyle(null)
      return undefined
    }
    const triggerRef = randomInspectionAddPanelKind === 'ubicacion'
      ? randomInspectionAddLocationTriggerRef
      : randomInspectionAddTriggerRef
    const place = () => {
      const trigger = triggerRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      const padding = 12
      const desired = 340
      const below = window.innerHeight - rect.bottom - padding
      const above = rect.top - padding
      const openUp = below < 220 && above > below
      const maxHeight = Math.max(160, Math.min(desired, openUp ? above - 6 : below - 6))
      const width = Math.min(Math.max(rect.width, 420), window.innerWidth - padding * 2)
      const left = Math.min(Math.max(padding, rect.left), window.innerWidth - width - padding)
      setRandomInspectionAddPanelStyle({
        left,
        width,
        maxWidth: width,
        maxHeight,
        ...(openUp ? { bottom: window.innerHeight - rect.top + 6, top: 'auto' } : { top: rect.bottom + 6 }),
      })
    }
    place()
    const handlePointer = (event) => {
      if (randomInspectionAddPanelRef.current?.contains(event.target)) return
      if (triggerRef.current?.contains(event.target)) return
      setRandomInspectionAdd((prev) => (prev ? { ...prev, open: false, locationOpen: false } : prev))
    }
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    document.addEventListener('mousedown', handlePointer, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('mousedown', handlePointer, true)
    }
  }, [randomInspectionAddPanelKind])

  // Ubicaciones de la sucursal para el desplegable de ubicacion.
  const [randomInspectionLocations, setRandomInspectionLocations] = useState({ inspectionId: '', loading: false, list: [] })
  const loadRandomInspectionLocations = useCallback(async () => {
    const inspectionId = normalizeId(activeRandomInspection?.id)
    if (!token || !inspectionId) return
    if (randomInspectionLocations.inspectionId === inspectionId && (randomInspectionLocations.loading || randomInspectionLocations.list.length)) return
    setRandomInspectionLocations({ inspectionId, loading: true, list: [] })
    try {
      const response = await authFetch(
        `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/ubicaciones/`,
        {},
        token
      )
      const payload = await response.json().catch(() => ({}))
      setRandomInspectionLocations({
        inspectionId,
        loading: false,
        list: response.ok && Array.isArray(payload?.results) ? payload.results : [],
        failed: !response.ok,
      })
    } catch {
      setRandomInspectionLocations({ inspectionId, loading: false, list: [], failed: true })
    }
  }, [activeRandomInspection?.id, randomInspectionLocations, token])
  const filteredRandomInspectionLocations = useMemo(() => {
    const term = normalizeSearchText(randomInspectionAdd?.locationQuery || '')
    const list = randomInspectionLocations.list
    return term ? list.filter((location) => normalizeSearchText(location?.label).includes(term)) : list
  }, [randomInspectionAdd?.locationQuery, randomInspectionLocations.list])


  // Otras ubicaciones del producto elegido (sin la fila donde se encontro).
  const randomInspectionAddOtherLocations = useMemo(() => {
    const hereId = String(randomInspectionAdd?.location?.subdivision_id || '')
    return (Array.isArray(randomInspectionAdd?.selected?.ubicaciones) ? randomInspectionAdd.selected.ubicaciones : [])
      .filter((location) => String(location?.subdivision_id || '') !== hereId)
  }, [randomInspectionAdd?.location?.subdivision_id, randomInspectionAdd?.selected])

  // `recount`: {conteo_ubicaciones, nota} cuando ya se movio y se reconto en
  // todas las ubicaciones (modal "Este producto tiene cantidades en...").
  const submitRandomInspectionAdd = useCallback(async (recount = null) => {
    const inspectionId = normalizeId(activeRandomInspection?.id)
    const form = randomInspectionAdd
    if (!token || !inspectionId || !form) return
    const quantity = toPositiveInt(form.cantidad, 0)
    if (!form.selected?.id) {
      setRandomInspectionAdd((prev) => ({ ...prev, error: 'Elige el producto que encontraste.', open: true }))
      return
    }
    if (!form.location?.subdivision_id) {
      setRandomInspectionAdd((prev) => ({ ...prev, error: 'Elige la ubicación donde lo encontraste.', locationOpen: true }))
      return
    }
    if (quantity <= 0) {
      setRandomInspectionAdd((prev) => ({ ...prev, error: 'Escribe cuántas unidades encontraste.' }))
      return
    }
    if (!recount && randomInspectionAddOtherLocations.length > 0) {
      // Ya esta en otro lado: antes de agregarlo, decidir y recontar todo.
      setRandomInspectionAdd((prev) => ({
        ...prev,
        error: '',
        mover: { paso: 'aviso', modo: '', llevar: {}, traer: {}, conteo: {}, error: '' },
      }))
      return
    }
    setRandomInspectionAdd((prev) => ({ ...prev, saving: true, error: '' }))
    try {
      // Primero lo pendiente de guardar, para no chocar con la version.
      const flushResult = await flushRandomInspectionDraft()
      if (flushResult?.completed) return
      const response = await authFetch(
        `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/agregar-producto/`,
        {
          method: 'POST',
          body: JSON.stringify({
            producto_id: form.selected.id,
            subdivision_id: Number(form.location.subdivision_id),
            cantidad: quantity,
            version: randomInspectionVersionRef.current,
            ...(recount || {}),
          }),
        },
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (payload?.inspection) randomInspectionApplyServerRef.current?.(payload.inspection)
      if (!response.ok) {
        throw new Error(
          payload?.conflict
            ? 'La revisión se actualizó desde otro dispositivo. Vuelve a intentarlo.'
            : String(payload?.detail || '').trim() || 'No se pudo agregar el producto.'
        )
      }
      const newRowId = normalizeId(payload?.item_id)
      setRandomInspectionAdd(null)
      toast.current?.show({
        severity: 'success',
        summary: 'Producto agregado',
        detail: `${form.selected.codigo} agregado en ${form.location.label}.`,
        life: 3200,
      })
      setRandomInspectionHighlightRowId(newRowId)
      window.setTimeout(() => {
        document.querySelector(`[data-inspection-row="${newRowId}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }, 80)
      window.setTimeout(() => setRandomInspectionHighlightRowId((current) => (current === newRowId ? '' : current)), 2600)
    } catch (error) {
      const message = error?.message || 'No se pudo agregar el producto.'
      setRandomInspectionAdd((prev) => (prev ? {
        ...prev,
        saving: false,
        error: prev.mover ? '' : message,
        mover: prev.mover ? { ...prev.mover, error: message } : prev.mover,
      } : prev))
    }
  }, [activeRandomInspection?.id, flushRandomInspectionDraft, randomInspectionAdd, randomInspectionAddOtherLocations, token])
  // Tras mover / deshacer, el conteo de ese producto es el del servidor (lo
  // que se habia escrito en su fila vieja ya no vale).
  const resetRandomInspectionItemDraftFromServer = useCallback((itemId, serverInspection) => {
    const normalizedItemId = normalizeId(itemId)
    if (!normalizedItemId || !serverInspection) return
    randomInspectionDirtyItemsRef.current.delete(normalizedItemId)
    const serverDraft = buildRandomInspectionDraft(serverInspection)?.[normalizedItemId]
    setRandomInspectionDraftByItemId((prev) => ({
      ...(prev || {}),
      [normalizedItemId]: serverDraft || { id: normalizedItemId },
    }))
  }, [buildRandomInspectionDraft])

  // Cambia de donde se trajo un producto ya movido (una sola ubicacion).
  const changeRandomInspectionMovedOrigin = useCallback(async (row, originIds) => {
    const inspectionId = normalizeId(activeRandomInspection?.id)
    const itemId = normalizeId(row?.row_id || row?.id)
    if (!token || !inspectionId || !itemId || !Array.isArray(originIds) || !originIds.length) return
    try {
      const flushResult = await flushRandomInspectionDraft()
      if (flushResult?.completed) return
      const response = await authFetch(
        `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/cambiar-origen-movido/`,
        {
          method: 'POST',
          body: JSON.stringify({
            item_id: Number(itemId),
            subdivision_ids: originIds.map(Number),
            version: randomInspectionVersionRef.current,
          }),
        },
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (payload?.inspection) randomInspectionApplyServerRef.current?.(payload.inspection)
      if (Number.isFinite(Number(payload?.version))) randomInspectionVersionRef.current = Number(payload.version)
      if (!response.ok) {
        throw new Error(payload?.conflict
          ? 'La revisión se actualizó desde otro dispositivo. Vuelve a intentarlo.'
          : String(payload?.detail || '').trim() || 'No se pudo cambiar el origen.')
      }
      resetRandomInspectionItemDraftFromServer(itemId, payload?.inspection)
    } catch (error) {
      toast.current?.show({ severity: 'error', summary: 'Error', detail: error?.message || 'No se pudo cambiar el origen.', life: 4000 })
    }
  }, [activeRandomInspection?.id, flushRandomInspectionDraft, resetRandomInspectionItemDraftFromServer, token])

  // Producto que ya esta en la revision en otra fila: el revisor lo paso
  // todo a esta. Se cuenta aqui y sus filas de antes quedan "Movido".
  const moveRandomInspectionProductHere = useCallback(async () => {
    const inspectionId = normalizeId(activeRandomInspection?.id)
    const form = randomInspectionAdd
    const row = form?.moveRow
    const here = form?.location
    if (!token || !inspectionId || !row || !here?.subdivision_id) return
    // Se mueve sin cantidad: queda en esta fila por contar, como los demas.
    // Junto con el, los del mismo codigo base que quedaron marcados.
    const hereId = String(here.subdivision_id)
    const rowsToMove = [
      row,
      ...(Array.isArray(form?.moveCompanions) ? form.moveCompanions : [])
        .filter((companion) => companion?.checked && companion?.row)
        .map((companion) => companion.row),
    ]
    const itemId = normalizeId(row?.row_id || row?.id)
    const moved = []
    setRandomInspectionAdd((prev) => (prev ? { ...prev, saving: true, error: '' } : prev))
    try {
      const flushResult = await flushRandomInspectionDraft()
      if (flushResult?.completed) return
      for (const moveRow of rowsToMove) {
        const moveItemId = normalizeId(moveRow?.row_id || moveRow?.id)
        const others = (Array.isArray(moveRow?.ubicaciones_bodega) ? moveRow.ubicaciones_bodega : [])
          .filter((location) => location?.subdivision_id && String(location.subdivision_id) !== hereId)
        const chosenFrom = moveRow === row && form?.moveFrom && typeof form.moveFrom === 'object'
          ? Object.keys(form.moveFrom).filter((id) => form.moveFrom[id])
          : null
        const movedFrom = new Set(chosenFrom || inspectionMovedFromIds(activeRandomInspection, others, hereId))
        if (!movedFrom.size) {
          throw new Error('Marca de dónde vas a traer el producto.')
        }
        const response = await authFetch(
          `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/mover-producto/`,
          {
            method: 'POST',
            body: JSON.stringify({
              item_id: Number(moveItemId),
              subdivision_id: Number(here.subdivision_id),
              version: randomInspectionVersionRef.current,
              movido_desde: [...movedFrom].map(Number),
              conteo_ubicaciones: [
                { key: here.key || buildInspectionLocationKey({ ...here, sucursal_id: here.sucursal_id || moveRow?.sucursal_id }), subdivision_id: Number(here.subdivision_id), cantidad: null },
                ...others.map((location) => ({
                  key: location.key || buildInspectionLocationKey(location),
                  subdivision_id: Number(location.subdivision_id),
                  // Las que no se movieron se siguen contando.
                  cantidad: movedFrom.has(String(location.subdivision_id)) ? 0 : null,
                })),
              ],
            }),
          },
          token
        )
        const payload = await response.json().catch(() => ({}))
        if (payload?.inspection) randomInspectionApplyServerRef.current?.(payload.inspection)
        if (Number.isFinite(Number(payload?.version))) randomInspectionVersionRef.current = Number(payload.version)
        if (!response.ok) {
          const reason = payload?.conflict
            ? 'La revisión se actualizó desde otro dispositivo. Vuelve a intentarlo.'
            : String(payload?.detail || '').trim() || 'No se pudo mover el producto.'
          throw new Error(moved.length
            ? `Se movió ${moved.join(', ')}, pero ${moveRow?.producto_codigo || 'otro producto'} no: ${reason}`
            : reason)
        }
        resetRandomInspectionItemDraftFromServer(moveItemId, payload?.inspection)
        moved.push(moveRow?.producto_codigo || 'producto')
      }
      setRandomInspectionAdd(null)
      toast.current?.show({
        severity: 'success',
        summary: moved.length > 1 ? 'Productos movidos' : 'Producto movido',
        detail: `${moved.join(', ')} ${moved.length > 1 ? 'ahora están' : 'ahora está'} en ${here.label}: cuéntalo${moved.length > 1 ? 's' : ''} aquí. En su fila de antes queda${moved.length > 1 ? 'n' : ''} como "Movido".`,
        life: 4000,
      })
      setRandomInspectionHighlightRowId(itemId)
      window.setTimeout(() => {
        const target = document.querySelector(`[data-inspection-row="${itemId}"]:not(.quick-actions__inspection-row--moved)`)
        target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
        target?.querySelector('input')?.focus({ preventScroll: true })
      }, 120)
      window.setTimeout(() => setRandomInspectionHighlightRowId((current) => (current === itemId ? '' : current)), 2600)
    } catch (error) {
      setRandomInspectionAdd((prev) => (prev ? { ...prev, saving: false, error: error?.message || 'No se pudo mover el producto.' } : prev))
    }
  }, [activeRandomInspection, flushRandomInspectionDraft, randomInspectionAdd, resetRandomInspectionItemDraftFromServer, token])

  // Quita un producto que el revisor agrego (se equivoco).
  const [randomInspectionRemovingId, setRandomInspectionRemovingId] = useState('')
  const removeRandomInspectionAddedProduct = useCallback(async (row) => {
    const inspectionId = normalizeId(activeRandomInspection?.id)
    const itemId = normalizeId(row?.row_id || row?.id)
    if (!token || !inspectionId || !itemId || randomInspectionRemovingId) return
    setRandomInspectionRemovingId(itemId)
    try {
      const flushResult = await flushRandomInspectionDraft()
      if (flushResult?.completed) return
      const response = await authFetch(
        `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/quitar-producto/`,
        {
          method: 'POST',
          body: JSON.stringify({ item_id: Number(itemId), version: randomInspectionVersionRef.current }),
        },
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (payload?.inspection) randomInspectionApplyServerRef.current?.(payload.inspection)
      if (!response.ok) {
        throw new Error(
          payload?.conflict
            ? 'La revisión se actualizó desde otro dispositivo. Vuelve a intentarlo.'
            : String(payload?.detail || '').trim() || 'No se pudo quitar el producto.'
        )
      }
      const wasMoved = Boolean(row?.movido_por_revisor) && !row?.agregado_por_revisor
      if (wasMoved) resetRandomInspectionItemDraftFromServer(itemId, payload?.inspection)
      toast.current?.show({
        severity: 'success',
        summary: wasMoved ? 'Cambio deshecho' : 'Producto quitado',
        detail: wasMoved
          ? `${row?.producto_codigo || 'El producto'} volvió a su fila: cuéntalo ahí.`
          : `${row?.producto_codigo || 'El producto'} ya no está en esta revisión.`,
        life: 3000,
      })
    } catch (error) {
      toast.current?.show({ severity: 'error', summary: 'No se pudo quitar', detail: error?.message || 'No se pudo quitar el producto.', life: 4000 })
    } finally {
      setRandomInspectionRemovingId('')
    }
  }, [activeRandomInspection?.id, flushRandomInspectionDraft, randomInspectionRemovingId, resetRandomInspectionItemDraftFromServer, token])

  const jumpToRandomInspectionStep = useCallback((rowIndex) => {
    if (randomInspectionSubmitting) return
    let step = rowIndex
    if (isRandomInspectionTableMode) {
      step = Math.max(0, randomInspectionGroups.findIndex((group) => (
        group.entries.some((entry) => entry.rowIndex === rowIndex)
      )))
      const rowId = normalizeId(randomInspectionRows[rowIndex]?.row_id || randomInspectionRows[rowIndex]?.id)
      setRandomInspectionHighlightRowId(rowId)
      window.setTimeout(() => {
        document.querySelector(`[data-inspection-row="${rowId}"] input`)?.focus()
        document.querySelector(`[data-inspection-row="${rowId}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }, 60)
      window.setTimeout(() => setRandomInspectionHighlightRowId((current) => (current === rowId ? '' : current)), 2600)
    }
    setRandomInspectionError('')
    setRandomInspectionSearch('')
    setRandomInspectionShowSummary(false)
    setRandomInspectionStepIndex(step)
    void saveInspectionDraftToBackend(step)
  }, [
    isRandomInspectionTableMode,
    randomInspectionGroups,
    randomInspectionRows,
    randomInspectionSubmitting,
    saveInspectionDraftToBackend,
  ])

  const selectRandomInspectionAddProduct = useCallback((product) => {
    if (!product) return
    if (product.en_lista) {
      const rowIndex = randomInspectionRows.findIndex((row) => normalizeId(row?.producto_id) === normalizeId(product.id))
      const row = rowIndex >= 0 ? randomInspectionRows[rowIndex] : null
      // Ya esta en la revision pero en OTRA fila: se puede pasar todo aqui.
      // Si ya esta en esta fila (o lo agrego el revisor) solo se va a el.
      const alreadyHere = Boolean(activeRandomInspectionGroup?.entries?.some((entry) => (
        entry.rowIndex === rowIndex && !entry.movedAwayTo
      )))
      const canMove = Boolean(
        row &&
        !row.agregado_por_revisor &&
        !alreadyHere &&
        randomInspectionAdd?.fixedLocation &&
        randomInspectionAdd?.location?.subdivision_id
      )
      if (!canMove) {
        setRandomInspectionAdd(null)
        if (rowIndex >= 0) jumpToRandomInspectionStep(rowIndex)
        return
      }
      // Los del mismo codigo base que estan en la misma fila de origen se
      // traen junto con el (marcados; se pueden desmarcar).
      const hereId = String(randomInspectionAdd?.location?.subdivision_id || '')
      const originIds = new Set(
        (Array.isArray(row?.ubicaciones_bodega) ? row.ubicaciones_bodega : [])
          .map((location) => String(location?.subdivision_id || ''))
          .filter((id) => id && id !== hereId)
      )
      const baseCode = inspectionBaseCode(row?.producto_codigo)
      const companions = baseCode
        ? randomInspectionRows
          .map((other, otherIndex) => ({ row: other, rowIndex: otherIndex }))
          .filter(({ row: other, rowIndex: otherIndex }) => (
            otherIndex !== rowIndex &&
            !other?.agregado_por_revisor &&
            inspectionBaseCode(other?.producto_codigo) === baseCode &&
            !activeRandomInspectionGroup?.entries?.some((entry) => entry.rowIndex === otherIndex && !entry.movedAwayTo) &&
            (Array.isArray(other?.ubicaciones_bodega) ? other.ubicaciones_bodega : [])
              .some((location) => originIds.has(String(location?.subdivision_id || '')))
          ))
          .map((companion) => ({ ...companion, checked: true }))
        : []
      setRandomInspectionAdd((prev) => (prev ? {
        ...prev,
        selected: product,
        moveRow: row,
        moveRowIndex: rowIndex,
        moveCompanions: companions,
        moveFrom: Object.fromEntries(
          inspectionMovedFromIds(
            activeRandomInspection,
            Array.isArray(row?.ubicaciones_bodega) ? row.ubicaciones_bodega : [],
            hereId
          ).map((id) => [id, true])
        ),
        open: false,
        cantidad: '',
        mover: null,
        error: '',
      } : prev))
      window.setTimeout(() => document.querySelector('.quick-actions__inspection-add-qty')?.focus(), 0)
      return
    }
    setRandomInspectionAdd((prev) => (prev ? { ...prev, selected: product, moveRow: null, moveRowIndex: -1, moveCompanions: [], open: false, error: '' } : prev))
    window.setTimeout(() => document.querySelector('.quick-actions__inspection-add-qty')?.focus(), 0)
  }, [activeRandomInspection, activeRandomInspectionGroup, jumpToRandomInspectionStep, randomInspectionAdd?.fixedLocation, randomInspectionAdd?.location?.subdivision_id, randomInspectionRows])

  // "No lo encontre": queda en 0 y marcado para que administracion decida
  // (puede reubicarlo). Pasa al siguiente producto como "Siguiente".
  const handleRandomInspectionNotFound = useCallback((targetRow = null, { advance = true } = {}) => {
    const row = targetRow || activeRandomInspectionRow
    if (randomInspectionSubmitting || !row) return
    const itemId = normalizeId(row?.row_id || row?.id)
    if (!itemId) return
    setRandomInspectionDraftByItemId((prev) => {
      const current = prev?.[itemId] || {}
      return {
        ...prev,
        [itemId]: {
          ...current,
          id: itemId,
          no_encontrado: true,
          // Lo que habia escrito vuelve si se quita el "No lo encontre".
          ...(current.no_encontrado ? {} : {
            cantidad_previa: current.cantidad_reportada_input ?? '',
            por_ubicacion_previa: current.cantidad_reportada_por_ubicacion || {},
          }),
          cantidad_reportada_input: '',
          cantidad_reportada_por_ubicacion: {},
        },
      }
    })
    markRandomInspectionItemDirty(itemId)
    setRandomInspectionError('')
    if (!advance) return
    if (activeRandomInspectionStepIndex >= randomInspectionStepCount - 1) {
      setRandomInspectionShowSummary(true)
    } else {
      setRandomInspectionStepIndex(activeRandomInspectionStepIndex + 1)
    }
  }, [
    activeRandomInspectionRow,
    activeRandomInspectionStepIndex,
    markRandomInspectionItemDirty,
    randomInspectionStepCount,
    randomInspectionSubmitting,
  ])

  const handleRandomInspectionLocationCountChange = useCallback((itemId, locationKey, value) => {
    const normalizedItemId = normalizeId(itemId)
    const normalizedLocationKey = String(locationKey || '').trim()
    if (!normalizedItemId || !normalizedLocationKey) return

    setRandomInspectionDraftByItemId((prev) => {
      const current = prev?.[normalizedItemId] || {}
      const currentLocationCounts = (
        current?.cantidad_reportada_por_ubicacion &&
        typeof current.cantidad_reportada_por_ubicacion === 'object'
      )
        ? current.cantidad_reportada_por_ubicacion
        : {}

      // Escribir una cantidad quita el "no lo encontre" de esa ubicacion.
      const currentMarks = { ...(current?.ubicaciones_no_encontradas || {}) }
      delete currentMarks[normalizedLocationKey]
      return {
        ...prev,
        [normalizedItemId]: {
          ...current,
          id: normalizedItemId,
          no_encontrado: false,
          ubicaciones_no_encontradas: currentMarks,
          cantidad_reportada_por_ubicacion: {
            ...currentLocationCounts,
            [normalizedLocationKey]: normalizeQuantityInputString(value),
          },
        },
      }
    })
    markRandomInspectionItemDirty(normalizedItemId)
  }, [markRandomInspectionItemDirty])

  // "No lo encontre" en una ubicacion del producto: esa queda en 0 y marcada
  // (administracion lo ve igual). Si se marcan todas, es "no lo encontre".
  const handleRandomInspectionLocationNotFound = useCallback((row, locationKey) => {
    const itemId = normalizeId(row?.row_id || row?.id)
    const key = String(locationKey || '').trim()
    if (randomInspectionSubmitting || !itemId || !key) return
    const allKeys = (Array.isArray(row?.ubicaciones_bodega) ? row.ubicaciones_bodega : [])
      .map((location) => String(location?.key || '').trim())
      .filter(Boolean)
    setRandomInspectionDraftByItemId((prev) => {
      const current = prev?.[itemId] || {}
      const marks = { ...(current?.ubicaciones_no_encontradas || {}), [key]: true }
      const previo = current?.ubicaciones_no_encontradas?.[key]
        ? current?.ubicaciones_valor_previo || {}
        : { ...(current?.ubicaciones_valor_previo || {}), [key]: current?.cantidad_reportada_por_ubicacion?.[key] ?? '' }
      return {
        ...prev,
        [itemId]: {
          ...current,
          id: itemId,
          no_encontrado: allKeys.length > 0 && allKeys.every((locationKey2) => marks[locationKey2]),
          ubicaciones_no_encontradas: marks,
          // Lo que habia escrito vuelve si se quita el "No lo encontre".
          ubicaciones_valor_previo: previo,
          cantidad_reportada_por_ubicacion: {
            ...(current?.cantidad_reportada_por_ubicacion || {}),
            [key]: '0',
          },
        },
      }
    })
    markRandomInspectionItemDirty(itemId)
    setRandomInspectionError('')
  }, [markRandomInspectionItemDirty, randomInspectionSubmitting])

  // Quitar el "No lo encontre" (otro clic en el boton): vuelve la cantidad
  // que habia escrito antes de marcarlo. Sin `locationKey`, el del producto.
  const handleRandomInspectionUndoNotFound = useCallback((itemId, locationKey = '') => {
    const normalizedItemId = normalizeId(itemId)
    const key = String(locationKey || '').trim()
    if (randomInspectionSubmitting || !normalizedItemId) return
    setRandomInspectionDraftByItemId((prev) => {
      const current = prev?.[normalizedItemId] || {}
      if (!key) {
        return {
          ...prev,
          [normalizedItemId]: {
            ...current,
            id: normalizedItemId,
            no_encontrado: false,
            cantidad_reportada_input: current.cantidad_previa ?? '',
            cantidad_reportada_por_ubicacion: current.por_ubicacion_previa || {},
          },
        }
      }
      const marks = { ...(current?.ubicaciones_no_encontradas || {}) }
      delete marks[key]
      return {
        ...prev,
        [normalizedItemId]: {
          ...current,
          id: normalizedItemId,
          no_encontrado: false,
          ubicaciones_no_encontradas: marks,
          cantidad_reportada_por_ubicacion: {
            ...(current?.cantidad_reportada_por_ubicacion || {}),
            [key]: current?.ubicaciones_valor_previo?.[key] ?? '',
          },
        },
      }
    })
    markRandomInspectionItemDirty(normalizedItemId)
  }, [markRandomInspectionItemDirty, randomInspectionSubmitting])

  const clearRandomInspectionDiffAlert = useCallback((rowKey) => {
    delete randomInspectionDiffCheckedRef.current[rowKey]
    setRandomInspectionDiffAlerts((prev) => {
      if (!prev[rowKey]) return prev
      const next = { ...prev }
      delete next[rowKey]
      return next
    })
  }, [])

  // Al terminar de contar un producto (el cursor sale de su casilla): el
  // servidor dice si lo contado es muy distinto a lo esperado.
  const checkRandomInspectionRowDifference = useCallback(async (row) => {
    const inspectionId = normalizeId(activeRandomInspection?.id)
    const rowKey = normalizeId(row?.row_id || row?.id)
    const total = String(row?.cantidad_reportada_input ?? '').trim()
    if (!token || !inspectionId || !rowKey || !total || row?.no_encontrado) {
      if (rowKey) clearRandomInspectionDiffAlert(rowKey)
      return
    }
    if (randomInspectionDiffAckRef.current[rowKey] === total) return
    if (randomInspectionDiffCheckedRef.current[rowKey] === total) return
    randomInspectionDiffCheckedRef.current[rowKey] = total
    try {
      const response = await authFetch(
        `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/revisar-producto/`,
        { method: 'POST', body: JSON.stringify({ item_id: row?.id, cantidad: total }) },
        token
      )
      if (!response.ok) return
      const payload = await response.json().catch(() => ({}))
      setRandomInspectionDiffAlerts((prev) => {
        const flagged = Boolean(payload?.diferencia_grande)
        if (Boolean(prev[rowKey]) === flagged) return prev
        const next = { ...prev }
        if (flagged) next[rowKey] = total
        else delete next[rowKey]
        return next
      })
    } catch {
      // Es solo un aviso: si falla, se sigue contando normalmente.
    }
  }, [activeRandomInspection, clearRandomInspectionDiffAlert, token])

  const renderRandomInspectionDiffAlert = (row) => {
    const rowKey = normalizeId(row?.row_id || row?.id)
    if (!rowKey || !randomInspectionDiffAlerts[rowKey]) return null
    const code = String(row?.producto_codigo || '').trim() || 'este producto'
    return (
      <div className="quick-actions__diff-alert" role="alert" data-diff-alert={rowKey}>
        <i className="pi pi-exclamation-triangle" aria-hidden="true" />
        <div className="quick-actions__diff-alert-body">
          <strong>{`Revisa bien ${code}`}</strong>
          <p>
            Lo que contaste en este producto es muy distinto a lo esperado. Busca en todas sus ubicaciones y vuelve a contarlo antes de seguir.
          </p>
          <div className="quick-actions__diff-alert-actions">
            <button
              type="button"
              className="quick-actions__diff-alert-primary"
              onClick={() => {
                clearRandomInspectionDiffAlert(rowKey)
                const input = document.querySelector(`[data-inspection-row="${rowKey}"] input[data-count-input]`)
                  || document.querySelector('.quick-actions__inspection-count-field input')
                input?.focus()
                input?.select?.()
              }}
            >
              Volver a contar
            </button>
            <button
              type="button"
              className="quick-actions__diff-alert-secondary"
              onClick={() => {
                randomInspectionDiffAckRef.current[rowKey] = String(randomInspectionDiffAlerts[rowKey] || '')
                clearRandomInspectionDiffAlert(rowKey)
              }}
            >
              Mi conteo es correcto
            </button>
          </div>
        </div>
      </div>
    )
  }

  const handleSubmitRandomInspection = useCallback(
    async () => {
      const inspectionId = normalizeId(activeRandomInspection?.id)
      if (!token || !inspectionId) return
      const inspectionStatus = String(activeRandomInspection?.estado || '').trim().toLowerCase()
      if (inspectionStatus === 'completada') {
        setRandomInspectionError(
          'Esta inspección ya fue enviada y no puede volver a realizarse.'
        )
        return
      }

      if (!randomInspectionRows.length) {
        setRandomInspectionError('No hay productos para revisar en esta inspecci\u00f3n.')
        return
      }

      const itemsPayload = []
      for (const row of randomInspectionRows) {
        const rowId = normalizeId(row?.row_id || row?.id)
        if (!rowId) {
          setRandomInspectionError('Se encontr\u00f3 un item inv\u00e1lido en la inspecci\u00f3n.')
          return
        }

        if (row?.cantidad_reportada == null) {
          setRandomInspectionError(
            `Debes ingresar la cantidad contada para ${row?.producto_codigo || row?.producto_nombre || `item ${rowId}`}.`
          )
          return
        }
        const normalizedEstadoRevision = (
          toPositiveInt(row?.cantidad_reportada, 0) === toPositiveInt(row?.cantidad_esperada, 0)
            ? 'coincide'
            : 'no_coincide'
        )

        // Siempre la cantidad realmente contada: el servidor decide si
        // coincide comparandola con el stock del sistema en este momento.
        const payloadRow = {
          ...buildRandomInspectionItemDraftPayload(row),
          estado_revision: normalizedEstadoRevision,
          cantidad_reportada: toPositiveInt(row?.cantidad_reportada, -1),
        }
        if (payloadRow.cantidad_reportada < 0) {
          setRandomInspectionError(
            `Debes indicar la cantidad real para ${row?.producto_nombre || row?.producto_codigo || `item ${rowId}`}.`
          )
          return
        }
        itemsPayload.push(payloadRow)
      }

      const generalNote = randomInspectionHasGeneralIssue ? randomInspectionGeneralNote.trim() : ''
      if (randomInspectionHasGeneralIssue && !generalNote) {
        setRandomInspectionError('Cuéntanos qué pasó: el campo es obligatorio si marcaste que algo no salió como lo esperado.')
        return
      }

      setRandomInspectionError('')
      setRandomInspectionSubmitting(true)
      randomInspectionSubmittingRef.current = true
      try {
        // Primero lo que falte guardar de este dispositivo (y, si otro
        // dispositivo cambio algo, se detecta aca y se combina).
        const flushResult = await flushRandomInspectionDraft()
        if (flushResult?.completed) return
        if (flushResult?.conflict) {
          setRandomInspectionError(RANDOM_INSPECTION_CONFLICT_MESSAGE)
          return
        }

        const response = await authFetch(
          `${RANDOM_INSPECTION_DETAIL_ENDPOINT}/${encodeURIComponent(inspectionId)}/responder/`,
          {
            method: 'POST',
            body: JSON.stringify({
              items: itemsPayload,
              nota_general: generalNote,
              version: randomInspectionVersionRef.current,
            }),
          },
          token
        )
        const payload = await response.json().catch(() => ({}))
        if (response.status === 409 && payload?.completed) {
          handleRandomInspectionCompletedElsewhere()
          return
        }
        if (response.status === 409 && payload?.conflict) {
          // Otro dispositivo guardo cantidades distintas: no se envia con
          // datos viejos; se cargan los del servidor para revisarlos.
          if (payload?.inspection) applyServerRandomInspection(payload.inspection)
          setRandomInspectionError(RANDOM_INSPECTION_CONFLICT_MESSAGE)
          return
        }
        if (!response.ok) {
          throw new Error(
            String(payload?.detail || '').trim() || 'No se pudo guardar la inspección.'
          )
        }

        // Nunca se le dice al empleado si hubo diferencias: eso solo lo ve
        // administracion en "Diferencias reportadas".
        toast.current?.show({
          severity: 'success',
          summary: 'Inspección registrada',
          detail: 'La inspección se guardó correctamente.',
          life: 3200,
        })

        randomInspectionDirtyItemsRef.current = new Map()
        randomInspectionMetaDirtyRef.current = false
        closeRandomInspectionModal()
        const remoteReminders = await fetchRemindersFromBackend(token, { fresh: true })
        setReminders(remoteReminders)
      } catch (error) {
        setRandomInspectionError(
          error?.message || 'No se pudo guardar la inspección.'
        )
      } finally {
        randomInspectionSubmittingRef.current = false
        setRandomInspectionSubmitting(false)
      }
    },
    [
      activeRandomInspection,
      applyServerRandomInspection,
      closeRandomInspectionModal,
      flushRandomInspectionDraft,
      handleRandomInspectionCompletedElsewhere,
      randomInspectionRows,
      randomInspectionHasGeneralIssue,
      randomInspectionGeneralNote,
      token,
    ]
  )

  const handleVerifyRandomInspection = useCallback(
    async () => {
      const inspectionId = normalizeId(activeRandomInspection?.id)
      if (!token || !inspectionId) return

      if (!randomInspectionRowsToVerify.length) {
        setRandomInspectionError('Esta inspección no tiene diferencias por verificar.')
        return
      }

      const pendingRows = randomInspectionRowsToVerify.filter((row) => {
        const verificationState = String(row?.verificacion_estado || '').trim().toLowerCase()
        return verificationState === 'pendiente'
      })
      if (!pendingRows.length) {
        setRandomInspectionError('No hay diferencias pendientes de verificación.')
        return
      }

      setRandomInspectionError('')
      setRandomInspectionSubmitting(true)
      try {
        let latestInspection = activeRandomInspection
        for (const row of pendingRows) {
          const rowId = normalizeId(row?.row_id || row?.id)
          if (!rowId) continue

          const draft = randomInspectionDraftByItemId?.[rowId] || {}
          const action = String(draft?.accion || '').trim().toLowerCase() === 'rechazar'
            ? 'rechazar'
            : 'aprobar'
          const payloadBody = {
            accion: action,
            nota: String(draft?.nota_verificacion || '').trim(),
          }

          if (action === 'aprobar') {
            payloadBody.cantidad_confirmada = toPositiveInt(
              draft?.cantidad_confirmada,
              row?.cantidad_reportada == null
                ? toPositiveInt(row?.cantidad_esperada, 0)
                : toPositiveInt(row?.cantidad_reportada, 0)
            )
          }

          const response = await authFetch(
            `${RANDOM_INSPECTION_VERIFY_ITEM_ENDPOINT}/${encodeURIComponent(rowId)}/verificar/`,
            {
              method: 'POST',
              body: JSON.stringify(payloadBody),
            },
            token
          )
          const payload = await response.json().catch(() => ({}))
          if (!response.ok) {
            throw new Error(
              String(payload?.detail || '').trim() || 'No se pudo verificar un ítem de la inspección.'
            )
          }

          if (payload?.inspection && typeof payload.inspection === 'object') {
            latestInspection = payload.inspection
          }
        }

        if (latestInspection && typeof latestInspection === 'object') {
          setActiveRandomInspection(latestInspection)
        }

        const remoteReminders = await fetchRemindersFromBackend(token, { fresh: true })
        setReminders(remoteReminders)

        toast.current?.show({
          severity: 'success',
          summary: 'Verificación completada',
          detail: 'Se aplicaron las verificaciones de inventario reportadas.',
          life: 3200,
        })
        closeRandomInspectionModal()
      } catch (error) {
        setRandomInspectionError(
          error?.message || 'No se pudo completar la verificación de la inspección.'
        )
      } finally {
        setRandomInspectionSubmitting(false)
      }
    },
    [
      activeRandomInspection,
      closeRandomInspectionModal,
      randomInspectionDraftByItemId,
      randomInspectionRowsToVerify,
      token,
    ]
  )

  const receiveShipmentActionUrl = useCallback((action) => {
    const isImportacionEnvio = activeInTransitShipment?._source === 'importacion'
    return isImportacionEnvio
      ? `${API_URL}/importaciones/importaciones/envios/${encodeURIComponent(normalizeId(activeInTransitShipment?.envio_id) || normalizeId(activeInTransitShipment?.id))}/${action}/`
      : `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(normalizeId(activeInTransitShipment?.id))}/${action}/`
  }, [activeInTransitShipment])

  const applyReceiveShipmentProgress = useCallback((progress) => {
    const incoming = progress && typeof progress === 'object' ? progress : {}
    const shipmentId = normalizeId(activeInTransitShipment?.id)
    const source = activeInTransitShipment?._source
    // Al marcar varios checks seguidos las respuestas pueden llegar en otro
    // orden: lo recibido solo crece, asi que por producto gana el que tenga
    // mas recibido (a igualdad, el que acaba de llegar).
    const merge = (current) => {
      const merged = { ...(current && typeof current === 'object' ? current : {}) }
      Object.entries(incoming).forEach(([productId, entry]) => {
        const previous = merged[productId]
        if (!previous || Number(entry?.recibido || 0) >= Number(previous?.recibido || 0)) {
          merged[productId] = entry
        }
      })
      return merged
    }
    const nextProgress = merge(activeInTransitShipment?.recepcion_progreso)
    setActiveInTransitShipment((prev) => (prev ? { ...prev, recepcion_progreso: merge(prev.recepcion_progreso) } : prev))
    setInTransitShipments((prev) => (Array.isArray(prev)
      ? prev.map((item) => (
        normalizeId(item?.id) === shipmentId && item?._source === source
          ? { ...item, recepcion_progreso: nextProgress }
          : item
      ))
      : prev))
  }, [activeInTransitShipment])

  // Recibir por partes: lo marcado entra ya al stock (en la ubicacion elegida
  // o, si no hay, en POR UBICAR) y la sucursal puede venderlo enseguida.
  const receiveShipmentReceivableRows = useMemo(
    () => receiveShipmentRows.filter((row) => (
      !row?.recepcion_registrada && row?.recepcion_revisada && toPositiveInt(row?.cantidad_recibida, 0) > 0
    )),
    [receiveShipmentRows]
  )
  const receiveShipmentStorableRows = useMemo(
    () => receiveShipmentRows.filter((row) => (
      row?.recepcion_registrada &&
      toPositiveInt(row?.pendiente_guardar, 0) > 0 &&
      normalizeId(row?.location_draft_subdivision_id)
    )),
    [receiveShipmentRows]
  )

  const [receivingProductIds, setReceivingProductIds] = useState(() => new Set())
  // Copia inmediata de lo que esta en camino al servidor: el estado de React
  // tarda un render en actualizarse y un segundo click (o "marcar todos", o
  // la recepcion automatica al abrir) alcanzaba a mandar el mismo producto
  // otra vez.
  const receivingProductIdsRef = useRef(new Set())

  // Recibe ya estas filas (entran al stock). `blocking` deshabilita la
  // ventana mientras tanto (boton masivo); al marcar un check no se bloquea
  // para poder seguir marcando.
  const receiveRowsNow = useCallback(async (rowsToReceive, { blocking = false } = {}) => {
    const rows = (Array.isArray(rowsToReceive) ? rowsToReceive : []).filter((row) => (
      !row?.recepcion_registrada &&
      toPositiveInt(row?.cantidad_recibida, 0) > 0 &&
      !receivingProductIdsRef.current.has(normalizeId(row?.producto_id))
    ))
    if (!token || !activeInTransitShipment || !rows.length) return
    const ids = rows.map((row) => normalizeId(row?.producto_id))
    ids.forEach((id) => receivingProductIdsRef.current.add(id))
    setReceiveShipmentError('')
    if (blocking) setReceiveShipmentSubmitting(true)
    setReceivingProductIds((prev) => new Set([...prev, ...ids]))
    const postRows = async (batch) => {
      const response = await authFetch(
        receiveShipmentActionUrl('recibir-parcial'),
        {
          method: 'POST',
          body: JSON.stringify({
            items: batch.map((row) => ({
              producto_id: toPositiveInt(row?.producto_id, 0),
              cantidad: toPositiveInt(row?.cantidad_recibida, 0),
              // Lo que esta pantalla cree que ya se recibio: si el servidor
              // tiene otra cosa, la peticion es repetida y no suma nada.
              ya_recibido: toPositiveInt(row?.ya_recibido, 0),
              ...(normalizeId(row?.location_draft_subdivision_id)
                ? { subdivision_id: toPositiveInt(row.location_draft_subdivision_id, 0) }
                : {}),
            })),
          }),
        },
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (response.status === 409 && payload?.desactualizada) {
        // Ya estaba recibido (otra ventana/dispositivo): solo se actualiza.
        applyReceiveShipmentProgress(payload?.recepcion_progreso)
        return
      }
      if (!response.ok) throw new Error(String(payload?.detail || '').trim() || 'No se pudieron recibir los productos.')
      applyReceiveShipmentProgress(payload?.recepcion_progreso)
    }
    try {
      let receivedCount = rows.length
      try {
        await postRows(rows)
      } catch (batchError) {
        if (rows.length === 1) throw batchError
        receivedCount = 0
        const failed = []
        for (const row of rows) {
          try {
            await postRows([row])
            receivedCount += 1
          } catch (rowError) {
            failed.push(`${row?.producto_codigo || row?.producto_id}: ${rowError?.message || 'error'}`)
          }
        }
        if (failed.length) {
          setReceiveShipmentError(
            `No se pudieron recibir ${failed.length} producto(s): ${failed.slice(0, 3).join(' · ')}${failed.length > 3 ? '...' : ''}`
          )
        }
      }
      if (receivedCount > 0 && (blocking || rows.length > 1)) {
        toast.current?.show({
          severity: 'success',
          summary: 'Recibido',
          detail: `${receivedCount} producto(s) ya estan en stock y se pueden vender.`,
          life: 3200,
        })
      }
    } catch (error) {
      setReceiveShipmentError(error?.message || 'No se pudieron recibir los productos.')
    } finally {
      if (blocking) setReceiveShipmentSubmitting(false)
      ids.forEach((id) => receivingProductIdsRef.current.delete(id))
      setReceivingProductIds((prev) => {
        const next = new Set(prev)
        ids.forEach((id) => next.delete(id))
        return next
      })
    }
  }, [activeInTransitShipment, applyReceiveShipmentProgress, receiveShipmentActionUrl, token])

  const autoReceivedShipmentRef = useRef('')
  const activeInTransitShipmentKey = activeInTransitShipment
    ? `${activeInTransitShipment?._source || 'traslado'}-${normalizeId(activeInTransitShipment?.id)}`
    : ''
  useEffect(() => {
    if (!isReceiveShipmentModalOpen || !activeInTransitShipmentKey) {
      autoReceivedShipmentRef.current = ''
      return
    }
    if (autoReceivedShipmentRef.current === activeInTransitShipmentKey) return
    if (receiveShipmentSubmitting || !receiveShipmentRows.length) return
    // Esperar a que carguen las ubicaciones guardadas (llegan despues de
    // abrir); si se recibe antes, todo se iba a POR UBICAR. Si la carga
    // fallo no se hace nada automatico.
    if (inTransitSubdivisionsLoading || openingInTransitShipmentId || !inTransitSubdivisions.length) return
    autoReceivedShipmentRef.current = activeInTransitShipmentKey
    const hasDestination = (row) => normalizeId(row?.location_draft_subdivision_id) || row?.location_por_ubicar
    const withLocation = receiveShipmentReceivableRows.filter(hasDestination)
    // Marcados sin ubicacion (y sin elegir "Por ubicar"): se les quita el
    // check (no se reciben solos).
    receiveShipmentReceivableRows
      .filter((row) => !hasDestination(row))
      .forEach((row) => handleReceiveShipmentReviewToggle(normalizeId(row?.producto_id), false))
    if (withLocation.length) {
      void receiveRowsNow(withLocation, { blocking: true })
    }
  }, [
    activeInTransitShipmentKey,
    handleReceiveShipmentReviewToggle,
    inTransitSubdivisions.length,
    inTransitSubdivisionsLoading,
    isReceiveShipmentModalOpen,
    openingInTransitShipmentId,
    receiveRowsNow,
    receiveShipmentReceivableRows,
    receiveShipmentRows.length,
    receiveShipmentSubmitting,
  ])

  const handleReceiveMarkedRows = useCallback(
    () => receiveRowsNow(receiveShipmentReceivableRows, { blocking: true }),
    [receiveRowsNow, receiveShipmentReceivableRows]
  )

  // Marcar el check = ya se recibe ese producto (no hace falta terminar el
  // envio para que entre al stock).
  const handleReceiveRowCheck = useCallback((productId, checked) => {
    handleReceiveShipmentReviewToggle(productId, checked)
    if (!checked) return
    const row = receiveShipmentRows.find((item) => normalizeId(item?.producto_id) === normalizeId(productId))
    if (row) void receiveRowsNow([row])
  }, [handleReceiveShipmentReviewToggle, receiveRowsNow, receiveShipmentRows])

  const handleReceiveAllCheck = useCallback((checked) => {
    handleReceiveShipmentToggleAllReviewed(checked)
    if (checked) void receiveRowsNow(receiveShipmentRows, { blocking: true })
  }, [handleReceiveShipmentToggleAllReviewed, receiveRowsNow, receiveShipmentRows])

  // Avance de la recepcion (barra arriba de la lista).
  const receiveShipmentProgressSummary = useMemo(() => {
    const total = receiveShipmentRows.length
    const received = receiveShipmentRows.filter((row) => row?.recepcion_registrada).length
    const unitsSent = receiveShipmentRows.reduce((sum, row) => sum + toPositiveInt(row?.cantidad_enviada, 0), 0)
    const unitsReceived = receiveShipmentRows.reduce((sum, row) => sum + toPositiveInt(row?.ya_recibido, 0), 0)
    const toStore = receiveShipmentRows.filter((row) => toPositiveInt(row?.pendiente_guardar, 0) > 0).length
    return {
      total,
      received,
      unitsSent,
      unitsReceived,
      toStore,
      percent: total ? Math.round((received / total) * 100) : 0,
    }
  }, [receiveShipmentRows])

  // Guardar: mueve desde POR UBICAR a la ubicacion elegida.
  const handleStoreReceivedRows = useCallback(async (rowsToStore) => {
    const rows = (Array.isArray(rowsToStore) ? rowsToStore : []).filter((row) => normalizeId(row?.location_draft_subdivision_id))
    if (!token || !activeInTransitShipment || !rows.length) return
    setReceiveShipmentError('')
    setReceiveShipmentSubmitting(true)
    try {
      const response = await authFetch(
        receiveShipmentActionUrl('guardar-ubicaciones'),
        {
          method: 'POST',
          body: JSON.stringify({
            items: rows.map((row) => ({
              producto_id: toPositiveInt(row?.producto_id, 0),
              subdivision_id: toPositiveInt(row?.location_draft_subdivision_id, 0),
            })),
          }),
        },
        token
      )
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(String(payload?.detail || '').trim() || 'No se pudieron guardar las ubicaciones.')
      applyReceiveShipmentProgress(payload?.recepcion_progreso)
      toast.current?.show({
        severity: 'success',
        summary: 'Guardado',
        detail: `${rows.length} producto(s) guardados en su ubicacion.`,
        life: 2600,
      })
    } catch (error) {
      setReceiveShipmentError(error?.message || 'No se pudieron guardar las ubicaciones.')
    } finally {
      setReceiveShipmentSubmitting(false)
    }
  }, [activeInTransitShipment, applyReceiveShipmentProgress, receiveShipmentActionUrl, token])

  const handleSubmitShipmentReception = useCallback(
    async () => {
      if (!token || !activeInTransitShipment) return

      const rows = receiveShipmentRows
      if (!rows.length) {
        setReceiveShipmentError('No hay productos para registrar recepción.')
        return
      }

      const builtItems = []
      let totalMissing = 0
      for (const row of rows) {
        const rowValidationMessage = getReceiveShipmentRowValidationMessage(row, {
          requireReviewed: true,
        })
        if (rowValidationMessage) {
          setReceiveShipmentError(rowValidationMessage)
          return
        }

        const productId = toPositiveInt(row?.producto_id, 0)
        const sentQty = toPositiveInt(row?.cantidad_enviada, 0)
        const receivedQty = toPositiveInt(row?.cantidad_recibida, 0)
        const missingQty = Math.max(0, sentQty - receivedQty)
        const locations = (Array.isArray(row?.ubicaciones) ? row.ubicaciones : [])
          .map((location) => ({
            subdivision_id: toPositiveInt(location?.subdivision_id, 0),
            cantidad: toPositiveInt(location?.cantidad, 0),
          }))
          .filter((location) => location.subdivision_id > 0 && location.cantidad > 0)

        totalMissing += missingQty
        builtItems.push({
          producto_id: productId,
          cantidad_recibida: receivedQty,
          novedad: missingQty > 0
            ? String(row?.novedad || 'Faltante reportado en recepcion.').trim()
            : String(row?.novedad || '').trim(),
          ubicaciones: locations,
          cantidad_faltante: missingQty,
          producto_nombre: row?.producto_nombre || '',
          producto_codigo: row?.producto_codigo || '',
        })
      }

      const normalizedResult = totalMissing > 0 ? 'incompleto' : 'completo'
      if (normalizedResult === 'completo' && totalMissing > 0) {
        setReceiveShipmentError('No puedes marcar completo si hay faltantes.')
        return
      }
      if (normalizedResult === 'incompleto' && totalMissing <= 0) {
        setReceiveShipmentError('Para marcar incompleto debe existir al menos un faltante.')
        return
      }

      const generalNote = receiveShipmentHasGeneralIssue ? receiveShipmentGeneralNote.trim() : ''
      if (receiveShipmentHasGeneralIssue && !generalNote) {
        setReceiveShipmentError('Cuéntanos qué pasó: el campo es obligatorio si marcaste que algo no salió como lo esperado.')
        return
      }

      setReceiveShipmentError('')
      setReceiveShipmentSubmitting(true)
      try {
        const isImportacionEnvio = activeInTransitShipment?._source === 'importacion'
        const confirmUrl = isImportacionEnvio
          ? `${API_URL}/importaciones/importaciones/envios/${encodeURIComponent(normalizeId(activeInTransitShipment?.envio_id))}/confirmar-recepcion/`
          : `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(normalizeId(activeInTransitShipment?.id))}/confirmar-recepcion/`
        const response = await authFetch(
          confirmUrl,
          {
            method: 'POST',
            body: JSON.stringify({
              resultado: normalizedResult,
              items: builtItems.map((item) => ({
                producto_id: item.producto_id,
                cantidad_recibida: item.cantidad_recibida,
                novedad: item.novedad,
                ubicaciones: item.ubicaciones,
              })),
              nota_general: generalNote,
            }),
          },
          token
        )
        const payload = await response.json().catch(() => ({}))
        // Ya estaba cerrada (un "Listo" anterior llego al servidor pero la
        // respuesta se perdio, u otra persona la cerro): no es un error, el
        // inventario ya esta bien; se cierra el modal y se refresca la lista.
        const alreadyRegistered = !response.ok && Boolean(payload?.ya_registrada)
        if (!response.ok && !alreadyRegistered) {
          throw new Error(
            String(payload?.detail || '').trim() || 'No se pudo confirmar la recepción del envío.'
          )
        }

        // La recepcion ya quedo guardada: si falla el recordatorio no debe
        // dejar el modal abierto (el siguiente "Listo" chocaria con
        // "ya fue registrada").
        try {
          if (alreadyRegistered) {
            // Nada que avisar: el recordatorio salio con la primera confirmacion.
          } else if (payload?.recordatorio_enviado) {
            const remoteReminders = await fetchRemindersFromBackend(token)
            setReminders(remoteReminders)
          } else {
            await appendShipmentReceptionReminder({
              shipment: activeInTransitShipment,
              result: normalizedResult,
              totalMissing,
              items: builtItems,
            })
          }
        } catch (reminderError) {
          console.error('No se pudo registrar el recordatorio de recepcion.', reminderError)
        }
        if (isImportacionEnvio) {
          try { localStorage.removeItem(`rs_draft_${normalizeId(activeInTransitShipment?.id)}`) } catch { /* noop */ }
        }
        // Sale de "Envios en camino" de inmediato, sin esperar al refresco.
        const closedId = normalizeId(activeInTransitShipment?.id)
        const closedSource = activeInTransitShipment?._source
        setInTransitShipments((prev) => (Array.isArray(prev)
          ? prev.filter((item) => !(normalizeId(item?.id) === closedId && item?._source === closedSource))
          : prev))
        closeReceiveShipmentModal()
        await fetchInTransitTransferShipments({ silent: true, force: true })
      } catch (error) {
        setReceiveShipmentError(
          error?.message || 'No se pudo confirmar la recepción del envío.'
        )
      } finally {
        setReceiveShipmentSubmitting(false)
      }
    },
    [
      activeInTransitShipment,
      appendShipmentReceptionReminder,
      closeReceiveShipmentModal,
      fetchInTransitTransferShipments,
      getReceiveShipmentRowValidationMessage,
      receiveShipmentGeneralNote,
      receiveShipmentHasGeneralIssue,
      receiveShipmentRows,
      token,
    ]
  )

  const handleUrgentShieldClick = useCallback(
    (shield) => {
      if (!shield) return
      if (shield.kind === 'pending_shipment') {
        if (shield.target?.solicitud) {
          void handleOpenPendingShipment(shield.target.solicitud)
          return
        }
        setIsInTransitShipmentsOpen(false)
        if (!isPendingShipmentsOpen) {
          setIsPendingShipmentsOpen(true)
        }
        void fetchPendingTransferShipments()
        return
      }

      openReminderModal(shield.reminderId)
    },
    [fetchPendingTransferShipments, handleOpenPendingShipment, isPendingShipmentsOpen, openReminderModal]
  )

  // Clic en una notificacion del sistema: llevar al usuario al lugar exacto
  // de la notificacion (su recordatorio, los envios, la inspeccion o la
  // solicitud web), no solo enfocar la app.
  const remindersRef = useRef(reminders)
  remindersRef.current = reminders
  const handleNotificationTargetRef = useRef(null)
  handleNotificationTargetRef.current = (target) => {
    const kind = target?.kind
    const id = normalizeId(target?.id)
    if (kind === 'envios' && canDecideTransferRequest && hasPendingShipments) {
      setIsInTransitShipmentsOpen(false)
      setIsPendingShipmentsOpen(true)
      void fetchPendingTransferShipments()
      return
    }
    if (kind === 'solicitud_web' && id && typeof onOpenSolicitudWeb === 'function') {
      onOpenSolicitudWeb(id)
      return
    }
    if (kind === 'inspeccion' && id) {
      const reminder = (remindersRef.current || []).find((item) => normalizeId(item?.id) === id)
      if (reminder) {
        void handleOpenRandomInspectionFromReminder(reminder)
        return
      }
    }
    openReminderModal(id)
  }

  useEffect(
    () => subscribeToNotificationClicks((target) => handleNotificationTargetRef.current?.(target)),
    []
  )

  // Todo recibido (y nada en POR UBICAR): popup de "completo" con confeti;
  // "Listo" confirma la recepcion y cierra el envio.
  const [receiveCompleteDismissedKey, setReceiveCompleteDismissedKey] = useState('')
  const receiveCompleteStats = useMemo(() => {
    const rows = receiveShipmentRows
    const allDone = rows.length > 0 && rows.every((row) => (
      row?.recepcion_registrada && toPositiveInt(row?.pendiente_guardar, 0) === 0
    ))
    const missingRows = rows.filter((row) => toPositiveInt(row?.cantidad_faltante, 0) > 0)
    return {
      allDone,
      productCount: rows.length,
      unitCount: rows.reduce((sum, row) => sum + toPositiveInt(row?.ya_recibido, 0), 0),
      missingUnits: missingRows.reduce((sum, row) => sum + toPositiveInt(row?.cantidad_faltante, 0), 0),
      missingProducts: missingRows.length,
    }
  }, [receiveShipmentRows])
  const showReceiveComplete = (
    isReceiveShipmentModalOpen &&
    Boolean(activeInTransitShipmentKey) &&
    receiveCompleteStats.allDone &&
    !receivingProductIds.size &&
    receiveCompleteDismissedKey !== activeInTransitShipmentKey
  )

  return (
    <>
      <Toast ref={toast} />
      <ReceiveCompleteDialog
        open={showReceiveComplete}
        title={activeInTransitShipment?._source === 'importacion' ? '¡Esta importación está completa!' : '¡Este traslado está completo!'}
        productCount={receiveCompleteStats.productCount}
        unitCount={receiveCompleteStats.unitCount}
        missingUnits={receiveCompleteStats.missingUnits}
        missingProducts={receiveCompleteStats.missingProducts}
        busy={receiveShipmentSubmitting}
        error={receiveShipmentError}
        onDone={() => void handleSubmitShipmentReception()}
        onBack={() => setReceiveCompleteDismissedKey(activeInTransitShipmentKey)}
      />
      {urgentShieldStyles.map((shield) => (
        <button
          key={`quick-actions-urgent-shield-${shield.id}`}
          type="button"
          className="quick-actions__urgent-shield"
          style={shield.style}
          onClick={() => handleUrgentShieldClick(shield)}
          aria-label={
            shield.kind === 'pending_shipment'
              ? 'Abrir envío pendiente de traslado'
              : shield.kind === 'rejected_transfer'
                ? 'Corregir solicitud de traslado rechazada'
                : 'Resolver solicitud de traslado pendiente'
          }
        >
          {shield.target?.isUrgente && (
            <span className="quick-actions__urgent-exclamation" aria-hidden="true"><UberIcon size={16} /></span>
          )}
          {shield.id === activeUrgentShield?.id && urgentMessageStyle && (
            <span className="quick-actions__urgent-message" style={urgentMessageStyle} aria-hidden="true">
              {activeUrgentShield?.message || URGENT_DECISION_MESSAGE}
            </span>
          )}
        </button>
      ))}
      {llegadaShipment && (
        <LlegadaDialog
          shipment={llegadaShipment}
          token={token}
          darkMode={darkMode}
          onClose={() => setLlegadaShipment(null)}
          onConfirmed={(shipment) => {
            setLlegadaShipment(null)
            // Sale de "Envios en camino" y pasa a "Por ubicar".
            setInTransitShipments((prev) => (Array.isArray(prev)
              ? prev.filter((item) => !(normalizeId(item?.id) === normalizeId(shipment?.id) && item?._source === shipment?._source))
              : prev))
            requestPorGuardarRefresh()
            toast.current?.show({
              severity: 'success',
              summary: 'Llegada confirmada',
              detail: 'Ya se puede vender. Cuenta y guarda cada producto en "Por ubicar".',
              life: 4200,
            })
          }}
        />
      )}
      <div ref={dockRef} className={`quick-actions__dock ${darkMode ? 'dark' : 'light'}${urgentShieldStyles.length ? ' has-urgent-shield' : ''} is-compact`}>
        {canViewInTransitShipments && (
          <PorGuardar
            token={token}
            darkMode={darkMode}
            onSaved={(message) => toast.current?.show({ severity: 'success', summary: 'Por ubicar', detail: message, life: 2600 })}
          />
        )}
        <CajaReposicion
          token={token}
          isAdmin={isAdministrator}
          darkMode={darkMode}
          onOpenCaja={onOpenCajaChica}
        />
        {inTransitPill.present && (
          <div
            ref={inTransitShipmentsRef}
            className={`quick-actions__pending-shipments quick-actions__in-transit${isInTransitShipmentsOpen ? ' is-open' : ''}${inTransitPill.leaving ? ' is-leaving' : ''}`}
          >
            <button
              ref={handleInTransitShipmentsTriggerRef}
              type="button"
              className="quick-actions__pending-shipments-trigger quick-actions__in-transit-trigger"
              onClick={() => void toggleInTransitShipmentsPanel()}
              aria-label="Envíos en camino"
              data-title="Envíos en camino"
            >
              <Truck className="quick-actions__pending-shipments-icon" aria-hidden="true" />
              <span className="quick-actions__pending-shipments-label">Envíos en camino</span>
              <span className="quick-actions__pending-shipments-count">
                {inTransitShipmentsLoading ? '...' : visibleInTransitShipments.length}
              </span>
            </button>

            {isInTransitShipmentsOpen && (
              <div className="quick-actions__pending-shipments-panel quick-actions__in-transit-panel" role="dialog" aria-label="Envíos en camino">
                <div className="quick-actions__pending-shipments-head">
                  <strong>Envíos por recibir</strong>
                  <button
                    type="button"
                    className="quick-actions__pending-shipments-refresh"
                    onClick={() => void fetchInTransitTransferShipments()}
                    disabled={inTransitShipmentsLoading}
                    aria-label="Actualizar envíos en camino"
                  >
                    <i className="pi pi-refresh" aria-hidden="true" />
                  </button>
                </div>

                <div className="quick-actions__pending-shipments-list">
                  {inTransitShipmentsLoading ? (
                    <p
                      className="quick-actions__pending-shipments-empty quick-actions__pending-shipments-loading"
                      role="status"
                      aria-live="polite"
                    >
                      <Loader2 size={14} />
                      <span>Cargando envíos en camino...</span>
                    </p>
                  ) : !visibleInTransitShipments.length ? (
                    <p className="quick-actions__pending-shipments-empty">No hay envíos en camino.</p>
                  ) : (() => {
                    const renderInTransitItem = (shipment, grouped = false) => {
                      const shipmentId = normalizeId(shipment?.id)
                      const isOpening = shipmentId && openingInTransitShipmentId === shipmentId
                      const doc = String(shipment?.no_documento || shipmentId || '').trim()
                      const providerBranch = String(shipment?.sucursal_proveedora || '').trim()
                      const receiveBranch = String(shipment?.sucursal_solicitante || '').trim()
                      const fecha = String(shipment?.fecha || '').trim()
                      const relatedReminder = shipment?.reminder || null
                      const blockedReason = shipmentId ? inTransitShipmentBlockers[shipmentId] : ''
                      const isUrgentShipment = Boolean(shipment?.urgente || relatedReminder?.context?.urgente)

                      return (
                        <button
                          key={`in-transit-shipment-${shipment?._source || 'traslado'}-${shipmentId || doc || 'row'}`}
                          type="button"
                          className={`quick-actions__pending-shipments-item quick-actions__in-transit-item${grouped ? ' is-grouped' : ''}${isUrgentShipment ? ' is-urgente' : ''}`}
                          onClick={() => {
                            if (relatedReminder) {
                              void handleOpenInTransitShipmentFromReminder(relatedReminder)
                              return
                            }
                            void handleOpenInTransitShipment(shipment)
                          }}
                          disabled={Boolean(isOpening)}
                        >
                          <span className="quick-actions__pending-shipments-item-title">
                            {doc ? `#${doc}` : 'Traslado sin documento'}
                            {isUrgentShipment && <em className="quick-actions__in-transit-urgent-badge">URGENTE</em>}
                          </span>
                          <span className={`quick-actions__pending-shipments-item-meta${grouped ? ' quick-actions__in-transit-item-from' : ''}`}>
                            {grouped
                              ? (
                                <>
                                  <small>Desde</small>
                                  <strong>{providerBranch || 'Traslado enviado'}</strong>
                                </>
                              )
                              : (providerBranch ? `Desde: ${providerBranch}` : 'Desde: traslado enviado')}
                          </span>
                          {!grouped && (
                            <span className="quick-actions__pending-shipments-item-meta">
                              {receiveBranch ? `Hacia: ${receiveBranch}` : 'Hacia: sucursal destino'}
                            </span>
                          )}
                          <span className="quick-actions__pending-shipments-item-meta">
                            {isOpening
                              ? 'Abriendo...'
                              : (fecha
                                ? `Fecha: ${formatDate(fecha)}`
                                : (relatedReminder ? 'Abrir envío en camino' : 'Abrir recepción'))}
                          </span>
                          {blockedReason && (
                            <span className="quick-actions__in-transit-item-blocker" role="alert">
                              <strong>No se puede recibir:</strong> {blockedReason}
                            </span>
                          )}
                        </button>
                      )
                    }

                    // Los urgentes van primero (el resto conserva su orden).
                    const urgentFirstShipments = [
                      ...visibleInTransitShipments.filter((s) => s?.urgente || s?.reminder?.context?.urgente),
                      ...visibleInTransitShipments.filter((s) => !(s?.urgente || s?.reminder?.context?.urgente)),
                    ]

                    if (!isAdministrator) {
                      return urgentFirstShipments.map((shipment) => renderInTransitItem(shipment, true))
                    }

                    const groups = []
                    const groupsByKey = new Map()
                    urgentFirstShipments.forEach((shipment) => {
                      const name = String(shipment?.sucursal_solicitante || '').trim() || 'Sucursal destino'
                      const key = name.toLowerCase()
                      if (!groupsByKey.has(key)) {
                        const group = { key, name, items: [] }
                        groupsByKey.set(key, group)
                        groups.push(group)
                      }
                      groupsByKey.get(key).items.push(shipment)
                    })

                    return groups.map((group, index) => {
                      const isOpen = inTransitGroupsToggled[group.key] ?? index === 0
                      const senders = [...new Set(
                        group.items.map((item) => String(item?.sucursal_proveedora || '').trim()).filter(Boolean)
                      )]
                      const urgentCount = group.items.filter((s) => s?.urgente || s?.reminder?.context?.urgente).length
                      return (
                        <section
                          key={`in-transit-group-${group.key}`}
                          className={`quick-actions__in-transit-group${isOpen ? ' is-open' : ''}${urgentCount ? ' has-urgente' : ''}`}
                        >
                          <button
                            type="button"
                            className="quick-actions__in-transit-group-head"
                            aria-expanded={isOpen}
                            onClick={() => setInTransitGroupsToggled((prev) => ({ ...prev, [group.key]: !isOpen }))}
                          >
                            <span className="quick-actions__in-transit-group-text">
                              <strong>{group.name}</strong>
                              {senders.length > 0 && <small>Envían: {senders.join(', ')}</small>}
                            </span>
                            {urgentCount > 0 && (
                              <span className="quick-actions__in-transit-urgent-badge quick-actions__in-transit-group-urgent">
                                {urgentCount === 1 ? '1 URGENTE' : `${urgentCount} URGENTES`}
                              </span>
                            )}
                            <span className="quick-actions__in-transit-group-count">{group.items.length}</span>
                            <i className={`pi ${isOpen ? 'pi-chevron-up' : 'pi-chevron-down'}`} aria-hidden="true" />
                          </button>
                          {isOpen && (
                            <div className="quick-actions__in-transit-group-body">
                              {group.items.map((shipment) => renderInTransitItem(shipment, true))}
                            </div>
                          )}
                        </section>
                      )
                    })
                  })()}
                </div>
              </div>
            )}
          </div>
        )}

        {pendingShipmentsPill.present && (
          <div
            ref={pendingShipmentsRef}
            className={`quick-actions__pending-shipments${isPendingShipmentsOpen ? ' is-open' : ''}${pendingShipmentsPill.leaving ? ' is-leaving' : ''}`}
          >
            <button
              ref={handlePendingShipmentsTriggerRef}
              type="button"
              className="quick-actions__pending-shipments-trigger"
              onClick={() => void togglePendingShipmentsPanel()}
              aria-label="Envíos pendientes"
              data-title="Envíos pendientes"
            >
              <PackageCheck className="quick-actions__pending-shipments-icon" aria-hidden="true" />
              <span className="quick-actions__pending-shipments-label">Envíos pendientes</span>
              <span className="quick-actions__pending-shipments-count">
                {pendingShipmentsLoading ? '...' : pendingShipments.length}
              </span>
            </button>

            {isPendingShipmentsOpen && (
              <div className="quick-actions__pending-shipments-panel" role="dialog" aria-label="Envíos pendientes">
                <div className="quick-actions__pending-shipments-head">
                  <strong>Solicitudes por enviar</strong>
                  <button
                    type="button"
                    className="quick-actions__pending-shipments-refresh"
                    onClick={() => void fetchPendingTransferShipments()}
                    disabled={pendingShipmentsLoading}
                    aria-label="Actualizar envíos pendientes"
                  >
                    <i className="pi pi-refresh" aria-hidden="true" />
                  </button>
                </div>

                <div className="quick-actions__pending-shipments-list">
                  {pendingShipmentsLoading ? (
                    <p
                      className="quick-actions__pending-shipments-empty quick-actions__pending-shipments-loading"
                      role="status"
                      aria-live="polite"
                    >
                      <Loader2 size={14} />
                      <span>Cargando envíos pendientes...</span>
                    </p>
                  ) : !pendingShipments.length ? (
                    <p className="quick-actions__pending-shipments-empty">No hay envíos pendientes.</p>
                  ) : (
                    pendingShipments.map((solicitud) => {
                      const solicitudId = normalizeId(solicitud?.id)
                      const isOpening = solicitudId && openingPendingShipmentId === solicitudId
                      const doc = String(solicitud?.no_documento || solicitudId || '').trim()
                      const solicitante = String(solicitud?.sucursal_solicitante || '').trim() || 'Sucursal solicitante'
                      const fecha = String(solicitud?.fecha || '').trim()

                      return (
                        <button
                          key={`pending-shipment-${solicitudId || doc || 'row'}`}
                          type="button"
                          className="quick-actions__pending-shipments-item"
                          onClick={() => void handleOpenPendingShipment(solicitud)}
                          disabled={Boolean(isOpening)}
                        >
                          <span className="quick-actions__pending-shipments-item-title">
                            {doc ? `#${doc}` : 'Solicitud sin documento'}
                          </span>
                          <span className="quick-actions__pending-shipments-item-meta">
                            Destino: {solicitante}
                          </span>
                          <span className="quick-actions__pending-shipments-item-meta">
                            {isOpening ? (
                              <span className="quick-actions__pending-shipments-loading" aria-live="polite">
                                <Loader2 size={14} className="quick-actions__pending-shipments-loading-icon" />
                                <span>Generando número...</span>
                              </span>
                            ) : (
                              (fecha ? `Fecha: ${formatDate(fecha)}` : 'Abrir en salidas')
                            )}
                          </span>
                        </button>
                      )
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {pendingReviewsPill.present && (
          <div
            ref={pendingReviewsRef}
            className={`quick-actions__pending-shipments quick-actions__pending-reviews${isPendingReviewsOpen ? ' is-open' : ''}${pendingReviewsPill.leaving ? ' is-leaving' : ''}`}
          >
            <button
              type="button"
              className="quick-actions__pending-shipments-trigger quick-actions__pending-reviews-trigger"
              onClick={handlePendingReviewsClick}
              aria-label="Revisión pendiente"
              data-title="Revisión pendiente"
            >
              <ClipboardCheck className="quick-actions__pending-shipments-icon" aria-hidden="true" />
              <span className="quick-actions__pending-shipments-label">Revisión pendiente</span>
              <span
                className={`quick-actions__pending-shipments-count${pendingReviewItems.some((item) => item.badge?.tone === 'done') ? ' is-ready' : ''}`}
              >
                {pendingReviewItems.length}
              </span>
            </button>

            {isPendingReviewsOpen && (
              <div className="quick-actions__pending-shipments-panel" role="dialog" aria-label="Revisiones pendientes">
                <div className="quick-actions__pending-shipments-head">
                  <strong>Revisiones pendientes</strong>
                </div>
                <div className="quick-actions__pending-shipments-list">
                  {pendingReviewItems.map((item) => {
                    return (
                      <button
                        key={item.key}
                        type="button"
                        className="quick-actions__pending-shipments-item"
                        onClick={() => {
                          setIsPendingReviewsOpen(false)
                          item.onOpen()
                        }}
                      >
                        <span className="quick-actions__pending-shipments-item-title">{item.title}</span>
                        {item.metas.map((meta) => (
                          <span key={meta} className="quick-actions__pending-shipments-item-meta">{meta}</span>
                        ))}
                        {item.badge && (
                          <span className={`quick-actions__review-badge quick-actions__review-badge--${item.badge.tone}`}>
                            {item.badge.label}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        <div
          ref={wrapRef}
          className={`quick-actions ${darkMode ? 'dark' : 'light'}${urgentShieldStyles.length ? ' has-urgent-shield' : ''}`}
          onMouseLeave={hideBlob}
        >
          <span
            className={[
              'quick-actions__blob',
              blob.visible ? 'is-visible' : '',
              isMoving ? 'is-moving' : '',
            ].join(' ')}
            style={{
              transform: `translate3d(${blob.x}px, ${blob.y}px, 0)`,
              width: `${blob.w}px`,
              height: `${blob.h}px`,
            }}
            aria-hidden="true"
          />

          <button
            ref={handleReminderButtonRef}
            type="button"
            className={`quick-actions__button quick-actions__button--reminders${isReminderModalOpen ? ' is-active' : ''}`}
            aria-label="Recordatorios"
            onClick={() => openReminderModal()}
            onMouseEnter={() => showAndMove(1)}
            onFocus={() => showAndMove(1)}
          >
            <Bell />
            {(hasPendingReminder || unreadSolicitudesWeb.length > 0) && (
              <span className="quick-actions__pending-dots" aria-hidden="true">
                <span className="quick-actions__pending-dot quick-actions__pending-dot--1" />
              </span>
            )}
          </button>

          <button
            ref={setBtnRef(2)}
            type="button"
            className="quick-actions__button"
            aria-label={darkMode ? 'Activar modo claro' : 'Activar modo oscuro'}
            onClick={onToggleTheme}
            onMouseEnter={() => showAndMove(2)}
            onFocus={() => showAndMove(2)}
          >
            {darkMode ? <SunMedium /> : <Moon />}
          </button>
        </div>
      </div>

      <RecordatoriosPopup
        open={isReminderModalOpen}
        onClose={closeReminderModal}
        token={token}
        currentUser={user}
        currentUserName={currentUserName}
        currentUserIds={currentUserIdValues}
        currentReceiveBranchIds={currentReceiveBranchIds}
        reminders={personalReminders}
        allReminders={reminders}
        onMarkReminderSeen={handleMarkReminderSeen}
        darkMode={darkMode}
        onError={showErrorToast}
        onApplyRemindersUpdate={applyReminderUpdate}
        focusReminderId={focusReminderId}
        onFocusReminderHandled={() => setFocusReminderId('')}
        onTransferDecisionAccepted={onTransferDecisionAccepted}
        onOpenTransferRequestInEntradas={onOpenTransferRequestInEntradas}
        onOpenTransferRequestInTransit={handleOpenInTransitShipmentFromReminder}
        onOpenTransferRequestInSalidas={onOpenTransferRequestInSalidas}
        onOpenRandomInspection={handleOpenRandomInspectionFromReminder}
        onOpenTransferIssuesSection={onOpenTransferIssuesSection}
        onOpenSolicitudCliente={onOpenSolicitudCliente}
        onOpenSolicitudWeb={onOpenSolicitudWeb}
      />

      {isRandomInspectionModalOpen && (
        <div
          className={`quick-actions__inspection-overlay${darkMode ? ' dark' : ''}`}
          onMouseDown={() => {
            if (randomInspectionSubmitting) return
            closeRandomInspectionModal()
          }}
        >
          <div
            className="quick-actions__inspection-dialog"
            onMouseDown={(event) => event.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Inspecci\u00f3n aleatoria diaria"
          >
            <header className="quick-actions__inspection-head">
              <div>
                <h4>{isRandomInspectionVerifyMode ? 'Verificación de inspección aleatoria' : 'Inspección aleatoria diaria'}</h4>
                <p>
                  {activeRandomInspection?.fecha_programada
                    ? `Fecha: ${formatDate(activeRandomInspection.fecha_programada)}`
                    : (isRandomInspectionVerifyMode ? 'Revisión administrativa de diferencias' : 'Revisión diaria de inventario')}
                </p>
                {/* Revision compartida: lo que cuenta cada uno se ve al instante. */}
                {Array.isArray(activeRandomInspection?.participantes) && activeRandomInspection.participantes.length > 1 && (
                  <p className="quick-actions__inspection-participantes">
                    <i className="pi pi-users" aria-hidden="true" />
                    {` Cuentan juntos: ${activeRandomInspection.participantes.map((p) => p?.nombre).filter(Boolean).join(', ')} · se actualiza en tiempo real`}
                  </p>
                )}
              </div>
              <button
                type="button"
                className="quick-actions__inspection-close"
                onClick={closeRandomInspectionModal}
                disabled={randomInspectionSubmitting}
                aria-label="Cerrar inspecci\u00f3n"
              >
                <X size={16} />
              </button>
            </header>

            <div className="quick-actions__inspection-body">
              {isInspectionOffline && (
                <div className="quick-actions__inspection-offline" role="alert">
                  <i className="pi pi-wifi" aria-hidden="true" />
                  <div>
                    <strong>Estás sin internet</strong>
                    <p>Puedes seguir contando. Lo que avances se guarda automáticamente cuando vuelva la conexión, sin confirmar la revisión. No cierres esta ventana hasta entonces.</p>
                  </div>
                </div>
              )}
              {randomInspectionLoading ? (
                <p className="quick-actions__inspection-loading">
                  <Loader2 size={14} />
                  Cargando inspección...
                </p>
              ) : isRandomInspectionVerifyMode ? (
                <div className="quick-actions__inspection-list">
                  {!randomInspectionRowsToVerify.length && (
                    <p className="quick-actions__inspection-empty">
                      No hay diferencias reportadas para verificar.
                    </p>
                  )}

                  {randomInspectionRowsToVerify.map((row) => {
                    const rowId = normalizeId(row?.row_id || row?.id)
                    const verificationState = String(row?.verificacion_estado || '').trim().toLowerCase()
                    const isResolved = verificationState === 'aprobada' || verificationState === 'rechazada'
                    const draft = randomInspectionDraftByItemId?.[rowId] || {}
                    const selectedAction = String(draft?.accion || '').trim().toLowerCase() === 'rechazar'
                      ? 'rechazar'
                      : 'aprobar'
                    const confirmedQty = toPositiveInt(
                      draft?.cantidad_confirmada,
                      row?.cantidad_reportada == null
                        ? toPositiveInt(row?.cantidad_esperada, 0)
                        : toPositiveInt(row?.cantidad_reportada, 0)
                    )

                    return (
                      <article key={`inspection-row-${rowId}`} className="quick-actions__inspection-item">
                        <div className="quick-actions__inspection-item-head">
                          <strong>
                            {row?.producto_codigo ? `${row.producto_codigo} - ` : ''}
                            {row?.producto_nombre || `Producto ${rowId}`}
                          </strong>
                          <span>{String(row?.sucursal_nombre || 'Sucursal').trim()}</span>
                        </div>

                        <div className="quick-actions__inspection-item-expected">
                          Inventario esperado: <strong>{toPositiveInt(row?.cantidad_esperada, 0)}</strong>
                          {' | '}
                          Reportado: <strong>{toPositiveInt(row?.cantidad_reportada, 0)}</strong>
                        </div>

                        <div className="quick-actions__inspection-grid">
                          <label>
                            <span>Decisión</span>
                            <select
                              value={selectedAction}
                              onChange={(event) =>
                                handleRandomInspectionDraftFieldChange(
                                  rowId,
                                  'accion',
                                  event.target.value
                                )}
                              disabled={randomInspectionSubmitting || isResolved}
                            >
                              <option value="aprobar">Aprobar ajuste</option>
                              <option value="rechazar">Rechazar ajuste</option>
                            </select>
                          </label>

                          <label>
                            <span>Cantidad confirmada</span>
                            <input
                              type="number"
                              min={0}
                              value={confirmedQty}
                              onChange={(event) =>
                                handleRandomInspectionDraftFieldChange(
                                  rowId,
                                  'cantidad_confirmada',
                                  event.target.value
                                )}
                              disabled={
                                randomInspectionSubmitting ||
                                isResolved ||
                                selectedAction !== 'aprobar'
                              }
                            />
                          </label>
                        </div>

                        <label className="quick-actions__inspection-note">
                          <span>Nota de verificación (opcional)</span>
                          <textarea
                            rows={2}
                            value={String(draft?.nota_verificacion || '')}
                            onChange={(event) =>
                              handleRandomInspectionDraftFieldChange(
                                rowId,
                                'nota_verificacion',
                                event.target.value
                              )}
                            disabled={randomInspectionSubmitting || isResolved}
                          />
                        </label>

                        {isResolved && (
                          <p className="quick-actions__inspection-verify-state">
                            Verificado: {verificationState === 'aprobada' ? 'aprobado' : 'rechazado'}
                          </p>
                        )}
                      </article>
                    )
                  })}
                </div>
              ) : (
                <div className="quick-actions__inspection-list">
                  {!randomInspectionRows.length && (
                    <p className="quick-actions__inspection-empty">No hay productos por revisar.</p>
                  )}

                  {randomInspectionRows.length > 1 && (
                    <div className="quick-actions__inspection-search">
                      <Search size={14} aria-hidden="true" />
                      <input
                        type="search"
                        value={randomInspectionSearch}
                        onChange={(event) => setRandomInspectionSearch(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') setRandomInspectionSearch('')
                          if (event.key === 'Enter' && randomInspectionSearchMatches.length) {
                            event.preventDefault()
                            jumpToRandomInspectionStep(randomInspectionSearchMatches[0].index)
                          }
                        }}
                        placeholder={`Buscar entre los ${randomInspectionRows.length} productos (${randomInspectionAnsweredCount} contados)`}
                        aria-label="Buscar producto en la revision"
                        disabled={randomInspectionSubmitting}
                      />
                      {String(randomInspectionSearch).trim() !== '' && (
                        <div className="quick-actions__inspection-search-results" role="listbox">
                          {!randomInspectionSearchMatches.length && (
                            <small className="quick-actions__inspection-search-empty">Ningun producto coincide.</small>
                          )}
                          {randomInspectionSearchMatches.map(({ row, index }) => (
                            <button
                              key={`inspection-search-${normalizeId(row?.row_id || row?.id)}`}
                              type="button"
                              className="quick-actions__inspection-search-row"
                              onClick={() => jumpToRandomInspectionStep(index)}
                            >
                              <span className="quick-actions__inspection-search-step">{index + 1}</span>
                              <span className="quick-actions__inspection-search-text">
                                <strong>{row?.producto_codigo || `Producto ${row?.row_id}`}</strong>
                                <small>{String(row?.producto_nombre || '').trim()}</small>
                              </span>
                              <span
                                className={`quick-actions__inspection-search-state${row?.cantidad_reportada == null ? '' : ' quick-actions__inspection-search-state--done'}`}
                              >
                                {row?.no_encontrado
                                  ? 'No encontrado'
                                  : row?.cantidad_reportada == null ? 'Sin contar' : `Contado: ${row.cantidad_reportada}`}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {!!randomInspectionRows.length && !isRandomInspectionSummaryVisible && activeRandomInspectionGroup && (
                    <div className="quick-actions__inspection-quiz">
                      <div className="quick-actions__inspection-progress" aria-hidden="true">
                        <div className="quick-actions__inspection-progress-bar">
                          <span
                            style={{
                              width: `${((activeRandomInspectionStepIndex + 1) / Math.max(randomInspectionStepCount, 1)) * 100}%`,
                            }}
                          />
                        </div>
                      </div>

                      {/* Titulo de la fila a la izquierda y "Agregar producto" a la
                          derecha, como en el resto de pantallas. */}
                      <div className="quick-actions__inspection-rowhead quick-actions__inspection-rowhead--actions">
                        <div className="quick-actions__inspection-rowhead-text">
                        <p className="quick-actions__inspection-stage-kicker">
                          {`Fila ${activeRandomInspectionStepIndex + 1} de ${randomInspectionStepCount}`}
                        </p>
                        <h5>{activeRandomInspectionGroup.label}</h5>
                        <p className="quick-actions__inspection-stage-help">
                          {activeRandomInspectionGroup.outside && !activeRandomInspection?.es_por_division
                            ? 'Otra ubicación de productos que ya contaste: búscalos aquí y cuéntalos (es obligatorio).'
                            : activeRandomInspectionGroup.outside
                            ? `Esta ubicación está fuera de ${String(activeRandomInspection?.division_nombre || 'la columna enviada').trim()}, pero estos productos también están aquí: búscalos y cuéntalos (es obligatorio).`
                            : 'Cuenta todos los códigos de esta fila y escribe lo que encontraste de cada uno.'}
                        </p>
                        </div>
                        {randomInspectionAdd?.groupKey !== activeRandomInspectionGroup.key && (
                            <button
                              type="button"
                              className="quick-actions__inspection-add-open"
                              onClick={() => {
                                const rowIsLocation = /^\d+$/.test(String(activeRandomInspectionGroup.key))
                                setRandomInspectionAdd({
                                  groupKey: activeRandomInspectionGroup.key,
                                  // Se encontro en esta fila: la ubicacion ya se sabe.
                                  fixedLocation: rowIsLocation,
                                  location: rowIsLocation
                                    ? {
                                      ...(activeRandomInspectionGroup.place || {}),
                                      subdivision_id: Number(activeRandomInspectionGroup.key),
                                      label: activeRandomInspectionGroup.label,
                                    }
                                    : null,
                                  mover: null,
                                  locationOpen: false,
                                  locationQuery: '',
                                  open: true,
                                  query: '',
                                  results: [],
                                  selected: null,
                                  cantidad: '',
                                  searching: true,
                                  saving: false,
                                  error: '',
                                })
                                void searchRandomInspectionAddProducts('')
                                if (!rowIsLocation) void loadRandomInspectionLocations()
                              }}
                              disabled={randomInspectionSubmitting}
                            >
                              + Agregar o traer un producto a esta fila
                            </button>
                        )}
                      </div>

                      <div
                        key={`inspection-rowtable-${activeRandomInspectionGroup.key}`}
                        className="create-user__locations-table quick-actions__inspection-row-table"
                      >
                        <div className="create-user__locations-row create-user__locations-row--head">
                          <span>
                            <span className="quick-actions__inspection-head-wide">Código</span>
                            <span className="quick-actions__inspection-head-narrow">Producto</span>
                          </span>
                          <span>Descripción</span>
                          <span>Ubicación</span>
                          <span>Contado</span>
                          <span />
                        </div>
                        {activeRandomInspectionGroup.entries.map((entry, entryIndex) => {
                          const row = entry.row
                          const rowId = normalizeId(row?.row_id || row?.id)
                          if (entry.movedAwayTo) {
                            // Lo paso todo a otra fila: aqui ya no se cuenta.
                            return (
                              <div
                                key={`inspection-rowtable-${rowId}-movido-${entry.location?.key || 'unica'}`}
                                data-inspection-row={rowId}
                                className="create-user__locations-row quick-actions__inspection-row--moved"
                              >
                                <span className="quick-actions__inspection-row-code">
                                  <strong>{row?.producto_codigo || `Producto ${rowId}`}</strong>
                                </span>
                                <span className="quick-actions__inspection-row-name">
                                  {String(row?.producto_nombre || '').trim()}
                                  {/* Aqui (y no en la columna angosta) para que se lea entero. */}
                                  <small className="quick-actions__inspection-moved-chip">
                                    <i className="pi pi-arrow-right" aria-hidden="true" />
                                    <span>Lo pasaste a:</span>
                                    {/* Una sola opcion, ya elegida: solo se puede esa. */}
                                    <select
                                      className="quick-actions__inspection-moved-select"
                                      value="destino"
                                      onChange={() => {}}
                                    >
                                      <option value="destino">{String(entry.movedAwayTo || '').trim()}</option>
                                    </select>
                                  </small>
                                </span>
                                <span className="quick-actions__inspection-row-location">
                                  <i className="pi pi-map-marker" aria-hidden="true" />
                                  {String(entry.location?.label || activeRandomInspectionGroup.label || '').trim() || '-'}
                                </span>
                                <span>
                                  <span className="quick-actions__inspection-moved-badge">Movido</span>
                                </span>
                                <span />
                              </div>
                            )
                          }
                          // "No lo encontre" no es lo mismo que contar 0 (ubicacion
                          // correcta pero vacia): la casilla queda vacia y en gris.
                          const notFoundHere = entry.location ? Boolean(entry.location?.no_encontrado) : Boolean(row?.no_encontrado)
                          const value = notFoundHere
                            ? ''
                            : entry.location
                              ? String(entry.location?.cantidad_contada_input ?? '')
                              : String(row?.cantidad_reportada_input ?? '')
                          const undoNotFound = () => handleRandomInspectionUndoNotFound(rowId, entry.location?.key || '')
                          // Las de fuera de la division se cuentan aqui mismo (abajo).
                          const outsideLocations = Array.isArray(entry.outsideLocations) ? entry.outsideLocations : []
                          const handleCountEnter = (event) => {
                            if (event.key !== 'Enter') return
                            event.preventDefault()
                            const inputs = Array.from(
                              event.currentTarget
                                .closest('.quick-actions__inspection-row-table')
                                ?.querySelectorAll('input[data-count-input]') || []
                            )
                            const position = inputs.indexOf(event.currentTarget)
                            if (position >= 0 && position < inputs.length - 1) {
                              inputs[position + 1].focus()
                              inputs[position + 1].select?.()
                              return
                            }
                            handleAdvanceRandomInspectionStep()
                          }
                          return (
                            <React.Fragment key={`inspection-rowtable-${rowId}-${entry.location?.key || 'unica'}`}>
                            <div
                              data-inspection-row={rowId}
                              className={`create-user__locations-row${entry.movedHere ? ' quick-actions__inspection-row--moved-here' : ''}${randomInspectionHighlightRowId === rowId ? ' quick-actions__inspection-row--highlight' : ''}`}
                            >
                              <span className="quick-actions__inspection-row-code">
                                <strong>{row?.producto_codigo || `Producto ${rowId}`}</strong>
                              </span>
                              <span className="quick-actions__inspection-row-name">
                                {String(row?.producto_nombre || '').trim()}
                                {row?.agregado_por_revisor && (
                                  <small className="quick-actions__inspection-added-tag">Agregado por ti (no estaba en la lista)</small>
                                )}
                                {entry.movedHere && (
                                  <small className="quick-actions__inspection-moved-chip">
                                    <i className="pi pi-arrow-left" aria-hidden="true" />
                                    <span>Lo trajiste de:</span>
                                    <OriginMultiPicker
                                      options={(Array.isArray(row?.ubicaciones_bodega) ? row.ubicaciones_bodega : [])
                                        .filter((location) => location !== entry.location && location?.subdivision_id)
                                        .map((location) => ({ id: String(location.subdivision_id), label: String(location.label || '').trim() }))}
                                      selected={Array.isArray(row?.movido_desde) ? row.movido_desde : []}
                                      onChange={(ids) => { if (ids.length) void changeRandomInspectionMovedOrigin(row, ids) }}
                                      disabled={randomInspectionSubmitting}
                                    />
                                  </small>
                                )}
                                {/* No lo encontro: el mismo repuesto de otra casa comercial (mismo
                                    OEM o mismo codigo base) tiene ubicacion; puede estar ahi. */}
                                {notFoundHere && Array.isArray(row?.equivalentes) && row.equivalentes.length > 0 && (
                                  <small className="quick-actions__inspection-row-other">
                                    {`Revisa si está en otra casa comercial: ${row.equivalentes
                                      .map((equivalente) => `${equivalente.codigo} en ${(equivalente.ubicaciones || [])
                                        .map((location) => String(location?.label || '').trim())
                                        .filter(Boolean)
                                        .join(', ')}`)
                                      .join(' · ')}`}
                                  </small>
                                )}
                              </span>
                              <span className="quick-actions__inspection-row-location">
                                <i className="pi pi-map-marker" aria-hidden="true" />
                                {String(entry.location?.label || activeRandomInspectionGroup.label || '').trim() || '-'}
                              </span>
                              <span>
                                <input
                                  type="text"
                                  inputMode="numeric"
                                  data-count-input
                                  value={value}
                                  onChange={(event) => {
                                    clearRandomInspectionDiffAlert(rowId)
                                    if (entry.location) {
                                      handleRandomInspectionLocationCountChange(rowId, entry.location?.key, event.target.value)
                                      return
                                    }
                                    handleRandomInspectionDraftFieldChange(
                                      rowId,
                                      'cantidad_reportada',
                                      normalizeQuantityInputString(event.target.value)
                                    )
                                  }}
                                  onKeyDown={handleCountEnter}
                                  onBlur={() => void checkRandomInspectionRowDifference(row)}
                                  maxLength={4}
                                  placeholder={notFoundHere ? 'No está' : randomInspectionShowMissing && value === '' ? 'Falta' : '-'}
                                  className={notFoundHere
                                    ? 'quick-actions__inspection-count--notfound'
                                    : randomInspectionShowMissing && value === '' ? 'is-missing' : undefined}
                                  disabled={randomInspectionSubmitting || notFoundHere}
                                  autoFocus={entryIndex === 0}
                                  aria-label={`Cantidad contada de ${row?.producto_codigo || 'producto'}`}
                                />
                              </span>
                              <span>
                                {/* Lo agrego el revisor: en vez de "No lo encontre", se puede quitar. */}
                                {row?.agregado_por_revisor || entry.movedHere ? (
                                  <button
                                    type="button"
                                    className="create-user__locations-remove"
                                    onClick={() => void removeRandomInspectionAddedProduct(row)}
                                    disabled={randomInspectionSubmitting || Boolean(randomInspectionRemovingId)}
                                    aria-label={entry.movedHere
                                      ? `Deshacer: ${row?.producto_codigo || 'el producto'} vuelve a su fila`
                                      : `Quitar ${row?.producto_codigo || 'producto'} de la revisión`}
                                    data-title={entry.movedHere
                                      ? 'Deshacer el cambio: vuelve a su fila sin contar'
                                      : 'Quitar este producto (lo agregaste tú)'}
                                  >
                                    {randomInspectionRemovingId === rowId ? <i className="pi pi-spin pi-spinner" aria-hidden="true" /> : 'x'}
                                  </button>
                                ) : (
                                  // Un solo boton: "No lo encontre" <-> "No encontrado".
                                  // Otro clic lo quita y deja escribir la cantidad.
                                  <button
                                    type="button"
                                    className={`quick-actions__inspection-row-notfound${notFoundHere ? ' is-active' : ''}`}
                                    onClick={() => {
                                      if (notFoundHere) {
                                        undoNotFound()
                                        return
                                      }
                                      if (entry.location) handleRandomInspectionLocationNotFound(row, entry.location?.key)
                                      else handleRandomInspectionNotFound(row, { advance: false })
                                    }}
                                    disabled={randomInspectionSubmitting}
                                    aria-pressed={notFoundHere}
                                  >
                                    {notFoundHere ? 'No encontrado' : 'No lo encontré'}
                                  </button>
                                )}
                              </span>
                            </div>
                            {outsideLocations.map((location) => {
                              const sinUbicacionHere = isSinUbicacionLocation(location)
                              return (
                              <div
                                key={`inspection-rowtable-${rowId}-fuera-${location.key}`}
                                className="create-user__locations-row quick-actions__inspection-row--outside"
                              >
                                {/* Otra ubicacion del mismo producto (en amarillo): se cuenta aqui mismo. */}
                                <span className="quick-actions__inspection-row-code">
                                  <strong>{row?.producto_codigo || `Producto ${rowId}`}</strong>
                                  <small className="quick-actions__inspection-row-other">
                                    {sinUbicacionHere ? '(sin ubicación)' : '(otra ubicación)'}
                                  </small>
                                </span>
                                <span className="quick-actions__inspection-row-name">
                                  {String(row?.producto_nombre || '').trim()}
                                  {sinUbicacionHere && (
                                    <small className="quick-actions__inspection-row-other">
                                      {`El sistema tiene unidades sin percha asignada. Si encuentras más aparte de las de ${String(entry.location?.label || activeRandomInspectionGroup.label || 'arriba').trim()}, escríbelas aquí; si no hay más, pon 0.`}
                                    </small>
                                  )}
                                </span>
                                <span className="quick-actions__inspection-row-location">
                                  <i className="pi pi-map-marker" aria-hidden="true" />
                                  <strong>
                                    {sinUbicacionHere
                                      ? 'Sin ubicación'
                                      : String(location?.label || location?.subdivision_nombre || '').trim() || '-'}
                                  </strong>
                                </span>
                                <span>
                                  <input
                                    type="text"
                                    inputMode="numeric"
                                    data-count-input
                                    value={location?.no_encontrado ? '' : String(location?.cantidad_contada_input ?? '')}
                                    onChange={(event) => {
                                      clearRandomInspectionDiffAlert(rowId)
                                      handleRandomInspectionLocationCountChange(rowId, location.key, event.target.value)
                                    }}
                                    onKeyDown={handleCountEnter}
                                    onBlur={() => void checkRandomInspectionRowDifference(row)}
                                    maxLength={4}
                                    placeholder={location?.no_encontrado
                                      ? 'No está'
                                      : randomInspectionShowMissing && String(location?.cantidad_contada_input ?? '').trim() === '' ? 'Falta' : '-'}
                                    className={location?.no_encontrado
                                      ? 'quick-actions__inspection-count--notfound'
                                      : randomInspectionShowMissing && String(location?.cantidad_contada_input ?? '').trim() === '' ? 'is-missing' : undefined}
                                    disabled={randomInspectionSubmitting || Boolean(location?.no_encontrado)}
                                    aria-label={`Cantidad contada de ${row?.producto_codigo || 'producto'} en ${String(location?.label || '').trim()}`}
                                  />
                                </span>
                                <span>
                                  <button
                                    type="button"
                                    className={`quick-actions__inspection-row-notfound${location?.no_encontrado ? ' is-active' : ''}`}
                                    onClick={() => (location?.no_encontrado
                                      ? handleRandomInspectionUndoNotFound(rowId, location.key)
                                      : handleRandomInspectionLocationNotFound(row, location.key))}
                                    disabled={randomInspectionSubmitting}
                                    aria-pressed={Boolean(location?.no_encontrado)}
                                  >
                                    {location?.no_encontrado ? 'No encontrado' : 'No lo encontré'}
                                  </button>
                                </span>
                              </div>
                              )
                            })}
                            {(() => {
                              // El aviso va debajo de la ultima fila de este producto.
                              const lastIndex = activeRandomInspectionGroup.entries.reduce(
                                (found, other, index) => (
                                  normalizeId(other?.row?.row_id || other?.row?.id) === rowId ? index : found
                                ),
                                -1
                              )
                              return lastIndex === entryIndex ? renderRandomInspectionDiffAlert(row) : null
                            })()}
                            </React.Fragment>
                          )
                        })}
                      </div>

                      {(
                        randomInspectionAdd?.groupKey === activeRandomInspectionGroup.key ? createPortal(
                          // Modal (no abajo de la tabla): producto, cantidad y listo.
                          <div
                            className={`quick-actions__inspection-add-overlay${darkMode ? ' dark' : ''}`}
                            onMouseDown={() => {
                              if (randomInspectionAdd.saving || randomInspectionAdd.mover) return
                              setRandomInspectionAdd(null)
                            }}
                          >
                          <div
                            className="quick-actions__inspection-add quick-actions__inspection-add--modal"
                            role="dialog"
                            aria-modal="true"
                            aria-label="Agregar un producto que no está en la lista"
                            onMouseDown={(event) => event.stopPropagation()}
                          >
                            <div className="quick-actions__inspection-add-head">
                              <strong>{randomInspectionAdd.moveRow ? 'Traer un producto a esta fila' : 'Agregar o traer un producto a esta fila'}</strong>
                              {randomInspectionAdd.fixedLocation && randomInspectionAdd.location?.label && (
                                <small>{`Fila: ${randomInspectionAdd.location.label}`}</small>
                              )}
                              <button
                                type="button"
                                className="quick-actions__inspection-add-close"
                                onClick={() => setRandomInspectionAdd(null)}
                                disabled={randomInspectionAdd.saving}
                                aria-label="Cerrar"
                              >
                                <i className="pi pi-times" aria-hidden="true" />
                              </button>
                            </div>
                            <div className="quick-actions__inspection-add-row">
                              <button
                                type="button"
                                ref={randomInspectionAddTriggerRef}
                                className={`quick-actions__inspection-add-trigger${randomInspectionAdd.selected ? ' has-value' : ''}`}
                                onClick={() => {
                                  if (randomInspectionAdd.open) {
                                    setRandomInspectionAdd((prev) => ({ ...prev, open: false }))
                                    return
                                  }
                                  setRandomInspectionAdd((prev) => ({ ...prev, open: true, locationOpen: false }))
                                  if (!randomInspectionAdd.results.length) void searchRandomInspectionAddProducts(randomInspectionAdd.query)
                                }}
                                disabled={randomInspectionAdd.saving}
                                aria-haspopup="listbox"
                                aria-expanded={Boolean(randomInspectionAdd.open)}
                              >
                                <span>
                                  {randomInspectionAdd.selected
                                    ? `${randomInspectionAdd.selected.codigo} - ${randomInspectionAdd.selected.nombre}`
                                    : 'Selecciona el producto que encontraste'}
                                </span>
                                <i className={`pi pi-chevron-${randomInspectionAdd.open ? 'up' : 'down'}`} />
                              </button>
                              {randomInspectionAddPanelKind === 'producto' && randomInspectionAddPanelStyle && createPortal(
                                <div
                                  ref={randomInspectionAddPanelRef}
                                  className={`create-user__dropdown-panel create-salida__product-panel quick-actions__inspection-add-panel${darkMode ? ' is-dark' : ''}`}
                                  style={randomInspectionAddPanelStyle}
                                >
                                  <div className="create-user__dropdown-search">
                                    <i className="pi pi-search" />
                                    <input
                                      type="text"
                                      placeholder="Buscar por código o descripción"
                                      value={randomInspectionAdd.query}
                                      onChange={(event) => void searchRandomInspectionAddProducts(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (event.key === 'Escape') setRandomInspectionAdd((prev) => (prev ? { ...prev, open: false } : prev))
                                        if (event.key !== 'Enter') return
                                        event.preventDefault()
                                        selectRandomInspectionAddProduct(randomInspectionAdd.results.find((product) => !product.en_lista))
                                      }}
                                      autoFocus
                                    />
                                  </div>
                                  <div
                                    className="create-user__dropdown-results"
                                    style={{ maxHeight: `${Math.max(Number(randomInspectionAddPanelStyle.maxHeight || 0) - 72, 100)}px` }}
                                  >
                                    {randomInspectionAdd.searching && <small className="muted">Buscando productos...</small>}
                                    {!randomInspectionAdd.searching && !randomInspectionAdd.results.length && (
                                      <small className="muted">
                                        {String(randomInspectionAdd.query || '').trim()
                                          ? 'Sin resultados.'
                                          : 'Escribe un código, nombre, referencia u OEM para buscar.'}
                                      </small>
                                    )}
                                    {randomInspectionAdd.results.length > 0 && (
                                      <div className="create-salida__results-header">
                                        <span>Código</span>
                                        <span>Descripción</span>
                                        <span />
                                      </div>
                                    )}
                                    {randomInspectionAdd.results.map((product) => (
                                      <button
                                        key={`inspection-add-${product.id}`}
                                        type="button"
                                        className={`create-salida__result-row${product.en_lista ? ' is-added' : ''}${randomInspectionAdd.selected?.id === product.id ? ' is-selected' : ''}`}
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => selectRandomInspectionAddProduct(product)}
                                      >
                                        <span className="result-codigo">{product.codigo}</span>
                                        <span className="result-nombre">{product.nombre || '-'}</span>
                                        <span className="result-stock">
                                          {product.en_lista && <span className="create-salida__result-added-badge">ya en la revisión</span>}
                                        </span>
                                      </button>
                                    ))}
                                    {!randomInspectionAdd.searching && Number(randomInspectionAdd.total) > randomInspectionAdd.results.length && (
                                      <small className="muted quick-actions__inspection-add-more">
                                        {`Mostrando ${randomInspectionAdd.results.length} de ${Number(randomInspectionAdd.total).toLocaleString('es-EC')}: escribe más del código o la descripción para afinar.`}
                                      </small>
                                    )}
                                  </div>
                                </div>,
                                getAppPortalRoot()
                              )}
                              {!randomInspectionAdd.fixedLocation && (<>
                              <button
                                type="button"
                                ref={randomInspectionAddLocationTriggerRef}
                                className={`quick-actions__inspection-add-trigger quick-actions__inspection-add-trigger--location${randomInspectionAdd.location ? ' has-value' : ''}`}
                                onClick={() => {
                                  setRandomInspectionAdd((prev) => ({ ...prev, open: false, locationOpen: !prev.locationOpen }))
                                  void loadRandomInspectionLocations()
                                }}
                                disabled={randomInspectionAdd.saving}
                                aria-haspopup="listbox"
                                aria-expanded={Boolean(randomInspectionAdd.locationOpen)}
                                title={randomInspectionAdd.location?.label || 'Ubicación donde lo encontraste'}
                              >
                                <span>{randomInspectionAdd.location?.label || 'Ubicación donde lo encontraste'}</span>
                                <i className={`pi pi-chevron-${randomInspectionAdd.locationOpen ? 'up' : 'down'}`} />
                              </button>
                              {randomInspectionAddPanelKind === 'ubicacion' && randomInspectionAddPanelStyle && createPortal(
                                <div
                                  ref={randomInspectionAddPanelRef}
                                  className={`create-user__dropdown-panel create-salida__product-panel quick-actions__inspection-add-panel${darkMode ? ' is-dark' : ''}`}
                                  style={randomInspectionAddPanelStyle}
                                >
                                  <div className="create-user__dropdown-search">
                                    <i className="pi pi-search" />
                                    <input
                                      type="text"
                                      placeholder="Buscar bodega, división o subdivisión"
                                      value={randomInspectionAdd.locationQuery || ''}
                                      onChange={(event) => {
                                        const value = event.target.value
                                        setRandomInspectionAdd((prev) => ({ ...prev, locationQuery: value }))
                                      }}
                                      onKeyDown={(event) => {
                                        if (event.key === 'Escape') setRandomInspectionAdd((prev) => (prev ? { ...prev, locationOpen: false } : prev))
                                        if (event.key !== 'Enter') return
                                        event.preventDefault()
                                        const first = filteredRandomInspectionLocations[0]
                                        if (first) setRandomInspectionAdd((prev) => ({ ...prev, location: first, locationOpen: false, error: '' }))
                                      }}
                                      autoFocus
                                    />
                                  </div>
                                  <div
                                    className="create-user__dropdown-results"
                                    style={{ maxHeight: `${Math.max(Number(randomInspectionAddPanelStyle.maxHeight || 0) - 72, 100)}px` }}
                                  >
                                    {randomInspectionLocations.loading && <small className="muted">Cargando ubicaciones...</small>}
                                    {!randomInspectionLocations.loading && !filteredRandomInspectionLocations.length && (
                                      !randomInspectionLocations.failed && !String(randomInspectionAdd.locationQuery || '').trim() ? (
                                        <BlockerNotice
                                          compact
                                          title="No hay ubicaciones para elegir"
                                          reason="Esta sucursal no tiene subdivisiones registradas. Créalas en Bodegas y aparecerán aquí."
                                          goTo="Bodegas"
                                        />
                                      ) : (
                                        <small className="muted">
                                          {randomInspectionLocations.failed
                                            ? 'No se pudieron cargar las ubicaciones. Cierra y vuelve a abrir esta lista para reintentar.'
                                            : 'Sin resultados.'}
                                        </small>
                                      )
                                    )}
                                    {filteredRandomInspectionLocations.map((location) => (
                                      <button
                                        key={`inspection-add-location-${location.subdivision_id}`}
                                        type="button"
                                        className={`create-salida__result-row quick-actions__inspection-add-location-row${randomInspectionAdd.location?.subdivision_id === location.subdivision_id ? ' is-selected' : ''}`}
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={() => setRandomInspectionAdd((prev) => ({ ...prev, location, locationOpen: false, error: '' }))}
                                      >
                                        <span className="result-nombre">{location.label}</span>
                                        <span className="result-stock">
                                          {location.en_revision && <span className="create-salida__result-added-badge">en esta revisión</span>}
                                        </span>
                                      </button>
                                    ))}
                                  </div>
                                </div>,
                                getAppPortalRoot()
                              )}
                              </>)}
                              {/* Al traerlo de otra fila no se pide cantidad aqui:
                                  se cuenta despues en la fila, como los demas. */}
                              {!randomInspectionAdd.moveRow && (
                              <input
                                type="text"
                                inputMode="numeric"
                                className="quick-actions__inspection-add-qty"
                                value={randomInspectionAdd.cantidad}
                                onChange={(event) => {
                                  const value = normalizeQuantityInputString(event.target.value)
                                  setRandomInspectionAdd((prev) => ({ ...prev, cantidad: value, error: '' }))
                                }}
                                onKeyDown={(event) => {
                                  if (event.key !== 'Enter') return
                                  event.preventDefault()
                                  void submitRandomInspectionAdd()
                                }}
                                placeholder="Cant."
                                aria-label="Cantidad encontrada"
                                disabled={randomInspectionAdd.saving}
                              />
                              )}
                              <button
                                type="button"
                                className="quick-actions__inspection-btn quick-actions__inspection-btn--primary"
                                onClick={() => {
                                  if (randomInspectionAdd.moveRow) void moveRandomInspectionProductHere()
                                  else void submitRandomInspectionAdd()
                                }}
                                disabled={
                                  randomInspectionAdd.saving ||
                                  !randomInspectionAdd.selected ||
                                  (Boolean(randomInspectionAdd.moveRow) && !Object.values(randomInspectionAdd.moveFrom || {}).some(Boolean))
                                }
                              >
                                {randomInspectionAdd.moveRow
                                  ? (randomInspectionAdd.saving ? 'Moviendo...' : 'Mover aquí')
                                  : (randomInspectionAdd.saving ? 'Agregando...' : 'Agregar')}
                              </button>
                            </div>
                            {randomInspectionAdd.moveRow && (() => {
                              const moveRow = randomInspectionAdd.moveRow
                              const hereId = String(randomInspectionAdd.location?.subdivision_id || '')
                              const fromLabels = (Array.isArray(moveRow?.ubicaciones_bodega) ? moveRow.ubicaciones_bodega : [])
                                .filter((location) => String(location?.subdivision_id || '') !== hereId)
                                .map((location) => String(location?.label || '').trim())
                                .filter(Boolean)
                              return (
                                <div className="quick-actions__inspection-move-warning quick-actions__inspection-move-inline">
                                  <i className="pi pi-arrow-right-arrow-left" aria-hidden="true" />
                                  <div>
                                    <strong>{`${moveRow?.producto_codigo || 'Este producto'} ya está en esta revisión, en ${fromLabels.join(', ') || 'otra fila'}`}</strong>
                                    <p>
                                      {`"Mover aquí" lo pasa a ${randomInspectionAdd.location?.label || 'esta fila'} y lo cuentas aquí, como los demás. En su fila de antes quedará como "Movido". Administración aprueba el cambio de ubicación.`}
                                    </p>
                                    <div className="quick-actions__inspection-move-from">
                                      <span>¿De dónde lo traes? Puedes marcar varias. Lo demás se queda donde está (p. ej. en bodega) y se cuenta al final.</span>
                                      <OriginMultiPicker
                                        options={(Array.isArray(moveRow?.ubicaciones_bodega) ? moveRow.ubicaciones_bodega : [])
                                          .filter((location) => location?.subdivision_id && String(location.subdivision_id) !== hereId)
                                          .map((location) => ({
                                            id: String(location.subdivision_id),
                                            label: `${String(location.label || '').trim()}${isBodegaLocation(location) ? ' (bodega)' : ''}`,
                                          }))}
                                        selected={Object.keys(randomInspectionAdd.moveFrom || {}).filter((id) => randomInspectionAdd.moveFrom[id])}
                                        onChange={(ids) => setRandomInspectionAdd((prev) => (prev ? { ...prev, moveFrom: Object.fromEntries(ids.map((id) => [id, true])) } : prev))}
                                        disabled={randomInspectionAdd.saving}
                                      />
                                    </div>
                                    {Array.isArray(randomInspectionAdd.moveCompanions) && randomInspectionAdd.moveCompanions.length > 0 && (
                                      <div className="quick-actions__inspection-move-companions">
                                        <span>{`También se mueven los del mismo código (${inspectionBaseCode(moveRow?.producto_codigo)}) que estaban en esa fila:`}</span>
                                        {randomInspectionAdd.moveCompanions.map((companion, companionIndex) => (
                                          <label key={`move-companion-${normalizeId(companion.row?.row_id || companion.row?.id)}`}>
                                            <input
                                              type="checkbox"
                                              checked={Boolean(companion.checked)}
                                              onChange={(event) => {
                                                const checked = event.target.checked
                                                setRandomInspectionAdd((prev) => (prev ? {
                                                  ...prev,
                                                  moveCompanions: prev.moveCompanions.map((item, index) => (
                                                    index === companionIndex ? { ...item, checked } : item
                                                  )),
                                                } : prev))
                                              }}
                                              disabled={randomInspectionAdd.saving}
                                            />
                                            <strong>{companion.row?.producto_codigo}</strong>
                                            <span>{String(companion.row?.producto_nombre || '').trim()}</span>
                                          </label>
                                        ))}
                                      </div>
                                    )}
                                    <p>{'Si no lo vas a mover, ve a su ubicación y cuéntalo allá.'}</p>
                                    <button
                                      type="button"
                                      className="quick-actions__inspection-move-goto"
                                      onClick={() => {
                                        const rowIndex = randomInspectionAdd.moveRowIndex
                                        setRandomInspectionAdd(null)
                                        if (rowIndex >= 0) jumpToRandomInspectionStep(rowIndex)
                                      }}
                                      disabled={randomInspectionAdd.saving}
                                    >
                                      Ir a su ubicación
                                      <i className="pi pi-arrow-right" aria-hidden="true" />
                                    </button>
                                  </div>
                                </div>
                              )
                            })()}
                            {randomInspectionAdd.error && (
                              <p className="quick-actions__inspection-error">{randomInspectionAdd.error}</p>
                            )}
                            {randomInspectionAdd.mover && (() => {
                              // Ya esta en otro lado: o se lleva lo encontrado a
                              // esas ubicaciones, o esta es la nueva y se trae
                              // todo. En los dos casos se recuenta en todas.
                              const mover = randomInspectionAdd.mover
                              const here = randomInspectionAdd.location || {}
                              const others = randomInspectionAddOtherLocations
                              const found = toPositiveInt(randomInspectionAdd.cantidad, 0)
                              const codigo = randomInspectionAdd.selected?.codigo || 'Este producto'
                              const allLocations = [here, ...others]
                              const idOf = (location) => String(location?.subdivision_id || '')
                              const llevadas = others.reduce((total, location) => total + toPositiveInt(mover.llevar?.[idOf(location)], 0), 0)
                              const recountFilled = allLocations.every((location) => String(mover.conteo?.[idOf(location)] ?? '').trim() !== '')
                              const recountTotal = allLocations.reduce((total, location) => total + toPositiveInt(mover.conteo?.[idOf(location)], 0), 0)
                              // Pasar aqui: cuantas quedan aqui y en cada ubicacion donde ya estaba.
                              const traerFilled = allLocations.every((location) => String(mover.traer?.[idOf(location)] ?? '').trim() !== '')
                              const traerTotal = allLocations.reduce((total, location) => total + toPositiveInt(mover.traer?.[idOf(location)], 0), 0)
                              // Llevarlas: se reparten TODAS, no se queda ninguna aqui.
                              const canCount = mover.modo === 'traer'
                                ? traerFilled && traerTotal > 0
                                : mover.modo === 'llevar' && found > 0 && llevadas === found
                              // Llevarlas: lo que se escribe en una ubicacion descuenta de las
                              // encontradas y lo que falta se pone solo en la otra (con dos
                              // ubicaciones siempre; con mas, en la unica que no se ha tocado).
                              const splitFoundUnits = (location, rawValue) => {
                                const id = idOf(location)
                                const raw = normalizeQuantityInputString(rawValue)
                                const typed = raw === '' ? '' : String(Math.min(toPositiveInt(raw, 0), found))
                                const sameMode = mover.modo === 'llevar'
                                const touched = { ...(sameMode ? (mover.llevarTocadas || {}) : {}), [id]: true }
                                const next = { ...(sameMode ? (mover.llevar || {}) : {}), [id]: typed }
                                const rest = others.filter((other) => idOf(other) !== id)
                                const target = rest.length === 1
                                  ? rest[0]
                                  : (() => {
                                    const untouched = rest.filter((other) => !touched[idOf(other)])
                                    return untouched.length === 1 ? untouched[0] : null
                                  })()
                                if (target && typed !== '') {
                                  const assigned = others
                                    .filter((other) => idOf(other) !== idOf(target))
                                    .reduce((total, other) => total + toPositiveInt(next[idOf(other)], 0), 0)
                                  next[idOf(target)] = String(Math.max(0, found - assigned))
                                }
                                return { modo: 'llevar', llevar: next, llevarTocadas: touched, traer: {} }
                              }
                              // Cambiar de opcion borra lo escrito en la otra (vuelve a "-").
                              const chooseMode = (modo) => {
                                if (mover.modo === modo) return
                                setMover({ modo, llevar: {}, llevarTocadas: {}, traer: {} })
                              }
                              const setMover = (patch) => setRandomInspectionAdd((prev) => (prev?.mover ? { ...prev, mover: { ...prev.mover, error: '', ...patch } } : prev))
                              const busy = Boolean(randomInspectionAdd.saving)
                              const confirm = () => {
                                if (!recountFilled) {
                                  setMover({ error: 'Escribe cuántas hay en cada ubicación (0 si no queda ninguna).' })
                                  return
                                }
                                if (recountTotal <= 0) {
                                  setMover({ error: 'El recuento no puede quedar en 0 en todas: lo encontraste aquí.' })
                                  return
                                }
                                const recountText = allLocations
                                  .map((location) => `${location.label}: ${toPositiveInt(mover.conteo?.[idOf(location)], 0)}`)
                                  .join(', ')
                                const nota = mover.modo === 'llevar'
                                  ? `Encontré ${found} en ${here.label} y llevé ${others
                                    .filter((location) => toPositiveInt(mover.llevar?.[idOf(location)], 0) > 0)
                                    .map((location) => `${toPositiveInt(mover.llevar?.[idOf(location)], 0)} a ${location.label}`)
                                    .join(', ')}. Recuento: ${recountText}.`
                                  : `Encontré ${found} en ${here.label}: es su nueva ubicación. Quedaron ${allLocations
                                    .map((location) => `${toPositiveInt(mover.traer?.[idOf(location)], 0)} en ${location.label}`)
                                    .join(', ')}. Recuento: ${recountText}.`
                                void submitRandomInspectionAdd({
                                  nota,
                                  conteo_ubicaciones: allLocations.map((location) => ({
                                    key: buildInspectionLocationKey(location),
                                    subdivision_id: Number(location.subdivision_id),
                                    cantidad: toPositiveInt(mover.conteo?.[idOf(location)], 0),
                                  })),
                                })
                              }
                              return createPortal(
                                <div
                                  className={`quick-actions__inspection-move-overlay${darkMode ? ' dark' : ''}`}
                                  onMouseDown={() => { if (!busy) setRandomInspectionAdd((prev) => (prev ? { ...prev, mover: null } : prev)) }}
                                >
                                  <div
                                    className="quick-actions__inspection-move-card"
                                    role="alertdialog"
                                    aria-modal="true"
                                    aria-label="Producto con otras ubicaciones"
                                    onMouseDown={(event) => event.stopPropagation()}
                                  >
                                    {mover.paso === 'aviso' ? (
                                      <>
                                        {/* 1. Solo la advertencia: que pasa y que viene. */}
                                        <div className="quick-actions__inspection-move-warning">
                                          <i className="pi pi-exclamation-triangle" aria-hidden="true" />
                                          <div>
                                            <strong>{`${codigo} ya está en otra ubicación`}</strong>
                                            <p>{`Encontraste ${found} aquí, en ${here.label}, pero en el sistema también está en:`}</p>
                                            <ul>
                                              {others.map((location) => <li key={idOf(location)}>{location.label}</li>)}
                                            </ul>
                                            <p>Antes de agregarlo decide qué hacer con lo que encontraste y luego vuelve a contarlo en todas sus ubicaciones.</p>
                                          </div>
                                        </div>
                                        <div className="quick-actions__inspection-move-actions">
                                          <button
                                            type="button"
                                            className="quick-actions__inspection-btn quick-actions__inspection-btn--ghost"
                                            onClick={() => setRandomInspectionAdd((prev) => (prev ? { ...prev, mover: null } : prev))}
                                            disabled={busy}
                                          >
                                            Cancelar
                                          </button>
                                          <button
                                            type="button"
                                            className="quick-actions__inspection-btn quick-actions__inspection-btn--primary"
                                            onClick={() => setMover({ paso: 'elegir' })}
                                            disabled={busy}
                                            autoFocus
                                          >
                                            Continuar
                                          </button>
                                        </div>
                                      </>
                                    ) : mover.paso === 'elegir' ? (
                                      <>
                                        <div className="quick-actions__inspection-move-head">
                                          <strong>{`¿Qué haces con las ${found} que encontraste?`}</strong>
                                          <small>Elige una opción.</small>
                                        </div>
                                        {/* 2. Las dos opciones lado a lado; cada una es un solo boton. */}
                                        <div className="quick-actions__inspection-move-options" role="radiogroup" aria-label="Qué hacer con lo encontrado">
                                          <div
                                            role="radio"
                                            tabIndex={0}
                                            aria-checked={mover.modo === 'llevar'}
                                            className={`quick-actions__inspection-move-option${mover.modo === 'llevar' ? ' is-active' : ''}`}
                                            onClick={() => { if (!busy) chooseMode('llevar') }}
                                            onKeyDown={(event) => {
                                              if (event.target !== event.currentTarget) return
                                              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); chooseMode('llevar') }
                                            }}
                                          >
                                            <strong>Llevarlas a su ubicación</strong>
                                            <p className="quick-actions__inspection-move-lead">{`Reparte las ${found} entre sus ubicaciones: aquí no se queda ninguna.`}</p>
                                            <div className="quick-actions__inspection-move-list">
                                              {others.map((location) => (
                                                <label key={idOf(location)} className="quick-actions__inspection-move-line">
                                                  <span>{location.label}</span>
                                                  <input
                                                    type="text"
                                                    inputMode="numeric"
                                                    className="quick-actions__inspection-add-qty"
                                                    value={mover.llevar?.[idOf(location)] ?? ''}
                                                    onFocus={() => chooseMode('llevar')}
                                                    onChange={(event) => setMover(splitFoundUnits(location, event.target.value))}
                                                    placeholder="0"
                                                    aria-label={`Cuántas llevas a ${location.label}`}
                                                    disabled={busy}
                                                  />
                                                </label>
                                              ))}
                                            </div>
                                          </div>
                                          <div
                                            role="radio"
                                            tabIndex={0}
                                            aria-checked={mover.modo === 'traer'}
                                            className={`quick-actions__inspection-move-option${mover.modo === 'traer' ? ' is-active' : ''}`}
                                            onClick={() => { if (!busy) chooseMode('traer') }}
                                            onKeyDown={(event) => {
                                              if (event.target !== event.currentTarget) return
                                              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); chooseMode('traer') }
                                            }}
                                          >
                                            <strong>Pasar a esta ubicación</strong>
                                            <p className="quick-actions__inspection-move-lead">Esta es su nueva ubicación: escribe cuántas quedan aquí y cuántas en cada ubicación donde ya estaba.</p>
                                            <div className="quick-actions__inspection-move-list">
                                              {allLocations.map((location, index) => (
                                                <label key={idOf(location)} className="quick-actions__inspection-move-line">
                                                  <span>
                                                    {location.label}
                                                    {index === 0 && <small> (aquí)</small>}
                                                  </span>
                                                  <input
                                                    type="text"
                                                    inputMode="numeric"
                                                    className="quick-actions__inspection-add-qty"
                                                    value={mover.traer?.[idOf(location)] ?? ''}
                                                    onFocus={() => chooseMode('traer')}
                                                    onChange={(event) => setMover({
                                                      modo: 'traer',
                                                      llevar: {},
                                                      llevarTocadas: {},
                                                      traer: { ...(mover.modo === 'traer' ? (mover.traer || {}) : {}), [idOf(location)]: normalizeQuantityInputString(event.target.value) },
                                                    })}
                                                    placeholder="-"
                                                    aria-label={`Cuántas quedan en ${location.label}`}
                                                    disabled={busy}
                                                  />
                                                </label>
                                              ))}
                                              <small>
                                                {traerFilled ? `Total: ${traerTotal}` : 'Escribe una cantidad en cada ubicación (0 si no queda ninguna).'}
                                              </small>
                                            </div>
                                          </div>
                                        </div>

                                        <div className="quick-actions__inspection-move-actions">
                                          <button
                                            type="button"
                                            className="quick-actions__inspection-btn quick-actions__inspection-btn--ghost"
                                            onClick={() => setMover({ paso: 'aviso' })}
                                            disabled={busy}
                                          >
                                            Atrás
                                          </button>
                                          <button
                                            type="button"
                                            className="quick-actions__inspection-btn quick-actions__inspection-btn--primary"
                                            onClick={() => setMover({ paso: 'contar' })}
                                            disabled={busy || !canCount}
                                          >
                                            Ya lo moví: contar de nuevo
                                          </button>
                                        </div>
                                      </>
                                    ) : (
                                      <>
                                        <div className="quick-actions__inspection-move-warning">
                                          <i className="pi pi-refresh" aria-hidden="true" />
                                          <div>
                                            <strong>{`Cuenta de nuevo ${codigo} en todas sus ubicaciones`}</strong>
                                            <p>Con lo que moviste, escribe cuántas hay ahora en cada una (0 si no queda ninguna).</p>
                                          </div>
                                        </div>
                                        <div className="quick-actions__inspection-move-list">
                                          {allLocations.map((location, index) => (
                                            <label key={idOf(location)} className="quick-actions__inspection-move-line">
                                              <span>
                                                {location.label}
                                                {index === 0 && <small> (aquí)</small>}
                                              </span>
                                              <input
                                                type="text"
                                                inputMode="numeric"
                                                className="quick-actions__inspection-add-qty"
                                                value={mover.conteo?.[idOf(location)] ?? ''}
                                                onChange={(event) => setMover({
                                                  conteo: { ...(mover.conteo || {}), [idOf(location)]: normalizeQuantityInputString(event.target.value) },
                                                })}
                                                onKeyDown={(event) => {
                                                  if (event.key !== 'Enter') return
                                                  event.preventDefault()
                                                  const inputs = Array.from(event.currentTarget.closest('.quick-actions__inspection-move-list')?.querySelectorAll('input') || [])
                                                  const position = inputs.indexOf(event.currentTarget)
                                                  if (position >= 0 && position < inputs.length - 1) inputs[position + 1].focus()
                                                  else confirm()
                                                }}
                                                placeholder="-"
                                                autoFocus={index === 0}
                                                aria-label={`Cantidad en ${location.label}`}
                                                disabled={busy}
                                              />
                                            </label>
                                          ))}
                                        </div>
                                        <div className="quick-actions__inspection-move-actions">
                                          <button
                                            type="button"
                                            className="quick-actions__inspection-btn quick-actions__inspection-btn--ghost"
                                            onClick={() => setMover({ paso: 'elegir' })}
                                            disabled={busy}
                                          >
                                            Atrás
                                          </button>
                                          <button
                                            type="button"
                                            className="quick-actions__inspection-btn quick-actions__inspection-btn--primary"
                                            onClick={confirm}
                                            disabled={busy || !recountFilled}
                                          >
                                            {busy ? 'Agregando...' : 'Agregar con este conteo'}
                                          </button>
                                        </div>
                                      </>
                                    )}
                                    {mover.error && <p className="quick-actions__inspection-error">{mover.error}</p>}
                                  </div>
                                </div>,
                                getAppPortalRoot()
                              )
                            })()}
                          </div>
                          </div>,
                          getAppPortalRoot()
                        ) : null
                      )}
                    </div>
                  )}

                  {!!randomInspectionRows.length && !isRandomInspectionSummaryVisible && !activeRandomInspectionGroup && activeRandomInspectionRow && (
                    <div className="quick-actions__inspection-quiz">
                      <div className="quick-actions__inspection-progress" aria-hidden="true">
                        <div className="quick-actions__inspection-progress-bar">
                          <span
                            style={{
                              width: `${((activeRandomInspectionStepIndex + 1) / Math.max(randomInspectionRows.length, 1)) * 100}%`,
                            }}
                          />
                        </div>
                      </div>

                      <div className={activeRandomInspectionRow?.requiere_conteo_por_ubicacion ? 'quick-actions__inspection-stage-list' : undefined}>
                        {(
                          activeRandomInspectionRow?.requiere_conteo_por_ubicacion
                            ? (Array.isArray(activeRandomInspectionRow?.ubicaciones_bodega)
                              ? activeRandomInspectionRow.ubicaciones_bodega
                              : [])
                            : [null]
                        ).map((location, index) => (
                          <article
                            key={
                              activeRandomInspectionRow?.requiere_conteo_por_ubicacion
                                ? `inspection-stage-location-${normalizeId(activeRandomInspectionRow?.row_id || activeRandomInspectionRow?.id)}-${index}`
                                : `inspection-stage-single-${normalizeId(activeRandomInspectionRow?.row_id || activeRandomInspectionRow?.id)}`
                            }
                            className="quick-actions__inspection-stage"
                          >
                            <div className="quick-actions__inspection-stage-copy">
                              <p className="quick-actions__inspection-stage-kicker">Código a revisar</p>
                              <h5>
                                {activeRandomInspectionRow?.producto_codigo || `Producto ${activeRandomInspectionRow?.row_id}`}
                              </h5>
                              {!!String(activeRandomInspectionRow?.producto_nombre || '').trim() && (
                                <p className="quick-actions__inspection-stage-name">
                                  {String(activeRandomInspectionRow?.producto_nombre || '').trim()}
                                </p>
                              )}
                            </div>

                            <div className="quick-actions__inspection-stage-meta quick-actions__inspection-stage-meta--split">
                              <div className="quick-actions__inspection-stage-meta-block">
                                <strong>{String(activeRandomInspectionRow?.sucursal_nombre || 'Sucursal').trim()}</strong>
                              </div>

                              <div className="quick-actions__inspection-stage-meta-block">
                                {activeRandomInspectionRow?.requiere_conteo_por_ubicacion ? (
                                  <div className="quick-actions__inspection-location-row">
                                    <div>
                                      <small>Bodega</small>
                                      <strong>{String(location?.bodega_nombre || '-').trim()}</strong>
                                    </div>
                                    <div>
                                      <small>Division</small>
                                      <strong>{String(location?.division_nombre || '-').trim()}</strong>
                                    </div>
                                    <div>
                                      <small>Subdivision</small>
                                      <strong>{String(location?.subdivision_nombre || '-').trim()}</strong>
                                    </div>
                                  </div>
                                ) : Array.isArray(activeRandomInspectionRow?.ubicaciones_bodega) && activeRandomInspectionRow.ubicaciones_bodega.length > 0 ? (
                                  <div className="quick-actions__inspection-location-list">
                                    {activeRandomInspectionRow.ubicaciones_bodega.map((location, index) => (
                                      <div
                                        key={`inspection-location-${normalizeId(activeRandomInspectionRow?.row_id || activeRandomInspectionRow?.id)}-${index}`}
                                        className="quick-actions__inspection-location-row"
                                      >
                                        <div>
                                          <small>Bodega</small>
                                          <strong>{String(location?.bodega_nombre || '-').trim()}</strong>
                                        </div>
                                        <div>
                                          <small>Division</small>
                                          <strong>{String(location?.division_nombre || '-').trim()}</strong>
                                        </div>
                                        <div>
                                          <small>Subdivision</small>
                                          <strong>{String(location?.subdivision_nombre || '-').trim()}</strong>
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <strong>
                                    {String(activeRandomInspectionRow?.ubicacion_bodega || 'Ubicación no disponible').trim()}
                                  </strong>
                                )}
                              </div>
                            </div>

                            <label className="quick-actions__inspection-count-field">
                              <span>Cantidad contada</span>
                              <input
                                type="text"
                                inputMode="numeric"
                                value={activeRandomInspectionRow?.requiere_conteo_por_ubicacion
                                  ? String(location?.cantidad_contada_input || '')
                                  : String(activeRandomInspectionRow?.cantidad_reportada_input || '')}
                                onBlur={() => void checkRandomInspectionRowDifference(activeRandomInspectionRow)}
                                onChange={(event) => {
                                  clearRandomInspectionDiffAlert(normalizeId(activeRandomInspectionRow?.row_id || activeRandomInspectionRow?.id))
                                  if (activeRandomInspectionRow?.requiere_conteo_por_ubicacion) {
                                    handleRandomInspectionLocationCountChange(
                                      activeRandomInspectionRow?.row_id || activeRandomInspectionRow?.id,
                                      location?.key,
                                      event.target.value
                                    )
                                    return
                                  }

                                  handleRandomInspectionDraftFieldChange(
                                    activeRandomInspectionRow?.row_id || activeRandomInspectionRow?.id,
                                    'cantidad_reportada',
                                    normalizeQuantityInputString(event.target.value)
                                  )
                                }}
                                onKeyDown={(event) => {
                                  if (event.key !== 'Enter') return
                                  event.preventDefault()
                                  handleAdvanceRandomInspectionStep()
                                }}
                                maxLength={4}
                                placeholder="0"
                                disabled={randomInspectionSubmitting}
                                autoFocus={index === 0}
                              />
                            </label>
                            {renderRandomInspectionDiffAlert(activeRandomInspectionRow)}

                            <p className="quick-actions__inspection-stage-help">
                              {activeRandomInspectionRow?.requiere_conteo_por_ubicacion
                                ? 'Cuenta cada ubicación por separado.'
                                : 'Cuenta primero y responde solo con la cantidad encontrada.'}
                            </p>
                          </article>
                        ))}
                      </div>

                      <div className="quick-actions__inspection-notfound">
                        {activeRandomInspectionRow?.no_encontrado ? (
                          <p className="quick-actions__inspection-notfound-state">
                            Marcado como <strong>no encontrado</strong>. Si lo encuentras, escribe la cantidad.
                          </p>
                        ) : (
                          <button
                            type="button"
                            className="quick-actions__inspection-btn quick-actions__inspection-btn--ghost quick-actions__inspection-notfound-btn"
                            onClick={() => handleRandomInspectionNotFound()}
                            disabled={randomInspectionSubmitting}
                            title="Administración verá que no lo encontraste y podrá indicar su nueva ubicación"
                          >
                            No lo encontré
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {!!randomInspectionRows.length && isRandomInspectionSummaryVisible && (
                    <div className="quick-actions__inspection-summary">
                      <div className="quick-actions__inspection-summary-head">
                        <div>
                          <p className="quick-actions__inspection-stage-kicker">Resumen del conteo</p>
                          <h5>Conteo completado</h5>
                          <p className="quick-actions__inspection-stage-help">
                            Revisa lo que contaste antes de guardar. Administración se encarga de comparar el resultado con el inventario.
                          </p>
                        </div>
                        <div className="quick-actions__inspection-summary-stats">
                          <span>
                            Productos contados
                            <strong>{randomInspectionAnsweredCount}</strong>
                          </span>
                        </div>
                      </div>

                      {/* Solo producto y lo contado: al revisor no se le muestra
                          nada mas (ni sucursal, ni esperado, ni diferencias). */}
                      <div className="create-user__locations-table quick-actions__inspection-count-table">
                        <div className="create-user__locations-row create-user__locations-row--head">
                          <span>Producto</span>
                          <span>Contado</span>
                        </div>
                        {randomInspectionRows.map((row) => {
                          const rowId = normalizeId(row?.row_id || row?.id)
                          const locations = (Array.isArray(row?.ubicaciones_bodega) ? row.ubicaciones_bodega : [])
                            .map((location) => ({
                              label: [location?.bodega_nombre, location?.division_nombre, location?.subdivision_nombre]
                                .map((part) => String(part || '').trim())
                                .filter(Boolean)
                                .join(' / '),
                              // Solo lo que conto el revisor en esa ubicacion (nunca lo del sistema).
                              counted: row?.requiere_conteo_por_ubicacion ? location?.cantidad_contada : null,
                            }))
                            .filter((location) => location.label)
                          return (
                            <div key={`inspection-summary-${rowId}`} className="create-user__locations-row">
                              <span className="quick-actions__inspection-count-table-product">
                                <span className="quick-actions__inspection-count-table-name">
                                  {row?.producto_codigo && <strong>{row.producto_codigo}</strong>}
                                  {row?.producto_codigo && ' - '}
                                  {row?.producto_nombre || `Producto ${rowId}`}
                                </span>
                                {locations.length > 0 && (
                                  <span className="quick-actions__inspection-count-table-locations">
                                    {locations.map((location, index) => (
                                      <span key={`inspection-summary-location-${rowId}-${index}`}>
                                        {location.label}
                                        {location.counted != null && (
                                          <>
                                            {' - '}
                                            <strong>{location.counted}</strong>
                                          </>
                                        )}
                                      </span>
                                    ))}
                                  </span>
                                )}
                              </span>
                              <span className="quick-actions__inspection-count-table-qty">
                                {row?.no_encontrado
                                  ? <span className="quick-actions__inspection-notfound-tag">No encontrado</span>
                                  : row?.cantidad_reportada == null ? '-' : toPositiveInt(row.cantidad_reportada, 0)}
                              </span>
                            </div>
                          )
                        })}
                      </div>

                      <label className="quick-actions__receive-general-issue">
                        <Checkbox
                          binary
                          inputId="random-inspection-general-issue"
                          checked={randomInspectionHasGeneralIssue}
                          onChange={(event) => {
                            const checked = event.checked
                            setRandomInspectionHasGeneralIssue(checked)
                            if (!checked) setRandomInspectionGeneralNote('')
                          }}
                          disabled={randomInspectionSubmitting}
                        />
                        <span>¿Algo no salió como lo esperado?</span>
                      </label>
                      {randomInspectionHasGeneralIssue && (
                        <label className="quick-actions__inspection-note quick-actions__receive-general-issue-note">
                          <span>Cuéntanos qué pasó (obligatorio)</span>
                          <textarea
                            rows={3}
                            value={randomInspectionGeneralNote}
                            onChange={(event) => setRandomInspectionGeneralNote(event.target.value)}
                            disabled={randomInspectionSubmitting}
                          />
                        </label>
                      )}
                    </div>
                  )}
                </div>
              )}
              {randomInspectionError && (
                <p className="quick-actions__inspection-error">{randomInspectionError}</p>
              )}
            </div>

            <footer className="quick-actions__inspection-actions">
              <button
                type="button"
                className="quick-actions__inspection-btn quick-actions__inspection-btn--ghost"
                onClick={closeRandomInspectionModal}
                disabled={randomInspectionSubmitting}
              >
                Cancelar
              </button>
              {!isRandomInspectionVerifyMode &&
                !isRandomInspectionSummaryVisible &&
                randomInspectionStepCount > 1 && (
                  <button
                    type="button"
                    className="quick-actions__inspection-btn quick-actions__inspection-btn--ghost"
                    onClick={handleGoBackRandomInspectionStep}
                    disabled={randomInspectionSubmitting || activeRandomInspectionStepIndex <= 0}
                  >
                    Anterior
                  </button>
                )}
              {!isRandomInspectionVerifyMode && isRandomInspectionSummaryVisible && (
                <button
                  type="button"
                  className="quick-actions__inspection-btn quick-actions__inspection-btn--ghost"
                  onClick={handleGoBackRandomInspectionStep}
                  disabled={randomInspectionSubmitting}
                >
                  Volver a revisar
                </button>
              )}
              <button
                type="button"
                className="quick-actions__inspection-btn quick-actions__inspection-btn--primary"
                onClick={() => {
                  if (isRandomInspectionVerifyMode) {
                    void handleVerifyRandomInspection()
                    return
                  }
                  if (isRandomInspectionSummaryVisible) {
                    void handleSubmitRandomInspection()
                    return
                  }
                  handleAdvanceRandomInspectionStep()
                }}
                disabled={
                  randomInspectionSubmitting ||
                  randomInspectionLoading ||
                  // Confirmar o enviar necesita internet; seguir contando no.
                  (isInspectionOffline && (isRandomInspectionVerifyMode || isRandomInspectionSummaryVisible)) ||
                  (!isRandomInspectionVerifyMode && isRandomInspectionAlreadyCompleted) ||
                  (
                    isRandomInspectionVerifyMode
                      ? randomInspectionPendingVerificationCount <= 0
                      : (
                        !randomInspectionRows.length ||
                        (isRandomInspectionSummaryVisible && !randomInspectionAllAnswersReady) ||
                        (!isRandomInspectionSummaryVisible && !activeRandomInspectionRow)
                      )
                  )
                }
              >
                {randomInspectionSubmitting
                  ? 'Guardando...'
                  : isRandomInspectionVerifyMode
                    ? (
                      randomInspectionPendingVerificationCount > 0
                        ? `Aplicar verificación (${randomInspectionPendingVerificationCount} pendiente(s))`
                        : 'Sin pendientes por verificar'
                    )
                    : isRandomInspectionAlreadyCompleted
                      ? 'Inspección ya enviada'
                    : !isRandomInspectionSummaryVisible
                      ? (
                        isRandomInspectionTableMode &&
                        (randomInspectionFixingMissing || activeRandomInspectionStepIndex >= randomInspectionStepCount - 1) &&
                        randomInspectionMissingStepIndexes.some((index) => index !== activeRandomInspectionStepIndex)
                          ? `Ir a lo que falta (${randomInspectionMissingStepIndexes.length} fila${randomInspectionMissingStepIndexes.length === 1 ? '' : 's'})`
                          : activeRandomInspectionStepIndex >= randomInspectionStepCount - 1 || randomInspectionFixingMissing
                            ? 'Ver resumen'
                            : isRandomInspectionTableMode ? 'Siguiente fila' : 'Siguiente producto'
                      )
                    : 'Guardar inspecci\u00f3n'}
              </button>
            </footer>
          </div>
        </div>
      )}

      {isReceiveShipmentModalOpen && (
        <div
          className={`quick-actions__receive-overlay ${darkMode ? 'dark' : 'light'}`}
          onMouseDown={() => {
            if (receiveShipmentSubmitting) return
            closeReceiveShipmentModal()
          }}
        >
          <div
            className={`quick-actions__receive-dialog ${darkMode ? 'dark' : 'light'}`}
            onMouseDown={(event) => event.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="Registrar recepcion de envio"
          >
            <header className="quick-actions__receive-head">
              <div className="quick-actions__receive-head-columns">
                <div className="quick-actions__receive-head-col">
                  <h4>
                    {`Traslado: ${
                      receiveShipmentTransferCode ? `#${receiveShipmentTransferCode.replace(/^#/, '')}` : 'sin codigo'
                    }`}
                  </h4>
                  {!!String(activeInTransitShipment?.nota_envio || '').trim() && (
                    <p className="quick-actions__receive-head-note">
                      <strong>Nota:</strong> {String(activeInTransitShipment.nota_envio).trim()}
                    </p>
                  )}
                </div>
                {!!receiveShipmentFacturaReferencia && (
                  <div className="quick-actions__receive-head-col">
                    <h4>{receiveShipmentFacturaReferencia}</h4>
                  </div>
                )}
              </div>
              <button
                type="button"
                className="quick-actions__receive-close"
                onClick={closeReceiveShipmentModal}
                disabled={receiveShipmentSubmitting}
                aria-label="Cerrar recepcion"
              >
                <X size={16} />
              </button>
            </header>

            <div className="quick-actions__receive-body">
              {/* Envio parcial: lo que quien envio rechazo no viene en la caja. */}
              <TrasladoRechazados
                items={activeInTransitShipment?.detalles_no_enviados}
                className={darkMode ? 'is-dark' : ''}
              />
              {!receiveShipmentShowSummary && !inTransitSubdivisionsLoading && (receiveLocationsError ? (
                <BlockerNotice
                  compact
                  className="quick-actions__receive-locations-blocker"
                  title="No se pudieron cargar las ubicaciones"
                  reason={`${receiveLocationsError} Sin ubicaciones, lo recibido queda en POR UBICAR. Reintenta para poder elegir dónde guardarlo.`}
                  actionLabel="Reintentar"
                  onAction={retryReceiveShipmentLocations}
                />
              ) : !inTransitSubdivisions.length && receiveShipmentRows.length ? (
                <BlockerNotice
                  compact
                  className="quick-actions__receive-locations-blocker"
                  title={`${receiveShipmentDestinationBranchName} no tiene bodegas con subdivisiones`}
                  reason="Lo recibido quedará en POR UBICAR (ya se puede vender). Para guardarlo en su lugar, un administrador debe configurar las ubicaciones en Sucursales > Bodegas."
                  goTo="Bodegas"
                />
              ) : null)}
              {receiveShipmentShowSummary ? (
                <div className="quick-actions__receive-summary">
                  <p className="quick-actions__receive-summary-title">Resumen de recepcion</p>
                  <table className="quick-actions__receive-summary-table">
                    <thead>
                      <tr>
                        <th>Producto</th>
                        <th>Enviado</th>
                        <th>Recibido</th>
                        <th>Diferencia</th>
                      </tr>
                    </thead>
                    <tbody>
                      {receiveShipmentRows.map((row) => {
                        const sent = toPositiveInt(row?.cantidad_enviada, 0)
                        const received = toPositiveInt(row?.cantidad_recibida, 0)
                        const diff = received - sent
                        return (
                          <tr
                            key={`summary-row-${normalizeId(row?.producto_id)}`}
                            className={diff < 0 ? 'quick-actions__receive-summary-row--missing' : diff > 0 ? 'quick-actions__receive-summary-row--extra' : ''}
                          >
                            <td>
                              <strong>{row?.producto_codigo || `#${normalizeId(row?.producto_id)}`}</strong>
                              {!!String(row?.producto_nombre || '').trim() && (
                                <span>{String(row.producto_nombre).trim()}</span>
                              )}
                            </td>
                            <td>{sent}</td>
                            <td>{received}</td>
                            <td className="quick-actions__receive-summary-diff">
                              {diff === 0 ? <span className="quick-actions__receive-summary-ok">OK</span> : diff > 0 ? `+${diff}` : diff}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                  {receiveShipmentTotalMissing > 0 && (
                    <p className="quick-actions__receive-summary-missing-note">
                      Faltan <strong>{receiveShipmentTotalMissing}</strong> unidad(es) en total.
                    </p>
                  )}
                </div>
              ) : inTransitSubdivisionsLoading ? (
                <p className="quick-actions__receive-loading">
                  <Loader2 size={14} />
                  Cargando ubicaciones...
                </p>
              ) : receiveShipmentRows.length ? (
                <div className="quick-actions__receive-step quick-actions__receive-step--list">
                  <article className="quick-actions__receive-stage quick-actions__receive-stage--list">
                    <div className="quick-actions__receive-stage-head">
                      <div className="quick-actions__receive-stage-copy">
                        <p className="quick-actions__receive-stage-kicker">Barrido de recepcion</p>
                        <h5>Revisa todos los productos en una sola lista</h5>
                        <p className="quick-actions__receive-stage-name">
                          Marca cada linea cuando la confirmes fisicamente y ajusta solo donde haga falta.
                        </p>
                      </div>

                      <div className="quick-actions__receive-stage-toolbar">
                        <label className="quick-actions__receive-check quick-actions__receive-check--bulk">
                          <input
                            type="checkbox"
                            checked={receiveShipmentAllReviewed}
                            ref={(element) => {
                              if (element) {
                                element.indeterminate = receiveShipmentSomeReviewed && !receiveShipmentAllReviewed
                              }
                            }}
                            onChange={(event) =>
                              handleReceiveAllCheck(event.target.checked)
                            }
                            disabled={receiveShipmentSubmitting}
                          />
                          <span>Marcar todo revisado</span>
                        </label>
                      </div>
                    </div>

                    <div className="quick-actions__receive-stage-meta quick-actions__receive-stage-meta--split">
                      <div className="quick-actions__receive-stage-meta-block">
                        <small className="quick-actions__receive-destination-label">Sucursal destino</small>
                        <strong>{receiveShipmentDestinationBranchName}</strong>
                      </div>
                      <div className="quick-actions__receive-stage-stats">
                        <span className="quick-actions__receive-stage-stat">
                          Productos
                          <strong>
                            {receiveShipmentFilter.trim()
                              ? `${receiveShipmentMatchCount}/${receiveShipmentRows.length}`
                              : receiveShipmentRows.length}
                          </strong>
                        </span>
                        <span className="quick-actions__receive-stage-stat">
                          Revisados
                          <strong>{receiveShipmentReviewedCount}</strong>
                        </span>
                        <span className="quick-actions__receive-stage-stat">
                          Datos completos
                          <strong>{receiveShipmentReadyCount}</strong>
                        </span>
                      </div>
                    </div>
                  </article>

                  <div
                    className="quick-actions__receive-progressbar"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={receiveShipmentProgressSummary.total}
                    aria-valuenow={receiveShipmentProgressSummary.received}
                  >
                    <div className="quick-actions__receive-progressbar-head">
                      <strong>
                        {`Recibidos ${receiveShipmentProgressSummary.received} de ${receiveShipmentProgressSummary.total} productos`}
                      </strong>
                      <span>
                        {`${receiveShipmentProgressSummary.unitsReceived} de ${receiveShipmentProgressSummary.unitsSent} unidades · ${receiveShipmentProgressSummary.percent}%`}
                        {receiveShipmentProgressSummary.toStore > 0 ? ` · ${receiveShipmentProgressSummary.toStore} por guardar` : ''}
                      </span>
                    </div>
                    <div className="quick-actions__receive-progressbar-track">
                      <div
                        className="quick-actions__receive-progressbar-fill"
                        style={{ width: `${receiveShipmentProgressSummary.percent}%` }}
                      />
                    </div>
                  </div>

                  <div className="quick-actions__receive-search-bar">
                    <div className="quick-actions__receive-search">
                      <input
                        type="text"
                        placeholder="Buscar por código o descripción..."
                        value={receiveShipmentFilter}
                        onChange={(event) => setReceiveShipmentFilter(event.target.value)}
                      />
                      {receiveShipmentFilter && (
                        <button
                          type="button"
                          className="quick-actions__receive-search-clear"
                          onClick={() => setReceiveShipmentFilter('')}
                          aria-label="Limpiar búsqueda"
                        >
                          ×
                        </button>
                      )}
                    </div>
                    {receiveShipmentFilter.trim() && (
                      <span className="quick-actions__receive-search-count">
                        {receiveShipmentMatchCount} de {receiveShipmentRows.length}
                      </span>
                    )}
                    <div className="quick-actions__receive-sort" ref={receiveSortDropdownRef}>
                      <button
                        type="button"
                        className={`quick-actions__receive-sort-trigger${receiveShipmentSort !== 'default' ? ' quick-actions__receive-sort-trigger--active' : ''}`}
                        onClick={() => setReceiveShipmentSortOpen((prev) => !prev)}
                        aria-haspopup="listbox"
                        aria-expanded={receiveShipmentSortOpen}
                      >
                        <ArrowUpDown size={14} />
                        <span>
                          {receiveShipmentSort === 'bodega_first' && 'Con bodega primero'}
                          {receiveShipmentSort === 'codigo' && 'Código A–Z'}
                          {receiveShipmentSort === 'nombre' && 'Descripción A–Z'}
                          {receiveShipmentSort === 'default' && 'Ordenar'}
                        </span>
                        <ChevronDown size={12} />
                      </button>
                      {receiveShipmentSortOpen && (
                        <div className="quick-actions__receive-sort-panel" role="listbox">
                          {[
                            { value: 'default', label: 'Orden original' },
                            { value: 'bodega_first', label: 'Con bodega primero' },
                            { value: 'codigo', label: 'Código A–Z' },
                            { value: 'nombre', label: 'Descripción A–Z' },
                          ].map((option) => (
                            <button
                              key={option.value}
                              type="button"
                              role="option"
                              aria-selected={receiveShipmentSort === option.value}
                              className={`quick-actions__receive-sort-option${receiveShipmentSort === option.value ? ' quick-actions__receive-sort-option--selected' : ''}`}
                              onClick={() => {
                                setReceiveShipmentSort(option.value)
                                setReceiveShipmentSortOpen(false)
                              }}
                            >
                              {option.label}
                              {receiveShipmentSort === option.value && <Check size={13} />}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="quick-actions__receive-list">
                    <div className="quick-actions__receive-list-header" aria-hidden="true">
                      <span className="quick-actions__receive-list-header-cell quick-actions__receive-list-header-cell--product">
                        Producto
                      </span>
                      <div className="quick-actions__receive-list-header-locations">
                        <span className="quick-actions__receive-list-header-cell">Bodega</span>
                        <span className="quick-actions__receive-list-header-cell">Division</span>
                        <span className="quick-actions__receive-list-header-cell">Subdivision</span>
                      </div>
                      <span className="quick-actions__receive-list-header-cell quick-actions__receive-list-header-cell--stat quick-actions__receive-list-header-cell--expected">
                        Esperado
                      </span>
                      <span className="quick-actions__receive-list-header-cell quick-actions__receive-list-header-cell--stat quick-actions__receive-list-header-cell--received">
                        Recibida
                      </span>
                      <span className="quick-actions__receive-list-header-cell quick-actions__receive-list-header-cell--check" />
                    </div>
                    {receiveShipmentMatchCount === 0 && receiveShipmentFilter.trim() && (
                      <div className="quick-actions__receive-empty-filter">
                        <span>Sin resultados para "<strong>{receiveShipmentFilter.trim()}</strong>"</span>
                      </div>
                    )}
                    {filteredReceiveShipmentRows.map((row, index) => {
                      const rowProductId = normalizeId(row?.producto_id)
                      const missingQty = toPositiveInt(row?.cantidad_faltante, 0)
                      const sentQty = toPositiveInt(row?.cantidad_enviada, 0)
                      const receivedQty = toPositiveInt(row?.cantidad_recibida, 0)
                      const isReviewed = Boolean(row?.recepcion_revisada)
                      const rowSummaryValidationMessage = receiveShipmentShowErrors
                        ? getReceiveShipmentRowValidationMessage(row, { requireReviewed: true })
                        : ''
                      const selectedBodegaId = normalizeId(row?.location_draft_bodega_id)
                      const availableDivisions = selectedBodegaId
                        ? inTransitDivisionsByBodegaId.get(selectedBodegaId) || []
                        : []
                      const selectedDivisionId = normalizeId(row?.location_draft_division_id)
                      const availableSubdivisions = selectedDivisionId
                        ? inTransitSubdivisionsByDivisionId.get(selectedDivisionId) || []
                        : []
                      const selectedSubdivisionId = normalizeId(row?.location_draft_subdivision_id)
                      const selectedBodega = inTransitBodegaById.get(selectedBodegaId) || null
                      const selectedDivision = inTransitDivisionById.get(selectedDivisionId) || null
                      const selectedSubdivision = inTransitSubdivisionById.get(selectedSubdivisionId) || null
                      const isRegistered = Boolean(row?.recepcion_registrada)
                      const pendingToStore = toPositiveInt(row?.pendiente_guardar, 0)
                      const locationGapMessage = (!isRegistered || pendingToStore > 0)
                        ? getReceiveLocationGapMessage(selectedBodegaId, availableDivisions, selectedDivisionId, availableSubdivisions)
                        : ''
                      const statusLabel = isRegistered
                        ? (pendingToStore > 0 ? 'Por guardar' : 'Recibido')
                        : !isReviewed
                          ? 'Por revisar'
                          : 'Listo para recibir'
                      const hintMessage = rowSummaryValidationMessage
                        || locationGapMessage
                        || (isRegistered
                          ? (pendingToStore > 0
                            ? `Ya esta en stock (en POR UBICAR). Elige su ubicacion y guardalo.`
                            : '')
                          : !isReviewed
                            ? 'Marca esta linea cuando termines de revisar el producto.'
                            : selectedSubdivisionId
                              ? ''
                              : 'Sin ubicacion: al recibirlo queda en POR UBICAR y ya se puede vender.')

                      return (
                        <article
                          key={`receive-item-${rowProductId}`}
                          className={`quick-actions__receive-item${isReviewed ? ' is-reviewed' : ''}${!isReviewed || (isRegistered && pendingToStore > 0) ? ' is-pending' : ' is-ready'}${isRegistered ? ' is-registered' : ''}${rowSummaryValidationMessage ? ' has-validation-error' : ''}`}
                        >
                          <div className="quick-actions__receive-item-head quick-actions__receive-item-head--check">
                            <label className="quick-actions__receive-check quick-actions__receive-check--row">
                              <Checkbox
                                binary
                                inputId={`receive-reviewed-${rowProductId}`}
                                checked={isReviewed}
                                onChange={(event) =>
                                  handleReceiveRowCheck(rowProductId, event.checked)
                                }
                                disabled={receiveShipmentSubmitting || isRegistered || receivingProductIds.has(rowProductId)}
                                aria-label={`Marcar ${getReceiveShipmentRowLabel(row)} como revisado`}
                              />
                            </label>

                            <div
                              className="quick-actions__receive-item-title"
                              title={[row?.producto_codigo, String(row?.producto_nombre || '').trim()].filter(Boolean).join(' – ')}
                            >
                              <small className="quick-actions__receive-col-label">Producto</small>
                              <strong>{row?.producto_codigo || `Producto ${rowProductId}`}</strong>
                              {!!String(row?.producto_nombre || '').trim() && (
                                <p className="quick-actions__receive-item-name">
                                  {String(row.producto_nombre).trim()}
                                </p>
                              )}
                            </div>

                            <div className={`quick-actions__receive-item-badge${isRegistered ? (pendingToStore > 0 ? ' is-to-store' : ' is-received') : !isReviewed ? ' is-pending' : ' is-ready'}`}>
                              {statusLabel}
                            </div>
                          </div>

                          <div className="quick-actions__receive-item-meta">
                            <span>
                              Esperado
                              <strong>{sentQty}</strong>
                            </span>
                            <span>
                              Recibida
                              <strong>{receivedQty}</strong>
                            </span>
                            {missingQty > 0 && (
                              <span className="quick-actions__receive-item-meta-alert">
                                Faltan
                                <strong>{missingQty}</strong>
                              </span>
                            )}
                            {pendingToStore > 0 && (
                              <span className="quick-actions__receive-item-meta-store">
                                Por guardar
                                <strong>{pendingToStore}</strong>
                              </span>
                            )}
                          </div>

                          <div className="quick-actions__receive-grid quick-actions__receive-grid--receive">
                            <label className="quick-actions__receive-count-field quick-actions__receive-count-field--inline">
                              <span>
                                Cantidad recibida{' '}
                                <span className="quick-actions__receive-expected-hint">
                                  (esperada: {sentQty})
                                </span>
                              </span>
                              <small className="quick-actions__receive-col-label">Recibida</small>
                              <input
                                type="text"
                                inputMode="numeric"
                                maxLength={6}
                                placeholder="0"
                                value={String(row?.cantidad_recibida_input ?? '')}
                                onChange={(event) =>
                                  handleReceiveShipmentDraftFieldChange(
                                    rowProductId,
                                    'cantidad_recibida',
                                    event.target.value
                                  )
                                }
                                disabled={receiveShipmentSubmitting || isRegistered}
                                title={isRegistered ? 'Ya recibido: esta cantidad ya entro al stock.' : undefined}
                                autoFocus={index === 0}
                              />
                            </label>

                            <div className="quick-actions__receive-destination">
                              <small>Sucursal destino</small>
                              <strong>{receiveShipmentDestinationBranchName}</strong>
                            </div>
                          </div>

                          {(!isRegistered || pendingToStore > 0) && (
                          <div className="quick-actions__receive-location-row quick-actions__receive-location-row--review">
                            <div className="quick-actions__receive-location-field">
                              <small>Bodega</small>
                              <div className="quick-actions__receive-dropdown" ref={setReceiveLocationDropdownRef(rowProductId, 'bodega')}>
                                <button
                                  type="button"
                                  className="quick-actions__receive-dropdown-trigger quick-actions__receive-dropdown-trigger--review"
                                  title={row?.location_por_ubicar ? 'Por ubicar' : String(selectedBodega?.nombre || 'Selecciona').trim()}
                                  aria-label={row?.location_por_ubicar ? 'Bodega: Por ubicar' : selectedBodega?.nombre ? `Bodega: ${String(selectedBodega.nombre).trim()}` : 'Seleccionar bodega'}
                                  onClick={() => toggleReceiveLocationDropdown(rowProductId, 'bodega', true)}
                                  disabled={receiveShipmentSubmitting}
                                >
                                  <span>{row?.location_por_ubicar ? 'Por ubicar' : String(selectedBodega?.nombre || 'Selecciona').trim()}</span>
                                  <i className={`pi pi-chevron-${isReceiveLocationDropdownOpen(rowProductId, 'bodega') ? 'up' : 'down'}`} />
                                </button>
                              </div>
                            </div>

                            <div className="quick-actions__receive-location-field">
                              <small>Division</small>
                              <div className="quick-actions__receive-dropdown" ref={setReceiveLocationDropdownRef(rowProductId, 'division')}>
                                <button
                                  type="button"
                                  className="quick-actions__receive-dropdown-trigger quick-actions__receive-dropdown-trigger--review"
                                  title={availableDivisions.length ? String(selectedDivision?.nombre || 'Selecciona').trim() : (selectedBodegaId ? 'Esta bodega no tiene divisiones' : 'Elige primero la bodega')}
                                  aria-label={selectedDivision?.nombre ? `Division: ${String(selectedDivision.nombre).trim()}` : 'Seleccionar division'}
                                  onClick={() => toggleReceiveLocationDropdown(rowProductId, 'division', true)}
                                  disabled={receiveShipmentSubmitting || !availableDivisions.length}
                                >
                                  <span>{row?.location_por_ubicar ? '—' : String(selectedDivision?.nombre || 'Selecciona').trim()}</span>
                                  <i className={`pi pi-chevron-${isReceiveLocationDropdownOpen(rowProductId, 'division') ? 'up' : 'down'}`} />
                                </button>
                              </div>
                            </div>

                            <div className="quick-actions__receive-location-field">
                              <small>Subdivision</small>
                              <div className="quick-actions__receive-dropdown" ref={setReceiveLocationDropdownRef(rowProductId, 'subdivision')}>
                                <button
                                  type="button"
                                  className="quick-actions__receive-dropdown-trigger quick-actions__receive-dropdown-trigger--review"
                                  title={availableSubdivisions.length ? String(selectedSubdivision?.nombre || 'Selecciona').trim() : (selectedDivisionId ? 'Esta división no tiene subdivisiones' : 'Elige primero la división')}
                                  aria-label={selectedSubdivision?.nombre ? `Subdivision: ${String(selectedSubdivision.nombre).trim()}` : 'Seleccionar subdivision'}
                                  onClick={() => toggleReceiveLocationDropdown(rowProductId, 'subdivision', true)}
                                  disabled={receiveShipmentSubmitting || !availableSubdivisions.length}
                                >
                                  <span>{row?.location_por_ubicar ? '—' : String(selectedSubdivision?.nombre || 'Selecciona').trim()}</span>
                                  <i className={`pi pi-chevron-${isReceiveLocationDropdownOpen(rowProductId, 'subdivision') ? 'up' : 'down'}`} />
                                </button>
                              </div>
                            </div>
                          </div>
                          )}

                          {/* Estado de la recepcion por partes (visible tambien en la lista). */}
                          {(isRegistered || (isReviewed && !selectedSubdivisionId)) && (
                            <div
                              className={`quick-actions__receive-item-state${
                                isRegistered ? (pendingToStore > 0 ? ' is-to-store' : ' is-received') : ' is-no-location'
                              }`}
                            >
                              {isRegistered ? (
                                pendingToStore > 0 ? (
                                  <>
                                    <span>
                                      <strong>{`Recibido · ${pendingToStore} en POR UBICAR`}</strong>
                                      {' — ya se puede vender. Elige su ubicacion y guardalo.'}
                                    </span>
                                    <button
                                      type="button"
                                      className="quick-actions__receive-btn quick-actions__receive-btn--primary quick-actions__receive-store-btn"
                                      onClick={() => void handleStoreReceivedRows([row])}
                                      disabled={receiveShipmentSubmitting || !selectedSubdivisionId}
                                      title={selectedSubdivisionId ? 'Mover desde POR UBICAR a esta ubicacion' : 'Elige primero la ubicacion'}
                                    >
                                      Guardar
                                    </button>
                                  </>
                                ) : (
                                  <span><strong>{`Recibido · ${row?.ya_recibido} en stock`}</strong>{' — guardado en su ubicacion.'}</span>
                                )
                              ) : (
                                <span>Sin ubicacion: al recibirlo queda en <strong>POR UBICAR</strong> y ya se puede vender.</span>
                              )}
                            </div>
                          )}

                          {missingQty > 0 && !isRegistered && (
                            <label className="quick-actions__receive-note">
                              <span>Novedad del faltante (obligatoria)</span>
                              <textarea
                                rows={2}
                                value={String(row?.novedad || '')}
                                onChange={(event) =>
                                  handleReceiveShipmentDraftFieldChange(
                                    rowProductId,
                                    'novedad',
                                    event.target.value
                                  )
                                }
                                disabled={receiveShipmentSubmitting}
                              />
                            </label>
                          )}

                          {hintMessage && (
                            <p className="quick-actions__receive-item-hint quick-actions__receive-item-hint--warning">
                              {hintMessage}
                            </p>
                          )}

                          <div className="quick-actions__receive-list-sep quick-actions__receive-list-sep--loc" />
                          <div className="quick-actions__receive-list-sep quick-actions__receive-list-sep--qty" />
                        </article>
                      )
                    })}
                  </div>
                </div>
              ) : activeReceiveShipmentRow ? (() => {
                const row = activeReceiveShipmentRow
                const rowProductId = normalizeId(row?.producto_id)
                const missingQty = toPositiveInt(row?.cantidad_faltante, 0)
                const selectedBodegaId = normalizeId(row?.location_draft_bodega_id)
                const selectedBodega = inTransitBodegaById.get(selectedBodegaId) || null
                const bodegaQuery = normalizeSearchText(row?.location_draft_bodega_query || '')
                const filteredBodegas = bodegaQuery
                  ? inTransitBodegas.filter((b) => normalizeSearchText(b?.nombre).includes(bodegaQuery))
                  : inTransitBodegas
                const availableDivisions = selectedBodegaId
                  ? inTransitDivisionsByBodegaId.get(selectedBodegaId) || []
                  : []
                const selectedDivisionId = normalizeId(row?.location_draft_division_id)
                const selectedDivision = inTransitDivisionById.get(selectedDivisionId) || null
                const divisionQuery = normalizeSearchText(row?.location_draft_division_query || '')
                const filteredDivisions = divisionQuery
                  ? availableDivisions.filter((d) => normalizeSearchText(d?.nombre).includes(divisionQuery))
                  : availableDivisions
                const availableSubdivisions = selectedDivisionId
                  ? inTransitSubdivisionsByDivisionId.get(selectedDivisionId) || []
                  : []
                const subdivisionQuery = normalizeSearchText(row?.location_draft_subdivision_query || '')
                const filteredSubdivisions = subdivisionQuery
                  ? availableSubdivisions.filter((s) => normalizeSearchText(s?.nombre).includes(subdivisionQuery))
                  : availableSubdivisions
                const selectedSubdivision = inTransitSubdivisionById.get(
                  normalizeId(row?.location_draft_subdivision_id)
                ) || null
                const destinationBranchName = String(
                  activeInTransitShipment?.sucursal_solicitante || 'Sucursal destino'
                ).trim()
                return (
                  <div className="quick-actions__receive-step">
                    <div className="quick-actions__receive-progress-head">
                      <span>Producto {activeReceiveShipmentStepIndex + 1} de {receiveShipmentRows.length}</span>
                    </div>
                    <div className="quick-actions__receive-progress-track">
                      <div
                        className="quick-actions__receive-progress-fill"
                        style={{ width: `${((activeReceiveShipmentStepIndex + 1) / Math.max(receiveShipmentRows.length, 1)) * 100}%` }}
                      />
                    </div>

                    <article className="quick-actions__receive-stage">
                      <div className="quick-actions__receive-stage-copy">
                        <p className="quick-actions__receive-stage-kicker">Producto a recibir</p>
                        <h5>{row?.producto_codigo || `Producto ${rowProductId}`}</h5>
                        {!!String(row?.producto_nombre || '').trim() && (
                          <p className="quick-actions__receive-stage-name">{String(row.producto_nombre).trim()}</p>
                        )}
                      </div>

                      <div className="quick-actions__receive-stage-meta quick-actions__receive-stage-meta--split">
                        <div className="quick-actions__receive-stage-meta-block">
                          <strong>{destinationBranchName}</strong>
                        </div>

                        <div className="quick-actions__receive-stage-meta-block">
                          <div className="quick-actions__receive-location-row quick-actions__receive-location-row--review">
                            <div className="quick-actions__receive-location-field">
                              <small>Bodega</small>
                              <div className="quick-actions__receive-dropdown" ref={setReceiveLocationDropdownRef(rowProductId, 'bodega')}>
                                <button
                                  type="button"
                                  className="quick-actions__receive-dropdown-trigger quick-actions__receive-dropdown-trigger--review"
                                  onClick={() => toggleReceiveLocationDropdown(rowProductId, 'bodega')}
                                  disabled={receiveShipmentSubmitting}
                                >
                                  <span>{row?.location_por_ubicar ? 'Por ubicar' : String(selectedBodega?.nombre || 'Selecciona').trim()}</span>
                                  <i className={`pi pi-chevron-${isReceiveLocationDropdownOpen(rowProductId, 'bodega') ? 'up' : 'down'}`} />
                                </button>
                                {isReceiveLocationDropdownOpen(rowProductId, 'bodega') && (
                                  <div className="quick-actions__receive-dropdown-panel">
                                    <div className="quick-actions__receive-dropdown-search">
                                      <Search size={13} />
                                      <input
                                        type="text"
                                        placeholder="Buscar bodega"
                                        value={String(row?.location_draft_bodega_query_input || '')}
                                        onChange={(event) => handleReceiveShipmentLocationSearchInput(rowProductId, 'bodega', event.target.value)}
                                        disabled={receiveShipmentSubmitting}
                                      />
                                    </div>
                                    <div className="quick-actions__receive-dropdown-results">
                                      <button
                                        type="button"
                                        className="quick-actions__receive-dropdown-option quick-actions__receive-dropdown-option--por-ubicar"
                                        onMouseDown={(event) => event.preventDefault()}
                                        onClick={(event) => {
                                          event.preventDefault()
                                          event.stopPropagation()
                                          handleReceiveShipmentDraftFieldChange(rowProductId, 'location_por_ubicar', true)
                                          setActiveReceiveLocationDropdown({ productId: '', field: '' })
                                        }}
                                        disabled={receiveShipmentSubmitting}
                                      >
                                        <strong>Por ubicar</strong>
                                        <small>Se recibe ya y se guarda después en "Por ubicar"</small>
                                      </button>
                                      {!filteredBodegas.length && <small className="muted">{bodegaQuery ? 'Sin resultados.' : 'Esta sucursal no tiene bodegas.'}</small>}
                                      {filteredBodegas.map((bodega) => (
                                        <button
                                          key={`receive-bodega-option-${bodega.id}`}
                                          type="button"
                                          className="quick-actions__receive-dropdown-option"
                                          onMouseDown={(event) => event.preventDefault()}
                                          onClick={(event) => {
                                            event.preventDefault()
                                            event.stopPropagation()
                                            handleReceiveShipmentDraftFieldChange(rowProductId, 'location_draft_bodega_id', bodega.id)
                                            setActiveReceiveLocationDropdown({ productId: '', field: '' })
                                          }}
                                          disabled={receiveShipmentSubmitting}
                                        >
                                          <strong>{String(bodega?.nombre || `Bodega ${bodega.id}`).trim()}</strong>
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="quick-actions__receive-location-field">
                              <small>Division</small>
                              <div className="quick-actions__receive-dropdown" ref={setReceiveLocationDropdownRef(rowProductId, 'division')}>
                                <button
                                  type="button"
                                  className="quick-actions__receive-dropdown-trigger quick-actions__receive-dropdown-trigger--review"
                                  onClick={() => toggleReceiveLocationDropdown(rowProductId, 'division')}
                                  disabled={receiveShipmentSubmitting || !availableDivisions.length}
                                  title={availableDivisions.length ? undefined : (selectedBodegaId ? 'Esta bodega no tiene divisiones' : 'Elige primero la bodega')}
                                >
                                  <span>{row?.location_por_ubicar ? '—' : String(selectedDivision?.nombre || 'Selecciona').trim()}</span>
                                  <i className={`pi pi-chevron-${isReceiveLocationDropdownOpen(rowProductId, 'division') ? 'up' : 'down'}`} />
                                </button>
                                {isReceiveLocationDropdownOpen(rowProductId, 'division') && (
                                  <div className="quick-actions__receive-dropdown-panel">
                                    <div className="quick-actions__receive-dropdown-search">
                                      <Search size={13} />
                                      <input
                                        type="text"
                                        placeholder="Buscar division"
                                        value={String(row?.location_draft_division_query_input || '')}
                                        onChange={(event) => handleReceiveShipmentLocationSearchInput(rowProductId, 'division', event.target.value)}
                                        disabled={receiveShipmentSubmitting}
                                      />
                                    </div>
                                    <div className="quick-actions__receive-dropdown-results">
                                      {!filteredDivisions.length && <small className="muted">{divisionQuery ? 'Sin resultados.' : 'Esta bodega no tiene divisiones.'}</small>}
                                      {filteredDivisions.map((division) => (
                                        <button
                                          key={`receive-division-option-${division.id}`}
                                          type="button"
                                          className="quick-actions__receive-dropdown-option"
                                          onMouseDown={(event) => event.preventDefault()}
                                          onClick={(event) => {
                                            event.preventDefault()
                                            event.stopPropagation()
                                            handleReceiveShipmentDraftFieldChange(rowProductId, 'location_draft_division_id', division.id)
                                            setActiveReceiveLocationDropdown({ productId: '', field: '' })
                                          }}
                                          disabled={receiveShipmentSubmitting}
                                        >
                                          <strong>{String(division?.nombre || `Division ${division.id}`).trim()}</strong>
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="quick-actions__receive-location-field">
                              <small>Subdivision</small>
                              <div className="quick-actions__receive-dropdown" ref={setReceiveLocationDropdownRef(rowProductId, 'subdivision')}>
                                <button
                                  type="button"
                                  className="quick-actions__receive-dropdown-trigger quick-actions__receive-dropdown-trigger--review"
                                  onClick={() => toggleReceiveLocationDropdown(rowProductId, 'subdivision')}
                                  disabled={receiveShipmentSubmitting || !availableSubdivisions.length}
                                  title={availableSubdivisions.length ? undefined : (selectedDivisionId ? 'Esta división no tiene subdivisiones' : 'Elige primero la división')}
                                >
                                  <span>{row?.location_por_ubicar ? '—' : String(selectedSubdivision?.nombre || 'Selecciona').trim()}</span>
                                  <i className={`pi pi-chevron-${isReceiveLocationDropdownOpen(rowProductId, 'subdivision') ? 'up' : 'down'}`} />
                                </button>
                                {isReceiveLocationDropdownOpen(rowProductId, 'subdivision') && (
                                  <div className="quick-actions__receive-dropdown-panel">
                                    <div className="quick-actions__receive-dropdown-search">
                                      <Search size={13} />
                                      <input
                                        type="text"
                                        placeholder="Buscar subdivision"
                                        value={String(row?.location_draft_subdivision_query_input || '')}
                                        onChange={(event) => handleReceiveShipmentLocationSearchInput(rowProductId, 'subdivision', event.target.value)}
                                        disabled={receiveShipmentSubmitting}
                                      />
                                    </div>
                                    <div className="quick-actions__receive-dropdown-results">
                                      {!filteredSubdivisions.length && <small className="muted">{subdivisionQuery ? 'Sin resultados.' : 'Esta división no tiene subdivisiones.'}</small>}
                                      {filteredSubdivisions.map((subdivision) => (
                                        <button
                                          key={`receive-subdivision-option-${subdivision.id}`}
                                          type="button"
                                          className="quick-actions__receive-dropdown-option"
                                          onMouseDown={(event) => event.preventDefault()}
                                          onClick={(event) => {
                                            event.preventDefault()
                                            event.stopPropagation()
                                            handleReceiveShipmentDraftFieldChange(rowProductId, 'location_draft_subdivision_id', subdivision.id)
                                            setActiveReceiveLocationDropdown({ productId: '', field: '' })
                                          }}
                                          disabled={receiveShipmentSubmitting}
                                        >
                                          <strong>{String(subdivision?.nombre || `Subdivision ${subdivision.id}`).trim()}</strong>
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>

                      {(() => {
                        const gapMessage = getReceiveLocationGapMessage(selectedBodegaId, availableDivisions, selectedDivisionId, availableSubdivisions)
                        return gapMessage ? (
                          <p className="quick-actions__receive-item-hint quick-actions__receive-item-hint--warning">{gapMessage}</p>
                        ) : null
                      })()}

                      <label className="quick-actions__receive-count-field">
                        <span>Cantidad recibida <span className="quick-actions__receive-expected-hint">(esperada: {toPositiveInt(row?.cantidad_enviada, 0)})</span></span>
                        <input
                          type="text"
                          inputMode="numeric"
                          maxLength={6}
                          placeholder="0"
                          value={String(row?.cantidad_recibida_input ?? '')}
                          onChange={(event) =>
                            handleReceiveShipmentDraftFieldChange(
                              rowProductId,
                              'cantidad_recibida',
                              event.target.value
                            )
                          }
                          disabled={receiveShipmentSubmitting}
                          autoFocus
                        />
                      </label>

                      <p className="quick-actions__receive-stage-help">
                        Registra la cantidad que llegó físicamente y la ubicación donde se va a guardar.
                      </p>

                      {missingQty > 0 && (
                        <label className="quick-actions__receive-note">
                          <span>Novedad del faltante (obligatoria)</span>
                          <textarea
                            rows={2}
                            value={String(row?.novedad || '')}
                            onChange={(event) => {
                              handleReceiveShipmentDraftFieldChange(rowProductId, 'novedad', event.target.value)
                              if (receiveShipmentError) setReceiveShipmentError('')
                            }}
                            disabled={receiveShipmentSubmitting}
                          />
                        </label>
                      )}
                    </article>
                  </div>
                )
              })() : null}

              {!inTransitSubdivisionsLoading && (
                <div className="quick-actions__receive-general-issue-block">
                  <label className="quick-actions__receive-general-issue">
                    <Checkbox
                      binary
                      inputId="receive-shipment-general-issue"
                      checked={receiveShipmentHasGeneralIssue}
                      onChange={(event) => {
                        const checked = event.checked
                        setReceiveShipmentHasGeneralIssue(checked)
                        if (!checked) setReceiveShipmentGeneralNote('')
                      }}
                      disabled={receiveShipmentSubmitting}
                    />
                    <span>¿Algo no salió como lo esperado?</span>
                  </label>
                  {receiveShipmentHasGeneralIssue && (
                    <label className="quick-actions__receive-note quick-actions__receive-general-issue-note">
                      <span>Cuéntanos qué pasó (obligatorio)</span>
                      <textarea
                        rows={3}
                        value={receiveShipmentGeneralNote}
                        onChange={(event) => setReceiveShipmentGeneralNote(event.target.value)}
                        disabled={receiveShipmentSubmitting}
                      />
                    </label>
                  )}
                </div>
              )}

              {receiveShipmentError && (
                <p className="quick-actions__receive-error">{receiveShipmentError}</p>
              )}
            </div>

            <footer className="quick-actions__receive-actions">
              <button
                type="button"
                className="quick-actions__receive-btn quick-actions__receive-btn--cancel"
                onClick={closeReceiveShipmentModal}
                disabled={receiveShipmentSubmitting}
              >
                Cancelar
              </button>
              {receiveShipmentShowSummary ? (
                <>
                  <button
                    type="button"
                    className="quick-actions__receive-btn quick-actions__receive-btn--ghost"
                    onClick={() => setReceiveShipmentShowSummary(false)}
                    disabled={receiveShipmentSubmitting}
                  >
                    Volver
                  </button>
                  <button
                    type="button"
                    className={`quick-actions__receive-btn ${
                      receiveShipmentAutoResult === 'incompleto'
                        ? 'quick-actions__receive-btn--danger'
                        : 'quick-actions__receive-btn--success'
                    }`}
                    onClick={() => void handleSubmitShipmentReception()}
                    disabled={receiveShipmentSubmitting}
                  >
                    {receiveShipmentSubmitting
                      ? 'Guardando...'
                      : receiveShipmentAutoResult === 'incompleto'
                        ? 'Confirmar (pedido incompleto)'
                        : 'Confirmar recepcion'}
                  </button>
                </>
              ) : (
                <>
                  {receiveShipmentStorableRows.length > 0 && (
                    <button
                      type="button"
                      className="quick-actions__receive-btn quick-actions__receive-btn--ghost"
                      onClick={() => void handleStoreReceivedRows(receiveShipmentStorableRows)}
                      disabled={receiveShipmentSubmitting}
                      title="Mover a su ubicacion los productos recibidos que estan en POR UBICAR"
                    >
                      {`Guardar ubicaciones (${receiveShipmentStorableRows.length})`}
                    </button>
                  )}
                  {receiveShipmentReceivableRows.length > 0 && (
                    <button
                      type="button"
                      className="quick-actions__receive-btn quick-actions__receive-btn--success"
                      onClick={() => void handleReceiveMarkedRows()}
                      disabled={receiveShipmentSubmitting}
                      title="Estos productos tienen check pero no se pudieron recibir; vuelve a intentarlo"
                    >
                      {receiveShipmentSubmitting ? 'Recibiendo...' : `Reintentar recibir (${receiveShipmentReceivableRows.length})`}
                    </button>
                  )}
                  <button
                    type="button"
                    className="quick-actions__receive-btn quick-actions__receive-btn--primary"
                    onClick={() => {
                      const invalidRows = receiveShipmentRows.filter((row) =>
                        getReceiveShipmentRowValidationMessage(row, { requireReviewed: true })
                      )
                      if (invalidRows.length > 0) {
                        setReceiveShipmentShowErrors(true)
                        setReceiveShipmentError(
                          invalidRows.length === 1
                            ? '1 producto requiere atención antes de continuar.'
                            : `${invalidRows.length} productos requieren atención antes de continuar.`
                        )
                        return
                      }
                      setReceiveShipmentShowErrors(false)
                      setReceiveShipmentError('')
                      setReceiveShipmentShowSummary(true)
                    }}
                    disabled={receiveShipmentSubmitting || !receiveShipmentRows.length}
                  >
                    Ver resumen
                  </button>
                </>
              )}
            </footer>
          </div>
        </div>
      )}
      {receiveLocationPanelRect && activeReceiveLocationDropdown?.productId && (() => {
        const activeProductId = normalizeId(activeReceiveLocationDropdown.productId)
        const activeField = String(activeReceiveLocationDropdown.field || '').trim().toLowerCase()
        const activeRow = receiveShipmentDraftByProductId?.[activeProductId]
        if (!activeRow) return null

        const selectedBodegaId = normalizeId(activeRow?.location_draft_bodega_id)
        let options = []
        let queryInput = ''
        let placeholder = ''
        let draftFieldKey = ''
        let emptyMessage = 'Sin resultados.'

        if (activeField === 'bodega') {
          const bodegaQuery = normalizeSearchText(activeRow?.location_draft_bodega_query || '')
          options = bodegaQuery
            ? inTransitBodegas.filter((b) => normalizeSearchText(b?.nombre).includes(bodegaQuery))
            : inTransitBodegas
          queryInput = String(activeRow?.location_draft_bodega_query_input || '')
          if (!bodegaQuery) emptyMessage = 'Esta sucursal no tiene bodegas.'
          placeholder = 'Buscar bodega'
          draftFieldKey = 'location_draft_bodega_id'
        } else if (activeField === 'division') {
          const availableDivisions = selectedBodegaId
            ? inTransitDivisionsByBodegaId.get(selectedBodegaId) || []
            : []
          const divisionQuery = normalizeSearchText(activeRow?.location_draft_division_query || '')
          options = divisionQuery
            ? availableDivisions.filter((d) => normalizeSearchText(d?.nombre).includes(divisionQuery))
            : availableDivisions
          queryInput = String(activeRow?.location_draft_division_query_input || '')
          if (!divisionQuery) emptyMessage = 'Esta bodega no tiene divisiones.'
          placeholder = 'Buscar division'
          draftFieldKey = 'location_draft_division_id'
        } else if (activeField === 'subdivision') {
          const selectedDivisionId = normalizeId(activeRow?.location_draft_division_id)
          const availableSubdivisions = selectedDivisionId
            ? inTransitSubdivisionsByDivisionId.get(selectedDivisionId) || []
            : []
          const subdivisionQuery = normalizeSearchText(activeRow?.location_draft_subdivision_query || '')
          options = subdivisionQuery
            ? availableSubdivisions.filter((s) => normalizeSearchText(s?.nombre).includes(subdivisionQuery))
            : availableSubdivisions
          queryInput = String(activeRow?.location_draft_subdivision_query_input || '')
          if (!subdivisionQuery) emptyMessage = 'Esta división no tiene subdivisiones.'
          placeholder = 'Buscar subdivision'
          draftFieldKey = 'location_draft_subdivision_id'
        }

        const getLabel = (option) => {
          if (activeField === 'bodega') return String(option?.nombre || `Bodega ${option.id}`).trim()
          if (activeField === 'division') return String(option?.nombre || `Division ${option.id}`).trim()
          return String(option?.nombre || `Subdivision ${option.id}`).trim()
        }

        return createPortal(
          <div
            ref={receiveLocationPortalPanelRef}
            className={`quick-actions__receive-dropdown-panel quick-actions__receive-dropdown-panel--portal ${darkMode ? 'dark' : 'light'}`}
            style={{
              position: 'fixed',
              top: receiveLocationPanelRect.top,
              left: receiveLocationPanelRect.left,
              width: receiveLocationPanelRect.width,
              zIndex: 9999,
            }}
          >
            <div className="quick-actions__receive-dropdown-search">
              <Search size={13} />
              <input
                type="text"
                placeholder={placeholder}
                value={queryInput}
                onChange={(event) => handleReceiveShipmentLocationSearchInput(activeProductId, activeField, event.target.value)}
                disabled={receiveShipmentSubmitting}
                autoFocus
              />
            </div>
            <div className="quick-actions__receive-dropdown-results">
              {activeField === 'bodega' && (
                <button
                  type="button"
                  className="quick-actions__receive-dropdown-option quick-actions__receive-dropdown-option--por-ubicar"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    handleReceiveShipmentDraftFieldChange(activeProductId, 'location_por_ubicar', true)
                    setReceiveLocationPanelRect(null)
                    setActiveReceiveLocationDropdown({ productId: '', field: '' })
                  }}
                  disabled={receiveShipmentSubmitting}
                >
                  <strong>Por ubicar</strong>
                  <small>Se recibe ya y se guarda después en "Por ubicar"</small>
                </button>
              )}
              {!options.length && <small className="muted">{emptyMessage}</small>}
              {options.map((option) => (
                <button
                  key={`receive-portal-${activeField}-${option.id}`}
                  type="button"
                  className="quick-actions__receive-dropdown-option"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    handleReceiveShipmentDraftFieldChange(activeProductId, draftFieldKey, option.id)
                    setReceiveLocationPanelRect(null)
                    setActiveReceiveLocationDropdown({ productId: '', field: '' })
                  }}
                  disabled={receiveShipmentSubmitting}
                >
                  <strong>{getLabel(option)}</strong>
                </button>
              ))}
            </div>
          </div>,
          document.body
        )
      })()}
    </>
  )
}

export default QuickActions
