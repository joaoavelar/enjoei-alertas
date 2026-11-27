// Robô do Alertas Enjoei (Supabase Edge Function).
// - Agendador do banco (pg_cron) chama a cada 15 min com o cabeçalho x-robo-token: verifica quem está devido.
// - O app chama com o login do usuário ("verificar agora"): verifica na hora só os alertas dessa pessoa.
// - GET ?acao=vapid devolve a chave pública das notificações push.
import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import webpush from "npm:web-push@3.6.7";
import * as n from "./nucleo.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const APP_URL = Deno.env.get("APP_URL") ?? "https://joaoavelar.github.io/enjoei-alertas/";
const INTERVALO_H = 3;        // verificação automática de cada alerta / anúncio acompanhado
const PEDIDO_SEG = 20;        // intervalo mínimo entre pedidos "verificar agora" de uma pessoa
const MAX_GRUPOS = 25;        // consultas por execução (o resto fica para a próxima)
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const resp = (corpo: unknown, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function q<T = any>(p: PromiseLike<{ data: T; error: any }>): Promise<T> {
  const { data, error } = await p;
  if (error) throw new Error(error.message);
  return data;
}
const estado = async (chave: string) => (await q(db.from("worker_state").select("valor").eq("chave", chave).maybeSingle()))?.valor ?? null;
const guardar = (chave: string, valor: unknown) => q(db.from("worker_state").upsert({ chave, valor }));

async function chavesVapid(): Promise<{ publicKey: string; privateKey: string }> {
  let v = await estado("vapid");
  if (!v) { v = webpush.generateVAPIDKeys(); await guardar("vapid", v); }
  return v;
}

/** Executa tarefas com no máximo `limite` em paralelo. */
async function emParalelo<T>(itens: T[], limite: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, async () => { while (i < itens.length) await fn(itens[i++]); }));
}
const lotes = <T>(xs: T[], n_: number) => Array.from({ length: Math.ceil(xs.length / n_) }, (_, i) => xs.slice(i * n_, i * n_ + n_));

// ---------- alertas ----------
async function verificarAlertas(agora: Date, usuario: string | null, settings: Map<string, any>, eventos: any[], log: string[]) {
  let qa = db.from("alerts").select("*").eq("ativo", true);
  let qr = db.from("alert_results").select("alert_id,sig,seen_ids,verificado_em");
  let qd = db.from("discarded").select("user_id,product_id");
  if (usuario) { qa = qa.eq("user_id", usuario); qr = qr.eq("user_id", usuario); qd = qd.eq("user_id", usuario); }
  const [alertas, results, descartados] = await Promise.all([q<any[]>(qa), q<any[]>(qr), q<any[]>(qd)]);
  const res = new Map(results.map((r) => [r.alert_id, r]));
  const desc = new Map<string, Set<string>>();
  for (const d of descartados) (desc.get(d.user_id) ?? desc.set(d.user_id, new Set()).get(d.user_id)!).add(d.product_id);

  const devidos: any[] = [];
  for (const a of alertas) {
    const r = res.get(a.id), sig = await n.assinatura(a);
    a._sig = sig;
    if (!r || r.sig !== sig) { a._prio = 0; devidos.push(a); continue; }
    const idade = (agora.getTime() - new Date(r.verificado_em).getTime()) / 1000;
    const pedido = settings.get(a.user_id)?.pedido_verificacao;
    const pediu = pedido && new Date(pedido) > new Date(r.verificado_em);
    if (idade >= INTERVALO_H * 3600 || (usuario && idade >= PEDIDO_SEG) || (pediu && idade >= 60)) { a._prio = 1; devidos.push(a); }
  }
  const grupos = new Map<string, any[]>();
  for (const a of devidos.sort((x, y) => x._prio - y._prio)) (grupos.get(n.chaveBusca(a)) ?? grupos.set(n.chaveBusca(a), []).get(n.chaveBusca(a))!).push(a);
  const lista = [...grupos.values()].slice(0, MAX_GRUPOS);
  log.push(`alertas: ${alertas.length} ativos, ${devidos.length} devidos, ${lista.length} consultas`);

  const linhas: any[] = [], falhas: any[] = [], idadesNovas = new Map<string, n.Idade>();
  await emParalelo(lista, 3, async (grupo) => {
    try {
      const brutos = await n.buscarGrupo(grupo[0]);
      const casados = brutos.filter((p) => grupo.some((a) => n.casa(a, p)));
      const idades = new Map<string, n.Idade>();
      for (const lote of lotes(casados.map((p) => p.id), 300)) {
        for (const r of await q<any[]>(db.from("idades").select("product_id,desde,min,max").in("product_id", lote))) idades.set(r.product_id, r);
      }
      await n.aplicarIdades(grupo[0], casados, idades, idadesNovas, agora);
      for (const a of grupo) {
        const itens = casados.filter((p) => n.casa(a, p) && !desc.get(a.user_id)?.has(p.id)).sort(n.porPreco);
        const ids = itens.map((p) => p.id), ant = res.get(a.id);
        const primeira = !ant || ant.sig !== a._sig;
        const conhecidos = new Set<string>(primeira ? [] : (ant.seen_ids || []));
        const novos = primeira ? [] : ids.filter((i) => !conhecidos.has(i));
        linhas.push({ alert_id: a.id, user_id: a.user_id, items: itens, new_ids: novos, primeira_execucao: primeira, erro: null, sig: a._sig,
          seen_ids: [...new Set([...ids, ...conhecidos])].slice(0, n.KEEP_SEEN), verificado_em: agora.toISOString() });
        for (const p of itens.filter((p) => novos.includes(p.id))) {
          eventos.push({ user_id: a.user_id, tipo: "novo", product_id: p.id, titulo: p.title, path: p.path, photo: p.photo, quando: agora.toISOString(),
            detalhe: `Novo em “${a.nome}”` + (p.price != null ? `: ${n.brl(p.price)}` : "") });
        }
        log.push(`  [${a.nome}] ${itens.length} anúncios, ${novos.length} novos${primeira ? " (primeira busca)" : ""}`);
      }
    } catch (e: any) {
      log.push(`  ERRO em "${grupo[0].nome}": ${e.message}`);
      for (const a of grupo) falhas.push({ alert_id: a.id, user_id: a.user_id, erro: String(e.message).slice(0, 200), verificado_em: agora.toISOString() });
    }
  });
  if (linhas.length) await q(db.from("alert_results").upsert(linhas, { onConflict: "alert_id" }));
  if (falhas.length) await q(db.from("alert_results").upsert(falhas, { onConflict: "alert_id" }));
  if (idadesNovas.size) {
    for (const lote of lotes([...idadesNovas].map(([product_id, r]) => ({ product_id, ...r })), 500)) await q(db.from("idades").upsert(lote, { onConflict: "product_id" }));
  }
}

