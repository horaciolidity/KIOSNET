-- ============================================================================
-- KIOSNET — FASE 2: CONSISTENCIA DE STOCK Y OPERACIONES TRANSACCIONALES
-- ============================================================================
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> New Query
--
-- Incluye 4 funciones RPC 100% atómicas y aditivas (NO modifica tablas ni
-- borra datos existentes):
--   1. process_sale(p_payload jsonb)          -> Venta completa + stock estricto + cliente + caja
--   2. pay_customer_debt(...)                 -> Pago de deuda atómico + movimiento de caja
--   3. open_cash_register(...)                -> Apertura de caja + movimiento inicial
--   4. close_cash_register(...)               -> Cierre de caja + movimiento de cierre
--
-- Regla de stock aplicada: OPCIÓN A (estricta)
--   Si algún producto no tiene stock suficiente en PostgreSQL, toda la venta
--   se rechaza y se revierte automáticamente, informando producto y stock real.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. RPC TRANSACCIONAL DE VENTAS: process_sale
-- ============================================================================
CREATE OR REPLACE FUNCTION public.process_sale(p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id text;
  v_tenant_id text;
  v_tenant record;
  v_sales_count bigint;
  v_is_expired boolean;
  v_has_active_sub boolean;
  v_is_trial_active boolean;

  v_register_id text;
  v_sale_id text;
  v_existing_sale_id text;
  v_existing_sale record;

  v_total double precision;
  v_subtotal double precision;
  v_discount double precision;
  v_payment_code text;
  v_customer_id text;
  v_received_amount double precision;
  v_change_amount double precision;
  v_credit_amount double precision;

  v_item jsonb;
  v_req record;
  v_prod record;
  v_updated_stocks jsonb := '[]'::jsonb;

  v_customer record;
  v_new_customer_balance double precision := NULL;

  v_mov jsonb;
  v_mov_id text;
  v_mov_created_at timestamp;
  v_created_movements jsonb := '[]'::jsonb;
  v_now timestamp := now();
BEGIN
  -- 1. Validar usuario autenticado y su tenant real en DB
  v_user_id := (SELECT auth.uid())::text;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Sesión no autenticada.';
  END IF;

  v_tenant_id := public.get_user_tenant_id();
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'No se encontró el comercio asociado al usuario.';
  END IF;

  -- 2. Validar suscripción / límite de prueba en servidor
  SELECT id, plan, "subActive", "subExpiresAt"
  INTO v_tenant
  FROM public."Tenant"
  WHERE id = v_tenant_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Comercio no encontrado.';
  END IF;

  v_is_expired := (v_tenant."subExpiresAt" IS NOT NULL AND v_tenant."subExpiresAt" <= v_now);
  v_has_active_sub := (COALESCE(v_tenant."subActive", false) AND NOT v_is_expired);

  IF COALESCE(v_tenant."subActive", false) AND v_is_expired THEN
    UPDATE public."Tenant"
    SET "subActive" = false, "updatedAt" = v_now
    WHERE id = v_tenant_id;
  END IF;

  IF NOT v_has_active_sub THEN
    SELECT COUNT(*) INTO v_sales_count
    FROM public."Sale"
    WHERE "tenantId" = v_tenant_id;

    v_is_trial_active := (v_tenant.plan = 'FREE' AND NOT v_is_expired AND v_sales_count < 50);
    IF NOT v_is_trial_active THEN
      RAISE EXCEPTION 'Tu suscripción ha vencido o alcanzaste el límite de 50 ventas gratuitas. Activa o renueva tu plan para continuar.';
    END IF;
  END IF;

  -- 3. Validar caja abierta del comercio
  SELECT id INTO v_register_id
  FROM public."CashRegister"
  WHERE "tenantId" = v_tenant_id
    AND status = 'OPEN'::"RegisterStatus"
  ORDER BY "openedAt" DESC
  LIMIT 1
  FOR SHARE;

  IF v_register_id IS NULL THEN
    RAISE EXCEPTION 'Debes abrir la caja antes de registrar una venta.';
  END IF;

  -- 4. Leer datos de la venta
  IF jsonb_typeof(p_payload->'items') <> 'array' OR jsonb_array_length(p_payload->'items') = 0 THEN
    RAISE EXCEPTION 'El carrito está vacío.';
  END IF;

  v_existing_sale_id := NULLIF(trim(COALESCE(p_payload->>'existingSaleId', '')), '');
  v_sale_id := COALESCE(v_existing_sale_id, NULLIF(trim(COALESCE(p_payload->>'saleId', '')), ''), gen_random_uuid()::text);
  v_total := COALESCE((p_payload->>'total')::double precision, 0);
  v_subtotal := COALESCE((p_payload->>'subtotal')::double precision, v_total);
  v_discount := COALESCE((p_payload->>'discount')::double precision, 0);
  v_payment_code := COALESCE(NULLIF(p_payload->>'paymentMethod', ''), 'CASH');
  v_customer_id := NULLIF(trim(COALESCE(p_payload->>'customerId', '')), '');
  v_received_amount := COALESCE((p_payload->>'receivedAmount')::double precision, v_total);
  v_change_amount := COALESCE((p_payload->>'changeAmount')::double precision, 0);
  v_credit_amount := COALESCE((p_payload->>'creditAmount')::double precision, 0);

  IF v_total < 0 THEN
    RAISE EXCEPTION 'El total de la venta no puede ser negativo.';
  END IF;

  -- Si es cierre de venta PENDING (QR Mercado Pago), bloquear y verificar estado
  IF v_existing_sale_id IS NOT NULL THEN
    SELECT id, status INTO v_existing_sale
    FROM public."Sale"
    WHERE id = v_existing_sale_id
      AND "tenantId" = v_tenant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'La venta pendiente no existe o no pertenece a este comercio.';
    END IF;

    IF v_existing_sale.status = 'COMPLETED'::"SaleStatus" THEN
      RAISE EXCEPTION 'Esta venta ya fue confirmada anteriormente.';
    END IF;
  END IF;

  -- 5. Validar y descontar stock ATÓMICAMENTE (Opción A: estricto)
  --    Se agrupa por productId (soporta líneas duplicadas mayorista + minorista)
  --    y se bloquea en orden determinista para evitar deadlocks.
  FOR v_req IN
    SELECT
      (elem->>'productId')::text AS product_id,
      SUM((elem->>'quantity')::double precision) AS total_qty
    FROM jsonb_array_elements(p_payload->'items') AS elem
    GROUP BY (elem->>'productId')::text
    ORDER BY (elem->>'productId')::text
  LOOP
    IF v_req.total_qty IS NULL OR v_req.total_qty <= 0 THEN
      RAISE EXCEPTION 'Cantidad inválida en uno de los productos del carrito.';
    END IF;

    SELECT id, name, stock, active
    INTO v_prod
    FROM public."Product"
    WHERE id = v_req.product_id
      AND "tenantId" = v_tenant_id
    FOR UPDATE;

    IF NOT FOUND OR NOT v_prod.active THEN
      RAISE EXCEPTION 'Uno de los productos del carrito ya no existe o fue desactivado.';
    END IF;

    -- Tolerancia mínima de 0.0001 para decimales en KILO/LITRO
    IF (v_prod.stock + 0.0001) < v_req.total_qty THEN
      RAISE EXCEPTION 'Stock insuficiente para "%": disponible %, solicitado %.',
        v_prod.name,
        TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM ROUND(v_prod.stock::numeric, 3)::text)),
        TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM ROUND(v_req.total_qty::numeric, 3)::text));
    END IF;

    UPDATE public."Product"
    SET stock = GREATEST(0, ROUND((stock - v_req.total_qty)::numeric, 3)::double precision),
        "updatedAt" = v_now
    WHERE id = v_prod.id
    RETURNING stock INTO v_prod.stock;

    v_updated_stocks := v_updated_stocks || jsonb_build_array(
      jsonb_build_object('productId', v_prod.id, 'stock', v_prod.stock)
    );
  END LOOP;

  -- 6. Validar y actualizar saldo de cliente ATÓMICAMENTE (si hay cuenta corriente)
  IF v_credit_amount > 0 THEN
    IF v_customer_id IS NULL THEN
      RAISE EXCEPTION 'Debes seleccionar un cliente para cobrar con Cuenta Corriente.';
    END IF;

    SELECT id, name, balance, "creditLimit"
    INTO v_customer
    FROM public."Customer"
    WHERE id = v_customer_id
      AND "tenantId" = v_tenant_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'El cliente seleccionado no existe o no pertenece a este comercio.';
    END IF;

    IF v_customer."creditLimit" > 0 AND (v_customer.balance + v_credit_amount) > (v_customer."creditLimit" + 0.05) THEN
      RAISE EXCEPTION 'El monto en Cuenta Corriente ($%) supera el límite disponible de "%" ($%).',
        ROUND(v_credit_amount::numeric, 2),
        v_customer.name,
        ROUND(GREATEST(0, v_customer."creditLimit" - v_customer.balance)::numeric, 2);
    END IF;

    UPDATE public."Customer"
    SET balance = ROUND((balance + v_credit_amount)::numeric, 2)::double precision,
        "updatedAt" = v_now
    WHERE id = v_customer.id
    RETURNING balance INTO v_new_customer_balance;
  END IF;

  -- 7. Insertar o completar cabecera de Sale
  IF v_existing_sale_id IS NOT NULL THEN
    UPDATE public."Sale"
    SET status = 'COMPLETED'::"SaleStatus",
        "updatedAt" = v_now
    WHERE id = v_sale_id
      AND "tenantId" = v_tenant_id;
  ELSE
    INSERT INTO public."Sale" (
      id, total, subtotal, discount, "paymentMethod", status,
      "customerId", "sellerId", "tenantId", "receivedAmount", "changeAmount",
      "createdAt", "updatedAt"
    ) VALUES (
      v_sale_id,
      v_total,
      v_subtotal,
      v_discount,
      v_payment_code::"PaymentMethod",
      'COMPLETED'::"SaleStatus",
      v_customer_id,
      v_user_id,
      v_tenant_id,
      v_received_amount,
      v_change_amount,
      v_now,
      v_now
    );
  END IF;

  -- 8. Insertar ítems de SaleItem
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_payload->'items')
  LOOP
    INSERT INTO public."SaleItem" (
      id, "saleId", "productId", quantity, price, "costPrice"
    ) VALUES (
      gen_random_uuid()::text,
      v_sale_id,
      (v_item->>'productId')::text,
      (v_item->>'quantity')::double precision,
      (v_item->>'price')::double precision,
      COALESCE((v_item->>'costPrice')::double precision, 0)
    );
  END LOOP;

  -- 9. Insertar movimientos en CashMovement (uno por medio de pago)
  IF jsonb_typeof(p_payload->'movements') = 'array' THEN
    FOR v_mov IN SELECT * FROM jsonb_array_elements(p_payload->'movements')
    LOOP
      v_mov_id := gen_random_uuid()::text;
      INSERT INTO public."CashMovement" (
        id, "registerId", "tenantId", amount, type, "paymentMethod",
        profit, description, details, "createdAt"
      ) VALUES (
        v_mov_id,
        v_register_id,
        v_tenant_id,
        COALESCE((v_mov->>'amount')::double precision, 0),
        'IN'::"MovementType",
        COALESCE(NULLIF(v_mov->>'method', ''), 'EFECTIVO'),
        CASE WHEN v_mov ? 'profit' AND v_mov->>'profit' IS NOT NULL THEN (v_mov->>'profit')::numeric ELSE NULL END,
        COALESCE(v_mov->>'description', 'Venta ' || v_sale_id),
        v_mov->'details',
        v_now
      )
      RETURNING "createdAt" INTO v_mov_created_at;

      v_created_movements := v_created_movements || jsonb_build_array(
        jsonb_build_object(
          'id', v_mov_id,
          'registerId', v_register_id,
          'amount', COALESCE((v_mov->>'amount')::double precision, 0),
          'method', COALESCE(NULLIF(v_mov->>'method', ''), 'EFECTIVO'),
          'profit', CASE WHEN v_mov ? 'profit' AND v_mov->>'profit' IS NOT NULL THEN (v_mov->>'profit')::numeric ELSE NULL END,
          'description', COALESCE(v_mov->>'description', 'Venta ' || v_sale_id),
          'details', v_mov->'details',
          'createdAt', v_mov_created_at
        )
      );
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'saleId', v_sale_id,
    'registerId', v_register_id,
    'updatedStocks', v_updated_stocks,
    'customerId', v_customer_id,
    'customerBalance', v_new_customer_balance,
    'movements', v_created_movements
  );
