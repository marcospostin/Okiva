/**
 * Tetos e categorias: teto do mês, teto por categoria (com categoria nova) e gerenciar categorias.
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CATEGORY_PALETTE, categoryMeta, findCategoryByLabel, hasCategory, nextCustomColor } from '../../data/categories'
import { chipTextWidth, CHIP, fitChips, suggestCategories } from '../../lib/categorySuggestions'
import { ChevronRight, Plus } from 'lucide-react'
import { Chip, cx, Field, inputClass, LinkButton, MoneyInput, PrimaryButton, Sheet } from '../../components/ui'
import { brlShort, privateMoney } from '../../lib/format'
import { useStore } from '../../state/store'
import { budgetApi, categoriesApi, rulesApi } from '../../services/finance'
import { useMutation } from '../../state/useMutation'
import { useUI } from '../../state/ui'
import { ConfirmDelete, useLast } from '../MoneySheets'
import type { CategoryId, CategoryRule } from '../../types'
import { plural } from './common'
import { activeIncome, capExcess, capsLeft, planExcess, totalExcess } from '../../lib/income'
import { LimitNote, Notice } from './income'

export function BudgetSheet({ close, category }: { close: () => void; category?: CategoryId }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const [value, setValue] = useState(category ? (state.budget.caps[category] ?? 0) : state.budget.total || activeIncome(state.budget))
  const route = { type: 'budget', category } as const
  const excess = category ? capExcess(state.budget, category, value) : totalExcess(state.budget, value)
  const capsOver = category ? 0 : planExcess({ ...state.budget, total: value }).caps
  const title = category ? `Teto de ${categoryMeta(state, category).label}` : 'Teto do mês'
  return (
    <Sheet title={title} onClose={close}>
      <form
        className="flex flex-col gap-5"
        onSubmit={async (e) => {
          e.preventDefault()
          if (value <= 0 || excess > 0) return
          const ok = category
            ? await run('save', () => budgetApi.setCap(category, value), (r) => dispatch({ type: 'setCap', category: r.category, value: r.value }), 'Teto atualizado')
            : await run('save', () => budgetApi.setTotal(value), (r) => dispatch({ type: 'setBudgetTotal', value: r.total }), 'Teto atualizado')
          if (ok) close()
        }}
      >
        <Field label="Limite de gasto do mês" htmlFor="cap">
          <MoneyInput id="cap" value={value} onChange={setValue} large autoFocus />
        </Field>
        <LimitNote kind={category ? 'cap' : 'total'} excess={excess} left={category ? capsLeft(state.budget, category) : activeIncome(state.budget)} back={route} />
        {value > 0 && excess === 0 && capsOver > 0 && (
          <Notice>
            Seus tetos por categoria passam deste valor em {privateMoney(brlShort(capsOver), state.hideBalance)}. Pode salvar: nada será alterado. Depois, ajuste os tetos em Planejar.
          </Notice>
        )}
        {!category && activeIncome(state.budget) === 0 && (
          <div className="-mt-2">
            <LinkButton onClick={() => openSheet({ type: 'income', back: route })}>{state.budget.income ? 'Ligar renda mensal' : 'Definir renda mensal'}</LinkButton>
          </div>
        )}
        <PrimaryButton type="submit" disabled={value <= 0 || excess > 0} loading={pending === 'save'}>
          Salvar teto
        </PrimaryButton>
        {category && state.budget.caps[category] !== undefined && (
          <PrimaryButton
            tone="danger"
            loading={pending === 'remove'}
            loadingText="Removendo…"
            onClick={async () => {
              if (await run('remove', () => budgetApi.removeCap(category), () => dispatch({ type: 'removeCap', category }), `Teto de ${categoryMeta(state, category).label} removido`)) close()
            }}
          >
            Remover teto da categoria
          </PrimaryButton>
        )}
        {!category && state.budget.total > 0 && (
          <PrimaryButton
            tone="danger"
            loading={pending === 'remove'}
            loadingText="Removendo…"
            onClick={async () => {
              if (await run('remove', () => budgetApi.removeTotal(), () => dispatch({ type: 'setBudgetTotal', value: 0 }), 'Teto do mês removido')) close()
            }}
          >
            Remover teto do mês
          </PrimaryButton>
        )}
        {category && hasCategory(state, category) && (
          <button type="button" onClick={() => openSheet({ type: 'category', id: category })} className="font-sat text-[14px] font-medium text-esk-lime-soft">
            Editar categoria {categoryMeta(state, category).label}
          </button>
        )}
      </form>
    </Sheet>
  )
}

/* ------------------------------------------------- Teto por categoria */

