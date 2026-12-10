const { onCall, HttpsError } = require("firebase-functions/v2/https");
const {
  onDocumentCreated,
  onDocumentDeleted,
} = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
const { logger } = require("firebase-functions");
const admin = require("firebase-admin");
const { FieldValue, GeoPoint } = require("firebase-admin/firestore");
const crypto = require("crypto");
const { Resend } = require("resend");

// Importación específica para Triggers de Auth (Aún usan v1)
const { user } = require("firebase-functions/v1/auth");

// Importar plantillas de email
const {
  getSimpatizanteWelcomeTemplate,
  getUserWelcomeTemplate,
  getPasswordResetTemplate,
  getGoalNotificationTemplate
} = require("./emailTemplates");

admin.initializeApp();

// Normaliza una cédula al estándar de almacenamiento: SOLO dígitos, sin guiones
// ni espacios. Debe usarse antes de CUALQUIER escritura/consulta por cédula para
// evitar duplicados por diferencias de formato. (Gemelo de src/constants.js.)
const normalizarCedula = (cedula) =>
  (cedula === null || cedula === undefined ? "" : String(cedula)).replace(/\D/g, "");

// Una cédula = un usuario. Devuelve el doc de `users` que ya tiene esa cédula
// (normalizada) o null. Todo flujo que crea usuarios debe consultarlo ANTES de
// crear la cuenta en Auth: si el email es real (no el sintético
// <cedula>@cedula.temp), Auth no detecta que la persona ya tiene cuenta.
// Formatos con los que puede estar guardada una cédula: normalizada y, en
// registros antiguos, con guiones (001-1234567-8).
const formatosCedula = (cedulaNorm) => {
  const guiones = cedulaNorm.replace(/^(\d{3})(\d{7})(\d)$/, "$1-$2-$3");
  return guiones === cedulaNorm ? [cedulaNorm] : [cedulaNorm, guiones];
};

const buscarUsuarioPorCedula = async (cedulaNorm) => {
  const formatos = formatosCedula(cedulaNorm);
  const snap = await admin
    .firestore()
    .collection("users")
    .where("cedula", "in", formatos)
    .limit(1)
    .get();
  return snap.empty ? null : snap.docs[0];
};

const errorCedulaDuplicada = (existente) =>
  new HttpsError(
    "already-exists",
    `Ya existe un usuario con esa cédula (${existente.data().nombre || existente.id}).`
  );

// Configuración Global (V2)
setGlobalOptions({
  region: "us-central1",
  memory: "512MiB",
  cors: true,
});

// Secretos para Resend
const resendApiKey = defineSecret("RESEND_API_KEY");

// Configuración de Resend
let resendClient;

// =========================================================================
// 1. AUTH TRIGGER: CREAR PERFIL AUTOMÁTICO Y ENVIAR CORREO DE BIENVENIDA
// =========================================================================
exports.createProfileForProvider = user().onCreate(async (userRecord) => {
  // Solo para proveedores externos (Google/Apple). Las cuentas con contraseña
  // las crean createUserAdmin/registerAppUser, que escriben el perfil completo;
  // si este trigger se adelantaba, dejaba un "Usuario Sin Nombre" y un correo
  // de bienvenida de más.
  const esFederado = (userRecord.providerData || []).some(
    (p) => p.providerId && p.providerId !== "password"
  );
  if (!esFederado) return;

  const db = admin.firestore();
  const userRef = db.collection("users").doc(userRecord.uid);

  try {
    const userData = {
      uid: userRecord.uid,
      nombre: userRecord.displayName || "Usuario Sin Nombre",
      email: userRecord.email,
      fotoUrl: userRecord.photoURL || null,
      rol: "multiplicador", // Rol por defecto
      cedula: null,
      registrationCount: 0, // Inicializamos contador
      createdAt: FieldValue.serverTimestamp(),
      lastActivity: FieldValue.serverTimestamp(),
      metodoRegistro: "google",
    };

    // Anti-carrera: este trigger (onCreate de Auth) puede ejecutarse en paralelo
    // con createUserAdmin, que escribe el mismo doc con la cédula/rol correctos.
    // Con una transacción, si el doc ya existe (p.ej. lo creó createUserAdmin)
    // NO lo tocamos; y si otro flujo lo escribe entre la lectura y el commit,
    // Firestore reintenta la transacción y vuelve a ver que ya existe. Así el
    // trigger nunca pisa la cédula con null.
    const created = await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (snap.exists) return false;
      tx.set(userRef, userData);
      return true;
    });

    if (created) {
      logger.info(`Perfil creado automáticamente para: ${userRecord.email}`);
      // Correo de bienvenida SOLO si este trigger realmente creó el perfil
      // (evita el correo duplicado cuando createUserAdmin ya lo creó y notificó).
      if (userRecord.email) {
        try {
          await sendUserWelcomeEmail(userRecord.email, userData.nombre, userData.rol);
        } catch (mailError) {
          logger.error(`Perfil creado, pero falló el correo a ${userRecord.email}:`, mailError);
        }
      }
    }
  } catch (error) {
    logger.error("Error creando perfil automático:", error);
  }
});

