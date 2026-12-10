/**
 * corregirZonasSinAsignar.js
 *
 * Corrige los simpatizantes que la gráfica "Distribución por Zona Electoral"
 * muestra como "Sin Asignar" o "Por Asignar":
 *
 *   - "Sin Asignar": zona con el texto literal "Sin Asignar" (y recinto
 *     "Desconocido"). Lo escribía el trigger antiguo asignarZonaYRecinto
 *     (eliminado en 7ad8ec8) cuando el colegio no aparecía en zonas.json.
 *   - "Por Asignar": zona vacía. La etiqueta la pone la gráfica, no está en BD.
 *
 * QUÉ HACE (por cada simpatizante con zona vacía o "Sin Asignar"):
 *   1. Busca su cédula en el padrón (colección `votantes`, doc-id con y sin
 *      guiones) y toma el `origen` (colegio) del padrón.
 *   2. Si ese colegio está en functions/zonas.json -> SOBRESCRIBE
 *      colegioElectoral, zona y recinto con los del padrón. Aquí el padrón
 *      manda sobre lo que se escribió a mano (NO, NA, números mal escritos...).
 *   3. Si no se puede recuperar y la zona es "Sin Asignar" -> deja zona en ""
 *      (y recinto "" si era "Desconocido"). El colegio cargado se conserva tal
 *      cual para revisión manual.
 *   4. Zona vacía sin dato en padrón -> no se toca.
 *
 * También limpia "Sin Asignar"/"Desconocido" en la colección `users` (la vista
 * de usuarios toma la zona del simpatizante solo si la del usuario está vacía,
 * así que un literal ahí taparía la zona corregida).
 *
 * NO asigna zonas por sector/subsector: medido contra los datos, esa relación
 * acierta ~68 % (subsector) / ~48 % (sector). Eso queda para revisión manual.
 *
 * SEGURIDAD / REVERSIBILIDAD:
 *   - Por defecto = DRY-RUN: no escribe nada, solo reporta.
 *   - --apply escribe; ANTES vuelca backups/corregirZonas_<timestamp>.jsonl
 *     (gitignored) con { coleccion, id, cedula, before, after } por doc.
 *   - Cada doc escrito se marca con zonaCorregida: "padron" | "limpieza" y
 *     zonaCorregidaEn (timestamp).
 *   - --revert <ruta.jsonl> repone los valores `before` del backup y quita las
 *     marcas de auditoría (también respeta DRY-RUN salvo que se pase --apply).
 *
 * USO:
 *   node scripts/corregirZonasSinAsignar.js                         # dry-run
 *   node scripts/corregirZonasSinAsignar.js --apply                 # escribe
 *   node scripts/corregirZonasSinAsignar.js --revert backups/x.jsonl          # dry-run del revert
 *   node scripts/corregirZonasSinAsignar.js --revert backups/x.jsonl --apply  # revierte
 *
 * Requiere la service account (gitignored) en la raíz del repo, o su ruta en la
 * env var GOOGLE_APPLICATION_CREDENTIALS / SERVICE_ACCOUNT.
 */

const fs = require("fs");
const path = require("path");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const zonasData = require("../functions/zonas.json");

// ------------------------------ Config ------------------------------
const DEFAULT_SA = "politicard-cfd-firebase-adminsdk-fbsvc-0dfcb72afa.json";
const COLECCION_SIMP = "simpatizantes";
const COLECCION_USERS = "users";
const COLECCION_VOTANTES = "votantes";
const CONCURRENCIA = 6;

const ZONA_LITERAL = "Sin Asignar";
const RECINTO_LITERAL = "Desconocido";

// --------------------------- CLI flags ------------------------------
const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const DRY_RUN = !APPLY;
const iRevert = args.indexOf("--revert");
const REVERT_PATH = iRevert >= 0 ? args[iRevert + 1] : null;
if (iRevert >= 0 && !REVERT_PATH) {
  console.error("Falta la ruta del backup: --revert <archivo.jsonl>");
  process.exit(1);
}

// ----------------------- Init Admin SDK -----------------------------
function resolverServiceAccount() {
  const env =
    process.env.SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const ruta = env
    ? path.resolve(env)
    : path.resolve(__dirname, "..", DEFAULT_SA);
  // eslint-disable-next-line import/no-dynamic-require, global-require
  return require(ruta);
}

initializeApp({ credential: cert(resolverServiceAccount()) });
const db = getFirestore();

// ----------------------------- Helpers ------------------------------

function esZonaLiteral(valor) {
  return String(valor || "").trim().toLowerCase() === ZONA_LITERAL.toLowerCase();
}

function esRecintoLiteral(valor) {
  return (
    String(valor || "").trim().toLowerCase() === RECINTO_LITERAL.toLowerCase()
  );
}

function zonaVacia(valor) {
  return valor === null || valor === undefined || String(valor).trim() === "";
}

function normalizarCedula(cedula) {
  return String(cedula || "").replace(/\D/g, "");
}

