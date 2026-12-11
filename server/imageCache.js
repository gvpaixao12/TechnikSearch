// Orquestra a pipeline de imagens: lê o índice (Postgres da VPS), e se
// miss/expirado faz busca → validação vision → resize/avif → upload pro bucket
// (Cloudflare R2) → grava índice.
//
// Divisão de responsabilidade: Postgres = índice (car_images_cache); R2 = os
// arquivos de foto. Ver db.js e storage.js.
//
// TTL: 6 meses para chaves que tiveram >= 2 fotos aprovadas; 7 dias para
// "tentativas vazias" (evita ficar gastando Serper/vision toda hora em modelo
// que a web não tem foto boa).

import sharp from 'sharp';
import { searchByView, searchFallback, fonteBrasileira } from './imageProviders.js';
import { validateImages, isTpdExhausted, isVisionAborted, VITRINE_APPROVED_PER_VIEW } from './imageValidator.js';
import {
  BUCKET, putObject, removeObjects, listPrefix, pathFromUrl,
} from './storage.js';
import { q, one, exec, jsonb } from './db.js';
import { registraRemocao, carregaBloqueados, fonteBloqueada } from './fontes-fotos.js';
const TTL_VALIDATED_DAYS = 180;
const TTL_FAILED_DAYS = 7;
const MAX_WIDTH = 1200;            // resize p/ storage final
const VISION_WIDTH = 512;          // resize p/ enviar à Groq (suficiente p/ classificar)
// Storage: AVIF pesa ~30% menos que WebP no mesmo nível visual (q50 AVIF ≈ q82
// WebP). Suporte de browser universal desde ~2024. effort 4 = equilíbrio
// tamanho/velocidade de encode (0-9; maior = menor arquivo, mais lento).
const AVIF_QUALITY = 50;
const AVIF_EFFORT = 4;
const STORAGE_EXT = 'avif';
const STORAGE_CONTENT_TYPE = 'image/avif';
const WEBP_VISION_QUALITY = 70;    // versão pequena p/ o LLM segue WebP (encode rápido)
const MAX_CANDIDATES_PER_VIEW = 12; // download top-N por view (rich: precisa de pool maior)
const HEURISTIC_PER_VIEW = 6;      // fotos por view no modo skipVision (galeria rica)
const MAX_BYTES = 8 * 1024 * 1024; // 8 MB hard cap por download

// Heurísticas pra modo skipVision (background sem LLM):
const BAD_URL_PATTERNS = [/youtube\.com/i, /youtu\.be/i, /ytimg/i, /vimeo/i];
const BAD_TITLE_KEYWORDS = /\b(vs|review|teste|melhor|vale a pena|completo|comparativo|opinião|opiniao|detonando|pior|ranking)\b/i;

// Agregadores/classificados que costumam estampar URL/marca d'água na própria
// foto. O caminho heurístico não lê pixels, então filtramos pela origem.
// (O caminho vision rejeita watermark olhando a imagem — ver imageValidator.)
// Lista extensível: adicione domínios conforme aparecerem fotos marcadas.
const WATERMARK_DOMAINS = ['carrosnaweb', 'usadosbr', 'napista',
  // Banco de imagem: marca d'água de licença ("Editorial use only") e foto que
  // não temos direito de usar. Na 1ª rodada vitrine passou uma do iStock.
  'istockphoto', 'gettyimages', 'shutterstock', 'alamy', 'dreamstime', 'depositphotos',
  '123rf', 'stock.adobe', 'vecteezy', 'pond5',
  // Classificados: foto de anúncio, com placa/letreiro/marca d'água de loja.
  'standvirtual', 'webmotors', 'olx.', 'icarros', 'mobile.de', 'autoscout24',
  'cars.com', 'autotrader', 'cargurus', 'carsales', 'coches.net', 'milanuncios',
  'seminovos', 'mercadolivre', 'mercadolibre', 'mlstatic'];

function hostOf(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; }
}

// Origem banida em QUALQUER caminho — heurístico E visão. O portão de visão lê
// pixels e, por regra explícita do prompt, tolera "marca d'água de site pequena
// e discreta num canto" (imageValidator.js): é assim que foto de carrosnaweb
// passava batida mesmo com o domínio já listado aqui. Cortar pela origem antes
// de baixar é o que garante foto limpa nesses domínios — e ainda economiza
// download e uma chamada de visão por candidato.
function isBannedSource(im) {
  const url = (im.url || '').toLowerCase();
  const page = (im.page || '').toLowerCase();
  if (BAD_URL_PATTERNS.some(rx => rx.test(url) || rx.test(page))) return true;
  if (fonteBloqueada(im)) return true;
  return WATERMARK_DOMAINS.some(d => url.includes(d) || page.includes(d));
}

// Só o caminho heurístico usa o título: sem ler pixels, ele precisa desconfiar
// de "vs / review / melhor". No caminho da visão o LLM julga a imagem em si.
function isLikelyBadImage(im) {
  if (isBannedSource(im)) return true;
  return BAD_TITLE_KEYWORDS.test((im.title || '').toLowerCase());
}

// Seleção heurística com diversidade de fonte: pega 1 por domínio primeiro
// (evita 6 recortes do mesmo anúncio), depois completa com os melhores restantes.
function pickDiverse(sorted, k) {
  const picked = [];
  const seenHosts = new Set();
  for (const im of sorted) {
    if (picked.length >= k) break;
    const h = hostOf(im.page || im.url);
    if (h && seenHosts.has(h)) continue;
    if (h) seenHosts.add(h);
    picked.push(im);
  }
  for (const im of sorted) {
    if (picked.length >= k) break;
    if (!picked.includes(im)) picked.push(im);
  }
  return picked;
}

// Nota de "capa" que a visão dá às fotos da frente (0-10: imprensa, em
// movimento, cenário bonito, 3/4 dianteiro). Gravada por foto pra que a ordem
// da frente — e portanto a capa do card — sobreviva no índice.
function notaCapa(im) {
  return Number.isFinite(im?.capa) ? { capa: im.capa } : {};
}

function scoreImage(im) {
  let s = 0;
  // Fonte brasileira primeiro: Commons é curado, mas quase todo europeu — roda
  // e para-choque de acabamento que não veio pro Brasil (ver imageProviders).
  if (fonteBrasileira(im)) s += 1000;
  else if (im.source === 'commons') s += 500;
  s += Math.min(im.width || 0, 2400) / 10;  // bonus até +240 por tamanho
  return s;
}

function selectHeuristic(byView, perView = HEURISTIC_PER_VIEW) {
  const out = { front: [], rear: [], side: [], interior: [] };
  for (const view of Object.keys(out)) {
    const sorted = (byView[view] || [])
      .filter(im => !isLikelyBadImage(im))
      .sort((a, b) => scoreImage(b) - scoreImage(a));
    out[view] = pickDiverse(sorted, perView);
  }
  return out;
}

// Segunda chance pras vistas que terminaram SEM foto aprovada: uma busca de
// reserva (inglês, sem aspas) e mais uma rodada de visão só nelas. Sem isto um
// interior todo de mão inglesa, ou uma traseira toda de placa alemã, deixava a
// vista vazia por 180 dias — a entrada conta como validada e ninguém volta.
// Muta `approved`. Não roda com a visão fora do ar (TPD/disjuntor): aí a
// reprovação não foi da foto, e gastar Serper não resolve.
async function completaVistasVazias({ marca, modelo, ano, views, byView, approved }) {
  const vazias = views.filter(v => (approved[v] || []).length === 0);
  if (!vazias.length || isTpdExhausted() || isVisionAborted()) return;
  await Promise.all(vazias.map(async view => {
    const tentadas = new Set((byView[view] || []).map(im => im.url));
    const raw = await searchFallback({ marca, modelo, ano, view, tentadas });
    if (!raw.length) return;
    const baixadas = await downloadByView({ [view]: raw }, [view]);
    if (!baixadas[view]?.length) return;
    try {
      const r = await validateImages({ marca, modelo, ano, byView: baixadas });
      approved[view] = r[view] || [];
      console.log(`[images] reserva ${view}: ${approved[view].length} aprovada(s) de ${baixadas[view].length}`);
    } catch (e) {
      console.warn(`[images] reserva ${view} falhou: ${e.message}`);
    }
  }));
}