// =========================================================================
// 2. SCHEDULER: CERRAR SESIONES INACTIVAS (>1 Hora)
// =========================================================================
exports.enforceInactivityTimeout = onSchedule(
  {
    schedule: "every 60 minutes",
    timeoutSeconds: 540,
  },
  async () => {
    const db = admin.firestore();
    const auth = admin.auth();
    const INACTIVITY_LIMIT = 60 * 60 * 1000; // 1 Hora
    const cutoffTime = new Date(Date.now() - INACTIVITY_LIMIT);

    try {
      const inactiveQuery = await db
        .collection("users")
        .where("lastActivity", "<", cutoffTime)
        .get();

      if (inactiveQuery.empty) return;

      const promises = [];
      inactiveQuery.forEach((doc) => {
        const uid = doc.id;
        const promise = auth
          .revokeRefreshTokens(uid)
          .then(() =>
            db.collection("users").doc(uid).update({
              forceLogout: true,
              lastActivity: null,
            })
          )
          .catch((err) => logger.error(`Error revocando ${uid}:`, err));
        promises.push(promise);
      });

      await Promise.all(promises);
      logger.info(`Sesiones cerradas por inactividad: ${promises.length}`);
    } catch (error) {
      logger.error("Error en enforceInactivityTimeout:", error);
    }
  }
);

// =========================================================================
// 3. FIRESTORE TRIGGER: CONTADOR DE REGISTROS (IncrementUserRegistrationCount)
// =========================================================================
// Se ejecuta cada vez que se crea un simpatizante para sumar +1 al usuario que lo registró
exports.incrementUserRegistrationCount = onDocumentCreated(
  "simpatizantes/{simpatizanteId}",
  async (event) => {
    const newData = event.data?.data();
    if (!newData || !newData.registradoPor) return;

    const userId = newData.registradoPor;
    // Ignoramos si fue "Página Pública" o "Admin Console" (no son UIDs reales)
    if (userId === "Página Pública" || userId === "Admin Console") return;

    try {
      const userRef = admin.firestore().collection("users").doc(userId);
      await userRef.update({
        registrationCount: FieldValue.increment(1),
        lastActivity: FieldValue.serverTimestamp(),
      });
      logger.info(`Contador incrementado para usuario: ${userId}`);
    } catch (error) {
      logger.error("Error incrementando contador:", error);
    }
  }
);

// =========================================================================
// 4. CALLABLE: ELIMINAR USUARIO Y DATOS (DeleteUserAndData)
// =========================================================================
exports.deleteUserAndData = onCall(async (request) => {
  // Solo un admin puede borrar usuarios.
  await exigirAdmin(request);

  const { uid } = request.data;
  if (!uid) throw new HttpsError("invalid-argument", "UID requerido.");

  try {
    // 1. Eliminar de Authentication
    await admin.auth().deleteUser(uid);

    // 2. Eliminar perfil de Firestore
    await admin.firestore().collection("users").doc(uid).delete();

    // 3. (Opcional) ¿Qué hacer con los simpatizantes que registró?
    // Opción A: Dejarlos huérfanos (mantienen el ID pero el usuario ya no existe)
    // Opción B: Reasignarlos a un admin.
    // Por ahora, solo borramos el usuario.

    logger.info(`Usuario ${uid} eliminado correctamente.`);
    return { success: true, message: "Usuario eliminado." };
  } catch (error) {
    logger.error("Error eliminando usuario:", error);
    throw new HttpsError("internal", "No se pudo eliminar el usuario.");
  }
});

// =========================================================================
// 4b. ALTA UNIFICADA DE USUARIOS (admin y público usan la MISMA lógica)
// =========================================================================
// createUserAdmin (consola de admin) y registerAppUser (formulario público y
// enlace de invitación) comparten `crearUsuarioCompleto`, para que un usuario
// quede igual sin importar por dónde entró: mismos campos obligatorios, foto
// obligatoria, ubicación electoral completa y perfil de simpatizante vinculado.

const ROLES_VALIDOS = ["admin", "lider de zona", "multiplicador"];
const ROL_LIDER = "lider de zona";
const DOMINIO_EMAIL_SINTETICO = "@cedula.temp";
// La foto llega ya comprimida desde el navegador (~150-300KB). 3MB deja margen
// sin aceptar archivos sin procesar.
const FOTO_MAX_BYTES = 3 * 1024 * 1024;

const esEmailSintetico = (email) =>
  typeof email === "string" && email.toLowerCase().endsWith(DOMINIO_EMAIL_SINTETICO);

const texto = (valor) => (typeof valor === "string" ? valor.trim() : "");

// Exige que quien llama sea admin (rol leído de Firestore, no del cliente).
const exigirAdmin = async (request) => {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Debes iniciar sesión.");
  }
  const snap = await admin.firestore().collection("users").doc(request.auth.uid).get();
  if (!snap.exists || snap.data().rol !== "admin") {
    throw new HttpsError("permission-denied", "Solo un administrador puede hacer esto.");
  }
  return snap;
};

