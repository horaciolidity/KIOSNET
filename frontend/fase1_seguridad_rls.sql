-- ============================================================================
-- KIOSNET — FASE 1: SEGURIDAD RLS, AISLAMIENTO MULTI-TENANT Y PRIVILEGIOS
-- ============================================================================
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New Query
-- IMPORTANTE:
--   1. Desplegar primero la Edge Function "mp-subscription" y configurar el
--      secret MP_ACCESS_TOKEN antes de ejecutar este script, ya que este
--      script bloquea la auto-modificación de plan/subActive/subExpiresAt
--      desde el navegador.
--   2. Este script es 100% aditivo sobre datos existentes: NO borra ventas,
--      productos, clientes, cajas ni usuarios.
--   3. Es idempotente (puede ejecutarse más de una vez de forma segura).
-- ============================================================================

BEGIN;

-- ============================================================================
-- PASO 1: Asegurar columnas aditivas necesarias y RLS en TODAS las tablas
-- ============================================================================
ALTER TABLE public."User"
  ADD COLUMN IF NOT EXISTS "onboardingCompleted" BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public."Tenant"
  ADD COLUMN IF NOT EXISTS "paymentNotification" JSONB DEFAULT NULL;

-- CashMovement ya tiene 0 registros con tenantId NULL en producción:
ALTER TABLE public."CashMovement"
  ALTER COLUMN "tenantId" SET NOT NULL;

ALTER TABLE public."Tenant" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."User" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Category" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Setting" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Sale" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SaleItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Product" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Customer" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CashRegister" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."CashMovement" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SystemConfig" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Notification" ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- PASO 2: Endurecer funciones SECURITY DEFINER (search_path + STABLE)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.is_superadmin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE((auth.jwt() ->> 'email') = 'horaciowalterortiz@gmail.com', false);
$$;

CREATE OR REPLACE FUNCTION public.get_user_tenant_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT "tenantId"
  FROM public."User"
  WHERE id = (SELECT auth.uid())::text
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  new_tenant_id uuid;
  store_name text;
  display_name text;
BEGIN
  new_tenant_id := gen_random_uuid();
  store_name := 'Comercio de ' || split_part(new.email, '@', 1);
  display_name := split_part(new.email, '@', 1);

  INSERT INTO public."Tenant" (id, name, plan, "subActive", "createdAt", "updatedAt")
  VALUES (
    new_tenant_id::text,
    store_name,
    'FREE',
    false,
    now(),
    now()
  );

  INSERT INTO public."User" (id, email, name, role, active, "tenantId", "createdAt", "updatedAt")
  VALUES (
    new.id::text,
    new.email,
    display_name,
    'ADMIN',
    true,
    new_tenant_id::text,
    now(),
    now()
  );

  INSERT INTO public."Category" (id, name, "tenantId")
  VALUES
    (gen_random_uuid()::text, 'General', new_tenant_id::text),
    (gen_random_uuid()::text, 'Bebidas', new_tenant_id::text),
    (gen_random_uuid()::text, 'Comestibles', new_tenant_id::text);

  INSERT INTO public."Setting" (id, key, value, "tenantId")
  VALUES
    (gen_random_uuid()::text, 'business_name', store_name, new_tenant_id::text),
    (gen_random_uuid()::text, 'business_phone', '', new_tenant_id::text),
    (gen_random_uuid()::text, 'business_address', '', new_tenant_id::text),
    (gen_random_uuid()::text, 'business_tax_id', '', new_tenant_id::text),
    (gen_random_uuid()::text, 'mercado_pago_active', 'false', new_tenant_id::text);

  RETURN new;
EXCEPTION
  WHEN OTHERS THEN
    RETURN new;
END;
$$;

CREATE OR REPLACE FUNCTION public.expire_overdue_subscriptions()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  UPDATE public."Tenant"
  SET "subActive" = false,
      "updatedAt" = now()
  WHERE "subActive" = true
    AND "subExpiresAt" IS NOT NULL
    AND "subExpiresAt" <= NOW();
END;
$$;

-- Revocar ejecución pública/anónima de funciones privilegiadas
REVOKE ALL ON FUNCTION public.is_superadmin() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_user_tenant_id() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.expire_overdue_subscriptions() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.is_superadmin() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_user_tenant_id() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.expire_overdue_subscriptions() TO service_role;

-- ============================================================================
-- PASO 3: Triggers de protección contra escalada de privilegios y facturación
-- ============================================================================

