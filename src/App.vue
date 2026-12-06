<script setup lang="ts">
import AiAssistantSheet from './components/AiAssistantSheet.vue'
import AiLauncher from './components/AiLauncher.vue'
import AiSettingsSheet from './components/AiSettingsSheet.vue'
import { aiMessages, answerAi, parseAiCommand, type AiCommand, type AiAnswer } from './ai'
import { loadAiConfig, saveAiConfig, clearAiConfig, emptyAiConfig, requestAi, type AiConfig } from './aiClient'
import type { TransactionFilter } from './domain'
import { Capacitor } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { MAX_BACKUP_BYTES, parseBackup, serializeBackup } from './backup'
import { transactionsCsv } from './bills'
import BillImportSheet from './components/BillImportSheet.vue'
import EntrySheet from './components/EntrySheet.vue'
import RepeatEntryDialog from './components/RepeatEntryDialog.vue'
import BudgetSheet from './components/BudgetSheet.vue'
import LedgerView from './components/LedgerView.vue'
import SettingsSheet from './components/SettingsSheet.vue'
import SearchSheet from './components/SearchSheet.vue'
import StatsView from './components/StatsView.vue'
import {
  appendBillTransactions,
  clearAllData,
  createBackup,
  getCategories,
  getAllTransactions,
  getSettings,
  getTransactionsBetween,
  initializeDatabase,
  hasTransactions,
  removeTransaction,
  restoreBackup,
  saveCategories,
  saveSettings,
  saveTransaction,
} from './db'
import {
  DEFAULT_SETTINGS,
  budgetForMonth,
  copyEntryDraft,
  formatDateInput,
  formatMoney,
  monthBounds,
  needsBackupReminder,
  shiftMonth,
  type AppSettings,
  type Category,
  type EntryDraft,
  type MonthlyBudget,
  type Transaction,
} from './domain'

// 顶层页面状态：month 始终是当月 1 日，作为两个视图共用的查询基准。
const activeView = ref<'ledger' | 'stats'>('ledger')
const month = ref(new Date(new Date().getFullYear(), new Date().getMonth(), 1))

// transactions 只含当前月；trendTransactions 覆盖统计图需要的近六个月。
const transactions = ref<Transaction[]>([])
const trendTransactions = ref<Transaction[]>([])

// 从 IndexedDB 读取的持久化状态。
const categories = ref<Category[]>([])
const settings = ref<AppSettings>({ ...DEFAULT_SETTINGS })
// 备份提醒依据所有月份是否有数据，不能仅检查当前月。
const hasAnyTransactions = ref(false)
// 时间本身不触发 Vue 更新；定期与回到前台时更新同一个响应式时钟。
const reminderNow = ref(Date.now())
const backupDue = computed(() => needsBackupReminder(settings.value, hasAnyTransactions.value, reminderNow.value))
let reminderTimer: ReturnType<typeof setInterval> | undefined

/** 页面恢复时立即校时，持续打开时每分钟刷新七天提醒边界。 */
function refreshReminderClock() {
  reminderNow.value = Date.now()
}

// 原生 WebView 与浏览器都使用页面可见性和焦点事件，无需新增原生插件。
onMounted(() => {
  refreshReminderClock()
  reminderTimer = setInterval(refreshReminderClock, 60_000)
  window.addEventListener('focus', refreshReminderClock)
  document.addEventListener('visibilitychange', refreshReminderClock)
})
onBeforeUnmount(() => {
  clearInterval(reminderTimer)
  window.removeEventListener('focus', refreshReminderClock)
  document.removeEventListener('visibilitychange', refreshReminderClock)
})
const currentBudget = computed(() => budgetForMonth(settings.value.budgets, month.value))

// 业务抽屉和当前编辑对象；复制草稿没有原记录身份。
const entryOpen = ref(false)
const settingsOpen = ref(false)
// 账单导入叠在设置上方，返回时保留尚未保存的设置草稿。
const billImportOpen = ref(false)
const billExistingIds = ref<string[]>([])
const billLoading = ref(false)
const billError = ref('')
const editing = ref<Transaction | null>(null)
const initialDraft = ref<EntryDraft | null>(null)
// 左滑复制独立于编辑表单；确认前保留源记录快照，不写入数据库。
const repeatSource = ref<Transaction | null>(null)
const repeatError = ref('')
const budgetOpen = ref(false)
const budgetError = ref('')
// 搜索首次打开才加载全部历史，读取失败留在搜索抽屉内重试。
const searchOpen = ref(false)
const searchTransactions = ref<Transaction[]>([])
const searchLoading = ref(false)
const searchError = ref('')