// Resuelve el uid del enlace de invitación (?ref=) en el SERVIDOR: el visitante
// del formulario público no tiene sesión y las reglas no le dejan leer `users`.
// Un enlace roto (usuario borrado, id mal copiado) NO bloquea el registro: se
// registra como "Página Pública" y queda en el log.
const ID_DOC_VALIDO = /^(?!\.\.?$)(?!__.*__$)[^/]{1,128}$/;
const resolverInvitador = async (ref) => {
  const uid = texto(ref);
  if (!uid) return null;
  if (!ID_DOC_VALIDO.test(uid)) {
    logger.warn(`Enlace de invitación con id inválido: ${JSON.stringify(uid.slice(0, 64))}`);
    return null;
  }
  try {
    const snap = await admin.firestore().collection("users").doc(uid).get();
    if (!snap.exists) {
      logger.warn(`Enlace de invitación de un usuario que no existe: ${uid}`);
      return null;
    }
    const datos = snap.data();
    return { uid: snap.id, email: datos.email || null, rol: datos.rol || "" };
  } catch (error) {
    logger.error("Error resolviendo el enlace de invitación:", error);
    return null;
  }
};

// Límite de altas públicas por IP (el formulario es anónimo y cada alta sube
// una foto y crea una cuenta). Holgado para jornadas con wifi compartido.
const LIMITE_ALTAS_POR_IP = 30;
// Registro de simpatizante sin sesión (sin foto ni cuenta): más holgado.
const LIMITE_SIMPATIZANTES_POR_IP = 100;
const VENTANA_ALTAS_MS = 60 * 60 * 1000;

const ipDeLaPeticion = (request) => {
  const raw = request.rawRequest;
  if (!raw) return "";
  // El front end de Google AÑADE la IP real al final de X-Forwarded-For; lo
  // que va antes lo puede escribir el cliente, así que usamos la última.
  const reenviada = raw.headers && raw.headers["x-forwarded-for"];
  const ultima = typeof reenviada === "string" ? reenviada.split(",").pop().trim() : "";
  return (
    ultima ||
    raw.ip ||
    (raw.socket && raw.socket.remoteAddress) ||
    ""
  );
};

// Cuenta el intento y lanza resource-exhausted si la IP superó el límite. La
// IP se guarda hasheada.
const limitarAltasPorIp = async (request, { tipo = "cuenta", limite = LIMITE_ALTAS_POR_IP } = {}) => {
  const ip = ipDeLaPeticion(request);
  if (!ip) {
    logger.warn("Alta pública sin IP identificable: no se aplica el límite.");
    return;
  }
  const id = `${tipo}_${crypto.createHash("sha256").update(ip).digest("hex")}`;
  const ref = admin.firestore().collection("limites_registro").doc(id);
  const permitido = await admin.firestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const ahora = Date.now();
    const datos = snap.exists ? snap.data() : null;
    if (!datos || ahora - datos.inicio > VENTANA_ALTAS_MS) {
      tx.set(ref, { inicio: ahora, conteo: 1 });
      return true;
    }
    if (datos.conteo >= limite) return false;
    tx.update(ref, { conteo: datos.conteo + 1 });
    return true;
  });
  if (!permitido) {
    throw new HttpsError(
      "resource-exhausted",
      "Demasiados registros desde esta conexión. Inténtalo de nuevo más tarde."
    );
  }
};

// Coordenadas del mapa: solo se aceptan números finitos dentro de rango (si no,
// GeoPoint lanza a mitad del alta). Devuelve los campos a guardar, o {}.
const camposUbicacionMapa = (lat, lng) => {
  const valida =
    Number.isFinite(lat) && Number.isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
  return valida ? { lat, lng, ubicacion: new GeoPoint(lat, lng) } : {};
};

// Decodifica la foto (base64, con o sin prefijo data:) y verifica que sea una
// imagen JPEG o PNG de tamaño razonable.
const decodificarFoto = (fotoBase64) => {
  const crudo = texto(fotoBase64).replace(/^data:[^;]+;base64,/, "");
  if (!crudo) {
    throw new HttpsError("invalid-argument", "La foto es obligatoria.");
  }
  const buffer = Buffer.from(crudo, "base64");
  if (buffer.length === 0 || buffer.length > FOTO_MAX_BYTES) {
    throw new HttpsError("invalid-argument", "La foto no es válida o es demasiado grande.");
  }
  const esJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const esPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  if (!esJpeg && !esPng) {
    throw new HttpsError("invalid-argument", "La foto debe ser una imagen JPG o PNG.");
  }
  return { buffer, contentType: esJpeg ? "image/jpeg" : "image/png" };
};

// Fotos "nuevas" (subidas por la app) de una cédula: sin guiones. Las del
// padrón están CON guiones y muchas son de otra persona; AvatarFoto y
// fotoExport prueban primero las sin guiones justamente para que una foto
// nueva le gane a la del padrón (ver src/utils/fotoExport.js). Por eso el alta
// pública solo respeta una foto nueva ya existente, nunca toca las del padrón.
const rutasFotoNueva = (cedulaNorm) =>
  ["jpg", "JPG", "jpeg", "png"].map((ext) => `votantes_fotos/${cedulaNorm}.${ext}`);