const NEW_CATEGORY = 'new'

const NEW_CATEGORY_LABEL = 'Nova categoria'

/** Leading "+" (16px) and its gap inside the create chip, plus the 1px dashed border on each side */
const NEW_CHIP_EXTRA = 16 + 6 + 2

/** Width of an element, kept current on resize (sheet width changes between mobile and desktop). */
function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setWidth(el.clientWidth)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, width] as const
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

const listNames = (names: string[]) => (names.length <= 2 ? names.join(' e ') : `${names.slice(0, 2).join(', ')} e mais ${names.length - 2}`)

export function CapSheet({ close }: { close: () => void }) {
  const { state, dispatch } = useStore()
  const { run, pending } = useMutation()
  const hidden = state.hideBalance
  const suggestions = useMemo(() => suggestCategories(state), [state])

  // Only as many suggestions as fit in two rows next to "Nova categoria"
  const [chipsRef, width] = useElementWidth<HTMLDivElement>()
  const font = chipsRef.current ? getComputedStyle(chipsRef.current).fontFamily : 'Satoshi, sans-serif'
  const trailing = chipTextWidth(NEW_CATEGORY_LABEL, font) + CHIP.paddingX + NEW_CHIP_EXTRA
  const shown = suggestions.slice(0, fitChips(suggestions.map((s) => s.label), width, font, trailing))

  const [pick, setPick] = useState<string>(() => suggestions[0]?.key ?? NEW_CATEGORY)
  // A suggestion that stopped fitting (sheet got narrower) falls back to the first visible one
  const creating = pick === NEW_CATEGORY || shown.length === 0
  const selected = creating ? undefined : (shown.find((s) => s.key === pick) ?? shown[0])

  const [name, setName] = useState('')
  const [value, setValue] = useState(0)
  const [tries, setTries] = useState(0)
  const excess = capExcess(state.budget, undefined, value)
  const trimmed = name.trim()
  const sameName = creating && trimmed ? findCategoryByLabel(state, trimmed) : undefined
  const sameNameHasCap = sameName !== undefined && state.budget.caps[sameName] !== undefined
  const nameError =
    tries && creating
      ? !trimmed
        ? 'Dê um nome para a categoria.'
        : sameNameHasCap
          ? `${categoryMeta(state, sameName).label} já tem teto. Toque nela em Planejar para ajustar.`
          : undefined
      : undefined
  const fromData = shown.some((s) => s.source === 'keyword' || s.source === 'spend')

  async function save() {
    setTries((n) => n + 1)
    if (value <= 0 || excess > 0) return
    let label: string
    let existingId: CategoryId | undefined
    let txIds: string[] = []
    if (creating) {
      if (!trimmed || sameNameHasCap) return
      existingId = sameName
      label = sameName ? categoryMeta(state, sameName).label : capitalize(trimmed)
    } else {
      label = selected!.label
      existingId = selected!.existingId
      txIds = selected!.txIds
    }
    const color = nextCustomColor(state.customCategories)
    const moved = txIds.length
    const ok = await run(
      'save',
      async () => {
        // Cada etapa entra no estado assim que grava: se uma seguinte falhar, a nova tentativa
        // reaproveita a categoria criada (não cria "Pets" duas vezes)
        const created = existingId ? null : await categoriesApi.create({ label, color })
        if (created) dispatch({ type: 'addCategory', category: created })
        const id = existingId ?? created!.id
        if (moved) {
          await categoriesApi.recategorize(txIds, id)
          dispatch({ type: 'recategorize', ids: txIds, category: id })
        }
        return budgetApi.setCap(id, value)
      },
      (cap) => dispatch({ type: 'setCap', category: cap.category, value: cap.value }),
      `Teto de ${label} criado${moved ? ` · ${moved} ${moved === 1 ? 'lançamento incluído' : 'lançamentos incluídos'}` : ''}`,
    )
    if (ok) close()
  }

  // One line that explains the selected chip (why it is suggested / what happens)
  let hint: string
  if (creating) hint = sameName && !sameNameHasCap ? `${categoryMeta(state, sameName).label} já existe. O teto será criado nela.` : 'Ela também aparece ao adicionar um gasto.'
  else if (selected!.source === 'keyword')
    hint = `Sugerida por ${listNames(selected!.matches)}. ${selected!.txIds.length === 1 ? 'Esse lançamento passa' : 'Esses lançamentos passam'} para ${selected!.label}.`
  else if (selected!.source === 'spend') hint = `Você gastou ${privateMoney(brlShort(selected!.amount), hidden)} em ${selected!.label} nos últimos 3 meses.`
  else if (selected!.source === 'custom') hint = 'Categoria criada por você, ainda sem teto.'
  else hint = fromData ? 'Sugestão comum. Ou crie a sua em Nova categoria.' : 'As mais comuns para começar. Ou crie a sua.'

  return (
    <Sheet title="Teto por categoria" onClose={close}>
      <form
        className="flex flex-col gap-5"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <Field label="Categoria">
          <div className="flex flex-col gap-2">
            <div ref={chipsRef} className="flex flex-wrap gap-2">
              {shown.map((s) => (
                <Chip key={s.key} active={!creating && selected?.key === s.key} onClick={() => setPick(s.key)}>
                  {s.label}
                </Chip>
              ))}
              <Chip active={creating} dashed onClick={() => setPick(NEW_CATEGORY)} icon={<Plus size={16} strokeWidth={2} aria-hidden />}>
                {NEW_CATEGORY_LABEL}
              </Chip>
            </div>
            <p key={creating ? NEW_CATEGORY : selected?.key} className="animate-rise font-sat text-[13px] leading-[1.4] text-esk-subtle">
              {hint}
            </p>
          </div>
        </Field>
        {creating && (
          <div className="animate-rise">
            <Field label="Nome da categoria" htmlFor="catname" error={nameError} attempt={tries}>
              <input
                id="catname"
                className={inputClass}
                placeholder="Manutenção, Pets, Academia…"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={24}
                autoFocus
                autoComplete="off"
              />
            </Field>
          </div>
        )}
        <Field label="Limite de gasto do mês" htmlFor="newcap">
          <MoneyInput id="newcap" value={value} onChange={setValue} large />
        </Field>
        <LimitNote kind="cap" excess={excess} left={capsLeft(state.budget)} back={{ type: 'cap' }} />
        <PrimaryButton type="submit" disabled={value <= 0 || excess > 0} loading={pending === 'save'}>
          Criar teto
        </PrimaryButton>
      </form>
    </Sheet>
  )
}

