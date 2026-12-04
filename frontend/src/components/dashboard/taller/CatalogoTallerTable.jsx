import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DataTable } from 'primereact/datatable'
import { Column } from 'primereact/column'
import { Button } from 'primereact/button'
import Toast from '../common/AppToast'
import MoneyInput from '../common/MoneyInput'
import CascadeDropdown from '../common/CascadeDropdown'
import BlockerNotice from '../common/BlockerNotice'
import ConfirmDialog from '../common/unsavedChanges/ConfirmDialog'
import TallerDialog from './TallerDialog'
import '../admin/UsersTable/UsersTable.css'
import '../admin/CreateUsuario/CreateUsuario.css'
import './Taller.css'
import { API_URL, authFetch } from '../../../utils/api'
import { parseApiError } from './tallerConstants'
import ColumnsPanelButton from '../common/ColumnsPanelButton'
import { makeWidthStateHandlers } from '../../../utils/autoFitColumns'
import { useTableColumnPrefs } from '../../../utils/useTableColumnPrefs'

const SEARCH_DELAY_MS = 300

const normalize = (value) =>
  String(value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

// Tabla de catalogo del taller (Tecnicos, Mano de obra) con el mismo estilo
// que las demas tablas: buscador con debounce, crear, doble clic para editar.
// `config.fields`: [{ key, label, type: 'text'|'money', required, placeholder }]
function CatalogoTallerTable({ token, moduleActions, config }) {
  const toast = useRef(null)
  const canCreate = moduleActions?.puede_crear ?? true
  const canEdit = moduleActions?.puede_actualizar ?? true
  const canDelete = moduleActions?.puede_eliminar ?? true
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  const [verInactivos, setVerInactivos] = useState(false)
  const [editing, setEditing] = useState(null)
  const [form, setForm] = useState({})
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [toDelete, setToDelete] = useState(null)
  const [selectOptions, setSelectOptions] = useState({})

  // Campos tipo dropdown (p. ej. la sucursal del taller): opciones del servidor.
  useEffect(() => {
    let cancelled = false
    config.fields.filter((f) => f.type === 'select' && f.optionsEndpoint).forEach(async (f) => {
      try {
        const response = await authFetch(`${API_URL}${f.optionsEndpoint}`, {}, token)
        if (!response.ok) return
        const data = await response.json()
        if (!cancelled) setSelectOptions((prev) => ({ ...prev, [f.key]: Array.isArray(data) ? data : data?.results || [] }))
      } catch {
        // sin opciones
      }
    })
    return () => { cancelled = true }
  }, [config.fields, token])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const response = await authFetch(`${API_URL}${config.endpoint}${config.listQuery || ''}`, {}, token)
      if (!response.ok) throw new Error(await parseApiError(response, `No se pudo cargar ${config.plural}.`))
      const data = await response.json()
      setRows(Array.isArray(data) ? data : data?.results || [])
      setError('')
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [config.endpoint, config.listQuery, config.plural, token])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(normalize(search.trim())), SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [search])

  const sinActivo = Boolean(config.sinActivo)
  // Campos y orden de columnas, guardados por usuario (una clave por catalogo).
  const columnDefs = useMemo(() => {
    const defs = config.columns.map((col) => ({ key: col.field, header: col.header, sortable: true, body: col.body, style: col.style }))
    if (!sinActivo) {
      defs.push({
        key: 'activo',
        header: 'Estado',
        sortable: true,
        body: (row) => <span className={`taller-chip taller-chip--${row.activo ? 'orden' : 'cerrada'}`}>{row.activo ? 'Activo' : 'Inactivo'}</span>,
        style: { width: 110 },
      })
    }
    return defs
  }, [config.columns, sinActivo])
  const columnKeys = useMemo(() => columnDefs.map((col) => col.key), [columnDefs])
  const tableSlug = `catalogo-${normalize(config.plural || config.title).replace(/[^a-z0-9]+/g, '-')}`
  const columnPrefs = useTableColumnPrefs(tableSlug, columnKeys)
  const widthHandlers = useMemo(() => makeWidthStateHandlers(`${tableSlug}-table-state`), [tableSlug])
  const orderedDefs = columnPrefs.orderedKeys.map((key) => columnDefs.find((col) => col.key === key)).filter(Boolean)
  const visibleDefs = orderedDefs.filter((col) => !columnPrefs.hidden.includes(col.key))
  const visibles = useMemo(() => rows.filter((row) => {
    if (!sinActivo && !verInactivos && !row.activo) return false
    if (!debounced) return true
    return config.fields.some((f) => normalize(row[f.key]).includes(debounced))
  }), [config.fields, debounced, rows, sinActivo, verInactivos])

  const openForm = (row) => {
    if (row ? !canEdit : !canCreate) return
    const initial = { activo: true }
    config.fields.forEach((f) => {
      if (f.type === 'boolean') {
        initial[f.key] = row ? Boolean(row[f.key]) : Boolean(f.default)
        return
      }
      if (f.type === 'color') {
        initial[f.key] = row?.[f.key] || f.default || '#4f8df8'
        return
      }
      initial[f.key] = row
        ? (f.type === 'money' ? Number(row[f.key] || 0) : f.type === 'select' ? (row[f.key] ?? '') : row[f.key] || '')
        : (f.type === 'money' ? null : '')
    })
    if (row) initial.activo = row.activo
    setForm(initial)
    setFormError('')
    setEditing(row || 'new')
  }

  const motivo = config.fields.filter((f) => f.required).find((f) => !String(form[f.key] ?? '').trim())
  const submit = async () => {
    if (motivo) return
    setSaving(true)
    setFormError('')
    try {
      const body = sinActivo ? {} : { activo: form.activo }
      config.fields.forEach((f) => {
        if (f.type === 'boolean') body[f.key] = Boolean(form[f.key])
        else if (f.type === 'color') body[f.key] = form[f.key] || ''
        else if (f.type === 'money') body[f.key] = Number(form[f.key] || 0).toFixed(2)
        else if (f.type === 'select') body[f.key] = form[f.key] === '' ? null : form[f.key]
        else body[f.key] = String(form[f.key] || '').trim()
      })
      const isNew = editing === 'new'
      const response = await authFetch(
        `${API_URL}${config.endpoint}${isNew ? '' : `${editing.id}/`}`,
        { method: isNew ? 'POST' : 'PATCH', body: JSON.stringify(body) },
        token
      )
      if (!response.ok) throw new Error(await parseApiError(response, 'No se pudo guardar.'))
      toast.current?.show({ severity: 'success', summary: config.title, detail: isNew ? 'Creado.' : 'Guardado.', life: 2500 })
      setEditing(null)
      load()
    } catch (err) {
      setFormError(err.message)
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    const row = toDelete
    setSaving(true)
    try {
      const response = await authFetch(`${API_URL}${config.endpoint}${row.id}/`, { method: 'DELETE' }, token)
      if (!response.ok) throw new Error(await parseApiError(response, 'No se pudo eliminar.'))
      toast.current?.show({
        severity: 'info',
        summary: config.title,
        detail: response.status === 204 ? 'Eliminado.' : 'Ya se usó en órdenes: quedó inactivo en vez de borrarse.',
        life: 3500,
      })
      setToDelete(null)
      setEditing(null)
      load()
    } catch (err) {
      toast.current?.show({ severity: 'error', summary: config.title, detail: err.message, life: 5000 })
    } finally {
      setSaving(false)
    }
  }

  const header = (
    <div className="users-header">
      <div className="users-header__left">
        <div className="search-input-container">
          <input type="text" value={search} onChange={(event) => setSearch(event.target.value)} className="search-input" placeholder="Buscar en tabla" />
          <i className="pi pi-search search-input-icon" />
        </div>
        <button className="rounded-icon-btn" type="button" onClick={load} disabled={loading} title="Recargar">
          <i className="pi pi-refresh" />
        </button>
        <ColumnsPanelButton
          idPrefix={`catalogo-${config.title}`}
          columns={orderedDefs}
          hidden={columnPrefs.hidden}
          onToggle={columnPrefs.toggle}
          onReset={columnPrefs.reset}
        />
        {!sinActivo && (
          <button className={`taller-toggle${verInactivos ? ' is-active' : ''}`} type="button" onClick={() => setVerInactivos((v) => !v)}>
            Ver inactivos
          </button>
        )}
      </div>
      <div className="users-header__right">
        <span className="users-header__count">Reg. {visibles.length}</span>
      </div>
    </div>
  )

  return (
    <div className="users-page taller-page">
      <Toast ref={toast} />
      <div className="users-page__top">
        <div className="users-page__actions">
          {canCreate && (
            <Button label="Crear" icon="pi pi-plus" className="users-topbtn users-topbtn--create" onClick={() => openForm(null)} type="button" />
          )}
        </div>
      </div>

      <div className="users-table users-table--card users-table--compact">
        {error && <BlockerNotice title={`No se pudo cargar ${config.plural}`} reason={error} actionLabel="Reintentar" onAction={load} />}
        <DataTable
          value={visibles}
          dataKey="id"
          header={header}
          className={`users-datatable users-datatable--compact${loading ? ' users-datatable--loading-content' : ''}`}
          tableStyle={{ width: '100%' }}
          emptyMessage={rows.length ? 'Ninguno coincide.' : config.empty}
          showGridlines
          size="small"
          scrollable
          scrollHeight="flex"
          paginator
          rows={25}
          rowsPerPageOptions={[10, 25, 50, 100]}
          removableSort
          reorderableColumns
          onColReorder={(event) => columnPrefs.setVisibleOrder((event?.columns || []).map((col) => col.props.field))}
          resizableColumns
          columnResizeMode="expand"
          stateStorage="custom"
          customSaveState={widthHandlers.save}
          customRestoreState={widthHandlers.restore}
          onRowDoubleClick={(event) => openForm(event.data)}
          rowClassName={(row) => `taller-row${sinActivo || row.activo ? '' : ' taller-row--inactive'}`}
        >
          {visibleDefs.map((col) => (
            <Column key={col.key} field={col.key} header={col.header} sortable body={col.body} style={col.style} />
          ))}
        </DataTable>
      </div>

      <TallerDialog
        open={Boolean(editing)}
        busy={saving}
        title={editing === 'new' ? `Crear ${config.singular}` : `Editar ${config.singular}`}
        eyebrow={config.title}
        subtitle={`Datos del ${config.singular}`}
        onClose={() => setEditing(null)}
        footer={
          <>
            {canDelete && editing && editing !== 'new' && (sinActivo || editing.activo) && (
              <button
                type="button"
                className="create-user__action create-user__action--cancel taller-dialog__delete"
                onClick={() => setToDelete(editing)}
                disabled={saving}
              >
                Eliminar
              </button>
            )}
            {motivo && <span className="taller-muted taller-dialog__why">{`Falta: ${motivo.label}.`}</span>}
            <button type="button" className="create-user__action create-user__action--cancel" onClick={() => setEditing(null)} disabled={saving}>Cancelar</button>
            <button type="button" className="create-user__action create-user__action--primary" onClick={submit} disabled={saving || Boolean(motivo)}>
              {saving ? 'Guardando...' : 'Guardar'}
            </button>
          </>
        }
      >
        <div className="create-user__grid create-user__grid--two">
          {config.fields.map((f) => f.type === 'boolean' ? (
            <label key={f.key} className="taller-switch create-user__field--full">
              <input type="checkbox" checked={Boolean(form[f.key])} onChange={(event) => setForm((prev) => ({ ...prev, [f.key]: event.target.checked }))} />
              <span>{f.label}</span>
              {f.help && <small className="taller-muted">{f.help}</small>}
            </label>
          ) : f.type === 'color' ? (
            <label key={f.key} className="create-user__field">
              <span>{f.label}</span>
              <span className="taller-color-field">
                <input type="color" value={form[f.key] || '#4f8df8'} onChange={(event) => setForm((prev) => ({ ...prev, [f.key]: event.target.value }))} />
                <span>{form[f.key]}</span>
              </span>
            </label>
          ) : f.type === 'select' ? (
            <div key={f.key} className={`create-user__field${f.full ? ' create-user__field--full' : ''}`}>
              <span>{f.label}</span>
              <CascadeDropdown
                placeholder={f.placeholder || 'Elige...'}
                searchPlaceholder="Buscar"
                options={selectOptions[f.key] || []}
                valueId={form[f.key]}
                getOptionLabel={(o) => o.nombre}
                onSelect={(o) => setForm((prev) => ({ ...prev, [f.key]: o.id }))}
              />
              {f.help && <small className="taller-muted">{f.help}</small>}
              {f.emptyNotice && selectOptions[f.key] && !selectOptions[f.key].length && (
                <BlockerNotice compact title={f.emptyNotice.title} reason={f.emptyNotice.reason} goTo={f.emptyNotice.goTo} />
              )}
            </div>
          ) : (
            <label key={f.key} className={`create-user__field${f.full ? ' create-user__field--full' : ''}`}>
              <span>{f.label}</span>
              {f.type === 'money' ? (
                <MoneyInput value={form[f.key]} onValueChange={(value) => setForm((prev) => ({ ...prev, [f.key]: value }))} />
              ) : (
                <input
                  type="text"
                  value={form[f.key] ?? ''}
                  placeholder={f.placeholder}
                  autoFocus={f === config.fields[0]}
                  onChange={(event) => setForm((prev) => ({ ...prev, [f.key]: event.target.value }))}
                />
              )}
            </label>
          ))}
          {editing !== 'new' && !sinActivo && (
            <label className="taller-switch">
              <input type="checkbox" checked={Boolean(form.activo)} onChange={(event) => setForm((prev) => ({ ...prev, activo: event.target.checked }))} />
              <span>{form.activo ? 'Activo' : 'Inactivo'}</span>
            </label>
          )}
        </div>
        {formError && <BlockerNotice title="No se guardó" reason={formError} />}
      </TallerDialog>

      <ConfirmDialog
        open={Boolean(toDelete)}
        busy={saving}
        title={`¿Eliminar ${toDelete?.nombre || ''}?`}
        message={config.deleteMessage || 'Si ya se usó en alguna orden, queda inactivo para no perder el historial.'}
        confirmLabel="Eliminar"
        onCancel={() => setToDelete(null)}
        onConfirm={remove}
      />
    </div>
  )
}

export default CatalogoTallerTable
