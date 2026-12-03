/**
 * Juros de mercado para a previsão das metas: Selic e poupança (Banco Central) e a Selic mais baixa
 * projetada pelo mercado (Focus). Busca pública, sem nenhum dado da pessoa, uma vez por dia.
 * Sem internet, usa os últimos valores salvos (ou os de fábrica). Nunca muda saldo.
 */
import { useEffect, useState } from 'react'
import type { MarketRates } from '../lib/goals'
import { todayISO } from '../state/store'

const FALLBACK: MarketRates = { selic: 13.75, selicLow: 10.25, poupanca: 0.6714 }
const KEY = 'okiva:juros'

interface Saved {
  day: string
  rates: MarketRates
}

function read(): Saved | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Saved | null
    return s && valid(s.rates) ? s : null
  } catch {
    return null
  }
}

const inside = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0 && n < max
const valid = (r: MarketRates | undefined) => !!r && inside(r.selic, 100) && inside(r.selicLow, 100) && inside(r.poupanca, 10)

async function json(url: string) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 8000)
  try {
    const res = await fetch(url, { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
    if (!res.ok) throw new Error(String(res.status))
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

const sgs = async (code: number, max: number) => {
  const rows = (await json(`https://api.bcb.gov.br/dados/serie/bcdata.sgs.${code}/dados/ultimos/1?formato=json`)) as { valor: string }[]
  const n = Number(rows[0]?.valor)
  if (!inside(n, max)) throw new Error('valor')
  return n
}

async function focusLow() {
  const filter = encodeURIComponent("Indicador eq 'Selic' and baseCalculo eq 0")
  const url = `https://olinda.bcb.gov.br/olinda/servico/Expectativas/versao/v1/odata/ExpectativasMercadoAnuais?$top=5&$filter=${filter}&$orderby=Data%20desc&$format=json&$select=Data,DataReferencia,Mediana`
  const { value } = (await json(url)) as { value: { Data: string; Mediana: number }[] }
  const last = value.filter((v) => v.Data === value[0]?.Data && inside(v.Mediana, 100))
  if (!last.length) throw new Error('valor')
  return Math.min(...last.map((v) => v.Mediana))
}

let loading: Promise<MarketRates> | null = null

function load(): Promise<MarketRates> {
  const old = read()?.rates ?? FALLBACK
  loading ??= Promise.allSettled([sgs(432, 100), sgs(195, 10), focusLow()]).then(([selic, poupanca, low]) => {
    const rates: MarketRates = {
      selic: selic.status === 'fulfilled' ? selic.value : old.selic,
      poupanca: poupanca.status === 'fulfilled' ? poupanca.value : old.poupanca,
      selicLow: low.status === 'fulfilled' ? low.value : old.selicLow,
    }
    if (selic.status === 'fulfilled' && low.status === 'fulfilled') {
      try {
        localStorage.setItem(KEY, JSON.stringify({ day: todayISO(), rates }))
      } catch {
        /* sem storage */
      }
    }
    return rates
  })
  return loading
}

export function useRates(): MarketRates {
  const [rates, setRates] = useState<MarketRates>(() => read()?.rates ?? FALLBACK)
  useEffect(() => {
    if (read()?.day === todayISO()) return
    let on = true
    load().then((r) => on && setRates(r))
    return () => {
      on = false
    }
  }, [])
  return rates
}