/* ------------------------------------------------------- Ajustar saldo */

export function CategoriesSheet({ close }: { close: () => void }) {
  const { state } = useStore()
  const { openSheet } = useUI()
  const hidden = state.hideBalance
  const uses = (id: string) => state.transactions.filter((t) => t.category === id && (t.kind ?? 'expense') === 'expense').length
  return (
    <Sheet title="Categorias" onClose={close}>
      <div className="flex flex-col gap-5">
        <p className="-mt-2 font-sat text-[13px] text-esk-muted">As que vieram com o app são sugestões: renomeie, troque a cor ou exclua as que não usa.</p>
        {state.customCategories.length === 0 ? (
          <p className="rounded-[18px] bg-esk-elevated px-4 py-4 font-sat text-[14px] text-esk-muted">
            Nenhuma categoria. Crie as que fazem sentido para você, como Mercado, Pets ou Manutenção.
          </p>
        ) : (
          <div className="flex flex-col rounded-[24px] bg-esk-elevated px-4">
            {state.customCategories.map((c, i) => {
              const cap = state.budget.caps[c.id]
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => openSheet({ type: 'category', id: c.id })}
                  className={cx('flex items-center gap-3 py-4 text-left transition hover:opacity-80', i > 0 && 'border-t border-esk-border')}
                >
                  <span className="size-[12px] shrink-0 rounded-full" style={{ backgroundColor: c.color }} />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate font-sat text-[15px] font-medium text-white">{c.label}</span>
                    <span className="font-sat text-[13px] text-esk-subtle">
                      {plural(uses(c.id), 'lançamento', 'lançamentos')} · {cap !== undefined ? `teto ${privateMoney(brlShort(cap), hidden)}` : 'sem teto'}
                    </span>
                  </span>
                  <ChevronRight size={16} className="shrink-0 text-esk-subtle" aria-hidden />
                </button>
              )
            })}
          </div>
        )}
        <PrimaryButton onClick={() => openSheet({ type: 'category' })}>Nova categoria</PrimaryButton>
        <button
          type="button"
          onClick={() => openSheet({ type: 'rules' })}
          className="flex items-center gap-3 rounded-[20px] bg-esk-elevated px-4 py-4 text-left transition hover:opacity-80"
        >
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="font-sat text-[15px] font-medium text-white">Regras de importação</span>
            <span className="font-sat text-[13px] text-esk-subtle">
              {state.categoryRules.length ? plural(state.categoryRules.length, 'regra', 'regras') : 'Nenhuma ainda'} · nomes que entram classificados ou renomeados
            </span>
          </span>
          <ChevronRight size={16} className="shrink-0 text-esk-subtle" aria-hidden />
        </button>
      </div>
    </Sheet>
  )
}

