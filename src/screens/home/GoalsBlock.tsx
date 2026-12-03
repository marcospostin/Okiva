import { ChevronRight, Plus } from 'lucide-react'
import { GoalIcon } from '../../components/icons'
import { brlShort, pct, privateMoney } from '../../lib/format'
import { forecastShort } from '../../lib/goals'
import { useRates } from '../../services/rates'
import { goalForecast } from '../../state/goals'
import { focusGoals } from '../../lib/planning'
import { useStore } from '../../state/store'
import { useUI } from '../../state/ui'

/** Quantas metas aparecem na Home; o resto fica em "Ver todas". */
const MAX_GOALS = 3

/**
 * Metas na Home: lista com barras, de propósito diferente dos cards de categoria.
 * Teto cheio é alerta, meta cheia é conquista: aqui a barra é sempre verde-limão.
 */
export function GoalsBlock() {
  const { state } = useStore()
  const { openSheet, navigate } = useUI()
  const market = useRates()
  const hidden = state.hideBalance
  const featured = state.goals.find((g) => g.id === state.featuredGoalId) ?? state.goals[0]
  const goals = featured ? [featured, ...state.goals.filter((g) => g.id !== featured.id)] : []
  const shown = goals.slice(0, MAX_GOALS)
  const rest = goals.length - shown.length
  const openAll = () => {
    focusGoals()
    navigate('goals')
  }

  return (
    <section aria-label="Metas" className="flex min-w-0 flex-col gap-[14px]">
      <div className="flex items-center justify-between leading-[1.4] whitespace-nowrap text-esk-muted">
        <h2 className="font-inter-m text-[11px] font-medium tracking-[1.1px]">METAS</h2>
        {goals.length > 0 && (
          <button type="button" onClick={openAll} className="-m-2 p-2 font-inter text-[11px] hover:text-white">
            {rest > 0 ? `Ver todas · +${rest}` : 'Ver todas'}
          </button>
        )}
      </div>

      {goals.length === 0 ? (
        <button
          type="button"
          onClick={() => openSheet({ type: 'goal' })}
          className="flex items-center gap-3 rounded-[26px] border border-dashed border-esk-track px-4 py-4 text-left transition hover:border-esk-subtle active:scale-[0.99]"
        >
          <span className="grid size-[44px] shrink-0 place-items-center rounded-full bg-esk-elevated text-esk-lime">
            <Plus size={18} strokeWidth={1.8} aria-hidden />
          </span>
          <span className="flex min-w-0 flex-col gap-[2px]">
            <span className="font-inter-m text-[14px] font-medium text-white">Criar primeira meta</span>
            <span className="font-inter text-[12px] text-esk-muted">Viagem, reserva, curso…</span>
          </span>
        </button>
      ) : (
        <ul className="flex flex-col rounded-[26px] bg-esk-surface p-2">
          {shown.map((g, i) => {
            const p = pct(g.saved, g.target)
            const done = g.saved >= g.target
            const forecast = g.accountId && !done ? forecastShort(goalForecast(state, g, market)) : null
            return (
              <li key={g.id}>
                <button
                  type="button"
                  onClick={() => openSheet({ type: 'goalDetail', id: g.id })}
                  className="group flex w-full animate-rise items-center gap-3 rounded-[20px] p-3 text-left transition hover:bg-white/[0.03] active:scale-[0.99]"
                  style={{ animationDelay: `${i * 60}ms` }}
                >
                  <span className="grid size-[44px] shrink-0 place-items-center rounded-full bg-esk-elevated">
                    <GoalIcon icon={g.icon} />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-[7px] leading-[1.3]">
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="truncate font-inter-m text-[14px] font-medium text-white">{g.name}</span>
                      <span className="shrink-0 font-inter-sb text-[14px] font-semibold tracking-[-0.2px] text-white">{p}%</span>
                    </span>
                    <span aria-hidden className="block h-[6px] w-full overflow-hidden rounded-[3px] bg-esk-track">
                      <span
                        className="block h-full origin-left animate-[grow-x_800ms_cubic-bezier(0.2,0.8,0.2,1)_both] rounded-[3px] bg-esk-lime transition-[width] duration-700"
                        style={{ width: `${Math.min(100, p)}%`, animationDelay: `${150 + i * 60}ms` }}
                      />
                    </span>
                    {/* Uma linha onde cabe; no celular o tempo desce para a segunda */}
                    <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-[2px] font-inter text-[12px] text-esk-muted">
                      <span className="whitespace-nowrap">
                        {privateMoney(brlShort(g.saved), hidden)} de {privateMoney(brlShort(g.target), hidden)}
                      </span>
                      {done ? (
                        <span className="whitespace-nowrap text-esk-lime">Meta atingida</span>
                      ) : (
                        forecast && (
                          <span className="whitespace-nowrap">
                            {forecast}
                          </span>
                        )
                      )}
                    </span>
                  </span>
                  <ChevronRight size={15} className="shrink-0 text-esk-subtle transition group-hover:translate-x-0.5" aria-hidden />
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
