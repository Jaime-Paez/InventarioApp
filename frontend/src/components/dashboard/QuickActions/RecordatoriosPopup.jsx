import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, Info, Loader2, X } from 'lucide-react'
import useModalAnimation from '../common/useModalAnimation'
import BodegaLocationPreview from '../inventario/InventarioEditor/BodegaLocationPreview'
import TrasladoRechazados from '../common/TrasladoRechazados'
import BlockerNotice from '../common/BlockerNotice'
import { API_URL, authFetch } from '../../../utils/api'
import { getAppPortalRoot } from '../../../utils/portalRoot'
import { formatDate, formatDateTime } from '../../../utils/dateFormat'
import {
  buildTransferHistoryEntry,
  buildReminderStatusForUser,
  createReminderId,
  extractUserId,
  fetchRemindersFromBackend,
  formatCurrentUserName,
  getReminderDecisionStatus,
  getTransferReminderHistory,
  getTransferReceiptOutcome,
  isReminderCreatedByCurrentUser,
  isRandomInspectionDailyReminder,
  isRandomInspectionVerifyReminder,
  isRandomInspectionAdminSummaryReminder,
  isReminderForContext,
  isSolicitudWebReminder,
  isTransferIssueReminder,
  reminderCompletedByIds,
  isTransferDecisionAllowedForUser,
  isSpecialTransferDecisionReminder,
  isGarantiaApprovalReminder,
  isGarantiaResultReminder,
  normalizeId,
  sanitizeRecipient,
  upsertTransferReminder,
} from '../common/reminders/remindersStorage'
import './RecordatoriosPopup.css'
import TransferRoute from './TransferRoute'
import UberIcon from '../common/UberIcon'
import ConfirmDialog from '../common/unsavedChanges/ConfirmDialog'
import { tipoEnvioLabel } from '../movimientos/tipoEnvio'

const REJECTED_TRANSFER_EDITING_EVENT = 'inventario-rejected-transfer-editing'

// Motivos para rechazar un producto de una solicitud de traslado.
const RECHAZO_MOTIVOS = [
  {
    value: 'no_tengo',
    label: 'No tengo',
    info: 'El producto no está o no alcanza. Cuentas cuánto hay y en qué ubicación: ese conteo queda como una revisión de inventario a tu nombre y, si no coincide con el sistema, administración lo verifica y corrige el stock.',
  },
  {
    value: 'vendido',
    label: 'Ya lo vendí',
    info: 'El producto ya está vendido pero todavía no se factura, por eso el sistema aún lo muestra. No se cuenta ni cambia el inventario.',
  },
  {
    value: 'otro',
    label: 'Otro',
    info: 'Cualquier otra razón (dañado, reservado, etc.). Escribes una nota libre que verá quien pidió el traslado.',
  },
]
const RECHAZO_MOTIVO_LABELS = Object.fromEntries(RECHAZO_MOTIVOS.map((item) => [item.value, item.label]))

// Icono "i" con una tarjeta de ayuda al pasar el mouse (o al tocarlo). La
// tarjeta va en un portal para que no la corte el scroll del dialogo.
function InfoHint({ label, darkMode, children }) {
  const buttonRef = useRef(null)
  const [position, setPosition] = useState(null)

  const show = () => {
    const rect = buttonRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = Math.min(320, window.innerWidth - 16)
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 8))
    const below = rect.bottom + 6
    setPosition(below + 200 > window.innerHeight
      ? { left, width, bottom: window.innerHeight - rect.top + 6 }
      : { left, width, top: below })
  }
  const hide = () => setPosition(null)

  // La tarjeta es fija en pantalla: al hacer scroll se cierra para no quedar
  // flotando lejos del icono.
  useEffect(() => {
    if (!position) return undefined
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [position])

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`recordatorios-popup__info-hint${position ? ' is-active' : ''}`}
        aria-label={label}
        aria-expanded={Boolean(position)}
        // Hover solo con mouse; en tablet se abre y cierra tocando el icono
        // (con foco + click, el mismo toque la abria y la volvia a cerrar).
        onPointerEnter={(event) => { if (event.pointerType === 'mouse') show() }}
        onPointerLeave={(event) => { if (event.pointerType === 'mouse') hide() }}
        onBlur={hide}
        onClick={() => (position ? hide() : show())}
      >
        <Info size={14} />
      </button>
      {position && createPortal(
        <div
          role="tooltip"
          className={`recordatorios-popup__info-hint-card${darkMode ? ' is-dark' : ''}`}
          style={position}
        >
          {children}
        </div>,
        document.body
      )}
    </>
  )
}

const getNowDateParts = () => {
  const now = new Date()
  return {
    date: normalizeWorkingDateKey(formatDateKey(now)) || formatDateKey(now),
    time: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
  }
}

const TRANSFER_CONTEXT_DEFAULT_TITLE = 'Traslado'

const getTransferContextPresentation = (reminder) => {
  const rawLabel = String(reminder?.context?.label || '').trim()
  const contextId = normalizeId(reminder?.context?.id)
  const extractedReference = extractTransferDocumentNumber(rawLabel || reminder?.description || '')
  const reference = extractedReference ? `#${extractedReference}` : (contextId ? `#${contextId}` : '')
  const baseLabel = rawLabel.replace(/\s*#[A-Za-z0-9._-]+.*$/, '').trim()

  let title = TRANSFER_CONTEXT_DEFAULT_TITLE
  if (/^traslado directo\b/i.test(baseLabel)) {
    title = 'Traslado directo'
  } else if (/^solicitud(?: de)? traslado\b/i.test(baseLabel)) {
    title = TRANSFER_CONTEXT_DEFAULT_TITLE
  } else if (/^traslado\b/i.test(baseLabel)) {
    title = TRANSFER_CONTEXT_DEFAULT_TITLE
  } else if (baseLabel) {
    title = baseLabel
  }

  return {
    title,
    reference,
    fullLabel: reference ? `${title} ${reference}` : title,
  }
}

const formatReminderContext = (reminder) => {
  if (normalizeReminderContextType(reminder?.context?.type) === 'solicitud_traslado') {
    return getTransferContextPresentation(reminder).fullLabel
  }
  if (normalizeReminderContextType(reminder?.context?.type) === 'solicitud_web') {
    return 'Página web'
  }

  const label = String(reminder?.context?.label || '').trim()
  if (label) return label

  const type = String(reminder?.context?.type || '').trim()
  if (!type) return 'General'

  if (type === 'solicitud_traslado') return 'Traslado'

  const formatted = type.replace(/[_-]+/g, ' ')
  return formatted.charAt(0).toUpperCase() + formatted.slice(1)
}

const buildTransferResponseDescription = (reminder, decisionStatus) => {
  const contextType = normalizeReminderContextType(reminder?.context?.type)
  if (contextType !== 'solicitud_traslado') return String(reminder?.description || '').trim() || '-'

  const { reference: contextReference } = getTransferContextPresentation(reminder)

  if (decisionStatus === 'enviado') {
    if (contextReference) return `El traslado ${contextReference} fue enviado y está en camino.`
    return 'El traslado fue enviado y está en camino.'
  }

  if (decisionStatus === 'recibido') {
    if (contextReference) return `El traslado ${contextReference} fue recibido.`
    return 'El traslado fue recibido.'
  }

  if (decisionStatus === 'rechazada') {
    const explicitReason = String(reminder?.decision?.reason || '').trim()
    const description = String(reminder?.description || '').trim()
    const reasonMatch = description.match(/motivo:\s*(.+)$/i)
    const reason = explicitReason || String(reasonMatch?.[1] || '').trim()

    if (contextReference) {
      return reason
        ? `Su traslado ${contextReference} fue rechazado. Motivo: ${reason}`
        : `Su traslado ${contextReference} fue rechazado.`
    }
    return reason
      ? `Su traslado fue rechazado. Motivo: ${reason}`
      : 'Su traslado fue rechazado.'
  }

  if (decisionStatus === 'aceptada') {
    if (contextReference) return `Su traslado ${contextReference} fue aceptado.`
    return 'Su traslado fue aceptado.'
  }

  if (decisionStatus === 'cancelado') {
    if (contextReference) return `Su traslado ${contextReference} fue cancelado.`
    return 'Su traslado fue cancelado.'
  }

  return String(reminder?.description || '').trim() || '-'
}

const normalizeTransferHistoryDescription = (value) =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()

const normalizeTransferHistoryTimestamp = (value) => {
  const raw = String(value || '').trim()
  if (!raw) return ''

  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) return raw
  return new Date(parsed).toISOString()
}

const areTransferHistoryTimestampsEquivalent = (firstValue, secondValue) => {
  const firstTimestamp = Date.parse(normalizeTransferHistoryTimestamp(firstValue))
  const secondTimestamp = Date.parse(normalizeTransferHistoryTimestamp(secondValue))

  if (Number.isFinite(firstTimestamp) && Number.isFinite(secondTimestamp)) {
    return Math.abs(firstTimestamp - secondTimestamp) <= 2000
  }

  return normalizeTransferHistoryTimestamp(firstValue) === normalizeTransferHistoryTimestamp(secondValue)
}

const areTransferHistoryActorsEquivalent = (firstEntry, secondEntry) => {
  const firstActorId = normalizeId(firstEntry?.actor?.id)
  const secondActorId = normalizeId(secondEntry?.actor?.id)
  if (!firstActorId || !secondActorId) return true
  return firstActorId === secondActorId
}

const areTransferHistoryDescriptionsEquivalent = (firstEntry, secondEntry) => {
  const firstDescription = normalizeTransferHistoryDescription(firstEntry?.description)
  const secondDescription = normalizeTransferHistoryDescription(secondEntry?.description)
  if (!firstDescription || !secondDescription) return true
  return firstDescription === secondDescription
}

const areTransferHistoryEntriesEquivalent = (firstEntry, secondEntry, { ignoreDescription = false } = {}) => {
  const sameStage = normalizeStateText(firstEntry?.stage) === normalizeStateText(secondEntry?.stage)
  if (!sameStage) return false
  if (!areTransferHistoryTimestampsEquivalent(firstEntry?.at, secondEntry?.at)) return false
  if (!areTransferHistoryActorsEquivalent(firstEntry, secondEntry)) return false
  if (!ignoreDescription && !areTransferHistoryDescriptionsEquivalent(firstEntry, secondEntry)) return false
  return true
}

const pickPreferredTransferHistoryEntry = (currentEntry, candidateEntry) => {
  const currentDescription = String(currentEntry?.description || '').trim()
  const candidateDescription = String(candidateEntry?.description || '').trim()
  const currentLabel = String(currentEntry?.label || '').trim()
  const candidateLabel = String(candidateEntry?.label || '').trim()
  const candidateActorId = normalizeId(candidateEntry?.actor?.id)
  const currentTimestamp = normalizeTransferHistoryTimestamp(currentEntry?.at)
  const candidateTimestamp = normalizeTransferHistoryTimestamp(candidateEntry?.at)

  return {
    ...(currentEntry || {}),
    ...(candidateEntry || {}),
    description: candidateDescription || currentDescription,
    label: candidateLabel || currentLabel,
    actor: candidateActorId ? candidateEntry?.actor : currentEntry?.actor,
    at: candidateTimestamp || currentTimestamp,
  }
}

const hasEquivalentTransferHistoryEntry = (entries, candidateEntry, options = {}) =>
  (Array.isArray(entries) ? entries : []).some((entry) =>
    areTransferHistoryEntriesEquivalent(entry, candidateEntry, options)
  )

const collapseTransferHistoryDuplicates = (entries) => {
  const collapsed = []

  ;(Array.isArray(entries) ? entries : []).forEach((entry) => {
    const duplicateIndex = collapsed.findIndex((existingEntry) =>
      areTransferHistoryEntriesEquivalent(existingEntry, entry)
    )

    if (duplicateIndex >= 0) {
      collapsed[duplicateIndex] = pickPreferredTransferHistoryEntry(collapsed[duplicateIndex], entry)
      return
    }

    collapsed.push(entry)
  })

  return [...collapsed].sort((a, b) =>
    String(a?.at || '').localeCompare(String(b?.at || ''))
  )
}

const mergeTransferHistoryEntriesBySignature = (...sources) => {
  const bySignature = new Map()

  sources.forEach((source) => {
    ;(Array.isArray(source) ? source : []).forEach((entry) => {
      const actorId = normalizeId(entry?.actor?.id)
      const signature = [
        String(entry?.stage || '').trim(),
        normalizeTransferHistoryTimestamp(entry?.at),
        actorId,
        normalizeTransferHistoryDescription(entry?.description),
      ].join('|')
      if (!signature.replace(/\|/g, '')) return
      bySignature.set(signature, entry)
    })
  })

  return collapseTransferHistoryDuplicates(
    Array.from(bySignature.values()).sort((a, b) =>
      String(a?.at || '').localeCompare(String(b?.at || ''))
    )
  )
}

const getReminderRawTransferHistory = (reminder) => (
  Array.isArray(reminder?.transferHistory)
    ? reminder.transferHistory
    : Array.isArray(reminder?.history)
      ? reminder.history
      : []
)

// Aceptacion parcial: el backend deja en el historial "... fue aceptada
// parcialmente. Rechazados: A x1 (motivo); B x2 (motivo)". Devuelve cuantos
// productos se rechazaron (0 si se envio todo).
const countTransferRechazados = (reminder) => {
  const evento = getReminderRawTransferHistory(reminder).find((entry) => (
    /aceptada parcialmente/i.test(String(entry?.description || ''))
  ))
  if (!evento) return 0
  const lista = String(evento.description).split(/Rechazados:\s*/i)[1] || ''
  return lista.split('; ').filter((item) => item.trim()).length
}

const mergeTransferHistoryForContext = (reminders, contextType, contextId) => {
  const normalizedContextType = normalizeReminderContextType(contextType)
  const normalizedContextId = normalizeId(contextId)
  if (normalizedContextType !== 'solicitud_traslado' || !normalizedContextId) return []

  const explicitHistories = []
  const fallbackHistories = []
  ;(Array.isArray(reminders) ? reminders : []).forEach((reminder) => {
    if (normalizeReminderContextType(reminder?.context?.type) !== normalizedContextType) return
    if (normalizeId(reminder?.context?.id) !== normalizedContextId) return

    const rawHistory = getReminderRawTransferHistory(reminder)
    if (rawHistory.length) {
      explicitHistories.push(getTransferReminderHistory({
        ...reminder,
        transferHistory: rawHistory,
      }))
      return
    }

    fallbackHistories.push(getTransferReminderHistory(reminder))
  })

  if (explicitHistories.length) {
    return mergeTransferHistoryEntriesBySignature(...explicitHistories)
  }

  return mergeTransferHistoryEntriesBySignature(...fallbackHistories)
}

const normalizeReminderContextType = (value) =>
  String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')

const emitRejectedTransferEditingState = (solicitudId, active) => {
  if (typeof window === 'undefined') return
  const normalizedSolicitudId = normalizeId(solicitudId)
  if (!normalizedSolicitudId) return

  window.dispatchEvent(
    new CustomEvent(REJECTED_TRANSFER_EDITING_EVENT, {
      detail: {
        solicitudId: normalizedSolicitudId,
        active: Boolean(active),
      },
    })
  )
}

// Avance guardado en el servidor (context.en_progreso, calculado por el backend).
const hasRandomInspectionDraft = (reminder) => Boolean(reminder?.context?.en_progreso)

const normalizeStateText = (value) =>
  String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()

const TRANSFER_PROGRESS_STAGE_RANK = {
  pendiente: 0,
  aceptada: 1,
  enviado: 2,
  recibido: 3,
}

const normalizeTransferProgressStage = (value) => {
  const normalized = normalizeStateText(value)
  if (!normalized) return 'pendiente'
  if (normalized.includes('recib') || normalized.includes('llego')) {
    return 'recibido'
  }
  if (normalized.includes('envi') || normalized.includes('traslado') || normalized.includes('transito')) {
    return 'enviado'
  }
  if (normalized.includes('acept')) return 'aceptada'
  return 'pendiente'
}

const getTransferProgressStageLabel = (stage) => {
  const normalizedStage = normalizeTransferProgressStage(stage)
  if (normalizedStage === 'recibido') {
    return 'Llego'
  }
  if (normalizedStage === 'enviado') return 'Enviado'
  if (normalizedStage === 'aceptada') return 'Aceptada'
  return 'Pendiente'
}

const getTransferHistoryStageLabel = (stage) => {
  const normalized = normalizeStateText(stage)
  if (normalized === 'pendiente') return 'Traslado creado'
  if (normalized === 'aceptada') return 'Traslado aceptado'
  if (normalized === 'rechazada') return 'Traslado rechazado'
  if (normalized === 'cancelado') return 'Traslado cancelado'
  if (normalized === 'enviado') return 'Traslado enviado'
  if (normalized === 'recibido') return 'Traslado recibido'
  if (normalized === 'completo') return 'Traslado recibido completo'
  if (normalized === 'incompleto') return 'Traslado recibido incompleto'
  return String(stage || 'Evento').trim() || 'Evento'
}

const getTransferHistoryDisplayLabel = (entry, previousEntries = []) => {
  const normalized = normalizeStateText(entry?.stage)
  if (normalized === 'pendiente') {
    const comesFromCorrection = previousEntries.some((previousEntry) => {
      const previousStage = normalizeStateText(previousEntry?.stage)
      return previousStage === 'rechazada' || previousStage === 'cancelado'
    })

    if (comesFromCorrection) return 'Traslado corregido'
  }

  return String(entry?.label || '').trim() || getTransferHistoryStageLabel(entry?.stage)
}

const getTransferHistoryVisualStatus = (stage, customLabel = '') => {
  const normalized = normalizeStateText(stage)
  const label = String(customLabel || '').trim() || getTransferHistoryStageLabel(stage)

  if (normalized === 'aceptada') {
    return { label, className: 'accepted' }
  }
  if (normalized === 'rechazada') {
    return { label, className: 'rejected' }
  }
  if (normalized === 'cancelado') {
    return { label, className: 'cancelled' }
  }
  if (normalized === 'enviado') {
    return { label, className: 'sent' }
  }
  if (normalized === 'incompleto') {
    return { label, className: 'issue' }
  }
  if (normalized === 'completo' || normalized === 'recibido') {
    return { label, className: 'arrived' }
  }

  return { label, className: 'pending' }
}

const extractTransferHistoryRejectionReason = (entry) => {
  const normalizedStage = normalizeStateText(entry?.stage)
  if (normalizedStage !== 'rechazada') return ''

  const explicitReason = String(entry?.reason || entry?.motivo || '').trim()
  if (explicitReason) return explicitReason

  const description = String(entry?.description || '').trim()
  if (!description) return ''

  const reasonMatch = description.match(/motivo:\s*(.+)$/i)
  return String(reasonMatch?.[1] || '').trim()
}

const buildInferredDecisionHistoryEntry = (reminder) => {
  const decisionStatus = normalizeStateText(reminder?.decision?.status)
  if (!['aceptada', 'rechazada', 'cancelado'].includes(decisionStatus)) return null
 
  const at = normalizeTransferHistoryTimestamp(reminder?.decision?.at)
  if (!at) return null

  const actor = sanitizeRecipient(reminder?.decision?.by)
  const description = buildTransferResponseDescription(reminder, decisionStatus)

  return {
    stage: decisionStatus,
    label: '',
    description,
    at,
    actor,
  }
}

const getTransferVisualDecisionStatus = ({
  decisionStatus,
  latestTransferStage,
  receiptOutcome = '',
}) => {
  if (receiptOutcome === 'completo' || receiptOutcome === 'incompleto') {
    return 'recibido'
  }
  const normalizedStage = normalizeTransferProgressStage(latestTransferStage)
  if (normalizedStage === 'recibido') return 'recibido'
  if (normalizedStage === 'enviado') return 'enviado'
  if (normalizedStage === 'aceptada') return 'aceptada'
  return decisionStatus
}

const getTransferVisualStatus = (baseStatus, visualDecisionStatus) => {
  if (visualDecisionStatus === 'recibido') {
    return {
      label: 'Cumplido',
      className: 'arrived',
      canMarkSeen: false,
    }
  }
  if (visualDecisionStatus === 'enviado') {
    return {
      label: 'Enviado',
      className: 'sent',
      canMarkSeen: false,
    }
  }
  if (visualDecisionStatus === 'aceptada') {
    return {
      label: 'Aceptada',
      className: 'accepted',
      canMarkSeen: false,
    }
  }
  if (visualDecisionStatus === 'rechazada') {
    return {
      label: 'Rechazada',
      className: 'rejected',
      canMarkSeen: false,
    }
  }
  if (visualDecisionStatus === 'cancelado') {
    return {
      label: 'Cancelado',
      className: 'cancelled',
      canMarkSeen: false,
    }
  }
  return baseStatus
}

const extractTransferDocumentNumber = (value) => {
  const match = String(value || '').match(/#([A-Za-z0-9._-]+)/)
  return match ? String(match[1] || '').trim() : ''
}

const getTimelineReminderContextTitle = (reminder) => {
  const contextType = normalizeReminderContextType(reminder?.context?.type)
  if (isTransferIssueReminder(reminder) || contextType === 'solicitud_traslado') {
    return getTransferContextPresentation(reminder).title
  }
  return formatReminderContext(reminder)
}

const getTimelineReminderContextReference = (reminder) => {
  const contextType = normalizeReminderContextType(reminder?.context?.type)
  if (isTransferIssueReminder(reminder) || contextType === 'solicitud_traslado') {
    return getTransferContextPresentation(reminder).reference
  }
  if (contextType === 'solicitud_web') {
    return String(reminder?.context?.label || '').trim()
  }
  return ''
}

const getTimelineReminderSummary = ({
  reminder,
  isTransferIssue,
  isTransferContextReminder,
  isSpecialReminder,
  visualDecisionStatus,
  displayStatus,
}) => {
  if (isTransferIssue) {
    const normalizedDescription = normalizeStateText(reminder?.description)
    if (normalizedDescription.includes('resuelto')) return 'Resuelto.'
    if (normalizedDescription.includes('perdido')) return 'Marcado como perdido.'
    return displayStatus?.label === 'Cumplido' ? 'Resuelto.' : 'Pendiente por resolver.'
  }

  if (isTransferContextReminder && !isSpecialReminder) {
    // Envio parcial: se dice en la tarjeta cuantos productos se rechazaron.
    const rechazados = countTransferRechazados(reminder)
    const parcial = rechazados > 0 ? ` · parcial (${rechazados} rechazado${rechazados !== 1 ? 's' : ''})` : ''
    if (visualDecisionStatus === 'recibido') return `Recibido${parcial}.`
    if (visualDecisionStatus === 'enviado') return `En camino${parcial}.`
    if (visualDecisionStatus === 'aceptada') return rechazados > 0 ? `Aceptado${parcial}.` : 'Aceptado.'
    if (visualDecisionStatus === 'rechazada') return 'Rechazado.'
    if (visualDecisionStatus === 'cancelado') return 'Cancelado.'
  }

  if (isTransferContextReminder && isSpecialReminder) {
    return 'Pendiente de decisión.'
  }

  return String(reminder?.description || '').trim() || '-'
}

const parseNumber = (value) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

const resolveTransferEstadoLabel = (rawEstadoLabel, rawEstado) => {
  const estadoLabel = String(rawEstadoLabel || '').trim()
  if (estadoLabel) return estadoLabel

  const estado = String(rawEstado || '').trim().toLowerCase()
  if (estado === 'cancelada' || estado === 'rechazada') return 'Rechazada'
  if (estado === 'aprobada' || estado === 'aceptada') return 'Solicitud aceptada'
  if (estado === 'pendiente') return 'Solicitud pendiente'
  return 'Solicitud pendiente'
}

const mapTransferRowToEntradaPreview = (row) => {
  const solicitudId = String(row?.solicitud_traslado_id || '').trim()
  const isSolicitudTraslado = Boolean(row?.es_solicitud_traslado)
  const rowId = normalizeId(row?.id)
  const movimientoEntradaId = normalizeId(row?.movimiento_entrada_id) || (!isSolicitudTraslado ? rowId : '')
  const detalles = (Array.isArray(row?.detalles) ? row.detalles : []).map((detalle) => {
    const cantidad = parseNumber(detalle?.cantidad)
    const valor = parseNumber(detalle?.valor)
    const valorTotalRaw = Number(detalle?.valor_total)
    const valorTotal = Number.isFinite(valorTotalRaw) ? valorTotalRaw : cantidad * valor
    return {
      id: detalle?.id,
      producto_id: detalle?.producto_id,
      producto_codigo: String(detalle?.producto_codigo || '').trim(),
      producto_nombre: String(detalle?.producto_nombre || '').trim(),
      cantidad,
      valor,
      valor_total: valorTotal,
    }
  })

  const totalRaw = Number(row?.total)
  const total = Number.isFinite(totalRaw)
    ? totalRaw
    : detalles.reduce((acc, detalle) => acc + parseNumber(detalle?.valor_total), 0)

  return {
    id: row?.id || (solicitudId ? `solicitud-${solicitudId}` : undefined),
    no_documento: String(row?.no_documento || '').trim(),
    fecha: row?.fecha || '',
    sucursal_nombre: String(row?.sucursal_nombre || '').trim() || '-',
    sub_tipo_nombre: String(row?.sub_tipo_nombre || '').trim() || 'Traslado (Solicitud)',
    estado_nombre: String(row?.estado_nombre || '').trim() || 'Solicitud pendiente',
    sucursal_objetivo_nombre: String(row?.sucursal_objetivo_nombre || '').trim() || '-',
    funcional: false,
    funcional_label: '-',
    total,
    es_solicitud_traslado: isSolicitudTraslado,
    solicitud_traslado_id: solicitudId || null,
    sucursal_id: row?.sucursal_id || '',
    sucursal_solicitante_id: row?.sucursal_solicitante_id || '',
    sucursal_proveedora_id: row?.sucursal_proveedora_id || '',
    descripcion: String(row?.descripcion || '').trim(),
    motivo_rechazo: String(row?.motivo_rechazo || '').trim(),
    urgente: Boolean(row?.urgente),
    detalles,
    movimiento_salida_id: row?.movimiento_salida_id ?? null,
    movimiento_entrada_id: movimientoEntradaId || null,
  }
}

const mapTransferDetailToEntradaPreview = (detail) => {
  const solicitudId = String(detail?.id || '').trim()
  const detalles = (Array.isArray(detail?.detalles) ? detail.detalles : []).map((detalle) => {
    const cantidad = parseNumber(detalle?.cantidad)
    const valor = parseNumber(detalle?.valor)
    const valorTotal = cantidad * valor
    return {
      id: detalle?.id,
      producto_id: detalle?.producto_id,
      producto_codigo: String(detalle?.producto_codigo || '').trim(),
      producto_nombre: String(detalle?.producto_nombre || '').trim(),
      cantidad,
      valor,
      valor_total: valorTotal,
    }
  })

  return {
    id: solicitudId ? `solicitud-${solicitudId}` : undefined,
    no_documento: String(detail?.no_documento || '').trim(),
    fecha: detail?.fecha || '',
    sucursal_nombre: String(detail?.sucursal_solicitante || '').trim() || '-',
    sub_tipo_nombre: 'Traslado (Solicitud)',
    estado_nombre: resolveTransferEstadoLabel(detail?.estado_label, detail?.estado),
    sucursal_objetivo_nombre: String(detail?.sucursal_proveedora || '').trim() || '-',
    funcional: false,
    funcional_label: '-',
    total: detalles.reduce((acc, detalle) => acc + parseNumber(detalle?.valor_total), 0),
    es_solicitud_traslado: true,
    solicitud_traslado_id: solicitudId || null,
    sucursal_solicitante_id: detail?.sucursal_solicitante_id || '',
    sucursal_proveedora_id: detail?.sucursal_proveedora_id || '',
    descripcion: String(detail?.descripcion || '').trim(),
    motivo_rechazo: String(detail?.motivo_rechazo || '').trim(),
    urgente: Boolean(detail?.urgente),
    detalles,
    movimiento_salida_id: detail?.movimiento_salida_id ?? null,
    movimiento_entrada_id: detail?.movimiento_entrada_id ?? null,
  }
}

const parseDateKey = (value) => {
  const raw = String(value || '').trim()
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return null

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(year, month - 1, day)
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return null
  }
  return parsed
}

