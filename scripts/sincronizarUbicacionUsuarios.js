/**
 * sincronizarUbicacionUsuarios.js
 *
 * Copia la ubicación electoral (zona, sector, subsector, recinto, colegio) de
 * cada documento de `users` a su(s) simpatizante(s) vinculado(s) (misma
 * cédula o usuarioId).
 *
 * POR QUÉ: el modal de edición de Gestión de Usuarios guardaba la ubicación
 * solo en `users`, pero la gráfica "Distribución por Zona" cuenta
 * `simpatizantes`. Resultado (2026-12-10): 33 personas con zona en su usuario
 * salían "Por Asignar" en la gráfica (53 allí contra 19 en Gestión de
 * Usuarios). El modal ya se corrigió; esto arregla lo que quedó desfasado.
 *
 * REGLAS (decididas por el usuario el 2026-12-10: gana el dato del formulario):
 *   - RELLENA campos vacíos del simpatizante con el valor del usuario.
 *   - ZONA distinta: la del usuario solo se escribe en `users` desde el modal de
 *     edición (formulario). Si la del simpatizante es AUTOMÁTICA (marcas
 *     zonaAutoasignada del trigger viejo, ubicacionRellenadaDesdePadron o
 *     zonaCorregida="padron", que la derivan del colegio), se SOBRESCRIBE con la
 *     del usuario. Si no tiene marca automática (ambas de formulario), no se
 *     toca y se reporta.
 *   - Otros campos distintos (sector, subsector...): no se tocan, se reportan.
 *   - Por defecto DRY-RUN. --apply escribe, y antes vuelca
 *     backups/sincronizarUbicacion_<timestamp>.jsonl con { id, before, after }.
 *   - Cada doc escrito se marca con ubicacionSincronizadaDesdeUsuario (uid) y
 *     ubicacionSincronizadaEn.
 *   - --revert <archivo.jsonl> [--apply] repone los valores anteriores.
 *
 * USO:
 *   node scripts/sincronizarUbicacionUsuarios.js
 *   node scripts/sincronizarUbicacionUsuarios.js --apply
 *   node scripts/sincronizarUbicacionUsuarios.js --revert backups/x.jsonl --apply
 */

const fs = require("fs");
const path = require("path");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const DEFAULT_SA = "politicard-cfd-firebase-adminsdk-fbsvc-0dfcb72afa.json";
const CAMPOS = ["zona", "sector", "subsector", "recinto", "colegioElectoral"];
const MARCAS = ["ubicacionSincronizadaDesdeUsuario", "ubicacionSincronizadaEn"];

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const iRevert = args.indexOf("--revert");
const REVERT_PATH = iRevert >= 0 ? args[iRevert + 1] : null;
if (iRevert >= 0 && !REVERT_PATH) {
  console.error("Falta la ruta del backup: --revert <archivo.jsonl>");
  process.exit(1);
}

function resolverServiceAccount() {
  const env =
    process.env.SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const ruta = env ? path.resolve(env) : path.resolve(__dirname, "..", DEFAULT_SA);
  // eslint-disable-next-line import/no-dynamic-require, global-require
  return require(ruta);
}

initializeApp({ credential: cert(resolverServiceAccount()) });
const db = getFirestore();

/** ¿La zona del simpatizante la puso un proceso automático (no un formulario)? */
function zonaAutomatica(d) {
  if (d.ubicacionSincronizadaDesdeUsuario) return false; // ya vino del usuario
  return Boolean(
    d.zonaAutoasignada || d.ubicacionRellenadaDesdePadron || d.zonaCorregida === "padron"
  );
}

const normalizarCedula = (c) => String(c || "").replace(/\D/g, "");

/** Valor útil de un campo; "Sin Asignar"/"Desconocido" cuentan como vacío. */
function valor(v) {
  const t = String(v ?? "").trim();
  return ["sin asignar", "desconocido"].includes(t.toLowerCase()) ? "" : t;
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
}

async function escribirEnLotes(ops) {
  for (let i = 0; i < ops.length; i += 400) {
    const batch = db.batch();
    for (const { ref, data } of ops.slice(i, i + 400)) batch.update(ref, data);
    await batch.commit();
  }
}

async function revertir() {
  const lineas = fs.readFileSync(REVERT_PATH, "utf8").split("\n").filter(Boolean);
  const ops = lineas.map((l) => {
    const { id, before } = JSON.parse(l);
    const data = {};
    for (const c of CAMPOS) if (c in before) data[c] = before[c] ?? FieldValue.delete();
    for (const m of MARCAS) data[m] = FieldValue.delete();
    return { ref: db.collection("simpatizantes").doc(id), data };
  });
  console.log(`${APPLY ? "Revirtiendo" : "[DRY-RUN] Se revertirían"} ${ops.length} simpatizantes.`);
  if (APPLY) await escribirEnLotes(ops);
}

