-- =============================================================================
-- Okiva - metas nas contas
-- =============================================================================
-- Regra central: todo dinheiro está em uma conta; a meta é uma PARTE do dinheiro de uma conta ou subconta.
--   goals.account_id            onde está o dinheiro (null = meta antiga, a pessoa ainda vai dizer onde está)
--   goals.saved                 a parte da meta nessa conta (inicial + soma dos movimentos)
--   goal_deposits.kind          deposit (+) | withdraw (−) | yield (+) | adjust (±). Só deposit conta no ritmo mensal.
--   goal_deposits.transaction_id lançamento que moveu o dinheiro (transferência, gasto, rendimento). Apagou um, sai o outro.
--   accounts.yield_*            quanto a conta rende (só para a previsão: nunca muda o saldo)
-- Nada que já existe muda: metas antigas ficam com account_id null até a pessoa escolher.
-- =============================================================================
alter table public.accounts
  add column yield_kind text check (yield_kind in ('none', 'poupanca', 'cdi', 'lci', 'anual', 'real')),
  add column yield_value numeric(8,4) check (yield_value is null or yield_value between 0 and 1000),
  add column yield_kept numeric(8,4) check (yield_kept is null or yield_kept between 0 and 1000);
comment on column public.accounts.yield_value is '% do CDI (cdi, lci), % ao ano (anual) ou % ao mês (real).';
comment on column public.accounts.yield_kept is 'Taxa real (% ao mês) que a pessoa viu e preferiu não usar.';

alter table public.goals
  add column account_id uuid,
  add constraint goals_account_fkey foreign key (account_id, user_id) references public.accounts (id, user_id) on delete set null (account_id);
create index goals_account_idx on public.goals (account_id, user_id);

alter table public.goal_deposits
  drop constraint goal_deposits_amount_check,
  add column kind text not null default 'deposit',
  add column transaction_id uuid references public.transactions (id) on delete cascade,
  add constraint goal_deposits_kind_amount check (
    (kind in ('deposit', 'yield') and amount > 0) or (kind = 'withdraw' and amount < 0) or (kind = 'adjust' and amount <> 0)
  );
create index goal_deposits_transaction_idx on public.goal_deposits (transaction_id) where transaction_id is not null;

-- ---------------------------------------------------------------- saldo e livre de uma conta (igual a accountEffect no app)
create function public.account_balance(p_account uuid)
returns numeric
language sql
stable
set search_path to ''
as $$
  with a as (
    select x.id, x.user_id, x.starting_balance,
           x.id = (select f.id from public.accounts f where f.user_id = x.user_id order by f.position, f.created_at, f.id limit 1) as is_first
      from public.accounts x where x.id = p_account
  )
  select a.starting_balance + coalesce((
    select sum(case
             when t.kind = 'transfer' and t.transfer_account_id = a.id then t.amount
             when not (t.account_id = a.id or (t.account_id is null and a.is_first)) then 0
             when t.kind = 'transfer' then -t.amount
             when t.kind = 'income' then t.amount
             when t.kind = 'invoice_payment' then -t.amount
             when t.kind = 'adjustment' then case when t.method_type = 'card' then 0 else t.amount end
             when t.removed_card is not null or t.method_type = 'card' then 0
             else -t.amount
           end)
      from public.transactions t
     where t.user_id = a.user_id and t.date <= current_date
       and (t.account_id = a.id or t.transfer_account_id = a.id or (t.account_id is null and a.is_first))), 0)
  from a
$$;

create function public.account_free(p_account uuid)
returns numeric
language sql
stable
set search_path to ''
as $$
  select public.account_balance(p_account) - coalesce((select sum(g.saved) from public.goals g where g.account_id = p_account), 0)
$$;

