// @ts-nocheck
// ============================================================================
// KIOSNET - Supabase Edge Function: mp-subscription
// ============================================================================
// Maneja de forma segura desde servidor:
//   1. action: "create_preference" -> Calcula precios desde DB y crea preferencia en Mercado Pago
//   2. action: "verify_payment"    -> Verifica pago aprobado en Mercado Pago y activa el Tenant
//
// Variables de entorno requeridas en Supabase Secrets:
//   - MP_ACCESS_TOKEN       (Access Token de producción de tu cuenta Mercado Pago)
//   - SUPABASE_URL          (inyectada automáticamente por Supabase)
//   - SUPABASE_ANON_KEY     (inyectada automáticamente por Supabase)
//   - SUPABASE_SERVICE_ROLE_KEY (inyectada automáticamente por Supabase)
// ============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  // Preflight CORS
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const mpToken = Deno.env.get('MP_ACCESS_TOKEN');
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    if (!mpToken) {
      return jsonResponse({ error: 'MP_ACCESS_TOKEN no configurado en Supabase Secrets.' }, 500);
    }
    if (!supabaseUrl || !supabaseAnonKey || !supabaseServiceRoleKey) {
      return jsonResponse({ error: 'Variables de entorno de Supabase incompletas.' }, 500);
    }

    // 1. Verificar JWT del usuario autenticado
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return jsonResponse({ error: 'Falta encabezado Authorization.' }, 401);
    }

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: authData, error: authError } = await userClient.auth.getUser();
    if (authError || !authData?.user) {
      return jsonResponse({ error: 'Sesión inválida o expirada.' }, 401);
    }

    const authUser = authData.user;

    // Cliente administrativo (service_role) solo para leer/actualizar Tenant de forma segura
    const adminClient = createClient(supabaseUrl, supabaseServiceRoleKey);

    // 2. Obtener perfil y tenantId real desde DB (nunca confiar en tenantId del body)
    const { data: dbUser, error: userErr } = await adminClient
      .from('User')
      .select('id, email, name, role, tenantId')
      .eq('id', authUser.id)
      .single();

    if (userErr || !dbUser?.tenantId) {
      return jsonResponse({ error: 'Perfil de usuario o comercio no encontrado.' }, 404);
    }

    const tenantId: string = dbUser.tenantId;

    const { data: tenant, error: tenantErr } = await adminClient
      .from('Tenant')
      .select('id, plan, subActive, subExpiresAt, paymentNotification')
      .eq('id', tenantId)
      .single();

    if (tenantErr || !tenant) {
      return jsonResponse({ error: 'Comercio no encontrado.' }, 404);
    }

    const body = await req.json();
    const action = body?.action;

    // ========================================================================
    // ACCIÓN 1: CREAR PREFERENCIA DE PAGO EN MERCADO PAGO
    // ========================================================================
    if (action === 'create_preference') {
      const requestedPlan = body?.plan === 'PRO' ? 'PRO' : 'STANDARD';
      const allowedMonths = [1, 3, 6, 12];
      const requestedMonths = allowedMonths.includes(Number(body?.months)) ? Number(body.months) : 1;
      const origin = typeof body?.origin === 'string' && body.origin.startsWith('http')
        ? body.origin.replace(/\/$/, '')
        : 'https://kiosnet.vercel.app';

      // Obtener precios oficiales desde SystemConfig en DB
      const { data: configRows } = await adminClient
        .from('SystemConfig')
        .select('key, value')
        .in('key', ['price_standard', 'price_pro']);

      let priceStandard = 12320;
      let pricePro = 15730;
      for (const cfg of configRows || []) {
        const val = Number(cfg.value);
        if (cfg.key === 'price_standard' && Number.isFinite(val) && val > 0) priceStandard = val;
        if (cfg.key === 'price_pro' && Number.isFinite(val) && val > 0) pricePro = val;
      }

      const now = new Date();
      const isCurrentActive = Boolean(
        tenant.subActive && tenant.subExpiresAt && new Date(tenant.subExpiresAt) > now
      );
      const isUpgradeMode = isCurrentActive && tenant.plan === 'STANDARD' && requestedPlan === 'PRO';
      const remainingDays = isCurrentActive && tenant.subExpiresAt
        ? Math.max(1, Math.ceil((new Date(tenant.subExpiresAt).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)))
        : 0;

      const unitPrice = requestedPlan === 'PRO' ? pricePro : priceStandard;
      const billedMonths = requestedMonths === 12 ? 10 : requestedMonths; // Promo: 12 meses pagas 10
      const finalPrice = isUpgradeMode
        ? Math.max(150, Math.round(remainingDays * ((pricePro - priceStandard) / 30)))
        : unitPrice * billedMonths;

      const title = isUpgradeMode
        ? `Upgrade KIOSNET Pro (${remainingDays} Días restantes)`
        : requestedPlan === 'PRO'
          ? `Suscripción KIOSNET Pro (${requestedMonths} Mes${requestedMonths > 1 ? 'es' : ''})`
          : `Suscripción KIOSNET Estándar (${requestedMonths} Mes${requestedMonths > 1 ? 'es' : ''})`;

      const planId = requestedPlan === 'PRO' ? 'kiosnet_subscription_pro' : 'kiosnet_subscription_standard';
      const externalRef = isUpgradeMode
        ? `sub_PRO_${tenantId}_upgrade_${remainingDays}`
        : `sub_${requestedPlan}_${tenantId}_${requestedMonths}`;

      const mpRes = await fetch('https://api.mercadopago.com/checkout/preferences', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${mpToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          items: [
            {
              id: planId,
              title,
              quantity: 1,
              unit_price: finalPrice,
              currency_id: 'ARS',
            },
          ],
          back_urls: {
            success: `${origin}/dashboard?sub=success&plan=${requestedPlan}&months=${isUpgradeMode ? 0 : requestedMonths}`,
            failure: `${origin}/dashboard?sub=failure`,
            pending: `${origin}/dashboard?sub=pending`,
          },
          auto_return: 'approved',
          external_reference: externalRef,
        }),
      });

      const mpData = await mpRes.json();
      if (!mpRes.ok || !mpData?.init_point) {
        console.error('Mercado Pago preference error:', mpData);
        return jsonResponse({ error: 'No se pudo generar la preferencia en Mercado Pago.' }, 502);
      }

      return jsonResponse({
        success: true,
        init_point: mpData.init_point,
        external_reference: externalRef,
        amount: finalPrice,
        isUpgradeMode,
      });
    }

    // ========================================================================
    // ACCIÓN 2: VERIFICAR PAGO APROBADO EN MERCADO PAGO Y ACTIVAR SUSCRIPCIÓN
    // ========================================================================
    if (action === 'verify_payment') {
      const requestedPlan = body?.plan === 'PRO' ? 'PRO' : 'STANDARD';
      const requestedMonths = Number(body?.months) || 1;
      const paymentId = body?.paymentId ? String(body.paymentId).trim() : null;
      const sessionStartMs = Number(body?.sessionStartMs) || (Date.now() - 24 * 60 * 60 * 1000);

      let approvedPayment: any = null;

      // Estrategia 1: Consulta directa por payment_id (cuando vuelve por redirect)
      if (paymentId && /^\d+$/.test(paymentId)) {
        const pRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
          headers: { Authorization: `Bearer ${mpToken}` },
        });
        if (pRes.ok) {
          const pInfo = await pRes.json();
          const extRef = String(pInfo?.external_reference || '');
          // Validar estrictamente que esté aprobado y pertenezca a ESTE tenantId
          if (pInfo?.status === 'approved' && extRef.startsWith('sub_') && extRef.includes(`_${tenantId}_`)) {
            approvedPayment = pInfo;
          }
        }
      }

      // Estrategia 2: Búsqueda por external_reference del tenant autenticado
      if (!approvedPayment) {
        const now = new Date();
        const isCurrentActive = Boolean(
          tenant.subActive && tenant.subExpiresAt && new Date(tenant.subExpiresAt) > now
        );
        const remainingDays = isCurrentActive && tenant.subExpiresAt
          ? Math.max(1, Math.ceil((new Date(tenant.subExpiresAt).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)))
          : 0;
        const isUpgradeMode = requestedMonths === 0 || (isCurrentActive && tenant.plan === 'STANDARD' && requestedPlan === 'PRO');

        const ref = isUpgradeMode
          ? `sub_PRO_${tenantId}_upgrade_${remainingDays}`
          : `sub_${requestedPlan}_${tenantId}_${requestedMonths}`;

        const sRes = await fetch(
          `https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(ref)}&sort=date_approved&criteria=desc`,
          { headers: { Authorization: `Bearer ${mpToken}` } }
        );

        if (sRes.ok) {
          const sData = await sRes.json();
          const skewWindow = sessionStartMs - 15 * 60 * 1000;
          approvedPayment = (sData?.results || []).find((p: any) => {
            if (p?.status !== 'approved') return false;
            const extRef = String(p?.external_reference || '');
            if (!extRef.includes(`_${tenantId}_`)) return false;
            const approvedAt = new Date(p.date_approved || p.date_created).getTime();
            return approvedAt >= skewWindow;
          }) || null;
        }
      }

      if (!approvedPayment) {
        return jsonResponse({ success: false, subActive: false });
      }

      const mpPaymentIdStr = String(approvedPayment.id);

      // Idempotencia: evitar aplicar dos veces el mismo pago si el usuario recarga la URL
      const prevNotif = (tenant.paymentNotification && typeof tenant.paymentNotification === 'object')
        ? tenant.paymentNotification as Record<string, unknown>
        : {};

      if (prevNotif.lastMpPaymentId === mpPaymentIdStr) {
        const { count: salesCount } = await adminClient
          .from('Sale')
          .select('*', { count: 'exact', head: true })
          .eq('tenantId', tenantId);

        return jsonResponse({
          success: true,
          subActive: true,
          alreadyProcessed: true,
          tenant: {
            plan: tenant.plan,
            subActive: tenant.subActive,
            subExpiresAt: tenant.subExpiresAt,
          },
          salesCount: salesCount || 0,
        });
      }

      // Parsear plan y meses desde el external_reference verificado por Mercado Pago
      const extRef = String(approvedPayment.external_reference || '');
      const parts = extRef.split('_');
      const approvedPlan: 'STANDARD' | 'PRO' = parts[1] === 'PRO' ? 'PRO' : 'STANDARD';
      const isUpgradePayment = parts[3] === 'upgrade';
      const approvedMonths = isUpgradePayment ? 0 : Math.max(1, parseInt(parts[3], 10) || 1);

      const now = new Date();
      let baseDate = new Date();
      if (tenant.plan !== 'FREE' && tenant.subActive && tenant.subExpiresAt && new Date(tenant.subExpiresAt) > now) {
        baseDate = new Date(tenant.subExpiresAt);
      }

      let newExpiresAt: string;
      if (!isUpgradePayment) {
        baseDate.setMonth(baseDate.getMonth() + approvedMonths);
        newExpiresAt = baseDate.toISOString();
      } else {
        newExpiresAt = tenant.subExpiresAt || new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
      }

      const { data: updatedTenant, error: updateErr } = await adminClient
        .from('Tenant')
        .update({
          subActive: true,
          plan: approvedPlan,
          subExpiresAt: newExpiresAt,
          updatedAt: now.toISOString(),
          paymentNotification: {
            ...prevNotif,
            lastMpPaymentId: mpPaymentIdStr,
            lastMpApprovedAt: now.toISOString(),
            status: 'APPROVED',
          },
        })
        .eq('id', tenantId)
        .select('plan, subActive, subExpiresAt')
        .single();

      if (updateErr) {
        console.error('Error updating Tenant after MP verification:', updateErr);
        return jsonResponse({ error: 'Pago verificado, pero error al actualizar el comercio.' }, 500);
      }

      const { count: salesCount } = await adminClient
        .from('Sale')
        .select('*', { count: 'exact', head: true })
        .eq('tenantId', tenantId);

      return jsonResponse({
        success: true,
        subActive: true,
        tenant: updatedTenant,
        salesCount: salesCount || 0,
      });
    }

    return jsonResponse({ error: 'Acción no reconocida.' }, 400);
  } catch (err: any) {
    console.error('mp-subscription error:', err);
    return jsonResponse({ error: err?.message || 'Error interno en mp-subscription.' }, 500);
  }
});
