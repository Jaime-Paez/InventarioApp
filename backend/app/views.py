import hashlib
import math
import random
import re
import json
import threading
import time as _time
from datetime import date as dt_date, datetime, timedelta, time as dt_time, timezone as dt_timezone
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import Case, Count, Exists, F, IntegerField, Max, OuterRef, Q, Sum, Value, When
from django.http import JsonResponse
from django.utils import timezone
from rest_framework import status
from rest_framework.exceptions import ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from configuracion.models import ConfiguracionSistema
from inventario.ajustes import registrar_ajuste_inventario
from inventario.models import Bodega, Division, Inventario, SubDivision
from usuarios.models import RolPermiso
from usuarios.sucursal_scope import get_allowed_sucursal_ids
from usuarios.utils import (
    build_full_permissions,
    get_permisos_efectivos,
    get_random_inspection_branch_ids,
    get_usuario_interno_por_correo,
    is_app_admin,
)

from .models import (
    InspeccionAleatoriaDiaria,
    InspeccionAleatoriaConfiguracion,
    InspeccionAleatoriaItem,
    ReminderState,
    TemporalConfirmado,
    UsuarioPreferencia,
)


def _normalize_id(value):
    if value is None:
        return ""
    return str(value).strip()


def _normalize_text(value):
    if value is None:
        return ""
    return str(value).strip()


def _normalize_context_type(value):
    normalized = _normalize_id(value).lower()
    if not normalized:
        return ""
    return re.sub(r"[\s-]+", "_", normalized)


def _purge_reminders_for_context(context_type, context_id):
    normalized_type = _normalize_context_type(context_type)
    normalized_id = _normalize_id(context_id)
    if not normalized_type or not normalized_id:
        return False

    with transaction.atomic():
        store = ReminderState.get_global(for_update=True)
        current = _normalize_reminder_list(store.payload)
        filtered = []
        changed = False
        for reminder in current:
            context = reminder.get("context")
            if not isinstance(context, dict):
                filtered.append(reminder)
                continue
            if (
                _normalize_context_type(context.get("type")) == normalized_type
                and _normalize_id(context.get("id")) == normalized_id
            ):
                changed = True
                continue
            filtered.append(reminder)
        if changed:
            store.payload = filtered
            store.save(update_fields=["payload", "updated_at"])
        return changed


def _get_permission_index_for_user(user):
    if user is None or not getattr(user, "is_authenticated", False):
        return {}

    if is_app_admin(user):
        permisos = build_full_permissions()
    else:
        email = str(getattr(user, "email", "") or "").strip().lower()
        usuario_interno = get_usuario_interno_por_correo(email)
        permisos = get_permisos_efectivos(usuario_interno, email)

    index = {}
    for permiso in permisos:
        module_key = permiso.get("modulo")
        if not module_key:
            continue

        current = index.get(
            module_key,
            {
                "puede_crear": False,
                "puede_leer": False,
                "puede_actualizar": False,
                "puede_eliminar": False,
            },
        )
        index[module_key] = {
            "puede_crear": current["puede_crear"] or bool(permiso.get("puede_crear")),
            "puede_leer": current["puede_leer"] or bool(permiso.get("puede_leer")),
            "puede_actualizar": current["puede_actualizar"]
            or bool(permiso.get("puede_actualizar")),
            "puede_eliminar": current["puede_eliminar"]
            or bool(permiso.get("puede_eliminar")),
        }

    return index


def _can_create_product_inventory_reminders(user):
    permission_index = _get_permission_index_for_user(user)
    products_permissions = permission_index.get(RolPermiso.Modulos.PRODUCTOS, {})
    return bool(products_permissions.get("puede_actualizar"))


def _parse_iso_timestamp(value):
    raw = _normalize_text(value)
    if not raw:
        return ""

    candidate = raw
    if candidate.endswith("Z"):
        candidate = f"{candidate[:-1]}+00:00"

    try:
        parsed = datetime.fromisoformat(candidate)
    except ValueError:
        return ""

    if timezone.is_naive(parsed):
        parsed = timezone.make_aware(parsed, timezone.get_current_timezone())

    return parsed.astimezone(dt_timezone.utc).isoformat().replace("+00:00", "Z")


def _iso_now():
    return timezone.now().astimezone(dt_timezone.utc).isoformat().replace("+00:00", "Z")


def _sanitize_recipient(raw):
    if not isinstance(raw, dict):
        return None

    recipient_id = _normalize_id(
        raw.get("id") or raw.get("usuario_id") or raw.get("user_id")
    )
    if not recipient_id:
        return None

    name = (
        _normalize_text(raw.get("name"))
        or _normalize_text(raw.get("nombre"))
        or _normalize_text(raw.get("label"))
        or "Usuario"
    )

    return {
        "id": recipient_id,
        "name": name,
    }


def _normalize_decision_status(value):
    normalized = _normalize_text(value).lower()
    if normalized in {"aceptada", "aprobada", "approved"}:
        return "aceptada"
    if normalized in {
        "enviado",
        "enviada",
        "en_traslado",
        "en traslado",
        "en_transito",
        "sent",
        "shipped",
    }:
        return "enviado"
    if normalized in {"rechazada", "rechazar", "rejected"}:
        return "rechazada"
    return "pendiente"


def _sanitize_recipient_list(raw_list):
    if not isinstance(raw_list, list):
        return []

    recipients = []
    seen_recipient_ids = set()
    for recipient_raw in raw_list:
        recipient = _sanitize_recipient(recipient_raw)
        if recipient is None:
            continue
        recipient_id = recipient["id"]
        if recipient_id in seen_recipient_ids:
            continue
        seen_recipient_ids.add(recipient_id)
        recipients.append(recipient)
    return recipients


def _sanitize_decision(raw):
    source = raw if isinstance(raw, dict) else {}
    return {
        "status": _normalize_decision_status(
            source.get("status") or source.get("estado")
        ),
        "reason": _normalize_text(source.get("reason") or source.get("motivo")),
        "by": _sanitize_recipient(source.get("by") or source.get("usuario")),
        "at": _parse_iso_timestamp(source.get("at") or source.get("fecha")),
        "assignedRecipients": _sanitize_recipient_list(
            source.get("assignedRecipients")
            or source.get("assigned_recipients")
            or source.get("recipients")
            or []
        ),
    }


def _normalize_transfer_history_stage(value):
    normalized = _normalize_text(value).lower()
    if normalized in {"pendiente", "solicitud", "creada", "solicitada"}:
        return "pendiente"
    if normalized in {"aceptada", "aprobada", "approved"}:
        return "aceptada"
    if normalized in {"rechazada", "rechazar", "rejected", "cancelada", "cancelado"}:
        return "rechazada"
    if normalized in {
        "enviado",
        "enviada",
        "en_traslado",
        "en traslado",
        "en_transito",
        "sent",
        "shipped",
    }:
        return "enviado"
    if normalized in {"completo", "recibido_completo", "llego_completo"}:
        return "completo"
    if normalized in {"incompleto", "recibido_incompleto", "llego_incompleto"}:
        return "incompleto"
    return ""


def _sanitize_transfer_history_entry(raw):
    if not isinstance(raw, dict):
        return None

    stage = _normalize_transfer_history_stage(
        raw.get("stage") or raw.get("status") or raw.get("key")
    )
    if not stage:
        return None

    at = _parse_iso_timestamp(raw.get("at") or raw.get("fecha"))
    if not at:
        at = _iso_now()

    return {
        "stage": stage,
        "label": _normalize_text(raw.get("label")),
        "description": _normalize_text(raw.get("description") or raw.get("descripcion")),
        "at": at,
        "actor": _sanitize_recipient(raw.get("actor") or raw.get("by") or raw.get("usuario")),
    }


def _infer_transfer_history_entry_from_reminder(reminder):
    if not isinstance(reminder, dict):
        return None

    context = _sanitize_context(reminder.get("context"))
    if context is None:
        context = _sanitize_context(
            {
                "type": reminder.get("contextType"),
                "id": reminder.get("contextId"),
                "label": reminder.get("contextLabel"),
            }
        )
    if context is None or _normalize_context_type(context.get("type")) != "solicitud_traslado":
        return None

    decision = _sanitize_decision(reminder.get("decision") or reminder.get("resolucion"))
    decision_status = _normalize_decision_status(decision.get("status"))
    description = _normalize_text(reminder.get("description") or reminder.get("descripcion"))
    stage = ""

    if "llego incompleto" in description:
        stage = "incompleto"
    elif "llego completo" in description:
        stage = "completo"
    elif decision_status in {"aceptada", "rechazada", "enviado"}:
        stage = decision_status
    elif _normalize_id(reminder.get("kind")) == "solicitud_traslado_decision":
        stage = "pendiente"
    elif "aceptada" in description:
        stage = "aceptada"
    elif "rechazada" in description:
        stage = "rechazada"
    elif "en traslado" in description or "fue enviada" in description:
        stage = "enviado"
    elif _normalize_context_type(context.get("type")) == "solicitud_traslado":
        stage = "pendiente"

    if not stage:
        return None

    timestamp = _parse_iso_timestamp(reminder.get("createdAt") or reminder.get("creado_en"))
    if not timestamp:
        date = _normalize_text(reminder.get("date") or reminder.get("fecha"))
        time = _normalize_text(reminder.get("time") or reminder.get("hora"))
        if date and time:
            timestamp = _parse_iso_timestamp(f"{date}T{time}:00")
    if not timestamp:
        timestamp = _iso_now()

    return {
        "stage": stage,
        "label": "",
        "description": description,
        "at": timestamp,
        "actor": _sanitize_recipient(decision.get("by") or reminder.get("creator")),
    }


def _sanitize_transfer_history(raw_history, reminder=None):
    entries = []
    by_signature = {}

    for item in raw_history if isinstance(raw_history, list) else []:
        entry = _sanitize_transfer_history_entry(item)
        if entry is None:
            continue
        actor = entry.get("actor") if isinstance(entry.get("actor"), dict) else {}
        signature = (
            entry.get("stage") or "",
            entry.get("at") or "",
            _normalize_id(actor.get("id")),
            _normalize_text(entry.get("description")),
        )
        by_signature[signature] = entry

    if not by_signature and reminder is not None:
        legacy_entry = _infer_transfer_history_entry_from_reminder(reminder)
        if legacy_entry is not None:
            actor = (
                legacy_entry.get("actor")
                if isinstance(legacy_entry.get("actor"), dict)
                else {}
            )
            signature = (
                legacy_entry.get("stage") or "",
                legacy_entry.get("at") or "",
                _normalize_id(actor.get("id")),
                _normalize_text(legacy_entry.get("description")),
            )
            by_signature[signature] = legacy_entry

    entries = list(by_signature.values())
    entries.sort(key=lambda row: _parse_iso_timestamp(row.get("at")) or "")
    return _collapse_duplicate_transfer_history_entries(entries)


def _collapse_duplicate_transfer_history_entries(entries):
    collapsed = []
    for entry in entries if isinstance(entries, list) else []:
        if not isinstance(entry, dict):
            continue

        previous = collapsed[-1] if collapsed else None
        if previous is None:
            collapsed.append(entry)
            continue

        current_actor = entry.get("actor") if isinstance(entry.get("actor"), dict) else {}
        previous_actor = (
            previous.get("actor") if isinstance(previous.get("actor"), dict) else {}
        )

        same_stage = _normalize_transfer_history_stage(entry.get("stage")) == _normalize_transfer_history_stage(
            previous.get("stage")
        )
        same_actor = _normalize_id(current_actor.get("id")) == _normalize_id(
            previous_actor.get("id")
        )
        same_description = _normalize_text(entry.get("description")) == _normalize_text(
            previous.get("description")
        )

        if same_stage and same_actor and same_description:
            current_timestamp = _parse_iso_timestamp(entry.get("at"))
            previous_timestamp = _parse_iso_timestamp(previous.get("at"))

            if current_timestamp and previous_timestamp:
                if str(current_timestamp)[:19] == str(previous_timestamp)[:19]:
                    continue
            elif str(entry.get("at") or "").strip() == str(previous.get("at") or "").strip():
                continue

        collapsed.append(entry)

    return collapsed


def _sanitize_context(raw):
    source = raw if isinstance(raw, dict) else {}
    context_type = _normalize_id(
        source.get("type")
        or source.get("modulo")
        or source.get("entidad")
        or source.get("tabla")
    )
    context_id = _normalize_id(
        source.get("id")
        or source.get("entidad_id")
        or source.get("objeto_id")
    )

    if not context_type or not context_id:
        return None

    result = {
        "type": context_type,
        "id": context_id,
        "label": _normalize_text(source.get("label") or source.get("nombre")),
    }
    sucursal_solicitante_id = _normalize_id(source.get("sucursal_solicitante_id"))
    if sucursal_solicitante_id:
        result["sucursal_solicitante_id"] = sucursal_solicitante_id
    sucursal_proveedora_id = _normalize_id(source.get("sucursal_proveedora_id"))
    if sucursal_proveedora_id:
        result["sucursal_proveedora_id"] = sucursal_proveedora_id
    # Nombres de las sucursales: el caminito animado de la tarjeta de traslado
    # los muestra (un usuario sin permiso sobre la otra sucursal no podria
    # pedirlos al catalogo).
    for _name_key in ("sucursal_solicitante_nombre", "sucursal_proveedora_nombre"):
        _name_value = _normalize_text(source.get(_name_key))
        if _name_value:
            result[_name_key] = _name_value
    if "urgente" in source:
        result["urgente"] = bool(source.get("urgente"))
    detalle_usuarios = source.get("detalle_usuarios")
    if isinstance(detalle_usuarios, list):
        sanitized_detalle = []
        for entry in detalle_usuarios:
            if not isinstance(entry, dict):
                continue
            uid = _normalize_id(entry.get("id"))
            if not uid:
                continue
            sanitized_detalle.append({
                "id": uid,
                "name": str(entry.get("name") or "").strip() or "Usuario",
                "completada": bool(entry.get("completada")),
                "disculpada": bool(entry.get("disculpada")),
                "nota_general": str(entry.get("nota_general") or "").strip(),
                "en_curso": bool(entry.get("en_curso")),
                "contados": max(0, _normalize_int(entry.get("contados"), 0)),
                "total_items": max(0, _normalize_int(entry.get("total_items"), 0)),
                "ultima_actividad": str(entry.get("ultima_actividad") or "").strip(),
            })
        if sanitized_detalle:
            result["detalle_usuarios"] = sanitized_detalle
    return result


def _sanitize_reminder(raw):
    if not isinstance(raw, dict):
        return None

    date = _normalize_text(raw.get("date") or raw.get("fecha"))
    time = _normalize_text(raw.get("time") or raw.get("hora"))
    description = _normalize_text(raw.get("description") or raw.get("descripcion"))
    if not date or not time:
        return None

    recipients_source = raw.get("recipients")
    if not isinstance(recipients_source, list):
        recipients_source = raw.get("destinatarios")
    if not isinstance(recipients_source, list):
        recipients_source = []

    recipients = _sanitize_recipient_list(recipients_source)
    if not recipients:
        return None

    creator_source = raw.get("creator")
    if not isinstance(creator_source, dict):
        creator_source = {}

    creator_id = _normalize_id(
        creator_source.get("id")
        or raw.get("creatorId")
        or raw.get("usuario_creador_id")
    )
    creator_name = (
        _normalize_text(creator_source.get("name"))
        or _normalize_text(raw.get("creatorName"))
        or _normalize_text(raw.get("usuario_creador_nombre"))
        or "Usuario"
    )

    context_source = raw.get("context")
    if not isinstance(context_source, dict):
        context_source = {
            "type": raw.get("contextType"),
            "id": raw.get("contextId"),
            "label": raw.get("contextLabel"),
        }

    completed_by_raw = raw.get("completedBy")
    if not isinstance(completed_by_raw, list):
        completed_by_raw = []
    completed_by = []
    seen_completed_ids = set()
    for completed_item in completed_by_raw:
        completed_id = _normalize_id(completed_item)
        if not completed_id or completed_id in seen_completed_ids:
            continue
        seen_completed_ids.add(completed_id)
        completed_by.append(completed_id)

    reminder_id = _normalize_id(raw.get("id"))
    if not reminder_id:
        reminder_id = f"rem-{uuid4()}"

    created_at = _parse_iso_timestamp(raw.get("createdAt") or raw.get("creado_en"))
    if not created_at:
        created_at = _iso_now()

    return {
        "id": reminder_id,
        "date": date,
        "time": time,
        "description": description,
        "creator": {
            "id": creator_id,
            "name": creator_name,
        },
        "recipients": recipients,
        "context": _sanitize_context(context_source),
        "kind": _normalize_id(raw.get("kind") or raw.get("tipo")),
        "deadlineAt": _parse_iso_timestamp(raw.get("deadlineAt") or raw.get("deadline_at")),
        "decision": _sanitize_decision(raw.get("decision") or raw.get("resolucion")),
        "transferHistory": _sanitize_transfer_history(
            raw.get("transferHistory") or raw.get("transfer_history") or raw.get("history"),
            reminder=raw,
        ),
        "createdAt": created_at,
        "completedBy": completed_by,
    }


def _created_at_sort_key(reminder):
    timestamp = _parse_iso_timestamp(reminder.get("createdAt"))
    if not timestamp:
        return datetime.min.replace(tzinfo=dt_timezone.utc)

    candidate = timestamp
    if candidate.endswith("Z"):
        candidate = f"{candidate[:-1]}+00:00"

    try:
        return datetime.fromisoformat(candidate)
    except ValueError:
        return datetime.min.replace(tzinfo=dt_timezone.utc)


def _normalize_reminder_list(payload):
    if not isinstance(payload, list):
        return []

    normalized = []
    seen_ids = set()
    for raw in payload:
        reminder = _sanitize_reminder(raw)
        if reminder is None:
            continue
        reminder_id = reminder["id"]
        if reminder_id in seen_ids:
            continue
        seen_ids.add(reminder_id)
        normalized.append(reminder)

    normalized.sort(key=_created_at_sort_key, reverse=True)
    return normalized


def _merge_recipients(existing_recipients, incoming_recipients):
    merged = []
    seen_ids = set()
    for source in (existing_recipients, incoming_recipients):
        for recipient in source:
            clean = _sanitize_recipient(recipient)
            if clean is None:
                continue
            recipient_id = clean["id"]
            if recipient_id in seen_ids:
                continue
            seen_ids.add(recipient_id)
            merged.append(clean)
    return merged


def _merge_completed_by(existing_completed_by, incoming_completed_by):
    merged = []
    seen = set()
    for source in (existing_completed_by, incoming_completed_by):
        for raw in source:
            user_id = _normalize_id(raw)
            if not user_id or user_id in seen:
                continue
            seen.add(user_id)
            merged.append(user_id)
    return merged


def _is_resolved_decision(status_value):
    status = _normalize_decision_status(status_value)
    return status in {"aceptada", "rechazada"}


def _merge_decision(existing_decision, incoming_decision):
    existing = _sanitize_decision(existing_decision)
    incoming = _sanitize_decision(incoming_decision)

    existing_status = existing.get("status")
    incoming_status = incoming.get("status")

    # Avoid stale pending payloads overriding already resolved decisions.
    if _is_resolved_decision(existing_status) and not _is_resolved_decision(incoming_status):
        return existing

    if _is_resolved_decision(incoming_status):
        incoming["assignedRecipients"] = _merge_recipients(
            existing.get("assignedRecipients") or [],
            incoming.get("assignedRecipients") or [],
        )
        return incoming

    merged = existing if _is_resolved_decision(existing_status) else incoming
    merged["assignedRecipients"] = _merge_recipients(
        existing.get("assignedRecipients") or [],
        incoming.get("assignedRecipients") or [],
    )
    return merged


def _merge_transfer_history(existing_history, incoming_history):
    merged_by_signature = {}
    for source in (existing_history, incoming_history):
        for raw in source if isinstance(source, list) else []:
            entry = _sanitize_transfer_history_entry(raw)
            if entry is None:
                continue
            actor = entry.get("actor") if isinstance(entry.get("actor"), dict) else {}
            signature = (
                entry.get("stage") or "",
                entry.get("at") or "",
                _normalize_id(actor.get("id")),
                _normalize_text(entry.get("description")),
            )
            merged_by_signature[signature] = entry

    merged = list(merged_by_signature.values())
    merged.sort(key=lambda row: _parse_iso_timestamp(row.get("at")) or "")
    return _collapse_duplicate_transfer_history_entries(merged)


def _hydrate_transfer_history_from_solicitudes(reminders):
    normalized = _normalize_reminder_list(reminders)
    solicitud_ids = set()

    for reminder in normalized:
        context = reminder.get("context") if isinstance(reminder.get("context"), dict) else {}
        context_type = _normalize_context_type(context.get("type"))
        context_id = _normalize_id(context.get("id"))
        if context_type != "solicitud_traslado" or not context_id.isdigit():
            continue
        solicitud_ids.add(int(context_id))

    if not solicitud_ids:
        return normalized, False

    from movimientos.models import SolicitudTraslado

    persisted_history_by_id = {}
    for solicitud_id, historial_transfer in (
        SolicitudTraslado.objects.filter(id__in=sorted(solicitud_ids))
        .values_list("id", "historial_transfer")
    ):
        persisted_history_by_id[str(int(solicitud_id))] = _sanitize_transfer_history(
            historial_transfer
        )

    hydrated = []
    changed = False
    for reminder in normalized:
        context = reminder.get("context") if isinstance(reminder.get("context"), dict) else {}
        context_type = _normalize_context_type(context.get("type"))
        context_id = _normalize_id(context.get("id"))
        if context_type != "solicitud_traslado" or not context_id:
            hydrated.append(reminder)
            continue

        persisted_history = persisted_history_by_id.get(context_id) or []
        if not persisted_history:
            hydrated.append(reminder)
            continue

        merged_history = _merge_transfer_history(
            persisted_history,
            reminder.get("transferHistory") or [],
        )
        if merged_history == (reminder.get("transferHistory") or []):
            hydrated.append(reminder)
            continue

        updated_reminder = dict(reminder)
        updated_reminder["transferHistory"] = merged_history
        hydrated.append(updated_reminder)
        changed = True

    return hydrated, changed


def _hydrate_urgente_from_solicitudes(reminders):
    normalized = _normalize_reminder_list(reminders)
    solicitud_ids = set()

    for reminder in normalized:
        context = reminder.get("context") if isinstance(reminder.get("context"), dict) else {}
        context_type = _normalize_context_type(context.get("type"))
        context_id = _normalize_id(context.get("id"))
        if context_type != "solicitud_traslado" or not context_id.isdigit():
            continue
        solicitud_ids.add(int(context_id))

    if not solicitud_ids:
        return normalized, False

    from movimientos.models import SolicitudTraslado

    urgente_by_id = {}
    # Junto con "urgente" se completan las sucursales (ids y nombres) que
    # dibuja el caminito de la tarjeta; los recordatorios viejos no los traian.
    branches_by_id = {}
    for (
        solicitud_id,
        urgente,
        solicitante_id,
        solicitante_nombre,
        proveedora_id,
        proveedora_nombre,
    ) in (
        SolicitudTraslado.objects.filter(id__in=sorted(solicitud_ids))
        .values_list(
            "id",
            "urgente",
            "sucursal_solicitante_id",
            "sucursal_solicitante__nombre",
            "sucursal_proveedora_id",
            "sucursal_proveedora__nombre",
        )
    ):
        urgente_by_id[str(int(solicitud_id))] = bool(urgente)
        branch_fields = {}
        if solicitante_id:
            branch_fields["sucursal_solicitante_id"] = str(int(solicitante_id))
        if proveedora_id:
            branch_fields["sucursal_proveedora_id"] = str(int(proveedora_id))
        if _normalize_text(solicitante_nombre):
            branch_fields["sucursal_solicitante_nombre"] = _normalize_text(solicitante_nombre)
        if _normalize_text(proveedora_nombre):
            branch_fields["sucursal_proveedora_nombre"] = _normalize_text(proveedora_nombre)
        branches_by_id[str(int(solicitud_id))] = branch_fields

    hydrated = []
    changed = False
    for reminder in normalized:
        context = reminder.get("context") if isinstance(reminder.get("context"), dict) else {}
        context_type = _normalize_context_type(context.get("type"))
        context_id = _normalize_id(context.get("id"))
        if context_type != "solicitud_traslado" or not context_id:
            hydrated.append(reminder)
            continue

        if context_id not in urgente_by_id:
            hydrated.append(reminder)
            continue

        current_urgente = context.get("urgente")
        db_urgente = urgente_by_id[context_id]
        branch_fields = branches_by_id.get(context_id) or {}
        branches_match = all(context.get(key) == value for key, value in branch_fields.items())
        if current_urgente == db_urgente and branches_match:
            hydrated.append(reminder)
            continue

        updated_context = dict(context)
        updated_context["urgente"] = db_urgente
        updated_context.update(branch_fields)
        updated_reminder = dict(reminder)
        updated_reminder["context"] = updated_context
        hydrated.append(updated_reminder)
        changed = True

    return hydrated, changed


_TRANSFER_REMINDER_STAGE_RANK = {"enviado": 1, "completo": 2, "incompleto": 2}


def _transfer_reminder_stage_rank(reminder):
    # El aviso de envio conserva decision "aceptada": se mira el texto primero.
    description = _normalize_text((reminder or {}).get("description")).lower()
    if "en traslado" in description or "fue enviada" in description:
        return _TRANSFER_REMINDER_STAGE_RANK["enviado"]
    entry = _infer_transfer_history_entry_from_reminder(reminder)
    return _TRANSFER_REMINDER_STAGE_RANK.get((entry or {}).get("stage"), 0)


def _keep_transfer_reminder_stage(existing, merged):
    """El frontend sube la lista entera de recordatorios: un navegador con una
    copia vieja devolvia el recordatorio de un traslado ya enviado/recibido a
    "pendiente de aceptar" (TR-TUM-9OCT-67). Si lo guardado ya va mas
    adelante, se conserva su contenido; completedBy si se une."""
    if not isinstance(existing, dict):
        return
    existing_rank = _transfer_reminder_stage_rank(existing)
    if not existing_rank or existing_rank <= _transfer_reminder_stage_rank(merged):
        return
    for key in ("description", "kind", "date", "time", "decision", "deadlineAt"):
        if key in existing:
            merged[key] = existing[key]


def _keep_admin_summary_content(existing, merged):
    """El resumen de inspecciones del admin lo arma el servidor (quien ya
    termino, quien sigue pendiente). Un navegador con una copia vieja lo
    devolvia a "0/2 completadas" al subir la lista entera, aunque ya hubieran
    terminado: se conserva lo guardado (completedBy se une como siempre)."""
    if not isinstance(existing, dict) or not isinstance(merged, dict):
        return
    if _normalize_id(existing.get("kind")) != RANDOM_INSPECTION_ADMIN_SUMMARY_KIND:
        return
    for key in ("description", "time", "context"):
        if key in existing:
            merged[key] = existing[key]


def _latest_transfer_history_stage(history):
    if not isinstance(history, list) or not history:
        return ""
    latest = history[-1] if history else {}
    return _normalize_transfer_history_stage(latest.get("stage"))


def _merge_reminder(existing_reminder, incoming_reminder):
    existing = _sanitize_reminder(existing_reminder) or {}
    incoming = _sanitize_reminder(incoming_reminder) or {}

    if not incoming:
        return existing or None
    if not existing:
        return incoming

    merged = dict(existing)
    merged.update(incoming)

    merged["creator"] = incoming.get("creator") or existing.get("creator") or {
        "id": "",
        "name": "Usuario",
    }

    _incoming_ctx = incoming.get("context") or {}
    _existing_ctx = existing.get("context") or {}
    if _incoming_ctx:
        _merged_ctx = dict(_incoming_ctx)
        for _ctx_key in (
            "sucursal_solicitante_id",
            "sucursal_proveedora_id",
            "sucursal_solicitante_nombre",
            "sucursal_proveedora_nombre",
        ):
            if not _merged_ctx.get(_ctx_key) and _existing_ctx.get(_ctx_key):
                _merged_ctx[_ctx_key] = _existing_ctx[_ctx_key]
        merged["context"] = _merged_ctx
    else:
        merged["context"] = _existing_ctx or None
    merged["kind"] = incoming.get("kind") or existing.get("kind") or ""
    merged["deadlineAt"] = incoming.get("deadlineAt") or existing.get("deadlineAt") or ""

    merged["recipients"] = _merge_recipients(
        existing.get("recipients") or [],
        incoming.get("recipients") or [],
    )
    merged["completedBy"] = _merge_completed_by(
        existing.get("completedBy") or [],
        incoming.get("completedBy") or [],
    )
    merged["decision"] = _merge_decision(
        existing.get("decision") or {},
        incoming.get("decision") or {},
    )
    merged["transferHistory"] = _merge_transfer_history(
        existing.get("transferHistory") or [],
        incoming.get("transferHistory") or [],
    )
    previous_stage = _latest_transfer_history_stage(existing.get("transferHistory") or [])
    incoming_stage = _latest_transfer_history_stage(incoming.get("transferHistory") or [])

    if incoming_stage and incoming_stage != previous_stage:
        merged["completedBy"] = list(incoming.get("completedBy") or [])
        if incoming_stage == "pendiente":
            merged["decision"] = _sanitize_decision(incoming.get("decision") or {})
            merged["decision"]["assignedRecipients"] = _merge_recipients(
                existing.get("decision", {}).get("assignedRecipients") or [],
                incoming.get("decision", {}).get("assignedRecipients") or [],
            )

    if not merged["recipients"]:
        return None

    return merged


RANDOM_INSPECTION_CONTEXT_TYPE = "inspeccion_aleatoria"
RANDOM_INSPECTION_KIND = "inspeccion_aleatoria_diaria"
RANDOM_INSPECTION_VERIFY_KIND = "inspeccion_aleatoria_verificacion"
RANDOM_INSPECTION_ADMIN_SUMMARY_KIND = "inspeccion_aleatoria_resumen_admin"
RANDOM_INSPECTION_START_HOUR = 9
RANDOM_INSPECTION_DEFAULT_ITEMS_PER_DAY = 5
RANDOM_INSPECTION_MIN_ITEMS_PER_DAY = 1
RANDOM_INSPECTION_MAX_ITEMS_PER_DAY = 200
RANDOM_INSPECTION_ROTATION_DAYS = 90


def _normalize_int(value, default=0):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _resolve_random_inspection_items_per_day():
    configured_value = RANDOM_INSPECTION_DEFAULT_ITEMS_PER_DAY
    config = ConfiguracionSistema.get_solo()
    if config is not None:
        configured_value = _normalize_int(
            getattr(config, "random_inspection_items_per_day", configured_value),
            configured_value,
        )

    configured_value = max(
        RANDOM_INSPECTION_MIN_ITEMS_PER_DAY,
        configured_value,
    )
    configured_value = min(
        RANDOM_INSPECTION_MAX_ITEMS_PER_DAY,
        configured_value,
    )
    return configured_value


def _format_user_display_name(user):
    full_name = ""
    if user is not None:
        full_name = str(getattr(user, "get_full_name", lambda: "")() or "").strip()
        if not full_name:
            full_name = str(getattr(user, "first_name", "") or "").strip()
        if not full_name:
            full_name = str(getattr(user, "username", "") or "").strip()
        if not full_name:
            full_name = str(getattr(user, "email", "") or "").strip()
    return full_name or "Usuario"


def _is_random_inspection_enabled_for_user(user):
    return bool(_get_random_inspection_branch_ids_for_user(user))


def _get_allowed_inventory_branch_ids_for_user(user):
    allowed = get_allowed_sucursal_ids(user, RolPermiso.Modulos.INVENTARIO)
    if allowed is None:
        return None
    return {int(branch_id) for branch_id in allowed if branch_id is not None}


def _get_random_inspection_branch_ids_for_user(user):
    if user is None or not getattr(user, "is_authenticated", False):
        return set()

    branch_ids = {
        int(branch_id)
        for branch_id in get_random_inspection_branch_ids(user)
        if branch_id is not None
    }
    if not branch_ids:
        return set()

    allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(user)
    if allowed_branch_ids is None:
        return branch_ids
    return branch_ids.intersection(allowed_branch_ids)


def _collect_inspection_candidates(*, branch_ids=None, division_id=None, subdivision_id=None):
    """Productos contables en el alcance dado (sucursales, division y/o subdivision).

    Solo los que tienen stock en el alcance: lo que esta en 0 no se manda a
    contar (antes entraba a proposito y llenaba la revision de filas vacias
    y de "no encontrados en ubicacion con 0").
    """
    queryset = Inventario.objects.all()
    if branch_ids is not None:
        queryset = queryset.filter(
            subdivision__division__bodega__sucursal_id__in=sorted(branch_ids)
        )
    if division_id is not None:
        queryset = queryset.filter(subdivision__division_id=division_id)
    if subdivision_id is not None:
        queryset = queryset.filter(subdivision_id=subdivision_id)

    rows = (
        queryset.values(
            "subdivision__division__bodega__sucursal_id",
            "subdivision__division__bodega__sucursal__nombre",
            "producto_id",
            "producto__codigo",
            "producto__nombre",
            "producto__precio",
        )
        .annotate(cantidad_esperada=Sum("cantidad"))
        .order_by(
            "subdivision__division__bodega__sucursal_id",
            "producto_id",
        )
    )

    candidates = []
    for row in rows:
        sucursal_id = _normalize_int(
            row.get("subdivision__division__bodega__sucursal_id"),
            0,
        )
        producto_id = _normalize_int(row.get("producto_id"), 0)
        cantidad_esperada = max(0, _normalize_int(row.get("cantidad_esperada"), 0))
        if sucursal_id <= 0 or producto_id <= 0 or cantidad_esperada <= 0:
            continue
        try:
            precio = float(row.get("producto__precio") or 0)
        except (TypeError, ValueError):
            precio = 0.0
        candidates.append(
            {
                "sucursal_id": sucursal_id,
                "sucursal_nombre": _normalize_text(
                    row.get("subdivision__division__bodega__sucursal__nombre")
                )
                or f"Sucursal {sucursal_id}",
                "producto_id": producto_id,
                "producto_codigo": _normalize_text(row.get("producto__codigo")),
                "producto_nombre": _normalize_text(row.get("producto__nombre"))
                or f"Producto {producto_id}",
                "cantidad_esperada": cantidad_esperada,
                "sin_stock": cantidad_esperada <= 0,
                "valor_stock": max(0.0, precio) * cantidad_esperada,
            }
        )
    return candidates


def _collect_random_inspection_candidates(user):
    allowed_branch_ids = _get_random_inspection_branch_ids_for_user(user)
    if not allowed_branch_ids:
        return []
    return _collect_inspection_candidates(branch_ids=allowed_branch_ids)


def _collect_branch_inspection_candidates(branch_id):
    """Collect inventory candidates for a single branch."""
    return _collect_inspection_candidates(branch_ids={int(branch_id)})


def _natural_sort_key(value):
    """"Nivel 2" antes que "Nivel 10" (los numeros se comparan como numeros)."""
    parts = re.split(r"(\d+)", _normalize_text(value).lower())
    return tuple((0, int(part), "") if part.isdigit() else (1, 0, part) for part in parts if part)


def _sort_candidates_by_location(candidates, *, division_id, subdivision_id=None):
    """Ordena los productos como estan en la percha: por division y
    subdivision (orden natural de sus nombres) y dentro de cada una por codigo.

    Las revisiones por division/subdivision se recorren fisicamente de la
    primera ubicacion a la ultima; con el orden por id de producto el revisor
    saltaba de un lado a otro.
    """
    product_ids = {int(candidate["producto_id"]) for candidate in candidates}
    if not product_ids:
        return list(candidates)
    rows = Inventario.objects.filter(
        producto_id__in=sorted(product_ids), subdivision__division_id=int(division_id)
    )
    if subdivision_id:
        rows = rows.filter(subdivision_id=int(subdivision_id))
    stocked_keys = {}
    any_keys = {}
    for row in rows.values(
        "producto_id", "cantidad", "subdivision_id", "subdivision__nombre", "subdivision__division__nombre"
    ):
        key = (
            _natural_sort_key(row.get("subdivision__division__nombre")),
            _natural_sort_key(row.get("subdivision__nombre")),
            _normalize_int(row.get("subdivision_id"), 0),
        )
        product_id = _normalize_int(row.get("producto_id"), 0)
        target = stocked_keys if _normalize_int(row.get("cantidad"), 0) > 0 else any_keys
        if product_id not in target or key < target[product_id]:
            target[product_id] = key

    def sort_key(candidate):
        product_id = int(candidate["producto_id"])
        location_key = stocked_keys.get(product_id) or any_keys.get(product_id)
        return (
            0 if location_key else 1,
            location_key or (),
            _natural_sort_key(candidate.get("producto_codigo")),
            product_id,
        )

    return sorted(candidates, key=sort_key)


def _collect_division_inspection_candidates(division_id, subdivision_id=None):
    """Candidatos de una division (todas sus subdivisiones, o solo una)."""
    return _collect_inspection_candidates(
        division_id=int(division_id),
        subdivision_id=int(subdivision_id) if subdivision_id else None,
    )


def _collect_random_inspection_history(branch_ids):
    """Historial GLOBAL (de cualquier revisor) por (sucursal, producto).

    Antes era por usuario: dos revisores de la misma sucursal repetian los
    mismos productos mientras otros nunca se contaban.
    """
    queryset = InspeccionAleatoriaItem.objects.exclude(
        estado_revision=InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
    ).exclude(
        verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE
    )
    if branch_ids is not None:
        queryset = queryset.filter(sucursal_id__in=sorted(branch_ids))
    rows = (
        queryset.values("sucursal_id", "producto_id")
        .annotate(total_revisiones=Count("id"), ultima_revision=Max("revisado_en"))
    )
    history = {}
    for row in rows:
        sucursal_id = _normalize_int(row.get("sucursal_id"), 0)
        producto_id = _normalize_int(row.get("producto_id"), 0)
        if sucursal_id <= 0 or producto_id <= 0:
            continue
        history[(sucursal_id, producto_id)] = {
            "total_revisiones": _normalize_int(row.get("total_revisiones"), 0),
            "ultima_revision": row.get("ultima_revision"),
        }
    return history


def _collect_random_inspection_rotation(branch_ids, scheduled_date):
    """Unidades que salieron por (sucursal, producto) en los ultimos 90 dias."""
    from movimientos.models import DetalleMovimiento  # Import tardio para evitar ciclos

    queryset = DetalleMovimiento.objects.filter(
        movimiento_inventario__fecha__gte=scheduled_date - timedelta(days=RANDOM_INSPECTION_ROTATION_DAYS),
        movimiento_inventario__tipo_movimiento__nombre__istartswith="sal",
    )
    if branch_ids is not None:
        queryset = queryset.filter(movimiento_inventario__sucursal_id__in=sorted(branch_ids))
    rows = queryset.values("movimiento_inventario__sucursal_id", "producto_id").annotate(
        total=Sum("cantidad")
    )
    return {
        (
            _normalize_int(row.get("movimiento_inventario__sucursal_id"), 0),
            _normalize_int(row.get("producto_id"), 0),
        ): max(0, _normalize_int(row.get("total"), 0))
        for row in rows
    }


def _random_inspection_candidate_weight(candidate, rotation):
    """Peso tipo ABC: lo que mas se mueve o mas vale sale mas seguido."""
    key = (candidate["sucursal_id"], candidate["producto_id"])
    units_out = rotation.get(key, 0)
    stock_value = float(candidate.get("valor_stock") or 0)
    return 1.0 + math.log1p(units_out) + 0.5 * math.log1p(stock_value / 10.0)


def _get_random_inspection_keys_assigned_on(scheduled_date, *, exclude_user_id=None):
    queryset = InspeccionAleatoriaItem.objects.filter(
        inspeccion__fecha_programada=scheduled_date
    )
    if exclude_user_id is not None:
        queryset = queryset.exclude(inspeccion__usuario_id=exclude_user_id)
    return {
        (int(sucursal_id), int(producto_id))
        for sucursal_id, producto_id in queryset.values_list("sucursal_id", "producto_id")
    }


def _select_random_inspection_candidates(
    user,
    scheduled_date,
    candidates,
    *,
    items_per_day=RANDOM_INSPECTION_DEFAULT_ITEMS_PER_DAY,
    excluded_keys=None,
):
    excluded_keys = excluded_keys or set()
    candidates = [
        candidate
        for candidate in (candidates or [])
        if (candidate["sucursal_id"], candidate["producto_id"]) not in excluded_keys
    ]
    if not candidates:
        return []

    resolved_items_per_day = _normalize_int(
        items_per_day,
        RANDOM_INSPECTION_DEFAULT_ITEMS_PER_DAY,
    )
    resolved_items_per_day = max(RANDOM_INSPECTION_MIN_ITEMS_PER_DAY, resolved_items_per_day)
    resolved_items_per_day = min(RANDOM_INSPECTION_MAX_ITEMS_PER_DAY, resolved_items_per_day)
    target_count = min(resolved_items_per_day, len(candidates))
    if target_count <= 0:
        return []

    branch_ids = {candidate["sucursal_id"] for candidate in candidates}
    history = _collect_random_inspection_history(branch_ids)
    rotation = _collect_random_inspection_rotation(branch_ids, scheduled_date)
    rng = random.Random(f"{user.id}-{scheduled_date.isoformat()}-{len(candidates)}")

    def _ordered(group):
        # Primero lo menos revisado (por cualquiera) y lo revisado hace mas
        # tiempo; entre empates, sorteo ponderado (Efraimidis-Spirakis) en vez
        # del orden por id, que antes sesgaba siempre a los productos viejos.
        ordered = []
        for candidate in group:
            key = (candidate["sucursal_id"], candidate["producto_id"])
            stats = history.get(key, {})
            total_revisiones = _normalize_int(stats.get("total_revisiones"), 0)
            last_reviewed = stats.get("ultima_revision")
            last_ts = 0.0
            if isinstance(last_reviewed, datetime):
                aware = last_reviewed
                if timezone.is_naive(aware):
                    aware = timezone.make_aware(aware, timezone.get_current_timezone())
                last_ts = aware.timestamp()
            weight = _random_inspection_candidate_weight(candidate, rotation)
            lottery = rng.random() ** (1.0 / weight)
            ordered.append((total_revisiones, last_ts, -lottery, candidate))
        ordered.sort(key=lambda row: (row[0], row[1], row[2]))
        return [row[3] for row in ordered]

    stocked = _ordered([candidate for candidate in candidates if not candidate.get("sin_stock")])
    without_stock = _ordered([candidate for candidate in candidates if candidate.get("sin_stock")])

    zero_slots = min(len(without_stock), (target_count + 2) // 5)
    unique = stocked[: target_count - zero_slots] + without_stock[:zero_slots]
    seen = {(candidate["sucursal_id"], candidate["producto_id"]) for candidate in unique}
    # Si un grupo no alcanza, se completa con el otro.
    for candidate in stocked + without_stock:
        if len(unique) >= target_count:
            break
        key = (candidate["sucursal_id"], candidate["producto_id"])
        if key not in seen:
            seen.add(key)
            unique.append(candidate)
    rng.shuffle(unique)
    return unique[:target_count]


def _stocked_candidate_keys(candidates):
    # La cobertura se mide sobre lo que hay en stock (como siempre); los
    # productos en 0 que ahora tambien se sortean no inflan el denominador.
    return {
        (candidate["sucursal_id"], candidate["producto_id"])
        for candidate in candidates
        if not candidate.get("sin_stock")
    }


def _build_random_inspection_item(inspection, candidate, *, sucursal_id=None):
    cantidad = int(candidate["cantidad_esperada"])
    return InspeccionAleatoriaItem(
        inspeccion=inspection,
        sucursal_id=int(sucursal_id if sucursal_id is not None else candidate["sucursal_id"]),
        producto_id=int(candidate["producto_id"]),
        cantidad_esperada=cantidad,
        cantidad_esperada_inicial=cantidad,
    )


def _calculate_random_inspection_coverage(user, candidate_keys):
    if not candidate_keys:
        return 0.0

    reviewed_rows = InspeccionAleatoriaItem.objects.filter(
        inspeccion__usuario=user
    ).exclude(
        estado_revision=InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
    ).exclude(
        verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE
    ).values_list("sucursal_id", "producto_id")
    reviewed_keys = {
        (int(sucursal_id), int(producto_id))
        for sucursal_id, producto_id in reviewed_rows
        if sucursal_id is not None and producto_id is not None
    }
    reviewed_in_scope = len(candidate_keys.intersection(reviewed_keys))
    return round((reviewed_in_scope / len(candidate_keys)) * 100, 2)


def _build_random_inspection_reminder(inspection, user, *, branch_nombre=None, time_str=None):
    date_value = inspection.fecha_programada.isoformat()
    reminder_id = f"insp-{int(inspection.id)}"
    created_at = _parse_iso_timestamp(getattr(inspection, "created_at", None)) or _iso_now()
    recipient = {
        "id": str(int(user.id)),
        "name": _format_user_display_name(user),
    }
    # Revision compartida: le llega a todos los que la cuentan.
    recipients = [recipient]
    if getattr(inspection, "pk", None):
        for other in [inspection.usuario, *inspection.colaboradores.all()]:
            if other is not None and int(other.id) != int(user.id):
                recipients.append({"id": str(int(other.id)), "name": _format_user_display_name(other)})
    total_items = _normalize_int(getattr(inspection, "total_items", 0), 0)
    if total_items <= 0:
        total_items = RANDOM_INSPECTION_DEFAULT_ITEMS_PER_DAY
    items_label = "producto" if total_items == 1 else "productos"
    if branch_nombre:
        description = (
            f"Inspeccion aleatoria: revisa {total_items} {items_label} de {branch_nombre} y confirma "
            "si coinciden con el sistema."
        )
    else:
        description = (
            f"Inspeccion aleatoria diaria: revisa {total_items} {items_label} del inventario y confirma "
            "si coinciden con el sistema."
        )
    reminder_time = time_str if time_str else f"{RANDOM_INSPECTION_START_HOUR:02d}:00"
    return {
        "id": reminder_id,
        "date": date_value,
        "time": reminder_time,
        "description": description,
        "creator": {"id": "sistema", "name": "Sistema"},
        "recipients": recipients,
        "context": {
            "type": RANDOM_INSPECTION_CONTEXT_TYPE,
            "id": str(int(inspection.id)),
            "label": (
                f"Revision {inspection.codigo}"
                if _normalize_text(getattr(inspection, "codigo", ""))
                else f"Inspeccion aleatoria {date_value}"
            ),
        },
        "kind": RANDOM_INSPECTION_KIND,
        "deadlineAt": "",
        "decision": {
            "status": "pendiente",
            "reason": "",
            "by": None,
            "at": "",
        },
        "createdAt": created_at,
        "completedBy": [],
    }


def _upsert_random_inspection_reminder(
    store,
    inspection,
    user,
    *,
    mark_completed=False,
    branch_nombre=None,
    time_str=None,
):
    existing_payload = (
        list(store.payload)
        if isinstance(store.payload, list)
        else []
    )
    reminder = _sanitize_reminder(_build_random_inspection_reminder(inspection, user, branch_nombre=branch_nombre, time_str=time_str))
    if reminder is None:
        return False

    context_id = _normalize_id(reminder.get("context", {}).get("id"))
    reminder_id = _normalize_id(reminder.get("id"))
    recipient_id = str(int(user.id))
    target_index = None

    for index, existing in enumerate(existing_payload):
        if not isinstance(existing, dict):
            continue
        existing_context = existing.get("context") if isinstance(existing, dict) else None
        existing_context_type = _normalize_id(
            existing_context.get("type") if isinstance(existing_context, dict) else ""
        )
        existing_context_id = _normalize_id(
            existing_context.get("id") if isinstance(existing_context, dict) else ""
        )
        existing_kind = _normalize_id(existing.get("kind"))
        existing_id = _normalize_id(existing.get("id"))
        if existing_id == reminder_id:
            target_index = index
            break
        if (
            existing_kind == RANDOM_INSPECTION_KIND
            and existing_context_type == RANDOM_INSPECTION_CONTEXT_TYPE
            and existing_context_id == context_id
        ):
            target_index = index
            break

    if target_index is not None:
        existing_reminder = existing_payload[target_index]
        merged = _merge_reminder(existing_reminder, reminder)
        if merged is None:
            return False
        # Un recordatorio que ya existe conserva su hora: reenviar con una hora
        # mas tarde escondia uno que ya se estaba mostrando (o a medias). Y al
        # enviar el conteo (sin branch_nombre) conserva su texto: antes una
        # lista o division completada pasaba a decir "Inspeccion aleatoria
        # diaria..." a las 09:00.
        if isinstance(existing_reminder, dict):
            if existing_reminder.get("time"):
                merged["time"] = existing_reminder["time"]
            if branch_nombre is None and existing_reminder.get("description"):
                merged["description"] = existing_reminder["description"]
        if mark_completed or inspection.estado == InspeccionAleatoriaDiaria.Estados.COMPLETADA:
            # Compartida: al enviarla uno, queda hecha para todos.
            done_ids = [recipient_id, *[str(uid) for uid in _random_inspection_participant_ids(inspection)]]
            completed_by = set(_merge_completed_by(merged.get("completedBy") or [], done_ids))
            merged["completedBy"] = sorted(completed_by)
        existing_payload[target_index] = merged
    else:
        if mark_completed or inspection.estado == InspeccionAleatoriaDiaria.Estados.COMPLETADA:
            done_ids = [recipient_id, *[str(uid) for uid in _random_inspection_participant_ids(inspection)]]
            reminder["completedBy"] = sorted(
                set(_merge_completed_by(reminder.get("completedBy") or [], done_ids))
            )
        existing_payload = [reminder, *existing_payload]

    normalized_payload = _normalize_reminder_list(existing_payload)
    changed = normalized_payload != (
        store.payload if isinstance(store.payload, list) else []
    )
    if changed:
        store.payload = normalized_payload
    return changed


def share_inspection_with_copies(sender, instance, created, **kwargs):
    """post_save de una revision nueva: las copias del usuario asignado la
    cuentan tambien (revision compartida), para ver lo mismo que el original."""
    if not created:
        return
    copies = list(
        get_user_model().objects.filter(
            preferencia_operativa__copia_de_id=instance.usuario_id, is_active=True
        )
    )
    if copies:
        instance.colaboradores.add(*copies)


def _is_user_copy(user):
    return UsuarioPreferencia.objects.filter(usuario=user, copia_de__isnull=False).exists()


def _ensure_daily_random_inspection_for_user(user, store):
    if not _is_random_inspection_enabled_for_user(user):
        return None, False
    # Una copia no recibe revisiones propias: cuenta las del original.
    if _is_user_copy(user):
        return None, False

    now_local = timezone.localtime()

    # Use hora_recordatorio from config if set, otherwise fall back to RANDOM_INSPECTION_START_HOUR
    config = InspeccionAleatoriaConfiguracion.get_global()
    # Apagada: el sistema no crea inspecciones solo, solo las que envia el admin.
    if not config.inspeccion_automatica:
        return None, False
    hora_config = config.hora_recordatorio
    if hora_config is None:
        return None, False

    if now_local.time() < hora_config:
        return None, False

    scheduled_date = now_local.date()
    inspection = (
        InspeccionAleatoriaDiaria.objects.select_for_update()
        .filter(usuario=user, fecha_programada=scheduled_date, sucursal__isnull=True)
        .first()
    )

    changed_payload = False
    if inspection is None:
        # Si el admin ya le mando una inspeccion hoy ("enviar ahora" o por
        # division), no se le suma ademas la automatica: era trabajo doble.
        # Una lista especifica no la reemplaza: es un control puntual aparte.
        if InspeccionAleatoriaDiaria.objects.filter(
            usuario=user, fecha_programada=scheduled_date, es_por_lista=False
        ).exists():
            return None, False

        candidates = _collect_random_inspection_candidates(user)
        if not candidates:
            return None, False

        items_per_day = _resolve_random_inspection_items_per_day()
        selected = _select_random_inspection_candidates(
            user,
            scheduled_date,
            candidates,
            items_per_day=items_per_day,
            excluded_keys=_get_random_inspection_keys_assigned_on(
                scheduled_date, exclude_user_id=user.id
            ),
        )
        if not selected:
            return None, False

        coverage = _calculate_random_inspection_coverage(
            user, _stocked_candidate_keys(candidates)
        )

        inspection = InspeccionAleatoriaDiaria.objects.create(
            usuario=user,
            sucursal=None,
            fecha_programada=scheduled_date,
            estado=InspeccionAleatoriaDiaria.Estados.PENDIENTE,
            total_items=len(selected),
            cobertura_porcentaje=coverage,
        )

        InspeccionAleatoriaItem.objects.bulk_create(
            [_build_random_inspection_item(inspection, row) for row in selected]
        )

    time_str = f"{hora_config.hour:02d}:{hora_config.minute:02d}"
    changed_payload = _upsert_random_inspection_reminder(
        store,
        inspection,
        user,
        mark_completed=inspection.estado == InspeccionAleatoriaDiaria.Estados.COMPLETADA,
        time_str=time_str,
    )
    return inspection, changed_payload


def _purge_orphan_random_inspection_reminders(store):
    """Quita recordatorios de inspecciones que ya no existen en la base.

    Si una inspeccion se borra (p. ej. desde el admin de Django o un script),
    su recordatorio -- y sobre todo el de "verificar diferencias" -- quedaba
    pendiente para siempre y no habia forma de cerrarlo desde la app.
    """
    payload = store.payload if isinstance(store.payload, list) else []
    inspection_kinds = {RANDOM_INSPECTION_KIND, RANDOM_INSPECTION_VERIFY_KIND}

    def _inspection_id(reminder):
        if not isinstance(reminder, dict):
            return None
        if _normalize_id(reminder.get("kind")) not in inspection_kinds:
            return None
        context = reminder.get("context") if isinstance(reminder.get("context"), dict) else {}
        if _normalize_context_type(context.get("type")) != RANDOM_INSPECTION_CONTEXT_TYPE:
            return None
        inspection_id = _normalize_int(context.get("id"), 0)
        return inspection_id if inspection_id > 0 else None

    referenced_ids = {inspection_id for inspection_id in map(_inspection_id, payload) if inspection_id}
    if not referenced_ids:
        return False
    # Una inspeccion sin ningun producto (se borraron despues de crearla) no se
    # puede contar ni verificar: su recordatorio tampoco debe quedar para siempre.
    existing_ids = set(
        InspeccionAleatoriaDiaria.objects.filter(pk__in=referenced_ids)
        .filter(
            Exists(InspeccionAleatoriaItem.objects.filter(inspeccion_id=OuterRef("pk")))
            | Q(created_at__gte=timezone.now() - timedelta(minutes=10))
        )
        .values_list("id", flat=True)
    )
    if referenced_ids <= existing_ids:
        return False
    store.payload = [
        reminder
        for reminder in payload
        if _inspection_id(reminder) is None or _inspection_id(reminder) in existing_ids
    ]
    return True


def _ensure_daily_random_inspections_for_all_users(store):
    """Genera la inspeccion del dia a TODOS los revisores habilitados.

    Antes solo se creaba cuando el propio revisor abria la app, asi que quien
    no entraba no tenia inspeccion y el resumen del admin no lo mostraba como
    pendiente (parecia que "todos completaron"). Se invoca desde el sondeo de
    recordatorios de cualquier usuario; debe llamarse con `store` bloqueado.
    """
    changed = False
    preferences = (
        UsuarioPreferencia.objects.filter(
            inspeccion_aleatoria=True,
            usuario__is_active=True,
            copia_de__isnull=True,
        )
        .select_related("usuario")
        .order_by("usuario_id")
    )
    for preference in preferences:
        _, user_changed = _ensure_daily_random_inspection_for_user(preference.usuario, store)
        changed = changed or user_changed
    return changed


def _ensure_all_admin_summaries(user, store):
    """
    Refresh every admin summary reminder in the store from DB.
    Covers: today, yesterday, and any other dates already present in the payload.
    This ensures completions/disculpadas from any day are reflected on next fetch.
    """
    if not _can_verify_random_inspection(user):
        return False

    config = InspeccionAleatoriaConfiguracion.get_global()
    hora_config = config.hora_recordatorio
    time_str = (
        f"{hora_config.hour:02d}:{hora_config.minute:02d}"
        if hora_config is not None
        else f"{RANDOM_INSPECTION_START_HOUR:02d}:00"
    )

    today = timezone.localdate()
    yesterday = today - timedelta(days=1)

    # Collect all dates that already have an admin summary in the store
    dates_to_refresh = {today, yesterday}
    existing_payload = store.payload if isinstance(store.payload, list) else []
    for item in existing_payload:
        if not isinstance(item, dict):
            continue
        if _normalize_id(item.get("kind")) == RANDOM_INSPECTION_ADMIN_SUMMARY_KIND:
            raw_date = str(item.get("date") or "").strip()
            if raw_date:
                try:
                    from datetime import date as _date
                    dates_to_refresh.add(_date.fromisoformat(raw_date))
                except ValueError:
                    pass

    changed = False
    for d in sorted(dates_to_refresh):
        changed = _upsert_random_inspection_admin_summary_reminder(
            store, d, time_str=time_str, reminder_date=d,
        ) or changed
    return changed


def _inspection_division_scope(inspection):
    """Division a la que se limita el conteo (solo inspecciones por division).

    Una revision por subdivision NO se limita: sus productos se buscan en
    todas sus ubicaciones de la sucursal (aunque esten fuera de esa
    subdivision), asi que lo esperado y el ajuste son de toda la sucursal.
    Las revisiones por division nuevas tampoco (`cuenta_toda_la_sucursal`):
    si un producto de la division tambien esta en otra ubicacion, se cuenta
    ahi tambien. Solo las anteriores siguen limitadas a la division.
    """
    if (
        inspection is not None
        and getattr(inspection, "es_por_division", False)
        and not getattr(inspection, "es_por_subdivision", False)
        and not getattr(inspection, "cuenta_toda_la_sucursal", False)
    ):
        return getattr(inspection, "division_id", None)
    return None


def _inspection_subdivision_scope(inspection):
    """Ya no se limita a la subdivision elegida (ver _inspection_division_scope):
    la subdivision solo decide QUE productos entran en la revision."""
    return None


def _inspection_stock_queryset(*, branch_ids, product_ids, division_id=None, subdivision_id=None):
    queryset = Inventario.objects.filter(
        producto_id__in=sorted(product_ids),
        subdivision__division__bodega__sucursal_id__in=sorted(branch_ids),
    )
    if division_id is not None:
        queryset = queryset.filter(subdivision__division_id=division_id)
    if subdivision_id is not None:
        queryset = queryset.filter(subdivision_id=subdivision_id)
    return queryset


def _live_expected_quantities(items, *, division_id=None, subdivision_id=None):
    """Stock actual del sistema por (sucursal, producto) en el alcance.

    Es contra esto que se compara el conteo: la foto tomada al generar la
    inspeccion queda vieja apenas hay una venta o una entrada, y ajustar con
    ella duplicaba esos movimientos al aprobar una diferencia.
    """
    keys = {
        (int(item.sucursal_id), int(item.producto_id))
        for item in items
        if getattr(item, "sucursal_id", None) and getattr(item, "producto_id", None)
    }
    if not keys:
        return {}
    rows = (
        _inspection_stock_queryset(
            branch_ids={branch_id for branch_id, _ in keys},
            product_ids={product_id for _, product_id in keys},
            division_id=division_id,
            subdivision_id=subdivision_id,
        )
        .values("subdivision__division__bodega__sucursal_id", "producto_id")
        .annotate(total=Sum("cantidad"))
    )
    quantities = {key: 0 for key in keys}
    for row in rows:
        key = (
            _normalize_int(row.get("subdivision__division__bodega__sucursal_id"), 0),
            _normalize_int(row.get("producto_id"), 0),
        )
        if key in quantities:
            quantities[key] = max(0, _normalize_int(row.get("total"), 0))
    return quantities


def _serialize_random_inspection_item(item, *, hide_expected=False, live_expected=None):
    location_payload = getattr(item, "_inspection_location_payload", None) or {}
    locations = location_payload.get("ubicaciones_bodega", []) or []
    location_text = _normalize_text(location_payload.get("ubicacion_bodega"))
    equivalents = location_payload.get("equivalentes", []) or []
    expected = int(item.cantidad_esperada or 0) if live_expected is None else int(live_expected)
    conteo_ubicaciones = item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else []
    if (
        locations
        and str(item.estado_revision or "").strip() == InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
    ):
        # Borrador de un conteo pendiente: las ubicaciones que ya no son del
        # producto (alguien lo cambio en Inventario) salen del conteo; las
        # nuevas aparecen solas porque las ubicaciones se leen en vivo.
        live_ids = {
            _normalize_int(location.get("subdivision_id"), 0)
            for location in locations
            if isinstance(location, dict)
        }
        conteo_ubicaciones = [
            entry
            for entry in conteo_ubicaciones
            if not isinstance(entry, dict)
            or _normalize_int(entry.get("subdivision_id"), 0) in live_ids
        ]
    if hide_expected:
        # Conteo a ciegas: hasta que el revisor termina el primer conteo no se
        # le manda ninguna cantidad del sistema (ni total ni por ubicacion).
        expected = None
        locations = [{**location, "cantidad": None} for location in locations]
        location_text = "\n".join(location.get("label", "") for location in locations)
        conteo_ubicaciones = [
            {**entry, "cantidad_sistema": None}
            for entry in conteo_ubicaciones
            if isinstance(entry, dict)
        ]
    serialized_result = {
        "estado_revision": str(item.estado_revision or "").strip(),
        "observacion": _normalize_text(item.observacion),
        "verificacion_estado": str(item.verificacion_estado or "").strip(),
        "cantidad_confirmada": (
            int(item.cantidad_confirmada)
            if item.cantidad_confirmada is not None
            else None
        ),
        "nota_verificacion": _normalize_text(item.nota_verificacion),
        "verificado_en": _parse_iso_timestamp(item.verificado_en),
        "verificado_por": _format_user_display_name(getattr(item, "verificado_por", None))
        if getattr(item, "verificado_por_id", None)
        else "",
    }
    if hide_expected:
        # Tampoco si coincidio ni lo que decidio administracion; y se quitan
        # las notas automaticas del sistema (delatan una diferencia).
        serialized_result = {
            "estado_revision": (
                InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
                if item.estado_revision == InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
                else "revisado"
            ),
            "observacion": "\n".join(
                line
                for line in _normalize_text(item.observacion).splitlines()
                if not line.strip().startswith("[Sistema]")
            ).strip(),
            "verificacion_estado": "",
            "cantidad_confirmada": None,
            "nota_verificacion": "",
            "verificado_en": None,
            "verificado_por": "",
        }
    return {
        "id": int(item.id),
        "sucursal_id": int(item.sucursal_id),
        "sucursal_nombre": _normalize_text(
            getattr(getattr(item, "sucursal", None), "nombre", "")
        ),
        "producto_id": int(item.producto_id),
        "producto_codigo": _normalize_text(
            getattr(getattr(item, "producto", None), "codigo", "")
        ),
        "producto_nombre": _normalize_text(
            getattr(getattr(item, "producto", None), "nombre", "")
        ),
        "ubicacion_bodega": location_text,
        "ubicaciones_bodega": locations,
        "equivalentes": equivalents,
        "cantidad_esperada": expected,
        "cantidad_esperada_inicial": (
            int(item.cantidad_esperada_inicial)
            if item.cantidad_esperada_inicial is not None and not hide_expected
            else None
        ),
        "cantidad_reportada": (
            int(item.cantidad_reportada)
            if item.cantidad_reportada is not None
            else None
        ),
        "cantidad_primer_conteo": (
            int(item.cantidad_primer_conteo)
            if item.cantidad_primer_conteo is not None
            else None
        ),
        "conteo_ubicaciones": conteo_ubicaciones,
        "revisado_en": _parse_iso_timestamp(item.revisado_en),
        "no_encontrado": bool(getattr(item, "no_encontrado", False)),
        "cambio_ubicacion": bool(getattr(item, "cambio_ubicacion", False)) and not hide_expected,
        "agregado_por_revisor": bool(getattr(item, "agregado_por_revisor", False)),
        "movido_por_revisor": bool(getattr(item, "movido_por_revisor", False)),
        "movido_desde": [
            int(sub_id)
            for sub_id in (getattr(item, "movido_desde", None) or [])
            if _normalize_int(sub_id, 0)
        ],
        "movimiento_decision": str(getattr(item, "movimiento_decision", "") or ""),
        # Ubicacion nueva por aceptar o rechazar antes de reenviar el conteo.
        "ubicacion_por_decidir": (not hide_expected) and _new_location_awaiting_decision(item),
        "encontrado_en":_serialize_found_location(getattr(item, "encontrado_en", None))
        if getattr(item, "encontrado_en_id", None)
        else None,
        "reubicado_a": (
            _subdivision_label(getattr(item, "reubicado_a", None))
            if getattr(item, "reubicado_a_id", None) and not hide_expected
            else ""
        ),
        **serialized_result,
    }


def _serialize_found_location(subdivision):
    if subdivision is None:
        return None
    division = getattr(subdivision, "division", None)
    bodega = getattr(division, "bodega", None)
    return {
        "subdivision_id": int(subdivision.id),
        "division_id": int(division.id) if division is not None else None,
        "bodega_nombre": _normalize_text(getattr(bodega, "nombre", "")),
        "division_nombre": _normalize_text(getattr(division, "nombre", "")),
        "subdivision_nombre": _normalize_text(getattr(subdivision, "nombre", "")),
        "label": _subdivision_label(subdivision),
    }


def _subdivision_label(subdivision):
    if subdivision is None:
        return ""
    division = getattr(subdivision, "division", None)
    bodega = getattr(division, "bodega", None)
    return " / ".join(
        part
        for part in (
            _normalize_text(getattr(bodega, "nombre", "")),
            _normalize_text(getattr(division, "nombre", "")),
            _normalize_text(getattr(subdivision, "nombre", "")),
        )
        if part
    )


def _attach_random_inspection_locations(items, *, division_id=None, subdivision_id=None):
    inspection_items = list(items or [])
    if not inspection_items:
        return inspection_items

    target_keys = {
        (int(item.sucursal_id), int(item.producto_id))
        for item in inspection_items
        if getattr(item, "sucursal_id", None) and getattr(item, "producto_id", None)
    }
    if not target_keys:
        return inspection_items

    rows = (
        _inspection_stock_queryset(
            branch_ids={branch_id for branch_id, _ in target_keys},
            product_ids={product_id for _, product_id in target_keys},
            division_id=division_id,
            subdivision_id=subdivision_id,
        )
        .values(
            "producto_id",
            "subdivision_id",
            "subdivision__division__bodega__sucursal_id",
            "subdivision__division__bodega__sucursal__nombre",
            "subdivision__division_id",
            "subdivision__division__bodega__nombre",
            "subdivision__division__nombre",
            "subdivision__nombre",
        )
        .annotate(cantidad_total=Sum("cantidad"))
        .order_by(
            "subdivision__division__bodega__sucursal_id",
            "producto_id",
            "subdivision__division__bodega__nombre",
            "subdivision__division__nombre",
            "subdivision__nombre",
            "subdivision_id",
        )
    )

    stocked_map = {}
    empty_map = {}
    for row in rows:
        branch_id = _normalize_int(row.get("subdivision__division__bodega__sucursal_id"), 0)
        product_id = _normalize_int(row.get("producto_id"), 0)
        key = (branch_id, product_id)
        if key not in target_keys:
            continue

        sucursal_nombre = _normalize_text(
            row.get("subdivision__division__bodega__sucursal__nombre")
        )
        bodega_nombre = _normalize_text(row.get("subdivision__division__bodega__nombre"))
        division_nombre = _normalize_text(row.get("subdivision__division__nombre"))
        subdivision_nombre = _normalize_text(row.get("subdivision__nombre"))
        cantidad_total = max(0, _normalize_int(row.get("cantidad_total"), 0))

        parts = [part for part in [bodega_nombre, division_nombre, subdivision_nombre] if part]
        if not parts:
            continue

        # SIN UBICACION no es un lugar fisico: con 0 unidades ahi no hay nada que
        # contar (antes salia como una fila mas y decia que el sistema tenia
        # unidades sin percha cuando el producto estaba en cero).
        if cantidad_total <= 0 and division_nombre.strip().upper() == "SIN UBICACION":
            continue
        # Los productos en 0 no tienen ubicacion "con stock": se muestran las
        # filas vacias que tienen para saber donde buscarlos.
        target_map = stocked_map if cantidad_total > 0 else empty_map
        target_map.setdefault(key, []).append(
            {
                "sucursal_id": branch_id,
                "producto_id": product_id,
                "subdivision_id": _normalize_int(row.get("subdivision_id"), 0) or None,
                "division_id": _normalize_int(row.get("subdivision__division_id"), 0) or None,
                "sucursal_nombre": sucursal_nombre,
                "bodega_nombre": bodega_nombre,
                "division_nombre": division_nombre,
                "subdivision_nombre": subdivision_nombre,
                "cantidad": cantidad_total,
                "label": " / ".join(parts),
            }
        )

    # Reconteos: las ubicaciones donde los conteos anteriores encontraron el
    # producto (aunque el sistema no lo tenga ahi) se vuelven a pedir, salvo si
    # el inventario ya lo tiene acomodado en otra ubicacion sin stock.
    previous_found = _previous_count_found_subdivisions(inspection_items)

    equivalents_map = _inspection_equivalents(target_keys)

    for item in inspection_items:
        key = (int(item.sucursal_id), int(item.producto_id))
        # Con stock en algun lado, las ubicaciones asignadas que estan en 0
        # tambien salen (despues de las que tienen stock): el producto esta
        # fisicamente ahi aunque el sistema tenga las unidades en otra parte
        # (p. ej. en la bodega general). La ubicacion en 0 se mantiene.
        locations = list(stocked_map.get(key) or []) + list(empty_map.get(key, []))
        known_ids = {location.get("subdivision_id") for location in locations}
        # Sin stock en el sistema pero con ubicacion asignada en el inventario
        # (aunque este en 0): esa es la verdad, un administrador ya lo acomodo
        # ahi y no se vuelve a pedir donde se encontro antes.
        ya_acomodado = not stocked_map.get(key) and bool(empty_map.get(key))
        for found in ([] if ya_acomodado else previous_found.get(int(item.id), [])):
            if found["subdivision_id"] in known_ids:
                continue
            known_ids.add(found["subdivision_id"])
            locations.append(
                {
                    "sucursal_id": int(item.sucursal_id),
                    "producto_id": int(item.producto_id),
                    "subdivision_id": found["subdivision_id"],
                    "division_id": found["division_id"],
                    "sucursal_nombre": _normalize_text(getattr(getattr(item, "sucursal", None), "nombre", "")),
                    "bodega_nombre": found["bodega_nombre"],
                    "division_nombre": found["division_nombre"],
                    "subdivision_nombre": found["subdivision_nombre"],
                    "cantidad": 0,
                    "label": found["label"],
                    "encontrado_en_conteo_anterior": True,
                }
            )
        found_here = getattr(item, "encontrado_en", None) if getattr(item, "encontrado_en_id", None) else None
        if (
            (getattr(item, "agregado_por_revisor", False) or getattr(item, "movido_por_revisor", False))
            and found_here is not None
            and stocked_map.get(key)
            and not any(location["subdivision_id"] == int(found_here.id) for location in locations)
        ):
            # Agregado por el revisor y con otras ubicaciones: la fila donde lo
            # encontro va primero y se cuenta junto con las demas.
            found = _serialize_found_location(found_here)
            locations.insert(
                0,
                {
                    "sucursal_id": int(item.sucursal_id),
                    "producto_id": int(item.producto_id),
                    "subdivision_id": found["subdivision_id"],
                    "division_id": found["division_id"],
                    "sucursal_nombre": _normalize_text(getattr(getattr(item, "sucursal", None), "nombre", "")),
                    "bodega_nombre": found["bodega_nombre"],
                    "division_nombre": found["division_nombre"],
                    "subdivision_nombre": found["subdivision_nombre"],
                    "cantidad": 0,
                    "label": found["label"],
                },
            )
        item._inspection_location_payload = {
            "ubicacion_bodega": "\n".join(
                f'{location["label"]} ({int(location["cantidad"])} uds)'
                for location in locations
            ),
            "ubicaciones_bodega": locations,
            "equivalentes": equivalents_map.get(key, []),
        }

    return inspection_items


_CODIGO_BASE_RE = re.compile(r"^\s*([A-Za-z]+\d+)([A-Za-z]*)(-[^\s]+)?\s*$")


def _codigo_base_key(codigo):
    """(base, sufijo) de un codigo como P0359RX-P -> ("P0359", "-P"): lo que
    cambia entre casas comerciales son las letras del medio (RX, MS, V...)."""
    match = _CODIGO_BASE_RE.match(str(codigo or ""))
    if not match:
        return None
    return match.group(1).upper(), (match.group(3) or "").upper()


def _inspection_equivalents(target_keys):
    """{(sucursal_id, producto_id): [equivalente]}: productos del mismo repuesto
    en otra casa comercial que tienen stock en esa sucursal, para que si no
    encuentran el repuesto sepan donde mas buscarlo. Primero los que comparten
    OEM; si no hay ninguno con stock, los del mismo codigo base y tamano
    (P0359RX-P ~ P0359MS-P). Se ignoran inactivos y ubicaciones que no son un
    lugar fisico (SIN UBICACION, POR UBICAR)."""
    from inventario.models import Inventario
    from productos.models import OEMProducto, Producto

    product_ids = {product_id for _, product_id in target_keys}
    branch_ids = {branch_id for branch_id, _ in target_keys}

    oems_by_product = {}
    oem_rows = list(
        OEMProducto.objects.filter(producto_id__in=product_ids).values_list("producto_id", "oem_id")
    )
    for product_id, oem_id in oem_rows:
        oems_by_product.setdefault(product_id, set()).add(oem_id)
    products_by_oem = {}
    if oem_rows:
        for product_id, oem_id in OEMProducto.objects.filter(
            oem_id__in={oem_id for _, oem_id in oem_rows}, producto__activo=True
        ).values_list("producto_id", "oem_id"):
            products_by_oem.setdefault(oem_id, set()).add(product_id)

    # Codigo base: candidatos por prefijo de codigo.
    keys_by_product = {}
    for producto in Producto.objects.filter(id__in=product_ids).only("id", "codigo"):
        key = _codigo_base_key(producto.codigo)
        if key:
            keys_by_product[producto.id] = key
    bases = {base for base, _ in keys_by_product.values()}
    products_by_base = {}
    if bases:
        prefix_filter = Q()
        for base in bases:
            prefix_filter |= Q(codigo__istartswith=base)
        for producto in Producto.objects.filter(prefix_filter, activo=True).only("id", "codigo"):
            key = _codigo_base_key(producto.codigo)
            if key:
                products_by_base.setdefault(key, set()).add(producto.id)

    related_by_product = {}
    for product_id in product_ids:
        by_oem = set()
        for oem_id in oems_by_product.get(product_id, set()):
            by_oem |= products_by_oem.get(oem_id, set())
        by_oem.discard(product_id)
        by_code = set(products_by_base.get(keys_by_product.get(product_id), set()))
        by_code.discard(product_id)
        related_by_product[product_id] = (by_oem, by_code)

    all_related = set()
    for by_oem, by_code in related_by_product.values():
        all_related |= by_oem | by_code
    if not all_related:
        return {}

    stock_rows = (
        Inventario.objects.filter(
            producto_id__in=all_related,
            cantidad__gt=0,
            subdivision__division__bodega__sucursal_id__in=branch_ids,
        )
        .exclude(subdivision__division__nombre__iregex=r"^\s*(sin ubicaci[oó]n|por ubicar)\s*$")
        .select_related("producto", "subdivision__division__bodega")
        .order_by(
            "producto__codigo",
            "subdivision__division__bodega__nombre",
            "subdivision__division__nombre",
            "subdivision__nombre",
        )
    )
    stock_by_branch_product = {}
    for row in stock_rows:
        branch_id = int(row.subdivision.division.bodega.sucursal_id)
        stock_by_branch_product.setdefault((branch_id, int(row.producto_id)), []).append(row)

    def build(branch_id, ids, criterio):
        entries = []
        for equivalent_id in sorted(ids):
            rows = stock_by_branch_product.get((branch_id, equivalent_id), [])
            if not rows:
                continue
            producto = rows[0].producto
            entries.append(
                {
                    "producto_id": int(equivalent_id),
                    "codigo": _normalize_text(producto.codigo),
                    "nombre": _normalize_text(producto.nombre),
                    "criterio": criterio,
                    "ubicaciones": [
                        {
                            "subdivision_id": int(row.subdivision_id),
                            "division_id": int(row.subdivision.division_id),
                            "label": _subdivision_label(row.subdivision),
                            "cantidad": int(row.cantidad),
                        }
                        for row in rows
                    ],
                }
            )
        return entries

    result = {}
    for branch_id, product_id in target_keys:
        by_oem, by_code = related_by_product.get(product_id, (set(), set()))
        entries = build(branch_id, by_oem, "oem") or build(branch_id, by_code, "codigo")
        if entries:
            result[(branch_id, product_id)] = entries
    return result


def _previous_count_found_subdivisions(inspection_items):
    """{item_id: [ubicacion]} con las subdivisiones donde algun conteo
    anterior de la cadena de reconteos encontro el producto (cantidad > 0)."""
    from inventario.models import SubDivision

    chains = {}
    pending = {}
    for item in inspection_items:
        if getattr(item, "reconteo_de_id", None):
            chains[int(item.id)] = []
            pending[int(item.id)] = int(item.reconteo_de_id)
    if not pending:
        return {}

    # Sube por la cadena (reconteo de reconteo...), maximo unos pocos niveles.
    for _ in range(6):
        if not pending:
            break
        previous = {
            row.id: row
            for row in InspeccionAleatoriaItem.objects.filter(id__in=set(pending.values())).only(
                "id", "reconteo_de_id", "conteo_ubicaciones"
            )
        }
        next_pending = {}
        for item_id, previous_id in pending.items():
            row = previous.get(previous_id)
            if row is None:
                continue
            for entry in row.conteo_ubicaciones if isinstance(row.conteo_ubicaciones, list) else []:
                if not isinstance(entry, dict):
                    continue
                sub_id = _normalize_int(entry.get("subdivision_id"), 0)
                # Solo lo que el revisor encontro donde el sistema NO lo tenia.
                # Si el sistema ya lo tenia ahi (cantidad_sistema > 0) y hoy esa
                # ubicacion ya no tiene stock, el producto se movio de fila
                # (compra local, traslado, cambio en Inventario): pedirla otra
                # vez mandaba a buscar en una fila donde ya no esta.
                if (
                    sub_id
                    and _normalize_int(entry.get("cantidad_contada"), 0) > 0
                    and _normalize_int(entry.get("cantidad_sistema"), 0) <= 0
                ):
                    chains[item_id].append(sub_id)
            if row.reconteo_de_id:
                next_pending[item_id] = int(row.reconteo_de_id)
        pending = next_pending

    all_ids = {sub_id for ids in chains.values() for sub_id in ids}
    if not all_ids:
        return {}
    subdivisions = {
        sub.id: sub
        for sub in SubDivision.objects.filter(id__in=all_ids).select_related("division__bodega")
    }
    result = {}
    for item_id, ids in chains.items():
        seen = set()
        for sub_id in ids:
            sub = subdivisions.get(sub_id)
            if sub is None or sub_id in seen:
                continue
            seen.add(sub_id)
            result.setdefault(item_id, []).append(_serialize_found_location(sub))
    return result


def _is_random_inspection_pending(inspection):
    return (
        str(getattr(inspection, "estado", "") or "").strip().lower()
        != InspeccionAleatoriaDiaria.Estados.COMPLETADA
    )


def _with_product_search(items):
    """Referencias y OEM de cada producto, para el buscador del revisor."""
    from core.search_utils import attach_product_search

    attach_product_search(items)
    return items


def _serialize_random_inspection(inspection, *, viewer=None):
    division_id = _inspection_division_scope(inspection)
    subdivision_id = _inspection_subdivision_scope(inspection)
    inspection_items = list(
        inspection.items.select_related("sucursal", "producto", "verificado_por").all()
    )
    inspection_items = _attach_random_inspection_locations(
        inspection_items, division_id=division_id, subdivision_id=subdivision_id
    )
    is_pending = _is_random_inspection_pending(inspection)
    viewer_id = getattr(viewer, "id", None)
    viewer_is_assignee = viewer_id is not None and int(viewer_id) == int(inspection.usuario_id)
    # El revisor nunca ve el inventario esperado ni si coincidio (ni antes ni
    # despues de enviar): eso lo decide solo administracion. Si el revisor
    # tambien es administrador, se le oculta solo mientras cuenta.
    hide_expected = bool(
        viewer_is_assignee
        and (
            not _can_verify_random_inspection(viewer)
            or (is_pending and not inspection.conteo_revelado)
        )
    )
    live_expected = (
        _live_expected_quantities(
            inspection_items, division_id=division_id, subdivision_id=subdivision_id
        )
        if is_pending
        else {}
    )
    division = getattr(inspection, "division", None) if inspection.division_id else None
    subdivision = getattr(inspection, "subdivision", None) if inspection.subdivision_id else None
    return {
        "id": int(inspection.id),
        "codigo": _normalize_text(getattr(inspection, "codigo", "")),
        "usuario_id": int(inspection.usuario_id),
        # Revision compartida: quienes la cuentan (el asignado primero).
        "participantes": [
            {"id": int(person.id), "nombre": _format_user_display_name(person)}
            for person in [inspection.usuario, *inspection.colaboradores.all()]
            if person is not None
        ] if getattr(inspection, "pk", None) else [],
        "fecha_programada": inspection.fecha_programada.isoformat(),
        "estado": str(inspection.estado or "").strip(),
        "total_items": int(inspection.total_items or len(inspection_items)),
        "cobertura_porcentaje": float(inspection.cobertura_porcentaje or 0),
        "completada_en": _parse_iso_timestamp(inspection.completada_en),
        "borrador_paso_actual": int(inspection.borrador_paso_actual or 0),
        "borrador_version": int(inspection.borrador_version or 0),
        "borrador_fase": str(inspection.borrador_fase or "").strip(),
        "borrador_indice_correccion": int(inspection.borrador_indice_correccion or 0),
        "borrador_tiene_novedad": bool(inspection.borrador_tiene_novedad),
        "borrador_nota_general": str(inspection.borrador_nota_general or ""),
        "conteo_revelado": bool(inspection.conteo_revelado),
        "es_por_division": bool(inspection.es_por_division),
        "es_por_lista": bool(inspection.es_por_lista),
        "columnas_origen": list(inspection.columnas_origen or []),
        "division_id": int(inspection.division_id) if inspection.division_id else None,
        "division_nombre": _normalize_text(getattr(division, "nombre", "")),
        "es_por_subdivision": bool(inspection.es_por_subdivision),
        "subdivision_id": int(inspection.subdivision_id) if inspection.subdivision_id else None,
        "subdivision_nombre": _normalize_text(getattr(subdivision, "nombre", "")),
        "nota_general": str(inspection.nota_general or "").strip(),
        "items": _with_product_search([
            _serialize_random_inspection_item(
                item,
                hide_expected=hide_expected,
                live_expected=live_expected.get((int(item.sucursal_id), int(item.producto_id)))
                if is_pending
                else None,
            )
            for item in inspection_items
        ]),
    }


def _random_inspection_subdivision_labels(items):
    """{subdivision_id: "Bodega / Division / Subdivision"} de los conteos por ubicacion."""
    subdivision_ids = set()
    for item in items:
        # Donde estaba antes de que el revisor lo pasara a otra fila.
        for sub_id in getattr(item, "movido_desde", None) or []:
            if _normalize_int(sub_id, 0) > 0:
                subdivision_ids.add(_normalize_int(sub_id, 0))
        for entry in item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else []:
            subdivision_id = _normalize_int((entry or {}).get("subdivision_id"), 0) if isinstance(entry, dict) else 0
            if subdivision_id > 0:
                subdivision_ids.add(subdivision_id)
    if not subdivision_ids:
        return {}
    rows = SubDivision.objects.filter(pk__in=subdivision_ids).values(
        "id", "nombre", "division__nombre", "division__bodega__nombre"
    )
    return {
        int(row["id"]): " / ".join(
            part
            for part in (
                _normalize_text(row.get("division__bodega__nombre")),
                _normalize_text(row.get("division__nombre")),
                _normalize_text(row.get("nombre")),
            )
            if part
        )
        for row in rows
    }


def _serialize_random_inspection_admin_item(item, subdivision_labels=None):
    serialized = _serialize_random_inspection_item(item)
    inspection = getattr(item, "inspeccion", None)
    inspection_user = getattr(inspection, "usuario", None)
    subdivision_labels = subdivision_labels or {}
    # Conteo por ubicacion con nombre legible, para que administracion vea
    # donde estuvo la diferencia (lo contado vs lo que habia en el sistema).
    location_counts = []
    for entry in item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else []:
        if not isinstance(entry, dict):
            continue
        subdivision_id = _normalize_int(entry.get("subdivision_id"), 0)
        label = subdivision_labels.get(subdivision_id) or " / ".join(
            part for part in str(entry.get("key") or "").split("::")[1:] if part
        )
        location_counts.append(
            {
                "subdivision_id": subdivision_id or None,
                "label": label or "Ubicacion",
                "cantidad_contada": entry.get("cantidad_contada"),
                "cantidad_sistema": entry.get("cantidad_sistema"),
                "no_encontrado": bool(entry.get("no_encontrado")),
                # Unidades que pasaron a TEMPORAL al contar ("No lo encontre").
                "a_temporal": max(0, _normalize_int(entry.get("a_temporal"), 0)),
            }
        )
    serialized["ubicaciones_conteo"] = location_counts
    serialized["movido_desde_ubicaciones"] = [
        {"subdivision_id": sub_id, "label": subdivision_labels.get(sub_id) or "Ubicacion"}
        for sub_id in serialized.get("movido_desde") or []
    ]
    serialized["en_temporal"] = sum(entry["a_temporal"] for entry in location_counts)
    shortfall = int(getattr(item, "cantidad_faltante", 0) or 0)
    recovered = int(getattr(item, "faltante_recuperado", 0) or 0)
    serialized["cantidad_faltante"] = shortfall
    serialized["faltante_recuperado"] = recovered
    serialized["faltante_pendiente"] = max(0, shortfall - recovered)
    serialized["faltante_recuperaciones"] = (
        item.faltante_recuperaciones if isinstance(getattr(item, "faltante_recuperaciones", None), list) else []
    )
    serialized["recupera_faltantes"] = (
        item.recupera_faltantes if isinstance(getattr(item, "recupera_faltantes", None), list) else []
    )
    if getattr(item, "agregado_por_revisor", False) and getattr(item, "encontrado_en_id", None):
        serialized["otras_ubicaciones"] = [
            {
                "subdivision_id": int(row["subdivision_id"]),
                "label": " / ".join(
                    part
                    for part in (
                        _normalize_text(row["subdivision__division__bodega__nombre"]),
                        _normalize_text(row["subdivision__division__nombre"]),
                        _normalize_text(row["subdivision__nombre"]),
                    )
                    if part
                ),
                "cantidad": int(row["total"] or 0),
            }
            for row in Inventario.objects.filter(
                producto_id=item.producto_id,
                subdivision__division__bodega__sucursal_id=item.sucursal_id,
                cantidad__gt=0,
            )
            .exclude(subdivision_id=item.encontrado_en_id)
            .values(
                "subdivision_id",
                "subdivision__division__bodega__nombre",
                "subdivision__division__nombre",
                "subdivision__nombre",
            )
            .annotate(total=Sum("cantidad"))
            .order_by("subdivision__division__nombre", "subdivision__nombre")
        ]
    serialized.update(
        {
            "inspeccion_id": int(item.inspeccion_id),
            "inspeccion_codigo": _normalize_text(getattr(inspection, "codigo", "")) if inspection is not None else "",
            "reconteos": int(getattr(item, "reconteos", 0) or 0),
            "max_reconteos": MAX_RANDOM_INSPECTION_RECOUNTS,
            "max_conteos": MAX_RANDOM_INSPECTION_COUNTS,
            "conteos": _recount_history(item) if (item.reconteos or item.reconteo_de_id or item.verificacion_estado == InspeccionAleatoriaItem.EstadosVerificacion.RECONTEO) else [],
            "reconteo_enviado_a": _recount_sent_to_code(item),
            "inspeccion_descripcion": _inspection_display_name(inspection),
            "fecha_programada": (
                inspection.fecha_programada.isoformat()
                if inspection is not None and getattr(inspection, "fecha_programada", None)
                else ""
            ),
            "inspeccion_estado": (
                str(getattr(inspection, "estado", "") or "").strip()
                if inspection is not None
                else ""
            ),
            "inspeccion_usuario_id": (
                int(inspection.usuario_id)
                if inspection is not None and getattr(inspection, "usuario_id", None) is not None
                else None
            ),
            "inspeccion_usuario_nombre": _format_user_display_name(inspection_user)
            if inspection_user is not None
            else "",
        }
    )
    return serialized


def _recount_history(item):
    """Todos los conteos del producto en esta cadena de reconteos (original y
    reconteos), del primero al ultimo: cuanto conto cada vez, en que revision,
    cual es este y cual el actual (el ultimo)."""
    root = item
    seen = {root.id}
    while root.reconteo_de_id and root.reconteo_de_id not in seen:
        parent = InspeccionAleatoriaItem.objects.select_related("inspeccion").filter(pk=root.reconteo_de_id).first()
        if parent is None:
            break
        seen.add(parent.id)
        root = parent
    chain = [root]
    while len(chain) < 10:
        child = (
            InspeccionAleatoriaItem.objects.select_related("inspeccion")
            .filter(reconteo_de_id=chain[-1].id)
            .order_by("-id")
            .first()
        )
        if child is None or child.id in {c.id for c in chain}:
            break
        chain.append(child)
    history = []
    for index, entry in enumerate(chain, start=1):
        history.append(
            {
                "numero": index,
                "item_id": int(entry.id),
                "inspeccion_codigo": _normalize_text(getattr(entry.inspeccion, "codigo", "")),
                "cantidad": int(entry.cantidad_reportada) if entry.cantidad_reportada is not None else None,
                "esperado": int(entry.cantidad_esperada or 0),
                "no_encontrado": bool(entry.no_encontrado),
                "fecha": entry.revisado_en.isoformat() if entry.revisado_en else None,
                "es_este": entry.id == item.id,
                "actual": index == len(chain),
            }
        )
    return history


def _normalize_random_inspection_review_state(value):
    normalized = _normalize_text(value).lower()
    if normalized in {"coincide", "ok", "completo", "si", "true", "1"}:
        return InspeccionAleatoriaItem.EstadosRevision.COINCIDE
    if normalized in {
        "no_coincide",
        "no coincide",
        "incompleto",
        "no",
        "false",
        "0",
    }:
        return InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE
    return InspeccionAleatoriaItem.EstadosRevision.PENDIENTE


def _can_verify_random_inspection(user):
    if user is None or not getattr(user, "is_authenticated", False):
        return False
    if is_app_admin(user):
        return True
    return user.roles.filter(
        permisos__modulo=RolPermiso.Modulos.USUARIOS,
        permisos__puede_actualizar=True,
    ).exists()


def _get_random_inspection_verify_recipients():
    user_model = get_user_model()
    queryset = (
        user_model.objects.filter(is_active=True)
        .filter(
            Q(preferencia_operativa__es_administrador=True)
            | Q(is_superuser=True)
            | Q(
                roles__permisos__modulo=RolPermiso.Modulos.USUARIOS,
                roles__permisos__puede_actualizar=True,
            )
        )
        .distinct()
        .order_by("id")
    )
    recipients = []
    for user in queryset:
        recipient = _sanitize_recipient(
            {"id": str(int(user.id)), "name": _format_user_display_name(user)}
        )
        if recipient is not None:
            recipients.append(recipient)
    return recipients


def _upsert_random_inspection_verify_reminder(store, inspection, mismatch_count, actor_user):
    recipients = _get_random_inspection_verify_recipients()
    if not recipients:
        return False

    actor_name = _format_user_display_name(actor_user)
    inspection_ref = f"#{int(inspection.id)}"
    reminder = _sanitize_reminder(
        {
            "id": f"insp-verify-{int(inspection.id)}",
            "date": timezone.localdate().isoformat(),
            "time": timezone.localtime().strftime("%H:%M"),
            "description": (
                f"{actor_name} reporto diferencias en la inspeccion aleatoria "
                f"{inspection_ref} ({mismatch_count} producto(s))."
            ),
            "creator": {"id": str(int(actor_user.id)), "name": actor_name},
            "recipients": recipients,
            "context": {
                "type": RANDOM_INSPECTION_CONTEXT_TYPE,
                "id": str(int(inspection.id)),
                "label": f"Inspeccion aleatoria {inspection_ref}",
            },
            "kind": RANDOM_INSPECTION_VERIFY_KIND,
            "createdAt": _iso_now(),
            "completedBy": [],
        }
    )
    if reminder is None:
        return False

    existing_payload = (
        list(store.payload)
        if isinstance(store.payload, list)
        else []
    )
    reminder_id = _normalize_id(reminder.get("id"))
    target_index = None
    for index, existing in enumerate(existing_payload):
        if _normalize_id(existing.get("id")) == reminder_id:
            target_index = index
            break

    if target_index is None:
        existing_payload = [reminder, *existing_payload]
    else:
        merged = _merge_reminder(existing_payload[target_index], reminder)
        if merged is None:
            return False
        existing_payload[target_index] = merged

    normalized_payload = _normalize_reminder_list(existing_payload)
    changed = normalized_payload != (
        store.payload if isinstance(store.payload, list) else []
    )
    if changed:
        store.payload = normalized_payload
    return changed


def _build_random_inspection_admin_summary_reminder(today, user_summaries, admin_recipients, *, time_str=None, reminder_date=None):
    if not admin_recipients or not user_summaries:
        return None
    pending_count = sum(1 for u in user_summaries if not u["completada"] and not u.get("disculpada", False))
    completed_count = sum(1 for u in user_summaries if u["completada"] or u.get("disculpada", False))
    total_count = len(user_summaries)
    if pending_count == 0:
        description = f"Todos los usuarios ({total_count}) completaron su inspeccion aleatoria del dia."
    else:
        description = (
            f"Resumen de inspecciones del dia: {completed_count}/{total_count} completadas, "
            f"{pending_count} pendiente(s)."
        )
    date_str = (reminder_date or today).isoformat()
    reminder_time = time_str or f"{RANDOM_INSPECTION_START_HOUR:02d}:00"
    return {
        "id": f"insp-admin-summary-{date_str}",
        "date": date_str,
        "time": reminder_time,
        "description": description,
        "creator": {"id": "sistema", "name": "Sistema"},
        "recipients": admin_recipients,
        "context": {
            "type": RANDOM_INSPECTION_CONTEXT_TYPE,
            "id": date_str,
            "label": f"Resumen inspecciones {date_str}",
            "detalle_usuarios": user_summaries,
        },
        "kind": RANDOM_INSPECTION_ADMIN_SUMMARY_KIND,
        "deadlineAt": "",
        "decision": {"status": "pendiente", "reason": "", "by": None, "at": ""},
        "createdAt": _iso_now(),
        "completedBy": [],
    }


def _upsert_random_inspection_admin_summary_reminder(
    store, today, *, time_str=None, reminder_date=None, override_time=False
):
    inspections_today = list(
        InspeccionAleatoriaDiaria.objects
        .filter(fecha_programada=today)
        .select_related("usuario")
    )
    if not inspections_today:
        # Dia sin inspecciones (por ejemplo, se borraron las automaticas que
        # nadie empezo): su resumen ya no tiene nada pendiente y se quita, si
        # no quedaba en rojo para siempre.
        summary_id = f"insp-admin-summary-{(reminder_date or today).isoformat()}"
        payload = store.payload if isinstance(store.payload, list) else []
        kept = [
            item for item in payload
            if not (isinstance(item, dict) and _normalize_id(item.get("id")) == summary_id)
        ]
        if len(kept) != len(payload):
            store.payload = kept
            return True
        return False

    # Avance de las que siguen abiertas: asi el resumen distingue a quien ya
    # esta contando (con X de Y productos) de quien todavia no empieza.
    open_ids = [
        i.id for i in inspections_today
        if i.estado != InspeccionAleatoriaDiaria.Estados.COMPLETADA and not i.disculpada
    ]
    progress = {}
    if open_ids:
        for row in (
            InspeccionAleatoriaItem.objects.filter(inspeccion_id__in=open_ids)
            .values("inspeccion_id")
            .annotate(
                total=Count("id"),
                contados=Count("id", filter=Q(cantidad_reportada__isnull=False) | Q(no_encontrado=True)),
            )
        ):
            progress[row["inspeccion_id"]] = (int(row["contados"] or 0), int(row["total"] or 0))

    user_map = {}
    for inspection in inspections_today:
        user = inspection.usuario
        if user is None:
            continue
        user_id = str(int(user.id))
        is_completed = inspection.estado == InspeccionAleatoriaDiaria.Estados.COMPLETADA
        is_disculpada = bool(inspection.disculpada)
        nota_general = str(inspection.nota_general or "").strip()
        contados, total_items = progress.get(inspection.id, (0, 0))
        started = inspection.id in progress and (
            contados > 0
            or bool(str(inspection.borrador_fase or "").strip())
            or int(inspection.borrador_paso_actual or 0) > 0
        )
        # Ultimo guardado del conteo: si es reciente, esta contando ahora mismo.
        last_activity = inspection.updated_at.isoformat() if started and inspection.updated_at else ""
        # Un usuario puede tener varias inspecciones el mismo dia (la
        # automatica, "enviar ahora", por division). Antes bastaba con que UNA
        # estuviera completada o disculpada para mostrarlo como terminado, y
        # quedaban ocultas otras a medio contar. Ahora tienen que estar todas.
        if user_id not in user_map:
            user_map[user_id] = {
                "id": user_id,
                "name": _format_user_display_name(user),
                "completada": is_completed,
                "disculpada": is_disculpada and not is_completed,
                "nota_general": nota_general,
                "en_curso": started,
                "contados": contados if started else 0,
                "total_items": total_items if started else 0,
                "ultima_actividad": last_activity,
            }
        else:
            current = user_map[user_id]
            if started:
                current["en_curso"] = True
                current["contados"] = int(current.get("contados") or 0) + contados
                current["total_items"] = int(current.get("total_items") or 0) + total_items
                current["ultima_actividad"] = max(str(current.get("ultima_actividad") or ""), last_activity)
            all_closed = (
                (current["completada"] or current["disculpada"])
                and (is_completed or is_disculpada)
            )
            all_completed = current["completada"] and is_completed
            current["completada"] = all_completed
            current["disculpada"] = all_closed and not all_completed
            if nota_general:
                existing_note = user_map[user_id].get("nota_general") or ""
                user_map[user_id]["nota_general"] = (
                    f"{existing_note}; {nota_general}" if existing_note else nota_general
                )

    if not user_map:
        return False

    user_summaries = sorted(user_map.values(), key=lambda u: u["name"])
    admin_recipients = _get_random_inspection_verify_recipients()
    if not admin_recipients:
        return False

    reminder = _sanitize_reminder(
        _build_random_inspection_admin_summary_reminder(
            today, user_summaries, admin_recipients, time_str=time_str, reminder_date=reminder_date
        )
    )
    if reminder is None:
        return False

    all_completed = all(u["completada"] or u.get("disculpada", False) for u in user_summaries)
    existing_payload = list(store.payload) if isinstance(store.payload, list) else []
    reminder_id = _normalize_id(reminder.get("id"))

    target_index = None
    for index, existing in enumerate(existing_payload):
        if not isinstance(existing, dict):
            continue
        if _normalize_id(existing.get("id")) == reminder_id:
            target_index = index
            break
        if _normalize_id(existing.get("kind")) == RANDOM_INSPECTION_ADMIN_SUMMARY_KIND:
            check_date = (reminder_date or today).isoformat()
            if str(existing.get("date") or "").strip() == check_date:
                target_index = index
                break

    if target_index is not None:
        existing_reminder = existing_payload[target_index]
        merged = _merge_reminder(existing_reminder, reminder)
        if merged is None:
            return False
        # Solo un envio del admin le cambia la hora. El refresco periodico (cada
        # consulta del admin) o un conteo terminado le ponian la de la
        # inspeccion automatica o las 09:00, y un envio de las 12:15 salia a
        # las 11:46, como si fuera de antes.
        if not override_time and isinstance(existing_reminder, dict) and existing_reminder.get("time"):
            merged["time"] = existing_reminder["time"]
        admin_ids = sorted(r["id"] for r in admin_recipients)
        merged["completedBy"] = sorted(set(admin_ids)) if all_completed else []
        existing_payload[target_index] = merged
    else:
        admin_ids = sorted(r["id"] for r in admin_recipients)
        reminder["completedBy"] = sorted(set(admin_ids)) if all_completed else []
        existing_payload = [reminder, *existing_payload]

    normalized_payload = _normalize_reminder_list(existing_payload)
    changed = normalized_payload != (store.payload if isinstance(store.payload, list) else [])
    if changed:
        store.payload = normalized_payload
    return changed


def _inspection_scope_stock_rows(*, sucursal_id, producto_id, division_id=None, subdivision_id=None):
    queryset = Inventario.objects.select_for_update().filter(
        producto_id=int(producto_id),
        subdivision__division__bodega__sucursal_id=int(sucursal_id),
    )
    if division_id is not None:
        queryset = queryset.filter(subdivision__division_id=int(division_id))
    if subdivision_id is not None:
        queryset = queryset.filter(subdivision_id=int(subdivision_id))
    return queryset.order_by("id")


def _take_from_inventory_rows(rows, required):
    remaining = int(required)
    for row in rows:
        if remaining <= 0:
            break
        current_qty = int(row.cantidad or 0)
        take = min(current_qty, remaining)
        if take <= 0:
            continue
        row.cantidad = current_qty - take
        row.save(update_fields=["cantidad"])
        remaining -= take
    return remaining


def _adjust_inventory_for_inspection_verification(
    *, sucursal_id, producto_id, delta, division_id=None, subdivision_id=None
):
    delta = int(delta or 0)
    if delta == 0:
        return

    stock_queryset = _inspection_scope_stock_rows(
        sucursal_id=sucursal_id,
        producto_id=producto_id,
        division_id=division_id,
        subdivision_id=subdivision_id,
    )

    if delta < 0:
        required = abs(delta)
        rows = list(stock_queryset)
        available = sum(int(item.cantidad or 0) for item in rows)
        if available < required:
            raise ValidationError(
                {
                    "detail": (
                        "No hay suficiente inventario actual para aplicar la reduccion confirmada."
                    )
                }
            )
        _take_from_inventory_rows(rows, required)
        return

    target = stock_queryset.filter(cantidad__gt=0).first() or stock_queryset.first()
    if target is not None:
        target.cantidad = int(target.cantidad or 0) + delta
        target.save(update_fields=["cantidad"])
        return

    subdivisions = SubDivision.objects.select_related("division__bodega").filter(
        division__bodega__sucursal_id=int(sucursal_id)
    )
    if division_id is not None:
        subdivisions = subdivisions.filter(division_id=int(division_id))
    if subdivision_id is not None:
        subdivisions = subdivisions.filter(pk=int(subdivision_id))
    subdivision = subdivisions.order_by("id").first()
    if subdivision is None:
        raise ValidationError(
            {
                "detail": (
                    "La sucursal no tiene subdivisiones configuradas para ajustar inventario."
                )
            }
        )

    inventory_row, _ = Inventario.objects.select_for_update().get_or_create(
        subdivision=subdivision,
        producto_id=int(producto_id),
        referencia="",
        defaults={"cantidad": 0},
    )
    inventory_row.cantidad = int(inventory_row.cantidad or 0) + delta
    inventory_row.save(update_fields=["cantidad"])


def _adjust_inventory_at_subdivision(
    *, subdivision_id, sucursal_id, producto_id, delta, division_id=None, scope_subdivision_id=None
):
    """Aplica `delta` en la ubicacion contada (y no en "la primera por id").

    Si al restar esa ubicacion ya no tiene suficiente (se movio stock despues
    del conteo), el faltante se toma del resto del alcance.
    """
    delta = int(delta or 0)
    if delta == 0:
        return

    location_rows = list(
        Inventario.objects.select_for_update()
        .filter(
            producto_id=int(producto_id),
            subdivision_id=int(subdivision_id),
            subdivision__division__bodega__sucursal_id=int(sucursal_id),
        )
        .order_by("id")
    )

    if delta > 0:
        if location_rows:
            target = location_rows[0]
            target.cantidad = int(target.cantidad or 0) + delta
            target.save(update_fields=["cantidad"])
            return
        if not SubDivision.objects.filter(
            pk=int(subdivision_id), division__bodega__sucursal_id=int(sucursal_id)
        ).exists():
            _adjust_inventory_for_inspection_verification(
                sucursal_id=sucursal_id,
                producto_id=producto_id,
                delta=delta,
                division_id=division_id,
                subdivision_id=scope_subdivision_id,
            )
            return
        inventory_row, _ = Inventario.objects.select_for_update().get_or_create(
            subdivision_id=int(subdivision_id),
            producto_id=int(producto_id),
            referencia="",
            defaults={"cantidad": 0},
        )
        inventory_row.cantidad = int(inventory_row.cantidad or 0) + delta
        inventory_row.save(update_fields=["cantidad"])
        return

    remaining = _take_from_inventory_rows(location_rows, abs(delta))
    if remaining > 0:
        _adjust_inventory_for_inspection_verification(
            sucursal_id=sucursal_id,
            producto_id=producto_id,
            delta=-remaining,
            division_id=division_id,
            subdivision_id=scope_subdivision_id,
        )


def _valid_location_counts(item):
    entries = item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else []
    valid = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        subdivision_id = _normalize_int(entry.get("subdivision_id"), 0)
        contada = entry.get("cantidad_contada")
        sistema = entry.get("cantidad_sistema")
        if subdivision_id <= 0 or contada is None or sistema is None:
            continue
        valid.append(
            {
                "subdivision_id": subdivision_id,
                "cantidad_contada": max(0, _normalize_int(contada, 0)),
                "cantidad_sistema": max(0, _normalize_int(sistema, 0)),
            }
        )
    return valid


def _apply_random_inspection_adjustment(item, cantidad_confirmada, confirmed_by_location=None, extra_locations=None):
    """Deja el stock en lo confirmado, medido contra el stock AL CONTAR.

    delta = confirmado - stock_al_contar, aplicado al stock actual: asi las
    ventas/entradas hechas entre el conteo y la aprobacion no se cuentan dos
    veces. Si el conteo fue por ubicacion, cada ubicacion queda corregida por
    separado: con la cantidad que el admin confirmo para cada una
    (`confirmed_by_location` = {subdivision_id: cantidad}) o, si no la paso,
    con lo contado cuando el total confirmado coincide con lo contado.
    """
    division_id = _inspection_division_scope(item.inspeccion)
    scope_subdivision_id = _inspection_subdivision_scope(item.inspeccion)
    total_delta = int(cantidad_confirmada) - int(item.cantidad_esperada or 0)
    location_counts = _valid_location_counts(item)
    if confirmed_by_location:
        location_counts = [
            {
                **entry,
                "cantidad_contada": int(
                    confirmed_by_location.get(entry["subdivision_id"], entry["cantidad_contada"])
                ),
            }
            for entry in location_counts
        ]
    # Ubicaciones nuevas donde aparecieron unidades (el admin las agrega al
    # verificar): suman `cantidad_contada` alli, sin restar nada.
    if extra_locations:
        location_counts = location_counts + [
            {
                "subdivision_id": int(entry["subdivision_id"]),
                "cantidad_contada": int(entry["cantidad"]),
                "cantidad_sistema": 0,
            }
            for entry in extra_locations
        ]
    applied = 0
    # Lo que ya estaba corregido a mano: cuenta como aplicado pero no mueve
    # stock (ni entra al Kardex ni deja faltante).
    ya_corregido = 0
    per_location = []
    if location_counts and int(cantidad_confirmada) == sum(
        entry["cantidad_contada"] for entry in location_counts
    ):
        # Primero las restas: si algo no alcanza, falla antes de sumar nada.
        ordered = sorted(
            location_counts,
            key=lambda entry: entry["cantidad_contada"] - entry["cantidad_sistema"],
        )
        for entry in ordered:
            location_delta = entry["cantidad_contada"] - entry["cantidad_sistema"]
            if location_delta == 0:
                continue
            # Ya corregida a mano despues del conteo (p. ej. se encontro el
            # resto en otra ubicacion y se repartio desde Inventario): si la
            # ubicacion ya tiene lo confirmado no se vuelve a restar/sumar; si
            # no, el ajuste caia sobre la otra ubicacion y la dejaba en 0.
            stock_actual = (
                Inventario.objects.filter(
                    producto_id=int(item.producto_id),
                    subdivision_id=int(entry["subdivision_id"]),
                    subdivision__division__bodega__sucursal_id=int(item.sucursal_id),
                ).aggregate(total=Sum("cantidad"))["total"]
            )
            if stock_actual is not None and int(stock_actual) == int(entry["cantidad_contada"]):
                applied += location_delta
                ya_corregido += location_delta
                per_location.append(
                    {"subdivision_id": entry["subdivision_id"], "delta": 0, "ya_corregida": True}
                )
                continue
            _adjust_inventory_at_subdivision(
                subdivision_id=entry["subdivision_id"],
                sucursal_id=item.sucursal_id,
                producto_id=item.producto_id,
                delta=location_delta,
                division_id=division_id,
                scope_subdivision_id=scope_subdivision_id,
            )
            applied += location_delta
            per_location.append({"subdivision_id": entry["subdivision_id"], "delta": location_delta})

    residual = total_delta - applied
    if residual:
        _adjust_inventory_for_inspection_verification(
            sucursal_id=item.sucursal_id,
            producto_id=item.producto_id,
            delta=residual,
            division_id=division_id,
            subdivision_id=scope_subdivision_id,
        )
    return {
        "delta_total": total_delta - ya_corregido,
        "delta_conteo": total_delta,
        "ya_corregido": ya_corregido,
        "por_ubicacion": per_location,
        "residual": residual,
    }


def _move_inspection_item_stock(item, target_subdivision, only_subdivision_ids=None):
    """"No lo encontre" + el admin sabe donde esta: mueve todo el stock del
    producto que hay en el alcance revisado a `target_subdivision`.
    Con `only_subdivision_ids` solo desde esas ubicaciones: el alcance ya es
    toda la sucursal y, si no, se llevaba tambien lo de bodega u otras filas
    que nadie movio."""
    queryset = _inspection_scope_stock_rows(
        sucursal_id=item.sucursal_id,
        producto_id=item.producto_id,
        division_id=_inspection_division_scope(item.inspeccion),
        subdivision_id=_inspection_subdivision_scope(item.inspeccion),
    ).exclude(subdivision_id=int(target_subdivision.id))
    if only_subdivision_ids is not None:
        queryset = queryset.filter(subdivision_id__in=[int(sub_id) for sub_id in only_subdivision_ids])
    rows = list(queryset)
    moved = 0
    origins = []
    for row in rows:
        quantity = int(row.cantidad or 0)
        if quantity <= 0:
            continue
        origins.append({"subdivision_id": int(row.subdivision_id), "cantidad": quantity})
        moved += quantity
        # Se movio todo: la ubicacion vieja no queda en 0, se quita.
        row.delete()
    if moved:
        target_row, _ = Inventario.objects.select_for_update().get_or_create(
            subdivision=target_subdivision,
            producto_id=int(item.producto_id),
            referencia="",
            defaults={"cantidad": 0},
        )
        target_row.cantidad = int(target_row.cantidad or 0) + moved
        target_row.save(update_fields=["cantidad"])
    # "No lo encontre" ya paso sus unidades a TEMPORAL al contar: se traen de ahi.
    pending_temporal = _temporal_pending_qty(item)
    if pending_temporal and int(target_subdivision.id) not in _por_encontrar_subdivision_ids(
        item.sucursal_id
    ):
        from_temporal = _take_from_temporal(item, pending_temporal, target_subdivision)
        if from_temporal:
            origins.append({"subdivision_id": "TEMPORAL", "cantidad": from_temporal})
            moved += from_temporal
    return {"cantidad": moved, "origenes": origins}


def _temporal_subdivision_or_none(sucursal_id):
    from inventario.por_ubicar import get_temporal_subdivision

    return get_temporal_subdivision(sucursal_id, create=False)


def _plan_not_found_to_temporal(item, cantidad_confirmada, confirmed_by_location):
    """No lo encontre no es "hay 0": al aprobar, lo que el sistema tenia en
    las ubicaciones donde no lo encontraron pasa a TEMPORAL de la sucursal (el
    total no cambia) en vez de descontarse. Si el admin escribio otra cantidad
    para esa ubicacion (o desmarco la opcion) se respeta lo que puso.

    Devuelve None si no aplica, o {modo, subdivisiones, cantidad,
    cantidad_confirmada, confirmed_by_location} con lo que se debe ajustar."""
    special_ids = set(_por_encontrar_subdivision_ids(item.sucursal_id))
    raw_entries = {
        _normalize_int(entry.get("subdivision_id"), 0): entry
        for entry in (item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else [])
        if isinstance(entry, dict)
    }
    valid = _valid_location_counts(item)
    if valid:
        if confirmed_by_location:
            confirmed = {
                entry["subdivision_id"]: int(confirmed_by_location.get(entry["subdivision_id"], entry["cantidad_contada"]))
                for entry in valid
            }
        elif int(cantidad_confirmada) == sum(entry["cantidad_contada"] for entry in valid):
            confirmed = {entry["subdivision_id"]: entry["cantidad_contada"] for entry in valid}
        else:
            # El admin escribio otro total: decide el.
            return None
        targets = [
            entry for entry in valid
            # "No lo encontre" en esa ubicacion, o en todo el producto.
            if (
                bool((raw_entries.get(entry["subdivision_id"]) or {}).get("no_encontrado"))
                or (bool(item.no_encontrado) and entry["cantidad_contada"] == 0)
            )
            and entry["cantidad_sistema"] > 0
            and confirmed[entry["subdivision_id"]] == 0
            and entry["subdivision_id"] not in special_ids
        ]
        if not targets:
            return None
        adjusted = dict(confirmed)
        for entry in targets:
            # Para el ajuste esa ubicacion "queda como estaba"; luego se mueve.
            adjusted[entry["subdivision_id"]] = entry["cantidad_sistema"]
        return {
            "modo": "ubicaciones",
            "subdivisiones": [entry["subdivision_id"] for entry in targets],
            "cantidad": sum(entry["cantidad_sistema"] for entry in targets),
            "cantidad_confirmada": sum(adjusted.values()),
            "confirmed_by_location": adjusted,
        }
    expected = int(item.cantidad_esperada or 0)
    if item.no_encontrado and expected > 0 and int(cantidad_confirmada) == int(item.cantidad_reportada or 0):
        # No lo encontro en ninguna parte (sin conteo por ubicacion): todo lo
        # que habia en lo revisado pasa a TEMPORAL.
        return {
            "modo": "todo",
            "subdivisiones": [],
            "cantidad": expected,
            "cantidad_confirmada": expected,
            "confirmed_by_location": None,
        }
    return None


def _move_not_found_to_temporal(item, plan):
    """Mueve a TEMPORAL el stock actual de las ubicaciones del plan (o de todo
    lo revisado si modo == "todo"). Cada referencia conserva la suya; la
    ubicacion vieja no queda en 0, se quita."""
    from inventario.por_ubicar import get_por_encontrar_subdivision

    temporal = get_por_encontrar_subdivision(item.sucursal_id)
    if temporal is None:
        return {"cantidad": 0, "origenes": [], "temporal": None}
    special_ids = _por_encontrar_subdivision_ids(item.sucursal_id)
    if plan["modo"] == "todo":
        rows = _inspection_scope_stock_rows(
            sucursal_id=item.sucursal_id,
            producto_id=item.producto_id,
            division_id=_inspection_division_scope(item.inspeccion),
            subdivision_id=_inspection_subdivision_scope(item.inspeccion),
        )
    else:
        rows = Inventario.objects.select_for_update().filter(
            producto_id=int(item.producto_id),
            subdivision_id__in=[int(sub_id) for sub_id in plan["subdivisiones"]],
            subdivision__division__bodega__sucursal_id=int(item.sucursal_id),
        ).order_by("id")
    moved = 0
    origins = {}
    for row in list(rows.exclude(subdivision_id__in=special_ids)):
        quantity = int(row.cantidad or 0)
        if quantity <= 0:
            continue
        target_row, _ = Inventario.objects.select_for_update().get_or_create(
            subdivision=temporal,
            producto_id=int(item.producto_id),
            referencia=row.referencia or "",
            defaults={"cantidad": 0},
        )
        target_row.cantidad = int(target_row.cantidad or 0) + quantity
        target_row.save(update_fields=["cantidad"])
        origins[int(row.subdivision_id)] = origins.get(int(row.subdivision_id), 0) + quantity
        moved += quantity
        row.delete()
    return {
        "cantidad": moved,
        "origenes": [{"subdivision_id": sub_id, "cantidad": qty} for sub_id, qty in origins.items()],
        "temporal": _subdivision_label(temporal),
    }


def _temporal_pending_qty(item):
    """Unidades de este conteo que pasaron a TEMPORAL por "No lo encontre"."""
    return sum(
        max(0, _normalize_int(entry.get("a_temporal"), 0))
        for entry in (item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else [])
        if isinstance(entry, dict)
    )


def _has_difference_besides_temporal(item):
    """El conteo tuvo diferencia en alguna ubicacion que no es la que se mando
    a TEMPORAL por "No lo encontre"."""
    for entry in item.conteo_ubicaciones or []:
        if not isinstance(entry, dict) or _normalize_int(entry.get("a_temporal"), 0) > 0:
            continue
        if entry.get("no_encontrado"):
            return True
        contada = entry.get("cantidad_contada")
        sistema = entry.get("cantidad_sistema")
        if contada is not None and sistema is not None and _normalize_int(contada, 0) != _normalize_int(sistema, 0):
            return True
    return False


def release_orphaned_recount_source(sender, instance, **kwargs):
    """post_delete de un item: si era el reconteo de otro conteo y ese conteo
    sigue "Enviado a reconteo" sin ningun otro reconteo, vuelve a Pendientes
    (si no, no aparece en ningun lado para decidir y el mapa queda naranja)."""
    source_id = getattr(instance, "reconteo_de_id", None)
    if not source_id:
        return
    if InspeccionAleatoriaItem.objects.filter(reconteo_de_id=source_id).exists():
        return
    estados = InspeccionAleatoriaItem.EstadosVerificacion
    InspeccionAleatoriaItem.objects.filter(
        pk=source_id, verificacion_estado=estados.RECONTEO
    ).update(verificacion_estado=estados.PENDIENTE, updated_at=timezone.now())


def drop_recounts_located_from_temporal(*, sucursal_id, producto_ids, actor_user=None):
    """Un administrador saco de TEMPORAL (desde Inventario) todo lo de un
    producto que estaba ahi por "No lo encontre": ya lo encontro y ubico, asi
    que su reconteo abierto y aun sin tocar deja de pedirse. Se quita de la
    revision y el conteo original queda con una nota. Devuelve cuantos quito."""
    sub_ids = _por_encontrar_subdivision_ids(int(sucursal_id))
    product_ids = sorted({int(pid) for pid in (producto_ids or []) if pid})
    if not sub_ids or not product_ids:
        return 0
    still_in_temporal = set(
        Inventario.objects.filter(
            subdivision_id__in=sub_ids, producto_id__in=product_ids, cantidad__gt=0
        ).values_list("producto_id", flat=True)
    )
    located = [pid for pid in product_ids if pid not in still_in_temporal]
    if not located:
        return 0
    candidates = (
        InspeccionAleatoriaItem.objects.select_related("reconteo_de", "inspeccion", "producto")
        .filter(
            sucursal_id=int(sucursal_id),
            producto_id__in=located,
            reconteo_de__isnull=False,
            estado_revision=InspeccionAleatoriaItem.EstadosRevision.PENDIENTE,
            cantidad_reportada__isnull=True,
            no_encontrado=False,
            agregado_por_revisor=False,
            movido_por_revisor=False,
        )
        .exclude(inspeccion__estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
    )
    removed = 0
    touched_inspections = set()
    for item in candidates:
        if item.conteo_ubicaciones or str(item.observacion or "").strip():
            continue
        source = item.reconteo_de
        if source is None or _temporal_pending_qty(source) <= 0:
            continue
        # Si en otra ubicacion tambien hubo diferencia (p. ej. contaron 1 y el
        # sistema tenia 10), el reconteo sigue haciendo falta: ubicar lo de
        # TEMPORAL no resuelve esa otra diferencia.
        if _has_difference_besides_temporal(source):
            continue
        code = _normalize_text(getattr(item.inspeccion, "codigo", ""))
        note = (
            f"[Sistema] Lo ubicaron desde Inventario (salio de TEMPORAL): "
            f"se quito del reconteo {code}. Era la unica diferencia: queda resuelto."
        )
        current_note = _normalize_text(source.nota_verificacion)
        source.nota_verificacion = f"{current_note}\n{note}".strip() if current_note else note
        # La unica diferencia era lo de TEMPORAL y ya se ubico: el conteo queda
        # resuelto (sin tocar stock: ya se movio desde Inventario). Si se
        # quedara "Enviado a reconteo" sin reconteo, no se podria resolver.
        update_fields = ["nota_verificacion", "updated_at"]
        if source.verificacion_estado == InspeccionAleatoriaItem.EstadosVerificacion.RECONTEO:
            source.verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.APROBADA
            source.verificado_en = timezone.now()
            if getattr(actor_user, "is_authenticated", False):
                source.verificado_por = actor_user
            update_fields += ["verificacion_estado", "verificado_en", "verificado_por"]
        source.save(update_fields=update_fields)
        _record_random_inspection_audit(
            source,
            actor_user,
            f"{_normalize_text(getattr(item.producto, 'codigo', ''))}: ubicado desde Inventario; se quito del reconteo {code}.",
            {"reconteo_item_id": int(item.id), "inspeccion_id": int(item.inspeccion_id)},
        )
        touched_inspections.add(int(item.inspeccion_id))
        item.delete()
        removed += 1
    for inspection in InspeccionAleatoriaDiaria.objects.filter(pk__in=sorted(touched_inspections)):
        inspection.total_items = inspection.items.count()
        inspection.borrador_version = int(inspection.borrador_version or 0) + 1
        inspection.save(update_fields=["total_items", "borrador_version", "updated_at"])
    return removed


def _por_encontrar_subdivision_ids(sucursal_id):
    """POR ENCONTRAR de la sucursal (TEMPORAL es una ubicacion mas, sin relacion)."""
    from inventario.por_ubicar import get_por_encontrar_subdivision

    sub = get_por_encontrar_subdivision(sucursal_id, create=False)
    return [int(sub.id)] if sub is not None else []


def _take_from_temporal(item, quantity, target_subdivision=None):
    """Saca hasta `quantity` unidades del producto de POR ENCONTRAR (y luego de TEMPORAL): las lleva a
    `target_subdivision` o, sin destino, las descuenta. Devuelve cuantas."""
    sub_ids = _por_encontrar_subdivision_ids(item.sucursal_id)
    if not sub_ids or int(quantity) <= 0:
        return 0
    remaining = int(quantity)
    for row in Inventario.objects.select_for_update().filter(
        producto_id=int(item.producto_id), subdivision_id__in=sub_ids, cantidad__gt=0
    ).order_by("subdivision__division__nombre", "id"):
        if remaining <= 0:
            break
        take = min(int(row.cantidad or 0), remaining)
        row.cantidad = int(row.cantidad or 0) - take
        if row.cantidad <= 0:
            row.delete()
        else:
            row.save(update_fields=["cantidad"])
        if target_subdivision is not None:
            target_row, _ = Inventario.objects.select_for_update().get_or_create(
                subdivision=target_subdivision,
                producto_id=int(item.producto_id),
                referencia=row.referencia or "",
                defaults={"cantidad": 0},
            )
            target_row.cantidad = int(target_row.cantidad or 0) + take
            target_row.save(update_fields=["cantidad"])
        remaining -= take
    return int(quantity) - remaining


def _not_found_to_temporal_on_count(item, actor_user):
    """"No lo encontre" no es 0: al guardar el conteo, lo que el sistema tenia
    en las ubicaciones donde no lo encontraron pasa YA a TEMPORAL con la misma
    cantidad (el total no cambia) y queda ahi hasta que aparezca. El reconteo
    sirve para encontrarlo y devolverle su ubicacion.

    Esas ubicaciones quedan en el conteo marcadas `a_temporal` con sistema 0,
    para que aprobar despues no vuelva a sumar ni descontar nada. Devuelve las
    unidades movidas (0 si no aplica)."""
    if not item.no_encontrado and not any(
        isinstance(entry, dict) and entry.get("no_encontrado")
        for entry in (item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else [])
    ):
        return 0
    plan = _plan_not_found_to_temporal(item, int(item.cantidad_reportada or 0), None)
    if plan is None:
        return 0
    moved = _move_not_found_to_temporal(item, plan)
    quantity = int(moved["cantidad"] or 0)
    if quantity <= 0:
        return 0
    moved_by_location = {int(origin["subdivision_id"]): int(origin["cantidad"]) for origin in moved["origenes"]}
    if isinstance(item.conteo_ubicaciones, list):
        entries = []
        for entry in item.conteo_ubicaciones:
            if isinstance(entry, dict) and _normalize_int(entry.get("subdivision_id"), 0) in moved_by_location:
                entry = {
                    **entry,
                    "cantidad_contada": 0,
                    "cantidad_sistema": 0,
                    "a_temporal": moved_by_location[_normalize_int(entry.get("subdivision_id"), 0)],
                }
            entries.append(entry)
    else:
        entries = []
    present = {_normalize_int(entry.get("subdivision_id"), 0) for entry in entries if isinstance(entry, dict)}
    for sub_id, qty in moved_by_location.items():
        if sub_id not in present:
            # Sin conteo por ubicacion: se deja constancia de donde salio.
            entries.append({
                "subdivision_id": sub_id,
                "cantidad_contada": 0,
                "cantidad_sistema": 0,
                "no_encontrado": True,
                "a_temporal": qty,
            })
    item.conteo_ubicaciones = entries
    item.cantidad_esperada = max(0, int(item.cantidad_esperada or 0) - quantity)
    note = (
        f"[Sistema] No lo encontraron: {quantity} u. pasaron a {moved['temporal'] or 'TEMPORAL'} "
        "hasta que aparezca (el total no cambia). Reenvia el conteo para ubicarlo."
    )
    item.observacion = f"{item.observacion}\n{note}".strip() if item.observacion else note
    item.save(update_fields=["conteo_ubicaciones", "cantidad_esperada", "observacion", "updated_at"])
    _record_random_inspection_audit(
        item,
        actor_user,
        f"Inspeccion aleatoria #{int(item.inspeccion_id)}: no lo encontraron; {quantity} u. pasaron a "
        f"{moved['temporal'] or 'TEMPORAL'} (el total no cambia).",
        moved,
    )
    return quantity


def _move_found_stock_here(item, target_subdivision, quantity):
    """El revisor encontro `quantity` unidades en `target_subdivision`: se
    traen desde las otras ubicaciones del producto en la sucursal; si no
    alcanzan, lo que falta se suma como ajuste."""
    rows = list(
        Inventario.objects.select_for_update()
        .filter(
            producto_id=int(item.producto_id),
            subdivision__division__bodega__sucursal_id=int(item.sucursal_id),
            cantidad__gt=0,
        )
        .exclude(subdivision_id=int(target_subdivision.id))
        .order_by("id")
    )
    remaining = int(quantity)
    origins = []
    for row in rows:
        if remaining <= 0:
            break
        take = min(int(row.cantidad or 0), remaining)
        if take <= 0:
            continue
        row.cantidad = int(row.cantidad or 0) - take
        if row.cantidad <= 0:
            # Movido de un lado a otro: la ubicacion que queda vacia se quita.
            row.delete()
        else:
            row.save(update_fields=["cantidad"])
        origins.append({"subdivision_id": int(row.subdivision_id), "cantidad": take})
        remaining -= take
    target_row, _ = Inventario.objects.select_for_update().get_or_create(
        subdivision=target_subdivision,
        producto_id=int(item.producto_id),
        referencia="",
        defaults={"cantidad": 0},
    )
    target_row.cantidad = int(target_row.cantidad or 0) + int(quantity)
    target_row.save(update_fields=["cantidad"])
    return {"movido": int(quantity) - remaining, "ajuste": remaining, "origenes": origins}


def _open_shortfalls_queryset(*, sucursal_id, producto_id):
    """Faltantes aprobados de este producto en la sucursal que siguen abiertos."""
    return InspeccionAleatoriaItem.objects.filter(
        sucursal_id=int(sucursal_id),
        producto_id=int(producto_id),
        verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.APROBADA,
        cantidad_faltante__gt=F("faltante_recuperado"),
    )


def _register_shortfall_recovery(shortfall_item, quantity, actor_user, *, origen, source_item=None, subdivision=None):
    """Descuenta `quantity` del faltante abierto de `shortfall_item` y deja
    registrado de donde aparecio. No toca el stock (quien llama ya lo sumo)."""
    entry = {
        "cantidad": int(quantity),
        "origen": origen,
        "item_id": int(source_item.id) if source_item is not None else None,
        "inspeccion_id": int(source_item.inspeccion_id) if source_item is not None else None,
        "subdivision_id": int(subdivision.id) if subdivision is not None else None,
        "ubicacion": _subdivision_label(subdivision) if subdivision is not None else "",
        "usuario": _format_user_display_name(actor_user) if actor_user is not None else "",
        "fecha": _iso_now(),
    }
    shortfall_item.faltante_recuperado = int(shortfall_item.faltante_recuperado or 0) + int(quantity)
    shortfall_item.faltante_recuperaciones = [
        *(shortfall_item.faltante_recuperaciones if isinstance(shortfall_item.faltante_recuperaciones, list) else []),
        entry,
    ]
    shortfall_item.save(update_fields=["faltante_recuperado", "faltante_recuperaciones", "updated_at"])


def _recover_open_shortfalls(item, quantity, actor_user, subdivision=None):
    """`item` aparecio con `quantity` unidades de mas: se descuentan de los
    faltantes abiertos del producto en la sucursal, del mas antiguo al mas
    nuevo. Devuelve [{item_id, inspeccion_id, cantidad}] de lo que cerro."""
    remaining = int(quantity or 0)
    applied = []
    if remaining <= 0:
        return applied
    shortfalls = (
        _open_shortfalls_queryset(sucursal_id=item.sucursal_id, producto_id=item.producto_id)
        .exclude(pk=item.pk)
        .select_for_update()
        .order_by("verificado_en", "id")
    )
    for shortfall in shortfalls:
        if remaining <= 0:
            break
        pending = int(shortfall.cantidad_faltante or 0) - int(shortfall.faltante_recuperado or 0)
        take = min(pending, remaining)
        if take <= 0:
            continue
        _register_shortfall_recovery(
            shortfall, take, actor_user, origen="inspeccion", source_item=item, subdivision=subdivision
        )
        applied.append(
            {"item_id": int(shortfall.id), "inspeccion_id": int(shortfall.inspeccion_id), "cantidad": int(take)}
        )
        remaining -= take
    return applied


def _record_random_inspection_audit(item, actor_user, detalle, valores):
    from django.contrib.contenttypes.models import ContentType

    from auditoria.models import RegistroAuditoria

    RegistroAuditoria.objects.create(
        usuario=actor_user if getattr(actor_user, "is_authenticated", False) else None,
        accion=RegistroAuditoria.Acciones.OTRO,
        content_type=ContentType.objects.get_for_model(InspeccionAleatoriaItem),
        object_id=str(item.pk),
        representacion_objeto=str(item)[:255],
        valores_nuevos=valores,
        detalles=detalle,
    )


def _pending_warranty_quantities(keys):
    """Unidades en salidas de garantia aun sin aprobar por (sucursal, producto).

    Esas salidas no descuentan stock hasta que el admin las acepta, pero el
    producto ya puede no estar fisicamente: explica faltantes al contar.
    """
    from movimientos.models import DetalleMovimiento, MovimientoInventario  # Import tardio

    if not keys:
        return {}
    rows = (
        DetalleMovimiento.objects.filter(
            movimiento_inventario__garantia_pendiente=True,
            movimiento_inventario__estado_garantia=MovimientoInventario.EstadoGarantia.SOLICITADA,
            movimiento_inventario__sucursal_id__in=sorted({branch_id for branch_id, _ in keys}),
            producto_id__in=sorted({product_id for _, product_id in keys}),
        )
        .values("movimiento_inventario__sucursal_id", "producto_id")
        .annotate(total=Sum("cantidad"))
    )
    return {
        (
            _normalize_int(row.get("movimiento_inventario__sucursal_id"), 0),
            _normalize_int(row.get("producto_id"), 0),
        ): max(0, _normalize_int(row.get("total"), 0))
        for row in rows
    }


def _subdivision_stock_quantities(subdivision_ids, product_ids):
    if not subdivision_ids or not product_ids:
        return {}
    rows = (
        Inventario.objects.filter(
            subdivision_id__in=sorted(subdivision_ids),
            producto_id__in=sorted(product_ids),
        )
        .values("subdivision_id", "producto_id")
        .annotate(total=Sum("cantidad"))
    )
    return {
        (_normalize_int(row.get("subdivision_id"), 0), _normalize_int(row.get("producto_id"), 0)):
            max(0, _normalize_int(row.get("total"), 0))
        for row in rows
    }


def _parse_random_inspection_location_counts(raw_value):
    """Normaliza el conteo por ubicacion que manda el cliente.

    Acepta [{key, subdivision_id, cantidad}] o {key: cantidad}. Devuelve None
    si no vino (para no pisar lo guardado) y [] si vino vacio.
    """
    if raw_value is None:
        return None
    if isinstance(raw_value, dict):
        raw_value = [{"key": key, "cantidad": value} for key, value in raw_value.items()]
    if not isinstance(raw_value, list):
        return None
    parsed = []
    seen = set()
    for entry in raw_value[:100]:
        if not isinstance(entry, dict):
            continue
        key = _normalize_text(entry.get("key"))[:300]
        subdivision_id = _normalize_int(entry.get("subdivision_id"), 0) or None
        if not key and not subdivision_id:
            continue
        identity = (key, subdivision_id)
        if identity in seen:
            continue
        seen.add(identity)
        raw_qty = entry.get("cantidad", entry.get("cantidad_contada"))
        quantity = None
        if raw_qty is not None and str(raw_qty).strip() != "":
            quantity = _normalize_int(raw_qty, -1)
            if quantity < 0:
                quantity = None
        # "No lo encontre" en esta ubicacion: cuenta como 0 ahi.
        not_found = bool(entry.get("no_encontrado"))
        if not_found:
            quantity = 0
        parsed.append(
            {
                "key": key,
                "subdivision_id": subdivision_id,
                "cantidad_contada": quantity,
                "no_encontrado": not_found,
            }
        )
    return parsed


def _parse_optional_quantity(raw_value):
    if raw_value is None or str(raw_value).strip() == "":
        return None
    quantity = _normalize_int(raw_value, -1)
    return quantity if quantity >= 0 else -1


# Health check usado por Render para verificar que el servicio esté vivo.
def ping(request):
    # ?db=1: tambien prueba la base de datos (lo usa el login para saber si
    # el sistema ya responde). Sin el parametro sigue igual que siempre para
    # el health check de Render.
    if request.GET.get("db") == "1":
        from django.db import connection

        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT 1")
        except Exception:
            return JsonResponse({"message": "db_down"}, status=503)
    return JsonResponse({"message": "pong", "framework": "Django"})


TABLE_LAYOUT_SCOPE_SET = {"local", "session"}
TABLE_LAYOUT_KEY_PATTERN = re.compile(
    r"^(?P<scope>local|session):(?P<key>[a-z0-9][a-z0-9_-]{0,119}-table-(?:columns|state)(?:-[a-z0-9_-]{1,40})?)$",
    re.IGNORECASE,
)
MAX_TABLE_LAYOUT_ENTRIES_PER_USER = 300
MAX_TABLE_LAYOUT_VALUE_LENGTH = 120_000


def _normalize_table_layout_composite_key(raw_value):
    text = _normalize_text(raw_value)
    if not text:
        return ""

    match = TABLE_LAYOUT_KEY_PATTERN.match(text)
    if not match:
        return ""

    scope = _normalize_text(match.group("scope")).lower()
    key = _normalize_text(match.group("key"))
    if scope not in TABLE_LAYOUT_SCOPE_SET or not key:
        return ""
    return f"{scope}:{key}"


def _normalize_table_layout_value(raw_value, *, allow_null=False):
    if raw_value is None:
        return None if allow_null else ""

    if isinstance(raw_value, str):
        value = raw_value
    else:
        try:
            value = json.dumps(raw_value, ensure_ascii=False, separators=(",", ":"))
        except (TypeError, ValueError):
            return None

    if len(value) > MAX_TABLE_LAYOUT_VALUE_LENGTH:
        return None
    return value


def _sanitize_table_layout_map(raw_map):
    if not isinstance(raw_map, dict):
        return {}

    cleaned = {}
    for raw_key, raw_value in raw_map.items():
        key = _normalize_table_layout_composite_key(raw_key)
        if not key:
            continue
        value = _normalize_table_layout_value(raw_value)
        if value is None:
            continue
        cleaned[key] = value
        if len(cleaned) >= MAX_TABLE_LAYOUT_ENTRIES_PER_USER:
            break
    return cleaned


USER_THEMES = {"light", "dark"}


class UserThemeAPIView(APIView):
    """Tema claro/oscuro del usuario, guardado en la base (no en el navegador)."""

    permission_classes = [IsAuthenticated]

    def get(self, request):
        preference = UsuarioPreferencia.objects.filter(usuario=request.user).only("tema").first()
        tema = str(getattr(preference, "tema", "") or "")
        return Response({"tema": tema if tema in USER_THEMES else ""}, status=status.HTTP_200_OK)

    def put(self, request):
        tema = _normalize_text(request.data.get("tema")).lower()
        if tema not in USER_THEMES:
            return Response(
                {"detail": "El tema debe ser `light` o `dark`."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        preference, _ = UsuarioPreferencia.objects.get_or_create(usuario=request.user)
        if preference.tema != tema:
            preference.tema = tema
            preference.save(update_fields=["tema", "updated_at"])
        return Response({"tema": tema}, status=status.HTTP_200_OK)


class UserTableLayoutsAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        with transaction.atomic():
            preference, _ = UsuarioPreferencia.objects.select_for_update().get_or_create(
                usuario=request.user
            )
            normalized_layouts = _sanitize_table_layout_map(
                getattr(preference, "table_layouts", {})
            )
            if normalized_layouts != getattr(preference, "table_layouts", {}):
                preference.table_layouts = normalized_layouts
                preference.save(update_fields=["table_layouts", "updated_at"])

        return Response(
            {
                "layouts": normalized_layouts,
                "updated_at": preference.updated_at,
            },
            status=status.HTTP_200_OK,
        )

    def put(self, request):
        incoming_layouts = request.data.get("layouts")
        if not isinstance(incoming_layouts, dict):
            return Response(
                {
                    "detail": (
                        "Debes enviar un objeto en `layouts` con claves `local:<key>` o "
                        "`session:<key>`."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        errors = {}
        normalized_updates = {}
        for raw_key, raw_value in incoming_layouts.items():
            key = _normalize_table_layout_composite_key(raw_key)
            if not key:
                errors[str(raw_key)] = (
                    "Clave invalida. Usa `local:<tabla-table-columns>` o "
                    "`session:<tabla-table-state>`."
                )
                continue

            value = _normalize_table_layout_value(raw_value, allow_null=True)
            if raw_value is not None and value is None:
                errors[key] = (
                    "El valor del layout es invalido o supera el tamaño permitido."
                )
                continue

            normalized_updates[key] = value

        if errors:
            return Response(
                {"detail": "No se pudo guardar uno o más layouts.", "errors": errors},
                status=status.HTTP_400_BAD_REQUEST,
            )

        with transaction.atomic():
            preference, _ = UsuarioPreferencia.objects.select_for_update().get_or_create(
                usuario=request.user
            )
            current_layouts = _sanitize_table_layout_map(
                getattr(preference, "table_layouts", {})
            )

            for key, value in normalized_updates.items():
                if value is None:
                    current_layouts.pop(key, None)
                    continue
                current_layouts[key] = value

            if len(current_layouts) > MAX_TABLE_LAYOUT_ENTRIES_PER_USER:
                return Response(
                    {
                        "detail": (
                            "Se supero el limite de layouts por usuario. "
                            "Elimina algunos y vuelve a intentar."
                        )
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )

            preference.table_layouts = current_layouts
            preference.save(update_fields=["table_layouts", "updated_at"])

        return Response(
            {
                "layouts": current_layouts,
                "updated_at": preference.updated_at,
            },
            status=status.HTTP_200_OK,
        )


# La revision de inspeccion aleatoria / resumenes admin es la parte pesada del
# sondeo (~70 consultas, varios segundos, con la fila global bloqueada). Las
# inspecciones son diarias: revisarlas cada pocos minutos alcanza.
_INSPECTION_CHECK_THROTTLE = timedelta(minutes=3)
_ALL_USERS_INSPECTION_CHECK_THROTTLE = timedelta(minutes=5)
_last_inspection_check_by_user = {}
# Clave para la generacion de inspecciones de todos los revisores (por proceso).
_ALL_USERS_INSPECTION_CHECK_KEY = "__todos__"

# Respuesta ya calculada del sondeo de recordatorios (lista de ~1 MB que
# todos piden cada pocos segundos). Se reutiliza unos segundos por proceso y
# se invalida cuando este proceso guarda el ReminderState. Entre procesos, lo
# nuevo tarda como mucho _REMINDERS_CACHE_SECONDS en verse.
_REMINDERS_CACHE_SECONDS = 8
_reminders_cache_lock = threading.Lock()
_reminders_cache = {"at": 0.0, "entry": None}


def _clear_reminders_cache():
    with _reminders_cache_lock:
        _reminders_cache["entry"] = None


def invalidate_reminders_cache(*_args, **_kwargs):
    _clear_reminders_cache()
    # post_save corre antes del commit: un sondeo en ese momento todavia lee
    # la fila vieja y la guardaba 8 s (lo recien enviado/contado se veia como
    # antes). Se vuelve a limpiar cuando el cambio ya esta confirmado.
    transaction.on_commit(_clear_reminders_cache)


def _cached_reminders_entry():
    with _reminders_cache_lock:
        entry = _reminders_cache["entry"]
        if entry and _time.monotonic() - _reminders_cache["at"] < _REMINDERS_CACHE_SECONDS:
            return entry
    return None


def _store_reminders_entry(reminders, updated_at):
    """Guarda la lista ya reconstruida (sin el aviso `en_progreso`, que cambia aparte)."""
    body = json.dumps(reminders, sort_keys=True, default=str, separators=(",", ":"))
    entry = {
        "reminders": reminders,
        "updated_at": updated_at,
        "version": hashlib.md5(body.encode("utf-8")).hexdigest(),
    }
    with _reminders_cache_lock:
        _reminders_cache["entry"] = entry
        _reminders_cache["at"] = _time.monotonic()
    return entry


def _reminders_response(entry, client_version):
    # `en_progreso` sale de la base en cada consulta (es una sola consulta) y
    # entra en la version, para que se vea apenas el revisor guarda avance.
    reminders = _annotate_random_inspection_progress(entry["reminders"])
    in_progress = sorted(
        str(reminder.get("id"))
        for reminder in reminders
        if isinstance(reminder, dict)
        and isinstance(reminder.get("context"), dict)
        and reminder["context"].get("en_progreso")
    )
    version = hashlib.md5(f"{entry['version']}|{','.join(in_progress)}".encode("utf-8")).hexdigest()
    # La pantalla manda la version que ya tiene: si no cambio nada, no se
    # vuelve a mandar (ni a procesar en el navegador) la lista completa.
    if client_version and client_version == version:
        return Response(
            {"unchanged": True, "version": version, "updated_at": entry["updated_at"]},
            status=status.HTTP_200_OK,
        )
    return Response(
        {"reminders": reminders, "updated_at": entry["updated_at"], "version": version},
        status=status.HTTP_200_OK,
    )


def _annotate_random_inspection_progress(reminders):
    """Marca `context.en_progreso` en los recordatorios de inspeccion aleatoria.

    Se calcula al leer, desde la base (borrador guardado en el servidor), y no
    se escribe en ReminderState: antes salia de un borrador en localStorage
    que ya no existe, asi que el aviso "en progreso" nunca se encendia.
    """
    inspection_ids = set()
    for reminder in reminders:
        context = reminder.get("context") if isinstance(reminder, dict) else None
        if not isinstance(context, dict):
            continue
        if _normalize_id(context.get("type")) != RANDOM_INSPECTION_CONTEXT_TYPE:
            continue
        inspection_id = _normalize_int(context.get("id"), 0)
        if inspection_id > 0:
            inspection_ids.add(inspection_id)
    if not inspection_ids:
        return reminders

    in_progress_ids = {
        int(pk)
        # Solo las que siguen pendientes: al enviar el conteo la version
        # tambien sube y la verificacion del admin salia como "en progreso".
        for pk in InspeccionAleatoriaDiaria.objects.filter(
            pk__in=inspection_ids, borrador_version__gt=0
        )
        .exclude(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
        .values_list("pk", flat=True)
    }
    # Disculpada por el admin: el revisor no la hizo, no debe decir "ya
    # realizaste el conteo".
    excused_ids = {
        int(pk)
        for pk in InspeccionAleatoriaDiaria.objects.filter(
            pk__in=inspection_ids, disculpada=True
        ).values_list("pk", flat=True)
    }
    annotated = []
    for reminder in reminders:
        context = reminder.get("context") if isinstance(reminder, dict) else None
        if (
            isinstance(context, dict)
            and _normalize_id(context.get("type")) == RANDOM_INSPECTION_CONTEXT_TYPE
        ):
            inspection_id = _normalize_int(context.get("id"), 0)
            # "En progreso" es del recordatorio del revisor, no del de verificar.
            is_reviewer_reminder = _normalize_id(reminder.get("kind")) == RANDOM_INSPECTION_KIND
            reminder = {
                **reminder,
                "context": {
                    **context,
                    "en_progreso": is_reviewer_reminder and inspection_id in in_progress_ids,
                    "disculpada": is_reviewer_reminder and inspection_id in excused_ids,
                },
            }
        annotated.append(reminder)
    return annotated


class ReminderStateAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        # El frontend sondea este endpoint cada 4 segundos, por cada usuario
        # conectado (ver REMINDERS_POLL_MS). Tomar select_for_update() sobre
        # la unica fila global en cada uno de esos polls serializa a todos
        # los usuarios entre si -- y si UNA sola consulta se cuelga (una
        # conexion de red rota, por ejemplo), el resto se apila detras
        # esperando el mismo bloqueo hasta tumbar el servicio (ver incidente
        # de app_reminderstate). Por eso: una lectura normal, sin bloqueo,
        # cubre el caso comun de "nada cambio"; el bloqueo solo se toma
        # cuando de verdad hace falta escribir. La revision de inspeccion
        # aleatoria / resumen admin (la unica parte que puede crear filas
        # nuevas) se limita a como mucho una vez por minuto por usuario en
        # vez de en cada poll -- no cambia que hace, solo cada cuanto se
        # invoca.
        client_version = str(request.query_params.get("version") or "").strip()
        user_id = getattr(request.user, "id", None)
        now = timezone.now()
        last_checked = _last_inspection_check_by_user.get(user_id)
        due_for_inspection_check = last_checked is None or (now - last_checked) >= _INSPECTION_CHECK_THROTTLE
        # `fresh=1`: la pantalla acaba de hacer algo (enviar un conteo, una
        # inspeccion...) y necesita verlo ya, no la copia de hasta 8 s.
        wants_fresh = str(request.query_params.get("fresh") or "").strip() == "1"
        if not due_for_inspection_check and not wants_fresh:
            cached = _cached_reminders_entry()
            if cached is not None:
                return _reminders_response(cached, client_version)

        store = ReminderState.get_global(for_update=False)
        current_payload = (
            store.payload
            if isinstance(store.payload, list)
            else []
        )
        reminders = _normalize_reminder_list(current_payload)
        reminders, transfer_history_changed = _hydrate_transfer_history_from_solicitudes(reminders)
        reminders, urgente_changed = _hydrate_urgente_from_solicitudes(reminders)
        needs_write = reminders != current_payload or transfer_history_changed or urgente_changed

        if needs_write or due_for_inspection_check:
            with transaction.atomic():
                store = ReminderState.get_global(for_update=True)
                current_payload = (
                    store.payload
                    if isinstance(store.payload, list)
                    else []
                )
                reminders = _normalize_reminder_list(current_payload)
                reminders, transfer_history_changed = _hydrate_transfer_history_from_solicitudes(
                    reminders
                )
                reminders, urgente_changed = _hydrate_urgente_from_solicitudes(reminders)
                payload_changed = reminders != current_payload or transfer_history_changed or urgente_changed
                if payload_changed:
                    store.payload = reminders

                if due_for_inspection_check:
                    _last_inspection_check_by_user[user_id] = now
                    _, inspection_payload_changed = _ensure_daily_random_inspection_for_user(
                        request.user,
                        store,
                    )
                    last_all_checked = _last_inspection_check_by_user.get(
                        _ALL_USERS_INSPECTION_CHECK_KEY
                    )
                    if (
                        last_all_checked is None
                        or (now - last_all_checked) >= _ALL_USERS_INSPECTION_CHECK_THROTTLE
                    ):
                        _last_inspection_check_by_user[_ALL_USERS_INSPECTION_CHECK_KEY] = now
                        inspection_payload_changed = (
                            _ensure_daily_random_inspections_for_all_users(store)
                            or inspection_payload_changed
                        )
                        inspection_payload_changed = (
                            _purge_orphan_random_inspection_reminders(store)
                            or inspection_payload_changed
                        )
                    summary_changed = _ensure_all_admin_summaries(request.user, store)
                    payload_changed = payload_changed or inspection_payload_changed or summary_changed

                if payload_changed:
                    store.save(update_fields=["payload", "updated_at"])
                reminders = _normalize_reminder_list(store.payload)
                reminders, transfer_history_changed = _hydrate_transfer_history_from_solicitudes(
                    reminders
                )
                reminders, urgente_changed2 = _hydrate_urgente_from_solicitudes(reminders)
                if transfer_history_changed or urgente_changed2:
                    store.payload = reminders
                    store.save(update_fields=["payload", "updated_at"])

        entry = _store_reminders_entry(reminders, store.updated_at)
        return _reminders_response(entry, client_version)

    def put(self, request):
        reminders_payload = request.data.get("reminders")
        if not isinstance(reminders_payload, list):
            return Response(
                {"detail": "Debes enviar un arreglo en `reminders`."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        incoming = _normalize_reminder_list(reminders_payload)
        incoming, _ = _hydrate_transfer_history_from_solicitudes(incoming)

        with transaction.atomic():
            store = ReminderState.get_global(for_update=True)
            existing = _normalize_reminder_list(store.payload)
            existing, _ = _hydrate_transfer_history_from_solicitudes(existing)
            existing_by_id = {
                _normalize_id(item.get("id")): item
                for item in existing
                if _normalize_id(item.get("id"))
            }

            can_create_product_inventory = _can_create_product_inventory_reminders(
                request.user
            )
            if not can_create_product_inventory:
                for reminder in incoming:
                    reminder_id = _normalize_id(reminder.get("id"))
                    if reminder_id in existing_by_id:
                        continue

                    context = (
                        reminder.get("context")
                        if isinstance(reminder.get("context"), dict)
                        else {}
                    )
                    context_type = _normalize_context_type(context.get("type"))
                    if context_type in {"producto", "inventario"}:
                        return Response(
                            {
                                "detail": (
                                    "No tienes permisos para crear recordatorios en "
                                    "productos o inventario."
                                )
                            },
                            status=status.HTTP_403_FORBIDDEN,
                        )

            merged_by_id = {item["id"]: item for item in existing}
            for reminder in incoming:
                reminder_id = reminder["id"]
                previous = merged_by_id.get(reminder_id)
                merged = _merge_reminder(previous, reminder)
                if merged is None:
                    continue
                _keep_transfer_reminder_stage(previous, merged)
                _keep_admin_summary_content(previous, merged)
                merged_by_id[reminder_id] = merged

            # El resumen de inspecciones del admin lo calcula el servidor
            # desde la base: si el navegador que subio la lista traia una copia
            # vieja, se recalcula aqui mismo para que no quede mostrando
            # "0/2 completadas" cuando ya terminaron.
            if _can_verify_random_inspection(request.user):
                store.payload = list(merged_by_id.values())
                _ensure_all_admin_summaries(request.user, store)
                merged_by_id = {
                    _normalize_id(item.get("id")): item
                    for item in _normalize_reminder_list(store.payload)
                    if isinstance(item, dict) and _normalize_id(item.get("id"))
                }

            merged = list(merged_by_id.values())
            merged.sort(key=_created_at_sort_key, reverse=True)
            merged, _ = _hydrate_transfer_history_from_solicitudes(merged)

            store.payload = merged
            store.save(update_fields=["payload", "updated_at"])

        entry = _store_reminders_entry(merged, store.updated_at)
        return _reminders_response(entry, "")


# Un producto se cuenta hasta 3 veces en total: el conteo original y 2 reconteos.
MAX_RANDOM_INSPECTION_COUNTS = 3
MAX_RANDOM_INSPECTION_RECOUNTS = MAX_RANDOM_INSPECTION_COUNTS - 1
RECOUNT_ORIGIN_PREFIX = "Reconteo de "


def _recount_sent_to_code(item):
    """Codigo de la revision a la que se mando a recontar este item."""
    if str(getattr(item, "verificacion_estado", "") or "") != InspeccionAleatoriaItem.EstadosVerificacion.RECONTEO:
        return ""
    child = (
        InspeccionAleatoriaItem.objects.filter(reconteo_de_id=item.id)
        .select_related("inspeccion")
        .order_by("-id")
        .first()
    )
    return _normalize_text(getattr(getattr(child, "inspeccion", None), "codigo", "")) if child else ""


def _send_item_to_recount(item, actor_user, reviewer=None):
    """Manda a contar de nuevo el producto de `item` al mismo revisor: en una
    revision por lista de hoy, "Reconteo de REV-...", una por revision de
    origen (los que se reenvian de la misma van juntos). Hasta
    MAX_RANDOM_INSPECTION_RECOUNTS veces; despues hay que solucionarlo."""
    if int(item.reconteos or 0) >= MAX_RANDOM_INSPECTION_RECOUNTS:
        return None, Response(
            {"detail": f"Ya se conto {MAX_RANDOM_INSPECTION_COUNTS} veces: tienes que solucionarlo aqui."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    # Lo que esta en 0 en el sistema no se manda a contar: se resuelve aqui.
    # Salvo que el revisor SI encontro unidades (esperado 0, contado > 0):
    # ahi tiene sentido pedir otro conteo para confirmarlas.
    encontro = max(
        int(item.cantidad_reportada or 0),
        int(item.cantidad_primer_conteo or 0),
    ) > 0
    if not encontro and int(_live_expected_quantities([item]).get((int(item.sucursal_id), int(item.producto_id)), 0)) <= 0:
        return None, Response(
            {"detail": "Este producto esta en 0 en el sistema: lo que esta en 0 no se manda a contar. Soluciona la diferencia aqui."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    source = item.inspeccion
    # Por defecto vuelve a quien conto; el admin puede mandarlo a otra persona.
    reviewer = reviewer or source.usuario
    origin = f"{RECOUNT_ORIGIN_PREFIX}{_normalize_text(source.codigo) or f'#{int(source.id)}'}"
    today = timezone.localdate()
    recount = (
        InspeccionAleatoriaDiaria.objects.select_for_update()
        .filter(
            usuario=reviewer,
            sucursal_id=item.sucursal_id,
            es_por_lista=True,
            fecha_programada=today,
            nota_general=origin,
        )
        .exclude(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
        .first()
    )
    if recount is None:
        recount = InspeccionAleatoriaDiaria.objects.create(
            usuario=reviewer,
            sucursal_id=item.sucursal_id,
            es_por_lista=True,
            fecha_programada=today,
            estado=InspeccionAleatoriaDiaria.Estados.PENDIENTE,
            total_items=0,
            cobertura_porcentaje=0,
            nota_general=origin,
        )
    if recount.items.filter(producto_id=item.producto_id).exists():
        return None, Response(
            {"detail": f"Ese producto ya esta en el reconteo {recount.codigo}."},
            status=status.HTTP_400_BAD_REQUEST,
        )
    new_item = InspeccionAleatoriaItem(
        inspeccion=recount,
        sucursal_id=item.sucursal_id,
        producto_id=item.producto_id,
        cantidad_esperada=0,
        cantidad_esperada_inicial=0,
        reconteo_de=item,
        reconteos=int(item.reconteos or 0) + 1,
    )
    expected = int(_live_expected_quantities([new_item]).get((int(item.sucursal_id), int(item.producto_id)), 0))
    new_item.cantidad_esperada = expected
    new_item.cantidad_esperada_inicial = expected
    new_item.save()
    recount.total_items = recount.items.count()
    recount.borrador_version = int(recount.borrador_version or 0) + 1
    recount.save(update_fields=["total_items", "borrador_version", "updated_at"])

    store = ReminderState.get_global(for_update=True)
    _upsert_random_inspection_reminder(
        store,
        recount,
        reviewer,
        branch_nombre=_normalize_text(getattr(getattr(item, "sucursal", None), "nombre", "")) or None,
        time_str=timezone.localtime().strftime("%H:%M"),
    )
    store.save()
    return recount, None


def _normalize_random_inspection_verify_action(value):
    normalized = _normalize_text(value).lower()
    if normalized in {"aprobar", "aprobada", "confirmar", "ajustar"}:
        return "aprobar"
    if normalized in {"rechazar", "rechazada", "descartar"}:
        return "rechazar"
    if normalized in {"reubicar", "reubicada", "mover"}:
        return "reubicar"
    if normalized in {"mover_aqui", "mover-aqui", "aceptar_aqui"}:
        return "mover_aqui"
    if normalized in {"recontar", "reconteo", "reenviar"}:
        return "recontar"
    if normalized in {"decidir_movimiento", "movimiento"}:
        return "decidir_movimiento"
    return ""


def _moved_item_awaiting_decision(item):
    """El revisor lo paso a otra fila (o lo encontro en una ubicacion nueva) y
    administracion aun no decide si aprueba ese cambio. Va antes de ajustar o
    recontar: asi el reconteo ya busca en la ubicacion decidida."""
    if str(getattr(item, "movimiento_decision", "") or "").strip():
        return False
    if (
        getattr(item, "movido_por_revisor", False)
        and not getattr(item, "agregado_por_revisor", False)
        and item.encontrado_en_id
    ):
        return True
    return _new_location_awaiting_decision(item)


def _new_location_awaiting_decision(item):
    """Producto que el revisor agrego en una fila donde no estaba (eligio
    "Llevarlas a su ubicacion" o "Pasar a esta ubicacion") o que conto en una
    ubicacion donde el sistema no lo tiene, y la cantidad no cuadra.
    Administracion acepta o rechaza la ubicacion nueva antes de reenviar el
    conteo (si cuadra, el cambio se aprueba o rechaza directo)."""
    if str(getattr(item, "movimiento_decision", "") or "").strip():
        return False
    if getattr(item, "movido_por_revisor", False) and not getattr(item, "agregado_por_revisor", False):
        return False
    if str(getattr(item, "verificacion_estado", "") or "") != InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE:
        return False
    if item.cantidad_reportada is None or int(item.cantidad_reportada) == int(item.cantidad_esperada or 0):
        return False
    entries = _valid_location_counts(item)
    if len(entries) < 2:
        return False
    if getattr(item, "agregado_por_revisor", False) and item.encontrado_en_id:
        return True
    return any(entry["cantidad_contada"] > 0 and entry["cantidad_sistema"] == 0 for entry in entries) and any(
        entry["cantidad_sistema"] > 0 for entry in entries
    )


def _redistribute_to_counted_locations(item):
    """Acepta la ubicacion nueva: el stock del sistema (el total no cambia) se
    reparte como lo conto el revisor. Si conto menos, lo que falta queda en la
    ubicacion nueva; si conto mas, se descuenta de donde sobro. Devuelve el
    reparto nuevo {subdivision_id: cantidad} y lo movido."""
    entries = _valid_location_counts(item)
    total_system = sum(entry["cantidad_sistema"] for entry in entries)
    target = {entry["subdivision_id"]: entry["cantidad_contada"] for entry in entries}
    system = {entry["subdivision_id"]: entry["cantidad_sistema"] for entry in entries}
    residual = total_system - sum(target.values())
    if residual > 0:
        found_id = int(item.encontrado_en_id or 0)
        if target.get(found_id, 0) > 0:
            receiver = found_id
        else:
            # La ubicacion nueva: donde se conto algo y el sistema no tenia.
            new_ids = [sub_id for sub_id in target if target[sub_id] > 0 and system[sub_id] == 0]
            receiver = new_ids[0] if new_ids else max(target, key=lambda sub_id: target[sub_id])
        target[receiver] += residual
    elif residual < 0:
        missing = -residual
        # Primero de donde se conto de mas respecto al sistema.
        for sub_id in sorted(target, key=lambda sub_id: target[sub_id] - system[sub_id], reverse=True):
            if missing <= 0:
                break
            take = min(missing, max(0, target[sub_id] - system[sub_id]))
            target[sub_id] -= take
            missing -= take
        for sub_id in sorted(target, key=lambda sub_id: target[sub_id], reverse=True):
            if missing <= 0:
                break
            take = min(missing, target[sub_id])
            target[sub_id] -= take
            missing -= take

    division_id = _inspection_division_scope(item.inspeccion)
    scope_subdivision_id = _inspection_subdivision_scope(item.inspeccion)
    moved = 0
    deltas = []
    # Primero las restas: si algo no alcanza, falla antes de sumar.
    for sub_id in sorted(target, key=lambda sub_id: target[sub_id] - system[sub_id]):
        delta = target[sub_id] - system[sub_id]
        if not delta:
            continue
        _adjust_inventory_at_subdivision(
            subdivision_id=sub_id,
            sucursal_id=item.sucursal_id,
            producto_id=item.producto_id,
            delta=delta,
            division_id=division_id,
            scope_subdivision_id=scope_subdivision_id,
        )
        if delta > 0:
            moved += delta
        deltas.append({"subdivision_id": sub_id, "delta": delta})
    return {"reparto": target, "cantidad": moved, "por_ubicacion": deltas}


def _get_random_inspection_queryset():
    return (
        InspeccionAleatoriaDiaria.objects.select_related("usuario", "division", "subdivision")
        .prefetch_related(
            "items__sucursal",
            "items__producto",
            "items__verificado_por",
            "items__encontrado_en__division__bodega",
            "colaboradores",
        )
        .order_by("-fecha_programada", "-id")
    )


def _random_inspection_participant_ids(inspection):
    """El asignado y los que cuentan con el (revision compartida)."""
    if inspection is None:
        return []
    ids = [int(inspection.usuario_id)]
    if getattr(inspection, "pk", None):
        ids += [int(uid) for uid in inspection.colaboradores.values_list("id", flat=True) if int(uid) not in ids]
    return ids


def _is_random_inspection_participant(inspection, user):
    if inspection is None or user is None or not getattr(user, "is_authenticated", False):
        return False
    return int(user.id) in _random_inspection_participant_ids(inspection)


def _can_access_random_inspection(user, inspection):
    if inspection is None or user is None or not getattr(user, "is_authenticated", False):
        return False
    if _is_random_inspection_participant(inspection, user):
        return True
    return _can_verify_random_inspection(user)


class RandomInspectionCurrentAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        with transaction.atomic():
            store = ReminderState.get_global(for_update=True)
            payload = store.payload if isinstance(store.payload, list) else []
            normalized_payload = _normalize_reminder_list(payload)
            payload_changed = normalized_payload != payload
            if payload_changed:
                store.payload = normalized_payload

            inspection, inspection_payload_changed = _ensure_daily_random_inspection_for_user(
                request.user,
                store,
            )
            payload_changed = payload_changed or inspection_payload_changed

            if payload_changed:
                store.save(update_fields=["payload", "updated_at"])

        if inspection is None:
            return Response(
                {"inspection": None, "detail": "No hay inspeccion aleatoria para este usuario."},
                status=status.HTTP_200_OK,
            )

        inspection = (
            _get_random_inspection_queryset()
            .filter(pk=inspection.pk)
            .first()
        )
        if inspection is None:
            return Response(
                {"inspection": None, "detail": "No se encontro la inspeccion aleatoria."},
                status=status.HTTP_404_NOT_FOUND,
            )

        return Response(
            {"inspection": _serialize_random_inspection(inspection, viewer=request.user)},
            status=status.HTTP_200_OK,
        )


def _sync_division_inspection_items(inspection_id):
    """Revision por percha (o subdivision) pendiente: la lista sigue al
    inventario en vivo mientras el revisor cuenta.

    - Un producto que ahora tiene stock en la percha y no estaba en la lista
      se agrega (lo ubicaron ahi desde Inventario).
    - Un producto de la lista que todavia no se toco (sin conteo, sin nota,
      no agregado ni movido por el revisor) y que ya no tiene stock en la
      percha se quita: lo cambiaron a otra percha o se acabo (lo que esta en
      0 no se manda a contar).

    Una lista mandada desde el mapa con columnas (`columnas_origen`) solo
    quita (lo intacto que ya no tiene stock en esas columnas) y agrega solo lo
    que ubican en la columna despues de mandarla; lo que ya estaba y no se
    mando (`columnas_excluidos`) no entra.

    Sube `borrador_version` si cambio algo, para que la pantalla abierta lo
    traiga. Devuelve True si hubo cambios.
    """
    with transaction.atomic():
        inspection = _lock_random_inspection(inspection_id)
        if inspection is None or not _is_random_inspection_pending(inspection):
            return False
        # Un reconteo nunca suma ni quita productos solo: se cuenta lo que se pidio.
        if _normalize_text(getattr(inspection, "nota_general", "")).startswith(RECOUNT_ORIGIN_PREFIX):
            return False
        columnas = [
            int(value)
            for value in (inspection.columnas_origen or [])
            if _normalize_int(value, 0) > 0
        ] if getattr(inspection, "es_por_lista", False) else []
        by_columns = bool(columnas)
        if not by_columns and (
            not getattr(inspection, "es_por_division", False)
            or getattr(inspection, "es_por_lista", False)
            or not inspection.division_id
        ):
            return False
        scope_subdivision_id = (
            inspection.subdivision_id
            if not by_columns and getattr(inspection, "es_por_subdivision", False)
            else None
        )
        sucursal_id = int(
            inspection.sucursal_id
            or (
                Division.objects.filter(pk=inspection.division_id)
                .values_list("bodega__sucursal_id", flat=True)
                .first()
                if inspection.division_id
                else 0
            )
            or 0
        )
        if sucursal_id <= 0:
            return False

        if by_columns:
            scope_rows = Inventario.objects.filter(subdivision__division_id__in=columnas)
        else:
            scope_rows = Inventario.objects.filter(subdivision__division_id=int(inspection.division_id))
        if scope_subdivision_id:
            scope_rows = scope_rows.filter(subdivision_id=int(scope_subdivision_id))
        stock_in_scope = {
            int(row["producto_id"]): int(row["total"] or 0)
            for row in scope_rows.values("producto_id").annotate(total=Sum("cantidad"))
        }

        items = list(inspection.items.all())
        listed_ids = {int(item.producto_id) for item in items}

        # Quitar: intactos que ya no tienen stock en la percha.
        to_remove = [
            item for item in items
            if stock_in_scope.get(int(item.producto_id), 0) <= 0
            and item.estado_revision == InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
            and item.cantidad_reportada is None
            and not item.no_encontrado
            and not (item.conteo_ubicaciones or [])
            and not str(item.observacion or "").strip()
            and not item.agregado_por_revisor
            and not item.movido_por_revisor
            and not item.reconteo_de_id
        ]

        # Agregar: fuera de la lista y con stock en la percha (en 0 no entra).
        # Una lista mandada desde el mapa (columnas) NUNCA suma productos sola:
        # se cuenta lo que el admin mando (p. ej. solo el pendiente de la columna).
        # Si: lo que ubican en la columna DESPUES de mandar la lista (no estaba
        # en la columna al enviarla). Lo que ya estaba y no se mando, no.
        if by_columns:
            excluded_raw = getattr(inspection, "columnas_excluidos", None)
            if excluded_raw is None:
                new_ids = set()
            else:
                excluded = {int(v) for v in excluded_raw if _normalize_int(v, 0) > 0}
                new_ids = {
                    pid for pid, qty in stock_in_scope.items()
                    if qty > 0 and pid not in listed_ids and pid not in excluded
                }
        else:
            new_ids = {pid for pid, qty in stock_in_scope.items() if qty > 0 and pid not in listed_ids}
        new_candidates = []
        if new_ids:
            if by_columns:
                # Como la lista a mano: lo esperado es el total de la sucursal.
                branch_stock = {
                    int(row["producto_id"]): max(0, int(row["total"] or 0))
                    for row in Inventario.objects.filter(
                        producto_id__in=sorted(new_ids),
                        subdivision__division__bodega__sucursal_id=sucursal_id,
                    ).values("producto_id").annotate(total=Sum("cantidad"))
                }
                new_candidates = [
                    {"producto_id": pid, "cantidad_esperada": branch_stock.get(pid, 0)}
                    for pid in sorted(new_ids)
                    if branch_stock.get(pid, 0) > 0
                ]
            else:
                new_candidates = [
                    candidate
                    for candidate in _collect_division_inspection_candidates(
                        inspection.division_id, scope_subdivision_id
                    )
                    if int(candidate["producto_id"]) in new_ids
                ]

        if not to_remove and not new_candidates:
            return False

        if to_remove:
            InspeccionAleatoriaItem.objects.filter(pk__in=[item.pk for item in to_remove]).delete()
        if new_candidates:
            if not by_columns:
                new_candidates = _sort_candidates_by_location(
                    new_candidates,
                    division_id=inspection.division_id,
                    subdivision_id=scope_subdivision_id,
                )
            InspeccionAleatoriaItem.objects.bulk_create(
                [
                    _build_random_inspection_item(inspection, candidate, sucursal_id=sucursal_id)
                    for candidate in new_candidates
                ],
                ignore_conflicts=True,
            )
        inspection.total_items = inspection.items.count()
        inspection.borrador_version = int(inspection.borrador_version or 0) + 1
        inspection.save(update_fields=["total_items", "borrador_version", "updated_at"])
        return True


class RandomInspectionVersionAPIView(APIView):
    """Lo minimo para el tiempo real: version del borrador y estado. Cada
    dispositivo lo consulta seguido y solo trae la revision completa cuando
    la version cambio (otro dispositivo o otra persona conto algo)."""

    permission_classes = [IsAuthenticated]

    def get(self, request, inspection_id):
        inspection = (
            InspeccionAleatoriaDiaria.objects.filter(pk=inspection_id)
            .only("id", "usuario_id", "estado", "borrador_version", "columnas_origen")
            .first()
        )
        if inspection is None:
            return Response({"detail": "No se encontro la inspeccion aleatoria."}, status=status.HTTP_404_NOT_FOUND)
        if not _can_access_random_inspection(request.user, inspection):
            return Response({"detail": "No tienes permiso para acceder a esta inspeccion."}, status=status.HTTP_403_FORBIDDEN)
        # Lista de columnas: sigue al inventario aunque la pantalla ya este abierta.
        if inspection.columnas_origen and _sync_division_inspection_items(inspection.id):
            inspection = (
                InspeccionAleatoriaDiaria.objects.filter(pk=inspection_id)
                .only("id", "usuario_id", "estado", "borrador_version")
                .first()
            )
        return Response(
            {
                "version": int(inspection.borrador_version or 0),
                "estado": str(inspection.estado or "").strip(),
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionDetailAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request, inspection_id):
        inspection = (
            _get_random_inspection_queryset()
            .filter(pk=inspection_id)
            .first()
        )
        if inspection is None:
            return Response(
                {"detail": "No se encontro la inspeccion aleatoria."},
                status=status.HTTP_404_NOT_FOUND,
            )

        if not _can_access_random_inspection(request.user, inspection):
            return Response(
                {"detail": "No tienes permiso para acceder a esta inspeccion."},
                status=status.HTTP_403_FORBIDDEN,
            )

        # Revision por percha: la lista sigue al inventario en vivo (lo que
        # se ubico o se saco de la percha desde Inventario).
        if _sync_division_inspection_items(inspection.id):
            inspection = _get_random_inspection_queryset().filter(pk=inspection_id).first()

        return Response(
            {"inspection": _serialize_random_inspection(inspection, viewer=request.user)},
            status=status.HTTP_200_OK,
        )


RANDOM_INSPECTION_DRAFT_PHASES = {"", "conteo", "resumen", "correccion"}
RANDOM_INSPECTION_CONFLICT_DETAIL = (
    "Esta inspeccion se actualizo desde otro dispositivo. Se cargaron los datos "
    "mas recientes: revisalos antes de continuar."
)


def _parse_client_draft_version(data):
    raw_value = data.get("version") if hasattr(data, "get") else None
    if raw_value is None or str(raw_value).strip() == "":
        return None
    version = _normalize_int(raw_value, -1)
    return version if version >= 0 else None


def _lock_random_inspection(inspection_id):
    # of=("self",): la division es opcional (LEFT JOIN) y Postgres no permite
    # FOR UPDATE sobre el lado nulo de un OUTER JOIN.
    return (
        InspeccionAleatoriaDiaria.objects.select_for_update(of=("self",))
        .select_related("usuario", "division", "subdivision")
        .filter(pk=inspection_id)
        .first()
    )


def _random_inspection_conflict_response(inspection_id, request):
    inspection = _get_random_inspection_queryset().filter(pk=inspection_id).first()
    return Response(
        {
            "detail": RANDOM_INSPECTION_CONFLICT_DETAIL,
            "conflict": True,
            "inspection": (
                _serialize_random_inspection(inspection, viewer=request.user)
                if inspection is not None
                else None
            ),
        },
        status=status.HTTP_409_CONFLICT,
    )


def _random_inspection_completed_response():
    return Response(
        {
            "detail": "Esta inspeccion ya fue enviada y no puede volver a realizarse.",
            "completed": True,
        },
        status=status.HTTP_409_CONFLICT,
    )


def registrar_conteo_por_traslado(*, user, sucursal_id, producto_id, conteo, observacion="", origen=""):
    """Conteo de revision de inventario que deja quien rechaza un producto de
    un traslado con "No tengo": cuanto hay y en que ubicacion.

    Queda como una revision por lista ya respondida, de un solo producto. Las
    ubicaciones con stock en el sistema que no vienen en el conteo cuentan 0.
    Si no coincide con el sistema, administracion la verifica como cualquier
    otra revision (aprobar ajusta el inventario).
    """
    sucursal_id = int(sucursal_id)
    producto_id = int(producto_id)
    reported_by_subdivision = {}
    for entry in conteo or []:
        if not isinstance(entry, dict):
            continue
        subdivision_id = _normalize_int(entry.get("subdivision_id"), 0)
        if subdivision_id <= 0:
            continue
        quantity = max(0, _normalize_int(entry.get("cantidad"), 0))
        reported_by_subdivision[subdivision_id] = reported_by_subdivision.get(subdivision_id, 0) + quantity

    with transaction.atomic():
        # Mismo orden de bloqueo que al responder una revision: primero el
        # ReminderState, despues el stock.
        store = ReminderState.get_global(for_update=True)
        stock_rows = list(
            Inventario.objects.select_for_update()
            .filter(producto_id=producto_id, subdivision__division__bodega__sucursal_id=sucursal_id)
            .values_list("subdivision_id", "cantidad")
        )
        system_by_subdivision = {}
        for subdivision_id, quantity in stock_rows:
            system_by_subdivision[int(subdivision_id)] = (
                system_by_subdivision.get(int(subdivision_id), 0) + max(0, int(quantity or 0))
            )
        system_qty = sum(system_by_subdivision.values())
        reported = sum(reported_by_subdivision.values())

        subdivision_ids = [
            subdivision_id for subdivision_id, quantity in system_by_subdivision.items() if quantity > 0
        ]
        subdivision_ids += [
            subdivision_id for subdivision_id in reported_by_subdivision if subdivision_id not in subdivision_ids
        ]
        location_counts = [
            {
                "key": "",
                "subdivision_id": subdivision_id,
                "cantidad_contada": reported_by_subdivision.get(subdivision_id, 0),
                "cantidad_sistema": system_by_subdivision.get(subdivision_id, 0),
            }
            for subdivision_id in subdivision_ids
        ]
        location_change = bool(
            reported == system_qty
            and len(location_counts) >= 2
            and any(entry["cantidad_contada"] != entry["cantidad_sistema"] for entry in location_counts)
        )
        if reported == system_qty and not location_change:
            estado_revision = InspeccionAleatoriaItem.EstadosRevision.COINCIDE
            verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.SIN_NOVEDAD
        else:
            estado_revision = InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE
            verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE

        observacion = _normalize_text(observacion)
        warranty_qty = _pending_warranty_quantities({(sucursal_id, producto_id)}).get((sucursal_id, producto_id), 0)
        if estado_revision == InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE and reported < system_qty and warranty_qty:
            note = (
                f"[Sistema] Hay {warranty_qty} unidad(es) en salidas de garantia "
                "pendientes de aprobacion que aun no descuentan stock."
            )
            observacion = f"{observacion}\n{note}".strip() if observacion else note

        now = timezone.now()
        today = timezone.localdate()
        inspection = InspeccionAleatoriaDiaria.objects.create(
            usuario=user,
            sucursal_id=sucursal_id,
            es_por_lista=True,
            fecha_programada=today,
            estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA,
            total_items=1,
            completada_en=now,
            conteo_revelado=True,
            nota_general=_normalize_text(origen),
        )
        InspeccionAleatoriaItem.objects.create(
            inspeccion=inspection,
            sucursal_id=sucursal_id,
            producto_id=producto_id,
            cantidad_esperada=system_qty,
            cantidad_esperada_inicial=system_qty,
            cantidad_primer_conteo=reported,
            cantidad_reportada=reported,
            conteo_ubicaciones=location_counts,
            estado_revision=estado_revision,
            cambio_ubicacion=location_change,
            no_encontrado=reported == 0,
            observacion=observacion,
            revisado_en=now,
            verificacion_estado=verificacion_estado,
        )

        from inventario.models import Sucursal  # Import tardio para evitar ciclos

        sucursal = Sucursal.objects.filter(pk=sucursal_id).only("nombre").first()
        branch_nombre = getattr(sucursal, "nombre", "") or "la sucursal"
        if origen:
            branch_nombre = f"{branch_nombre} ({_normalize_text(origen)})"
        _upsert_random_inspection_reminder(
            store, inspection, user, mark_completed=True, branch_nombre=branch_nombre
        )
        if verificacion_estado == InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE:
            _upsert_random_inspection_verify_reminder(store, inspection, 1, user)
        _upsert_random_inspection_admin_summary_reminder(store, today)
        store.save()
    return inspection


class RandomInspectionCheckDifferenceAPIView(APIView):
    """Avisa, apenas se termina de contar un producto, si lo contado es muy
    distinto a lo que dice el sistema (mismos umbrales de la configuracion).

    No dice cuanto habia ni hacia donde: solo si hay que revisar mejor. No
    guarda nada; el conteo se envia igual al terminar."""

    permission_classes = [IsAuthenticated]

    def post(self, request, inspection_id):
        item_id = _normalize_int(request.data.get("item_id"), 0)
        raw_quantity = request.data.get("cantidad")
        try:
            quantity = int(raw_quantity)
        except (TypeError, ValueError):
            quantity = None
        if item_id <= 0 or quantity is None or quantity < 0:
            return Response(
                {"detail": "Debes enviar `item_id` y una `cantidad` valida."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        inspection = _get_random_inspection_queryset().filter(pk=inspection_id).first()
        if inspection is None:
            return Response(
                {"detail": "No se encontro la inspeccion aleatoria."},
                status=status.HTTP_404_NOT_FOUND,
            )
        if not _is_random_inspection_participant(inspection, request.user):
            return Response(
                {"detail": "Solo el usuario asignado puede revisar esta inspeccion."},
                status=status.HTTP_403_FORBIDDEN,
            )
        item = inspection.items.select_related("sucursal", "producto").filter(pk=item_id).first()
        if item is None:
            return Response(
                {"detail": "El producto no pertenece a esta inspeccion."},
                status=status.HTTP_404_NOT_FOUND,
            )
        expected = _live_expected_quantities(
            [item],
            division_id=_inspection_division_scope(inspection),
            subdivision_id=_inspection_subdivision_scope(inspection),
        ).get((int(item.sucursal_id), int(item.producto_id)), 0)
        config = InspeccionAleatoriaConfiguracion.get_global()
        min_units = int(config.umbral_aviso_diferencia or 0)
        min_percent = int(getattr(config, "umbral_aviso_porcentaje", 0) or 0)
        difference = abs(quantity - int(expected or 0))
        big = bool(min_units) and difference >= min_units
        if big and min_percent and int(expected or 0) > 0:
            big = difference * 100 >= min_percent * int(expected)
        return Response({"diferencia_grande": big}, status=status.HTTP_200_OK)


class RandomInspectionRespondAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, inspection_id):
        payload_items = request.data.get("items")
        if not isinstance(payload_items, list):
            return Response(
                {"detail": "Debes enviar un arreglo en `items`."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        with transaction.atomic():
            # Mismo orden de bloqueo que el sondeo de recordatorios y los envios
            # (primero el ReminderState, despues la inspeccion). Al reves, enviar
            # el conteo mientras corria la revision periodica podia trabarse y
            # Postgres cancelaba el envio del revisor (error 500).
            ReminderState.get_global(for_update=True)
            inspection = _lock_random_inspection(inspection_id)
            if inspection is None:
                return Response(
                    {"detail": "No se encontro la inspeccion aleatoria."},
                    status=status.HTTP_404_NOT_FOUND,
                )

            if not _is_random_inspection_participant(inspection, request.user):
                return Response(
                    {"detail": "Solo el usuario asignado puede responder esta inspeccion."},
                    status=status.HTTP_403_FORBIDDEN,
                )

            if not _is_random_inspection_pending(inspection):
                return _random_inspection_completed_response()

            # Un dispositivo que quedo con datos viejos (la misma cuenta abierta
            # en la compu y en la tablet) no puede enviar: sus diferencias
            # saldrian calculadas con cantidades que ya cambiaron en el otro.
            client_version = _parse_client_draft_version(request.data)
            if client_version is not None and client_version != int(inspection.borrador_version or 0):
                return _random_inspection_conflict_response(inspection.id, request)

            inspection_items = list(
                inspection.items.select_related("sucursal", "producto").order_by("id")
            )
            if not inspection_items:
                return Response(
                    {"detail": "La inspeccion no tiene productos para revisar."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            payload_by_id = {}
            for row in payload_items:
                if not isinstance(row, dict):
                    continue
                item_id = _normalize_int(row.get("id"), 0)
                if item_id > 0:
                    payload_by_id[item_id] = row

            missing_item_ids = [
                int(item.id)
                for item in inspection_items
                if int(item.id) not in payload_by_id
            ]
            if missing_item_ids:
                return Response(
                    {
                        "detail": (
                            "Debes responder todos los productos de la inspeccion antes de guardar."
                        ),
                        "items_faltantes": missing_item_ids,
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )

            division_id = _inspection_division_scope(inspection)
            subdivision_id = _inspection_subdivision_scope(inspection)
            keys = {(int(item.sucursal_id), int(item.producto_id)) for item in inspection_items}
            # Bloquea el stock de estos productos para que la "foto" del
            # sistema al contar sea consistente con lo que se guarda.
            list(
                _inspection_stock_queryset(
                    branch_ids={branch_id for branch_id, _ in keys},
                    product_ids={product_id for _, product_id in keys},
                    division_id=division_id,
                    subdivision_id=subdivision_id,
                )
                .select_for_update()
                .values_list("id", flat=True)
            )
            live_expected = _live_expected_quantities(
                inspection_items, division_id=division_id, subdivision_id=subdivision_id
            )
            _attach_random_inspection_locations(
                inspection_items, division_id=division_id, subdivision_id=subdivision_id
            )

            # 1a pasada: cantidades y conteo por ubicacion de cada producto.
            parsed_rows = {}
            subdivision_ids = set()
            for item in inspection_items:
                row = payload_by_id.get(int(item.id), {})
                location_counts = _parse_random_inspection_location_counts(
                    row.get("cantidad_por_ubicacion")
                )
                if location_counts is None:
                    location_counts = _parse_random_inspection_location_counts(
                        item.conteo_ubicaciones
                    ) or []
                locations_complete = len(location_counts) > 1 and all(
                    entry["cantidad_contada"] is not None for entry in location_counts
                )

                not_found = (
                    bool(row.get("no_encontrado")) if "no_encontrado" in row else bool(item.no_encontrado)
                )
                reported = _parse_optional_quantity(row.get("cantidad_reportada"))
                if locations_complete:
                    reported = sum(entry["cantidad_contada"] for entry in location_counts)
                # Si lo marco "no lo encontre" en cada una de sus ubicaciones,
                # es igual que no encontrarlo.
                if len(location_counts) > 1 and all(entry.get("no_encontrado") for entry in location_counts):
                    not_found = True
                if not_found:
                    # "No lo encontre" cuenta como 0 en todas las ubicaciones.
                    reported = 0
                    location_counts = [
                        {**entry, "cantidad_contada": 0, "no_encontrado": True} for entry in location_counts
                    ]
                    locations_complete = len(location_counts) > 1
                if reported is None:
                    legacy_state = _normalize_random_inspection_review_state(
                        row.get("estado_revision") or row.get("estado") or row.get("resultado")
                    )
                    if legacy_state == InspeccionAleatoriaItem.EstadosRevision.COINCIDE:
                        reported = int(item.cantidad_esperada or 0)
                if reported is None:
                    return Response(
                        {
                            "detail": "Debes ingresar la cantidad contada de todos los productos.",
                            "item_id": int(item.id),
                        },
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                if reported < 0:
                    return Response(
                        {
                            "detail": "La cantidad reportada debe ser un numero valido.",
                            "item_id": int(item.id),
                        },
                        status=status.HTTP_400_BAD_REQUEST,
                    )

                if not locations_complete and item.agregado_por_revisor and item.encontrado_en_id:
                    location_counts = [
                        {
                            "key": "",
                            "subdivision_id": int(item.encontrado_en_id),
                            "cantidad_contada": int(reported),
                        }
                    ]
                    locations_complete = True
                if not locations_complete:
                    stocked_locations = [
                        location
                        for location in (
                            getattr(item, "_inspection_location_payload", {}) or {}
                        ).get("ubicaciones_bodega", [])
                        if location.get("subdivision_id") and int(location.get("cantidad") or 0) > 0
                    ]
                    if len(stocked_locations) == 1:
                        # Una sola ubicacion: el conteo total ES el de esa ubicacion.
                        location_counts = [
                            {
                                "key": "",
                                "subdivision_id": int(stocked_locations[0]["subdivision_id"]),
                                "cantidad_contada": int(reported),
                            }
                        ]
                        locations_complete = True
                    else:
                        location_counts = [
                            entry for entry in location_counts if entry["cantidad_contada"] is not None
                        ]
                        locations_complete = False

                for entry in location_counts:
                    if entry.get("subdivision_id"):
                        subdivision_ids.add(int(entry["subdivision_id"]))
                parsed_rows[int(item.id)] = {
                    "row": row,
                    "not_found": not_found,
                    "reported": int(reported),
                    "location_counts": location_counts,
                    "locations_complete": locations_complete,
                }

            subdivision_stock = _subdivision_stock_quantities(
                subdivision_ids,
                {product_id for _, product_id in keys},
            )
            pending_warranty = _pending_warranty_quantities(keys)

            # 2a pasada: se compara contra el stock del sistema AHORA (al contar).
            now = timezone.now()
            mismatch_count = 0
            for item in inspection_items:
                parsed = parsed_rows[int(item.id)]
                row = parsed["row"]
                key = (int(item.sucursal_id), int(item.producto_id))
                system_qty = int(live_expected.get(key, 0))
                reported = parsed["reported"]
                location_counts = []
                for entry in parsed["location_counts"]:
                    subdivision_id = entry.get("subdivision_id")
                    location_counts.append(
                        {
                            "key": entry.get("key", ""),
                            "subdivision_id": subdivision_id,
                            "cantidad_contada": entry.get("cantidad_contada"),
                            "no_encontrado": bool(entry.get("no_encontrado")),
                            "cantidad_sistema": (
                                subdivision_stock.get((int(subdivision_id), int(item.producto_id)), 0)
                                if subdivision_id and parsed["locations_complete"]
                                else None
                            ),
                        }
                    )

                checked_locations = [
                    entry for entry in location_counts
                    if entry.get("subdivision_id")
                    and entry.get("cantidad_contada") is not None
                    and entry.get("cantidad_sistema") is not None
                ]
                location_change = bool(
                    reported == system_qty
                    and len(checked_locations) >= 2
                    and sum(int(entry["cantidad_sistema"]) for entry in checked_locations) == system_qty
                    and sum(int(entry["cantidad_contada"]) for entry in checked_locations) == system_qty
                    and any(
                        int(entry["cantidad_contada"]) != int(entry["cantidad_sistema"])
                        for entry in checked_locations
                    )
                )
                if location_change:
                    # Total correcto pero repartido distinto: antes se corregia
                    # solo; ahora administracion lo ve y decide.
                    estado_revision = InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE
                    verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE
                    mismatch_count += 1
                elif reported == system_qty and not int(item.reconteos or 0):
                    # Solo un PRIMER conteo correcto queda bien (verde).
                    estado_revision = InspeccionAleatoriaItem.EstadosRevision.COINCIDE
                    verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.SIN_NOVEDAD
                else:
                    # Un reconteo nunca queda bien solo, aunque ahora coincida:
                    # el primer conteo no coincidio, administracion decide.
                    estado_revision = InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE
                    verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE
                    mismatch_count += 1

                if "observacion" in row or "novedad" in row:
                    observacion = _normalize_text(row.get("observacion") or row.get("novedad"))
                else:
                    observacion = _normalize_text(item.observacion)
                warranty_qty = pending_warranty.get(key, 0)
                if estado_revision == InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE and reported < system_qty and warranty_qty:
                    note = (
                        f"[Sistema] Hay {warranty_qty} unidad(es) en salidas de garantia "
                        "pendientes de aprobacion que aun no descuentan stock."
                    )
                    observacion = f"{observacion}\n{note}".strip() if observacion else note

                item.estado_revision = estado_revision
                item.cambio_ubicacion = location_change
                item.no_encontrado = bool(parsed["not_found"])
                item.cantidad_esperada = system_qty
                item.cantidad_reportada = reported
                if item.cantidad_primer_conteo is None:
                    item.cantidad_primer_conteo = reported
                item.conteo_ubicaciones = location_counts
                item.observacion = observacion
                item.revisado_en = now
                item.verificacion_estado = verificacion_estado
                item.updated_at = now

            InspeccionAleatoriaItem.objects.bulk_update(
                inspection_items,
                [
                    "estado_revision",
                    "cambio_ubicacion",
                    "no_encontrado",
                    "cantidad_esperada",
                    "cantidad_reportada",
                    "cantidad_primer_conteo",
                    "conteo_ubicaciones",
                    "observacion",
                    "revisado_en",
                    "verificacion_estado",
                    "updated_at",
                ],
            )

            # "No lo encontre" ya NO pasa solo a TEMPORAL al contar: eso lo decide
            # el administrador al verificar (casilla "va a pasar a POR ENCONTRAR").

            if "nota_general" in request.data:
                nota_general = _normalize_text(request.data.get("nota_general"))
            else:
                nota_general = (
                    _normalize_text(inspection.borrador_nota_general)
                    if inspection.borrador_tiene_novedad
                    else ""
                )

            inspection.estado = InspeccionAleatoriaDiaria.Estados.COMPLETADA
            inspection.total_items = len(inspection_items)
            inspection.completada_en = now
            inspection.borrador_paso_actual = 0
            inspection.borrador_fase = ""
            inspection.borrador_indice_correccion = 0
            inspection.borrador_version = int(inspection.borrador_version or 0) + 1
            inspection.conteo_revelado = True
            inspection.nota_general = nota_general
            inspection.save(
                update_fields=[
                    "estado",
                    "total_items",
                    "completada_en",
                    "borrador_paso_actual",
                    "borrador_fase",
                    "borrador_indice_correccion",
                    "borrador_version",
                    "conteo_revelado",
                    "nota_general",
                    "updated_at",
                ]
            )

            store = ReminderState.get_global(for_update=True)
            existing_payload = store.payload if isinstance(store.payload, list) else []
            normalized_payload = _normalize_reminder_list(existing_payload)
            payload_changed = normalized_payload != existing_payload
            if payload_changed:
                store.payload = normalized_payload

            payload_changed = _upsert_random_inspection_reminder(
                store,
                inspection,
                request.user,
                mark_completed=True,
            ) or payload_changed

            if mismatch_count > 0:
                payload_changed = _upsert_random_inspection_verify_reminder(
                    store,
                    inspection,
                    mismatch_count,
                    request.user,
                ) or payload_changed

            payload_changed = _upsert_random_inspection_admin_summary_reminder(
                store, timezone.localdate()
            ) or payload_changed

            if payload_changed:
                store.save(update_fields=["payload", "updated_at"])

            inspection = (
                _get_random_inspection_queryset()
                .filter(pk=inspection.pk)
                .first()
            )

        if inspection is None:
            return Response(
                {"detail": "No se pudo cargar la inspeccion luego de guardar."},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )

        response_payload = {
            "inspection": _serialize_random_inspection(inspection, viewer=request.user),
        }
        # Cuantas diferencias hubo solo lo sabe administracion.
        if _can_verify_random_inspection(request.user):
            response_payload["mismatch_count"] = int(mismatch_count)
        return Response(response_payload, status=status.HTTP_200_OK)


class RandomInspectionSaveDraftAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def patch(self, request, inspection_id):
        payload_items = request.data.get("items", [])
        if not isinstance(payload_items, list):
            return Response(
                {"detail": "Debes enviar un arreglo en `items`."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        with transaction.atomic():
            inspection = _lock_random_inspection(inspection_id)
            if inspection is None:
                return Response(
                    {"detail": "No se encontro la inspeccion aleatoria."},
                    status=status.HTTP_404_NOT_FOUND,
                )
            if not _is_random_inspection_participant(inspection, request.user):
                return Response(
                    {"detail": "Solo el usuario asignado puede modificar este borrador."},
                    status=status.HTTP_403_FORBIDDEN,
                )
            if not _is_random_inspection_pending(inspection):
                return _random_inspection_completed_response()

            client_version = _parse_client_draft_version(request.data)
            if client_version is not None and client_version != int(inspection.borrador_version or 0):
                return _random_inspection_conflict_response(inspection.id, request)

            payload_by_id = {}
            for row in payload_items:
                if not isinstance(row, dict):
                    continue
                item_id = _normalize_int(row.get("id"), 0)
                if item_id > 0:
                    payload_by_id[item_id] = row

            # Solo se tocan los productos (y los campos) que el cliente mando:
            # asi un dispositivo no borra lo que se conto en otro.
            if payload_by_id:
                items_to_update = list(
                    InspeccionAleatoriaItem.objects.filter(
                        inspeccion=inspection, pk__in=payload_by_id.keys()
                    )
                )
                for item in items_to_update:
                    row = payload_by_id.get(int(item.id), {})
                    if "cantidad_reportada" in row:
                        quantity = _parse_optional_quantity(row.get("cantidad_reportada"))
                        if quantity is not None and quantity < 0:
                            return Response(
                                {
                                    "detail": "La cantidad reportada debe ser un numero valido.",
                                    "item_id": int(item.id),
                                },
                                status=status.HTTP_400_BAD_REQUEST,
                            )
                        item.cantidad_reportada = quantity
                    if "cantidad_por_ubicacion" in row:
                        location_counts = _parse_random_inspection_location_counts(
                            row.get("cantidad_por_ubicacion")
                        )
                        item.conteo_ubicaciones = location_counts or []
                    if "observacion" in row:
                        item.observacion = str(row.get("observacion") or "").strip()
                    if "no_encontrado" in row:
                        item.no_encontrado = bool(row.get("no_encontrado"))
                if items_to_update:
                    InspeccionAleatoriaItem.objects.bulk_update(
                        items_to_update,
                        ["cantidad_reportada", "conteo_ubicaciones", "observacion", "no_encontrado"],
                    )

            update_fields = {"borrador_version", "updated_at"}
            if request.data.get("paso_actual") is not None:
                inspection.borrador_paso_actual = max(0, _normalize_int(request.data.get("paso_actual"), 0))
                update_fields.add("borrador_paso_actual")
            if "fase" in request.data:
                fase = _normalize_text(request.data.get("fase")).lower()
                if fase in RANDOM_INSPECTION_DRAFT_PHASES:
                    inspection.borrador_fase = fase
                    update_fields.add("borrador_fase")
            if request.data.get("indice_correccion") is not None:
                inspection.borrador_indice_correccion = max(
                    0, _normalize_int(request.data.get("indice_correccion"), 0)
                )
                update_fields.add("borrador_indice_correccion")
            if "tiene_novedad" in request.data:
                inspection.borrador_tiene_novedad = bool(request.data.get("tiene_novedad"))
                update_fields.add("borrador_tiene_novedad")
            if "nota_general" in request.data:
                inspection.borrador_nota_general = str(request.data.get("nota_general") or "")
                update_fields.add("borrador_nota_general")

            revealed_now = False
            if bool(request.data.get("revelar")) and not inspection.conteo_revelado:
                # Se puede ver el resultado aunque falten productos por contar
                # (asi funcionaba antes: desde el ultimo producto se abria la
                # lista completa). Queda fijado el primer conteo a ciegas de
                # los que ya se contaron; las correcciones posteriores (ya
                # viendo lo esperado) no lo cambian.
                all_items = list(inspection.items.order_by("id"))
                for item in all_items:
                    if item.cantidad_primer_conteo is None and item.cantidad_reportada is not None:
                        item.cantidad_primer_conteo = item.cantidad_reportada
                InspeccionAleatoriaItem.objects.bulk_update(all_items, ["cantidad_primer_conteo"])
                inspection.conteo_revelado = True
                update_fields.add("conteo_revelado")
                revealed_now = True

            inspection.borrador_version = int(inspection.borrador_version or 0) + 1
            inspection.save(update_fields=sorted(update_fields))
            version = int(inspection.borrador_version)

        response_payload = {"ok": True, "version": version}
        if revealed_now or bool(request.data.get("incluir_inspeccion")):
            refreshed = _get_random_inspection_queryset().filter(pk=inspection_id).first()
            if refreshed is not None:
                response_payload["inspection"] = _serialize_random_inspection(
                    refreshed, viewer=request.user
                )
        return Response(response_payload, status=status.HTTP_200_OK)


def _pending_inspection_for_reviewer(request, inspection_id, *, lock=False):
    inspection = (
        _lock_random_inspection(inspection_id)
        if lock
        else InspeccionAleatoriaDiaria.objects.select_related("division__bodega", "subdivision")
        .filter(pk=inspection_id)
        .first()
    )
    if inspection is None:
        return None, Response(
            {"detail": "No se encontro la inspeccion aleatoria."},
            status=status.HTTP_404_NOT_FOUND,
        )
    if not _is_random_inspection_participant(inspection, request.user):
        return None, Response(
            {"detail": "Solo el usuario asignado puede agregar productos a esta inspeccion."},
            status=status.HTTP_403_FORBIDDEN,
        )
    if not _is_random_inspection_pending(inspection):
        return None, _random_inspection_completed_response()
    # Cualquier tipo de revision (division, aleatoria o lista): el formulario
    # es el mismo para todas.
    return inspection, None


def _inspection_branch_ids(inspection):
    """Sucursales de la revision: la de su division, la suya o (aleatoria de
    varias sucursales) las de sus productos."""
    division = getattr(inspection, "division", None)
    sucursal_id = getattr(getattr(division, "bodega", None), "sucursal_id", None)
    if sucursal_id:
        return {int(sucursal_id)}
    if getattr(inspection, "sucursal_id", None):
        return {int(inspection.sucursal_id)}
    return {int(value) for value in inspection.items.values_list("sucursal_id", flat=True).distinct()}


def _inspection_branch_locations(inspection):
    """Ubicaciones de las sucursales de la revision (sin POR UBICAR)."""
    from inventario.por_ubicar import POR_UBICAR_NOMBRE

    branch_ids = _inspection_branch_ids(inspection)
    if not branch_ids:
        return SubDivision.objects.none()
    return SubDivision.objects.filter(division__bodega__sucursal_id__in=branch_ids).exclude(
        division__nombre__iexact=POR_UBICAR_NOMBRE
    )


class RandomInspectionLocationsAPIView(APIView):
    """Ubicaciones donde el revisor puede decir que encontro un producto."""

    permission_classes = [IsAuthenticated]

    def get(self, request, inspection_id):
        inspection, error = _pending_inspection_for_reviewer(request, inspection_id)
        if error is not None:
            return error
        rows = (
            _inspection_branch_locations(inspection)
            .select_related("division__bodega")
            .order_by("division__bodega__nombre", "division__nombre", "nombre", "id")
        )
        # Por division: las de esa division. Aleatoria / lista: donde estan
        # los productos de la revision.
        if inspection.division_id:
            def en_revision(subdivision):
                return int(subdivision.division_id) == int(inspection.division_id)
        else:
            con_productos = set(
                Inventario.objects.filter(
                    producto_id__in=inspection.items.values_list("producto_id", flat=True),
                    subdivision__division__bodega__sucursal_id__in=_inspection_branch_ids(inspection),
                    cantidad__gt=0,
                ).values_list("subdivision_id", flat=True)
            )

            def en_revision(subdivision):
                return int(subdivision.id) in con_productos
        locations = [
            {**_serialize_found_location(subdivision), "en_revision": en_revision(subdivision)}
            for subdivision in rows
        ]
        locations.sort(key=lambda row: _natural_sort_key(row["label"]))
        return Response({"results": locations}, status=status.HTTP_200_OK)


class RandomInspectionSearchProductAPIView(APIView):
    """Busca productos del catalogo para agregarlos a la revision."""

    permission_classes = [IsAuthenticated]

    def get(self, request, inspection_id):
        from productos.models import Producto

        inspection, error = _pending_inspection_for_reviewer(request, inspection_id)
        if error is not None:
            return error
        term = _normalize_text(request.query_params.get("q"))
        existing = set(inspection.items.values_list("producto_id", flat=True))
        # Sin texto (al abrir el desplegable) se listan los primeros por codigo.
        products = Producto.objects.all()
        if term:
            # Por codigo, nombre, descripcion, referencia(s) u OEM.
            from core.search_utils import matching_product_ids

            products = products.filter(id__in=matching_product_ids(term))
        total = products.count()
        products = list(products.order_by("codigo").values("id", "codigo", "nombre")[:20])
        locations_by_product = _product_branch_locations(
            inspection, [int(product["id"]) for product in products]
        )
        return Response(
            {
                "total": int(total),
                "results": [
                    {
                        "id": int(product["id"]),
                        "codigo": _normalize_text(product["codigo"]),
                        "nombre": _normalize_text(product["nombre"]),
                        "en_lista": int(product["id"]) in existing,
                        # Donde lo tiene el sistema (sin cantidades: el conteo
                        # es a ciegas). Al agregarlo, el revisor decide si lo
                        # lleva ahi o trae todo a esta fila, y recuenta todas.
                        "ubicaciones": locations_by_product.get(int(product["id"]), []),
                    }
                    for product in products
                ]
            },
            status=status.HTTP_200_OK,
        )


def _product_branch_locations(inspection, product_ids):
    """{producto_id: [ubicacion]} con stock en la sucursal de la revision
    (dentro de su alcance), sin cantidades."""
    branch_ids = _inspection_branch_ids(inspection)
    if not branch_ids or not product_ids:
        return {}
    rows = (
        _inspection_stock_queryset(
            branch_ids=branch_ids,
            product_ids=set(product_ids),
            division_id=_inspection_division_scope(inspection),
            subdivision_id=_inspection_subdivision_scope(inspection),
        )
        .values(
            "producto_id",
            "subdivision_id",
            "subdivision__division_id",
            "subdivision__division__bodega__sucursal_id",
            "subdivision__division__bodega__nombre",
            "subdivision__division__nombre",
            "subdivision__nombre",
        )
        .annotate(total=Sum("cantidad"))
        .filter(total__gt=0)
    )
    result = {}
    for row in rows:
        parts = [
            _normalize_text(row["subdivision__division__bodega__nombre"]),
            _normalize_text(row["subdivision__division__nombre"]),
            _normalize_text(row["subdivision__nombre"]),
        ]
        result.setdefault(int(row["producto_id"]), []).append(
            {
                "sucursal_id": int(row["subdivision__division__bodega__sucursal_id"]),
                "subdivision_id": int(row["subdivision_id"]),
                "division_id": int(row["subdivision__division_id"]),
                "bodega_nombre": parts[0],
                "division_nombre": parts[1],
                "subdivision_nombre": parts[2],
                "label": " / ".join(part for part in parts if part),
            }
        )
    for locations in result.values():
        locations.sort(key=lambda location: _natural_sort_key(location["label"]))
    return result


class RandomInspectionAddProductAPIView(APIView):
    """El revisor encontro en una fila un producto que no estaba en la lista."""

    permission_classes = [IsAuthenticated]

    def post(self, request, inspection_id):
        from productos.models import Producto

        with transaction.atomic():
            inspection, error = _pending_inspection_for_reviewer(
                request, inspection_id, lock=True
            )
            if error is not None:
                return error
            client_version = _parse_client_draft_version(request.data)
            if client_version is not None and client_version != int(inspection.borrador_version or 0):
                return _random_inspection_conflict_response(inspection.id, request)

            product = Producto.objects.filter(
                pk=_normalize_int(request.data.get("producto_id"), 0)
            ).first()
            if product is None:
                return Response(
                    {"detail": "Elige un producto valido."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if inspection.items.filter(producto_id=product.id).exists():
                return Response(
                    {"detail": f"{product.codigo} ya esta en esta revision: buscalo en la lista."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            subdivision = (
                _inspection_branch_locations(inspection)
                .filter(pk=_normalize_int(request.data.get("subdivision_id"), 0))
                .select_related("division__bodega")
                .first()
            )
            if subdivision is None:
                return Response(
                    {"detail": "Elige una ubicacion de la sucursal donde lo encontraste."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # Si el producto ya tenia otras ubicaciones, el revisor lo lleva
            # alla o trae todo aqui y recuenta TODAS: [{key, subdivision_id,
            # cantidad}] (esta fila incluida). Al aprobar, cada ubicacion queda
            # como la conto.
            location_counts = _parse_random_inspection_location_counts(
                request.data.get("conteo_ubicaciones")
            ) or []
            if location_counts:
                allowed = set(
                    _inspection_branch_locations(inspection).values_list("id", flat=True)
                )
                counted_ids = {entry["subdivision_id"] for entry in location_counts}
                if (
                    any(entry["subdivision_id"] not in allowed for entry in location_counts)
                    or int(subdivision.id) not in counted_ids
                ):
                    return Response(
                        {"detail": "Una de las ubicaciones del conteo no es de esta sucursal."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                if any(entry["cantidad_contada"] is None for entry in location_counts):
                    return Response(
                        {"detail": "Vuelve a contar el producto en todas sus ubicaciones."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                quantity = sum(entry["cantidad_contada"] for entry in location_counts)
            else:
                quantity = _parse_optional_quantity(request.data.get("cantidad"))
            if quantity is None or quantity <= 0:
                return Response(
                    {"detail": "Escribe cuantas unidades encontraste (mayor a 0)."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            sucursal_id = int(subdivision.division.bodega.sucursal_id)
            item = InspeccionAleatoriaItem(
                inspeccion=inspection,
                sucursal_id=sucursal_id,
                producto=product,
                cantidad_esperada=0,
                cantidad_esperada_inicial=0,
                cantidad_reportada=int(quantity),
                agregado_por_revisor=True,
                encontrado_en=subdivision,
                conteo_ubicaciones=[
                    {
                        "key": entry["key"],
                        "subdivision_id": entry["subdivision_id"],
                        "cantidad_contada": entry["cantidad_contada"],
                        "no_encontrado": False,
                    }
                    for entry in location_counts
                ],
                observacion=_normalize_text(request.data.get("nota"))[:1000],
            )
            expected = _live_expected_quantities(
                [item],
                division_id=_inspection_division_scope(inspection),
                subdivision_id=_inspection_subdivision_scope(inspection),
            ).get((sucursal_id, int(product.id)), 0)
            item.cantidad_esperada = int(expected)
            item.cantidad_esperada_inicial = int(expected)
            item.save()

            inspection.total_items = inspection.items.count()
            inspection.borrador_version = int(inspection.borrador_version or 0) + 1
            inspection.save(update_fields=["total_items", "borrador_version", "updated_at"])

        refreshed = _get_random_inspection_queryset().filter(pk=inspection_id).first()
        return Response(
            {
                "ok": True,
                "item_id": int(item.id),
                "version": int(inspection.borrador_version),
                "inspection": _serialize_random_inspection(refreshed, viewer=request.user),
            },
            status=status.HTTP_201_CREATED,
        )


MOVED_NOTE_PREFIX = "[Movido]"


def _strip_moved_note(observacion):
    return "\n".join(
        line for line in _normalize_text(observacion).splitlines()
        if not line.strip().startswith(MOVED_NOTE_PREFIX)
    ).strip()


class RandomInspectionMoveProductAPIView(APIView):
    """El revisor paso TODO un producto que ya esta en la revision (en otra
    fila) a la fila donde esta contando. Ahi se cuenta; sus ubicaciones de
    antes quedan en 0 y en esas filas se ve "Movido". No toca el stock:
    administracion lo aprueba como cualquier diferencia (cada ubicacion queda
    como se conto)."""

    permission_classes = [IsAuthenticated]

    def post(self, request, inspection_id):
        with transaction.atomic():
            inspection, error = _pending_inspection_for_reviewer(
                request, inspection_id, lock=True
            )
            if error is not None:
                return error
            client_version = _parse_client_draft_version(request.data)
            if client_version is not None and client_version != int(inspection.borrador_version or 0):
                return _random_inspection_conflict_response(inspection.id, request)

            item = (
                inspection.items.select_related("producto")
                .filter(pk=_normalize_int(request.data.get("item_id"), 0))
                .first()
            )
            if item is None:
                return Response(
                    {"detail": "Ese producto no esta en esta revision."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if item.agregado_por_revisor:
                return Response(
                    {"detail": "Ese producto lo agregaste tu: quitalo y vuelve a agregarlo en esta fila."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            subdivision = (
                _inspection_branch_locations(inspection)
                .filter(pk=_normalize_int(request.data.get("subdivision_id"), 0))
                .select_related("division__bodega")
                .first()
            )
            if subdivision is None or int(subdivision.division.bodega.sucursal_id) != int(item.sucursal_id):
                return Response(
                    {"detail": "Elige una ubicacion de la sucursal del producto."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # Opcional: lo normal es moverlo sin cantidad y contarlo despues en
            # la fila, como los demas productos.
            quantity = _parse_optional_quantity(request.data.get("cantidad"))
            if quantity is not None and quantity <= 0:
                quantity = None
            # [{key, subdivision_id, cantidad}]: esta fila (por contar) y las
            # de antes en 0. Las claves las arma el cliente (son las mismas con
            # las que guarda el borrador).
            location_counts = _parse_random_inspection_location_counts(
                request.data.get("conteo_ubicaciones")
            ) or []
            allowed = set(_inspection_branch_locations(inspection).values_list("id", flat=True))
            if any(entry["subdivision_id"] not in allowed for entry in location_counts):
                return Response(
                    {"detail": "Una de las ubicaciones del conteo no es de esta sucursal."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            here = [entry for entry in location_counts if entry["subdivision_id"] == int(subdivision.id)]
            if not here:
                return Response(
                    {"detail": "Falta el conteo de esta fila."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            others = [entry for entry in location_counts if entry["subdivision_id"] != int(subdivision.id)]
            if not others:
                return Response(
                    {"detail": "Este producto ya esta en esta fila: cuentalo aqui mismo."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # Solo se pasa lo de la fila donde estaba (`movido_desde`); sus
            # otras ubicaciones (bodega, otra division) se siguen contando y al
            # aprobar no se tocan. Sin `movido_desde` (cliente viejo): todas.
            other_ids = {entry["subdivision_id"] for entry in others}
            raw_from = request.data.get("movido_desde")
            moved_from = (
                [
                    sub_id
                    for sub_id in dict.fromkeys(_normalize_int(raw, 0) for raw in raw_from)
                    if sub_id in other_ids
                ]
                if isinstance(raw_from, list)
                else []
            ) or sorted(other_ids)
            counts = [
                {
                    "key": entry["key"],
                    "subdivision_id": entry["subdivision_id"],
                    "cantidad_contada": (
                        (int(quantity) if quantity is not None else None)
                        if entry is here[0]
                        else (0 if entry["subdivision_id"] in moved_from else entry["cantidad_contada"])
                    ),
                    "no_encontrado": False,
                }
                for entry in [here[0], *others]
            ]
            origin_labels = [
                _subdivision_label(location)
                for location in SubDivision.objects.filter(pk__in=moved_from).select_related("division__bodega")
            ]
            note = (
                f"{MOVED_NOTE_PREFIX} Lo pase todo de {', '.join(sorted(origin_labels))} "
                f"a {_subdivision_label(subdivision)}."
            )
            observacion = _strip_moved_note(item.observacion)
            item.observacion = f"{observacion}\n{note}".strip() if observacion else note
            item.movido_por_revisor = True
            item.movido_desde = moved_from
            item.encontrado_en = subdivision
            item.no_encontrado = False
            item.cantidad_reportada = int(quantity) if quantity is not None else None
            item.conteo_ubicaciones = counts
            item.save(
                update_fields=[
                    "movido_por_revisor",
                    "movido_desde",
                    "encontrado_en",
                    "no_encontrado",
                    "cantidad_reportada",
                    "conteo_ubicaciones",
                    "observacion",
                    "updated_at",
                ]
            )
            inspection.borrador_version = int(inspection.borrador_version or 0) + 1
            inspection.save(update_fields=["borrador_version", "updated_at"])

        refreshed = _get_random_inspection_queryset().filter(pk=inspection_id).first()
        return Response(
            {
                "ok": True,
                "item_id": int(item.id),
                "version": int(inspection.borrador_version),
                "inspection": _serialize_random_inspection(refreshed, viewer=request.user),
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionChangeMoveOriginAPIView(APIView):
    """Cambia de donde trajo el revisor un producto ya movido (una sola
    ubicacion de origen). Lo que deja de ser origen vuelve a contarse donde
    esta; el nuevo origen queda en 0."""

    permission_classes = [IsAuthenticated]

    def post(self, request, inspection_id):
        with transaction.atomic():
            inspection, error = _pending_inspection_for_reviewer(
                request, inspection_id, lock=True
            )
            if error is not None:
                return error
            client_version = _parse_client_draft_version(request.data)
            if client_version is not None and client_version != int(inspection.borrador_version or 0):
                return _random_inspection_conflict_response(inspection.id, request)
            item = (
                inspection.items.select_related("producto")
                .filter(pk=_normalize_int(request.data.get("item_id"), 0), movido_por_revisor=True)
                .first()
            )
            if item is None or item.encontrado_en_id is None:
                return Response(
                    {"detail": "Ese producto no esta movido en esta revision."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            raw_origins = request.data.get("subdivision_ids")
            if not isinstance(raw_origins, list):
                raw_origins = [request.data.get("subdivision_id")]
            entries = [e for e in (item.conteo_ubicaciones or []) if isinstance(e, dict)]
            others = [e for e in entries if _normalize_int(e.get("subdivision_id"), 0) != int(item.encontrado_en_id)]
            other_ids = {_normalize_int(e.get("subdivision_id"), 0) for e in others}
            origin_ids = [
                sub_id
                for sub_id in dict.fromkeys(_normalize_int(raw, 0) for raw in raw_origins)
                if sub_id in other_ids
            ]
            if not origin_ids:
                return Response(
                    {"detail": "Elige al menos una de las otras ubicaciones del producto."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            old_from = {_normalize_int(v, 0) for v in (item.movido_desde or [])}
            new_entries = []
            for entry in entries:
                sub_id = _normalize_int(entry.get("subdivision_id"), 0)
                if sub_id == int(item.encontrado_en_id):
                    new_entries.append(entry)
                elif sub_id in origin_ids:
                    new_entries.append({**entry, "cantidad_contada": 0, "no_encontrado": False})
                elif sub_id in old_from:
                    new_entries.append({**entry, "cantidad_contada": None, "no_encontrado": False})
                else:
                    new_entries.append(entry)
            counts = [e.get("cantidad_contada") for e in new_entries]
            item.cantidad_reportada = (
                None if any(c is None for c in counts) else sum(_normalize_int(c, 0) for c in counts)
            )
            label = ", ".join(
                sorted(
                    _subdivision_label(sub)
                    for sub in SubDivision.objects.filter(pk__in=origin_ids).select_related("division__bodega")
                )
            )
            note = (
                f"{MOVED_NOTE_PREFIX} Lo pase todo de {label} "
                f"a {_subdivision_label(item.encontrado_en)}."
            )
            observacion = _strip_moved_note(item.observacion)
            item.observacion = f"{observacion}\n{note}".strip() if observacion else note
            item.movido_desde = origin_ids
            item.conteo_ubicaciones = new_entries
            item.save(update_fields=["movido_desde", "conteo_ubicaciones", "cantidad_reportada", "observacion", "updated_at"])
            inspection.borrador_version = int(inspection.borrador_version or 0) + 1
            inspection.save(update_fields=["borrador_version", "updated_at"])

        refreshed = _get_random_inspection_queryset().filter(pk=inspection_id).first()
        return Response(
            {
                "ok": True,
                "item_id": int(item.id),
                "version": int(inspection.borrador_version),
                "inspection": _serialize_random_inspection(refreshed, viewer=request.user),
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionRemoveAddedProductAPIView(APIView):
    """El revisor quita un producto que el mismo agrego (se equivoco) o
    deshace el cambio de fila de uno que movio (vuelve a su fila sin contar)."""

    permission_classes = [IsAuthenticated]

    def post(self, request, inspection_id):
        with transaction.atomic():
            inspection, error = _pending_inspection_for_reviewer(
                request, inspection_id, lock=True
            )
            if error is not None:
                return error
            client_version = _parse_client_draft_version(request.data)
            if client_version is not None and client_version != int(inspection.borrador_version or 0):
                return _random_inspection_conflict_response(inspection.id, request)
            item = inspection.items.filter(
                pk=_normalize_int(request.data.get("item_id"), 0)
            ).filter(Q(agregado_por_revisor=True) | Q(movido_por_revisor=True)).first()
            if item is None:
                return Response(
                    {"detail": "Solo puedes quitar productos que agregaste tu."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if item.movido_por_revisor and not item.agregado_por_revisor:
                item.movido_por_revisor = False
                item.movido_desde = []
                item.encontrado_en = None
                item.cantidad_reportada = None
                item.conteo_ubicaciones = []
                item.no_encontrado = False
                item.observacion = _strip_moved_note(item.observacion)
                item.save(
                    update_fields=[
                        "movido_por_revisor",
                        "movido_desde",
                        "encontrado_en",
                        "cantidad_reportada",
                        "conteo_ubicaciones",
                        "no_encontrado",
                        "observacion",
                        "updated_at",
                    ]
                )
            else:
                item.delete()
            inspection.total_items = inspection.items.count()
            inspection.borrador_version = int(inspection.borrador_version or 0) + 1
            inspection.save(update_fields=["total_items", "borrador_version", "updated_at"])

        refreshed = _get_random_inspection_queryset().filter(pk=inspection_id).first()
        return Response(
            {
                "ok": True,
                "version": int(inspection.borrador_version),
                "inspection": _serialize_random_inspection(refreshed, viewer=request.user),
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionVerifyItemAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request, item_id):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para verificar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )

        with transaction.atomic():
            item = (
                InspeccionAleatoriaItem.objects.select_for_update(of=("self",))
                .select_related("inspeccion", "sucursal", "producto", "verificado_por")
                .filter(pk=item_id)
                .first()
            )
            if item is None:
                return Response(
                    {"detail": "No se encontro el item de inspeccion."},
                    status=status.HTTP_404_NOT_FOUND,
                )

            if (
                item.estado_revision
                != InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE
            ):
                return Response(
                    {
                        "detail": (
                            "Solo se pueden verificar items reportados como no coincide."
                        )
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )

            if item.verificacion_estado in {
                InspeccionAleatoriaItem.EstadosVerificacion.APROBADA,
                InspeccionAleatoriaItem.EstadosVerificacion.RECHAZADA,
                InspeccionAleatoriaItem.EstadosVerificacion.RECONTEO,
            }:
                # Otro admin ya lo decidio: la pantalla lo da por decidido y
                # sigue con el siguiente en vez de quedarse trabada.
                return Response(
                    {
                        "detail": "Este item ya fue verificado previamente.",
                        "ya_verificado": True,
                        "verificacion_estado": str(item.verificacion_estado or ""),
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )

            action = _normalize_random_inspection_verify_action(
                request.data.get("accion") or request.data.get("estado")
            )
            if not action:
                return Response(
                    {"detail": "Debes enviar una accion valida (`aprobar` o `rechazar`)."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            now = timezone.now()
            note = _normalize_text(
                request.data.get("nota") or request.data.get("observacion")
            )
            recovered = []

            awaiting_move_decision = _moved_item_awaiting_decision(item)
            if action == "decidir_movimiento" and not awaiting_move_decision:
                return Response(
                    {"detail": "Este producto no tiene un cambio de fila por decidir."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # Ubicacion nueva sin decidir: solo bloquea el reconteo (para que
            # busque donde corresponde). Aprobar o ajustar ya decide la ubicacion.
            new_location_pending = _new_location_awaiting_decision(item)
            if new_location_pending and action == "recontar":
                return Response(
                    {
                        "detail": (
                            "Primero acepta o rechaza la ubicacion nueva que encontro el revisor: "
                            "asi el reconteo busca en la ubicacion correcta."
                        )
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if action != "decidir_movimiento" and awaiting_move_decision and not new_location_pending:
                return Response(
                    {"detail": "Primero decide si apruebas el cambio de fila que hizo el revisor."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            if action == "decidir_movimiento":
                target = item.encontrado_en if item.encontrado_en_id else None
                target_label = _subdivision_label(target) if target is not None else "la ubicacion nueva"
                approve_move = bool(request.data.get("aprobar_movimiento"))
                entries = [entry for entry in (item.conteo_ubicaciones or []) if isinstance(entry, dict)]
                new_location = _new_location_awaiting_decision(item)
                if approve_move and new_location:
                    # Ubicacion nueva aceptada: el stock queda repartido como lo
                    # conto el revisor (el total no cambia). El reconteo ya
                    # busca ahi y no en la ubicacion de antes.
                    moved = _redistribute_to_counted_locations(item)
                    item.conteo_ubicaciones = [
                        {
                            **entry,
                            "cantidad_sistema": moved["reparto"].get(
                                _normalize_int(entry.get("subdivision_id"), 0), entry.get("cantidad_sistema")
                            ),
                        }
                        for entry in entries
                    ]
                    _record_random_inspection_audit(
                        item,
                        request.user,
                        (
                            f"Inspeccion aleatoria #{int(item.inspeccion_id)}: ubicacion nueva aprobada; "
                            f"{moved['cantidad']} unidad(es) movidas como las conto el revisor."
                        ),
                        {"por_ubicacion": moved["por_ubicacion"], "cantidad": moved["cantidad"]},
                    )
                    if target is not None:
                        item.reubicado_a = target
                    item.movimiento_decision = "aprobado"
                    move_note = f"Ubicacion nueva aprobada: {moved['cantidad']} movida(s) como las conto el revisor."
                elif approve_move:
                    # Solo lo de las filas de donde lo paso el revisor; lo de
                    # bodega u otras ubicaciones se conto aparte y se queda.
                    moved_from = {
                        _normalize_int(sub_id, 0) for sub_id in (item.movido_desde or [])
                    } - {0}
                    moved = _move_inspection_item_stock(
                        item, target, only_subdivision_ids=sorted(moved_from) if moved_from else None
                    )

                    def _is_moved_entry(entry):
                        sub_id = _normalize_int(entry.get("subdivision_id"), 0)
                        return sub_id != int(target.id) and (not moved_from or sub_id in moved_from)

                    # La "foto" del sistema al contar pasa a la fila nueva: asi
                    # un ajuste posterior compara lo contado aqui contra lo movido.
                    total_system = sum(
                        _normalize_int(entry.get("cantidad_sistema"), 0)
                        for entry in entries
                        if _is_moved_entry(entry) or _normalize_int(entry.get("subdivision_id"), 0) == int(target.id)
                    )
                    item.conteo_ubicaciones = [
                        {
                            **entry,
                            "cantidad_sistema": (
                                total_system
                                if _normalize_int(entry.get("subdivision_id"), 0) == int(target.id)
                                else 0
                                if _is_moved_entry(entry)
                                else entry.get("cantidad_sistema")
                            ),
                        }
                        for entry in entries
                    ]
                    _record_random_inspection_audit(
                        item,
                        request.user,
                        (
                            f"Inspeccion aleatoria #{int(item.inspeccion_id)}: cambio de fila aprobado; "
                            f"{moved['cantidad']} unidad(es) movidas a {target_label}."
                        ),
                        {**moved, "subdivision_destino_id": int(target.id)},
                    )
                    item.reubicado_a = target
                    item.movimiento_decision = "aprobado"
                    move_note = f"Cambio de fila aprobado: {moved['cantidad']} movida(s) a {target_label}."
                else:
                    # No se mueve nada; si despues se ajusta la cantidad, va
                    # sobre el total (no repartido por las filas del revisor).
                    item.conteo_ubicaciones = []
                    item.movimiento_decision = "rechazado"
                    move_note = (
                        f"Ubicacion nueva ({target_label}) no aprobada: queda donde estaba."
                        if new_location
                        else f"Cambio de fila a {target_label} no aprobado: queda donde estaba."
                    )
                note = f"{note} · {move_note}" if note else move_note

                if int(item.cantidad_reportada or 0) != int(item.cantidad_esperada or 0):
                    # La cantidad no cuadra: queda pendiente para ajustar o
                    # recontar, ya con la ubicacion decidida.
                    item.nota_verificacion = note
                    item.save(
                        update_fields=[
                            "movimiento_decision",
                            "conteo_ubicaciones",
                            "reubicado_a",
                            "nota_verificacion",
                            "updated_at",
                        ]
                    )
                    return Response(
                        {
                            "item_id": int(item_id),
                            "accion": action,
                            "movimiento_decision": item.movimiento_decision,
                            "verificacion_estado": str(item.verificacion_estado or ""),
                            "pendiente_cantidad": True,
                            "reconteos": int(item.reconteos or 0),
                        },
                        status=status.HTTP_200_OK,
                    )
                # Cuadra: con decidir la ubicacion queda resuelto.
                item.verificacion_estado = (
                    InspeccionAleatoriaItem.EstadosVerificacion.APROBADA
                    if approve_move
                    else InspeccionAleatoriaItem.EstadosVerificacion.RECHAZADA
                )
                item.cantidad_confirmada = int(item.cantidad_reportada or 0)
            elif action == "mover_aqui":
                target = getattr(item, "encontrado_en", None) if item.encontrado_en_id else None
                if not item.agregado_por_revisor or target is None:
                    return Response(
                        {"detail": "Solo aplica a productos que el revisor agrego en una fila."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                quantity = _normalize_int(
                    request.data.get("cantidad_confirmada", item.cantidad_reportada), -1
                )
                if quantity <= 0:
                    return Response(
                        {"detail": "La cantidad encontrada debe ser mayor a cero."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                moved = _move_found_stock_here(item, target, quantity)
                registrar_ajuste_inventario(
                    producto_id=item.producto_id,
                    sucursal_id=item.sucursal_id,
                    diferencia=moved["ajuste"],
                    motivo=f"Revisión de inventario #{int(item.inspeccion_id)}: apareció",
                    usuario=request.user,
                )
                # Lo que se sumo por ajuste son unidades que aparecieron: cierran
                # faltantes abiertos de este producto.
                recovered = _recover_open_shortfalls(item, moved["ajuste"], request.user, target)
                target_label = _subdivision_label(target)
                _record_random_inspection_audit(
                    item,
                    request.user,
                    (
                        f"Inspeccion aleatoria #{int(item.inspeccion_id)}: producto encontrado en "
                        f"{target_label}; {moved['movido']} movida(s) desde otras ubicaciones"
                        + (f" y {moved['ajuste']} sumada(s) por ajuste." if moved["ajuste"] else ".")
                    ),
                    {**moved, "subdivision_destino_id": int(target.id)},
                )
                item.verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.APROBADA
                item.cantidad_confirmada = int(quantity)
                item.reubicado_a = target
                note = note or (
                    f"Encontrado en {target_label}: {moved['movido']} movida(s) aqui"
                    + (f", {moved['ajuste']} sumada(s) por ajuste." if moved["ajuste"] else ".")
                )
            elif action == "reubicar":
                target = (
                    SubDivision.objects.select_related("division__bodega")
                    .filter(
                        pk=_normalize_int(request.data.get("subdivision_id"), 0),
                        division__bodega__sucursal_id=int(item.sucursal_id),
                    )
                    .first()
                )
                if target is None:
                    return Response(
                        {"detail": "Elige la nueva ubicacion (de la misma sucursal)."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                # Solo desde donde no lo encontraron (contado 0 y el sistema
                # tenia): lo que si se conto en otra ubicacion se queda ahi.
                not_found_ids = sorted(
                    entry["subdivision_id"]
                    for entry in _valid_location_counts(item)
                    if entry["cantidad_contada"] == 0 and entry["cantidad_sistema"] > 0
                )
                moved = _move_inspection_item_stock(item, target, only_subdivision_ids=not_found_ids or None)
                if moved["cantidad"] <= 0:
                    return Response(
                        {"detail": "No hay stock de este producto en las ubicaciones revisadas para mover."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                target_label = _subdivision_label(target)
                _record_random_inspection_audit(
                    item,
                    request.user,
                    (
                        f"Reubicacion por inspeccion aleatoria #{int(item.inspeccion_id)}: "
                        f"no se encontro; {moved['cantidad']} unidad(es) movidas a {target_label}."
                    ),
                    {**moved, "subdivision_destino_id": int(target.id)},
                )
                item.reubicado_a = target
                # El total no cambia: solo cambia donde esta.
                item.verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.APROBADA
                item.cantidad_confirmada = int(item.cantidad_esperada or 0)
                note = note or f"Reubicado a {target_label}."
            elif action == "recontar":
                other_reviewer = None
                other_reviewer_id = _normalize_int(request.data.get("usuario_id"), 0)
                if other_reviewer_id > 0 and other_reviewer_id != int(item.inspeccion.usuario_id):
                    other_reviewer = get_user_model().objects.filter(id=other_reviewer_id, is_active=True).first()
                    preference = UsuarioPreferencia.objects.filter(usuario_id=other_reviewer_id).first()
                    if (
                        other_reviewer is None
                        or preference is None
                        or not preference.inspeccion_aleatoria
                        or int(item.sucursal_id) not in _get_random_inspection_branch_ids_for_user(other_reviewer)
                    ):
                        return Response(
                            {"detail": "Ese usuario no puede revisar inventario en esta sucursal."},
                            status=status.HTTP_400_BAD_REQUEST,
                        )
                recount_inspection, recount_error = _send_item_to_recount(item, request.user, reviewer=other_reviewer)
                if recount_error is not None:
                    return recount_error
                item.verificacion_estado = InspeccionAleatoriaItem.EstadosVerificacion.RECONTEO
                note = note or f"Enviado a reconteo ({recount_inspection.codigo})."
            elif action == "aprobar":
                # Cantidad confirmada por ubicacion (cuando se conto en varias):
                # [{subdivision_id, cantidad}]. El total es la suma de ellas.
                confirmed_by_location = {}
                extra_locations = {}
                raw_by_location = request.data.get("cantidades_por_ubicacion")
                if raw_by_location:
                    if not isinstance(raw_by_location, list):
                        return Response(
                            {"detail": "Las cantidades por ubicacion deben enviarse como lista."},
                            status=status.HTTP_400_BAD_REQUEST,
                        )
                    counted_subdivisions = {
                        entry["subdivision_id"] for entry in _valid_location_counts(item)
                    }
                    for entry in raw_by_location:
                        if not isinstance(entry, dict):
                            continue
                        subdivision_id = _normalize_int(entry.get("subdivision_id"), 0)
                        quantity = _normalize_int(entry.get("cantidad"), -1)
                        if entry.get("nueva"):
                            # Ubicacion agregada por el admin: debe ser de la sucursal.
                            if quantity < 0 or not SubDivision.objects.filter(
                                pk=subdivision_id, division__bodega__sucursal_id=int(item.sucursal_id)
                            ).exists():
                                return Response(
                                    {"detail": "Una de las ubicaciones agregadas no es valida para esta sucursal."},
                                    status=status.HTTP_400_BAD_REQUEST,
                                )
                            if quantity > 0:
                                extra_locations[subdivision_id] = extra_locations.get(subdivision_id, 0) + quantity
                            continue
                        if subdivision_id not in counted_subdivisions:
                            return Response(
                                {"detail": "Una de las ubicaciones no pertenece a este conteo."},
                                status=status.HTTP_400_BAD_REQUEST,
                            )
                        if quantity < 0:
                            return Response(
                                {"detail": "Cada ubicacion debe tener una cantidad valida mayor o igual a cero."},
                                status=status.HTTP_400_BAD_REQUEST,
                            )
                        confirmed_by_location[subdivision_id] = quantity

                cantidad_confirmada_raw = request.data.get("cantidad_confirmada")
                extra_list = [
                    {"subdivision_id": sub_id, "cantidad": qty} for sub_id, qty in extra_locations.items()
                ]
                extra_total = sum(extra_locations.values())
                if confirmed_by_location:
                    cantidad_confirmada_raw = extra_total + sum(
                        confirmed_by_location.get(entry["subdivision_id"], entry["cantidad_contada"])
                        for entry in _valid_location_counts(item)
                    )
                if cantidad_confirmada_raw is None:
                    cantidad_confirmada_raw = item.cantidad_reportada
                cantidad_confirmada = _normalize_int(cantidad_confirmada_raw, -1)
                if cantidad_confirmada < 0:
                    return Response(
                        {
                            "detail": (
                                "La cantidad confirmada debe ser un numero valido y mayor o igual a cero."
                            )
                        },
                        status=status.HTTP_400_BAD_REQUEST,
                    )

                # El ajuste es "confirmado - stock al contar". Si este producto ya
                # se ajusto con otra inspeccion aprobada DESPUES de este conteo
                # (mismo producto en dos inspecciones), el stock ya refleja un
                # conteo igual o mas nuevo: aplicarlo otra vez restaria/sumaria
                # la diferencia dos veces (10 -> 8 -> 6).
                newer_adjustment = None
                if item.revisado_en is not None:
                    newer_adjustment = (
                        InspeccionAleatoriaItem.objects.filter(
                            sucursal_id=item.sucursal_id,
                            producto_id=item.producto_id,
                            verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.APROBADA,
                            verificado_en__gte=item.revisado_en,
                        )
                        .exclude(pk=item.pk)
                        .order_by("-verificado_en")
                        .first()
                    )
                # "No lo encontre" -> TEMPORAL (salvo que el admin lo desmarque).
                raw_a_temporal = request.data.get("no_encontrado_a_temporal", False)
                a_temporal = str(raw_a_temporal).strip().lower() not in {"false", "0", "no", ""}
                temporal_plan = None
                temporal_moved = None
                if a_temporal and newer_adjustment is None:
                    temporal_plan = _plan_not_found_to_temporal(
                        item, int(cantidad_confirmada) - extra_total, confirmed_by_location or None
                    )
                    if temporal_plan is not None and extra_list and temporal_plan["modo"] == "todo":
                        temporal_plan = None
                if newer_adjustment is not None:
                    adjustment = {"delta_total": 0, "por_ubicacion": [], "residual": 0}
                    skipped_note = (
                        f"Sin ajuste de stock: ya se ajusto con la inspeccion "
                        f"#{int(newer_adjustment.inspeccion_id)}, aprobada despues de este conteo."
                    )
                    note = f"{note} · {skipped_note}" if note else skipped_note
                else:
                    if temporal_plan is not None and temporal_plan["modo"] == "todo":
                        adjustment = {"delta_total": 0, "por_ubicacion": [], "residual": 0}
                    elif temporal_plan is not None:
                        adjustment = _apply_random_inspection_adjustment(
                            item,
                            int(temporal_plan["cantidad_confirmada"]) + extra_total,
                            temporal_plan["confirmed_by_location"],
                            extra_list,
                        )
                    else:
                        adjustment = _apply_random_inspection_adjustment(
                            item, int(cantidad_confirmada), confirmed_by_location or None, extra_list
                        )
                    if temporal_plan is not None:
                        temporal_moved = _move_not_found_to_temporal(item, temporal_plan)
                        cantidad_confirmada = int(temporal_plan["cantidad_confirmada"]) + extra_total
                        adjustment["a_temporal"] = temporal_moved
                        if temporal_moved["cantidad"]:
                            temporal_note = (
                                f"No lo encontraron: {temporal_moved['cantidad']} u. pasaron a "
                                f"{temporal_moved['temporal'] or 'TEMPORAL'} (el total no cambia)."
                            )
                            note = f"{note} · {temporal_note}" if note else temporal_note
                    if a_temporal and temporal_plan is None and int(adjustment["delta_total"]) < 0:
                        # Diferencia que el admin manda a POR ENCONTRAR: lo que
                        # falta no se descuenta, pasa a TEMPORAL (el total no cambia).
                        from inventario.por_ubicar import get_por_encontrar_subdivision

                        faltante_temporal = get_por_encontrar_subdivision(item.sucursal_id)
                        if faltante_temporal is not None:
                            faltante_qty = -int(adjustment["delta_total"])
                            temporal_row, _ = Inventario.objects.select_for_update().get_or_create(
                                subdivision=faltante_temporal,
                                producto_id=int(item.producto_id),
                                referencia="",
                                defaults={"cantidad": 0},
                            )
                            temporal_row.cantidad = int(temporal_row.cantidad or 0) + faltante_qty
                            temporal_row.save(update_fields=["cantidad"])
                            adjustment["delta_total"] = int(adjustment["delta_total"]) + faltante_qty
                            temporal_moved = {
                                "cantidad": faltante_qty,
                                "origenes": [],
                                "temporal": _subdivision_label(faltante_temporal),
                            }
                            adjustment["a_temporal"] = temporal_moved
                            faltante_note = (
                                f"Diferencia: {faltante_qty} u. pasaron a "
                                f"{temporal_moved['temporal'] or 'TEMPORAL'} (el total no cambia)."
                            )
                            note = f"{note} · {faltante_note}" if note else faltante_note
                    if not a_temporal:
                        # Ya estaba en TEMPORAL (paso al contar) y el admin
                        # decide que no esta: se descuenta de alli.
                        descontado = _take_from_temporal(item, _temporal_pending_qty(item))
                        if descontado:
                            adjustment["delta_total"] = int(adjustment["delta_total"]) - descontado
                            cantidad_confirmada = max(0, int(cantidad_confirmada))
                            discount_note = f"Se descontaron {descontado} u. de TEMPORAL (no aparecio)."
                            note = f"{note} · {discount_note}" if note else discount_note
                    registrar_ajuste_inventario(
                        producto_id=item.producto_id,
                        sucursal_id=item.sucursal_id,
                        diferencia=adjustment["delta_total"],
                        motivo=f"Revisión de inventario #{int(item.inspeccion_id)}",
                        usuario=request.user,
                    )
                    if adjustment["delta_total"] < 0:
                        # Lo que falta queda abierto hasta que aparezca.
                        item.cantidad_faltante = -int(adjustment["delta_total"])
                    elif adjustment["delta_total"] > 0:
                        # Donde aparecio: la ubicacion que subio en el conteo.
                        surplus_locations = [
                            entry["subdivision_id"] for entry in adjustment["por_ubicacion"] if entry["delta"] > 0
                        ]
                        found_subdivision = (
                            SubDivision.objects.select_related("division__bodega")
                            .filter(pk=surplus_locations[0])
                            .first()
                            if surplus_locations
                            else None
                        )
                        recovered = _recover_open_shortfalls(
                            item, adjustment["delta_total"], request.user, found_subdivision
                        )
                if confirmed_by_location:
                    # Queda registrado lo confirmado en cada ubicacion.
                    item.conteo_ubicaciones = [
                        {
                            **entry,
                            "cantidad_confirmada": confirmed_by_location.get(
                                _normalize_int(entry.get("subdivision_id"), 0)
                            ),
                        }
                        if isinstance(entry, dict)
                        else entry
                        for entry in (item.conteo_ubicaciones or [])
                    ]
                if adjustment["delta_total"] or adjustment["por_ubicacion"] or temporal_moved:
                    _record_random_inspection_audit(
                        item,
                        request.user,
                        (
                            f"Ajuste por inspeccion aleatoria #{int(item.inspeccion_id)}: "
                            f"stock al contar {int(item.cantidad_esperada or 0)}, "
                            f"confirmado {int(cantidad_confirmada)}."
                        ),
                        {
                            **adjustment,
                            "cantidad_esperada_al_contar": int(item.cantidad_esperada or 0),
                            "cantidad_confirmada": int(cantidad_confirmada),
                        },
                    )
                item.verificacion_estado = (
                    InspeccionAleatoriaItem.EstadosVerificacion.APROBADA
                )
                item.cantidad_confirmada = int(cantidad_confirmada)
            else:
                item.verificacion_estado = (
                    InspeccionAleatoriaItem.EstadosVerificacion.RECHAZADA
                )
                item.cantidad_confirmada = int(item.cantidad_esperada or 0)

            if recovered:
                item.recupera_faltantes = recovered
                recovered_note = "Cierra faltante de " + ", ".join(
                    f"inspeccion #{entry['inspeccion_id']} ({entry['cantidad']})" for entry in recovered
                ) + "."
                note = f"{note} · {recovered_note}" if note else recovered_note
            item.nota_verificacion = note
            item.verificado_por = request.user
            item.verificado_en = now
            item.save(
                update_fields=[
                    "verificacion_estado",
                    "cantidad_confirmada",
                    "cantidad_faltante",
                    "recupera_faltantes",
                    "conteo_ubicaciones",
                    "reubicado_a",
                    "movimiento_decision",
                    "nota_verificacion",
                    "verificado_por",
                    "verificado_en",
                    "updated_at",
                ]
            )

            has_pending_verification = (
                InspeccionAleatoriaItem.objects.filter(
                    inspeccion_id=item.inspeccion_id,
                    estado_revision=InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE,
                    verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE,
                ).exists()
            )

            if not has_pending_verification:
                store = ReminderState.get_global(for_update=True)
                existing_payload = (
                    store.payload
                    if isinstance(store.payload, list)
                    else []
                )
                normalized_payload = _normalize_reminder_list(existing_payload)
                payload_changed = normalized_payload != existing_payload

                verify_reminder_id = f"insp-verify-{int(item.inspeccion_id)}"
                actor_id = str(int(request.user.id))
                for idx, reminder in enumerate(normalized_payload):
                    if _normalize_id(reminder.get("id")) != verify_reminder_id:
                        continue
                    # Ya no queda nada por verificar: cumplido para todos los
                    # admins que lo recibieron (antes solo para quien termino y
                    # los demas lo seguian viendo "Por verificar").
                    recipient_ids = [
                        _normalize_id(recipient.get("id"))
                        for recipient in (reminder.get("recipients") or [])
                        if isinstance(recipient, dict) and _normalize_id(recipient.get("id"))
                    ]
                    completed_ids = sorted(
                        set(
                            _merge_completed_by(
                                reminder.get("completedBy") or [],
                                [actor_id, *recipient_ids],
                            )
                        )
                    )
                    if completed_ids != list(reminder.get("completedBy") or []):
                        updated_reminder = dict(reminder)
                        updated_reminder["completedBy"] = completed_ids
                        normalized_payload[idx] = updated_reminder
                        payload_changed = True
                    break

                if payload_changed:
                    store.payload = normalized_payload
                    store.save(update_fields=["payload", "updated_at"])

        # No se devuelve la inspeccion completa: serializarla (todos sus
        # items con ubicaciones y stock) hacia que aprobar cada diferencia
        # tardara varios segundos, y la pantalla de verificacion solo
        # necesita saber que se guardo para pasar a la siguiente.
        return Response(
            {
                "item_id": int(item_id),
                "accion": action,
                "verificacion_estado": str(item.verificacion_estado or ""),
                "cantidad_confirmada": int(item.cantidad_confirmada or 0),
                "cantidad_faltante": int(item.cantidad_faltante or 0),
                "recupera_faltantes": recovered,
                "reconteos": int(item.reconteos or 0),
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionShortfallFoundAPIView(APIView):
    """"Aparecio": parte (o todo) de un faltante abierto se encontro fuera de
    una revision. Se suma en la ubicacion donde estaba y se descuenta del
    faltante; lo que no aparece sigue abierto."""

    permission_classes = [IsAuthenticated]

    def post(self, request, item_id):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para verificar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )

        with transaction.atomic():
            item = (
                InspeccionAleatoriaItem.objects.select_for_update(of=("self",))
                .select_related("inspeccion", "sucursal", "producto")
                .filter(pk=item_id)
                .first()
            )
            if item is None:
                return Response(
                    {"detail": "No se encontro el item de inspeccion."},
                    status=status.HTTP_404_NOT_FOUND,
                )
            allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
            if allowed_branch_ids is not None and int(item.sucursal_id) not in allowed_branch_ids:
                return Response(
                    {"detail": "No tienes acceso a esta sucursal."},
                    status=status.HTTP_403_FORBIDDEN,
                )
            pending = int(item.cantidad_faltante or 0) - int(item.faltante_recuperado or 0)
            if (
                item.verificacion_estado != InspeccionAleatoriaItem.EstadosVerificacion.APROBADA
                or pending <= 0
            ):
                return Response(
                    {"detail": "Este producto ya no tiene faltante pendiente."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            target = (
                SubDivision.objects.select_related("division__bodega")
                .filter(
                    pk=_normalize_int(request.data.get("subdivision_id"), 0),
                    division__bodega__sucursal_id=int(item.sucursal_id),
                )
                .first()
            )
            if target is None:
                return Response(
                    {"detail": "Elige la ubicacion donde aparecio (de la misma sucursal)."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            quantity = _normalize_int(request.data.get("cantidad"), 0)
            if quantity <= 0 or quantity > pending:
                return Response(
                    {"detail": f"La cantidad debe ser de 1 a {pending} (lo que sigue faltando)."},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            inventory_row, _ = Inventario.objects.select_for_update().get_or_create(
                subdivision=target,
                producto_id=int(item.producto_id),
                referencia="",
                defaults={"cantidad": 0},
            )
            inventory_row.cantidad = int(inventory_row.cantidad or 0) + quantity
            inventory_row.save(update_fields=["cantidad"])
            registrar_ajuste_inventario(
                producto_id=item.producto_id,
                sucursal_id=item.sucursal_id,
                diferencia=quantity,
                motivo=f"Revisión de inventario #{int(item.inspeccion_id)}: apareció",
                usuario=request.user,
            )
            _register_shortfall_recovery(item, quantity, request.user, origen="manual", subdivision=target)
            target_label = _subdivision_label(target)
            _record_random_inspection_audit(
                item,
                request.user,
                (
                    f"Faltante de inspeccion aleatoria #{int(item.inspeccion_id)}: aparecieron "
                    f"{quantity} unidad(es) en {target_label}; siguen faltando {pending - quantity}."
                ),
                {"cantidad": quantity, "subdivision_destino_id": int(target.id), "pendiente": pending - quantity},
            )

        refreshed = (
            InspeccionAleatoriaItem.objects.select_related(
                "inspeccion", "inspeccion__usuario", "sucursal", "producto", "verificado_por"
            )
            .filter(pk=item_id)
            .first()
        )
        return Response(
            {
                "ok": True,
                "item": _serialize_random_inspection_admin_item(
                    refreshed, _random_inspection_subdivision_labels([refreshed])
                ),
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionAdminExcuseAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )

        usuario_id = request.data.get("usuario_id")
        fecha_str = request.data.get("fecha")

        if not usuario_id or not fecha_str:
            return Response(
                {"detail": "Se requieren usuario_id y fecha."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            fecha = dt_date.fromisoformat(str(fecha_str))
        except (ValueError, TypeError):
            return Response(
                {"detail": "Formato de fecha inválido. Use YYYY-MM-DD."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        with transaction.atomic():
            store = ReminderState.get_global(for_update=True)

            # El resumen del admin agrupa por usuario, asi que disculpar cubre
            # todas sus inspecciones de ese dia (la automatica, las de "enviar
            # ahora" por sucursal y las por division), no solo la automatica.
            inspections = list(
                InspeccionAleatoriaDiaria.objects.select_for_update().filter(
                    usuario_id=int(usuario_id),
                    fecha_programada=fecha,
                )
            )
            if not inspections:
                return Response(
                    {"detail": "No se encontró la inspección para ese usuario y fecha."},
                    status=status.HTTP_404_NOT_FOUND,
                )

            # "Dejar pasar" = borrar la revision pendiente: desaparece, no queda
            # pendiente ni "dejada pasar". Si era un reconteo, el conteo de
            # origen vuelve a Pendientes (senal release_orphaned_recount_source).
            excused_count = 0
            deleted_ids = set()
            for inspection in inspections:
                if inspection.estado != InspeccionAleatoriaDiaria.Estados.COMPLETADA:
                    deleted_id = int(inspection.id)
                    inspection.delete()  # tras borrar, Django deja inspection.id en None
                    deleted_ids.add(deleted_id)
                    excused_count += 1
            inspections = [i for i in inspections if i.id is not None and int(i.id) not in deleted_ids]

            # Mark the user's own inspection reminders as seen by the user
            existing_payload = list(store.payload) if isinstance(store.payload, list) else []
            insp_id_strs = {
                str(int(inspection.id))
                for inspection in inspections
                if not _normalize_text(inspection.nota_general).startswith(RECOUNT_ORIGIN_PREFIX)
            }
            user_id_str = str(int(usuario_id))
            for rem in existing_payload:
                if not isinstance(rem, dict):
                    continue
                ctx = rem.get("context") or {}
                if (
                    str(ctx.get("type") or "") == RANDOM_INSPECTION_CONTEXT_TYPE
                    and str(ctx.get("id") or "") in insp_id_strs
                    and str(rem.get("kind") or "") == RANDOM_INSPECTION_KIND
                ):
                    completed_by = list(rem.get("completedBy") or [])
                    if user_id_str not in completed_by:
                        completed_by.append(user_id_str)
                    rem["completedBy"] = sorted(completed_by)

            store.payload = _normalize_reminder_list(existing_payload)

            # Refresh admin summary for that date
            config = InspeccionAleatoriaConfiguracion.get_global()
            hora_config = config.hora_recordatorio
            time_str = (
                f"{hora_config.hour:02d}:{hora_config.minute:02d}"
                if hora_config is not None
                else f"{RANDOM_INSPECTION_START_HOUR:02d}:00"
            )
            _upsert_random_inspection_admin_summary_reminder(
                store,
                fecha,
                time_str=time_str,
                reminder_date=fecha,
            )

            # Mark admin summary as completed if all users are now done/disculpada
            admin_ids = sorted(r["id"] for r in _get_random_inspection_verify_recipients())
            summary_id = f"insp-admin-summary-{fecha.isoformat()}"
            for rem in store.payload:
                if not isinstance(rem, dict):
                    continue
                if _normalize_id(rem.get("id")) == _normalize_id(summary_id):
                    users = rem.get("context", {}).get("detalle_usuarios") or []
                    all_done = all(u.get("completada") or u.get("disculpada") for u in users)
                    if all_done:
                        rem["completedBy"] = admin_ids
                    else:
                        rem["completedBy"] = []
                    break

            store.save(update_fields=["payload", "updated_at"])

        return Response({"detail": "Disculpa aplicada correctamente."}, status=status.HTTP_200_OK)


class RandomInspectionAdminDeleteDroppedAPIView(APIView):
    """Elimina una revision que administracion ya dejo pasar ("Dejada pasar").

    Solo las dejadas pasar y sin completar: una revision en curso o terminada
    no se borra desde aqui. Si era un reconteo, el conteo de origen vuelve a
    Pendientes (senal release_orphaned_recount_source)."""

    permission_classes = [IsAuthenticated]

    def delete(self, request, inspection_id):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta acción."},
                status=status.HTTP_403_FORBIDDEN,
            )
        with transaction.atomic():
            inspection = (
                InspeccionAleatoriaDiaria.objects.select_for_update()
                .filter(pk=inspection_id)
                .first()
            )
            if inspection is None:
                return Response({"detail": "No se encontró la revisión."}, status=status.HTTP_404_NOT_FOUND)
            if inspection.estado == InspeccionAleatoriaDiaria.Estados.COMPLETADA or not inspection.disculpada:
                return Response(
                    {"detail": "Solo se pueden eliminar revisiones que ya se dejaron pasar."},
                    status=status.HTTP_409_CONFLICT,
                )
            codigo = _normalize_text(inspection.codigo)
            inspection.delete()
        return Response({"detail": f"Se eliminó la revisión {codigo}."}, status=status.HTTP_200_OK)


def _parse_optional_date(value):
    text = _normalize_text(value)
    if not text:
        return None
    try:
        return dt_date.fromisoformat(text[:10])
    except ValueError:
        return None


def _products_counted_on_entry(sucursal_id, *, desde=None, hasta=None):
    """Productos que ya se contaron al ingresar (compra local, importacion o
    traslado recibido en la sucursal): al recibir se cuenta todo lo que llega, asi que
    no hace falta volver a mandarlos a contar en la revision.

    Solo vale si todo el stock que hay hoy en la sucursal salio de esos
    ingresos (lo ingresado >= stock actual). Si quedan unidades de antes que
    nadie conto, el producto sigue faltando.

    Devuelve {producto_id: {"cantidad", "fecha", "documento", "subtipo"}} con
    el ingreso mas reciente de cada producto.
    """
    from movimientos.models import DetalleMovimiento

    details = DetalleMovimiento.objects.filter(
        movimiento_inventario__sucursal_id=sucursal_id,
        movimiento_inventario__es_legado=False,
        movimiento_inventario__tipo_movimiento__nombre__istartswith="ent",
        movimiento_inventario__estado_movimiento__nombre__iexact="recibido",
    ).filter(
        Q(movimiento_inventario__sub_tipo_movimiento__nombre__icontains="compra")
        | Q(movimiento_inventario__sub_tipo_movimiento__nombre__icontains="importaci")
        | Q(movimiento_inventario__sub_tipo_movimiento__nombre__icontains="traslad")
    )
    if desde:
        details = details.filter(movimiento_inventario__fecha__gte=desde)
    if hasta:
        details = details.filter(movimiento_inventario__fecha__lte=hasta)

    entries = {}
    for producto_id, cantidad, fecha, documento, subtipo, movimiento_id in details.values_list(
        "producto_id",
        "cantidad",
        "movimiento_inventario__fecha",
        "movimiento_inventario__no_documento",
        "movimiento_inventario__sub_tipo_movimiento__nombre",
        "movimiento_inventario_id",
    ):
        product_id = _normalize_int(producto_id, 0)
        entry = entries.setdefault(
            product_id,
            {"cantidad": 0, "fecha": None, "documento": "", "subtipo": "", "_orden": None},
        )
        entry["cantidad"] += _normalize_int(cantidad, 0)
        orden = (fecha, _normalize_int(movimiento_id, 0))
        if entry["_orden"] is None or orden > entry["_orden"]:
            entry["_orden"] = orden
            entry["fecha"] = fecha
            entry["documento"] = _normalize_text(documento)
            entry["subtipo"] = _normalize_text(subtipo)
    if not entries:
        return {}

    stock = dict(
        Inventario.objects.filter(
            producto_id__in=list(entries),
            cantidad__gt=0,
            subdivision__division__bodega__sucursal_id=sucursal_id,
        )
        .values("producto_id")
        .annotate(total=Sum("cantidad"))
        .values_list("producto_id", "total")
    )
    counted = {}
    for product_id, entry in entries.items():
        total = _normalize_int(stock.get(product_id), 0)
        if total <= 0 or entry["cantidad"] < total:
            continue
        entry.pop("_orden", None)
        counted[product_id] = entry
    return counted


class RandomInspectionCoverageMapAPIView(APIView):
    """Croquis de conteo por sucursal: por percha (division) y nivel
    (subdivision), cuantos productos con stock hay y cuantos ya se contaron.

    Un producto de una ubicacion cuenta como contado si un revisor lo conto
    (en el rango de fechas, si se pide) en una revision que cubria esa
    ubicacion: la de toda la sucursal o una lista cubren todas; una por
    division, esa division; una por subdivision, esa subdivision.
    """

    permission_classes = [IsAuthenticated]

    def get(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para consultar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )
        sucursal_id = _normalize_int(request.query_params.get("sucursal_id"), 0)
        if sucursal_id <= 0:
            return Response({"detail": "Debes indicar la sucursal."}, status=status.HTTP_400_BAD_REQUEST)
        allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
        if allowed_branch_ids is not None and sucursal_id not in set(allowed_branch_ids):
            return Response({"detail": "No tienes acceso a esa sucursal."}, status=status.HTTP_403_FORBIDDEN)

        desde = _parse_optional_date(request.query_params.get("desde"))
        hasta = _parse_optional_date(request.query_params.get("hasta"))

        counted_qs = InspeccionAleatoriaItem.objects.filter(sucursal_id=sucursal_id).exclude(
            estado_revision=InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
        )
        if desde:
            counted_qs = counted_qs.filter(revisado_en__date__gte=desde)
        if hasta:
            counted_qs = counted_qs.filter(revisado_en__date__lte=hasta)

        branch_wide = {}
        by_division = {}
        by_subdivision = {}

        def remember(target, product_id, row):
            # Se guarda el conteo mas reciente de cada producto (su resultado
            # se muestra en el mapa).
            previous = target.get(product_id)
            revisado_en = row.get("revisado_en")
            if previous is None or (
                revisado_en and (previous.get("revisado_en") is None or revisado_en > previous["revisado_en"])
            ):
                target[product_id] = row

        # Conteos mandados a reconteo cuyo reconteo el admin disculpo (nadie
        # lo va a contar): la diferencia queda cerrada, no sigue en revision.
        # Si hay otro reconteo vigente sin contar, sigue en revision.
        recount_rows = InspeccionAleatoriaItem.objects.filter(
            sucursal_id=sucursal_id,
            reconteo_de__isnull=False,
            estado_revision=InspeccionAleatoriaItem.EstadosRevision.PENDIENTE,
        ).values_list("reconteo_de_id", "inspeccion__disculpada")
        recount_excused = set()
        recount_active = set()
        for origin_id, excused in recount_rows:
            (recount_excused if excused else recount_active).add(int(origin_id))
        recount_excused -= recount_active

        for row in counted_qs.values(
            "id",
            "producto_id",
            "revisado_en",
            "estado_revision",
            "cantidad_reportada",
            "cantidad_esperada",
            "no_encontrado",
            "conteo_ubicaciones",
            "verificacion_estado",
            "inspeccion__usuario__first_name",
            "inspeccion__usuario__last_name",
            "inspeccion__usuario__email",
            "inspeccion__es_por_division",
            "inspeccion__division_id",
            "inspeccion__es_por_subdivision",
            "inspeccion__subdivision_id",
            "inspeccion_id",
            "inspeccion__codigo",
        ):
            product_id = _normalize_int(row.get("producto_id"), 0)
            # Por subdivision: el producto se conto en todas sus ubicaciones.
            if row.get("inspeccion__es_por_division") and not row.get("inspeccion__es_por_subdivision"):
                if row.get("inspeccion__division_id"):
                    remember(
                        by_division.setdefault(int(row["inspeccion__division_id"]), {}),
                        product_id,
                        row,
                    )
                continue
            remember(branch_wide, product_id, row)

        def counted_at(product_id, division_id, subdivision_id):
            found = [
                source.get(product_id)
                for source in (
                    branch_wide,
                    by_division.get(division_id, {}),
                    by_subdivision.get(subdivision_id, {}),
                )
                if product_id in source
            ]
            if not found:
                return False, None, None
            stamped = [row for row in found if row.get("revisado_en")]
            latest = max(stamped, key=lambda row: row["revisado_en"]) if stamped else found[0]
            return True, latest.get("revisado_en"), latest

        def count_result(row, subdivision_id):
            """Resultado del conteo en esta ubicacion: lo contado vs el sistema."""
            contada = None
            sistema = None
            no_encontrado_aqui = False
            for entry in row.get("conteo_ubicaciones") or []:
                if isinstance(entry, dict) and _normalize_int(entry.get("subdivision_id"), 0) == subdivision_id:
                    contada = entry.get("cantidad_contada")
                    sistema = entry.get("cantidad_sistema")
                    no_encontrado_aqui = bool(entry.get("no_encontrado"))
                    break
            por_ubicacion = contada is not None
            if not por_ubicacion:
                contada = row.get("cantidad_reportada")
                sistema = row.get("cantidad_esperada")
            name = " ".join(
                part for part in (
                    _normalize_text(row.get("inspeccion__usuario__first_name")),
                    _normalize_text(row.get("inspeccion__usuario__last_name")),
                ) if part
            ) or _normalize_text(row.get("inspeccion__usuario__email"))
            verificacion = _normalize_text(row.get("verificacion_estado"))
            estados = InspeccionAleatoriaItem.EstadosVerificacion
            return {
                "verificacion": verificacion,
                # La diferencia ya se resolvio (aprobada o rechazada): el
                # conteo queda cerrado aunque no coincidiera.
                "resuelto": verificacion in (estados.APROBADA, estados.RECHAZADA) or (
                    verificacion == estados.RECONTEO and _normalize_int(row.get("id"), 0) in recount_excused
                ),
                "coincide": row.get("estado_revision") == InspeccionAleatoriaItem.EstadosRevision.COINCIDE,
                "no_encontrado": no_encontrado_aqui if por_ubicacion else bool(row.get("no_encontrado")),
                "cantidad_contada": _normalize_int(contada, 0) if contada is not None else None,
                "cantidad_sistema": _normalize_int(sistema, 0) if sistema is not None else None,
                "por_ubicacion": por_ubicacion,
                "revisor": name,
                "revisado_en": _parse_iso_timestamp(row["revisado_en"]) if row.get("revisado_en") else "",
                # Para abrir desde el mapa la revision donde se resuelve.
                "item_id": _normalize_int(row.get("id"), 0) or None,
                "inspeccion_id": _normalize_int(row.get("inspeccion_id"), 0) or None,
                "inspeccion_codigo": _normalize_text(row.get("inspeccion__codigo")),
            }

        def result_ok(result):
            """Mismo criterio que el mapa: una diferencia sin resolver (contaron 0,
            no lo encontraron, etc.) sigue en revision, no cuenta como lista."""
            if result["resuelto"]:
                return True
            if result["no_encontrado"]:
                return False
            if result["por_ubicacion"] and result["cantidad_contada"] is not None and result["cantidad_sistema"] is not None:
                return result["cantidad_contada"] == result["cantidad_sistema"]
            return bool(result["coincide"])

        counted_on_entry = _products_counted_on_entry(sucursal_id, desde=desde, hasta=hasta)

        bodegas = list(
            Bodega.objects.filter(sucursal_id=sucursal_id).order_by("nombre", "id")
        )
        # Revisiones mandadas a contar una percha entera (por division o lista
        # desde el mapa con esas columnas): mientras haya una pendiente, la
        # percha ya contada queda "en revision" (conserva su porcentaje); al
        # terminarla se renueva la fecha de ultimo conteo.
        recount_pending_since = {}
        recount_completed_at = {}

        def note_recount(target, division_id, moment):
            division_id = _normalize_int(division_id, 0)
            if division_id > 0 and moment and (division_id not in target or moment > target[division_id]):
                target[division_id] = moment

        for sent in InspeccionAleatoriaDiaria.objects.filter(sucursal_id=sucursal_id).filter(
            Q(es_por_division=True, es_por_subdivision=False, division_id__isnull=False)
            | Q(columnas_origen__isnull=False)
        ).values(
            "division_id", "es_por_division", "es_por_subdivision", "columnas_origen",
            "estado", "created_at", "completada_en", "disculpada",
        ):
            if sent["estado"] == InspeccionAleatoriaDiaria.Estados.PENDIENTE:
                target, moment = recount_pending_since, sent["created_at"]
            elif not sent["disculpada"]:
                target, moment = recount_completed_at, sent["completada_en"]
            else:
                continue
            if sent["es_por_division"] and not sent["es_por_subdivision"]:
                note_recount(target, sent["division_id"], moment)
            for origin_id in sent["columnas_origen"] or []:
                note_recount(target, origin_id, moment)

        divisions = {}
        contada_en_by_division = {}
        for division in Division.objects.filter(bodega__sucursal_id=sucursal_id).order_by("nombre", "id"):
            contada_en_by_division[int(division.id)] = division.contada_en
            divisions[int(division.id)] = {
                "id": int(division.id),
                "nombre": division.nombre,
                "bodega_id": int(division.bodega_id),
                "total": 0,
                "contados": 0,
                "en_revision": 0,
                "ultimo_conteo": None,
                "subdivisiones": {},
            }

        rows = (
            Inventario.objects.filter(
                cantidad__gt=0, subdivision__division__bodega__sucursal_id=sucursal_id
            )
            .values(
                "producto_id",
                "producto__codigo",
                "producto__nombre",
                "subdivision_id",
                "subdivision__nombre",
                "subdivision__division_id",
            )
            .annotate(total=Sum("cantidad"))
        )
        for row in rows:
            division = divisions.get(_normalize_int(row.get("subdivision__division_id"), 0))
            if division is None:
                continue
            subdivision_id = _normalize_int(row.get("subdivision_id"), 0)
            product_id = _normalize_int(row.get("producto_id"), 0)
            subdivision = division["subdivisiones"].setdefault(
                subdivision_id,
                {
                    "id": subdivision_id,
                    "nombre": _normalize_text(row.get("subdivision__nombre")),
                    "total": 0,
                    "contados": 0,
                    "en_revision": 0,
                    "pendientes": [],
                    "contados_lista": [],
                },
            )
            is_counted, when, count_row = counted_at(product_id, division["id"], subdivision_id)
            division["total"] += 1
            subdivision["total"] += 1
            product_payload = {
                "producto_id": product_id,
                "codigo": _normalize_text(row.get("producto__codigo")),
                "nombre": _normalize_text(row.get("producto__nombre")),
                "cantidad": _normalize_int(row.get("total"), 0),
            }
            resultado = count_result(count_row, subdivision_id) if is_counted else None
            if resultado is not None and resultado["no_encontrado"]:
                # "No lo encontre" no es un conteo: sigue faltando (sus
                # unidades estan en TEMPORAL hasta que aparezca).
                is_counted = False
                product_payload["no_encontrado"] = True
            if not is_counted and not product_payload.get("no_encontrado") and product_id in counted_on_entry:
                # Lo que entro por compra local o importacion ya se conto al
                # recibirlo: no se vuelve a mandar a contar.
                entry = counted_on_entry[product_id]
                is_counted = True
                when = None
                resultado = {
                    "verificacion": "ingreso",
                    "resuelto": True,
                    "coincide": True,
                    "no_encontrado": False,
                    "cantidad_contada": None,
                    "cantidad_sistema": None,
                    "por_ubicacion": False,
                    "revisor": "",
                    "revisado_en": "",
                    "ingreso": {
                        "subtipo": entry["subtipo"],
                        "documento": entry["documento"],
                        "fecha": entry["fecha"].isoformat() if entry["fecha"] else "",
                    },
                    "item_id": None,
                    "inspeccion_id": None,
                    "inspeccion_codigo": "",
                }
            if is_counted:
                division["contados"] += 1
                subdivision["contados"] += 1
                if when and (division["ultimo_conteo"] is None or when > division["ultimo_conteo"]):
                    division["ultimo_conteo"] = when
                if not result_ok(resultado):
                    division["en_revision"] += 1
                    subdivision["en_revision"] += 1
                subdivision["contados_lista"].append({**product_payload, "resultado": resultado})
            else:
                subdivision["pendientes"].append(product_payload)

        # Percha contada = se queda al 100%: no baja porque entre stock nuevo,
        # marquen "no lo encontre", etc. Si el admin la manda a contar de nuevo
        # conserva su porcentaje y pasa a "en revision" hasta que terminen el
        # recuento. Con filtro de fechas se muestra lo real de ese rango.
        if not desde and not hasta:
            for division in divisions.values():
                division_id = division["id"]
                contada_en = contada_en_by_division.get(division_id)
                live_done = division["total"] > 0 and division["contados"] >= division["total"]
                finished_at = recount_completed_at.get(division_id)
                if contada_en and finished_at and finished_at > contada_en:
                    # Recuento terminado: ultimo conteo nuevo (vuelve a verde).
                    contada_en = finished_at
                    Division.objects.filter(pk=division_id).update(contada_en=contada_en)
                elif not contada_en and live_done:
                    # Se marca con el ultimo conteo que la completo (no con hoy):
                    # de ahi se miden los 6 meses y el año.
                    contada_en = division["ultimo_conteo"] or timezone.now()
                    Division.objects.filter(pk=division_id).update(contada_en=contada_en)
                if not contada_en or division["total"] <= 0:
                    continue
                division["contada_en"] = contada_en
                pending_since = recount_pending_since.get(division_id)
                if pending_since and pending_since > contada_en:
                    division["en_recuento"] = True
                if live_done:
                    continue
                for subdivision in division["subdivisiones"].values():
                    for product_payload in subdivision["pendientes"]:
                        subdivision["contados_lista"].append({
                            **product_payload,
                            "resultado": {
                                "verificacion": "previo",
                                "resuelto": True,
                                "coincide": True,
                                "no_encontrado": False,
                                "cantidad_contada": None,
                                "cantidad_sistema": None,
                                "por_ubicacion": False,
                                "previo": True,
                                "revisor": "",
                                "revisado_en": "",
                                "item_id": None,
                                "inspeccion_id": None,
                                "inspeccion_codigo": "",
                            },
                        })
                    subdivision["pendientes"] = []
                    subdivision["contados"] = subdivision["total"]
                division["contados"] = division["total"]

        divisions_payload = []
        for division in divisions.values():
            division["contada_en"] = (
                _parse_iso_timestamp(division["contada_en"]) if division.get("contada_en") else ""
            )
            subdivisions = sorted(
                division["subdivisiones"].values(),
                key=lambda item: (_natural_sort_key(item["nombre"]), item["id"]),
            )
            for subdivision in subdivisions:
                subdivision["pendientes"].sort(key=lambda item: _natural_sort_key(item["codigo"]))
                subdivision["contados_lista"].sort(key=lambda item: _natural_sort_key(item["codigo"]))
            divisions_payload.append(
                {
                    **division,
                    "ultimo_conteo": _parse_iso_timestamp(division["ultimo_conteo"])
                    if division["ultimo_conteo"]
                    else "",
                    "subdivisiones": subdivisions,
                }
            )

        return Response(
            {
                "sucursal_id": sucursal_id,
                "desde": desde.isoformat() if desde else "",
                "hasta": hasta.isoformat() if hasta else "",
                "bodegas": [
                    {
                        "id": int(bodega.id),
                        "nombre": bodega.nombre,
                        "ancho_metros": float(bodega.ancho_metros or 0),
                        "alto_metros": float(bodega.alto_metros or 0),
                        "ubicaciones": bodega.ubicaciones if isinstance(bodega.ubicaciones, list) else [],
                    }
                    for bodega in bodegas
                ],
                "divisiones": divisions_payload,
            },
            status=status.HTTP_200_OK,
        )


RECENTLY_COUNTED_DAYS = 30


class RandomInspectionRecentlyCountedAPIView(APIView):
    """Antes de mandar una revision: cuales de esos productos ya se contaron
    en la sucursal en los ultimos 30 dias (para avisar "ya fue contado").

    Body: {sucursal_id, producto_ids[, division_id]} o {division_id[, subdivision_id]}.

    Mismo criterio que el mapa de cobertura: si la revision es de una percha
    (division_id), solo cuenta lo contado en esa percha o en una revision que
    cubria toda la sucursal (automatica, lista, subdivision). Antes un conteo
    en otra percha hacia saltar el aviso para productos que el mapa mostraba
    como pendientes ahi.
    """

    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta accion."},
                status=status.HTTP_403_FORBIDDEN,
            )
        division_id = _normalize_int(request.data.get("division_id"), 0)
        subdivision_id = _normalize_int(request.data.get("subdivision_id"), 0) or None
        sucursal_id = _normalize_int(request.data.get("sucursal_id"), 0)
        # Varias perchas a la vez (desde el mapa): cuenta lo contado en
        # cualquiera de ellas; lo contado en otra percha no.
        raw_division_ids = request.data.get("division_ids")
        scope_division_ids = {
            value
            for value in (
                _normalize_int(raw, 0)
                for raw in (raw_division_ids if isinstance(raw_division_ids, list) else [])
            )
            if value > 0
        }
        if division_id > 0:
            scope_division_ids.add(division_id)
        raw_ids = request.data.get("producto_ids")
        if raw_ids is not None and not isinstance(raw_ids, list):
            return Response({"detail": "producto_ids debe ser una lista."}, status=status.HTTP_400_BAD_REQUEST)
        product_ids = {pid for pid in (_normalize_int(raw, 0) for raw in (raw_ids or [])) if pid > 0}
        if division_id > 0:
            division = Division.objects.select_related("bodega").filter(pk=division_id).first()
            if division is None:
                return Response({"detail": "La division no existe."}, status=status.HTTP_404_NOT_FOUND)
            sucursal_id = int(division.bodega.sucursal_id)
            if not product_ids:
                product_ids = {
                    int(candidate["producto_id"])
                    for candidate in _collect_division_inspection_candidates(division_id, subdivision_id)
                }
        if sucursal_id <= 0:
            return Response({"detail": "Debes indicar la sucursal."}, status=status.HTTP_400_BAD_REQUEST)

        since = timezone.now() - timedelta(days=RECENTLY_COUNTED_DAYS)
        latest_by_product = {}
        if product_ids:
            rows = (
                InspeccionAleatoriaItem.objects.filter(
                    sucursal_id=sucursal_id,
                    producto_id__in=sorted(product_ids),
                    revisado_en__gte=since,
                )
                .exclude(estado_revision=InspeccionAleatoriaItem.EstadosRevision.PENDIENTE)
                .values(
                    "producto_id",
                    "producto__codigo",
                    "producto__nombre",
                    "revisado_en",
                    "inspeccion__usuario__first_name",
                    "inspeccion__usuario__last_name",
                    "inspeccion__usuario__email",
                    "inspeccion__es_por_division",
                    "inspeccion__es_por_subdivision",
                    "inspeccion__division_id",
                    "inspeccion__division__nombre",
                    "inspeccion__subdivision__nombre",
                )
            )
            for row in rows:
                division_scoped = bool(row["inspeccion__es_por_division"]) and not row["inspeccion__es_por_subdivision"]
                if scope_division_ids and division_scoped and int(row["inspeccion__division_id"] or 0) not in scope_division_ids:
                    continue
                pid = int(row["producto_id"])
                current = latest_by_product.get(pid)
                if current is None or row["revisado_en"] > current["revisado_en"]:
                    latest_by_product[pid] = row

            # Lo que entro por compra local o importacion se conto al recibirlo.
            missing_ids = set(product_ids) - set(latest_by_product)
            if missing_ids:
                on_entry = _products_counted_on_entry(sucursal_id, desde=timezone.localtime(since).date())
                entry_ids = missing_ids & set(on_entry)
                if entry_ids:
                    from productos.models import Producto

                    names = {
                        int(pid): (codigo, nombre)
                        for pid, codigo, nombre in Producto.objects.filter(id__in=sorted(entry_ids)).values_list(
                            "id", "codigo", "nombre"
                        )
                    }
                    for pid in entry_ids:
                        entry = on_entry[pid]
                        fecha = entry["fecha"]
                        codigo, nombre = names.get(pid, ("", ""))
                        latest_by_product[pid] = {
                            "producto_id": pid,
                            "producto__codigo": codigo,
                            "producto__nombre": nombre,
                            "revisado_en": timezone.make_aware(datetime.combine(fecha, dt_time(12, 0)))
                            if fecha
                            else since,
                            "ingreso": entry,
                        }

        def where(row):
            if row.get("ingreso"):
                entry = row["ingreso"]
                detalle = " ".join(part for part in (entry["subtipo"], entry["documento"]) if part)
                return f"Contado al ingresar ({detalle})" if detalle else "Contado al ingresar"
            if row["inspeccion__es_por_subdivision"]:
                return " / ".join(
                    part for part in (
                        _normalize_text(row["inspeccion__division__nombre"]),
                        _normalize_text(row["inspeccion__subdivision__nombre"]),
                    ) if part
                ) or "Subdivision"
            if row["inspeccion__es_por_division"]:
                return _normalize_text(row["inspeccion__division__nombre"]) or "Percha"
            return "Toda la sucursal"

        def who(row):
            if row.get("ingreso"):
                return ""
            name = " ".join(
                part for part in (
                    _normalize_text(row["inspeccion__usuario__first_name"]),
                    _normalize_text(row["inspeccion__usuario__last_name"]),
                ) if part
            )
            return name or _normalize_text(row["inspeccion__usuario__email"])

        ordered = sorted(latest_by_product.values(), key=lambda row: row["revisado_en"], reverse=True)
        return Response(
            {
                "total": len(product_ids),
                "contados": len(latest_by_product),
                "dias": RECENTLY_COUNTED_DAYS,
                "ultimo_conteo": _parse_iso_timestamp(ordered[0]["revisado_en"]) if ordered else "",
                "contados_ids": sorted(latest_by_product),
                "productos": [
                    {
                        "producto_id": int(row["producto_id"]),
                        "codigo": _normalize_text(row["producto__codigo"]),
                        "nombre": _normalize_text(row["producto__nombre"]),
                        "revisado_en": _parse_iso_timestamp(row["revisado_en"]),
                        "revisor": who(row),
                        "donde": where(row),
                    }
                    for row in ordered[:50]
                ],
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionAdminSummaryAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para consultar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )

        allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)

        inventory_qs = Inventario.objects.filter(cantidad__gt=0)
        inspected_qs = InspeccionAleatoriaItem.objects.all()
        if allowed_branch_ids is not None:
            allowed_list = sorted(allowed_branch_ids)
            inventory_qs = inventory_qs.filter(
                subdivision__division__bodega__sucursal_id__in=allowed_list
            )
            inspected_qs = inspected_qs.filter(sucursal_id__in=allowed_list)

        inventory_rows = (
            inventory_qs.values(
                "subdivision__division__bodega__sucursal_id",
                "subdivision__division__bodega__sucursal__nombre",
            )
            .annotate(
                total_productos=Count("producto_id", distinct=True),
                total_unidades=Sum("cantidad"),
            )
            .order_by("subdivision__division__bodega__sucursal__nombre", "subdivision__division__bodega__sucursal_id")
        )

        inspected_rows = (
            inspected_qs.values("sucursal_id", "sucursal__nombre")
            .annotate(
                productos_revisados=Count(
                    "producto_id",
                    distinct=True,
                    filter=(
                        ~Q(
                            estado_revision=InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
                        )
                        & ~Q(
                            verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE
                        )
                    ),
                ),
                inspecciones_totales=Count("inspeccion_id", distinct=True),
                items_revisados=Count(
                    "id",
                    filter=(
                        ~Q(
                            estado_revision=InspeccionAleatoriaItem.EstadosRevision.PENDIENTE
                        )
                        & ~Q(
                            verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE
                        )
                    ),
                ),
                diferencias_reportadas=Count(
                    "id",
                    filter=Q(
                        estado_revision=InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE
                    ),
                ),
                pendientes_verificacion=Count(
                    "id",
                    filter=Q(
                        estado_revision=InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE,
                        verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE,
                    ),
                ),
                faltantes_abiertos=Count(
                    "id",
                    filter=Q(
                        verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.APROBADA,
                        cantidad_faltante__gt=F("faltante_recuperado"),
                    ),
                ),
                ultima_revision=Max("revisado_en"),
                ultima_verificacion=Max("verificado_en"),
            )
            .order_by("sucursal__nombre", "sucursal_id")
        )

        summary_by_branch = {}
        for row in inventory_rows:
            branch_id = _normalize_int(
                row.get("subdivision__division__bodega__sucursal_id"), 0
            )
            if branch_id <= 0:
                continue
            summary_by_branch[branch_id] = {
                "sucursal_id": branch_id,
                "sucursal_nombre": _normalize_text(
                    row.get("subdivision__division__bodega__sucursal__nombre")
                )
                or f"Sucursal {branch_id}",
                "total_productos_inventario": _normalize_int(
                    row.get("total_productos"), 0
                ),
                "total_unidades_inventario": _normalize_int(
                    row.get("total_unidades"), 0
                ),
                "productos_revisados": 0,
                "inspecciones_totales": 0,
                "items_revisados": 0,
                "diferencias_reportadas": 0,
                "pendientes_verificacion": 0,
                "faltantes_abiertos": 0,
                "cobertura_porcentaje": 0.0,
                "ultima_revision": "",
                "ultima_verificacion": "",
            }

        for row in inspected_rows:
            branch_id = _normalize_int(row.get("sucursal_id"), 0)
            if branch_id <= 0:
                continue

            current = summary_by_branch.get(branch_id) or {
                "sucursal_id": branch_id,
                "sucursal_nombre": _normalize_text(row.get("sucursal__nombre"))
                or f"Sucursal {branch_id}",
                "total_productos_inventario": 0,
                "total_unidades_inventario": 0,
                "productos_revisados": 0,
                "inspecciones_totales": 0,
                "items_revisados": 0,
                "diferencias_reportadas": 0,
                "pendientes_verificacion": 0,
                "faltantes_abiertos": 0,
                "cobertura_porcentaje": 0.0,
                "ultima_revision": "",
                "ultima_verificacion": "",
            }

            current["productos_revisados"] = _normalize_int(
                row.get("productos_revisados"), 0
            )
            current["inspecciones_totales"] = _normalize_int(
                row.get("inspecciones_totales"), 0
            )
            current["items_revisados"] = _normalize_int(row.get("items_revisados"), 0)
            current["diferencias_reportadas"] = _normalize_int(
                row.get("diferencias_reportadas"), 0
            )
            current["pendientes_verificacion"] = _normalize_int(
                row.get("pendientes_verificacion"), 0
            )
            current["faltantes_abiertos"] = _normalize_int(row.get("faltantes_abiertos"), 0)
            current["ultima_revision"] = _parse_iso_timestamp(row.get("ultima_revision"))
            current["ultima_verificacion"] = _parse_iso_timestamp(
                row.get("ultima_verificacion")
            )

            total_products = _normalize_int(
                current.get("total_productos_inventario"), 0
            )
            reviewed_products = _normalize_int(current.get("productos_revisados"), 0)
            if total_products > 0:
                current["cobertura_porcentaje"] = round(
                    min(100.0, (reviewed_products / total_products) * 100.0),
                    2,
                )
            else:
                current["cobertura_porcentaje"] = 0.0

            summary_by_branch[branch_id] = current

        rows = sorted(
            summary_by_branch.values(),
            key=lambda row: (
                str(row.get("sucursal_nombre") or "").lower(),
                int(row.get("sucursal_id") or 0),
            ),
        )
        return Response(
            {
                "results": rows,
                "generated_at": _iso_now(),
            },
            status=status.HTTP_200_OK,
        )


def _inspection_display_name(inspection):
    """Que se reviso (va debajo del codigo): la fila, la columna, la lista
    o la aleatoria."""
    if inspection is None:
        return ""
    if getattr(inspection, "es_por_subdivision", False) and getattr(inspection, "subdivision_id", None):
        return f"Fila {_subdivision_label(inspection.subdivision)}"
    if getattr(inspection, "es_por_division", False) and getattr(inspection, "division_id", None):
        division = inspection.division
        bodega = getattr(division, "bodega", None)
        return "Columna " + " / ".join(
            part
            for part in (_normalize_text(getattr(bodega, "nombre", "")), _normalize_text(division.nombre))
            if part
        )
    if getattr(inspection, "es_por_lista", False):
        origin = _normalize_text(getattr(inspection, "nota_general", ""))
        if origin.startswith(RECOUNT_ORIGIN_PREFIX):
            return origin[:120]
        if int(getattr(inspection, "total_items", 0) or 0) == 1 and origin and inspection.estado == InspeccionAleatoriaDiaria.Estados.COMPLETADA:
            return f"Conteo: {origin}"[:120]
        # Mandada por ubicaciones (desde el mapa): se muestra como columnas, no
        # como lista de productos sueltos.
        columnas = [value for value in (getattr(inspection, "columnas_origen", None) or []) if value]
        if columnas:
            divisions = list(
                Division.objects.filter(pk__in=columnas).select_related("bodega").order_by("nombre")
            )
            if divisions:
                bodega = _normalize_text(getattr(divisions[0].bodega, "nombre", ""))
                names = ", ".join(_normalize_text(division.nombre) for division in divisions)
                label = ("Columna " if len(divisions) == 1 else "Columnas ") + (
                    f"{bodega} / {names}" if bodega else names
                )
                return label[:120]
        return "Lista de productos"
    return "Revision aleatoria"


def _revision_state_key(inspection):
    """en_curso (aun contando), dejada_pasar (no se termino y administracion
    la dejo pasar), pendiente (diferencias por verificar), solucionada (todas
    verificadas) o revisada (sin diferencias)."""
    if inspection.estado != InspeccionAleatoriaDiaria.Estados.COMPLETADA:
        return "dejada_pasar" if inspection.disculpada else "en_curso"
    if int(getattr(inspection, "n_pendientes", 0) or 0) > 0:
        return "pendiente"
    if int(getattr(inspection, "n_diferencias", 0) or 0) > 0:
        return "solucionada"
    return "revisada"


class RandomInspectionAdminRevisionsAPIView(APIView):
    """Revisiones de una sucursal con sus diferencias juntas (no producto por
    producto): cuantos productos, cuantas diferencias y cuantas faltan verificar."""

    permission_classes = [IsAuthenticated]

    # pendientes / solucionadas: el historial (como Inconvenientes).
    FILTERS = ("pendientes", "solucionadas", "pendiente", "diferencias", "verificado", "faltantes", "en_curso", "todos")

    def get(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para consultar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )
        # Sin `sucursal_id` = todas las sucursales a las que tiene acceso.
        sucursal_id = _normalize_int(request.query_params.get("sucursal_id"), 0)
        allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
        if sucursal_id > 0 and allowed_branch_ids is not None and sucursal_id not in allowed_branch_ids:
            return Response(
                {"detail": "No tienes acceso a esta sucursal."},
                status=status.HTTP_403_FORBIDDEN,
            )
        estado = _normalize_text(request.query_params.get("estado")).lower() or "pendiente"
        if estado not in self.FILTERS:
            return Response(
                {"detail": f"El parametro `estado` debe ser uno de: {', '.join(self.FILTERS)}."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        page = max(1, _normalize_int(request.query_params.get("page"), 1))
        page_size = min(100, max(1, _normalize_int(request.query_params.get("page_size"), 20)))

        if sucursal_id > 0:
            in_branch = Q(items__sucursal_id=sucursal_id)
        elif allowed_branch_ids is not None:
            in_branch = Q(items__sucursal_id__in=sorted(allowed_branch_ids))
        else:
            in_branch = Q(items__sucursal_id__isnull=False)
        mismatch = in_branch & Q(items__estado_revision=InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE)
        queryset = (
            InspeccionAleatoriaDiaria.objects.filter(in_branch)
            .select_related("usuario", "division__bodega", "subdivision__division__bodega")
            .annotate(
                n_productos=Count("items", filter=in_branch, distinct=True),
                n_diferencias=Count("items", filter=mismatch, distinct=True),
                n_pendientes=Count(
                    "items",
                    filter=mismatch & Q(items__verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE),
                    distinct=True,
                ),
                n_faltantes=Count(
                    "items",
                    filter=in_branch
                    & Q(
                        items__verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.APROBADA,
                        items__cantidad_faltante__gt=F("items__faltante_recuperado"),
                    ),
                    distinct=True,
                ),
                ultima_actividad=Max("items__revisado_en", filter=in_branch),
            )
            .annotate(
                # Siempre primero las que tienen diferencias por verificar;
                # luego las que siguen en curso y al final las cerradas.
                orden_historial=Case(
                    When(n_pendientes__gt=0, then=Value(0)),
                    When(~Q(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA), then=Value(1)),
                    default=Value(2),
                    output_field=IntegerField(),
                ),
            )
            .distinct()
            .order_by("orden_historial", "-fecha_programada", "-id")
        )
        if estado == "pendientes":
            queryset = queryset.filter(orden_historial__in=(0, 1))
        elif estado == "solucionadas":
            queryset = queryset.filter(orden_historial=2)
        elif estado == "pendiente":
            queryset = queryset.filter(n_pendientes__gt=0)
        elif estado == "diferencias":
            queryset = queryset.filter(n_diferencias__gt=0)
        elif estado == "verificado":
            queryset = queryset.filter(n_diferencias__gt=0, n_pendientes=0)
        elif estado == "faltantes":
            queryset = queryset.filter(n_faltantes__gt=0)
        elif estado == "en_curso":
            queryset = queryset.exclude(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA).filter(disculpada=False)

        total_count = queryset.count()
        total_pages = max(1, ((total_count - 1) // page_size) + 1) if total_count else 1
        current_page = min(page, total_pages)
        offset = (current_page - 1) * page_size
        rows = list(queryset[offset : offset + page_size])
        return Response(
            {
                "results": [
                    {
                        "id": int(inspection.id),
                        "codigo": _normalize_text(inspection.codigo) or f"#{int(inspection.id)}",
                        "descripcion": _inspection_display_name(inspection),
                        "fecha_programada": inspection.fecha_programada.isoformat()
                        if inspection.fecha_programada
                        else "",
                        "completada_en": _parse_iso_timestamp(inspection.completada_en),
                        "ultima_actividad": _parse_iso_timestamp(inspection.ultima_actividad),
                        "estado": str(inspection.estado or ""),
                        "usuario_nombre": _format_user_display_name(inspection.usuario),
                        "productos": int(inspection.n_productos or 0),
                        "diferencias": int(inspection.n_diferencias or 0),
                        "pendientes": int(inspection.n_pendientes or 0),
                        "faltantes": int(inspection.n_faltantes or 0),
                        "verificadas": max(0, int(inspection.n_diferencias or 0) - int(inspection.n_pendientes or 0)),
                        "estado_revision": _revision_state_key(inspection),
                    }
                    for inspection in rows
                ],
                "count": int(total_count),
                "page": int(current_page),
                "page_size": int(page_size),
                "total_pages": int(total_pages),
                "sucursal_id": int(sucursal_id) if sucursal_id > 0 else None,
                "estado": estado,
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionAdminInProgressAPIView(APIView):
    """Todas las revisiones que estan en curso ahora (de todos los usuarios y
    sucursales a los que el administrador tiene acceso), para escoger cual abrir."""

    permission_classes = [IsAuthenticated]

    def get(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para consultar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )
        allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
        # Siguen en la lista las no enviadas y las ya enviadas que tienen
        # productos esperando que el administrador los verifique.
        por_verificar = InspeccionAleatoriaItem.objects.filter(
            inspeccion_id=OuterRef("pk"),
            estado_revision=InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE,
            verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE,
        )
        queryset = (
            InspeccionAleatoriaDiaria.objects.annotate(_por_verificar=Exists(por_verificar))
            .filter(
                Q(_por_verificar=True)
                | ~Q(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
            )
            .filter(disculpada=False)
        )
        if allowed_branch_ids is not None:
            queryset = queryset.filter(items__sucursal_id__in=sorted(allowed_branch_ids))
        inspections = list(
            queryset.select_related("usuario", "division__bodega", "subdivision__division__bodega")
            .annotate(n_productos=Count("items", distinct=True))
            .distinct()
            .order_by("-fecha_programada", "-id")[:200]
        )
        branch_names = {}
        if inspections:
            for inspection_id, branch_name in InspeccionAleatoriaItem.objects.filter(
                inspeccion_id__in=[inspection.id for inspection in inspections]
            ).values_list("inspeccion_id", "sucursal__nombre").distinct():
                if branch_name:
                    branch_names.setdefault(int(inspection_id), []).append(str(branch_name))
        # Numero de conteo de cada revision: 1 si cuenta por primera vez, 2 o 3
        # si es un reconteo (profundidad de la cadena de reconteos de sus items).
        conteo_numero = {}
        if inspections:
            parent_of = dict(
                InspeccionAleatoriaItem.objects.filter(
                    inspeccion_id__in=[inspection.id for inspection in inspections],
                    reconteo_de_id__isnull=False,
                ).values_list("id", "reconteo_de_id")
            )
            inspection_of = dict(
                InspeccionAleatoriaItem.objects.filter(
                    inspeccion_id__in=[inspection.id for inspection in inspections],
                    reconteo_de_id__isnull=False,
                ).values_list("id", "inspeccion_id")
            )
            for item_id, parent_id in parent_of.items():
                depth = 2
                current = parent_id
                while current is not None and depth < MAX_RANDOM_INSPECTION_COUNTS:
                    grand = (
                        InspeccionAleatoriaItem.objects.filter(pk=current)
                        .values_list("reconteo_de_id", flat=True)
                        .first()
                    )
                    if not grand:
                        break
                    depth += 1
                    current = grand
                inspection_id = inspection_of[item_id]
                conteo_numero[inspection_id] = max(conteo_numero.get(inspection_id, 1), depth)
        return Response(
            {
                "results": [
                    {
                        "id": int(inspection.id),
                        "conteo_numero": int(conteo_numero.get(int(inspection.id), 1)),
                        "conteo_max": MAX_RANDOM_INSPECTION_COUNTS,
                        "codigo": _normalize_text(inspection.codigo) or f"#{int(inspection.id)}",
                        "descripcion": _inspection_display_name(inspection),
                        "fecha_programada": inspection.fecha_programada.isoformat()
                        if inspection.fecha_programada
                        else "",
                        "usuario_nombre": _format_user_display_name(inspection.usuario),
                        "sucursales": sorted(set(branch_names.get(int(inspection.id), []))),
                        "productos": int(inspection.n_productos or 0),
                        "estado": str(inspection.estado or ""),
                        # completada = el conteo ya se ENVIO (llegar al resumen no
                        # cuenta); en_revision = contando ahora; sin_iniciar = nadie abrio.
                        "avance": (
                            "completada"
                            if inspection.estado == InspeccionAleatoriaDiaria.Estados.COMPLETADA
                            else "en_revision"
                            if inspection.borrador_version > 0 or inspection.borrador_paso_actual > 0
                            else "sin_iniciar"
                        ),
                    }
                    for inspection in inspections
                ],
                "count": len(inspections),
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionAdminPorEncontrarAPIView(APIView):
    """Lo que hay en TEMPORAL y todavia no se confirmo que SI va ahi ("por
    encontrar"). GET ?estado=por_encontrar (defecto) | temporal (confirmados).
    POST {sucursal_id, producto_id, confirmar: true|false} confirma que el
    producto va en TEMPORAL (sale de la lista) o lo devuelve a por encontrar."""

    permission_classes = [IsAuthenticated]

    def _forbidden(self):
        return Response(
            {"detail": "No tienes permiso para consultar inspecciones aleatorias."},
            status=status.HTTP_403_FORBIDDEN,
        )

    def get(self, request):
        if not _can_verify_random_inspection(request.user):
            return self._forbidden()
        estado = _normalize_text(request.query_params.get("estado")).lower() or "por_encontrar"
        allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
        rows = Inventario.objects.filter(
            cantidad__gt=0,
            subdivision__division__nombre__iexact="POR ENCONTRAR",
            subdivision__nombre__iexact="POR ENCONTRAR",
        ).select_related("producto", "subdivision__division__bodega__sucursal")
        if allowed_branch_ids is not None:
            rows = rows.filter(subdivision__division__bodega__sucursal_id__in=sorted(allowed_branch_ids))
        grouped = {}
        for row in rows:
            sucursal = row.subdivision.division.bodega.sucursal
            key = (int(sucursal.id), int(row.producto_id))
            entry = grouped.setdefault(
                key,
                {
                    "sucursal_id": int(sucursal.id),
                    "sucursal_nombre": str(sucursal.nombre or ""),
                    "producto_id": int(row.producto_id),
                    "producto_codigo": _normalize_text(row.producto.codigo),
                    "producto_nombre": _normalize_text(row.producto.nombre),
                    "cantidad": 0,
                    "referencias": [],
                    "en_temporal": 0,
                },
            )
            entry["cantidad"] += int(row.cantidad or 0)
            if str(row.subdivision.division.nombre or "").strip().upper() == "TEMPORAL":
                entry["en_temporal"] += int(row.cantidad or 0)
            if row.referencia and row.referencia not in entry["referencias"]:
                entry["referencias"].append(row.referencia)
        confirmed = set(
            TemporalConfirmado.objects.filter(
                sucursal_id__in={key[0] for key in grouped},
                producto_id__in={key[1] for key in grouped},
            ).values_list("sucursal_id", "producto_id")
        )
        wanted_confirmed = estado == "temporal"
        results = [entry for key, entry in grouped.items() if (key in confirmed) == wanted_confirmed]
        # Origen: si el revisor lo marco "No lo encontre" en algun conteo.
        not_found = set()
        revision_by_key = {}
        if results:
            items = (
                InspeccionAleatoriaItem.objects.filter(
                    sucursal_id__in={entry["sucursal_id"] for entry in results},
                    producto_id__in={entry["producto_id"] for entry in results},
                    no_encontrado=True,
                )
                .select_related("inspeccion")
                .order_by("id")
            )
            for item in items:
                key = (int(item.sucursal_id), int(item.producto_id))
                not_found.add(key)
                revision_by_key[key] = {
                    "codigo": _normalize_text(item.inspeccion.codigo),
                    "fecha": item.revisado_en.isoformat() if item.revisado_en else "",
                }
        for entry in results:
            key = (entry["sucursal_id"], entry["producto_id"])
            entry["origen"] = "no_encontrado"
            entry["revision_codigo"] = revision_by_key.get(key, {}).get("codigo", "")
            entry["revision_fecha"] = revision_by_key.get(key, {}).get("fecha", "")
        results.sort(key=lambda entry: (entry["sucursal_nombre"], entry["producto_codigo"]))
        return Response({"results": results, "count": len(results)}, status=status.HTTP_200_OK)

    def post(self, request):
        if not _can_verify_random_inspection(request.user):
            return self._forbidden()
        sucursal_id = _normalize_int(request.data.get("sucursal_id"), 0)
        producto_id = _normalize_int(request.data.get("producto_id"), 0)
        if sucursal_id <= 0 or producto_id <= 0:
            return Response(
                {"detail": "Debes enviar `sucursal_id` y `producto_id` validos."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
        if allowed_branch_ids is not None and sucursal_id not in allowed_branch_ids:
            return Response(
                {"detail": "No tienes acceso a esta sucursal."},
                status=status.HTTP_403_FORBIDDEN,
            )
        if _normalize_text(request.data.get("accion")).lower() == "ubicar":
            return self._ubicar(request, sucursal_id, producto_id)
        if _normalize_text(request.data.get("accion")).lower() == "perdido":
            return self._perdido(request, sucursal_id, producto_id)
        confirmar = request.data.get("confirmar")
        confirmar = True if confirmar is None else str(confirmar).strip().lower() in {"1", "true", "si", "yes"}
        if confirmar:
            TemporalConfirmado.objects.get_or_create(
                sucursal_id=sucursal_id,
                producto_id=producto_id,
                defaults={"confirmado_por": request.user},
            )
        else:
            TemporalConfirmado.objects.filter(sucursal_id=sucursal_id, producto_id=producto_id).delete()
        return Response({"ok": True, "confirmado": confirmar}, status=status.HTTP_200_OK)


    def _perdido(self, request, sucursal_id, producto_id):
        """El administrador da por perdido lo que esta en TEMPORAL: se descuenta
        del inventario (queda como baja) y el producto sale de esta lista."""
        from types import SimpleNamespace

        motivo = _normalize_text(request.data.get("motivo"))
        if not motivo:
            return Response(
                {"detail": "Escribe por que se da por perdido."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        with transaction.atomic():
            sub_ids = _por_encontrar_subdivision_ids(sucursal_id)
            available = 0
            if sub_ids:
                available = sum(
                    int(value or 0)
                    for value in Inventario.objects.select_for_update()
                    .filter(producto_id=producto_id, subdivision_id__in=sub_ids, cantidad__gt=0)
                    .values_list("cantidad", flat=True)
                )
            if available <= 0:
                return Response(
                    {"detail": "Este producto ya no tiene unidades por encontrar."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            removed = _take_from_temporal(
                SimpleNamespace(sucursal_id=sucursal_id, producto_id=producto_id), available
            )
            registrar_ajuste_inventario(
                producto_id=producto_id,
                sucursal_id=sucursal_id,
                diferencia=-int(removed),
                motivo=f"Por encontrar: dado por perdido. {motivo}",
                usuario=request.user,
            )
            TemporalConfirmado.objects.filter(sucursal_id=sucursal_id, producto_id=producto_id).delete()
            last_item = (
                InspeccionAleatoriaItem.objects.filter(sucursal_id=sucursal_id, producto_id=producto_id)
                .order_by("-id")
                .first()
            )
            if last_item is not None:
                _record_random_inspection_audit(
                    last_item,
                    request.user,
                    f"Por encontrar: {removed} u. dadas por perdidas (se descontaron de TEMPORAL). Motivo: {motivo}",
                    {"cantidad": int(removed), "perdido": True, "motivo": motivo},
                )
            drop_recounts_located_from_temporal(
                sucursal_id=sucursal_id, producto_ids=[producto_id], actor_user=request.user
            )
        return Response({"ok": True, "cantidad": int(removed)}, status=status.HTTP_200_OK)

    def _ubicar(self, request, sucursal_id, producto_id):
        """El administrador saca de TEMPORAL la cantidad que quiera y la pone
        en la ubicacion que elija (el total de la sucursal no cambia)."""
        from types import SimpleNamespace

        from inventario.por_ubicar import is_special_subdivision

        quantity = _normalize_int(request.data.get("cantidad"), 0)
        if quantity <= 0:
            return Response(
                {"detail": "Ingresa una cantidad mayor a 0."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        with transaction.atomic():
            target = (
                SubDivision.objects.select_related("division__bodega")
                .filter(
                    pk=_normalize_int(request.data.get("subdivision_id"), 0),
                    division__bodega__sucursal_id=sucursal_id,
                )
                .first()
            )
            if target is None:
                return Response(
                    {"detail": "Elige una ubicacion de esta sucursal."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if is_special_subdivision(target):
                return Response(
                    {"detail": "Elige una ubicacion definitiva (no TEMPORAL, POR ENCONTRAR ni POR UBICAR)."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            sub_ids = _por_encontrar_subdivision_ids(sucursal_id)
            available = 0
            if sub_ids:
                available = sum(
                    int(value or 0)
                    for value in Inventario.objects.select_for_update()
                    .filter(producto_id=producto_id, subdivision_id__in=sub_ids, cantidad__gt=0)
                    .values_list("cantidad", flat=True)
                )
            if quantity > available:
                return Response(
                    {"detail": f"En POR ENCONTRAR solo hay {available} unidad(es) de este producto."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            moved = _take_from_temporal(
                SimpleNamespace(sucursal_id=sucursal_id, producto_id=producto_id),
                quantity,
                target,
            )
            last_item = (
                InspeccionAleatoriaItem.objects.filter(sucursal_id=sucursal_id, producto_id=producto_id)
                .order_by("-id")
                .first()
            )
            if last_item is not None:
                _record_random_inspection_audit(
                    last_item,
                    request.user,
                    f"Por encontrar: {moved} u. salieron de TEMPORAL a {_subdivision_label(target)}.",
                    {"cantidad": int(moved), "subdivision_id": int(target.id)},
                )
            drop_recounts_located_from_temporal(
                sucursal_id=sucursal_id, producto_ids=[producto_id], actor_user=request.user
            )
        return Response({"ok": True, "cantidad": int(moved)}, status=status.HTTP_200_OK)


class RandomInspectionAdminItemsAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para consultar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )

        # Sin `sucursal_id` = todas las sucursales a las que tiene acceso.
        sucursal_id = _normalize_int(request.query_params.get("sucursal_id"), 0)

        estado = _normalize_text(request.query_params.get("estado")).lower() or "pendiente"
        page = _normalize_int(request.query_params.get("page"), 1)
        if page <= 0:
            page = 1
        page_size = _normalize_int(request.query_params.get("page_size"), 20)
        if page_size <= 0:
            page_size = 20
        page_size = min(page_size, 500 if _normalize_int(request.query_params.get("inspeccion_id"), 0) > 0 else 100)

        allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
        if sucursal_id > 0 and allowed_branch_ids is not None and sucursal_id not in allowed_branch_ids:
            return Response(
                {"detail": "No tienes acceso a esta sucursal."},
                status=status.HTTP_403_FORBIDDEN,
            )

        queryset = (
            InspeccionAleatoriaItem.objects.select_related(
                "inspeccion",
                "inspeccion__usuario",
                "inspeccion__division__bodega",
                "inspeccion__subdivision__division__bodega",
                "sucursal",
                "producto",
                "verificado_por",
            )
            .order_by("-updated_at", "-revisado_en", "-id")
        )
        if sucursal_id > 0:
            queryset = queryset.filter(sucursal_id=sucursal_id)
        elif allowed_branch_ids is not None:
            queryset = queryset.filter(sucursal_id__in=sorted(allowed_branch_ids))
        # Solo los productos de una revision (pantalla de Diferencias).
        inspeccion_id = _normalize_int(request.query_params.get("inspeccion_id"), 0)
        if inspeccion_id > 0:
            queryset = queryset.filter(inspeccion_id=inspeccion_id).order_by("id")

        if estado == "pendiente":
            queryset = queryset.filter(
                estado_revision=InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE,
                verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE,
            )
        elif estado == "verificado":
            queryset = queryset.filter(
                estado_revision=InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE,
            ).exclude(
                verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.PENDIENTE
            )
        elif estado == "diferencias":
            queryset = queryset.filter(
                estado_revision=InspeccionAleatoriaItem.EstadosRevision.NO_COINCIDE
            )
        elif estado == "faltantes":
            # Faltantes aprobados que siguen abiertos, del mas antiguo al mas nuevo.
            queryset = queryset.filter(
                verificacion_estado=InspeccionAleatoriaItem.EstadosVerificacion.APROBADA,
                cantidad_faltante__gt=F("faltante_recuperado"),
            ).order_by("verificado_en", "id")
        elif estado != "todos":
            return Response(
                {
                    "detail": (
                        "El parametro `estado` debe ser uno de: pendiente, verificado, diferencias, faltantes, todos."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        total_count = queryset.count()
        total_pages = (
            max(1, ((total_count - 1) // page_size) + 1) if total_count > 0 else 1
        )
        current_page = min(page, total_pages)
        offset = (current_page - 1) * page_size
        rows = list(queryset[offset : offset + page_size])
        subdivision_labels = _random_inspection_subdivision_labels(rows)
        serialized = [
            _serialize_random_inspection_admin_item(item, subdivision_labels) for item in rows
        ]

        return Response(
            {
                "results": serialized,
                "count": int(total_count),
                "page": int(current_page),
                "page_size": int(page_size),
                "total_pages": int(total_pages),
                "sucursal_id": int(sucursal_id),
                "estado": estado,
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionConfigAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para consultar esta configuracion."},
                status=status.HTTP_403_FORBIDDEN,
            )
        config = InspeccionAleatoriaConfiguracion.get_global()
        sys_config = ConfiguracionSistema.get_solo()
        hora = config.hora_recordatorio
        return Response(
            {
                "hora_recordatorio": hora.strftime("%H:%M") if hora else "",
                "cantidad_productos": int(sys_config.random_inspection_items_per_day),
                "inspeccion_automatica": bool(config.inspeccion_automatica),
                "umbral_aviso_diferencia": int(config.umbral_aviso_diferencia or 0),
                "umbral_aviso_porcentaje": int(getattr(config, "umbral_aviso_porcentaje", 0) or 0),
            },
            status=status.HTTP_200_OK,
        )

    def patch(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para actualizar esta configuracion."},
                status=status.HTTP_403_FORBIDDEN,
            )
        with transaction.atomic():
            config = InspeccionAleatoriaConfiguracion.get_global(for_update=True)
            hora_raw = _normalize_text(request.data.get("hora_recordatorio", ""))
            if not hora_raw:
                return Response(
                    {"detail": "La hora de envio del recordatorio es requerida."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            parts = hora_raw.split(":")
            try:
                hour = int(parts[0])
                minute = int(parts[1]) if len(parts) > 1 else 0
                if not (0 <= hour <= 23 and 0 <= minute <= 59):
                    raise ValueError()
                config.hora_recordatorio = dt_time(hour, minute)
            except (ValueError, IndexError):
                return Response(
                    {"detail": "Formato de hora invalido. Usa HH:MM."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            update_fields = ["hora_recordatorio", "updated_at"]
            if "inspeccion_automatica" in request.data:
                config.inspeccion_automatica = bool(request.data.get("inspeccion_automatica"))
                update_fields.append("inspeccion_automatica")
            if request.data.get("umbral_aviso_diferencia") not in (None, ""):
                umbral = _normalize_int(request.data.get("umbral_aviso_diferencia"), -1)
                if umbral < 0 or umbral > 100000:
                    return Response(
                        {"detail": "El aviso de diferencia debe ser 0 (sin aviso) o un numero de unidades."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                config.umbral_aviso_diferencia = umbral
                update_fields.append("umbral_aviso_diferencia")
            if request.data.get("umbral_aviso_porcentaje") not in (None, ""):
                porcentaje = _normalize_int(request.data.get("umbral_aviso_porcentaje"), -1)
                if porcentaje < 0 or porcentaje > 1000:
                    return Response(
                        {"detail": "El porcentaje del aviso debe ser 0 (solo unidades) o un numero entre 1 y 1000."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                config.umbral_aviso_porcentaje = porcentaje
                update_fields.append("umbral_aviso_porcentaje")
            config.save(update_fields=update_fields)

            cantidad_raw = request.data.get("cantidad_productos")
            if cantidad_raw not in (None, ""):
                cantidad = _normalize_int(cantidad_raw, 0)
                if cantidad < 1 or cantidad > 200:
                    return Response(
                        {"detail": "La cantidad de productos debe estar entre 1 y 200."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                sys_config = ConfiguracionSistema.get_solo()
                sys_config.random_inspection_items_per_day = cantidad
                sys_config.save(update_fields=["random_inspection_items_per_day"])
            else:
                sys_config = ConfiguracionSistema.get_solo()

        hora = config.hora_recordatorio
        return Response(
            {
                "hora_recordatorio": hora.strftime("%H:%M") if hora else "",
                "cantidad_productos": int(sys_config.random_inspection_items_per_day),
                "inspeccion_automatica": bool(config.inspeccion_automatica),
                "umbral_aviso_diferencia": int(config.umbral_aviso_diferencia or 0),
                "umbral_aviso_porcentaje": int(getattr(config, "umbral_aviso_porcentaje", 0) or 0),
            },
            status=status.HTTP_200_OK,
        )


def _parse_reminder_time(raw_value):
    """Valida "HH:MM" para el recordatorio de hoy.

    Si la hora ya paso (por ejemplo, se eligio la hora actual y el reloj
    avanzo un minuto antes de enviar, o el reloj del navegador va un poco
    atrasado), no se rechaza: se envia igual con la hora actual.

    Devuelve (time_str, error_detail): si error_detail no es None, time_str
    queda en "" y el detail ya esta listo para responder un 400.
    """
    hora_raw = _normalize_text(raw_value)
    if not hora_raw:
        return "", "Debes especificar la hora del recordatorio."

    parts = hora_raw.split(":")
    try:
        h = int(parts[0])
        m = int(parts[1]) if len(parts) > 1 else 0
        if not (0 <= h <= 23 and 0 <= m <= 59):
            raise ValueError()
    except (ValueError, IndexError):
        return "", "Formato de hora invalido. Usa HH:MM."

    now = timezone.localtime().time()
    if (h, m) < (now.hour, now.minute):
        h, m = now.hour, now.minute

    return f"{h:02d}:{m:02d}", None


class RandomInspectionSendNowAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta accion."},
                status=status.HTTP_403_FORBIDDEN,
            )

        # Parse cantidad_productos
        cantidad_raw = request.data.get("cantidad_productos")
        cantidad = _normalize_int(cantidad_raw, 0)
        if cantidad <= 0:
            cantidad = _resolve_random_inspection_items_per_day()
        cantidad = max(RANDOM_INSPECTION_MIN_ITEMS_PER_DAY, min(RANDOM_INSPECTION_MAX_ITEMS_PER_DAY, cantidad))

        # Parse hora_recordatorio (solo para hoy)
        time_str, time_error = _parse_reminder_time(request.data.get("hora_recordatorio", ""))
        if time_error:
            return Response({"detail": time_error}, status=status.HTTP_400_BAD_REQUEST)

        usuario_ids_raw = request.data.get("usuario_ids")
        if usuario_ids_raw is not None:
            try:
                usuario_ids = [int(uid) for uid in usuario_ids_raw]
            except (TypeError, ValueError):
                return Response(
                    {"detail": "usuario_ids debe ser una lista de IDs de usuario."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            if not usuario_ids:
                return Response(
                    {"detail": "Debes seleccionar al menos un revisor."},
                    status=status.HTTP_400_BAD_REQUEST,
                )
        else:
            usuario_ids = None

        enabled_prefs = UsuarioPreferencia.objects.filter(
            inspeccion_aleatoria=True,
            usuario__is_active=True,
            copia_de__isnull=True,
        ).select_related("usuario")

        if usuario_ids is not None:
            enabled_prefs = enabled_prefs.filter(usuario_id__in=usuario_ids)

        dispatched = []
        scheduled_date = timezone.localdate()

        with transaction.atomic():
            store = ReminderState.get_global(for_update=True)

            # Sin repetir productos: ni dentro de este envio ni con lo que ya
            # se asigno hoy (la inspeccion automatica u otros envios).
            used_keys = _get_random_inspection_keys_assigned_on(scheduled_date)

            for pref in enabled_prefs:
                user = pref.usuario
                # Mismo criterio que la inspeccion automatica: lista vacia con
                # la inspeccion habilitada = todas las sucursales permitidas.
                branch_ids = sorted(_get_random_inspection_branch_ids_for_user(user))

                for branch_id in branch_ids:
                    inspection = (
                        InspeccionAleatoriaDiaria.objects.select_for_update()
                        .filter(
                            usuario=user,
                            sucursal_id=branch_id,
                            es_por_division=False,
                            es_por_lista=False,
                            fecha_programada=scheduled_date,
                        )
                        .first()
                    )

                    if inspection is not None:
                        # Ya tiene la de hoy para esta sucursal: solo se le
                        # vuelve a avisar (no se le agregan productos).
                        branch_nombre = (
                            InspeccionAleatoriaItem.objects.filter(inspeccion=inspection)
                            .values_list("sucursal__nombre", flat=True)
                            .first()
                        ) or f"Sucursal {branch_id}"
                        product_count = inspection.items.count()
                    else:
                        all_candidates = _collect_branch_inspection_candidates(branch_id)
                        selected = _select_random_inspection_candidates(
                            user,
                            scheduled_date,
                            all_candidates,
                            items_per_day=cantidad,
                            excluded_keys=used_keys,
                        )
                        if not selected:
                            continue

                        for item in selected:
                            used_keys.add((item["sucursal_id"], item["producto_id"]))

                        branch_nombre = selected[0].get("sucursal_nombre") or f"Sucursal {branch_id}"
                        coverage = _calculate_random_inspection_coverage(
                            user, _stocked_candidate_keys(all_candidates)
                        )

                        inspection = InspeccionAleatoriaDiaria.objects.create(
                            usuario=user,
                            sucursal_id=branch_id,
                            fecha_programada=scheduled_date,
                            estado=InspeccionAleatoriaDiaria.Estados.PENDIENTE,
                            total_items=len(selected),
                            cobertura_porcentaje=coverage,
                        )

                        InspeccionAleatoriaItem.objects.bulk_create([
                            _build_random_inspection_item(inspection, item, sucursal_id=branch_id)
                            for item in selected
                        ])
                        product_count = len(selected)

                    _upsert_random_inspection_reminder(
                        store,
                        inspection,
                        user,
                        branch_nombre=branch_nombre,
                        time_str=time_str,
                    )

                    dispatched.append({
                        "usuario_id": int(user.id),
                        "nombre": _format_user_display_name(user),
                        "sucursal_id": branch_id,
                        "sucursal_nombre": branch_nombre,
                        "inspeccion_id": int(inspection.id),
                        "productos": product_count,
                    })

            _upsert_random_inspection_admin_summary_reminder(
                store, scheduled_date, time_str=time_str, override_time=True
            )
            store.save()

        return Response(
            {
                "dispatched": dispatched,
                "count": len(dispatched),
            },
            status=status.HTTP_200_OK,
        )


class RandomInspectionSendDivisionAPIView(APIView):
    """Envia a un revisor puntual una inspeccion que cubre TODOS los
    productos de una division especifica de una bodega, en vez de la
    muestra aleatoria diaria. Opcionalmente (`subdivision_id`) se limita a
    una sola subdivision de esa division."""

    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta accion."},
                status=status.HTTP_403_FORBIDDEN,
            )

        division_id = _normalize_int(request.data.get("division_id"), 0)
        subdivision_id = _normalize_int(request.data.get("subdivision_id"), 0) or None
        usuario_id = _normalize_int(request.data.get("usuario_id"), 0)
        if division_id <= 0 or usuario_id <= 0:
            return Response(
                {"detail": "Debes seleccionar una division y un revisor."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        time_str, time_error = _parse_reminder_time(request.data.get("hora_recordatorio", ""))
        if time_error:
            return Response({"detail": time_error}, status=status.HTTP_400_BAD_REQUEST)

        division = (
            Division.objects.select_related("bodega", "bodega__sucursal")
            .filter(id=division_id)
            .first()
        )
        if division is None:
            return Response({"detail": "La division no existe."}, status=status.HTTP_404_NOT_FOUND)

        subdivision = None
        if subdivision_id is not None:
            subdivision = SubDivision.objects.filter(id=subdivision_id, division_id=division_id).first()
            if subdivision is None:
                return Response(
                    {"detail": "La subdivision no existe o no pertenece a esa division."},
                    status=status.HTTP_404_NOT_FOUND,
                )
        scope_label = f"{division.nombre} / {subdivision.nombre}" if subdivision else division.nombre
        scope_word = "subdivision" if subdivision else "division"

        sucursal_id = division.bodega.sucursal_id
        sucursal_nombre = division.bodega.sucursal.nombre

        user_model = get_user_model()
        user = user_model.objects.filter(id=usuario_id, is_active=True).first()
        if user is None:
            return Response(
                {"detail": "El usuario no existe o esta inactivo."},
                status=status.HTTP_404_NOT_FOUND,
            )

        pref = UsuarioPreferencia.objects.filter(usuario_id=usuario_id).first()
        if pref is None or not pref.inspeccion_aleatoria:
            return Response(
                {"detail": "Este usuario no tiene habilitada la inspeccion aleatoria."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Mismo criterio que la inspeccion automatica y "enviar ahora": lista
        # vacia con la inspeccion habilitada = todas las sucursales permitidas.
        if sucursal_id not in _get_random_inspection_branch_ids_for_user(user):
            return Response(
                {"detail": "Este usuario no esta asignado a la sucursal de esa division."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        candidates = _collect_division_inspection_candidates(division_id, subdivision_id)
        if not candidates:
            return Response(
                {"detail": f"Esta {scope_word} no tiene inventario disponible para revisar."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        scheduled_date = timezone.localdate()

        with transaction.atomic():
            store = ReminderState.get_global(for_update=True)

            # Registro propio por division: antes se sumaba a la inspeccion de
            # la sucursal y, si esa ya estaba completada, los productos nuevos
            # quedaban pendientes para siempre (responder daba 409).
            scope_filter = (
                {"subdivision_id": subdivision_id, "es_por_subdivision": True}
                if subdivision is not None
                else {"division_id": division_id, "es_por_subdivision": False}
            )
            inspection = (
                InspeccionAleatoriaDiaria.objects.select_for_update()
                .filter(
                    usuario=user,
                    es_por_division=True,
                    fecha_programada=scheduled_date,
                    **scope_filter,
                )
                .first()
            )
            # Revision compartida: la misma division/fila mandada a otra persona
            # hoy y aun pendiente -> se suma a esa (cuentan juntos, en tiempo
            # real) en vez de crear otra y contar dos veces lo mismo.
            if inspection is None or not _is_random_inspection_pending(inspection):
                shared = (
                    InspeccionAleatoriaDiaria.objects.select_for_update()
                    .filter(es_por_division=True, fecha_programada=scheduled_date, **scope_filter)
                    .exclude(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
                    .exclude(usuario=user)
                    .order_by("id")
                    .first()
                )
                if shared is not None:
                    already = shared.colaboradores.filter(pk=user.pk).exists()
                    if not already:
                        shared.colaboradores.add(user)
                        shared.borrador_version = int(shared.borrador_version or 0) + 1
                        shared.save(update_fields=["borrador_version", "updated_at"])
                    for participant in [shared.usuario, *shared.colaboradores.all()]:
                        _upsert_random_inspection_reminder(
                            store,
                            shared,
                            participant,
                            branch_nombre=f"{scope_label} - {sucursal_nombre}",
                            time_str=time_str,
                        )
                    store.save()
                    return Response(
                        {
                            "usuario_id": int(user.id),
                            "nombre": _format_user_display_name(user),
                            "sucursal_id": sucursal_id,
                            "sucursal_nombre": sucursal_nombre,
                            "division_id": int(division.id),
                            "division_nombre": division.nombre,
                            "subdivision_id": int(subdivision.id) if subdivision else None,
                            "subdivision_nombre": subdivision.nombre if subdivision else "",
                            "inspeccion_id": int(shared.id),
                            "productos": shared.items.count(),
                            "compartida_con": _format_user_display_name(shared.usuario),
                            "ya_enviada": already,
                        },
                        status=status.HTTP_200_OK,
                    )

            if inspection is not None and not _is_random_inspection_pending(inspection):
                return Response(
                    {
                        "detail": f"Este usuario ya completo hoy la revision de esta {scope_word}.",
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )

            existing_producto_ids = set()
            if inspection is not None:
                existing_producto_ids = set(inspection.items.values_list("producto_id", flat=True))

            new_items = [c for c in candidates if c["producto_id"] not in existing_producto_ids]
            if not new_items:
                # Reenvio de la misma division (doble click, otro dispositivo o
                # reintento): no se duplica y se responde como exito, igual que
                # enviar-lista. Antes era un 400 que el admin leia como falla.
                return Response(
                    {
                        "usuario_id": int(user.id),
                        "nombre": _format_user_display_name(user),
                        "sucursal_id": sucursal_id,
                        "sucursal_nombre": sucursal_nombre,
                        "division_id": int(division.id),
                        "division_nombre": division.nombre,
                        "subdivision_id": int(subdivision.id) if subdivision else None,
                        "subdivision_nombre": subdivision.nombre if subdivision else "",
                        "inspeccion_id": int(inspection.id),
                        "productos": len(existing_producto_ids),
                        "ya_enviada": True,
                    },
                    status=status.HTTP_200_OK,
                )

            if inspection is None:
                coverage = _calculate_random_inspection_coverage(
                    user,
                    _stocked_candidate_keys(_collect_branch_inspection_candidates(sucursal_id)),
                )

                inspection = InspeccionAleatoriaDiaria.objects.create(
                    usuario=user,
                    sucursal_id=sucursal_id,
                    division=division,
                    es_por_division=True,
                    subdivision=subdivision,
                    es_por_subdivision=subdivision is not None,
                    cuenta_toda_la_sucursal=True,
                    fecha_programada=scheduled_date,
                    estado=InspeccionAleatoriaDiaria.Estados.PENDIENTE,
                    total_items=len(new_items),
                    cobertura_porcentaje=coverage,
                )
            else:
                inspection.total_items = inspection.total_items + len(new_items)
                # Sube la version: si el revisor la tiene abierta, su pantalla
                # trae los productos nuevos (si no, al enviar le faltaban).
                inspection.borrador_version = int(inspection.borrador_version or 0) + 1
                inspection.save(update_fields=["total_items", "borrador_version", "updated_at"])

            # Los items se muestran por id: se crean ya en el orden de la percha.
            new_items = _sort_candidates_by_location(
                new_items, division_id=division_id, subdivision_id=subdivision_id
            )
            InspeccionAleatoriaItem.objects.bulk_create(
                [
                    _build_random_inspection_item(inspection, item, sucursal_id=sucursal_id)
                    for item in new_items
                ],
                ignore_conflicts=True,
            )

            _upsert_random_inspection_reminder(
                store,
                inspection,
                user,
                branch_nombre=f"{scope_label} - {sucursal_nombre}",
                time_str=time_str,
            )
            _upsert_random_inspection_admin_summary_reminder(
                store, scheduled_date, time_str=time_str, override_time=True
            )
            store.save()

        return Response(
            {
                "usuario_id": int(user.id),
                "nombre": _format_user_display_name(user),
                "sucursal_id": sucursal_id,
                "sucursal_nombre": sucursal_nombre,
                "division_id": int(division.id),
                "division_nombre": division.nombre,
                "subdivision_id": int(subdivision.id) if subdivision else None,
                "subdivision_nombre": subdivision.nombre if subdivision else "",
                "inspeccion_id": int(inspection.id),
                "productos": len(new_items),
            },
            status=status.HTTP_200_OK,
        )


RANDOM_INSPECTION_LIST_MAX_ITEMS = 200


class RandomInspectionSendListAPIView(APIView):
    """Envia a un revisor una inspeccion con una lista de productos elegida
    por el admin (por id o por codigo), en vez de la muestra aleatoria.

    Es un registro aparte (es_por_lista): se pueden mandar varias listas el
    mismo dia y no reemplaza a la inspeccion aleatoria automatica.
    """

    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para ejecutar esta accion."},
                status=status.HTTP_403_FORBIDDEN,
            )

        sucursal_id = _normalize_int(request.data.get("sucursal_id"), 0)
        usuario_id = _normalize_int(request.data.get("usuario_id"), 0)
        if sucursal_id <= 0 or usuario_id <= 0:
            return Response(
                {"detail": "Debes seleccionar una sucursal y un revisor."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        time_str, time_error = _parse_reminder_time(request.data.get("hora_recordatorio", ""))
        if time_error:
            return Response({"detail": time_error}, status=status.HTTP_400_BAD_REQUEST)

        raw_ids = request.data.get("producto_ids") or []
        raw_codes = request.data.get("codigos") or []
        if not isinstance(raw_ids, list) or not isinstance(raw_codes, list):
            return Response(
                {"detail": "Los productos y los codigos deben enviarse como listas."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        from inventario.models import Sucursal  # Import tardio para evitar ciclos
        from productos.models import Producto

        sucursal = Sucursal.objects.filter(pk=sucursal_id).first()
        if sucursal is None:
            return Response({"detail": "La sucursal no existe."}, status=status.HTTP_404_NOT_FOUND)

        user = get_user_model().objects.filter(id=usuario_id, is_active=True).first()
        if user is None:
            return Response(
                {"detail": "El usuario no existe o esta inactivo."},
                status=status.HTTP_404_NOT_FOUND,
            )

        pref = UsuarioPreferencia.objects.filter(usuario_id=usuario_id).first()
        if pref is None or not pref.inspeccion_aleatoria:
            return Response(
                {"detail": "Este usuario no tiene habilitada la inspeccion aleatoria."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if sucursal_id not in _get_random_inspection_branch_ids_for_user(user):
            return Response(
                {"detail": "Este usuario no esta asignado a esa sucursal."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Columnas (divisiones) de origen cuando se manda desde el mapa: se
        # guardan para que la revision siga a esas columnas mientras esta pendiente.
        raw_columns = request.data.get("division_ids")
        columnas_origen = sorted({
            value
            for value in (
                _normalize_int(raw, 0)
                for raw in (raw_columns if isinstance(raw_columns, list) else [])
            )
            if value > 0
        })
        if columnas_origen:
            columnas_origen = sorted(
                int(pk)
                for pk in Division.objects.filter(
                    pk__in=columnas_origen, bodega__sucursal_id=sucursal_id
                ).values_list("id", flat=True)
            )

        product_ids = []
        for raw_id in raw_ids:
            product_id = _normalize_int(raw_id, 0)
            if product_id > 0 and product_id not in product_ids:
                product_ids.append(product_id)
        found_by_id = set(
            Producto.objects.filter(pk__in=product_ids).values_list("id", flat=True)
        )
        product_ids = [product_id for product_id in product_ids if product_id in found_by_id]

        # Codigos pegados por el admin: coincidencia exacta sin distinguir
        # mayusculas, y se informan los que no existen en el catalogo.
        codes = []
        seen_codes = set()
        for raw_code in raw_codes:
            code = _normalize_text(raw_code)
            if code and code.upper() not in seen_codes:
                seen_codes.add(code.upper())
                codes.append(code)
        not_found_codes = []
        if codes:
            code_filter = Q()
            for code in codes:
                code_filter |= Q(codigo__iexact=code)
            by_code = {
                str(codigo).upper(): product_id
                for product_id, codigo in Producto.objects.filter(code_filter).values_list("id", "codigo")
            }
            for code in codes:
                product_id = by_code.get(code.upper())
                if product_id is None:
                    not_found_codes.append(code)
                elif product_id not in product_ids:
                    product_ids.append(product_id)

        if not product_ids:
            return Response(
                {
                    "detail": "No hay productos validos en la lista.",
                    "codigos_no_encontrados": not_found_codes,
                },
                status=status.HTTP_400_BAD_REQUEST,
            )
        if len(product_ids) > RANDOM_INSPECTION_LIST_MAX_ITEMS:
            return Response(
                {
                    "detail": (
                        f"La lista no puede tener mas de {RANDOM_INSPECTION_LIST_MAX_ITEMS} productos."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        stock_rows = (
            Inventario.objects.filter(
                producto_id__in=product_ids,
                subdivision__division__bodega__sucursal_id=sucursal_id,
            )
            .values("producto_id")
            .annotate(total=Sum("cantidad"))
        )
        stock_by_product = {
            int(row["producto_id"]): max(0, _normalize_int(row.get("total"), 0))
            for row in stock_rows
        }
        # Lo que esta en 0 nunca se manda a contar, tampoco en una lista a mano.
        zero_ids = [pid for pid in product_ids if stock_by_product.get(pid, 0) <= 0]
        zero_codes = []
        if zero_ids:
            zero_codes = list(
                Producto.objects.filter(pk__in=zero_ids).order_by("codigo").values_list("codigo", flat=True)
            )
            product_ids = [pid for pid in product_ids if pid not in set(zero_ids)]
            if not product_ids:
                return Response(
                    {
                        "detail": "Todos los productos de la lista estan en 0 en esta sucursal: lo que esta en 0 no se manda a contar.",
                        "codigos_en_cero": zero_codes,
                        "codigos_no_encontrados": not_found_codes,
                    },
                    status=status.HTTP_400_BAD_REQUEST,
                )
        scheduled_date = timezone.localdate()

        with transaction.atomic():
            store = ReminderState.get_global(for_update=True)

            # La misma lista repetida (doble click o reintento) para el mismo
            # revisor y aun pendiente: se devuelve la que ya existe en vez de
            # crear otra igual. El bloqueo del ReminderState de arriba hace que
            # dos envios a la vez pasen de a uno por aqui.
            requested_ids = set(product_ids)
            for existing in (
                InspeccionAleatoriaDiaria.objects.filter(
                    usuario=user,
                    sucursal_id=sucursal_id,
                    es_por_lista=True,
                    fecha_programada=scheduled_date,
                )
                .exclude(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
                .prefetch_related("items")
            ):
                if {int(item.producto_id) for item in existing.items.all()} == requested_ids:
                    return Response(
                        {
                            "usuario_id": int(user.id),
                            "nombre": _format_user_display_name(user),
                            "sucursal_id": sucursal_id,
                            "sucursal_nombre": sucursal.nombre,
                            "inspeccion_id": int(existing.id),
                            "productos": len(product_ids),
                            "codigos_no_encontrados": not_found_codes,
                            "codigos_en_cero": zero_codes,
                            "ya_enviada": True,
                        },
                        status=status.HTTP_200_OK,
                    )

            # Revision compartida: la misma lista ya mandada hoy a otra persona y
            # aun pendiente -> se suma a esa en vez de crear otra igual.
            for shared in (
                InspeccionAleatoriaDiaria.objects.select_for_update()
                .filter(sucursal_id=sucursal_id, es_por_lista=True, fecha_programada=scheduled_date)
                .exclude(estado=InspeccionAleatoriaDiaria.Estados.COMPLETADA)
                .exclude(usuario=user)
                .order_by("id")
                .prefetch_related("items")
            ):
                if {int(item.producto_id) for item in shared.items.all()} != requested_ids:
                    continue
                already = shared.colaboradores.filter(pk=user.pk).exists()
                if not already:
                    shared.colaboradores.add(user)
                    shared.borrador_version = int(shared.borrador_version or 0) + 1
                    shared.save(update_fields=["borrador_version", "updated_at"])
                for participant in [shared.usuario, *shared.colaboradores.all()]:
                    _upsert_random_inspection_reminder(
                        store,
                        shared,
                        participant,
                        branch_nombre=f"{sucursal.nombre} (lista especifica)",
                        time_str=time_str,
                    )
                store.save()
                return Response(
                    {
                        "usuario_id": int(user.id),
                        "nombre": _format_user_display_name(user),
                        "sucursal_id": sucursal_id,
                        "sucursal_nombre": sucursal.nombre,
                        "inspeccion_id": int(shared.id),
                        "productos": len(product_ids),
                        "codigos_no_encontrados": not_found_codes,
                            "codigos_en_cero": zero_codes,
                        "compartida_con": _format_user_display_name(shared.usuario),
                        "ya_enviada": already,
                    },
                    status=status.HTTP_200_OK,
                )

            coverage = _calculate_random_inspection_coverage(
                user,
                _stocked_candidate_keys(_collect_branch_inspection_candidates(sucursal_id)),
            )
            columnas_excluidos = None
            if columnas_origen:
                en_columnas = {
                    int(pid)
                    for pid in Inventario.objects.filter(
                        subdivision__division_id__in=columnas_origen, cantidad__gt=0
                    ).values_list("producto_id", flat=True)
                }
                columnas_excluidos = sorted(en_columnas - {int(pid) for pid in product_ids})
            inspection = InspeccionAleatoriaDiaria.objects.create(
                usuario=user,
                sucursal_id=sucursal_id,
                es_por_lista=True,
                columnas_origen=columnas_origen or None,
                columnas_excluidos=columnas_excluidos,
                fecha_programada=scheduled_date,
                estado=InspeccionAleatoriaDiaria.Estados.PENDIENTE,
                total_items=len(product_ids),
                cobertura_porcentaje=coverage,
            )
            InspeccionAleatoriaItem.objects.bulk_create(
                [
                    _build_random_inspection_item(
                        inspection,
                        {
                            "producto_id": product_id,
                            "cantidad_esperada": stock_by_product.get(product_id, 0),
                        },
                        sucursal_id=sucursal_id,
                    )
                    for product_id in product_ids
                ]
            )

            _upsert_random_inspection_reminder(
                store,
                inspection,
                user,
                branch_nombre=f"{sucursal.nombre} (lista especifica)",
                time_str=time_str,
            )
            _upsert_random_inspection_admin_summary_reminder(
                store, scheduled_date, time_str=time_str, override_time=True
            )
            store.save()

        return Response(
            {
                "usuario_id": int(user.id),
                "nombre": _format_user_display_name(user),
                "sucursal_id": sucursal_id,
                "sucursal_nombre": sucursal.nombre,
                "inspeccion_id": int(inspection.id),
                "productos": len(product_ids),
                "codigos_no_encontrados": not_found_codes,
                "codigos_en_cero": zero_codes,
            },
            status=status.HTTP_200_OK,
        )


# --- "No lo encontre" en una ubicacion con 0 -------------------------------
# Si no lo encontraron y la ubicacion tenia stock, las unidades pasan a
# TEMPORAL (ver _not_found_to_temporal_on_count). Si la ubicacion ya estaba en
# 0 no hay nada que mover: administracion decide si esa ubicacion se mantiene
# asignada al producto o se quita.

def _not_found_zero_rows(item):
    """Filas de inventario en 0 de las ubicaciones donde no lo encontraron."""
    entries = [
        entry for entry in (item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else [])
        if isinstance(entry, dict)
    ]
    flagged = {
        _normalize_int(entry.get("subdivision_id"), 0)
        for entry in entries
        if entry.get("no_encontrado") and not _normalize_int(entry.get("a_temporal"), 0)
    }
    flagged.discard(0)
    if not flagged and not item.no_encontrado:
        return Inventario.objects.none()
    rows = Inventario.objects.filter(
        producto_id=int(item.producto_id),
        subdivision__division__bodega__sucursal_id=int(item.sucursal_id),
        cantidad__lte=0,
    )
    if flagged:
        rows = rows.filter(subdivision_id__in=flagged)
    else:
        division_id = _inspection_division_scope(item.inspeccion)
        subdivision_id = _inspection_subdivision_scope(item.inspeccion)
        if division_id is not None:
            rows = rows.filter(subdivision__division_id=int(division_id))
        if subdivision_id is not None:
            rows = rows.filter(subdivision_id=int(subdivision_id))
    special_ids = _por_encontrar_subdivision_ids(item.sucursal_id)
    if special_ids:
        rows = rows.exclude(subdivision_id__in=special_ids)
    return rows.select_related("subdivision__division__bodega").order_by("id")


def _not_found_zero_candidates(sucursal_ids=None):
    """Productos (uno por sucursal, el conteo mas reciente) que no encontraron
    en una ubicacion con 0 y todavia no tienen decision."""
    queryset = (
        InspeccionAleatoriaItem.objects.filter(revisado_en__isnull=False, ubicacion_cero_decision="")
        # Si administracion ya resolvio la diferencia (aprobada/rechazada), la
        # ubicacion se queda como esta: no se vuelve a preguntar.
        .exclude(verificacion_estado__in=["aprobada", "rechazada"])
        .select_related("inspeccion", "sucursal", "producto")
        .order_by("-revisado_en", "-id")
    )
    if sucursal_ids is not None:
        queryset = queryset.filter(sucursal_id__in=list(sucursal_ids))
    seen = set()
    result = []
    for item in queryset.iterator():
        entries = item.conteo_ubicaciones if isinstance(item.conteo_ubicaciones, list) else []
        if not item.no_encontrado and not any(
            isinstance(entry, dict) and entry.get("no_encontrado") for entry in entries
        ):
            continue
        key = (int(item.sucursal_id), int(item.producto_id))
        if key in seen:
            continue
        rows = list(_not_found_zero_rows(item))
        if not rows:
            continue
        seen.add(key)
        result.append((item, rows))
    return result


class RandomInspectionNotFoundZeroListAPIView(APIView):
    """Lista de "no lo encontre" en ubicaciones con 0, pendientes de decidir."""

    permission_classes = [IsAuthenticated]

    def get(self, request):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para verificar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )
        allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
        sucursal_id = _normalize_int(request.query_params.get("sucursal_id"), 0)
        sucursal_ids = allowed_branch_ids
        if sucursal_id:
            if allowed_branch_ids is not None and sucursal_id not in allowed_branch_ids:
                return Response({"detail": "No tienes acceso a esta sucursal."}, status=status.HTTP_403_FORBIDDEN)
            sucursal_ids = {sucursal_id}
        data = []
        for item, rows in _not_found_zero_candidates(sucursal_ids):
            stock_rows = Inventario.objects.filter(
                producto_id=int(item.producto_id),
                subdivision__division__bodega__sucursal_id=int(item.sucursal_id),
                cantidad__gt=0,
            ).select_related("subdivision__division__bodega")
            data.append({
                "item_id": int(item.id),
                "inspeccion_id": int(item.inspeccion_id),
                "inspeccion_codigo": _normalize_text(getattr(item.inspeccion, "codigo", "")),
                "sucursal_id": int(item.sucursal_id),
                "sucursal_nombre": _normalize_text(getattr(item.sucursal, "nombre", "")),
                "producto_id": int(item.producto_id),
                "producto_codigo": _normalize_text(getattr(item.producto, "codigo", "")),
                "producto_nombre": _normalize_text(getattr(item.producto, "nombre", "")),
                "revisado_en": item.revisado_en,
                "verificacion_estado": item.verificacion_estado,
                "ubicaciones": [
                    {"subdivision_id": int(row.subdivision_id), "ubicacion": _subdivision_label(row.subdivision)}
                    for row in rows
                ],
                "con_stock": [
                    {
                        "subdivision_id": int(row.subdivision_id),
                        "ubicacion": _subdivision_label(row.subdivision),
                        "cantidad": int(row.cantidad or 0),
                    }
                    for row in stock_rows
                ],
            })
        return Response({"results": data, "count": len(data)}, status=status.HTTP_200_OK)


class RandomInspectionNotFoundZeroDecideAPIView(APIView):
    """Mantener o quitar las ubicaciones en 0 donde no lo encontraron."""

    permission_classes = [IsAuthenticated]

    def post(self, request, item_id):
        if not _can_verify_random_inspection(request.user):
            return Response(
                {"detail": "No tienes permiso para verificar inspecciones aleatorias."},
                status=status.HTTP_403_FORBIDDEN,
            )
        accion = str(request.data.get("accion") or "").strip().lower()
        if accion not in {"mantener", "quitar"}:
            return Response({"detail": "La accion debe ser mantener o quitar."}, status=status.HTTP_400_BAD_REQUEST)
        with transaction.atomic():
            item = (
                InspeccionAleatoriaItem.objects.select_for_update(of=("self",))
                .select_related("inspeccion", "sucursal", "producto")
                .filter(pk=item_id)
                .first()
            )
            if item is None:
                return Response({"detail": "No se encontro el item de inspeccion."}, status=status.HTTP_404_NOT_FOUND)
            allowed_branch_ids = _get_allowed_inventory_branch_ids_for_user(request.user)
            if allowed_branch_ids is not None and int(item.sucursal_id) not in allowed_branch_ids:
                return Response({"detail": "No tienes acceso a esta sucursal."}, status=status.HTTP_403_FORBIDDEN)
            rows = list(_not_found_zero_rows(item).select_for_update(of=("self",)))
            labels = [_subdivision_label(row.subdivision) for row in rows]
            removed = []
            if accion == "quitar":
                # Solo se quitan si siguen en 0 (pudo llegar stock mientras tanto).
                to_remove = [row for row in rows if int(row.cantidad or 0) <= 0]
                removed = [_subdivision_label(row.subdivision) for row in to_remove]
                Inventario.objects.filter(pk__in=[row.pk for row in to_remove]).delete()
                detalle = (
                    f"Inspeccion aleatoria #{int(item.inspeccion_id)}: no lo encontraron y estaba en 0; "
                    f"se quito la ubicacion {', '.join(removed) or '-'}."
                )
            else:
                detalle = (
                    f"Inspeccion aleatoria #{int(item.inspeccion_id)}: no lo encontraron y estaba en 0; "
                    f"se mantiene la ubicacion {', '.join(labels) or '-'}."
                )
            _record_random_inspection_audit(item, request.user, detalle, {"accion": accion, "ubicaciones": labels})
            # La decision vale para todos los conteos de ese producto en la
            # sucursal que seguian sin decidir.
            InspeccionAleatoriaItem.objects.filter(
                sucursal_id=item.sucursal_id,
                producto_id=item.producto_id,
                revisado_en__isnull=False,
                ubicacion_cero_decision="",
            ).update(ubicacion_cero_decision=accion)
        return Response({"accion": accion, "ubicaciones": labels, "quitadas": removed}, status=status.HTTP_200_OK)