// 共享的异步操作与用户反馈状态，防止多个抽屉重复提交。
const saving = ref(false)
const entryError = ref('')
const fatalError = ref('')
const toast = ref('')
let toastTimer: ReturnType<typeof setTimeout> | undefined

// 助手会话只存在内存，关闭后取消等待并清空结果。
const aiOpen = ref(false)
const aiSettingsOpen = ref(false)
const aiConfig = ref(emptyAiConfig())
const aiInput = ref('')
const aiError = ref('')
const aiConfigError = ref('')
// 首页只展示配置状态；读取失败和配置表单的保存错误互不影响。
const aiConfigLoading = ref(false)
const aiConfigReadError = ref('')
const aiStatus = computed(() => {
  if (aiConfigLoading.value) return '读取中…'
  if (aiConfigReadError.value) return '配置读取失败'
  if (!aiConfig.value.enabled) return '未启用'
  return aiConfig.value.apiKey ? '已启用' : '需补填 Key'
})
const aiCommand = ref<AiCommand | null>(null)
const aiAnswer = ref<AiAnswer | null>(null)
const aiBusy = ref(false)
const searchFilter = ref<TransactionFilter>()
let aiRequest: AbortController | undefined

/** 从设备读取配置；失败时禁用旧配置，并保留进入配置页修复的入口。 */
async function refreshAiConfig() {
  aiConfigLoading.value = true
  aiConfigReadError.value = ''
  try {
    aiConfig.value = await loadAiConfig()
  } catch {
    aiConfig.value = emptyAiConfig()
    aiConfigReadError.value = '无法读取 AI 配置，请清除后重新填写'
  } finally {
    aiConfigLoading.value = false
  }
}

/** 打开设置时加载 AI 摘要，其他设置入口可立即使用。 */
function openSettings() {
  if (saving.value || aiConfigLoading.value) return
  settingsOpen.value = true
  void refreshAiConfig()
}

/** 打开助手前读取配置，避免重复读取时叠加抽屉。 */
async function openAi() {
  if (saving.value || aiConfigLoading.value) return
  await refreshAiConfig()
  aiOpen.value = true
}

/** 助手与设置已读取配置，进入编辑页只需清理上一次提交错误。 */
function openAiSettings() {
  aiConfigError.value = ''
  aiSettingsOpen.value = true
}

/** 保存或清除配置后同步会话状态。 */
async function updateAiConfig(value?: AiConfig) {
  if (saving.value) return
  saving.value = true
  aiConfigError.value = ''
  try {
    if (value) aiConfig.value = await saveAiConfig(value)
    else {
      await clearAiConfig()
      aiConfig.value = emptyAiConfig()
    }
    // 成功保存或清除后，已修复先前的读取错误。
    aiConfigReadError.value = ''
    aiSettingsOpen.value = false
  } catch (error) {
    aiConfigError.value = error instanceof Error ? error.message : 'AI 配置操作失败'
  } finally { saving.value = false }
}

/** 每次发送只解析一次，数据库查询在本机执行。 */
async function sendAi() {
  if (aiBusy.value || !aiInput.value.trim() || !aiOpen.value) return
  const controller = new AbortController()
  aiRequest = controller
  aiBusy.value = true
  aiCommand.value = null
  aiAnswer.value = null
  aiError.value = ''
  const now = Date.now()
  try {
    const response = await requestAi(aiConfig.value, aiMessages(aiInput.value.trim(), categories.value, month.value, now), controller.signal)
    if (controller.signal.aborted) return
    const command = parseAiCommand(response, categories.value, now)
    const answer = command.kind === 'entry' || command.kind === 'clarify' ? null
      : answerAi(command, await getAllTransactions(), categories.value, settings.value.budgets)
    if (controller.signal.aborted) return
    aiCommand.value = command
    aiAnswer.value = answer
  } catch (error) {
    if (!controller.signal.aborted) aiError.value = error instanceof Error ? error.message : 'AI 请求失败'
  } finally {
    if (aiRequest === controller) aiBusy.value = false
  }
}

