import { useRef } from 'react'
import { OverlayPanel } from 'primereact/overlaypanel'
import { Checkbox } from 'primereact/checkbox'

// Boton "Campos" + panel para mostrar/ocultar columnas, igual en todas las tablas.
// `columns`: [{ key, header }] en el orden actual; `hidden`: claves ocultas.
function ColumnsPanelButton({ idPrefix, columns, hidden, onToggle, onReset }) {
  const panel = useRef(null)
  return (
    <>
      <button className="rounded-icon-btn" type="button" onClick={(event) => panel.current?.toggle(event)} title="Campos">
        <i className="pi pi-sliders-h" />
      </button>
      <OverlayPanel ref={panel} className="table-options-list">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginBottom: 10 }}>
          <strong>Campos</strong>
          {onReset && (
            <button className="rounded-icon-btn" type="button" onClick={onReset} title="Restablecer tabla" style={{ width: 28, height: 28 }}>
              <i className="pi pi-refresh" />
            </button>
          )}
        </div>
        {columns.map((col) => (
          <div key={col.key} className="p-field-checkbox" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 0' }}>
            <Checkbox
              inputId={`${idPrefix}-col-${col.key}`}
              onChange={() => onToggle(col.key)}
              checked={!hidden.includes(col.key)}
            />
            <label htmlFor={`${idPrefix}-col-${col.key}`}>{col.header}</label>
          </div>
        ))}
      </OverlayPanel>
    </>
  )
}

export default ColumnsPanelButton
