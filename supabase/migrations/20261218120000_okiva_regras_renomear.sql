-- =============================================================================
-- Okiva · Regras: "sempre renomear assim" (etapa 3C)
--
-- Uma regra pode trocar o nome, a categoria ou os dois, nas PRÓXIMAS importações.
-- Nada que já existe é alterado. O nome do banco continua em transactions.bank_name.
--
-- rename_to: nome escolhido pela pessoa (1 a 120 caracteres, igual ao nome do lançamento).
-- category passa a ser opcional (regra só de nome), mas a regra precisa ter um dos dois.
-- Excluir uma categoria: regra que também renomeia fica só com o nome; as outras saem.
--
-- Rollback: delete from public.category_rules where category is null;
--   alter table public.category_rules drop constraint category_rules_has_action,
--     drop constraint category_rules_rename_len, drop column rename_to, alter column category set not null;
--   reaplicar category_rules_normalize e handle_category_delete de 20261124120000.
-- =============================================================================

alter table public.category_rules
  add column rename_to text,
  alter column category drop not null,
  add constraint category_rules_rename_len check (rename_to is null or char_length(rename_to) between 1 and 120),
  add constraint category_rules_has_action check (category is not null or rename_to is not null);

comment on column public.category_rules.rename_to is 'Nome que a pessoa escolheu para esse nome do banco (null = mantém o nome).';
comment on column public.category_rules.category is 'Categoria para esse nome (null = regra só de nome).';

create or replace function public.category_rules_normalize()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.pattern := public.normalize_label(new.pattern);
  new.rename_to := nullif(btrim(regexp_replace(coalesce(new.rename_to, ''), '\s+', ' ', 'g')), '');
  if new.category is not null and not public.is_valid_category(new.user_id, new.category) then
    raise exception 'Categoria inválida: %', new.category using errcode = '23503';
  end if;
  return new;
end;
$$;

create or replace function public.handle_category_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_id text := coalesce(old.key, old.id::text);
  v_to text := nullif(nullif(current_setting('okiva.category_move_to', true), ''), '__none__');
begin
  if not public.profile_exists(old.user_id) then
    return null;
  end if;
  if v_to = v_id or (v_to is not null and not public.is_valid_category(old.user_id, v_to)) then
    v_to := null;
  end if;
  update public.transactions set category = v_to where user_id = old.user_id and category = v_id and kind = 'expense';
  update public.recurrences  set category = coalesce(v_to, 'outros') where user_id = old.user_id and category = v_id and kind = 'expense';
  delete from public.budget_caps    where user_id = old.user_id and category = v_id;
  -- Regra que também renomeia continua valendo para o nome
  update public.category_rules set category = null where user_id = old.user_id and category = v_id and rename_to is not null;
  delete from public.category_rules where user_id = old.user_id and category = v_id;
  return null;
end;
$$;