-- ---------------------------------------------------------------- goals
create or replace function public.goals_guard()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if (tg_op = 'INSERT' or new.deadline is distinct from old.deadline)
     and new.deadline is not null and new.deadline < to_char(current_date, 'YYYY-MM') then
    raise exception 'O prazo da meta não pode ser no passado (%).', new.deadline using errcode = '23514';
  end if;

  if tg_op = 'INSERT' then
    new.initial_saved := new.saved;
    new.deposited := 0;
    new.started_at := coalesce(new.started_at, to_char(current_date, 'YYYY-MM'));
  elsif coalesce(current_setting('okiva.goal_sync', true), '') <> 'on' then
    new.deposited := old.deposited;
    new.started_at := old.started_at;
    new.initial_saved := old.initial_saved;
    if new.saved is distinct from old.saved then
      if old.account_id is not null then
        raise exception 'Use Guardar, Retirar ou Atualizar valor para mudar o guardado.' using errcode = '23514';
      end if;
      new.initial_saved := greatest(0, old.initial_saved + new.saved - old.saved);
    end if;
  end if;
  return new;
end;
$$;

-- A soma das metas de uma conta não passa do saldo dela (conferido no fim da operação).
-- Só para criar/ligar/reservar: gastar o dinheiro reservado continua permitido (o app avisa).
create function public.check_goal_account()
returns trigger
language plpgsql
set search_path to ''
as $$
declare
  v_account uuid;
begin
  if coalesce(current_setting('okiva.skip_goal_check', true), '') = 'on' then
    return null;
  end if;
  if tg_table_name = 'goals' then
    select g.account_id into v_account from public.goals g where g.id = new.id;
    if tg_op = 'UPDATE' and new.account_id is not distinct from old.account_id then
      return null;
    end if;
  else
    -- Movimento com lançamento já trouxe (ou levou) o dinheiro da conta
    if new.transaction_id is not null or (tg_op = 'INSERT' and new.amount <= 0)
       or (tg_op = 'UPDATE' and new.amount <= old.amount) then
      return null;
    end if;
    select g.account_id into v_account from public.goals g where g.id = new.goal_id;
  end if;
  if v_account is not null and public.account_free(v_account) < 0 then
    raise exception 'Não há esse valor livre nesta conta.' using errcode = '23514';
  end if;
  return null;
end;
$$;
create constraint trigger check_goal_account after insert or update of account_id on public.goals
  deferrable initially deferred for each row execute function public.check_goal_account();
-- zz_: roda depois de sync_goal_deposit (os triggers seguem a ordem do nome)
create constraint trigger zz_check_goal_account after insert or update of amount on public.goal_deposits
  deferrable initially deferred for each row execute function public.check_goal_account();

-- ---------------------------------------------------------------- goal_deposits
create function public.check_goal_move()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if tg_op = 'UPDATE' then
    new.goal_id := old.goal_id;
    new.kind := old.kind;
    -- Já ligado: só pode desligar do lançamento, nunca trocar
    if old.transaction_id is not null and new.transaction_id is not null then new.transaction_id := old.transaction_id; end if;
  end if;
  if new.transaction_id is not null
     and not exists (select 1 from public.transactions t where t.id = new.transaction_id and t.user_id = new.user_id) then
    raise exception 'Lançamento não encontrado.' using errcode = '23514';
  end if;
  return new;
end;
$$;
create trigger check_goal_move before insert or update on public.goal_deposits
  for each row execute function public.check_goal_move();

create or replace function public.sync_goal_deposit()
returns trigger
language plpgsql
set search_path to ''
as $$
declare
  v_prev text := coalesce(current_setting('okiva.goal_sync', true), '');
  v_goal uuid;
  v_user uuid;
  v_saved numeric := 0;
  v_dep numeric := 0;
  g record;
  t record;
