import { useEffect, useMemo, useRef, useState } from 'react'
import { PanelLeftOpen } from 'lucide-react'
import { APP_PORTAL_ROOT_ID } from '../../../utils/portalRoot'
import kavaDark from '../../../assets/login/kava(dark).png'
import kavaLight from '../../../assets/login/kava(light).png'
import jpaezDark from '../../../assets/login/jpaez(dark).png'
import jpaezLight from '../../../assets/login/jpaez(light).png'
import './DashboardLayout.css'
import Sidebar from '../Sidebar/Sidebar'
import Workspace from '../Workspace/Workspace'
import { buildModuleScopeAccessIndex, buildPermissionIndex, labelHasAccess } from '../menuConfig'
import { UnsavedChangesHost } from '../common/unsavedChanges/unsavedChanges'
import { requestTabClose } from '../common/unsavedChanges/unsavedStore'
import { NAVIGATE_EVENT } from '../../../utils/navigation'
import useMobileMenuButtonAnchor from './useMobileMenuButtonAnchor'
import { startDropdownAutoFlip } from '../../../utils/dropdownAutoFlip'
import { startMobileTableLabels } from '../../../utils/mobileTableLabels'

function DashboardLayout({
  user,
  token,
  darkMode,
  onLogout,
  onToggleTheme,
  permissions,
  isLeaving = false,
}) {
  const [openTabs, setOpenTabs] = useState([])
  const [activeItem, setActiveItem] = useState('')
  const [isSidebarOpen, setIsSidebarOpen] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true
    return !window.matchMedia('(max-width: 900px)').matches
  })
  const [hasEntered, setHasEntered] = useState(false)
  const [entryAnimationDone, setEntryAnimationDone] = useState(false)
  const [isMobileViewport, setIsMobileViewport] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false
    return window.matchMedia('(max-width: 900px)').matches
  })

  const heroLogo = useMemo(() => (darkMode ? kavaDark : kavaLight), [darkMode])
  const brandLogo = useMemo(() => (darkMode ? kavaDark : kavaLight), [darkMode])
  const partnerLogo = useMemo(() => (darkMode ? jpaezDark : jpaezLight), [darkMode])
  const isAdministrator = useMemo(
    () => Boolean(
      user?.is_superuser ||
        user?.is_staff ||
        user?.es_administrador ||
        String(user?.rol || '').trim().toLowerCase() === 'administrador'
    ),
    [user?.es_administrador, user?.is_staff, user?.is_superuser, user?.rol]
  )
  const permissionIndex = useMemo(() => buildPermissionIndex(permissions), [permissions])
  const moduleScopeAccessIndex = useMemo(
    () => buildModuleScopeAccessIndex(user?.sucursales_por_modulo, isAdministrator),
    [isAdministrator, user?.sucursales_por_modulo]
  )

  useEffect(() => {
    setHasEntered(true)
    const timeout = setTimeout(() => setEntryAnimationDone(true), 3500)

    return () => clearTimeout(timeout)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined
    const mediaQuery = window.matchMedia('(max-width: 900px)')
    const handleChange = (event) => setIsMobileViewport(event.matches)
    mediaQuery.addEventListener('change', handleChange)
    return () => mediaQuery.removeEventListener('change', handleChange)
  }, [])

  useEffect(() => {
    setOpenTabs((prev) =>
      prev.filter((tab) => labelHasAccess(tab, permissionIndex, undefined, moduleScopeAccessIndex, isAdministrator))
    )
    if (
      activeItem &&
      !labelHasAccess(activeItem, permissionIndex, undefined, moduleScopeAccessIndex, isAdministrator)
    ) {
      setActiveItem('')
    }
  }, [permissionIndex, activeItem, moduleScopeAccessIndex, isAdministrator])

  useEffect(() => {
    if (isLeaving) {
      setOpenTabs([])
      setActiveItem('')
    }
  }, [isLeaving])

  const handleSelect = (label) => {
    if (!labelHasAccess(label, permissionIndex, undefined, moduleScopeAccessIndex, isAdministrator)) return false
    setActiveItem(label)
    // Orden por uso: la que se abre va primera y las demas se recorren un
    // lugar (la que se estaba usando queda segunda).
    setOpenTabs((prev) => (prev[0] === label ? prev : [label, ...prev.filter((tab) => tab !== label)]))
    if (isMobileViewport) {
      setIsSidebarOpen(false)
    }
  }

  // Los desplegables se abren hacia arriba si abajo no caben.
  useEffect(() => startDropdownAutoFlip(), [])

  // Las tablas de las ventanas pasan a tarjetas en el telefono: cada celda
  // necesita el nombre de su columna.
  useEffect(() => startMobileTableLabels(), [])

  // Avisos y otros componentes piden ir a una seccion (goToSection).
  // Boton para abrir el menu: en el telefono va en la esquina inferior
  // izquierda de la tabla visible.
  const reopenButtonRef = useRef(null)
  useMobileMenuButtonAnchor(reopenButtonRef, !isSidebarOpen)

  const handleSelectRef = useRef(handleSelect)
  handleSelectRef.current = handleSelect
  useEffect(() => {
    const onNavigate = (event) => {
      const detail = event?.detail
      if (detail) detail.handled = handleSelectRef.current(detail.label) !== false
    }
    window.addEventListener(NAVIGATE_EVENT, onNavigate)
    return () => window.removeEventListener(NAVIGATE_EVENT, onNavigate)
  }, [])

  // Si la pestana tiene ventanas con cambios sin guardar, se pregunta antes
  // de cerrarla (antes se cerraba y se perdia todo).
  // Orden de las pestañas que no estan seleccionadas (arrastrandolas); la
  // activa sigue primera.
  const handleReorderTabs = (inactiveOrder) => {
    setOpenTabs((prev) => {
      const rest = inactiveOrder.filter((tab) => prev.includes(tab) && tab !== activeItem)
      prev.forEach((tab) => { if (tab !== activeItem && !rest.includes(tab)) rest.push(tab) })
      return prev.includes(activeItem) ? [activeItem, ...rest] : rest
    })
  }

  const handleCloseTab = (label) => {
    requestTabClose(label, () => closeTabNow(label))
  }

  const handleLogout = (...args) => {
    requestTabClose(null, () => onLogout?.(...args))
  }

  const closeTabNow = (label) => {
    setOpenTabs((prev) => {
      const filteredTabs = prev.filter((tab) => tab !== label)

      // Al cerrar la activa se vuelve a la que se uso antes (la primera).
      if (label === activeItem) {
        setActiveItem(filteredTabs[0] || '')
      }

      return filteredTabs
    })
  }

  return (
    <>
    <UnsavedChangesHost />
    <div
      className={`dashboard-shell ${darkMode ? 'dark' : 'light'} ${isSidebarOpen ? '' : 'collapsed'} ${isLeaving ? 'leaving' : hasEntered && !entryAnimationDone ? 'enter' : ''}`}
    >
      <Sidebar
        activeItem={activeItem}
        onSelect={handleSelect}
        openTabs={openTabs}
        user={user}
        token={token}
        onLogout={handleLogout}
        brandLogo={brandLogo}
        partnerLogo={partnerLogo}
        isOpen={isSidebarOpen}
        onToggleSidebar={() => setIsSidebarOpen((value) => !value)}
        permissionIndex={permissionIndex}
        moduleScopeAccessIndex={moduleScopeAccessIndex}
      />

      {isSidebarOpen && isMobileViewport && (
        <button
          type="button"
          className="sidebar__backdrop"
          aria-label="Cerrar panel de navegación"
          onClick={() => setIsSidebarOpen(false)}
        />
      )}

      <Workspace
        activeItem={activeItem}
        openTabs={openTabs}
        onSelectTab={handleSelect}
        onCloseTab={handleCloseTab}
        onReorderTabs={handleReorderTabs}
        user={user}
        logo={heroLogo}
        token={token}
        darkMode={darkMode}
        onToggleTheme={onToggleTheme}
        permissionIndex={permissionIndex}
        moduleScopeAccessIndex={moduleScopeAccessIndex}
        isLeaving={isLeaving}
        allowUrgentShield={entryAnimationDone}
      />

      {!isSidebarOpen && (
        <button
          type="button"
          ref={reopenButtonRef}
          className="sidebar__reopen"
          aria-label="Abrir menu"
          onClick={() => setIsSidebarOpen(true)}
        >
          <PanelLeftOpen />
        </button>
      )}
    </div>
    <div
      id={APP_PORTAL_ROOT_ID}
      className={`dashboard-shell ${darkMode ? 'dark' : 'light'}`}
      style={{ display: 'contents' }}
    />
    </>
  )
}

export default DashboardLayout
