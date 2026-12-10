import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import { httpsCallable } from "firebase/functions";
import { functions } from "../../firebase";
import { ROL_ADMIN, ROL_LIDER, ROL_MULTIPLICADOR } from "../../constants";
import { useFormularioPersona, CamposPersona } from "../ui/FormularioPersona";

const createUserAdminCallable = httpsCallable(functions, "createUserAdmin");

// Alta de usuarios desde la consola de admin. Usa los MISMOS campos y la misma
// validación que el formulario público (FormularioPersona); lo único extra es
// elegir el rol. La foto es obligatoria y se sube dentro de la Cloud Function.
function CreateUser() {
  const form = useFormularioPersona();
  const [rol, setRol] = useState(ROL_MULTIPLICADOR);
  const [loading, setLoading] = useState(false);
  const [notification, setNotification] = useState({ message: "", type: "" });
  const navigate = useNavigate();

  const handleCreateUser = async (e) => {
    e.preventDefault();
    setNotification({ message: "", type: "" });

    const error = form.validar({ conCuenta: true });
    if (error) {
      setNotification({ message: error, type: "error" });
      return;
    }

    setLoading(true);
    try {
      const datos = await form.payloadCuenta();
      const result = await createUserAdminCallable({ ...datos, rol });
      if (result.data.success) {
        setNotification({ message: result.data.message || "Usuario creado.", type: "success" });
        form.reset();
        setRol(ROL_MULTIPLICADOR);
      }
    } catch (err) {
      console.error("Error al llamar a createUserAdmin:", err);
      setNotification({
        message: err.message || "Ocurrió un error al crear el usuario.",
        type: "error",
      });
    } finally {
      setLoading(false);
    }
  };

  const aviso = notification.message ? notification : form.avisoPadron;

  return (
    <div className="create-user-container">
      <h2>Crear Nuevo Usuario Activista</h2>
      <form onSubmit={handleCreateUser} className="create-user-form">
        <CamposPersona
          form={form}
          conCuenta
          disabled={loading}
          etiquetaPassword="Contraseña Temporal (mín. 6 caracteres)"
        />

        <div className="input-group">
          <label htmlFor="rol">Asignar Rol</label>
          <select
            id="rol"
            value={rol}
            onChange={(e) => setRol(e.target.value)}
            disabled={loading}
          >
            <option value={ROL_MULTIPLICADOR}>Multiplicador</option>
            <option value={ROL_LIDER}>Lider de Zona</option>
            <option value={ROL_ADMIN}>Administrador</option>
          </select>
        </div>

        <button type="submit" disabled={loading || form.isSearching}>
          {loading
            ? "Creando..."
            : form.isSearching
            ? "Buscando padrón..."
            : "Crear Usuario"}
        </button>

        {aviso && aviso.message && (
          <div className={`notification ${aviso.type}`}>{aviso.message}</div>
        )}

        <button
          type="button"
          onClick={() => navigate("/admin/usuarios")}
          className="back-button"
        >
          Volver a la Lista
        </button>
      </form>
    </div>
  );
}

export default CreateUser;
