// Fila de fotos esperando aprovação (aba "Fotos" do CRM) e a rotina diária que
// alimenta essa fila.
//
// A regra que manda aqui: a rotina NUNCA mexe na galeria que está no ar. Nas
// rodadas de novembro/2026 a revisão humana reprovou de 20% a 40% do que o
// portão de visão tinha aprovado, então foto nova só vai pro ar quando alguém
// aprova.
//
//   fotos_candidatas     — uma linha por foto. Pendente: arquivo em _pendentes/.
//                          Decidida: guarda a miniatura, que é o que impede a
//                          foto reprovada de voltar, mesmo vinda de outra URL.
//   rotina_fotos         — uma linha por execução (gasto, resultado).
//   rotina_fotos_carros  — quando cada carro foi tentado. Sem isto, um carro sem
//                          foto boa na web gastaria crédito toda noite.

import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { q, one, exec, tx, jsonb, getPool } from './db.js';
import { putObject, copyObject, removeObjects, listPrefix, pathFromUrl, PREFIXO_PENDENTES } from './storage.js';
import {
  buscaCandidatas, makeKey, viewCounts, VIEW_KEYS, assinatura,
  encodeForStorage, STORAGE_EXT, STORAGE_CONTENT_TYPE,
} from './imageCache.js';
import { isVisionAborted, isTpdExhausted } from './imageValidator.js';
import { registraRemocao } from './fontes-fotos.js';
import { saldoSerper, gastoProcesso, descarregaUso } from './usage.js';

const TZ = 'America/Sao_Paulo';
const TTL_DIAS = 180;
const ESPERA_DIAS = 30;             // carro tentado só volta pra fila depois disto

// Quantas fotos por vista a rotina quer ver numa galeria. Menor que a meta da
// vitrine (30 fotos) de propósito: aqui cada foto custa atenção de uma pessoa.
export const META = { front: 5, side: 3, rear: 3, interior: 4 };

export const MOTIVOS = ['loja', 'geracao', 'repetida', 'outro'];

// Pior caso medido nas rodadas anteriores: 72 créditos por carro. A reserva é
// pro site, que usa o mesmo saldo quando aparece um carro sem foto.
const SERPER_POR_CARRO = 72;
const SERPER_RESERVA = 500;
const CUSTO_INICIAL_USD = 0.10;     // estimativa por carro antes de medir o primeiro

let _pronta = null;
function garanteTabelas() {
  _pronta ||= exec(`
    create table if not exists fotos_candidatas (
      id           bigserial primary key,
      key          text not null,
      marca        text not null,
      modelo       text not null,
      ano          int  not null,
      view         text not null,
      url          text not null,          -- arquivo em espera, no nosso bucket
      origem_url   text,                   -- de onde a imagem foi baixada
      source_page  text,
      capa         real,
      mini         text,                   -- webp de 256 px em base64
      status       text not null default 'pendente'
                   check (status in ('pendente', 'aprovada', 'reprovada')),
      motivo       text,
      criada_em    timestamptz not null default now(),
      decidida_em  timestamptz
    );
    create index if not exists fotos_candidatas_key_idx on fotos_candidatas (key, status);
    create table if not exists rotina_fotos (
      id            bigserial primary key,
      dia           date not null,
      manual        boolean not null default false,
      status        text not null default 'rodando',
      mensagem      text,
      carros        jsonb not null default '[]',
      custo_usd     real not null default 0,
      creditos      int  not null default 0,
      iniciada_em   timestamptz not null default now(),
      terminada_em  timestamptz
    );
    alter table rotina_fotos add column if not exists hora text;   -- turno: '07:30', '19:30'…
    create index if not exists rotina_fotos_dia_idx on rotina_fotos (dia);
    create table if not exists rotina_fotos_carros (
      key         text primary key,
      tentado_em  timestamptz not null default now()
    );`).catch(e => { _pronta = null; throw e; });
  return _pronta;
}

// ─── Tela de aprovação ───────────────────────────────────────────────────────