begin
  if tg_op = 'DELETE' and not public.profile_exists(old.user_id) then
    return null;
  end if;
  if tg_op in ('UPDATE', 'DELETE') then
    v_goal := old.goal_id; v_user := old.user_id;
    v_saved := v_saved - old.amount;
    if old.kind = 'deposit' then v_dep := v_dep - old.amount; end if;
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    v_goal := new.goal_id; v_user := new.user_id;
    v_saved := v_saved + new.amount;
    if new.kind = 'deposit' then v_dep := v_dep + new.amount; end if;
  end if;

  select * into g from public.goals where id = v_goal and user_id = v_user for update;
  if found and (v_saved <> 0 or v_dep <> 0) then
    if g.saved + v_saved < 0 and g.account_id is not null then
      raise exception 'A meta não tem esse valor guardado.' using errcode = '23514';
    end if;
    perform set_config('okiva.goal_sync', 'on', true);
    update public.goals
       set saved = greatest(0, saved + v_saved), deposited = greatest(0, deposited + v_dep)
     where id = v_goal and user_id = v_user;
    perform set_config('okiva.goal_sync', v_prev, true);
  end if;

  -- Corrigiu o valor ou a data de um depósito/retirada: a transferência dele acompanha
  if tg_op = 'UPDATE' and new.transaction_id is not null and (new.amount <> old.amount or new.date <> old.date) then
    select * into t from public.transactions where id = new.transaction_id and user_id = new.user_id;
    if t.kind = 'transfer' and t.amount = abs(old.amount)
       and (select count(*) from public.goal_deposits d where d.transaction_id = new.transaction_id) = 1 then
      update public.transactions set amount = abs(new.amount), date = new.date where id = t.id;
      if new.amount > old.amount and new.kind = 'deposit' and public.account_free(t.account_id) < 0 then
        raise exception 'Não há esse valor livre na conta de origem.' using errcode = '23514';
      end if;
    elsif new.amount <> old.amount then
      raise exception 'Este movimento faz parte de um lançamento. Exclua e lance de novo.' using errcode = '23514';
    end if;
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------- mover dinheiro e meta em uma operação só
-- p_tx: colunas de transactions (null = só reservar ou liberar). p_moves: [{goal_id, kind, amount}]
create function public.save_goal_moves(p_tx jsonb, p_moves jsonb, p_date date)
returns jsonb
language plpgsql
set search_path to ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_tx public.transactions;
  v_rows jsonb := '[]'::jsonb;
  m record;
  v_acc uuid;
  v_dep public.goal_deposits;
  v_out numeric;
  v_sum numeric := 0;