/** 关闭时丢弃迟到响应和全部临时内容。 */
function closeAi() {
  aiRequest?.abort()
  aiRequest = undefined
  aiOpen.value = aiBusy.value = false
  aiInput.value = aiError.value = ''
  aiCommand.value = aiAnswer.value = null
}

/** 将已校验草稿交给原表单，用户确认前不写库。 */
function reviewAiEntry() {
  if (aiCommand.value?.kind !== 'entry') return
  const draft = aiCommand.value.draft
  closeAi()
  openNewEntry()
  initialDraft.value = draft
}

/** 把持久化主题映射到根元素，CSS 负责实际配色。 */
function applyTheme() {
  document.documentElement.dataset.theme = settings.value.theme
}

/** 并行刷新当前月列表和以当前月为终点的六个月趋势数据。 */
async function refreshTransactions() {
  // 保存查询月份，防止快速切月时较慢的旧查询覆盖当前页。
  const requestedMonth = month.value.getTime()
  // 当前列表只取所选月；趋势从前五个月月初延伸到该月结束。
  const [start, end] = monthBounds(month.value)
  const [trendStart] = monthBounds(shiftMonth(month.value, -5))
  const [currentTransactions, recentTransactions, anyTransactions] = await Promise.all([
    getTransactionsBetween(start, end),
    getTransactionsBetween(trendStart, end),
    hasTransactions(),
  ])
  // 两组数据必须属于同一次选月，过期结果不写入响应式状态。
  if (month.value.getTime() !== requestedMonth) return
  transactions.value = currentTransactions
  trendTransactions.value = recentTransactions
  hasAnyTransactions.value = anyTransactions
}

/** 每次打开或改账后更新搜索快照，加载错误只影响搜索并允许重试。 */
async function refreshSearch() {
  if (!searchOpen.value) return
  searchLoading.value = true
  searchError.value = ''
  try {
    searchTransactions.value = await getAllTransactions()
  } catch (error) {
    searchError.value = error instanceof Error ? error.message : '历史账目读取失败，请重试'
  } finally {
    searchLoading.value = false
  }
}

/** 打开搜索时立即呈现加载状态，避免将上次搜索快照当成最新数据。 */
function openSearch(filter?: TransactionFilter) {
  searchFilter.value = filter
  searchOpen.value = true
  refreshSearch()
}

/** 重新载入全部持久化状态；用于启动、清空和导入后同步界面。 */
async function refreshAll() {
  // 分类和设置彼此独立，先并发读取以缩短启动和保存后的等待时间。
  ;[categories.value, settings.value] = await Promise.all([getCategories(), getSettings()])
  // 主题依赖刚读取的设置，必须在渲染后续内容前应用。
  applyTheme()
  await refreshTransactions()
}

/** 展示一个自动消失的提示；新提示会替换旧计时器。 */
function notify(message: string) {
  toast.value = message
  // 连续操作只保留最新提示，避免旧计时器提前清空新提示。
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toast.value = '' }, 2600)
}

/** 直接选月、前后月和返回本月共用刷新入口，失败保持全局可见。 */
function selectMonth(selected: Date) {
  // 趋势月份也能触发导航，在统一入口阻止无效日期或越过选择器边界。
  if (!Number.isFinite(selected.getTime()) || selected.getFullYear() < 1000 || selected.getFullYear() > 9999) return
  // 月份状态始终归一到 1 日；同月选择不重复读取数据库。
  const normalized = shiftMonth(selected, 0)
  if (normalized.getTime() === month.value.getTime()) return
  month.value = normalized
  // 立即清掉上一月显示值，避免新标题短暂配上旧月份金额。
  transactions.value = []
  trendTransactions.value = []
  refreshTransactions().catch(showFatalError)
}

/** 统一把未知异常转换成用户可操作的数据库错误提示。 */
function showFatalError(error: unknown) {
  fatalError.value = error instanceof Error ? error.message : '本地数据库操作失败'
}

/** 打开空白记账表单。 */
function openNewEntry() {
  editing.value = null
  initialDraft.value = null
  entryError.value = ''
  entryOpen.value = true
}

/** 打开表单并保留原记录身份，供覆盖保存。 */
function openEditEntry(item: Transaction) {
  editing.value = item
  initialDraft.value = null
  entryError.value = ''
  entryOpen.value = true
}