// ---------- anúncios acompanhados ----------
async function verificarAcompanhados(agora: Date, usuario: string | null, settings: Map<string, any>, eventos: any[], log: string[]) {
  let qw = db.from("watch").select("user_id,product_id,alvo,estado,path,title,photo");
  if (usuario) qw = qw.eq("user_id", usuario);
  const linhas = await q<any[]>(qw);
  const devidos = linhas.filter((w) => {
    const chk = w.estado?.checked;
    if (!chk) return true;
    const idade = (agora.getTime() - new Date(chk).getTime()) / 1000;
    const pedido = settings.get(w.user_id)?.pedido_verificacao;
    return idade >= INTERVALO_H * 3600 || (usuario && idade >= PEDIDO_SEG) || (pedido && new Date(pedido) > new Date(chk) && idade >= 60);
  });
  const ids = [...new Set(devidos.map((w) => w.product_id))], infos = new Map<string, any>();
  await emParalelo(ids, 4, async (id) => { infos.set(id, await n.infoProduto(id)); });
  log.push(`acompanhados: ${linhas.length}, verificados ${devidos.length} (${ids.length} anúncios)`);
  const ts = agora.toISOString();
  for (const w of devidos) {
    const { estado: est, eventos: evs } = n.novoEstado(w.estado, infos.get(w.product_id) ?? null, w.alvo, ts);
    await q(db.from("watch").update({ estado: est }).eq("user_id", w.user_id).eq("product_id", w.product_id));
    for (const [tipo, detalhe] of evs) {
      eventos.push({ user_id: w.user_id, tipo, product_id: w.product_id, titulo: est.title || w.title, path: est.path || w.path, photo: est.photo || w.photo, detalhe, quando: ts });
    }
  }
}

// ---------- avisos ----------
const NOMES: Record<string, [string, string]> = { novo: ["novo", "novos"], alvo: ["no preço-alvo", "no preço-alvo"], queda: ["queda de preço", "quedas de preço"],
  vendido: ["vendido", "vendidos"], removido: ["removido", "removidos"], alta: ["preço subiu", "preços subiram"] };
