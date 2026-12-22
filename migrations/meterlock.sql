-- Meterlock counters for supabaseStore(). Run once: supabase migration new meterlock, paste this, supabase db push.
--
-- Row Level Security is on with no policies, and anon and signed-in users can't read the table or run the functions.
-- Only your server, using a server-side secret key, can. Each counter's key holds its time window, so an old row is
-- never reused; meterlock_cleanup() deletes rows past their expiry (run it daily, for example with pg_cron).

create table if not exists public.meterlock_counters (
  key text primary key check (length(key) <= 300),
  used bigint not null default 0 check (used >= 0),
  expires_at timestamptz not null
);

alter table public.meterlock_counters enable row level security;
revoke all on table public.meterlock_counters from public, anon, authenticated;

-- Add p_amount only if the total stays at or under p_limit. The check and the add are one statement: the upsert locks
-- the row, so a second call at the same moment waits and then sees the first one's total.
create or replace function public.meterlock_reserve(p_key text, p_amount bigint, p_limit bigint, p_ttl_seconds integer)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_used bigint;
begin
  if p_amount < 0 or p_limit < 0 or p_ttl_seconds <= 0 then
    raise exception 'meterlock: bad arguments';
  end if;
  if p_amount > p_limit then
    select c.used into v_used from public.meterlock_counters c where c.key = p_key;
    return jsonb_build_object('ok', false, 'used', coalesce(v_used, 0));
  end if;
  insert into public.meterlock_counters as c (key, used, expires_at)
  values (p_key, p_amount, now() + make_interval(secs => p_ttl_seconds))
  on conflict (key) do update
    set used = c.used + excluded.used
    where c.used + excluded.used <= p_limit
  returning c.used into v_used;
  if v_used is null then
    select c.used into v_used from public.meterlock_counters c where c.key = p_key;
    return jsonb_build_object('ok', false, 'used', coalesce(v_used, 0));
  end if;
  return jsonb_build_object('ok', true, 'used', v_used);
end;
$$;

-- Add p_delta with no limit (settling to the real usage, or handing back a reservation), never below zero.
create or replace function public.meterlock_adjust(p_key text, p_delta bigint, p_ttl_seconds integer)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_used bigint;
begin
  insert into public.meterlock_counters as c (key, used, expires_at)
  values (p_key, greatest(p_delta, 0), now() + make_interval(secs => p_ttl_seconds))
  on conflict (key) do update set used = greatest(c.used + p_delta, 0)
  returning c.used into v_used;
  return jsonb_build_object('ok', true, 'used', v_used);
end;
$$;

create or replace function public.meterlock_cleanup()
returns integer
language sql
security invoker
set search_path = ''
as $$
  with gone as (delete from public.meterlock_counters where expires_at < now() returning 1)
  select count(*)::integer from gone;
$$;

revoke execute on function public.meterlock_reserve(text, bigint, bigint, integer) from public, anon, authenticated;
revoke execute on function public.meterlock_adjust(text, bigint, integer) from public, anon, authenticated;
revoke execute on function public.meterlock_cleanup() from public, anon, authenticated;
grant execute on function public.meterlock_reserve(text, bigint, bigint, integer) to service_role;
grant execute on function public.meterlock_adjust(text, bigint, integer) to service_role;
grant execute on function public.meterlock_cleanup() to service_role;
grant select, insert, update, delete on table public.meterlock_counters to service_role;