// Lista todas as entradas do cache de imagens — o "catálogo". Cada linha é um
// marca/modelo/ano com suas fotos já cacheadas. Usado pela aba Ajustes →
// Catálogo pra ver o que está cadastrado e o que tem/não tem foto.
//
// Sem paginação: aquela era necessária só porque o PostgREST corta em 1000
// linhas por resposta. Em SQL direto o cursor entrega tudo.
export async function listCachedCars() {
  const rows = await q(
    `select key, marca, modelo, ano, images, validated, expires_at
       from car_images_cache
      order by marca, modelo, ano`
  );
  const now = new Date();
  return rows.map(r => ({
    key: r.key,
    marca: r.marca,
    modelo: r.modelo,
    ano: r.ano,
    photoCount: Array.isArray(r.images) ? r.images.length : 0,
    views: viewCounts(r.images),
    validated: !!r.validated,
    expired: r.expires_at ? new Date(r.expires_at) < now : false,
  }));
}

// As 4 vistas que compõem uma galeria completa.
export const VIEW_KEYS = ['front', 'rear', 'side', 'interior'];

// Conta quantas fotos existem por vista. Serve pra saber o que está completo
// (as 4 vistas com foto) e o que está incompleto (tem foto, mas falta vista).
export function viewCounts(images) {
  const out = { front: 0, rear: 0, side: 0, interior: 0 };
  for (const im of (Array.isArray(images) ? images : [])) {
    if (im && out[im.view] !== undefined) out[im.view]++;
  }
  return out;
}

// Converte um data URL (base64, vindo do upload manual) em Buffer. Aceita só
// imagens; devolve null se não bater o formato ou passar do teto de tamanho.
const MANUAL_MAX_BYTES = 25 * 1024 * 1024; // 25 MB por foto (será redimensionada)
export function dataUrlToBuffer(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (!m) return null;
  try {
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length === 0 || buf.length > MANUAL_MAX_BYTES) return null;
    return buf;
  } catch { return null; }
}

// Lê a linha crua do cache (mesmo expirada) — pra fazer merge com fotos já
// existentes no upload manual sem descartá-las por TTL.
async function readCacheRow(key) {
  return one('select * from car_images_cache where key = $1', [key]);
}

// Insere fotos manuais (upload do usuário) direto no bucket + índice, SEM passar
// pela visão — inserção manual é confiada. Faz merge com o que já existe na
// entrada e marca cada foto com view:'manual'/manual:true pra distinguir das
// buscadas. Renova o TTL como entrada validada.
// fontes (opcional): página de origem de cada imagem, na mesma ordem de
// dataUrls — vai pro índice como sourcePage, e daí pro log de fontes se a
// foto um dia for apagada.
export async function addManualImages({ marca, modelo, ano, dataUrls, view, fontes = [] }) {
  if (!marca || !modelo || !ano) throw new Error('marca, modelo e ano são obrigatórios');
  if (!Array.isArray(dataUrls) || dataUrls.length === 0) throw new Error('nenhuma imagem enviada');
  if (!VIEW_KEYS.includes(view)) throw new Error(`vista inválida: use ${VIEW_KEYS.join(', ')}`);
  const key = makeKey({ marca, modelo, ano });

  const existing = await readCacheRow(key);
  const current = Array.isArray(existing?.images) ? existing.images : [];
  // Numeração DEPOIS do maior arquivo já usado nesta vista. Contar as fotos da
  // vista não basta: a vitrine e as limpezas deixam buracos (front-07..front-16
  // com 9 fotos), e idx = 9 sobrescrevia o front-09 que estava no ar.
  const existentes = await listPrefix(`${key}/`).catch(() => []);
  let idx = 0;
  for (const p of [...existentes.map(o => o.path), ...current.map(im => storagePathFromUrl(im.url) || '')]) {
    const m = String(p).match(new RegExp(`/${view}-(\\d+)\\.(?:webp|avif)$`, 'i'));
    if (m) idx = Math.max(idx, parseInt(m[1], 10));   // uploadOne grava idx + 1
  }

  const uploaded = [];
  for (const [n, dataUrl] of dataUrls.entries()) {
    const buffer = dataUrlToBuffer(dataUrl);
    if (!buffer) continue;
    try {
      const publicUrl = await uploadOne({ key, view, idx, buffer });
      uploaded.push({ url: publicUrl, view, sourcePage: fontes[n] || null, vision: false, manual: true });
      idx++;
    } catch (e) {
      console.warn(`[manual] upload ${key} ${view} #${idx}: ${e.message}`);
    }
  }
  if (uploaded.length === 0) throw new Error('nenhuma imagem válida no upload (formato ou tamanho)');

  const images = [...current, ...uploaded];
  const validated = images.length >= 2;
  await writeCache({
    key, marca, modelo, ano, images, validated,
    expires_at: new Date(Date.now() + TTL_VALIDATED_DAYS * 86400_000).toISOString(),
  });
  console.log(`[manual] ${key}: +${uploaded.length} foto(s) manuais em '${view}' (total ${images.length})`);
  return { key, added: uploaded.length, photoCount: images.length, views: viewCounts(images), validated };
}

// Deriva o caminho no bucket a partir da URL pública. Aceita URL do R2 e a
// legada do Supabase (ver storage.js). Usado pra excluir o arquivo certo.
const storagePathFromUrl = pathFromUrl;

// Remove os objetos do bucket sob a pasta da key (usado na varredura full).
// `keepPaths` preserva fotos favoritadas — elas não são apagadas no refazer.
async function deleteKeyObjects(key, keepPaths = []) {
  const listed = await listPrefix(`${key}/`);
  const keep = new Set(keepPaths);
  const toRemove = listed.map(o => o.path).filter(p => !keep.has(p));
  if (toRemove.length) await removeObjects(toRemove);
}

// Marca/desmarca uma foto como favorita. Favorita = protegida da varredura
// completa (não é apagada no refazer). Preserva o resto do registro.
export async function setPhotoFavorite({ marca, modelo, ano, url, favorite }) {
  if (!marca || !modelo || !ano) throw new Error('marca, modelo e ano são obrigatórios');
  if (!url) throw new Error('url da foto é obrigatória');
  const key = makeKey({ marca, modelo, ano });
  const row = await readCacheRow(key);
  const images = Array.isArray(row?.images) ? row.images : [];
  if (!images.some(im => im.url === url)) throw new Error('foto não encontrada nesse carro');
  const next = images.map(im => im.url === url ? { ...im, favorite: !!favorite } : im);
  const ttlDays = next.length >= 2 ? TTL_VALIDATED_DAYS : TTL_FAILED_DAYS;
  await writeCache({
    key, marca, modelo, ano, images: next, validated: next.length >= 2,
    expires_at: new Date(Date.now() + ttlDays * 86400_000).toISOString(),
  });
  return { key, images: next, photoCount: next.length, views: viewCounts(next), validated: next.length >= 2 };
}

// Lê as fotos atuais de um carro (galeria), pra exibir/gerenciar na tela de Ajustes.
export async function getCarPhotos({ marca, modelo, ano }) {
  if (!marca || !modelo || !ano) throw new Error('marca, modelo e ano são obrigatórios');
  const key = makeKey({ marca, modelo, ano });
  const row = await readCacheRow(key);
  const images = Array.isArray(row?.images) ? row.images : [];
  return { key, images, photoCount: images.length, views: viewCounts(images), validated: !!row?.validated };
}