function conGuiones(cedulaLimpia) {
  if (cedulaLimpia.length !== 11) return null;
  return cedulaLimpia.replace(/^(\d{3})(\d{7})(\d{1})$/, "$1-$2-$3");
}

function limpiarColegio(colegio) {
  return String(colegio || "")
    .replace(/(\.pdf|\.xlsx|\.xls)/gi, "")
    .trim();
}

/** Colegio (`origen`) del padrón para una cédula, o "" si no está. */
async function colegioDesdePadron(cedulaLimpia) {
  if (cedulaLimpia.length !== 11) return "";
  const ref = db.collection(COLECCION_VOTANTES);
  const guiones = conGuiones(cedulaLimpia);

  let snap = guiones ? await ref.doc(guiones).get() : null;
  if (!snap || !snap.exists) snap = await ref.doc(cedulaLimpia).get();
  if (!snap.exists) return "";

  const data = snap.data() || {};
  return limpiarColegio(data.origen || data.ORIGEN || data.colegio || "");
}

/** { zona, recinto } desde zonas.json (exacto o padStart(4,'0')), o nulls. */
function derivarZonaYRecinto(colegioLimpio) {
  const buscado = limpiarColegio(colegioLimpio);
  if (!buscado) return { zona: null, recinto: null };

  for (const z of zonasData) {
    for (const centro of z.centros) {
      const match = centro.padrones.some((padronFile) => {
        const padronLimpio = limpiarColegio(padronFile);
        return (
          padronLimpio === buscado || padronLimpio === buscado.padStart(4, "0")
        );
      });
      if (match) return { zona: z.zona, recinto: centro.nombre };
    }
  }
  return { zona: null, recinto: null };
}

