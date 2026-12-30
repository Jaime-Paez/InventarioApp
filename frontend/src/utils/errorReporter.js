// Registro de errores del administrador: cada toast rojo o amarillo, mensaje
// de error en pantalla, peticion que falla o fallo de JavaScript se guarda en
// la base (/errores/registrar/) junto con lo que se hizo antes, para poder
// reconstruir que paso sin tener que repetirlo.
/* global __APP_VERSION__ */
import { API_URL, resolveAuthToken } from './api'

const VERSION = typeof __APP_VERSION__ === 'undefined' ? '' : __APP_VERSION__
const COLA_KEY = 'errores_por_enviar'
const MAX_PASOS = 60
const MAX_PETICIONES = 25
const MAX_COLA = 30
const MAX_EVENTOS = 15
const ESPERA_AGRUPAR_MS = 2000
const REINTENTO_MS = 30000
const SECRETO = /password|contrase|token|clave/i

const SELECTOR_ERROR = [
  '.p-toast-message-error',
  '.p-toast-message-warn',
  '.p-inline-message-error',
  '.p-message-error',
  '[class*="__error"]',
  '[class*="--error"]',
  '[role="alert"]:not(.blocker-notice)',
].join(',')

const pasos = []
const peticiones = []
const vistos = new Map()
let incidente = null
let temporizador = null
let activo = null // null = aun no se sabe quien es; false = no es administrador
let token = ''
let enviando = false
let cola = []
let fetchOriginal = null
let iniciado = false

const recortar = (valor, max = 200) => {
  const texto = String(valor ?? '').replace(/\s+/g, ' ').trim()
  return texto.length > max ? `${texto.slice(0, max)}…` : texto
}

const agregar = (lista, item, max) => {
  lista.push(item)
  if (lista.length > max) lista.shift()
}

const hora = () => new Date().toISOString()

const leerCola = () => {
  try {
    const guardada = JSON.parse(localStorage.getItem(COLA_KEY) || '[]')
    return Array.isArray(guardada) ? guardada : []
  } catch {
    return []
  }
}

// Copia temporal hasta que la base confirme: un error de conexion no se puede
// enviar en ese momento.
const guardarCola = () => {
  try {
    if (cola.length) localStorage.setItem(COLA_KEY, JSON.stringify(cola))
    else localStorage.removeItem(COLA_KEY)
  } catch { /* sin espacio: queda en memoria */ }
}

// ── Que habia en pantalla ──────────────────────────────────────────────────

const visible = (el) => Boolean(el && el.getClientRects().length)

const nombreCampo = (campo) => recortar(
  campo.getAttribute('aria-label') ||
  campo.getAttribute('name') ||
  campo.labels?.[0]?.innerText ||
  campo.closest('label')?.innerText ||
  campo.getAttribute('placeholder') ||
  campo.closest('td')?.getAttribute('data-label') ||
  campo.id ||
  campo.type,
  80,
)

const valorCampo = (campo) => {
  if (campo.type === 'password' || SECRETO.test(`${campo.name} ${campo.id}`)) return '***'
  if (campo.type === 'checkbox' || campo.type === 'radio') return campo.checked ? 'marcado' : 'sin marcar'
  if (campo.type === 'file') return Array.from(campo.files || []).map((f) => f.name).join(', ')
  if (campo.tagName === 'SELECT') return recortar(campo.selectedOptions?.[0]?.text, 120)
  return recortar(campo.value, 120)
}

const fotoPantalla = () => {
  const ventanas = Array.from(document.querySelectorAll('.create-user__modal, .p-dialog, [role="dialog"]'))
    .filter(visible)
  const ventana = ventanas[ventanas.length - 1] || null
  const zona = ventana || document.querySelector('.workspace__tab-panel.active') || document.body
  return {
    pestana: recortar(document.querySelector('.workspace__tab.active')?.innerText, 100),
    ventanas: ventanas.map((v) => recortar(
      v.querySelector('.create-user__header, .p-dialog-title, h1, h2, h3')?.innerText, 100,
    )),
    campos: Array.from(zona.querySelectorAll('input, select, textarea'))
      .filter((campo) => campo.type !== 'hidden' && visible(campo))
      .slice(0, 80)
      .map((campo) => `${nombreCampo(campo)}: ${valorCampo(campo)}`),
    texto: recortar(zona.innerText, 5000),
    tamano: `${window.innerWidth}x${window.innerHeight}`,
  }
}

// ── Incidentes y envio ─────────────────────────────────────────────────────

// Un mismo fallo suele producir varios avisos seguidos (peticion, consola y
// toast): se juntan en un solo registro.
const PRIORIDAD = { toast: 5, pantalla: 4, aviso: 3, peticion: 2, javascript: 1 }

