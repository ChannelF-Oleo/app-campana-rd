import React, { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { db } from "../../firebase";
import { collection, getDocs, doc, updateDoc } from "firebase/firestore";
import AvatarFoto from "../ui/AvatarFoto";
import {
  USUARIOS_POR_PAGINA,
  ROL_ADMIN,
  ROL_LIDER,
  ROL_MULTIPLICADOR,
  normalizarCedula,
} from "../../constants";
import {
  zonaEfectiva,
  ETIQUETA_SIN_ZONA,
} from "../../data/ubicacionElectoral";
import { aFecha, enRangoFecha } from "../../utils/fechas";
import DateRangeFilter from "../ui/DateRangeFilter";

// Tipos de regalo disponibles para cada ración navideña.
const TIPOS_REGALO = ["saco", "canasta", "bono"];

// Valor del filtro de zona para "sin zona" (vacía). Solo UI, nunca se guarda.
const FILTRO_SIN_ZONA = "__sin_zona__";

// Devuelve "2 saco, 1 canasta, 3 bono" a partir del array de raciones del
// usuario. Cadena vacía si no tiene nada asignado.
function formatRaciones(raciones) {
  if (!Array.isArray(raciones) || raciones.length === 0) return "";
  return raciones
    .filter((r) => r && r.tipo && Number(r.cantidad) > 0)
    .map((r) => `${Number(r.cantidad)} ${r.tipo}`)
    .join(", ");
}

// --- SPINNER DE CARGA ---
function LoadingSpinner({ message = "Cargando..." }) {
  return (
    <div className="loading-overlay">
      <div className="spinner-container">
        <div className="spinner" aria-label="Cargando"></div>
        <p className="spinner-text">{message}</p>
      </div>
    </div>
  );
}

// --- MODAL DE ASIGNACIÓN DE RACIONES ---
// Edita la lista de regalitos de un usuario: cada línea es un tipo (saco,
// canasta o bono) con su cantidad. "Añadir" agrega otra línea; la X la quita.
function AsignarRacionModal({ user, onClose, onSave }) {
  const [lineas, setLineas] = useState(() => {
    const previas = Array.isArray(user.raciones) ? user.raciones : [];
    return previas.length
      ? previas.map((r) => ({
          tipo: TIPOS_REGALO.includes(r.tipo) ? r.tipo : TIPOS_REGALO[0],
          cantidad: Number(r.cantidad) > 0 ? Number(r.cantidad) : 1,
        }))
      : [];
  });
  const [loadingSave, setLoadingSave] = useState(false);
  const [error, setError] = useState("");

  const addLinea = () =>
    setLineas((prev) => [...prev, { tipo: TIPOS_REGALO[0], cantidad: 1 }]);

  const removeLinea = (idx) =>
    setLineas((prev) => prev.filter((_, i) => i !== idx));

  const updateLinea = (idx, campo, valor) =>
    setLineas((prev) =>
      prev.map((l, i) => (i === idx ? { ...l, [campo]: valor } : l))
    );

  const handleSave = async () => {
    setError("");
    // Normalizar: descartar cantidades inválidas (< 1) y tipos desconocidos,
    // luego fusionar líneas del mismo tipo para que el documento de
    // distribución muestre un total por tipo ("5 saco") y no líneas sueltas
    // ("2 saco, 3 saco").
    const porTipo = lineas
      .map((l) => ({
        tipo: l.tipo,
        cantidad: Math.max(1, parseInt(l.cantidad, 10) || 1),
      }))
      .filter((l) => TIPOS_REGALO.includes(l.tipo))
      .reduce((acc, l) => {
        acc.set(l.tipo, (acc.get(l.tipo) || 0) + l.cantidad);
        return acc;
      }, new Map());
    const limpias = TIPOS_REGALO.filter((t) => porTipo.has(t)).map((t) => ({
      tipo: t,
      cantidad: porTipo.get(t),
    }));

    setLoadingSave(true);
    try {
      await onSave(user.id, limpias);
    } catch (e) {
      console.error("Error al guardar raciones:", e);
      setError("Error al guardar la asignación.");
      setLoadingSave(false);
    }
  };

  // Portal en <body>: ver nota en ManageUsers (backdrop-filter del panel rompe
  // el centrado de los hijos position:fixed).
  return createPortal(
    <div className="modal-backdrop">
      <div className="modal-content glass-panel">
        <h3>
          <span role="img" aria-label="Regalo" style={{ marginRight: 8 }}>
            🎁
          </span>
          Asignar raciones: {user.nombre}
        </h3>
        <p style={{ color: "#666", marginTop: -8 }}>
          Zona: {user.zona || ETIQUETA_SIN_ZONA}
          {user.telefono ? ` · Tel: ${user.telefono}` : ""}
        </p>

        {lineas.length === 0 ? (
          <p style={{ color: "#666", margin: "16px 0" }}>
            Sin regalitos asignados. Pulsa «Añadir» para agregar uno.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, margin: "16px 0" }}>
            {lineas.map((linea, idx) => (
              <div
                key={idx}
                style={{ display: "flex", gap: 8, alignItems: "center" }}
              >
                <select
                  value={linea.tipo}
                  onChange={(e) => updateLinea(idx, "tipo", e.target.value)}
                  className="role-filter-select"
                  style={{ flex: 1 }}
                  disabled={loadingSave}
                >
                  {TIPOS_REGALO.map((t) => (
                    <option key={t} value={t}>
                      {t.charAt(0).toUpperCase() + t.slice(1)}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min="1"
                  value={linea.cantidad}
                  onChange={(e) => updateLinea(idx, "cantidad", e.target.value)}
                  className="search-input"
                  style={{ width: 90 }}
                  aria-label="Cantidad"
                  disabled={loadingSave}
                />
                <button
                  type="button"
                  onClick={() => removeLinea(idx)}
                  className="delete-button icon-only"
                  title="Quitar"
                  style={{ borderColor: "#ef4444", color: "#ef4444" }}
                  disabled={loadingSave}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={addLinea}
          className="create-user-button"
          style={{ marginTop: 4 }}
          disabled={loadingSave}
        >
          + Añadir
        </button>

        {error && <p className="error-message">{error}</p>}

        <div className="modal-actions">
          <button
            onClick={handleSave}
            className="save-button"
            disabled={loadingSave}
          >
            {loadingSave ? "Guardando..." : "Guardar"}
          </button>
          <button
            onClick={onClose}
            className="cancel-button"
            disabled={loadingSave}
          >
            Cancelar
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

// Abre una ventana de impresión con el "Documento de distribución": lista con
// Zona, Nombre, Apodo, Celular y Regalitos. El usuario puede imprimir o guardar
// como PDF desde el diálogo del navegador.
function imprimirDocumentoDistribucion(usuarios) {
  const filas = usuarios
    .map((u) => {
      const regalitos = formatRaciones(u.raciones);
      return `
        <tr>
          <td>${escapar(u.zona || ETIQUETA_SIN_ZONA)}</td>
          <td>${escapar(u.nombre || "—")}</td>
          <td>${escapar(u.apodo || "—")}</td>
          <td>${escapar(u.telefono || "—")}</td>
          <td>${escapar(regalitos || "—")}</td>
        </tr>`;
    })
    .join("");

  // Totales por tipo (para que los repartidores sepan cuánto cargar al camión).
  const totales = {};
  usuarios.forEach((u) => {
    (Array.isArray(u.raciones) ? u.raciones : []).forEach((r) => {
      if (r && r.tipo && Number(r.cantidad) > 0) {
        totales[r.tipo] = (totales[r.tipo] || 0) + Number(r.cantidad);
      }
    });
  });
  const PLURAL = { saco: "Sacos", canasta: "Canastas", bono: "Bonos" };
  // Orden fijo (saco, canasta, bono) y luego cualquier otro que apareciera.
  const tiposOrden = [
    ...TIPOS_REGALO.filter((t) => totales[t]),
    ...Object.keys(totales).filter((t) => !TIPOS_REGALO.includes(t)),
  ];
  const filasTotales = tiposOrden
    .map(
      (t) =>
        `<tr><td>Total ${escapar(PLURAL[t] || t)}</td><td class="num">${
          totales[t]
        }</td></tr>`
    )
    .join("");

  const fecha = new Date().toLocaleDateString("es-DO", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <title>Documento de distribucion</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, sans-serif; color: #111; margin: 24px; }
    h1 { font-size: 20px; margin: 0 0 4px; text-align: center; }
    .meta { text-align: center; color: #555; font-size: 12px; margin-bottom: 16px; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { border: 1px solid #999; padding: 6px 8px; text-align: left; vertical-align: top; }
    th { background: #f0f0f0; }
    tbody tr:nth-child(even) td { background: #fafafa; }
    .totales { margin-top: 20px; page-break-inside: avoid; }
    .totales h2 { font-size: 15px; margin: 0 0 6px; }
    .totales table { width: auto; min-width: 240px; }
    .totales td { font-size: 14px; }
    .totales td.num { text-align: right; font-weight: bold; }
    .totales tfoot td { border-top: 2px solid #333; font-weight: bold; }
    @media print { body { margin: 10mm; } }
  </style>
</head>
<body>
  <h1>Documento de distribucion</h1>
  <div class="meta">Generado el ${fecha} · ${usuarios.length} beneficiario(s)</div>
  <table>
    <thead>
      <tr>
        <th>Zona</th>
        <th>Nombre</th>
        <th>Apodo</th>
        <th>Celular</th>
        <th>Regalitos</th>
      </tr>
    </thead>
    <tbody>
      ${filas}
    </tbody>
  </table>

  <div class="totales">
    <h2>Totales para cargar</h2>
    <table>
      <tbody>
        ${filasTotales || '<tr><td colspan="2">Sin regalitos</td></tr>'}
      </tbody>
      <tfoot>
        <tr>
          <td>Beneficiarios</td>
          <td class="num">${usuarios.length}</td>
        </tr>
      </tfoot>
    </table>
  </div>

  <script>
    window.onload = function () { window.print(); };
  </script>
</body>
</html>`;

  const ventana = window.open("", "_blank");
  if (!ventana) {
    alert(
      "El navegador bloqueó la ventana de impresión. Permite las ventanas emergentes e inténtalo de nuevo."
    );
    return;
  }
  ventana.document.open();
  ventana.document.write(html);
  ventana.document.close();
}

// Escapa texto para insertarlo con seguridad en el HTML de impresión.
function escapar(valor) {
  return String(valor).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// --- COMPONENTE PRINCIPAL ---
function ManageRaciones() {
  const [allUsers, setAllUsers] = useState([]);
  const [filteredUsers, setFilteredUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [roleFilter, setRoleFilter] = useState("todos");
  const [zonaFilter, setZonaFilter] = useState("todas");
  const [sectorFilter, setSectorFilter] = useState("todos");
  const [subsectorFilter, setSubsectorFilter] = useState("todos");
  const [asignacionFilter, setAsignacionFilter] = useState("todos");
  const [fechaDesde, setFechaDesde] = useState("");
  const [fechaHasta, setFechaHasta] = useState("");

  // Zonas / sectores / subsectores presentes (para poblar los filtros).
  const zonasDisponibles = Array.from(
    new Set(allUsers.map((u) => u.zona).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));
  const sectoresDisponibles = Array.from(
    new Set(allUsers.map((u) => u.sector).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));
  const subsectoresDisponibles = Array.from(
    new Set(
      allUsers
        .filter((u) => sectorFilter === "todos" || u.sector === sectorFilter)
        .map((u) => u.subsector)
        .filter(Boolean)
    )
  ).sort((a, b) => a.localeCompare(b));

  // --- PAGINACIÓN ---
  const [currentPage, setCurrentPage] = useState(1);
  const totalPages = Math.ceil(filteredUsers.length / USUARIOS_POR_PAGINA);
  const paginatedUsers = filteredUsers.slice(
    (currentPage - 1) * USUARIOS_POR_PAGINA,
    currentPage * USUARIOS_POR_PAGINA
  );

  const handlePageChange = (page) => {
    if (page < 1 || page > totalPages) return;
    setCurrentPage(page);
    document
      .querySelector(".table-wrapper")
      ?.scrollIntoView({ behavior: "smooth" });
  };

  const fetchUsersAndMetrics = async () => {
    setLoading(true);
    try {
      const usersSnapshot = await getDocs(collection(db, "users"));
      let usersList = usersSnapshot.docs.map((d) => ({
        id: d.id,
        uid: d.id,
        ...d.data(),
      }));

      // Datos del simpatizante vinculado (teléfono, zona...) por cédula: los
      // usuarios antiguos no los tienen en su propio doc.
      const simpatizantesSnapshot = await getDocs(
        collection(db, "simpatizantes")
      );
      const datosSimpPorCedula = {};
      simpatizantesSnapshot.forEach((d) => {
        const data = d.data();
        const ced = normalizarCedula(data.cedula);
        if (ced && !datosSimpPorCedula[ced]) {
          datosSimpPorCedula[ced] = {
            telefono: data.telefono || "",
            zona: data.zona || "",
            sector: data.sector || "",
            subsector: data.subsector || "",
          };
        }
      });

      usersList = usersList.map((user) => {
        const ced = normalizarCedula(user.cedula);
        const simp = datosSimpPorCedula[ced] || {};
        return {
          ...user,
          raciones: Array.isArray(user.raciones) ? user.raciones : [],
          telefono: user.telefono || simp.telefono || "",
          zona: zonaEfectiva(user.zona) || zonaEfectiva(simp.zona),
          sector: user.sector || simp.sector || "",
          subsector: user.subsector || simp.subsector || "",
          fechaCreacion: aFecha(user.createdAt) || aFecha(user.fechaRegistro),
        };
      });

      setAllUsers(usersList);
      setFilteredUsers(usersList);
    } catch (error) {
      console.error("Error fetching data:", error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchUsersAndMetrics();
  }, []);

  useEffect(() => {
    let currentUsers = [...allUsers];
    if (roleFilter !== "todos") {
      currentUsers = currentUsers.filter((user) => user.rol === roleFilter);
    }
    if (zonaFilter !== "todas") {
      const buscada = zonaFilter === FILTRO_SIN_ZONA ? "" : zonaFilter;
      currentUsers = currentUsers.filter((user) => user.zona === buscada);
    }
    if (sectorFilter !== "todos") {
      currentUsers = currentUsers.filter((user) => user.sector === sectorFilter);
    }
    if (subsectorFilter !== "todos") {
      currentUsers = currentUsers.filter(
        (user) => user.subsector === subsectorFilter
      );
    }
    if (asignacionFilter !== "todos") {
      const tieneRaciones = (user) => formatRaciones(user.raciones) !== "";
      currentUsers = currentUsers.filter((user) =>
        asignacionFilter === "con" ? tieneRaciones(user) : !tieneRaciones(user)
      );
    }
    if (fechaDesde || fechaHasta) {
      currentUsers = currentUsers.filter((user) =>
        enRangoFecha(user.fechaCreacion, fechaDesde, fechaHasta)
      );
    }
    if (searchTerm) {
      const lowerSearchTerm = searchTerm.toLowerCase();
      currentUsers = currentUsers.filter(
        (user) =>
          (user.nombre &&
            user.nombre.toLowerCase().includes(lowerSearchTerm)) ||
          (user.email && user.email.toLowerCase().includes(lowerSearchTerm)) ||
          (user.cedula && user.cedula.includes(searchTerm))
      );
    }
    setFilteredUsers(currentUsers);
  }, [
    searchTerm,
    roleFilter,
    zonaFilter,
    sectorFilter,
    subsectorFilter,
    asignacionFilter,
    fechaDesde,
    fechaHasta,
    allUsers,
  ]);

  // Volver a la página 1 solo cuando cambian los filtros, no cuando se guarda
  // una ración (que muta allUsers): así asignar en la página 5 no salta a la 1.
  useEffect(() => {
    setCurrentPage(1);
  }, [
    searchTerm,
    roleFilter,
    zonaFilter,
    sectorFilter,
    subsectorFilter,
    asignacionFilter,
    fechaDesde,
    fechaHasta,
  ]);

  const handleGiftClick = (user) => {
    setEditingUser(user);
    setIsModalOpen(true);
  };

  const handleCloseModal = () => {
    setIsModalOpen(false);
    setEditingUser(null);
  };

  const handleSaveRaciones = async (userId, raciones) => {
    const userDocRef = doc(db, "users", userId);
    try {
      await updateDoc(userDocRef, { raciones });
      // Reflejar el cambio en memoria sin recargar toda la lista.
      setAllUsers((prev) =>
        prev.map((u) => (u.id === userId ? { ...u, raciones } : u))
      );
      handleCloseModal();
    } catch (error) {
      console.error("Error updating raciones:", error);
      // El modal muestra el error en línea al re-lanzar; evitamos el alert
      // duplicado para el mismo evento.
      throw error;
    }
  };

  // Documento de distribución: solo los beneficiarios con al menos un regalito,
  // dentro de los filtros activos.
  const handleImprimir = () => {
    const conRaciones = filteredUsers.filter(
      (u) => formatRaciones(u.raciones) !== ""
    );
    if (conRaciones.length === 0) {
      alert(
        "No hay beneficiarios con raciones asignadas en la lista actual. Asigna regalitos con el botón de regalo o ajusta los filtros."
      );
      return;
    }
    imprimirDocumentoDistribucion(conRaciones);
  };

  return (
    <div className="manage-users-container glass-panel">
      {loading && <LoadingSpinner message="Cargando..." />}

      <div className="manage-users-header">
        <h2>
          <span role="img" aria-label="Regalo" style={{ marginRight: 8 }}>
            🎁
          </span>
          Raciones Navideñas
        </h2>
        <button onClick={handleImprimir} className="create-user-button">
          Imprimir / Exportar distribución
        </button>
      </div>

      <div className="filters-bar-wrapper">
        <input
          type="text"
          placeholder="Buscar por nombre, email o cédula..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          className="search-input filters-search"
        />
        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="role-filter-select"
        >
          <option value="todos">Todos los Roles</option>
          <option value={ROL_ADMIN}>Administrador</option>
          <option value={ROL_LIDER}>Lider de Zona</option>
          <option value={ROL_MULTIPLICADOR}>Multiplicador</option>
        </select>
        <select
          value={zonaFilter}
          onChange={(e) => {
            setZonaFilter(e.target.value);
            setSectorFilter("todos");
            setSubsectorFilter("todos");
          }}
          className="role-filter-select"
        >
          <option value="todas">Todas las Zonas</option>
          {zonasDisponibles.map((zona) => (
            <option key={zona} value={zona}>
              {zona}
            </option>
          ))}
          <option value={FILTRO_SIN_ZONA}>{ETIQUETA_SIN_ZONA}</option>
        </select>
        <select
          value={sectorFilter}
          onChange={(e) => {
            setSectorFilter(e.target.value);
            setSubsectorFilter("todos");
          }}
          className="role-filter-select"
        >
          <option value="todos">Todos los Sectores</option>
          {sectoresDisponibles.map((sec) => (
            <option key={sec} value={sec}>
              {sec}
            </option>
          ))}
        </select>
        <select
          value={subsectorFilter}
          onChange={(e) => setSubsectorFilter(e.target.value)}
          className="role-filter-select"
        >
          <option value="todos">Todos los Subsectores</option>
          {subsectoresDisponibles.map((sub) => (
            <option key={sub} value={sub}>
              {sub}
            </option>
          ))}
        </select>
        <select
          value={asignacionFilter}
          onChange={(e) => setAsignacionFilter(e.target.value)}
          className="role-filter-select"
        >
          <option value="todos">Todas las asignaciones</option>
          <option value="con">Con asignación</option>
          <option value="sin">Sin asignación</option>
        </select>
        <DateRangeFilter
          titulo="Creado"
          desde={fechaDesde}
          hasta={fechaHasta}
          onChange={(desde, hasta) => {
            setFechaDesde(desde);
            setFechaHasta(hasta);
          }}
        />
      </div>

      {/* Resumen de resultados */}
      <div className="results-summary">
        {filteredUsers.length > 0 ? (
          <span>
            Mostrando{" "}
            <strong>
              {(currentPage - 1) * USUARIOS_POR_PAGINA + 1}–
              {Math.min(currentPage * USUARIOS_POR_PAGINA, filteredUsers.length)}
            </strong>{" "}
            de <strong>{filteredUsers.length}</strong> personas
          </span>
        ) : (
          !loading && <span>No se encontraron personas.</span>
        )}
      </div>

      <div className="table-wrapper">
        <table className="users-table">
          <thead>
            <tr>
              <th>Foto</th>
              <th>Nombre</th>
              <th>Zona</th>
              <th>Teléfono</th>
              <th>Regalitos</th>
              <th>Acciones</th>
            </tr>
          </thead>
          <tbody>
            {paginatedUsers.length > 0 ? (
              paginatedUsers.map((user) => {
                const resumen = formatRaciones(user.raciones);
                return (
                  <tr key={user.id}>
                    <td data-label="Foto" style={{ width: "60px" }}>
                      <AvatarFoto
                        cedula={user.cedula}
                        nombre={user.nombre}
                        size="40px"
                      />
                    </td>
                    <td data-label="Nombre">
                      <div style={{ fontWeight: "600" }}>
                        {user.nombre || "N/A"}
                      </div>
                      {user.apodo ? (
                        <small style={{ color: "#666" }}>({user.apodo})</small>
                      ) : null}
                    </td>
                    <td data-label="Zona">{user.zona || ETIQUETA_SIN_ZONA}</td>
                    <td data-label="Teléfono">{user.telefono || "—"}</td>
                    <td data-label="Regalitos">
                      {resumen ? (
                        <span>{resumen}</span>
                      ) : (
                        <small style={{ color: "#999" }}>Sin asignar</small>
                      )}
                    </td>
                    <td data-label="Acciones" className="actions-cell">
                      <button
                        onClick={() => handleGiftClick(user)}
                        className="edit-button icon-only"
                        title="Asignar raciones"
                      >
                        🎁
                      </button>
                    </td>
                  </tr>
                );
              })
            ) : (
              !loading && (
                <tr>
                  <td colSpan="6" className="empty-state">
                    No se encontraron personas.
                  </td>
                </tr>
              )
            )}
          </tbody>
        </table>
      </div>

      {/* --- CONTROLES DE PAGINACIÓN --- */}
      {totalPages > 1 && (
        <div className="pagination-controls">
          <button
            className="pagination-btn"
            onClick={() => handlePageChange(1)}
            disabled={currentPage === 1}
            title="Primera página"
          >
            «
          </button>
          <button
            className="pagination-btn"
            onClick={() => handlePageChange(currentPage - 1)}
            disabled={currentPage === 1}
            title="Página anterior"
          >
            ‹
          </button>

          {Array.from({ length: totalPages }, (_, i) => i + 1)
            .filter(
              (page) =>
                page === 1 ||
                page === totalPages ||
                Math.abs(page - currentPage) <= 1
            )
            .reduce((acc, page, idx, arr) => {
              if (idx > 0 && page - arr[idx - 1] > 1) {
                acc.push("...");
              }
              acc.push(page);
              return acc;
            }, [])
            .map((item, idx) =>
              item === "..." ? (
                <span key={`ellipsis-${idx}`} className="pagination-ellipsis">
                  …
                </span>
              ) : (
                <button
                  key={item}
                  className={`pagination-btn ${
                    item === currentPage ? "active" : ""
                  }`}
                  onClick={() => handlePageChange(item)}
                >
                  {item}
                </button>
              )
            )}

          <button
            className="pagination-btn"
            onClick={() => handlePageChange(currentPage + 1)}
            disabled={currentPage === totalPages}
            title="Página siguiente"
          >
            ›
          </button>
          <button
            className="pagination-btn"
            onClick={() => handlePageChange(totalPages)}
            disabled={currentPage === totalPages}
            title="Última página"
          >
            »
          </button>
        </div>
      )}

      {isModalOpen && editingUser && (
        <AsignarRacionModal
          user={editingUser}
          onClose={handleCloseModal}
          onSave={handleSaveRaciones}
        />
      )}
    </div>
  );
}

export default ManageRaciones;
