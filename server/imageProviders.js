// Busca imagens em dois provedores e devolve candidatos por view (frente,
// traseira, interior). Estratégia: Wikimedia Commons primeiro (grátis e
// ilimitado, mas só cobre modelos populares); se < 4 fotos boas numa view,
// completa com Serper.dev (proxy do Google Images, free tier 2.5k buscas).

import { registraBusca } from './usage.js';

const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
const SERPER_URL = 'https://google.serper.dev/images';
const MIN_WIDTH = 600;

// Wikimedia Commons — search no namespace File (6), filtra por dimensão/MIME.
// Faz 1 retry com delay se receber 429 (rate limit).
async function searchCommons(query, { limit = 15 } = {}) {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    generator: 'search',
    gsrsearch: `${query} filetype:bitmap`,
    gsrnamespace: '6',
    gsrlimit: String(limit),
    prop: 'imageinfo',
    iiprop: 'url|size|mime',
    origin: '*',
  });
  let res = await fetch(`${COMMONS_API}?${params}`, {
    headers: { 'User-Agent': 'TechnikBot/1.0 (educacional; contato via app)' },
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 429) {
    await new Promise(r => setTimeout(r, 1200));
    res = await fetch(`${COMMONS_API}?${params}`, {
      headers: { 'User-Agent': 'TechnikBot/1.0 (educacional; contato via app)' },
      signal: AbortSignal.timeout(10000),
    });
  }
  if (!res.ok) throw new Error(`Commons HTTP ${res.status}`);
  const json = await res.json();
  const pages = json?.query?.pages || {};
  const items = [];
  for (const p of Object.values(pages)) {
    const ii = p?.imageinfo?.[0];
    if (!ii?.url) continue;
    if (!/^image\/(jpeg|png|webp)$/i.test(ii.mime || '')) continue;
    if ((ii.width || 0) < MIN_WIDTH) continue;
    items.push({
      url: ii.url,
      width: ii.width,
      height: ii.height,
      source: 'commons',
      page: `https://commons.wikimedia.org/wiki/${encodeURIComponent(p.title || '')}`,
      title: p.title,
    });
  }
  return items;
}

async function searchSerper(query, { num = 10 } = {}) {
  const apiKey = process.env.SERPER_API_KEY;
  if (!apiKey) throw new Error('SERPER_API_KEY ausente no .env');
  const res = await fetch(SERPER_URL, {
    method: 'POST',
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ q: query, num, gl: 'br', hl: 'pt-br' }),
    signal: AbortSignal.timeout(10000),
  });
  // 1 request = 1 crédito, e o crédito some mesmo que a resposta venha vazia.
  // Por isso conta ANTES do throw: o painel precisa ver o que foi gasto, não o
  // que deu certo.
  if (res.status !== 429) registraBusca({ creditos: 1 });
  if (!res.ok) throw new Error(`Serper HTTP ${res.status}`);
  const json = await res.json();
  return (json.images || [])
    .map(im => ({
      url: im.imageUrl,
      width: im.imageWidth,
      height: im.imageHeight,
      source: 'serper',
      page: im.link,
      title: im.title,
    }))
    .filter(im => im.url && (im.width || 0) >= MIN_WIDTH);
}

function dedupeByUrl(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    if (seen.has(it.url)) continue;
    seen.add(it.url);
    out.push(it);
  }
  return out;
}

// Limpa o nome do modelo pra busca de imagem. O nome FIPE vem cheio de
// motorização/câmbio que polui image search:
//   "TAOS Highline 1.4 250 TSI Flex Aut." → "TAOS Highline"
//   "A 200 AMG Line 1.3 TB Advance Aut."  → "A 200 AMG Line"
//   "CLA-250 2.0 16V TB Aut."             → "CLA-250"
// Estratégia: corta no primeiro token de cilindrada (padrão "1.4", "2.0"),
// remove parênteses e palavras soltas de combustível/câmbio no fim.
function cleanModelName(modelo) {
  const words = String(modelo || '').split(/\s+/);
  const out = [];
  for (const w of words) {
    if (/^\d\.\d/.test(w)) break;            // cilindrada — corta aqui
    out.push(w);
  }
  let s = out.join(' ')
    .replace(/\([^)]*\)/g, ' ')              // remove "(Elétrico)" etc
    .replace(/\s+(flex|diesel|gasolina|aut\.?|mec\.?|cvt|el[ée]trico|hybrid|h[íi]brido|turbo|tb|bi-?turbo)$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return s || String(modelo || '');
}

