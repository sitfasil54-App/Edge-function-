// Sitfasil · Edge Function "ktsa" : livrezon otomatik ak Kerry Topup (KTSA)
// Sekrè yo (KTSA_KEY, KTSA_SECRET) rete nan Supabase Secrets, jamè nan HTML.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const KB = "https://nzbnlecbtvbnulkknqbi.supabase.co/functions/v1";
const KH = {
  "X-API-Key": Deno.env.get("KTSA_KEY") || "",
  "X-API-Secret": Deno.env.get("KTSA_SECRET") || "",
  "Content-Type": "application/json",
};
const sb = createClient(
  Deno.env.get("SUPABASE_URL") || "",
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "",
);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
};

function out(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({ "Content-Type": "application/json" }, CORS),
  });
}

async function kcall(path, method, body) {
  const r = await fetch(KB + path, {
    method: method,
    headers: KH,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  let j = null;
  try { j = await r.json(); } catch (_) {}
  return { ok: r.ok, status: r.status, j: j || {} };
}

async function catalog() {
  const r = await kcall("/kerry-catalog", "GET");
  return r.ok && Array.isArray(r.j.catalog) ? r.j.catalog : [];
}

// ---- aksyon 1: mèt sit la wè katalòg Kerry Topup (pri koutan li) ----
async function doCatalog(req) {
  const jwt = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  const u = await sb.auth.getUser(jwt);
  if (u.error || !u.data || !u.data.user) return out({ error: "Konekte dabò" }, 401);
  const s = await sb.from("sites").select("id").eq("owner_id", u.data.user.id).limit(1);
  if (!s.data || !s.data.length) return out({ error: "Ou pa gen sit" }, 403);
  return out({ catalog: await catalog() });
}

// ---- aksyon 2: livrezon yon kòmand (kliyan an ak token li) ----
async function fail(order, msg, shown) {
  await sb.rpc("ktsa_finish", { p_order: order, p_state: "failed", p_pin: null, p_msg: msg });
  return out({ ok: false, status: "rejected", error: shown || msg });
}

async function doDeliver(body) {
  const token = String(body.token || ""), oid = String(body.order_id || "");
  const ses = await sb.from("customer_sessions").select("customer_id")
    .eq("token", token).gt("expires_at", new Date().toISOString()).maybeSingle();
  if (!ses.data) return out({ error: "Konekte anvan" }, 401);
  const q = await sb.from("orders")
    .select("id,customer_id,status,paid_with,delivery_state,uid_value,qty,products(ktsa_product_id,needs_uid)")
    .eq("id", oid).eq("customer_id", ses.data.customer_id).maybeSingle();
  const o = q.data;
  if (!o) return out({ error: "Kòmand lan pa jwenn" }, 404);
  const pr = o.products || {};
  if (!pr.ktsa_product_id || o.paid_with !== "wallet" || o.status !== "pending" || o.delivery_state) {
    return out({ ok: true, skipped: true });
  }
  const item = (await catalog()).find((x) => x.product_id === pr.ktsa_product_id);
  if (!item) return await fail(oid, "Pwodwi pa disponib", "Pwodwi sa a pa disponib kounya. Ou ranbouse.");
  if (pr.needs_uid) {
    const v = await kcall("/kerry-verify-player", "POST", { product_id: item.product_id, player_id: o.uid_value, server_id: null });
    if (v.ok && v.j.valid === false) return await fail(oid, "ID pa valid", "ID a pa valid. Ou ranbouse.");
  }
  const c = await sb.rpc("ktsa_claim", { p_order: oid, p_customer: o.customer_id, p_cost: Math.round(item.price) });
  if (c.error) return await fail(oid, "Pa ka livre", "Livrezon an pa posib kounya. Ou ranbouse.");
  let r;
  try {
    r = await kcall("/kerry-order", "POST", { product_id: item.product_id, player_id: o.uid_value || null, server_id: null });
  } catch (_) {
    // rezilta pa konnen: pa ranbouse, mèt la verifye
    await sb.rpc("ktsa_finish", { p_order: oid, p_state: "manual", p_pin: null, p_msg: "Verifikasyon" });
    return out({ ok: true, status: "pending" });
  }
  if (!r.ok) return await fail(oid, "Livrezon echwe", "Livrezon echwe. Ou ranbouse.");
  if (r.j.status === "terminee") {
    await sb.rpc("ktsa_finish", { p_order: oid, p_state: "delivered", p_pin: r.j.pin_code || null, p_msg: r.j.order_no || "" });
    return out({ ok: true, status: "done", pin: r.j.pin_code || null });
  }
  await sb.rpc("ktsa_finish", { p_order: oid, p_state: "manual", p_pin: null, p_msg: r.j.order_no || "en_cours" });
  return out({ ok: true, status: "pending" });
}

// ---- aksyon 3: verifye ID jwè a (kliyan konekte sèlman) ----
async function doVerify(body) {
  const token = String(body.token || "");
  const ses = await sb.from("customer_sessions").select("customer_id")
    .eq("token", token).gt("expires_at", new Date().toISOString()).maybeSingle();
  if (!ses.data) return out({ error: "Konekte anvan" }, 401);
  const c = await sb.from("customers").select("site_id").eq("id", ses.data.customer_id).maybeSingle();
  const p = await sb.from("products").select("site_id,ktsa_product_id")
    .eq("id", String(body.product_id || "")).maybeSingle();
  if (!c.data || !p.data || p.data.site_id !== c.data.site_id || !p.data.ktsa_product_id) {
    return out({ valid: null });
  }
  const v = await kcall("/kerry-verify-player", "POST", {
    product_id: p.data.ktsa_product_id,
    player_id: String(body.player_id || "").slice(0, 60),
    server_id: null,
  });
  if (!v.ok) return out({ valid: null });
  return out({ valid: v.j.valid === true, name: v.j.name || v.j.player_name || null });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const body = await req.json();
    if (body.action === "catalog") return await doCatalog(req);
    if (body.action === "deliver") return await doDeliver(body);
    if (body.action === "verify") return await doVerify(body);
    return out({ error: "Aksyon pa bon" }, 400);
  } catch (e) {
    return out({ error: "Erè sèvè" }, 500);
  }
});