/* -------------------------------------------------------------- Regras */

/** O que a regra faz, em uma linha: "→ Lazer · aparece como “Uber”" */
function ruleSummary(state: Parameters<typeof categoryMeta>[0], r: CategoryRule) {
  return [r.category && hasCategory(state, r.category) ? `→ ${categoryMeta(state, r.category).label}` : null, r.renameTo ? `aparece como “${r.renameTo}”` : null].filter(Boolean).join(' · ')
}

/** Todas as regras: tocar abre para mudar ou apagar. Mudar não mexe no que já foi lançado. */
export function RulesSheet(_props: { close: () => void }) {
  const { state } = useStore()
  const { openSheet } = useUI()
  const rules = [...state.categoryRules].sort((a, b) => a.pattern.localeCompare(b.pattern))
  return (
    <Sheet title="Regras de importação" onClose={() => openSheet({ type: 'categories' })}>
      <div className="flex flex-col gap-5">
        <p className="-mt-2 font-sat text-[13px] text-esk-muted">
          Valem para as próximas faturas e extratos importados. Mudar ou apagar uma regra não altera os lançamentos que já estão no Okiva.
        </p>
        {rules.length === 0 ? (
          <p className="rounded-[18px] bg-esk-elevated px-4 py-4 font-sat text-[14px] text-esk-muted">
            Nenhuma regra ainda. Ao importar, use “Sempre classificar assim” ou “Sempre usar esse nome” para criar uma.
          </p>
        ) : (
          <div className="flex flex-col rounded-[24px] bg-esk-elevated px-4">
            {rules.map((r, i) => (
              <button
                key={r.id}
                type="button"
                onClick={() => openSheet({ type: 'rule', id: r.id })}
                className={cx('flex items-center gap-3 py-4 text-left transition hover:opacity-80', i > 0 && 'border-t border-esk-border')}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-sat text-[15px] font-medium text-white uppercase">{r.pattern}</span>
                  <span className="truncate font-sat text-[13px] text-esk-subtle">{ruleSummary(state, r) || 'Sem efeito'}</span>
                </span>
                <ChevronRight size={16} className="shrink-0 text-esk-subtle" aria-hidden />
              </button>
            ))}
          </div>
        )}
      </div>
    </Sheet>
  )
}

