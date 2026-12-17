-- Stripe webhook + plan sync -> database bridge that works with the PUBLISHABLE (anon) key.
-- Run in Supabase Dashboard -> SQL Editor (project pdscrspxpvdghsabyckb). Safe to re-run.
-- Every function checks a shared secret (stored here only as a SHA-256 hash; the real
-- value lives in Vercel as WEBHOOK_DB_SECRET), so the public anon key alone cannot mark
-- orders paid, activate subscriptions or change plans.
-- Rotate: change the hash below and update WEBHOOK_DB_SECRET in Vercel.
--
-- Matches the live schema:
--   orders(id, payment_status, updated_at, ...)
--   customer_subscriptions(id, user_id, plan_id, start_date, end_date, pounds_remaining,
--                          auto_renew, status, stripe_subscription_id, stripe_customer_id,
--                          stripe_session_id, created_at, updated_at)
--   subscription_plans(id, name, slug, description, price, pounds_included, validity_days,
--                      billing_interval, stripe_product_id, stripe_price_id, features, is_active, ...)

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table if not exists private.webhook_auth (
  id int primary key default 1 check (id = 1),
  secret_hash text not null
);
revoke all on private.webhook_auth from public, anon, authenticated;

insert into private.webhook_auth (id, secret_hash)
values (1, 'c7f8635ab92d34e22d8af4a0792c732538d36bfc3fb2f16588198200abfc2a5a')
on conflict (id) do update set secret_hash = excluded.secret_hash;

create or replace function private.check_webhook_secret(p_secret text)
returns void
language plpgsql
security definer
set search_path = public, private
as $$
begin
  if p_secret is null
     or encode(sha256(convert_to(p_secret, 'UTF8')), 'hex')
        is distinct from (select secret_hash from private.webhook_auth where id = 1) then
    raise exception 'unauthorized' using errcode = '28000';
  end if;
end;
$$;

-- Orders: only payment_status exists to update. p_patch keys: payment_status
create or replace function public.webhook_update_order(p_secret text, p_order_id text, p_patch jsonb)
returns void
language plpgsql
security definer
set search_path = public, private
as $$
begin
  perform private.check_webhook_secret(p_secret);
  update public.orders
     set payment_status = coalesce(p_patch->>'payment_status', payment_status),
         updated_at     = now()
   where id::text = p_order_id;
end;
$$;

-- Subscriptions. p_row keys:
--   stripe_subscription_id (required)
--   status                 ('active' | 'past_due' | 'cancelled' | 'pending_payment' | 'expired')
--   period_start, period_end   ISO timestamps from Stripe -> start_date / end_date
--   user_id, plan_id, stripe_customer_id, stripe_session_id   (on first checkout)
--   reset_pounds           true on a renewal -> pounds_remaining = plan.pounds_included
-- Flow: update by stripe_subscription_id; else claim the newest pending_payment row the app
-- created for this user+plan; else insert a new row.
create or replace function public.webhook_upsert_subscription(p_secret text, p_row jsonb)
returns void
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_sub   text := p_row->>'stripe_subscription_id';
  v_pid   uuid;
  v_reset boolean := coalesce((p_row->>'reset_pounds')::boolean, false);
  v_pounds int;
  v_id    uuid;