// Exclui UMA foto específica de um carro (por URL): remove do bucket e do índice.
export async function deleteCarPhoto({ marca, modelo, ano, url }) {
  if (!marca || !modelo || !ano) throw new Error('marca, modelo e ano são obrigatórios');
  if (!url) throw new Error('url da foto é obrigatória');
  const key = makeKey({ marca, modelo, ano });
  const row = await readCacheRow(key);
  const images = Array.isArray(row?.images) ? row.images : [];
  const removida = images.find(im => im.url === url);
  if (!removida) throw new Error('foto não encontrada nesse carro');
  // Foto apagada à mão = foto que o portão deixou passar. O site de origem vai
  // pro log que decide quais fontes bloquear (ver fontes-fotos.js).
  registraRemocao(key, removida);

  const path = storagePathFromUrl(url);
  if (path) {
    try {
      await removeObjects([path]);
    } catch (e) {
      console.warn(`[delete-photo] ${key}: bucket remove falhou (${e.message}) — segue removendo do índice`);
    }
  }
  const remaining = images.filter(im => im.url !== url);
  const validated = remaining.length >= 2;
  const ttlDays = remaining.length > 0 ? TTL_VALIDATED_DAYS : TTL_FAILED_DAYS;
  await writeCache({
    key, marca, modelo, ano, images: remaining, validated,
    expires_at: new Date(Date.now() + ttlDays * 86400_000).toISOString(),
  });
  console.log(`[delete-photo] ${key}: 1 removida (restam ${remaining.length})`);
  return { key, images: remaining, photoCount: remaining.length, views: viewCounts(remaining), validated };
}

// Rebuild com IA (portão de visão) de um carro específico:
//   scope 'full'    → apaga TUDO desse carro (bucket + índice) e refaz as 4 vistas.
//   scope 'missing' → busca só as vistas sem foto e faz merge com as existentes.
// rich=false pula as buscas por cor: o --completar quer só preencher vista vazia,
// e ali quem resolve é a busca de reserva — cor era ~40% do Serper gasto.
export async function rebuildCarImages({ marca, modelo, ano, scope = 'full', rich = true, onProgress = () => {} }) {
  if (!marca || !modelo || !ano) throw new Error('marca, modelo e ano são obrigatórios');
  onProgress({ stage: 'queue' });
  await acquireBuildSlot();
  try {
    const key = makeKey({ marca, modelo, ano });
    const allViews = ['front', 'rear', 'side', 'interior'];

    let targetViews = allViews;
    let existingImages = [];
    let favorited = []; // fotos protegidas na varredura completa (com estrela)
    if (scope === 'missing') {
      const row = await readCacheRow(key);
      existingImages = Array.isArray(row?.images) ? row.images : [];
      const counts = viewCounts(existingImages);
      targetViews = allViews.filter(v => (counts[v] || 0) === 0);
      if (targetViews.length === 0) {
        return { key, images: existingImages, photoCount: existingImages.length, views: viewCounts(existingImages), validated: existingImages.length >= 2, added: 0, scope };
      }
    } else {
      // full: apaga o acervo antes de refazer, MAS preserva as fotos favoritadas.
      const row = await readCacheRow(key);
      const prev = Array.isArray(row?.images) ? row.images : [];
      favorited = prev.filter(im => im && im.favorite);
      const keepPaths = favorited.map(im => storagePathFromUrl(im.url)).filter(Boolean);
      await deleteKeyObjects(key, keepPaths);
    }

    // Nos uploads da varredura completa, o idx tem que começar DEPOIS do maior
    // índice já ocupado por um favorito na mesma vista, senão o upsert sobrescreve
    // o arquivo preservado (nomes são `<vista>-NN.<ext>`; acervo migrado é .avif,
    // mas fotos antigas ainda-não-migradas podem ser .webp).
    const startIdx = { front: 0, rear: 0, side: 0, interior: 0 };
    for (const im of favorited) {
      const m = (storagePathFromUrl(im.url) || '').match(/-(\d+)\.(?:webp|avif)$/i);
      if (m && startIdx[im.view] !== undefined) startIdx[im.view] = Math.max(startIdx[im.view], parseInt(m[1], 10));
    }

    onProgress({ stage: 'search' });
    const byViewRaw = await searchByView({ marca, modelo, ano, rich, views: targetViews });
    onProgress({ stage: 'download' });
    const byView = await downloadByView(byViewRaw, targetViews);
    const totalCand = targetViews.reduce((s, v) => s + (byView[v]?.length || 0), 0);

    let approved = { front: [], rear: [], side: [], interior: [] };
    if (totalCand > 0) {
      onProgress({ stage: 'validate' });
      approved = await validateImages({ marca, modelo, ano, byView });
    }
    // Por vista: quantas a busca trouxe → quantas a visão aprovou. Vista com
    // 0 candidatos é falta de foto na web; com N→0 é reprovação (motivo nas
    // linhas "[validator] … reprovadas" logo acima).
    console.log(`[rebuild] ${key}: ${targetViews.map(v => `${v} ${byView[v]?.length || 0}→${approved[v]?.length || 0}`).join(' · ')}`);
    await completaVistasVazias({ marca, modelo, ano, views: targetViews, byView, approved });
    tiraDuplicatas(approved, [], `${key}: `);

    onProgress({ stage: 'upload' });
    const uploaded = [];
    for (const view of targetViews) {
      let idx = scope === 'full' ? (startIdx[view] || 0) : 0;
      for (const img of (approved[view] || [])) {
        try {
          const publicUrl = await uploadOne({ key, view, idx, buffer: img.buffer });
          uploaded.push({ url: publicUrl, view, sourcePage: img.page || null, vision: true, ...notaCapa(img) });
          idx++;
        } catch (e) {
          console.warn(`[rebuild] ${key} ${view}#${idx}: ${e.message}`);
        }
      }
    }

    // full preserva as favoritas; missing faz merge com tudo que já existia.
    const images = scope === 'missing' ? [...existingImages, ...uploaded] : [...favorited, ...uploaded];
    const validated = images.length >= 2;
    const ttlDays = validated ? TTL_VALIDATED_DAYS : TTL_FAILED_DAYS;
    await writeCache({
      key, marca, modelo, ano, images, validated,
      expires_at: new Date(Date.now() + ttlDays * 86400_000).toISOString(),
    });
    console.log(`[rebuild] ${key}: scope=${scope} +${uploaded.length} (total ${images.length})`);
    return { key, images, photoCount: images.length, views: viewCounts(images), validated, added: uploaded.length, scope };
  } finally {
    releaseBuildSlot();
  }
}

