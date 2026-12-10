import { zonaEfectiva } from "./ubicacionElectoral";

describe("zonaEfectiva", () => {
  it("trata el literal 'Sin Asignar' como sin zona", () => {
    expect(zonaEfectiva("Sin Asignar")).toBe("");
    expect(zonaEfectiva(" SIN ASIGNAR ")).toBe("");
  });

  it("trata vacío, null y undefined como sin zona", () => {
    expect(zonaEfectiva("")).toBe("");
    expect(zonaEfectiva(null)).toBe("");
    expect(zonaEfectiva(undefined)).toBe("");
  });

  it("conserva una zona real", () => {
    expect(zonaEfectiva("ZONA A1")).toBe("ZONA A1");
  });
});
