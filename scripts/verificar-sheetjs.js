#!/usr/bin/env node
/**
 * Chequeo de SheetJS vendorizado (Paquete E, v1.7.0).
 *
 * SheetJS no es dependencia npm (el `xlsx` de npm quedó en 0.18.5 y
 * las versiones vigentes solo salen en cdn.sheetjs.com), así que ni
 * Dependabot ni `npm audit` avisan de él. Este script es el aviso:
 *
 *   node scripts/verificar-sheetjs.js            # local: inventario,
 *     hash SHA-256, versión que reporta la librería y referencias en
 *     servidor/visor/worker. Sin red; apto para CI/tests.
 *   node scripts/verificar-sheetjs.js --en-linea # además consulta la
 *     documentación oficial de SheetJS y avisa si la versión vigente
 *     ya no es la vendorizada. No descarga ni instala nada.
 *
 * Salida: 0 = todo coincide · 1 = el archivo local no coincide con el
 * inventario · 2 = hay versión oficial más nueva (o no se pudo
 * consultar en línea). Actualización: docs/OPERACION.md.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const OFFICIAL_DOCS = 'https://docs.sheetjs.com/docs/getting-started/installation/standalone/';

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0) ? -1 : 1;
  }
  return 0;
}

// La página oficial dice «The current version is X.Y.Z».
function parseOfficialVersion(html) {
  const m = String(html).match(/current version is\s*([0-9]+\.[0-9]+\.[0-9]+)/i)
    || String(html).match(/cdn\.sheetjs\.com\/xlsx-([0-9]+\.[0-9]+\.[0-9]+)\//);
  return m ? m[1] : null;
}

function checkLocal(root) {
  const base = root || ROOT;
  const problems = [];
  const inventory = JSON.parse(
    fs.readFileSync(path.join(base, 'public', 'vendor', 'sheetjs-inventario.json'), 'utf8'));
  const file = path.join(base, 'public', 'vendor', inventory.archivo);
  if (!fs.existsSync(file)) {
    return { inventory, problems: [`falta public/vendor/${inventory.archivo}`] };
  }
  const bytes = fs.readFileSync(file);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== inventory.sha256) {
    problems.push(`SHA-256 no coincide con el inventario (archivo ${sha256}, inventario ${inventory.sha256}): el vendorizado cambió sin actualizar el inventario.`);
  }
  let reported = null;
  try {
    // La librería standalone se puede cargar en Node para leer su versión.
    delete require.cache[require.resolve(file)];
    reported = require(file).version;
  } catch (err) {
    problems.push('no se pudo cargar la librería para leer su versión: ' + err.message);
  }
  if (reported && reported !== inventory.version) {
    problems.push(`la librería reporta versión ${reported} y el inventario dice ${inventory.version}.`);
  }
  if (!inventory.archivo.includes(inventory.version)) {
    problems.push('el nombre del archivo no lleva la versión del inventario.');
  }
  const refs = ['server.js', 'public/assets/viewer.js', 'public/assets/parse-worker.js'];
  for (const ref of refs) {
    const content = fs.readFileSync(path.join(base, ref), 'utf8');
    if (!content.includes(inventory.archivo)) {
      problems.push(`${ref} no referencia ${inventory.archivo}.`);
    }
    const other = content.match(/xlsx-([0-9]+\.[0-9]+\.[0-9]+)\.full\.min\.js/g) || [];
    for (const name of other) {
      if (name !== inventory.archivo) problems.push(`${ref} referencia también ${name}.`);
    }
  }
  if (!fs.existsSync(path.join(base, 'public', 'vendor', 'LICENSE-sheetjs.txt'))) {
    problems.push('falta public/vendor/LICENSE-sheetjs.txt.');
  }
  return { inventory, sha256, reported, problems };
}

async function main() {
  const { inventory, sha256, reported, problems } = checkLocal();
  console.log(`SheetJS vendorizado: ${inventory.archivo} (versión ${inventory.version}, ` +
    `librería reporta ${reported || '?'}, SHA-256 ${sha256 || '?'})`);
  console.log(`Fuente oficial: ${inventory.fuente_oficial} · verificado el ${inventory.verificado_el}`);
  if (problems.length) {
    problems.forEach((p) => console.error('PROBLEMA:', p));
    process.exit(1);
  }
  console.log('Local: inventario, hash y referencias coinciden.');
  if (!process.argv.includes('--en-linea')) {
    console.log('Para comparar contra la versión vigente oficial: node scripts/verificar-sheetjs.js --en-linea');
    return;
  }
  let html;
  try {
    const res = await fetch(OFFICIAL_DOCS, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    html = await res.text();
  } catch (err) {
    console.error('No se pudo consultar la documentación oficial de SheetJS:', err.message,
      '— revisa a mano', OFFICIAL_DOCS);
    process.exit(2);
  }
  const official = parseOfficialVersion(html);
  if (!official) {
    console.error('La página oficial no declaró versión reconocible; revisa a mano', OFFICIAL_DOCS);
    process.exit(2);
  }
  if (compareVersions(inventory.version, official) < 0) {
    console.error(`AVISO: SheetJS oficial ya va en ${official} y el vendorizado es ${inventory.version}. ` +
      'Actualiza solo desde cdn.sheetjs.com siguiendo docs/OPERACION.md (revisar CVE de la nueva versión antes).');
    process.exit(2);
  }
  console.log(`En línea: la versión oficial vigente es ${official}; el vendorizado está al día.`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { compareVersions, parseOfficialVersion, checkLocal, OFFICIAL_DOCS };