// Galeria "vitrine" pros carros que mais aparecem nas consultas: mais fotos por
// vista, mais cores e foto de imprensa na capa (ver searchByView/validateImages
// com vitrine). NÃO-destrutiva, ao contrário do scope 'full':
//   1. busca + visão primeiro, sem tocar no que existe;
//   2. só troca se a nova galeria tiver frente e for >= à atual (senão mantém);
//   3. sobe com numeração DEPOIS da maior existente (nada é sobrescrito), grava
//      o índice e só então apaga os arquivos antigos — sem janela sem foto, e a
//      URL nova fura qualquer cache de CDN/navegador da foto antiga.
// Favoritas e manuais são mantidas, na frente (a capa escolhida à mão continua).
// dryRun: faz busca e visão (gasta) mas não grava — pra calibrar o resultado.
const VITRINE_CANDIDATES_PER_VIEW = 25;
// completar: em vez de trocar a galeria, MANTÉM tudo o que existe e só busca
// as vistas abaixo da meta, acrescentando o que falta (sem repetir foto que já
// está lá). É o modo pra galeria que ficou fina depois de uma revisão manual —
// refazer do zero jogaria fora justamente as fotos que passaram na revisão.
export async function vitrineCarImages({ marca, modelo, ano, dryRun = false, completar = false }) {
  if (!marca || !modelo || !ano) throw new Error('marca, modelo e ano são obrigatórios');
  await acquireBuildSlot();
  try {
    const key = makeKey({ marca, modelo, ano });
    const row = await readCacheRow(key);
    const prev = Array.isArray(row?.images) ? row.images : [];
    const kept = completar ? prev.filter(Boolean) : prev.filter(im => im && (im.favorite || im.manual));
    const replaceable = completar ? [] : prev.filter(im => im && !im.favorite && !im.manual);

    const contagem = viewCounts(kept);
    const falta = completar
      ? Object.fromEntries(VIEW_KEYS.map(v => [v, Math.max(0, (VITRINE_APPROVED_PER_VIEW[v] || 0) - (contagem[v] || 0))]))
      : null;
    const views = completar ? VIEW_KEYS.filter(v => falta[v] > 0) : VIEW_KEYS;
    if (!views.length) {
      return { key, antes: viewCounts(prev), depois: { front: 0, rear: 0, side: 0, interior: 0 }, capa: null, mantidas: kept.length, trocou: false, motivo: 'nada a completar' };
    }
    const jaVistos = completar ? await hashesDe(kept) : [];

    const byViewRaw = await searchByView({ marca, modelo, ano, vitrine: true, views });
    const byView = await downloadByView(byViewRaw, views, VITRINE_CANDIDATES_PER_VIEW, jaVistos);
    let approved = { front: [], rear: [], side: [], interior: [] };
    if (views.some(v => byView[v]?.length)) {
      approved = await validateImages({ marca, modelo, ano, byView, vitrine: true });
    }
    await completaVistasVazias({ marca, modelo, ano, views, byView, approved });
    tiraDuplicatas(approved, jaVistos, `${key}: `);
    if (completar) for (const v of VIEW_KEYS) approved[v] = (approved[v] || []).slice(0, falta[v]);

    const novas = VIEW_KEYS.reduce((s, v) => s + (approved[v]?.length || 0), 0);
    const capa = approved.front?.[0]?.capa ?? null;
    const resumo = {
      key, antes: viewCounts(prev), depois: Object.fromEntries(VIEW_KEYS.map(v => [v, approved[v]?.length || 0])),
      capa, mantidas: kept.length,
    };
    console.log(`[vitrine] ${key}${completar ? ' (completar)' : ''}: ${views.map(v => `${v} ${byView[v]?.length || 0}→${approved[v]?.length || 0}`).join(' · ')} · capa ${capa ?? '-'}`);

    if (completar && novas === 0) return { ...resumo, trocou: false, motivo: 'nenhuma foto nova aprovada' };
    const frenteAntes = replaceable.some(im => im.view === 'front');
    if (!completar && (novas < replaceable.length || (frenteAntes && !approved.front?.length))) {
      return { ...resumo, trocou: false, motivo: `nova galeria (${novas}) pior que a atual (${replaceable.length})` };
    }
    if (dryRun) return { ...resumo, trocou: false, motivo: 'dry-run' };

    // Numeração a partir da maior já usada na pasta (inclusive órfãs), pra
    // nenhum upload cair em cima de arquivo que ainda está no índice.
    const existentes = await listPrefix(`${key}/`);
    const startIdx = { front: 0, rear: 0, side: 0, interior: 0 };
    for (const o of existentes) {
      const m = String(o.path).match(/\/(front|rear|side|interior)-(\d+)\.(?:webp|avif)$/i);
      if (m) startIdx[m[1]] = Math.max(startIdx[m[1]], parseInt(m[2], 10));
    }
    const uploaded = [];
    for (const view of VIEW_KEYS) {
      let idx = startIdx[view];
      for (const img of (approved[view] || [])) {
        try {
          const publicUrl = await uploadOne({ key, view, idx, buffer: img.buffer });
          uploaded.push({ url: publicUrl, view, sourcePage: img.page || null, vision: true, vitrine: true, ...notaCapa(img) });
          idx++;
        } catch (e) {
          console.warn(`[vitrine] ${key} ${view}#${idx}: ${e.message}`);
        }
      }
    }
    if (uploaded.length < replaceable.length) {
      // Upload falhou no meio: não troca. Os que subiram viram órfãos e são
      // apagados aqui mesmo pra não acumular no bucket.
      const orfaos = uploaded.map(im => storagePathFromUrl(im.url)).filter(Boolean);
      if (orfaos.length) await removeObjects(orfaos).catch(() => {});
      return { ...resumo, trocou: false, motivo: `upload incompleto (${uploaded.length}/${novas})` };
    }

    const images = [...kept, ...uploaded];
    await writeCache({
      key, marca, modelo, ano, images, validated: images.length >= 2,
      expires_at: new Date(Date.now() + TTL_VALIDATED_DAYS * 86400_000).toISOString(),
    });
    const velhos = replaceable.map(im => storagePathFromUrl(im.url)).filter(Boolean);
    if (velhos.length) {
      try { await removeObjects(velhos); }
      catch (e) { console.warn(`[vitrine] ${key}: limpeza dos antigos falhou (${e.message}) — índice já aponta pros novos`); }
    }
    return { ...resumo, trocou: true, total: images.length };
  } finally {
    releaseBuildSlot();
  }
}

// Só PROCURA: busca, baixa, deduplica e passa pela visão, sem gravar nada. É o
// que a rotina diária usa pra encher a fila de aprovação (fotos-pendentes.js).
//   falta    — { front: n, … } quantas fotos trazer por vista
//   jaVistos — assinaturas extras a evitar (fotos já reprovadas por alguém)
// `candidatos` é quantas fotos chegaram até a visão: distingue "a web não tem"
// de "a visão não respondeu".
export async function buscaCandidatas({ marca, modelo, ano, falta, jaVistos = [] }) {
  if (!marca || !modelo || !ano) throw new Error('marca, modelo e ano são obrigatórios');
  const views = VIEW_KEYS.filter(v => falta?.[v] > 0);
  const vazio = { front: [], rear: [], side: [], interior: [] };
  if (!views.length) return { vistas: vazio, candidatos: 0 };
  await acquireBuildSlot();
  try {
    const key = makeKey({ marca, modelo, ano });
    const row = await readCacheRow(key);
    const atuais = (Array.isArray(row?.images) ? row.images : []).filter(Boolean);
    const vistos = [...await hashesDe(atuais), ...jaVistos];

    const byViewRaw = await searchByView({ marca, modelo, ano, vitrine: true, views });
    const byView = await downloadByView(byViewRaw, views, VITRINE_CANDIDATES_PER_VIEW, vistos);
    const candidatos = views.reduce((s, v) => s + (byView[v]?.length || 0), 0);
    let approved = vazio;
    if (candidatos) {
      // Duas de folga por vista, porque o dedupe abaixo ainda tira algumas.
      const alvo = Object.fromEntries(views.map(v => [v, falta[v] + 2]));
      approved = await validateImages({ marca, modelo, ano, byView, vitrine: true, alvo });
    }
    await completaVistasVazias({ marca, modelo, ano, views, byView, approved });
    tiraDuplicatas(approved, vistos, `${key}: `);
    for (const v of VIEW_KEYS) approved[v] = (approved[v] || []).slice(0, falta[v] || 0);
    console.log(`[candidatas] ${key}: ${views.map(v => `${v} ${byView[v]?.length || 0}→${approved[v].length}`).join(' · ')}`);
    return { vistas: approved, candidatos };
  } finally {
    releaseBuildSlot();
  }
}