/** 在同一抽屉切换成新草稿，用户确认保存前不新增记录。 */
function openCopyEntry(item: Transaction) {
  editing.value = null
  initialDraft.value = copyEntryDraft(item, categories.value)
  entryError.value = ''
}

/** 左滑入口只打开确认窗，收入和忙碌状态不能绕过界面限制。 */
function openRepeatEntry(item: Transaction) {
  if (saving.value || repeatSource.value || item.type !== 'expense') return
  repeatSource.value = { ...item }
  repeatError.value = ''
}

/** 确认时重新取今天，以新主键保存副本，原记录及编辑状态保持独立。 */
async function confirmRepeatEntry() {
  if (saving.value || !repeatSource.value) return
  saving.value = true
  repeatError.value = ''
  try {
    // 复用领域层的日期、金额与分类规则，停用分类不能静默归到其他类别。
    const draft = copyEntryDraft(repeatSource.value, categories.value)
    if (!draft.categoryId) {
      repeatError.value = '原分类已停用或不可用，请取消后在编辑页使用“再记一笔”重新选择分类'
      return
    }
    // 领域函数返回普通草稿，补齐新身份后再交给 IndexedDB，绝不覆盖源记录。
    await saveTransaction({ ...draft, id: crypto.randomUUID(), createdAt: draft.occurredAt, updatedAt: draft.occurredAt })
    // 写入成功立即关闭确认窗；后续刷新失败不能让用户重试造成重复记账。
    repeatSource.value = null
    month.value = shiftMonth(new Date(draft.occurredAt), 0)
    try {
      await refreshTransactions()
      await refreshSearch()
    } catch {
      fatalError.value = '记录已保存，但列表刷新失败；请重新打开应用查看，无需再次记账'
    }
    const category = categories.value.find((item) => item.id === draft.categoryId)
    notify(`已记录 ${formatMoney(draft.amountCents)} ${category?.name ?? '支出'}`)
  } catch (error) {
    repeatError.value = error instanceof Error ? error.message : '保存失败，请重试'
  } finally {
    saving.value = false
  }
}

/** 补齐主键和审计时间，先持久化普通对象，再刷新响应式列表。 */
async function saveEntry(draft: EntryDraft) {
  // 同一草稿只允许一个写入，键盘提交也不能绕过忙碌状态。
  if (saving.value) return
  saving.value = true
  entryError.value = ''
  try {
    // 同一次保存共用一个当前时间，新增保留创建时间，编辑只更新修改时间。
    const now = Date.now()
    // 展开草稿以构造普通对象，IndexedDB 不能克隆 Vue 响应式代理。
    await saveTransaction({
      ...draft,
      id: editing.value?.id ?? crypto.randomUUID(),
      createdAt: editing.value?.createdAt ?? now,
      updatedAt: now,
    })
    // 复制历史记录默认记在今天，保存后主页面定位到新记录所在月。
    if (initialDraft.value) month.value = shiftMonth(new Date(draft.occurredAt), 0)
    // 写入已提交便关闭表单；刷新失败只能重读，不能诱导用户再次新增。
    entryOpen.value = false
    try {
      await refreshTransactions()
      await refreshSearch()
    } catch {
      fatalError.value = '记录已保存，但列表刷新失败；请重新打开应用查看，无需再次记账'
    }
    const category = categories.value.find((item) => item.id === draft.categoryId)
    notify(`已记录 ${formatMoney(draft.amountCents)} ${category?.name ?? '记录'}`)
  } catch (error) {
    entryError.value = error instanceof Error ? error.message : '保存失败，请重试'
  } finally {
    saving.value = false
  }
}

/** 删除指定记录并在提交成功后关闭编辑抽屉。 */
async function deleteEntry(id: string) {
  saving.value = true
  try {
    await removeTransaction(id)
    // 删除成功再关闭抽屉，失败时保留当前编辑上下文和错误位置。
    await refreshTransactions()
    await refreshSearch()
    entryOpen.value = false
    notify('记录已删除')
  } catch (error) {
    entryError.value = error instanceof Error ? error.message : '删除失败，请重试'
  } finally {
    saving.value = false
  }
}

