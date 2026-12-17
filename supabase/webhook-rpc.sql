-- Stripe webhook -> database bridge that works with the PUBLISHABLE (anon) key.
-- Run once in Supabase Dashboard -> SQL Editor (project pdscrspxpvdghsabyckb).
-- Every function checks a shared secret (stored here only as a SHA-256 hash; the
-- real value lives in Vercel as WEBHOOK_DB_SECRET), so the public anon key alone
-- cannot be used to mark orders paid or create subscriptions.
-- Re-running is safe. To rotate: change the hash below and update WEBHOOK_DB_SECRET.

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

-- Update an order's payment fields. p_patch keys: payment_status, stripe_session_id, stripe_payment_intent_id
create or replace function public.webhook_update_order(p_secret text, p_order_id text, p_patch jsonb)
returns void
language plpgsql
security definer
set search_path = public, private
as $$
begin
  perform private.check_webhook_secret(p_secret);
  update public.orders
     set payment_status          = coalesce(p_patch->>'payment_status', payment_status),
         stripe_session_id       = coalesce(p_patch->>'stripe_session_id', stripe_session_id),
         stripe_payment_intent_id = coalesce(p_patch->>'stripe_payment_intent_id', stripe_payment_intent_id),
         updated_at              = now()
   where id::text = p_order_id;
end;
$$;

-- Update (or, if new and fully identified, create) a customer subscription.
-- p_row keys: stripe_subscription_id (required), status, current_period_start,
-- current_period_end, cancelled_at, and for new rows customer_id, plan_id, stripe_customer_id.
create or replace function public.webhook_upsert_subscription(p_secret text, p_row jsonb)
returns void
language plpgsql
security definer
set search_path = public, private
as $$
begin
  perform private.check_webhook_secret(p_secret);
  if p_row->>'stripe_subscription_id' is null then
    raise exception 'stripe_subscription_id required';
  end if;

  update public.customer_subscriptions
     set status               = coalesce(p_row->>'status', status),
         current_period_start = coalesce((p_row->>'current_period_start')::timestamptz, current_period_start),
         current_period_end   = coalesce((p_row->>'current_period_end')::timestamptz, current_period_end),
         cancelled_at         = coalesce((p_row->>'cancelled_at')::timestamptz, cancelled_at),
         updated_at           = now()
   where stripe_subscription_id = p_row->>'stripe_subscription_id';

  if not found and p_row->>'customer_id' is not null and p_row->>'plan_id' is not null then
    insert into public.customer_subscriptions
    select * from jsonb_populate_record(
      null::public.customer_subscriptions,
      p_row || jsonb_build_object('id', gen_random_uuid(), 'created_at', now(), 'updated_at', now())
    );
  end if;
end;
$$;

-- Only the webhook functions are callable with the public key; the check function stays private.
revoke all on function public.webhook_update_order(text, text, jsonb) from public;
revoke all on function public.webhook_upsert_subscription(text, jsonb) from public;
grant execute on function public.webhook_update_order(text, text, jsonb) to anon, authenticated;
grant execute on function public.webhook_upsert_subscription(text, jsonb) to anon, authenticated;