export async function listaPendentes() {
  await garanteTabelas();
  const fotos = await q(
    `select id, key, marca, modelo, ano, view, url, source_page, criada_em
       from fotos_candidatas where status = 'pendente'
      order by criada_em, id`);
  const noAr = new Map((await q(
    'select key, images from car_images_cache where key = any($1)',
    [[...new Set(fotos.map(f => f.key))]]
  )).map(r => [r.key, Array.isArray(r.images) ? r.images : []]));

  const carros = new Map();
  for (const f of fotos) {
    if (!carros.has(f.key)) {
      carros.set(f.key, {
        key: f.key, marca: f.marca, modelo: f.modelo, ano: f.ano,
        noAr: (noAr.get(f.key) || []).filter(Boolean).map(im => ({ url: im.url, view: im.view })),
        novas: [],
      });
    }
    carros.get(f.key).novas.push({ id: String(f.id), url: f.url, view: f.view, origem: f.source_page });
  }
  const ordem = v => VIEW_KEYS.indexOf(v);
  for (const c of carros.values()) c.novas.sort((a, b) => ordem(a.view) - ordem(b.view));

  const ultima = await one(
    `select status, mensagem, custo_usd, creditos, iniciada_em, terminada_em,
            jsonb_array_length(carros) as carros
       from rotina_fotos order by id desc limit 1`);
  return { carros: [...carros.values()], ultima };
}

// Aplica as decisões de UM carro. As fotos sem decisão continuam na fila.
//
// Tudo dentro de uma transação com as linhas travadas: clique duplo não publica
// duas vezes, e se a cópia do arquivo ou a gravação do índice falhar, a foto
// volta a ser pendente em vez de sumir das duas listas.
export async function decide({ key, decisoes }) {
  if (!key || !Array.isArray(decisoes) || !decisoes.length) throw new Error('nenhuma decisão enviada');
  const porId = new Map();
  for (const d of decisoes) {
    if (!/^\d+$/.test(String(d?.id ?? '')) || typeof d.aprovada !== 'boolean') throw new Error('decisão inválida');
    if (d.motivo != null && !MOTIVOS.includes(d.motivo)) throw new Error(`motivo inválido: ${d.motivo}`);
    porId.set(String(d.id), d);
  }
  await garanteTabelas();

  const copiados = [];
  let decididas;
  let total = 0;
  try {
    await tx(async t => {
      decididas = await t.q(
        `select * from fotos_candidatas
          where key = $1 and status = 'pendente' and id = any($2::bigint[])
          order by id for update`, [key, [...porId.keys()]]);
      if (!decididas.length) throw new Error('essas fotos já foram decididas — atualize a lista');

      const aprovadas = decididas.filter(f => porId.get(String(f.id)).aprovada)
        .sort((a, b) => (b.capa ?? -1) - (a.capa ?? -1));   // sem capa no ar, a melhor vira capa

      if (aprovadas.length) {
        const [linha] = await t.q('select images from car_images_cache where key = $1 for update', [key]);
        const atuais = Array.isArray(linha?.images) ? linha.images : [];

        // Numeração depois do maior arquivo já usado: nada no ar é sobrescrito.
        const maior = Object.fromEntries(VIEW_KEYS.map(v => [v, 0]));
        const usados = [...(await listPrefix(`${key}/`)).map(o => o.path), ...atuais.map(im => pathFromUrl(im?.url) || '')];
        for (const p of usados) {
          const m = String(p).match(/\/(front|rear|side|interior)-(\d+)\.(?:webp|avif)$/i);
          if (m) maior[m[1]] = Math.max(maior[m[1]], parseInt(m[2], 10));
        }

        const novas = [];
        for (const f of aprovadas) {
          const para = `${key}/${f.view}-${String(++maior[f.view]).padStart(2, '0')}.${STORAGE_EXT}`;
          const url = await copyObject({ de: pathFromUrl(f.url), para });
          copiados.push(para);
          novas.push({
            url, view: f.view, sourcePage: f.source_page || null,
            vision: true, vitrine: true, revisada: true,
            ...(f.capa != null ? { capa: f.capa } : {}),
          });
        }

        const images = [...atuais, ...novas];
        total = images.length;
        const { marca, modelo, ano } = aprovadas[0];
        await t.exec(
          `insert into car_images_cache (key, marca, modelo, ano, images, validated, expires_at)
                values ($1, $2, $3, $4, $5, $6, $7)
           on conflict (key) do update set
                images = excluded.images, validated = excluded.validated, expires_at = excluded.expires_at`,
          [key, marca, modelo, ano, jsonb(images), images.length >= 2,
            new Date(Date.now() + TTL_DIAS * 86400_000).toISOString()]);
      }

      for (const f of decididas) {
        const d = porId.get(String(f.id));
        await t.exec(
          'update fotos_candidatas set status = $2, motivo = $3, decidida_em = now() where id = $1',
          [f.id, d.aprovada ? 'aprovada' : 'reprovada', d.aprovada ? null : d.motivo || null]);
      }
    });
  } catch (e) {
    if (copiados.length) await removeObjects(copiados).catch(() => {});
    throw e;
  }

  // Daqui pra baixo já está decidido; falha só deixa arquivo sobrando.
  await removeObjects(decididas.map(f => pathFromUrl(f.url)))
    .catch(e => console.warn(`[fotos-pendentes] ${key}: limpeza da espera falhou (${e.message})`));
  // Só "loja" conta contra o site de origem: geração errada também sai de
  // imprensa boa, e bloquear essas fontes pioraria a busca.
  for (const f of decididas) {
    const d = porId.get(String(f.id));
    if (!d.aprovada && d.motivo === 'loja') {
      registraRemocao(key, { url: f.origem_url || f.url, view: f.view, sourcePage: f.source_page, vitrine: true });
    }
  }
  const publicadas = copiados.length;
  console.log(`[fotos-pendentes] ${key}: ${publicadas} publicada(s), ${decididas.length - publicadas} reprovada(s)`);
  return { key, publicadas, reprovadas: decididas.length - publicadas, ...(publicadas ? { total } : {}) };
}

