// Formulario COMPARTIDO para dar de alta personas (usuarios y simpatizantes).
//
// Lo usan la consola de admin (CreateUser) y el formulario público
// (PublicRegister, incluido el enlace de invitación), para que un usuario quede
// con los mismos datos sin importar por dónde entró:
//   - useFormularioPersona(): estado, autocompletado desde el padrón,
//     validación y armado del payload para las Cloud Functions.
//   - <CamposPersona />: los campos. Con `conCuenta` añade correo, foto
//     (obligatoria) y contraseña, que solo hacen falta para crear un usuario.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { httpsCallable } from "firebase/functions";
import { functions } from "../../firebase";
import {
  PROVINCIA_FIJA,
  MUNICIPIO_FIJO,
  CEDULA_LONGITUD,
  validarCedula,
  validarTelefono,
  normalizarCedula,
} from "../../constants";
import {
  aplicarCambioUbicacion,
  UBICACION_INICIAL,
  limpiarUbicacion,
  valorUbicacionFinal,
  validarUbicacion,
} from "../../data/ubicacionElectoral";
import { comprimirImagen } from "../../utils/comprimirImagen";
import UbicacionElectoralFields from "./UbicacionElectoralFields";

const searchVotanteCallable = httpsCallable(functions, "searchVotanteByCedula");

const VALORES_INICIALES = {
  cedula: "",
  nombre: "",
  apodo: "",
  telefono: "",
  email: "",
  password: "",
};

// Formato visual con guiones (XXX-XXXXXXX-X) a partir de lo que se escriba.
export const formatearCedula = (valor) => {
  const digitos = normalizarCedula(valor).slice(0, CEDULA_LONGITUD);
  let formateada = digitos;
  if (digitos.length > 3) formateada = `${digitos.slice(0, 3)}-${digitos.slice(3)}`;
  if (digitos.length > 10) formateada = `${formateada.slice(0, 11)}-${formateada.slice(11)}`;
  return formateada;
};

// Comprime la foto en el navegador y la devuelve en base64 (sin el prefijo
// data:) para enviarla dentro de la llamada a la Cloud Function.
export const fotoABase64 = async (file) => {
  const comprimida = await comprimirImagen(file);
  // comprimirImagen devuelve el original si el navegador no puede decodificarlo
  // (p. ej. HEIC en Chrome/Android): avisamos antes de enviar el formulario.
  if (!["image/jpeg", "image/png"].includes(comprimida.type)) {
    throw new Error("La foto debe ser una imagen JPG o PNG.");
  }
  // Mismo límite que el servidor (FOTO_MAX_BYTES): si no se pudo comprimir y la
  // original es enorme, avisamos aquí en vez de fallar tras enviar.
  if (comprimida.size > 3 * 1024 * 1024) {
    throw new Error("La foto es demasiado grande (máx. 3 MB). Prueba con otra imagen.");
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const lector = new FileReader();
    lector.onload = () => resolve(lector.result);
    lector.onerror = () => reject(new Error("No se pudo leer la foto."));
    lector.readAsDataURL(comprimida);
  });
  return String(dataUrl).replace(/^data:[^;]+;base64,/, "");
};

