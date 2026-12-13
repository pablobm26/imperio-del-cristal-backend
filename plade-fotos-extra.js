// Fotos 2, 3 y 4 de cada producto, traídas del PANEL de PLADE (pedido del dueño 2026-12-13).
//
// Por qué del panel y no de la API: `getInventario` (marketplade.php) devuelve UNA sola imagen por
// producto (`imagen`). La ficha de PLADE tiene cuatro (img_inv + img_1..img_3) y las otras tres solo
// se ven entrando al panel con usuario y contraseña. La foto principal ya llega sola con la
// sincronización de 30 minutos; esto completa la variedad.
//
// Cómo: entra a /panel/login.php con PLADE_PANEL_USER / PLADE_PANEL_PASSWORD, pide la lista de
// productos (controlador/inventario_ajax.php, el mismo DataTables del panel) y luego la ficha corta
// de cada uno (ajax_php.php → buscarProducto). SOLO LEE: nunca escribe nada en PLADE.
//
// Qué guarda: en product_details.json (la capa que sobrevive a las sincronizaciones) pone image2,
// image3 e image4 con las URLs de PLADE cuando son distintas a las que ya hay. **Nunca borra**: si en
// PLADE quitaron una foto, en la tienda se queda la anterior (igual que el importador masivo). Una
// foto cargada a mano desde /admin para ese mismo puesto sí se reemplaza por la de PLADE, porque
// PLADE es la fuente de las fotos.
//
// Cuándo: sola cada 7 días (se revisa cada 6 horas si ya toca; el estado queda en el disco para que
// un reinicio no la repita ni la salte) y a mano desde /admin → "Fotos de PLADE".
//
// ⚠️ Usar un usuario de PLADE propio para esto (solo lectura de inventario). Si el panel no permite
// dos sesiones a la vez del mismo usuario, entrar con el del dueño lo sacaría de su sesión.

const fs = require('fs');
const path = require('path');

const PANEL = (process.env.PLADE_PANEL_URL || 'https://imperiodelcristal.pladesoftware.com/panel/').replace(/\/?$/, '/');
const SIETE_DIAS = 7 * 24 * 60 * 60 * 1000;
const CADA_CUANTO_REVISAR = 6 * 60 * 60 * 1000;
const EN_PARALELO = 6;
const PUESTOS = [
  ['img_1', 'image2'],
  ['img_2', 'image3'],
  ['img_3', 'image4'],
];

function configurado() {
  return Boolean(process.env.PLADE_PANEL_USER && process.env.PLADE_PANEL_PASSWORD);
}

/** Una sesión del panel: guarda las cookies (PHPSESSID) entre pedidos. */
class SesionPanel {
  constructor() {
    this.cookies = new Map();
  }

  guardarCookies(res) {
    const lista =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie')]
          : [];
    for (const c of lista) {
      const par = c.split(';')[0];
      const i = par.indexOf('=');
      if (i > 0) this.cookies.set(par.slice(0, i).trim(), par.slice(i + 1).trim());
    }
  }