async function sincronizar() {
  const [usersSnap, simpSnap] = await Promise.all([
    db.collection("users").get(),
    db.collection("simpatizantes").get(),
  ]);

  const simpsPorCed = {};
  const simpsPorUid = {};
  simpSnap.forEach((d) => {
    const s = { id: d.id, ref: d.ref, data: d.data() };
    const c = normalizarCedula(s.data.cedula);
    if (c) (simpsPorCed[c] = simpsPorCed[c] || []).push(s);
    if (s.data.usuarioId) (simpsPorUid[s.data.usuarioId] = simpsPorUid[s.data.usuarioId] || []).push(s);
  });

  const planes = [];
  const conflictos = [];
  let usuariosSinSimp = 0;
  let sobrescritas = 0;

  usersSnap.forEach((d) => {
    const u = d.data();
    if (!CAMPOS.some((c) => valor(u[c]))) return;
    const c = normalizarCedula(u.cedula);
    const vinculados = new Map();
    for (const s of [...((c && simpsPorCed[c]) || []), ...(simpsPorUid[d.id] || [])])
      vinculados.set(s.id, s);
    if (!vinculados.size) {
      usuariosSinSimp++;
      return;
    }
    for (const s of vinculados.values()) {
      const after = {};
      const before = {};
      for (const campo of CAMPOS) {
        const vu = valor(u[campo]);
        const vs = valor(s.data[campo]);
        if (!vu) continue;
        if (!vs) {
          after[campo] = vu;
          before[campo] = s.data[campo] ?? null;
        } else if (vu !== vs && campo === "zona" && zonaAutomatica(s.data)) {
          after[campo] = vu;
          before[campo] = s.data[campo] ?? null;
          sobrescritas++;
        } else if (vu !== vs) {
          conflictos.push({ simp: s.id, uid: d.id, nombre: u.nombre, campo, usuario: vu, simpatizante: vs });
        }
      }
      if (Object.keys(after).length) planes.push({ id: s.id, ref: s.ref, uid: d.id, nombre: u.nombre, cedula: c, before, after });
    }
  });

  const conZona = planes.filter((p) => "zona" in p.after);
  console.log("=".repeat(70));
  console.log(APPLY ? "MODO APPLY: se escribirá en Firestore" : "DRY-RUN: no se escribe nada (usa --apply)");
  console.log("=".repeat(70));
  console.log(`Simpatizantes a escribir: ${planes.length}  (reciben zona: ${conZona.length})`);
  console.log(`  de ellas, zonas automáticas reemplazadas por la del formulario: ${sobrescritas}`);
  console.log(`Usuarios con ubicación pero sin simpatizante vinculado: ${usuariosSinSimp}`);
  console.log(`Conflictos (ambos con valor distinto, NO se tocan): ${conflictos.length}`);
  for (const p of planes) {
    const cambios = Object.entries(p.after).map(([k, v]) => `${k}: "${p.before[k] ?? ""}" → "${v}"`).join("; ");
    console.log(`  ${p.id}  ${p.cedula}  ${p.nombre || ""}  | ${cambios}`);
  }
  if (conflictos.length) {
    console.log("\nConflictos para revisión manual:");
    for (const x of conflictos)
      console.log(`  simp ${x.simp} / user ${x.uid} ${x.nombre || ""}  ${x.campo}: usuario="${x.usuario}" simpatizante="${x.simpatizante}"`);
  }

  if (!APPLY || !planes.length) return;

  const backup = path.resolve(__dirname, "..", "backups", `sincronizarUbicacion_${stamp()}.jsonl`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.writeFileSync(backup, planes.map((p) => JSON.stringify({ id: p.id, uid: p.uid, cedula: p.cedula, before: p.before, after: p.after })).join("\n") + "\n");
  console.log(`\nBackup: ${backup}`);

  await escribirEnLotes(
    planes.map((p) => ({
      ref: p.ref,
      data: {
        ...p.after,
        ubicacionSincronizadaDesdeUsuario: p.uid,
        ubicacionSincronizadaEn: FieldValue.serverTimestamp(),
      },
    }))
  );
  console.log(`Escritos ${planes.length} simpatizantes.`);
}

(REVERT_PATH ? revertir() : sincronizar())
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