const cerrarIncidente = () => {
  window.clearTimeout(temporizador)
  temporizador = null
  if (!incidente) return
  const { eventos, pantalla, ocurrido, url, pasosPrevios, peticionesPrevias } = incidente
  incidente = null
  const principal = eventos.reduce((a, b) => (PRIORIDAD[b.origen] > PRIORIDAD[a.origen] ? b : a))
  agregar(cola, {
    origen: principal.origen,
    mensaje: principal.mensaje,
    pantalla: recortar([pantalla.pestana, ...pantalla.ventanas].filter(Boolean).join(' › '), 200),
    ocurrido,
    url,
    version: VERSION,
    detalle: {
      eventos,
      pasos: pasosPrevios,
      peticiones: peticionesPrevias.map((p) => ({ ...p })),
      pantalla,
      navegador: navigator.userAgent,
      conectado: navigator.onLine,
    },
  }, MAX_COLA)
  if (activo) {
    guardarCola()
    void enviar()
  }
}

const registrar = (origen, mensaje, extra) => {
  try {
    if (activo === false) return
    const texto = String(mensaje || '').trim().slice(0, 2000)
    if (!texto) return
    const clave = `${origen}|${texto}`
    const ahora = Date.now()
    // Un error que queda fijo en pantalla se vuelve a dibujar muchas veces.
    const silencio = origen === 'pantalla' ? 60000 : 4000
    if (ahora - (vistos.get(clave) || 0) < silencio) return
    vistos.set(clave, ahora)
    if (vistos.size > 200) vistos.clear()

    if (!incidente) {
      incidente = {
        eventos: [],
        pantalla: fotoPantalla(),
        ocurrido: hora(),
        url: window.location.href,
        pasosPrevios: pasos.slice(),
        // Referencias: si la respuesta llega despues, igual queda completa.
        peticionesPrevias: peticiones.slice(),
      }
      temporizador = window.setTimeout(cerrarIncidente, ESPERA_AGRUPAR_MS)
    }
    if (incidente.eventos.length < MAX_EVENTOS) {
      incidente.eventos.push({ hora: hora(), origen, mensaje: texto, ...extra })
    }
  } catch { /* registrar un error nunca debe causar otro */ }
}

const enviar = async () => {
  if (!activo || enviando || !cola.length) return
  const authToken = resolveAuthToken(token)
  if (!authToken) return
  enviando = true
  const lote = cola.slice(0, 5)
  try {
    const respuesta = await fetchOriginal(`${API_URL}/errores/registrar/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Token ${authToken}` },
      body: JSON.stringify({ errores: lote }),
    })
    // 400/413 no se arreglan reintentando: se descarta el lote.
    if (respuesta.ok || respuesta.status === 400 || respuesta.status === 413) {
      cola = cola.filter((item) => !lote.includes(item))
      guardarCola()
      enviando = false
      if (cola.length) void enviar()
      return
    }
  } catch { /* sin conexion: se reintenta */ }
  enviando = false
}

export const setSesionErrores = (user, authToken) => {
  token = authToken || ''
  if (!user) {
    // Sin sesion: lo de la anterior no se mezcla con la siguiente.
    if (!token) {
      activo = null
      pasos.length = 0
      peticiones.length = 0
    }
    return
  }
  activo = Boolean(user.es_administrador)
  if (!activo) {
    window.clearTimeout(temporizador)
    incidente = null
    cola = []
    return
  }
  cola = [...leerCola(), ...cola].slice(-MAX_COLA)
  guardarCola()
  void enviar()
}

// ── Capturas ───────────────────────────────────────────────────────────────