begin
  if v_uid is null then
    raise exception 'Não autenticado.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_moves) <> 'array' or jsonb_array_length(p_moves) > 50 then
    raise exception 'Confira os dados e tente de novo.' using errcode = '22023';
  end if;

  if p_tx is not null and jsonb_typeof(p_tx) = 'object' then
    -- Guardar só o que existe: o livre da origem (mais o que sai de metas dela) precisa cobrir a transferência
    if p_tx ->> 'kind' = 'transfer' and exists (select 1 from jsonb_array_elements(p_moves) x where x ->> 'kind' = 'deposit') then
      select coalesce(sum(-(x ->> 'amount')::numeric), 0) into v_out
        from jsonb_array_elements(p_moves) x where x ->> 'kind' = 'withdraw';
      if coalesce(public.account_free((p_tx ->> 'account_id')::uuid), 0) + v_out < (p_tx ->> 'amount')::numeric then
        raise exception 'Não há esse valor livre na conta de origem.' using errcode = '23514';
      end if;
    end if;
    insert into public.transactions (user_id, kind, name, category, method_type, card_id, account_id, transfer_account_id, date, amount, source)
    values (v_uid, (p_tx ->> 'kind')::public.tx_kind, p_tx ->> 'name', p_tx ->> 'category', (p_tx ->> 'method_type')::public.payment_method,
            (p_tx ->> 'card_id')::uuid, (p_tx ->> 'account_id')::uuid, (p_tx ->> 'transfer_account_id')::uuid,
            (p_tx ->> 'date')::date, (p_tx ->> 'amount')::numeric, 'manual')
    returning * into v_tx;
  end if;

  for m in select (x ->> 'goal_id')::uuid as goal_id, x ->> 'kind' as kind, (x ->> 'amount')::numeric as amount
             from jsonb_array_elements(p_moves) x loop
    select g.account_id into v_acc from public.goals g where g.id = m.goal_id and g.user_id = v_uid;
    if v_acc is null then
      raise exception 'Diga primeiro em que conta está o dinheiro da meta.' using errcode = '23514';
    end if;
    if v_tx.id is not null then
      -- O movimento tem que acontecer na conta da meta
      if not ((m.amount > 0 and v_tx.kind = 'transfer' and v_tx.transfer_account_id = v_acc)
           or (m.amount < 0 and v_tx.kind = 'transfer' and v_tx.account_id = v_acc)
           or (v_tx.kind <> 'transfer' and v_tx.account_id = v_acc)) then
        raise exception 'A meta não está nessa conta.' using errcode = '23514';
      end if;
      if m.amount > 0 then v_sum := v_sum + m.amount; end if;
      if abs(m.amount) > abs(v_tx.amount) then
        raise exception 'O valor da meta passa do lançamento.' using errcode = '23514';
      end if;
    end if;
    insert into public.goal_deposits (user_id, goal_id, kind, amount, date, transaction_id)
    values (v_uid, m.goal_id, m.kind, m.amount, p_date, v_tx.id)
    returning * into v_dep;
    v_rows := v_rows || to_jsonb(v_dep);
  end loop;
  if v_tx.id is not null and v_sum > abs(v_tx.amount) then
    raise exception 'O valor das metas passa do lançamento.' using errcode = '23514';
  end if;
  return jsonb_build_object('tx', case when v_tx.id is null then null else to_jsonb(v_tx) end, 'moves', v_rows);
end;
$$;

-- ---------------------------------------------------------------- dizer onde está o dinheiro (ou trocar de lugar)
create function public.link_goal(p_goal uuid, p_account uuid, p_amount numeric)
returns jsonb
language plpgsql
set search_path to ''
as $$
declare
  v_uid uuid := (select auth.uid());
  g public.goals;
  v_dep public.goal_deposits;
begin
  select * into g from public.goals where id = p_goal and user_id = v_uid for update;
  if not found or not exists (select 1 from public.accounts a where a.id = p_account and a.user_id = v_uid) then
    raise exception 'Não encontramos esse item.' using errcode = 'P0002';
  end if;
  if p_amount is null or p_amount < 0 then
    raise exception 'Confira o valor.' using errcode = '22023';
  end if;
  update public.goals set account_id = p_account where id = p_goal;
  if p_amount <> g.saved then
    insert into public.goal_deposits (user_id, goal_id, kind, amount, date)
    values (v_uid, p_goal, 'adjust', p_amount - g.saved, current_date) returning * into v_dep;
  end if;
  select * into g from public.goals where id = p_goal;
  return jsonb_build_object('goal', to_jsonb(g), 'move', case when v_dep.id is null then null else to_jsonb(v_dep) end);
end;
$$;

-- ---------------------------------------------------------------- excluir conta: as metas dela vão junto com o dinheiro
do $mig$
declare
  v_def text := pg_get_functiondef('public.handle_account_delete()'::regprocedure);
  v_new text;
begin
  v_new := replace(v_def, 'if v_target is not null then', $a$if v_target is not null then
    perform set_config('okiva.skip_goal_check', 'on', true);
    update public.goal_deposits set transaction_id = null
     where user_id = old.user_id and transaction_id in (
       select t.id from public.transactions t
        where t.user_id = old.user_id and t.kind = 'transfer'
          and ((t.account_id = old.id and t.transfer_account_id = v_target) or (t.account_id = v_target and t.transfer_account_id = old.id)));
    update public.goals set account_id = v_target where account_id = old.id and user_id = old.user_id;$a$);
  if v_new = v_def then raise exception 'handle_account_delete: ponto não encontrado'; end if;
  execute v_new;