function slug(s) {
  return String(s || '').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Versão do cache: faz parte da key. Bump invalida tudo (entradas antigas viram
// "miss" e são reconstruídas quando o carro reaparece = rebuild preguiçoso, sem
// precisar de migração de schema). Linhas/pastas antigas expiram sozinhas (≤180d)
// ou podem ser limpas com `build-images-background.js --prune-old`.
//
// ATENÇÃO: as ~495 entradas já populadas no Supabase têm key SEM prefixo
// (`marca__modelo__ano`). Bumpar o prefixo aqui faz `readCache` dar miss em
// todas elas → o app fica sem foto até repopular o catálogo inteiro. Só bumpe
// DEPOIS de rodar `build-images-background.js` pra reconstruir no prefixo novo.
export const CACHE_VERSION = 'v1';
export const KEY_PREFIX = '';

export function makeKey({ marca, modelo, ano }) {
  return `${KEY_PREFIX}${slug(marca)}__${slug(modelo)}__${ano}`;
}

// Baixa a imagem da web pro nosso servidor. Retorna o Buffer cru.
// Importante: a gente baixa porque mandar URL direta pro Groq dá "connection
// reset by peer" em vários hosts (eles bloqueiam o IP da Groq). Baixando aqui,
// a gente passa as imagens como base64 e isola o LLM da web inteira.
async function downloadImage(url, timeoutMs = 12000) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 TechnikBot/1.0',
        'Accept': 'image/*',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (!ctype.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_BYTES) return null;
    return buf;
  } catch {
    return null;
  }
}

// Versão pequena em base64 — vai inline no payload pra Groq.
async function toVisionDataUrl(buffer) {
  const small = await sharp(buffer)
    .rotate()
    .resize({ width: VISION_WIDTH, withoutEnlargement: true })
    .webp({ quality: WEBP_VISION_QUALITY })
    .toBuffer();
  return `data:image/webp;base64,${small.toString('base64')}`;
}

// Versão grande pro bucket. Fonte única de encode: usada tanto no pipeline de
// build quanto no script de migração do acervo (scripts/migrate-to-avif.js).
export async function encodeForStorage(buffer) {
  return sharp(buffer)
    .rotate()
    .resize({ width: MAX_WIDTH, withoutEnlargement: true })
    .avif({ quality: AVIF_QUALITY, effort: AVIF_EFFORT })
    .toBuffer();
}
export { STORAGE_EXT, STORAGE_CONTENT_TYPE, BUCKET };

async function uploadOne({ key, view, idx, buffer }) {
  const stored = await encodeForStorage(buffer);
  const path = `${key}/${view}-${String(idx + 1).padStart(2, '0')}.${STORAGE_EXT}`;
  try {
    return await putObject({ path, body: stored, contentType: STORAGE_CONTENT_TYPE });
  } catch (e) {
    throw new Error(`upload: ${e.message}`);
  }
}

async function readCache(key) {
  let data;
  try {
    data = await one('select * from car_images_cache where key = $1', [key]);
  } catch (e) {
    console.warn('[imageCache] read error:', e.message);
    return null;
  }
  if (!data) return null;
  if (new Date(data.expires_at) < new Date()) return null;
  return data;
}

// Upsert por `key`. `images` é jsonb, então passa por jsonb() — array JS cru
// viraria array do Postgres e gravaria torto (ver db.js). Erro é logado e
// engolido, como antes: falha de escrita no índice não pode derrubar o build
// de fotos que já subiu os arquivos pro R2.
async function writeCache(row) {
  try {
    await exec(
      `insert into car_images_cache (key, marca, modelo, ano, images, validated, expires_at)
            values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (key) do update set
            marca = excluded.marca,
            modelo = excluded.modelo,
            ano = excluded.ano,
            images = excluded.images,
            validated = excluded.validated,
            expires_at = excluded.expires_at`,
      [row.key, row.marca, row.modelo, row.ano, jsonb(row.images ?? []),
        !!row.validated, row.expires_at]
    );
  } catch (e) {
    console.warn('[imageCache] write error:', e.message);
  }
}

// Dedupe por conteúdo: a mesma foto vinda de URLs diferentes — outro tamanho,
// outra compressão, outro site, OUTRO RECORTE — tem que ser reconhecida. Por URL
// passava tudo; com um dHash só da imagem inteira passava o recorte (Jimny,
// Creta, Toro e Discovery Sport ganharam a mesma foto 2-3 vezes na r4).
//
// Assinatura = miniatura de até 128 px em imagens integrais (cinza + R,G,B),
// que dá a média de qualquer retângulo em O(1). Com ela:
//   1. foto inteira × foto inteira: dHash 8×8 ≤ 6, CONFIRMADO por dHash 16×16
//      ≤ 16 e pior célula da grade de cor 8×8 ≤ 30;
//   2. recorte: procura em A a janela com a proporção de B (11 escalas de 1 a
//      0,5 × 7×7 posições) cujo dHash 8×8 bate com o de B (≤ 5), e CONFIRMA
//      (melhor das 3 janelas de menor d8) com dHash 16×16 ≤ 34, cor média ≤ 12
//      e pior célula de cor ≤ 30.
// A confirmação existe porque 64 bits acham coincidência: fotos diferentes da
// mesma sessão e, sobretudo, o MESMO RENDER EM OUTRA COR (carro pequeno em
// fundo liso — Gol, Q5, iX, Panamera, CrossFox) chegam a 0-6 bits. A cor tem
// que ser olhada por célula pequena: na média 4×4 o fundo dilui o carro.
// Medido (2026-11-26):
//   - galerias da r4/r5, ~5.900 pares: 34/35 duplicatas, 0 falso positivo;
//   - varredura das galerias no ar, 323 pares parecidos revisados à mão:
//     8 de 10 falsos barrados (sobram configurador com/sem detalhe e outro
//     carro no mesmo cenário), 14 de 311 duplicatas perdidas (recortes com
//     marca d'água diferente por cima). Grade 4×4: 0 barrados, 0 perdidas.
// Testado e descartado: refino local da janela (aproxima quadros vizinhos da
// mesma sessão) e cor tolerante a deslocamento de 1 célula (não melhorou).
//
// .rotate() antes de tudo: o encode do bucket aplica a orientação EXIF, então
// sem ele a foto de celular e a cópia gravada dela davam 21 bits de distância.
const ASSIN_LADO = 128;
const ASSIN_ESCALAS = [1, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7, 0.65, 0.6, 0.55, 0.5];
const ASSIN_POS = 7;
const DUPLICATA_MAX_BITS = 6;   // foto inteira, 64 bits
const RECORTE_MAX_BITS = 5;     // melhor janela, 64 bits
const RECORTE_MAX_BITS16 = 34;  // confirmação, 256 bits
const COR_N = 8;                // grade de cor COR_N×COR_N
const RECORTE_MAX_COR = 12;     // recorte: diferença média por canal
const COR_MAX_CELULA = 30;      // pior célula da grade de cor (inteira e recorte)
const FOTO_INTEIRA_MAX_BITS16 = 16; // foto inteira: cópia real dá ≤ 7
const RUIDO_MAX = 0.6;          // foto real ≤ 0,36; ruído ≥ 1,05 (ver assinatura)