const buscarFotoExistente = async (cedulaNorm) => {
  const bucket = admin.storage().bucket();
  for (const ruta of rutasFotoNueva(cedulaNorm)) {
    const [existe] = await bucket.file(ruta).exists();
    if (existe) return ruta;
  }
  return null;
};

// Guarda la foto en `votantes_fotos/{cedula}.jpg` (mismo nombre que usa la
// consola de admin, que AvatarFoto prueba primero). El token de descarga hace
// que getDownloadURL funcione en el cliente con archivos subidos por el Admin SDK.
//
// - Alta pública (sobrescribir=false): si la cédula YA tiene una foto nueva (sin
//   guiones), se conserva y no se escribe nada: un visitante anónimo no puede
//   reemplazar la foto que subió un admin o una cuenta anterior.
// - Admin (sobrescribir=true): reemplaza, pero guarda el contenido anterior para
//   poder restaurarlo si el alta se deshace.
//
// Devuelve { fotoPath, conservada, deshacer }: `deshacer()` deja Storage como
// estaba antes de esta llamada.
const guardarFotoUsuario = async (cedulaNorm, foto, { sobrescribir }) => {
  const nada = async () => {};
  if (!sobrescribir) {
    const existente = await buscarFotoExistente(cedulaNorm);
    if (existente) return { fotoPath: existente, conservada: true, deshacer: nada };
  }

  const fotoPath = `votantes_fotos/${cedulaNorm}.jpg`;
  const archivo = admin.storage().bucket().file(fotoPath);
  const opciones = {
    resumable: false,
    contentType: foto.contentType,
    metadata: {
      metadata: { firebaseStorageDownloadTokens: crypto.randomUUID() },
    },
  };

  let anterior = null;
  if (sobrescribir) {
    const [existe] = await archivo.exists();
    if (existe) {
      const [[contenido], [meta]] = await Promise.all([archivo.download(), archivo.getMetadata()]);
      anterior = { contenido, meta };
    }
  } else {
    // ifGenerationMatch: 0 = solo crear si no existe (cubre la carrera con
    // otra alta simultánea de la misma cédula).
    opciones.preconditionOpts = { ifGenerationMatch: 0 };
  }

  try {
    await archivo.save(foto.buffer, opciones);
  } catch (error) {
    if (!sobrescribir && (error.code === 412 || error.code === "412")) {
      return { fotoPath, conservada: true, deshacer: nada };
    }
    throw error;
  }

  const deshacer = async () => {
    try {
      if (anterior) {
        await archivo.save(anterior.contenido, {
          resumable: false,
          contentType: anterior.meta.contentType,
          metadata: { metadata: anterior.meta.metadata || {} },
        });
      } else {
        await archivo.delete();
      }
    } catch (error) {
      logger.error(`No se pudo restaurar la foto ${fotoPath} al deshacer un alta:`, error);
    }
  };
  return { fotoPath, conservada: false, deshacer };
};

// Rellena solo los campos vacíos del simpatizante existente (alta pública): un
// visitante no puede reescribir los datos que cargó un activista.
const soloCamposVacios = (existente, nuevos) => {
  const resultado = {};
  for (const [campo, valor] of Object.entries(nuevos)) {
    const actual = existente[campo];
    if (actual === undefined || actual === null || actual === "") resultado[campo] = valor;
  }
  return resultado;
};

/**
 * Crea Auth + `users` + simpatizante vinculado, con la foto.
 *
 * @param {object} datos  Campos del formulario (ver FormularioUsuario en el cliente).
 * @param {object} opciones
 * @param {string} opciones.rol             Rol a asignar (ya validado por el caller).
 * @param {string} opciones.metodoRegistro  "admin" | "publico" | "enlace".
 * @param {string} opciones.registradoPor   Valor de `registradoPor` del simpatizante nuevo.
 * @param {?object} opciones.invitador      Resultado de resolverInvitador, o null.
 * @param {boolean} opciones.esAdmin        true si lo crea un admin autenticado.
 * @param {?object} opciones.request        Petición original (para limitar altas públicas por IP).
 *   Las altas públicas (anónimas) no revelan nombres, no sobrescriben la foto
 *   existente ni los datos de un simpatizante ya registrado.
 */
