/**
 * Coleta de dados para análise (Supabase).
 *
 * O worker já busca as posições de todas as linhas a cada POSITIONS_TTL_MS e
 * as previsões pedidas pelos usuários. Este módulo grava esses dados no
 * Supabase (via API REST, sem dependências extras):
 *   - bus_positions: posições cruas (mantidas 7 dias)
 *   - predictions:   previsões de chegada (mantidas 7 dias)
 * No banco, jobs agendados (pg_cron) detectam a passagem dos ônibus pelas
 * paradas e calculam os resumos (intervalo entre ônibus, tempo entre paradas,
 * erro das previsões). Ver supabase/README.md.
 *
 * Desligado se SUPABASE_URL / SUPABASE_SECRET_KEY não estiverem definidos.
 * Falhas são só registradas: nunca afetam o atendimento do site.
 */
import fetch from 'node-fetch';
import { readFileSync } from 'fs';
import { stopCoords, lineStops } from './src/stopsData.js';

// Programação oficial (GTFS frequencies.txt das linhas monitoradas)
const schedule = JSON.parse(readFileSync(new URL('./supabase/schedule.json', import.meta.url), 'utf8'));

const SUPABASE_URL = process.env.SUPABASE_URL?.replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY;

export const analyticsEnabled = Boolean(SUPABASE_URL && SUPABASE_KEY);

function headers(prefer) {
  const h = { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' };
  // Chaves antigas (JWT service_role) também vão no Authorization; as novas
  // (sb_secret_...) vão só no apikey.
  if (!SUPABASE_KEY.startsWith('sb_')) h.Authorization = `Bearer ${SUPABASE_KEY}`;
  if (prefer) h.Prefer = prefer;
  return h;
}

async function post(table, rows, { onConflict, prefer = 'return=minimal' } = {}) {
  if (!analyticsEnabled || rows.length === 0) return;
  const qs = onConflict ? `?on_conflict=${onConflict}` : '';
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${qs}`, {
      method: 'POST',
      headers: headers(prefer),
      body: JSON.stringify(rows)
    });
    if (!res.ok) {
      console.warn(`⚠️ [analytics] ${table}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
  } catch (error) {
    console.warn(`⚠️ [analytics] ${table}: ${error.message}`);
  }
}

// Mantém as tabelas de paradas/linhas do banco iguais ao stopsData.js
export async function syncReferenceData() {
  if (!analyticsEnabled) {
    console.log('ℹ️ [analytics] Supabase não configurado: coleta desligada');
    return;
  }
  const stops = Object.entries(stopCoords)
    .filter(([, s]) => Number.isFinite(s.lat) && Number.isFinite(s.lon))
    .map(([id, s]) => ({ stop_id: id, name: s.name || null, lat: s.lat, lng: s.lon }));
  const known = new Set(stops.map((s) => s.stop_id));
  const links = [];
  for (const [line, ids] of Object.entries(lineStops)) {
    for (const id of new Set(ids)) if (known.has(id)) links.push({ line_code: line, stop_id: id });
  }
  await post('stops', stops, { onConflict: 'stop_id', prefer: 'resolution=merge-duplicates,return=minimal' });
  await post('line_stops', links, { onConflict: 'line_code,stop_id', prefer: 'resolution=ignore-duplicates,return=minimal' });
  // Programação: substitui tudo (o GTFS pode ter mudado entre versões)
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/scheduled_frequencies?trip_id=not.is.null`, {
      method: 'DELETE',
      headers: headers('return=minimal')
    });
    if (!res.ok) console.warn(`⚠️ [analytics] scheduled_frequencies (delete): HTTP ${res.status}`);
  } catch (error) {
    console.warn(`⚠️ [analytics] scheduled_frequencies (delete): ${error.message}`);
  }
  await post('scheduled_frequencies', schedule);
  console.log(`📊 [analytics] Coleta ligada (${stops.length} paradas, ${links.length} vínculos linha-parada, ${schedule.length} faixas de programação)`);
}

// lines: resposta filtrada do /Posicao ({ c, sl, vs: [{ p, py, px, ta }] })
export function recordPositions(lines) {
  const rows = [];
  for (const line of lines || []) {
    const lineCode = (line.c || '').split('-')[0];
    for (const v of line.vs || []) {
      if (!Number.isFinite(v.py) || !Number.isFinite(v.px)) continue;
      rows.push({
        prefix: String(v.p),
        ts: v.ta || new Date().toISOString(),
        line_code: lineCode,
        sentido: line.sl ?? null,
        lat: v.py,
        lng: v.px
      });
    }
  }
  // A mesma leitura de GPS (prefixo + ta) pode vir em consultas seguidas
  return post('bus_positions', rows, {
    onConflict: 'prefix,ts',
    prefer: 'resolution=ignore-duplicates,return=minimal'
  });
}

// Diferença em minutos entre "HH:MM" de referência e "HH:MM" previsto
function minutesBetween(from, to) {
  const parse = (s) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(s || '');
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const a = parse(from);
  const b = parse(to);
  if (a === null || b === null) return null;
  let d = b - a;
  if (d < -720) d += 1440;
  return d;
}

// payload: resposta do /stops/:id/arrivals montada pelo worker
export function recordPredictions(stopId, payload) {
  if (!payload || !payload.hr) return;
  const now = Date.now();
  const rows = [];
  for (const line of payload.lines || []) {
    const lineCode = (line.c || '').split('-')[0];
    for (const v of line.veiculos || []) {
      const mins = minutesBetween(payload.hr, v.t);
      if (mins === null || mins < 0 || mins > 90) continue;
      rows.push({
        stop_id: String(stopId),
        line_code: lineCode,
        prefix: v.p != null ? String(v.p) : null,
        predicted_at: new Date(now + mins * 60000).toISOString()
      });
    }
  }
  return post('predictions', rows);
}