-- 3A. Impedir que un usuario modifique su propio tenantId, role, email, active o password
CREATE OR REPLACE FUNCTION public.protect_user_sensitive_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Permitir cambios administrativos desde SQL Editor, Edge Functions (service_role) o SuperAdmin
  IF current_user IN ('postgres', 'supabase_admin', 'service_role')
     OR COALESCE(auth.role(), '') = 'service_role'
     OR public.is_superadmin() THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'No está permitido modificar id de usuario.';
  END IF;

  IF NEW."tenantId" IS DISTINCT FROM OLD."tenantId" THEN
    RAISE EXCEPTION 'No está permitido modificar el tenantId del usuario.';
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'No está permitido modificar el rol del usuario.';
  END IF;

  IF NEW.email IS DISTINCT FROM OLD.email THEN
    RAISE EXCEPTION 'No está permitido modificar el email directamente.';
  END IF;

  IF NEW.active IS DISTINCT FROM OLD.active THEN
    RAISE EXCEPTION 'No está permitido modificar el estado activo del usuario.';
  END IF;

  IF NEW.password IS DISTINCT FROM OLD.password THEN
    RAISE EXCEPTION 'No está permitido modificar la columna password.';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_user_sensitive_columns() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_protect_user_sensitive_columns ON public."User";
CREATE TRIGGER trg_protect_user_sensitive_columns
  BEFORE UPDATE ON public."User"
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_user_sensitive_columns();

-- 3B. Impedir que un usuario modifique plan, subExpiresAt o active su propia suscripción
CREATE OR REPLACE FUNCTION public.protect_tenant_billing_columns()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Permitir cambios desde SQL Editor, Edge Function mp-subscription (service_role) o SuperAdmin
  IF current_user IN ('postgres', 'supabase_admin', 'service_role')
     OR COALESCE(auth.role(), '') = 'service_role'
     OR public.is_superadmin() THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'No está permitido modificar el id del comercio.';
  END IF;

  IF NEW.plan IS DISTINCT FROM OLD.plan THEN
    RAISE EXCEPTION 'No está permitido modificar el plan directamente.';
  END IF;

  IF NEW."subExpiresAt" IS DISTINCT FROM OLD."subExpiresAt" THEN
    RAISE EXCEPTION 'No está permitido modificar la fecha de vencimiento directamente.';
  END IF;

  IF NEW."subActive" IS DISTINCT FROM OLD."subActive" THEN
    -- Único caso permitido al cliente: sincronizar a false una suscripción YA vencida
    IF NOT (
      OLD."subActive" = true
      AND NEW."subActive" = false
      AND OLD."subExpiresAt" IS NOT NULL
      AND OLD."subExpiresAt" <= NOW()
    ) THEN
      RAISE EXCEPTION 'No está permitido modificar el estado de suscripción directamente.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_tenant_billing_columns() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_protect_tenant_billing_columns ON public."Tenant";
CREATE TRIGGER trg_protect_tenant_billing_columns
  BEFORE UPDATE ON public."Tenant"
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_tenant_billing_columns();

-- ============================================================================
-- PASO 4: Principio de mínimo privilegio (revocar anon y permisos peligrosos)
-- ============================================================================
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE TRUNCATE, TRIGGER, REFERENCES ON ALL TABLES IN SCHEMA public FROM authenticated;

-- Impedir DELETE físico sobre tablas históricas/críticas desde authenticated
REVOKE DELETE ON
  public."Sale",
  public."SaleItem",
  public."CashRegister",
  public."CashMovement",
  public."Tenant",
  public."User",
  public."SystemConfig",
  public."Notification"
FROM authenticated;

-- ============================================================================
-- PASO 5: Recrear TODAS las políticas RLS optimizadas (initPlan + WITH CHECK)
-- ============================================================================
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN (
    SELECT policyname, tablename
    FROM pg_policies
    WHERE schemaname = 'public'
  ) LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, r.tablename);
  END LOOP;
END $$;

-- ---------- Tenant ----------
CREATE POLICY "Tenant: superadmin full access"
  ON public."Tenant" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

-- Solo permite INSERT si el usuario autenticado todavía NO tiene perfil en "User"
CREATE POLICY "Tenant: insert on signup"
  ON public."Tenant" FOR INSERT
  TO authenticated
  WITH CHECK (
    NOT public.is_superadmin()
    AND NOT EXISTS (
      SELECT 1 FROM public."User" u WHERE u.id = (SELECT auth.uid())::text
    )
  );

CREATE POLICY "Tenant: select own"
  ON public."Tenant" FOR SELECT
  TO authenticated
  USING (id = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Tenant: update own"
  ON public."Tenant" FOR UPDATE
  TO authenticated
  USING (id = (SELECT public.get_user_tenant_id()))
  WITH CHECK (id = (SELECT public.get_user_tenant_id()));

-- ---------- User ----------
CREATE POLICY "User: superadmin full access"
  ON public."User" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

-- Solo permite INSERT si es su propio uid, aún no tiene perfil y el tenant no tiene usuarios previos
CREATE POLICY "User: insert on signup"
  ON public."User" FOR INSERT
  TO authenticated
  WITH CHECK (
    id = (SELECT auth.uid())::text
    AND NOT EXISTS (
      SELECT 1 FROM public."User" u WHERE u.id = (SELECT auth.uid())::text
    )
    AND NOT EXISTS (
      SELECT 1 FROM public."User" u WHERE u."tenantId" = "tenantId"
    )
  );

CREATE POLICY "User: select own tenant"
  ON public."User" FOR SELECT
  TO authenticated
  USING (
    id = (SELECT auth.uid())::text
    OR "tenantId" = (SELECT public.get_user_tenant_id())
  );

CREATE POLICY "User: update own"
  ON public."User" FOR UPDATE
  TO authenticated
  USING (id = (SELECT auth.uid())::text)
  WITH CHECK (id = (SELECT auth.uid())::text);

-- ---------- Category ----------
CREATE POLICY "Category: superadmin full access"
  ON public."Category" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "Category: select own tenant"
  ON public."Category" FOR SELECT
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Category: insert own tenant"
  ON public."Category" FOR INSERT
  TO authenticated
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Category: update own tenant"
  ON public."Category" FOR UPDATE
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()))
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Category: delete own tenant"
  ON public."Category" FOR DELETE
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

