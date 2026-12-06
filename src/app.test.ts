import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import { computed, ref } from 'vue'
import { MAX_BACKUP_BYTES, parseBackup, serializeBackup } from './backup.ts'
import { DEFAULT_CATEGORIES, DEFAULT_SETTINGS, copyEntryDraft, needsBackupReminder, shiftMonth, type Transaction } from './domain.ts'

// 直接执行真实组件函数并替换外部 I/O，故障用例无需触碰用户的 IndexedDB。
const script = readFileSync(new URL('./App.vue', import.meta.url), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0]
const source = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true)
/** 通过语法树定位函数，避免测试复制实现或依赖源码行号。 */
function appFunction(name: string, context: Record<string, unknown>) {
  const declaration = source.statements.find((item) => ts.isFunctionDeclaration(item) && item.name?.text === name)
  assert.ok(declaration)
  const code = ts.transpileModule(declaration.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  context.Error = Error
  return vm.runInNewContext(`${code}\n${name}`, context)
}

/** 隔离快捷复制的存储与刷新副作用，直接执行组件里的真实处理函数。 */
function repeatContext() {
  // 源记录故意使用历史月份，验证新发生时间及新身份均不会覆盖原记录。
  const original: Transaction = { id: 'original', type: 'expense', amountCents: 1280, categoryId: 'expense-food', note: '午餐', occurredAt: new Date(2020, 0, 2).getTime(), createdAt: 1, updatedAt: 2 }
  const writes: Transaction[] = []
  const context = {
    saving: { value: false }, repeatSource: { value: null as Transaction | null }, repeatError: { value: '' },
    categories: { value: DEFAULT_CATEGORIES }, month: { value: new Date(2020, 0, 1) }, fatalError: { value: '' },
    copyEntryDraft, shiftMonth, crypto: { randomUUID: () => 'new-id' }, formatMoney: String, notify: (_message: string) => {},
    saveTransaction: async (entry: Transaction) => { writes.push(entry) }, refreshTransactions: async () => {}, refreshSearch: async () => {},
  }
  return { context, original, writes, open: appFunction('openRepeatEntry', context), confirm: appFunction('confirmRepeatEntry', context) }
}

// 打开仅保留快照；确认才创建今天的新记录，编辑中的旧主键从不参与快捷保存。
test('左滑再记一笔确认前不写入，确认后保留业务内容并新增今天的记录', async () => {
  const { context, original, writes, open, confirm } = repeatContext()
  open(original)
  assert.equal(writes.length, 0)
  assert.notEqual(context.repeatSource.value, original)
  const before = Date.now()
  await confirm()
  assert.equal(writes.length, 1)
  const entry = writes[0]
  assert.equal(entry.id, 'new-id')
  assert.equal(entry.amountCents, original.amountCents)
  assert.equal(entry.categoryId, original.categoryId)
  assert.equal(entry.note, original.note)
  assert.ok(entry.occurredAt >= before && entry.occurredAt <= Date.now())
  assert.equal(entry.createdAt, entry.occurredAt)
  assert.equal(entry.updatedAt, entry.occurredAt)
  assert.equal(original.occurredAt, new Date(2020, 0, 2).getTime())
  assert.equal(context.month.value.getTime(), shiftMonth(new Date(entry.occurredAt), 0).getTime())
  assert.equal(context.repeatSource.value, null)
  await confirm()
  assert.equal(writes.length, 1)
})

// 快捷入口不支持收入或失效分类，失败保留确认上下文且允许用户取消。
test('快捷复制拒绝收入和停用分类，写入失败保留确认窗并允许重试', async () => {
  const { context, original, writes, open, confirm } = repeatContext()
  open({ ...original, type: 'income' })
  assert.equal(context.repeatSource.value, null)
  open({ ...original, categoryId: 'missing' })
  await confirm()
  assert.match(context.repeatError.value, /分类已停用或不可用/)
  assert.equal(writes.length, 0)
  assert.equal(context.saving.value, false)
  context.repeatSource.value = original
  context.saveTransaction = async () => { throw new Error('磁盘写入失败') }
  await confirm()
  assert.equal(context.repeatError.value, '磁盘写入失败')
  assert.equal(context.repeatSource.value, original)
  context.saveTransaction = async (entry) => { writes.push(entry) }
  await confirm()
  assert.equal(writes.length, 1)
  assert.equal(context.repeatError.value, '')
  assert.equal(context.repeatSource.value, null)
})

// 提交尚未完成时再次确认不得产生第二次写入，读失败也不能恢复已提交的确认窗。
test('快捷复制拦截重复确认，保存成功但刷新失败仍只写入一次', async () => {
  const { context, original, writes, open, confirm } = repeatContext()
  let release: () => void = () => {}
  context.saveTransaction = async (entry) => {
    writes.push(entry)
    await new Promise<void>((resolve) => { release = resolve })
  }
  context.refreshTransactions = async () => { throw new Error('读取失败') }
  open(original)
  const pending = confirm()
  await confirm()
  assert.equal(writes.length, 1)
  assert.equal(context.saving.value, true)
  release()
  await pending
  assert.equal(context.repeatSource.value, null)
  assert.equal(context.repeatError.value, '')
  assert.match(context.fatalError.value, /已保存.*无需再次记账/)
  assert.equal(context.saving.value, false)
  await confirm()
  assert.equal(writes.length, 1)
})

// 保存结果与刷新结果必须分开，写入失败仍允许修正重试。
test('保存成功后读取失败关闭表单，写入失败保留表单，忙碌时不重复写入', async () => {
  let writes = 0
  const context = {
    saving: { value: false }, entryError: { value: '' }, fatalError: { value: '' },
    editing: { value: null }, initialDraft: { value: null }, entryOpen: { value: true },
    categories: { value: [] }, crypto: { randomUUID: () => 'new-id' },
    saveTransaction: async () => { writes++ },
    refreshTransactions: async () => { throw new Error('read failed') },
    refreshSearch: async () => {}, formatMoney: String, notify: () => {},
  }
  const save = appFunction('saveEntry', context)
  await save({ amountCents: 100 })
  assert.equal(writes, 1)
  assert.equal(context.entryOpen.value, false)
  assert.equal(context.entryError.value, '')
  assert.match(context.fatalError.value, /已保存.*刷新失败/)
  context.entryOpen.value = true
  context.saveTransaction = async () => { throw new Error('write failed') }
  await save({ amountCents: 100 })
  assert.equal(context.entryOpen.value, true)
  assert.equal(context.entryError.value, 'write failed')
  context.saving.value = true
  context.entryError.value = ''
  await save({ amountCents: 100 })
  assert.equal(context.entryError.value, '')
})

// 超限不能调用分享、保存设置或给出成功提示，尤其不能抑制备份提醒。
test('超限导出保留原导出时间且不触发文件交付', async () => {
  let shared = false
  let saved = false
  let error = ''
  const context = {
    saving: { value: false }, settings: { value: { ...DEFAULT_SETTINGS } },
    createBackup: async () => ({ exportedAt: new Date().toISOString(), settings: { ...DEFAULT_SETTINGS }, transactions: [{ note: 'x'.repeat(MAX_BACKUP_BYTES) }] }),
    serializeBackup, formatDateInput: () => '2026-11-01',
    shareTextFile: async () => { shared = true; return true },
    saveSettings: async () => { saved = true }, notify: () => assert.fail('不应提示成功'),
    showFatalError: (value: Error) => { error = value.message },
  }
  await appFunction('exportBackup', context)()
  assert.equal(shared, false)
  assert.equal(saved, false)
  assert.equal(context.settings.value.lastExportedAt, null)
  assert.match(error, /超过 10 MB/)
  assert.equal(context.saving.value, false)
})

// 执行真实时钟函数及计算表达式，时间推进后不能继续复用过期的缓存。
test('前台校时后七天备份提醒重新计算，时钟回拨与关闭开关仍生效', () => {
  let now = 1_800_000_000_000
  const settings = ref({ ...DEFAULT_SETTINGS, lastExportedAt: now })
  const reminderNow = ref(now)
  const hasAnyTransactions = ref(true)
  const context = { reminderNow, Date: { now: () => now } }
  const refresh = appFunction('refreshReminderClock', context)
  const statement = source.statements.find((item) => ts.isVariableStatement(item) && item.declarationList.declarations.some((item) => item.name.getText(source) === 'backupDue'))
  assert.ok(statement && ts.isVariableStatement(statement))
  const expression = statement.declarationList.declarations[0].initializer!.getText(source)
  const due = vm.runInNewContext(expression, { computed, settings, hasAnyTransactions, reminderNow, needsBackupReminder })
  assert.equal(due.value, false)
  now += 8 * 24 * 60 * 60 * 1000
  refresh()
  assert.equal(due.value, true)
  settings.value.backupReminderEnabled = false
  assert.equal(due.value, false)
  settings.value.backupReminderEnabled = true
  now -= 9 * 24 * 60 * 60 * 1000
  refresh()
  assert.equal(due.value, false)
})

// 导入入口须在确认和恢复事务之前拒绝坏备份，不触及原账本。
test('无效日期和分类错配在导入确认前失败', async () => {
  const now = Date.now()
  const entry = { id: 'test', type: 'expense', amountCents: 100, categoryId: 'expense-food', note: '', occurredAt: now, createdAt: now, updatedAt: now }
  for (const changed of [{ occurredAt: Number.MAX_SAFE_INTEGER }, { categoryId: 'income-salary' }]) {
    let error = ''
    const text = JSON.stringify({ formatVersion: 2, exportedAt: new Date().toISOString(), categories: DEFAULT_CATEGORIES, settings: DEFAULT_SETTINGS, transactions: [{ ...entry, ...changed }] })
    const context = {
      saving: { value: false }, MAX_BACKUP_BYTES, parseBackup,
      window: { confirm: () => assert.fail('坏备份不能进入替换确认') },
      restoreBackup: () => assert.fail('坏备份不能写入数据库'),
      showFatalError: (value: Error) => { error = value.message },
    }
    await appFunction('importBackup', context)({ size: new Blob([text]).size, text: async () => text })
    assert.match(error, /账目数据无效|收支类型与分类不一致/)
    assert.equal(context.saving.value, false)
  }
})

// 重复提交共用忙碌锁，关闭后返回的模型结果不能触发读取或显示草稿。
test('助手拒绝重复请求并忽略关闭后的响应', async () => {
  let calls = 0
  let resolve!: (value: string) => void
  const context = {
    aiOpen: ref(true), aiBusy: ref(false), aiInput: ref('本月花了多少'), aiError: ref(''),
    aiCommand: ref(null), aiAnswer: ref(null), aiRequest: undefined,
    aiConfig: ref({}), categories: ref([]), month: ref(new Date()),
    AbortController, aiMessages: () => [],
    requestAi: () => { calls++; return new Promise<string>(done => { resolve = done }) },
    parseAiCommand: () => assert.fail('关闭后不得解析结果'),
  }
  const send = appFunction('sendAi', context)
  const close = appFunction('closeAi', context)
  const pending = send()
  await send()
  assert.equal(calls, 1)
  close()
  resolve('{}')
  await pending
  assert.equal(context.aiCommand.value, null)
  assert.equal(context.aiInput.value, '')
  assert.equal(context.aiBusy.value, false)
})