export function useFormularioPersona() {
  const [valores, setValores] = useState(VALORES_INICIALES);
  const [ubicacion, setUbicacion] = useState(UBICACION_INICIAL);
  const [fotoFile, setFotoFile] = useState(null);
  const [fotoPreview, setFotoPreview] = useState(null);
  // Cambia en cada reset para remontar el <input type="file"> (no controlado)
  // y que no siga mostrando el archivo anterior.
  const [fotoInputKey, setFotoInputKey] = useState(0);
  const [isSearching, setIsSearching] = useState(false);
  // Aviso del autocompletado desde el padrón ({ message, type }).
  const [avisoPadron, setAvisoPadron] = useState(null);
  // Nombre/teléfono que puso el padrón, para borrarlos si cambia la cédula y no
  // registrar a otra persona con el nombre de la búsqueda anterior.
  const autollenadoRef = useRef({ nombre: "", telefono: "" });

  // Revoca la URL de preview al cambiar de foto o al desmontar (evita fugas).
  useEffect(() => {
    return () => {
      if (fotoPreview) URL.revokeObjectURL(fotoPreview);
    };
  }, [fotoPreview]);

  const setCampo = useCallback((campo, valor) => {
    setValores((prev) => ({ ...prev, [campo]: valor }));
  }, []);

  // Al cambiar un nivel de ubicación se resetean los que dependen de él.
  const setCampoUbicacion = useCallback((campo, valor) => {
    setUbicacion((prev) => aplicarCambioUbicacion(prev, campo, valor));
  }, []);

  const buscarEnPadron = useCallback(async (cedulaFormateada) => {
    setIsSearching(true);
    setAvisoPadron({ message: "Buscando en el padrón...", type: "info" });
    try {
      const result = await searchVotanteCallable({ cedula: cedulaFormateada });
      const { found, data } = result.data;
      if (found) {
        const nombre = data.nombre || "";
        const telefono = data.telefono || "";
        setValores((prev) => ({
          ...prev,
          nombre: nombre || prev.nombre,
          telefono: telefono || prev.telefono,
        }));
        autollenadoRef.current = { nombre, telefono };
        setAvisoPadron({ message: "Datos cargados desde el padrón.", type: "success" });
      } else {
        setAvisoPadron({
          message: "Cédula no encontrada en el padrón. Completa los datos manualmente.",
          type: "info",
        });
      }
    } catch (error) {
      console.error("Error buscando en el padrón:", error);
      setAvisoPadron({ message: "No se pudo consultar el padrón.", type: "error" });
    } finally {
      setIsSearching(false);
    }
  }, []);

  const setCedula = useCallback(
    (valor) => {
      const formateada = formatearCedula(valor);
      const auto = autollenadoRef.current;
      if (formateada !== valores.cedula) {
        autollenadoRef.current = { nombre: "", telefono: "" };
      }
      setValores((prev) => {
        if (prev.cedula === formateada) return prev;
        return {
          ...prev,
          cedula: formateada,
          // Lo que vino del padrón para la cédula anterior ya no aplica.
          nombre: auto.nombre && prev.nombre === auto.nombre ? "" : prev.nombre,
          telefono: auto.telefono && prev.telefono === auto.telefono ? "" : prev.telefono,
        };
      });
      if (
        formateada !== valores.cedula &&
        normalizarCedula(formateada).length === CEDULA_LONGITUD &&
        validarCedula(formateada)
      ) {
        buscarEnPadron(formateada);
      }
    },
    [buscarEnPadron, valores.cedula]
  );

  const setFoto = useCallback((file) => {
    setFotoPreview((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return file ? URL.createObjectURL(file) : null;
    });
    setFotoFile(file || null);
  }, []);

  const reset = useCallback(() => {
    setValores(VALORES_INICIALES);
    setUbicacion(UBICACION_INICIAL);
    setFoto(null);
    setAvisoPadron(null);
    autollenadoRef.current = { nombre: "", telefono: "" };
    setFotoInputKey((k) => k + 1);
  }, [setFoto]);

  /**
   * Devuelve el primer error de validación, o null si todo está bien.
   * @param {{ conCuenta: boolean }} opciones conCuenta exige foto y contraseña.
   */
  const validar = ({ conCuenta }) => {
    const cedulaNorm = normalizarCedula(valores.cedula);
    if (cedulaNorm.length !== CEDULA_LONGITUD || !validarCedula(valores.cedula)) {
      return "Formato de cédula incorrecto (ej: 001-1234567-8).";
    }
    if (!valores.nombre.trim()) return "El nombre es obligatorio.";
    if (!valores.telefono.trim() || !validarTelefono(valores.telefono)) {
      return "El teléfono es obligatorio (mínimo 7 dígitos).";
    }
    const errorUbicacion = validarUbicacion(ubicacion);
    if (errorUbicacion) return errorUbicacion;
    if (conCuenta) {
      if (!fotoFile) return "La foto es obligatoria.";
      if (!fotoFile.type || !fotoFile.type.startsWith("image/")) {
        return "La foto debe ser una imagen.";
      }
      if (valores.password.length < 6) {
        return "La contraseña debe tener al menos 6 caracteres.";
      }
    }
    return null;
  };

  // Datos comunes para registerSimpatizante / registerAppUser / createUserAdmin.
  // Cada campo de ubicación envía su valor final ("No identificado" -> "";
  // "Otro" -> texto normalizado; en otro caso el valor de catálogo).
  const payloadBase = () => ({
    nombre: valores.nombre.trim(),
    apodo: valores.apodo.trim(),
    cedula: normalizarCedula(valores.cedula),
    telefono: valores.telefono.trim(),
    provincia: PROVINCIA_FIJA,
    municipio: MUNICIPIO_FIJO,
    zona: limpiarUbicacion(ubicacion.zona),
    sector: valorUbicacionFinal(ubicacion, "sector"),
    subsector: valorUbicacionFinal(ubicacion, "subsector"),
    recinto: valorUbicacionFinal(ubicacion, "recinto"),
    colegioElectoral: valorUbicacionFinal(ubicacion, "colegioElectoral"),
  });

  // Payload para crear un usuario: añade correo (opcional), contraseña y foto.
  const payloadCuenta = async () => ({
    ...payloadBase(),
    email: valores.email.trim(),
    password: valores.password,
    foto: await fotoABase64(fotoFile),
  });

  return {
    valores,
    ubicacion,
    fotoPreview,
    fotoInputKey,
    isSearching,
    avisoPadron,
    setCampo,
    setCedula,
    setCampoUbicacion,
    setFoto,
    reset,
    validar,
    payloadBase,
    payloadCuenta,
  };
}