// ─── Rotina diária ───────────────────────────────────────────────────────────

export function agoraSP(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(d).map(x => [x.type, x.value]));
  return { dia: `${p.year}-${p.month}-${p.day}`, minutos: Number(p.hour) * 60 + Number(p.minute) };
}

// Falta rodar este turno hoje? Linha "rodando" conta como falta: ou o processo está vivo (e
// a trava do banco barra o segundo) ou morreu num restart e precisa continuar.
export async function rotinaPendente(dia, hora) {
  await garanteTabelas();
  const r = await one('select status from rotina_fotos where dia = $1 and hora = $2 and not manual order by id desc limit 1', [dia, hora]);
  return !r || r.status === 'rodando';
}

function oQueFalta(images) {
  const tem = viewCounts(images);
  const total = VIEW_KEYS.reduce((s, v) => s + tem[v], 0);
  const fina = total < 10 || tem.front < 3 || VIEW_KEYS.some(v => !tem[v]);
  if (!fina) return null;
  return Object.fromEntries(VIEW_KEYS.map(v => [v, Math.max(0, META[v] - tem[v])]));
}

// Próximos carros: primeiro os que mais saíram nas consultas; acabando esses, os
// do acervo com a galeria mais fraca.
export async function montaFila(limite) {
  await garanteTabelas();
  const fora = new Set((await q(
    `select key from fotos_candidatas where status = 'pendente'
      union select key from rotina_fotos_carros where tentado_em > now() - make_interval(days => $1)`,
    [ESPERA_DIAS])).map(r => r.key));

  const fila = [];
  const entra = (c, images, aparicoes) => {
    if (fila.length >= limite || fora.has(c.key)) return;
    const falta = oQueFalta(images);
    if (!falta) return;
    fora.add(c.key);
    fila.push({ ...c, falta, fotos: images.length, aparicoes });
  };

  const ranking = await q(
    `select e->>'brand' as marca, e->>'model' as modelo, (e->>'year')::int as ano,
            count(distinct c.id)::int as n
       from consultas c, jsonb_array_elements(c.top) e
      where (not c.teste or c.modelo) and jsonb_typeof(c.top) = 'array'
        and e->>'brand' is not null and e->>'model' is not null and e->>'year' is not null
      group by 1, 2, 3 order by n desc, marca, modelo, ano desc`);
  const keys = ranking.map(r => makeKey(r));
  const galerias = new Map((await q('select key, images from car_images_cache where key = any($1)', [keys]))
    .map(r => [r.key, Array.isArray(r.images) ? r.images.filter(Boolean) : []]));
  ranking.forEach((r, i) => entra(
    { key: keys[i], marca: r.marca, modelo: r.modelo, ano: r.ano }, galerias.get(keys[i]) || [], r.n));

  if (fila.length < limite) {
    const acervo = await q(
      `select key, marca, modelo, ano, images from car_images_cache
        where jsonb_typeof(images) = 'array' and not (key = any($1))
        order by images @> '[{"view":"front"}]', jsonb_array_length(images), key
        limit $2`, [[...fora], limite * 4]);
    for (const r of acervo) entra({ key: r.key, marca: r.marca, modelo: r.modelo, ano: r.ano }, r.images.filter(Boolean), 0);
  }
  return fila;
}