async function runPool(items, limit, fn) {
  const resultados = new Array(items.length);
  let siguiente = 0;
  async function worker() {
    while (siguiente < items.length) {
      const i = siguiente++;
      resultados[i] = await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return resultados;
}

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .slice(0, 19);
}

// ----------------------------- Plan ------------------------------

/** Plan para un simpatizante con zona vacía o "Sin Asignar". */
async function planificarSimpatizante(docSnap) {
  const data = docSnap.data() || {};
  const cedula = normalizarCedula(data.cedula);
  const grupo = esZonaLiteral(data.zona) ? "Sin Asignar" : "Por Asignar";
  const base = { coleccion: COLECCION_SIMP, id: docSnap.id, cedula, grupo };

  const colegioPadron = await colegioDesdePadron(cedula);
  const { zona, recinto } = derivarZonaYRecinto(colegioPadron);

  if (zona) {
    const after = { colegioElectoral: colegioPadron, zona, recinto };
    const before = {
      colegioElectoral: data.colegioElectoral ?? null,
      zona: data.zona ?? null,
      recinto: data.recinto ?? null,
    };
    return { ...base, estado: "padron", before, after };
  }

  if (grupo === "Sin Asignar") {
    const after = { zona: "" };
    const before = { zona: data.zona ?? null };
    if (esRecintoLiteral(data.recinto)) {
      after.recinto = "";
      before.recinto = data.recinto;
    }
    return {
      ...base,
      estado: "limpieza",
      motivo: colegioPadron
        ? `colegio del padrón "${colegioPadron}" sin zona en catálogo`
        : "cédula no está en el padrón",
      colegioCargado: data.colegioElectoral ?? "",
      before,
      after,
    };
  }

  return {
    ...base,
    estado: "sinCambio",
    motivo: cedula ? "cédula no está en el padrón" : "sin cédula",
  };
}

/** Plan para un usuario con zona/recinto literal. */
function planificarUsuario(docSnap) {
  const data = docSnap.data() || {};
  const after = { zona: "" };
  const before = { zona: data.zona ?? null };
  if (esRecintoLiteral(data.recinto)) {
    after.recinto = "";
    before.recinto = data.recinto;
  }
  return {
    coleccion: COLECCION_USERS,
    id: docSnap.id,
    cedula: normalizarCedula(data.cedula),
    estado: "limpieza",
    before,
    after,
  };
}

// ----------------------------- Corrección ------------------------------

async function corregir() {
  console.log(
    `\n=== Corrección de zonas "Sin Asignar" / "Por Asignar" — modo ${
      DRY_RUN ? "DRY-RUN (no escribe)" : "APPLY (ESCRIBE)"
    } ===\n`
  );

  const simpSnap = await db.collection(COLECCION_SIMP).get();
  const objetivo = simpSnap.docs.filter((d) => {
    const z = d.data().zona;
    return zonaVacia(z) || esZonaLiteral(z);
  });
  console.log(`Simpatizantes totales:              ${simpSnap.size}`);
  console.log(`Con zona vacía o "Sin Asignar":     ${objetivo.length}`);

  const planesSimp = await runPool(objetivo, CONCURRENCIA, planificarSimpatizante);

  const usersSnap = await db.collection(COLECCION_USERS).get();
  const planesUsers = usersSnap.docs
    .filter((d) => esZonaLiteral(d.data().zona))
    .map(planificarUsuario);

  const porPadron = planesSimp.filter((p) => p.estado === "padron");
  const limpieza = planesSimp.filter((p) => p.estado === "limpieza");
  const sinCambio = planesSimp.filter((p) => p.estado === "sinCambio");

  console.log(`\n--- ${porPadron.length} simpatizante(s) con zona recuperada del padrón ---`);
  for (const p of porPadron) {
    console.log(
      `  [${p.grupo}] ${p.cedula} ${p.id}: colegio "${p.before.colegioElectoral ?? ""}" -> "${p.after.colegioElectoral}", ` +
        `zona -> "${p.after.zona}", recinto -> "${p.after.recinto}"`
    );
  }

  console.log(`\n--- ${limpieza.length} simpatizante(s) "Sin Asignar" que quedan sin zona (se limpia el literal) ---`);
  for (const p of limpieza) {
    console.log(
      `  ${p.cedula || "sin-cédula"} ${p.id}: colegio cargado "${p.colegioCargado}" (${p.motivo}); ` +
        `campos -> ${Object.keys(p.after).join(", ")} = ""`
    );
  }

  console.log(`\n--- ${sinCambio.length} simpatizante(s) con zona vacía sin dato en padrón (no se tocan) ---`);
  for (const p of sinCambio) {
    console.log(`  ${p.cedula || "sin-cédula"} ${p.id}: ${p.motivo}`);
  }

  console.log(`\n--- ${planesUsers.length} usuario(s) con zona "${ZONA_LITERAL}" (se limpia el literal) ---`);
  for (const p of planesUsers) {
    console.log(`  ${p.cedula || "sin-cédula"} ${p.id}: campos -> ${Object.keys(p.after).join(", ")} = ""`);
  }

  const aEscribir = [...porPadron, ...limpieza, ...planesUsers];

  if (!DRY_RUN && aEscribir.length > 0) {
    const dirBackups = path.resolve(__dirname, "..", "backups");
    fs.mkdirSync(dirBackups, { recursive: true });
    const backupPath = path.join(dirBackups, `corregirZonas_${stamp()}.jsonl`);

    // 1) Backup ANTES de escribir.
    const lineas = aEscribir
      .map((p) =>
        JSON.stringify({
          coleccion: p.coleccion,
          id: p.id,
          cedula: p.cedula,
          before: p.before,
          after: p.after,
        })
      )
      .join("\n");
    fs.writeFileSync(backupPath, lineas + "\n", "utf8");
    console.log(`\nBackup escrito -> ${backupPath}`);

    // 2) Updates + marca de auditoría.
    let escritos = 0;
    await runPool(aEscribir, CONCURRENCIA, async (p) => {
      await db
        .collection(p.coleccion)
        .doc(p.id)
        .update({
          ...p.after,
          zonaCorregida: p.estado,
          zonaCorregidaEn: FieldValue.serverTimestamp(),
        });
      escritos++;
    });
    console.log(`Escritos ${escritos} doc(s).`);
  }

  console.log("\n=========== RESUMEN ===========");
  console.log(`Simpatizantes revisados:                 ${planesSimp.length}`);
  console.log(`  - zona recuperada del padrón:          ${porPadron.length}`);
  console.log(`  - "Sin Asignar" limpiado a vacío:      ${limpieza.length}`);
  console.log(`  - zona vacía sin cambio:               ${sinCambio.length}`);
  console.log(`Usuarios con literal limpiado:           ${planesUsers.length}`);
  console.log(`Total de docs a escribir:                ${aEscribir.length}`);
  if (DRY_RUN) {
    console.log("\n(DRY-RUN: no se escribió nada. Repite con --apply para aplicar.)");
  }
  console.log("===============================\n");
}

// ----------------------------- Revert ------------------------------

async function revertir(rutaBackup) {
  console.log(
    `\n=== Revert desde ${rutaBackup} — modo ${
      DRY_RUN ? "DRY-RUN (no escribe)" : "APPLY (ESCRIBE)"
    } ===\n`
  );
  const entradas = fs
    .readFileSync(path.resolve(rutaBackup), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));

  for (const e of entradas) {
    // null en `before` = el campo no existía: se borra.
    const update = {};
    for (const [k, v] of Object.entries(e.before)) {
      update[k] = v === null ? FieldValue.delete() : v;
    }
    update.zonaCorregida = FieldValue.delete();
    update.zonaCorregidaEn = FieldValue.delete();
    console.log(`  ${e.coleccion}/${e.id}: repone ${JSON.stringify(e.before)}`);
    if (!DRY_RUN) await db.collection(e.coleccion).doc(e.id).update(update);
  }
  console.log(`\n${entradas.length} doc(s) ${DRY_RUN ? "se revertirían" : "revertidos"}.`);
  if (DRY_RUN) console.log("(DRY-RUN: repite con --apply para revertir.)\n");
}

(REVERT_PATH ? revertir(REVERT_PATH) : corregir())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Error fatal:", err);
    process.exit(1);
  });