/** 仅替换所选月配置，保留其余月份；数据库写入成功后才更新卡片。 */
async function saveBudget(budget: MonthlyBudget) {
  saving.value = true
  budgetError.value = ''
  try {
    const nextSettings = { ...settings.value, budgets: [...settings.value.budgets.filter((item) => item.month !== budget.month), budget] }
    await saveSettings(nextSettings)
    settings.value = nextSettings
    budgetOpen.value = false
    notify('预算已保存，后续月份自动沿用')
  } catch (error) {
    budgetError.value = error instanceof Error ? error.message : '预算保存失败，请重试'
  } finally {
    saving.value = false
  }
}

/** 分类页只写分类存储，提交成功后更新账本和统计所用的分类。 */
async function saveCategoryPreferences(nextCategories: Category[]) {
  saving.value = true
  try {
    await saveCategories(nextCategories)
    categories.value = nextCategories
    notify('分类已保存')
  } finally {
    saving.value = false
  }
}

/** 在写入时合并当前设置，保留预算及数据页刚更新的导出时间。 */
async function savePreferences(preferences: Partial<Pick<AppSettings, 'theme' | 'backupReminderEnabled'>>) {
  saving.value = true
  try {
    const nextSettings = { ...settings.value, ...preferences }
    await saveSettings(nextSettings)
    settings.value = nextSettings
    applyTheme()
    notify('设置已保存')
  } finally {
    saving.value = false
  }
}

/** 持久化“本机存储”提示的已读状态。 */
async function dismissStorageNotice() {
  try {
    // 复制当前设置，既保留其余字段也不把 reactive 对象直接交给 IndexedDB。
    const nextSettings = { ...settings.value, seenStorageNotice: true }
    await saveSettings(nextSettings)
    settings.value = nextSettings
  } catch (error) {
    showFatalError(error)
  }
}

/** 清空用户数据并恢复默认值，然后回到当前月份。 */
async function clearData() {
  saving.value = true
  try {
    closeAi()
    await clearAiConfig()
    aiConfig.value = emptyAiConfig()
    await clearAllData()
    // 清空后从本月重新查询，确保列表、趋势、分类和设置全部回到数据库状态。
    month.value = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    await refreshAll()
    settingsOpen.value = false
    notify('全部数据已清空')
  } catch (error) {
    showFatalError(error)
  } finally {
    saving.value = false
  }
}

