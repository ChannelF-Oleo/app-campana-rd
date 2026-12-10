import React, { useState, useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { auth, functions } from "../../firebase";
import { httpsCallable } from "firebase/functions";
import { signInWithEmailAndPassword } from "firebase/auth";
import { GoogleMap, Marker, useLoadScript } from "@react-google-maps/api";
import { useAnalytics } from "../../utils/analytics";
import { useFormularioPersona, CamposPersona } from "../ui/FormularioPersona";
import logo from "../../Felix/Inscribete.png";
import { MAP_INITIAL_CENTER, MAP_DEFAULT_ZOOM } from "../../constants";

const googleMapsApiKey = process.env.REACT_APP_GOOGLE_MAPS_API_KEY;

const mapContainerStyle = {
  width: "100%",
  height: "300px",
  marginBottom: "20px",
  borderRadius: "8px",
};
const initialCenter = MAP_INITIAL_CENTER;
const defaultZoom = MAP_DEFAULT_ZOOM;
const libraries = ["places"];

function useQuery() {
  const location = useLocation();
  return React.useMemo(
    () => new URLSearchParams(location.search),
    [location.search]
  );
}

const registerSimpatizanteCallable = httpsCallable(functions, "registerSimpatizante");
const registerAppUserCallable = httpsCallable(functions, "registerAppUser");

// Formulario público de inscripción (/registro), también usado por el enlace
// de invitación de los multiplicadores (/registro?ref=<uid>).
//
// Siempre registra al simpatizante. Con el interruptor "Quiero una cuenta"
// (o entrando con ?cuenta=1) además crea su usuario, con los mismos campos que
// la consola de admin (FormularioPersona): correo opcional, foto obligatoria y
// contraseña. Quién invitó (ref) lo valida el servidor, no el navegador.
function PublicRegister() {
  const form = useFormularioPersona();
  const queryParams = useQuery();
  const referrerId = queryParams.get("ref");
  const [crearCuenta, setCrearCuenta] = useState(queryParams.get("cuenta") === "1");
  const [aceptaTerminos, setAceptaTerminos] = useState(false);

  const [loading, setLoading] = useState(false);
  // Geolocalización (GPS): estado de carga mientras se obtiene la posición.
  const [obteniendoUbicacion, setObteniendoUbicacion] = useState(false);
  // Soporte del navegador; si no existe, se oculta el botón de auto-ubicar.
  const geolocalizacionDisponible =
    typeof navigator !== "undefined" && "geolocation" in navigator;

  const { trackCampaignEvents } = useAnalytics();

  const [coordinates, setCoordinates] = useState(initialCenter);
  const [notification, setNotification] = useState({ message: "", type: "" });
  const navigate = useNavigate();
  const isSearching = form.isSearching;

  const { isLoaded, loadError } = useLoadScript({
    googleMapsApiKey: googleMapsApiKey,
    libraries,
  });

  const onMarkerDragEnd = useCallback((event) => {
    setCoordinates({
      lat: event.latLng.lat(),
      lng: event.latLng.lng(),
    });
  }, []);

  // Fija las coordenadas con el GPS del dispositivo. El marcador y el center del
  // mapa siguen a `coordinates`, así que se mueven solos al actualizarlo. El
  // arrastre del pin (onMarkerDragEnd) se conserva como ajuste fino.
  //
  // NOTA: la geolocalización del navegador requiere contexto seguro (HTTPS):
  // funciona en localhost y en producción con dominio, pero NO en http:// por IP.
  // En desktop la precisión puede ser baja (WiFi/IP); en móvil con GPS es buena
  // — por eso se mantiene el drag del marcador como ajuste fino.
  const handleUsarUbicacionActual = () => {
    if (!geolocalizacionDisponible) {
      setNotification({
        message: "La geolocalización no está disponible en este navegador.",
        type: "error",
      });
      return;
    }

    setObteniendoUbicacion(true);
    setNotification({ message: "Obteniendo ubicación...", type: "info" });

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setCoordinates({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        });
        setObteniendoUbicacion(false);
        setNotification({
          message: "Ubicación fijada. Puedes arrastrar el pin para ajustarla.",
          type: "success",
        });
      },
      (error) => {
        let message =
          "No se pudo obtener la ubicación. Arrastra el pin manualmente.";
        if (error.code === error.PERMISSION_DENIED) {
          message =
            "Permiso de ubicación denegado. Actívalo o arrastra el pin manualmente.";
        } else if (error.code === error.POSITION_UNAVAILABLE) {
          message = "No se pudo obtener la ubicación. Arrastra el pin manualmente.";
        } else if (error.code === error.TIMEOUT) {
          message = "La ubicación tardó demasiado. Intenta de nuevo o arrastra el pin.";
        }
        setObteniendoUbicacion(false);
        setNotification({ message, type: "error" });
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setNotification({ message: "", type: "" });

    if (isSearching || loading) return;

    if (!aceptaTerminos) {
      setNotification({ message: "Debes aceptar los términos y condiciones.", type: "error" });
      return;
    }

    const error = form.validar({ conCuenta: crearCuenta });
    if (error) {
      setNotification({ message: error, type: "error" });
      return;
    }

    if (!coordinates || (coordinates.lat === initialCenter.lat && coordinates.lng === initialCenter.lng)) {
      setNotification({
        message: "Por favor, arrastra el pin en el mapa para especificar tu ubicación exacta.",
        type: "error",
      });
      return;
    }

    setLoading(true);
    const ubicacionMapa = { lat: coordinates.lat, lng: coordinates.lng };

    try {
      if (crearCuenta) {
        // Crea usuario + simpatizante en el servidor y luego inicia sesión.
        const datos = await form.payloadCuenta();
        const result = await registerAppUserCallable({
          ...datos,
          ...ubicacionMapa,
          ref: referrerId || "",
        });
        trackCampaignEvents.registerSimpatizante();
        try {
          await signInWithEmailAndPassword(auth, result.data.email, datos.password);
          if (result.data.fotoConservada) {
            // Ya había una foto para esta cédula: el servidor la conserva.
            window.alert(
              "Tu cuenta fue creada. Ya teníamos una foto registrada para tu cédula y se mantuvo; si quieres cambiarla, pídeselo a un administrador."
            );
          }
          navigate("/dashboard");
        } catch (loginError) {
          console.error("Cuenta creada, pero falló el inicio de sesión:", loginError);
          form.reset();
          setNotification({
            message: "Tu cuenta fue creada. Inicia sesión con tu cédula y contraseña.",
            type: "success",
          });
        }
        return;
      }

      const result = await registerSimpatizanteCallable({
        ...form.payloadBase(),
        ...ubicacionMapa,
        ref: referrerId || "",
      });

      if (result.data.success) {
        setNotification({ message: result.data.message, type: "success" });
        trackCampaignEvents.registerSimpatizante();
        form.reset();
        setAceptaTerminos(false);
        setCoordinates(initialCenter);
      } else {
        setNotification({ message: result.data.message, type: "error" });
      }
    } catch (err) {
      console.error("Error en el registro público:", err);
      setNotification({
        message: err.message || "No se pudo completar el registro.",
        type: "error",
      });
    } finally {
      setLoading(false);
    }
  };

  if (loadError)
    return (
      <div className="register-container">
        <p className="notification error">
          Error al cargar el mapa de Google Maps. Por favor, verifica la clave API.
        </p>
      </div>
    );

  if (!isLoaded)
    return (
      <div className="register-container">
        <p className="notification success">Cargando formulario y mapa...</p>
      </div>
    );

  return (
    <div className="register-container">
      <form className="register-form" onSubmit={handleSubmit}>
        {referrerId && (
          <p className="referrer-info">Registro referido por un activista.</p>
        )}
        <div className="logo-container">
          <img src={logo} alt="Inscríbete" className="register-logo" />
        </div>
        <h2>Regístrate como simpatizante de Felix Encarnación</h2>
        <p>¡Quiero ser parte!</p>

        {/* ¿Solo simpatizante o también cuenta del equipo? */}
        <div className="cuenta-toggle">
          <div className="checkbox-group">
            <input
              type="checkbox"
              id="crearCuenta"
              checked={crearCuenta}
              onChange={(e) => setCrearCuenta(e.target.checked)}
              disabled={isSearching || loading}
            />
            <label htmlFor="crearCuenta">
              Quiero una cuenta para registrar gente
            </label>
          </div>
          {crearCuenta && (
            <p className="cuenta-toggle-ayuda">
              Tendrás acceso a la app como multiplicador. Sube tu foto y elige
              una contraseña; el correo es opcional (sin correo entras con tu
              cédula).
            </p>
          )}
        </div>

        <CamposPersona
          form={form}
          conCuenta={crearCuenta}
          disabled={loading}
        />

        {/* Google Maps */}
        <div className="map-group input-group">
          <label className="map-label">
            📍 Ubicación Exacta (Arrastra el Pin)
          </label>
          <GoogleMap
            mapContainerStyle={mapContainerStyle}
            zoom={defaultZoom}
            center={coordinates}
          >
            <Marker
              position={coordinates}
              draggable={true}
              onDragEnd={onMarkerDragEnd}
            />
          </GoogleMap>
          {geolocalizacionDisponible ? (
            <button
              type="button"
              className="geolocate-btn"
              onClick={handleUsarUbicacionActual}
              disabled={obteniendoUbicacion || loading || isSearching}
            >
              {obteniendoUbicacion
                ? "Obteniendo ubicación..."
                : "📍 Usar mi ubicación actual"}
            </button>
          ) : (
            <p className="coords-display">
              La geolocalización no está disponible en este navegador; arrastra el
              pin manualmente.
            </p>
          )}
          <p className="coords-display">
            Coordenadas: Lat: {coordinates.lat.toFixed(6)}, Lng:{" "}
            {coordinates.lng.toFixed(6)}
          </p>
        </div>

        {/* Checkbox de Términos */}
        <div className="checkbox-group">
          <input
            type="checkbox"
            id="terminos"
            checked={aceptaTerminos}
            onChange={(e) => setAceptaTerminos(e.target.checked)}
            required
            disabled={isSearching || loading}
          />
          <label htmlFor="terminos">Acepto los términos y condiciones.</label>
        </div>

        <button type="submit" disabled={loading || isSearching}>
          {loading
            ? crearCuenta
              ? "Creando tu cuenta..."
              : "Registrando..."
            : isSearching
            ? "Buscando..."
            : crearCuenta
            ? "Crear mi cuenta"
            : "Firmar y Enviar"}
        </button>

        {(notification.message || form.avisoPadron) && (
          <div
            className={`notification ${
              notification.message ? notification.type : form.avisoPadron.type
            }`}
          >
            {notification.message || form.avisoPadron.message}
          </div>
        )}
      </form>
    </div>
  );
}

export default PublicRegister;
