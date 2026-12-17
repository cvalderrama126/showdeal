// Read-only comparison; this script never applies files or changes configuration.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const base = process.argv.includes('--base');
const rootArg = process.argv.find(value => value.startsWith('--app-root='));
const appRoot = rootArg ? rootArg.slice('--app-root='.length) : '/app';
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifiesto.json'), 'utf8'));
let errors = 0;
for (const entry of manifest.archivos) {
  const target = path.join(appRoot, entry.destino_contenedor.slice('/app/'.length));
  let actual;
  try { actual = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'); }
  catch (error) {
    if (base && error.code === 'ENOENT' && entry.accion === 'crear') {
      console.log('OK NUEVO: ' + entry.destino_contenedor); continue;
    }
    console.error('FALTA/NO LEGIBLE: ' + entry.destino_contenedor); errors++; continue;
  }
  const accepted = base ? [entry.sha256, entry.sha256_base_commit, entry.sha256_version_anterior].filter(Boolean) : [entry.sha256];
  if (accepted.includes(actual)) console.log('OK: ' + entry.destino_contenedor);
  else { console.error('DIFIERE: ' + entry.destino_contenedor + ' SHA-256=' + actual); errors++; }
}
if (errors) console.error(base ? 'NO ACTIVAR: hay versiones no conciliadas. Requieren revisar sus diferencias antes de reemplazar.' : 'NO ACTIVAR: la imagen no contiene exactamente el parche entregado.');
else console.log(base ? 'BASE COMPATIBLE CON LAS VERSIONES CONOCIDAS' : 'LOS 12 ARCHIVOS COINCIDEN CON EL PARCHE');
process.exitCode = errors ? 1 : 0;
