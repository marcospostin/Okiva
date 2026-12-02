-- =============================================================================
-- Okiva - demonstração: salário e aluguel no dia 1º
-- =============================================================================
-- A demonstração é criada a cada visita, só com lançamentos até hoje. Com o aluguel no dia 10 e o
-- salário no dia 5, quem visitava nos primeiros dias do mês via o app quase vazio. Agora os dois
-- entram no dia 1º, e o resto do mês se completa normalmente. Contas reais não mudam.
-- =============================================================================
do $mig$
declare
  v_def text := pg_get_functiondef('public.seed_demo_account()'::regprocedure);
  v_new text;
begin
  v_new := replace(v_def, $a$('income', 'Salário', 'receita_salario', 'pix', 5, 7000.00)$a$, $a$('income', 'Salário', 'receita_salario', 'pix', 1, 7000.00)$a$);
  if v_new = v_def then raise exception 'seed_demo_account: linha do salário não encontrada'; end if;
  v_def := v_new;
  v_new := replace(v_def, $a$('expense', 'Aluguel', 'moradia', 'pix', 10, 1700.00)$a$, $a$('expense', 'Aluguel', 'moradia', 'pix', 1, 1700.00)$a$);
  if v_new = v_def then raise exception 'seed_demo_account: linha do aluguel não encontrada'; end if;
  execute v_new;
end $mig$;
