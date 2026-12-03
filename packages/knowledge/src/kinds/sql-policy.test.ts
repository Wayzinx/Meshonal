import { expect, it } from 'vitest'
import { checkTables, sqlTokens } from './sql-policy.js'

const check = (sql: string) => checkTables(sqlTokens(sql), { tables: ['public.orders'] })

it('已授权表可以放在 SELECT 子查询中，未知关系表达式和未授权表则拒绝', () => {
  expect(() => check('SELECT * FROM (SELECT * FROM public.orders) AS visible')).not.toThrow()
  expect(() => check('SELECT * FROM (public.orders) AS unsupported')).toThrow(/关系表达式/)
  expect(() => check('SELECT * FROM public.orders JOIN public.other ON 1 = 1')).toThrow(/白名单/)
})