function resumo(evs: any[]) {
  const c: Record<string, number> = {};
  for (const e of evs) c[e.tipo] = (c[e.tipo] || 0) + 1;
  return "Enjoei: " + ["novo", "alvo", "queda", "vendido", "removido", "alta"].filter((t) => c[t]).map((t) => `${c[t]} ${NOMES[t][c[t] === 1 ? 0 : 1]}`).join(", ");
}
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
function emailHtml(evs: any[]) {
  const secoes = [["alvo", "Chegou no preço que você queria"], ["queda", "Preço caiu"], ["novo", "Anúncios novos"], ["vendido", "Vendidos"], ["removido", "Removidos"], ["alta", "Preço subiu"]]
    .map(([tipo, titulo]) => {
      const lst = evs.filter((e) => e.tipo === tipo);
      if (!lst.length) return "";
      const linhas = lst.map((e) => `<tr><td style="padding:10px 0;border-bottom:1px solid #eee;width:76px"><a href="${n.SITE}/p/${esc(e.path)}"><img src="https://photos.enjoei.com.br/public/300x300/${esc(e.photo)}" width="68" height="68" style="border-radius:8px;object-fit:cover;display:block" alt=""></a></td>` +
        `<td style="padding:10px 0 10px 10px;border-bottom:1px solid #eee;font:14px/1.35 Arial,sans-serif"><a href="${n.SITE}/p/${esc(e.path)}" style="color:#222;text-decoration:none"><b>${esc(e.titulo)}</b></a><br><span style="color:#666">${esc(e.detalhe)}</span></td></tr>`).join("");
      return `<h2 style="font:700 16px Arial,sans-serif;margin:24px 0 4px;color:#e6007e">${titulo} (${lst.length})</h2><table width="100%" cellspacing="0" cellpadding="0">${linhas}</table>`;
    }).join("");
  return `<div style="max-width:560px;margin:auto;padding:16px;background:#fff"><div style="font:700 20px Arial,sans-serif">Alertas Enjoei</div>${secoes}` +
    `<p style="margin:24px 0 0"><a href="${APP_URL}#inicio" style="background:#e6007e;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font:700 14px Arial,sans-serif">Abrir o app</a></p>` +
    `<p style="font:12px Arial,sans-serif;color:#888;margin-top:24px">Para parar de receber, desative o e-mail em Ajustes no app.</p></div>`;
}
async function enviarEmail(para: string, evs: any[]) {
  const chave = Deno.env.get("BREVO_API_KEY"), remetente = Deno.env.get("EMAIL_FROM");
  if (!chave || !remetente) return false;
  const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": chave, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ sender: { email: remetente, name: Deno.env.get("EMAIL_FROM_NAME") || "Alertas Enjoei" }, to: [{ email: para }], subject: resumo(evs), htmlContent: emailHtml(evs),
      textContent: evs.map((e) => `- ${e.titulo}: ${e.detalhe}  ${n.SITE}/p/${e.path}`).join("\n") + `\n\n${APP_URL}` }) });
  if (!r.ok) console.log("e-mail falhou", r.status, (await r.text()).slice(0, 200));
  return r.ok;
}
async function enviarPush(subs: any[], evs: any[], v: { publicKey: string; privateKey: string }) {
  let ok = 0;
  const corpo = evs.slice(0, 3).map((e) => e.titulo).join("; ") + (evs.length > 3 ? "…" : "");
  const dados = JSON.stringify({ title: resumo(evs), body: corpo, url: APP_URL + "#inicio", tag: "enjoei-novidades" });
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, dados,
        { vapidDetails: { subject: Deno.env.get("EMAIL_FROM") ? "mailto:" + Deno.env.get("EMAIL_FROM") : APP_URL, publicKey: v.publicKey, privateKey: v.privateKey }, TTL: 86400 });
      ok++;
    } catch (e: any) {
      if (e.statusCode === 404 || e.statusCode === 410) await q(db.from("push_subs").delete().eq("id", s.id));   // inscrição vencida
      else console.log("push falhou", e.statusCode, String(e.body || e.message).slice(0, 150));
    }
  }
  return ok;
}
async function avisar(agora: Date, usuario: string | null, settings: Map<string, any>, log: string[]) {
  let qe = db.from("events").select("id,user_id,tipo,titulo,detalhe,path,photo").eq("notificado", false).gte("quando", new Date(agora.getTime() - 2 * 86400000).toISOString()).order("quando", { ascending: false });
  if (usuario) qe = qe.eq("user_id", usuario);
  const pend = await q<any[]>(qe);
  if (!pend.length) { log.push("avisos: nada pendente"); return; }
  const porUser = new Map<string, any[]>();
  for (const e of pend) (porUser.get(e.user_id) ?? porUser.set(e.user_id, []).get(e.user_id)!).push(e);
  const emails = Deno.env.get("BREVO_API_KEY") ? new Map((await q<any[]>(db.rpc("robo_emails"))).map((r) => [r.user_id, r.email])) : new Map();
  const subs = await q<any[]>(db.from("push_subs").select("id,user_id,endpoint,p256dh,auth").in("user_id", [...porUser.keys()]));
  const v = await chavesVapid();
  for (const [u, evs] of porUser) {
    const st = settings.get(u) || {}, imp = evs.filter((e) => e.tipo !== "alta").length ? evs.filter((e) => e.tipo !== "alta") : evs;
    const nPush = st.avisar_push !== false ? await enviarPush(subs.filter((s) => s.user_id === u), imp, v) : 0;
    const mail = st.avisar_email !== false && emails.has(u) ? await enviarEmail(emails.get(u), imp) : false;
    log.push(`avisos: ${evs.length} novidades → push em ${nPush} aparelho(s), e-mail ${mail ? "enviado" : "não"}`);
  }
  for (const lote of lotes(pend.map((e) => e.id), 200)) await q(db.from("events").update({ notificado: true }).in("id", lote));
}