const crearUsuarioCompleto = async (
  datos,
  { rol, metodoRegistro, registradoPor, invitador, esAdmin, request }
) => {
  const nombre = texto(datos.nombre);
  const telefono = texto(datos.telefono);
  const password = typeof datos.password === "string" ? datos.password : "";
  const cedulaNorm = normalizarCedula(datos.cedula);

  if (!nombre || !telefono || !password) {
    throw new HttpsError("invalid-argument", "Faltan datos obligatorios (nombre, cédula, teléfono, contraseña).");
  }
  if (cedulaNorm.length !== 11) {
    throw new HttpsError("invalid-argument", "La cédula debe tener 11 dígitos.");
  }
  if (password.length < 6) {
    throw new HttpsError("invalid-argument", "La contraseña debe tener al menos 6 caracteres.");
  }
  if (!texto(datos.zona)) {
    throw new HttpsError("invalid-argument", "La zona es obligatoria.");
  }
  const foto = decodificarFoto(datos.foto);

  // Email opcional: sin él se sintetiza <cedula>@cedula.temp y se entra con la cédula.
  const emailReal = texto(datos.email).toLowerCase() || null;
  const authEmail = emailReal || `${cedulaNorm}${DOMINIO_EMAIL_SINTETICO}`;

  const db = admin.firestore();

  // Validaciones ANTES de tocar Storage o Auth.
  const existente = await buscarUsuarioPorCedula(cedulaNorm);
  if (existente) {
    throw esAdmin
      ? errorCedulaDuplicada(existente)
      : new HttpsError("already-exists", "Ya existe una cuenta con esta cédula.");
  }
  try {
    await admin.auth().getUserByEmail(authEmail);
    throw new HttpsError(
      "already-exists",
      emailReal ? "Ese correo ya pertenece a otra cuenta." : "Ya existe una cuenta con esa cédula."
    );
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    if (error.code === "auth/invalid-email") {
      throw new HttpsError("invalid-argument", "El correo no es válido.");
    }
    if (error.code !== "auth/user-not-found") throw error;
  }
  // Se cuenta después de los chequeos de duplicado: un "ya existe" no gasta
  // el cupo de la conexión (wifi compartido en jornadas).
  if (!esAdmin) await limitarAltasPorIp(request);

  const userRecord = await admin.auth().createUser({
    email: authEmail,
    password,
    displayName: nombre,
  });

  const perfilSimpatizante = {
    nombre,
    apodo: texto(datos.apodo),
    cedula: cedulaNorm,
    email: authEmail,
    telefono,
    zona: texto(datos.zona),
    sector: texto(datos.sector),
    subsector: texto(datos.subsector),
    recinto: texto(datos.recinto),
    colegioElectoral: texto(datos.colegioElectoral),
    provincia: texto(datos.provincia),
    municipio: texto(datos.municipio),
    ...camposUbicacionMapa(datos.lat, datos.lng),
  };

  // Todo lo que sigue se deshace si falla algún paso, para no dejar una cuenta
  // a medias que además bloquearía el reintento ("ya existe esa cédula").
  // El doc de `users` se escribe AL FINAL: su creación dispara el correo de
  // bienvenida, que no debe salir para un alta que luego se deshace.
  const deshacer = [];
  let fotoConservada = false;
  try {
    const resultadoFoto = await guardarFotoUsuario(cedulaNorm, foto, {
      sobrescribir: esAdmin,
    });
    deshacer.push(resultadoFoto.deshacer);
    fotoConservada = resultadoFoto.conservada;

    // Simpatizante vinculado (unidos por cédula/UID). Si la cédula ya existía, se
    // vincula SIN cambiar quién la registró (no se roba el crédito).
    const simpRef = db.collection("simpatizantes");
    const simp = await simpRef.where("cedula", "in", formatosCedula(cedulaNorm)).limit(1).get();
    const vinculo = { usuarioId: userRecord.uid, esUsuarioInterno: true };
    if (simp.empty) {
      const nuevo = await simpRef.add({
        ...perfilSimpatizante,
        ...vinculo,
        registradoPor,
        registradoPorEmail: invitador ? invitador.email : null,
        fechaRegistro: FieldValue.serverTimestamp(),
      });
      deshacer.push(async () => {
        await nuevo.delete();
        // El trigger de simpatizantes ya sumó 1 a quien invitó: se compensa.
        if (invitador) {
          await db.collection("users").doc(invitador.uid)
            .update({ registrationCount: FieldValue.increment(-1) });
        }
      });
    } else {
      const docSimp = simp.docs[0];
      const actual = docSimp.data();
      // El admin puede corregir los datos; el alta pública solo completa los
      // vacíos, y nunca cambia un correo real por el sintético.
      // Lo que el admin deja en blanco tampoco borra lo que ya había.
      const sinVacios = Object.fromEntries(
        Object.entries(perfilSimpatizante).filter(([, v]) => v !== "")
      );
      const cambios = {
        ...(esAdmin ? sinVacios : soloCamposVacios(actual, perfilSimpatizante)),
        ...vinculo,
      };
      if (!emailReal && actual.email && !esEmailSintetico(actual.email)) {
        delete cambios.email;
      }
      await docSimp.ref.set(cambios, { merge: true });
      deshacer.push(async () => {
        const revertir = {};
        for (const campo of Object.keys(cambios)) {
          revertir[campo] = campo in actual ? actual[campo] : FieldValue.delete();
        }
        await docSimp.ref.update(revertir);
      });
    }

    const userData = {
      uid: userRecord.uid,
      nombre,
      apodo: perfilSimpatizante.apodo,
      email: authEmail,
      telefono,
      rol,
      cedula: cedulaNorm,
      fotoPath: resultadoFoto.fotoPath,
      registrationCount: 0,
      metodoRegistro,
      createdAt: FieldValue.serverTimestamp(),
      lastActivity: FieldValue.serverTimestamp(),
    };
    if (invitador) {
      userData.invitadoPor = invitador.uid;
      // Si invita un Líder de Zona, el nuevo multiplicador entra a su equipo.
      if (invitador.rol === ROL_LIDER && rol === "multiplicador") {
        userData.liderAsignado = invitador.uid;
      }
    }
    await db.collection("users").doc(userRecord.uid).set(userData);
  } catch (error) {
    for (const paso of deshacer.reverse()) {
      await paso().catch((e) => logger.error("Fallo al deshacer un paso del alta:", e));
    }
    await admin.auth().deleteUser(userRecord.uid).catch((e) => {
      logger.error(`No se pudo borrar la cuenta huérfana ${userRecord.uid} (${authEmail}):`, e);
    });
    throw error;
  }

  // El correo de bienvenida lo envía el trigger sendWelcomeEmailToUser.
  return { uid: userRecord.uid, authEmail, emailReal, fotoConservada };
};