END;
$$;

-- ============================================================================
-- 2. RPC ATÓMICA DE PAGO DE DEUDA: pay_customer_debt
-- ============================================================================
CREATE OR REPLACE FUNCTION public.pay_customer_debt(
  p_customer_id text,
  p_amount double precision,
  p_method text DEFAULT 'EFECTIVO',
  p_description text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id text;
  v_tenant_id text;
  v_customer record;
  v_register_id text;
  v_applied_amount double precision;
  v_new_balance double precision;
  v_mov_id text;
  v_mov_created_at timestamp;
  v_now timestamp := now();
BEGIN
  v_user_id := (SELECT auth.uid())::text;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Sesión no autenticada.';
  END IF;

  v_tenant_id := public.get_user_tenant_id();
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'No se encontró el comercio asociado al usuario.';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'El monto a cobrar debe ser mayor a cero.';
  END IF;

  -- Verificar caja abierta (CashMovement.registerId es NOT NULL)
  SELECT id INTO v_register_id
  FROM public."CashRegister"
  WHERE "tenantId" = v_tenant_id
    AND status = 'OPEN'::"RegisterStatus"
  ORDER BY "openedAt" DESC
  LIMIT 1
  FOR SHARE;

  IF v_register_id IS NULL THEN
    RAISE EXCEPTION 'Debes abrir la caja antes de registrar un cobro de deuda.';
  END IF;

  -- Bloquear cliente y calcular nuevo saldo sobre el valor REAL en DB
  SELECT id, name, balance
  INTO v_customer
  FROM public."Customer"
  WHERE id = p_customer_id
    AND "tenantId" = v_tenant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cliente no encontrado.';
  END IF;

  IF v_customer.balance <= 0 THEN
    RAISE EXCEPTION 'El cliente "%" no tiene deuda pendiente.', v_customer.name;
  END IF;

  IF p_amount > (v_customer.balance + 0.01) THEN
    RAISE EXCEPTION 'El monto ($%) supera la deuda real actual de "%" ($%).',
      ROUND(p_amount::numeric, 2),
      v_customer.name,
      ROUND(v_customer.balance::numeric, 2);
  END IF;

  v_applied_amount := LEAST(p_amount, v_customer.balance);
  v_new_balance := GREATEST(0, ROUND((v_customer.balance - v_applied_amount)::numeric, 2)::double precision);

  UPDATE public."Customer"
  SET balance = v_new_balance,
      "updatedAt" = v_now
  WHERE id = v_customer.id;

  v_mov_id := gen_random_uuid()::text;
  INSERT INTO public."CashMovement" (
    id, "registerId", "tenantId", amount, type, "paymentMethod",
    description, "createdAt"
  ) VALUES (
    v_mov_id,
    v_register_id,
    v_tenant_id,
    v_applied_amount,
    'IN'::"MovementType",
    COALESCE(NULLIF(p_method, ''), 'EFECTIVO'),
    COALESCE(NULLIF(p_description, ''), 'Pago de deuda - ' || v_customer.name),
    v_now
  )
  RETURNING "createdAt" INTO v_mov_created_at;

  RETURN jsonb_build_object(
    'customerId', v_customer.id,
    'appliedAmount', v_applied_amount,
    'newBalance', v_new_balance,
    'movement', jsonb_build_object(
      'id', v_mov_id,
      'registerId', v_register_id,
      'amount', v_applied_amount,
      'method', COALESCE(NULLIF(p_method, ''), 'EFECTIVO'),
      'description', COALESCE(NULLIF(p_description, ''), 'Pago de deuda - ' || v_customer.name),
      'createdAt', v_mov_created_at
    )
  );
END;
$$;

-- ============================================================================
-- 3. RPC ATÓMICA DE APERTURA DE CAJA: open_cash_register
-- ============================================================================
CREATE OR REPLACE FUNCTION public.open_cash_register(
  p_opening_balance double precision,
  p_notes text DEFAULT 'Apertura de Caja'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id text;
  v_tenant_id text;
  v_reg_id text := gen_random_uuid()::text;
  v_mov_id text := gen_random_uuid()::text;
  v_opened_at timestamp;
  v_mov_created_at timestamp;
  v_now timestamp := now();
BEGIN
  v_user_id := (SELECT auth.uid())::text;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Sesión no autenticada.';
  END IF;

  v_tenant_id := public.get_user_tenant_id();
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'No se encontró el comercio asociado al usuario.';
  END IF;

  IF p_opening_balance IS NULL OR p_opening_balance < 0 THEN
    RAISE EXCEPTION 'El monto inicial de caja no puede ser negativo.';
  END IF;

  INSERT INTO public."CashRegister" (
    id, "userId", "tenantId", "openingBalance", status, "openedAt", notes
  ) VALUES (
    v_reg_id,
    v_user_id,
    v_tenant_id,
    p_opening_balance,
    'OPEN'::"RegisterStatus",
    v_now,
    COALESCE(NULLIF(p_notes, ''), 'Apertura de Caja')
  )
  RETURNING "openedAt" INTO v_opened_at;

  INSERT INTO public."CashMovement" (
    id, "registerId", "tenantId", amount, type, "paymentMethod", description, "createdAt"
  ) VALUES (
    v_mov_id,
    v_reg_id,
    v_tenant_id,
    p_opening_balance,
    'IN'::"MovementType",
    'EFECTIVO',
    'Apertura de Caja',
    v_now
  )
  RETURNING "createdAt" INTO v_mov_created_at;

  RETURN jsonb_build_object(
    'register', jsonb_build_object(
      'id', v_reg_id,
      'openingBalance', p_opening_balance,
      'openedAt', v_opened_at
    ),
    'movement', jsonb_build_object(
      'id', v_mov_id,
      'registerId', v_reg_id,
      'amount', p_opening_balance,
      'createdAt', v_mov_created_at
    )
  );
END;
$$;

-- ============================================================================
-- 4. RPC ATÓMICA DE CIERRE DE CAJA: close_cash_register
-- ============================================================================
CREATE OR REPLACE FUNCTION public.close_cash_register(
  p_register_id text,
  p_closing_balance double precision,
  p_notes text DEFAULT 'Cierre de Caja'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id text;
  v_tenant_id text;
  v_reg record;
  v_mov_id text := gen_random_uuid()::text;
  v_mov_created_at timestamp;
  v_now timestamp := now();
BEGIN
  v_user_id := (SELECT auth.uid())::text;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Sesión no autenticada.';
  END IF;

  v_tenant_id := public.get_user_tenant_id();
  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'No se encontró el comercio asociado al usuario.';
  END IF;

  IF p_closing_balance IS NULL OR p_closing_balance < 0 THEN
    RAISE EXCEPTION 'El monto de cierre no puede ser negativo.';
  END IF;

  SELECT id, status INTO v_reg
  FROM public."CashRegister"
  WHERE id = p_register_id
    AND "tenantId" = v_tenant_id
    AND status = 'OPEN'::"RegisterStatus"
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La caja ya fue cerrada o no pertenece a este comercio.';
  END IF;

  UPDATE public."CashRegister"
  SET "closingBalance" = p_closing_balance,
      status = 'CLOSED'::"RegisterStatus",
      "closedAt" = v_now,
      notes = COALESCE(NULLIF(p_notes, ''), 'Cierre de Caja')
  WHERE id = v_reg.id;

  INSERT INTO public."CashMovement" (
    id, "registerId", "tenantId", amount, type, "paymentMethod", description, "createdAt"
  ) VALUES (
    v_mov_id,
    v_reg.id,
    v_tenant_id,
    p_closing_balance,
    'OUT'::"MovementType",
    'EFECTIVO',
    'Cierre de Caja',
    v_now
  )
  RETURNING "createdAt" INTO v_mov_created_at;

  RETURN jsonb_build_object(
    'registerId', v_reg.id,
    'closingBalance', p_closing_balance,
    'closedAt', v_now,
    'movement', jsonb_build_object(
      'id', v_mov_id,
      'registerId', v_reg.id,
      'amount', p_closing_balance,
      'createdAt', v_mov_created_at
    )
  );
END;
$$;

-- Permisos estrictos: solo authenticated (y service_role) pueden invocar estas RPCs
REVOKE ALL ON FUNCTION public.process_sale(jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.pay_customer_debt(text, double precision, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.open_cash_register(double precision, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.close_cash_register(text, double precision, text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.process_sale(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pay_customer_debt(text, double precision, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.open_cash_register(double precision, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.close_cash_register(text, double precision, text) TO authenticated, service_role;

COMMIT;
