/* Rotina diária de fotos, disparada pelo próprio servidor.
 *
 * Em cada horário de FOTOS_HORA (São Paulo — a VPS roda em UTC), uma vez por
 * dia, abre scripts/rotina-fotos.js num processo filho. O filho só alimenta a
 * fila de aprovação do CRM; nada vai pro ar sozinho (ver fotos-pendentes.js).
 *
 * Se um deploy ou restart derrubar o filho no meio, a próxima checagem retoma.
 *
 * Desligado por padrão, porque gasta crédito. No .env:
 *   FOTOS_AUTO=1          liga
 *   FOTOS_HORA=07:30,19:30   um ou mais horários de São Paulo
 *   FOTOS_CARROS=5           carros por horário
 *   FOTOS_TETO_USD=0.50      teto de gasto na OpenAI por DIA, somando os horários
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agoraSP, rotinaPendente } from './fotos-pendentes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, 'scripts', 'rotina-fotos.js');
const CHECA_A_CADA_MS = 5 * 60 * 1000;
const TOLERANCIA_MIN = 3 * 60;   // servidor fora do ar na hora: ainda começa (ou retoma) até 3 h depois

export function minutosDe(hora) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(hora || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// "7:30, 19:30" → ['07:30', '19:30']. Um horário torto invalida tudo: melhor a
// rotina não ligar e avisar do que rodar em metade dos horários.
export function leHorarios(texto) {
  const mins = String(texto || '').split(',').map(minutosDe);
  if (mins.includes(null)) return null;
  return [...new Set(mins)].sort((a, b) => a - b)
    .map(m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
}

// Qual turno vale agora: o último que já chegou, se ainda estiver na tolerância.
export function turnoAgora(minutos, horarios) {
  const hora = horarios.filter(h => minutosDe(h) <= minutos).at(-1);
  return hora && minutos - minutosDe(hora) <= TOLERANCIA_MIN ? hora : null;
}

let rodando = false;

async function checar(horarios) {
  if (rodando) return;
  const { dia, minutos } = agoraSP();
  const hora = turnoAgora(minutos, horarios);
  if (!hora) return;
  rodando = true;
  try {
    if (!(await rotinaPendente(dia, hora))) { rodando = false; return; }
  } catch (e) { rodando = false; throw e; }

  console.log(`[fotos-auto] iniciando a rotina de ${dia} ${hora}`);
  const filho = spawn(process.execPath, [SCRIPT, `--hora=${hora}`], {
    cwd: __dirname,
    // A VPS tem 1 núcleo e a conta da OpenAI tem um teto de tokens por minuto só,
    // dividido com o site: um carro por vez e metade da janela.
    env: {
      ...process.env,
      IMAGE_BUILD_CONCURRENCY: '1', VISION_CONCURRENCY: '1', VISION_TPM_BUDGET: '60000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try { if (filho.pid) os.setPriority(filho.pid, os.constants.priority.PRIORITY_LOW); }
  catch (e) { console.warn(`[fotos-auto] não consegui baixar a prioridade: ${e.message}`); }
  filho.stdout.on('data', b => process.stdout.write(b));
  filho.stderr.on('data', b => process.stderr.write(b));
  filho.on('error', e => { rodando = false; console.error('[fotos-auto] não abriu:', e.message); });
  filho.on('exit', code => { rodando = false; console.log(`[fotos-auto] terminou (código ${code})`); });
}

export function iniciarAgendadorFotos() {
  if (process.env.FOTOS_AUTO !== '1') {
    console.log('[fotos-auto] desligado (FOTOS_AUTO != 1)');
    return;
  }
  const hora = process.env.FOTOS_HORA || '19:30';
  const horarios = leHorarios(hora);
  if (!horarios) {
    console.error(`[fotos-auto] FOTOS_HORA inválida ("${hora}") — use HH:MM, separados por vírgula. Rotina desligada.`);
    return;
  }
  console.log(`[fotos-auto] ligado · todo dia às ${horarios.join(' e ')} (São Paulo)`);
  const roda = () => checar(horarios).catch(e => console.error('[fotos-auto]', e.message));
  setTimeout(roda, 2 * 60 * 1000);
  setInterval(roda, CHECA_A_CADA_MS);
}
