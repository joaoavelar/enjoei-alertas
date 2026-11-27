// Núcleo do robô: busca no Enjoei, filtros, idade estimada e estado dos anúncios acompanhados.
// Sem dependências externas, para poder ser testado fora do Supabase.

export const SITE = "https://www.enjoei.com.br";
const API_URL = "https://enjusearch.enjoei.com.br/graphql-search-x";
const PRODUCT_URL = (id: string) => `https://pages.enjoei.com.br/products/${id}/v2.json`;
// ID da consulta usada pelo site (operação searchProducts). Pode mudar quando o Enjoei atualizar o site.
export const QUERY_ID = "c5faa5f85fb47bf0beaa97b67d8a9189";
const PAGE = 50, MAX_PAGES = 6;
export const LOOKBACK_DAYS = 2;
const FAIXAS = [7, 30];
export const KEEP_SEEN = 1000, KEEP_HISTORY = 365;
const SOLD = new Set(["sold"]);

export type Item = { id: string; path: string; title: string; brand: string; price: number | null; size: string; photo: string; idade?: [number, number | null]; _recente?: boolean };
export type Alerta = { id: string; user_id: string; nome: string; item?: string | null; marca?: string | null; cor?: string | null; tamanho?: string | null; excluir?: string | null; preco_min?: number | null; preco_max?: number | null };
export type Idade = { desde: string; min: number; max: number | null };

