-- Etapa 2A da importação: "É o mesmo". O lançamento que a pessoa já tinha (à mão ou recorrente) é ligado
-- ao do banco em vez de entrar repetido. Desfazer a importação desliga e devolve o valor dela.
alter table public.transactions add column linked_invoice_id uuid;
alter table public.transactions add column linked_prev_amount numeric(12,2);
create index transactions_linked_invoice_idx on public.transactions (linked_invoice_id) where linked_invoice_id is not null;

drop function public.import_invoice(uuid, text, numeric, jsonb, jsonb, uuid, boolean);

create or replace function public.import_invoice(
  p_card_id uuid,
  p_file_name text,
  p_total numeric,
  p_items jsonb,
  p_ongoing jsonb default null,
  p_account_id uuid default null,
  p_sum boolean default false,
  p_links jsonb default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_card public.cards;
  v_inv public.invoice_imports;
  v_duplicate boolean := false;
  v_new jsonb := '[]'::jsonb;
  v_ids boolean;
  o jsonb;
  item jsonb;
  v_kind public.tx_kind;
  v_method public.payment_method;
  v_item_card uuid;
  v_category text;
  v_links jsonb := '[]'::jsonb;
  v_linked uuid[] := '{}';
begin
  if v_uid is null then
    raise exception 'Não autenticado.' using errcode = '42501';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'p_items deve ser um array JSON.' using errcode = '22023';
  end if;
  if p_ongoing is not null and jsonb_typeof(p_ongoing) <> 'array' then
    raise exception 'p_ongoing deve ser um array JSON.' using errcode = '22023';
  end if;
  if p_links is not null and jsonb_typeof(p_links) <> 'array' then
    raise exception 'p_links deve ser um array JSON.' using errcode = '22023';
  end if;
  if p_card_id is not null and p_account_id is not null then
    raise exception 'Escolha um cartão ou uma conta, não os dois.' using errcode = 'P0001';
  end if;
  if p_ongoing is not null and jsonb_array_length(p_ongoing) > 0 and p_card_id is null then
    raise exception 'Compra parcelada da fatura precisa de um cartão.' using errcode = 'P0001';
  end if;

  if p_card_id is not null then
    select * into v_card from public.cards where id = p_card_id and user_id = v_uid for update;
    if not found then
      raise exception 'Cartão não encontrado.' using errcode = 'P0002';
    end if;
  end if;
  if p_account_id is not null and not exists (select 1 from public.accounts where id = p_account_id and user_id = v_uid) then
    raise exception 'Conta não encontrada.' using errcode = 'P0002';
  end if;

  -- Duas importações ao mesmo tempo (dois toques, dois aparelhos) entram uma de cada vez
  perform pg_advisory_xact_lock(hashtextextended('okiva.import:' || v_uid::text, 0));

  -- Lançamento com código do banco que já está neste destino não entra de novo
  v_ids := exists (select 1 from jsonb_array_elements(p_items) e where nullif(e ->> 'external_id', '') is not null);
  select coalesce(jsonb_agg(x.e order by x.n), '[]'::jsonb) into v_new
    from (select e, n, nullif(e ->> 'external_id', '') as xid,
                 row_number() over (partition by coalesce(nullif(e ->> 'external_id', ''), n::text) order by n) as copy
            from jsonb_array_elements(p_items) with ordinality as a(e, n)) x
   where x.copy = 1
     and (x.xid is null
          or not exists (select 1 from public.transactions t
                          where t.user_id = v_uid and t.external_id = x.xid
                            and (t.card_id = p_card_id
                                 or t.account_id = p_account_id
                                 or (p_card_id is null and p_account_id is null and t.card_id is null and t.account_id is null))));

  -- Ligações: lançamento da pessoa que é o mesmo do banco. Só os dela, deste destino, ainda sem código,
  -- e cada um uma vez; código que já está no destino não liga de novo.
  select coalesce(jsonb_agg(x.l order by x.n), '[]'::jsonb) into v_links
    from (select l, n, row_number() over (partition by l ->> 'tx_id' order by n) as copy,
                 row_number() over (partition by l ->> 'external_id' order by n) as xcopy
            from jsonb_array_elements(coalesce(p_links, '[]'::jsonb)) with ordinality as a(l, n)) x
   where x.copy = 1 and x.xcopy = 1
     and nullif(x.l ->> 'external_id', '') is not null and length(x.l ->> 'external_id') <= 200
     and (x.l ->> 'amount' is null or (x.l ->> 'amount')::numeric > 0)
     and exists (select 1 from public.transactions t
                  where t.id = (x.l ->> 'tx_id')::uuid and t.user_id = v_uid and t.external_id is null
                    and t.kind in ('expense', 'income', 'invoice_payment')
                    and ((p_card_id is not null and t.card_id = p_card_id and t.kind = 'expense')
                         or (p_account_id is not null and t.account_id = p_account_id)))
     and not exists (select 1 from public.transactions t
                      where t.user_id = v_uid and t.external_id = x.l ->> 'external_id'
                        and (t.card_id = p_card_id or t.account_id = p_account_id))
     and not exists (select 1 from jsonb_array_elements(v_new) e where e ->> 'external_id' = x.l ->> 'external_id');

  if v_ids then
    -- Tudo repetido é reenvio da mesma importação: as parcelas também já entraram
    v_duplicate := jsonb_array_length(v_new) = 0 and jsonb_array_length(v_links) = 0;
  else
    -- Sem códigos: vale o arquivo inteiro (mesmo destino, nome e total)
    select * into v_inv from public.invoice_imports
     where user_id = v_uid
       and card_id is not distinct from p_card_id
       and account_id is not distinct from p_account_id
       and file_name = p_file_name and total = p_total
     limit 1;
    v_duplicate := found;
  end if;
  -- Nada novo para entrar nem para ligar: não cria importação vazia
  if jsonb_array_length(v_new) = 0 and jsonb_array_length(v_links) = 0 and jsonb_array_length(coalesce(p_ongoing, '[]'::jsonb)) = 0 then
    v_duplicate := true;
  end if;

  if not v_duplicate then
    insert into public.invoice_imports (user_id, card_id, account_id, file_name, total, previous_invoice)
    values (v_uid, p_card_id, p_account_id, p_file_name, p_total, case when not coalesce(p_sum, false) then v_card.invoice end)
    returning * into v_inv;

    for item in select * from jsonb_array_elements(v_new) loop
      v_kind := coalesce(nullif(item ->> 'kind', ''), 'expense')::public.tx_kind;
      if v_kind not in ('expense', 'income', 'invoice_payment', 'adjustment') then
        raise exception 'Tipo de lançamento inválido na importação.' using errcode = '22023';
      end if;
      if v_kind = 'adjustment' then
        -- Estorno: diminui a fatura e não é gasto nem receita
        if p_card_id is null or not coalesce(p_sum, false) or (item ->> 'amount')::numeric >= 0 then
          raise exception 'Estorno só entra em fatura de cartão.' using errcode = 'P0001';
        end if;
      elsif v_kind <> 'expense' and p_account_id is null then
        raise exception 'Receitas e pagamentos de fatura só entram em importação de conta.' using errcode = 'P0001';
      end if;

      v_item_card := null;
      if v_kind = 'invoice_payment' then
        v_item_card := nullif(coalesce(item ->> 'cardId', item ->> 'card_id'), '')::uuid;
        if v_item_card is null or not exists (select 1 from public.cards where id = v_item_card and user_id = v_uid) then
          raise exception 'Escolha o cartão do pagamento de fatura.' using errcode = 'P0001';
        end if;
        v_method := 'card';
      elsif p_account_id is not null then
        v_method := 'pix';
      else
        v_method := coalesce(item ->> 'methodType', item ->> 'method_type', item -> 'method' ->> 'type',
                             case when p_card_id is null then 'cash' else 'card' end)::public.payment_method;
        if v_method = 'card' then
          v_item_card := coalesce(item ->> 'cardId', item ->> 'card_id', item -> 'method' ->> 'cardId', p_card_id::text)::uuid;
        end if;
      end if;

      v_category := case
        when v_kind = 'adjustment' then null
        when v_kind = 'invoice_payment' then 'outros'
        when v_kind = 'income' then coalesce(nullif(item ->> 'category', ''), 'receita_outros')
        else coalesce(
          nullif(item ->> 'category', ''),
          (select r.category from public.category_rules r
            where r.user_id = v_uid and not coalesce((item ->> 'skip_rules')::boolean, false) and r.pattern = public.normalize_label(item ->> 'name') limit 1))
      end;

      insert into public.transactions (user_id, kind, name, category, method_type, card_id, account_id, date, amount, source, invoice_id, external_id, already_in_invoice)
      values (
        v_uid, v_kind, item ->> 'name', v_category, v_method, v_item_card, p_account_id,
        coalesce((item ->> 'date')::date, current_date), (item ->> 'amount')::numeric, 'fatura', v_inv.id,
        nullif(item ->> 'external_id', ''),
        coalesce(p_sum, false) and p_card_id is not null and coalesce((item ->> 'in_invoice')::boolean, false)
      );
      -- sync_card_invoice não mexe em lançamentos de importação no INSERT: o pagamento abate aqui
      if v_kind = 'invoice_payment' then
        update public.cards set invoice = invoice - (item ->> 'amount')::numeric where id = v_item_card and user_id = v_uid;
      end if;
    end loop;

    -- Parcelas em andamento: a parcela desta fatura (já no total lido) e as próximas, uma por mês
    for o in select * from jsonb_array_elements(coalesce(p_ongoing, '[]'::jsonb)) loop
      perform public.save_ongoing_installments(
        o ->> 'name',
        coalesce(nullif(o ->> 'category', ''),
                 (select r.category from public.category_rules r
                   where r.user_id = v_uid and not coalesce((o ->> 'skip_rules')::boolean, false) and r.pattern = public.normalize_label(o ->> 'name') limit 1), ''),
        p_card_id,
        (o ->> 'amount')::numeric,
        (o ->> 'current')::integer,
        (o ->> 'total')::integer,
        coalesce((o ->> 'date')::date, current_date),
        v_inv.id,
        not coalesce(p_sum, false) or coalesce((o ->> 'in_invoice')::boolean, false)
      );
    end loop;

    -- Liga: fica o lançamento da pessoa (nome, categoria, data); ganha o código do banco e, se ela
    -- aceitou, o valor do banco. sync_card_invoice ajusta a fatura pela diferença; desfazer devolve tudo.
    for item in select * from jsonb_array_elements(v_links) loop
      update public.transactions t
         set external_id = item ->> 'external_id',
             linked_invoice_id = v_inv.id,
             linked_prev_amount = case when (item ->> 'amount') is not null and (item ->> 'amount')::numeric <> t.amount then t.amount end,
             amount = coalesce((item ->> 'amount')::numeric, t.amount)
       where t.id = (item ->> 'tx_id')::uuid and t.user_id = v_uid;
      v_linked := v_linked || (item ->> 'tx_id')::uuid;
    end loop;

    if p_card_id is not null and coalesce(p_sum, false) then
      update public.cards
         set invoice = invoice + coalesce((select sum(public.card_effect(t.kind, t.method_type, t.posted, t.amount))
                                             from public.transactions t
                                            where t.user_id = v_uid and t.invoice_id = v_inv.id
                                              and t.card_id = p_card_id and not t.already_in_invoice), 0)
       where id = p_card_id and user_id = v_uid;
    elsif p_card_id is not null then
      update public.cards set invoice = p_total where id = p_card_id and user_id = v_uid;
    end if;
  end if;

  return jsonb_build_object(
    'invoice', case when v_inv.id is null then null else to_jsonb(v_inv) end,
    'transactions', coalesce((select jsonb_agg(to_jsonb(t) order by t.date desc) from public.transactions t where t.invoice_id = v_inv.id and t.user_id = v_uid), '[]'::jsonb),
    'card', (select to_jsonb(c) from public.cards c where c.id = v_inv.card_id and c.user_id = v_uid),
    'cards', coalesce((select jsonb_agg(to_jsonb(c)) from public.cards c
                        where c.user_id = v_uid and c.id in (select t.card_id from public.transactions t
                                                              where t.invoice_id = v_inv.id and t.kind = 'invoice_payment')), '[]'::jsonb),
    'linked', coalesce((select jsonb_agg(to_jsonb(t)) from public.transactions t where t.id = any(v_linked) and t.user_id = v_uid), '[]'::jsonb),
    'duplicate', v_duplicate
  );
end;
$$;

revoke all on function public.import_invoice(uuid, text, numeric, jsonb, jsonb, uuid, boolean, jsonb) from public, anon;
grant execute on function public.import_invoice(uuid, text, numeric, jsonb, jsonb, uuid, boolean, jsonb) to authenticated;

create or replace function public.undo_invoice_import()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_prev text := coalesce(current_setting('okiva.skip_invoice_sync', true), '');
begin
  if not public.profile_exists(old.user_id) then
    return old;
  end if;
  if old.previous_invoice is null then
    -- Importação que somou (ou extrato): tira da fatura o que ela pôs e devolve os pagamentos
    update public.cards c set invoice = c.invoice - p.effect
      from (select t.card_id, sum(public.card_effect(t.kind, t.method_type, t.posted, t.amount)) as effect
              from public.transactions t
             where t.invoice_id = old.id and t.user_id = old.user_id and t.card_id is not null and not t.already_in_invoice
             group by t.card_id) p
     where c.id = p.card_id and c.user_id = old.user_id;
  end if;
  -- Lançamentos da pessoa ligados a esta importação: voltam como eram (o valor dela, sem o código)
  update public.transactions
     set amount = coalesce(linked_prev_amount, amount), external_id = null, linked_invoice_id = null, linked_prev_amount = null
   where linked_invoice_id = old.id and user_id = old.user_id;
  perform set_config('okiva.skip_invoice_sync', 'on', true);
  delete from public.transactions where invoice_id = old.id and user_id = old.user_id;
  perform set_config('okiva.skip_invoice_sync', v_prev, true);
  -- A importação trocou a fatura de previous_invoice para total: desfaz só essa diferença
  if old.card_id is not null and old.previous_invoice is not null then
    update public.cards set invoice = invoice - (old.total - old.previous_invoice)
     where id = old.card_id and user_id = old.user_id;
  end if;
  return old;
end;
$$;

