// Edge Function "wa-promo"
// 1) Webhook WasenderAPI : quand un client répond, on lui envoie le code promo (une seule fois),
//    ou on l'enregistre comme désinscrit s'il répond STOP.
// 2) API pour la page d'envoi (authentifiée par la clé WasenderAPI elle-même) :
//    enregistrer les destinataires d'une campagne, lire/modifier la réponse auto, lire les désinscrits.
//
// Secrets à définir dans Supabase > Edge Functions > Secrets :
//   WASENDER_API_KEY         clé API de la session WasenderAPI
//   WASENDER_WEBHOOK_SECRET  "Webhook Secret" affiché sur la page Webhook de WasenderAPI
import { createClient } from "jsr:@supabase/supabase-js@2";

const API_KEY = Deno.env.get("WASENDER_API_KEY") ?? "";
const WEBHOOK_SECRET = Deno.env.get("WASENDER_WEBHOOK_SECRET") ?? "";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-api-key, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// Comparaison à temps constant pour les secrets
function same(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const STOP_RE = /^\s*(stop|arr[eê]t(er)?|d[ée]sabonner|unsubscribe|ne plus recevoir)\b/i;
const normPhone = (p: string) => {
  const d = String(p ?? "").replace(/\D/g, "");
  return d ? "+" + d : "";
};

// Lit toute une colonne par pages de 1000 (limite par défaut de Supabase)
async function allPhones(table: string) {
  const out: string[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select("phone").order("phone").range(from, from + 999);
    if (error) throw error;
    out.push(...(data ?? []).map((r) => r.phone));
    if (!data || data.length < 1000) return out;
  }
}

// Envoi avec nouvel essai si WasenderAPI demande d'attendre (429, ex. « 1 message toutes les 5 s »)
async function sendText(to: string, text: string) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch("https://www.wasenderapi.com/api/send-message", {
      method: "POST",
      headers: { Authorization: "Bearer " + API_KEY, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ to, text }),
    });
    if (res.ok) return;
    const body = await res.text();
    if (res.status !== 429 || attempt >= 6) throw new Error(`WasenderAPI ${res.status}: ${body}`);
    let wait = 6;
    try { wait = Math.max(Number(JSON.parse(body).retry_after) || 0, 5) + 1; } catch {}
    await new Promise((r) => setTimeout(r, (wait + Math.random() * 4) * 1000));
  }
}

async function handleWebhook(payload: any) {
  const event = String(payload?.event ?? "");
  if (event !== "messages.received" && event !== "messages-personal.received") return "ignored-event";

  let msgs = payload?.data?.messages;
  if (!msgs) return "no-message";
  if (!Array.isArray(msgs)) msgs = [msgs];

  for (const m of msgs) {
    const key = m?.key ?? {};
    if (key.fromMe) continue;
    if (String(key.remoteJid ?? "").endsWith("@g.us")) continue; // groupes
    const phone = normPhone(key.cleanedSenderPn ?? String(key.senderPn ?? key.remoteJid ?? "").split("@")[0]);
    if (!phone) continue;
    const text = String(m?.messageBody ?? m?.message?.conversation ?? "").trim();

    const { data: cfg } = await db.from("wa_config").select("*").eq("id", 1).single();
    if (!cfg?.active) continue;

    // Désinscription
    if (STOP_RE.test(text)) {
      const { data: already } = await db.from("wa_optouts").select("phone").eq("phone", phone).maybeSingle();
      if (!already) {
        await db.from("wa_optouts").insert({ phone });
        if (cfg.stop_reply_text) await sendText(phone, cfg.stop_reply_text);
      }
      continue;
    }

    // Seulement les numéros contactés par une campagne, et une seule fois (mise à jour atomique)
    if (!cfg.reply_text) continue;
    const { data: claimed } = await db
      .from("wa_recipients")
      .update({ replied_at: new Date().toISOString(), promo_sent_at: new Date().toISOString() })
      .eq("phone", phone)
      .is("promo_sent_at", null)
      .select("phone");
    if (!claimed?.length) continue; // pas dans une campagne, ou code déjà envoyé

    const { data: out } = await db.from("wa_optouts").select("phone").eq("phone", phone).maybeSingle();
    if (out) continue;

    // Petit délai humain avant de répondre
    await new Promise((r) => setTimeout(r, 3000 + Math.random() * 7000));
    try {
      await sendText(phone, cfg.reply_text);
    } catch (e) {
      // échec : on libère pour qu'une prochaine réponse du client réessaie
      await db.from("wa_recipients").update({ promo_sent_at: null }).eq("phone", phone);
      throw e;
    }
  }
  return "ok";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (!API_KEY) return json({ error: "Secret WASENDER_API_KEY manquant" }, 500);

  // ---- Webhook WasenderAPI ----
  const sig = req.headers.get("x-webhook-signature");
  if (sig !== null) {
    if (!same(sig, WEBHOOK_SECRET)) return json({ error: "Invalid signature" }, 401);
    const payload = await req.json().catch(() => null);
    // Répondre vite à WasenderAPI, traiter en arrière-plan
    const work = handleWebhook(payload).catch((e) => console.error("webhook", e));
    // @ts-ignore EdgeRuntime existe sur Supabase
    if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(work);
    else await work;
    return json({ received: true });
  }

  // ---- API pour la page d'envoi : authentifiée par la clé WasenderAPI ----
  if (!same(req.headers.get("x-api-key") ?? "", API_KEY)) return json({ error: "Clé API refusée" }, 401);

  const action = new URL(req.url).searchParams.get("action") ?? "";

  if (req.method === "GET" && action === "status") {
    const [{ data: cfg }, optouts, contacted, sent] = await Promise.all([
      db.from("wa_config").select("reply_text, stop_reply_text, active").eq("id", 1).single(),
      allPhones("wa_optouts"),
      allPhones("wa_recipients"),
      db.from("wa_recipients").select("phone", { count: "exact", head: true }).not("promo_sent_at", "is", null),
    ]);
    if (!cfg) return json({ error: "Tables absentes : exécutez supabase/sql/wa_promo.sql" }, 500);
    return json({
      config: cfg,
      optouts,
      recipients: contacted.length,
      contacted,
      promoSent: sent.count ?? 0,
    });
  }

  if (req.method === "POST" && action === "config") {
    const b = await req.json().catch(() => ({}));
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof b.reply_text === "string") patch.reply_text = b.reply_text.slice(0, 2000);
    if (typeof b.stop_reply_text === "string") patch.stop_reply_text = b.stop_reply_text.slice(0, 1000);
    if (typeof b.active === "boolean") patch.active = b.active;
    const { error } = await db.from("wa_config").update(patch).eq("id", 1);
    return error ? json({ error: error.message }, 500) : json({ ok: true });
  }

  if (req.method === "POST" && action === "recipients") {
    const b = await req.json().catch(() => ({}));
    const phones = [...new Set((b.phones ?? []).map(normPhone).filter(Boolean))].slice(0, 5000);
    if (!phones.length) return json({ ok: true, added: 0 });
    const rows = phones.map((phone) => ({ phone, campaign: String(b.campaign ?? "").slice(0, 200) || null }));
    // ignoreDuplicates : un client qui a déjà reçu son code ne le reçoit pas une 2e fois
    const { error } = await db.from("wa_recipients").upsert(rows, { onConflict: "phone", ignoreDuplicates: true });
    return error ? json({ error: error.message }, 500) : json({ ok: true, added: phones.length });
  }

  return json({ error: "Action inconnue" }, 404);
});
