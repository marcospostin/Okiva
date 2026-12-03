import { expect, it } from 'vitest'
import { withTimeZone } from './supabase'

it('manda o fuso do aparelho junto com as preferências que já existem', () => {
  const h = new Headers(withTimeZone('https://x/rest/v1/goals', { Prefer: 'return=representation' }, 'America/Sao_Paulo'))
  expect(h.get('Prefer')).toBe('return=representation, timezone=America/Sao_Paulo')
  expect(new Headers(withTimeZone('https://x/rest/v1/rpc/f', undefined, 'Asia/Tokyo')).get('Prefer')).toBe('timezone=Asia/Tokyo')
})

it('não mexe em login nem em fotos', () => {
  expect(withTimeZone('https://x/auth/v1/token', undefined, 'America/Sao_Paulo')).toBeUndefined()
})