/** Mudar a categoria e/ou o nome de uma regra, ou apagar. Precisa ficar com pelo menos um dos dois. */
export function RuleSheet({ id }: { close: () => void; id: string }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const rule = useLast(state.categoryRules.find((r) => r.id === id))
  const [category, setCategory] = useState<CategoryId | null>(rule?.category && hasCategory(state, rule.category) ? rule.category : null)
  const [name, setName] = useState(rule?.renameTo ?? '')
  const [confirm, setConfirm] = useState(false)
  const [tries, setTries] = useState(0)
  const back = () => openSheet({ type: 'rules' })
  if (!rule) return null
  const renameTo = name.trim().replace(/\s+/g, ' ')
  const empty = !category && !renameTo
  async function save() {
    setTries((n) => n + 1)
    if (empty || !rule) return
    const ok = await run('save', () => rulesApi.save({ pattern: rule.pattern, category, renameTo: renameTo || null }, rule.id), (r) => dispatch({ type: 'saveRule', rule: r }), 'Regra atualizada')
    if (ok) back()
  }
  async function remove() {
    const ok = await run('delete', () => rulesApi.remove(rule!.id), () => dispatch({ type: 'deleteRule', id: rule!.id }), 'Regra apagada', 'Não deu para apagar. Tente de novo.')
    if (ok) back()
  }
  return (
    <Sheet title="Regra" onClose={back}>
      <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); save() }}>
        <div className="rounded-[18px] bg-esk-elevated px-4 py-3">
          <p className="font-sat text-[12px] text-esk-subtle">Nome no banco</p>
          <p className="break-words font-sat text-[15px] font-medium text-white uppercase">{rule.pattern}</p>
          <p className="pt-1 font-sat text-[12px] text-esk-subtle">Números que mudam a cada compra (códigos, parcelas) não contam.</p>
        </div>
        <Field label="Aparece como" htmlFor="rule-name">
          <input id="rule-name" className={inputClass} value={name} maxLength={120} placeholder="Manter o nome do banco" onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Categoria">
          <div className="flex flex-wrap gap-2">
            <Chip active={category === null} onClick={() => setCategory(null)}>
              Não classificar
            </Chip>
            {state.customCategories.map((c) => (
              <Chip key={c.id} active={category === c.id} onClick={() => setCategory(c.id)}>
                {c.label}
              </Chip>
            ))}
          </div>
        </Field>
        {tries > 0 && empty ? (
          <p className="-mt-2 font-sat text-[13px] text-esk-lilac">Escolha um nome ou uma categoria. Se não quiser nenhum dos dois, apague a regra.</p>
        ) : (
          <p className="-mt-2 font-sat text-[13px] text-esk-subtle">Vale para as próximas importações. Os lançamentos que já estão no Okiva não mudam.</p>
        )}
        <PrimaryButton type="submit" loading={pending === 'save'}>
          Salvar regra
        </PrimaryButton>
        <ConfirmDelete
          open={confirm}
          onOpen={() => setConfirm(true)}
          onCancel={() => setConfirm(false)}
          onConfirm={remove}
          label="Apagar regra"
          question="Apagar esta regra? As próximas importações com esse nome voltam a precisar de você."
          loading={pending === 'delete'}
        />
      </form>
    </Sheet>
  )
}