const traducirErrorAlta = (error, contexto) => {
  if (error instanceof HttpsError) return error;
  if (error.code === "auth/email-already-exists") {
    return new HttpsError("already-exists", "Ese correo ya pertenece a otra cuenta.");
  }
  if (error.code === "auth/invalid-email") {
    return new HttpsError("invalid-argument", "El correo no es válido.");
  }
  logger.error(`Error en ${contexto}:`, error);
  return new HttpsError("internal", "No se pudo crear la cuenta.");
};

// =========================================================================
// 4c. CALLABLE: CREAR USUARIO DESDE LA CONSOLA DE ADMIN
// =========================================================================
exports.createUserAdmin = onCall(async (request) => {
  await exigirAdmin(request);
  const datos = request.data || {};
  if (!ROLES_VALIDOS.includes(datos.rol)) {
    throw new HttpsError("invalid-argument", "Rol no válido.");
  }
  try {
    const { uid, emailReal } = await crearUsuarioCompleto(datos, {
      rol: datos.rol,
      metodoRegistro: "admin",
      registradoPor: "Admin Console",
      invitador: null,
      esAdmin: true,
    });
    return {
      success: true,
      uid,
      message: emailReal
        ? "Usuario creado. Se le enviará un correo de bienvenida."
        : "Usuario creado (sin email; podrá iniciar sesión con su cédula).",
    };
  } catch (error) {
    throw traducirErrorAlta(error, "createUserAdmin");
  }
});

// =========================================================================
// 5. CALLABLE: AUTO-REGISTRO PÚBLICO (/registro con "quiero una cuenta")
// =========================================================================
// Siempre crea un multiplicador. Si viene `ref` (enlace de invitación), se
// guarda quién invitó y el simpatizante cuenta para esa persona. Devuelve el
// email de Auth para que el cliente inicie sesión (sintético si no dio correo).
exports.registerAppUser = onCall(async (request) => {
  const datos = request.data || {};
  try {
    const invitador = await resolverInvitador(datos.ref);
    const { uid, authEmail, fotoConservada } = await crearUsuarioCompleto(datos, {
      rol: "multiplicador",
      metodoRegistro: invitador ? "enlace" : "publico",
      registradoPor: invitador ? invitador.uid : "Página Pública",
      invitador,
      esAdmin: false,
      request,
    });
    return { success: true, uid, email: authEmail, fotoConservada };
  } catch (error) {
    throw traducirErrorAlta(error, "registerAppUser");
  }
});

// =========================================================================
// 6. HELPERS: BÚSQUEDAS (Login y Padrón)
// =========================================================================

// Buscar Email por Cédula
exports.getEmailByCedula = onCall(async (request) => {
  const { cedula } = request.data;
  if (!cedula) throw new HttpsError("invalid-argument", "Cédula requerida.");

  try {
    const usersRef = admin.firestore().collection("users");
    // Las cédulas se guardan normalizadas (solo dígitos), así que consultamos
    // con el valor normalizado.
    const cedulaNorm = normalizarCedula(cedula);
    let query = await usersRef.where("cedula", "==", cedulaNorm).limit(1).get();

    // Respaldo: registros antiguos que hayan quedado con guiones.
    if (query.empty) {
      query = await usersRef.where("cedula", "==", cedula).limit(1).get();
    }

    if (!query.empty)
      return { success: true, email: query.docs[0].data().email };

    return { success: false, message: "Cédula no encontrada." };
  } catch (error) {
    throw new HttpsError("internal", "Error buscando usuario.");
  }
});

