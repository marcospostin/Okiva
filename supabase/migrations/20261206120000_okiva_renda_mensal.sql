-- =============================================================================
-- Okiva - renda mensal
-- =============================================================================
--   profiles.monthly_income  quanto a pessoa recebe por mês (0 = não definida). Só referência: não mexe no saldo.
--   profiles.income_enabled  desligada = nenhum limite nem aviso (o valor fica guardado).
-- Com a renda ligada:
--   teto do mês        <= renda
--   soma dos tetos     <= teto do mês (sem teto do mês, <= renda)
-- O app nunca muda o que a pessoa criou: se a renda ou o teto do mês diminuir, os tetos ficam como estão.
-- Por isso só AUMENTAR acima do limite é recusado; diminuir ou manter sempre pode.
-- =============================================================================
alter table public.profiles
  add column monthly_income numeric(12,2) not null default 0 check (monthly_income >= 0),
  add column income_enabled boolean not null default false;

comment on column public.profiles.monthly_income is 'Renda mensal de referência (0 = não definida). Não entra no saldo.';
comment on column public.profiles.income_enabled is 'Liga os limites e avisos da renda mensal.';

grant update (monthly_income, income_enabled) on public.profiles to authenticated;

-- ---------------------------------------------------------------- teto do mês
create function public.enforce_income_budget()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if new.income_enabled and new.monthly_income > 0
     and new.budget_total > old.budget_total
     and new.budget_total > new.monthly_income then
    raise exception 'O teto do mês não pode passar da renda mensal.' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger enforce_income_budget before update of budget_total on public.profiles
  for each row execute function public.enforce_income_budget();

-- ------------------------------------------------------- tetos por categoria
create function public.enforce_income_caps()
returns trigger
language plpgsql
set search_path to ''
as $$
declare
  p record;
  v_limit numeric;
  v_current numeric;
  v_others numeric;
begin
  -- Trava o perfil: dois tetos salvos ao mesmo tempo não passam juntos do limite
  select monthly_income, income_enabled, budget_total into p
    from public.profiles where id = new.user_id for no key update;
  if not found or not p.income_enabled or p.monthly_income <= 0 then
    return new;
  end if;
  v_limit := case when p.budget_total > 0 then least(p.budget_total, p.monthly_income) else p.monthly_income end;
  -- O upsert passa aqui como insert mesmo quando o teto já existe: compara com o valor guardado
  select value into v_current from public.budget_caps where user_id = new.user_id and category = new.category;
  if v_current is not null and new.value <= v_current then
    return new;
  end if;
  select coalesce(sum(value), 0) into v_others from public.budget_caps where user_id = new.user_id and category <> new.category;
  if v_others + new.value > v_limit then
    raise exception 'A soma dos tetos por categoria não pode passar do limite do mês.' using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger enforce_income_caps before insert or update of value on public.budget_caps
  for each row execute function public.enforce_income_caps();

revoke execute on function public.enforce_income_budget() from public, anon, authenticated;
revoke execute on function public.enforce_income_caps() from public, anon, authenticated;

-- -------------------------------------------------------------- cadastro
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_balance numeric := 0;
  v_income numeric := 0;
  v_raw text := new.raw_user_meta_data ->> 'balance';
  v_raw_income text := new.raw_user_meta_data ->> 'income';
begin
  -- Aceita sinal de menos (ex.: "-350.00"); qualquer outra coisa vira 0
  if v_raw ~ '^-?\d{1,10}(\.\d{1,2})?$' then
    v_balance := v_raw::numeric;
  end if;
  if v_raw_income ~ '^\d{1,10}(\.\d{1,2})?$' then
    v_income := v_raw_income::numeric;
  end if;

  insert into public.profiles (id, email, name, starting_balance, monthly_income, income_enabled)
  values (
    new.id,
    coalesce(new.email, ''),
    left(coalesce(
      nullif(btrim(new.raw_user_meta_data ->> 'name'), ''),
      nullif(btrim(new.raw_user_meta_data ->> 'full_name'), ''),
      nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
      'Você'
    ), 60),
    v_balance,
    v_income,
    v_income > 0
  )
  on conflict (id) do nothing;
  perform public.seed_default_categories(new.id);
  return new;
end;
$$;

-- ------------------------------------------ apagar dados e demonstração
do $mig$
declare
  v_def text;
  v_new text;
begin
  v_def := pg_get_functiondef('public.clear_my_data()'::regprocedure);
  v_new := replace(v_def, 'budget_total = 0, starting_balance = 0', 'budget_total = 0, starting_balance = 0, monthly_income = 0, income_enabled = false');
  if v_new = v_def then raise exception 'clear_my_data: linha não encontrada'; end if;
  execute v_new;

  v_def := pg_get_functiondef('public.seed_demo_account()'::regprocedure);
  v_new := replace(v_def, 'budget_total = 7000,', 'budget_total = 6500, monthly_income = 7000, income_enabled = true,');
  if v_new = v_def then raise exception 'seed_demo_account: linha do teto não encontrada'; end if;
  execute v_new;
end $mig$;
