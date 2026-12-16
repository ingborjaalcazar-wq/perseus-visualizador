/**
 * Utilidades compartidas de Perseus: errores de API, fechas y
 * normalización de nombres de usuario.
 */
'use strict';

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function nowISO() {
  return new Date().toISOString();
}

/** Clave normalizada para comparar sin mayúsculas, acentos ni espacios
 *  de más. Se hace en JS porque el LOWER de SQLite solo baja de A-Z y no
 *  toca acentos (Á, Í...). */
function nameKey(name) {
  return String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/\s+/g, ' ');
}

/** Nombre visible con longitud máxima: recorta espacios; vacío o más de
 *  100 caracteres es error 400. */
function cleanName(v) {
  if (typeof v !== 'string') throw new ApiError(400, 'Escribe un nombre válido.');
  const s = v.trim();
  if (!s) throw new ApiError(400, 'Escribe un nombre válido.');
  if (s.length > 100) throw new ApiError(400, 'El nombre debe tener como máximo 100 caracteres.');
  return s;
}

/** Nombre de usuario para el inicio de sesión: 3–50 caracteres, solo
 *  letras, dígitos, punto, guion y guion bajo; sin espacios. */
function cleanUsername(v) {
  if (typeof v !== 'string') throw new ApiError(400, 'Escribe un usuario válido.');
  const s = v.trim();
  if (s.length < 3) throw new ApiError(400, 'El usuario debe tener al menos 3 caracteres.');
  if (s.length > 50) throw new ApiError(400, 'El usuario debe tener como máximo 50 caracteres.');
  if (!/^[\p{L}\p{N}._-]+$/u.test(s)) {
    throw new ApiError(400, 'El usuario solo puede tener letras, números, punto, guion y guion bajo.');
  }
  return s;
}

module.exports = { ApiError, nowISO, nameKey, cleanName, cleanUsername };