// Buscar Votante (Directo por ID)
// =========================================================================
// FUNCIÓN CORREGIDA: BÚSQUEDA EXACTA SEGÚN TUS LOGS
// =========================================================================
exports.searchVotanteByCedula = onCall(async (request) => {
  const { cedula } = request.data;
  if (!cedula) throw new HttpsError("invalid-argument", "Cédula requerida.");

  try {
    const db = admin.firestore();
    const votantesRef = db.collection("votantes");

    // 1. Limpieza: Probamos ambos formatos (con y sin guiones)
    const cedulaLimpia = cedula.replace(/-/g, ""); // 00100000000
    const cedulaGuiones = cedulaLimpia.replace(
      /^(\d{3})(\d{7})(\d{1})$/,
      "$1-$2-$3"
    ); // 001-0000000-0

    // Intento 1: Buscar con guiones (Lo más probable según tu DB)
    let docSnap = await votantesRef.doc(cedulaGuiones).get();

    // Intento 2: Buscar sin guiones (Respaldo)
    if (!docSnap.exists) {
      docSnap = await votantesRef.doc(cedulaLimpia).get();
    }

    if (docSnap.exists) {
      const data = docSnap.data();

      // ¡AQUÍ ESTABA EL ERROR!
      // Tu base de datos ya tiene el campo 'nombre' listo. No hay que inventar.

      return {
        found: true,
        data: {
          // Leemos 'nombre' directamente del log que me mostraste
          nombre: data.nombre || data.NOMBRE || "NOMBRE NO REGISTRADO",

          telefono: data.telefono || data.TELEFONO || "",
          direccion: data.direccion || data.DIRECCION || "",

          // En tu log el colegio viene en el campo 'origen'
          colegioElectoral: data.origen || data.ORIGEN || data.colegio || "",

          // Estos campos quizás no estén en ese documento específico, los dejamos opcionales
          sector: data.sector || data.SECTOR || "",
          municipio: data.municipio || data.MUNICIPIO || "",
          provincia: data.provincia || data.PROVINCIA || "",
          recinto: data.recinto || data.RECINTO || "",
        },
      };
    }

    return { found: false };
  } catch (error) {
    logger.error("[ERROR] Fallo en búsqueda:", error);
    return { found: false };
  }
});

// =========================================================================
// 7. REGISTRO Y COMUNICACIÓN
// =========================================================================

exports.registerSimpatizante = onCall(async (request) => {
  const data = request.data || {};
  if (!data.cedula) throw new HttpsError("invalid-argument", "Falta cédula");

  // Estándar: cédula SOLO dígitos. Normalizamos ANTES de consultar y guardar,
  // para que el chequeo de duplicado funcione sin importar el formato de entrada.
  const cedulaNorm = normalizarCedula(data.cedula);
  if (cedulaNorm.length !== 11) {
    throw new HttpsError("invalid-argument", "La cédula debe tener 11 dígitos.");
  }

  const db = admin.firestore();
  const simpRef = db.collection("simpatizantes");

  // Quién registra se decide en el SERVIDOR, nunca con lo que mande el cliente:
  // con sesión -> el activista logueado; sin sesión -> el enlace de invitación
  // (?ref=) si es válido, o "Página Pública".
  let registradoPor = "Página Pública";
  let registradoPorEmail = null;
  if (request.auth) {
    registradoPor = request.auth.uid;
    registradoPorEmail = request.auth.token.email || null;
  } else {
    await limitarAltasPorIp(request, {
      tipo: "simpatizante",
      limite: LIMITE_SIMPATIZANTES_POR_IP,
    });
    const invitador = await resolverInvitador(data.ref);
    if (invitador) {
      registradoPor = invitador.uid;
      registradoPorEmail = invitador.email;
    }
  }

  try {
    // Vínculo con usuario: si la cédula pertenece a un usuario, guardamos su UID.
    const userDoc = await buscarUsuarioPorCedula(cedulaNorm);
    const usuarioId = userDoc ? userDoc.id : null;

    // Solo los campos del formulario: nada de usuarioId, esUsuarioInterno, etc.
    const payload = {
      nombre: texto(data.nombre),
      apodo: texto(data.apodo),
      cedula: cedulaNorm,
      telefono: texto(data.telefono),
      provincia: texto(data.provincia),
      municipio: texto(data.municipio),
      zona: texto(data.zona),
      sector: texto(data.sector),
      subsector: texto(data.subsector),
      recinto: texto(data.recinto),
      colegioElectoral: texto(data.colegioElectoral),
    };
    Object.assign(payload, camposUbicacionMapa(data.lat, data.lng));
    if (usuarioId) payload.usuarioId = usuarioId;

    // ¿Ya existe un simpatizante con esta cédula?
    const dup = await simpRef.where("cedula", "in", formatosCedula(cedulaNorm)).limit(1).get();

    if (!dup.empty) {
      // Ya registrado: actualizamos sus datos sin duplicar, conservando
      // fechaRegistro y quién lo registró (no se re-cuenta ni se roba el crédito).
      // Sin sesión solo se completan los campos vacíos: un visitante anónimo
      // no puede reescribir los datos que cargó un activista.
      // Con sesión, lo que se deja en blanco tampoco borra lo que ya había.
      const cambios = request.auth
        ? Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== ""))
        : soloCamposVacios(dup.docs[0].data(), payload);
      await dup.docs[0].ref.set(cambios, { merge: true });
      return {
        success: true,
        updated: true,
        message: request.auth
          ? "Usuario ya registrado, se actualizarán los datos."
          : "Esta cédula ya estaba registrada. Si necesitas corregir tus datos, contacta a tu coordinador.",
      };
    }

    // No existe: creamos el perfil (vinculado si corresponde).
    await simpRef.add({
      ...payload,
      registradoPor,
      registradoPorEmail,
      fechaRegistro: FieldValue.serverTimestamp(),
    });
    return { success: true, message: "Registro exitoso." };
  } catch (error) {
    logger.error("Error registro:", error);
    throw new HttpsError("internal", "Error al guardar.");
  }
});

// =========================================================================
// 7. CORREOS ELECTRÓNICOS CON RESEND
// =========================================================================