// ---------- execução ----------
async function executar(usuario: string | null) {
  const agora = new Date(), log: string[] = [], eventos: any[] = [];
  let qs = db.from("settings").select("*");
  if (usuario) qs = qs.eq("user_id", usuario);
  const settings = new Map((await q<any[]>(qs)).map((s) => [s.user_id, s]));
  await verificarAlertas(agora, usuario, settings, eventos, log);
  await verificarAcompanhados(agora, usuario, settings, eventos, log);
  if (eventos.length) await q(db.from("events").insert(eventos));
  log.push(`novidades criadas: ${eventos.length}`);
  await avisar(agora, usuario, settings, log);
  if (!usuario) {
    await q(db.from("events").delete().lt("quando", new Date(agora.getTime() - 60 * 86400000).toISOString()));
    await q(db.from("item_vistos").delete().lt("criado_em", new Date(agora.getTime() - 120 * 86400000).toISOString()));
    await q(db.from("idades").delete().lt("desde", new Date(agora.getTime() - 180 * 86400000).toISOString()));
    await guardar("ultima_execucao", agora.toISOString());
  }
  return log;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const url = new URL(req.url);
    if (req.method === "GET" && url.searchParams.get("acao") === "vapid") return resp({ publicKey: (await chavesVapid()).publicKey });
    if (req.method !== "POST") return resp({ erro: "método não permitido" }, 405);

    // quem está chamando: o agendador (token) ou uma pessoa logada (JWT)
    let usuario: string | null = null;
    const token = req.headers.get("x-robo-token");
    if (token) {
      if (token !== (await estado("robo_token"))) return resp({ erro: "não autorizado" }, 401);
    } else {
      const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data, error } = await db.auth.getUser(jwt);
      if (error || !data?.user) return resp({ erro: "Entre no app de novo." }, 401);
      usuario = data.user.id;
      const st = await q<any>(db.from("settings").select("pedido_verificacao").eq("user_id", usuario).maybeSingle());
      const ult = st?.pedido_verificacao ? new Date(st.pedido_verificacao).getTime() : 0;
      if (Date.now() - ult < PEDIDO_SEG * 1000) return resp({ erro: "Aguarde alguns segundos antes de pedir de novo." }, 429);
      await q(db.from("settings").update({ pedido_verificacao: new Date().toISOString() }).eq("user_id", usuario));
    }
    if (!(await q<boolean>(db.rpc("robo_lock", { segundos: 140 })))) {
      return resp({ erro: "Já existe uma busca em andamento. Tente em 1 minuto." }, 409);
    }
    try {
      const log = await executar(usuario);
      console.log((usuario ? `[usuário ${usuario.slice(0, 8)}] ` : "[agendado] ") + log.join(" | "));
      return resp({ ok: true, log });
    } finally {
      await db.rpc("robo_unlock");
    }
  } catch (e: any) {
    console.log("ERRO", e?.message);
    return resp({ erro: String(e?.message || e) }, 500);
  }
});
