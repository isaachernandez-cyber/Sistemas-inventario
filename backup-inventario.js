/**
 * backup-inventario.js
 * Genera un respaldo del inventario en Firestore (colección backups_inventario).
 * Usa las credenciales de firebase login — sin serviceAccount.
 *
 * Ejecutar manualmente: node scripts/backup-inventario.js
 * O programarlo en el Programador de tareas de Windows.
 */

const https = require('https');
const path  = require('path');
const fs    = require('fs');
const os    = require('os');

const PROJECT = 'happpen-almacen';
const MAX_BACKUPS = 30; // conservar los últimos 30 respaldos

// ── Token desde firebase-tools ─────────────────────────────────────────────
async function getToken() {
  const p = path.join(os.homedir(), '.config', 'configstore', 'firebase-tools.json');
  if (!fs.existsSync(p)) throw new Error('No hay sesión de Firebase. Ejecuta: firebase login');
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  let refresh = data.tokens?.refresh_token;
  if (!refresh) {
    const users = data.users || [];
    for (const u of users) { if (u.tokens?.refresh_token) { refresh = u.tokens.refresh_token; break; } }
  }
  if (!refresh) throw new Error('No se encontró refresh_token. Ejecuta: firebase login');

  return new Promise((resolve, reject) => {
    const body = `grant_type=refresh_token&refresh_token=${encodeURIComponent(refresh)}&client_id=563584335869-fgrhgmd47bqnekij5i8b5pr03ho849e6.apps.googleusercontent.com&client_secret=j9iVZfS8ywKVx3MFiH5qNMEV`;
    const req  = https.request({
      hostname: 'oauth2.googleapis.com', path: '/token', method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length }
    }, res => {
      let raw = '';
      res.on('data', d => raw += d);
      res.on('end', () => { try { resolve(JSON.parse(raw).access_token); } catch { reject(new Error('Token inválido')); } });
    });
    req.on('error', reject); req.write(body); req.end();
  });
}

// ── REST helper ────────────────────────────────────────────────────────────
function api(method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const base = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
    const url  = new URL(base + urlPath);
    const data = body ? JSON.stringify(body) : null;
    const opts = {
      hostname: url.hostname, path: url.pathname + url.search, method,
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' }
    };
    if (data) opts.headers['Content-Length'] = Buffer.byteLength(data);
    const r = https.request(opts, res => {
      let raw = '';
      res.on('data', d => raw += d);
      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve({}); } });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

// ── Leer todos los productos ───────────────────────────────────────────────
async function getProductos(token) {
  let docs = [], page = null;
  do {
    const qs  = `?pageSize=300${page ? '&pageToken=' + encodeURIComponent(page) : ''}`;
    const res = await api('GET', `/productos${qs}`, token);
    if (res.error) throw new Error(res.error.message);
    if (res.documents) docs = docs.concat(res.documents);
    page = res.nextPageToken || null;
    process.stdout.write(`\r   Leyendo: ${docs.length} productos...`);
  } while (page);
  console.log(`\r   Total leído: ${docs.length} productos.           `);
  return docs;
}

// ── Convertir documento Firestore a objeto plano ───────────────────────────
function docToObj(doc) {
  const obj = { _id: doc.name.split('/').pop() };
  for (const [k, v] of Object.entries(doc.fields || {})) {
    obj[k] = v.stringValue ?? v.integerValue ?? v.doubleValue ?? v.booleanValue ?? v.nullValue ?? '';
  }
  return obj;
}

