/**
 * Renda mensal: definir, editar, ligar e desligar. Só referência: não mexe no saldo.
 */
import { useState, type ReactNode } from 'react'
import { TriangleAlert } from 'lucide-react'
import { cx, Field, LinkButton, MoneyInput, PrimaryButton, Sheet, Switch } from '../../components/ui'
import { brlShort, privateMoney } from '../../lib/format'
import { activeIncome, capsLimitName, planExcess } from '../../lib/income'
import { INCOME_HINT } from '../../lib/labels'
import { budgetApi } from '../../services/finance'
import { useStore } from '../../state/store'
import { useMutation } from '../../state/useMutation'
import { useUI, type SheetState as SheetRoute } from '../../state/ui'

/** Aviso em âmbar (ou mais forte, em vermelho). */
export function Notice({ children, strong, className }: { children: ReactNode; strong?: boolean; className?: string }) {
  return (
    <div
      role="status"
      className={cx(
        'flex items-start gap-2 rounded-[18px] px-4 py-3 font-sat text-[13px] leading-[1.45]',
        strong ? 'bg-esk-negative/10 text-esk-negative' : 'bg-esk-warning/10 text-esk-warning',
        className,
      )}
    >
      <TriangleAlert size={16} className="mt-px shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}

export function IncomeSheet({ close, back }: { close: () => void; back?: SheetRoute }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const hidden = state.hideBalance
  const defined = (state.budget.income ?? 0) > 0
  const [value, setValue] = useState(state.budget.income ?? 0)
  // Primeira vez: já vem ligada. Desligada antes: abre desligada, com o valor guardado (a não ser que veio de "Ligar renda")
  const [enabled, setEnabled] = useState(defined && !back ? !!state.budget.incomeEnabled : true)
  const excess = planExcess({ ...state.budget, income: value, incomeEnabled: enabled })

  async function save() {
    if (value <= 0) return
    const ok = await run(
      'save',
      () => budgetApi.setIncome(value, enabled),
      (r) => dispatch({ type: 'setIncome', value: r.income, enabled: r.enabled }),
      enabled ? 'Renda mensal salva' : 'Renda mensal desligada',
    )
    if (!ok) return
    if (back) openSheet(back)
    else close()
  }

  return (
    <Sheet title="Renda mensal" onClose={close}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <Field label="Quanto você recebe por mês?" htmlFor="income">
          <MoneyInput id="income" value={value} onChange={setValue} large autoFocus={!defined} />
        </Field>
        <p className="-mt-2 font-sat text-[13px] leading-[1.45] text-esk-muted">{INCOME_HINT}</p>
        <div className="flex items-center justify-between gap-4 rounded-[20px] bg-esk-elevated px-4 py-3 ring-1 ring-esk-track">
          <div>
            <p className="font-sat text-[15px] font-medium text-white">Usar a renda nos tetos</p>
            <p className="font-sat text-[12px] leading-[1.4] text-esk-muted">
              Seus tetos não passam do que você ganha, e o app avisa se você gastar mais. Desligada, não há limite nem aviso de renda.
            </p>
          </div>
          <Switch checked={enabled} onChange={setEnabled} label="Usar a renda nos tetos" />
        </div>
        {(excess.total > 0 || excess.caps > 0) && value > 0 && (
          <Notice>
            {excess.total > 0
              ? `Seu teto do mês fica ${privateMoney(brlShort(excess.total), hidden)} acima da renda.`
              : `Seus tetos por categoria ficam ${privateMoney(brlShort(excess.caps), hidden)} acima do limite.`}{' '}
            Pode salvar: nada será alterado. Depois, ajuste os tetos em Planejar.
          </Notice>
        )}
        <p className="font-sat text-[12px] text-esk-subtle">É só uma referência: não muda seu saldo nem cria uma receita.</p>
        <PrimaryButton type="submit" disabled={value <= 0} loading={pending === 'save'}>
          Salvar renda
        </PrimaryButton>
      </form>
    </Sheet>
  )
}

/**
 * Limite ao definir um teto. Sem renda ligada, não mostra nada. `excess` > 0 bloqueia o salvamento
 * e oferece editar ou desligar a renda (o valor digitado continua ao desligar).
 */
export function LimitNote({ excess, left, kind, back }: { excess: number; left: number | null; kind: 'total' | 'cap'; back: SheetRoute }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const income = activeIncome(state.budget)
  if (!income || left === null) return null
  const money = (n: number) => privateMoney(brlShort(n), state.hideBalance)
  const limitName = capsLimitName(state.budget)
  const ofLimit = limitName === 'teto do mês' ? 'do teto do mês' : 'da renda mensal'

  if (excess <= 0) {
    return (
      <p className="-mt-2 font-sat text-[13px] leading-[1.45] text-esk-muted">
        {kind === 'total'
          ? `Sua renda mensal é ${money(income)}.`
          : left > 0
            ? `Este teto pode ir até ${money(left)}, para a soma caber dentro ${ofLimit}.`
            : `Seus tetos já usam todo o valor ${ofLimit}.`}
      </p>
    )
  }
  return (
    <Notice className="-mt-1">
      <p>
        {kind === 'total'
          ? `O teto passa da sua renda em ${money(excess)}. O máximo é ${money(income)}.`
          : left > 0
            ? `A soma dos tetos passa ${ofLimit} em ${money(excess)}. Este pode ir até ${money(left)}.`
            : `Seus tetos já usam todo o valor ${ofLimit}. Diminua outro teto ou mude o limite.`}
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-1 pt-2">
        {kind === 'cap' && limitName === 'teto do mês' && <LinkButton onClick={() => openSheet({ type: 'budget' })}>Editar teto do mês</LinkButton>}
        <LinkButton onClick={() => openSheet({ type: 'income', back })}>Editar renda</LinkButton>
        <LinkButton
          disabled={pending !== null}
          onClick={() =>
            run(
              'off',
              () => budgetApi.setIncome(state.budget.income ?? 0, false),
              (r) => dispatch({ type: 'setIncome', value: r.income, enabled: r.enabled }),
              'Renda desligada. Você pode religar em Conta.',
            )
          }
        >
          Desligar renda
        </LinkButton>
      </div>
    </Notice>
  )
}