export function CategorySheet({ id }: { close: () => void; id?: string }) {
  const { state, dispatch } = useStore()
  const { openSheet } = useUI()
  const { run, pending } = useMutation()
  const cat = useLast(id ? state.customCategories.find((c) => c.id === id) : undefined)
  const [name, setName] = useState(cat?.label ?? '')
  const [color, setColor] = useState(cat?.color ?? nextCustomColor(state.customCategories))
  const [tries, setTries] = useState(0)
  const [confirm, setConfirm] = useState(false)
  const others = state.customCategories.filter((c) => c.id !== cat?.id)
  // Padrão: os gastos ficam sem categoria e aparecem para classificar (nada vai para "Outros" sem a pessoa decidir)
  const [moveTo, setMoveTo] = useState<CategoryId | null>(null)
  const trimmed = name.trim()
  const clash = trimmed ? findCategoryByLabel(state, trimmed) : undefined
  const nameError = tries
    ? !trimmed
      ? 'Dê um nome para a categoria.'
      : clash && clash !== cat?.id
        ? `Já existe a categoria ${categoryMeta(state, clash).label}.`
        : undefined
    : undefined
  const back = () => openSheet({ type: 'categories' })
  const uses = cat ? state.transactions.filter((t) => t.category === cat.id && (t.kind ?? 'expense') === 'expense').length : 0
  const recs = cat ? state.recurrences.filter((r) => r.category === cat.id && r.kind === 'expense').length : 0
  const hasCap = !!cat && state.budget.caps[cat.id] !== undefined
  const needsTarget = uses + recs > 0
  const rules = cat ? state.categoryRules.filter((r) => r.category === cat.id) : []
  const target = moveTo === null ? 'sem categoria' : `para ${categoryMeta(state, moveTo).label}`

  async function save() {
    setTries((n) => n + 1)
    if (!trimmed || (clash && clash !== cat?.id)) return
    const label = capitalize(trimmed)
    const ok = cat
      ? await run('save', () => categoriesApi.update({ ...cat, label, color }), (c) => dispatch({ type: 'addCategory', category: c }), 'Categoria atualizada')
      : await run('save', () => categoriesApi.create({ label, color }), (c) => dispatch({ type: 'addCategory', category: c }), `Categoria ${label} criada`)
    if (ok) back()
  }

  return (
    <Sheet title={cat ? cat.label : 'Nova categoria'} onClose={back}>
      <form className="flex flex-col gap-5" onSubmit={(e) => { e.preventDefault(); save() }}>
        <Field label="Nome da categoria" htmlFor="ecat" error={nameError} attempt={tries}>
          <input id="ecat" className={inputClass} placeholder="Mercado, Pets, Academia…" value={name} onChange={(e) => setName(e.target.value)} maxLength={24} autoFocus={!cat} autoComplete="off" />
        </Field>
        <Field label="Cor">
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Cor da categoria">
            {CATEGORY_PALETTE.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={color.toLowerCase() === c}
                aria-label={c}
                onClick={() => setColor(c)}
                className={cx('size-[34px] rounded-full ring-offset-2 ring-offset-esk-surface transition active:scale-90', color.toLowerCase() === c ? 'ring-2 ring-white' : 'ring-1 ring-black/20')}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
        </Field>
        {cat && (
          <p className="-mt-2 font-sat text-[13px] text-esk-subtle">
            {plural(uses, 'lançamento usa', 'lançamentos usam')} essa categoria{recs ? ` · ${plural(recs, 'recorrência', 'recorrências')}` : ''}{hasCap ? ' · tem teto em Planejar' : ''}.
          </p>
        )}
        <PrimaryButton type="submit" loading={pending === 'save'}>
          {cat ? 'Salvar categoria' : 'Criar categoria'}
        </PrimaryButton>
        {cat && rules.length > 0 && (
          <div className="flex flex-col gap-2">
            <p className="font-sat text-[13px] font-medium text-esk-muted">Nomes que entram aqui sozinhos</p>
            <div className="flex flex-col rounded-[20px] bg-esk-elevated px-4">
              {rules.map((r, i) => (
                <div key={r.id} className={cx('flex items-center justify-between gap-3 py-3', i > 0 && 'border-t border-esk-border')}>
                  <span className="min-w-0 truncate font-sat text-[14px] text-white">{r.pattern}</span>
                  <button
                    type="button"
                    disabled={!!pending}
                    onClick={() =>
                      // Regra que também renomeia continua valendo para o nome
                      r.renameTo
                        ? run(`rule-${r.id}`, () => rulesApi.save({ pattern: r.pattern, category: null, renameTo: r.renameTo }, r.id), (rule) => dispatch({ type: 'saveRule', rule }), 'Regra removida')
                        : run(`rule-${r.id}`, () => rulesApi.remove(r.id), () => dispatch({ type: 'deleteRule', id: r.id }), 'Regra removida')
                    }
                    className="shrink-0 font-sat text-[13px] font-medium text-esk-lilac hover:underline disabled:opacity-40"
                  >
                    Remover
                  </button>
                </div>
              ))}
            </div>
            <p className="font-sat text-[12px] text-esk-subtle">Aprendidos quando você classifica um gasto. Faturas novas com esses nomes já entram nesta categoria.</p>
          </div>
        )}
        {cat && confirm && needsTarget && (
          <Field label="Os lançamentos dela">
            <div className="flex flex-wrap gap-2">
              <Chip active={moveTo === null} onClick={() => setMoveTo(null)}>
                Deixar sem categoria
              </Chip>
              {others.map((c) => (
                <Chip key={c.id} active={moveTo === c.id} onClick={() => setMoveTo(c.id)}>
                  {c.label}
                </Chip>
              ))}
            </div>
          </Field>
        )}
        {cat && (
            <ConfirmDelete
              open={confirm}
              onOpen={() => setConfirm(true)}
              onCancel={() => setConfirm(false)}
              label="Excluir categoria"
              question={`Excluir ${cat.label}? ${uses ? `${plural(uses, 'gasto fica', 'gastos ficam')} ${target}` : 'Nenhum gasto usa essa categoria'}${recs ? `; ${plural(recs, 'recorrência vai', 'recorrências vão')} para ${moveTo === null ? 'Outros' : categoryMeta(state, moveTo).label}` : ''}${hasCap ? ' e o teto dela é removido' : ''}.`}
              loading={pending === 'delete'}
              onConfirm={async () => {
                const to = needsTarget ? moveTo : null
                if (await run('delete', () => categoriesApi.remove(cat.id, to), () => dispatch({ type: 'deleteCategory', id: cat.id, moveTo: to }), `Categoria ${cat.label} excluída`, 'Não deu para excluir. Tente de novo.')) back()
              }}
            />
        )}
      </form>
    </Sheet>
  )
}

/* ------------------------------------------------- Fatura importada */