// ── Guardar backup en Firestore ────────────────────────────────────────────
async function guardarBackup(token, productos) {
  const ahora     = new Date();
  const fechaStr  = ahora.toISOString();
  const backupId  = `backup_${ahora.toISOString().replace(/[:.]/g,'-').substring(0,19)}`;

  // El backup se guarda como un documento en backups_inventario
  // Los productos se guardan como JSON string (Firestore tiene límite de 1MB por doc,
  // así que usamos una subcolección)
  const meta = {
    fields: {
      fecha:          { stringValue: fechaStr },
      totalProductos: { integerValue: String(productos.length) },
      descripcion:    { stringValue: `Respaldo automático ${ahora.toLocaleDateString('es-MX')} ${ahora.toLocaleTimeString('es-MX')}` },
      tipo:           { stringValue: 'automatico' },
    }
  };

  await api('POST', `/backups_inventario?documentId=${backupId}`, token, meta);
  console.log(`   Documento de backup creado: ${backupId}`);

  // Guardar productos en subcolección en lotes
  const LOTE = 20; // lotes pequeños para no exceder límite de 1MB
  let guardados = 0;
  for (let i = 0; i < productos.length; i += LOTE) {
    const chunk = productos.slice(i, i + LOTE);
    // Guardar como batch usando la API de commit
    const writes = chunk.map((p, j) => ({
      update: {
        name: `projects/${PROJECT}/databases/(default)/documents/backups_inventario/${backupId}/productos/prod_${String(i + j).padStart(5, '0')}`,
        fields: Object.fromEntries(
          Object.entries(p).map(([k, v]) => [k, typeof v === 'number' ? { integerValue: String(v) } : { stringValue: String(v ?? '') }])
        )
      }
    }));

    await api('POST', ':commit'.replace('documents', ''), token, { writes })
      .catch(() => {
        // Fallback: guardar uno por uno
        return Promise.all(chunk.map((p, j) => {
          const docId = `prod_${String(i + j).padStart(5, '0')}`;
          const fields = Object.fromEntries(
            Object.entries(p).map(([k, v]) => [k, typeof v === 'number' ? { integerValue: String(v) } : { stringValue: String(v ?? '') }])
          );
          return api('POST', `/backups_inventario/${backupId}/productos?documentId=${docId}`, token, { fields });
        }));
      });

    guardados += chunk.length;
    process.stdout.write(`\r   Guardando: ${guardados}/${productos.length}...`);
  }
  console.log(`\r   ✅ ${guardados} productos guardados en backup.          `);
  return backupId;
}

// ── Limpiar backups viejos (conservar solo los últimos MAX_BACKUPS) ─────────
async function limpiarViejos(token) {
  const res = await api('GET', '/backups_inventario?pageSize=100', token);
  if (!res.documents || res.documents.length <= MAX_BACKUPS) return;

  const sorted = res.documents.sort((a, b) => {
    const fa = a.fields?.fecha?.stringValue || '';
    const fb = b.fields?.fecha?.stringValue || '';
    return fa.localeCompare(fb); // más viejo primero
  });

  const aEliminar = sorted.slice(0, sorted.length - MAX_BACKUPS);
  console.log(`   Limpiando ${aEliminar.length} backups viejos...`);
  for (const d of aEliminar) {
    const id = d.name.split('/').pop();
    await api('DELETE', `/backups_inventario/${id}`, token);
  }
}

// ── Guardar log local ──────────────────────────────────────────────────────
function guardarLog(mensaje) {
  const logFile = path.join(__dirname, 'backup.log');
  const linea   = `[${new Date().toISOString()}] ${mensaje}\n`;
  fs.appendFileSync(logFile, linea);
}

// ── Main ───────────────────────────────────────────────────────────────────
async function main() {
  const inicio = Date.now();
  console.log(`\n🔒 Backup Happen Almacén — ${new Date().toLocaleString('es-MX')}\n`);

  const token = await getToken();
  console.log('✅ Autenticado\n');

  console.log('📦 Leyendo inventario...');
  const docs     = await getProductos(token);
  const objetos  = docs.map(docToObj);

  console.log('\n💾 Guardando backup en Firestore...');
  const backupId = await guardarBackup(token, objetos);

  console.log('\n🧹 Limpiando backups viejos...');
  await limpiarViejos(token);

  const seg = ((Date.now() - inicio) / 1000).toFixed(1);
  const msg = `Backup completado: ${backupId} | ${objetos.length} productos | ${seg}s`;
  console.log(`\n✅ ${msg}\n`);
  guardarLog(msg);
  process.exit(0);
}

main().catch(e => {
  const msg = `ERROR: ${e.message}`;
  console.error('\n❌', msg);
  const logFile = path.join(__dirname, 'backup.log');
  fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`);
  process.exit(1);
});