  async pedir(ruta, form) {
    const ctrl = new AbortController();
    const reloj = setTimeout(() => ctrl.abort(), 30000);
    try {
      const res = await fetch(PANEL + ruta, {
        method: form ? 'POST' : 'GET',
        headers: {
          Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '),
          'User-Agent': 'cristal44-fotos/1.0',
          ...(form
            ? { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' }
            : {}),
        },
        body: form ? new URLSearchParams(form).toString() : undefined,
        redirect: 'manual',
        signal: ctrl.signal,
      });
      this.guardarCookies(res);
      return res;
    } finally {
      clearTimeout(reloj);
    }
  }

  async json(ruta, form) {
    const res = await this.pedir(ruta, form);
    const texto = await res.text();
    try {
      return JSON.parse(texto);
    } catch {
      return null;
    }
  }
}

async function entrar() {
  const s = new SesionPanel();
  await s.pedir('login.php'); // da la cookie de sesión
  await s.pedir('login.php', { pc: '', cor: process.env.PLADE_PANEL_USER, pas: process.env.PLADE_PANEL_PASSWORD, bti: '' });
  return s;
}

/** Lista completa del panel: id interno, código y nombre. Devuelve null si la sesión no entró. */
async function listarProductos(s) {
  const form = {
    draw: '1', start: '0', length: '20000', 'search[value]': '', 'search[regex]': 'false',
    'order[0][column]': '1', 'order[0][dir]': 'asc', filtrar_cat: '', componentes: '', filtrar_estatus: '',
  };
  for (let i = 0; i < 8; i++) {
    form[`columns[${i}][data]`] = String(i);
    form[`columns[${i}][searchable]`] = 'true';
    form[`columns[${i}][orderable]`] = 'true';
    form[`columns[${i}][search][value]`] = '';
    form[`columns[${i}][search][regex]`] = 'false';
  }
  const j = await s.json('controlador/inventario_ajax.php', form);
  if (!j || !Array.isArray(j.data)) return null;
  const lista = [];
  for (const fila of j.data) {
    const m = String(fila[0] || '').match(/id='(\d+)'>([^<]*)</);
    if (m) lista.push({ pid: m[1], codigo: m[2].trim(), nombre: String(fila[1] || '').trim() });
  }
  return lista;
}

async function leerFicha(s, pid) {
  for (let intento = 0; intento < 2; intento++) {
    try {
      const d = await s.json('ajax_php.php', { modulo: 'productos', tipo: 'buscarProducto', por_id: '1', idc: pid, solo_modal_resumen: '1' });
      if (d && d.producto) return d.producto;
    } catch {
      /* se reintenta una vez */
    }
  }
  return null;
}

/** Recorre PLADE y devuelve, por código, las fotos 2-4 que tiene. Avisa el avance por `alAvanzar`. */
async function leerFotosDePlade(alAvanzar) {
  const s = await entrar();
  const lista = await listarProductos(s);
  if (!lista) throw new Error('No se pudo entrar al panel de PLADE: revisa PLADE_PANEL_USER y PLADE_PANEL_PASSWORD en Render.');
  const fotos = [];
  let hechos = 0;
  let fallidos = 0;
  const cola = [...lista];
  const trabajar = async () => {
    while (cola.length) {
      const x = cola.shift();
      const p = await leerFicha(s, x.pid);
      if (!p) fallidos++;
      else {
        const f = { codigo: String(p.cod_inv || x.codigo).trim(), nombre: String(p.nom_inv || x.nombre).trim() };
        let alguna = false;
        for (const [de, a] of PUESTOS) {
          const url = String(p[de] || '').trim();
          if (/^https:\/\/[a-z0-9.-]+\.pladesoftware\.com\//i.test(url)) {
            f[a] = url;
            alguna = true;
          }
        }
        if (alguna) fotos.push(f);
      }
      hechos++;
      if (alAvanzar && hechos % 200 === 0) alAvanzar(hechos, lista.length);
    }
  };
  await Promise.all(Array.from({ length: EN_PARALELO }, trabajar));
  if (fallidos > lista.length * 0.2) {
    throw new Error(`PLADE no respondió ${fallidos} de ${lista.length} fichas. No se cambió nada; se reintenta en la próxima revisión.`);
  }
  return { revisados: lista.length, fallidos, fotos };
}

/** Escribe en product_details lo que cambió. Devuelve la lista de productos actualizados. */
function aplicar(fotos, { loadProducts, loadDetails, saveDetails, esVisible }) {
  const porCodigo = new Map(loadProducts().map((p) => [String(p.id).trim().toUpperCase(), p]));
  const details = loadDetails();
  const actualizados = [];
  for (const f of fotos) {
    const p = porCodigo.get(f.codigo.toUpperCase());
    if (!p) continue;
    const entry = { ...(details[p.id] || {}) };
    let nuevas = 0;
    for (const [, campo] of PUESTOS) {
      if (f[campo] && entry[campo] !== f[campo]) {
        entry[campo] = f[campo];
        nuevas++;
      }
    }
    if (!nuevas) continue;
    details[p.id] = entry;
    actualizados.push({ codigo: p.id, nombre: f.nombre || p.title || '', fotos: nuevas, visible: esVisible ? esVisible(p) : true });
  }
  // Una sola escritura para todo: la tienda nunca lee el archivo a medio actualizar.
  if (actualizados.length) saveDetails(details);
  return actualizados;
}

function montar(app, deps) {
  const { requireAdminRole, permisoExtra } = deps;
  const ARCHIVO = path.join(deps.dataDir, 'fotos_plade.json');
  let enCurso = null; // { desde, origen, revisados, total }

  const leerEstado = () => {
    try {
      return JSON.parse(fs.readFileSync(ARCHIVO, 'utf8'));
    } catch {
      return { ultima: null, historial: [] };
    }
  };
  const guardarEstado = (e) => fs.writeFileSync(ARCHIVO, JSON.stringify(e, null, 2));

  async function ejecutar(origen) {
    if (enCurso || !configurado()) return false;
    enCurso = { desde: new Date().toISOString(), origen, revisados: 0, total: null };
    const corrida = { inicio: enCurso.desde, origen };
    try {
      const r = await leerFotosDePlade((hechos, total) => {
        enCurso.revisados = hechos;
        enCurso.total = total;
      });
      const actualizados = aplicar(r.fotos, deps);
      Object.assign(corrida, {
        ok: true,
        revisados: r.revisados,
        fallidos: r.fallidos,
        conFotosEnPlade: r.fotos.length,
        productosActualizados: actualizados.length,
        fotosNuevas: actualizados.reduce((s, x) => s + x.fotos, 0),
        actualizados,
      });
      console.log(`Fotos de PLADE (${origen}): ${actualizados.length} productos, ${corrida.fotosNuevas} fotos nuevas.`);
    } catch (err) {
      Object.assign(corrida, { ok: false, error: err.message });
      console.error('Fotos de PLADE: error:', err.message);
    } finally {
      corrida.fin = new Date().toISOString();
      const estado = leerEstado();
      estado.ultima = corrida;
      const { actualizados, ...resumen } = corrida;
      estado.historial = [resumen, ...(estado.historial || [])].slice(0, 12);
      try {
        guardarEstado(estado);
      } catch (e) {
        console.error('Fotos de PLADE: no se pudo guardar el estado:', e.message);
      }
      enCurso = null;
    }
    return true;
  }

  // Cuándo fue la última corrida que salió bien (la que cuenta para los 7 días).
  const ultimaBuena = () => {
    const e = leerEstado();
    if (e.ultima && e.ultima.ok) return e.ultima;
    return (e.historial || []).find((h) => h.ok) || null;
  };

  function revisarSiToca() {
    if (!configurado() || enCurso) return;
    const ok = ultimaBuena();
    if (!ok || Date.now() - Date.parse(ok.inicio) >= SIETE_DIAS) {
      ejecutar('automático (cada 7 días)').catch(() => {});
    }
  }
  // Un rato después de arrancar (que la sincronización principal vaya primero) y luego cada 6 h.
  setTimeout(revisarSiToca, 3 * 60 * 1000);
  setInterval(revisarSiToca, CADA_CUANTO_REVISAR);

  const guardias = [requireAdminRole('admin'), ...(permisoExtra ? [permisoExtra] : [])];

  app.get('/api/admin/fotos-plade', ...guardias, (req, res) => {
    const e = leerEstado();
    const ok = ultimaBuena();
    res.json({
      configurado: configurado(),
      enCurso,
      ultima: e.ultima,
      historial: e.historial || [],
      proxima: ok ? new Date(Date.parse(ok.inicio) + SIETE_DIAS).toISOString() : null,
    });
  });

  app.post('/api/admin/fotos-plade/ejecutar', ...guardias, (req, res) => {
    if (!configurado()) {
      return res.status(503).json({ error: 'Falta configurar PLADE_PANEL_USER y PLADE_PANEL_PASSWORD en Render.' });
    }
    if (enCurso) return res.status(409).json({ error: 'Ya se están trayendo las fotos. Espera a que termine.', enCurso });
    const quien = (req.adminUser && req.adminUser.username) || 'panel';
    ejecutar(`manual (${quien})`).catch(() => {});
    res.status(202).json({ ok: true });
  });
}

module.exports = { montar, configurado, leerFotosDePlade, aplicar };