const formatDateKey = (value) => {
  const date = value instanceof Date ? value : parseDateKey(value)
  if (!date || Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const normalizeWorkingDateKey = (value) => {
  const parsed = parseDateKey(value)
  if (!parsed || Number.isNaN(parsed.getTime())) return ''
  if (parsed.getDay() !== 0) return formatDateKey(parsed)

  const shifted = new Date(parsed)
  shifted.setDate(shifted.getDate() + 1)
  return formatDateKey(shifted)
}

const getTodayDateKey = () => formatDateKey(new Date())
const getTodayWorkingDateKey = () => normalizeWorkingDateKey(getTodayDateKey()) || getTodayDateKey()

const addDaysToDateKey = (value, delta) => {
  const parsed = parseDateKey(value) || new Date()
  const shifted = new Date(parsed)
  shifted.setDate(shifted.getDate() + Number(delta || 0))
  return formatDateKey(shifted)
}

const getWeekStartDate = (value) => {
  const parsed = parseDateKey(value) || new Date()
  const start = new Date(parsed)
  const day = start.getDay()
  const diffToMonday = (day + 6) % 7
  start.setDate(start.getDate() - diffToMonday)
  return start
}

const formatWeekRangeLabel = (startDate, endDate) => {
  if (!(startDate instanceof Date) || Number.isNaN(startDate.getTime())) return ''
  if (!(endDate instanceof Date) || Number.isNaN(endDate.getTime())) return ''

  return `${formatDate(startDate)} - ${formatDate(endDate)}`
}

const formatTimelineDayName = (dateKey) => {
  const parsed = parseDateKey(dateKey)
  if (!parsed) return '-'
  const label = new Intl.DateTimeFormat('es-CO', { weekday: 'long' }).format(parsed)
  const clean = label.replace('.', '')
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

// Version corta (3 letras) para las celdas angostas de la semana en pantallas
// chicas -- el nombre completo ("MIERCOLES", "VIERNES") no entra en esas
// celdas y se desborda encima de la celda vecina.
const formatTimelineDayNameShort = (dateKey) => {
  const parsed = parseDateKey(dateKey)
  if (!parsed) return '-'
  const label = new Intl.DateTimeFormat('es-CO', { weekday: 'short' }).format(parsed)
  const clean = label.replace('.', '')
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

const formatTimelineDayDate = (dateKey) => {
  const parsed = parseDateKey(dateKey)
  if (!parsed) return '-'
  return formatDate(parsed, '-')
}

const formatTimelineDayDateShort = (dateKey) => {
  const parsed = parseDateKey(dateKey)
  if (!parsed) return '-'
  const day = String(parsed.getDate()).padStart(2, '0')
  const month = String(parsed.getMonth() + 1).padStart(2, '0')
  return `${day}/${month}`
}

const formatTimelineFullDate = (dateKey) => {
  const parsed = parseDateKey(dateKey)
  if (!parsed) return 'Fecha no disponible'
  const weekdayLabel = new Intl.DateTimeFormat('es-CO', { weekday: 'long' }).format(parsed).replace('.', '')
  return `${weekdayLabel}, ${formatDate(parsed, 'Fecha no disponible')}`
}

const getReminderDateTimeTimestamp = (reminder) => {
  const dateKey = formatDateKey(reminder?.date)
  if (!dateKey) return Number.NaN

  const rawTime = String(reminder?.time || '').trim()
  const timestamp = Date.parse(`${dateKey}T${rawTime || '00:00'}:00`)
  if (Number.isFinite(timestamp)) return timestamp

  const fallback = Date.parse(`${dateKey}T00:00:00`)
  return Number.isFinite(fallback) ? fallback : Number.NaN
}

const formatReminderTimeLabel = (reminder) => {
  const timestamp = getReminderDateTimeTimestamp(reminder)
  if (!Number.isFinite(timestamp)) return String(reminder?.time || 'Sin hora')
  return new Intl.DateTimeFormat('es-CO', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(timestamp))
}

const formatTransferIssueValue = (value, fallback = '-') => {
  const normalized = String(value || '').trim()
  if (!normalized) return fallback

  return normalized
    .split(/[_\s]+/g)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1).toLowerCase())
    .join(' ')
}


const INSPECTION_LIVE_WINDOW_MS = 5 * 60 * 1000

// Estado de cada usuario en el resumen de inspecciones: termino (✓), esta
// contando (◔ con su avance), todavia no empieza pero aun es el dia en que se
// creo (punto amarillo) o ya paso ese dia sin hacerla (✗).
const getInspectionUserStatus = (u, reminderDate) => {
  if (u?.completada) return { key: 'done', icon: '✓', label: '' }
  if (u?.disculpada) return { key: 'done', icon: '✓', label: 'Dejado pasar' }
  if (u?.en_curso) {
    const total = Number(u?.total_items || 0)
    const contados = Number(u?.contados || 0)
    const lastActivity = Date.parse(u?.ultima_actividad || '')
    // Guardo el conteo hace poco: esta contando en este momento (punto en vivo).
    const live = Number.isFinite(lastActivity) && Date.now() - lastActivity < INSPECTION_LIVE_WINDOW_MS
    return { key: 'counting', icon: '◔', label: total ? `Contando ${contados} de ${total}` : 'Contando', live }
  }
  const dateKey = formatDateKey(reminderDate)
  if (!dateKey || dateKey >= getTodayDateKey()) {
    return { key: 'waiting', icon: <span className="recordatorios-popup__inspection-waiting-dot" aria-label="Aún no la hace (es hoy)" />, label: '' }
  }
  return { key: 'pending', icon: '✗', label: '' }
}

function RecordatoriosPopup({
  open,
  onClose,
  token,
  currentUser,
  currentUserName,
  currentUserIds,
  currentReceiveBranchIds,
  reminders,
  allReminders,
  onMarkReminderSeen,
  darkMode,
  onError,
  onApplyRemindersUpdate,
  focusReminderId,
  onFocusReminderHandled,
  onTransferDecisionAccepted,
  onOpenTransferRequestInEntradas,
  onOpenTransferRequestInTransit,
  onOpenTransferRequestInSalidas,
  onOpenRandomInspection,
  onOpenTransferIssuesSection,
  onOpenUserInspectionConfig,
  onOpenSolicitudCliente,
  onOpenSolicitudWeb,
}) {
  const { shouldRender, isClosing } = useModalAnimation(open)
  const [activeDecisionReminderId, setActiveDecisionReminderId] = useState('')
  const [decisionDetail, setDecisionDetail] = useState(null)
  // Aviso informativo de salidas a cliente / provincia (una vez por pedido).
  const [tipoEnvioAvisado, setTipoEnvioAvisado] = useState(() => new Set())
  const [decisionLoading, setDecisionLoading] = useState(false)
  const [decisionSubmitting, setDecisionSubmitting] = useState(false)
  const [decisionSubmittingAction, setDecisionSubmittingAction] = useState('')
  const [decisionError, setDecisionError] = useState('')
  const [verificandoDetalleId, setVerificandoDetalleId] = useState('')
  const [noEnviarModal, setNoEnviarModal] = useState(null)
  const [noEnviarError, setNoEnviarError] = useState('')
  const [conteoError, setConteoError] = useState('')
  const [ubicacionesHover, setUbicacionesHover] = useState(null)
  const [ubicacionesHoverPos, setUbicacionesHoverPos] = useState(null)
  const ubicacionesHoverCardRef = useRef(null)
  const ubicacionesHoverTimerRef = useRef(null)
  const ubicacionesCacheRef = useRef({})
  const ubicacionesPointerRef = useRef('mouse')
  const [rejectionReason, setRejectionReason] = useState('')
  const [isRejectReasonModalOpen, setIsRejectReasonModalOpen] = useState(false)
  const [rejectReasonError, setRejectReasonError] = useState('')
  const [isEditingSolicitud, setIsEditingSolicitud] = useState(false)
  const [editDetalles, setEditDetalles] = useState([])
  const [editSubmitting, setEditSubmitting] = useState(false)
  const [editError, setEditError] = useState('')
  const [selectedTimelineDate, setSelectedTimelineDate] = useState(() => getTodayWorkingDateKey())
  const [openingTransferReminderId, setOpeningTransferReminderId] = useState('')
  const [openingInspectionReminderId, setOpeningInspectionReminderId] = useState('')
  const [discusingUserId, setDiscusingUserId] = useState('')
  const [highlightedReminderId, setHighlightedReminderId] = useState('')
  const [pendingScrollReminderId, setPendingScrollReminderId] = useState('')
  const [transferLifecycleBySolicitudId, setTransferLifecycleBySolicitudId] = useState({})
  const [activeDetailReminderId, setActiveDetailReminderId] = useState('')
  const [activeDetailSolicitud, setActiveDetailSolicitud] = useState(null)
  const [activeDetailSolicitudLoading, setActiveDetailSolicitudLoading] = useState(false)
  const [activeDetailIssues, setActiveDetailIssues] = useState([])
  const [activeDetailIssuesLoading, setActiveDetailIssuesLoading] = useState(false)
  const [activeDetailIssuesError, setActiveDetailIssuesError] = useState('')
  const transferLifecycleInFlightRef = useRef(new Set())
  const activeDetailSolicitudCacheRef = useRef(new Map())
  const activeDetailIssuesCacheRef = useRef(new Map())
  const reminderItemRefs = useRef(new Map())
  const [solicitudClienteEstados, setSolicitudClienteEstados] = useState({})

  useEffect(() => {
    if (!open || !token) return
    const ids = [...new Set(
      (Array.isArray(reminders) ? reminders : [])
        .filter((r) => normalizeReminderContextType(r?.context?.type) === 'solicitud')
        .map((r) => normalizeId(r?.context?.id))
        .filter(Boolean)
    )]
    if (!ids.length) return
    Promise.all(
      ids.map((id) =>
        authFetch(`${API_URL}/solicitudes/solicitudes/${id}/`, {}, token)
          .then((res) => res.json().catch(() => null))
          .then((data) => (data?.id ? { id: String(data.id), estado: String(data.estado || '') } : null))
          .catch(() => null)
      )
    ).then((results) => {
      const map = {}
      results.filter(Boolean).forEach(({ id, estado }) => { map[id] = estado })
      setSolicitudClienteEstados(map)
    })
  }, [open, reminders, token])

  const notifyError = useCallback(
    (message) => {
      if (!message) return
      onError?.(message)
    },
    [onError]
  )

  const currentUserIdSet = useMemo(
    () => new Set((Array.isArray(currentUserIds) ? currentUserIds : []).map(normalizeId).filter(Boolean)),
    [currentUserIds]
  )

  const currentReceiveBranchIdSet = useMemo(
    () => new Set((Array.isArray(currentReceiveBranchIds) ? currentReceiveBranchIds : []).map(normalizeId).filter(Boolean)),
    [currentReceiveBranchIds]
  )

  const currentPrimaryUserId = useMemo(() => {
    const values = Array.from(currentUserIdSet)
    return values[0] || ''
  }, [currentUserIdSet])

  const reminderStatusSource = useMemo(() => {
    const all = Array.isArray(allReminders) && allReminders.length ? allReminders : []
    const local = Array.isArray(reminders) ? reminders : []
    if (!all.length) return local
    if (!local.length) return all
    const map = new Map(all.map((r) => [normalizeId(r?.id), r]).filter(([id]) => id))
    local.forEach((r) => { const id = normalizeId(r?.id); if (id) map.set(id, r) })
    return [...map.values()]
  }, [allReminders, reminders])

  const resolvedTransferIssuesBySolicitudId = useMemo(() => {
    const source = Array.isArray(reminderStatusSource) ? reminderStatusSource : []
    const bySolicitudId = new Map()

    source.forEach((reminder) => {
      if (!isTransferIssueReminder(reminder)) return

      const solicitudId = normalizeId(reminder?.context?.id)
      if (!solicitudId) return

      const timestamp = Number.isFinite(getReminderDateTimeTimestamp(reminder))
        ? getReminderDateTimeTimestamp(reminder)
        : Date.parse(String(reminder?.createdAt || '').trim()) || 0
      const description = String(reminder?.description || '').toLowerCase()
      const isResolved = (
        reminderCompletedByIds(reminder).length > 0 ||
        description.includes('resuelto') ||
        description.includes('resueltos') ||
        description.includes('perdido')
      )

      const previous = bySolicitudId.get(solicitudId)
      if (!previous || timestamp >= previous.timestamp) {
        bySolicitudId.set(solicitudId, { resolved: isResolved, timestamp })
      }
    })

    return bySolicitudId
  }, [reminderStatusSource])

  const issueReminderBySolicitudId = useMemo(() => {
    const map = new Map()
    ;(Array.isArray(reminders) ? reminders : []).forEach((reminder) => {
      if (!isTransferIssueReminder(reminder)) return
      const solicitudId = normalizeId(reminder?.context?.id)
      if (!solicitudId) return
      const existing = map.get(solicitudId)
      const ts = getReminderDateTimeTimestamp(reminder) || 0
      const existingTs = existing ? (getReminderDateTimeTimestamp(existing) || 0) : -1
      if (!existing || ts >= existingTs) map.set(solicitudId, reminder)
    })
    return map
  }, [reminders])

  const creatorRecipientId = currentPrimaryUserId || extractUserId(currentUser)
  const creatorRecipientName = currentUserName || formatCurrentUserName(currentUser)

  const activeDecisionReminder = useMemo(() => {
    const normalizedId = normalizeId(activeDecisionReminderId)
    if (!normalizedId) return null
    return (Array.isArray(reminders) ? reminders : []).find(
      (reminder) => normalizeId(reminder?.id) === normalizedId
    ) || null
  }, [activeDecisionReminderId, reminders])

  const normalizedSelectedTimelineDate = useMemo(
    () => normalizeWorkingDateKey(selectedTimelineDate) || getTodayWorkingDateKey(),
    [selectedTimelineDate]
  )

  const remindersByDate = useMemo(() => {
    const grouped = new Map()
    ;(Array.isArray(reminders) ? reminders : []).forEach((reminder) => {
      const dateKey = formatDateKey(reminder?.date)
      if (!dateKey) return
      if (!grouped.has(dateKey)) grouped.set(dateKey, [])
      grouped.get(dateKey).push(reminder)
    })

    grouped.forEach((dayReminders, dateKey) => {
      const mainTransferSolicitudIds = new Set(
        dayReminders
          .filter((r) => !isTransferIssueReminder(r) && normalizeReminderContextType(r?.context?.type) === 'solicitud_traslado')
          .map((r) => normalizeId(r?.context?.id))
          .filter(Boolean)
      )
      const filtered = dayReminders.filter((r) => {
        if (!isTransferIssueReminder(r)) return true
        const sid = normalizeId(r?.context?.id)
        return !sid || !mainTransferSolicitudIds.has(sid)
      })
      grouped.set(
        dateKey,
        [...filtered].sort((a, b) => {
          const timestampA = getReminderDateTimeTimestamp(a)
          const timestampB = getReminderDateTimeTimestamp(b)

          if (Number.isFinite(timestampA) && Number.isFinite(timestampB)) {
            return timestampB - timestampA
          }
          if (Number.isFinite(timestampA)) return -1
          if (Number.isFinite(timestampB)) return 1

          const createdAtA = Date.parse(String(a?.createdAt || ''))
          const createdAtB = Date.parse(String(b?.createdAt || ''))
          if (Number.isFinite(createdAtA) && Number.isFinite(createdAtB)) {
            return createdAtB - createdAtA
          }
          if (Number.isFinite(createdAtA)) return -1
          if (Number.isFinite(createdAtB)) return 1

          return String(b?.id || '').localeCompare(String(a?.id || ''))
        })
      )
    })

    return grouped
  }, [reminders])

  const selectedDayReminders = useMemo(
    () => remindersByDate.get(normalizedSelectedTimelineDate) || [],
    [remindersByDate, normalizedSelectedTimelineDate]
  )

  const transferLatestProgressBySolicitudId = useMemo(() => {
    const stageRank = TRANSFER_PROGRESS_STAGE_RANK
    const map = {}
    ;(Array.isArray(reminders) ? reminders : []).forEach((reminder) => {
      if (normalizeReminderContextType(reminder?.context?.type) !== 'solicitud_traslado') return

      const solicitudId = normalizeId(reminder?.context?.id)
      if (!solicitudId) return

      const receiptOutcome = getTransferReceiptOutcome(reminder)
      const decisionStatus = getReminderDecisionStatus(reminder)
      const stage = receiptOutcome
        ? 'recibido'
        : (
          decisionStatus === 'enviado'
            ? 'enviado'
            : (
              decisionStatus === 'aceptada'
                ? 'aceptada'
                : 'pendiente'
            )
        )
      const rank = stageRank[stage] ?? 0
      const timestamp = getReminderDateTimeTimestamp(reminder)
      const safeTimestamp = Number.isFinite(timestamp) ? timestamp : 0
      const reminderId = normalizeId(reminder?.id)
      const reminderDateKey = formatDateKey(reminder?.date) || ''

      const current = map[solicitudId]
      if (!current || rank > current.rank || (rank === current.rank && safeTimestamp >= current.timestamp)) {
        map[solicitudId] = {
          stage,
          rank,
          receiptOutcome: receiptOutcome || '',
          timestamp: safeTimestamp,
          reminderId,
          dateKey: reminderDateKey,
        }
      }
    })
    return map
  }, [reminders])

  const getTimelineDaySeverityForReminder = useCallback((reminder) => {
    if (isGarantiaResultReminder(reminder)) return 'default'
    // Un traslado rechazado/cancelado sella completedBy con TODOS los
    // destinatarios apenas se resuelve (para que no siga inflando la bola de
    // pendientes), sin que nadie lo haya abierto todavia -- pero el dia
    // seguia pintandose rojo/amarillo para siempre porque esta funcion nunca
    // revisaba ese sello. Si el usuario actual ya quedo marcado ahi, el
    // recordatorio ya no necesita su atencion: no debe seguir marcando el
    // dia/flecha, aunque la tarjeta en si (dentro del dia) siga mostrando
    // "Rechazada" para conservar el historial.
    if (reminderCompletedByIds(reminder).some((id) => currentUserIdSet.has(id))) {
      return 'default'
    }
    const baseStatus = buildReminderStatusForUser(reminder, currentUserIdSet)
    const isTransferIssue = isTransferIssueReminder(reminder)
    const isTransferContextReminder =
      normalizeReminderContextType(reminder?.context?.type) === 'solicitud_traslado'
    const decisionStatus = getReminderDecisionStatus(reminder)
    const transferReceiptOutcome = getTransferReceiptOutcome(reminder)
    // Solo los recordatorios de traslados toman la etapa del traslado: antes
    // una revision de inventario con el mismo numero que un traslado ya
    // recibido salia como "Ya realizaste el conteo".
    const solicitudId = (
      isTransferContextReminder || isTransferIssue || isSpecialTransferDecisionReminder(reminder)
    )
      ? normalizeId(reminder?.context?.id)
      : ''
    const transferLifecycle = transferLifecycleBySolicitudId?.[solicitudId] || null
    const latestTransferProgress = solicitudId
      ? (transferLatestProgressBySolicitudId?.[solicitudId] || null)
      : null
    const latestTransferReceiptOutcome = String(
      latestTransferProgress?.receiptOutcome || ''
    ).trim()
    const latestTransferStageFromReminders = normalizeTransferProgressStage(
      latestTransferProgress?.stage
    )
    const latestTransferStageFromLifecycle = normalizeTransferProgressStage(transferLifecycle?.stage || '')
    const latestTransferStage = (() => {
      const reminderRank = TRANSFER_PROGRESS_STAGE_RANK[latestTransferStageFromReminders] ?? 0
      const lifecycleRank = TRANSFER_PROGRESS_STAGE_RANK[latestTransferStageFromLifecycle] ?? 0
      return lifecycleRank > reminderRank
        ? latestTransferStageFromLifecycle
        : latestTransferStageFromReminders
    })()
    const visualDecisionStatus = getTransferVisualDecisionStatus({
      decisionStatus,
      latestTransferStage,
      receiptOutcome: transferReceiptOutcome,
    })
    const status = getTransferVisualStatus(baseStatus, visualDecisionStatus)
    const issueResolution = solicitudId
      ? resolvedTransferIssuesBySolicitudId.get(solicitudId)
      : null
    const isIssueResolved = Boolean(issueResolution?.resolved)
    const isReminderOwnedByCurrentUser = isReminderCreatedByCurrentUser(
      reminder,
      currentUserIdSet,
      currentUserName
    )
    const displayStatus = (() => {
      if (visualDecisionStatus === 'recibido') {
        const outcomeForLabel = latestTransferReceiptOutcome || transferReceiptOutcome
        if (isTransferIssue) {
          return isIssueResolved
            ? { ...status, label: 'Cumplido', className: 'arrived' }
            : { ...status, label: 'Pendiente', className: 'pending' }
        }
        if (outcomeForLabel === 'incompleto' && !isIssueResolved) {
          return { ...status, label: 'Entregada con novedades', className: 'issue' }
        }
        if (isReminderOwnedByCurrentUser) {
          return { ...status, label: 'Cumplido', className: 'arrived' }
        }
        return { ...status, label: 'Recibida', className: 'arrived' }
      }
      return status
    })()
    const isPendingInspectionAlert = (
      status.className === 'pending' &&
      (
        isRandomInspectionDailyReminder(reminder) ||
        isRandomInspectionVerifyReminder(reminder)
      )
    )
    const isInspectionInProgress = isPendingInspectionAlert && hasRandomInspectionDraft(reminder)
    // El resumen del admin pendiente solo espera a los revisores: amarillo.
    const isPendingAdminSummary = (
      status.className === 'pending' && isRandomInspectionAdminSummaryReminder(reminder)
    )

    if (
      displayStatus.className === 'rejected' ||
      displayStatus.className === 'issue' ||
      (isPendingInspectionAlert && !isInspectionInProgress)
    ) {
      return 'critical'
    }

    if (isInspectionInProgress || isPendingAdminSummary) {
      return 'warning'
    }

    if (
      isTransferContextReminder &&
      visualDecisionStatus === 'rechazada' &&
      !isReminderOwnedByCurrentUser
    ) {
      return 'critical'
    }

    if (
      isTransferContextReminder &&
      Boolean(reminder?.context?.urgente) &&
      visualDecisionStatus !== 'recibido' &&
      visualDecisionStatus !== 'completo' &&
      visualDecisionStatus !== 'incompleto'
    ) {
      return 'critical'
    }

    // Cualquier otro recordatorio que se muestre con la etiqueta amarilla
    // "Pendiente" (traslados por decidir, etc.) tambien marca el dia/flecha,
    // igual que ya pasa con los rojos -- solo en amarillo en vez de rojo.
    if (displayStatus.className === 'pending') {
      return 'warning'
    }

    return 'default'
  }, [
    currentUserIdSet,
    currentUserName,
    resolvedTransferIssuesBySolicitudId,
    transferLifecycleBySolicitudId,
    transferLatestProgressBySolicitudId,
  ])

  const handleJumpToLatestTransferReminder = useCallback((reminder) => {
    const solicitudId = normalizeId(reminder?.context?.id)
    if (!solicitudId) return false

    const latestProgress = transferLatestProgressBySolicitudId?.[solicitudId] || null
    const targetReminderId = normalizeId(latestProgress?.reminderId)
    const fallbackReminderId = normalizeId(reminder?.id)
    const reminderIdToFocus = targetReminderId || fallbackReminderId
    if (!reminderIdToFocus) return false

    const targetDateKey = formatDateKey(latestProgress?.dateKey || reminder?.date)
    if (targetDateKey && targetDateKey !== normalizedSelectedTimelineDate) {
      setSelectedTimelineDate(targetDateKey)
    }
    setPendingScrollReminderId(reminderIdToFocus)
    setHighlightedReminderId(reminderIdToFocus)
    return reminderIdToFocus === fallbackReminderId
  }, [normalizedSelectedTimelineDate, transferLatestProgressBySolicitudId])

  useEffect(() => {
    const targetReminderId = normalizeId(pendingScrollReminderId)
    if (!targetReminderId) return undefined

    const targetElement = reminderItemRefs.current.get(targetReminderId)
    if (!targetElement) return undefined

    targetElement.scrollIntoView({
      behavior: 'auto',
      block: 'center',
      inline: 'nearest',
    })
    setPendingScrollReminderId('')

    const clearTimer = setTimeout(() => {
      setHighlightedReminderId((previous) => (previous === targetReminderId ? '' : previous))
    }, 2600)

    return () => {
      clearTimeout(clearTimer)
    }
  }, [pendingScrollReminderId, selectedDayReminders])

  const timelineWeekDays = useMemo(() => {
    const start = getWeekStartDate(normalizedSelectedTimelineDate)

    return Array.from({ length: 6 }, (_, offset) => {
      const date = new Date(start)
      date.setDate(start.getDate() + offset)
      const dateKey = formatDateKey(date)
      const dayReminders = remindersByDate.get(dateKey) || []
      const count = dayReminders.length
      const daySeverities = dayReminders.map(getTimelineDaySeverityForReminder)
      const severity = daySeverities.includes('critical')
        ? 'critical'
        : daySeverities.includes('warning')
          ? 'warning'
          : 'default'
      return {
        dateKey,
        count,
        severity,
        dayName: formatTimelineDayName(dateKey),
        dayNameShort: formatTimelineDayNameShort(dateKey),
        dayDate: formatTimelineDayDate(dateKey),
        dayDateShort: formatTimelineDayDateShort(dateKey),
      }
    })
  }, [getTimelineDaySeverityForReminder, normalizedSelectedTimelineDate, remindersByDate])

  const prevWeekHasCritical = useMemo(() => {
    const start = getWeekStartDate(normalizedSelectedTimelineDate)
    return Array.from({ length: 6 }, (_, offset) => {
      const date = new Date(start)
      date.setDate(start.getDate() - 7 + offset)
      const dateKey = formatDateKey(date)
      const dayReminders = remindersByDate.get(dateKey) || []
      return dayReminders.some((reminder) => getTimelineDaySeverityForReminder(reminder) === 'critical')
    }).some(Boolean)
  }, [getTimelineDaySeverityForReminder, normalizedSelectedTimelineDate, remindersByDate])

  const prevWeekHasWarning = useMemo(() => {
    const start = getWeekStartDate(normalizedSelectedTimelineDate)
    return Array.from({ length: 6 }, (_, offset) => {
      const date = new Date(start)
      date.setDate(start.getDate() - 7 + offset)
      const dateKey = formatDateKey(date)
      const dayReminders = remindersByDate.get(dateKey) || []
      return dayReminders.some((reminder) => getTimelineDaySeverityForReminder(reminder) === 'warning')
    }).some(Boolean)
  }, [getTimelineDaySeverityForReminder, normalizedSelectedTimelineDate, remindersByDate])

  const nextWeekHasCritical = useMemo(() => {
    const start = getWeekStartDate(normalizedSelectedTimelineDate)
    return Array.from({ length: 6 }, (_, offset) => {
      const date = new Date(start)
      date.setDate(start.getDate() + 7 + offset)
      const dateKey = formatDateKey(date)
      const dayReminders = remindersByDate.get(dateKey) || []
      return dayReminders.some((reminder) => getTimelineDaySeverityForReminder(reminder) === 'critical')
    }).some(Boolean)
  }, [getTimelineDaySeverityForReminder, normalizedSelectedTimelineDate, remindersByDate])

  const nextWeekHasWarning = useMemo(() => {
    const start = getWeekStartDate(normalizedSelectedTimelineDate)
    return Array.from({ length: 6 }, (_, offset) => {
      const date = new Date(start)
      date.setDate(start.getDate() + 7 + offset)
      const dateKey = formatDateKey(date)
      const dayReminders = remindersByDate.get(dateKey) || []
      return dayReminders.some((reminder) => getTimelineDaySeverityForReminder(reminder) === 'warning')
    }).some(Boolean)
  }, [getTimelineDaySeverityForReminder, normalizedSelectedTimelineDate, remindersByDate])

  const timelineWeekRangeLabel = useMemo(() => {
    const first = timelineWeekDays[0]?.dateKey
    const last = timelineWeekDays[timelineWeekDays.length - 1]?.dateKey
    if (!first || !last) return ''
    return formatWeekRangeLabel(parseDateKey(first), parseDateKey(last))
  }, [timelineWeekDays])

  const selectedTimelineFullDateLabel = useMemo(
    () => formatTimelineFullDate(normalizedSelectedTimelineDate),
    [normalizedSelectedTimelineDate]
  )

  const activeDetailReminder = useMemo(() => {
    const nId = normalizeId(activeDetailReminderId)
    if (!nId) return null
    const source = Array.isArray(reminders) ? reminders : []
    const selectedReminder = source.find((r) => normalizeId(r?.id) === nId) || null
    if (!selectedReminder) return null

    if (isTransferIssueReminder(selectedReminder)) return selectedReminder

    const contextType = normalizeReminderContextType(selectedReminder?.context?.type)
    const contextId = normalizeId(selectedReminder?.context?.id)
    if (contextType !== 'solicitud_traslado' || !contextId) return selectedReminder

    const matchingReminders = source.filter((reminder) =>
      normalizeReminderContextType(reminder?.context?.type) === contextType &&
      normalizeId(reminder?.context?.id) === contextId
    )
    if (matchingReminders.length <= 1) return selectedReminder

    const mergedReminders = matchingReminders.reduce(
      (currentList, reminder) => upsertTransferReminder(currentList, reminder),
      []
    )
    return mergedReminders[0] || selectedReminder
  }, [activeDetailReminderId, reminders])

  const activeDetailIsTransferIssue = useMemo(
    () => isTransferIssueReminder(activeDetailReminder),
    [activeDetailReminder]
  )

  const activeDetailIsTransferContext = useMemo(
    () => (
      !activeDetailIsTransferIssue &&
      normalizeReminderContextType(activeDetailReminder?.context?.type) === 'solicitud_traslado'
    ),
    [activeDetailIsTransferIssue, activeDetailReminder]
  )

  const activeDetailSolicitudId = useMemo(
    () => normalizeId(activeDetailReminder?.context?.id),
    [activeDetailReminder]
  )

  const activeDetailReminderStatus = useMemo(() => {
    if (!activeDetailReminder) return null
    const baseStatus = buildReminderStatusForUser(activeDetailReminder, currentUserIdSet)
    if (!activeDetailIsTransferContext) return baseStatus

    const solicitudId = normalizeId(activeDetailReminder?.context?.id)
    const issueResolution = solicitudId ? resolvedTransferIssuesBySolicitudId.get(solicitudId) : null
    const isIssueResolved = Boolean(issueResolution?.resolved)
    const transferLifecycle = solicitudId ? transferLifecycleBySolicitudId?.[solicitudId] || null : null
    const latestProgressFromReminders = solicitudId
      ? transferLatestProgressBySolicitudId?.[solicitudId] || null
      : null
    const latestStageFromReminders = normalizeTransferProgressStage(latestProgressFromReminders?.stage || '')
    const latestStageFromLifecycle = normalizeTransferProgressStage(transferLifecycle?.stage || '')
    const latestStage = (() => {
      const rRank = TRANSFER_PROGRESS_STAGE_RANK[latestStageFromReminders] ?? 0
      const lRank = TRANSFER_PROGRESS_STAGE_RANK[latestStageFromLifecycle] ?? 0
      return lRank > rRank ? latestStageFromLifecycle : latestStageFromReminders
    })()
    const visualDecisionStatus = getTransferVisualDecisionStatus({
      decisionStatus: getReminderDecisionStatus(activeDetailReminder),
      latestTransferStage: latestStage,
      receiptOutcome: getTransferReceiptOutcome(activeDetailReminder),
    })
    const outcomeForLabel = String(
      latestProgressFromReminders?.receiptOutcome || getTransferReceiptOutcome(activeDetailReminder) || ''
    ).trim()
    const vs = getTransferVisualStatus(baseStatus, visualDecisionStatus)
    if (visualDecisionStatus === 'recibido') {
      if (outcomeForLabel === 'incompleto' && !isIssueResolved) {
        return { label: 'Entregada con novedades', className: 'issue', canMarkSeen: false }
      }

      if (!isReminderCreatedByCurrentUser(activeDetailReminder, currentUserIdSet, currentUserName)) {
        return { ...vs, label: 'Recibida', className: 'arrived' }
      }
    }
    return vs
  }, [
    activeDetailIsTransferContext,
    activeDetailReminder,
    currentUserIdSet,
    currentUserName,
    resolvedTransferIssuesBySolicitudId,
    transferLifecycleBySolicitudId,
    transferLatestProgressBySolicitudId,
  ])

  const activeDetailReminderDescription = useMemo(() => {
    if (!activeDetailReminder) return '-'
    const solicitudId = normalizeId(activeDetailReminder?.context?.id)
    const transferLifecycle = solicitudId ? transferLifecycleBySolicitudId?.[solicitudId] || null : null
    const decisionStatus = getTransferVisualDecisionStatus({
      decisionStatus: getReminderDecisionStatus(activeDetailReminder),
      latestTransferStage: transferLifecycle?.stage || '',
      receiptOutcome: getTransferReceiptOutcome(activeDetailReminder),
    })
    const isTransferContext = activeDetailIsTransferContext
    const isSpecial = isSpecialTransferDecisionReminder(activeDetailReminder)
    if (isTransferContext && !isSpecial) {
      return buildTransferResponseDescription(activeDetailReminder, decisionStatus)
    }
    return String(activeDetailReminder?.description || '').trim() || '-'
  }, [activeDetailIsTransferContext, activeDetailReminder, transferLifecycleBySolicitudId])

  const activeDetailReminderRecipients = useMemo(() => {
    if (!activeDetailReminder) return []
    const creatorId = activeDetailReminder?.creator?.id
    return (Array.isArray(activeDetailReminder?.recipients) ? activeDetailReminder.recipients : [])
      .filter((recipient) => !creatorId || String(recipient?.id) !== String(creatorId))
      .map((recipient) => String(recipient?.name || '').trim())
      .filter(Boolean)
  }, [activeDetailReminder])

  const activeDetailIssueRows = useMemo(
    () => (Array.isArray(activeDetailIssues) ? activeDetailIssues : []).map((issue, index) => {
      const issueId = normalizeId(issue?.id)
      const productId = normalizeId(issue?.producto_id)
      return {
        id: issueId || `${activeDetailSolicitudId}-${productId || index}`,
        productoCodigo: String(issue?.producto_codigo || '').trim() || '-',
        productoNombre: String(issue?.producto_nombre || '').trim() || 'Producto sin descripción',
        cantidadFaltante: Number.parseInt(String(issue?.cantidad_faltante || 0), 10) || 0,
        estadoLabel: formatTransferIssueValue(issue?.estado, 'Pendiente'),
      }
    }),
    [activeDetailIssues, activeDetailSolicitudId]
  )

  const activeDetailTransferHistory = useMemo(() => {
    if (!activeDetailReminder || !activeDetailIsTransferContext) return []
    const contextType = normalizeReminderContextType(activeDetailReminder?.context?.type)
    const contextId = normalizeId(activeDetailReminder?.context?.id)
    const reminderHistory = mergeTransferHistoryForContext(reminders, contextType, contextId)
    const hasCachedBackendHistory = Array.isArray(activeDetailSolicitud?.historial_transfer) && activeDetailSolicitud.historial_transfer.length > 0
    if (activeDetailIsTransferContext && activeDetailSolicitudLoading && !hasCachedBackendHistory && !reminderHistory.length) {
      return []
    }
    const backendHistory = getTransferReminderHistory({
      transferHistory: Array.isArray(activeDetailSolicitud?.historial_transfer)
        ? activeDetailSolicitud.historial_transfer
        : [],
      context: activeDetailReminder?.context || null,
      description: activeDetailReminder?.description || '',
      decision: activeDetailReminder?.decision || {},
      creator: activeDetailReminder?.creator || null,
      createdAt: activeDetailReminder?.createdAt || '',
      date: activeDetailReminder?.date || '',
      time: activeDetailReminder?.time || '',
    })
    const mergedHistory = backendHistory.length
      ? mergeTransferHistoryEntriesBySignature(backendHistory)
      : mergeTransferHistoryEntriesBySignature(reminderHistory)
    const inferredDecisionEntry = mergedHistory.length
      ? null
      : buildInferredDecisionHistoryEntry(activeDetailReminder)
    const historyWithDecisionEntry = (() => {
      if (!inferredDecisionEntry) return mergedHistory

      if (hasEquivalentTransferHistoryEntry(mergedHistory, inferredDecisionEntry)) return mergedHistory

      return collapseTransferHistoryDuplicates([...mergedHistory, inferredDecisionEntry]).sort((a, b) =>
        String(a?.at || '').localeCompare(String(b?.at || ''))
      )
    })()
    const initialCreationEntry = String(activeDetailReminder?.createdAt || '').trim()
      ? {
        stage: 'pendiente',
        label: '',
        description: '',
        at: String(activeDetailReminder.createdAt).trim(),
        actor: sanitizeRecipient(activeDetailReminder?.creator),
      }
      : null
    const shouldInjectInitialCreationEntry = (
      initialCreationEntry &&
      isSpecialTransferDecisionReminder(activeDetailReminder)
    )
    const hasInitialCreationEntry = shouldInjectInitialCreationEntry
      ? hasEquivalentTransferHistoryEntry(historyWithDecisionEntry, initialCreationEntry, {
        ignoreDescription: true,
      })
      : true
    const historyWithInitialCreation = shouldInjectInitialCreationEntry && !hasInitialCreationEntry
      ? [
          initialCreationEntry,
          ...historyWithDecisionEntry,
        ].sort((a, b) => String(a?.at || '').localeCompare(String(b?.at || '')))
      : historyWithDecisionEntry
    const labeledHistory = historyWithInitialCreation.map((entry, index) => ({
      ...entry,
      displayLabel: getTransferHistoryDisplayLabel(entry, historyWithInitialCreation.slice(0, index)),
    }))

    const timelineItems = labeledHistory.map((entry, index) => {
      const displayLabel = String(entry?.displayLabel || '').trim() || getTransferHistoryStageLabel(entry?.stage)
      const historyStatus = getTransferHistoryVisualStatus(entry?.stage, displayLabel)
      const rejectionReason = extractTransferHistoryRejectionReason(entry)

      return {
        id: `actual-${String(entry?.stage || 'stage').trim()}-${String(entry?.at || index).trim()}`,
        label: historyStatus.label,
        className: historyStatus.className,
        actorName: String(entry?.actor?.name || '').trim(),
        detailText: rejectionReason ? `Motivo: ${rejectionReason}` : '',
        timestamp: String(entry?.at || '').trim(),
        isPlaceholder: false,
      }
    })

    const solicitudIdForIssue = normalizeId(activeDetailReminder?.context?.id)
    const issueReminder = solicitudIdForIssue ? issueReminderBySolicitudId.get(solicitudIdForIssue) || null : null
    if (issueReminder) {
      const issueDesc = String(issueReminder?.description || '').toLowerCase()
      const issueResolved = (
        reminderCompletedByIds(issueReminder).length > 0 ||
        issueDesc.includes('resuelto') ||
        issueDesc.includes('perdido')
      )
      const issueTs = (() => {
        const ts = getReminderDateTimeTimestamp(issueReminder)
        if (Number.isFinite(ts)) return new Date(ts).toISOString()
        return String(issueReminder?.createdAt || issueReminder?.date || '').trim()
      })()
      const issueActorName = String(
        issueReminder?.decision?.by?.name ||
        issueReminder?.creator?.name ||
        ''
      ).trim()
      timelineItems.push({
        id: `issue-${solicitudIdForIssue}`,
        label: issueResolved ? 'Novedad resuelta' : 'Novedad pendiente',
        className: issueResolved ? 'arrived' : 'issue',
        actorName: issueActorName,
        detailText: '',
        timestamp: issueTs,
        isPlaceholder: false,
      })
    }

    return [...timelineItems].reverse()
  }, [activeDetailIsTransferContext, activeDetailReminder, activeDetailSolicitud, activeDetailSolicitudLoading, issueReminderBySolicitudId, reminders])

  // Al tocar un dia en rojo o amarillo, lleva directo al recordatorio que le
  // da ese color (el rojo gana si hay de los dos).
  const handleSelectTimelineDay = useCallback((day) => {
    setSelectedTimelineDate(day.dateKey)
    if (day.severity !== 'critical' && day.severity !== 'warning') return
    const targetReminder = (remindersByDate.get(day.dateKey) || []).find(
      (reminder) => getTimelineDaySeverityForReminder(reminder) === day.severity
    )
    const targetReminderId = normalizeId(targetReminder?.id)
    if (!targetReminderId) return
    setPendingScrollReminderId(targetReminderId)
    setHighlightedReminderId(targetReminderId)
  }, [getTimelineDaySeverityForReminder, remindersByDate])

  const shiftTimelineDay = useCallback((offset) => {
    setSelectedTimelineDate((current) => normalizeWorkingDateKey(addDaysToDateKey(current, offset)))
  }, [])

  const closeDecisionPanel = useCallback(() => {
    setTipoEnvioAvisado(new Set())
    setActiveDecisionReminderId('')
    setDecisionDetail(null)
    setDecisionLoading(false)
    setDecisionSubmitting(false)
    setDecisionError('')
    setRejectionReason('')
    setIsRejectReasonModalOpen(false)
    setRejectReasonError('')
    setIsEditingSolicitud(false)
    setEditDetalles([])
    setEditSubmitting(false)
    setEditError('')
    setNoEnviarModal(null)
    setNoEnviarError('')
    setUbicacionesHover(null)
    ubicacionesCacheRef.current = {}
  }, [])

  const loadDecisionDetail = useCallback(
    async (reminder) => {
      const contextId = normalizeId(reminder?.context?.id)
      if (!contextId || !token) {
        setDecisionDetail(null)
        return
      }

      setDecisionLoading(true)
      setDecisionError('')
      try {
        let url
        let errorMsg
        if (isGarantiaApprovalReminder(reminder)) {
          url = `${API_URL}/movimientos/movimiento_inventario/${encodeURIComponent(contextId)}/`
          errorMsg = 'No se pudo cargar el detalle de la garantia.'
        } else {
          url = `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(contextId)}/`
          errorMsg = 'No se pudo cargar la solicitud de traslado.'
        }
        const response = await authFetch(url, {}, token)
        const data = await response.json().catch(() => ({}))
        if (!response.ok) {
          const detail = String(data?.detail || '').trim() || errorMsg
          throw new Error(detail)
        }
        setDecisionDetail(data)
      } catch (error) {
        const message = error?.message || 'No se pudo cargar el detalle.'
        setDecisionError(message)
      } finally {
        setDecisionLoading(false)
      }
    },
    [token]
  )

  const openDecisionPanel = useCallback(
    (reminder) => {
      const reminderId = normalizeId(reminder?.id)
      if (!reminderId) return
      setActiveDecisionReminderId(reminderId)
      setDecisionDetail(null)
      setDecisionError('')
      setRejectionReason('')
      setIsRejectReasonModalOpen(false)
      setRejectReasonError('')
      setIsEditingSolicitud(false)
      setEditDetalles([])
      setEditError('')
      loadDecisionDetail(reminder)
    },
    [loadDecisionDetail]
  )

  useEffect(() => {
    if (!open) {
      closeDecisionPanel()
      setOpeningTransferReminderId('')
      setHighlightedReminderId('')
      setPendingScrollReminderId('')
      setTransferLifecycleBySolicitudId({})
      setActiveDetailReminderId('')
      setActiveDetailSolicitud(null)
      setActiveDetailSolicitudLoading(false)
      setActiveDetailIssues([])
      setActiveDetailIssuesLoading(false)
      setActiveDetailIssuesError('')
      activeDetailSolicitudCacheRef.current = new Map()
      activeDetailIssuesCacheRef.current = new Map()
      transferLifecycleInFlightRef.current = new Set()
      reminderItemRefs.current = new Map()
      return
    }
    const defaults = getNowDateParts()
    setSelectedTimelineDate(defaults.date)
    setOpeningTransferReminderId('')
    setHighlightedReminderId('')
    setPendingScrollReminderId('')
    setActiveDetailReminderId('')
    setActiveDetailSolicitud(null)
    setActiveDetailSolicitudLoading(false)
    setActiveDetailIssues([])
    setActiveDetailIssuesLoading(false)
    setActiveDetailIssuesError('')
    closeDecisionPanel()
  }, [open, currentPrimaryUserId, closeDecisionPanel])

  useEffect(() => {
    if (!open) return undefined

    const handleEscape = (event) => {
      if (event.key !== 'Escape') return
      if (activeDecisionReminderId) {
        if (isRejectReasonModalOpen) {
          setIsRejectReasonModalOpen(false)
          setRejectReasonError('')
          return
        }
        closeDecisionPanel()
        return
      }
      onClose?.()
    }

    window.addEventListener('keydown', handleEscape)
    return () => window.removeEventListener('keydown', handleEscape)
  }, [open, onClose, activeDecisionReminderId, closeDecisionPanel, isRejectReasonModalOpen])

  useEffect(() => {
    if (!open) return
    const targetReminderId = normalizeId(focusReminderId)
    if (!targetReminderId) return

    const reminder = (Array.isArray(reminders) ? reminders : []).find(
      (item) => normalizeId(item?.id) === targetReminderId
    )
    const reminderDateKey = formatDateKey(reminder?.date)
    if (reminderDateKey) {
      setSelectedTimelineDate(normalizeWorkingDateKey(reminderDateKey) || reminderDateKey)
    }
    if (reminder && (isSpecialTransferDecisionReminder(reminder) || isGarantiaApprovalReminder(reminder))) {
      openDecisionPanel(reminder)
    }
    onFocusReminderHandled?.()
  }, [focusReminderId, onFocusReminderHandled, open, openDecisionPanel, reminders])

  const handleTransferDecision = async (decisionType) => {
    const reminder = activeDecisionReminder
    const solicitudId = normalizeId(reminder?.context?.id)
    if (!solicitudId || !token) {
      setDecisionError('No se pudo resolver la solicitud del recordatorio.')
      return false
    }

    const decision = String(decisionType || '').trim().toLowerCase()
    if (decision === 'rechazar' && !String(rejectionReason || '').trim()) {
      setRejectReasonError('Debes escribir un motivo de rechazo.')
      return false
    }

    setDecisionSubmitting(true)
    setDecisionSubmittingAction(decision)
    setDecisionError('')
    setRejectReasonError('')

    try {
      const payload =
        decision === 'rechazar'
          ? { decision: 'rechazar', motivo: String(rejectionReason || '').trim() }
          : { decision: 'aceptar' }

      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(solicitudId)}/decision/`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const detail = String(data?.detail || data?.motivo || '').trim() || 'No se pudo registrar la decisión.'
        throw new Error(detail)
      }

      // Aceptar con todos los productos rechazados rechaza la solicitud.
      const resolvedDecision = data?.decision === 'rechazada' || decision === 'rechazar' ? 'rechazada' : 'aceptada'
      const resolutionDate = new Date().toISOString()
      const context = reminder?.context || null
      const rejectionReasonValue = String(
        (decision === 'rechazar' ? rejectionReason : data?.solicitud?.motivo_rechazo) || ''
      ).trim()
      const creatorRecipient = sanitizeRecipient(reminder?.creator)
      const nowParts = getNowDateParts()
      const requesterLabel = String(reminder?.context?.label || `Solicitud de traslado #${solicitudId}`).trim()
      const requesterReference = requesterLabel.replace(/^solicitud de traslado\s*/i, '').trim()
      const fallbackReference = solicitudId ? `#${solicitudId}` : ''
      const transferReference = requesterReference || fallbackReference
      const resolvedDescription = resolvedDecision === 'rechazada'
        ? (
          transferReference
            ? `Su solicitud de traslado ${transferReference} fue rechazada. Motivo: ${rejectionReasonValue}`
            : `Su solicitud de traslado fue rechazada. Motivo: ${rejectionReasonValue}`
        )
        : (
          transferReference
            ? `Su solicitud de traslado ${transferReference} fue aceptada.`
            : 'Su solicitud de traslado fue aceptada.'
        )

      if (token) {
        const remoteReminders = await fetchRemindersFromBackend(token)
        onApplyRemindersUpdate?.(remoteReminders)
      } else {
        onApplyRemindersUpdate?.((prev) => {
          const currentList = Array.isArray(prev) ? prev : []
          const currentReminder = currentList.find((item) => isReminderForContext(item, context)) || reminder

          return upsertTransferReminder(currentList, {
            id: normalizeId(currentReminder?.id) || createReminderId(),
            date: nowParts.date,
            time: nowParts.time,
            description: resolvedDescription,
            creator: currentReminder?.creator || {
              id: creatorRecipientId,
              name: creatorRecipientName,
            },
            recipients: creatorRecipient?.id
              ? [
                ...(Array.isArray(currentReminder?.recipients) ? currentReminder.recipients : []),
                creatorRecipient,
              ]
              : (Array.isArray(currentReminder?.recipients) ? currentReminder.recipients : []),
            context: reminder?.context || null,
            kind: 'recordatorio_general',
            createdAt: currentReminder?.createdAt || resolutionDate,
            decision: {
              ...(currentReminder?.decision || {}),
              status: resolvedDecision,
              reason: resolvedDecision === 'rechazada' ? rejectionReasonValue : '',
              by: sanitizeRecipient({ id: creatorRecipientId, name: creatorRecipientName }),
              at: resolutionDate,
              assignedRecipients: currentReminder?.decision?.assignedRecipients || [],
            },
            transferHistory: [
              ...getTransferReminderHistory(currentReminder),
              buildTransferHistoryEntry({
                stage: resolvedDecision,
                description: resolvedDescription,
                at: resolutionDate,
                actor: sanitizeRecipient({ id: creatorRecipientId, name: creatorRecipientName }),
              }),
            ],
            completedBy: [],
          })
        })
      }

      const responseSolicitud = data?.solicitud
      if (responseSolicitud) {
        setDecisionDetail(responseSolicitud)
      }
      if (resolvedDecision === 'aceptada') {
        onTransferDecisionAccepted?.({
          solicitudId: Number(solicitudId),
          solicitud: responseSolicitud || null,
          nextAction: data?.next_action || null,
        })
        closeDecisionPanel()
        onClose?.()
        return true
      }
      closeDecisionPanel()
      return true
    } catch (error) {
      const message = error?.message || 'No se pudo registrar la decisión.'
      setDecisionError(message)
      return false
    } finally {
      setDecisionSubmitting(false)
      setDecisionSubmittingAction('')
    }
  }

  const handleGarantiaDecision = async (decisionType) => {
    const reminder = activeDecisionReminder
    const movimientoId = normalizeId(reminder?.context?.id)
    if (!movimientoId || !token) {
      setDecisionError('No se pudo resolver el movimiento de garantia.')
      return false
    }

    const decision = String(decisionType || '').trim().toLowerCase()
    if (decision === 'rechazar' && !String(rejectionReason || '').trim()) {
      setRejectReasonError('Debes escribir un motivo de rechazo.')
      return false
    }

    setDecisionSubmitting(true)
    setDecisionSubmittingAction(decision)
    setDecisionError('')
    setRejectReasonError('')

    try {
      const endpoint = decision === 'rechazar'
        ? `${API_URL}/movimientos/movimiento_inventario/${encodeURIComponent(movimientoId)}/rechazar-garantia/`
        : `${API_URL}/movimientos/movimiento_inventario/${encodeURIComponent(movimientoId)}/aceptar-garantia/`

      const payload = decision === 'rechazar'
        ? { motivo: String(rejectionReason || '').trim() }
        : {}

      const response = await authFetch(endpoint, { method: 'POST', body: JSON.stringify(payload) }, token)
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const detail = String(data?.detail || '').trim() || 'No se pudo registrar la decision.'
        throw new Error(detail)
      }

      if (token) {
        const remoteReminders = await fetchRemindersFromBackend(token)
        onApplyRemindersUpdate?.(remoteReminders)
      }
      closeDecisionPanel()
      return true
    } catch (error) {
      const message = error?.message || 'No se pudo registrar la decision.'
      setDecisionError(message)
      return false
    } finally {
      setDecisionSubmitting(false)
      setDecisionSubmittingAction('')
    }
  }

  const activeDecisionStatus = getReminderDecisionStatus(activeDecisionReminder)
  const canSubmitDecision = activeDecisionStatus === 'pendiente'
  const activeDecisionIsGarantia = isGarantiaApprovalReminder(activeDecisionReminder)
  const isCurrentUserAdmin = Boolean(currentUser?.es_administrador)
  const decisionDetalles = (() => {
    const raw = Array.isArray(decisionDetail?.detalles) ? decisionDetail.detalles : []
    if (!activeDecisionIsGarantia) return raw
    return raw.map((d) => ({
      id: d.id,
      cantidad: d.cantidad,
      producto_nombre: String(d.producto || '').replace(/\s*\([^)]*\)\s*$/, '').trim(),
      producto_codigo: (String(d.producto || '').match(/\(([^)]+)\)$/) || [])[1] || '',
    }))
  })()

  // Cada producto queda "separado" (se envia) o "rechazado" (con su motivo).
  // Con alguno separado se acepta (parcialmente si hay rechazados); con todos
  // rechazados, la solicitud se rechaza con el motivo de cada uno.
  const detallesNoEnviadosCount = activeDecisionIsGarantia
    ? 0
    : decisionDetalles.filter((detalle) => Boolean(detalle?.no_enviar)).length
  const allDetallesResueltos =
    activeDecisionIsGarantia ||
    decisionDetalles.every((detalle) => Boolean(detalle?.verificado) || Boolean(detalle?.no_enviar))
  // Un producto con estrella (importante) rechazado: se rechaza
  // toda la solicitud, igual que si se rechazara todo.
  const importantesRechazados = activeDecisionIsGarantia
    ? []
    : decisionDetalles.filter((detalle) => Boolean(detalle?.no_enviar) && Boolean(detalle?.importante))
  const todosNoEnviados =
    !activeDecisionIsGarantia && decisionDetalles.length > 0 && (
      detallesNoEnviadosCount === decisionDetalles.length || importantesRechazados.length > 0
    )
  const canAcceptDecision = allDetallesResueltos && (activeDecisionIsGarantia || decisionDetalles.length > 0)
  const acceptBlockedReason = !allDetallesResueltos
    ? 'Marca cada producto como separado o como rechazado.'
    : undefined

  const saveDetalleEstado = async (detalle, estado, rechazo = null) => {
    const solicitudId = normalizeId(activeDecisionReminder?.context?.id)
    const detalleId = normalizeId(detalle?.id)
    if (!solicitudId || !detalleId || !token || decisionSubmitting) return false

    const previous = {
      verificado: Boolean(detalle?.verificado),
      no_enviar: Boolean(detalle?.no_enviar),
      motivo_no_envio: String(detalle?.motivo_no_envio || ''),
      motivo_no_envio_tipo: String(detalle?.motivo_no_envio_tipo || ''),
      conteo_no_envio: Array.isArray(detalle?.conteo_no_envio) ? detalle.conteo_no_envio : [],
    }
    setVerificandoDetalleId(detalleId)
    setDecisionError('')

    const applyValue = (value) => {
      setDecisionDetail((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          detalles: (Array.isArray(prev.detalles) ? prev.detalles : []).map((d) =>
            normalizeId(d.id) === detalleId ? { ...d, ...value } : d
          ),
        }
      })
    }

    // El separado se marca al instante; el rechazo espera al servidor, que
    // arma el texto del motivo.
    if (estado !== 'no_enviar') {
      applyValue({
        verificado: estado === 'separado',
        no_enviar: false,
        motivo_no_envio: '',
        motivo_no_envio_tipo: '',
        conteo_no_envio: [],
      })
    }
    try {
      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(solicitudId)}/detalles/${encodeURIComponent(detalleId)}/verificar/`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            estado,
            motivo_tipo: rechazo?.motivoTipo || '',
            motivo: rechazo?.nota || '',
            conteo: rechazo?.conteo || [],
          }),
        },
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(
          String(data?.detail || data?.motivo || data?.conteo || '').trim() || 'No se pudo actualizar el producto.'
        )
      }
      applyValue({
        verificado: Boolean(data?.verificado),
        no_enviar: Boolean(data?.no_enviar),
        motivo_no_envio: String(data?.motivo_no_envio || ''),
        motivo_no_envio_tipo: String(data?.motivo_no_envio_tipo || ''),
        conteo_no_envio: Array.isArray(data?.conteo_no_envio) ? data.conteo_no_envio : [],
      })
      return true
    } catch (error) {
      applyValue(previous)
      if (estado === 'no_enviar') {
        setNoEnviarError(error?.message || 'No se pudo rechazar el producto.')
      } else {
        setDecisionError(error?.message || 'No se pudo actualizar el producto.')
      }
      return false
    } finally {
      setVerificandoDetalleId('')
    }
  }

  const handleToggleDetalleVerificado = (detalle) => {
    saveDetalleEstado(detalle, detalle?.verificado ? '' : 'separado')
  }

  const conteoRowKey = () => `conteo-${Math.random().toString(36).slice(2)}`

  // "No tengo": quien rechaza cuenta a ciegas (sin ver las cantidades del
  // sistema) en las ubicaciones donde el sistema tiene el producto, y puede
  // agregar otras donde lo encontro.
  const loadNoTengoUbicaciones = async (detalle) => {
    const solicitudId = normalizeId(activeDecisionReminder?.context?.id)
    const detalleId = normalizeId(detalle?.id)
    if (!solicitudId || !detalleId || !token) return
    setNoEnviarModal((prev) => (prev ? { ...prev, ubicaciones: { loading: true } } : prev))
    try {
      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(solicitudId)}/detalles/${encodeURIComponent(detalleId)}/ubicaciones/?conteo=1`,
        {},
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(String(data?.detail || '').trim() || 'No se pudieron cargar las ubicaciones.')
      }
      setNoEnviarModal((prev) => {
        if (!prev || normalizeId(prev.detalle?.id) !== detalleId) return prev
        const guardado = Array.isArray(prev.detalle?.conteo_no_envio) ? prev.detalle.conteo_no_envio : []
        const guardadoPorUbicacion = new Map(
          guardado.map((entry) => [Number(entry?.subdivision_id), entry?.cantidad])
        )
        const delSistema = (Array.isArray(data?.ubicaciones) ? data.ubicaciones : []).map((ubicacion) => ({
          key: conteoRowKey(),
          subdivision_id: Number(ubicacion.subdivision_id),
          label: [ubicacion.bodega, ubicacion.division, ubicacion.subdivision].filter(Boolean).join(' / '),
          fija: true,
          cantidad: guardadoPorUbicacion.has(Number(ubicacion.subdivision_id))
            ? String(guardadoPorUbicacion.get(Number(ubicacion.subdivision_id)))
            : '',
        }))
        const idsSistema = new Set(delSistema.map((row) => row.subdivision_id))
        const opciones = Array.isArray(data?.ubicaciones_sucursal) ? data.ubicaciones_sucursal : []
        const agregadas = guardado
          .filter((entry) => !idsSistema.has(Number(entry?.subdivision_id)))
          .map((entry) => {
            const opcion = opciones.find((o) => Number(o.subdivision_id) === Number(entry.subdivision_id))
            return {
              key: conteoRowKey(),
              subdivision_id: Number(entry.subdivision_id),
              bodega_id: opcion?.bodega_id ?? '',
              division_id: opcion?.division_id ?? '',
              fija: false,
              cantidad: String(entry?.cantidad ?? ''),
            }
          })
        return {
          ...prev,
          ubicaciones: { data },
          conteo: prev.conteo.length ? prev.conteo : [...delSistema, ...agregadas],
        }
      })
    } catch (error) {
      setNoEnviarModal((prev) => (
        prev ? { ...prev, ubicaciones: { error: error?.message || 'No se pudieron cargar las ubicaciones.' } } : prev
      ))
    }
  }

  const openNoEnviarModal = (detalle) => {
    const motivoTipo = String(detalle?.motivo_no_envio_tipo || '')
    const motivoActual = String(detalle?.motivo_no_envio || '').trim()
    // La nota libre va despues del texto que arma el servidor ("... . nota").
    const nota = motivoTipo === 'otro'
      ? motivoActual
      : (motivoActual.match(/^(?:No tengo: hay \d+(?: \([^)]*\))?|Ya lo vendí \(por facturar\))\. (.*)$/s) || [])[1] || ''
    setNoEnviarError('')
    setNoEnviarModal({ detalle, motivoTipo, nota, conteo: [], ubicaciones: null })
    if (motivoTipo === 'no_tengo') loadNoTengoUbicaciones(detalle)
  }

  // "No tengo" abre de una vez el modal de conteo (como la revision de
  // inventario): cada ubicacion con su check y lo que se conto.
  const handleSelectMotivoRechazo = (motivoTipo) => {
    setNoEnviarError('')
    setConteoError('')
    setNoEnviarModal((prev) => (prev ? { ...prev, motivoTipo, contando: motivoTipo === 'no_tengo' } : prev))
    if (motivoTipo === 'no_tengo' && noEnviarModal && !noEnviarModal.ubicaciones) {
      loadNoTengoUbicaciones(noEnviarModal.detalle)
    }
  }

  const abrirConteo = () => {
    setConteoError('')
    setNoEnviarModal((prev) => (prev ? { ...prev, contando: true } : prev))
  }

  // Devuelve el problema del conteo, o '' si esta completo.
  const validarConteo = (modal) => {
    if (!modal?.ubicaciones?.data) return 'Espera a que carguen las ubicaciones para contar.'
    const filas = modal.conteo || []
    if (filas.some((row) => !/^\d+$/.test(String(row.cantidad).trim()))) {
      return 'Cuenta cada ubicación: escribe cuántas hay (0 si no hay ninguna).'
    }
    if (filas.some((row) => !row.subdivision_id)) return 'Escoge la ubicación de cada cantidad que agregaste.'
    return ''
  }

  const terminarConteo = () => {
    const problema = validarConteo(noEnviarModal)
    if (problema) {
      setConteoError(problema)
      return
    }
    setConteoError('')
    setNoEnviarError('')
    setNoEnviarModal((prev) => (prev ? { ...prev, contando: false } : prev))
  }

  // Cerrar el conteo sin terminarlo deja el motivo sin escoger si no hay
  // nada contado, para que no quede "No tengo" a medias.
  const cancelarConteo = () => {
    setConteoError('')
    setNoEnviarModal((prev) => {
      if (!prev) return prev
      const algoContado = (prev.conteo || []).some((row) => String(row.cantidad).trim() !== '')
      return { ...prev, contando: false, motivoTipo: algoContado ? prev.motivoTipo : '' }
    })
  }

  const agregarUbicacionConteo = () => {
    setNoEnviarModal((prev) => (
      prev
        ? { ...prev, conteo: [...prev.conteo, { key: conteoRowKey(), subdivision_id: 0, bodega_id: '', division_id: '', fija: false, cantidad: '' }] }
        : prev
    ))
  }

  const updateConteoRow = (key, changes) => {
    setNoEnviarModal((prev) => (
      prev ? { ...prev, conteo: prev.conteo.map((row) => (row.key === key ? { ...row, ...changes } : row)) } : prev
    ))
  }

  const handleToggleDetalleNoEnviar = (detalle) => {
    if (detalle?.no_enviar) {
      saveDetalleEstado(detalle, '')
      return
    }
    openNoEnviarModal(detalle)
  }

  const handleConfirmNoEnviar = async () => {
    if (!noEnviarModal) return
    const motivoTipo = String(noEnviarModal.motivoTipo || '')
    const nota = String(noEnviarModal.nota || '').trim()
    if (!motivoTipo) {
      setNoEnviarError('Escoge por qué rechazas este producto.')
      return
    }
    if (motivoTipo === 'otro' && !nota) {
      setNoEnviarError('Escribe por qué rechazas este producto.')
      return
    }
    let conteo = []
    if (motivoTipo === 'no_tengo') {
      const problema = validarConteo(noEnviarModal)
      if (problema) {
        setConteoError(problema)
        setNoEnviarModal((prev) => (prev ? { ...prev, contando: true } : prev))
        return
      }
      conteo = noEnviarModal.conteo.map((row) => ({ subdivision_id: row.subdivision_id, cantidad: Number(row.cantidad) }))
    }
    const saved = await saveDetalleEstado(noEnviarModal.detalle, 'no_enviar', { motivoTipo, nota, conteo })
    if (saved) {
      setNoEnviarModal(null)
      setNoEnviarError('')
    }
  }

  // "i" junto al codigo: tarjeta con todas las ubicaciones y cantidades del
  // producto en la sucursal proveedora. Con mouse sale al pasar por encima
  // (como las sugerencias del Excel de importaciones); en tablet, al tocarla.
  const showUbicacionesHover = (event, detalle, { immediate = false } = {}) => {
    const solicitudId = normalizeId(activeDecisionReminder?.context?.id)
    const detalleId = normalizeId(detalle?.id)
    if (!solicitudId || !detalleId || !token) return
    if (ubicacionesHoverTimerRef.current) clearTimeout(ubicacionesHoverTimerRef.current)
    const rect = event.currentTarget.getBoundingClientRect()
    const trigger = { detalleId, triggerTop: rect.top, triggerBottom: rect.bottom, triggerLeft: rect.left }
    const open = async () => {
      ubicacionesHoverTimerRef.current = null
      const cached = ubicacionesCacheRef.current[detalleId]
      if (cached) {
        setUbicacionesHover({ ...trigger, data: cached })
        return
      }
      setUbicacionesHover({ ...trigger, data: 'loading' })
      try {
        const response = await authFetch(
          `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(solicitudId)}/detalles/${encodeURIComponent(detalleId)}/ubicaciones/`,
          {},
          token
        )
        const data = response.ok ? await response.json() : null
        if (data) ubicacionesCacheRef.current[detalleId] = data
        setUbicacionesHover((prev) => (prev?.detalleId === detalleId ? { ...prev, data } : prev))
      } catch {
        setUbicacionesHover((prev) => (prev?.detalleId === detalleId ? { ...prev, data: null } : prev))
      }
    }
    if (immediate) open()
    else ubicacionesHoverTimerRef.current = setTimeout(open, 300)
  }

  const hideUbicacionesHover = useCallback(() => {
    if (ubicacionesHoverTimerRef.current) {
      clearTimeout(ubicacionesHoverTimerRef.current)
      ubicacionesHoverTimerRef.current = null
    }
    setUbicacionesHover(null)
    setUbicacionesHoverPos(null)
  }, [])

  useLayoutEffect(() => {
    if (!ubicacionesHover || !ubicacionesHoverCardRef.current) return
    const margin = 8
    const cardRect = ubicacionesHoverCardRef.current.getBoundingClientRect()
    const spaceBelow = window.innerHeight - ubicacionesHover.triggerBottom
    const spaceAbove = ubicacionesHover.triggerTop
    const top = cardRect.height + margin > spaceBelow && spaceAbove > spaceBelow
      ? Math.max(margin, ubicacionesHover.triggerTop - cardRect.height - 4)
      : ubicacionesHover.triggerBottom + 4
    const maxLeft = Math.max(margin, window.innerWidth - cardRect.width - margin)
    setUbicacionesHoverPos({ top, left: Math.min(Math.max(margin, ubicacionesHover.triggerLeft), maxLeft) })
  }, [ubicacionesHover])

  // Abierta con el dedo: se cierra al hacer scroll o al tocar en otro lado.
  useEffect(() => {
    if (!ubicacionesHover) return undefined
    const handlePointerDown = (event) => {
      if (event.target?.closest?.('.recordatorios-popup__decision-info')) return
      hideUbicacionesHover()
    }
    window.addEventListener('scroll', hideUbicacionesHover, true)
    window.addEventListener('pointerdown', handlePointerDown, true)
    return () => {
      window.removeEventListener('scroll', hideUbicacionesHover, true)
      window.removeEventListener('pointerdown', handlePointerDown, true)
    }
  }, [ubicacionesHover, hideUbicacionesHover])

  const handleRejectButtonClick = () => {
    if (!canSubmitDecision || decisionSubmitting || decisionLoading) return
    setDecisionError('')
    setRejectReasonError('')
    setIsRejectReasonModalOpen(true)
  }

  const handleCloseRejectReasonModal = () => {
    if (decisionSubmitting) return
    setRejectReasonError('')
    setIsRejectReasonModalOpen(false)
  }

  const handleConfirmRejectDecision = async () => {
    if (decisionSubmitting || decisionLoading) return
    const resolved = activeDecisionIsGarantia
      ? await handleGarantiaDecision('rechazar')
      : await handleTransferDecision('rechazar')
    if (resolved) {
      setIsRejectReasonModalOpen(false)
    }
  }

  const handleStartEditSolicitud = () => {
    if (!canSubmitDecision || activeDecisionIsGarantia || decisionSubmitting) return
    setEditDetalles(
      decisionDetalles.map((detalle) => ({
        id: detalle.id,
        producto_id: detalle.producto_id,
        producto_codigo: detalle.producto_codigo,
        producto_nombre: detalle.producto_nombre,
        cantidad: String(detalle.cantidad ?? ''),
        valor: detalle.valor ?? 0,
        importante: Boolean(detalle.importante),
      }))
    )
    setEditError('')
    setDecisionError('')
    setIsEditingSolicitud(true)
  }

  const handleCancelEditSolicitud = () => {
    if (editSubmitting) return
    setIsEditingSolicitud(false)
    setEditDetalles([])
    setEditError('')
  }

  const handleEditCantidadChange = (detalleId, value) => {
    const digitsOnly = value.replace(/[^\d]/g, '')
    setEditDetalles((prev) => prev.map((row) => (row.id === detalleId ? { ...row, cantidad: digitsOnly } : row)))
  }

  const handleRemoveEditDetalle = (detalleId) => {
    setEditDetalles((prev) => prev.filter((row) => row.id !== detalleId))
  }

  const handleSaveEditSolicitud = async () => {
    const solicitudId = normalizeId(activeDecisionReminder?.context?.id)
    if (!solicitudId || !token || editSubmitting) return

    if (!editDetalles.length) {
      setEditError('La solicitud debe tener al menos un producto.')
      return
    }
    if (editDetalles.some((row) => !(Number(row.cantidad) > 0))) {
      setEditError('Todos los productos deben tener una cantidad mayor a 0.')
      return
    }

    setEditSubmitting(true)
    setEditError('')
    try {
      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(solicitudId)}/`,
        {
          method: 'PUT',
          body: JSON.stringify({
            detalles: editDetalles.map((row) => ({
              producto_id: row.producto_id,
              cantidad: Number(row.cantidad) || 0,
              valor: row.valor ?? 0,
              importante: Boolean(row.importante),
            })),
          }),
        },
        token
      )
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const detail =
          String(data?.detail || data?.detalles || '').trim() || 'No se pudo actualizar la solicitud.'
        throw new Error(detail)
      }
      setDecisionDetail(data)
      setIsEditingSolicitud(false)
      setEditDetalles([])
    } catch (error) {
      setEditError(error?.message || 'No se pudo actualizar la solicitud.')
    } finally {
      setEditSubmitting(false)
    }
  }

  const fetchTransferPreviewFromEntradaTable = useCallback(
    async (reminder) => {
      if (!token) return null

      const solicitudId = normalizeId(reminder?.context?.id)
      const documentNumber = extractTransferDocumentNumber(reminder?.context?.label || reminder?.description)
      const params = new URLSearchParams()
      params.set('tipo', 'entrada')
      params.set('subtipo', 'traslado')
      params.set('page', '1')
      params.set('page_size', '100')
      if (documentNumber) {
        params.set('search', documentNumber)
      } else if (solicitudId) {
        params.set('search', solicitudId)
      }

      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/tabla/?${params.toString()}`,
        {},
        token
      )
      if (!response.ok) return null

      const data = await response.json().catch(() => ({}))
      const rows = Array.isArray(data) ? data : Array.isArray(data?.results) ? data.results : []
      if (!rows.length) return null

      const normalizedDocument = String(documentNumber || '').trim().toLowerCase()
      const findBySolicitudId = (row) => normalizeId(row?.solicitud_traslado_id) === solicitudId
      const findByDocument = (row) => {
        if (!normalizedDocument) return false
        const noDocumento = String(row?.no_documento || '').trim().toLowerCase()
        const descripcion = String(row?.descripcion || '').trim().toLowerCase()
        return noDocumento.includes(normalizedDocument) || descripcion.includes(`#${normalizedDocument}`)
      }
      const findRealEntrada = (row) => !row?.es_solicitud_traslado

      const targetRow = (
        rows.find((row) => findBySolicitudId(row) && findRealEntrada(row)) ||
        rows.find((row) => findByDocument(row) && findRealEntrada(row)) ||
        (solicitudId ? rows.find(findBySolicitudId) : null) ||
        (documentNumber ? rows.find(findByDocument) : null) ||
        rows.find(findRealEntrada) ||
        rows.find((row) => Boolean(row?.es_solicitud_traslado)) ||
        null
      )

      if (!targetRow) return null
      return mapTransferRowToEntradaPreview(targetRow)
    },
    [token]
  )

  const fetchTransferSolicitudDetail = useCallback(
    async (solicitudId) => {
      if (!token || !solicitudId) return null

      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/solicitudes-traslado/${encodeURIComponent(solicitudId)}/`,
        {},
        token
      )
      if (!response.ok) return null

      const data = await response.json().catch(() => ({}))
      if (!data || typeof data !== 'object') return null
      return data
    },
    [token]
  )

  const fetchTransferIssueDetails = useCallback(
    async (solicitudId) => {
      if (!token || !solicitudId) return []

      const params = new URLSearchParams()
      params.set('solicitud_id', solicitudId)

      const response = await authFetch(
        `${API_URL}/movimientos/movimiento_inventario/traslados-inconvenientes/?${params.toString()}`,
        {},
        token
      )
      const data = await response.json().catch(() => ([]))
      if (!response.ok) {
        const detail = String(data?.detail || '').trim() || 'No se pudieron cargar los productos con inconvenientes.'
        throw new Error(detail)
      }

      const rows = Array.isArray(data) ? data : []
      return rows.filter((row) => normalizeId(row?.solicitud_id) === normalizeId(solicitudId))
    },
    [token]
  )

  const resolveTransferLifecycleStage = useCallback(
    async (solicitudDetail) => {
      if (!solicitudDetail || typeof solicitudDetail !== 'object') return 'aceptada'

      const hasSalida = Boolean(solicitudDetail?.movimiento_salida_id)
      if (!hasSalida) return 'aceptada'

      const movimientoEntradaId = normalizeId(solicitudDetail?.movimiento_entrada_id)
      if (!movimientoEntradaId || !token) return 'enviado'

      try {
        const response = await authFetch(
          `${API_URL}/movimientos/movimiento_inventario/${encodeURIComponent(movimientoEntradaId)}/`,
          {},
          token
        )
        if (!response.ok) return 'enviado'

        const movimientoEntrada = await response.json().catch(() => ({}))
        const normalizedEstado = normalizeStateText(
          movimientoEntrada?.estado_movimiento ||
          movimientoEntrada?.estado_nombre ||
          movimientoEntrada?.estado
        )
        if (normalizedEstado.includes('recib') || normalizedEstado.includes('parcial')) {
          return 'recibido'
        }
      } catch {
        // Ignore and keep default stage.
      }

      return 'enviado'
    },
    [token]
  )

  const fetchTransferPreviewFromDetail = useCallback(
    async (solicitudId) => {
      const detail = await fetchTransferSolicitudDetail(solicitudId)
      if (!detail) return null
      return mapTransferDetailToEntradaPreview(detail)
    },
    [fetchTransferSolicitudDetail]
  )

  useEffect(() => {
    let cancelled = false
    const solicitudId = activeDetailSolicitudId
    const isTransferContext = activeDetailIsTransferContext

    if (!open || !token || !isTransferContext || !solicitudId) {
      setActiveDetailSolicitud(null)
      setActiveDetailSolicitudLoading(false)
      return undefined
    }

    const cachedDetail = activeDetailSolicitudCacheRef.current.get(solicitudId) || null
    if (cachedDetail) {
      setActiveDetailSolicitud((previous) => {
        if (normalizeId(previous?.id) === solicitudId) return previous || cachedDetail
        return cachedDetail
      })
      setActiveDetailSolicitudLoading(false)
      return undefined
    }

    setActiveDetailSolicitudLoading(true)
    void (async () => {
      try {
        const detail = await fetchTransferSolicitudDetail(solicitudId)
        if (!cancelled) {
          if (detail) {
            activeDetailSolicitudCacheRef.current.set(solicitudId, detail)
          }
          setActiveDetailSolicitud(detail || null)
          setActiveDetailSolicitudLoading(false)
        }
      } catch {
        if (!cancelled) {
          setActiveDetailSolicitud(null)
          setActiveDetailSolicitudLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [activeDetailIsTransferContext, activeDetailSolicitudId, fetchTransferSolicitudDetail, open, token])

  useEffect(() => {
    let cancelled = false
    const solicitudId = activeDetailSolicitudId

    if (!open || !token || !activeDetailIsTransferIssue || !solicitudId) {
      setActiveDetailIssues([])
      setActiveDetailIssuesLoading(false)
      setActiveDetailIssuesError('')
      return undefined
    }

    const cachedIssues = activeDetailIssuesCacheRef.current.get(solicitudId)
    if (Array.isArray(cachedIssues)) {
      setActiveDetailIssues(cachedIssues)
      setActiveDetailIssuesLoading(false)
      setActiveDetailIssuesError('')
      return undefined
    }

    setActiveDetailIssues([])
    setActiveDetailIssuesLoading(true)
    setActiveDetailIssuesError('')

    void (async () => {
      try {
        const issues = await fetchTransferIssueDetails(solicitudId)
        if (cancelled) return
        activeDetailIssuesCacheRef.current.set(solicitudId, issues)
        setActiveDetailIssues(issues)
      } catch (error) {
        if (cancelled) return
        setActiveDetailIssues([])
        setActiveDetailIssuesError(
          error?.message || 'No se pudieron cargar los productos con inconvenientes.'
        )
      } finally {
        if (!cancelled) {
          setActiveDetailIssuesLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [activeDetailIsTransferIssue, activeDetailSolicitudId, fetchTransferIssueDetails, open, token])

  useEffect(() => {
    if (!open || !token) return

    const remindersToResolve = selectedDayReminders.filter((reminder) => {
      const contextType = normalizeReminderContextType(reminder?.context?.type)
      if (contextType !== 'solicitud_traslado') return false
      return getReminderDecisionStatus(reminder) === 'aceptada'
    })

    remindersToResolve.forEach((reminder) => {
      const solicitudId = normalizeId(reminder?.context?.id)
      if (!solicitudId) return
      if (transferLifecycleBySolicitudId[solicitudId]) return
      if (transferLifecycleInFlightRef.current.has(solicitudId)) return

      setTransferLifecycleBySolicitudId((prev) => {
        if (prev[solicitudId]) return prev
        return {
          ...prev,
          [solicitudId]: {
            stage: '',
            loading: true,
          },
        }
      })
      transferLifecycleInFlightRef.current.add(solicitudId)

      void (async () => {
        try {
          const solicitudDetail = await fetchTransferSolicitudDetail(solicitudId)
          const stage = await resolveTransferLifecycleStage(solicitudDetail)
          setTransferLifecycleBySolicitudId((prev) => ({
            ...prev,
            [solicitudId]: {
              stage,
              loading: false,
            },
          }))
        } catch {
          setTransferLifecycleBySolicitudId((prev) => ({
            ...prev,
            [solicitudId]: {
              stage: 'aceptada',
              loading: false,
            },
          }))
        } finally {
          transferLifecycleInFlightRef.current.delete(solicitudId)
        }
      })()
    })
  }, [
    fetchTransferSolicitudDetail,
    open,
    resolveTransferLifecycleStage,
    selectedDayReminders,
    token,
    transferLifecycleBySolicitudId,
  ])

  const handleOpenTransferInSalidas = useCallback(
    async (reminder, options = {}) => {
      const suppressError = Boolean(options?.suppressError)
      if (typeof onOpenTransferRequestInSalidas !== 'function') return false
      const solicitudId = normalizeId(reminder?.context?.id)
      const reminderId = normalizeId(reminder?.id) || solicitudId
      if (!solicitudId) {
        if (!suppressError) {
          notifyError('No se encontró la solicitud asociada a este recordatorio.')
        }
        return false
      }

      setOpeningTransferReminderId(reminderId)
      try {
        const solicitudDetail = await fetchTransferSolicitudDetail(solicitudId)
        if (!solicitudDetail) {
          throw new Error('No se pudo abrir la solicitud en Salidas.')
        }

        const movimientoSalidaId = normalizeId(solicitudDetail?.movimiento_salida_id)
        onOpenTransferRequestInSalidas({
          requestKey: `${Date.now()}-${solicitudId}`,
          solicitudId,
          sucursalProveedoraId: String(solicitudDetail?.sucursal_proveedora_id || '').trim(),
          movimientoSalidaId,
          solicitud: solicitudDetail,
          mode: movimientoSalidaId ? 'view' : 'preview',
        })
        onClose?.()
        return true
      } catch (error) {
        if (!suppressError) {
          notifyError(error?.message || 'No se pudo abrir la salida asociada al traslado.')
        }
        return false
      } finally {
        setOpeningTransferReminderId('')
      }
    },
    [
      fetchTransferSolicitudDetail,
      notifyError,
      onClose,
      onOpenTransferRequestInSalidas,
    ]
  )

  const handleOpenTransferInEntradas = useCallback(
    async (reminder, options = {}) => {
      const suppressError = Boolean(options?.suppressError)
      if (typeof onOpenTransferRequestInEntradas !== 'function') return false
      const solicitudId = normalizeId(reminder?.context?.id)
      const reminderId = normalizeId(reminder?.id) || solicitudId
      const shouldHideRejectedIndicatorImmediately = (
        getReminderDecisionStatus(reminder) === 'rechazada' &&
        isReminderCreatedByCurrentUser(reminder, currentUserIdSet, currentUserName)
      )
      if (!solicitudId) {
        if (!suppressError) {
          notifyError('No se encontró la solicitud asociada a este recordatorio.')
        }
        return false
      }

      if (shouldHideRejectedIndicatorImmediately) {
        emitRejectedTransferEditingState(solicitudId, true)
      }

      let keepRejectedTransferEditingActive = false
      setOpeningTransferReminderId(reminderId)
      try {
        const previewFromTable = await fetchTransferPreviewFromEntradaTable(reminder)
        const solicitudDetail = previewFromTable
          ? null
          : await fetchTransferSolicitudDetail(solicitudId)
        const movimientoEntradaIdFromDetail = normalizeId(solicitudDetail?.movimiento_entrada_id)
        const previewFromDetail = previewFromTable
          ? null
          : (
            solicitudDetail
              ? mapTransferDetailToEntradaPreview(solicitudDetail)
              : await fetchTransferPreviewFromDetail(solicitudId)
          )
        const previewData = previewFromTable || previewFromDetail

        const previewEntradaIdRaw = (
          previewData?.movimiento_entrada_id ||
          (!previewData?.es_solicitud_traslado ? previewData?.id : '')
        )
        const previewEntradaId = normalizeId(previewEntradaIdRaw)
        const movimientoEntradaId = movimientoEntradaIdFromDetail || previewEntradaId

        const sucursalSolicitanteId = String(
          solicitudDetail?.sucursal_solicitante_id ||
          previewData?.sucursal_solicitante_id ||
          previewData?.sucursal_id ||
          ''
        ).trim()

        if (movimientoEntradaId) {
          keepRejectedTransferEditingActive = shouldHideRejectedIndicatorImmediately
          onOpenTransferRequestInEntradas({
            requestKey: `${Date.now()}-${solicitudId}`,
            solicitudId,
            sucursalSolicitanteId,
            previewData,
            movimientoEntradaId,
            mode: 'view',
          })
          onClose?.()
          return true
        }

        if (!previewData) {
          throw new Error('No se pudo abrir la solicitud en Entradas.')
        }

        keepRejectedTransferEditingActive = shouldHideRejectedIndicatorImmediately
        onOpenTransferRequestInEntradas({
          requestKey: `${Date.now()}-${solicitudId}`,
          solicitudId,
          sucursalSolicitanteId,
          previewData,
          mode: 'preview',
        })
        onClose?.()
        return true
      } catch (error) {
        if (!suppressError) {
          notifyError(error?.message || 'No se pudo abrir la solicitud en Entradas.')
        }
        return false
      } finally {
        setOpeningTransferReminderId('')
        if (shouldHideRejectedIndicatorImmediately && !keepRejectedTransferEditingActive) {
          emitRejectedTransferEditingState(solicitudId, false)
        }
      }
    },
    [
      currentUserIdSet,
      currentUserName,
      fetchTransferSolicitudDetail,
      fetchTransferPreviewFromDetail,
      fetchTransferPreviewFromEntradaTable,
      notifyError,
      onClose,
      onOpenTransferRequestInEntradas,
    ]
  )

  const handleOpenTransferByPreferredTarget = useCallback(
    async (reminder, preferredTarget = 'entradas') => {
      const firstTarget = String(preferredTarget || '').trim().toLowerCase() === 'salidas'
        ? 'salidas'
        : 'entradas'
      const targets = firstTarget === 'salidas' ? ['salidas', 'entradas'] : ['entradas', 'salidas']

      for (let index = 0; index < targets.length; index += 1) {
        const target = targets[index]
        const suppressError = index < targets.length - 1
        const opened = target === 'salidas'
          ? await handleOpenTransferInSalidas(reminder, { suppressError })
          : await handleOpenTransferInEntradas(reminder, { suppressError })
        if (opened) return true
      }

      return false
    },
    [handleOpenTransferInEntradas, handleOpenTransferInSalidas]
  )

  const handleCreateSalidaFromReminder = useCallback(
    async (reminder) => {
      if (typeof onTransferDecisionAccepted !== 'function') return
      const solicitudId = normalizeId(reminder?.context?.id)
      const reminderId = normalizeId(reminder?.id) || solicitudId
      if (!solicitudId) {
        notifyError('No se encontró la solicitud asociada a este recordatorio.')
        return
      }

      setOpeningTransferReminderId(reminderId)
      try {
        const solicitudDetail = await fetchTransferSolicitudDetail(solicitudId)
        if (!solicitudDetail) {
          throw new Error('No se pudo abrir la solicitud en Salidas.')
        }

        onTransferDecisionAccepted({
          solicitudId,
          solicitud: solicitudDetail,
          nextAction: {
            sucursal_proveedora_id: String(solicitudDetail?.sucursal_proveedora_id || '').trim(),
          },
        })
        onClose?.()
      } catch (error) {
        notifyError(error?.message || 'No se pudo abrir la solicitud en Salidas.')
      } finally {
        setOpeningTransferReminderId('')
      }
    },
    [
      fetchTransferSolicitudDetail,
      notifyError,
      onClose,
      onTransferDecisionAccepted,
    ]
  )

  const handleOpenRandomInspection = useCallback(
    async (reminder) => {
      if (typeof onOpenRandomInspection !== 'function') return false
      const reminderId = normalizeId(reminder?.id)
      const inspectionId = normalizeId(reminder?.context?.id)
      if (!inspectionId) {
        notifyError('No se encontró la inspección asociada a este recordatorio.')
        return false
      }

      if (reminderId) {
        setOpeningInspectionReminderId(reminderId)
      }

      try {
        const opened = await onOpenRandomInspection(reminder)
        if (!opened) {
          notifyError('No se pudo abrir la inspección aleatoria.')
          return false
        }
        onClose?.()
        return true
      } catch (error) {
        notifyError(error?.message || 'No se pudo abrir la inspección aleatoria.')
        return false
      } finally {
        setOpeningInspectionReminderId('')
      }
    },
    [notifyError, onClose, onOpenRandomInspection]
  )

  const handleDisculpar = useCallback(
    async (reminder, userId) => {
      const fecha = reminder?.context?.id
      if (!fecha || !userId) return
      const key = `${userId}:${fecha}`
      if (discusingUserId === key) return
      setDiscusingUserId(key)
      try {
        const res = await authFetch(`${API_URL}/recordatorios/inspeccion-aleatoria/admin/disculpar/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usuario_id: userId, fecha }),
        })
        if (!res.ok) {
          const data = await res.json().catch(() => ({}))
          notifyError(data?.detail || 'No se pudo aplicar la disculpa.')
          return
        }
        const updated = await fetchRemindersFromBackend(token)
        if (updated) onApplyRemindersUpdate?.(updated)
      } catch {
        notifyError('Error al aplicar la disculpa.')
      } finally {
        setDiscusingUserId('')
      }
    },
    [discusingUserId, notifyError, onApplyRemindersUpdate, token]
  )

  const handleOpenTransferInTransit = useCallback(
    async (reminder) => {
      if (typeof onOpenTransferRequestInTransit !== 'function') return false
      const reminderId = normalizeId(reminder?.id) || normalizeId(reminder?.context?.id)
      const solicitudId = normalizeId(reminder?.context?.id)
      if (!solicitudId) {
        notifyError('No se encontró el envío en camino asociado a este recordatorio.')
        return false
      }

      if (reminderId) {
        setOpeningTransferReminderId(reminderId)
      }

      try {
        const opened = await onOpenTransferRequestInTransit(reminder)
        if (!opened) {
          notifyError('No se pudo abrir el envío en camino.')
          return false
        }
        onClose?.()
        return true
      } catch (error) {
        notifyError(error?.message || 'No se pudo abrir el envío en camino.')
        return false
      } finally {
        setOpeningTransferReminderId('')
      }
    },
    [notifyError, onClose, onOpenTransferRequestInTransit]
  )

  const handleOpenTransferIssueResolution = useCallback(
    async (reminder) => {
      if (typeof onOpenTransferIssuesSection !== 'function') return false
      const reminderId = normalizeId(reminder?.id) || normalizeId(reminder?.context?.id)
      if (reminderId) {
        setOpeningTransferReminderId(reminderId)
      }

      try {
        const opened = await onOpenTransferIssuesSection(reminder)
        if (!opened) {
          notifyError('No se pudo abrir la seccion de inconvenientes.')
          return false
        }
        onClose?.()
        return true
      } catch (error) {
        notifyError(error?.message || 'No se pudo abrir la seccion de inconvenientes.')
        return false
      } finally {
        setOpeningTransferReminderId('')
      }
    },
    [notifyError, onClose, onOpenTransferIssuesSection]
  )

  if (!shouldRender || typeof document === 'undefined') return null

  return createPortal(
    <div
      className={`recordatorios-popup__overlay${isClosing ? ' recordatorios-popup__overlay--closing' : ''}${darkMode ? ' is-dark' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label="Recordatorios"
      onMouseDown={() => onClose?.()}
    >
      <div
        className={`recordatorios-popup__dialog${isClosing ? ' recordatorios-popup__dialog--closing' : ''}${darkMode ? ' is-dark' : ''}`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="recordatorios-popup__header">
          <div className="recordatorios-popup__header-title">
            <h3>Recordatorios</h3>
          </div>
          <button type="button" className="recordatorios-popup__close" onClick={() => onClose?.()} aria-label="Cerrar recordatorios">
            <X />
          </button>
        </header>

        <div className="recordatorios-popup__content">
          <section className="recordatorios-popup__history recordatorios-popup__history--fullscreen">
<>
                <section className="recordatorios-popup__timeline" aria-label="Linea de tiempo semanal">
                  <div className="recordatorios-popup__timeline-head">
                    <button
                      type="button"
                      className={`recordatorios-popup__timeline-arrow${prevWeekHasCritical ? ' is-critical' : prevWeekHasWarning ? ' is-warning' : ''}`}
                      onClick={() => shiftTimelineDay(-7)}
                      aria-label="Semana anterior"
                    >
                      <ChevronLeft />
                    </button>

                    <div className="recordatorios-popup__timeline-title">
                      <p>{timelineWeekRangeLabel}</p>
                    </div>

                    <button
                      type="button"
                      className={`recordatorios-popup__timeline-arrow${nextWeekHasCritical ? ' is-critical' : nextWeekHasWarning ? ' is-warning' : ''}`}
                      onClick={() => shiftTimelineDay(7)}
                      aria-label="Semana siguiente"
                    >
                      <ChevronRight />
                    </button>
                  </div>

                  <div className="recordatorios-popup__timeline-week" role="tablist" aria-label="Dias de la semana">
                    {timelineWeekDays.map((day) => {
                      const isSelected = day.dateKey === normalizedSelectedTimelineDate
                      return (
                        <button
                          key={day.dateKey}
                          type="button"
                          role="tab"
                          aria-selected={isSelected}
                          className={`recordatorios-popup__timeline-day${
                            isSelected ? ' is-selected' : ''
                          }${
                            day.severity === 'critical' ? ' is-critical' : day.severity === 'warning' ? ' is-warning' : ''
                          }`}
                          onClick={() => handleSelectTimelineDay(day)}
                          title={`${day.dayName} ${day.dayDate}: ${day.count} recordatorio(s)`}
                          aria-label={`${day.dayName} ${day.dayDate}: ${day.count} recordatorio(s)`}
                        >
                          <span className="recordatorios-popup__timeline-day-label">
                            <span className="recordatorios-popup__timeline-day-name">{day.dayName}</span>
                            <span className="recordatorios-popup__timeline-day-name recordatorios-popup__timeline-day-name--short">
                              {day.dayNameShort}
                            </span>
                            <span className="recordatorios-popup__timeline-day-date">{day.dayDateShort}</span>
                          </span>
                          <span className="recordatorios-popup__timeline-day-count">{day.count} rec.</span>
                        </button>
                      )
                    })}
                  </div>
                </section>

                <div className="recordatorios-popup__timeline-day-header">
                  <h5>{selectedTimelineFullDateLabel}</h5>
                  <p>{selectedDayReminders.length} recordatorio(s)</p>
                </div>

                <div className="recordatorios-popup__timeline-list">
                  {!selectedDayReminders.length ? (
                    <p className="recordatorios-popup__empty-list">
                      {!Array.isArray(reminders) || !reminders.length
                        ? 'No hay recordatorios.'
                        : 'No hay recordatorios para este dia.'}
                    </p>
                  ) : (
                    selectedDayReminders.map((reminder, reminderIndex) => {
                        const baseStatus = buildReminderStatusForUser(reminder, currentUserIdSet)
                        const isSpecialReminder = isSpecialTransferDecisionReminder(reminder)
                        const isTransferIssue = isTransferIssueReminder(reminder)
                        const decisionStatus = getReminderDecisionStatus(reminder)
                        const transferReceiptOutcome = getTransferReceiptOutcome(reminder)
                        const isTransferContextReminder =
                          normalizeReminderContextType(reminder?.context?.type) === 'solicitud_traslado'
                        // Solo los de traslados toman la etapa del traslado (ver arriba).
                        const solicitudId = (isTransferContextReminder || isTransferIssue || isSpecialReminder)
                          ? normalizeId(reminder?.context?.id)
                          : ''
                        const transferLifecycle = transferLifecycleBySolicitudId?.[solicitudId] || null
                        const transferLifecycleStage = String(transferLifecycle?.stage || '').trim()
                        const latestTransferProgress = solicitudId
                          ? (transferLatestProgressBySolicitudId?.[solicitudId] || null)
                          : null
                        const latestTransferReminderId = normalizeId(latestTransferProgress?.reminderId)
                        const latestTransferStageFromReminders = normalizeTransferProgressStage(
                          latestTransferProgress?.stage
                        )
                        const latestTransferReceiptOutcome = String(
                          latestTransferProgress?.receiptOutcome || ''
                        ).trim()
                        const latestTransferStageFromLifecycle = normalizeTransferProgressStage(transferLifecycleStage)
                        const latestTransferStage = (() => {
                          const reminderRank = TRANSFER_PROGRESS_STAGE_RANK[latestTransferStageFromReminders] ?? 0
                          const lifecycleRank = TRANSFER_PROGRESS_STAGE_RANK[latestTransferStageFromLifecycle] ?? 0
                          return lifecycleRank > reminderRank
                            ? latestTransferStageFromLifecycle
                            : latestTransferStageFromReminders
                        })()
                        const visualDecisionStatus = getTransferVisualDecisionStatus({
                          decisionStatus,
                          latestTransferStage,
                          receiptOutcome: transferReceiptOutcome,
                        })
                        const status = getTransferVisualStatus(baseStatus, visualDecisionStatus)
                        const isTransferLifecycleLoading = (
                          isTransferContextReminder &&
                          decisionStatus === 'aceptada' &&
                          latestTransferStage !== 'recibido' &&
                          (!transferLifecycle || Boolean(transferLifecycle?.loading))
                        )
                        const isReminderOwnedByCurrentUser = isReminderCreatedByCurrentUser(
                          reminder,
                          currentUserIdSet,
                          currentUserName
                        )
                        const isAdminUser = Boolean(currentUser?.es_administrador)
                        const isCurrentUserSolicitante = (() => {
                          const solicitanteId = normalizeId(reminder?.context?.sucursal_solicitante_id)
                          const proveedoraId = normalizeId(reminder?.context?.sucursal_proveedora_id)
                          if (solicitanteId && currentReceiveBranchIdSet.size) {
                            return currentReceiveBranchIdSet.has(solicitanteId)
                          }
                          if (proveedoraId && currentReceiveBranchIdSet.size) {
                            return !currentReceiveBranchIdSet.has(proveedoraId)
                          }
                          // El actor del stage 'enviado' en el history es la proveedora (quien hizo la salida)
                          const historyEntries = getTransferReminderHistory(reminder)
                          const enviandoEntry = [...historyEntries].reverse().find(
                            (e) => String(e?.stage || '').toLowerCase() === 'enviado'
                          )
                          const enviandoActorId = normalizeId(enviandoEntry?.actor?.id)
                          if (enviandoActorId && currentUserIdSet.has(enviandoActorId)) {
                            return false
                          }
                          return !isReminderOwnedByCurrentUser
                        })()
                        const issueResolution = solicitudId
                          ? resolvedTransferIssuesBySolicitudId.get(solicitudId)
                          : null
                        const isIssueResolved = Boolean(issueResolution?.resolved)
                        const displayStatus = (() => {
                          if (isGarantiaResultReminder(reminder)) {
                            return { ...status, label: 'Notificado', className: 'info', canMarkSeen: false }
                          }
                          if (isGarantiaApprovalReminder(reminder) && visualDecisionStatus === 'rechazada') {
                            return { ...status, label: '', className: 'default', canMarkSeen: false }
                          }
                          if (visualDecisionStatus === 'recibido') {
                            const outcomeForLabel = latestTransferReceiptOutcome || transferReceiptOutcome
                            if (isTransferIssue) {
                              return isIssueResolved
                                ? { ...status, label: 'Cumplido', className: 'arrived' }
                                : { ...status, label: 'Pendiente', className: 'pending' }
                            }
                            if (outcomeForLabel === 'incompleto' && !isIssueResolved) {
                              return { ...status, label: 'Entregada con novedades', className: 'issue' }
                            }
                            if (isReminderOwnedByCurrentUser) {
                              return { ...status, label: 'Cumplido', className: 'arrived' }
                            }
                            return { ...status, label: 'Recibida', className: 'arrived' }
                          }
                          return status
                        })()
                        const isRejectedByCurrentUser = (
                          visualDecisionStatus === 'rechazada' &&
                          currentUserIdSet.has(normalizeId(reminder?.decision?.by?.id))
                        )
                        const canResolveDecision = (
                          isSpecialReminder &&
                          decisionStatus === 'pendiente' &&
                          status.className !== 'info' &&
                          !isReminderOwnedByCurrentUser &&
                          isTransferDecisionAllowedForUser(reminder, currentUserIdSet)
                        )
                        const canResolveGarantia = (
                          isGarantiaApprovalReminder(reminder) &&
                          decisionStatus === 'pendiente' &&
                          isAdminUser
                        )
                        const canAdminAcceptTransfer = (
                          isAdminUser &&
                          isTransferContextReminder &&
                          !isTransferIssue &&
                          decisionStatus === 'pendiente' &&
                          !canResolveDecision
                        )
                        const canViewTransferRequest = (
                          isTransferContextReminder &&
                          !canResolveDecision &&
                          typeof onOpenTransferRequestInEntradas === 'function' &&
                          (
                            visualDecisionStatus === 'pendiente' ||
                            visualDecisionStatus === 'aceptada' ||
                            (visualDecisionStatus === 'rechazada' && !isRejectedByCurrentUser) ||
                            status.className === 'accepted' ||
                            (status.className === 'rejected' && !isRejectedByCurrentUser) ||
                            (isSpecialReminder && !isTransferDecisionAllowedForUser(reminder, currentUserIdSet))
                          )
                        )
                        const canCreateSalidaFromReminder = (
                          isTransferContextReminder &&
                          visualDecisionStatus === 'aceptada' &&
                          transferLifecycleStage === 'aceptada' &&
                          !isReminderOwnedByCurrentUser &&
                          isTransferDecisionAllowedForUser(reminder, currentUserIdSet) &&
                          typeof onTransferDecisionAccepted === 'function'
                        )
                        const shouldShowCorrectionAction = (
                          visualDecisionStatus === 'rechazada' &&
                          isReminderOwnedByCurrentUser
                        )
                        const canOpenInTransitTransferFromReminder = (
                          isTransferContextReminder &&
                          visualDecisionStatus === 'enviado' &&
                          typeof onOpenTransferRequestInTransit === 'function' &&
                          !isAdminUser &&
                          isCurrentUserSolicitante
                        )
                        const canOpenSalidaAsProvider = (
                          isTransferContextReminder &&
                          visualDecisionStatus === 'enviado' &&
                          typeof onOpenTransferRequestInSalidas === 'function' &&
                          !isAdminUser &&
                          !isCurrentUserSolicitante
                        )
                        const latestTransferStageLabel = getTransferProgressStageLabel(
                          latestTransferStage,
                          latestTransferStage === 'recibido'
                            ? (latestTransferReceiptOutcome || transferReceiptOutcome)
                            : ''
                        )
                        const latestProgressPreferredTarget = latestTransferStage === 'recibido'
                          ? (!isCurrentUserSolicitante ? 'salidas' : 'entradas')
                          : 'salidas'
                        const currentReminderId = normalizeId(reminder?.id)
                        const isLatestTransferProgressReminder = Boolean(
                          latestTransferReminderId && latestTransferReminderId === currentReminderId
                        )
                        const latestProgressActionLabel = latestTransferStage === 'recibido'
                          ? (latestProgressPreferredTarget === 'salidas' ? 'Ver salida' : 'Ver entrada')
                          : (isCurrentUserSolicitante ? 'Ver envío en camino' : 'Ver salida')
                        const canOpenLatestTransferProgress = (
                          isTransferContextReminder &&
                          !canResolveDecision &&
                          (
                            latestTransferStage === 'enviado' ||
                            latestTransferStage === 'recibido'
                          ) &&
                          (
                            typeof onOpenTransferRequestInSalidas === 'function' ||
                            typeof onOpenTransferRequestInEntradas === 'function'
                          )
                        )
                        const reminderTransferReference = (
                          extractTransferDocumentNumber(reminder?.context?.label || reminder?.description) ||
                          ''
                        ).toLowerCase()
                        const hasSentReminderForSameRequest = (
                          isTransferContextReminder &&
                          (Boolean(solicitudId) || Boolean(reminderTransferReference)) &&
                          (Array.isArray(reminders) ? reminders : []).some((candidate) => (
                            normalizeReminderContextType(candidate?.context?.type) === 'solicitud_traslado' &&
                            normalizeId(candidate?.id) !== normalizeId(reminder?.id) &&
                            getReminderDecisionStatus(candidate) === 'enviado' &&
                            (
                              (Boolean(solicitudId) && normalizeId(candidate?.context?.id) === solicitudId) ||
                              (
                                Boolean(reminderTransferReference) &&
                                (
                                  extractTransferDocumentNumber(
                                    candidate?.context?.label || candidate?.description
                                  ) || ''
                                ).toLowerCase() === reminderTransferReference
                              )
                            )
                          ))
                        )
                        const shouldUseSentCopyOnTransferEntryAction = (
                          visualDecisionStatus === 'enviado' ||
                          (visualDecisionStatus === 'aceptada' && hasSentReminderForSameRequest)
                        )
                        const transferEntryActionLabel = shouldUseSentCopyOnTransferEntryAction
                          ? 'Ver envío'
                          : (shouldShowCorrectionAction ? 'Corregir traslado' : 'Ver traslado')
                        const isOpeningTransfer = (
                          normalizeId(openingTransferReminderId) &&
                          normalizeId(openingTransferReminderId) === currentReminderId
                        )
                        const isOpeningInspection = (
                          normalizeId(openingInspectionReminderId) &&
                          normalizeId(openingInspectionReminderId) === currentReminderId
                        )
                        const canOpenRandomInspectionAction = (
                          status.className === 'pending' &&
                          (
                            isRandomInspectionDailyReminder(reminder) ||
                            isRandomInspectionVerifyReminder(reminder)
                          ) &&
                          typeof onOpenRandomInspection === 'function'
                        )
                        const canOpenTransferIssueAction = (
                          isTransferIssue &&
                          displayStatus.label === 'Pendiente' &&
                          typeof onOpenTransferIssuesSection === 'function'
                        )
                        const receiptOutcomeForIssue = latestTransferReceiptOutcome || transferReceiptOutcome
                        const canOpenIssueFromReceiptReminder = (
                          !isTransferIssue &&
                          isTransferContextReminder &&
                          receiptOutcomeForIssue === 'incompleto' &&
                          !isIssueResolved &&
                          isAdminUser &&
                          typeof onOpenTransferIssuesSection === 'function'
                        )
                        const isAdminSummaryReminder = isRandomInspectionAdminSummaryReminder(reminder)
                        const isPendingInspectionAlert = (
                          status.className === 'pending' &&
                          (
                            isRandomInspectionDailyReminder(reminder) ||
                            isRandomInspectionVerifyReminder(reminder) ||
                            isAdminSummaryReminder
                          )
                        )
                        const isInspectionInProgress = isPendingInspectionAlert && !isAdminSummaryReminder && Boolean(currentReminderId) && hasRandomInspectionDraft(reminder)
                        // Solo es "ya realizaste el conteo" si la inspeccion es de quien
                        // mira; si es de otro revisor se dice si el ya la hizo.
                        const inspectionRecipients = (Array.isArray(reminder?.recipients) ? reminder.recipients : [])
                        const inspectionRecipientIds = inspectionRecipients.map((recipient) => normalizeId(recipient?.id)).filter(Boolean)
                        const isInspectionForViewer = inspectionRecipientIds.some((id) => currentUserIdSet.has(id))
                        const isOthersInspectionDailyReminder = (
                          isRandomInspectionDailyReminder(reminder) && !isInspectionForViewer
                        )
                        const othersInspectionReviewerName = inspectionRecipients
                          .map((recipient) => String(recipient?.name || '').trim())
                          .filter(Boolean)
                          .join(', ') || 'el revisor'
                        const othersInspectionDone = reminderCompletedByIds(reminder)
                          .some((id) => inspectionRecipientIds.includes(normalizeId(id)))
                        const isCompletedInspectionDailyReminder = (
                          isRandomInspectionDailyReminder(reminder) &&
                          isInspectionForViewer &&
                          !isPendingInspectionAlert
                        )
                        const isCompletedAdminSummaryReminder = isAdminSummaryReminder && !isPendingInspectionAlert
                        const isHighlightedReminder = (
                          Boolean(currentReminderId) &&
                          normalizeId(highlightedReminderId) === currentReminderId
                        )
                        const isTransferRelatedReminder = isTransferContextReminder || isTransferIssue
                        const linkedIssueReminder = (
                          !isTransferIssue && isTransferContextReminder && solicitudId
                            ? issueReminderBySolicitudId.get(solicitudId) || null
                            : null
                        )
                        const linkedIssueDesc = String(linkedIssueReminder?.description || '').toLowerCase()
                        const linkedIssueIsResolved = linkedIssueReminder ? (
                          reminderCompletedByIds(linkedIssueReminder).length > 0 ||
                          linkedIssueDesc.includes('resuelto') ||
                          linkedIssueDesc.includes('perdido')
                        ) : false
                        const canShowLinkedIssueAction = (
                          isAdminUser &&
                          linkedIssueReminder !== null &&
                          typeof onOpenTransferIssuesSection === 'function'
                        )
                        const canAdminOpenEntradaAction = (
                          isAdminUser &&
                          isTransferRelatedReminder &&
                          typeof onOpenTransferRequestInEntradas === 'function'
                        )
                        const canAdminOpenSalidaAction = (
                          isAdminUser &&
                          isTransferRelatedReminder &&
                          typeof onOpenTransferRequestInSalidas === 'function'
                        )
                        const shouldUseAdminTransferActions = canAdminOpenEntradaAction || canAdminOpenSalidaAction
                        const adminTransferSalidaLabel = canCreateSalidaFromReminder ? 'Crear salida' : 'Ver salida'
                        const isUrgenteReminder = (
                          isTransferContextReminder &&
                          Boolean(reminder?.context?.urgente) &&
                          visualDecisionStatus !== 'recibido' &&
                          visualDecisionStatus !== 'completo' &&
                          visualDecisionStatus !== 'incompleto'
                        )
                        // Caminito animado: sale de la proveedora y llega a la solicitante.
                        const transferRouteOrigen = String(reminder?.context?.sucursal_proveedora_nombre || '').trim()
                        const transferRouteDestino = String(reminder?.context?.sucursal_solicitante_nombre || '').trim()
                        const transferRouteStage = (() => {
                          if (!isTransferContextReminder || isTransferIssue) return ''
                          if (!transferRouteOrigen && !transferRouteDestino) return ''
                          if (visualDecisionStatus === 'recibido') {
                            return displayStatus.className === 'issue' ? 'novedades' : 'recibido'
                          }
                          return ['pendiente', 'aceptada', 'enviado', 'rechazada', 'cancelado'].includes(visualDecisionStatus)
                            ? visualDecisionStatus
                            : ''
                        })()
                        const timelineContextTitle = getTimelineReminderContextTitle(reminder)
                        const timelineContextReference = getTimelineReminderContextReference(reminder)
                        const timelineDescription = getTimelineReminderSummary({
                          reminder,
                          isTransferIssue,
                          isTransferContextReminder,
                          isSpecialReminder,
                          visualDecisionStatus,
                          displayStatus,
                        })
                        const isSolicitudClienteReminder = normalizeReminderContextType(reminder?.context?.type) === 'solicitud'
                        const solicitudClienteId = isSolicitudClienteReminder ? normalizeId(reminder?.context?.id) : null
                        const isSolicitudWebReminderRow = isSolicitudWebReminder(reminder)
                        const solicitudClienteEstado = solicitudClienteId ? (solicitudClienteEstados[solicitudClienteId] || '') : ''
                        const isSolicitudClienteReviewed = ['revisado', 'archivado'].includes(solicitudClienteEstado)
                        // Orden del dia por color (el mismo de la tarjeta): primero rojos,
                        // luego amarillos, luego en proceso y al final los resueltos.
                        const isRedCard = (
                          displayStatus.className === 'rejected' ||
                          displayStatus.className === 'issue' ||
                          (isPendingInspectionAlert && !isInspectionInProgress && !isAdminSummaryReminder) ||
                          (isGarantiaApprovalReminder(reminder) && decisionStatus === 'pendiente')
                        )
                        const isYellowCard = (
                          displayStatus.className === 'pending' ||
                          isUrgenteReminder ||
                          (isSolicitudClienteReminder && !isSolicitudClienteReviewed && Boolean(solicitudClienteEstado))
                        )
                        const isInProgressCard = displayStatus.className === 'sent'
                        const colorRank = isRedCard ? 0 : isYellowCard ? 1 : isInProgressCard ? 2 : 3

                        return { colorRank, reminderIndex, node: (
                          <article
                            key={reminder.id}
                            ref={(node) => {
                              if (!currentReminderId) return
                              if (node) {
                                reminderItemRefs.current.set(currentReminderId, node)
                              } else {
                                reminderItemRefs.current.delete(currentReminderId)
                              }
                            }}
                            className={`recordatorios-popup__timeline-item${
                              displayStatus.className === 'pending' ? ' recordatorios-popup__timeline-item--pending' : ''
                            }${
                              displayStatus.className === 'rejected' ? ' recordatorios-popup__timeline-item--rejected' : ''
                            }${
                              displayStatus.className === 'accepted' ? ' recordatorios-popup__timeline-item--accepted' : ''
                            }${
                              displayStatus.className === 'sent' ? ' recordatorios-popup__timeline-item--sent' : ''
                            }${
                              displayStatus.className === 'cancelled' ? ' recordatorios-popup__timeline-item--cancelled' : ''
                            }${
                              displayStatus.className === 'issue' ? ' recordatorios-popup__timeline-item--issue' : ''
                            }${
                              (isPendingInspectionAlert && !isInspectionInProgress && !isAdminSummaryReminder) ? ' recordatorios-popup__timeline-item--inspection-alert' : ''
                            }${
                              (isGarantiaApprovalReminder(reminder) && decisionStatus === 'pendiente') ? ' recordatorios-popup__timeline-item--garantia-alert' : ''
                            }${
                              isHighlightedReminder ? ' recordatorios-popup__timeline-item--highlighted' : ''
                            }${
                              isUrgenteReminder ? ' recordatorios-popup__timeline-item--urgente' : ''
                            }${
                              isSolicitudClienteReminder && isSolicitudClienteReviewed ? ' recordatorios-popup__timeline-item--accepted' : ''
                            }${
                              isSolicitudClienteReminder && !isSolicitudClienteReviewed && solicitudClienteEstado ? ' recordatorios-popup__timeline-item--pending' : ''
                            }`}
                          >
                            <div
                              className="recordatorios-popup__timeline-item-col recordatorios-popup__timeline-item-col--tema recordatorios-popup__timeline-item-col--clickable"
                              onClick={() => setActiveDetailReminderId(String(reminder?.id || ''))}
                            >
                              <strong className="recordatorios-popup__timeline-item-context">
                                {timelineContextTitle}
                              </strong>
                              {!!timelineContextReference && (
                                <span className="recordatorios-popup__timeline-item-context-ref">
                                  {timelineContextReference}
                                </span>
                              )}
                            </div>

                            <div
                              className="recordatorios-popup__timeline-item-col recordatorios-popup__timeline-item-col--details recordatorios-popup__timeline-item-col--clickable"
                              onClick={() => setActiveDetailReminderId(String(reminder?.id || ''))}
                            >
                              <p className="recordatorios-popup__timeline-item-time">{formatReminderTimeLabel(reminder)}</p>
                              {/* Con el recorrido a la vista el estado no se repite
                                  arriba: los rechazados de un envio parcial van en la
                                  nota del recorrido ("En camino a Valle (1 rechazado)"). */}
                              {!transferRouteStage && (
                                <p className="recordatorios-popup__timeline-item-description" data-title={timelineDescription}>
                                  {timelineDescription}
                                </p>
                              )}
                              {!!transferRouteStage && (
                                <TransferRoute
                                  stage={transferRouteStage}
                                  origen={transferRouteOrigen}
                                  destino={transferRouteDestino}
                                  extra={(timelineDescription.match(/parcial \(([^)]*)\)/) || [])[1] || ''}
                                />
                              )}
                              {isAdminSummaryReminder && Array.isArray(reminder?.context?.detalle_usuarios) && reminder.context.detalle_usuarios.length > 0 && (
                                <ul className="recordatorios-popup__inspection-summary-list">
                                  {reminder.context.detalle_usuarios.map((u) => {
                                    const status = getInspectionUserStatus(u, reminder?.date)
                                    return (
                                      <li
                                        key={u.id}
                                        className={`recordatorios-popup__inspection-summary-item recordatorios-popup__inspection-summary-item--${status.key}`}
                                      >
                                        <span className="recordatorios-popup__inspection-summary-icon">{status.icon}</span>
                                        <span className="recordatorios-popup__inspection-summary-name">{u.name}</span>
                                        {status.label && (
                                          <span className="recordatorios-popup__inspection-summary-progress">
                                            {status.live && <span className="recordatorios-popup__live-dot" aria-label="Contando ahora" />}
                                            {status.label}
                                          </span>
                                        )}
                                      </li>
                                    )
                                  })}
                                </ul>
                              )}
                            </div>

                            <div className="recordatorios-popup__timeline-item-col recordatorios-popup__timeline-item-col--estado" onClick={(e) => e.stopPropagation()}>
                              <span className={`recordatorios-popup__status recordatorios-popup__status--${displayStatus.className}`}>
                                {displayStatus.label}
                              </span>
                              {linkedIssueReminder && (
                                <span className={`recordatorios-popup__status recordatorios-popup__status--${linkedIssueIsResolved ? 'arrived' : 'issue'}`}>
                                  {linkedIssueIsResolved ? 'Novedad resuelta' : 'Novedad pendiente'}
                                </span>
                              )}
                              <div className="recordatorios-popup__timeline-item-actions">
                                {canResolveDecision && (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => openDecisionPanel(reminder)}
                                  >
                                    Resolver traslado
                                  </button>
                                )}
                                {canResolveGarantia && (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => openDecisionPanel(reminder)}
                                  >
                                    Resolver garantía
                                  </button>
                                )}
                                {canAdminAcceptTransfer && (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => openDecisionPanel(reminder)}
                                  >
                                    Resolver traslado
                                  </button>
                                )}

                                {shouldUseAdminTransferActions ? (
                                  <>
                                    {isTransferLifecycleLoading && !canResolveDecision && (
                                      <button
                                        type="button"
                                        className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                        disabled
                                      >
                                        <Loader2 className="recordatorios-popup__inline-spinner" />
                                        Validando estado...
                                      </button>
                                    )}

                                    {canShowLinkedIssueAction && (
                                      <button
                                        type="button"
                                        className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                        onClick={() => {
                                          void handleOpenTransferIssueResolution(linkedIssueReminder)
                                        }}
                                        disabled={isOpeningTransfer}
                                      >
                                        {isOpeningTransfer ? 'Abriendo...' : (linkedIssueIsResolved ? 'Ver novedad' : 'Resolver novedad')}
                                      </button>
                                    )}

                                    {canAdminOpenEntradaAction && (
                                      <button
                                        type="button"
                                        className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                        onClick={() => handleOpenTransferInEntradas(reminder)}
                                        disabled={isOpeningTransfer}
                                      >
                                        {isOpeningTransfer ? 'Abriendo...' : 'Ver entrada'}
                                      </button>
                                    )}

                                    {canAdminOpenSalidaAction && (
                                      <button
                                        type="button"
                                        className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                        onClick={() => {
                                          if (canCreateSalidaFromReminder) {
                                            void handleCreateSalidaFromReminder(reminder)
                                            return
                                          }
                                          void handleOpenTransferInSalidas(reminder)
                                        }}
                                        disabled={isOpeningTransfer}
                                      >
                                        {isOpeningTransfer ? 'Abriendo...' : adminTransferSalidaLabel}
                                      </button>
                                    )}

                                    {shouldShowCorrectionAction && canAdminOpenEntradaAction && (
                                      <button
                                        type="button"
                                        className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                        onClick={() => handleOpenTransferInEntradas(reminder)}
                                        disabled={isOpeningTransfer}
                                      >
                                        {isOpeningTransfer ? 'Abriendo...' : 'Corregir'}
                                      </button>
                                    )}

                                    {canOpenIssueFromReceiptReminder && (
                                      <button
                                        type="button"
                                        className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                        onClick={() => {
                                          void handleOpenTransferIssueResolution(reminder)
                                        }}
                                        disabled={isOpeningTransfer}
                                      >
                                        {isOpeningTransfer ? 'Abriendo...' : 'Ver inconveniente'}
                                      </button>
                                    )}

                                    {canOpenTransferIssueAction && (
                                      <button
                                        type="button"
                                        className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                        onClick={() => {
                                          void handleOpenTransferIssueResolution(reminder)
                                        }}
                                        disabled={isOpeningTransfer}
                                      >
                                        {isOpeningTransfer ? 'Abriendo...' : 'Resolver inconveniente'}
                                      </button>
                                    )}
                                  </>
                                ) : isTransferLifecycleLoading ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    disabled
                                  >
                                    <Loader2 className="recordatorios-popup__inline-spinner" />
                                    Validando estado...
                                  </button>
                                ) : canCreateSalidaFromReminder ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => handleCreateSalidaFromReminder(reminder)}
                                    disabled={isOpeningTransfer}
                                  >
                                    {isOpeningTransfer ? 'Abriendo...' : 'Crear salida'}
                                  </button>
                                ) : canOpenSalidaAsProvider ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => {
                                      void handleOpenTransferInSalidas(reminder)
                                    }}
                                    disabled={isOpeningTransfer}
                                  >
                                    {isOpeningTransfer ? 'Abriendo...' : 'Ver salida'}
                                  </button>
                                ) : canOpenInTransitTransferFromReminder ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => {
                                      void handleOpenTransferInTransit(reminder)
                                    }}
                                    disabled={isOpeningTransfer}
                                  >
                                    {isOpeningTransfer ? 'Abriendo...' : 'Ver envío en camino'}
                                  </button>
                                ) : canOpenIssueFromReceiptReminder ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => {
                                      void handleOpenTransferIssueResolution(reminder)
                                    }}
                                    disabled={isOpeningTransfer}
                                  >
                                    {isOpeningTransfer ? 'Abriendo...' : 'Ver inconveniente'}
                                  </button>
                                ) : canOpenLatestTransferProgress ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => {
                                      if (isLatestTransferProgressReminder) {
                                        void handleOpenTransferByPreferredTarget(
                                          reminder,
                                          latestProgressPreferredTarget
                                        )
                                        return
                                      }
                                      handleJumpToLatestTransferReminder(reminder)
                                    }}
                                    disabled={isOpeningTransfer && isLatestTransferProgressReminder}
                                  >
                                    {isOpeningTransfer
                                      ? 'Abriendo...'
                                      : (
                                        isLatestTransferProgressReminder
                                          ? latestProgressActionLabel
                                          : `Ver último avance (${latestTransferStageLabel})`
                                      )}
                                  </button>
                                ) : canViewTransferRequest ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => handleOpenTransferInEntradas(reminder)}
                                    disabled={isOpeningTransfer}
                                  >
                                    {isOpeningTransfer
                                      ? 'Abriendo...'
                                      : transferEntryActionLabel}
                                  </button>
                                ) : canOpenRandomInspectionAction ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => {
                                      void handleOpenRandomInspection(reminder)
                                    }}
                                    disabled={isOpeningInspection}
                                  >
                                    {isOpeningInspection
                                      ? 'Abriendo...'
                                      : (
                                        isRandomInspectionVerifyReminder(reminder)
                                          ? 'Ir a revisión'
                                          : isInspectionInProgress
                                            ? 'Continuar inspección'
                                            : 'Realizar inspección'
                                      )}
                                  </button>
                                ) : isAdminSummaryReminder ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => setActiveDetailReminderId(String(reminder?.id || ''))}
                                  >
                                    Ver inspecciones
                                  </button>
                                ) : canOpenTransferIssueAction ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => {
                                      void handleOpenTransferIssueResolution(reminder)
                                    }}
                                    disabled={isOpeningTransfer}
                                  >
                                    {isOpeningTransfer ? 'Abriendo...' : 'Resolver inconveniente'}
                                  </button>
                                ) : isCompletedInspectionDailyReminder ? (
                                  <span className="recordatorios-popup__action-placeholder">
                                    {reminder?.context?.disculpada ? 'Te disculparon de este conteo' : 'Ya realizaste el conteo'}
                                  </span>
                                ) : isOthersInspectionDailyReminder ? (
                                  <span className="recordatorios-popup__action-placeholder">
                                    {othersInspectionDone
                                      ? `Conteo realizado por ${othersInspectionReviewerName}`
                                      : `Pendiente: ${othersInspectionReviewerName} aun no realiza el conteo`}
                                  </span>
                                ) : isSolicitudClienteReminder && typeof onOpenSolicitudCliente === 'function' ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => {
                                      onOpenSolicitudCliente(normalizeId(reminder?.context?.id))
                                      onClose?.()
                                    }}
                                  >
                                    {isSolicitudClienteReviewed ? 'Ver solicitud' : 'Revisar solicitud'}
                                  </button>
                                ) : isSolicitudWebReminderRow && typeof onOpenSolicitudWeb === 'function' ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                                    onClick={() => {
                                      // El PATCH que marca `leido=true` en el backend lo hace
                                      // SolicitudesWeb.jsx al montar/abrir la solicitud, pero
                                      // ese cambio solo se refleja aqui hasta el siguiente poll
                                      // de /contacto-web/solicitudes/?leido=false (hasta 30s, y
                                      // sin recargar si el usuario no vuelve a esta pestana). Se
                                      // marca como visto de una vez para que la tarjeta deje de
                                      // verse "Pendiente" apenas se hace clic, sin esperar ese
                                      // poll -- cuando el poll real llegue, la tarjeta ya no
                                      // estara en las solicitudes no leidas y desaparecera sola.
                                      onMarkReminderSeen?.(reminder.id)
                                      onOpenSolicitudWeb(normalizeId(reminder?.context?.id))
                                      onClose?.()
                                    }}
                                  >
                                    Ver solicitud
                                  </button>
                                ) : status.canMarkSeen && !isGarantiaApprovalReminder(reminder) && !isGarantiaResultReminder(reminder) ? (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__mark-seen"
                                    onClick={() => onMarkReminderSeen?.(reminder.id)}
                                  >
                                    Marcar como visto
                                  </button>
                                ) : isSpecialReminder && !canResolveDecision ? (
                                  <span className="recordatorios-popup__action-placeholder">Decisión registrada</span>
                                ) : null}
                              </div>
                            </div>
                            {isUrgenteReminder && (
                              <span className="recordatorios-popup__urgente-dot" data-title="Pedido por Uber"><UberIcon size={16} /></span>
                            )}
                          </article>
                        ) }
                    })
                      .sort((a, b) => (a.colorRank - b.colorRank) || (a.reminderIndex - b.reminderIndex))
                      .map((entry) => entry.node)
                  )}
                </div>
              </>
            </section>
        </div>

        {activeDecisionReminder && (
          <div className="recordatorios-popup__decision-overlay" onMouseDown={() => closeDecisionPanel()}>
            <div className="recordatorios-popup__decision-card" onMouseDown={(event) => event.stopPropagation()}>
              <header className="recordatorios-popup__decision-head">
                <div>
                  <h4 className="recordatorios-popup__decision-title">
                    {activeDecisionIsGarantia ? 'Solicitud de Garantía' : (
                      <>
                        Traslado
                        {getTransferContextPresentation(activeDecisionReminder).reference && (
                          <>: {getTransferContextPresentation(activeDecisionReminder).reference}</>
                        )}
                      </>
                    )}
                    {Boolean(activeDecisionReminder?.context?.urgente) && (
                      <span className="recordatorios-popup__urgente-dot recordatorios-popup__urgente-dot--decision" data-title="Pedido por Uber"><UberIcon size={18} /></span>
                    )}
                  </h4>
                  {/* Traslado: los datos van en una linea bajo el titulo, como
                      "Fecha:" en la inspeccion, en vez de tres bloques apilados. */}
                  {!activeDecisionIsGarantia && !decisionLoading && (
                    <p className="recordatorios-popup__decision-meta">
                      <span>Fecha: <strong>{decisionDetail?.fecha ? formatDate(decisionDetail.fecha) : '-'}</strong></span>
                      <span>Solicita: <strong>{decisionDetail?.sucursal_solicitante || '-'}</strong></span>
                      <span>Envía: <strong>{decisionDetail?.sucursal_proveedora || '-'}</strong></span>
                      <span>
                        Salida:{' '}
                        <strong className={decisionDetail?.tipo_envio === 'envio_cliente' || decisionDetail?.tipo_envio === 'envio_provincia' ? 'recordatorios-popup__tipo-envio is-especial' : 'recordatorios-popup__tipo-envio'}>
                          {tipoEnvioLabel(decisionDetail?.tipo_envio)}
                        </strong>
                      </span>
                    </p>
                  )}
                  {(() => {
                    const tipo = String(decisionDetail?.tipo_envio || '')
                    const especial = tipo === 'envio_cliente' || tipo === 'envio_provincia'
                    const solicitudId = String(decisionDetail?.id ?? '')
                    const abierto = !activeDecisionIsGarantia && !decisionLoading && especial && Boolean(solicitudId)
                      && !tipoEnvioAvisado.has(solicitudId)
                    return (
                      <ConfirmDialog
                        open={abierto}
                        title={tipo === 'envio_provincia' ? 'Envío a provincia' : 'Envío a cliente'}
                        message={tipo === 'envio_provincia'
                          ? 'Recuerda: esta es una salida de envío a provincia.'
                          : 'Recuerda: esta es una salida de envío a cliente.'}
                        confirmLabel="Entendido"
                        hideCancel
                        onConfirm={() => setTipoEnvioAvisado((prev) => new Set(prev).add(solicitudId))}
                        onCancel={() => setTipoEnvioAvisado((prev) => new Set(prev).add(solicitudId))}
                      />
                    )
                  })()}
                </div>
                <button
                  type="button"
                  className="recordatorios-popup__close"
                  onClick={closeDecisionPanel}
                  aria-label="Cerrar decisión"
                >
                  <X />
                </button>
              </header>

              <div className="recordatorios-popup__decision-body">
                {decisionLoading && (
                  <p className="recordatorios-popup__decision-muted">
                    <Loader2 />
                    Cargando detalle de solicitud...
                  </p>
                )}

                {!decisionLoading && (
                  <>
                    {activeDecisionIsGarantia && (
                      <div className="recordatorios-popup__decision-grid">
                        <label>
                          <span>Fecha</span>
                          <strong>{decisionDetail?.fecha ? formatDate(decisionDetail.fecha) : '-'}</strong>
                        </label>
                        <label>
                          <span>Sucursal</span>
                          <strong>{decisionDetail?.sucursal || '-'}</strong>
                        </label>
                      </div>
                    )}

                    {/* Scroll propio para que los titulos de las columnas queden fijos. */}
                    <div className="recordatorios-popup__decision-table-wrap recordatorios-popup__decision-table-wrap--sticky">
                      <table className={`recordatorios-popup__decision-table${!activeDecisionIsGarantia && !isEditingSolicitud ? ' recordatorios-popup__decision-table--traslado' : ''}`}>
                        <thead>
                          <tr>
                            <th>Código</th>
                            <th>Producto</th>
                            <th className="recordatorios-popup__decision-cell--center">Cantidad</th>
                            {!activeDecisionIsGarantia && !isEditingSolicitud && (
                              <>
                                <th>Ubicación</th>
                                <th className="recordatorios-popup__decision-cell--center">Mapa</th>
                                <th className="recordatorios-popup__decision-cell--center">Separado</th>
                                <th className="recordatorios-popup__decision-cell--center">Rechazar</th>
                              </>
                            )}
                            {isEditingSolicitud && <th className="recordatorios-popup__decision-cell--center">Quitar</th>}
                          </tr>
                        </thead>
                        <tbody>
                          {isEditingSolicitud ? (
                            <>
                              {!editDetalles.length && (
                                <tr>
                                  <td colSpan={4}>Sin productos en esta solicitud.</td>
                                </tr>
                              )}
                              {editDetalles.map((detalle) => (
                                <tr key={detalle.id}>
                                  <td>{detalle?.producto_codigo || '-'}</td>
                                  <td>{detalle?.producto_nombre || '-'}</td>
                                  <td className="recordatorios-popup__decision-cell--center">
                                    <input
                                      type="text"
                                      inputMode="numeric"
                                      className="recordatorios-popup__decision-cantidad-input"
                                      value={detalle.cantidad}
                                      onChange={(event) => handleEditCantidadChange(detalle.id, event.target.value)}
                                      disabled={editSubmitting}
                                    />
                                  </td>
                                  <td className="recordatorios-popup__decision-cell--center">
                                    <button
                                      type="button"
                                      className="recordatorios-popup__icon-button"
                                      onClick={() => handleRemoveEditDetalle(detalle.id)}
                                      disabled={editSubmitting}
                                      aria-label={`Quitar ${detalle?.producto_codigo || 'producto'} de la solicitud`}
                                    >
                                      <X size={14} />
                                    </button>
                                  </td>
                                </tr>
                              ))}
                            </>
                          ) : (
                            <>
                              {!decisionDetalles.length && (
                                <tr>
                                  <td colSpan={activeDecisionIsGarantia ? 3 : 7}>Sin productos en esta solicitud.</td>
                                </tr>
                              )}
                              {decisionDetalles.map((detalle) => {
                                const detalleId = normalizeId(detalle?.id)
                                const ubicacionesAbierta = Boolean(detalleId) && ubicacionesHover?.detalleId === detalleId
                                const estadoBloqueado = !canSubmitDecision || decisionSubmitting || verificandoDetalleId === detalleId
                                return (
                                  <React.Fragment key={detalle.id || `${detalle.producto_id}-${detalle.cantidad}`}>
                                    <tr className={[
                                      detalle?.no_enviar ? 'recordatorios-popup__decision-row--no-enviar' : '',
                                      detalle?.importante ? 'recordatorios-popup__decision-row--importante' : '',
                                    ].filter(Boolean).join(' ') || undefined}>
                                      <td>
                                        <span className="recordatorios-popup__decision-codigo">
                                          {detalle?.importante && (
                                            <span
                                              className="recordatorios-popup__decision-star"
                                              data-title="Importante para quien pidió: si lo rechazas, se rechaza toda la solicitud."
                                              aria-label="Producto importante"
                                            >
                                              ★
                                            </span>
                                          )}
                                          <span>{detalle?.producto_codigo || '-'}</span>
                                          {!activeDecisionIsGarantia && detalleId && (
                                            <button
                                              type="button"
                                              className={`recordatorios-popup__decision-info${ubicacionesAbierta ? ' is-active' : ''}`}
                                              onPointerDown={(event) => { ubicacionesPointerRef.current = event.pointerType }}
                                              onPointerEnter={(event) => { if (event.pointerType === 'mouse') showUbicacionesHover(event, detalle) }}
                                              onPointerLeave={(event) => { if (event.pointerType === 'mouse') hideUbicacionesHover() }}
                                              onClick={(event) => {
                                                if (ubicacionesPointerRef.current === 'mouse') return
                                                if (ubicacionesAbierta) hideUbicacionesHover()
                                                else showUbicacionesHover(event, detalle, { immediate: true })
                                              }}
                                              aria-expanded={ubicacionesAbierta}
                                              aria-label={`Ver todas las ubicaciones de ${detalle?.producto_codigo || 'este producto'}`}
                                            >
                                              <Info size={15} />
                                            </button>
                                          )}
                                        </span>
                                      </td>
                                      <td>
                                        {detalle?.producto_nombre || '-'}
                                        {detalle?.no_enviar && (
                                          <span className="recordatorios-popup__decision-motivo">
                                            Rechazado{RECHAZO_MOTIVO_LABELS[detalle?.motivo_no_envio_tipo] && detalle?.motivo_no_envio_tipo !== 'otro' ? '' : ` (${RECHAZO_MOTIVO_LABELS.otro})`}: {detalle?.motivo_no_envio || 'sin motivo'}
                                            {canSubmitDecision && (
                                              <button
                                                type="button"
                                                className="recordatorios-popup__decision-motivo-edit"
                                                onClick={() => openNoEnviarModal(detalle)}
                                                disabled={estadoBloqueado}
                                              >
                                                Cambiar
                                              </button>
                                            )}
                                          </span>
                                        )}
                                      </td>
                                      <td className="recordatorios-popup__decision-cell--center">
                                        <strong>{detalle?.cantidad || '-'}</strong>
                                      </td>
                                      {!activeDecisionIsGarantia && (
                                        <>
                                          <td className="recordatorios-popup__decision-ubicacion">
                                            {detalle?.ubicacion_bodega || detalle?.ubicacion_division || detalle?.ubicacion_subdivision ? (
                                              <>
                                                <span>{detalle?.ubicacion_bodega || '-'}</span>
                                                <strong>{[detalle?.ubicacion_division, detalle?.ubicacion_subdivision].filter(Boolean).join(' · ') || '-'}</strong>
                                              </>
                                            ) : '-'}
                                          </td>
                                          <td className="recordatorios-popup__decision-cell--center">
                                            {detalle?.ubicacion_bodega_layout ? (
                                              <BodegaLocationPreview
                                                bodega={detalle.ubicacion_bodega_layout}
                                                divisionName={detalle.ubicacion_division}
                                                subdivisionName={detalle.ubicacion_subdivision}
                                                darkMode={darkMode}
                                              />
                                            ) : (
                                              '-'
                                            )}
                                          </td>
                                          {/* El texto de cada control solo se ve en la
                                              tarjeta de tablet (ahi no hay titulos de columna). */}
                                          <td className="recordatorios-popup__decision-cell--center recordatorios-popup__decision-cell--separado">
                                            <label className={`recordatorios-popup__decision-toggle recordatorios-popup__decision-toggle--separado${detalle?.verificado ? ' is-checked' : ''}${estadoBloqueado ? ' is-disabled' : ''}`}>
                                              <input
                                                type="checkbox"
                                                className="recordatorios-popup__decision-checkbox"
                                                checked={Boolean(detalle?.verificado)}
                                                disabled={estadoBloqueado}
                                                onChange={() => handleToggleDetalleVerificado(detalle)}
                                                aria-label={`Marcar ${detalle?.producto_codigo || 'producto'} como separado`}
                                              />
                                              <span className="recordatorios-popup__decision-toggle-text" aria-hidden="true">Separado</span>
                                            </label>
                                          </td>
                                          <td className="recordatorios-popup__decision-cell--center recordatorios-popup__decision-cell--rechazar">
                                            <label className={`recordatorios-popup__decision-toggle recordatorios-popup__decision-toggle--rechazar${detalle?.no_enviar ? ' is-checked' : ''}${estadoBloqueado ? ' is-disabled' : ''}`}>
                                              <button
                                                type="button"
                                                role="checkbox"
                                                aria-checked={Boolean(detalle?.no_enviar)}
                                                className={`recordatorios-popup__decision-x${detalle?.no_enviar ? ' is-checked' : ''}`}
                                                disabled={estadoBloqueado}
                                                onClick={() => handleToggleDetalleNoEnviar(detalle)}
                                                aria-label={`Rechazar ${detalle?.producto_codigo || 'producto'}`}
                                                title={detalle?.no_enviar ? 'Quitar el rechazo' : 'Rechazar este producto (pide el motivo)'}
                                              >
                                                {detalle?.no_enviar && <X strokeWidth={3} />}
                                              </button>
                                              <span className="recordatorios-popup__decision-toggle-text" aria-hidden="true">Rechazar</span>
                                            </label>
                                          </td>
                                        </>
                                      )}
                                    </tr>
                                  </React.Fragment>
                                )
                              })}
                            </>
                          )}
                        </tbody>
                      </table>
                    </div>

                    {!activeDecisionIsGarantia && Array.isArray(decisionDetail?.detalles_no_enviados) && decisionDetail.detalles_no_enviados.length > 0 && (
                      <div className="recordatorios-popup__decision-no-enviados">
                        <span>Rechazados</span>
                        <ul>
                          {decisionDetail.detalles_no_enviados.map((item, index) => (
                            <li key={`${item?.producto_id || 'x'}-${index}`}>
                              <strong>{item?.producto_codigo || item?.producto_nombre || '-'}</strong>
                              {item?.producto_nombre && item?.producto_codigo ? ` ${item.producto_nombre}` : ''}
                              {` · x${item?.cantidad ?? 0}`}
                              {' — '}{item?.motivo || 'sin motivo'}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <label className="recordatorios-popup__decision-description">
                      <span>Nota</span>
                      <p>{String(decisionDetail?.descripcion || '').trim() || '-'}</p>
                    </label>
                  </>
                )}

                {decisionError && <p className="recordatorios-popup__error">{decisionError}</p>}
                {isEditingSolicitud && editError && <p className="recordatorios-popup__error">{editError}</p>}
              </div>

              <div className="recordatorios-popup__decision-actions">
                {isEditingSolicitud ? (
                  <div className="recordatorios-popup__decision-actions-row">
                    <button
                      type="button"
                      className="recordatorios-popup__button recordatorios-popup__button--ghost"
                      onClick={handleCancelEditSolicitud}
                      disabled={editSubmitting}
                    >
                      Cancelar
                    </button>
                    <button
                      type="button"
                      className="recordatorios-popup__button recordatorios-popup__decision-button recordatorios-popup__decision-button--accept"
                      onClick={handleSaveEditSolicitud}
                      disabled={editSubmitting}
                    >
                      {editSubmitting ? 'Guardando...' : 'Guardar cambios'}
                    </button>
                  </div>
                ) : (
                  <>
                    {canSubmitDecision && !activeDecisionIsGarantia && acceptBlockedReason && (
                      <p className="recordatorios-popup__decision-hint">*{acceptBlockedReason}</p>
                    )}
                    {canSubmitDecision && !activeDecisionIsGarantia && canAcceptDecision && detallesNoEnviadosCount > 0 && (
                      <p className="recordatorios-popup__decision-hint">
                        {importantesRechazados.length > 0
                          ? `*${importantesRechazados.map((detalle) => detalle?.producto_codigo || 'Producto').join(', ')} ${importantesRechazados.length === 1 ? 'es importante' : 'son importantes'} (★) para quien pidió: al rechazar${importantesRechazados.length === 1 ? 'lo' : 'los'} se rechaza toda la solicitud.`
                          : todosNoEnviados
                          ? '*Todos los productos están rechazados: se rechazará la solicitud con el motivo de cada uno.'
                          : `*Se aceptará parcialmente: ${detallesNoEnviadosCount} producto${detallesNoEnviadosCount === 1 ? '' : 's'} rechazado${detallesNoEnviadosCount === 1 ? '' : 's'}.`}
                      </p>
                    )}
                    {canSubmitDecision && (
                      <div className="recordatorios-popup__decision-actions-row">
                        {/* Un traslado se rechaza por producto (columna Rechazar); el
                            boton de rechazo general queda solo para garantias. */}
                        {activeDecisionIsGarantia && (
                          <button
                            type="button"
                            className="recordatorios-popup__button recordatorios-popup__decision-button recordatorios-popup__decision-button--reject"
                            onClick={handleRejectButtonClick}
                            disabled={decisionSubmitting || decisionLoading}
                          >
                            {decisionSubmittingAction === 'rechazar' ? 'Rechazando...' : 'Rechazar'}
                          </button>
                        )}
                        {isCurrentUserAdmin && !activeDecisionIsGarantia && (
                          <button
                            type="button"
                            className="recordatorios-popup__button recordatorios-popup__decision-button recordatorios-popup__decision-button--edit"
                            onClick={handleStartEditSolicitud}
                            disabled={decisionSubmitting || decisionLoading}
                          >
                            Editar solicitud
                          </button>
                        )}
                        <button
                          type="button"
                          className={`recordatorios-popup__button recordatorios-popup__decision-button recordatorios-popup__decision-button--${todosNoEnviados ? 'reject' : 'accept'}`}
                          onClick={() => activeDecisionIsGarantia ? handleGarantiaDecision('aceptar') : handleTransferDecision('aceptar')}
                          disabled={decisionSubmitting || decisionLoading || !canAcceptDecision}
                          title={acceptBlockedReason}
                        >
                          {decisionSubmittingAction === 'aceptar'
                            ? (todosNoEnviados ? 'Rechazando...' : 'Aceptando...')
                            : todosNoEnviados
                              ? 'Rechazar solicitud'
                              : detallesNoEnviadosCount > 0 ? 'Aceptar parcialmente' : 'Aceptar'}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>

              {ubicacionesHover && createPortal(
                <div
                  ref={ubicacionesHoverCardRef}
                  className={`recordatorios-popup__ubicaciones-card${darkMode ? ' is-dark' : ''}`}
                  style={{
                    top: ubicacionesHoverPos?.top ?? ubicacionesHover.triggerBottom + 4,
                    left: ubicacionesHoverPos?.left ?? ubicacionesHover.triggerLeft,
                    visibility: ubicacionesHoverPos ? 'visible' : 'hidden',
                  }}
                >
                  {ubicacionesHover.data === 'loading' ? (
                    <div className="recordatorios-popup__ubicaciones-card-message">Cargando ubicaciones...</div>
                  ) : !ubicacionesHover.data ? (
                    <div className="recordatorios-popup__ubicaciones-card-message">No se pudo cargar la información.</div>
                  ) : (
                    <>
                      <div className="recordatorios-popup__ubicaciones-card-title">
                        {ubicacionesHover.data.producto_codigo} en {ubicacionesHover.data.sucursal_proveedora}
                      </div>
                      {!ubicacionesHover.data.ubicaciones?.length ? (
                        <div className="recordatorios-popup__ubicaciones-card-message">Sin stock en ninguna ubicación.</div>
                      ) : (
                        <table className="recordatorios-popup__ubicaciones-card-table">
                          <thead>
                            <tr>
                              <th>Bodega</th>
                              <th>División</th>
                              <th>Subdivisión</th>
                              <th>Cant.</th>
                            </tr>
                          </thead>
                          <tbody>
                            {ubicacionesHover.data.ubicaciones.map((ubicacion) => (
                              <tr key={ubicacion.id}>
                                <td>{ubicacion.bodega || '-'}</td>
                                <td>{ubicacion.division || '-'}</td>
                                <td>{ubicacion.subdivision || '-'}</td>
                                <td>{ubicacion.cantidad}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                      <div className="recordatorios-popup__ubicaciones-card-foot">
                        <span>Total: <strong>{ubicacionesHover.data.total}</strong></span>
                        <span>Disponible para traslado: <strong>{ubicacionesHover.data.disponible}</strong></span>
                      </div>
                    </>
                  )}
                </div>,
                getAppPortalRoot()
              )}

              {noEnviarModal && (() => {
                const guardando = Boolean(verificandoDetalleId)
                const cerrar = () => { if (!guardando) { setNoEnviarModal(null); setNoEnviarError(''); setConteoError('') } }
                const ubicacionesState = noEnviarModal.ubicaciones
                const opcionesSucursal = Array.isArray(ubicacionesState?.data?.ubicaciones_sucursal)
                  ? ubicacionesState.data.ubicaciones_sucursal
                  : []
                const totalContado = noEnviarModal.conteo.reduce(
                  (sum, row) => sum + (/^\d+$/.test(String(row.cantidad).trim()) ? Number(row.cantidad) : 0),
                  0
                )
                return (
                  <>
                  <div className="recordatorios-popup__reject-overlay" onMouseDown={cerrar}>
                    <div className="recordatorios-popup__reject-card" onMouseDown={(event) => event.stopPropagation()}>
                      <header className="recordatorios-popup__reject-head">
                        <h5>Rechazar {noEnviarModal.detalle?.producto_codigo || 'producto'}</h5>
                        <button
                          type="button"
                          className="recordatorios-popup__close"
                          onClick={cerrar}
                          disabled={guardando}
                          aria-label="Cerrar rechazo del producto"
                        >
                          <X />
                        </button>
                      </header>

                      <div className="recordatorios-popup__reject-body recordatorios-popup__reject-body--scroll">
                        <p className="recordatorios-popup__no-enviar-producto">
                          {noEnviarModal.detalle?.producto_nombre || '-'} · Pedido: {noEnviarModal.detalle?.cantidad ?? '-'}
                        </p>
                        {noEnviarModal.detalle?.importante && (
                          <BlockerNotice
                            title="Este producto es importante para quien pidió (★)"
                            reason="Quien pidió lo marcó como importante: si lo rechazas, aunque sea por no tener la cantidad completa, se rechaza toda la solicitud y no se envía nada."
                          />
                        )}
                        <p className="recordatorios-popup__no-enviar-titulo">¿Por qué lo rechazas?</p>
                        <div className="recordatorios-popup__no-enviar-motivos" role="radiogroup" aria-label="Motivo del rechazo">
                          {RECHAZO_MOTIVOS.map((opcion) => (
                            <div
                              key={opcion.value}
                              className={`recordatorios-popup__no-enviar-motivo${noEnviarModal.motivoTipo === opcion.value ? ' is-selected' : ''}`}
                            >
                              <label>
                                <input
                                  type="radio"
                                  name="rechazo-motivo"
                                  value={opcion.value}
                                  checked={noEnviarModal.motivoTipo === opcion.value}
                                  onChange={() => handleSelectMotivoRechazo(opcion.value)}
                                  disabled={guardando}
                                />
                                <span>{opcion.label}</span>
                              </label>
                              <InfoHint label={`Qué significa ${opcion.label}`} darkMode={darkMode}>
                                <p><strong>{opcion.label}</strong></p>
                                <p>{opcion.info}</p>
                              </InfoHint>
                            </div>
                          ))}
                        </div>

                        {/* "No tengo": el conteo se hace en su propio modal; aqui solo
                            el resumen y el boton para volver a abrirlo. */}
                        {noEnviarModal.motivoTipo === 'no_tengo' && (
                          <div className="recordatorios-popup__conteo-resumen">
                            {validarConteo(noEnviarModal) ? (
                              <p className="recordatorios-popup__conteo-ayuda">Falta contar este producto en sus ubicaciones.</p>
                            ) : (
                              <ul>
                                {noEnviarModal.conteo.map((row) => (
                                  <li key={row.key}>
                                    <span>{row.label || opcionesSucursal.find((o) => o.subdivision_id === row.subdivision_id)?.label || '-'}</span>
                                    <strong>{row.cantidad}</strong>
                                  </li>
                                ))}
                                {noEnviarModal.conteo.length === 0 && <li><span>Sin ubicaciones: se registra que hay 0</span><strong>0</strong></li>}
                              </ul>
                            )}
                            <div className="recordatorios-popup__conteo-pie">
                              <button type="button" className="recordatorios-popup__decision-motivo-edit" onClick={abrirConteo} disabled={guardando}>
                                {validarConteo(noEnviarModal) ? 'Contar ahora' : 'Editar conteo'}
                              </button>
                              <span>Total contado: <strong>{totalContado}</strong></span>
                            </div>
                          </div>
                        )}

                        {noEnviarModal.motivoTipo && (
                          <label className="recordatorios-popup__field recordatorios-popup__field--full">
                            <span>{noEnviarModal.motivoTipo === 'otro' ? 'Nota (obligatoria)' : 'Nota (opcional)'}</span>
                            <textarea
                              value={noEnviarModal.nota}
                              onChange={(event) => {
                                const value = event.target.value
                                setNoEnviarModal((prev) => (prev ? { ...prev, nota: value } : prev))
                              }}
                              placeholder={noEnviarModal.motivoTipo === 'otro'
                                ? 'Explica por qué rechazas este producto'
                                : 'Algo más que deba saber quien pidió el traslado'}
                              disabled={guardando}
                            />
                          </label>
                        )}
                        {noEnviarError && <p className="recordatorios-popup__error">{noEnviarError}</p>}
                      </div>

                      <div className="recordatorios-popup__reject-actions">
                        <button
                          type="button"
                          className="recordatorios-popup__button recordatorios-popup__button--ghost"
                          onClick={cerrar}
                          disabled={guardando}
                        >
                          Cancelar
                        </button>
                        <button
                          type="button"
                          className="recordatorios-popup__button recordatorios-popup__decision-button recordatorios-popup__decision-button--reject"
                          onClick={handleConfirmNoEnviar}
                          disabled={guardando || Boolean(noEnviarModal.motivoTipo === 'no_tengo' && !ubicacionesState?.data)}
                        >
                          {guardando ? 'Guardando...' : 'Rechazar producto'}
                        </button>
                      </div>
                    </div>
                  </div>

                  {noEnviarModal.contando && (() => {
                    const filas = noEnviarModal.conteo
                    const contadas = filas.filter((row) => /^\d+$/.test(String(row.cantidad).trim())).length
                    const unicos = (lista, idKey, nombreKey) => {
                      const vistos = new Map()
                      lista.forEach((o) => { if (!vistos.has(o[idKey])) vistos.set(o[idKey], o[nombreKey]) })
                      return [...vistos.entries()].map(([id, nombre]) => ({ id, nombre }))
                    }
                    const bodegas = unicos(opcionesSucursal, 'bodega_id', 'bodega')
                    // Enter pasa al siguiente campo de conteo, como en la inspeccion.
                    const irAlSiguiente = (event) => {
                      if (event.key !== 'Enter') return
                      event.preventDefault()
                      const inputs = [...document.querySelectorAll('[data-conteo-input]')]
                      const next = inputs[inputs.indexOf(event.currentTarget) + 1]
                      if (next) next.focus()
                      else terminarConteo()
                    }
                    return (
                      <div className="recordatorios-popup__reject-overlay recordatorios-popup__conteo-overlay" onMouseDown={cancelarConteo}>
                        <div className="recordatorios-popup__reject-card recordatorios-popup__conteo-card" onMouseDown={(event) => event.stopPropagation()}>
                          <header className="recordatorios-popup__reject-head">
                            <div>
                              <h5>Contar {noEnviarModal.detalle?.producto_codigo || 'producto'}</h5>
                              <p className="recordatorios-popup__conteo-sub">
                                {noEnviarModal.detalle?.producto_nombre || '-'} · Pedido: {noEnviarModal.detalle?.cantidad ?? '-'}
                              </p>
                            </div>
                            <button type="button" className="recordatorios-popup__close" onClick={cancelarConteo} aria-label="Cerrar conteo">
                              <X />
                            </button>
                          </header>

                          <div className="recordatorios-popup__reject-body recordatorios-popup__reject-body--scroll">
                            <p className="recordatorios-popup__conteo-ayuda">
                              Cuenta lo que hay en cada ubicación y escribe la cantidad (0 si no hay ninguna). Queda como una revisión de inventario a tu nombre.
                            </p>

                            {ubicacionesState?.loading ? (
                              <p className="recordatorios-popup__decision-muted"><Loader2 />Cargando ubicaciones...</p>
                            ) : ubicacionesState?.error ? (
                              <p className="recordatorios-popup__error">
                                {ubicacionesState.error}{' '}
                                <button type="button" className="recordatorios-popup__decision-motivo-edit" onClick={() => loadNoTengoUbicaciones(noEnviarModal.detalle)}>
                                  Reintentar
                                </button>
                              </p>
                            ) : ubicacionesState?.data ? (
                              <>
                                {filas.length > 0 && (
                                  <div className="recordatorios-popup__conteo-progreso" aria-label={`${contadas} de ${filas.length} ubicaciones contadas`}>
                                    <div style={{ width: `${(contadas / filas.length) * 100}%` }} />
                                  </div>
                                )}
                                <div className="recordatorios-popup__conteo-tabla" role="table">
                                  <div className="recordatorios-popup__conteo-fila recordatorios-popup__conteo-fila--head" role="row">
                                    <span aria-label="Contada" />
                                    <span>Ubicación</span>
                                    <span>Contado</span>
                                  </div>
                                  {filas.length === 0 && (
                                    <div className="recordatorios-popup__conteo-vacio">
                                      El sistema no tiene este producto en ninguna ubicación. Si lo encontraste en alguna, agrégala abajo; si no, se registra que hay 0.
                                    </div>
                                  )}
                                  {filas.map((row) => {
                                    const contada = /^\d+$/.test(String(row.cantidad).trim())
                                    const [bodegaNombre, ...resto] = String(row.label || '').split(' / ')
                                    const divisiones = unicos(opcionesSucursal.filter((o) => String(o.bodega_id) === String(row.bodega_id)), 'division_id', 'division')
                                    const subdivisiones = opcionesSucursal.filter((o) => (
                                      String(o.division_id) === String(row.division_id)
                                      && (o.subdivision_id === row.subdivision_id || !filas.some((other) => other.subdivision_id === o.subdivision_id))
                                    ))
                                    return (
                                      <div key={row.key} className={`recordatorios-popup__conteo-fila${contada ? ' is-contada' : ''}`} role="row">
                                        {/* Marcarla sin cantidad = no hay ninguna (0). */}
                                        <span>
                                          <input
                                            type="checkbox"
                                            className="recordatorios-popup__decision-checkbox"
                                            checked={contada}
                                            onChange={(event) => updateConteoRow(row.key, { cantidad: event.target.checked ? '0' : '' })}
                                            aria-label={contada ? 'Desmarcar ubicación' : 'Marcar: no hay ninguna'}
                                            title={contada ? 'Contada' : 'Marcar: no hay ninguna (0)'}
                                          />
                                        </span>
                                        <span className="recordatorios-popup__conteo-ubicacion-celda">
                                          {row.fija ? (
                                            <>
                                              <small>{bodegaNombre}</small>
                                              <strong>{resto.join(' · ') || '-'}</strong>
                                            </>
                                          ) : (
                                            <span className="recordatorios-popup__conteo-selects">
                                              <select
                                                value={row.bodega_id || ''}
                                                onChange={(event) => updateConteoRow(row.key, { bodega_id: event.target.value, division_id: '', subdivision_id: 0 })}
                                                aria-label="Bodega"
                                              >
                                                <option value="">Bodega</option>
                                                {bodegas.map((b) => <option key={b.id} value={b.id}>{b.nombre}</option>)}
                                              </select>
                                              <select
                                                value={row.division_id || ''}
                                                onChange={(event) => updateConteoRow(row.key, { division_id: event.target.value, subdivision_id: 0 })}
                                                disabled={!row.bodega_id}
                                                aria-label="División"
                                              >
                                                <option value="">División</option>
                                                {divisiones.map((d) => <option key={d.id} value={d.id}>{d.nombre}</option>)}
                                              </select>
                                              <select
                                                value={row.subdivision_id || ''}
                                                onChange={(event) => updateConteoRow(row.key, { subdivision_id: Number(event.target.value) || 0 })}
                                                disabled={!row.division_id}
                                                aria-label="Subdivisión"
                                              >
                                                <option value="">Subdivisión</option>
                                                {subdivisiones.map((s) => <option key={s.subdivision_id} value={s.subdivision_id}>{s.subdivision}</option>)}
                                              </select>
                                            </span>
                                          )}
                                        </span>
                                        <span className="recordatorios-popup__conteo-contado">
                                          <input
                                            type="text"
                                            inputMode="numeric"
                                            maxLength={5}
                                            data-conteo-input
                                            value={row.cantidad}
                                            onChange={(event) => updateConteoRow(row.key, { cantidad: event.target.value.replace(/\D/g, '') })}
                                            onKeyDown={irAlSiguiente}
                                            placeholder="-"
                                            aria-label={`Cantidad en ${row.label || 'la ubicación'}`}
                                          />
                                          {!row.fija && (
                                            <button
                                              type="button"
                                              className="recordatorios-popup__conteo-quitar"
                                              onClick={() => setNoEnviarModal((prev) => (
                                                prev ? { ...prev, conteo: prev.conteo.filter((other) => other.key !== row.key) } : prev
                                              ))}
                                              aria-label="Quitar ubicación"
                                              title="Quitar ubicación"
                                            >
                                              <X size={15} />
                                            </button>
                                          )}
                                        </span>
                                      </div>
                                    )
                                  })}
                                </div>
                                <button
                                  type="button"
                                  className="recordatorios-popup__conteo-agregar"
                                  onClick={agregarUbicacionConteo}
                                  disabled={opcionesSucursal.length === 0}
                                >
                                  + Agregar una ubicación donde lo encontraste
                                </button>
                                {ubicacionesState?.data && opcionesSucursal.length === 0 && (
                                  <BlockerNotice
                                    compact
                                    title="No se puede agregar otra ubicación"
                                    reason="Esta sucursal no tiene bodegas con divisiones y subdivisiones registradas. Créalas en Bodegas y aparecerán aquí."
                                    goTo="Bodegas"
                                  />
                                )}
                                <p className="recordatorios-popup__conteo-total">
                                  {contadas} de {filas.length} ubicaciones contadas · Total: <strong>{totalContado}</strong>
                                </p>
                              </>
                            ) : null}
                            {conteoError && <p className="recordatorios-popup__error">{conteoError}</p>}
                          </div>

                          <div className="recordatorios-popup__reject-actions">
                            <button type="button" className="recordatorios-popup__button recordatorios-popup__button--ghost" onClick={cancelarConteo}>
                              Cancelar
                            </button>
                            <button
                              type="button"
                              className="recordatorios-popup__button recordatorios-popup__decision-button recordatorios-popup__decision-button--accept"
                              onClick={terminarConteo}
                              disabled={!ubicacionesState?.data}
                            >
                              Listo
                            </button>
                          </div>
                        </div>
                      </div>
                    )
                  })()}
                  </>
                )
              })()}

              {isRejectReasonModalOpen && (
                <div className="recordatorios-popup__reject-overlay" onMouseDown={handleCloseRejectReasonModal}>
                  <div className="recordatorios-popup__reject-card" onMouseDown={(event) => event.stopPropagation()}>
                    <header className="recordatorios-popup__reject-head">
                      <h5>Motivo de rechazo</h5>
                      <button
                        type="button"
                        className="recordatorios-popup__close"
                        onClick={handleCloseRejectReasonModal}
                        disabled={decisionSubmitting}
                        aria-label="Cerrar motivo de rechazo"
                      >
                        <X />
                      </button>
                    </header>

                    <div className="recordatorios-popup__reject-body">
                      <label className="recordatorios-popup__field recordatorios-popup__field--full">
                        <span>Nota (obligatoria)</span>
                        <textarea
                          value={rejectionReason}
                          onChange={(event) => setRejectionReason(event.target.value)}
                          placeholder="Explica por qué rechazas la solicitud"
                          disabled={decisionSubmitting}
                        />
                      </label>
                      {rejectReasonError && <p className="recordatorios-popup__error">{rejectReasonError}</p>}
                      {decisionError && <p className="recordatorios-popup__error">{decisionError}</p>}
                    </div>

                    <div className="recordatorios-popup__reject-actions">
                      <button
                        type="button"
                        className="recordatorios-popup__button recordatorios-popup__button--ghost"
                        onClick={handleCloseRejectReasonModal}
                        disabled={decisionSubmitting}
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        className="recordatorios-popup__button recordatorios-popup__decision-button recordatorios-popup__decision-button--reject"
                        onClick={handleConfirmRejectDecision}
                        disabled={decisionSubmitting || decisionLoading}
                      >
                        {decisionSubmittingAction === 'rechazar' ? 'Rechazando...' : 'Confirmar rechazo'}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {activeDetailReminder && (
          <div className="recordatorios-popup__detail-overlay" onMouseDown={() => setActiveDetailReminderId('')}>
            <div className="recordatorios-popup__detail-card" onMouseDown={(e) => e.stopPropagation()}>
              <header className="recordatorios-popup__detail-head">
                <div>
                  <h4>{isRandomInspectionAdminSummaryReminder(activeDetailReminder) ? 'Resumen de inspecciones' : formatReminderContext(activeDetailReminder)}</h4>
                  <p>
                    {formatTimelineFullDate(formatDateKey(activeDetailReminder?.date))}
                    {isRandomInspectionAdminSummaryReminder(activeDetailReminder) && ` · ${formatReminderTimeLabel(activeDetailReminder)}`}
                  </p>
                </div>
                <button
                  type="button"
                  className="recordatorios-popup__close"
                  onClick={() => setActiveDetailReminderId('')}
                  aria-label="Cerrar detalle"
                >
                  <X />
                </button>
              </header>

              <div className="recordatorios-popup__detail-body">
                {!isRandomInspectionAdminSummaryReminder(activeDetailReminder) && (
                  <div className="recordatorios-popup__detail-row">
                    <span>Hora</span>
                    <strong>{formatReminderTimeLabel(activeDetailReminder)}</strong>
                  </div>
                )}

                {!isRandomInspectionAdminSummaryReminder(activeDetailReminder) && (
                  <div className="recordatorios-popup__detail-row">
                    <span>Estado</span>
                    {activeDetailReminderStatus && (
                      <span className={`recordatorios-popup__status recordatorios-popup__status--${activeDetailReminderStatus.className}`}>
                        {activeDetailReminderStatus.label}
                      </span>
                    )}
                  </div>
                )}

                {!isRandomInspectionAdminSummaryReminder(activeDetailReminder) && (
                  <div className="recordatorios-popup__detail-description">
                    <span>Nota</span>
                    <p>{activeDetailReminderDescription}</p>
                  </div>
                )}

                {isRandomInspectionAdminSummaryReminder(activeDetailReminder) && Array.isArray(activeDetailReminder?.context?.detalle_usuarios) && activeDetailReminder.context.detalle_usuarios.length > 0 && (
                  <div className="recordatorios-popup__inspection-detail-wrap">
                    <table className="recordatorios-popup__inspection-detail-table">
                      <thead>
                        <tr>
                          <th className="recordatorios-popup__inspection-detail-th-estado">Estado</th>
                          <th className="recordatorios-popup__inspection-detail-th-usuario">Usuario</th>
                          <th className="recordatorios-popup__inspection-detail-th-nota">Nota</th>
                          <th className="recordatorios-popup__inspection-detail-th-accion">Acción</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeDetailReminder.context.detalle_usuarios.map((u) => {
                          const isDone = u.completada || u.disculpada
                          const status = getInspectionUserStatus(u, activeDetailReminder?.date)
                          const discuseKey = `${u.id}:${activeDetailReminder?.context?.id}`
                          const isDiscusing = discusingUserId === discuseKey
                          const notaGeneral = String(u?.nota_general || '').trim()
                          return (
                            <tr
                              key={u.id}
                              className={`recordatorios-popup__inspection-detail-tr recordatorios-popup__inspection-detail-tr--${status.key}`}
                            >
                              <td className="recordatorios-popup__inspection-detail-td-icon">{status.icon}</td>
                              <td className="recordatorios-popup__inspection-detail-td-name">
                                {u.name}
                                {status.label && (
                                          <span className="recordatorios-popup__inspection-summary-progress">
                                            {status.live && <span className="recordatorios-popup__live-dot" aria-label="Contando ahora" />}
                                            {status.label}
                                          </span>
                                        )}
                              </td>
                              <td className="recordatorios-popup__inspection-detail-td-nota" title={notaGeneral}>
                                {notaGeneral || '-'}
                              </td>
                              <td className="recordatorios-popup__inspection-detail-td-action">
                                {!isDone && (
                                  <button
                                    type="button"
                                    className="recordatorios-popup__inspection-summary-btn"
                                    onClick={() => void handleDisculpar(activeDetailReminder, u.id)}
                                    disabled={!!discusingUserId}
                                  >
                                    {isDiscusing ? '...' : 'Dejar pasar'}
                                  </button>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {activeDetailIsTransferIssue && activeDetailIssuesLoading && (
                  <div className="recordatorios-popup__detail-history">
                    <span>Productos con inconvenientes</span>
                    <div className="recordatorios-popup__loading">
                      <Loader2 />
                      <small>Cargando productos...</small>
                    </div>
                  </div>
                )}

                {activeDetailIsTransferIssue && !activeDetailIssuesLoading && (
                  <div className="recordatorios-popup__detail-history">
                    <span>Productos con inconvenientes</span>
                    <div className="recordatorios-popup__decision-table-wrap">
                      <table className="recordatorios-popup__decision-table">
                        <thead>
                          <tr>
                            <th>Código</th>
                            <th>Producto</th>
                            <th>Faltante</th>
                            <th>Estado</th>
                          </tr>
                        </thead>
                        <tbody>
                          {!activeDetailIssueRows.length && (
                            <tr>
                              <td colSpan={4}>No hay productos con inconvenientes para este recordatorio.</td>
                            </tr>
                          )}
                          {activeDetailIssueRows.map((issue) => (
                            <tr key={issue.id}>
                              <td>{issue.productoCodigo}</td>
                              <td>{issue.productoNombre}</td>
                              <td>{issue.cantidadFaltante}</td>
                              <td>{issue.estadoLabel}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {activeDetailIssuesError && (
                      <p className="recordatorios-popup__error">{activeDetailIssuesError}</p>
                    )}
                  </div>
                )}

                {/* Envio parcial: cada producto rechazado con su motivo. */}
                {activeDetailIsTransferContext && !activeDetailSolicitudLoading && (
                  <TrasladoRechazados
                    items={activeDetailSolicitud?.detalles_no_enviados}
                    enviados={activeDetailSolicitud?.detalles}
                    className={darkMode ? 'is-dark' : ''}
                  />
                )}

                {activeDetailIsTransferContext && activeDetailSolicitudLoading && (
                  <div className="recordatorios-popup__detail-history">
                    <span>Historial del traslado</span>
                    <div className="recordatorios-popup__loading">
                      <Loader2 />
                      <small>Cargando historial...</small>
                    </div>
                  </div>
                )}

                {!activeDetailSolicitudLoading && !!activeDetailTransferHistory.length && (
                  <div className="recordatorios-popup__detail-history">
                    <span>Historial del traslado</span>
                    <ol className="recordatorios-popup__detail-history-list">
                      {activeDetailTransferHistory.map((entry, index) => {
                        return (
                          <li
                            key={String(entry?.id || index)}
                            className={`recordatorios-popup__detail-history-item recordatorios-popup__detail-history-item--${entry.className}${entry.isPlaceholder ? ' recordatorios-popup__detail-history-item--upcoming' : ''}`}
                          >
                            <span className="recordatorios-popup__detail-history-point" aria-hidden="true" />
                            <div className="recordatorios-popup__detail-history-card">
                              <div className="recordatorios-popup__detail-history-top">
                                <span className={`recordatorios-popup__status recordatorios-popup__status--${entry.className}`}>
                                  {entry.label}
                                </span>
                                {!!entry.timestamp && (
                                  <span className="recordatorios-popup__detail-history-time">
                                    {Number.isFinite(Date.parse(entry.timestamp))
                                      ? formatDateTime(entry.timestamp)
                                      : '-'}
                                  </span>
                                )}
                              </div>
                              {!!entry.actorName && (
                                <small>Por {entry.actorName}</small>
                              )}
                              {!!entry.detailText && (
                                <p className="recordatorios-popup__detail-history-reason">{entry.detailText}</p>
                              )}
                            </div>
                          </li>
                        )
                      })}
                    </ol>
                  </div>
                )}

                <div className="recordatorios-popup__detail-grid">
                  <div className="recordatorios-popup__detail-row">
                    <span>Creador</span>
                    <strong>{activeDetailReminder?.creator?.name || 'Usuario'}</strong>
                  </div>
                  <div className="recordatorios-popup__detail-row">
                    <span>Dirigido a</span>
                    {activeDetailReminderRecipients.length ? (
                      <ul className="recordatorios-popup__detail-recipients">
                        {activeDetailReminderRecipients.map((recipientName, index) => (
                          <li key={`${recipientName}-${index}`}>{recipientName}</li>
                        ))}
                      </ul>
                    ) : (
                      <strong>-</strong>
                    )}
                  </div>
                </div>
              </div>

              {/* Ver traslado: quien pidio lo abre en Entradas; quien envia,
                  en Salidas una vez hecha la salida. Si no se puede, prueba
                  el otro modulo. */}
              {activeDetailIsTransferContext && !isTransferIssueReminder(activeDetailReminder) && activeDetailSolicitudId && (
                typeof onOpenTransferRequestInEntradas === 'function' || typeof onOpenTransferRequestInSalidas === 'function'
              ) && (
                <footer className="recordatorios-popup__detail-footer">
                  <button
                    type="button"
                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                    onClick={() => {
                      const proveedoraId = normalizeId(
                        activeDetailSolicitud?.sucursal_proveedora_id || activeDetailReminder?.context?.sucursal_proveedora_id
                      )
                      const soyProveedora = Boolean(proveedoraId) && currentReceiveBranchIdSet.has(proveedoraId)
                      const preferred = soyProveedora && normalizeId(activeDetailSolicitud?.movimiento_salida_id)
                        ? 'salidas'
                        : 'entradas'
                      void handleOpenTransferByPreferredTarget(activeDetailReminder, preferred)
                    }}
                    disabled={normalizeId(openingTransferReminderId) === normalizeId(activeDetailReminder?.id)}
                  >
                    {normalizeId(openingTransferReminderId) === normalizeId(activeDetailReminder?.id)
                      ? 'Abriendo...'
                      : 'Ver traslado'}
                  </button>
                </footer>
              )}

              {isTransferIssueReminder(activeDetailReminder) && activeDetailReminderStatus?.label === 'Pendiente' && (
                <footer className="recordatorios-popup__detail-footer">
                  <button
                    type="button"
                    className="recordatorios-popup__mark-seen recordatorios-popup__mark-seen--decision"
                    onClick={() => {
                      void handleOpenTransferIssueResolution(activeDetailReminder)
                    }}
                    disabled={normalizeId(openingTransferReminderId) === normalizeId(activeDetailReminder?.id)}
                  >
                    {normalizeId(openingTransferReminderId) === normalizeId(activeDetailReminder?.id)
                      ? 'Abriendo...'
                      : 'Resolver inconveniente'}
                  </button>
                </footer>
              )}
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}

export default RecordatoriosPopup
