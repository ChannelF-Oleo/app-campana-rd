/**
 * diagnosticoUsuariosZonas.js — SOLO LECTURA, no escribe nada en Firestore.
 *
 * Responde dos preguntas:
 *
 *  1. ¿Qué cuentas de `users` no tienen cédula? (las creaba el login con Google
 *     antes de bloquearlo). Lista uid, nombre, email, rol, método de registro,
 *     fecha y si tienen simpatizantes registrados (para decidir si borrar o
 *     completar).
 *
 *  2. ¿Por qué "Por Asignar" da cifras distintas?
 *     - Gestión de Usuarios cuenta CUENTAS (`users`) sin zona. Un usuario toma
 *       la zona de su propio doc o, si no tiene, la del simpatizante con su
 *       misma cédula (ver ManageUsers.js fetchUsersAndMetrics).
 *     - La gráfica "Distribución por Zona" cuenta SIMPATIZANTES sin zona.
 *     El script desglosa ambos números por causa, y cruza los simpatizantes
 *     sin zona con las cuentas: cuántos son usuarios, quién los registró,
 *     cuándo, y cuántos se podrían recuperar desde el padrón.
 *
 * USO:
 *   node scripts/diagnosticoUsuariosZonas.js            # resumen
 *   node scripts/diagnosticoUsuariosZonas.js --detalle  # + listado completo
 *   node scripts/diagnosticoUsuariosZonas.js --csv backups/sin_cedula.csv
 *       (además vuelca las cuentas sin cédula a CSV; backups/ está gitignored)
 *
 * Requiere la service account (gitignored) en la raíz del repo, o su ruta en
 * SERVICE_ACCOUNT / GOOGLE_APPLICATION_CREDENTIALS.
 */

const fs = require("fs");
const path = require("path");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");

const zonasData = require("../functions/zonas.json");

const DEFAULT_SA = "politicard-cfd-firebase-adminsdk-fbsvc-0dfcb72afa.json";
// Desde este commit (be7ed52) los formularios exigen zona.
const FECHA_ZONA_OBLIGATORIA = new Date("2026-09-14T18:45:08Z");

const args = process.argv.slice(2);
const DETALLE = args.includes("--detalle");
const iCsv = args.indexOf("--csv");
const CSV_PATH = iCsv >= 0 ? args[iCsv + 1] : null;

function resolverServiceAccount() {
  const env =
    process.env.SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const ruta = env ? path.resolve(env) : path.resolve(__dirname, "..", DEFAULT_SA);
  // eslint-disable-next-line import/no-dynamic-require, global-require
  return require(ruta);
}

initializeApp({ credential: cert(resolverServiceAccount()) });
const db = getFirestore();

// ----------------------------- Helpers ------------------------------

const normalizarCedula = (c) => String(c || "").replace(/\D/g, "");

/** Igual que zonaEfectiva de src/data/ubicacionElectoral.js. */
function zonaEfectiva(zona) {
  const z = String(zona || "").trim();
  return z.toLowerCase() === "sin asignar" ? "" : z;
}

function aFecha(v) {
  if (!v) return null;
  if (typeof v.toDate === "function") return v.toDate();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

const fmt = (d) => (d ? d.toISOString().slice(0, 10) : "—");

function limpiarColegio(c) {
  return String(c || "").replace(/(\.pdf|\.xlsx|\.xls)/gi, "").trim();
}

function zonaDeColegio(colegio) {
  const buscado = limpiarColegio(colegio);
  if (!buscado) return null;
  for (const z of zonasData) {
    for (const centro of z.centros) {
      if (
        centro.padrones.some((p) => {
          const l = limpiarColegio(p);
          return l === buscado || l === buscado.padStart(4, "0");
        })
      )
        return z.zona;
    }
  }
  return null;
}

async function colegioDesdePadron(ced) {
  if (ced.length !== 11) return "";
  const ref = db.collection("votantes");
  const guiones = ced.replace(/^(\d{3})(\d{7})(\d)$/, "$1-$2-$3");
  let snap = await ref.doc(guiones).get();
  if (!snap.exists) snap = await ref.doc(ced).get();
  if (!snap.exists) return "";
  const d = snap.data() || {};
  return limpiarColegio(d.origen || d.ORIGEN || d.colegio || "");
}

async function enPool(items, limite, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limite, items.length) }, worker));
  return out;
}

function contar(lista, clave) {
  const m = {};
  for (const x of lista) {
    const k = clave(x);
    m[k] = (m[k] || 0) + 1;
  }
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
}

function imprimirConteo(titulo, pares) {
  console.log(`  ${titulo}:`);
  for (const [k, n] of pares) console.log(`    ${String(n).padStart(4)}  ${k}`);
}