// Fotos que já passaram pela mão de alguém neste carro não voltam.
async function jaDecididas(key) {
  const hs = [];
  for (const r of await q(
    `select mini from fotos_candidatas where key = $1 and status = 'reprovada' and mini is not null`, [key])) {
    try { hs.push(await assinatura(Buffer.from(r.mini, 'base64'))); } catch { /* miniatura ilegível: ignora */ }
  }
  return hs;
}

async function guardaCandidatas(carro, vistas) {
  let n = 0;
  for (const view of VIEW_KEYS) {
    for (const im of vistas[view] || []) {
      let path = null;
      try {
        const [body, mini] = await Promise.all([
          encodeForStorage(im.buffer),
          sharp(im.buffer).rotate().resize({ width: 256, withoutEnlargement: true }).webp({ quality: 80 }).toBuffer(),
        ]);
        path = `${PREFIXO_PENDENTES}/${carro.key}/${view}-${randomUUID()}.${STORAGE_EXT}`;
        const url = await putObject({ path, body, contentType: STORAGE_CONTENT_TYPE });
        await exec(
          `insert into fotos_candidatas (key, marca, modelo, ano, view, url, origem_url, source_page, capa, mini)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [carro.key, carro.marca, carro.modelo, carro.ano, view, url, im.url || null, im.page || null,
            Number.isFinite(im.capa) ? im.capa : null, mini.toString('base64')]);
        n++;
      } catch (e) {
        console.warn(`[rotina-fotos] ${carro.key} ${view}: ${e.message}`);
        if (path) await removeObjects([path]).catch(() => {});
      }
    }
  }
  return n;
}

// Uma execução. Retomável: se o servidor reiniciar no meio, a próxima chamada do
// mesmo turno continua com o que sobrou de carros e de orçamento.
export async function rodaRotina({ carros = 5, tetoUsd = 0.5, maxPendentes = 15, manual = false, hora = null } = {}) {
  await garanteTabelas();
  // A trava vive numa conexão própria: se o processo morrer, o Postgres solta.
  const trava = await getPool().connect();
  try {
    const { rows } = await trava.query(`select pg_try_advisory_lock(hashtext('rotina-fotos')) as ok`);
    if (!rows[0].ok) return { status: 'ocupada', mensagem: 'já existe uma execução em andamento' };
    try {
      return await _roda({ carros, tetoUsd, maxPendentes, manual, hora });
    } finally {
      await trava.query(`select pg_advisory_unlock(hashtext('rotina-fotos'))`).catch(() => {});
    }
  } finally {
    trava.release();
  }
}

async function _roda({ carros, tetoUsd, maxPendentes, manual, hora }) {
  const { dia } = agoraSP();
  let exe = await one(
    `select * from rotina_fotos
      where dia = $1 and manual = $2 and hora is not distinct from $3 and status = 'rodando'
      order by id desc limit 1`, [dia, manual, hora]);
  exe ||= await one('insert into rotina_fotos (dia, manual, hora) values ($1, $2, $3) returning *', [dia, manual, hora]);

  const feitos = Array.isArray(exe.carros) ? exe.carros : [];
  const jaTentados = (await one(
    'select count(*)::int as n from rotina_fotos_carros where tentado_em >= $1', [exe.iniciada_em])).n;
  // O teto é do DIA: os turnos, a execução manual e a retomada contam juntos.
  const gastoAntes = (await one(
    'select coalesce(sum(custo_usd), 0)::float as t from rotina_fotos where dia = $1', [dia])).t;
  const base = { usd: Number(exe.custo_usd), creditos: exe.creditos };
  const inicio = gastoProcesso();
  const gasto = () => {
    const g = gastoProcesso();
    return { usd: g.custoUsd - inicio.custoUsd, creditos: g.buscas - inicio.buscas };
  };
  const salva = () => exec(
    'update rotina_fotos set carros = $2, custo_usd = $3, creditos = $4 where id = $1',
    [exe.id, jsonb(feitos), base.usd + gasto().usd, base.creditos + gasto().creditos]);
  const termina = async (status, mensagem) => {
    await salva();
    await exec('update rotina_fotos set status = $2, mensagem = $3, terminada_em = now() where id = $1',
      [exe.id, status, mensagem]);
    await descarregaUso();
    const g = gasto();
    console.log(`[rotina-fotos] ${status}: ${mensagem} · US$ ${g.usd.toFixed(3)} · ${g.creditos} créditos`);
    return { status, mensagem, carros: feitos, custoUsd: g.usd, creditos: g.creditos };
  };

  try {
    const contaPendentes = async () => (await one(
      `select count(distinct key)::int as n from fotos_candidatas where status = 'pendente'`)).n;
    const pausada = n => termina('pausada', `${n} carros esperando aprovação; a busca volta quando a fila baixar de ${maxPendentes}`);
    let pendentes = await contaPendentes();
    if (pendentes >= maxPendentes) return await pausada(pendentes);

    const fila = await montaFila(Math.max(0, carros - jaTentados));
    if (!fila.length && !feitos.length) return await termina('ok', 'nenhum carro precisando de foto hoje');

    const saldo = await saldoSerper({ force: true });
    const precisa = fila.length * SERPER_POR_CARRO + SERPER_RESERVA;
    if (!saldo.ok || saldo.erro || saldo.creditos == null) {
      return await termina('sem_saldo', `não consegui ler o saldo do Serper (${saldo.reason || saldo.erro || 'sem valor'})`);
    }
    if (saldo.creditos < precisa) {
      return await termina('sem_saldo', `saldo do Serper baixo: ${saldo.creditos} créditos, preciso de ${precisa}`);
    }

    let maiorCusto = CUSTO_INICIAL_USD;
    for (const carro of fila) {
      pendentes = await contaPendentes();
      if (pendentes >= maxPendentes) return await pausada(pendentes);
      // Só começa um carro se o mais caro visto até agora ainda couber.
      if (gastoAntes + gasto().usd + maiorCusto > tetoUsd) {
        return await termina('teto', `parei no teto de US$ ${tetoUsd.toFixed(2)} por dia`);
      }

      const nome = `${carro.marca} ${carro.modelo} ${carro.ano}`;
      const antes = gastoProcesso();
      // Marca ANTES de gastar: se algo derrubar o processo neste carro, a
      // retomada segue pro próximo em vez de bater nele de novo.
      await exec(
        `insert into rotina_fotos_carros (key) values ($1)
         on conflict (key) do update set tentado_em = now()`, [carro.key]);

      let novas = 0, erro = null, candidatos = 0;
      try {
        const r = await buscaCandidatas({ ...carro, jaVistos: await jaDecididas(carro.key) });
        candidatos = r.candidatos;
        novas = await guardaCandidatas(carro, r.vistas);
      } catch (e) {
        erro = e.message;
        console.warn(`[rotina-fotos] ${nome}: ${e.message}`);
      }
      const depois = gastoProcesso();
      maiorCusto = Math.max(maiorCusto, depois.custoUsd - antes.custoUsd);
      feitos.push({ key: carro.key, nome, novas, ...(erro ? { erro } : {}) });
      await salva();
      console.log(`[rotina-fotos] ${nome}: ${novas} foto(s) pra aprovar`);

      if (depois.semPreco > 0) {
        return await termina('erro', 'o modelo de visão não tem preço em usage.js — sem isso o teto de gasto não funciona');
      }
      // A visão engole os próprios erros e devolve "nada aprovado". Se ela parou,
      // a culpa não é do carro: tira a marca pra ele não ficar 30 dias de fora.
      const visaoMuda = candidatos > 0 && depois.chamadasLLM === antes.chamadasLLM;
      if (isVisionAborted() || isTpdExhausted() || visaoMuda) {
        if (!novas) await exec('delete from rotina_fotos_carros where key = $1', [carro.key]);
        return await termina('visao_parou', 'a IA que confere as fotos parou de responder — confira o saldo da OpenAI');
      }
    }
    const n = feitos.reduce((s, c) => s + c.novas, 0);
    return await termina('ok', `${n} foto(s) nova(s) de ${feitos.length} carro(s)`);
  } catch (e) {
    await termina('erro', e.message).catch(() => {});
    throw e;
  }
}