async function assinatura(buffer) {
  const { data, info } = await sharp(buffer).rotate().flatten({ background: '#ffffff' })
    .removeAlpha().toColourspace('srgb')
    .resize(ASSIN_LADO, ASSIN_LADO, { fit: 'inside' })
    .raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, c = info.channels;
  const W = w + 1;
  const mk = () => new Float32Array(W * (h + 1)); // somas ≤ 128·128·255: exatas em float32
  const I = mk(), R = mk(), G = mk(), B = mk();
  let soma = 0, soma2 = 0, vizinho = 0;
  for (let y = 0; y < h; y++) {
    let s = 0, sr = 0, sg = 0, sb = 0, ant = -1;
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * c, r = data[p], g = data[p + 1], b = data[p + 2];
      const l = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      s += l; sr += r; sg += g; sb += b;
      soma += l; soma2 += l * l; if (ant >= 0) vizinho += Math.abs(l - ant); ant = l;
      const k = (y + 1) * W + x + 1, k0 = y * W + x + 1;
      I[k] = I[k0] + s; R[k] = R[k0] + sr; G[k] = G[k0] + sg; B[k] = B[k0] + sb;
    }
  }
  const sig = { w, h, I, R, G, B };
  // Ruído: diferença média entre pixels vizinhos ÷ desvio-padrão. Em foto os
  // vizinhos se parecem (≤ 0,32 em 824 fotos reais); no placeholder de ruído
  // cinza que o netcarshow serve pra robô, não têm relação (1,04). A visão
  // aprovou 56 desses como foto.
  const N = w * h, media = soma / N, desvio = Math.sqrt(Math.max(0, soma2 / N - media * media));
  sig.ruido = desvio > 0 ? (vizinho / ((w - 1) * h)) / desvio : 0;
  sig.h8 = gradeHash(sig, 0, 0, w, h, 8);
  sig.h16 = gradeHash(sig, 0, 0, w, h, 16);
  sig.cor = corMedia(sig, 0, 0, w, h);
  return sig;
}
function mediaRet(s, x0, y0, x1, y1, M = s.I) {
  const W = s.w + 1, a = Math.floor(x0), b = Math.floor(y0);
  const c = Math.min(s.w, Math.max(a + 1, Math.round(x1)));
  const d = Math.min(s.h, Math.max(b + 1, Math.round(y1)));
  return (M[d * W + c] - M[b * W + c] - M[d * W + a] + M[b * W + a]) / ((c - a) * (d - b));
}
// dHash n×n da janela, em palavras de 32 bits (8×8 → 2, 16×16 → 8).
function gradeHash(s, x, y, w, h, n) {
  const out = new Uint32Array((n * n) / 32);
  const cw = w / (n + 1), ch = h / n;
  let bit = 0;
  const m = new Float64Array(n + 1);
  for (let r = 0; r < n; r++) {
    for (let k = 0; k <= n; k++) m[k] = mediaRet(s, x + k * cw, y + r * ch, x + (k + 1) * cw, y + (r + 1) * ch);
    for (let k = 0; k < n; k++, bit++) if (m[k] < m[k + 1]) out[bit >>> 5] |= 1 << (bit & 31);
  }
  return out;
}
function corMedia(s, x, y, w, h) {
  const o = [];
  for (let r = 0; r < COR_N; r++) for (let k = 0; k < COR_N; k++) for (const M of [s.R, s.G, s.B]) {
    o.push(mediaRet(s, x + k * w / COR_N, y + r * h / COR_N, x + (k + 1) * w / COR_N, y + (r + 1) * h / COR_N, M));
  }
  return o;
}
function bitsDiferentes(a, b) {
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    let v = (a[i] ^ b[i]) >>> 0;
    v -= (v >>> 1) & 0x55555555; v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    n += (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
  }
  return n;
}
// B é um recorte de A?
function ehRecorte(A, B) {
  const asp = B.w / B.h;
  const cands = [];
  for (const esc of ASSIN_ESCALAS) {
    let w = A.w, h = w / asp;
    if (h > A.h) { h = A.h; w = h * asp; }
    w *= esc; h *= esc;
    if (w < 12 || h < 10) continue;
    for (let i = 0; i < ASSIN_POS; i++) for (let j = 0; j < ASSIN_POS; j++) {
      const x = (A.w - w) * i / (ASSIN_POS - 1), y = (A.h - h) * j / (ASSIN_POS - 1);
      const d = bitsDiferentes(gradeHash(A, x, y, w, h, 8), B.h8);
      if (d <= RECORTE_MAX_BITS) cands.push({ d, x, y, w, h });
    }
  }
  if (!cands.length) return false;
  // Com ~1000 janelas, a de menor d8 nem sempre é a certa (empate em 2-3 bits
  // com uma vizinha): confirma a melhor, pelo 16×16, entre as 3 de menor d8.
  cands.sort((p, q) => p.d - q.d);
  let melhor = null;
  for (const c of cands.slice(0, 3)) {
    c.d16 = bitsDiferentes(gradeHash(A, c.x, c.y, c.w, c.h, 16), B.h16);
    if (!melhor || c.d16 < melhor.d16) melhor = c;
  }
  if (melhor.d16 > RECORTE_MAX_BITS16) return false;
  const { x, y, w, h } = melhor;
  const ca = corMedia(A, x, y, w, h);
  const dif = ca.reduce((t, v, i) => t + Math.abs(v - B.cor[i]), 0) / ca.length;
  return dif <= RECORTE_MAX_COR && corMaxCelula(ca, B.cor) <= COR_MAX_CELULA;
}
// Pior célula da grade de cor (média dos 3 canais).
function corMaxCelula(ca, cb) {
  let max = 0;
  for (let i = 0; i < ca.length; i += 3) {
    const d = (Math.abs(ca[i] - cb[i]) + Math.abs(ca[i + 1] - cb[i + 1]) + Math.abs(ca[i + 2] - cb[i + 2])) / 3;
    if (d > max) max = d;
  }
  return max;
}
function mesmaFoto(a, b) {
  // Foto inteira: o dHash 8×8 sozinho casava render de estúdio do mesmo fundo
  // com o carro em outra cor (Gol azul × vermelho, 4 bits), outro quadro
  // (Vantage de porta aberta) ou frente × traseira em fundo preto (125i). Na
  // varredura das galerias no ar, foram 4 em 30 pares. Cópia real dá 16×16 ≤ 7
  // e pior célula de cor ≤ 2; os falsos deram 21-41 bits e 42-93 de cor (8×8).
  if (bitsDiferentes(a.h8, b.h8) <= DUPLICATA_MAX_BITS
    && bitsDiferentes(a.h16, b.h16) <= FOTO_INTEIRA_MAX_BITS16
    && corMaxCelula(a.cor, b.cor) <= COR_MAX_CELULA) return true;
  return ehRecorte(a, b) || ehRecorte(b, a);
}
const ehDuplicata = (h, vistos) => h != null && vistos.some(v => mesmaFoto(h, v));
export { assinatura, mesmaFoto }; // pra scripts de revisão/medição

// Tira duplicatas das aprovadas, entre TODAS as vistas e contra `jaVistos`
// (hashes de fotos que já estão na galeria). A frente vem primeiro: se a mesma
// foto foi aprovada como frente e como lateral, fica onde vale mais.
function tiraDuplicatas(approved, jaVistos = [], rotulo = '') {
  const vistos = [...jaVistos];
  let tiradas = 0;
  for (const view of ['front', 'side', 'rear', 'interior']) {
    if (!approved[view]) continue;
    approved[view] = approved[view].filter(im => {
      if (ehDuplicata(im.hash, vistos)) { tiradas++; return false; }
      if (im.hash != null) vistos.push(im.hash);
      return true;
    });
  }
  if (tiradas) console.log(`[images] ${rotulo}${tiradas} duplicata(s) por conteúdo removida(s)`);
  return approved;
}

// Pra cada view, baixa os top-N candidatos e prepara a versão vision em base64.
// Resultado: cada imagem ganha { buffer, visionUrl, hash } adicionais.
// Candidato igual a outro já baixado (em qualquer vista desta chamada) ou a
// `jaVistos` é descartado ANTES da visão — economiza a chamada e evita que a
// mesma foto seja aprovada duas vezes.
async function downloadByView(byViewRaw, views, maxPerView = MAX_CANDIDATES_PER_VIEW, jaVistos = []) {
  const out = {};
  const vistos = [...jaVistos];
  await carregaBloqueados();
  for (const v of views) {
    const slice = (byViewRaw[v] || [])
      .filter(im => !isBannedSource(im))
      .slice(0, maxPerView);
    const downloaded = await Promise.all(slice.map(async im => {
      const buffer = await downloadImage(im.url);
      if (!buffer) return null;
      let visionUrl, hash = null;
      try { visionUrl = await toVisionDataUrl(buffer); }
      catch { return null; }
      try { hash = await assinatura(buffer); } catch { /* sem assinatura: só não entra no dedupe */ }
      if (hash && hash.ruido > RUIDO_MAX) {
        console.log(`[images] ruído descartado antes da visão: ${im.url}`);
        return null;
      }
      return { ...im, buffer, visionUrl, hash };
    }));
    out[v] = downloaded.filter(im => {
      if (!im) return false;
      if (ehDuplicata(im.hash, vistos)) return false;
      if (im.hash != null) vistos.push(im.hash);
      return true;
    });
  }
  return out;
}