// Pool de busca. rich pede mais candidatos (galeria) e dispara buscas por cor.
const COMMONS_LIMIT = 15;
const SERPER_NUM = 12;
const SERPER_NUM_COLOR = 6;
const RICH_TARGET = 12;        // candidatos desejados por view antes de parar
// Cores pra diversificar configurações (só no modo rich, via Serper):
const EXT_COLORS = ['branco', 'preto', 'vermelho'];   // exterior (front/side)
const INT_FINISHES = ['interior preto', 'interior bege']; // acabamento interno
// Vitrine (carros que mais aparecem): paleta maior e foto de imprensa pra capa.
// "divulgação" é como a imprensa brasileira credita foto de fabricante; em
// inglês, "press photo"/"driving" puxa o material oficial em movimento/cenário
// — o estilo de capa que a nota "capa" da visão premia.
const VITRINE_COLORS = ['branco', 'preto', 'vermelho', 'azul', 'cinza', 'prata'];
const VITRINE_INT = ['interior preto', 'interior bege', 'interior caramelo'];

// Intercala a busca principal com as de cor: 2 da principal pra cada 1 de cada
// cor. Antes as de cor iam pro FIM da lista, e o corte de candidatos (12 no
// download, 10 na visão) as descartava quase sempre — crédito Serper pago por
// foto que nunca era vista, e o pool de interior ficava só com a busca genérica.
function intercala(principal, extras) {
  const out = [];
  const filas = extras.map(l => [...l]);
  const p = [...principal];
  while (p.length || filas.some(f => f.length)) {
    out.push(...p.splice(0, 2));
    for (const f of filas) if (f.length) out.push(f.shift());
  }
  return out;
}

// Fonte brasileira: domínio .br ou imprensa/fabricante daqui em domínio .com.
// É o melhor sinal barato de que a foto mostra o carro VENDIDO AQUI (roda,
// para-choque, acabamento) — e o corte de candidatos (12 no download, 10 na
// visão) pega os primeiros da lista.
const BR_HOSTS = /(\.br$|^br\.|(^|\.)(autoesporte|quatrorodas|autopapo|uol|globo|estadao|terra|r7|mobiauto)\.com$)/i;
export function fonteBrasileira(im) {
  for (const u of [im.page, im.url]) {
    try { if (BR_HOSTS.test(new URL(u).hostname)) return true; } catch { /* url inválida */ }
  }
  return false;
}
// Partição estável: brasileiras na frente, ordem original dentro de cada grupo.
function brasileirasPrimeiro(lista) {
  return [...lista.filter(fonteBrasileira), ...lista.filter(im => !fonteBrasileira(im))];
}

// Busca de reserva pra uma vista que terminou SEM foto aprovada: em inglês e sem
// aspas — material de imprensa internacional (onde interior e traseira de
// esportivo costumam estar) e trims cuja frase exata não existe na web. Recebe
// as URLs já tentadas pra não pagar visão duas vezes pela mesma foto.
const FALLBACK_TERMS = {
  front: 'front three quarter',
  rear: 'rear view',
  side: 'side view',
  interior: 'interior',
};
export async function searchFallback({ marca, modelo, ano, view, tentadas = new Set() }) {
  const q = `${marca} ${cleanModelName(modelo)} ${ano} ${FALLBACK_TERMS[view] || view}`;
  try {
    const s = await searchSerper(q, { num: SERPER_NUM });
    return dedupeByUrl(s).filter(im => !tentadas.has(im.url));
  } catch (e) {
    console.warn(`[providers] Serper reserva ${view} falhou: ${e.message}`);
    return [];
  }
}

