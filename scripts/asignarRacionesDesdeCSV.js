/**
 * asignarRacionesDesdeCSV.js
 *
 * Carga asignaciones de raciones navideñas desde un CSV y escribe el campo
 * `raciones` en la colección `users`, en el formato que consume el módulo
 * "Raciones Navideñas" (ManageRaciones.js): un array de { tipo, cantidad }
 * con tipo en { saco, canasta, bono }.
 *
 * CSV esperado (cabecera): Zona,nombre,telefono,Asignacion
 *   - "Asignacion" es texto libre: "3 sacos y una canasta", "1 saco", etc.
 *     Se interpretan números y las palabras un/una..diez, y el typo "casta"
 *     se trata como "canasta".
 *
 * MATCH contra `users`: por nombre normalizado (sin acentos, sin apodos entre
 * paréntesis, soporta "APELLIDO, NOMBRE") y/o por teléfono. Solo se actualiza
 * si hay UNA única coincidencia; los casos ambiguos o sin match se reportan y
 * se saltan (nunca se adivina).
 *
 * SEGURIDAD / REVERSIBILIDAD (igual que el resto de scripts del repo):
 *   - Por defecto = DRY-RUN: no escribe nada, solo muestra el plan.
 *   - --apply escribe; ANTES vuelca backups/raciones_<timestamp>.jsonl con
 *     { id, nombre, before, after } por doc tocado.
 *   - Cada doc escrito se marca con racionesActualizadasEn (timestamp ISO).
 *   - --revert <ruta.jsonl> repone los valores `before` (y quita la marca).
 *
 * USO:
 *   node scripts/asignarRacionesDesdeCSV.js "<ruta.csv>"            # dry-run
 *   node scripts/asignarRacionesDesdeCSV.js "<ruta.csv>" --apply    # escribe
 *   node scripts/asignarRacionesDesdeCSV.js --revert backups/raciones_X.jsonl --apply
 */
const fs = require("fs");
const path = require("path");
const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const DEFAULT_SA = "politicard-cfd-firebase-adminsdk-fbsvc-0dfcb72afa.json";
const TIPOS = ["saco", "canasta", "bono"];

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const iRevert = args.indexOf("--revert");
const REVERT_PATH = iRevert >= 0 ? args[iRevert + 1] : null;
// La ruta del CSV es el primer argumento que no es una bandera (ni el valor
// que sigue a --revert).
const CSV_PATH = args.find(
  (a, i) => !a.startsWith("--") && !(iRevert >= 0 && i === iRevert + 1)
);

function resolverServiceAccount() {
  const env =
    process.env.SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const ruta = env ? path.resolve(env) : path.resolve(__dirname, "..", DEFAULT_SA);
  // eslint-disable-next-line import/no-dynamic-require, global-require
  return require(ruta);
}

initializeApp({ credential: cert(resolverServiceAccount()) });
const db = getFirestore();

// --- CSV (respeta comillas dobles) ---
function parseCSV(texto) {
  const filas = [];
  let campo = "", fila = [], enComillas = false;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (enComillas) {
      if (c === '"' && texto[i + 1] === '"') { campo += '"'; i++; }
      else if (c === '"') enComillas = false;
      else campo += c;
    } else if (c === '"') enComillas = true;
    else if (c === ",") { fila.push(campo); campo = ""; }
    else if (c === "\n") { fila.push(campo); filas.push(fila); fila = []; campo = ""; }
    else if (c === "\r") { /* skip */ }
    else campo += c;
  }
  if (campo.length || fila.length) { fila.push(campo); filas.push(fila); }
  return filas;
}

function normNombre(s) {
  if (!s) return "";
  let t = String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  t = t.replace(/\([^)]*\)/g, " ");
  if (t.includes(",")) { const [a, b] = t.split(","); t = `${b} ${a}`; }
  return t.replace(/[^a-z0-9ñ ]/g, " ").replace(/\s+/g, " ").trim();
}
const normTel = (s) => String(s || "").replace(/\D/g, "");