/**
 * Campos del formulario de persona.
 *
 * @param {object} props
 * @param {ReturnType<typeof useFormularioPersona>} props.form
 * @param {boolean} props.conCuenta  Muestra correo, foto y contraseña.
 * @param {boolean} props.disabled
 * @param {string} [props.etiquetaPassword]
 */
export function CamposPersona({ form, conCuenta, disabled, etiquetaPassword }) {
  const { valores, ubicacion, fotoPreview, isSearching } = form;
  const bloqueado = disabled || isSearching;

  return (
    <>
      <div className="input-group">
        <label htmlFor="cedula">Cédula de Identidad</label>
        <input
          type="text"
          id="cedula"
          inputMode="numeric"
          value={valores.cedula}
          onChange={(e) => form.setCedula(e.target.value)}
          required
          disabled={bloqueado}
          placeholder="001-1234567-8"
        />
      </div>

      <div className="input-group">
        <label htmlFor="nombre">Nombre Completo</label>
        <input
          type="text"
          id="nombre"
          value={valores.nombre}
          onChange={(e) => form.setCampo("nombre", e.target.value)}
          required
          disabled={bloqueado}
        />
      </div>

      <div className="input-group">
        <label htmlFor="apodo">Apodo (opcional)</label>
        <input
          type="text"
          id="apodo"
          value={valores.apodo}
          onChange={(e) => form.setCampo("apodo", e.target.value)}
          disabled={bloqueado}
        />
      </div>

      <div className="input-group">
        <label htmlFor="telefono">Teléfono / Celular</label>
        <input
          type="tel"
          id="telefono"
          value={valores.telefono}
          onChange={(e) => form.setCampo("telefono", e.target.value)}
          required
          disabled={bloqueado}
          placeholder="809-000-0000"
        />
      </div>

      {conCuenta && (
        <>
          <div className="input-group">
            <label htmlFor="email">Correo Electrónico (opcional)</label>
            <input
              type="email"
              id="email"
              value={valores.email}
              onChange={(e) => form.setCampo("email", e.target.value)}
              disabled={bloqueado}
              placeholder="Si se deja vacío, se inicia sesión con la cédula"
            />
          </div>

          <div className="input-group">
            <label htmlFor="foto">Foto (obligatoria)</label>
            <input
              key={form.fotoInputKey}
              type="file"
              id="foto"
              accept="image/jpeg,image/png"
              onChange={(e) => form.setFoto(e.target.files[0])}
              required
              disabled={bloqueado}
              className="foto-input"
            />
            {fotoPreview && (
              <div className="foto-preview-wrapper">
                <img
                  src={fotoPreview}
                  alt="Vista previa de la foto"
                  className="foto-preview-img"
                />
              </div>
            )}
          </div>
        </>
      )}

      {/* Provincia y Municipio fijos (SDO) */}
      <div className="input-group">
        <label htmlFor="provincia">Provincia</label>
        <select id="provincia" value={PROVINCIA_FIJA} disabled>
          <option value={PROVINCIA_FIJA}>{PROVINCIA_FIJA}</option>
        </select>
      </div>
      <div className="input-group">
        <label htmlFor="municipio">Municipio</label>
        <select id="municipio" value={MUNICIPIO_FIJO} disabled>
          <option value={MUNICIPIO_FIJO}>{MUNICIPIO_FIJO}</option>
        </select>
      </div>

      {/* Ubicación electoral: Zona → Sector → Subsector → Recinto → Colegio */}
      <UbicacionElectoralFields
        value={ubicacion}
        onChange={form.setCampoUbicacion}
        disabled={bloqueado}
      />

      {conCuenta && (
        <div className="input-group">
          <label htmlFor="password">
            {etiquetaPassword || "Contraseña (mín. 6 caracteres)"}
          </label>
          <input
            type="password"
            id="password"
            value={valores.password}
            onChange={(e) => form.setCampo("password", e.target.value)}
            required
            minLength={6}
            autoComplete="new-password"
            disabled={bloqueado}
          />
        </div>
      )}
    </>
  );
}