// ---------- texto ----------
const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
export function fixText(s?: string | null): string {
  let t = String(s ?? "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, c: string) => {
    if (c[0] === "#") { const n = c[1].toLowerCase() === "x" ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10); return isNaN(n) ? m : String.fromCodePoint(n); }
    return ENT[c.toLowerCase()] ?? m;
  });
  if (/[ÃÂ]/.test(t) && [...t].every((ch) => ch.charCodeAt(0) < 256)) {   // UTF-8 lido como Latin-1
    try { t = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from([...t].map((ch) => ch.charCodeAt(0)))); } catch { /* mantém */ }
  }
  return t;
}
export const norm = (s?: string | null) => String(s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

// ---------- busca ----------
export const termo = (a: Alerta) => [a.item, a.marca, a.cor].filter(Boolean).join(" ");
export function buscaParams(a: Alerta): Record<string, string> {
  const p: Record<string, string> = { operation_name: "searchProducts", query_id: QUERY_ID, search_context: "products_search_default", term: termo(a), first: String(PAGE) };
  if (a.preco_min != null) p.price_min = String(a.preco_min);
  if (a.preco_max != null) p.price_max = String(a.preco_max);
  return p;
}
export const chaveBusca = (a: Alerta) => JSON.stringify([termo(a), a.preco_min ?? null, a.preco_max ?? null]);

export async function assinatura(a: Alerta): Promise<string> {
  const dados = new TextEncoder().encode(JSON.stringify([a.item ?? null, a.marca ?? null, a.cor ?? null, a.tamanho ?? null, a.preco_min ?? null, a.preco_max ?? null]));
  const h = new Uint8Array(await crypto.subtle.digest("SHA-1", dados));
  return [...h.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// data "há N dias" no fuso de Brasília, no formato que a busca do Enjoei aceita
export function desde(dias: number, agora = new Date()): string {
  const t = new Date(agora.getTime() - dias * 86400000 - 3 * 3600000);
  return t.toISOString().slice(0, 19) + "-03:00";
}

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (alertas-enjoei)", Origin: SITE, Accept: "application/json" } });
  if (!r.ok) { const e: any = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
  return r.json();
}

function slim(n: any): Item {
  const size = n.size || {};
  return {
    id: String(n.id), path: n.path, title: fixText(n.title?.name), brand: fixText(n.brand?.displayable_name),
    price: n.price?.current ?? null, size: (size.names || [""])[0] || size.name || "", photo: n.photo?.image_public_id || "",
  };
}

export async function fetchAll(params: Record<string, string>): Promise<Item[]> {
  const itens: Item[] = [], p = { ...params };
  for (let i = 0; i < MAX_PAGES; i++) {
    const d = await getJson(API_URL + "?" + new URLSearchParams(p));
    if (d.errors) throw new Error("Busca do Enjoei: " + JSON.stringify(d.errors).slice(0, 200));
    const edges = d.data.search.products.edges;
    itens.push(...edges.map((e: any) => slim(e.node)));
    if (edges.length < PAGE) break;
    p.after = edges[edges.length - 1].cursor;
  }
  return itens;
}

// Exige TODAS as palavras de item/marca/cor no título/marca; tamanho (vários: "M, G" ou "38/39"); palavras a excluir.
export function casa(a: Alerta, p: Item): boolean {
  const texto = norm(p.title + " " + p.brand);
  const palavras = norm([a.item, a.marca, a.cor].filter(Boolean).join(" ")).split(/\s+/).filter(Boolean);
  if (!palavras.every((w) => texto.includes(w))) return false;
  const quer = new Set(norm(a.tamanho).split(/[,/;]/).map((t) => t.trim()).filter(Boolean));
  if (quer.size && !quer.has(norm(p.size))) return false;
  const fora = norm(a.excluir).split(/[,;]/).map((t) => t.trim()).filter(Boolean);
  return !fora.some((f) => texto.includes(f));
}
export const porPreco = (x: Item, y: Item) => (x.price ?? 1e12) - (y.price ?? 1e12);

/** Uma consulta por grupo: publicados recentemente + lista geral. */
export async function buscarGrupo(a: Alerta): Promise<Item[]> {
  const params = buscaParams(a);
  const recent = await fetchAll({ ...params, last_published_at: desde(LOOKBACK_DAYS) });
  const idsRec = new Set(recent.map((p) => p.id));
  const vistos = new Set<string>(), out: Item[] = [];
  for (const p of [...recent, ...(await fetchAll(params))]) {
    if (vistos.has(p.id)) continue;
    vistos.add(p.id);
    p._recente = idsRec.has(p.id);
    out.push(p);
  }
  return out;
}

// O Enjoei não informa a data de publicação: estimamos a faixa pelo filtro de data da busca.
async function classificarIdade(a: Alerta, ids: string[]): Promise<Map<string, [number, number | null]>> {
  const params = buscaParams(a), faixa = new Map<string, [number, number | null]>();
  let restantes = new Set(ids), ant = LOOKBACK_DAYS;
  for (const dias of FAIXAS) {
    if (!restantes.size) break;
    const achados = new Set((await fetchAll({ ...params, last_published_at: desde(dias) })).map((p) => p.id));
    for (const i of restantes) if (achados.has(i)) faixa.set(i, [ant, dias]);
    restantes = new Set([...restantes].filter((i) => !achados.has(i)));
    ant = dias;
  }
  for (const i of restantes) faixa.set(i, [FAIXAS[FAIXAS.length - 1], null]);
  return faixa;
}

export async function aplicarIdades(a: Alerta, itens: Item[], idades: Map<string, Idade>, novas: Map<string, Idade>, agora: Date) {
  const desconhecidos = itens.filter((p) => !idades.has(p.id) && !p._recente).map((p) => p.id);
  const faixas = desconhecidos.length ? await classificarIdade(a, desconhecidos) : new Map();
  for (const p of itens) {
    if (!idades.has(p.id)) {
      const [mn, mx] = p._recente ? [0, LOOKBACK_DAYS] : (faixas.get(p.id) ?? [FAIXAS[FAIXAS.length - 1], null]);
      const r = { desde: agora.toISOString(), min: mn, max: mx };
      idades.set(p.id, r); novas.set(p.id, r);
    }
    const r = idades.get(p.id)!;
    const d = Math.max(0, Math.floor((agora.getTime() - new Date(r.desde).getTime()) / 86400000));
    p.idade = [r.min + d, r.max == null ? null : r.max + d];
    delete p._recente;
  }
}

// ---------- anúncios acompanhados ----------
export async function infoProduto(id: string): Promise<any | null> {
  try {
    const j = await getJson(PRODUCT_URL(id));
    const fp = j.fallback_pricing || {}, url = j.canonical_url || "";
    return { price: fp.price?.listed ?? null, state: fp.state || "published", title: fixText(j.title), photo: (j.photos || [""])[0], path: url.includes("/p/") ? url.split("/p/").pop() : "" };
  } catch (e: any) {
    if (e.status === 404 || e.status === 410) return { state: "removido" };
    return null;
  }
}

export const brl = (v: number) => "R$ " + v.toLocaleString("pt-BR", { minimumFractionDigits: 0, maximumFractionDigits: 2 });

/** Novo estado de um anúncio acompanhado e as novidades que ele gera. */
export function novoEstado(est: any, info: any | null, alvo: number | null, ts: string): { estado: any; eventos: [string, string][] } {
  const s: any = { history: [], first_price: null, alvo_notificado: false, ...(est || {}) };
  const evs: [string, string][] = [];
  s.checked = ts;
  if (info == null) { s.erro = "falha ao consultar"; return { estado: s, eventos: evs }; }
  delete s.erro;
  for (const k of ["title", "photo", "path"]) if (info[k]) s[k] = info[k];
  const antesEstado = s.state, antesPreco = s.price, estado = info.state;
  if (estado !== antesEstado) {
    if (antesEstado != null && !SOLD.has(antesEstado) && antesEstado !== "removido") {
      if (SOLD.has(estado)) evs.push(["vendido", "O anúncio foi vendido."]);
      else if (estado === "removido") evs.push(["removido", "O anúncio foi removido."]);
    }
    s.state = estado;
  }
  if (estado === "removido") return { estado: s, eventos: evs };
  const preco = info.price;
  if (preco != null) {
    if (s.first_price == null) s.first_price = preco;
    s.prev_price = antesPreco ?? preco;
    if (antesPreco == null || preco !== antesPreco) {
      s.history = [...(s.history || []), [ts, preco]].slice(-KEEP_HISTORY);
      if (antesPreco != null && estado === "published") evs.push([preco < antesPreco ? "queda" : "alta", `Preço de ${brl(antesPreco)} para ${brl(preco)}.`]);
    }
    s.price = preco;
    if (alvo != null && estado === "published") {
      if (preco <= Number(alvo) && !s.alvo_notificado) { s.alvo_notificado = true; evs.push(["alvo", `Chegou a ${brl(preco)} (alvo: ${brl(Number(alvo))}).`]); }
      else if (preco > Number(alvo)) s.alvo_notificado = false;
    }
  }
  return { estado: s, eventos: evs };
}