end $mig$;

-- ---------------------------------------------------------------- limpar dados: as metas saem antes dos lançamentos
-- (apagar os lançamentos um a um poderia deixar uma meta negativa no meio do caminho e travar a limpeza)
do $mig$
declare
  v_def text := pg_get_functiondef('public.clear_my_data()'::regprocedure);
  v_new text;
begin
  v_new := regexp_replace(v_def, 'delete from public\.transactions', 'delete from public.goals where user_id = v_uid;
  delete from public.transactions');
  if v_new = v_def then raise exception 'clear_my_data: ponto não encontrado'; end if;
  execute v_new;
end $mig$;

-- ---------------------------------------------------------------- permissões
revoke execute on function public.account_balance(uuid) from public, anon;
revoke execute on function public.account_free(uuid) from public, anon;
revoke execute on function public.save_goal_moves(jsonb, jsonb, date) from public, anon;
revoke execute on function public.link_goal(uuid, uuid, numeric) from public, anon;
revoke execute on function public.check_goal_account() from public, anon, authenticated;
revoke execute on function public.check_goal_move() from public, anon, authenticated;
grant execute on function public.account_balance(uuid) to authenticated;
grant execute on function public.account_free(uuid) to authenticated;
grant execute on function public.save_goal_moves(jsonb, jsonb, date) to authenticated;
grant execute on function public.link_goal(uuid, uuid, numeric) to authenticated;

-- ---------------------------------------------------------------- demonstração (só as novas): metas dentro das subcontas
do $mig$
declare
  v_def text := pg_get_functiondef('public.seed_demo_account()'::regprocedure);
  v_new text;
  r record;
begin
  for r in select * from (values
    ($a$'Nubank', 'Principal', 'checking', 1500)$a$, $b$'Nubank', 'Principal', 'checking', 3500)$b$),
    ($a$'Caixinha viagem'$a$, $b$'Caixinha planos'$b$),
    ($a$(v_uid, 'transfer', 'Guardar para a viagem', 'pix', v_acc, v_viagem, d, 300, 'manual'),$a$,
     $b$(v_uid, 'transfer', 'Guardar para a viagem', 'pix', v_acc, v_viagem, d, 500, 'manual'),
        (v_uid, 'transfer', 'Guardar para o Playstation', 'pix', v_acc, v_viagem, d, 300, 'manual'),$b$),
    ($a$(v_viagem, 2350.00)$a$, $b$(v_viagem, 10000.00)$b$),
    ($a$(least(6, extract(day from v_today)::int) - 1)$a$, $b$(case when s.i = 0 then least(6, extract(day from v_today)::int) else 6 end - 1)$b$),
    ($a$insert into public.budget_caps (user_id, category, value) values$a$,
     $b$update public.goals set account_id = case id when v_imovel then v_casa else v_viagem end where user_id = v_uid;
  update public.goal_deposits gd set transaction_id = t.id
    from public.transactions t, public.goals g
   where gd.user_id = v_uid and g.id = gd.goal_id and t.user_id = v_uid and t.kind = 'transfer'
     and t.transfer_account_id = g.account_id and t.date = gd.date and t.amount = gd.amount;
  update public.accounts set yield_kind = 'cdi', yield_value = 100 where id in (v_reserva, v_viagem, v_casa);

  insert into public.budget_caps (user_id, category, value) values$b$)
  ) as v(a, b) loop
    v_new := replace(v_def, r.a, r.b);
    if v_new = v_def then raise exception 'seed_demo_account: trecho não encontrado: %', r.a; end if;
    v_def := v_new;
  end loop;
  execute v_def;
end $mig$;