begin
  perform private.check_webhook_secret(p_secret);
  if v_sub is null then raise exception 'stripe_subscription_id required'; end if;

  -- 1) known subscription: status / period / renewal
  update public.customer_subscriptions cs
     set status       = coalesce(p_row->>'status', cs.status),
         start_date   = coalesce((p_row->>'period_start')::timestamptz::date, cs.start_date),
         end_date     = coalesce((p_row->>'period_end')::timestamptz::date, cs.end_date),
         stripe_customer_id = coalesce(p_row->>'stripe_customer_id', cs.stripe_customer_id),
         pounds_remaining = case when v_reset
              then coalesce((select sp.pounds_included from public.subscription_plans sp where sp.id = cs.plan_id), cs.pounds_remaining)
              else cs.pounds_remaining end,
         updated_at   = now()
   where cs.stripe_subscription_id = v_sub;
  if found then return; end if;

  if p_row->>'user_id' is null or p_row->>'plan_id' is null then return; end if;
  v_pid := (p_row->>'plan_id')::uuid;
  select sp.pounds_included into v_pounds from public.subscription_plans sp where sp.id = v_pid;

  -- 2) first checkout: claim the pending row the app created before redirecting to Stripe
  select cs.id into v_id
    from public.customer_subscriptions cs
   where cs.user_id::text = p_row->>'user_id'
     and cs.plan_id = v_pid
     and cs.status = 'pending_payment'
   order by cs.created_at desc
   limit 1;

  if v_id is not null then
    update public.customer_subscriptions cs
       set stripe_subscription_id = v_sub,
           stripe_customer_id = p_row->>'stripe_customer_id',
           stripe_session_id  = p_row->>'stripe_session_id',
           status      = coalesce(p_row->>'status', 'active'),
           start_date  = coalesce((p_row->>'period_start')::timestamptz::date, cs.start_date),
           end_date    = coalesce((p_row->>'period_end')::timestamptz::date, cs.end_date),
           pounds_remaining = coalesce(v_pounds, cs.pounds_remaining),
           auto_renew  = true,
           updated_at  = now()
     where cs.id = v_id;
    return;
  end if;

  -- 3) nothing pending (e.g. created from Stripe directly): insert
  insert into public.customer_subscriptions
  select * from jsonb_populate_record(
    null::public.customer_subscriptions,
    jsonb_build_object(
      'id', gen_random_uuid(),
      'user_id', p_row->>'user_id',
      'plan_id', p_row->>'plan_id',
      'start_date', (p_row->>'period_start')::timestamptz::date,
      'end_date', (p_row->>'period_end')::timestamptz::date,
      'pounds_remaining', coalesce(v_pounds, 0),
      'status', coalesce(p_row->>'status', 'active'),
      'auto_renew', true,
      'stripe_subscription_id', v_sub,
      'stripe_customer_id', p_row->>'stripe_customer_id',
      'stripe_session_id', p_row->>'stripe_session_id',
      'created_at', now(),
      'updated_at', now()
    )
  );
end;
$$;

-- Plan sync from Stripe. Stripe owns billing only (name, price, interval, ids, active).
-- Features / pounds / validity are owned by the database + code catalog, so an update
-- never touches them, unless p_plan.reseed is true (explicit "push catalog to DB").
create or replace function public.admin_sync_plan(p_secret text, p_plan jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_id uuid;
begin
  perform private.check_webhook_secret(p_secret);
  if p_plan->>'stripe_product_id' is null then raise exception 'stripe_product_id required'; end if;

  select sp.id into v_id from public.subscription_plans sp
   where sp.stripe_product_id = p_plan->>'stripe_product_id';

  if v_id is not null then
    update public.subscription_plans sp
       set name        = coalesce(p_plan->>'name', sp.name),
           description = coalesce(p_plan->>'description', sp.description),
           price       = coalesce((p_plan->>'price')::numeric, sp.price),
           billing_interval = coalesce(p_plan->>'billing_interval', sp.billing_interval),
           stripe_price_id  = coalesce(p_plan->>'stripe_price_id', sp.stripe_price_id),
           is_active   = coalesce((p_plan->>'is_active')::boolean, sp.is_active),
           pounds_included = case when coalesce((p_plan->>'reseed')::boolean, false)
                                  then coalesce((p_plan->>'pounds_included')::int, sp.pounds_included) else sp.pounds_included end,
           validity_days   = case when coalesce((p_plan->>'reseed')::boolean, false)
                                  then coalesce((p_plan->>'validity_days')::int, sp.validity_days) else sp.validity_days end,
           features        = case when coalesce((p_plan->>'reseed')::boolean, false)
                                  then coalesce(p_plan->'features', sp.features) else sp.features end,
           updated_at  = now()
     where sp.id = v_id;
    return jsonb_build_object('action', 'updated', 'id', v_id);
  end if;

  v_id := gen_random_uuid();
  insert into public.subscription_plans
  select * from jsonb_populate_record(
    null::public.subscription_plans,
    (p_plan - 'reseed') || jsonb_build_object('id', v_id, 'created_at', now(), 'updated_at', now())
  );
  return jsonb_build_object('action', 'created', 'id', v_id);
end;
$$;

-- Only these functions are callable with the public key; the check function stays private.
revoke all on function public.webhook_update_order(text, text, jsonb) from public;
revoke all on function public.webhook_upsert_subscription(text, jsonb) from public;
revoke all on function public.admin_sync_plan(text, jsonb) from public;
grant execute on function public.webhook_update_order(text, text, jsonb) to anon, authenticated;
grant execute on function public.webhook_upsert_subscription(text, jsonb) to anon, authenticated;
grant execute on function public.admin_sync_plan(text, jsonb) to anon, authenticated;