// Función auxiliar para inicializar Resend
const getResendClient = () => {
  if (!resendClient) {
    resendClient = new Resend(resendApiKey.value());
  }
  return resendClient;
};

// Función para enviar correo de bienvenida a simpatizantes
const sendSimpatizanteWelcomeEmail = async (email, nombre, additionalData = {}) => {
  try {
    const resend = getResendClient();
    const htmlContent = getSimpatizanteWelcomeTemplate(nombre, additionalData);
    
    const result = await resend.emails.send({
      from: 'Félix Encarnación <notificaciones@felixencarnacion.com>',
      to: [email],
      subject: '¡Bienvenido al movimiento FE28! 🇩🇴',
      html: htmlContent,
    });
    
    logger.info(`Correo de bienvenida enviado a simpatizante: ${email}`, { messageId: result.id });
    return result;
  } catch (error) {
    logger.error(`Error enviando correo a simpatizante ${email}:`, error);
    throw error;
  }
};

// Función para enviar correo de bienvenida a usuarios registrados
const sendUserWelcomeEmail = async (email, nombre, rol = 'multiplicador') => {
  try {
    const resend = getResendClient();
    const htmlContent = getUserWelcomeTemplate(nombre, email, rol);
    
    const result = await resend.emails.send({
      from: 'Félix Encarnación <notificaciones@felixencarnacion.com>',
      to: [email],
      subject: '¡Bienvenido al equipo FE28! 🚀',
      html: htmlContent,
    });
    
    logger.info(`Correo de bienvenida enviado a usuario: ${email}`, { messageId: result.id });
    return result;
  } catch (error) {
    logger.error(`Error enviando correo a usuario ${email}:`, error);
    throw error;
  }
};

// Trigger: Enviar correo de bienvenida cuando se registra un simpatizante
exports.sendWelcomeEmailToSimpatizante = onDocumentCreated(
  { 
    document: "simpatizantes/{docId}", 
    secrets: [resendApiKey] 
  },
  async (event) => {
    const data = event.data?.data();
    if (!data || !data.email || esEmailSintetico(data.email)) {
      logger.info("Simpatizante sin email, no se envía correo");
      return;
    }
    // Los usuarios del equipo ya reciben la bienvenida de usuario.
    if (data.esUsuarioInterno) return;

    const nombre = data.nombre || "Simpatizante";
    
    try {
      await sendSimpatizanteWelcomeEmail(data.email, nombre, {
        provincia: data.provincia,
        municipio: data.municipio,
        sector: data.sector,
        registradoPor: data.registradoPor
      });
    } catch (error) {
      logger.error("Error en trigger de correo para simpatizante:", error);
    }
  }
);

// Trigger: Enviar correo de bienvenida cuando se crea un usuario
exports.sendWelcomeEmailToUser = onDocumentCreated(
  { 
    document: "users/{userId}", 
    secrets: [resendApiKey] 
  },
  async (event) => {
    const data = event.data?.data();
    if (!data || !data.email || esEmailSintetico(data.email)) {
      logger.info("Usuario sin email, no se envía correo");
      return;
    }

    // Solo enviar si no es un registro automático de Google/Apple
    // (esos ya se manejan en el auth trigger)
    if (data.metodoRegistro === "google" || data.metodoRegistro === "apple") {
      logger.info("Usuario de proveedor externo, correo ya enviado en auth trigger");
      return;
    }

    const nombre = data.nombre || "Usuario";
    const rol = data.rol || "multiplicador";
    
    try {
      await sendUserWelcomeEmail(data.email, nombre, rol);
    } catch (error) {
      logger.error("Error en trigger de correo para usuario:", error);
    }
  }
);

// Función callable para enviar correos personalizados
exports.sendCustomEmail = onCall(
  { secrets: [resendApiKey] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Debes estar autenticado.");
    }

    const { to, subject, template, data } = request.data;
    
    if (!to || !subject || !template) {
      throw new HttpsError("invalid-argument", "Faltan parámetros requeridos.");
    }

    try {
      const resend = getResendClient();
      let htmlContent;

      switch (template) {
        case 'simpatizante_welcome':
          htmlContent = getSimpatizanteWelcomeTemplate(data.nombre, data);
          break;
        case 'user_welcome':
          htmlContent = getUserWelcomeTemplate(data.nombre, data.email, data.rol);
          break;
        case 'password_reset':
          htmlContent = getPasswordResetTemplate(data.nombre, data.resetLink);
          break;
        case 'goal_notification':
          htmlContent = getGoalNotificationTemplate(data.nombre, data.meta, data.progreso);
          break;
        default:
          throw new HttpsError("invalid-argument", "Plantilla no válida.");
      }

      const result = await resend.emails.send({
        from: 'Félix Encarnación <notificaciones@felixencarnacion.com>',
        to: Array.isArray(to) ? to : [to],
        subject: subject,
        html: htmlContent,
      });

      return { success: true, messageId: result.id };
    } catch (error) {
      logger.error("Error enviando correo personalizado:", error);
      throw new HttpsError("internal", "Error enviando correo.");
    }
  }
);


// ... (MANTÉN TUS IMPORTS Y CONFIGURACIONES ANTERIORES ARRIBA) ...