-- ---------- Setting ----------
CREATE POLICY "Setting: superadmin full access"
  ON public."Setting" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "Setting: select own tenant"
  ON public."Setting" FOR SELECT
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Setting: insert own tenant"
  ON public."Setting" FOR INSERT
  TO authenticated
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Setting: update own tenant"
  ON public."Setting" FOR UPDATE
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()))
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

-- ---------- Product ----------
CREATE POLICY "Product: superadmin full access"
  ON public."Product" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "Product: select own tenant"
  ON public."Product" FOR SELECT
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Product: insert own tenant"
  ON public."Product" FOR INSERT
  TO authenticated
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Product: update own tenant"
  ON public."Product" FOR UPDATE
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()))
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Product: delete own tenant"
  ON public."Product" FOR DELETE
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

-- ---------- Sale ----------
CREATE POLICY "Sale: superadmin full access"
  ON public."Sale" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "Sale: select own tenant"
  ON public."Sale" FOR SELECT
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Sale: insert own tenant"
  ON public."Sale" FOR INSERT
  TO authenticated
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

-- Permite solo pasar una venta propia de PENDING a COMPLETED (flujo QR POS)
CREATE POLICY "Sale: complete own pending sale"
  ON public."Sale" FOR UPDATE
  TO authenticated
  USING (
    "tenantId" = (SELECT public.get_user_tenant_id())
    AND status = 'PENDING'::"SaleStatus"
  )
  WITH CHECK (
    "tenantId" = (SELECT public.get_user_tenant_id())
    AND status = 'COMPLETED'::"SaleStatus"
  );

-- ---------- SaleItem ----------
CREATE POLICY "SaleItem: superadmin full access"
  ON public."SaleItem" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "SaleItem: select via sale"
  ON public."SaleItem" FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public."Sale" s
      WHERE s.id = "SaleItem"."saleId"
        AND s."tenantId" = (SELECT public.get_user_tenant_id())
    )
  );

CREATE POLICY "SaleItem: insert via sale"
  ON public."SaleItem" FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public."Sale" s
      WHERE s.id = "SaleItem"."saleId"
        AND s."tenantId" = (SELECT public.get_user_tenant_id())
    )
  );

-- ---------- Customer ----------
CREATE POLICY "Customer: superadmin full access"
  ON public."Customer" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "Customer: select own tenant"
  ON public."Customer" FOR SELECT
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Customer: insert own tenant"
  ON public."Customer" FOR INSERT
  TO authenticated
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Customer: update own tenant"
  ON public."Customer" FOR UPDATE
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()))
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "Customer: delete own tenant"
  ON public."Customer" FOR DELETE
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

-- ---------- CashRegister ----------
CREATE POLICY "CashRegister: superadmin full access"
  ON public."CashRegister" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "CashRegister: select own tenant"
  ON public."CashRegister" FOR SELECT
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "CashRegister: insert own tenant"
  ON public."CashRegister" FOR INSERT
  TO authenticated
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "CashRegister: update own tenant"
  ON public."CashRegister" FOR UPDATE
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()))
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

-- ---------- CashMovement ----------
CREATE POLICY "CashMovement: superadmin full access"
  ON public."CashMovement" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "CashMovement: select own tenant"
  ON public."CashMovement" FOR SELECT
  TO authenticated
  USING ("tenantId" = (SELECT public.get_user_tenant_id()));

CREATE POLICY "CashMovement: insert own tenant"
  ON public."CashMovement" FOR INSERT
  TO authenticated
  WITH CHECK ("tenantId" = (SELECT public.get_user_tenant_id()));

-- ---------- SystemConfig ----------
CREATE POLICY "SystemConfig: superadmin full access"
  ON public."SystemConfig" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

CREATE POLICY "SystemConfig: authenticated read"
  ON public."SystemConfig" FOR SELECT
  TO authenticated
  USING (true);

-- ---------- Notification (cerrada solo para superadmin) ----------
CREATE POLICY "Notification: superadmin full access"
  ON public."Notification" FOR ALL
  TO authenticated
  USING (public.is_superadmin())
  WITH CHECK (public.is_superadmin());

COMMIT;