const csvCampo = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;

// ------------------------------ Main --------------------------------

(async () => {
  const [usersSnap, simpSnap] = await Promise.all([
    db.collection("users").get(),
    db.collection("simpatizantes").get(),
  ]);

  const users = usersSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const simps = simpSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const nombrePorUid = Object.fromEntries(users.map((u) => [u.id, u.nombre || u.email || u.id]));

  // Igual que ManageUsers: por cédula se queda con el PRIMER simpatizante.
  const primerSimpPorCed = {};
  const simpsPorCed = {};
  const registradosPor = {};
  for (const s of simps) {
    const c = normalizarCedula(s.cedula);
    if (c) {
      if (!primerSimpPorCed[c]) primerSimpPorCed[c] = s;
      (simpsPorCed[c] = simpsPorCed[c] || []).push(s);
    }
    if (s.registradoPor) registradosPor[s.registradoPor] = (registradosPor[s.registradoPor] || 0) + 1;
  }
  const cedulasDeUsuarios = new Set(users.map((u) => normalizarCedula(u.cedula)).filter(Boolean));
  const uids = new Set(users.map((u) => u.id));

  console.log("=".repeat(70));
  console.log(`users: ${users.length}   simpatizantes: ${simps.length}`);
  console.log("=".repeat(70));

  // ---------------- 1. Cuentas sin cédula ----------------
  const sinCedula = users.filter((u) => normalizarCedula(u.cedula).length !== 11);
  const auth = getAuth();
  const infoAuth = await enPool(sinCedula, 6, async (u) => {
    try {
      const a = await auth.getUser(u.id);
      return {
        proveedores: a.providerData.map((p) => p.providerId).join("|") || "—",
        ultimoAcceso: a.metadata.lastSignInTime ? new Date(a.metadata.lastSignInTime) : null,
      };
    } catch (e) {
      return { proveedores: `sin cuenta Auth (${e.code})`, ultimoAcceso: null };
    }
  });

  console.log(`\n1) CUENTAS SIN CÉDULA VÁLIDA: ${sinCedula.length}`);
  imprimirConteo("por método de registro", contar(sinCedula, (u) => u.metodoRegistro || "(sin campo)"));
  imprimirConteo("por rol", contar(sinCedula, (u) => u.rol || "(sin rol)"));
  const filasSinCed = sinCedula.map((u, i) => ({
    uid: u.id,
    nombre: u.nombre || "",
    email: u.email || "",
    rol: u.rol || "",
    cedula: u.cedula ?? "",
    metodo: u.metodoRegistro || "",
    creado: fmt(aFecha(u.createdAt) || aFecha(u.fechaRegistro)),
    ultimoAcceso: fmt(infoAuth[i].ultimoAcceso),
    proveedores: infoAuth[i].proveedores,
    registrados: registradosPor[u.id] || 0,
    equipo: users.filter((x) => x.liderAsignado === u.id).length,
  }));
  console.log(
    `  con simpatizantes registrados: ${filasSinCed.filter((f) => f.registrados > 0).length}` +
      `  (no conviene borrarlas a ciegas)`
  );
  console.log("\n  uid                          | creado     | últ.acceso | reg | rol            | nombre / email");
  for (const f of filasSinCed) {
    console.log(
      `  ${f.uid.padEnd(28)} | ${f.creado} | ${f.ultimoAcceso} | ${String(f.registrados).padStart(3)} | ${f.rol.padEnd(14)} | ${f.nombre} <${f.email}> [${f.metodo}; ${f.proveedores}]`
    );
  }
  if (CSV_PATH) {
    const cols = Object.keys(filasSinCed[0] || { uid: "" });
    const csv = [cols.join(","), ...filasSinCed.map((f) => cols.map((c) => csvCampo(f[c])).join(","))].join("\n");
    fs.mkdirSync(path.dirname(path.resolve(CSV_PATH)), { recursive: true });
    fs.writeFileSync(CSV_PATH, csv);
    console.log(`\n  CSV escrito en ${CSV_PATH}`);
  }

  // ---------------- 2a. Usuarios "Por Asignar" ----------------
  const porAsignarUsers = users
    .map((u) => {
      const c = normalizarCedula(u.cedula);
      const simp = primerSimpPorCed[c];
      const zona = zonaEfectiva(u.zona) || zonaEfectiva(simp && simp.zona);
      if (zona) return null;
      let causa;
      if (c.length !== 11) causa = "sin cédula (no se puede cruzar con simpatizante)";
      else if (!simp) causa = "con cédula pero SIN simpatizante vinculado";
      else {
        const otro = (simpsPorCed[c] || []).find((s) => zonaEfectiva(s.zona));
        causa = otro
          ? "BUG de cruce: el 1er simpatizante con su cédula no tiene zona, pero un duplicado sí"
          : "su simpatizante tampoco tiene zona";
      }
      return { u, c, causa };
    })
    .filter(Boolean);

  console.log(`\n2a) USUARIOS "POR ASIGNAR" (Gestión de Usuarios): ${porAsignarUsers.length}`);
  imprimirConteo("por causa", contar(porAsignarUsers, (x) => x.causa));
  if (DETALLE) {
    for (const { u, c, causa } of porAsignarUsers)
      console.log(`    ${u.id}  ${c || "—"}  ${u.nombre || ""}  → ${causa}`);
  }

  // ---------------- 2b. Simpatizantes "Por Asignar" ----------------
  const simpSinZona = simps.filter((s) => !zonaEfectiva(s.zona));
  const colegios = await enPool(simpSinZona, 6, (s) => colegioDesdePadron(normalizarCedula(s.cedula)));
  const filasSimp = simpSinZona.map((s, i) => {
    const c = normalizarCedula(s.cedula);
    const fecha = aFecha(s.fechaRegistro);
    const zonaPadron = zonaDeColegio(colegios[i]);
    let reg = s.registradoPor || "(vacío)";
    if (uids.has(reg)) reg = `activista: ${nombrePorUid[reg]}`;
    else if (reg !== "Página Pública" && reg !== "(vacío)") reg = `uid inexistente: ${reg}`;
    return {
      s,
      c,
      esUsuario: Boolean(s.usuarioId) || cedulasDeUsuarios.has(c),
      literal: String(s.zona || "").trim().toLowerCase() === "sin asignar",
      periodo: !fecha
        ? "sin fecha"
        : fecha < FECHA_ZONA_OBLIGATORIA
          ? "antes de exigir zona (2026-09-14)"
          : "DESPUÉS de exigir zona (¿hueco?)",
      reg,
      recuperable: zonaPadron ? `sí → ${zonaPadron}` : colegios[i] ? `no (colegio ${colegios[i]} fuera de zonas.json)` : "no (no está en padrón)",
      tieneSector: Boolean(s.sector || s.subsector),
    };
  });

  console.log(`\n2b) SIMPATIZANTES "POR ASIGNAR" (gráfica de zonas): ${simpSinZona.length}`);
  console.log(`  de ellos son también cuenta de usuario: ${filasSimp.filter((f) => f.esUsuario).length}`);
  console.log(`  con el literal "Sin Asignar" aún en BD: ${filasSimp.filter((f) => f.literal).length}`);
  console.log(`  con sector/subsector cargado: ${filasSimp.filter((f) => f.tieneSector).length}`);
  imprimirConteo("por fecha de registro", contar(filasSimp, (f) => f.periodo));
  imprimirConteo("por quién lo registró", contar(filasSimp, (f) => f.reg));
  imprimirConteo("¿recuperable desde el padrón?", contar(filasSimp, (f) => f.recuperable.startsWith("sí") ? "sí" : f.recuperable.replace(/colegio \S+/, "colegio")));
  const despues = filasSimp.filter((f) => f.periodo.startsWith("DESPUÉS"));
  if (despues.length) {
    console.log("\n  Registrados DESPUÉS de exigir zona (revisar por qué entraron sin ella):");
    for (const f of despues)
      console.log(`    ${f.s.id}  ${f.c}  ${fmt(aFecha(f.s.fechaRegistro))}  ${f.reg}  [${Object.keys(f.s).sort().join(",")}]`);
  }
  if (DETALLE) {
    console.log("\n  Detalle:");
    for (const f of filasSimp)
      console.log(`    ${f.s.id}  ${f.c || "—"}  ${fmt(aFecha(f.s.fechaRegistro))}  ${f.s.nombre || ""}  | ${f.reg} | padrón: ${f.recuperable}`);
  }

  // ---------------- 3. Cruce ----------------
  const simpDeUsuarioSinZona = filasSimp.filter((f) => f.esUsuario).length;
  console.log("\n3) CRUCE");
  console.log(`  Simpatizantes sin zona que NO son usuarios: ${simpSinZona.length - simpDeUsuarioSinZona} (nunca aparecen en Gestión de Usuarios)`);
  console.log(`  Usuarios sin zona por no tener cédula: ${porAsignarUsers.filter((x) => !x.c || x.c.length !== 11).length} (nunca aparecen en la gráfica)`);
  console.log("\nListo. No se escribió nada en Firestore.");
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