// Hashes das fotos que já estão na galeria (baixa do bucket). Usado pra
// completar uma galeria sem repetir foto que ela já tem.
async function hashesDe(images) {
  const hs = await Promise.all(images.map(async im => {
    const buf = await downloadImage(im.url);
    if (!buf) return null;
    try { return await assinatura(buf); } catch { return null; }
  }));
  return hs.filter(h => h != null);
}

async function buildImages({ marca, modelo, ano, key, skipVision = false }) {
  await acquireBuildSlot();
  try {
    return await _buildImagesUnlocked({ marca, modelo, ano, key, skipVision });
  } finally {
    releaseBuildSlot();
  }
}

async function _buildImagesUnlocked({ marca, modelo, ano, key, skipVision = false }) {
  const t0 = Date.now();

  const views = ['front', 'rear', 'side', 'interior'];
  const byViewRaw = await searchByView({ marca, modelo, ano, rich: true });

  // Baixa imagens pro nosso servidor (até MAX_CANDIDATES_PER_VIEW por view).
  // Cada imagem fica com { buffer, visionUrl } prontos.
  const byView = await downloadByView(byViewRaw, views);

  const totalCand = views.reduce((s, v) => s + byView[v].length, 0);
  const totalRaw = views.reduce((s, v) => s + (byViewRaw[v]?.length || 0), 0);
  console.log(`[images] ${key}: ${totalCand} candidatos baixados (de ${totalRaw} encontrados)`);

  if (totalCand === 0) {
    const row = {
      key, marca, modelo, ano,
      images: [], validated: false,
      expires_at: new Date(Date.now() + TTL_FAILED_DAYS * 86400_000).toISOString(),
    };
    await writeCache(row);
    return { key, images: [], validated: false, cached: false };
  }

  // Seleciona top-N por view. skipVision usa heurísticas; default usa LLM vision.
  const approved = skipVision
    ? selectHeuristic(byView, HEURISTIC_PER_VIEW)
    : await validateImages({ marca, modelo, ano, byView });
  if (!skipVision) await completaVistasVazias({ marca, modelo, ano, views, byView, approved });
  tiraDuplicatas(approved, [], `${key}: `);
  const totalApproved = views.reduce((s, v) => s + approved[v].length, 0);
  console.log(`[images] ${key}: ${totalApproved} ${skipVision ? 'selecionadas (heurística)' : 'aprovadas no vision'}`);

  const uploaded = [];
  for (const view of views) {
    let idx = 0;
    for (const img of approved[view]) {
      try {
        const publicUrl = await uploadOne({ key, view, idx, buffer: img.buffer });
        uploaded.push({ url: publicUrl, view, sourcePage: img.page || null, vision: !skipVision, ...notaCapa(img) });
        idx++;
      } catch (e) {
        console.warn(`[images] upload ${view} #${idx} falhou: ${e.message}`);
      }
    }
  }

  const validated = uploaded.length >= 2;
  const ttlDays = validated ? TTL_VALIDATED_DAYS : TTL_FAILED_DAYS;
  // OBS: o status "vision-validado" é persistido por foto (campo `vision` em cada
  // item de `images`), não numa coluna própria — a tabela não tem `vision_validated`.
  const row = {
    key, marca, modelo, ano,
    images: uploaded,
    validated,
    expires_at: new Date(Date.now() + ttlDays * 86400_000).toISOString(),
  };
  await writeCache(row);
  console.log(`[images] ${key}: ${uploaded.length} salvas em ${Date.now() - t0}ms`);
  return { key, images: uploaded, validated, cached: false };
}

// Lazy upgrade: substitui fotos heurísticas por validadas no vision.
// Roda em background (fire-and-forget). Se vision falhar/rejeitar tudo,
// PRESERVA as fotos heurísticas existentes — nunca deixa o carro vazio.
const _upgradesInFlight = new Set();

async function upgradeWithVision({ marca, modelo, ano, key }) {
  if (_upgradesInFlight.has(key)) return;
  _upgradesInFlight.add(key);
  try {
    await acquireBuildSlot();
    const t0 = Date.now();
    console.log(`[upgrade] ${key}: iniciando re-validação com vision`);

    const views = ['front', 'rear', 'side', 'interior'];
    const byViewRaw = await searchByView({ marca, modelo, ano, rich: true });
    const byView = await downloadByView(byViewRaw, views);
    const totalCand = views.reduce((s, v) => s + byView[v].length, 0);
    if (totalCand === 0) {
      console.log(`[upgrade] ${key}: 0 candidatos novos, mantendo heurística`);
      return;
    }

    let approved;
    try {
      approved = await validateImages({ marca, modelo, ano, byView });
    } catch (e) {
      console.log(`[upgrade] ${key}: vision falhou (${e.message}), mantendo heurística`);
      return;
    }
    await completaVistasVazias({ marca, modelo, ano, views, byView, approved });
    const totalApproved = views.reduce((s, v) => s + approved[v].length, 0);
    if (totalApproved < 2) {
      console.log(`[upgrade] ${key}: vision aprovou ${totalApproved} fotos — mantendo heurística`);
      return;
    }

    const uploaded = [];
    for (const view of views) {
      let idx = 0;
      for (const img of approved[view]) {
        try {
          const publicUrl = await uploadOne({ key, view, idx, buffer: img.buffer });
          uploaded.push({ url: publicUrl, view, sourcePage: img.page || null, vision: true, ...notaCapa(img) });
          idx++;
        } catch (e) {
          console.warn(`[upgrade] ${key} upload ${view}#${idx}: ${e.message}`);
        }
      }
    }

    if (uploaded.length < 2) {
      console.log(`[upgrade] ${key}: só ${uploaded.length} subiram, mantendo heurística`);
      return;
    }

    const row = {
      key, marca, modelo, ano,
      images: uploaded,
      validated: true,
      expires_at: new Date(Date.now() + TTL_VALIDATED_DAYS * 86400_000).toISOString(),
    };
    await writeCache(row);
    console.log(`[upgrade] ${key}: ${uploaded.length} fotos validadas em ${Date.now() - t0}ms ✓`);
  } finally {
    releaseBuildSlot();
    _upgradesInFlight.delete(key);
  }
}

// Semáforo: limita builds/validações simultâneos. Com visão no gpt-4o-mini (sem
// teto por minuto como o Groq), dá pra rodar alguns em paralelo — acelera o
// portão num top 10. Ajustável via IMAGE_BUILD_CONCURRENCY. Extras enfileiram.
const MAX_CONCURRENT_BUILDS = Number(process.env.IMAGE_BUILD_CONCURRENCY) || 3;
let _activeBuilds = 0;
const _waiters = [];
async function acquireBuildSlot() {
  if (_activeBuilds < MAX_CONCURRENT_BUILDS) { _activeBuilds++; return; }
  await new Promise(resolve => _waiters.push(resolve));
}
function releaseBuildSlot() {
  _activeBuilds--;
  const next = _waiters.shift();
  if (next) { _activeBuilds++; next(); }
}

// Dedup de requests paralelos pro mesmo key (mesmo carro pedido 5x simultâneo
// não dispara 5 builds — todas aguardam o mesmo build).
const _inFlight = new Map();

