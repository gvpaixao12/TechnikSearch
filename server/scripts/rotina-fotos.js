// Busca fotos novas pros carros com galeria fraca e deixa na fila de aprovação
// do CRM (aba Fotos). Não altera nenhuma galeria — ver fotos-pendentes.js.
//
//   cd server && node scripts/rotina-fotos.js --listar              # mostra a fila, não gasta nada
//   cd server && node scripts/rotina-fotos.js --manual --carros=2   # teste: não conta como a rodada do dia
//
// Sem --manual é a rodada de um turno (--hora=HH:MM), disparada pelo agendador-fotos.js.

import 'dotenv/config';
import { montaFila, rodaRotina } from '../fotos-pendentes.js';
import { closePool } from '../db.js';

const ARGS = process.argv.slice(2);
// Valor inválido derruba o script: um teto digitado errado não pode virar o padrão calado.
function numero(flag, env, padrao) {
  const a = ARGS.find(x => x.startsWith(`--${flag}=`));
  const bruto = a ? a.slice(flag.length + 3) : process.env[env];
  if (bruto == null || bruto === '') return padrao;
  const n = Number(bruto);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`valor inválido pra ${a ? `--${flag}` : env}: "${bruto}"`);
  return n;
}

try {
  const carros = Math.floor(numero('carros', 'FOTOS_CARROS', 5));
  const tetoUsd = numero('teto', 'FOTOS_TETO_USD', 0.5);
  if (ARGS.includes('--listar')) {
    for (const [i, c] of (await montaFila(carros)).entries()) {
      const falta = Object.entries(c.falta).filter(([, n]) => n).map(([v, n]) => `${v} ${n}`).join(', ');
      console.log(`${String(i + 1).padStart(3)}. ${c.marca} ${c.modelo} ${c.ano} — ${c.aparicoes}x nas consultas, ${c.fotos} fotos, falta: ${falta}`);
    }
  } else {
    const r = await rodaRotina({ carros, tetoUsd, manual: ARGS.includes('--manual'),
      hora: ARGS.find(a => a.startsWith('--hora='))?.slice(7) || null });
    if (r.status === 'ocupada') console.log(`[rotina-fotos] ${r.mensagem}`);
  }
} catch (e) {
  console.error('[rotina-fotos] erro fatal:', e.message);
  process.exitCode = 1;
} finally {
  await closePool().catch(() => {});
}