const NUM = { un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };
function parseAsignacion(txt) {
  const acum = { saco: 0, canasta: 0, bono: 0 };
  const warns = [];
  const t = String(txt || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const re = /(\d+|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(sacos?|canastas?|castas?|bonos?)/g;
  let m, hit = false;
  while ((m = re.exec(t))) {
    hit = true;
    const n = /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : NUM[m[1]];
    const tipo = m[2];
    if (tipo.startsWith("saco")) acum.saco += n;
    else if (tipo.startsWith("canasta")) acum.canasta += n;
    else if (tipo.startsWith("casta")) { acum.canasta += n; warns.push(`"casta"→canasta`); }
    else if (tipo.startsWith("bono")) acum.bono += n;
  }
  if (!hit && t.trim()) warns.push("NO INTERPRETADO");
  // A array [{tipo, cantidad}] en orden fijo saco, canasta, bono.
  const raciones = TIPOS.filter((k) => acum[k] > 0).map((k) => ({ tipo: k, cantidad: acum[k] }));
  return { raciones, warns };
}
const fmt = (r) => r.map((x) => `${x.cantidad} ${x.tipo}`).join(", ") || "—";

async function cargarUsuarios() {
  const snap = await db.collection("users").get();
  const users = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const porNombre = {}, porTel = {};
  for (const u of users) {
    const nn = normNombre(u.nombre); if (nn) (porNombre[nn] ||= []).push(u);
    const tt = normTel(u.telefono); if (tt) (porTel[tt] ||= []).push(u);
  }
  return { users, porNombre, porTel };
}

async function doRevert() {
  const lineas = fs.readFileSync(REVERT_PATH, "utf8").split("\n").filter(Boolean);
  console.log(`REVERT desde ${REVERT_PATH}: ${lineas.length} doc(s). ${APPLY ? "APLICANDO" : "DRY-RUN"}`);
  for (const l of lineas) {
    const { id, nombre, before } = JSON.parse(l);
    console.log(`  ${nombre} (${id}) -> raciones=${before === undefined ? "(eliminar campo)" : fmt(before)}`);
    if (APPLY) {
      const ref = db.collection("users").doc(id);
      if (before === undefined) {
        await ref.update({ raciones: FieldValue.delete(), racionesActualizadasEn: FieldValue.delete() });
      } else {
        await ref.update({ raciones: before, racionesActualizadasEn: FieldValue.delete() });
      }
    }
  }
  console.log(APPLY ? "Revert aplicado." : "Dry-run (usa --apply para revertir de verdad).");
}

async function main() {
  if (REVERT_PATH) return doRevert();
  if (!CSV_PATH) { console.error("Falta la ruta del CSV."); process.exit(1); }

  const filas = parseCSV(fs.readFileSync(CSV_PATH, "utf8"));
  filas.shift(); // cabecera
  const { porNombre, porTel } = await cargarUsuarios();

  const plan = []; // { u, raciones }
  const problemas = [];
  for (const fila of filas) {
    if (fila.length < 4) continue;
    const [, nombre, telefono, asign] = fila;
    if (!nombre || !nombre.trim()) continue;
    const nn = normNombre(nombre), tt = normTel(telefono);
    const { raciones, warns } = parseAsignacion(asign);

    const cand = [...new Set([...(porNombre[nn] || []), ...(porTel[tt] || [])])];
    if (cand.length === 1 && raciones.length) {
      plan.push({ u: cand[0], raciones, nombre, warns });
    } else {
      problemas.push({ nombre, telefono, asign, motivo: cand.length === 0 ? "SIN MATCH" : cand.length > 1 ? "AMBIGUO" : "ASIGNACION VACIA" });
    }
  }

  console.log(`\n== PLAN (${APPLY ? "APLICAR" : "DRY-RUN"}) ==\n`);
  for (const p of plan) {
    console.log(`  ${p.nombre}  [uid=${p.u.id} ced=${p.u.cedula || "SIN"}]`);
    console.log(`      raciones -> ${fmt(p.raciones)}${p.warns.length ? "  ⚠ " + p.warns.join("; ") : ""}`);
  }
  if (problemas.length) {
    console.log(`\n  ⚠ NO SE TOCAN (${problemas.length}):`);
    for (const x of problemas) console.log(`      [${x.motivo}] ${x.nombre} (${x.telefono}) "${x.asign}"`);
  }
  console.log(`\n  Total a escribir: ${plan.length}. Sin tocar: ${problemas.length}.`);

  if (!APPLY) { console.log("\nDRY-RUN: no se escribió nada. Añade --apply para aplicar."); return; }

  // Backup antes de escribir.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.resolve(__dirname, "..", "backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `raciones_${stamp}.jsonl`);
  const outLines = plan.map((p) => JSON.stringify({ id: p.u.id, nombre: p.nombre, before: p.u.raciones, after: p.raciones }));
  fs.writeFileSync(backupPath, outLines.join("\n") + "\n");
  console.log(`\nBackup: ${backupPath}`);

  let ok = 0;
  for (const p of plan) {
    await db.collection("users").doc(p.u.id).update({
      raciones: p.raciones,
      racionesActualizadasEn: new Date().toISOString(),
    });
    ok++;
  }
  console.log(`Escritos ${ok}/${plan.length} docs en users.`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