// Buscas direcionadas por view. Retorna { front, rear, side, interior } com
// candidatos dedupados de Commons + Serper. Em modo rich, soma buscas por cor
// pra trazer variações de exterior (front/side) e de acabamento (interior).
// views: só busca essas (o "completar vistas que faltam" não precisa pagar
// Serper pelas vistas que já têm foto).
export async function searchByView({ marca, modelo, ano, rich = false, vitrine = false, views = ['front', 'rear', 'side', 'interior'] }) {
  if (vitrine) rich = true;
  const modeloLimpo = cleanModelName(modelo);
  const base = `${marca} ${modeloLimpo} ${ano}`;
  const baseEn = `${marca} ${modeloLimpo} ${ano}`;
  const plans = {
    front: { pt: `${base} frente`, en: `${baseEn} front` },
    rear: { pt: `${base} traseira`, en: `${baseEn} rear` },
    side: { pt: `${base} lateral`, en: `${baseEn} side profile` },
    interior: { pt: `${base} interior painel`, en: `${baseEn} interior dashboard` },
  };

  // Queries extras por cor (rich). Front recebe mais cores; side 1; interior por acabamento.
  const colorQueries = vitrine ? {
    front: VITRINE_COLORS.map(c => `${base} ${c}`),
    rear: VITRINE_COLORS.slice(0, 3).map(c => `${base} traseira ${c}`),
    side: VITRINE_COLORS.slice(0, 3).map(c => `${base} lateral ${c}`),
    interior: VITRINE_INT.map(c => `${base} ${c}`),
  } : rich ? {
    front: EXT_COLORS.map(c => `${base} frente ${c}`),
    rear: [],
    side: EXT_COLORS.slice(0, 1).map(c => `${base} lateral ${c}`),
    interior: INT_FINISHES.map(c => `${base} ${c}`),
  } : { front: [], rear: [], side: [], interior: [] };

  const target = rich ? RICH_TARGET : 4;
  const out = { front: [], rear: [], side: [], interior: [] };

  for (const [view, { pt, en }] of Object.entries(plans)) {
    if (!views.includes(view)) continue;
    // Vitrine, frente: foto de imprensa PRIMEIRO. É dela que sai a capa — a
    // busca genérica traz sobretudo carro parado em pátio de revenda.
    const imprensa = [];
    if (vitrine && view === 'front') {
      for (const q of [`"${marca} ${modeloLimpo}" ${ano} divulgação`, `${baseEn} press photo`, `${baseEn} driving road`]) {
        try { imprensa.push(...await searchSerper(q, { num: SERPER_NUM })); }
        catch (e) { console.warn(`[providers] Serper imprensa "${q}" falhou: ${e.message}`); }
      }
    }
    // Google Brasil PRIMEIRO, Commons só completa. Antes era o contrário, e
    // modelo popular lá fora (Audi Q5) enchia o alvo só com Commons — acervo
    // quase todo europeu, com roda, para-choque e acabamento que nunca vieram
    // pro Brasil. A visão aceita placa estrangeira em importado (é o mesmo
    // carro), então quem segura o mercado certo é a ordem dos candidatos.
    try {
      // Aspas na frase do modelo pra FORÇAR o acabamento no resultado. Sem
      // isso o Google trata "EXL"/"LX"/"Personal" como token fraco e devolve a
      // mesma foto de imprensa do modelo pras três versões. Se a frase exata
      // não existir (trim raro), cai pra busca solta — melhor foto do modelo
      // que carro sem foto.
      let s = await searchSerper(pt.replace(base, `"${marca} ${modeloLimpo}" ${ano}`), { num: SERPER_NUM });
      if (s.length === 0) s = await searchSerper(pt, { num: SERPER_NUM });
      out[view].push(...s);
    } catch (e) {
      console.warn(`[providers] Serper ${view} falhou: ${e.message}`);
    }
    // Commons é predominantemente catalogado em inglês.
    if (out[view].length < target) {
      try {
        const c = await searchCommons(en, { limit: COMMONS_LIMIT });
        out[view].push(...c);
      } catch (e) {
        console.warn(`[providers] Commons ${view} falhou: ${e.message}`);
      }
    }
    // Buscas por cor (rich): rodam sempre, pois o objetivo é variedade de cor,
    // não só quantidade. O teto real de fotos vem dos limites de download/validação.
    const porCor = [];
    for (const q of colorQueries[view]) {
      try {
        porCor.push(await searchSerper(q, { num: SERPER_NUM_COLOR }));
      } catch (e) {
        console.warn(`[providers] Serper cor "${q}" falhou: ${e.message}`);
      }
    }
    out[view] = brasileirasPrimeiro(imprensa.length
      ? dedupeByUrl(intercala(imprensa, [out[view], ...porCor]))
      : dedupeByUrl(intercala(out[view], porCor)));
  }
  return out;
}