/** 两种导出复用原生缓存分享与浏览器下载；取消时返回 false。 */
async function shareTextFile(text: string, filename: string, mime: string, title: string): Promise<boolean> {
    if (Capacitor.isNativePlatform()) {
      // 原生平台先写缓存文件，系统分享面板需要可访问的文件 URI。
      const file = await Filesystem.writeFile({
        path: filename,
        data: text,
        directory: Directory.Cache,
        encoding: Encoding.UTF8,
      })
      const shared = await Share.share({
        title,
        files: [file.uri],
        dialogTitle: title,
      })
      // 未选择分享目标不算完成导出，不能抑制后续备份提醒。
      if (!shared.activityType) {
        notify('尚未确认导出，请将文件保存到应用之外')
        return false
      }
    } else {
      // 浏览器没有文件系统分享 API 时，以临时 Blob 链接触发下载。
      const url = URL.createObjectURL(new Blob([text], { type: mime }))
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
      // 下载触发后立即释放 Blob，避免长时间使用时累积内存。
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
    return true
}

/** 完整 JSON 备份才更新备份时间，CSV 无法用于完整恢复。 */
async function exportBackup() {
  saving.value = true
  try {
    // 导出前检查与恢复相同的容量上限，失败不触发分享或更新导出时间。
    const backup = await createBackup()
    const exportedAt = Date.parse(backup.exportedAt)
    backup.settings.lastExportedAt = exportedAt
    if (!await shareTextFile(serializeBackup(backup), `golden-abacus-backup-${formatDateInput(Date.now())}.json`, 'application/json', '导出金算盘备份')) return
    // 只在下载触发或分享完成后记录时间，不将文件生成等同于已安全保存。
    const nextSettings = { ...settings.value, lastExportedAt: exportedAt }
    await saveSettings(nextSettings)
    settings.value = nextSettings
    notify('已发起导出，请确认备份文件已保存')
  } catch (error) {
    // 分享取消是用户操作，保留原导出时间和提醒状态。
    if (error instanceof Error && error.message === 'Share canceled') {
      notify('已取消导出')
      return
    }
    showFatalError(error)
  } finally {
    saving.value = false
  }
}

/** 从一致快照导出全部账目，不改变最近备份时间或备份提醒。 */
async function exportCsv() {
  saving.value = true
  try {
    const snapshot = await createBackup()
    const csv = transactionsCsv(snapshot.transactions, snapshot.categories)
    if (await shareTextFile(csv, `golden-abacus-ledger-${formatDateInput(Date.now())}.csv`, 'text/csv;charset=utf-8', '导出金算盘账目表格')) notify('已发起 CSV 导出，请确认文件已保存')
  } catch (error) {
    if (error instanceof Error && error.message === 'Share canceled') notify('已取消导出')
    else showFatalError(error)
  } finally {
    saving.value = false
  }
}

/** 按需加载全部已有主键；失败在导入抽屉显示并允许重试。 */
async function openBillImporter() {
  billImportOpen.value = true
  billLoading.value = true
  billError.value = ''
  try { billExistingIds.value = (await getAllTransactions()).map((item) => item.id) }
  catch (error) { billError.value = error instanceof Error ? error.message : '无法读取已有账目，请重试' }
  finally { billLoading.value = false }
}

/** 确认后只追加普通对象；数据库事务成功才刷新列表并关闭预览。 */
async function importBills(entries: Transaction[]) {
  if (saving.value) return
  saving.value = true
  billError.value = ''
  try {
    const added = await appendBillTransactions(entries)
    await refreshAll()
    billImportOpen.value = false
    notify(`已追加 ${added} 条账目${added < entries.length ? `，另有 ${entries.length - added} 条已存在` : ''}`)
  } catch (error) {
    billError.value = error instanceof Error ? error.message : '导入失败，请重试；已有交易不会重复追加'
  } finally {
    saving.value = false
  }
}

/** 在用户确认后原子恢复已校验的备份，并重载整个界面状态。 */
async function importBackup(file: File) {
  saving.value = true
  try {
    // 文件大小先于读取与解析检查，避免把明显不可信的文件载入内存。
    if (file.size > MAX_BACKUP_BYTES) throw new Error('备份文件不能超过 10 MB')
    const backup = parseBackup(await file.text())
    // 在任何数据库写入前获得确认；restoreBackup 本身会原子替换全部数据。
    if (!window.confirm(`将用备份中的 ${backup.transactions.length} 条账目替换当前全部数据，是否继续？`)) return
    closeAi()
    await restoreBackup(backup)
    month.value = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    await refreshAll()
    settingsOpen.value = false
    notify(`已导入 ${backup.transactions.length} 条账目`)
  } catch (error) {
    showFatalError(error)
  } finally {
    saving.value = false
  }
}

// 首次渲染后再打开 IndexedDB；启动失败留在页面上供用户看到错误。
onMounted(async () => {
  try {
    // 先确保对象存储和默认数据存在，再向组件提供查询结果。
    await initializeDatabase()
    await refreshAll()
  } catch (error) {
    showFatalError(error)
  }
})
</script>

<template>
  <div class="app-shell">
    <!-- 数据库、导入导出等跨页面错误统一显示在最上层。 -->
    <div v-if="fatalError" class="fatal-error" role="alert">
      <span>{{ fatalError }}</span>
      <button @click="fatalError = ''">关闭</button>
    </div>

    <!-- 两个主视图共享月份、分类和账目，由根组件负责持久化。 -->
    <LedgerView
      v-if="activeView === 'ledger'"
      :month="month"
      :transactions="transactions"
      :categories="categories"
      :show-storage-notice="!settings.seenStorageNotice"
      :budget="currentBudget"
      :show-backup-reminder="backupDue"
      :saving="saving"
      @select-month="selectMonth"
      @edit="openEditEntry"
      @repeat="openRepeatEntry"
      @add="openNewEntry"
      @settings="openSettings"
      @search="openSearch()"
      @budget="budgetError = ''; budgetOpen = true"
      @export-data="exportBackup"
      @dismiss-notice="dismissStorageNotice"
    />
    <StatsView
      v-else
      :month="month"
      :transactions="transactions"
      :trend-transactions="trendTransactions"
      :categories="categories"
      @select-month="selectMonth"
      @edit="openEditEntry"
      @repeat="openRepeatEntry"
      @settings="openSettings"
    />

    <!-- 底部导航在两个视图中常驻，中间按钮始终新建账目。 -->
    <nav class="bottom-nav" aria-label="主导航">
      <button :class="{ active: activeView === 'ledger' }" @click="activeView = 'ledger'">
        <span aria-hidden="true">☷</span><small>明细</small>
      </button>
      <button class="add-button" aria-label="记一笔" @click="openNewEntry">
        <span aria-hidden="true">＋</span><small>记一笔</small>
      </button>
      <button :class="{ active: activeView === 'stats' }" @click="activeView = 'stats'">
        <span aria-hidden="true">◫</span><small>统计</small>
      </button>
    </nav>

    <!-- 入口在两个视图间保持挂载，切换视图不会重置已拖动的位置。 -->
    <AiLauncher @open="openAi" />

    <Transition name="toast">
      <div v-if="toast" class="toast" role="status">{{ toast }}</div>
    </Transition>

    <!-- 抽屉使用 v-if，每次打开都会从最新 props 创建一份表单状态。 -->
    <AiAssistantSheet v-if="aiOpen" :inert="aiSettingsOpen" v-model:input="aiInput" :busy="aiBusy" :error="aiError || aiConfigReadError" :command="aiCommand" :answer="aiAnswer" :categories="categories" :ready="aiConfig.enabled && !!aiConfig.apiKey" @close="closeAi" @configure="openAiSettings" @send="sendAi" @entry="reviewAiEntry" @details="closeAi(); openSearch($event)" />
    <SearchSheet
      v-if="searchOpen"
      :initial-filter="searchFilter"
      :transactions="searchTransactions"
      :categories="categories"
      :loading="searchLoading"
      :load-error="searchError"
      @close="searchOpen = false"
      @retry="refreshSearch"
      @edit="openEditEntry"
      @repeat="openRepeatEntry"
    />
    <BudgetSheet
      v-if="budgetOpen"
      :month="month"
      :budgets="settings.budgets"
      :categories="categories"
      :transactions="transactions"
      :saving="saving"
      :save-error="budgetError"
      @close="budgetOpen = false"
      @save="saveBudget"
    />
    <EntrySheet
      v-if="entryOpen"
      :categories="categories"
      :editing="editing"
      :initial-draft="initialDraft"
      :saving="saving"
      :save-error="entryError"
      @close="entryOpen = false"
      @save="saveEntry"
      @delete="deleteEntry"
      @copy="openCopyEntry"
    />
    <!-- 上层抽屉打开时，设置页保留位置和草稿，避免 Tab 进入下层。 -->
    <SettingsSheet
      v-if="settingsOpen"
      :inert="aiSettingsOpen || billImportOpen"
      :categories="categories"
      :settings="settings"
      :saving="saving"
      :ai-status="aiStatus"
      :ai-loading="aiConfigLoading"
      :save-categories="saveCategoryPreferences"
      :save-preferences="savePreferences"
      @close="settingsOpen = false"
      @clear="clearData"
      @export-data="exportBackup"
      @import-data="importBackup"
      @open-bill-import="openBillImporter"
      @export-csv="exportCsv"
      @ai="openAiSettings"
    />
    <AiSettingsSheet v-if="aiSettingsOpen" :config="aiConfig" :saving="saving" :error="aiConfigError || aiConfigReadError" @close="aiSettingsOpen = false" @save="updateAiConfig" @clear="updateAiConfig()" />
    <BillImportSheet
      v-if="billImportOpen"
      :categories="categories"
      :existing-ids="billExistingIds"
      :loading="billLoading"
      :saving="saving"
      :error="billError"
      @close="billImportOpen = false"
      @retry="openBillImporter"
      @confirm="importBills"
    />
    <!-- 快捷记录使用独立确认窗，确认前不打开表单、不调用数据库写入。 -->
    <RepeatEntryDialog
      v-if="repeatSource"
      :item="repeatSource"
      :category="categories.find((category) => category.id === repeatSource?.categoryId)"
      :saving="saving"
      :error="repeatError"
      @close="!saving && (repeatSource = null)"
      @confirm="confirmRepeatEntry"
    />
  </div>
</template>