const ocultarSecretos = (cuerpo) => {
  if (typeof cuerpo !== 'string') return cuerpo ? '(archivo o formulario)' : undefined
  const limpio = cuerpo.replace(/("(?:password|contrase|token|clave)[^"]*"\s*:\s*)"[^"]*"/gi, '$1"***"')
  return limpio.length > 8000 ? `${limpio.slice(0, 8000)}…` : limpio
}

const interceptarFetch = () => {
  fetchOriginal = window.fetch.bind(window)
  window.fetch = async (input, options) => {
    const url = String(input?.url || input || '')
    if (url.includes('/errores/registrar/') || url.includes('/ping/')) return fetchOriginal(input, options)
    const metodo = String(options?.method || input?.method || 'GET').toUpperCase()
    const ruta = recortar(url.replace(API_URL, ''), 400)
    const inicio = Date.now()
    const peticion = { hora: hora(), metodo, ruta }
    if (metodo !== 'GET') peticion.enviado = ocultarSecretos(options?.body)
    agregar(peticiones, peticion, MAX_PETICIONES)
    try {
      const respuesta = await fetchOriginal(input, options)
      peticion.estado = respuesta.status
      peticion.ms = Date.now() - inicio
      if (respuesta.status >= 400) {
        peticion.respuesta = await respuesta.clone().text().then((t) => recortar(t, 4000)).catch(() => '')
        // Un 404 al consultar suele ser "todavia no hay nada".
        if (!(metodo === 'GET' && respuesta.status === 404)) {
          registrar('peticion', `${metodo} ${ruta} respondió ${respuesta.status}`, { respuesta: peticion.respuesta })
        }
      }
      return respuesta
    } catch (error) {
      peticion.ms = Date.now() - inicio
      peticion.estado = error?.name === 'AbortError' ? 'cancelada' : 'sin conexion'
      if (error?.name !== 'AbortError') {
        registrar('peticion', `${metodo} ${ruta} no llegó al servidor: ${error?.message || error}`)
      }
      throw error
    }
  }
}

const describir = (valor) => {
  if (valor instanceof Error) return `${valor.name}: ${valor.message}\n${String(valor.stack || '').slice(0, 3000)}`
  if (typeof valor === 'string') return valor
  try {
    return JSON.stringify(valor)?.slice(0, 1000) ?? String(valor)
  } catch {
    return String(valor)
  }
}

const capturarJavascript = () => {
  window.addEventListener('error', (event) => {
    // El navegador lanza este aviso al redimensionar; no es un fallo.
    if (String(event.message).includes('ResizeObserver')) return
    registrar('javascript', event.message, {
      pila: String(event.error?.stack || `${event.filename}:${event.lineno}`).slice(0, 4000),
    })
  })
  window.addEventListener('unhandledrejection', (event) => {
    if (event.reason?.name === 'AbortError') return
    registrar('javascript', describir(event.reason))
  })
  const consolaError = console.error.bind(console)
  console.error = (...args) => {
    consolaError(...args)
    if (String(args[0]).startsWith('Warning:')) return
    registrar('javascript', args.map(describir).join(' '))
  }
  const alerta = window.alert.bind(window)
  window.alert = (mensaje) => {
    registrar('aviso', String(mensaje))
    alerta(mensaje)
  }
}

const revisarNodo = (el) => {
  if (!el || el.matches('input, select, textarea')) return
  const esToast = el.matches('.p-toast-message')
  const titulo = el.querySelector?.('.p-toast-summary')?.innerText
  const detalle = el.querySelector?.('.p-toast-detail')?.innerText
  const texto = esToast ? [titulo, detalle].filter(Boolean).join(': ') : el.textContent
  // Motivo guardado en un registro (Caja chica), no un fallo.
  if (/^\s*Rechazado:/.test(texto || '')) return
  let origen = 'pantalla'
  if (el.matches('.p-toast-message-error')) origen = 'toast'
  else if (el.matches('.p-toast-message-warn')) origen = 'aviso'
  registrar(origen, recortar(texto, 1000))
}

const vigilarPantalla = () => {
  const observer = new MutationObserver((cambios) => {
    const encontrados = new Set()
    cambios.forEach((cambio) => {
      // Mensaje que ya estaba dibujado y cambia de texto.
      const base = cambio.target.nodeType === 1 ? cambio.target : cambio.target.parentElement
      const contenedor = base?.closest?.(SELECTOR_ERROR)
      if (contenedor) encontrados.add(contenedor)
      cambio.addedNodes.forEach((nodo) => {
        if (nodo.nodeType !== 1) return
        if (nodo.matches(SELECTOR_ERROR)) encontrados.add(nodo)
        nodo.querySelectorAll(SELECTOR_ERROR).forEach((el) => encontrados.add(el))
      })
    })
    encontrados.forEach(revisarNodo)
  })
  observer.observe(document.body, { childList: true, subtree: true, characterData: true })
}

const anotarPasos = () => {
  const anotar = (tipo, texto) => agregar(pasos, { hora: hora(), tipo, texto }, MAX_PASOS)
  const alHacerClic = (tipo) => (event) => {
    const el = event.target?.closest?.(
      'button, a, label, input, [role="button"], [role="tab"], [role="option"], [role="menuitem"], li, tr, td, div, span',
    )
    if (!el) return
    const control = el.closest('button, a, [role="button"], [role="tab"], [role="option"], [role="menuitem"]') || el
    const nombre = control.matches('input')
      ? nombreCampo(control)
      : control.getAttribute('aria-label') || control.getAttribute('data-title') ||
        recortar(control.innerText, 80) || String(control.className?.baseVal ?? control.className)
    const fila = control.closest('tr')
    const enFila = fila && fila !== control ? ` (fila: ${recortar(fila.innerText, 150)})` : ''
    anotar(tipo, `${recortar(nombre, 120)}${enFila}`)
  }
  document.addEventListener('click', alHacerClic('clic'), true)
  document.addEventListener('dblclick', alHacerClic('doble clic'), true)
  document.addEventListener('change', (event) => {
    const campo = event.target
    if (!campo?.matches?.('input, select, textarea')) return
    anotar('cambio', `${nombreCampo(campo)} = ${valorCampo(campo)}`)
  }, true)
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === 'Escape') anotar('tecla', event.key)
  }, true)
}

export const startErrorReporter = () => {
  if (iniciado || typeof window === 'undefined') return
  iniciado = true
  interceptarFetch()
  capturarJavascript()
  anotarPasos()
  vigilarPantalla()
  window.addEventListener('online', () => void enviar())
  window.setInterval(() => void enviar(), REINTENTO_MS)
  // Si se recarga o cierra justo despues de un error, no se pierde.
  window.addEventListener('pagehide', cerrarIncidente)
}