// Revalidações em background já disparadas. Cooldown em memória pra não re-disparar
// a mesma key a cada page-load enquanto a anterior roda — ou se ela preservar a
// heurística (visão aprovou <2 e mantém as fotos atuais sem flag `vision`).
const _revalidateCooldown = new Map();
const REVALIDATE_COOLDOWN_MS = 10 * 60 * 1000;

// Dispara revalidateExisting sem bloquear (fire-and-forget). Usado pelo caminho
// web: serve as fotos heurísticas que já temos NA HORA e deixa a visão limpar a
// entrada pro próximo visitante. Portão de visão fica "eventualmente consistente".
function scheduleRevalidate({ marca, modelo, ano, key, images }) {
  if (_inFlight.has(key)) return;
  const last = _revalidateCooldown.get(key) || 0;
  if (Date.now() - last < REVALIDATE_COOLDOWN_MS) return;
  _revalidateCooldown.set(key, Date.now());
  const p = revalidateExisting({ marca, modelo, ano, key, images })
    .catch(e => console.warn(`[revalida-bg] ${key}: ${e.message}`))
    .finally(() => _inFlight.delete(key));
  _inFlight.set(key, p);
}

// Foto que uma pessoa escolheu — subida à mão ou marcada com estrela. A visão
// NÃO tem voto sobre ela: foto de imprensa oficial tem placa alemã e cairia
// como "europeu", e a curadoria das pesquisas modelo sumiria na primeira visita.
function confiada(im) {
  return !!im && (im.manual === true || im.favorite === true);
}

// Uma entry é "vision-validada" se alguma das fotos foi marcada com `vision`.
// (Flag persistido por foto dentro de `images`, já que não há coluna própria.)
// Entry só com fotos confiadas também conta: não há o que a visão julgar.
function isVisionValidated(cached) {
  const imgs = (cached?.images || []).filter(Boolean);
  return imgs.some(im => im.vision === true) || (imgs.length > 0 && imgs.every(confiada));
}

// Re-valida com visão as fotos QUE JÁ ESTÃO no cache, sem nova busca na web
// (não depende do Serper). Mantém só as aprovadas e descarta o que for de outro
// mercado/modelo (europeu, mão-inglesa, geração errada). Se a visão falhar,
// PRESERVA as fotos atuais — nunca deixa o carro pior do que estava.
async function revalidateExisting({ marca, modelo, ano, key, images }) {
  await acquireBuildSlot();
  try {
    const byView = { front: [], rear: [], side: [], interior: [] };
    // Confiadas passam direto (ver confiada()): não vão pra visão e voltam
    // intactas, na frente — a capa escolhida à mão continua sendo a capa.
    const confiadas = images.filter(confiada);
    let banidas = 0;
    for (const im of images) {
      if (!byView[im.view] || confiada(im)) continue;
      // Fotos JÁ salvas de origem banida não são reenviadas pra visão: elas caem
      // aqui e somem do índice. É o que limpa o acervo antigo (marca d'água de
      // agregador) sem precisar refazer o carro na mão. `url` aponta pro R2, então
      // a origem só é conhecível por sourcePage.
      if (isBannedSource({ url: '', page: im.sourcePage })) { banidas++; continue; }
      byView[im.view].push({ url: im.url, page: im.sourcePage });
    }
    if (banidas) console.log(`[revalida] ${key}: ${banidas} foto(s) descartadas por origem banida`);

    // A visão só aceita WebP/JPEG/PNG/GIF — e o acervo é AVIF, que a API recusa
    // com "400 unsupported image". Como aqui as fotos vêm do índice (só URL, sem
    // buffer), passar a URL do R2 direto fazia TODA revalidação falhar, calada,
    // desde a migração pro AVIF em julho: as fotos ficavam com vision:false pra
    // sempre e o portão de visão nunca rodava em acervo existente. Então baixamos
    // e convertemos, igual o caminho de build faz com o candidato recém-baixado.
    let semBuffer = 0;
    for (const view of VIEW_KEYS) {
      byView[view] = (await Promise.all(byView[view].map(async im => {
        const buffer = await downloadImage(im.url);
        if (!buffer) { semBuffer++; return null; }
        try { return { ...im, visionUrl: await toVisionDataUrl(buffer) }; }
        catch { semBuffer++; return null; }
      }))).filter(Boolean);
    }
    if (semBuffer) console.warn(`[revalida] ${key}: ${semBuffer} foto(s) não puderam ser preparadas pra visão`);

    let approved;
    try {
      approved = await validateImages({ marca, modelo, ano, byView });
    } catch (e) {
      console.warn(`[revalida] ${key}: visão lançou exceção (${e.message}) — mantendo fotos atuais`);
      return { key, images, validated: images.length >= 2, cached: true };
    }

    const kept = [...confiadas];
    for (const view of ['front', 'rear', 'side', 'interior'])
      for (const im of approved[view]) kept.push({ url: im.url, view, sourcePage: im.page || null, vision: true, ...notaCapa(im) });

    // validateImages pode retornar 0 aprovadas silenciosamente (TPM/TPD que captura
    // internamente). Nesse caso preservamos o que tínhamos — nunca zeramos o cache.
    if (kept.length === confiadas.length && images.length > confiadas.length) {
      console.warn(`[revalida] ${key}: visão retornou 0 aprovadas — mantendo ${images.length} fotos atuais`);
      return { key, images, validated: images.length >= 2, cached: true };
    }

    const validated = kept.length >= 2;
    const ttlDays = validated ? TTL_VALIDATED_DAYS : TTL_FAILED_DAYS;
    await writeCache({
      key, marca, modelo, ano, images: kept, validated,
      expires_at: new Date(Date.now() + ttlDays * 86400_000).toISOString(),
    });
    console.log(`[revalida] ${key}: ${images.length} → ${kept.length} fotos aprovadas na visão`);
    return { key, images: kept, validated, cached: false };
  } finally {
    releaseBuildSlot();
  }
}

// allowUpgrade: o caminho web (skipVision rápido) liga isso pra que o upgrade
// vision rode em background na visita seguinte. O bg script deixa desligado
// (não quer disparar vision pro catálogo inteiro).
export async function getOrBuildImages({ marca, modelo, ano, skipVision = false, allowUpgrade = false, revalidateInBackground = false, force = false }) {
  if (!marca || !modelo || !ano) throw new Error('marca, modelo e ano são obrigatórios');
  const key = makeKey({ marca, modelo, ano });

  // force: ignora o cache e reconstrói do zero (usado pelo "Buscar com IA" da
  // tela de Ajustes — inclusive pra reprocessar entradas que estão sem foto).
  const cached = force ? null : await readCache(key);
  if (cached) {
    const imgs = cached.images || [];
    // Entradas vazias ou já-validadas na visão voltam direto.
    if (skipVision || isVisionValidated(cached) || imgs.length === 0) {
      return { key, images: imgs, validated: !!cached.validated, cached: true };
    }
    // Entrada heurística com fotos. revalidateInBackground (caminho web): serve as
    // fotos atuais NA HORA e revalida em background — sem delay no top. Sem a flag
    // (script de bg): aguarda a revalidação, que limpa europeu/mão-inglesa/geração
    // errada usando as fotos que já temos (sem nova busca → independe do Serper).
    if (revalidateInBackground) {
      scheduleRevalidate({ marca, modelo, ano, key, images: imgs });
      return { key, images: imgs, validated: !!cached.validated, cached: true };
    }
    if (_inFlight.has(key)) return _inFlight.get(key);
    const p = revalidateExisting({ marca, modelo, ano, key, images: imgs })
      .finally(() => _inFlight.delete(key));
    _inFlight.set(key, p);
    return p;
  }

  if (_inFlight.has(key)) return _inFlight.get(key);
  const promise = buildImages({ marca, modelo, ano, key, skipVision })
    .finally(() => _inFlight.delete(key));
  _inFlight.set(key, promise);
  return promise;
}
