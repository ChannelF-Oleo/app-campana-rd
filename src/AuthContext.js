import React, { createContext, useContext, useState, useEffect } from "react";
import { auth, db } from "./firebase";
import { onAuthStateChanged, signOut } from "firebase/auth";
import {
  doc,
  getDoc,
  updateDoc,
  serverTimestamp,
} from "firebase/firestore";

const AuthContext = createContext({
  user: null,
  isAuthenticated: false,
  isLoading: true,
  logout: () => {},
  authNotice: "",
  clearAuthNotice: () => {},
});

export const useAuth = () => useContext(AuthContext);

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  // Aviso para la pantalla de login (p.ej. se entró con Google sin tener cuenta).
  const [authNotice, setAuthNotice] = useState("");

  // --- 1. LÓGICA DE ACTIVIDAD (Heartbeat) ---
  useEffect(() => {
    if (!user) return;

    const reportActivity = async () => {
      try {
        const userRef = doc(db, "users", user.uid);
        await updateDoc(userRef, {
          lastActivity: serverTimestamp(),
          forceLogout: false,
        });
      } catch (error) {
        console.warn("Error reportando actividad:", error);
      }
    };

    reportActivity();
    const INTERVAL_MS = 15 * 60 * 1000;
    const intervalId = setInterval(reportActivity, INTERVAL_MS);

    return () => clearInterval(intervalId);
  }, [user]);

  // --- 2. VERIFICACIÓN DE SESIÓN ---
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      try {
        if (firebaseUser) {
          const userDocRef = doc(db, "users", firebaseUser.uid);
          const userDoc = await getDoc(userDocRef);

          if (userDoc.exists()) {
            // --- USUARIO EXISTENTE ---
            const userData = userDoc.data();
            const lastSignInTime = new Date(
              firebaseUser.metadata.lastSignInTime
            ).getTime();
            const now = Date.now();
            const isFreshLogin = now - lastSignInTime < 60 * 1000;

            if (userData.forceLogout && !isFreshLogin) {
              console.warn("Sesión cerrada por inactividad.");
              await signOut(auth);
              setUser(null);
            } else {
              setUser({
                uid: firebaseUser.uid,
                email: firebaseUser.email,
                ...userData,
              });
            }
          } else {
            // --- SIN PERFIL ---
            // Las cuentas solo se crean desde los formularios de alta (admin,
            // registro público, enlace de invitación), que exigen cédula y
            // foto. Entrar con Google sin perfil ya NO crea uno: antes eso
            // dejaba usuarios sin cédula y sin zona. Se cierra la sesión.
            console.warn("Sesión sin perfil en users:", firebaseUser.uid);
            setAuthNotice(
              "Tu cuenta no está registrada en la plataforma. Pide tu alta a un administrador o regístrate con tu enlace de invitación."
            );
            // Se borra la cuenta de Auth recién creada por el popup (solo si
            // es únicamente de Google/externa): si quedara, su correo
            // bloquearía el alta posterior ("ese correo ya pertenece a otra
            // cuenta"). El servidor también limpia huérfanas al dar de alta.
            const soloFederado =
              firebaseUser.providerData.length > 0 &&
              firebaseUser.providerData.every((p) => p.providerId !== "password");
            if (soloFederado) {
              try {
                await firebaseUser.delete();
              } catch (deleteError) {
                console.warn("No se pudo borrar la cuenta sin perfil:", deleteError);
              }
            }
            await signOut(auth);
            setUser(null);
          }
        } else {
          setUser(null);
        }
      } catch (error) {
        console.error("Error sesión:", error);
        setUser(null);
      } finally {
        setIsLoading(false);
      }
    });

    return () => unsubscribe();
  }, []);

  const logout = async () => {
    setIsLoading(true);
    await signOut(auth);
    setUser(null);
    setIsLoading(false);
  };

  const clearAuthNotice = () => setAuthNotice("");

  const value = {
    user,
    isAuthenticated: !!user,
    isLoading,
    logout,
    authNotice,
    clearAuthNotice,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export { AuthContext };
